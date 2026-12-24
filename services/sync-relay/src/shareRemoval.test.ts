import { createNamedLiveBrowserResolver } from "./namedLiveBrowserAuth";
import { afterEach, expect, it, vi } from "vitest";
import {
  LINK_KEY,
  closeTestStorages,
  testStorage,
  seedLinkGrant,
  seedDependentGrant,
  closeTestStorage,
  storagePath,
  reopenTestStorage,
} from "./testing";
import { hashLinkBearer } from "./linkSecurity";

afterEach(closeTestStorages);
afterEach(() => vi.restoreAllMocks());
async function fixture() {
  const storage = await testStorage({ blobGraceMs: 0 });
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  storage.createShare({
    share: {
      shareId: "s",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["private"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "named",
      shareId: "s",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "edit",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  seedLinkGrant(storage, {
    shareId: "s",
    grantId: "link",
    secretHash: hashLinkBearer("a".repeat(43), LINK_KEY),
    access: "comment",
  });
  expect(
    seedDependentGrant(storage, {
      shareId: "s",
      parentGrantId: "link",
      grantId: "dependent",
      principalUserId: "holder",
      createdAtMs: 3,
    }).ok,
  ).toBe(true);
  return { storage };
}
const removal = { shareId: "s", actorUserId: "owner", nowMs: 3000 };

it("restores the same named grant and access, across a relay restart", async () => {
  let { storage } = await fixture();
  const result = storage.removeShareAccess({ ...removal, grantId: "named" });
  if (!result.ok || !result.undo) throw Error("removal failed");
  expect(storage.getShareGrant("named")).toMatchObject({
    status: "revoked",
    generation: 2,
    access: "edit",
  });
  vi.spyOn(Date, "now").mockReturnValue(4000);
  const path = storagePath(storage);
  closeTestStorage(storage);
  storage = reopenTestStorage(path);
  storage.undoShareRemoval({ ...removal, undoId: result.undo!.undoId, nowMs: 4000 });
  expect(storage.getShareGrant("named")).toMatchObject({
    status: "active",
    generation: 3,
    access: "edit",
    revokedAtMs: null,
  });
  expect(storage.listRemovedSharesForRecipient("reader")).toEqual([]);
  storage.undoShareRemoval({ ...removal, undoId: result.undo!.undoId });
  expect(storage.getShareGrant("named")?.generation).toBe(3);
});

it("restores only this removal, leaves earlier revoked grants ended, and never accepts another owner", async () => {
  const { storage } = await fixture();
  storage.revokeShareGrant({ shareId: "s", grantId: "named", revokedAtMs: 2500 });
  const result = storage.removeShareAccess(removal);
  if (!result.ok || !result.undo) throw Error("removal failed");
  expect(() =>
    storage.undoShareRemoval({ ...removal, actorUserId: "reader", undoId: result.undo!.undoId }),
  ).toThrow("not found");
  expect(() =>
    storage.undoShareRemoval({ ...removal, shareId: "other", undoId: result.undo!.undoId }),
  ).toThrow("not found");
  storage.undoShareRemoval({ ...removal, undoId: result.undo!.undoId });
  expect(storage.getShareGrant("named")?.status).toBe("revoked");
  expect(storage.getShareGrant("link")?.status).toBe("active");
});

it("only explains a browser revocation after verifying the named account and exact scope", async () => {
  const { storage } = await fixture();
  storage.removeShareAccess({ ...removal, grantId: "named" });
  const scope = { workspaceId: "w", shareId: "s", grantId: "named" };
  for (const userId of ["reader", "stranger"]) {
    const resolve = createNamedLiveBrowserResolver({
      storage,
      explainRemoval: true,
      resolveActor: (_request, workspaceId) => ({ userId, workspaceId }),
    });
    if (userId === "reader")
      await expect(resolve(new Request("https://relay.test"), scope)).rejects.toThrow(
        "owner removed your access",
      );
    else expect(await resolve(new Request("https://relay.test"), scope)).toBeNull();
    expect(
      await resolve(new Request("https://relay.test"), { ...scope, shareId: "other" }),
    ).toBeNull();
  }
});

it("refuses Bob's Undo after Stop sharing an empty share that had only Bob's access", async () => {
  const { storage } = await fixture();
  storage.createShare({
    share: { ...storage.getShare("s")!, shareId: "bob-share" },
    grant: {
      ...storage.getShareGrant("named")!,
      shareId: "bob-share",
      grantId: "bob",
      principalUserId: "bob",
    },
  });
  const input = { ...removal, shareId: "bob-share" };
  const removed = storage.removeShareAccess({ ...input, grantId: "bob" });
  if (!removed.ok || !removed.undo) throw Error("removal failed");
  expect(storage.removeShareAccess({ ...input, nowMs: 4000 })).toEqual({ ok: true, grant: null });
  expect(() =>
    storage.undoShareRemoval({ ...input, nowMs: 4000, undoId: removed.undo!.undoId }),
  ).toThrow("Access changed");
  expect(storage.getShareGrant("bob")?.status).toBe("revoked");
});
