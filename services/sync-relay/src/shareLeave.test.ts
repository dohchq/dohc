import { afterEach, expect, it } from "vitest";
import { hashLinkBearer } from "./linkSecurity";
import {
  closeTestStorages,
  LINK_KEY,
  request,
  seedDependentGrant,
  seedLinkGrant,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const GRANT = {
  principalKind: "user" as const,
  principalEmail: null,
  generation: 1,
  status: "active" as const,
  createdAtMs: 1,
  revokedAtMs: null,
  parentGrantId: null,
};

async function fixture() {
  const storage = await testStorage({ blobGraceMs: 0 });
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  const share = (shareId: string, selector: unknown) => ({
    shareId,
    workspaceId: "w",
    granterUserId: "owner",
    selectorJson: JSON.stringify(selector),
    createdAtMs: 1,
  });
  storage.createShare({
    share: share("s", { paths: ["notes"], versionId: null }),
    grant: { ...GRANT, grantId: "reader", shareId: "s", principalUserId: "reader", access: "edit" },
  });
  seedLinkGrant(storage, {
    shareId: "s",
    grantId: "link",
    secretHash: hashLinkBearer("a".repeat(43), LINK_KEY),
    access: "view",
  });
  seedDependentGrant(storage, {
    shareId: "s",
    parentGrantId: "link",
    grantId: "other",
    principalUserId: "other",
    createdAtMs: 3,
  });
  storage.createShare({
    share: share("members", { kind: "workspace" }),
    grant: {
      ...GRANT,
      grantId: "member",
      shareId: "members",
      principalUserId: "reader",
      access: "view",
    },
  });
  const handle = testHandler(storage, { nowMs: () => 3000 });
  const leave = (userId: string | null, shareId = "s", body: unknown = { ended: false }) =>
    handle(
      request(userId, `/sync/shares/${shareId}/leave`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const received = async (userId: string) =>
    (await (await handle(request(userId, "/sync/shares?received=true"))).json()) as {
      received: { shareId: string }[];
      removed: { shareId: string }[];
    };
  return { storage, leave, received };
}

it("ends the recipient's own access and takes the share off their list", async () => {
  const { storage, leave, received } = await fixture();
  expect((await received("reader")).received.map((row) => row.shareId)).toContain("s");

  expect((await leave("reader")).status).toBe(200);

  expect(storage.getShareGrant("reader")).toMatchObject({ status: "revoked", generation: 2 });
  const after = await received("reader");
  expect(after.received.map((row) => row.shareId)).not.toContain("s");
  expect(after.removed.map((row) => row.shareId)).not.toContain("s");
  expect((await leave("reader")).status).toBe(200);
  expect(storage.getShareGrant("reader")?.generation).toBe(2);
});

it("clears an ended chat share, and refuses to leave one that is active", async () => {
  const { storage, leave, received } = await fixture();
  storage.createShare({
    share: {
      ...storage.getShare("s")!,
      shareId: "chat",
      selectorJson: JSON.stringify({ kind: "chat", channelWireId: "channel_wire_team" }),
    },
    grant: {
      ...GRANT,
      grantId: "chatter",
      shareId: "chat",
      principalUserId: "reader",
      access: "read-only",
    },
  });

  expect((await leave("reader", "chat")).status).toBe(404);
  expect(storage.getShareGrant("chatter")).toMatchObject({ status: "active", generation: 1 });

  expect(
    storage.removeShareAccess({
      shareId: "chat",
      grantId: "chatter",
      actorUserId: "owner",
      nowMs: 3000,
    }).ok,
  ).toBe(true);
  expect((await leave("reader", "chat", { ended: true })).status).toBe(200);
  expect((await received("reader")).removed.map((row) => row.shareId)).not.toContain("chat");
});

it("keeps the owner's Undo from bringing back someone who chose to leave", async () => {
  const { storage, leave } = await fixture();
  const removed = storage.removeShareAccess({ shareId: "s", actorUserId: "owner", nowMs: 3000 });
  if (!removed.ok || !removed.undo) throw Error("removal failed");

  expect((await leave("reader")).status).toBe(200);
  storage.undoShareRemoval({
    shareId: "s",
    actorUserId: "owner",
    undoId: removed.undo.undoId,
    nowMs: 4000,
  });

  expect(storage.getShareGrant("reader")?.status).toBe("revoked");
  expect(storage.getShareGrant("other")?.status).toBe("active");
  expect(storage.getShareGrant("link")?.status).toBe("active");
});

it("touches nobody else's access", async () => {
  const { storage, leave } = await fixture();
  const owner = storage.getShare("s");

  expect((await leave("stranger")).status).toBe(404);
  expect((await leave("stranger", "s", { ended: true })).status).toBe(404);
  expect((await leave("owner")).status).toBe(404);
  expect((await leave(null)).status).toBe(401);
  expect((await leave("reader", "missing")).status).toBe(404);
  expect(storage.getShareGrant("reader")).toMatchObject({ status: "active", generation: 1 });

  expect((await leave("reader")).status).toBe(200);
  expect(storage.getShare("s")).toEqual(owner);
  for (const grantId of ["other", "link"])
    expect(storage.getShareGrant(grantId)).toMatchObject({ status: "active", generation: 1 });
});
