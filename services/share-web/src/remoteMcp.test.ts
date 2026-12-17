import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MCP_FAILED_SIGN_IN_CAPACITY, createShareWebApplication } from "./server";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";

const origin = "https://share.example.test";
const secret = "A".repeat(43);
const mcpPath = `/mcp/s/${secret}`,
  resource = origin + mcpPath;
const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/s/${secret}"`;
const clients: Client[] = [];
let servedLog: unknown;
afterEach(async () => {
  servedLog = logPage;
  await Promise.all(clients.splice(0).map((client) => client.close()));
});
const [first, second, withdrawn] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
const moment = (relaySeq: number, payload: Record<string, unknown>) => ({
  relaySeq,
  originSeq: relaySeq,
  opKind: "moment.append",
  recordedAtMs: relaySeq * 1000,
  payload: {
    versionId: "main",
    metadata: { origin: "sync" },
    payloadBeforeBlobSha256: null,
    ...payload,
  },
});
const logPage = {
  ok: true,
  nextCursor: 12,
  hasMore: false,
  epochLogFloor: 3,
  ops: [
    { relaySeq: 7, originSeq: 7, opKind: "workspace.init", recordedAtMs: 7000, payload: {} },
    moment(8, { operation: "write", payloadAfterPath: "doc.md", payloadAfterBlobSha256: first }),
    moment(9, {
      operation: "write",
      payloadBeforePath: "doc.md",
      payloadBeforeBlobSha256: first,
      payloadAfterPath: "doc.md",
      payloadAfterBlobSha256: second,
    }),
    moment(10, {
      operation: "rename",
      payloadBeforePath: "doc.md",
      payloadBeforeBlobSha256: second,
      payloadAfterPath: "plan.md",
      payloadAfterBlobSha256: second,
    }),
    moment(11, {
      operation: "write",
      payloadAfterPath: "cat.png",
      payloadAfterBlobSha256: first,
      payloadAfterContentKind: "binary",
    }),
    moment(12, {
      operation: "delete",
      path: "plan.md",
      payloadBeforePath: "plan.md",
      payloadBeforeBlobSha256: second,
    }),
  ],
};
servedLog = logPage;

it.each(["view", "comment"] as const)(
  "current-only %s agents cannot enumerate History",
  async (access) => {
    const f = fixture(access),
      client = await f.connect(f.token());
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "dohc_list_changes",
    );
    await expect(
      client.callTool({ name: "dohc_list_changes", arguments: { since: 0 } }),
    ).rejects.toThrow("not found");
    expect(f.calls.some((call) => new URL(call.url).pathname === "/sync/link/log")).toBe(false);
    expect(
      (await client.callTool({ name: "dohc_share_status", arguments: {} })).structuredContent,
    ).toMatchObject({ summary: expect.stringContaining("History is unavailable") });
  },
);

it("sends a client to sign in, and asks the relay again for each request with a revoked token", async () => {
  const f = fixture();
  const token = f.token();
  expect((await (await f.connect(token)).listTools()).tools.length).toBeGreaterThan(0);
  f.revoke();
  const snapshot = async (authorization?: string) => {
    const response = await f.send(mcpPath, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return {
      status: response.status,
      body: await response.text(),
      headers: Object.fromEntries(response.headers),
    };
  };
  const missing = await snapshot();
  expect(missing).toMatchObject({
    status: 404,
    headers: { "access-control-allow-origin": "*" },
  });
  // A malformed credential names no token, so it is invalid without asking the relay.
  const before = f.calls.length;
  expect((await snapshot("Bearer short")).headers["www-authenticate"]).toBe(
    `${challenge}, error="invalid_token"`,
  );
  expect(f.calls).toHaveLength(before);
  const first = await snapshot(`Bearer ${token}`);
  const between = f.calls.length;
  const later = await snapshot(`Bearer ${token}`);
  expect(first).toMatchObject({
    status: 401,
    body: "",
    headers: {
      "www-authenticate": `${challenge}, error="invalid_token"`,
      "access-control-expose-headers": "WWW-Authenticate, Mcp-Session-Id",
    },
  });
  expect(later).toEqual(first);
  // share-web keeps no token, so the relay decides each time.
  expect(between).toBeGreaterThan(before);
  expect(f.calls.length - between).toBe(between - before);
});

function fixture(
  access: "view" | "comment" | "edit" = "comment",
  live = false,
  versionId: string | null = null,
  contentKind: "text" | "binary" = "text",
  paths: string[] = [],
  automationText?: string,
  sendBlobContentKind = false,
) {
  const calls: Request[] = [];
  const tokens = new Set<string>();
  let revoked = false;
  let rateLimited: string | undefined;
  let refusalCode: "link_read_rate_limited" | "link_unavailable" = "link_read_rate_limited";
  // The relay path whose next answer is lost after the relay made it.
  let lost: string | undefined;
  const app = createShareWebApplication({
    relayUrl: "https://relay.example.test",
    publicRelayUrl: "https://relay.example.test",
    relayExchangeKey: "exchange-key-at-least-thirty-two-bytes",
    publicHosts: new Set(["share.example.test"]),
    ...(live
      ? {
          publicEditRelease: { version: 1 as const },
          linkLive: {
            publicOrigin: origin,
            requests: {
              maxPendingRequests: 4,
              maxRequestBytes: 2048,
              maxResponseBytes: 8192,
              timeoutMs: 1000,
            },
            editor: {
              provider: {
                frames: {
                  receive: {
                    maxFrameBytes: 1024,
                    maxStateVectorBytes: 4096,
                    maxUpdateBytes: 8192,
                    maxSyncBytes: 16384,
                  },
                  maxQueuedBytes: 16384,
                  maxQueuedFrames: 64,
                  maxControlBytes: 4096,
                  maxControlFrames: 8,
                  maxAssemblyBytes: 16384,
                },
                maxPendingUpdateBytes: 16384,
                maxPendingUpdates: 8,
                maxDeliveryAttempts: 4,
              },
              maxHttpResponseBytes: 16384,
              maxSocketBufferedBytes: 16384,
              connectTimeoutMs: 2000,
              sendTimeoutMs: 500,
              drainPollMs: 10,
            },
          },
        }
      : {}),
    async fetchRelay(request) {
      calls.push(request);
      const path = new URL(request.url).pathname;
      if (path === lost) {
        lost = undefined;
        throw new TypeError("connection reset");
      }
      if (path === "/sync/link-exchange") {
        if (revoked) return new Response(null, { status: 404 });
        return Response.json({
          ok: true,
          grantId: "grant-a",
          capabilityToken: "B".repeat(43),
          capabilityExpiresAtMs: Date.now() + 2_700_000,
          access,
        });
      }
      const authHeader = request.headers.get("authorization") ?? "";
      const agent = /^DohcAgent (.+)$/u.exec(authHeader)?.[1];
      const directCapability = /^LinkCapability (.+)$/u.exec(authHeader)?.[1];
      const validOAuth =
        Boolean(agent) &&
        tokens.has(agent!) &&
        request.headers.get("x-dohc-agent-resource") === resource &&
        !request.headers.has("x-dohc-link-profile-secret") &&
        request.headers.get("x-dohc-relay-exchange-key") ===
          "exchange-key-at-least-thirty-two-bytes";
      const validDirect =
        directCapability === "B".repeat(43) && !request.headers.has("x-dohc-agent-resource");
      if (revoked || request.headers.has("cookie") || (!validOAuth && !validDirect))
        return new Response(null, { status: 404 });
      if (path === rateLimited)
        return Response.json(linkRefusalBody(refusalCode), {
          status: refusalCode === "link_read_rate_limited" ? 429 : 503,
        });
      // As the relay does for an agent, the share answer names the link's grant.
      if (path === "/sync/link/share")
        return Response.json({
          ok: true,
          subjectName: "Trip",
          access,
          effectiveSelector: { versionId, paths, access },
          lastSettledKnown: true,
          lastSettledAtMs: 123,
          grantId: "grant-a",
        });
      if (path === "/sync/link/current")
        return Response.json({
          ok: true,
          files:
            automationText !== undefined
              ? [
                  {
                    path: "Tasks/automations.yaml",
                    blobSha256: createHash("sha256").update(automationText).digest("hex"),
                    contentKind,
                    automationSwitchable: true,
                  },
                ]
              : [{ path: "doc.md", blobSha256: "a".repeat(64), contentKind }],
        });
      if (path === "/sync/link/log") return Response.json(servedLog);
      if (path === `/sync/link/blobs/${withdrawn}`) return new Response(null, { status: 404 });
      if (path.startsWith("/sync/link/blobs/"))
        return new Response(automationText ?? "hello", {
          headers: {
            "content-type": "text/plain",
            ...(sendBlobContentKind ? { "x-dohc-content-kind": contentKind } : {}),
          },
        });
      if (path === "/sync/link/collection-writes") {
        const body = (await request.json()) as {
          submitId: string;
          changes: Array<{ afterPath: string }>;
        };
        return Response.json({
          ok: true,
          submitId: body.submitId,
          paths: body.changes.map((change) => change.afterPath),
          committedAtMs: 1000,
          created: true,
        });
      }
      if (path === "/sync/link/discussion")
        return Response.json({
          ok: true,
          ...(request.method === "POST"
            ? { body: await request.json() }
            : { limit: new URL(request.url).searchParams.get("limit") }),
          profile: request.headers.get("x-dohc-link-profile-secret"),
        });
      if (path === "/sync/live/link-document") return new Response(null, { status: 404 });
      // Not a Group share's link, so it has no channel.
      if (path === "/sync/link/chat/channels") return new Response(null, { status: 404 });
      throw new Error(`Unexpected route: ${path}`);
    },
  });
  const send = (path: string, init: RequestInit = {}) =>
    app.handle(
      new Request(origin + path, {
        ...init,
        headers: { host: "share.example.test", ...init.headers },
      }),
    );
  // An access token as the relay issues it at the end of the sign-in.
  function token() {
    const value = randomBytes(32).toString("base64url");
    tokens.add(value);
    return value;
  }
  async function connect(
    bearer: string,
    mode: "legacy" | "auto" = "auto",
    headers: Record<string, string> = {},
  ) {
    const client = new Client(
      { name: "test-agent", version: "1" },
      { versionNegotiation: { mode } },
    );
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: { headers: { ...headers, authorization: `Bearer ${bearer}` } },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          request.headers.set("host", "share.example.test");
          const result = await app.handle(request);
          expect(result.headers.has("mcp-session-id")).toBe(false);
          expect(result.headers.has("set-cookie")).toBe(false);
          return result;
        },
      }),
    );
    return client;
  }
  return {
    calls,
    send,
    token,
    connect,
    revoke() {
      revoked = true;
    },
    limit(path: string, code: typeof refusalCode = "link_read_rate_limited") {
      rateLimited = path;
      refusalCode = code;
    },
    lose(path: string) {
      lost = path;
    },
  };
}

it("refuses an out-of-scope blob before requesting rate-limited inventory", async () => {
  const f = fixture();
  const client = await f.connect(f.token());
  f.limit("/sync/link/current");
  const before = f.calls.length;
  const result = await client.callTool({
    name: "dohc_read_file",
    arguments: { blobSha256: withdrawn },
  });
  expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: "not found" }] });
  expect(f.calls.slice(before).map((call) => new URL(call.url).pathname)).not.toContain(
    "/sync/link/current",
  );
});

it("sends each agent's own token and address to the relay, with no profile, and refuses a revoked one", async () => {
  const f = fixture();
  const [a, b] = [f.token(), f.token()];
  const first = await f.connect(a),
    second = await f.connect(b);
  const tool = {
    name: "dohc_post_discussion",
    arguments: { body: "hello", idempotencyKey: "same-key" },
  };
  await first.callTool(tool);
  await second.callTool(tool);
  const posts = f.calls.filter(
    (call) => new URL(call.url).pathname === "/sync/link/discussion" && call.method === "POST",
  );
  expect(posts.map((call) => call.headers.get("authorization"))).toEqual([
    `DohcAgent ${a}`,
    `DohcAgent ${b}`,
  ]);
  expect(
    posts.map((call) => [
      call.headers.get("x-dohc-agent-resource"),
      call.headers.has("x-dohc-link-profile-secret"),
    ]),
  ).toEqual([
    [resource, false],
    [resource, false],
  ]);
  f.revoke();
  await expect(first.listTools()).rejects.toThrow();
});

it("takes OAuth tokens only from Authorization, never forwards cookies, and allows any origin", async () => {
  const f = fixture();
  const bearer = f.token();
  const cookie = await f.send(mcpPath, {
    method: "POST",
    headers: {
      cookie: "dohc_share_any=token",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  // Direct link secret succeeds without forwarding the browser cookie to the relay.
  expect(cookie.status).toBe(200);
  expect(cookie.headers.get("mcp-session-id")).toBeTruthy();
  expect(f.calls.every((call) => !call.headers.has("cookie"))).toBe(true);
  expect(
    (
      await f.send(`${mcpPath}?access_token=${bearer}`, {
        headers: { authorization: `Bearer ${bearer}` },
      })
    ).status,
  ).toBe(404);
  const client = await f.connect(bearer, "auto", { origin: "https://inspector.example.test" });
  expect(
    (await client.callTool({ name: "dohc_list_files", arguments: {} })).structuredContent,
  ).toMatchObject({ ok: true });
});

it.each([
  ["view", false, null, false, false],
  ["comment", false, null, true, false],
  ["edit", true, null, true, true],
  ["edit", true, "pinned", true, false],
] as const)(
  "advertises only the granted tools for %s with live=%s and version=%s",
  async (access, live, version, comment, edit) => {
    const f = fixture(access, live, version);
    const client = await f.connect(f.token());
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names.includes("dohc_post_discussion")).toBe(comment);
    expect(names.includes("dohc_edit_document")).toBe(edit);
    expect(names.includes("dohc_write_collection_files")).toBe(
      access === "edit" && version === null,
    );
    expect(names).toContain("dohc_list_automations");
    expect(names.includes("dohc_switch_automation")).toBe(access === "edit" && version === null);
    if (edit)
      expect(
        await client.callTool({
          name: "dohc_edit_document",
          arguments: { path: "doc.md", find: "old", replacement: "new" },
        }),
      ).toMatchObject({ isError: true, structuredContent: { ok: false, outcome: "not-applied" } });
  },
);

it("an Edit-link agent creates one record through the same collection file operation", async () => {
  const f = fixture("edit", true, null, "text", ["Tasks"]);
  const client = await f.connect(f.token());
  const tools = await client.listTools();
  expect(
    tools.tools.find((tool) => tool.name === "dohc_write_collection_files")?.description,
  ).toContain("one Markdown record");
  const args = {
    submitId: "create-record-1",
    files: [
      {
        path: "Tasks/One.md",
        basedOnBlobSha256: null,
        text: "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n",
      },
    ],
  };
  expect(
    (await client.callTool({ name: "dohc_write_collection_files", arguments: args }))
      .structuredContent,
  ).toEqual({ ok: true, outcome: "accepted", submitId: args.submitId });
  const request = f.calls.find(
    (call) => new URL(call.url).pathname === "/sync/link/collection-writes",
  );
  expect(request?.headers.has("x-dohc-link-profile-secret")).toBe(false);
  expect(request?.headers.get("authorization")).toMatch(/^DohcAgent /);
});

it("does not turn a browser session token into an agent bearer", async () => {
  const f = fixture();
  const browser = await f.send("/api/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret }),
  });
  const { session } = (await browser.json()) as { session: string };
  const cookie = browser.headers
    .getSetCookie()
    .find((value) => value.startsWith(`dohc_share_${session}=`))!;
  const token = cookie.split(";", 1)[0]!.split("=")[1]!;
  for (const authorization of [`Bearer ${session}.${token}`, `Bearer ${token}`]) {
    const response = await f.send(mcpPath, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect([response.status, response.headers.get("www-authenticate")]).toEqual([
      401,
      `${challenge}, error="invalid_token"`,
    ]);
  }
});

it("limits refused bearers by client address, and never spends for a valid one", async () => {
  // A stopped clock: the address's budget cannot refill while the test runs.
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const f = fixture();
  const bearer = f.token();
  const send = (address: string, authorization: string) =>
    f.send(mcpPath, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-dohc-share-web-client-ip": address,
      },
    });
  for (let i = 0; i <= MCP_FAILED_SIGN_IN_CAPACITY; i++)
    expect((await send("192.0.2.1", `Bearer ${bearer}`)).status).toBe(200);
  for (let i = 0; i < MCP_FAILED_SIGN_IN_CAPACITY; i++) {
    expect(
      (await send("192.0.2.2", i % 2 ? "Bearer short" : `Bearer ${"D".repeat(43)}`)).status,
    ).toBe(401);
  }
  const relayCalls = f.calls.length;
  expect((await send("192.0.2.2", `Bearer ${"D".repeat(43)}`)).status).toBe(429);
  expect((await send("192.0.2.2", `Bearer ${bearer}`)).status).toBe(429);
  expect(f.calls.length).toBe(relayCalls);
  // An unauthenticated direct share-link request does not spend the failed-bearer bucket.
  const unsigned = await f.send(mcpPath, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-dohc-share-web-client-ip": "192.0.2.2",
    },
  });
  expect(unsigned.status).toBe(200);
  expect(unsigned.headers.get("mcp-session-id")).toBeTruthy();
  expect((await send("192.0.2.3", `bearer ${bearer}`)).status).toBe(200);
});

it("rejects oversized and malformed MCP bodies without tool side effects", async () => {
  const f = fixture();
  const bearer = f.token();
  const send = (body: string) =>
    f.send(mcpPath, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body,
    });
  for (const body of ["{", JSON.stringify({ data: "x".repeat(33 * 1024) })])
    expect((await send(body)).status).toBe(404);
  expect(f.calls.some((call) => new URL(call.url).pathname === "/sync/link/discussion")).toBe(
    false,
  );
  expect((await (await f.connect(bearer)).listTools()).tools.length).toBeGreaterThan(0);
});

it("refuses the log after the link is revoked", async () => {
  const f = fixture("edit", true);
  const client = await f.connect(f.token());
  f.revoke();
  await expect(client.callTool({ name: "dohc_list_changes", arguments: {} })).rejects.toThrow();
  expect(f.calls.some((call) => new URL(call.url).pathname === "/sync/link/log")).toBe(false);
});

const personalPath = "/mcp/agent/w/trip",
  personalResource = origin + personalPath;
const PERSONAL_EXCHANGE_KEY = "exchange-key-at-least-thirty-two-bytes";

function personalFixture() {
  const calls: Request[] = [];
  const tokens = new Set<string>();
  let revoked = false;
  let unavailable: "answer" | "throw" | undefined;
  const app = createShareWebApplication({
    relayUrl: "https://relay.example.test",
    publicRelayUrl: "https://relay.example.test",
    relayExchangeKey: PERSONAL_EXCHANGE_KEY,
    publicHosts: new Set(["share.example.test"]),
    accountAuth: { publicOrigin: origin, upstreamUrl: "https://accounts.example.test" },
    fetchAuth: async () => {
      throw new Error("An MCP request never reads the browser's account.");
    },
    async fetchRelay(request) {
      calls.push(request);
      const path = new URL(request.url).pathname;
      if (unavailable === "throw") throw new TypeError("connection reset");
      if (unavailable === "answer")
        return Response.json(
          { ok: false, code: "personal_agent_unavailable", error: "relay words" },
          { status: 503 },
        );
      const agent = /^DohcAgent (.+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
      if (
        revoked ||
        !agent ||
        !tokens.has(agent) ||
        request.headers.get("x-dohc-agent-resource") !== personalResource ||
        request.headers.has("x-dohc-link-profile-secret") ||
        request.headers.has("cookie") ||
        request.headers.get("x-dohc-relay-exchange-key") !== PERSONAL_EXCHANGE_KEY
      )
        return new Response(null, { status: 404 });
      if (path === "/sync/link/personal-agent/workspaces") {
        return Response.json({
          ok: true,
          agent: { agentId: "agent", name: "Trip helper", handle: "Triphelper" },
          workspaces: [
            {
              workspaceId: "trip",
              name: "Trip",
              level: "comment",
              role: "owner",
              dmChannelWireId: "wire-dm",
            },
          ],
        });
      }
      if (path === "/sync/link/personal-agent/files") {
        return Response.json({
          ok: true,
          workspaceId: "trip",
          files: [{ path: "doc.md", blobSha256: first, contentKind: "text" }],
          truncated: false,
        });
      }
      throw new Error(`Unexpected route: ${path}`);
    },
  });
  const send = (path: string, init: RequestInit = {}) =>
    app.handle(
      new Request(origin + path, {
        ...init,
        headers: { host: "share.example.test", ...init.headers },
      }),
    );
  function token() {
    const value = randomBytes(32).toString("base64url");
    tokens.add(value);
    return value;
  }
  async function connect(bearer: string, headers: Record<string, string> = {}) {
    const client = new Client({ name: "test-agent", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(personalResource), {
        requestInit: { headers: { ...headers, authorization: `Bearer ${bearer}` } },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          request.headers.set("host", "share.example.test");
          const result = await app.handle(request);
          expect(result.headers.has("mcp-session-id")).toBe(false);
          expect(result.headers.has("set-cookie")).toBe(false);
          return result;
        },
      }),
    );
    return client;
  }
  const list = (authorization?: string, path = personalPath) =>
    send(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  return {
    calls,
    token,
    connect,
    list,
    revoke() {
      revoked = true;
    },
    fail(how: "answer" | "throw") {
      unavailable = how;
    },
  };
}

it("sends the relay only a personal agent's own token and address, never a browser's cookie or a link holder's profile", async () => {
  const f = personalFixture();
  const token = f.token();
  // The relay refuses any of these if they pass through, so the call below would fail.
  const client = await f.connect(token, {
    cookie: "__Host-dohc_session=browser",
    "x-dohc-link-profile-secret": "E".repeat(43),
    "x-dohc-agent-resource": `${origin}/mcp/agent/w/garden`,
  });
  expect(
    (await client.callTool({ name: "dohc_list_files", arguments: { workspace: "trip" } }))
      .structuredContent,
  ).toEqual({
    ok: true,
    workspace: "trip",
    files: [{ path: "doc.md", blobSha256: first, contentKind: "text" }],
    truncated: false,
  });
  expect(f.calls.length).toBeGreaterThan(0);
  for (const call of f.calls) {
    expect(new URL(call.url).pathname).toMatch(
      /^\/sync\/link\/personal-agent\/(?:workspaces|files)$/u,
    );
    expect([
      call.method,
      call.headers.get("authorization"),
      call.headers.get("x-dohc-agent-resource"),
    ]).toEqual(["POST", `DohcAgent ${token}`, personalResource]);
  }
  const calls = f.calls.length;
  for (const path of [
    `${personalPath}?access_token=${token}`,
    `${personalPath}/`,
    "/mcp/agent/w/",
    "/mcp/agent/w/%74rip",
  ]) {
    expect((await f.list(undefined, path)).status, path).toBe(404);
  }
  expect(f.calls).toHaveLength(calls);
});

it("sends LinkCapability and a per-session profile secret (never x-dohc-agent-resource) for direct Edit live documents and writes", async () => {
  const f = fixture("edit", true, null);
  const direct = (body: Record<string, unknown>, sid?: string) =>
    f.send(mcpPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sid ? { "mcp-session-id": sid } : {}),
      },
      body: JSON.stringify(body),
    });

  const liveRead = await direct({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "dohc_read_document", arguments: { path: "doc.md" } },
  });
  expect(liveRead.status).toBe(200);
  const sid1 = liveRead.headers.get("mcp-session-id")!;
  expect(sid1).toBeTruthy();

  const liveCall = f.calls.find(
    (call) => new URL(call.url).pathname === "/sync/live/link-document",
  );
  expect(liveCall).toBeDefined();
  expect(liveCall!.headers.get("authorization")).toBe(`LinkCapability ${"B".repeat(43)}`);
  expect(liveCall!.headers.get("x-dohc-link-profile-secret")).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(liveCall!.headers.has("x-dohc-agent-resource")).toBe(false);

  // Two direct sessions posting to discussion carry distinct profile secrets.
  const post1 = await direct(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "dohc_post_discussion",
        arguments: { body: "Hi from 1", idempotencyKey: "k1" },
      },
    },
    sid1,
  );
  const post2 = await direct({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "dohc_post_discussion",
      arguments: { body: "Hi from 2", idempotencyKey: "k1" },
    },
  });
  expect(post1.status).toBe(200);
  expect(post2.status).toBe(200);
  const discCalls = f.calls.filter(
    (call) => new URL(call.url).pathname === "/sync/link/discussion" && call.method === "POST",
  );
  expect(discCalls).toHaveLength(2);
  expect(discCalls[0]!.headers.get("x-dohc-link-profile-secret")).toBe(
    liveCall!.headers.get("x-dohc-link-profile-secret"),
  );
  expect(discCalls[1]!.headers.get("x-dohc-link-profile-secret")).not.toBe(
    discCalls[0]!.headers.get("x-dohc-link-profile-secret"),
  );
});
