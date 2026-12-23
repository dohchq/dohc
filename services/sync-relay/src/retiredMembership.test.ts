import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { createRelayDatasetHost } from "./datasetHost";
import { limits } from "./datasetTestFixture";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { insertShareGrant } from "./storage/shares";
import { workspaceUsageBytes } from "./storage/workspaces";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  putBlob,
  reopenTestStorage,
  sequenced,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "home";
const ROOM = "wire-room";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const INVITED = "new@dohc.test";

// A home as a relay from before the removal left it: a canvas with a Room, a
// member, and someone invited who never answered.
async function homeWithMembers() {
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage);
  await claimWorkspace(h, OWNER, WORKSPACE);
  await appendLog(
    h,
    OWNER,
    WORKSPACE,
    sequenced([
      chatChannelCreate(ROOM, { name: "Room", kind: "channel", type: "both", folderPath: CANVAS }),
    ]),
    { originId: "chat-device" },
  );
  const grant = (
    shareId: string,
    grantId: string,
    person: { email: string } | { user: string },
  ) => ({
    grantId,
    shareId,
    principalKind: "email" in person ? ("email" as const) : ("user" as const),
    principalUserId: "user" in person ? person.user : null,
    principalEmail: "email" in person ? person.email : null,
    access: "comment" as const,
    generation: 1,
    status: "active" as const,
    createdAtMs: 1,
    revokedAtMs: null,
    parentGrantId: null,
  });
  const share = (shareId: string, selector: object) => ({
    shareId,
    workspaceId: WORKSPACE,
    granterUserId: OWNER,
    selectorJson: JSON.stringify(selector),
    createdAtMs: 1,
  });
  storage.createShare({
    share: share("members", { kind: "workspace" }),
    grant: grant("members", "invited", { email: INVITED }),
  });
  storage.createShare({
    share: share("file", { paths: ["notes/plan.md"], versionId: null }),
    grant: grant("file", "named", { user: "ana" }),
  });
  storage.db.exec(`INSERT INTO sync_relay_workspace_memberships
      (workspace_id, share_id, workspace_name, created_at_ms) VALUES ('${WORKSPACE}', 'members', 'Home', 1);
    INSERT INTO sync_relay_workspace_members (member_id, workspace_id, grant_id, email, role, state, invited_at_ms)
      VALUES ('m1', '${WORKSPACE}', 'invited', '${INVITED}', 'member', 'invited', 1),
             ('m2', '${WORKSPACE}', 'other', 'other@dohc.test', 'member', 'invited', 1);`);
  return storage;
}

it("ends whole-workspace shares when the relay opens, and no other share", async () => {
  const before = await homeWithMembers();
  expect(before.roomSharing(WORKSPACE, ROOM)).toBe("shared");
  expect(before.hasPendingInvite(INVITED)).toBe(true);
  const path = storagePath(before);
  closeTestStorage(before);

  const storage = reopenTestStorage(path) as StorageContext;
  expect(storage.roomSharing(WORKSPACE, ROOM)).toBe("private");
  expect(storage.hasPendingInvite(INVITED)).toBe(false);
  expect(storage.getShareGrant("invited")).toMatchObject({ status: "revoked", generation: 2 });
  expect(storage.getShareGrant("named")).toMatchObject({ status: "active", generation: 1 });
  closeTestStorage(storage);

  // The next start finds nothing to end.
  const again = reopenTestStorage(path) as StorageContext;
  expect(again.getShareGrant("invited")).toMatchObject({ status: "revoked", generation: 2 });
});

it("deletes a deleted account's address from the old invitations, and nobody else's", async () => {
  const storage = await homeWithMembers();
  createAccountDeletionRoute({
    storage,
    key: "bearer-test",
    fenceKey: "fence-test",
    invalidate() {},
    deleteRuntime: async () => {},
  }).fence("newcomer", "New@dohc.test");
  expect(storage.db.prepare("SELECT email FROM sync_relay_workspace_members").all()).toMatchObject([
    { email: "other@dohc.test" },
  ]);
});

it("clears where an old member's Notice led once their share ends", async () => {
  const before = await homeWithMembers();
  insertShareGrant(before, {
    ...before.getShareGrant("named")!,
    grantId: "joined",
    shareId: "members",
  });
  before.postNotice({
    noticeId: "ready",
    recipientUserId: "ana",
    reach: { shareId: "file" },
    kind: "mention",
    title: "Budget 2027",
    body: "",
    target: { share: "file" },
    originInstallId: "laptop",
    senderUserId: "ana",
    senderLabel: "Ana",
    nowMs: 2,
  });
  before.db.exec(`UPDATE sync_relay_notices
    SET recipient_share_id = 'members', target_json = '{"share":"members"}'`);
  const read = (storage: StorageContext) =>
    storage.readNoticeChanges({ recipientUserId: "ana", cursor: null, limit: 10, nowMs: 3 })
      .notices;
  expect(read(before)).toMatchObject([{ title: "Budget 2027", target: { share: "members" } }]);
  const path = storagePath(before);
  closeTestStorage(before);

  expect(read(reopenTestStorage(path) as StorageContext)).toMatchObject([
    { title: "No longer available", target: null },
  ]);
});

it("unbinds a deleted account's app from another person's data and gives the bytes back", async () => {
  const storage = await homeWithMembers();
  const directory = await mkdtemp(join(tmpdir(), "relay-retired-app-"));
  const host = await createRelayDatasetHost({
    publicEditRelease: undefined,
    storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    startupExclusive: false,
    onShutdownError(error) {
      throw error;
    },
  });
  try {
    const manifest = await putBlob(testHandler(storage), OWNER, WORKSPACE, "{}");
    const used = workspaceUsageBytes(storage, WORKSPACE);
    const app = "a".repeat(64);
    const charge = "{}".length + app.length + 256;
    storage.db
      .exec(`INSERT INTO sync_relay_app_publications (publication_id, workspace_id, share_id, owner_user_id,
        manifest_sha256, created_at_ms, active, authority_revision, audience)
        VALUES ('${app}', '${WORKSPACE}', 'members', 'ana', '${manifest}', 1, 1, 1, 'workspace');
      INSERT INTO sync_relay_dataset_usage VALUES ('${WORKSPACE}', 'data', ${100 + charge});
      INSERT INTO dohc_dataset_bindings VALUES ('${WORKSPACE}', 'data', '${app}', '{}', 'token');
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes + ${100 + charge}
        WHERE workspace_id = '${WORKSPACE}';`);

    initializeAccountDeletion(storage, "fence-test");
    const { manifest: fenced } = fenceAccount(storage, "fence-test", "ana", "ana@dohc.test");
    purgeAccountRows(storage, "ana", "ana@dohc.test", fenced!);

    expect(storage.db.prepare("SELECT 1 FROM dohc_dataset_bindings").all()).toEqual([]);
    expect(
      storage.db.prepare("SELECT storage_bytes FROM sync_relay_dataset_usage").get(),
    ).toMatchObject({ storage_bytes: 100 });
    expect(workspaceUsageBytes(storage, WORKSPACE)).toBe(used + 100);
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});
