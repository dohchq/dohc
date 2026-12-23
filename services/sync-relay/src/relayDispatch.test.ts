import { afterAll, expect, it } from "vitest";
import { parseRoute } from "./relayRoute";
import { RELAY_ROUTES } from "./relayRoutes";
import {
  claimWorkspace,
  closeTestStorages,
  createShare,
  resolveTestAccountSession,
  testHandler,
  testStorage,
} from "./testing";

afterAll(async () => {
  await closeTestStorages();
});

const WS = "ws-owned";
const SHA = "a".repeat(64);
const DATASET = "00000000-0000-4000-8000-000000000000";

type RouteName = keyof typeof RELAY_ROUTES;
type RouteOfTier<T> = {
  [K in RouteName]: (typeof RELAY_ROUTES)[K]["tier"] extends T ? K : never;
}[RouteName];

// One sample per route whose tier makes dispatch check ownership. A new one must add its path.
const OWNER_TIER_SAMPLES: Record<RouteOfTier<"owner" | "desktop-owner">, string> = {
  "owner-collection-writes": `/sync/${WS}/collection-writes/grant-0`,
  "large-files": `/sync/${WS}/files`,
  "large-file": `/sync/${WS}/files/${SHA}`,
  "blob-have": `/sync/${WS}/blobs/have`,
  blob: `/sync/${WS}/blobs/${SHA}`,
  gc: `/sync/${WS}/maintenance/gc`,
  log: `/sync/${WS}/log`,
  "log-coordinate": `/sync/${WS}/log/origin-1/3`,
  bootstrap: `/sync/${WS}/bootstrap`,
  epoch: `/sync/${WS}/epoch`,
  presence: `/sync/${WS}/presence`,
  keys: `/sync/${WS}/keys`,
  "shares-create": `/sync/${WS}/shares`,
  "canvas-shares-create": `/sync/${WS}/canvas-shares`,
  "share-link-create-atomic": `/sync/${WS}/shares/links`,
  "share-link-create": `/sync/${WS}/shares/share-0/links`,
  "workspace-proposals": `/sync/${WS}/proposals`,
  "workspace-proposal": `/sync/${WS}/proposals/prop-1`,
  "workspace-proposal-op": `/sync/${WS}/proposals/prop-1/ops/0`,
  "workspace-proposal-settle": `/sync/${WS}/proposals/prop-1/accept`,
  "workspace-secrets": `/sync/${WS}/secrets`,
  "workspace-secret": `/sync/${WS}/secrets/API_KEY`,
  "workspace-webhooks": `/sync/${WS}/webhooks`,
  "workspace-webhook": `/sync/${WS}/webhooks/hook-1`,
  "workspace-webhook-rotate": `/sync/${WS}/webhooks/hook-1/rotate`,
  "workspace-http-approvals": `/sync/${WS}/webhooks/http-approvals`,
  "workspace-outbound-dispatch": `/sync/${WS}/webhooks/outbound-dispatch`,
};

// One sample per route whose tier takes a Bearer for its workspace. Its handler checks standing.
const BEARER_TIER_SAMPLES: Record<RouteOfTier<"bearer">, string> = {
  dataset: `/sync/${WS}/datasets`,
  "dataset-replica": `/sync/${WS}/datasets/${DATASET}/replica/page`,
  "owner-app-publication": `/sync/${WS}/app-publications`,
  "owner-app-responses": `/sync/${WS}/app-responses/grant-0`,
  "owner-app-users": `/sync/${WS}/app-users/share-0`,
  "automation-presses": `/sync/${WS}/automation-presses`,
  "automation-host": `/sync/${WS}/automation-host`,
  "automation-server": `/sync/${WS}/automation-server/runs`,
  "held-documents": `/sync/${WS}/held-documents`,
  "live-pauses": `/sync/${WS}/live-pauses`,
  "live-notes": `/sync/${WS}/live-notes`,
  "workspace-name": `/sync/workspaces/${WS}/name`,
};

const CALLERS = {
  stranger: "Bearer user:stranger",
  member: "Bearer user:mem",
  recipient: "Bearer user:ana",
};

it("samples exactly the routes whose tier checks ownership or the workspace's Bearer, each by its own path", () => {
  const ofTier = (...tiers: string[]) =>
    Object.entries(RELAY_ROUTES)
      .filter(([, { tier }]) => tiers.includes(tier))
      .map(([name]) => name)
      .sort();
  expect(Object.keys(OWNER_TIER_SAMPLES).sort()).toEqual(ofTier("owner", "desktop-owner"));
  expect(Object.keys(BEARER_TIER_SAMPLES).sort()).toEqual(ofTier("bearer"));
  for (const [name, path] of Object.entries({ ...OWNER_TIER_SAMPLES, ...BEARER_TIER_SAMPLES })) {
    expect(parseRoute({ url: `http://relay.test${path}` }).route).toBe(name);
  }
});

it("refuses a stranger, a member and a share recipient exactly like a workspace that doesn't exist", async () => {
  const storage = await testStorage();
  const h = testHandler(storage, {
    resolveAccountSession: resolveTestAccountSession,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
  });
  await claimWorkspace(h, "owner", WS);
  await createShare(h, "owner", WS, { paths: ["trip"], recipientUserId: "ana", access: "edit" });
  const invite = await h(
    new Request(`http://relay.test/sync/${WS}/members/invites`, {
      method: "POST",
      headers: { authorization: "Bearer user:owner", "content-type": "application/json" },
      body: JSON.stringify({ email: "mem@dohc.test", workspaceName: "Community" }),
    }),
  );
  expect(invite.status).toBe(200);
  const memberShares = await h(
    new Request("http://relay.test/sync/shares", { headers: { authorization: CALLERS.member } }),
  );
  expect(await memberShares.text()).toContain(`"selector":{"kind":"workspace","role":"member"}`);

  const answer = async (path: string, method: string, authorization: string) => {
    const response = await h(
      new Request(`http://relay.test${path}`, {
        method,
        headers: { authorization, "content-type": "application/json" },
        ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}),
      }),
    );
    return `${response.status} ${await response.text()}`;
  };
  const admitted: string[] = [];
  for (const [route, path] of Object.entries({ ...OWNER_TIER_SAMPLES, ...BEARER_TIER_SAMPLES })) {
    for (const [caller, authorization] of Object.entries(CALLERS)) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        const actual = await answer(path!, method, authorization);
        const missing = await answer(path!.replace(WS, "ws-missing"), method, authorization);
        const status = Number(actual.slice(0, 3));
        // A 5xx is a crash, not a refusal.
        if (actual !== missing || status < 400 || status >= 500)
          admitted.push(`${route} ${caller} ${method}: ${actual} (missing: ${missing})`);
      }
    }
  }
  expect(admitted).toEqual([]);
  await h.dispose();
});
