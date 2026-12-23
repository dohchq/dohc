import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRelayDatasetHost } from "./datasetHost";
import { limits } from "./datasetTestFixture";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { dropMembershipTables } from "./storage/membershipRemoval";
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
import { createMembershipTables } from "./testing/fixtures/membershipTables";

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "home";
const ROOM = "wire-room";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const INVITED = "new@dohc.test";

const startHost = (storage: StorageContext, directory: string) =>
  createRelayDatasetHost({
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
  createMembershipTables(storage.db);
  storage.db.exec(`INSERT INTO sync_relay_workspace_memberships
      (workspace_id, share_id, workspace_name, created_at_ms) VALUES ('${WORKSPACE}', 'members', 'Home', 1);
    INSERT INTO sync_relay_workspace_members (member_id, workspace_id, grant_id, email, role, state, invited_at_ms)
      VALUES ('m1', '${WORKSPACE}', 'invited', '${INVITED}', 'member', 'invited', 1),
             ('m2', '${WORKSPACE}', 'other', 'other@dohc.test', 'member', 'invited', 1);
    INSERT INTO sync_relay_workspace_invite_links VALUES ('${WORKSPACE}', 'hash', 'sealed', 1, 1, 1);
    INSERT INTO sync_relay_workspace_level_changes VALUES ('${WORKSPACE}', 'view', '${OWNER}', 1);
    INSERT INTO sync_relay_folder_rules VALUES ('${WORKSPACE}', 'r1', 1, 'staff only', '${OWNER}', 1);
    INSERT INTO sync_relay_folder_rule_bindings VALUES ('${WORKSPACE}', 'r1', 'plans');
    INSERT INTO sync_relay_access_rules VALUES ('${WORKSPACE}', 'plans', 'staff only', 1, NULL);`);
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

it("ends them at the next start when the relay stopped after dropping the tables", async () => {
  const before = await homeWithMembers();
  dropMembershipTables(before.db);
  const path = storagePath(before);
  closeTestStorage(before);

  const storage = reopenTestStorage(path) as StorageContext;
  expect(storage.getShareGrant("invited")).toMatchObject({ status: "revoked" });
});

it("refuses to undo a whole-workspace share's removal from before the relay opened", async () => {
  const before = await homeWithMembers();
  const nowMs = Date.now();
  const removed = before.removeShareAccess({ shareId: "members", actorUserId: OWNER, nowMs });
  if (!removed.ok || !removed.undo) throw new Error("The removal gave no Undo.");
  const { undoId } = removed.undo;
  const path = storagePath(before);
  closeTestStorage(before);

  const storage = reopenTestStorage(path) as StorageContext;
  expect(() =>
    storage.undoShareRemoval({ shareId: "members", actorUserId: OWNER, undoId, nowMs }),
  ).toThrow("Undo is no longer available");
  expect(storage.getShareGrant("invited")).toMatchObject({ status: "revoked" });
});

const schemaOf = ({ db }: StorageContext) =>
  db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
const migrationsOf = ({ db }: StorageContext) =>
  db.prepare("SELECT migration_id FROM sync_relay_migrations ORDER BY migration_id").all();

it("drops every membership table when the relay opens, and gives their bytes back", async () => {
  const fresh = (await testStorage()) as StorageContext;
  const before = await homeWithMembers();
  const used = workspaceUsageBytes(before, WORKSPACE);
  const path = storagePath(before);
  closeTestStorage(before);

  const storage = reopenTestStorage(path) as StorageContext;
  expect(schemaOf(storage)).toEqual(schemaOf(fresh));
  expect(migrationsOf(storage)).toEqual(migrationsOf(fresh));
  expect(workspaceUsageBytes(storage, WORKSPACE)).toBe(
    used - 2 * "staff only".length - 2 * "plans".length,
  );
  expect(storage.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("removes membership again after an earlier release ran in between", async () => {
  const before = await homeWithMembers();
  const path = storagePath(before);
  closeTestStorage(before);
  const first = reopenTestStorage(path) as StorageContext;
  // The earlier release starts, creates its empty tables and shares the workspace again.
  createMembershipTables(first.db);
  first.db.exec("INSERT INTO sync_relay_migrations VALUES ('workspace-membership-removed-v1', 1)");
  insertShareGrant(first, {
    ...first.getShareGrant("named")!,
    grantId: "again",
    shareId: "members",
  });
  closeTestStorage(first);

  const storage = reopenTestStorage(path) as StorageContext;
  expect(storage.getShareGrant("again")).toMatchObject({ status: "revoked" });
  expect(schemaOf(storage)).toEqual(schemaOf((await testStorage()) as StorageContext));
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

// Someone else's app in the owner's workspace, bound to a Collection of 100 bytes that the binding is charged to.
async function bindWorkspaceApp(storage: StorageContext) {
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
  return used + 100;
}

function expectUnbound(storage: StorageContext, used: number) {
  expect(storage.db.prepare("SELECT 1 FROM dohc_dataset_bindings").all()).toEqual([]);
  expect(
    storage.db.prepare("SELECT storage_bytes FROM sync_relay_dataset_usage").get(),
  ).toMatchObject({ storage_bytes: 100 });
  expect(workspaceUsageBytes(storage, WORKSPACE)).toBe(used);
}

// An earlier release put back afterwards can't find these apps when it deletes their publisher's account.
it("ends apps published to a whole workspace when the relay opens, and keeps their rows", async () => {
  const before = await homeWithMembers();
  dropMembershipTables(before.db);
  const directory = await mkdtemp(join(tmpdir(), "relay-workspace-app-"));
  try {
    await (await startHost(before, directory)).close();
    const used = await bindWorkspaceApp(before);
    const path = storagePath(before);
    closeTestStorage(before);

    const storage = reopenTestStorage(path) as StorageContext;
    expectUnbound(storage, used);
    expect(
      storage.db
        .prepare("SELECT active, authority_revision FROM sync_relay_app_publications")
        .all(),
    ).toMatchObject([{ active: 0, authority_revision: 2 }]);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});

it("unbinds a deleted account's app from another person's data and gives the bytes back", async () => {
  const storage = await homeWithMembers();
  const directory = await mkdtemp(join(tmpdir(), "relay-retired-app-"));
  const host = await startHost(storage, directory);
  try {
    const used = await bindWorkspaceApp(storage);
    initializeAccountDeletion(storage, "fence-test");
    const { manifest: fenced } = fenceAccount(storage, "fence-test", "ana", "ana@dohc.test");
    purgeAccountRows(storage, "ana", "ana@dohc.test", fenced!);

    expectUnbound(storage, used);
  } finally {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});

it("drops the old Collection defaults, gives their bytes back, and a Collection can still be deleted", async () => {
  const storage = (await testStorage()) as StorageContext;
  await claimWorkspace(testHandler(storage), OWNER, WORKSPACE);
  const directory = await mkdtemp(join(tmpdir(), "relay-old-defaults-"));
  try {
    await (await startHost(storage, directory)).close();
    // As a release with membership left it: the table, and a trigger that names it.
    const used = workspaceUsageBytes(storage, WORKSPACE);
    const defaults = ['{"view":["é"]}', '{"view":[]}'];
    const charges = defaults.map((json) => Buffer.byteLength(json) + 128);
    storage.db.exec(`INSERT INTO sync_relay_dataset_usage VALUES
        ('${WORKSPACE}', 'data', ${100 + charges[0]!}), ('${WORKSPACE}', 'more', ${charges[1]!}),
        ('${WORKSPACE}', 'none', 7);
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes + ${107 + charges[0]! + charges[1]!}
        WHERE workspace_id = '${WORKSPACE}';
      CREATE TABLE dohc_dataset_workspace_defaults(
        workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,defaults_json TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK(generation>=1),
        PRIMARY KEY(workspace_id,dataset_id),
        FOREIGN KEY(workspace_id,dataset_id) REFERENCES sync_relay_dataset_usage(workspace_id,dataset_id) ON DELETE CASCADE) STRICT;
      INSERT INTO dohc_dataset_workspace_defaults VALUES
        ('${WORKSPACE}', 'data', '${defaults[0]}', 1), ('${WORKSPACE}', 'more', '${defaults[1]}', 1);
      DROP TRIGGER sync_relay_dataset_delete;
      CREATE TRIGGER sync_relay_dataset_delete AFTER DELETE ON sync_relay_dataset_usage BEGIN
        DELETE FROM dohc_dataset_workspace_defaults WHERE dataset_id=OLD.dataset_id;
      END;`);
    await (await startHost(storage, directory)).close();
    expect(
      storage.db
        .prepare("SELECT name FROM sqlite_schema WHERE sql LIKE '%workspace_defaults%'")
        .all(),
    ).toEqual([]);
    expect(
      storage.db
        .prepare(
          "SELECT dataset_id, storage_bytes FROM sync_relay_dataset_usage ORDER BY dataset_id",
        )
        .all(),
    ).toMatchObject([
      { dataset_id: "data", storage_bytes: 100 },
      { dataset_id: "more", storage_bytes: 0 },
      { dataset_id: "none", storage_bytes: 7 },
    ]);
    expect(workspaceUsageBytes(storage, WORKSPACE)).toBe(used + 107);
    storage.db.exec("DELETE FROM sync_relay_dataset_usage WHERE dataset_id = 'data'");
    expect(workspaceUsageBytes(storage, WORKSPACE)).toBe(used + 7);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});
