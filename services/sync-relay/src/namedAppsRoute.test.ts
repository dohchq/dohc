import { TokenBucketLimiter } from "@dohc/service-http";
import type { AccountSession } from "@dohc/workspace-auth/session";
import { afterEach, describe, expect, it } from "vitest";
import { createNamedAppsRoute, NAMED_APPS_PATH } from "./namedAppsRoute";
import { errorResponse, RelayError } from "./errors";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, testStorage } from "./testing";
import { insertShareGrant } from "./storage/shares";

const VIEWER = "https://share.test";
const EXCHANGE = "named-apps-exchange-key-of-32-chars";
const WORKSPACE = "ws-apps";

afterEach(closeTestStorages);

function makeSession(raw: string): AccountSession {
  const [userId, sessionId, clientKind] = raw.split(":");
  return {
    userId: userId!,
    sessionId: sessionId!,
    clientKind: clientKind as AccountSession["clientKind"],
    expiresAtMs: 100_000,
  };
}

describe("namedAppsRoute", () => {
  it("lists reachable official and Member apps across w and m pages, omits unreachable ones, and enforces owner/member boundaries", async () => {
    const storage = (await testStorage()) as StorageContext;
    initializeAccountDeletion(storage, "k".repeat(32));
    storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: "ana", createdAtMs: 1 });
    const shareId = "share-ws";
    const invited = storage.members.invite({
      workspaceId: WORKSPACE,
      actorUserId: "ana",
      workspaceName: "Apps WS",
      email: "ben@dohc.test",
      recipientUserId: "ben",
      newMemberId: () => "member-ben",
      newGrantId: () => "ben-member-grant",
      newShareId: () => shareId,
      nowMs: 2,
    });
    expect(invited.ok).toBe(true);
    for (const h of ["1", "2", "3", "4", "5"]) {
      storage.putBlob({
        workspaceId: WORKSPACE,
        sha256: h.repeat(64),
        content: Buffer.from("{}"),
        createdAtMs: 10,
      });
    }
    storage.tx(() => {
      storage.db
        .prepare(
          `INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
           VALUES (?, ?, ?, ?, 1)`,
        )
        .run(
          "share-file",
          WORKSPACE,
          "ana",
          JSON.stringify({ paths: ["notes.md"], versionId: null }),
        );
      insertShareGrant(storage, {
        grantId: "link-grant",
        shareId: "share-file",
        principalKind: "link",
        principalUserId: null,
        principalEmail: null,
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: 2,
        revokedAtMs: null,
        parentGrantId: null,
      });
      insertShareGrant(storage, {
        grantId: "redeemed-link-grant",
        shareId: "share-file",
        principalKind: "user",
        principalUserId: "ben",
        principalEmail: null,
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: 3,
        revokedAtMs: null,
        parentGrantId: "link-grant",
      });
      const officialId = "a".repeat(64);
      const hiddenOfficialId = "b".repeat(64);
      const memberAppId = "c".repeat(64);
      const unreachableMemberId = "d".repeat(64);
      const nonDatasetAppId = "e".repeat(64);
      const insertPub = storage.db.prepare(
        `INSERT INTO sync_relay_app_publications (
           publication_id, workspace_id, share_id, grant_id, grant_generation,
           owner_user_id, manifest_sha256, created_at_ms, active, authority_revision, audience
         ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 10, 1, 1, 'workspace')`,
      );
      insertPub.run(officialId, WORKSPACE, shareId, "ana", "1".repeat(64));
      insertPub.run(hiddenOfficialId, WORKSPACE, shareId, "ana", "2".repeat(64));
      insertPub.run(memberAppId, WORKSPACE, shareId, "ben", "3".repeat(64));
      insertPub.run(unreachableMemberId, WORKSPACE, shareId, "cara", "4".repeat(64));
      insertPub.run(nonDatasetAppId, WORKSPACE, shareId, "ana", "5".repeat(64));
      const insertMemberApp = storage.db.prepare(
        `INSERT INTO sync_relay_member_apps VALUES (?, ?, ?, 'member', ?, 10)`,
      );
      insertMemberApp.run(memberAppId, WORKSPACE, "ben", "calc");
      insertMemberApp.run(unreachableMemberId, WORKSPACE, "cara", "secret");
    });

    const servedByPub: Record<
      string,
      { appRoot: string; local?: boolean; capabilities?: Array<{ kind: string }> }
    > = {
      ["a".repeat(64)]: { appRoot: "apps/tracker", capabilities: [{ kind: "dataset" }] },
      ["b".repeat(64)]: { appRoot: ".dohc/hidden", capabilities: [{ kind: "dataset" }] },
      ["c".repeat(64)]: { appRoot: "member/calc", capabilities: [{ kind: "dataset" }] },
      ["e".repeat(64)]: {
        appRoot: "apps/creator",
        capabilities: [{ kind: "dataset" }, { kind: "collection-create" }],
      },
    };
    const seenAuths: Array<Record<string, unknown>> = [];
    let withdrawDuringLookup = false;

    const route = createNamedAppsRoute({
      storage,
      datasetHost: {
        servedPublication: (auth, publicationId) => {
          seenAuths.push(auth as unknown as Record<string, unknown>);
          const hit = servedByPub[publicationId];
          if (!hit) throw new RelayError("not_found", "unreachable");
          return {
            candidate: { appRoot: hit.appRoot, capabilities: hit.capabilities ?? [] },
            local: hit.local ?? false,
          } as never;
        },
      },
      resolveAccountSession: async (req) => {
        const raw = req.headers.get("cookie")?.replace(/^session=/, "") ?? "";
        if (!raw) throw new Error("missing");
        return makeSession(raw);
      },
      lookupUserDisplayName: async (userId) => {
        if (withdrawDuringLookup) {
          delete servedByPub["c".repeat(64)];
        }
        return userId === "ben" ? "Ben" : null;
      },
      publicOrigin: VIEWER,
      hasExchangeKey: (req) => req.headers.get("x-dohc-relay-exchange-key") === EXCHANGE,
      limiter: new TokenBucketLimiter(50, 50, 100),
      nowMs: () => 50,
    });

    const call = async (
      body: unknown,
      options: { as?: string; headers?: Record<string, string | null> } = {},
    ) => {
      const headers = new Headers({
        cookie: `session=${options.as ?? "ana:s1:browser"}`,
        origin: VIEWER,
        "x-dohc-relay-exchange-key": EXCHANGE,
        "content-type": "application/json",
      });
      for (const [k, v] of Object.entries(options.headers ?? {})) {
        if (v === null) headers.delete(k);
        else headers.set(k, v);
      }
      const res = await route(
        new Request(`http://relay.test${NAMED_APPS_PATH}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      ).catch((err) => errorResponse(err));
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    // Owner gets official tracker + reachable Member app calc, omitting hidden, non-dataset, & unreachable apps.
    const ownerRes = await call({ workspaceId: WORKSPACE });
    expect(ownerRes).toEqual({
      status: 200,
      body: {
        ok: true,
        workspaceId: WORKSPACE,
        apps: [
          {
            publicationId: "a".repeat(64),
            name: "tracker",
            kind: "workspace",
            authorName: null,
            url: `/s/apps/${WORKSPACE}/${"a".repeat(64)}`,
          },
          {
            publicationId: "c".repeat(64),
            name: "calc",
            kind: "member",
            authorName: "Ben",
            url: `/s/apps/${WORKSPACE}/${"c".repeat(64)}`,
          },
        ],
      },
    });
    for (const app of ownerRes.body.apps as Array<{ url: string }>) {
      expect(app.url).toMatch(/^\/s\/apps\/[A-Za-z0-9_-]{1,128}\/[a-f0-9]{64}$/);
    }

    // Workspaces with non-URL-safe IDs that /s/apps/:workspaceId/:publicationId cannot open return no broken links,
    // even when a reachable publication exists in that workspace.
    storage.workspaces.claim({ workspaceId: "ws:unsafe", ownerUserId: "ana", createdAtMs: 1 });
    storage.putBlob({
      workspaceId: "ws:unsafe",
      sha256: "6".repeat(64),
      content: Buffer.from("{}"),
      createdAtMs: 10,
    });
    const unsafePubId = "f".repeat(64);
    storage.tx(() => {
      storage.db
        .prepare(
          `INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
           VALUES (?, ?, ?, ?, 1)`,
        )
        .run("share-unsafe", "ws:unsafe", "ana", '{"kind":"workspace"}');
      storage.db
        .prepare(
          `INSERT INTO sync_relay_app_publications (
             publication_id, workspace_id, share_id, grant_id, grant_generation,
             owner_user_id, manifest_sha256, created_at_ms, active, authority_revision, audience
           ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 10, 1, 1, 'workspace')`,
        )
        .run(unsafePubId, "ws:unsafe", "share-unsafe", "ana", "6".repeat(64));
    });
    servedByPub[unsafePubId] = { appRoot: "apps/unsafe", capabilities: [{ kind: "dataset" }] };
    const unsafeRes = await call({ workspaceId: "ws:unsafe" });
    expect(unsafeRes).toEqual({
      status: 200,
      body: { ok: true, workspaceId: "ws:unsafe", apps: [] },
    });

    // Member with whole-workspace grant gets the same reachable apps, and member auth carries grantId.
    seenAuths.length = 0;
    const memberRes = await call({ grantId: "ben-member-grant" }, { as: "ben:s2:browser" });
    expect(memberRes.status).toBe(200);
    expect(memberRes.body.apps).toEqual(ownerRes.body.apps);
    expect(seenAuths.length).toBeGreaterThan(0);
    expect(seenAuths.every((a) => a.grantId === "ben-member-grant")).toBe(true);

    // A Member app withdrawn while display names are resolving is omitted from the response.
    withdrawDuringLookup = true;
    const afterWithdraw = await call({ workspaceId: WORKSPACE });
    expect(afterWithdraw.status).toBe(200);
    expect(
      (afterWithdraw.body.apps as Array<{ publicationId: string }>).map((a) => a.publicationId),
    ).toEqual(["a".repeat(64)]);
    withdrawDuringLookup = false;

    // Non-owner using workspaceId, redeemed link grant, phone session, wrong origin, or fenced account -> 404.
    expect((await call({ workspaceId: WORKSPACE }, { as: "ben:s2:browser" })).status).toBe(404);
    expect((await call({ grantId: "redeemed-link-grant" }, { as: "ben:s2:browser" })).status).toBe(
      404,
    );
    expect((await call({ workspaceId: WORKSPACE }, { as: "ana:s1:phone" })).status).toBe(404);
    expect(
      (await call({ workspaceId: WORKSPACE }, { headers: { origin: "https://evil.test" } })).status,
    ).toBe(404);
    fenceAccount(storage, "k".repeat(32), "ana", "ana@dohc.test");
    expect((await call({ workspaceId: WORKSPACE })).status).toBe(404);
  });
});
