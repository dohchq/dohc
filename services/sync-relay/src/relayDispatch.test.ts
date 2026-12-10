import { afterAll, expect, it } from "vitest";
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

type RouteName = keyof typeof RELAY_ROUTES;
type OwnerTierRoute = {
  [K in RouteName]: (typeof RELAY_ROUTES)[K]["tier"] extends "owner" | "desktop-owner" ? K : never;
}[RouteName];

// One sample per route whose tier makes dispatch check ownership. A new one must add its path.
const OWNER_TIER_SAMPLES: Record<OwnerTierRoute, string> = {
  "owner-collection-writes": `/sync/${WS}/collection-writes/grant-0`,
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

// Tier `handler` routes whose handlers check ownership themselves.
const SELF_CHECKED_SAMPLES: Partial<Record<RouteName, string>> = {
  "owner-app-publication": `/sync/${WS}/app-publications`,
  "owner-app-responses": `/sync/${WS}/app-responses/grant-0`,
  "automation-host": `/sync/${WS}/automation-host`,
  "automation-server": `/sync/${WS}/automation-server/runs`,
  "held-documents": `/sync/${WS}/held-documents`,
  "live-pauses": `/sync/${WS}/live-pauses`,
  "live-notes": `/sync/${WS}/live-notes`,
};

const CALLERS = {
  stranger: "Bearer user:stranger",
  member: "Bearer user:mem",
  recipient: "Bearer user:ana",
};

it("samples exactly the routes whose tier checks ownership", () => {
  const ownerTier = Object.entries(RELAY_ROUTES)
    .filter(([, { tier }]) => tier === "owner" || tier === "desktop-owner")
    .map(([name]) => name);
  expect(Object.keys(OWNER_TIER_SAMPLES).sort()).toEqual(ownerTier.sort());
  for (const name of Object.keys(SELF_CHECKED_SAMPLES)) {
    expect(RELAY_ROUTES[name as RouteName].tier).toBe("handler");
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
  for (const [route, path] of Object.entries({ ...OWNER_TIER_SAMPLES, ...SELF_CHECKED_SAMPLES })) {
    for (const [caller, authorization] of Object.entries(CALLERS)) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        const actual = await answer(path!, method, authorization);
        const missing = await answer(path!.replace(WS, "ws-missing"), method, authorization);
        if (actual !== missing || Number(actual.slice(0, 3)) < 400)
          admitted.push(`${route} ${caller} ${method}: ${actual} (missing: ${missing})`);
      }
    }
  }
  expect(admitted).toEqual([]);
  await h.dispose();
});
