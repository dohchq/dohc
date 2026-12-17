import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it } from "vitest";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  linkSecret,
  moment,
  putBlob,
  RELAY_EXCHANGE_KEY,
  request,
  testHandler,
  testStorage,
} from "../../sync-relay/src/testing";
import { MCP_CORS_HEADERS, signInPageCsp } from "./mcpSignIn";
import {
  authorizePath,
  consentForm,
  decide,
  LOOPBACK_REDIRECT,
  pkce,
  registeredClient,
  signInAgent,
  tokenRequest,
  type ShareWebSend,
} from "./mcpSignIn.test-helper";
import { createShareWebApplication } from "./server";

// The standard MCP sign-in through the real share-web and the real relay:
// an agent finds the sign-in from a 401, registers, a person allows it on the
// consent page, and the agent trades the code for tokens. share-web keeps
// none of it, so a restart changes nothing for the agent.

const HOST = "share.example.test",
  ORIGIN = `https://${HOST}`;
const OWNER = "sign-in-owner",
  WORKSPACE = "sign-in-web",
  CONTENT = "Packing list";
const AGENT_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await closeTestStorages();
});

const resourceOf = (secret: string) => `${ORIGIN}/mcp/s/${secret}`;

function expectCors(response: Response) {
  for (const [name, value] of Object.entries(MCP_CORS_HEADERS))
    expect(response.headers.get(name), name).toBe(value);
}

function expectNoStore(response: Response) {
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
}

async function expectErrorPage(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("content-security-policy")).toBe(signInPageCsp("'none'"));
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.has("location")).toBe(false);
  expect(response.headers.has("access-control-allow-origin")).toBe(false);
  expect(await response.text()).toContain("dohc could not connect this agent");
}

async function stack() {
  const storage = await testStorage();
  const relay = testHandler(storage, { relayExchangeKey: RELAY_EXCHANGE_KEY });
  const fetchRelay = (relayRequest: Request) => relay(relayRequest);
  await claimWorkspace(relay, OWNER, WORKSPACE);
  const blob = await putBlob(relay, OWNER, WORKSPACE, CONTENT);
  await appendLog(relay, OWNER, WORKSPACE, [moment("docs/list.md", CONTENT, { originSeq: 0 })]);
  const link = async (paths: string[]) => {
    const shareId = await createShare(relay, OWNER, WORKSPACE, {
      recipientUserId: "seed-recipient",
      paths,
    });
    const created = await relay(
      request(OWNER, `/sync/${WORKSPACE}/shares/${shareId}/links`, jsonBody({ access: "view" })),
    );
    expect(created.status).toBe(200);
    const createdBody = await json(created);
    return {
      secret: linkSecret(createdBody.url),
      shareId,
      grantId: String(createdBody.grantId),
    };
  };
  const firstLink = await link(["docs"]),
    otherLink = await link(["notes"]);
  const secret = firstLink.secret,
    otherSecret = otherLink.secret;
  const application = () =>
    createShareWebApplication({
      relayUrl: "https://relay.example.test",
      publicRelayUrl: "https://relay.example.test",
      relayExchangeKey: RELAY_EXCHANGE_KEY,
      publicHosts: new Set([HOST]),
      nowMs: () => 2_000,
      fetchRelay,
    });
  let app = application();
  const send: ShareWebSend = (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", HOST);
    return app.handle(new Request(ORIGIN + path, { ...init, headers }));
  };
  const mcp = (linkSecretValue: string, headers: Record<string, string> = {}) =>
    send(`/mcp/s/${linkSecretValue}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  async function connect(accessToken: string, linkSecretValue: string) {
    const client = new Client({ name: "sign-in-agent", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resourceOf(linkSecretValue)), {
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
        fetch: async (input, init) => {
          const forwarded = new Request(input, init);
          forwarded.headers.set("host", HOST);
          return app.handle(forwarded);
        },
      }),
    );
    clients.push(client);
    return client;
  }
  async function code(clientId: string, redirectUri = LOOPBACK_REDIRECT) {
    const { verifier, challenge } = pkce();
    const form = await consentForm(
      await send(
        authorizePath({
          clientId,
          resource: resourceOf(secret),
          challenge,
          redirectUri,
          state: "token",
        }),
      ),
    );
    const decided = await decide(send, ORIGIN, form, "allow");
    const value = new URL(
      decided.headers.get("location") ?? "",
      LOOPBACK_REDIRECT,
    ).searchParams.get("code");
    if (decided.status !== 303 || !value) throw new Error(`No code: ${decided.status}`);
    return { code: value, verifier };
  }
  return {
    storage,
    relay,
    send,
    mcp,
    connect,
    code,
    secret,
    firstShareId: firstLink.shareId,
    firstGrantId: firstLink.grantId,
    otherSecret,
    blob,
    restart() {
      app = application();
    },
  };
}

it("authenticates a direct share-link MCP request without OAuth, and still publishes OAuth metadata to any origin", async () => {
  const s = await stack();
  const direct = await s.mcp(s.secret, { origin: "https://inspector.example.test" });
  expect(direct.status).toBe(200);
  expect(direct.headers.get("mcp-session-id")).toBeTruthy();
  expectCors(direct);

  const resource = await s.send(`/.well-known/oauth-protected-resource/mcp/s/${s.secret}`);
  expect(resource.status).toBe(200);
  expect(await resource.json()).toEqual({
    resource: resourceOf(s.secret),
    authorization_servers: [ORIGIN],
    bearer_methods_supported: ["header"],
  });
  expectCors(resource);

  const server = await s.send("/.well-known/oauth-authorization-server");
  expect(server.status).toBe(200);
  expect(await server.json()).toEqual({
    issuer: ORIGIN,
    authorization_endpoint: `${ORIGIN}/oauth/authorize`,
    token_endpoint: `${ORIGIN}/oauth/token`,
    registration_endpoint: `${ORIGIN}/oauth/register`,
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    response_types_supported: ["code"],
    token_endpoint_auth_methods_supported: ["none"],
  });
  expectCors(server);

  const unknown = await s.send("/.well-known/oauth-protected-resource/mcp/s/not-a-link-secret");
  expect(unknown.status).toBe(404);
  expectCors(unknown);
});

it("shows an error page, and never redirects, until the relay accepts the redirect URI", async () => {
  const s = await stack();
  const clientId = await registeredClient(s.send);
  const { challenge } = pkce();
  const valid = { clientId, resource: resourceOf(s.secret), challenge };
  const refusals = [
    authorizePath({ ...valid, resource: `${ORIGIN}/mcp` }),
    authorizePath({ ...valid, resource: `https://other.example.test/mcp/s/${s.secret}` }),
    authorizePath({ ...valid, resource: resourceOf("A".repeat(43)) }),
    authorizePath({ ...valid, clientId: "unregistered-client" }),
    authorizePath({ ...valid, redirectUri: "http://127.0.0.1:33418/elsewhere" }),
    authorizePath(valid).replace("code_challenge_method=S256", "code_challenge_method=plain"),
    authorizePath(valid).replace("response_type=code", "response_type=token"),
    `${authorizePath(valid)}&client_id=${clientId}`,
  ];
  for (const path of refusals) await expectErrorPage(await s.send(path), 400);
  expect((await s.send(authorizePath(valid))).status).toBe(200);
});

it("serves the consent page with its own headers and a cookie for this request only", async () => {
  const s = await stack();
  const clientId = await registeredClient(s.send, "Planner <script>");
  const page = await s.send(
    authorizePath({ clientId, resource: resourceOf(s.secret), challenge: pkce().challenge }),
  );
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
  // The form posts here and follows its 303 to the agent's redirect URI. A
  // same-origin referrer makes the post carry an Origin the decision accepts.
  expect(page.headers.get("content-security-policy")).toBe(
    signInPageCsp("'self' http://127.0.0.1:33418"),
  );
  expect(page.headers.get("content-security-policy")).toContain(
    "form-action 'self' http://127.0.0.1:33418;",
  );
  expect(page.headers.get("referrer-policy")).toBe("same-origin");
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  expect(page.headers.get("cache-control")).toBe("private, no-store");
  expect(page.headers.has("access-control-allow-origin")).toBe(false);
  const requestLifetimeSeconds = 10 * 60;
  const hostOnlyConsentCookie = new RegExp(
    String.raw`^__Host-dohc_consent_[A-Za-z0-9_-]{16}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=${requestLifetimeSeconds}; Secure; HttpOnly; SameSite=Strict$`,
    "u",
  );
  expect(page.headers.get("set-cookie")).toMatch(hostOnlyConsentCookie);
  const form = await consentForm(page);
  expect(form.cookie.split("=")[1]).toBe(form.secret);
  expect(form.html).toContain('<meta name="referrer" content="same-origin">');
  expect(form.html).toContain(
    '<p class="lede">"<bdi>Planner &#60;script&#62;</bdi>" is the name the agent gave.</p>',
  );
  expect(form.html).toContain('<span class="tile agent">P</span>');
  expect(form.html).not.toContain("<script>");
  expect(form.html).toContain('<div class="row"><dt>Access</dt><dd class="k">Can view</dd></div>');
  expect(form.html).toContain('<p class="cap">Can read shared files, comments, and chat.</p>');
  expect(form.html).toContain("viewport-fit=cover");
  expect(form.html).toContain("@media (pointer:coarse),(max-width:720px)");
  expect(form.html).toContain(
    "<bdi>Planner &#60;script&#62;</bdi> runs outside dohc. dohc limits what it reaches here, not what it does elsewhere.",
  );
  expect(form.html).toContain('<span class="to">Returns to an app on this computer</span>');
  expect(form.html).not.toContain(s.secret);

  const unnamedClient = await registeredClient(s.send);
  const unnamed = await consentForm(
    await s.send(
      `${authorizePath({ clientId: unnamedClient, resource: resourceOf(s.secret), challenge: pkce().challenge })}&scope=mcp:tools`,
    ),
  );
  expect(unnamed.html).toContain(
    "This agent runs outside dohc. dohc limits what it reaches here, not what it does elsewhere.",
  );
});

it("accepts a choice only from the browser and origin that opened the page, and clears its cookie", async () => {
  const s = await stack();
  const clientId = await registeredClient(s.send);
  const form = await consentForm(
    await s.send(
      authorizePath({
        clientId,
        resource: resourceOf(s.secret),
        challenge: pkce().challenge,
        state: "one",
      }),
    ),
  );
  const name = form.cookie.split("=")[0]!;
  await expectErrorPage(
    await decide(s.send, ORIGIN, { ...form, cookie: `${name}=${"B".repeat(43)}` }, "allow"),
    403,
  );
  await expectErrorPage(await decide(s.send, ORIGIN, { ...form, cookie: "" }, "allow"), 403);
  await expectErrorPage(await decide(s.send, "https://evil.example.test", form, "allow"), 403);
  await expectErrorPage(
    await decide(s.send, ORIGIN, { ...form, secret: "B".repeat(43) }, "allow"),
    403,
  );

  const allowed = await decide(s.send, ORIGIN, form, "allow");
  expect(allowed.status).toBe(303);
  const location = new URL(allowed.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(LOOPBACK_REDIRECT);
  expect(location.searchParams.get("code")).toMatch(AGENT_TOKEN);
  expect(location.searchParams.get("state")).toBe("one");
  expect(location.searchParams.get("iss")).toBe(ORIGIN);
  expect(allowed.headers.get("set-cookie")).toBe(
    `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`,
  );

  const cancelForm = await consentForm(
    await s.send(
      authorizePath({
        clientId,
        resource: resourceOf(s.secret),
        challenge: pkce().challenge,
        state: "two",
      }),
    ),
  );
  const cancelled = await decide(s.send, ORIGIN, cancelForm, "cancel");
  expect(cancelled.status).toBe(303);
  const cancelLocation = new URL(cancelled.headers.get("location")!);
  expect(cancelLocation.origin + cancelLocation.pathname).toBe(LOOPBACK_REDIRECT);
  expect(cancelLocation.searchParams.get("error")).toBe("access_denied");
  expect(cancelLocation.searchParams.get("state")).toBe("two");
  expect(cancelLocation.searchParams.get("iss")).toBe(ORIGIN);

  const again = await decide(s.send, ORIGIN, form, "allow");
  await expectErrorPage(again.clone(), 400);
  expect(again.headers.get("set-cookie")).toBe(
    `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`,
  );
});

it("trades a code for tokens with or without redirect_uri, and never caches an answer", async () => {
  const s = await stack();
  const clientId = await registeredClient(s.send);
  const grant = (input: { code: string; verifier: string }, extra: Record<string, string> = {}) =>
    tokenRequest(s.send, {
      grant_type: "authorization_code",
      client_id: clientId,
      code: input.code,
      code_verifier: input.verifier,
      resource: resourceOf(s.secret),
      ...extra,
    });
  const extras: Array<Record<string, string>> = [{ redirect_uri: LOOPBACK_REDIRECT }, {}];
  for (const extra of extras) {
    const tokens = await grant(await s.code(clientId), extra);
    expect(tokens.status).toBe(200);
    expectNoStore(tokens);
    expectCors(tokens);
    expect(await tokens.json()).toEqual({
      access_token: expect.stringMatching(AGENT_TOKEN),
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: expect.stringMatching(AGENT_TOKEN),
    });
  }
  const refusals = [
    grant(await s.code(clientId), { redirect_uri: "http://127.0.0.1:33418/other" }),
    grant({ ...(await s.code(clientId)), verifier: pkce().verifier }),
    tokenRequest(s.send, {
      grant_type: "authorization_code",
      client_id: clientId,
      code: "C".repeat(43),
      code_verifier: pkce().verifier,
      resource: resourceOf(s.secret),
    }),
  ];
  for (const refused of await Promise.all(refusals)) {
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid_grant" });
    expectNoStore(refused);
    expectCors(refused);
  }
});

it("refreshes, and ends the connection when a used refresh token comes back", async () => {
  const s = await stack();
  const agent = await signInAgent(s.send, ORIGIN, s.secret);
  const refresh = (refreshToken: string, resource = agent.resource) =>
    tokenRequest(s.send, {
      grant_type: "refresh_token",
      client_id: agent.clientId,
      refresh_token: refreshToken,
      resource,
    });
  const wrongResource = await refresh(agent.refreshToken, resourceOf(s.otherSecret));
  expect(wrongResource.status).toBe(400);
  expect(await wrongResource.json()).toEqual({ error: "invalid_grant" });

  const refreshed = await refresh(agent.refreshToken);
  expect(refreshed.status).toBe(200);
  expectNoStore(refreshed);
  const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
  expect(next.refresh_token).not.toBe(agent.refreshToken);
  expect((await s.mcp(s.secret, { authorization: `Bearer ${next.access_token}` })).status).toBe(
    200,
  );

  const reused = await refresh(agent.refreshToken);
  expect(reused.status).toBe(400);
  expect(await reused.json()).toEqual({ error: "invalid_grant" });
  const retired = await s.mcp(s.secret, { authorization: `Bearer ${next.access_token}` });
  expect(retired.status).toBe(401);
  expect(retired.headers.get("www-authenticate")).toContain('error="invalid_token"');
});

it("runs a tool call with the bearer at its link's address, and refuses it at another link's", async () => {
  const s = await stack();
  const agent = await signInAgent(s.send, ORIGIN, s.secret);
  expect(agent.resource).toBe(resourceOf(s.secret));
  const client = await s.connect(agent.accessToken, s.secret);
  expect(await client.callTool({ name: "dohc_list_files", arguments: {} })).toMatchObject({
    structuredContent: { files: [expect.objectContaining({ blobSha256: s.blob })] },
  });

  const elsewhere = await s.mcp(s.otherSecret, { authorization: `Bearer ${agent.accessToken}` });
  expect(elsewhere.status).toBe(401);
  expect(elsewhere.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/s/${s.otherSecret}", error="invalid_token"`,
  );
  expectCors(elsewhere);
  const malformed = await s.mcp(s.secret, { authorization: "Bearer not-a-token" });
  expect(malformed.status).toBe(401);
  expect(malformed.headers.get("www-authenticate")).toContain('error="invalid_token"');
  expect((await s.mcp(s.secret, { authorization: `Bearer ${agent.accessToken}` })).status).toBe(
    200,
  );
});

it("keeps a signed-in agent working after share-web restarts", async () => {
  const s = await stack();
  const agent = await signInAgent(s.send, ORIGIN, s.secret);
  s.restart();
  const client = await s.connect(agent.accessToken, s.secret);
  expect(await client.callTool({ name: "dohc_list_files", arguments: {} })).toMatchObject({
    structuredContent: { files: [expect.objectContaining({ blobSha256: s.blob })] },
  });
  const refreshed = await tokenRequest(s.send, {
    grant_type: "refresh_token",
    client_id: agent.clientId,
    refresh_token: agent.refreshToken,
    resource: agent.resource,
  });
  expect(refreshed.status).toBe(200);
});

it("connects directly to /mcp/s/<secret> without OAuth, isolates sessions per link, and ends access when the link ends", async () => {
  const s = await stack();
  const seenSessions: string[] = [];
  const client = new Client({ name: "direct-agent", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resourceOf(s.secret)), {
      fetch: async (input, init) => {
        const forwarded = new Request(input, init);
        forwarded.headers.set("host", HOST);
        const res = await s.send(new URL(forwarded.url).pathname, {
          method: forwarded.method,
          headers: forwarded.headers,
          body: forwarded.body,
          // @ts-expect-error duplex required by undici for RequestInit with ReadableStream
          duplex: forwarded.body ? "half" : undefined,
        });
        const sid = res.headers.get("mcp-session-id");
        if (sid) seenSessions.push(sid);
        return res;
      },
    }),
  );
  clients.push(client);
  expect(await client.callTool({ name: "dohc_list_files", arguments: {} })).toMatchObject({
    structuredContent: { files: [expect.objectContaining({ blobSha256: s.blob })] },
  });
  expect(seenSessions.length).toBeGreaterThanOrEqual(2);
  // Every call in the session reuses the same Mcp-Session-Id.
  expect(new Set(seenSessions).size).toBe(1);
  const sid = seenSessions[0]!;

  // Passing link A's Mcp-Session-Id to link B is rejected with 404 (never silently switches principals).
  const cross = await s.mcp(s.otherSecret, { "mcp-session-id": sid });
  expect(cross.status).toBe(404);

  // Unknown Mcp-Session-Id is rejected with 404 rather than silently creating a new session.
  expect((await s.mcp(s.secret, { "mcp-session-id": "Z".repeat(43) })).status).toBe(404);

  // DELETE closes the direct session cleanly, and reusing the deleted session returns 404.
  const closed = await s.send(`/mcp/s/${s.secret}`, {
    method: "DELETE",
    headers: { "mcp-session-id": sid },
  });
  expect(closed.status).toBe(204);
  expect((await s.mcp(s.secret, { "mcp-session-id": sid })).status).toBe(404);

  // Ending the share link revokes direct access immediately.
  const revoked = await s.relay(
    request(
      OWNER,
      `/sync/shares/${s.firstShareId}/revoke`,
      jsonBody({
        workspaceId: WORKSPACE,
        grantId: s.firstGrantId,
        expectedDependentGrantIds: [],
      }),
    ),
  );
  expect(revoked.status).toBe(200);
  expect((await s.mcp(s.secret)).status).toBe(404);
});
