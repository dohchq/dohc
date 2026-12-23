import { afterEach, expect, it } from "vitest";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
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
