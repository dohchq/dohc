import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_AGENT_CHAT_WAITS_PER_CONNECTION,
  MAX_AGENT_CHAT_WAITS_PER_LINK,
} from "./agentChatRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorResponse, notFound } from "./errors";
import { pkceS256Challenge } from "./linkSecurity";
import { LINK_CHAT_MESSAGE_ID_PREFIX, LINK_CHAT_ORIGIN_PREFIX } from "./relayLogInputs";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  json,
  jsonBody,
  linkSecret,
  request,
  sequenced,
  testHandler,
  testStorage,
  type ChatOp,
  type HandlerOverrides,
} from "./testing";

const OWNER = "acct-owner-agent-chat";
const MEMBER = "acct-member-agent-chat";
const workspaceId = "workspace-agent-chat";
const channelWireId = "wire-team";
const REDIRECT = "http://127.0.0.1:43110/callback";
const VERIFIER = "agent-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
const released: HandlerOverrides = {
  publicEditRelease: { version: 1 },
  relayExchangeKey: RELAY_EXCHANGE_KEY,
  namedBrowserSessionLimits: {
    maxSessions: 8,
    retentionMs: 60_000,
    maxPendingRequests: 4,
    maxRequestBytes: 8192,
    maxResponseBytes: 16384,
    timeoutMs: 1000,
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  closeTestStorages();
});

type Fixture = {
  storage: SyncRelayStorage;
  h: SyncRelayHandler;
  activity: DiscussionActivityHub;
  shareId: string;
  clock: { value: number };
};
type Link = { grantId: string; shareId: string; secret: string };
type Agent = Link & { accessToken: string; resource: string; connectionId: string };
type WaitAnswer = {
  ok: true;
  group: { channelWireId: string; name: string | null };
  mention: string;
  cursor: number;
  messages: Array<Record<string, unknown>>;
};

let ownerSeq = 0;

function appendOwnerOps(storage: SyncRelayStorage, ops: ChatOp[]) {
  storage.appendLogBatch({
    workspaceId,
    originId: "owner",
    ops: sequenced(ops, ownerSeq).map(({ payload, ...op }) => ({
      ...op,
      payloadJson: JSON.stringify(payload),
    })),
  });
  ownerSeq += ops.length;
}

async function fixture(folder = "team"): Promise<Fixture> {
  ownerSeq = 0;
  const storage = await testStorage();
  const clock = { value: 2_000 };
  const activity = new DiscussionActivityHub();
  storage.workspaces.claim({ workspaceId, ownerUserId: OWNER, createdAtMs: 1 });
  appendOwnerOps(storage, [
    chatChannelCreate(channelWireId, { name: "Team", type: "both", folderPath: folder }),
    chatThreadCreate("thread-team", channelWireId),
    chatThreadCreate("thread-other", channelWireId),
    chatMessageAppend("owner-first", "thread-team", "welcome", {
      authorUserId: OWNER,
      authorDisplayName: "Ada",
    }),
    chatChannelCreate("wire-private", { name: "Private" }),
    chatThreadCreate("thread-private", "wire-private"),
  ]);
  const h = testHandler(storage, {
    ...released,
    discussionActivity: activity,
    nowMs: () => clock.value,
  });
  const created = await h(
    request(
      OWNER,
      `/sync/${workspaceId}/shares`,
      jsonBody({
        recipientUserId: MEMBER,
        channelWireId,
        paths: [folder],
        access: "read-write",
        subjectName: "Team",
      }),
    ),
  );
  expect(created.status, await created.clone().text()).toBe(200);
  return { storage, h, activity, shareId: String((await json(created)).shareId), clock };
}

async function ok(response: Response): Promise<Record<string, unknown>> {
  expect(response.status, await response.clone().text()).toBe(200);
  return json(response);
}

async function expectRefused(response: Response): Promise<void> {
  const refusal = errorResponse(notFound());
  expect({ status: response.status, body: await response.text() }).toEqual({
    status: refusal.status,
    body: await refusal.text(),
  });
}

function internal(
  f: Fixture,
  path: string,
  body: unknown,
  init: RequestInit = {},
): Promise<Response> {
  return f.h(
    request(null, `/sync/link/${path}`, {
      method: "POST",
      ...init,
      headers: {
        "content-type": "application/json",
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
      },
      body: JSON.stringify(body),
    }),
  );
}

async function createLink(f: Fixture, access: string, shareId = f.shareId): Promise<Link> {
  const link = await ok(
    await f.h(request(OWNER, `/sync/${workspaceId}/shares/${shareId}/links`, jsonBody({ access }))),
  );
  return { grantId: String(link.grantId), shareId, secret: linkSecret(link.url) };
}

// Signs an agent in on `link`, as share-web's sign-in does; a new link of the Group without one.
async function connect(f: Fixture, access: string, given?: Link): Promise<Agent> {
  const link = given ?? (await createLink(f, access));
  const resource = `${SHARE_WEB_ORIGIN}/mcp/s/${link.secret}`;
  const clientId = String(
    (
      await ok(
        await internal(f, "agent-clients", {
          registration: "registered",
          redirectUris: [REDIRECT],
          clientName: "Helper",
        }),
      )
    ).clientId,
  );
  const requestId = String(
    (
      await ok(
        await internal(f, "agent-authorizations", {
          clientId,
          resource,
          redirectUri: REDIRECT,
          codeChallenge: pkceS256Challenge(VERIFIER),
          codeChallengeMethod: "S256",
          state: "s",
        }),
      )
    ).requestId,
  );
  const code = String(
    (await ok(await internal(f, "agent-authorizations/decision", { requestId, decision: "allow" })))
      .code,
  );
  const tokens = await ok(
    await internal(f, "agent-token", {
      grantType: "authorization_code",
      clientId,
      code,
      redirectUri: REDIRECT,
      codeVerifier: VERIFIER,
      resource,
    }),
  );
  const accessToken = String(tokens.accessToken);
  const { connectionId } = await ok(await internal(f, "agent-introspect", { accessToken }));
  return { ...link, accessToken, resource, connectionId: String(connectionId) };
}

function post(f: Fixture, agent: Agent, fields: Record<string, unknown> = {}): Promise<Response> {
  return internal(f, "agent-chat/post", {
    accessToken: agent.accessToken,
    resource: agent.resource,
    body: "from the agent",
    idempotencyKey: "post-1",
    ...fields,
  });
}

function wait(
  f: Fixture,
  agent: Agent,
  fields: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Response> {
  return internal(
    f,
    "agent-chat/wait",
    { accessToken: agent.accessToken, resource: agent.resource, ...fields },
    signal ? { signal } : {},
  );
}

function watchParks(f: Fixture) {
  let parked = 0;
  const waiting = new Map<number, () => void>();
  const original = f.activity.wait.bind(f.activity);
  vi.spyOn(f.activity, "wait").mockImplementation((group, actor, options) => {
    const before = f.activity.stats().waiters;
    const pending = original(group, actor, options);
    if (f.activity.stats().waiters > before) waiting.get(parked++)?.();
    return pending;
  });
  // Resolves once the wait has parked `index + 1` times.
  return {
    next: (index: number) =>
      index < parked
        ? Promise.resolve()
        : new Promise<void>((done) => {
            waiting.set(index, done);
          }),
  };
}

function ownerLog(f: Fixture) {
  return f.storage.fetchLogPage({ workspaceId, sinceRelaySeq: 0, limit: 1_000 }).rows;
}

function ownerSays(f: Fixture, messageId: string, threadId: string, body: string) {
  appendOwnerOps(f.storage, [
    chatMessageAppend(messageId, threadId, body, { authorUserId: OWNER, authorDisplayName: "Ada" }),
  ]);
  f.activity.wakeLog(workspaceId);
}

function lastPrincipal(f: Fixture): string {
  return String(
    (JSON.parse(ownerLog(f).at(-1)!.payloadJson) as Record<string, unknown>).linkPrincipalId,
  );
}

async function expectCode(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await json(response)).toMatchObject({ code });
}

describe("an agent's posts through its link", () => {
  it("records the agent connection as the author under its link principal, whatever the request names", async () => {
    const f = await fixture();
    const agent = await connect(f, "read-write");
    const before = ownerLog(f).length;
    for (const forged of [
      { authorKind: "human" },
      { authorDisplayName: "Ada" },
      { authorUserId: OWNER },
      { linkPrincipalId: "principal" },
      { agentConnectionId: "connection-other" },
      { claimedName: "Sam" },
      { channelWireId: "wire-private" },
    ]) {
      await expectRefused(await post(f, agent, forged));
    }
    expect(ownerLog(f)).toHaveLength(before);

    const { message } = (await ok(await post(f, agent))) as { message: Record<string, unknown> };
    expect(message).toMatchObject({
      authorKind: "link",
      authorDisplayName: "Helper",
      linkAgent: true,
      body: "from the agent",
    });
    const appended = ownerLog(f).slice(before);
    expect(appended.map((row) => row.opKind)).toEqual([
      "chat.thread.create",
      "chat.message.append",
    ]);
    const payload = JSON.parse(appended[1]!.payloadJson) as Record<string, unknown>;
    const principalId = String(payload.linkPrincipalId);
    expect(payload).toEqual({
      messageId: message.messageId,
      threadId: message.threadId,
      body: "from the agent",
      authorKind: "link",
      authorDisplayName: "Helper",
      linkGrantId: agent.grantId,
      linkPrincipalId: principalId,
      agentConnectionId: agent.connectionId,
      createdAtMs: 2_000,
    });
    expect(appended[1]!.originId).toBe(`${LINK_CHAT_ORIGIN_PREFIX}${principalId}`);
    expect(String(message.messageId).startsWith(LINK_CHAT_MESSAGE_ID_PREFIX)).toBe(true);

    expect((await ok(await post(f, agent))).message).toMatchObject({
      messageId: message.messageId,
    });
    expect(ownerLog(f)).toHaveLength(before + 2);
    await expectRefused(
      await post(f, { ...agent, accessToken: "x".repeat(43) }, { idempotencyKey: "post-2" }),
    );
  });

  it("refuses a device's op that names an agent connection", async () => {
    const f = await fixture();
    for (const fields of [
      { agentConnectionId: "connection-1" },
      { authorKind: "link", agentConnectionId: "connection-1" },
    ]) {
      const ops = sequenced(
        [chatMessageAppend("forged", "thread-team", "forged", { authorUserId: OWNER, ...fields })],
        ownerSeq,
      );
      const refused = await f.h(
        request(OWNER, `/sync/${workspaceId}/log`, jsonBody({ originId: "owner", ops })),
      );
      expect(refused.status).toBe(403);
      expect(await json(refused)).toMatchObject({ code: "authorship_mismatch" });
    }
  });

  it("serves the routes only with the relay exchange key", async () => {
    const f = await fixture();
    const agent = await connect(f, "read-write");
    const bodies = {
      post: {
        accessToken: agent.accessToken,
        resource: agent.resource,
        body: "from the agent",
        idempotencyKey: "post-1",
      },
      wait: { accessToken: agent.accessToken, resource: agent.resource, timeoutMs: 0 },
    };
    const before = ownerLog(f).length;
    for (const [action, body] of Object.entries(bodies)) {
      await expectRefused(
        await f.h(request(null, `/sync/link/agent-chat/${action}`, jsonBody(body))),
      );
    }
    expect(ownerLog(f)).toHaveLength(before);
    expect((await ok(await internal(f, "agent-chat/post", bodies.post))).message).toMatchObject({
      authorKind: "link",
      linkAgent: true,
    });
    expect(ownerLog(f)).toHaveLength(before + 2);
    expect(await ok(await internal(f, "agent-chat/wait", bodies.wait))).toMatchObject({
      group: { channelWireId, name: "Team" },
      mention: "@Helper",
      messages: [],
    });
  });

  it("answers an agent only at the MCP address it signed in at", async () => {
    const f = await fixture();
    const agent = await connect(f, "read-write");
    const other = await connect(f, "read-write");
    const before = ownerLog(f).length;
    for (const resource of [
      other.resource,
      `${agent.resource}x`,
      `${agent.resource}\n`,
      undefined,
    ]) {
      await expectRefused(await post(f, agent, { resource }));
      await expectRefused(await wait(f, agent, { resource, timeoutMs: 0 }));
    }
    expect(ownerLog(f)).toHaveLength(before);
    expect((await ok(await post(f, agent))).message).toMatchObject({ linkAgent: true });
    expect(ownerLog(f)).toHaveLength(before + 2);
    expect(await ok(await wait(f, agent, { timeoutMs: 0 }))).toMatchObject({
      mention: "@Helper",
      messages: [],
    });
  });

  it("refuses an agent's post once its link principal is blocked or the share is paused", async () => {
    const f = await fixture();
    const agent = await connect(f, "read-write");
    await ok(await post(f, agent));
    expect(
      f.storage.setLinkPrincipalBlocked({
        shareId: f.shareId,
        workspaceId,
        principalId: lastPrincipal(f),
        actorUserId: OWNER,
        blockedAtMs: 2_500,
      }),
    ).toBe(true);
    await expectCode(
      await post(f, agent, { idempotencyKey: "post-2" }),
      403,
      "link_discussion_blocked",
    );

    const other = await connect(f, "read-write", agent);
    await ok(await post(f, other));
    expect(
      f.storage.setShareLinkWritesPaused({
        shareId: f.shareId,
        workspaceId,
        actorUserId: OWNER,
        pausedAtMs: 2_500,
      }),
    ).toBe(true);
    const before = ownerLog(f).length;
    await expectCode(
      await post(f, other, { idempotencyKey: "post-2" }),
      403,
      "link_discussion_paused",
    );
    expect(ownerLog(f)).toHaveLength(before);
  });
});

describe("which links may post and wait", () => {
  it("lets a read-only Group link wait but not post", async () => {
    const f = await fixture();
    const agent = await connect(f, "read-only");
    const refused = await post(f, agent);
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ code: "link_view_access" });
    expect(await ok(await wait(f, agent, { timeoutMs: 0 }))).toMatchObject({
      messages: [],
      group: { channelWireId, name: "Team" },
    });
  });
});

describe("an agent waiting for messages", () => {
  it("wakes for a mention and a reply in its thread, and holds through other conversation", async () => {
    const f = await fixture();
    const reader = await connect(f, "read-write");
    const parks = watchParks(f);
    const held = wait(f, reader);
    await parks.next(0);

    const posted = (await ok(await post(f, reader, { threadId: "thread-team" }))).message as Record<
      string,
      unknown
    >;
    await parks.next(1);
    appendOwnerOps(f.storage, [
      chatMessageAppend("owner-other", "thread-other", "elsewhere", { authorUserId: OWNER }),
      chatMessageAppend("owner-code", "thread-other", "see `@Helper`", { authorUserId: OWNER }),
      chatMessageAppend("file-link", "thread-other", "see @[notes @Helper draft.md]", {
        authorUserId: OWNER,
      }),
      chatMessageAppend("private", "thread-private", "SENTINEL @Helper", { authorUserId: OWNER }),
    ]);
    f.activity.wakeLog(workspaceId);
    await parks.next(2);
    expect(f.activity.stats().waiters).toBe(1);

    ownerSays(f, "owner-mention", "thread-other", "@helper can you check this?");
    const mentioned = (await ok(await held)) as WaitAnswer;
    expect(mentioned.mention).toBe("@Helper");
    expect(mentioned.messages).toEqual([
      expect.objectContaining({
        messageId: "owner-mention",
        authorDisplayName: "Ada",
        linkAgent: false,
      }),
    ]);
    expect(JSON.stringify(mentioned)).not.toContain("SENTINEL");

    const replied = wait(f, reader, { cursor: mentioned.cursor });
    await parks.next(3);
    ownerSays(f, "owner-reply", "thread-team", "reply");
    const reply = (await ok(await replied)) as WaitAnswer;
    expect(reply.messages).toEqual([
      expect.objectContaining({ messageId: "owner-reply", body: "reply" }),
    ]);
    expect(f.activity.stats().waiters).toBe(0);

    const since = { cursor: posted.relaySeq, timeoutMs: 0 };
    const ids = async (fields: Record<string, unknown>) =>
      ((await ok(await wait(f, reader, { ...since, ...fields }))) as WaitAnswer).messages.map(
        (message) => message.messageId,
      );
    expect(await ids({})).toEqual(["owner-mention", "owner-reply"]);
    expect(await ids({ threadId: "thread-other" })).toEqual(["owner-mention"]);
    expect(await ids({ threadId: "thread-team" })).toEqual(["owner-reply"]);
    expect(await ids({ threadId: "thread-private" })).toEqual([]);
  });

  it("holds at most its link's share of waits, and frees them as they end", async () => {
    const f = await fixture();
    const first = await connect(f, "read-only");
    const agents = [first];
    while (agents.length * MAX_AGENT_CHAT_WAITS_PER_CONNECTION < MAX_AGENT_CHAT_WAITS_PER_LINK)
      agents.push(await connect(f, "read-only", first));
    const late = await connect(f, "read-only", first);
    const elsewhere = await connect(f, "read-only");
    const parks = watchParks(f);
    const controllers: AbortController[] = [];
    const held: Promise<Response>[] = [];
    for (const agent of agents) {
      for (let index = 0; index < MAX_AGENT_CHAT_WAITS_PER_CONNECTION; index++) {
        const controller = new AbortController();
        controllers.push(controller);
        held.push(wait(f, agent, {}, controller.signal));
        await parks.next(held.length - 1);
      }
    }
    await expectCode(await wait(f, late, { timeoutMs: 0 }), 429, "link_read_rate_limited");
    expect((await wait(f, elsewhere, { timeoutMs: 0 })).status).toBe(200);

    controllers.forEach((controller) => controller.abort());
    for (const response of await Promise.all(held)) await expectRefused(response);
    expect(f.activity.stats().waiters).toBe(0);
    expect((await wait(f, late, { timeoutMs: 0 })).status).toBe(200);
  });

  it("refuses a wait whose message arrives after its link ended, before it answers", async () => {
    const f = await fixture();
    const agent = await connect(f, "read-only");
    const parks = watchParks(f);
    const held = wait(f, agent);
    await parks.next(0);
    // The owner's message and the link's end land before the wait wakes.
    appendOwnerOps(f.storage, [
      chatMessageAppend("owner-late", "thread-team", "@Helper late", { authorUserId: OWNER }),
    ]);
    f.storage.revokeShareGrant({
      shareId: agent.shareId,
      grantId: agent.grantId,
      revokedAtMs: 2_000,
    });
    f.activity.wakeLog(workspaceId);
    const refused = await held;
    expect(await refused.clone().text()).not.toContain("late");
    await expectRefused(refused);
  });
});
