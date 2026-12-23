import { afterEach, describe, expect, it } from "vitest";
import { binding, fixture as ticketFixture, scope } from "./liveTickets.test-helper";
import { MEMBER_OPEN_DEMAND_MS } from "./liveHostingLimits";
import { serviceHostSharePaths } from "./serviceHostEnrollmentRoutes";
import type { StorageContext } from "./storage/context";
import { serviceHostDocumentEnabled } from "./storage/serviceHostEnrollment";
import { moment, sha256 } from "./testing";

// The person an Edit canvas share names edits a record of an included list
// live, as a workspace member edits a page: the server takes the record when
// they open it, and lets it go once the share no longer reaches it.

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const BEN = "ben";
const OPENED_AT = Date.now();
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** `docs` is the included list, and `docs/a.md` the record the fixture can edit live. */
async function fixture(grant: { access?: string; parent?: string } = {}) {
  const f = await ticketFixture();
  cleanups.push(f.close);
  const { raw, storage } = f;
  storage.claimWorkspaceIdentity({
    workspaceId: scope.workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  // Only the canvas share may reach the record.
  storage.revokeShareGrant({ shareId: scope.shareId, grantId: scope.grantId, revokedAtMs: 1 });
  const content = "x\n";
  storage.putBlob({
    workspaceId: scope.workspaceId,
    sha256: sha256(content),
    content: new TextEncoder().encode(content),
    createdAtMs: 1,
  });
  const place = (objectId: string, before: string | null, after: string | null) => {
    const { payload, ...op } = moment((after ?? before)!, content, {
      originSeq: storage.maxOriginSeq(scope.workspaceId, "owner-desktop") + 1,
      objectId,
      ...(before === null ? {} : { beforePath: before, beforeContent: content }),
      operation: after === null ? "delete" : before === null ? "write" : "rename",
    });
    storage.appendLogBatch({
      workspaceId: scope.workspaceId,
      originId: "owner-desktop",
      ops: [
        {
          ...op,
          payloadJson: JSON.stringify({
            ...payload,
            recordedAtMs: 1,
            ...(after === null ? { payloadAfterPath: null, payloadAfterBlobSha256: null } : {}),
          }),
        },
      ],
    });
  };
  place("list", null, "docs/collection.yaml");
  raw
    .prepare(
      "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES ('canvas-share',?,'owner-1',?,1)",
    )
    .run(scope.workspaceId, JSON.stringify({ paths: [CANVAS], versionId: null }));
  raw
    .prepare(
      "INSERT INTO sync_relay_canvas_share_collections VALUES ('canvas-share','docs','list',?,NULL)",
    )
    .run(storage.shareLogHead(scope.workspaceId));
  const addGrant = (id: string, user: string | null, access: string, parent: string | null) =>
    raw
      .prepare(
        `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
          VALUES (?,'canvas-share',?,?,NULL,?,1,'active',1,NULL,?)`,
      )
      .run(id, user === null ? "link" : "user", user, access, parent);
  if (grant.parent) addGrant(grant.parent, null, "edit", null);
  addGrant("ben-grant", BEN, grant.access ?? "edit", grant.parent ?? null);
  const open = (changes: { userId?: string; path?: string } = {}) =>
    storage.ensureOwnedLiveDocument({
      intent: "member-open",
      shareId: "canvas-share",
      userId: BEN,
      workspaceId: scope.workspaceId,
      path: binding.currentPath,
      nowMs: OPENED_AT,
      guard() {},
      ...changes,
    });
  const admitted = () =>
    storage.resolveLiveObjectHostBinding(
      {
        kind: "named",
        workspaceId: scope.workspaceId,
        shareId: "canvas-share",
        grantId: "ben-grant",
        userId: BEN,
      },
      binding.objectId,
    );
  const hosted = (nowMs = OPENED_AT) =>
    serviceHostDocumentEnabled(storage as StorageContext, binding, nowMs);
  return { ...f, place, open, admitted, hosted };
}

describe("editing a record of a shared list", () => {
  it("takes the record when the person opens it, for as long as a member's open", async () => {
    const f = await fixture();
    expect(f.open()).toMatchObject({
      objectId: binding.objectId,
      ownerUserId: "owner-1",
      shareId: "canvas-share",
      enabled: true,
      ownerDemand: false,
      demandAtMs: OPENED_AT,
    });
    expect(f.hosted()).toBe(true);
    expect(f.admitted()).toMatchObject({ kind: "current" });
    expect(f.hosted(OPENED_AT + MEMBER_OPEN_DEMAND_MS)).toBe(false);
  });

  it("takes no record until someone opens it", async () => {
    const f = await fixture();
    expect(
      serviceHostSharePaths(f.storage, {
        workspaceId: scope.workspaceId,
        ownerUserId: "owner-1",
        shareId: "canvas-share",
      }),
    ).toEqual([]);
  });

  it.each([
    ["View", { access: "view" }, {}],
    ["Comment", { access: "comment" }, {}],
    ["a copy opened from a share link", { parent: "link-grant" }, {}],
    ["another account", {}, { userId: "stranger" }],
    ["a page outside the list", {}, { path: "private/p.md" }],
  ] as const)("refuses %s and takes nothing", async (_, grant, changes) => {
    const f = await fixture(grant);
    f.place("private", null, "private/p.md");
    expect(() => f.open(changes)).toThrow("not found");
    expect(f.storage.listServiceHostEnrollments()).toEqual([]);
    if (Object.keys(grant).length) expect(f.admitted().kind).toBe("refused");
  });

  it.each([
    ["the list is deleted", ["list", "docs/collection.yaml", null]],
    ["the list moves", ["list", "docs/collection.yaml", "archive/collection.yaml"]],
    ["the record leaves the list", ["object-1", "docs/a.md", "private/a.md"]],
    ["the record goes into a folder in the list", ["object-1", "docs/a.md", "docs/sub/a.md"]],
  ] as const)("stops the edits once %s", async (_, [objectId, before, after]) => {
    const f = await fixture();
    f.open();
    expect(f.admitted().kind).toBe("current");
    f.place(objectId, before, after);
    expect(f.admitted().kind).toBe("refused");
    expect(() => f.open()).toThrow();
    // Once the host follows the record to its new path, nothing covers it there either.
    f.raw
      .prepare("UPDATE sync_relay_service_host_enrollments SET path=? WHERE object_id='object-1'")
      .run(objectId === "object-1" ? after : "docs/a.md");
    expect(f.hosted()).toBe(false);
  });

  it("stops the edits when the owner ends the share", async () => {
    const f = await fixture();
    f.open();
    f.storage.revokeShareGrant({
      shareId: "canvas-share",
      grantId: "ben-grant",
      revokedAtMs: OPENED_AT + 1,
    });
    expect(f.admitted().kind).toBe("refused");
    expect(f.hosted(OPENED_AT + 1)).toBe(false);
  });
});
