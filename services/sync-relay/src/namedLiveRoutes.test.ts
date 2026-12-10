import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, createHmac } from "node:crypto";
import {
  UnauthorizedError,
  type ResolveAccountSession,
  type StoredAccountSession,
} from "@dohc/workspace-auth/session";
import { createLiveTickets } from "./liveTickets.js";
import { createLiveHostReports } from "./namedLiveHostReports";
import { createPhoneMemberLiveSessions } from "./phonePages";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  json,
  jsonBody,
  request,
  sequenced,
  testHandler,
} from "./testing";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { observeRelayWrites } from "./relayWriteChanges";
import { WORKSPACE_SHARE_SELECTOR_JSON } from "./storage/workspaceMembers";
import type { StorageContext } from "./storage/context.js";
import { createLiveConnectionAdmission } from "./liveConnectionAdmission";
import { once } from "node:events";
import * as Y from "yjs";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type LiveRooms } from "./liveRoom.js";
import { createLiveFrameSession, type LiveFrame } from "@dohc/live-session-contract/live-frame";
import { createLiveMarkdownJournalValidator } from "@dohc/ydoc-projection/live-journal-validation";
import { createNamedLiveRoutes } from "./namedLiveRoutes.js";
import { hashLinkBearer, hashLinkProfileSecret } from "./linkSecurity.js";
import { createNamedLiveProvider } from "@dohc/ydoc-projection/named-live-provider";
import { type NamedFrameNativeHost } from "./namedLiveFrameHost.js";
import { audience, binding, host, key, scope, seedLinkAgent } from "./liveTickets.test-helper.js";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import type { LiveAuthorContext } from "@dohc/live-session-contract";

import {
  fixture,
  relayHost,
  frames,
  bounds,
  policy,
  limits,
  cleanups,
  phoneState,
  phoneScope,
  phoneHeaders,
  browserHeaders,
  browserScope,
  openProductionSync,
} from "./namedLiveRoutes.test-helper";

it("refuses desktop cross-account, scope, Origin, cookie, and host changes", async () => {
  const f = await fixture(limits, false, undefined, false, true);
  const body = { shareId: scope.shareId, path: binding.currentPath };
  for (const headers of [
    { authorization: "Bearer other-token" },
    { origin: "https://evil.test" },
    { cookie: "account=reader" },
    { host: "evil.test" },
  ] as Record<string, string>[]) {
    expect((await f.post("/sync/live/desktop-open", body, "", headers)).status).toBe(404);
  }
  for (const path of ["other/a.md", "docs/missing.md", "docs/a.excalidraw", "../docs/a.md"]) {
    expect((await f.post("/sync/live/desktop-open", { ...body, path })).status).toBe(404);
  }
  const ticket = await f.mint();
  expect(
    await f.connect(ticket.token, "", { authorization: "Bearer other-token" }).status,
  ).not.toBe(101);
  expect(await f.connect(ticket.token, "", { origin: "https://evil.test" }).status).not.toBe(101);
  expect(await f.connect(ticket.token, "", { cookie: "account=reader" }).status).not.toBe(101);
  expect(await f.connect(ticket.token).status).toBe(101);
});

/** An edit any note takes, whatever its format: these fixtures host a note with no body yet. */
function writeLine(doc: Y.Doc, text: string) {
  doc.getMap("frontmatter").set("line", text);
}

afterEach(async () => {
  const owned = cleanups.splice(0).reverse();
  vi.restoreAllMocks();
  for (const cleanup of owned) await cleanup();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([false, true])(
  "mints through actual HTTP auth and redeems once before exposing only live frames; link=%s",
  async (link) => {
    const f = await fixture(limits, link),
      minted = await f.mint();
    expect(Object.keys(minted).sort()).toEqual(
      link ? ["expiresAtMs", "publicPrincipalId", "token"] : ["expiresAtMs", "token"],
    );
    if (link) {
      const publicId = minted.publicPrincipalId;
      expect(publicId).toMatch(/^public_/);
      expect(
        f.raw.prepare("SELECT public_principal_id FROM sync_relay_app_public_principals").get(),
      ).toEqual({ public_principal_id: publicId });
      expect((await f.mint()) as Record<string, unknown>).toMatchObject({
        publicPrincipalId: publicId,
      });
    }
    const browser = f.connect(minted.token);
    expect(await browser.status).toBe(101);
    await browser.until(() => browser.received.some((frame) => frame.kind === "welcome"));
    expect(browser.ws.protocol).toBe("dohc-live-v1");
    expect(browser.received[0]).toMatchObject({ kind: "welcome", hostEpoch: host.hostEpoch });
    expect(JSON.stringify(browser.received)).not.toContain("never-send-native-handle");
    expect(JSON.stringify(browser.received)).not.toContain("registrationId");
    expect(
      f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get(),
    ).toEqual({ redeemed_at_ms: 1000 });
    expect(await f.connect(minted.token).status).toBe(404);
  },
);

it.each(["anonymous", "account=other"])(
  "refuses %s on HTTP and WebSocket without consuming the valid ticket",
  async (cookie) => {
    const f = await fixture(),
      minted = await f.mint();
    expect(
      (
        await f.post(
          "/sync/live/named-tickets",
          { discriminator: f.discriminator, objectId: binding.objectId },
          cookie,
        )
      ).status,
    ).toBe(404);
    expect(await f.connect(minted.token, cookie).status).toBe(404);
    expect(
      f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get(),
    ).toEqual({ redeemed_at_ms: null });
    expect(await f.connect(minted.token).status).toBe(101);
  },
);

it.each<Record<string, string>>([
  { origin: "https://foreign.example" },
  { "x-dohc-relay-exchange-key": "wrong" },
  { host: "foreign.example" },
])("rejects untrusted forwarded route headers %j", async (headers) => {
  const f = await fixture(),
    minted = await f.mint();
  expect(
    (
      await f.post(
        "/sync/live/named-tickets",
        { discriminator: f.discriminator, objectId: binding.objectId },
        "account=reader",
        headers,
      )
    ).status,
  ).toBe(404);
  expect(await f.connect(minted.token, "account=reader", headers).status).toBe(404);
  expect(f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get()).toEqual(
    { redeemed_at_ms: null },
  );
});

it("checks standing again when native capture finishes after a grant change", async () => {
  const f = await fixture(),
    minted = await f.mint(),
    entered = deferred<void>(),
    resume = deferred<void>();
  let calls = 0;
  f.captureNative.mockImplementation(async () => {
    if (++calls === 2) {
      entered.resolve();
      await resume.promise;
    }
    return f.native;
  });
  const browser = f.connect(minted.token);
  await entered.promise;
  f.raw.exec("UPDATE sync_relay_share_grants SET generation=generation+1");
  resume.resolve();
  expect(await browser.status).toBe(404);
  expect(f.native.client.openLiveAppliedSync).not.toHaveBeenCalled();
});

it("never accepts browser identity fields or mismatched trusted share scope", async () => {
  const f = await fixture();
  expect(
    (
      await f.post("/sync/live/named-tickets", {
        discriminator: f.discriminator,
        objectId: binding.objectId,
        userId: scope.userId,
      })
    ).status,
  ).toBe(404);
  expect(
    f.storage.resolveLiveObjectHostBinding({ ...scope, shareId: "other-share" }, binding.objectId),
  ).toMatchObject({ kind: "refused", reason: "not-authorized" });
  expect(f.storage.resolveLiveObjectHostBinding(scope, "missing-object")).toMatchObject({
    kind: "refused",
    reason: "stale-document",
  });
  expect(f.captureNative).not.toHaveBeenCalled();
});

it("keeps a link socket through bearer refresh and closes it on revocation", async () => {
  const f = await fixture(limits, true),
    minted = await f.mint(),
    browser = f.connect(minted.token);
  expect(await browser.status).toBe(101);
  await browser.until(() => browser.received.some((frame) => frame.kind === "welcome"));
  const principal = f.raw
    .prepare("SELECT principal_id,display_name FROM sync_relay_link_principals")
    .get()!;
  expect(principal.display_name).toBeNull();
  const serialized = JSON.stringify({
    frames: browser.received,
    ticket: f.raw.prepare("SELECT * FROM sync_relay_live_session_tickets").get(),
  });
  for (const secret of [
    f.bearer,
    f.profile,
    hashLinkBearer(f.bearer, key),
    hashLinkProfileSecret(f.profile, key),
  ])
    expect(serialized).not.toContain(secret);
  const old = f.storage.findLinkSessionByCapabilityHash(hashLinkBearer(f.bearer, key))!;
  expect(
    f.storage.replaceLinkSession({
      currentSession: old,
      session: {
        sessionId: old.sessionId,
        capabilityHash: hashLinkBearer("fresh", key),
        grantId: old.grantId,
        generation: old.generation,
        mintedAtMs: 1000,
        expiresAtMs: 70_000,
      },
      guard() {},
    }),
  ).toBe(true);
  f.changes.notifyWrite();
  expect(f.storage.findLinkSessionByCapabilityHash(old.capabilityHash)).toBeNull();
  expect(
    (
      await f.post("/sync/live/link-tickets", {
        discriminator: f.discriminator,
        objectId: binding.objectId,
      })
    ).status,
  ).toBe(404);
  const pong = once(browser.ws, "pong");
  browser.ws.ping("still-connected");
  await pong;
  const { provider, until } = await startProvider(browser);
  await until(() => provider.state().status === "live");
  expect(provider.state().binding?.workspaceId).toBe(`link:${scope.grantId}`);
  const closed = once(browser.ws, "close");
  f.storage.revokeShareGrant({ shareId: scope.shareId, grantId: scope.grantId, revokedAtMs: 1001 });
  f.changes.notifyWrite();
  await closed;
  expect(f.invalidated.signal.aborted).toBe(false);
  expect(
    f.raw.prepare("SELECT link_session_id FROM sync_relay_live_session_tickets").get(),
  ).toEqual({ link_session_id: old.sessionId });
});

it.each<Record<string, string>>([
  { authorization: "" },
  { "x-dohc-link-profile-secret": "" },
  { "x-dohc-link-profile-secret": Buffer.alloc(32, 9).toString("base64url") },
  { "x-dohc-relay-exchange-key": "forged" },
])(
  "refuses invalid private link credentials and origin without consuming a ticket: %j",
  async (headers) => {
    const f = await fixture(limits, true),
      minted = await f.mint();
    expect(
      (
        await f.post(
          "/sync/live/link-tickets",
          { discriminator: f.discriminator, objectId: binding.objectId },
          "anonymous",
          headers,
        )
      ).status,
    ).toBe(404);
    expect(await f.connect(minted.token, "anonymous", headers).status).toBe(404);
    expect(
      f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get(),
    ).toEqual({ redeemed_at_ms: null });
    expect(await f.connect(minted.token, "anonymous").status).toBe(101);
  },
);

type LinkFixture = Awaited<ReturnType<typeof fixture>>;
// The agent signed in nearly an hour ago: its token expires before a link holder's session (61 s).
const agentExpiresAtMs = 2000;
function linkAgent(f: LinkFixture, connectionId = "agent-connection") {
  const { workspaceId, shareId, grantId } = f.currentScope;
  return seedLinkAgent(f.raw, {
    connectionId,
    workspaceId,
    shareId,
    grantId,
    generation: 4,
    expiresAtMs: agentExpiresAtMs,
  });
}

it("refuses an agent's ticket for another MCP address, and a token for another link, without consuming its ticket", async () => {
  const f = await fixture(limits, true),
    agent = linkAgent(f);
  f.raw
    .exec(`INSERT INTO sync_relay_shares (share_id, workspace_id, granter_user_id, selector_json, created_at_ms)
      VALUES ('other-share', '${binding.workspaceId}', 'owner-1', '{"paths":["other"],"versionId":null}', 0);
    INSERT INTO sync_relay_share_grants (grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
      VALUES ('other-grant', 'other-share', 'link', NULL, NULL, 'edit', 1, 'active', 0, NULL, NULL)`);
  const other = seedLinkAgent(f.raw, {
    connectionId: "other-connection",
    workspaceId: binding.workspaceId,
    shareId: "other-share",
    grantId: "other-grant",
    generation: 1,
    expiresAtMs: agentExpiresAtMs,
  });
  const elsewhere = { ...agent.headers, "x-dohc-agent-resource": `${audience}/mcp/s/elsewhere` };
  const ticket = { discriminator: f.discriminator, objectId: binding.objectId };
  for (const headers of [elsewhere, other.headers]) {
    f.useCredentials(headers);
    expect((await f.post("/sync/live/link-tickets", ticket)).status).toBe(404);
  }
  f.useCredentials(agent.headers);
  const minted = await f.mint();
  for (const headers of [elsewhere, other.headers]) {
    f.useCredentials(headers);
    expect(await f.connect(minted.token).status).toBe(404);
  }
  expect(f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get()).toEqual(
    { redeemed_at_ms: null },
  );
  f.useCredentials(agent.headers);
  expect(await f.connect(minted.token).status).toBe(101);
});

it("refuses an agent request that also sends a cookie, on the ticket and socket routes, without consuming its ticket", async () => {
  const f = await fixture(limits, true),
    agent = linkAgent(f);
  f.useCredentials(agent.headers);
  expect(
    (
      await f.post(
        "/sync/live/link-tickets",
        { discriminator: f.discriminator, objectId: binding.objectId },
        "account=reader",
      )
    ).status,
  ).toBe(404);
  const minted = await f.mint();
  expect(await f.connect(minted.token, "account=reader").status).toBe(404);
  expect(f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get()).toEqual(
    { redeemed_at_ms: null },
  );
  expect(await f.connect(minted.token).status).toBe(101);
});

async function startProvider(browser: ReturnType<Awaited<ReturnType<typeof fixture>>["connect"]>) {
  const provider = createNamedLiveProvider({
    frames,
    maxPendingUpdateBytes: 4096,
    maxPendingUpdates: 4,
    maxDeliveryAttempts: 2,
  });
  const route = provider.connect({
    send: (bytes) =>
      new Promise<void>((resolve, reject) =>
        browser.ws.send(bytes, (error) => (error ? reject(error) : resolve())),
      ),
    close: () => browser.ws.terminate(),
  });
  const { encodeLiveFrame } = await import("@dohc/live-session-contract/live-frame");
  for (const frame of browser.received)
    void route.receive(encodeLiveFrame(frame, frames.receive.maxFrameBytes));
  browser.ws.on("message", (bytes) => {
    void route.receive(Buffer.from(bytes as Buffer));
  });
  const until = (check: () => boolean) =>
    check()
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const remove = provider.subscribe(() => {
            if (check()) {
              remove();
              resolve();
            }
          });
        });
  cleanups.push(async () => {
    provider.close();
    await route.settled();
    provider.doc.destroy();
  });
  await until(() => provider.state().membership !== null);
  return { provider, until };
}

it("opens the owner bearer route without a recipient, browser cookie, ticket, or exchange key", async () => {
  const f = await fixture(limits, false, undefined, true);
  f.raw.exec("DELETE FROM sync_relay_share_grants");
  const client = f.connect("", "", { cookie: "account=reader" });
  expect(await client.status).toBe(101);
  await client.until(() => client.received.some((frame) => frame.kind === "welcome"));
  expect(client.received[0]).toMatchObject({ kind: "welcome", hostEpoch: host.hostEpoch });
  expect(f.accountSession.mock.calls[0]![0].headers.get("cookie")).toBeNull();
  expect(
    f.raw.prepare("SELECT COUNT(*) AS count FROM sync_relay_live_session_tickets").get(),
  ).toEqual({ count: 0 });
});

it.each<Record<string, string>>([
  { authorization: "" },
  { authorization: "Bearer reader-token" },
  { authorization: "Bearer owner-phone-token" },
])(
  "refuses unauthenticated, non-owner, owner phone and foreign owner upgrades %j",
  async (headers) => {
    const f = await fixture(limits, false, undefined, true);
    expect(await f.connect("", "", headers).status).toBe(404);
    expect(f.captureNative).not.toHaveBeenCalled();
  },
);

describe("an owner's phone", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const phoneFixture = (rooms?: LiveRooms, production = false) => {
    phoneState.expiresAt = 8e12;
    return fixture(
      production ? selfHostLiveProfile().namedLive.transport : limits,
      false,
      undefined,
      true,
      false,
      production ? createLiveConnectionAdmission() : undefined,
      production ? 1 : 0,
      production ? 1 : 0,
      production,
      undefined,
      undefined,
      undefined,
      rooms,
    );
  };
  const mintPhone = async (f: Fixture, changed: Partial<typeof phoneScope> = {}) =>
    (await f.tickets.mint({ objectId: f.binding.objectId }, { ...phoneScope, ...changed }))!;

  it.each([
    ["a ticket for another sign-in", { sessionId: "other-session" }, phoneHeaders],
    ["an expired ticket", {}, phoneHeaders],
    ["a desktop that sends a ticket", {}, {}],
  ] as const)("refuses %s", async (name, changed, headers) => {
    const f = await phoneFixture();
    const { token } = await mintPhone(f, changed);
    if (name === "an expired ticket") f.setTime(31_000);
    expect(await f.connect(token, "", headers).status).toBe(404);
    expect(f.native.client.openLiveAppliedSync).not.toHaveBeenCalled();
  });

  describe("and browser", () => {
    const mintBrowser = (f: Fixture, changed: Partial<typeof browserScope> = {}) =>
      mintPhone(f, { ...browserScope, ...changed });

    const { cookie, origin } = browserHeaders;
    const key = browserHeaders["x-dohc-relay-exchange-key"];
    it.each<[string, Partial<typeof browserScope>, Record<string, string>]>([
      ["another account", {}, { ...browserHeaders, cookie: "account=browser:owner-2" }],
      ["a member", {}, { ...browserHeaders, cookie: `account=browser:${scope.userId}` }],
      ["a desktop's sign-in", {}, { ...browserHeaders, cookie: "account=reader" }],
      ["no cookie", {}, { origin, "x-dohc-relay-exchange-key": key }],
      ["another origin", {}, { ...browserHeaders, origin: "https://foreign.example" }],
      ["no origin", {}, { cookie, "x-dohc-relay-exchange-key": key }],
      [
        "a wrong exchange key",
        {},
        { ...browserHeaders, "x-dohc-relay-exchange-key": "x".repeat(54) },
      ],
      ["a ticket for the phone's sign-in", { sessionId: "phone-session" }, browserHeaders],
      [
        "a Bearer beside the cookie",
        {},
        { ...browserHeaders, authorization: "Bearer owner-token" },
      ],
    ])(
      "refuses %s as a missing workspace, and spends no ticket",
      async (_name, changed, headers) => {
        const f = await phoneFixture();
        const { token } = await mintBrowser(f, changed);
        expect(await f.connect(token, "", headers).status).toBe(404);
        expect(f.native.client.openLiveAppliedSync).not.toHaveBeenCalled();
        if (Object.keys(changed).length === 0)
          expect(await f.connect(token, "", browserHeaders).status).toBe(101);
      },
    );
  });
});

it.each([
  ["named", false, "docs/a.md", ["docs/a.md"]],
  ["link", true, "a.md", ["a.md"]],
] as const)(
  "closes a %s connection when its folder share narrows to the file, and reopening shows the new view",
  async (_kind, link, currentPath, selectorPaths) => {
    const f = await fixture(limits, link);
    f.raw
      .prepare("UPDATE sync_relay_shares SET selector_json=?")
      .run(JSON.stringify({ paths: ["docs"], versionId: null }));
    const first = f.connect((await f.mint()).token);
    expect(await first.status).toBe(101);
    const opened = await startProvider(first);
    await opened.until(() => opened.provider.state().status === "live");
    expect(opened.provider.state().binding).toMatchObject({
      currentPath: "docs/a.md",
      selectorPaths: ["docs"],
    });
    const closed = once(first.ws, "close");
    f.raw
      .prepare("UPDATE sync_relay_shares SET selector_json=?")
      .run(JSON.stringify({ paths: [binding.currentPath], versionId: null }));
    f.changes.notifyWrite();
    await closed;
    expect(f.native.invalidated.aborted).toBe(false);
    const second = f.connect((await f.mint()).token);
    expect(await second.status).toBe(101);
    const reopened = await startProvider(second);
    await reopened.until(() => reopened.provider.state().status === "live");
    expect(reopened.provider.state().binding).toMatchObject({
      currentPath,
      selectorPaths,
      objectId: binding.objectId,
    });
  },
);

it.each(["view", "comment"] as const)(
  "keeps %s recipients out of desktop admission and named live frames",
  async (access) => {
    const f = await fixture(limits, false, undefined, false, true),
      minted = await f.mint();
    f.raw.prepare("UPDATE sync_relay_share_grants SET access=?").run(access);
    const response = await f.post("/sync/live/desktop-open", {
      shareId: scope.shareId,
      path: binding.currentPath,
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false });
    expect(await f.connect(minted.token).status).not.toBe(101);
    expect(f.native.client.openLiveAppliedSync).not.toHaveBeenCalled();
  },
);

// A person in the owner's workspace opens a live document through the
// workspace share. The relay checks the path with the workspace file reach
// and admits only Edit.
it("admits a workspace member at Edit for a reached path, and refuses View, Comment and a path outside reach", async () => {
  const f = await fixture(limits, false, undefined, false, true);
  const relay = testHandler(f.storage);
  const owner = (path: string, body: Record<string, unknown>) =>
    relay(request("owner-1", `/sync/${scope.workspaceId}${path}`, jsonBody(body)));
  const invited = await owner("/members/invites", {
    email: "reader-1@dohc.test",
    workspaceName: "Docs",
  });
  expect(invited.status, await invited.clone().text()).toBe(200);
  const shares = await json(await relay(request("reader-1", "/sync/shares")));
  const shareId = (shares.received as Array<{ shareId: string; selector: { kind?: string } }>).find(
    (row) => row.selector.kind === "workspace",
  )!.shareId;
  f.raw
    .prepare(`INSERT INTO sync_relay_object_moments (workspace_id, object_id, relay_seq, moment_id, version_id, path, blob_sha256, content_kind, byte_length, recorded_at_ms)
    VALUES (?, 'object-secret', 50, 'moment-secret', 'main', '.env/notes.md', ?, 'text', 1, 1)`)
    .run(scope.workspaceId, "c".repeat(64));
  const open = (path: string) => f.post("/sync/live/desktop-open", { shareId, path });

  for (const level of ["view", "comment"]) {
    expect((await owner("/members/level", { level })).status).toBe(200);
    expect((await open(binding.currentPath)).status).toBe(404);
  }
  expect((await owner("/members/level", { level: "edit" })).status).toBe(200);
  const admitted = await open(binding.currentPath);
  expect(admitted.status).toBe(200);
  const body = (await admitted.json()) as {
    shareId: string;
    path: string;
    discriminator: string;
    ticket: { token: string };
  };
  expect(body).toMatchObject({ shareId, path: binding.currentPath });
  expect(await f.connect(body.ticket.token, undefined, {}, "", body.discriminator).status).toBe(
    101,
  );
  expect((await open(".env/notes.md")).status).toBe(404);
});

it("rechecks no live connection for a Group's posts, and still closes the sockets a removal, a revocation or a lower level ends", async () => {
  const profile = selfHostLiveProfile(),
    admission = createLiveConnectionAdmission();
  const f = await fixture(
    profile.namedLive.transport,
    false,
    { maxSessions: 16, maxMembers: 16, maxSnapshotBytes: 4096 },
    false,
    false,
    admission,
    0,
    0,
    true,
    scope.workspaceId,
    scope.shareId,
    { people: 4, documents: 2 },
  );
  // The fixture's share becomes the workspace's membership, and its four Edit grants the members'.
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json = ? WHERE share_id = ?")
    .run(WORKSPACE_SHARE_SELECTOR_JSON, scope.shareId);
  f.raw
    .prepare(`INSERT INTO sync_relay_workspace_memberships (workspace_id, share_id, member_level, workspace_name, created_at_ms)
    VALUES (?, ?, 'edit', 'Fundraiser', 0)`)
    .run(scope.workspaceId, scope.shareId);
  for (let person = 1; person <= 4; person++) {
    f.raw
      .prepare(`INSERT INTO sync_relay_workspace_members (member_id, workspace_id, grant_id, user_id, email, role, state, invited_at_ms, joined_at_ms)
      VALUES (?, ?, ?, ?, NULL, 'member', 'active', 0, 0)`)
      .run("member-" + person, scope.workspaceId, "edit-" + person, "reader-" + person);
  }
  f.captureNative.mockImplementation(async (current?: LiveObjectBinding) => {
    const native = { ...current!, selectorPaths: [current!.currentPath] };
    return {
      ...f.native,
      binding: native,
      client: {
        openLiveAppliedSync: async () => ({
          binding: native,
          hostVector: Buffer.from([0]),
          missingStateUpdate: Buffer.from([0, 0]),
          observedLocalYDocHeadSequence: 100,
          position: { eventCount: 0, journalCursor: 0, evidenceDigest: "ab".repeat(32) },
        }),
        readNextLiveApplied: async () => null,
        readLiveApplicationAck: async () => null,
      },
    } as NamedFrameNativeHost;
  });
  const sockets = new Map<number, ReturnType<typeof f.connect>>();
  for (let person = 1; person <= 4; person++) {
    const peer = await f.peer(person, ((person - 1) % 2) + 1),
      socket = peer.connect((await peer.mint()).token);
    expect(await socket.status).toBe(101);
    await openProductionSync(f, socket);
    sockets.set(person, socket);
  }
  await vi.waitFor(() => expect(f.changes.listenerCount()).toBe(8));
  // As a delivering host wires them.
  const stop = observeRelayWrites(f.storage, (documents) => f.changes.notifyWrite(documents));
  cleanups.push(async () => stop());
  const workspaceId = scope.workspaceId,
    threadId = "t".repeat(26);
  const append = (ops: Parameters<typeof sequenced>[0], originId = "member-desktop") =>
    f.storage.appendLogBatch({
      workspaceId,
      originId,
      ops: sequenced(ops, f.storage.maxOriginSeq(workspaceId, originId) + 1).map(
        ({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) }),
      ),
    });
  append(
    [
      chatChannelCreate("c".repeat(26), {
        kind: "channel",
        name: "Events",
        type: "both",
        folderPath: "events",
      }),
      chatThreadCreate(threadId, "c".repeat(26)),
    ],
    "owner-desktop",
  );
  await new Promise((resolve) => setImmediate(resolve));
  let posted = 0;
  const post = () =>
    append([
      chatMessageAppend(`post-${++posted}`, threadId, "See you at 6", {
        authorUserId: "reader-1",
        authorDisplayName: "Sam",
        parentMessageId: posted > 1 ? "post-1" : undefined,
      }),
    ]);
  const resolve = f.storage.resolveCurrentLiveDocumentBinding.bind(f.storage);
  const rechecks = vi
    .spyOn(f.storage, "resolveCurrentLiveDocumentBinding")
    .mockImplementation((input, activation) => resolve(input, activation));
  for (let count = 0; count < 3; count++) post();
  append([
    {
      opKind: "chat.reaction.set",
      payload: {
        reactionId: "r1",
        messageId: "post-1",
        threadId,
        emoji: "+1",
        authorId: "reader-2",
        authorKind: "human",
        authorDisplayName: "Ana",
        state: "on",
        atMs: 5,
      },
    },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  expect(rechecks).not.toHaveBeenCalled();
  expect([...sockets.values()].every((socket) => socket.ws.readyState === WebSocket.OPEN)).toBe(
    true,
  );
  const open = (people: number[]) =>
    people.every((person) => sockets.get(person)!.ws.readyState === WebSocket.OPEN);
  post();
  expect(
    f.storage.removeWorkspaceMember({
      workspaceId,
      actorUserId: "owner-1",
      memberId: "member-1",
      nowMs: 10,
    }),
  ).toEqual({ ok: true });
  post();
  expect((await sockets.get(1)!.closed)[0]).not.toBe(1000);
  expect(open([2, 3, 4])).toBe(true);
  post();
  expect(
    f.storage.revokeShareGrant({ shareId: scope.shareId, grantId: "edit-2", revokedAtMs: 11 }).ok,
  ).toBe(true);
  post();
  expect((await sockets.get(2)!.closed)[0]).not.toBe(1000);
  expect(open([3, 4])).toBe(true);
  post();
  expect(
    f.storage.setWorkspaceMemberLevel({
      workspaceId,
      actorUserId: "owner-1",
      level: "comment",
      workspaceName: undefined,
      newShareId: () => "unused-share",
      nowMs: 12,
    }),
  ).toEqual({ ok: true });
  post();
  expect((await sockets.get(3)!.closed)[0]).not.toBe(1000);
  expect((await sockets.get(4)!.closed)[0]).not.toBe(1000);
  await vi.waitFor(() => expect(f.changes.listenerCount()).toBe(0));
}, 60_000);

describe("desktop account session standing", () => {
  const desktopSessionFixture = (routeLimits = limits) =>
    fixture(
      routeLimits,
      false,
      undefined,
      false,
      true,
      undefined,
      0,
      0,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );

  it("stops an open desktop socket immediately on stopSession and rejects upgrade if revoked during capture", async () => {
    const f = await desktopSessionFixture({ ...limits, idleTimeoutMs: 600 });
    const desktop = f.connect((await f.mint()).token);
    expect(await desktop.status).toBe(101);
    await desktop.until(() => desktop.received.some((frame) => frame.kind === "welcome"));
    f.routes.stopSession(scope.userId, `session-${scope.userId}`);
    await desktop.closed;
    expect(desktop.ws.readyState).toBe(WebSocket.CLOSED);

    f.captureNative.mockImplementationOnce(async () => {
      f.sessionRows.delete(`session-${scope.userId}`);
      return f.native;
    });
    const racing = f.connect((await f.mint()).token);
    expect(await racing.status).toBe(404);
  });

  it("closes a desktop socket when its sign-in expires, and not before", async () => {
    const f = await desktopSessionFixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expiresAtMs = Date.now() + 5_000;
      f.accountSession.mockResolvedValue({
        userId: scope.userId,
        sessionId: `session-${scope.userId}`,
        expiresAtMs,
        clientKind: "desktop",
      });
      f.sessionRows.set(`session-${scope.userId}`, {
        userId: scope.userId,
        expiresAtMs,
        clientKind: "desktop",
      });
      const desktop = f.connect((await f.mint()).token);
      expect(await desktop.status).toBe(101);
      await desktop.until(() => desktop.received.some((frame) => frame.kind === "welcome"));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(desktop.ws.readyState).toBe(WebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(1);
      await desktop.closed;
      expect(desktop.ws.readyState).toBe(WebSocket.CLOSED);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function pingOutcome(socket: ReturnType<Awaited<ReturnType<typeof fixture>>["connect"]>) {
  const pong = once(socket.ws, "pong").then(
    () => "pong",
    () => "error",
  );
  socket.ws.ping("keepalive");
  return Promise.race([pong, socket.closed.then(() => "closed")]);
}

it("closes a link editor on the gateway's first ping after its link session expires", async () => {
  const f = await fixture(limits, true),
    browser = f.connect((await f.mint()).token);
  expect(await browser.status).toBe(101);
  await browser.until(() => browser.received.some((frame) => frame.kind === "welcome"));
  expect(await pingOutcome(browser)).toBe("pong");
  // The fixture's link session expires at 61 s.
  vi.mocked(Date.now).mockReturnValue(61_000);
  expect(await pingOutcome(browser)).toBe("closed");
});

describe("a joined member's phone", () => {
  async function memberPhoneFixture(
    options: {
      routeLimits?: typeof limits;
      validate?: Parameters<typeof createNamedLiveRoutes>[0]["validate"];
      rooms?: LiveRooms;
    } = {},
  ) {
    const f = await fixture(options.routeLimits ?? limits, false, undefined, false, true);
    const phoneKey = createHmac("sha256", key).update("dohc-phone-named-live-ticket").digest();
    const phoneTickets = createLiveTickets({
      storage: f.storage,
      audience,
      key: phoneKey,
      hostReports: createLiveHostReports({
        storage: f.storage,
        captureNative: f.captureNative,
      }),
    });
    const phoneSessions = createPhoneMemberLiveSessions({
      storage: f.storage,
      maxSessions: 16,
      now: () => 1000,
    });
    const sessionRows = new Map<string, StoredAccountSession>([
      ["phone-1", { userId: scope.userId, expiresAtMs: 8e12, clientKind: "phone" }],
      ["phone-2", { userId: scope.userId, expiresAtMs: 8e12, clientKind: "phone" }],
      ["other-phone", { userId: "other-user", expiresAtMs: 8e12, clientKind: "phone" }],
    ]);
    const readSessions = vi.fn(
      async (ids: readonly string[]) =>
        new Map(
          ids.flatMap((id): Array<[string, StoredAccountSession]> => {
            const row = sessionRows.get(id);
            return row ? [[id, row]] : [];
          }),
        ),
    );
    const resolveAccountSession: ResolveAccountSession = vi.fn(async (req) => {
      const match = /^Bearer session:([\w-]+):([\w-]+):(phone|desktop|browser)$/u.exec(
        req.headers.get("authorization") ?? "",
      );
      if (!match) throw new UnauthorizedError();
      const row = sessionRows.get(match[2]!);
      return {
        userId: match[1]!,
        sessionId: match[2]!,
        expiresAtMs: row?.expiresAtMs ?? 8e12,
        clientKind: match[3] as "phone" | "desktop" | "browser",
      };
    });
    const phoneRoutes = createNamedLiveRoutes({
      kind: "named",
      phoneBearer: true,
      resolveAccountSession,
      accountSessions: { read: readSessions },
      phoneSessions,
      storage: f.storage,
      hosts: new Set([relayHost]),
      publicOrigin: audience,
      exchangeKey: "test-exchange-key-".repeat(3),
      limits: options.routeLimits ?? limits,
      frames,
      bounds,
      validate: options.validate ?? createLiveMarkdownJournalValidator(policy),
      tickets: phoneTickets,
      captureNative: f.captureNative,
      ...(options.rooms ? { rooms: options.rooms } : {}),
    });
    const server = createServer();
    server.on("upgrade", (req, socket, head) => {
      void phoneRoutes.handleUpgrade(req, socket, head).catch(() => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      phoneRoutes.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    async function mintMember(
      overrides: {
        userId?: string;
        sessionId?: string;
        objectId?: string;
        lineageClaimId?: string;
        path?: string;
      } = {},
    ) {
      const minted = (await phoneTickets.mint(
        { objectId: overrides.objectId ?? binding.objectId },
        {
          kind: "named",
          workspaceId: scope.workspaceId,
          shareId: scope.shareId,
          grantId: scope.grantId,
          userId: overrides.userId ?? scope.userId,
        },
      ))!;
      const created = phoneSessions.create({
        userId: overrides.userId ?? scope.userId,
        sessionId: overrides.sessionId ?? "phone-1",
        workspaceId: scope.workspaceId,
        shareId: scope.shareId,
        grantId: scope.grantId,
        objectId: overrides.objectId ?? binding.objectId,
        lineageClaimId: overrides.lineageClaimId ?? binding.lineageClaimId,
        path: overrides.path ?? binding.currentPath,
        token: minted.token,
        expiresAtMs: minted.expiresAtMs,
      })!;
      return { token: minted.token, discriminator: created.discriminator };
    }

    function connectPhone(
      token: string,
      discriminator: string,
      headers: Record<string, string> = {},
    ) {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/sync/live/phone?session=${discriminator}`,
        token ? ["dohc-live-v1", `dohc-live-ticket.${token}`] : ["dohc-live-v1"],
        {
          headers: {
            host: relayHost,
            authorization: `Bearer session:${scope.userId}:phone-1:phone`,
            ...headers,
          },
        },
      );
      cleanups.push(async () => {
        ws.terminate();
      });
      const frameSession = createLiveFrameSession("client", frames);
      const received: LiveFrame[] = [];
      let syncCursor: number | null = null;
      let resolveStatus!: (code: number) => void;
      const status = new Promise<number>((resolve) => {
        resolveStatus = resolve;
      });
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      ws.once("upgrade", () => resolveStatus(101));
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      });
      ws.on("error", () => {});
      ws.on("message", (data: Buffer) => {
        const decoded = frameSession.receive(new Uint8Array(data));
        received.push(decoded.value.frame);
        if (decoded.value.transfer?.value.begin.purpose === "initial-sync")
          syncCursor = decoded.value.transfer.value.begin.appliedThroughJournalCursor;
        decoded.value.transfer?.release();
        decoded.release();
      });
      const send = (frame: LiveFrame) => {
        const lease = frameSession.send(frame);
        ws.send(lease.value);
        lease.release();
      };
      const until = (predicate: () => boolean) =>
        vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 5_000, interval: 10 });
      return { ws, status, closed, received, send, until, syncCursor: () => syncCursor };
    }

    return {
      ...f,
      phoneTickets,
      phoneSessions,
      phoneRoutes,
      sessionRows,
      readSessions,
      resolveAccountSession,
      mintMember,
      connectPhone,
    };
  }

  it("opens on /sync/live/phone, isolates tickets across sessions/users/routes, rejects agent claims, and never leaks secrets", async () => {
    const f = await memberPhoneFixture();
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const { token, discriminator } = await f.mintMember();

    // Unknown discriminator fails before resolving account session.
    expect(await f.connectPhone(token, "unknown12345").status).toBe(404);
    expect(f.resolveAccountSession).not.toHaveBeenCalled();

    // Wrong phone session, wrong user, desktop/browser token, cookie, and desktop ticket are refused without consuming the valid session.
    expect(
      await f.connectPhone(token, discriminator, {
        authorization: `Bearer session:${scope.userId}:phone-2:phone`,
      }).status,
    ).toBe(404);
    expect(
      await f.connectPhone(token, discriminator, {
        authorization: "Bearer session:other-user:other-phone:phone",
      }).status,
    ).toBe(404);
    expect(
      await f.connectPhone(token, discriminator, {
        authorization: `Bearer session:${scope.userId}:phone-1:desktop`,
      }).status,
    ).toBe(404);
    expect(
      await f.connectPhone(token, discriminator, {
        cookie: "account=reader",
      }).status,
    ).toBe(404);
    const desktopTicket = await f.mint();
    expect(await f.connectPhone(desktopTicket.token, discriminator).status).toBe(404);
    // Phone ticket cannot redeem on the desktop route either.
    expect(await f.connect(token).status).toBe(404);

    // Valid matching phone session succeeds once, then discriminator & ticket cannot be reused.
    const client = f.connectPhone(token, discriminator);
    expect(await client.status).toBe(101);
    await client.until(() => client.received.some((frame) => frame.kind === "welcome"));
    expect(await f.connectPhone(token, discriminator).status).toBe(404);
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain(token);

    // Open sync and attempt to spoof an agent authorContext -> provenance-refused (personOnly).
    client.send({ kind: "hello", receivePolicy: frames.receive });
    client.send({
      kind: "credit",
      grantedBytes: frames.maxQueuedBytes,
      grantedFrames: frames.maxQueuedFrames,
    });
    await client.until(() => client.received.some((frame) => frame.kind === "credit"));
    const emptyVec = Y.encodeStateVector(new Y.Doc());
    client.send({
      kind: "begin",
      purpose: "client-vector",
      transferId: 1,
      totalBytes: emptyVec.length,
      digest: createHash("sha256").update(emptyVec).digest("hex"),
    });
    client.send({ kind: "chunk", transferId: 1, offset: 0, bytes: emptyVec });
    await client.until(() => client.syncCursor() !== null);
    client.send({ kind: "sync-applied", appliedThroughJournalCursor: client.syncCursor()! });

    const doc = new Y.Doc();
    doc.getText("x").insert(0, "spoof");
    const update = Y.encodeStateAsUpdate(doc);
    client.send({
      kind: "begin",
      purpose: "submit-update",
      transferId: 2,
      totalBytes: update.length,
      digest: createHash("sha256").update(update).digest("hex"),
      deliveryId: "del-spoof-1",
      authorContext: {
        kind: "account",
        accountId: scope.userId,
        agent: { agentId: "fake-agent", agentName: "Fake" },
      } satisfies LiveAuthorContext,
    });
    client.send({ kind: "chunk", transferId: 2, offset: 0, bytes: update });
    await client.until(() =>
      client.received.some(
        (frame) =>
          frame.kind === "result" &&
          frame.result === "refused" &&
          frame.reason === "provenance-refused",
      ),
    );
  });

  it.each(["showOnPhone-off", "grant-revoked", "folder-downgraded"] as const)(
    "closes immediately and refuses an in-flight frame commit on %s",
    async (cause) => {
      let releaseValidation!: () => void;
      let validationEntered!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        validationEntered = resolve;
      });
      const realValidate = createLiveMarkdownJournalValidator(policy);
      const f = await memberPhoneFixture({
        validate: async (input, signal) => {
          validationEntered();
          await new Promise<void>((resolve) => {
            releaseValidation = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return realValidate(input);
        },
      });
      const stopObserving = observeRelayWrites(f.storage, (documents) =>
        f.changes.notifyWrite(documents),
      );
      cleanups.push(async () => stopObserving());
      if (cause === "folder-downgraded") {
        f.raw
          .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
          .run(WORKSPACE_SHARE_SELECTOR_JSON, scope.shareId);
        f.raw
          .prepare(
            "INSERT INTO sync_relay_workspace_memberships (workspace_id,share_id,member_level,workspace_name,created_at_ms) VALUES (?,?,'edit','Workspace',0)",
          )
          .run(scope.workspaceId, scope.shareId);
        f.raw
          .prepare(
            `INSERT INTO sync_relay_workspace_members (member_id,workspace_id,grant_id,user_id,email,role,state,invited_at_ms,joined_at_ms)
            VALUES ('member-1',?,?,?,'r@dohc.test','member','active',0,0)`,
          )
          .run(scope.workspaceId, scope.grantId, scope.userId);
      }

      const { token, discriminator } = await f.mintMember();
      const client = f.connectPhone(token, discriminator);
      expect(await client.status).toBe(101);
      await client.until(() => client.received.some((frame) => frame.kind === "welcome"));

      client.send({ kind: "hello", receivePolicy: frames.receive });
      client.send({
        kind: "credit",
        grantedBytes: frames.maxQueuedBytes,
        grantedFrames: frames.maxQueuedFrames,
      });
      await client.until(() => client.received.some((frame) => frame.kind === "credit"));
      const emptyVec = Y.encodeStateVector(new Y.Doc());
      client.send({
        kind: "begin",
        purpose: "client-vector",
        transferId: 1,
        totalBytes: emptyVec.length,
        digest: createHash("sha256").update(emptyVec).digest("hex"),
      });
      client.send({ kind: "chunk", transferId: 1, offset: 0, bytes: emptyVec });
      await client.until(() => client.syncCursor() !== null);
      client.send({ kind: "sync-applied", appliedThroughJournalCursor: client.syncCursor()! });

      const beforeJournal = (
        f.raw
          .prepare(
            "SELECT COUNT(*) AS count FROM sync_relay_live_update_journal WHERE workspace_id=? AND object_id=?",
          )
          .get(scope.workspaceId, binding.objectId) as { count: number }
      ).count;

      const doc = new Y.Doc();
      writeLine(doc, "Racing");
      const update = Y.encodeStateAsUpdate(doc);
      client.send({
        kind: "begin",
        purpose: "submit-update",
        transferId: 2,
        totalBytes: update.length,
        digest: createHash("sha256").update(update).digest("hex"),
        deliveryId: `del-race-${cause}`,
      });
      client.send({ kind: "chunk", transferId: 2, offset: 0, bytes: update });
      await inFlight;

      if (cause === "showOnPhone-off") {
        f.storage.setShowOnPhone({
          userId: scope.userId,
          workspaceId: scope.workspaceId,
          showOnPhone: false,
        });
        f.phoneRoutes.stopPhoneWorkspace(scope.userId, scope.workspaceId);
      } else if (cause === "grant-revoked") {
        expect(
          f.storage.revokeShareGrant({
            shareId: scope.shareId,
            grantId: scope.grantId,
            revokedAtMs: 5000,
          }).ok,
        ).toBe(true);
      } else {
        (f.storage as StorageContext).tx(() =>
          (f.storage as StorageContext).db
            .prepare(
              `INSERT INTO sync_relay_access_rules (workspace_id,folder,rule_text,from_seq,to_seq) VALUES (?,'docs','members: view\n',100,NULL)`,
            )
            .run(scope.workspaceId),
        );
      }
      releaseValidation();
      await client.closed;

      const afterJournal = (
        f.raw
          .prepare(
            "SELECT COUNT(*) AS count FROM sync_relay_live_update_journal WHERE workspace_id=? AND object_id=?",
          )
          .get(scope.workspaceId, binding.objectId) as { count: number }
      ).count;
      expect(afterJournal).toBe(beforeJournal);
    },
  );
});
