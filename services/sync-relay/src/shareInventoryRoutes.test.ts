import { afterEach, describe, expect, it } from "vitest";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import type { SyncRelayStorage } from "./storage";
import {
  closeTestStorages,
  inspectDatabase,
  interceptStorage,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);
interface InventoryBody {
  granted: Array<{ shareId: string; grantId: string; fileScope?: string; damaged?: boolean }>;
  nextCursor?: string;
  received?: unknown;
}
async function inventory(response: Response): Promise<InventoryBody> {
  expect(response.status).toBe(200);
  return response.json();
}
const OWNER = "owner";
const WORKSPACE = "workspace-a";
function seed(
  storage: SyncRelayStorage,
  id: string,
  workspaceId = WORKSPACE,
  selector: unknown = { paths: ["Trip"], versionId: null },
) {
  storage.createShare({
    share: {
      shareId: id,
      workspaceId,
      granterUserId: OWNER,
      selectorJson: JSON.stringify(selector),
      createdAtMs: 1,
    },
    grant: {
      grantId: `grant-${id}`,
      shareId: id,
      principalKind: "user",
      principalUserId: "recipient",
      principalEmail: null,
      access:
        typeof selector === "object" && selector !== null && "kind" in selector
          ? "read-write"
          : "edit",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
}
function claim(storage: SyncRelayStorage, workspaceId = WORKSPACE, ownerUserId = OWNER) {
  storage.workspaces.claim({ workspaceId, ownerUserId, createdAtMs: 1 });
}

describe("moving a link share path", () => {
  const shareId = "move-share";
  const route = `/sync/shares/${shareId}/move-path`;
  const paths = { paths: ["app/panel"], versionId: null };
  const grant = {
    grantId: "move-link",
    shareId,
    principalKind: "link",
    principalUserId: null,
    principalEmail: null,
    access: "view",
    generation: 1,
    status: "active",
    createdAtMs: 1,
    revokedAtMs: null,
    parentGrantId: null,
  } as const;
  const credential = {
    credentialId: "move-credential",
    grantId: grant.grantId,
    secretHash: "move-secret-hash",
    secretSealed: null,
    generation: 1,
    mintedAtMs: 1,
    retiredAtMs: null,
  };
  function seedLink(storage: SyncRelayStorage, selector: unknown, subjectName = "app") {
    const selectorJson = JSON.stringify(selector);
    expect(
      storage.createFileLinkShare({
        share: {
          shareId,
          workspaceId: WORKSPACE,
          granterUserId: OWNER,
          selectorJson,
          createdAtMs: 1,
          labels: { subjectName },
        },
        grant,
        credential,
        guard() {},
      }),
    ).toBe(true);
    return selectorJson;
  }
  function place(storage: SyncRelayStorage, path: string, remove = false) {
    const db = inspectDatabase(storagePath(storage));
    db.prepare(
      "INSERT OR IGNORE INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,relay_seq) VALUES (?,'owner',9000,'moment.append','{}',1,9000)",
    ).run(WORKSPACE);
    if (remove)
      db.prepare("DELETE FROM sync_relay_current_files WHERE workspace_id=? AND path=?").run(
        WORKSPACE,
        path,
      );
    else
      db.prepare("INSERT INTO sync_relay_current_files VALUES (?,'main',?,?,'text',9000)").run(
        WORKSPACE,
        path,
        "b".repeat(64),
      );
  }
  const move = (expectedSelectorJson: string, overrides = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      from: "app",
      to: "renamed",
      expectedSelectorJson,
      files: [{ path: "renamed/panel/index.ts", sha256: "b".repeat(64) }],
      ...overrides,
    }),
  });

  it("compares the exact selector, dedupes moved paths, and preserves the link grant", async () => {
    const storage = await testStorage();
    claim(storage);
    const selectorJson = seedLink(storage, {
      paths: ["app/panel", "apple", "renamed/panel"],
      versionId: null,
    });
    const h = testHandler(storage);
    expect((await h(request("recipient", route, move(selectorJson)))).status).toBe(404);
    expect((await h(request(OWNER, route))).status).toBe(405);
    expect((await h(request(OWNER, route, move(selectorJson + " ")))).status).toBe(409);
    expect((await h(request(OWNER, route, move(selectorJson, { to: ".env" })))).status).toBe(400);
    expect(
      (
        await h(
          request(
            OWNER,
            route,
            move(selectorJson, {
              from: "app/panel",
              to: "app",
              files: [{ path: "app/index.ts", sha256: "b".repeat(64) }],
            }),
          ),
        )
      ).status,
    ).toBe(409);
    expect(storage.getShare(shareId)?.selectorJson).toBe(selectorJson);
    expect((await h(request(OWNER, route, move(selectorJson)))).status).toBe(409);
    place(storage, "app/panel/index.ts");
    place(storage, "renamed/panel/index.ts");
    expect((await h(request(OWNER, route, move(selectorJson)))).status).toBe(409);
    place(storage, "app/panel/index.ts", true);
    place(storage, "renamed/private.txt");
    expect((await h(request(OWNER, route, move(selectorJson)))).status).toBe(409);
    place(storage, "renamed/private.txt", true);
    expect((await h(request(OWNER, route, move(selectorJson, { files: [] })))).status).toBe(400);
    expect((await h(request(OWNER, route, move(selectorJson)))).status).toBe(200);
    const moved = JSON.parse(storage.getShare(shareId)!.selectorJson);
    expect(moved).toEqual({ paths: ["apple", "renamed/panel"], versionId: null });
    expect(visibleSharePath(moved, "renamed/panel/index.ts")).toBe("renamed/panel/index.ts");
    for (const path of ["app/panel/index.ts", "renamed/sibling.ts", "other/index.ts"])
      expect(visibleSharePath(moved, path)).toBeNull();
    expect(storage.getShareGrant(grant.grantId)).toEqual(grant);
    expect(storage.getCurrentLinkCredential(grant.grantId)).toEqual(credential);
    expect(storage.getShareLabels(shareId, "owner").subjectName).toBe("renamed");
    expect((await h(request(OWNER, route, move(selectorJson)))).status).toBe(409);
    storage.setShareLabels(shareId, { subjectName: "Custom app label" }, 2);
    place(storage, "renamed/panel/index.ts", true);
    place(storage, "final/panel/index.ts");
    expect(
      (
        await h(
          request(
            OWNER,
            route,
            move(JSON.stringify(moved), {
              from: "renamed",
              to: "final",
              files: [{ path: "final/panel/index.ts", sha256: "b".repeat(64) }],
            }),
          ),
        )
      ).status,
    ).toBe(200);
    expect(storage.getShareLabels(shareId, "owner").subjectName).toBe("Custom app label");
  });

  it("refuses an edit link, so a move never shows the destination's history", async () => {
    const storage = await testStorage();
    claim(storage);
    const selectorJson = JSON.stringify(paths);
    expect(
      storage.createFileLinkShare({
        share: {
          shareId,
          workspaceId: WORKSPACE,
          granterUserId: OWNER,
          selectorJson,
          createdAtMs: 1,
          labels: { subjectName: "app" },
        },
        grant: { ...grant, access: "edit" },
        credential,
        guard() {},
      }),
    ).toBe(true);
    place(storage, "renamed/panel/index.ts");
    expect((await testHandler(storage)(request(OWNER, route, move(selectorJson)))).status).toBe(
      409,
    );
    expect(storage.getShare(shareId)?.selectorJson).toBe(selectorJson);
  });

  it("voids an earlier removal's undo, so it can't restore a person onto the moved path", async () => {
    const storage = await testStorage();
    claim(storage);
    seed(storage, shareId, WORKSPACE, paths);
    expect(storage.createLinkGrant({ grant, credential })).toBe(true);
    const h = testHandler(storage);
    const revoked = await h(
      request(OWNER, `/sync/shares/${shareId}/grants/grant-${shareId}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: WORKSPACE }),
      }),
    );
    expect(revoked.status).toBe(200);
    const { undo } = (await revoked.json()) as { undo: { undoId: string } };
    place(storage, "renamed/panel/index.ts");
    expect((await h(request(OWNER, route, move(JSON.stringify(paths))))).status).toBe(200);
    const undone = await h(
      request(OWNER, `/sync/shares/${shareId}/undo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ undoId: undo.undoId }),
      }),
    );
    expect(undone.status).not.toBe(200);
    expect(storage.getShareGrant(`grant-${shareId}`)?.status).not.toBe("active");
  });

  it("refuses a move when the last link is revoked while the request body is in flight", async () => {
    const storage = await testStorage();
    claim(storage);
    const selectorJson = seedLink(storage, paths);
    place(storage, "renamed/panel/index.ts");
    const reading = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          reading.resolve(controller);
        },
      },
      { highWaterMark: 0 },
    );
    const reply = testHandler(storage)(
      request(OWNER, route, {
        ...move(selectorJson),
        body,
        duplex: "half",
      } as RequestInit),
    );
    const controller = await reading.promise;
    expect(storage.revokeShare(shareId, 2)).toBe(true);
    controller.enqueue(new TextEncoder().encode(move(selectorJson).body));
    controller.close();
    expect((await reply).status).toBe(409);
    expect(storage.getShare(shareId)?.selectorJson).toBe(selectorJson);
  });
});

function seedInventory(storage: SyncRelayStorage, count: number, ended = false) {
  const db = inspectDatabase(storagePath(storage));
  try {
    const share =
      db.prepare(`INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
      VALUES (?, ?, ?, ?, 1)`);
    const grant = db.prepare(`INSERT INTO sync_relay_share_grants
      (grant_id, share_id, principal_kind, principal_user_id, principal_email, access, generation, status, created_at_ms, revoked_at_ms, parent_grant_id)
      VALUES (?, ?, 'user', 'recipient', NULL, 'edit', ?, ?, 1, ?, NULL)`);
    db.exec("BEGIN");
    for (let i = 0; i < count; i++) {
      const id = `${ended ? "ended" : "share"}-${String(i).padStart(4, "0")}`;
      share.run(id, WORKSPACE, OWNER, JSON.stringify({ paths: ["Trip"], versionId: null }));
      grant.run(
        `grant-${id}`,
        id,
        ended ? 2 : 1,
        ended ? "revoked" : "active",
        ended ? i + 2 : null,
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

describe("workspace granted pages", () => {
  it("keeps owner checks on every page and after asynchronous serialization", async () => {
    const storage = await testStorage();
    claim(storage);
    seed(storage, "one");
    const h = testHandler(storage);
    expect((await h(request("stranger", `/sync/shares?workspaceId=${WORKSPACE}`))).status).toBe(
      404,
    );
    expect((await h(request(OWNER, "/sync/shares?workspaceId=missing"))).status).toBe(404);
    let owned = true;
    const raced = testHandler(
      interceptStorage(storage, { workspaces: { isOwnedBy: () => owned } }),
      {
        lookupUserEmail: async () => {
          owned = false;
          return "recipient@dohc.test";
        },
      },
    );
    expect((await raced(request(OWNER, `/sync/shares?workspaceId=${WORKSPACE}`))).status).toBe(404);
  });
});

describe("Group file scope observations", () => {
  it("checks the channel after asynchronous recipient lookup", async () => {
    const storage = await testStorage();
    claim(storage);
    seed(storage, "group", WORKSPACE, {
      kind: "group",
      channelWireId: "wire-trip",
      paths: ["Trip"],
      versionId: null,
    });
    let ordinary = true;
    const h = testHandler(
      interceptStorage(storage, { findChannelCreateKind: () => (ordinary ? "channel" : "dm") }),
      {
        lookupUserEmail: async () => {
          ordinary = false;
          return "recipient@dohc.test";
        },
      },
    );
    const listing = await inventory(
      await h(request(OWNER, `/sync/shares?workspaceId=${WORKSPACE}`)),
    );
    expect(listing.granted[0].fileScope).toBe("not-served");
  });
});

describe("account received pages", () => {
  it("omits account identity from cursors, scopes replay to the caller, and rejects ambiguous coordinates", async () => {
    const storage = await testStorage();
    claim(storage);
    seedInventory(storage, 1001);
    const h = testHandler(storage);
    const first = await (await h(request("recipient", "/sync/shares?received=true"))).json();
    expect(JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8"))).toEqual({
      version: 1,
      shareId: "share-0999",
    });
    const replay = await h(
      request("other", `/sync/shares?received=true&cursor=${encodeURIComponent(first.nextCursor)}`),
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, received: [], removed: [] });
    for (const query of [
      "received=true&received=true",
      "received=false",
      "received=true&workspaceId=workspace-a",
      "received=true&cursor=nope",
      "received=true&cursor=a&cursor=b",
    ]) {
      expect((await h(request("recipient", `/sync/shares?${query}`))).status, query).toBe(400);
    }
    expect(
      (await (await h(request("other", "/sync/shares?received=true"))).json()).received,
    ).toEqual([]);
  });
});

it("returns one source per recipient and source only on admitted detail, never inventories or refusals", async () => {
  const storage = await testStorage();
  claim(storage);
  claim(storage, "workspace-b");
  seed(storage, "one");
  seed(storage, "two");
  seed(storage, "other", "workspace-b");
  const h = testHandler(storage);
  const details = await Promise.all(
    ["one", "two", "other"].map(async (id) =>
      (await h(request("recipient", "/sync/shares/" + id))).json(),
    ),
  );
  expect(details[0].receivedSource).toMatch(/^share-source:v1:[0-9a-f]{64}$/u);
  expect(details[0].receivedSource).toBe(details[1].receivedSource);
  expect(details[0].receivedSource).not.toBe(details[2].receivedSource);
  expect(JSON.stringify(details)).not.toContain(WORKSPACE);
  expect(await (await h(request("recipient", "/sync/shares?received=true"))).text()).not.toContain(
    "receivedSource",
  );
  const withoutKey = testHandler(storage, { linkKey: undefined });
  const body = await (await withoutKey(request("recipient", "/sync/shares/one"))).json();
  expect(body).not.toHaveProperty("receivedSource");
  expect(body).not.toHaveProperty("workspaceId");
  const stranger = await h(request("stranger", "/sync/shares/one"));
  storage.revokeShareGrant({ shareId: "one", grantId: "grant-one", revokedAtMs: 2 });
  const revoked = await h(request("recipient", "/sync/shares/one"));
  expect(stranger.status).toBe(404);
  expect(await stranger.json()).toMatchObject({ code: "not_found" });
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toMatchObject({ code: "share_access_removed" });
  expect(
    (await h(request("recipient", "/sync/" + details[0].receivedSource + "/log?since=0&limit=100")))
      .status,
  ).toBe(404);
});

it("batches inventory by account while keeping workspace email private and rechecking revocation", async () => {
  const storage = await testStorage();
  claim(storage);
  seed(storage, "file");
  seed(storage, "other");
  seed(storage, "revoked");
  expect(
    storage.members.invite({
      workspaceId: WORKSPACE,
      actorUserId: OWNER,
      workspaceName: "Trip",
      email: "recipient@dohc.test",
      recipientUserId: "recipient",
      newMemberId: () => "member",
      newGrantId: () => "workspace-grant",
      newShareId: () => "membership",
      nowMs: 1,
    }),
  ).toMatchObject({ ok: true });
  const emailCalls: string[][] = [],
    nameCalls: string[][] = [];
  const h = testHandler(storage, {
    lookupUserEmail: () => {
      throw Error("unexpected single lookup");
    },
    lookupUserEmails: async (ids) => {
      emailCalls.push([...ids]);
      return new Map(ids.map((id) => [id, id + "@dohc.test"]));
    },
    lookupUserDisplayNames: async (ids) => {
      nameCalls.push([...ids]);
      storage.revokeShareGrant({ shareId: "revoked", grantId: "grant-revoked", revokedAtMs: 2 });
      return new Map([[OWNER, "Ana"]]);
    },
  });
  const body = await (await h(request("recipient", "/sync/shares?received=true"))).json();
  expect(emailCalls).toEqual([[OWNER]]);
  expect(nameCalls).toEqual([[OWNER]]);
  expect(body.received).toHaveLength(3);
  expect(body.received).toContainEqual(
    expect.objectContaining({ shareId: "membership", granterEmail: null, sharerName: "Ana" }),
  );
  expect(body.received).toContainEqual(
    expect.objectContaining({
      shareId: "file",
      granterEmail: "owner@dohc.test",
      sharerName: "Ana (owner@dohc.test)",
    }),
  );
  expect(body.received).not.toContainEqual(expect.objectContaining({ shareId: "revoked" }));
  const page = await inventory(await h(request(OWNER, "/sync/shares?workspaceId=" + WORKSPACE)));
  expect(emailCalls[1]).toEqual([OWNER, "recipient"]);
  expect(page.granted).toContainEqual(
    expect.objectContaining({ shareId: "file", recipientEmail: "recipient@dohc.test" }),
  );
});
