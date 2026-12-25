import { seedCurrentFiles } from "./testing/seedCurrentFiles";
import { captureOwnerLiveFrameHost } from "./namedLiveFrameHost";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { createLiveConnectionAdmission } from "./liveConnectionAdmission";
import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type LiveRooms } from "./liveRoom.js";
import { hashLinkBearer, hashLinkProfileSecret } from "./linkSecurity.js";
import { createNamedLiveProvider } from "@dohc/ydoc-projection/named-live-provider";
import { audience, binding, host, key, scope, seedLinkAgent } from "./liveTickets.test-helper.js";

import {
  fixture,
  frames,
  limits,
  cleanups,
  phoneState,
  phoneScope,
  phoneHeaders,
  browserHeaders,
  browserScope,
  openProductionSync,
} from "./namedLiveRoutes.test-helper";
import { chatChannelCreate, chatMessageAppend, chatThreadCreate, sequenced } from "./testing";
import { relayError } from "./errors";
import { observeRelayWrites } from "./relayWriteChanges";
import { OWNER_SESSION_CHECK_MS } from "./namedLiveRoutes";
import type { NamedFrameNativeHost, NamedFrameRoomHost } from "./namedLiveFrameHost.js";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";

vi.mock(import("./namedLiveFrameHost"), async (load) => {
  const actual = await load();
  return { ...actual, captureOwnerLiveFrameHost: vi.fn(actual.captureOwnerLiveFrameHost) };
});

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

afterEach(async () => {
  const owned = cleanups.splice(0).reverse();
  vi.restoreAllMocks();
  for (const cleanup of owned) await cleanup();
});

it.each([true])(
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

it("tells a browser to ask again when its sign-in can't be checked now", async () => {
  const f = await fixture();
  f.actor.mockRejectedValueOnce(relayError("server_busy"));
  const response = await f.post("/sync/live/named-tickets", {
    discriminator: f.discriminator,
    objectId: binding.objectId,
  });
  expect([response.status, response.headers.get("retry-after")]).toEqual([503, "2"]);
  expect(await response.json()).toMatchObject({ code: "server_busy" });
});

it.each<Record<string, string>>([{ "x-dohc-relay-exchange-key": "wrong" }])(
  "rejects untrusted forwarded route headers %j",
  async (headers) => {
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
    expect(
      f.raw.prepare("SELECT redeemed_at_ms FROM sync_relay_live_session_tickets").get(),
    ).toEqual({ redeemed_at_ms: null });
  },
);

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
  { "x-dohc-link-profile-secret": Buffer.alloc(32, 9).toString("base64url") },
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

it("tells a link that holds its share of tickets that live editing is unavailable for now", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const f = await fixture(limits, true);
  const ticket = { discriminator: f.discriminator, objectId: binding.objectId };
  let response = await f.post("/sync/live/link-tickets", ticket);
  for (let count = 1; response.status === 200 && count <= 16; count++)
    response = await f.post("/sync/live/link-tickets", ticket);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "link_live_unavailable" });
  expect(vi.mocked(console.error).mock.calls).toEqual([
    ["[sync-relay] live open told to try again: the open failed: Error (1x)"],
  ]);
});

it("answers a View link's ticket for a list inside a shared canvas as not found", async () => {
  const f = await fixture(limits, true);
  const canvas = "canvas-11111111-2222-4333-8444-555555555555";
  f.raw.exec(`UPDATE sync_relay_object_moments SET path='${canvas}/notes/a.md';
    UPDATE sync_relay_shares SET selector_json='{"paths":["${canvas}"],"versionId":null}';
    UPDATE sync_relay_share_grants SET access='view'`);
  seedCurrentFiles(f.path);
  const ticket = { discriminator: f.discriminator, objectId: binding.objectId };
  // An ordinary page of the canvas hears its level.
  const page = await f.post("/sync/live/link-tickets", ticket);
  expect(await page.json()).toMatchObject({ code: "link_view_access" });
  f.raw
    .prepare(`INSERT INTO sync_relay_canvas_list_folders(workspace_id,folder) VALUES(?,?)`)
    .run(binding.workspaceId, `${canvas}/notes`);
  const list = await f.post("/sync/live/link-tickets", ticket);
  expect(list.status).toBe(404);
  expect(await list.text()).not.toContain("link_view_access");
});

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
  ] as const)("refuses %s", async (name, changed, headers) => {
    const f = await phoneFixture();
    const { token } = await mintPhone(f, changed);
    if (name === "an expired ticket") f.setTime(31_000);
    expect(await f.connect(token, "", headers).status).toBe(404);
    expect(f.native.client.openLiveAppliedSync).not.toHaveBeenCalled();
  });

  it("takes only the person's own edits from a phone, as from their browser", async () => {
    const captured = vi.mocked(captureOwnerLiveFrameHost);
    for (const [from, headers] of [
      [phoneScope, phoneHeaders],
      [browserScope, browserHeaders],
    ] as const) {
      const f = await phoneFixture();
      captured.mockClear();
      const { token } = await mintPhone(f, from);
      expect(await f.connect(token, "", headers).status).toBe(101);
      expect(captured).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ personOnly: true }),
      );
    }
  });

  describe("and browser", () => {
    const mintBrowser = (f: Fixture, changed: Partial<typeof browserScope> = {}) =>
      mintPhone(f, { ...browserScope, ...changed });

    it.each<[string, Partial<typeof browserScope>, Record<string, string>]>([
      ["another account", {}, { ...browserHeaders, cookie: "account=browser:owner-2" }],
      ["a member", {}, { ...browserHeaders, cookie: `account=browser:${scope.userId}` }],
      ["another origin", {}, { ...browserHeaders, origin: "https://foreign.example" }],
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

    describe("have their sign-ins read again every minute", () => {
      const databaseSilent = new Error("Query read timeout");
      const openBoth = async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        cleanups.push(async () => void vi.useRealTimers());
        const f = await phoneFixture();
        const phone = f.connect((await mintPhone(f)).token, "", phoneHeaders);
        const browser = f.connect((await mintBrowser(f)).token, "", browserHeaders);
        expect(await Promise.all([phone.status, browser.status])).toEqual([101, 101]);
        f.readSessions.mockClear();
        return { f, phone, browser };
      };

      it("and stay open when the second read works, except a sign-in that read finds gone", async () => {
        const { f, phone, browser } = await openBoth();
        f.sessionRows.delete("phone-session");
        f.readSessions.mockRejectedValueOnce(databaseSilent);
        await vi.advanceTimersByTimeAsync(OWNER_SESSION_CHECK_MS);
        await phone.closed;
        expect(f.readSessions.mock.calls).toEqual([
          [["phone-session", "browser-session"]],
          [["phone-session", "browser-session"]],
        ]);
        await vi.advanceTimersByTimeAsync(OWNER_SESSION_CHECK_MS);
        expect(f.readSessions).toHaveBeenLastCalledWith(["browser-session"]);
        expect(browser.ws.readyState).toBe(WebSocket.OPEN);
      });

      it("and all close when both reads fail", async () => {
        const { f, phone, browser } = await openBoth();
        f.readSessions.mockRejectedValueOnce(databaseSilent).mockRejectedValueOnce(databaseSilent);
        await vi.advanceTimersByTimeAsync(OWNER_SESSION_CHECK_MS);
        await Promise.all([phone.closed, browser.closed]);
        expect(f.readSessions).toHaveBeenCalledTimes(2);
      });

      it("and all close at one deadline for both reads", async () => {
        const { f, phone, browser } = await openBoth();
        const deadline = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        const unanswered = () => new Promise<never>(() => {});
        f.readSessions.mockRejectedValueOnce(databaseSilent).mockImplementation(unanswered);
        await vi.advanceTimersByTimeAsync(OWNER_SESSION_CHECK_MS);
        expect(f.readSessions).toHaveBeenCalledTimes(2);
        expect(timeout).toHaveBeenCalledTimes(1);
        deadline.abort();
        await Promise.all([phone.closed, browser.closed]);
      });

      it("and all close without a second read once the deadline has passed", async () => {
        const { f, phone, browser } = await openBoth();
        const deadline = new AbortController();
        vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        f.readSessions.mockImplementation(() => new Promise<never>(() => {}));
        await vi.advanceTimersByTimeAsync(OWNER_SESSION_CHECK_MS);
        deadline.abort();
        await Promise.all([phone.closed, browser.closed]);
        expect(f.readSessions).toHaveBeenCalledTimes(1);
      });
    });
  });
});

it.each(["comment"] as const)(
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

describe("who has a page open", () => {
  const page = { workspaceId: scope.workspaceId, objectId: binding.objectId };

  it("lists an invited person once while a browser of theirs is on the page", async () => {
    const f = await fixture();
    expect(f.routes.peopleOnPage(page)).toEqual([]);
    const first = f.connect((await f.mint()).token);
    expect(await first.status).toBe(101);
    const second = f.connect((await f.mint()).token);
    expect(await second.status).toBe(101);
    await vi.waitFor(() => expect(f.routes.peopleOnPage(page)).toEqual([scope.userId]));
    expect(f.routes.peopleOnPage({ ...page, objectId: "another-page" })).toEqual([]);
    expect(f.routes.peopleOnPage({ ...page, workspaceId: "another-workspace" })).toEqual([]);

    first.ws.terminate();
    await first.closed;
    expect(f.routes.peopleOnPage(page)).toEqual([scope.userId]);
    second.ws.terminate();
    await vi.waitFor(() => expect(f.routes.peopleOnPage(page)).toEqual([]));
  });

  it.each<[string, (f: Awaited<ReturnType<typeof fixture>>) => void]>([
    ["the workspace's live pages stop", (f) => f.routes.stopWorkspace(scope.workspaceId)],
    ["their account is deleted", (f) => f.routes.deleteAccount(scope.userId, [])],
    [
      "their grant is revoked",
      (f) =>
        f.storage.revokeShareGrant({
          shareId: scope.shareId,
          grantId: scope.grantId,
          revokedAtMs: 1000,
        }),
    ],
    [
      "their grant is lowered to Comment",
      (f) =>
        f.storage.retuneNamedShareGrant({
          shareId: scope.shareId,
          grantId: scope.grantId,
          access: "comment",
          changedAtMs: 1000,
          guard() {},
        }),
    ],
    ["the relay closes", (f) => f.routes.close()],
  ])("drops someone the moment %s", async (_, end) => {
    // A room answers for its editors' access from up to a second ago. This one never looks again.
    const rooms = {
      join: (host: NamedFrameRoomHost) => ({ ...host, assertCurrent() {} }),
    } as unknown as LiveRooms;
    const f = await fixture(
      limits,
      false,
      undefined,
      false,
      false,
      undefined,
      0,
      0,
      false,
      undefined,
      undefined,
      undefined,
      rooms,
    );
    const browser = f.connect((await f.mint()).token);
    expect(await browser.status).toBe(101);
    await vi.waitFor(() => expect(f.routes.peopleOnPage(page)).toEqual([scope.userId]));
    end(f);
    expect(f.routes.peopleOnPage(page)).toEqual([]);
  });

  it("never lists a link's visitor, or a desktop, whose command line and agents connect the same way", async () => {
    for (const f of [
      await fixture(limits, true),
      await fixture(limits, false, undefined, false, true),
    ]) {
      const socket = f.connect((await f.mint()).token);
      expect(await socket.status).toBe(101);
      await socket.until(() => socket.received.some((frame) => frame.kind === "welcome"));
      expect(f.routes.peopleOnPage(page)).toEqual([]);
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

it("rechecks no live connection for a Group's posts, and still closes a named person's socket on a revoke or a lower level", async () => {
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
  const append = (ops: Parameters<typeof sequenced>[0], originId = "recipient-desktop") =>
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
    f.storage.revokeShareGrant({ shareId: scope.shareId, grantId: "edit-1", revokedAtMs: 10 }).ok,
  ).toBe(true);
  post();
  expect((await sockets.get(1)!.closed)[0]).not.toBe(1000);
  expect(open([2, 3, 4])).toBe(true);
  post();
  expect(
    f.storage.retuneNamedShareGrant({
      shareId: scope.shareId,
      grantId: "edit-2",
      access: "comment",
      changedAtMs: 11,
      guard() {},
    }).ok,
  ).toBe(true);
  post();
  expect((await sockets.get(2)!.closed)[0]).not.toBe(1000);
  expect(open([3, 4])).toBe(true);
  for (const socket of sockets.values()) socket.ws.close();
  await vi.waitFor(() => expect(f.changes.listenerCount()).toBe(0));
}, 60_000);
