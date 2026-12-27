import { inspect } from "node:util";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { DiscussionActivityHub } from "../../sync-relay/src/discussionActivity";
import {
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  linkSecret,
  RELAY_EXCHANGE_KEY,
  request,
  testHandler,
  testStorage,
} from "../../sync-relay/src/testing";
import {
  authorizePath,
  pkce,
  registeredClient,
  signInAgent,
  tokenRequest,
  type ShareWebSend,
} from "./mcpSignIn.test-helper";
import {
  browser,
  CookieJar,
  formField,
  listening,
  pagePost,
  personalResource,
  signInBrowser,
  signInPersonalAgent,
  TestAccounts,
  type TestAccount,
} from "./mcpPersonalSignIn.test-helper";
import { createShareWebApplication } from "./server";

const HOST = "share.example.test",
  ORIGIN = `https://${HOST}`;
const NOW = 10_000;
const ADA: TestAccount = {
  userId: "ada",
  name: "Ada",
  email: "ada@example.test",
  password: "ada password",
};
const BEN: TestAccount = {
  userId: "ben",
  name: "Ben",
  email: "ben@example.test",
  password: "ben password",
};
const TRIP = "trip",
  FUNDRAISER = "fundraiser",
  GARDEN = "garden";
const TOOLS_LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const relays: Array<ReturnType<typeof testHandler>> = [];
afterEach(async () => {
  await Promise.all(relays.splice(0).map((relay) => relay.dispose()));
  await closeTestStorages();
});

function reachOf(html: string): Record<string, { offered: string[]; selected: string | null }> {
  const reach: Record<string, { offered: string[]; selected: string | null }> = {};
  for (const [, workspaceId, value, checked] of html.matchAll(
    /<input type="radio" id="w-\d+-[a-z]+" name="w:([^"]+)" value="([a-z]+)"( checked)?/gu,
  )) {
    const choice = (reach[workspaceId!] ??= { offered: [], selected: null });
    choice.offered.push(value!);
    if (checked) choice.selected = value!;
  }
  return reach;
}

async function stack() {
  const storage = await testStorage();
  const accounts = new TestAccounts(ORIGIN, [ADA, BEN]);
  const relay = testHandler(storage, {
    nowMs: () => NOW,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    credentialFence: accounts,
    resolveAccountSession: accounts.resolveAccountSession,
    discussionActivity: new DiscussionActivityHub(),
  });
  relays.push(relay);
  await listening(relay, accounts);
  await claimWorkspace(relay, ADA.userId, TRIP);
  await claimWorkspace(relay, ADA.userId, FUNDRAISER);
  await claimWorkspace(relay, BEN.userId, GARDEN);
  const app = createShareWebApplication({
    relayUrl: "https://relay.example.test",
    publicRelayUrl: "https://relay.example.test",
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicHosts: new Set([HOST]),
    nowMs: () => NOW,
    fetchRelay: relay,
    accountAuth: { publicOrigin: ORIGIN, upstreamUrl: "https://accounts.example.test" },
    fetchAuth: accounts.fetchAuth,
  });
  const send: ShareWebSend = (path, init = {}) =>
    app.handle(new Request(ORIGIN + path, { ...init, headers: { host: HOST, ...init.headers } }));
  const mcp = (path: string, token?: string) =>
    send(path, {
      method: "POST",
      body: TOOLS_LIST,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });

  async function open(jar: CookieJar, workspaceId: string) {
    const as = browser(send, jar);
    const clientId = await registeredClient(send, "Trip helper");
    const { challenge } = pkce();
    let page = await as(
      authorizePath({
        clientId,
        resource: personalResource(ORIGIN, workspaceId),
        challenge,
        state: "consent",
      }),
    );
    let html = await page.text();
    if (html.includes('action="/oauth/authorize/sign-in"')) {
      page = await signInBrowser(as, ORIGIN, html, ADA);
      html = await page.text();
    }
    return { as, page, html };
  }

  function choose(as: ShareWebSend, html: string, fields: Record<string, string>) {
    return as(
      "/oauth/authorize/agent",
      pagePost(ORIGIN, {
        request: formField(html, "request") ?? "",
        secret: formField(html, "secret") ?? "",
        return: formField(html, "return") ?? "",
        ...fields,
      }),
    );
  }

  return {
    send,
    mcp,
    open,
    choose,
    accounts,
    async shareLinkSecret() {
      const shareId = await createShare(relay, ADA.userId, TRIP, {
        recipientUserId: "seed-recipient",
        paths: ["docs"],
      });
      const created = await relay(
        request(ADA.userId, `/sync/${TRIP}/shares/${shareId}/links`, jsonBody({ access: "view" })),
      );
      expect(created.status).toBe(200);
      return linkSecret((await json(created)).url);
    },
  };
}

it("starts the address's workspace at Edit and every other at None, and offers None, View, Comment and Edit", async () => {
  const s = await stack();
  const { page, html } = await s.open(new CookieJar(), FUNDRAISER);
  expect(page.status).toBe(200);
  expect(reachOf(html)).toEqual({
    [TRIP]: { offered: ["none", "view", "comment", "edit"], selected: "none" },
    [FUNDRAISER]: { offered: ["none", "view", "comment", "edit"], selected: "edit" },
  });
  expect(html).toContain("Edit also changes Collections, but no other files.");
  expect(html).not.toContain(GARDEN);
  // With no agent signed in yet, there is no one to choose.
  expect(html).not.toContain("Who it is");
});

it("asks a browser that signed in before the password last changed to sign in again before it allows", async () => {
  const s = await stack();
  const { as, html } = await s.open(new CookieJar(), TRIP);
  s.accounts.changePassword(ADA.userId);
  const allowed = await s.choose(as, html, {
    as: "new",
    name: "Trip helper",
    [`w:${TRIP}`]: "comment",
    decision: "allow",
  });
  expect(allowed.status).toBe(200);
  const page = await allowed.text();
  expect(page).toContain("<h1>Sign in to dohc</h1>");
  expect(page).toContain(
    '<a class="link" href="/account/forgot-password">Forgot your password?</a>',
  );
  expect(page).toContain(
    "This browser signed in before your password last changed. Sign in again.",
  );
  expect(page).not.toContain('type="radio"');
});

it("never accepts one family's token at the other's address, nor a personal token at another workspace's", async () => {
  const s = await stack();
  const personal = await signInPersonalAgent({
    send: s.send,
    origin: ORIGIN,
    workspaceId: TRIP,
    account: ADA,
  });
  const link = await signInAgent(s.send, ORIGIN, await s.shareLinkSecret());
  const personalPath = new URL(personal.resource).pathname,
    linkPath = new URL(link.resource).pathname;
  const refused = (path: string) => [
    401,
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource${path}", error="invalid_token"`,
  ];
  const crossed = [
    [personal.accessToken, linkPath],
    [link.accessToken, personalPath],
    [personal.accessToken, `/mcp/agent/w/${FUNDRAISER}`],
  ] as const;
  for (const [token, path] of crossed) {
    const answer = await s.mcp(path, token);
    expect([answer.status, answer.headers.get("www-authenticate")], path).toEqual(refused(path));
  }
  for (const [agent, resource] of [
    [personal, link.resource],
    [link, personal.resource],
  ] as const) {
    const refreshed = await tokenRequest(s.send, {
      grant_type: "refresh_token",
      client_id: agent.clientId,
      refresh_token: agent.refreshToken,
      resource,
    });
    expect([refreshed.status, await refreshed.json()]).toEqual([400, { error: "invalid_grant" }]);
  }
  expect((await s.mcp(linkPath, link.accessToken)).status).toBe(200);
  expect((await s.mcp(personalPath, personal.accessToken)).status).toBe(200);
});

it("keeps the personal address, its tokens and the password out of the logs", async () => {
  const logged: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(
        args.map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 6 }))).join(" "),
      );
    });
  }
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const s = await stack();
  const agent = await signInPersonalAgent({
    send: s.send,
    origin: ORIGIN,
    workspaceId: TRIP,
    account: ADA,
  });
  const path = new URL(agent.resource).pathname;
  await s.mcp(path);
  await s.mcp(path, agent.accessToken);
  await s.mcp(path, "D".repeat(43));
  await tokenRequest(s.send, {
    grant_type: "refresh_token",
    client_id: agent.clientId,
    refresh_token: agent.refreshToken,
    resource: agent.resource,
  });
  for (const secret of [path, agent.accessToken, agent.refreshToken, ADA.password])
    expect(logged.join("\n")).not.toContain(secret);
});
