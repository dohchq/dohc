import { createNamedLiveBrowserResolver } from "./namedLiveBrowserAuth";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeTestStorages,
  testStorage,
  testHandler,
  request,
  seedLinkGrant,
  seedDependentGrant,
  closeTestStorage,
  storagePath,
  reopenTestStorage,
} from "./testing";
import { SHARE_REMOVAL_UNDO_MS } from "./storage/shareRemoval";
import { hashLinkBearer } from "./linkSecurity";
import { LINK_KEY } from "./testing";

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
  const secret = "a".repeat(43);
  seedLinkGrant(storage, {
    shareId: "s",
    grantId: "link",
    secretHash: hashLinkBearer(secret, LINK_KEY),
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
  return { storage, secret };
}
const removal = { shareId: "s", actorUserId: "owner", nowMs: 3000 };
const post = (body?: unknown): RequestInit => ({
  method: "POST",
  ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
});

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

it("returns an owner-only undo receipt and minimal removed-recipient facts over HTTP", async () => {
  const { storage } = await fixture();
  const h = testHandler(storage, { nowMs: () => 3000 });
  const ended = await h(request("owner", "/sync/shares/s/revoke", post()));
  expect(ended.status).toBe(200);
  const body = (await ended.json()) as { undo: { undoId: string; expiresAtMs: number } };
  expect(body.undo.expiresAtMs).toBe(3000 + SHARE_REMOVAL_UNDO_MS);
  const named = await h(request("reader", "/sync/shares/s"));
  expect(named.status).toBe(404);
  expect(await named.json()).toMatchObject({
    code: "share_access_removed",
    error: "The owner removed your access.",
  });
  const listed = await (await h(request("reader", "/sync/shares"))).json();
  expect(listed).toMatchObject({
    received: [],
    removed: [
      {
        shareId: "s",
        grantId: "named",
        message: "The owner removed your access.",
        removedAtMs: 3000,
      },
    ],
  });
  expect(JSON.stringify(listed)).not.toContain("private");
  const stranger = await h(request("stranger", "/sync/shares/s"));
  const missing = await h(request("stranger", "/sync/shares/missing"));
  expect(stranger.status).toBe(missing.status);
  expect(await stranger.text()).toBe(await missing.text());
  expect((await h(request(null, "/sync/shares/s"))).status).toBe(401);
  expect(
    (await h(request("reader", "/sync/shares/s/undo", post({ undoId: body.undo.undoId })))).status,
  ).toBe(404);
  expect(
    (await h(request("owner", "/sync/shares/s/undo", post({ undoId: body.undo.undoId })))).status,
  ).toBe(200);
  expect((await h(request("reader", "/sync/shares/s"))).status).toBe(200);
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
