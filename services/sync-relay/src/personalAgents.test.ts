import { PERSONAL_AGENTS_PER_ACCOUNT_LIMIT } from "./storage/personalAgents";
import { CHAT_HISTORY_SCAN_BYTES } from "./storage/log";
import type { StorageContext } from "./storage/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import { agentChannelWireId } from "@dohc/security-contract/chat-wire-ids";
import { sha256Hex } from "@dohc/workspace-core/hash";

import type {
  ConsentCredentials,
  CredentialFence,
  CredentialFenceChange,
  CredentialFenceListener,
} from "@dohc/workspace-auth/credentialFence";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";

import { AGENT_CHAT_WAIT_MAX_RESPONSE_BYTES } from "./agentChatRoutes";
import { PERSONAL_WRITE_WORKSPACE_HEADER } from "./collectionWriteRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import { pkceS256Challenge } from "./linkSecurity";

import type { PersonalRunningEntry } from "./personalAgents";
import { startPersonalAgentListener } from "./personalLiveDocumentRoutes.test-helper";
import {
  ownerBrowserOrigin,
  personalAgentOrigin,
  personalCollectionOrigin,
  PERSONAL_MESSAGE_ID_PREFIX,
  PERSONAL_THREAD_ID_PREFIX,
} from "./relayLogInputs";
import type { createSyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";

import {
  appendChatOps,
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  inspect,
  json,
  jsonBody,
  logOp,
  moment,
  putBlob,
  RELAY_EXCHANGE_KEY,
  request,
  resolveTestAccountSession,
  sequenced,
  SHARE_WEB_ORIGIN,
  storagePath,
  testHandler,
  testStorage,
  type ChatOp,
} from "./testing";
import { expectRefused, ok, REDIRECT, VERIFIER } from "./testing/agents";
import { expectHiddenChatUnseen } from "./testing/chatHistory";

const OWNER = "owner";
const DELETION_KEY = "personal-agent-deletion-key-at-least-32-bytes";
const OTHER = "other-account";
const WS_A = "workspace-a";
const WS_B = "workspace-b";
const OTHER_WS = "workspace-other";
// Both sessions predate any password change made in a test.
const SESSIONS: Record<string, string> = {
  "owner-session": OWNER,
  "other-session": OTHER,
};

type Handler = ReturnType<typeof createSyncRelayHandler>;
type Level = "view" | "comment" | "edit";
type Reach = { workspaceId: string; level: Level }[];
type AgentChoice = { kind: "new"; name: string } | { kind: "existing"; agentId: string };
type Fixture = {
  storage: SyncRelayStorage;
  dbPath: string;
  h: Handler;
  now: { value: number };
  fence: FakeFence;
  activity: DiscussionActivityHub;
};
type Signed = {
  clientId: string;
  resource: string;
  accessToken: string;
  refreshToken: string;
  agentId: string;
  connectionId: string;
  fenceEpoch: number;
};

/** The Postgres fence tracks password changes and notifies the relay. */
class FakeFence implements CredentialFence {
  readonly epochs = new Map<string, number>();
  readonly changes: CredentialFenceChange[] = [];
  down = false;
  listener: CredentialFenceListener | undefined;
  private clock = 1_000;
  async readEpoch(userId: string): Promise<number> {
    this.assertUp();
    return this.epochs.get(userId) ?? 0;
  }

  async readConsentCredentials(userId: string): Promise<ConsentCredentials | null> {
    this.assertUp();
    return {
      epoch: this.epochs.get(userId) ?? 0,
      sessionCurrent: !this.epochs.has(userId),
    };
  }

  async changedSince(positionMs: number): Promise<CredentialFenceChange[]> {
    this.assertUp();
    return this.changes.filter((change) => change.changedAtMs >= positionMs);
  }

  listen(listener: CredentialFenceListener): { close(): Promise<void> } {
    this.listener = listener;
    return {
      close: async () => {
        if (this.listener === listener) this.listener = undefined;
      },
    };
  }

  /** A password change commits. Its notification is the test's to deliver. */
  changePassword(userId: string): CredentialFenceChange {
    this.clock += 1_000;
    const change = {
      userId,
      epoch: (this.epochs.get(userId) ?? 0) + 1,
      changedAtMs: this.clock,
    };
    this.epochs.set(userId, change.epoch);
    this.changes.push(change);
    return change;
  }

  private assertUp(): void {
    if (this.down) throw new Error("The database is unreachable.");
  }
}

const resolveSession: ResolveAccountSession = async (incoming) => {
  const sessionId = /(?:^|;\s*)session=([^;]+)/u.exec(incoming.headers.get("cookie") ?? "")?.[1];
  const userId = sessionId === undefined ? undefined : SESSIONS[sessionId];
  if (!sessionId || !userId) throw new UnauthorizedError();
  return { userId, sessionId, expiresAtMs: Number.MAX_SAFE_INTEGER, clientKind: "browser" };
};

const handlers: Handler[] = [];

afterEach(async () => {
  await Promise.all(handlers.splice(0).map((h) => h.dispose()));
  await closeTestStorages();
});

function handler(
  storage: SyncRelayStorage,
  f: Pick<Fixture, "now" | "fence" | "activity">,
): Handler {
  const h = testHandler(storage, {
    nowMs: () => f.now.value,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    credentialFence: f.fence,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
    // Account sessions live in the same Postgres as the fence.
    resolveAccountSession: async (incoming) => {
      if (f.fence.down) throw new Error("The database is unreachable.");
      return await resolveSession(incoming);
    },
    discussionActivity: f.activity,
  });
  handlers.push(h);
  return h;
}

async function fixture(): Promise<Fixture> {
  const storage = await testStorage();
  const parts = {
    now: { value: 10_000 },
    fence: new FakeFence(),
    activity: new DiscussionActivityHub(),
  };
  const h = handler(storage, parts);
  await claimWorkspace(h, OWNER, WS_A);
  await claimWorkspace(h, OWNER, WS_B);
  await claimWorkspace(h, OTHER, OTHER_WS);
  const f = { storage, dbPath: storagePath(storage), h, ...parts };
  await startPersonalAgentListener(f.fence.listener!, h.personalAgents);
  return f;
}

function resourceFor(workspaceId: string): string {
  return `${SHARE_WEB_ORIGIN}/mcp/agent/w/${encodeURIComponent(workspaceId)}`;
}

async function expectCode(response: Response, status: number, code: string): Promise<void> {
  expect(response.status, await response.clone().text()).toBe(status);
  expect((await json(response)).code).toBe(code);
}

function cookie(session: string): Record<string, string> {
  return { cookie: `session=${session}` };
}

/** A call from share-web. `ip` is the address share-web reports for the caller. */
function internal(
  f: Fixture,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const forwarded = request(null, `/sync/link/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return f.h(forwarded);
}

async function registerClient(f: Fixture): Promise<string> {
  const body = await ok(
    await internal(f, "agent-clients", {
      registration: "registered",
      redirectUris: [REDIRECT],
      clientName: "Test agent",
    }),
  );
  return String(body.clientId);
}

function begin(f: Fixture, clientId: string, resource: string): Promise<Response> {
  return internal(f, "agent-authorizations", {
    clientId,
    resource,
    redirectUri: REDIRECT,
    codeChallenge: pkceS256Challenge(VERIFIER),
    codeChallengeMethod: "S256",
    state: "agent-state",
  });
}

async function beginRequest(f: Fixture, clientId: string, workspaceId = WS_A): Promise<string> {
  return String((await ok(await begin(f, clientId, resourceFor(workspaceId)))).requestId);
}

function consent(f: Fixture, requestId: string, session = "owner-session"): Promise<Response> {
  return internal(f, "agent-authorizations/personal-consent", { requestId }, cookie(session));
}

function allow(
  f: Fixture,
  requestId: string,
  input: {
    agent?: AgentChoice;
    reach?: Reach;
    session?: string;
  } = {},
): Promise<Response> {
  return internal(
    f,
    "agent-authorizations/personal-decision",
    {
      requestId,
      decision: "allow",
      agent: input.agent ?? { kind: "new", name: "Helper" },
      reach: input.reach ?? [{ workspaceId: WS_A, level: "view" }],
    },
    cookie(input.session ?? "owner-session"),
  );
}

async function approve(
  f: Fixture,
  input: { clientId: string; reach?: Reach },
): Promise<{ code: string; resource: string }> {
  const requestId = await beginRequest(f, input.clientId);
  const allowed = await ok(await allow(f, requestId, input));
  expect(allowed).toMatchObject({ redirectUri: REDIRECT, state: "agent-state" });
  return { code: String(allowed.code), resource: resourceFor(WS_A) };
}

function redeem(
  f: Fixture,
  input: { clientId: string; code: string; resource: string },
): Promise<Response> {
  return internal(f, "agent-token", {
    grantType: "authorization_code",
    clientId: input.clientId,
    code: input.code,
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
    resource: input.resource,
  });
}

function refresh(
  f: Fixture,
  clientId: string,
  refreshToken: string,
  resource: string,
): Promise<Response> {
  return internal(f, "agent-token", {
    grantType: "refresh_token",
    clientId,
    refreshToken,
    resource,
  });
}

function agentRequest(accessToken: string, resource: string): Request {
  return new Request("http://relay.test/sync/link/agent-chat", {
    headers: {
      authorization: `DohcAgent ${accessToken}`,
      "x-dohc-agent-resource": resource,
      "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
    },
  });
}

async function signIn(f: Fixture, input: { reach?: Reach } = {}): Promise<Signed> {
  const clientId = await registerClient(f);
  const { code, resource } = await approve(f, { ...input, clientId });
  const tokens = await ok(await redeem(f, { clientId, code, resource }));
  const accessToken = String(tokens.accessToken);
  const authority = await f.h.linkAuthority.personal(agentRequest(accessToken, resource));
  return {
    clientId,
    resource,
    accessToken,
    refreshToken: String(tokens.refreshToken),
    agentId: authority.agentId,
    connectionId: authority.connectionId,
    fenceEpoch: authority.fenceEpoch,
  };
}

function expectPersonal(f: Fixture, signed: Pick<Signed, "accessToken" | "resource">) {
  return expect(f.h.linkAuthority.personal(agentRequest(signed.accessToken, signed.resource)));
}

function running(
  f: Fixture,
  signed: Signed,
  workspaceIds: string[],
  kind: PersonalRunningEntry["kind"] = "stream",
) {
  const terminate = vi.fn();
  f.h.personalAgents.register({
    agentId: signed.agentId,
    ownerUserId: OWNER,
    connectionId: signed.connectionId,
    fenceEpoch: signed.fenceEpoch,
    workspaceIds,
    kind,
    terminate,
  });
  return terminate;
}

function owner(
  f: Fixture,
  path: string,
  init: { method: string; body?: unknown } = { method: "GET" },
): Promise<Response> {
  return f.h(
    request(
      OWNER,
      `/sync/personal-agents${path}`,
      init.body === undefined
        ? { method: init.method }
        : {
            method: init.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(init.body),
          },
    ),
  );
}

async function roster(f: Fixture) {
  return (await ok(await owner(f, ""))) as {
    revision: number;
    agents: {
      agentId: string;
      name: string;
      hue: string;
      status: string;
      reportedProduct: string | null;
      reportedVersion: string | null;
      createdAtMs: number;
      signedInAtMs: number | null;
      lastActionAtMs: number | null;
      reach: Reach;
    }[];
    workspaces: {
      workspaceId: string;
      name: string | null;
      role: "owner" | "admin" | "member" | "ended";
    }[];
  };
}

function count(f: Fixture, table: string, where: string, ...params: unknown[]): number {
  return inspect(f.dbPath, (db) =>
    Number(
      db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).get(...params)?.count ??
        0,
    ),
  );
}

function connectionTokens(f: Fixture, connectionId: string): number {
  return count(f, "sync_relay_personal_agent_tokens", "connection_id = ?", connectionId);
}

describe("personal agent sign-in", () => {
  it("asks only the workspace's owner, and offers View, Comment, and Edit over the workspaces it owns", async () => {
    const f = await fixture();
    const clientId = await registerClient(f);
    const requestId = await beginRequest(f, clientId);
    expect(await ok(await consent(f, requestId))).toMatchObject({
      reportedClientName: "Test agent",
      redirectUri: REDIRECT,
      workspaceId: WS_A,
      levels: ["view", "comment", "edit"],
      workspaces: [
        { workspaceId: WS_A, name: null, role: "owner" },
        { workspaceId: WS_B, name: null, role: "owner" },
      ],
      agents: [],
    });
    await expectRefused(await consent(f, requestId, "other-session"));
    await expectRefused(await allow(f, requestId, { session: "other-session" }));
    // No session is a sign-in, not a refusal.
    expect((await internal(f, "agent-authorizations/personal-consent", { requestId })).status).toBe(
      401,
    );

    const elsewhere = await beginRequest(f, clientId, OTHER_WS);
    await expectRefused(await consent(f, elsewhere));
    await expectRefused(await allow(f, elsewhere));
    expect(await ok(await consent(f, elsewhere, "other-session"))).toMatchObject({
      workspaces: [{ workspaceId: OTHER_WS, name: null }],
    });

    await expectRefused(
      await allow(f, requestId, { reach: [{ workspaceId: OTHER_WS, level: "view" }] }),
    );
    await expectRefused(
      await allow(f, requestId, { reach: [{ workspaceId: WS_A, level: "admin" as Level }] }),
    );
    await expectRefused(await allow(f, requestId, { reach: [] }));
    await ok(
      await allow(f, requestId, {
        reach: [
          { workspaceId: WS_A, level: "edit" },
          { workspaceId: WS_B, level: "view" },
        ],
      }),
    );
  });
});

describe("families never mix", () => {
  it("refuses an agent's token at the owner's routes", async () => {
    const f = await fixture();
    const signed = await signIn(f);
    const asAgent = (path: string, init: RequestInit = {}) =>
      f.h(
        new Request(`http://relay.test${path}`, {
          ...init,
          headers: {
            authorization: `DohcAgent ${signed.accessToken}`,
            "x-dohc-agent-resource": signed.resource,
            "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
            "content-type": "application/json",
          },
        }),
      );
    expect((await asAgent("/sync/personal-agents")).status).toBe(404);
    expect(
      (await asAgent(`/sync/personal-agents/${signed.agentId}/sign-out`, { method: "POST" }))
        .status,
    ).toBe(404);
    expect(
      (
        await asAgent(`/sync/personal-agents/${signed.agentId}/reach`, {
          method: "PUT",
          body: JSON.stringify({ reach: [{ workspaceId: WS_B, level: "comment" }] }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await f.h(request(OWNER, "/sync/personal-agents", { headers: cookie("owner-session") })))
        .status,
    ).toBe(404);

    expect((await roster(f)).agents).toEqual([
      expect.objectContaining({ status: "active", reach: [{ workspaceId: WS_A, level: "view" }] }),
    ]);
    await expectPersonal(f, signed).resolves.toMatchObject({ agentId: signed.agentId });
  });
});

describe("revocation", () => {
  it("refuses a request, write, redemption, and refresh once a reset commits, before any notification", async () => {
    const f = await fixture();
    const agent = await signIn(f);
    const authority = await f.h.linkAuthority.personal(
      agentRequest(agent.accessToken, agent.resource),
    );
    await expect(f.h.linkAuthority.freshPersonal(authority)).resolves.toMatchObject({
      connectionId: agent.connectionId,
    });
    const pending = await approve(f, { clientId: agent.clientId });

    f.fence.changePassword(OWNER);
    await expectPersonal(f, agent).rejects.toMatchObject({ code: "not_found" });
    await expect(f.h.linkAuthority.freshPersonal(authority)).rejects.toMatchObject({
      code: "not_found",
    });
    await expectRefused(await redeem(f, { clientId: agent.clientId, ...pending }));
    await expectRefused(await refresh(f, agent.clientId, agent.refreshToken, agent.resource));
    // The direct read refused them: no notification arrived, so nothing was cleaned up.
    expect(connectionTokens(f, agent.connectionId)).toBe(2);
  });

  it("fails closed with 503 while Postgres is down", async () => {
    const f = await fixture();
    const agent = await signIn(f);
    const pending = await approve(f, { clientId: agent.clientId });
    const requestId = await beginRequest(f, agent.clientId);
    f.fence.down = true;

    await expectPersonal(f, agent).rejects.toMatchObject({
      code: "personal_agent_unavailable",
      statusCode: 503,
    });
    await expectCode(
      await redeem(f, { clientId: agent.clientId, ...pending }),
      503,
      "personal_agent_unavailable",
    );
    await expectCode(
      await refresh(f, agent.clientId, agent.refreshToken, agent.resource),
      503,
      "personal_agent_unavailable",
    );
    await expectCode(await consent(f, requestId), 503, "personal_agent_unavailable");
    await expectCode(await allow(f, requestId), 503, "personal_agent_unavailable");
    // The owner's controls create no credentials, so they don't need it.
    expect((await roster(f)).agents).toHaveLength(1);

    f.fence.down = false;
    await expectPersonal(f, agent).resolves.toMatchObject({ connectionId: agent.connectionId });
    await ok(await redeem(f, { clientId: agent.clientId, ...pending }));
  });

  it("signs out the account's agents and ends their running work at account deletion's fence, before purge", async () => {
    const f = await fixture();
    const wake = vi.spyOn(f.activity, "wakeLog");
    const agent = await signIn(f, {
      reach: [
        { workspaceId: WS_A, level: "view" },
        { workspaceId: WS_B, level: "view" },
      ],
    });
    const stream = running(f, agent, [WS_A]);
    const wait = running(f, agent, [WS_B], "wait");
    const pending = await approve(f, { clientId: agent.clientId });

    const context = f.storage as StorageContext;
    initializeAccountDeletion(context, DELETION_KEY);
    const job = fenceAccount(context, DELETION_KEY, OWNER, `${OWNER}@dohc.test`);
    f.h.deleteAccount(
      OWNER,
      job.manifest!.workspaces.map((row) => row.workspaceId),
      job.manifest!.shareIds,
    );

    expect(stream).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledWith(WS_A);
    expect(wake).toHaveBeenCalledWith(WS_B);
    await expectPersonal(f, agent).rejects.toMatchObject({ code: "not_found" });
    await expectRefused(await redeem(f, { clientId: agent.clientId, ...pending }));
    expect(connectionTokens(f, agent.connectionId)).toBe(0);
    // Purge hasn't run: the agent's row is still there, signed out.
    expect(
      count(
        f,
        "sync_relay_personal_agents",
        "agent_id = ? AND status = 'signed_out'",
        agent.agentId,
      ),
    ).toBe(1);
  });
});

describe("the owner's controls", () => {
  it("sets reach only to the account's own workspaces, at View, Comment, or Edit", async () => {
    const f = await fixture();
    const agent = await signIn(f);
    const setReach = async (reach: unknown) =>
      owner(f, `/${agent.agentId}/reach`, {
        method: "PUT",
        body: { reach, revision: (await roster(f)).revision },
      });
    expect((await setReach([{ workspaceId: OTHER_WS, level: "view" }])).status).toBe(400);
    expect((await setReach([{ workspaceId: WS_A, level: "admin" }])).status).toBe(400);
    expect(
      (
        await setReach([
          { workspaceId: WS_A, level: "view" },
          { workspaceId: WS_A, level: "comment" },
        ])
      ).status,
    ).toBe(400);
    expect((await setReach([{ workspaceId: WS_A, level: "view", extra: 1 }])).status).toBe(400);
    expect((await owner(f, `/${agent.agentId}/reach`, { method: "POST" })).status).toBe(405);
    expect((await roster(f)).agents[0]?.reach).toEqual([{ workspaceId: WS_A, level: "view" }]);
    await ok(await setReach([{ workspaceId: WS_A, level: "edit" }]));
    expect((await roster(f)).agents[0]?.reach).toEqual([{ workspaceId: WS_A, level: "edit" }]);
  });
});

type WaitCursor = { v: 1; agentId: string; seqs: Record<string, number>; turn: string | null };
type WaitAnswer = {
  ok: true;
  messages: Array<Record<string, unknown>>;
  cursor: WaitCursor;
  more: boolean;
};
type ChatPage = { messages: Array<Record<string, unknown>>; olderCursor: number | null };

const computerSeqs = new WeakMap<SyncRelayStorage, Map<string, number>>();

function fromComputer(f: Fixture, workspaceId: string, ops: ChatOp[]): void {
  const seqs = computerSeqs.get(f.storage) ?? new Map<string, number>();
  computerSeqs.set(f.storage, seqs);
  for (let start = 0; start < ops.length; start += 500) {
    const batch = ops.slice(start, start + 500);
    const first = seqs.get(workspaceId) ?? 0;
    f.storage.appendLogBatch({
      workspaceId,
      originId: "owner-computer",
      ops: sequenced(batch, first).map(({ payload, ...op }) => ({
        ...op,
        payloadJson: JSON.stringify(payload),
      })),
    });
    seqs.set(workspaceId, first + batch.length);
  }
  f.activity.wakeLog(workspaceId);
}

function ownerSays(
  messageId: string,
  threadId: string,
  body: string,
  parentMessageId?: string,
): ChatOp {
  return chatMessageAppend(messageId, threadId, body, {
    authorUserId: OWNER,
    authorDisplayName: "Ada",
    ...(parentMessageId === undefined ? {} : { parentMessageId }),
  });
}

function chats(f: Fixture, workspaceId: string, agentId: string): void {
  fromComputer(f, workspaceId, [
    chatChannelCreate("wire-team"),
    chatThreadCreate("thread-team", "wire-team"),
    chatThreadCreate("thread-other", "wire-team"),
    chatThreadCreate("thread-dm", agentChannelWireId(agentId)),
  ]);
}

/** A personal agent's tool call, as share-web forwards it. */
function tool(
  f: Fixture,
  agent: Pick<Signed, "accessToken" | "resource">,
  action: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return f.h(
    request(null, `/sync/link/personal-agent/${action}`, {
      method: "POST",
      headers: {
        authorization: `DohcAgent ${agent.accessToken}`,
        "x-dohc-agent-resource": agent.resource,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

function post(f: Fixture, agent: Signed, fields: Record<string, unknown>): Promise<Response> {
  return tool(f, agent, "post", {
    workspaceId: WS_A,
    body: "from the agent",
    idempotencyKey: "post-1",
    ...fields,
  });
}

async function waitOnce(
  f: Fixture,
  agent: Signed,
  fields: Record<string, unknown> = {},
): Promise<WaitAnswer> {
  return (await ok(await tool(f, agent, "wait", { timeoutMs: 0, ...fields }))) as WaitAnswer;
}

function ids(answer: { messages: Array<Record<string, unknown>> }): unknown[] {
  return answer.messages.map((message) => message.messageId);
}

function logOf(f: Fixture, workspaceId: string) {
  return f.storage.fetchLogPage({ workspaceId, sinceRelaySeq: 0, limit: 100_000 }).rows;
}

function payloadOf(row: { payloadJson: string }): Record<string, unknown> {
  return JSON.parse(row.payloadJson) as Record<string, unknown>;
}

async function setReach(f: Fixture, agent: Signed, reach: Reach): Promise<Response> {
  const { revision } = await roster(f);
  return owner(f, `/${agent.agentId}/reach`, { method: "PUT", body: { reach, revision } });
}

describe("a personal agent's posts", () => {
  it("posts as itself from its own origin, with its account, connection, and current name, whatever the request names", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "comment" }] });
    chats(f, WS_A, agent.agentId);
    const dm = agentChannelWireId(agent.agentId);
    const before = logOf(f, WS_A).length;

    for (const forged of [
      { authorUserId: OTHER },
      { authorAgentId: `p-${"b".repeat(26)}` },
      { originId: "owner-computer" },
    ]) {
      expect((await post(f, agent, { channelWireId: dm, ...forged })).status).toBe(400);
    }
    expect(logOf(f, WS_A)).toHaveLength(before);

    const { message } = (await ok(await post(f, agent, { channelWireId: dm }))) as {
      message: Record<string, unknown>;
    };
    expect(message).toMatchObject({
      workspaceId: WS_A,
      channelWireId: dm,
      authorKind: "agent",
      authorDisplayName: "Helper",
      linkAgent: false,
      body: "from the agent",
    });
    expect(String(message.messageId).startsWith(PERSONAL_MESSAGE_ID_PREFIX)).toBe(true);
    expect(String(message.threadId).startsWith(PERSONAL_THREAD_ID_PREFIX)).toBe(true);
    const [thread, appended] = logOf(f, WS_A).slice(before);
    expect(thread).toMatchObject({
      originId: personalAgentOrigin(agent.agentId),
      opKind: "chat.thread.create",
    });
    expect(payloadOf(thread!)).toMatchObject({
      threadId: message.threadId,
      channelWireId: dm,
      lane: "chat",
    });
    expect(appended).toMatchObject({
      originId: personalAgentOrigin(agent.agentId),
      opKind: "chat.message.append",
    });
    expect(payloadOf(appended!)).toMatchObject({
      messageId: message.messageId,
      authorKind: "agent",
      authorUserId: OWNER,
      authorAgentId: agent.agentId,
      agentConnectionId: agent.connectionId,
      authorDisplayName: "Helper",
    });

    expect((await ok(await post(f, agent, { channelWireId: dm }))).message).toMatchObject({
      messageId: message.messageId,
    });
    await expectCode(
      await post(f, agent, { channelWireId: dm, body: "something else" }),
      409,
      "conflict",
    );
    expect(logOf(f, WS_A)).toHaveLength(before + 2);

    await ok(
      await owner(f, `/${agent.agentId}/name`, { method: "PUT", body: { name: "Research" } }),
    );
    expect(
      (await ok(await post(f, agent, { threadId: "thread-team", idempotencyKey: "post-2" })))
        .message,
    ).toMatchObject({
      threadId: "thread-team",
      channelWireId: "wire-team",
      authorDisplayName: "Research",
    });
    expect(count(f, "sync_relay_personal_agent_threads", "agent_id = ?", agent.agentId)).toBe(2);
  });
});

describe("a personal agent's Collection writes", () => {
  const SCHEMA = "name: Packing\nfields:\n  Title:\n    type: text\n";
  const RECORD = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\nSocks\n";
  const created = (path = "trip/packing/Socks.md") => ({
    basedOnPath: null,
    basedOnBlobSha256: null,
    operation: "write",
    afterPath: path,
    afterContentKind: "text",
    afterContentBase64: Buffer.from(RECORD).toString("base64"),
    recordedAtMs: 1,
  });
  const body = (changes: unknown[], fields: Record<string, unknown> = {}) => ({
    workspaceId: WS_A,
    submitId: "submit-1",
    changes,
    ...fields,
  });
  const writingTo = (workspaceId: string) => ({
    [PERSONAL_WRITE_WORKSPACE_HEADER]: encodeURIComponent(workspaceId),
  });
  const write = (
    f: Fixture,
    agent: Signed,
    changes: unknown[],
    fields: Record<string, unknown> = {},
  ) =>
    tool(
      f,
      agent,
      "collection-writes",
      body(changes, fields),
      writingTo(String(fields.workspaceId ?? WS_A)),
    );
  const written = (f: Fixture, agent: Signed) =>
    logOf(f, WS_A).filter((row) => row.originId === personalCollectionOrigin(agent.agentId));

  async function packing(f: Fixture): Promise<void> {
    await putBlob(f.h, OWNER, WS_A, SCHEMA);
    await appendLog(f.h, OWNER, WS_A, [
      moment("trip/packing/collection.yaml", SCHEMA, { originSeq: 0 }),
    ]);
  }

  it("writes at Edit from the agent's own origin, as the agent on its owner's behalf, once per submit", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "edit" }] });
    await packing(f);
    expect(await ok(await write(f, agent, [created()]))).toMatchObject({
      ok: true,
      submitId: "submit-1",
      paths: ["trip/packing/Socks.md"],
      created: true,
    });
    const rows = written(f, agent);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ opKind: "moment.append" });
    expect(payloadOf(rows[0]!)).toMatchObject({
      path: "trip/packing/Socks.md",
      authors: [{ kind: "agent", agentId: agent.agentId, onBehalfOf: OWNER }],
    });
    expect(await ok(await write(f, agent, [created()]))).toMatchObject({
      submitId: "submit-1",
      created: false,
    });
    await expectCode(await write(f, agent, [created("trip/packing/Hats.md")]), 409, "conflict");
    expect(written(f, agent)).toHaveLength(1);
  });

  it("refuses at View and Comment, any file outside a Collection, a workspace out of reach, and a field it does not take", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "view" }] });
    await packing(f);
    await expectCode(await write(f, agent, [created()]), 403, "personal_agent_edit_needed");
    await ok(await setReach(f, agent, [{ workspaceId: WS_A, level: "comment" }]));
    await expectCode(await write(f, agent, [created()]), 403, "personal_agent_edit_needed");
    await ok(await setReach(f, agent, [{ workspaceId: WS_A, level: "edit" }]));
    for (const path of ["notes.md", "notes/a.md", "trip/packing/photo.png"]) {
      await expectCode(
        await write(f, agent, [created(path)]),
        403,
        "personal_agent_not_collection",
      );
    }
    await expectCode(
      await write(f, agent, [created()], { workspaceId: OTHER_WS }),
      403,
      "personal_agent_out_of_reach",
    );
    expect((await write(f, agent, [created()], { note: "extra" })).status).toBe(400);
    // Its tool passes this reason on, so it says what to fix.
    const unread = await write(f, agent, [{ ...created(), afterContentBase64: "QR==" }]);
    expect({ status: unread.status, body: await json(unread) }).toMatchObject({
      status: 403,
      body: { code: "share_op_rejected", error: expect.stringContaining("standard base64") },
    });
    expect(written(f, agent)).toEqual([]);
  });
});

describe("a personal agent's tools", () => {
  it("reads a file's comments where Main has it, whatever a version did with it", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "comment" }] });
    await putBlob(f.h, OWNER, WS_A, "a page");
    const page = (path: string, versionId: string, beforePath?: string) =>
      moment(path, "a page", {
        objectId: "page",
        versionId,
        ...(beforePath ? { operation: "rename", beforePath, beforeContent: "a page" } : {}),
      });
    const ops = [
      page("docs/page.md", "main"),
      logOp("chat.thread.create", {
        threadId: "t",
        title: "",
        createdAtMs: 1,
        linkedAtMs: 1,
        linkedObjectId: "page",
      }),
      logOp(
        "chat.message.append",
        chatMessageAppend("m", "t", "hi", { authorUserId: OWNER }).payload,
      ),
      page("docs/page.md", "draft"),
      page(".env", "draft", "docs/page.md"),
      moment("docs/page.md", "a page", { objectId: "other", versionId: "draft" }),
    ].map((op, originSeq) => ({ ...op, originSeq }));
    await appendLog(f.h, OWNER, WS_A, ops, { originId: "comments-computer" });

    for (const target of [{ filePath: "docs/page.md" }, { threadId: "t" }]) {
      const read = await ok(await tool(f, agent, "discussion", { workspaceId: WS_A, ...target }));
      expect(read).toMatchObject({ filePath: "docs/page.md", messages: [{ messageId: "m" }] });
    }
    const posted = await ok(await post(f, agent, { threadId: "t" }));
    expect(posted.message).toMatchObject({ threadId: "t", filePath: "docs/page.md" });
  });

  it("say which messages on a shared file nobody but their owner reads", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "view" }] });
    await putBlob(f.h, OWNER, WS_A, "a page");
    const page = (path: string, beforePath?: string) =>
      moment(path, "a page", {
        objectId: "page",
        versionId: "main",
        ...(beforePath ? { operation: "rename", beforePath, beforeContent: "a page" } : {}),
      });
    const thread = (threadId: string) => [
      logOp("chat.thread.create", {
        threadId,
        title: "",
        createdAtMs: 1,
        linkedAtMs: 1,
        linkedObjectId: "page",
      }),
      logOp(
        "chat.message.append",
        chatMessageAppend(`${threadId}-1`, threadId, "hi", { authorUserId: OWNER }).payload,
      ),
    ];
    let originSeq = 0;
    const append = (...ops: ReturnType<typeof logOp>[]) =>
      appendLog(
        f.h,
        OWNER,
        WS_A,
        ops.map((each) => ({ ...each, originSeq: originSeq++ })),
        { originId: "comments-computer" },
      );
    const marks = async (target: Record<string, string>) => {
      const read = await ok(await tool(f, agent, "discussion", { workspaceId: WS_A, ...target }));
      const messages = read.messages as { threadId: string; ownerOnly?: true }[];
      return Object.fromEntries(messages.map((each) => [each.threadId, each.ownerOnly]));
    };
    await append(page("private/page.md"), ...thread("before"));
    expect(await marks({ filePath: "private/page.md" })).toEqual({ before: undefined });
    await createShare(f.h, OWNER, WS_A, {
      recipientEmail: "eve@example.test",
      paths: ["docs"],
      access: "view",
    });
    await append(page("docs/page.md", "private/page.md"), ...thread("after"));
    expect(await marks({ filePath: "docs/page.md" })).toEqual({ before: true, after: undefined });
    expect(await marks({ threadId: "before" })).toEqual({ before: true });
    expect(await marks({ threadId: "after" })).toEqual({ after: undefined });
  });

  it("serve only a personal agent's token at its address, with the relay exchange key, by POST", async () => {
    const f = await fixture();
    const agent = await signIn(f);
    await ok(await tool(f, agent, "files", { workspaceId: WS_A }));
    await expectRefused(
      await f.h(
        request(null, "/sync/link/personal-agent/files", {
          method: "POST",
          headers: {
            authorization: `DohcAgent ${agent.accessToken}`,
            "x-dohc-agent-resource": agent.resource,
            "content-type": "application/json",
          },
          body: JSON.stringify({ workspaceId: WS_A }),
        }),
      ),
    );
    await expectRefused(
      await tool(f, { ...agent, accessToken: "x".repeat(43) }, "files", { workspaceId: WS_A }),
    );
    await expectRefused(
      await tool(f, { ...agent, resource: resourceFor(WS_B) }, "files", { workspaceId: WS_A }),
    );
    expect(
      (await f.h(request(null, "/sync/link/personal-agent/files", { method: "GET" }))).status,
    ).toBe(405);
    expect((await tool(f, agent, "list", {})).status).toBe(404);
    expect((await tool(f, agent, "files", { workspaceId: WS_A, extra: 1 })).status).toBe(400);
  });
});

describe("a personal agent's reads", () => {
  it("keeps a secret file out of the file list, and its bytes out of reach", async () => {
    const f = await fixture();
    const agent = await signIn(f);
    const sha = await putBlob(f.h, OWNER, WS_A, "hello");
    const ciphertext = await putBlob(f.h, OWNER, WS_A, "ciphertext");
    const plaintext = await putBlob(f.h, OWNER, WS_A, "KEY=value");
    await appendLog(f.h, OWNER, WS_A, [
      moment("notes/a.md", "hello", { originSeq: 0 }),
      moment("config/.env.local", "KEY=value", { originSeq: 1 }),
      {
        originSeq: 2,
        opKind: "secret.file.put",
        recordedAtMs: 1_002,
        payload: {
          versionId: "main",
          path: "config/.env",
          metadata: { origin: "user" },
          ivBase64: "AA==",
          authTagBase64: "AA==",
          ciphertextSha256: ciphertext,
          byteLength: 10,
        },
      },
    ]);

    const listed = await ok(await tool(f, agent, "files", { workspaceId: WS_A }));
    expect(listed.files).toEqual([
      expect.objectContaining({ path: "notes/a.md", blobSha256: sha }),
    ]);
    expect(JSON.stringify(listed)).not.toContain("config/");
    await expectRefused(await tool(f, agent, "blob", { workspaceId: WS_A, sha256: ciphertext }));
    await expectRefused(await tool(f, agent, "blob", { workspaceId: WS_A, sha256: plaintext }));
  });
});

// A Room is a canvas's conversation: a Group whose folder is the canvas folder.
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const OTHER_CANVAS = "canvas-66666666-2222-4333-8444-555555555555";
const ROOM = "wire-room";
const BEN = "ben";

async function canvasRoom(f: Fixture) {
  const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "comment" }] });
  fromComputer(f, WS_A, [
    chatChannelCreate(ROOM, { folderPath: CANVAS, type: "chat" }),
    chatThreadCreate("thread-room", ROOM, { lane: "chat" }),
  ]);
  const read = () => tool(f, agent, "chat", { workspaceId: WS_A, channelWireId: ROOM });
  const roomChat = async () => ids((await ok(await read())) as ChatPage);
  const send = (as: string, path: string, body: unknown) => f.h(request(as, path, jsonBody(body)));
  const shareCanvas = async (access: "view" | "comment" | "edit" = "comment") =>
    (await ok(
      await send(OWNER, `/sync/${WS_A}/canvas-shares`, {
        canvasFolder: CANVAS,
        channelWireId: ROOM,
        recipientUserId: BEN,
        access,
      }),
    )) as { shareId: string; roomShareId: string };
  return { agent, read, roomChat, send, shareCanvas };
}

describe("a post in a received canvas's Room", () => {
  it("lands only in the Room, only at Comment or Edit, and not once the canvas share ends", async () => {
    const f = await fixture();
    const { send, shareCanvas } = await canvasRoom(f);
    fromComputer(f, WS_A, [
      chatChannelCreate("wire-other", { folderPath: OTHER_CANVAS, type: "chat" }),
      chatThreadCreate("thread-other", "wire-other", { lane: "chat" }),
    ]);
    const posted = () => logOf(f, WS_A).filter((row) => payloadOf(row).authorUserId === BEN);
    const post = (roomShareId: string, id: string, threadId = "thread-room") =>
      // Each from its own origin, so only its channel and grant decide it.
      send(BEN, `/sync/shares/${roomShareId}/log`, {
        originId: `ben-${id}`,
        ops: sequenced([
          chatMessageAppend(id, threadId, id, { authorUserId: BEN, authorDisplayName: "Ben" }),
        ]),
      });

    // At View the Room is read-only for Ben.
    const atView = await shareCanvas("view");
    expect((await post(atView.roomShareId, "at-view")).status).toBe(403);
    await ok(
      await f.h(request(OWNER, `/sync/shares/${atView.shareId}/revoke`, { method: "POST" })),
    );

    // At Comment a post lands in the Room, and in no other channel.
    const atComment = await shareCanvas("comment");
    await ok(await post(atComment.roomShareId, "in-room"));
    const elsewhere = await post(atComment.roomShareId, "elsewhere", "thread-other");
    expect([403, 404]).toContain(elsewhere.status);

    // Once the canvas share ends, so does the Room's.
    await ok(
      await f.h(request(OWNER, `/sync/shares/${atComment.shareId}/revoke`, { method: "POST" })),
    );
    expect((await post(atComment.roomShareId, "after-end")).status).toBe(404);

    // At Edit a post lands in the Room too.
    const atEdit = await shareCanvas("edit");
    await ok(await post(atEdit.roomShareId, "at-edit"));
    expect(posted().map((row) => payloadOf(row).messageId)).toEqual(["in-room", "at-edit"]);
  });
});

describe("a personal agent in a canvas Room", () => {
  function expectNoParent(message: Record<string, unknown>) {
    expect(message).not.toHaveProperty("parentMessageId");
    expect(message).not.toHaveProperty("parentRelaySeq");
  }

  it("follows the question's file through a rename and never substitutes the old path's new occupant", async () => {
    const f = await fixture();
    const { read, agent } = await canvasRoom(f);
    const threadId = "thread-room";
    const messageId = "proofs";
    const pathHint = "Draft.md";
    const path = "Final.md";
    const blobSha256 = await putBlob(f.h, OWNER, WS_A, "# Proof");
    await putBlob(f.h, OWNER, WS_A, "# Replacement");
    const attach = (objectId: string, hint: string): ChatOp => ({
      opKind: "chat.attachment.add",
      payload: {
        threadId,
        messageId,
        targetKind: "file",
        createdAtMs: 3,
        objectId,
        pathHint: hint,
        attachmentId: sha256Hex(messageId + "file" + objectId),
      },
    });
    fromComputer(f, WS_A, [
      moment(pathHint, "# Proof", { objectId: "original" }),
      moment(".env", "# Replacement", { objectId: "hidden" }),
      chatMessageAppend(messageId, threadId, "Approve?", {
        authorKind: "agent",
        authorUserId: OWNER,
      }),
      { opKind: "chat.decision.set", payload: { threadId, messageId, state: "open", atMs: 3 } },
      attach("original", pathHint),
      attach("hidden", "Former.md"),
    ]);
    const files = async () => ((await ok(await read())) as ChatPage).messages[0]!.currentFiles;
    expect(await files()).toEqual([{ path: pathHint, blobSha256 }]);
    fromComputer(f, WS_A, [
      moment(path, "# Proof", {
        objectId: "original",
        operation: "rename",
        beforePath: pathHint,
        beforeContent: "# Proof",
      }),
      moment(pathHint, "# Replacement", { objectId: "other" }),
    ]);
    // An attachment from another writer cannot add the replacement to this question.
    await appendLog(f.h, OWNER, WS_A, sequenced([attach("other", pathHint)]), {
      originId: "another-computer",
    });
    expect(await files()).toEqual([{ path, blobSha256 }]);
    expect(
      await (await tool(f, agent, "blob", { workspaceId: WS_A, sha256: blobSha256 })).text(),
    ).toBe("# Proof");
    fromComputer(f, WS_A, [
      moment(path, "", {
        objectId: "original",
        operation: "delete",
        beforePath: path,
        beforeContent: "# Proof",
        afterPath: null,
        afterContent: null,
      }),
    ]);
    expect(await files()).toBeUndefined();
  });

  it("links a decision to the owner's exact reply across pages, even after another suggestion", async () => {
    const f = await fixture();
    const { agent } = await canvasRoom(f);
    const threadId = "thread-room";
    const poll = { threadId, messageId: "question", options: ["A", "B"] };
    const resolved = { state: "resolved", chosenOption: "B", resolvedByMessageId: "answer" };
    fromComputer(f, WS_A, [
      chatMessageAppend("question", threadId, "Which layout?", {
        authorKind: "agent",
        authorUserId: OWNER,
      }),
      ownerSays("answer", threadId, "B\n\nKeep the newer photos"),
      { opKind: "chat.decision.set", payload: { ...poll, ...resolved, atMs: 5 } },
      { opKind: "chat.decision.set", payload: { ...poll, state: "open", atMs: 4 } },
      ownerSays("later", threadId, "For another draft I prefer A", "answer"),
    ]);
    const page = async (before?: number | null) =>
      (await ok(
        await tool(f, agent, "chat", { workspaceId: WS_A, channelWireId: ROOM, limit: 2, before }),
      )) as ChatPage;
    const recent = await page();
    const [question] = (await page(recent.olderCursor)).messages;
    expect(question).toMatchObject({
      ...poll,
      decisionState: "resolved",
      chosenOption: "B",
      resolvedByMessageId: "answer",
    });
    const reply = recent.messages.find((m) => m.messageId === question!.resolvedByMessageId);
    expect(reply).toMatchObject({
      relaySeq: question!.resolvedByRelaySeq,
      body: "B\n\nKeep the newer photos",
    });
    expect(payloadOf(logOf(f, WS_A).at(-1)!)).toMatchObject({
      messageId: "later",
      parentMessageId: "answer",
    });
    expect.soft(recent.messages[0]).toMatchObject({
      messageId: "later",
      parentMessageId: "answer",
      parentRelaySeq: reply!.relaySeq,
    });

    expect(
      f.storage.deleteWorkspaceMessage({
        workspaceId: WS_A,
        threadId,
        messageId: "answer",
        actor: { kind: "account", userId: OWNER },
        nowMs: 10,
      }).ok,
    ).toBe(true);
    const after = (await ok(
      await tool(f, agent, "chat", { workspaceId: WS_A, channelWireId: ROOM }),
    )) as ChatPage;
    const remaining = after.messages.find((m) => m.messageId === "question");
    expect(remaining).toMatchObject({ decisionState: "resolved" });
    expect(remaining).not.toHaveProperty("resolvedByMessageId");
    expect(remaining).not.toHaveProperty("resolvedByRelaySeq");
    expect(remaining).not.toHaveProperty("chosenOption");
    expectNoParent(after.messages.find((m) => m.messageId === "later")!);
  });

  it("omits both reply coordinates for missing, ambiguous, deleted or other-thread messages", async () => {
    const f = await fixture();
    const { read } = await canvasRoom(f);
    const thread = "thread-room";
    fromComputer(f, WS_A, [
      chatThreadCreate("other-thread", ROOM, { lane: "chat" }),
      ownerSays("elsewhere", "other-thread", "B"),
      ownerSays("twice", thread, "B"),
      ownerSays("twice", thread, "A"),
      ownerSays("live", thread, "B"),
      ownerSays("gone", thread, "A", "live"),
      ownerSays("missing", thread, "A", "absent"),
      ownerSays("crossed", thread, "A", "elsewhere"),
      ownerSays("self", thread, "A", "self"),
      ownerSays("ambiguous", thread, "A", "twice"),
      ownerSays("duplicate", thread, "first"),
      ownerSays("duplicate", thread, "second", "live"),
      ownerSays(" bad ", thread, "B"),
      ownerSays("malformed", thread, "A", " bad "),
    ]);
    expect(
      f.storage.deleteWorkspaceMessage({
        workspaceId: WS_A,
        threadId: thread,
        messageId: "gone",
        actor: { kind: "account", userId: OWNER },
        nowMs: 10,
      }).ok,
    ).toBe(true);
    const page = (await ok(await read())) as ChatPage;
    expect(ids(page)).toEqual([
      "malformed",
      " bad ",
      "duplicate",
      "duplicate",
      "ambiguous",
      "self",
      "crossed",
      "missing",
      "gone",
      "live",
      "twice",
      "twice",
      "elsewhere",
    ]);
    expect(page.messages.find((m) => m.messageId === "gone")).toMatchObject({
      body: null,
      deletedAtMs: 10,
    });
    page.messages.forEach(expectNoParent);
  });

  it("keeps the owner's browser reply to their agent only in a private Room", async () => {
    const f = await fixture();
    const { agent, read } = await canvasRoom(f);
    const parent = PERSONAL_MESSAGE_ID_PREFIX + "question";
    const thread = "thread-room";
    appendChatOps(
      f.storage,
      WS_A,
      [
        chatMessageAppend(parent, thread, "Which photo?", {
          authorKind: "agent",
          authorUserId: OWNER,
          authorAgentId: agent.agentId,
          agentConnectionId: agent.connectionId,
          authorDisplayName: "Helper",
        }),
      ],
      personalAgentOrigin(agent.agentId),
    );
    appendChatOps(
      f.storage,
      WS_A,
      [ownerSays("browser", thread, "A", parent)],
      ownerBrowserOrigin(OWNER),
    );
    const page = (await ok(await read())) as ChatPage;
    expect(page.messages).toMatchObject([
      { messageId: "browser", parentMessageId: parent, parentRelaySeq: page.messages[1]!.relaySeq },
      { messageId: parent, authorKind: "agent" },
    ]);
    fromComputer(f, WS_A, [
      chatChannelCreate("wire-team"),
      chatThreadCreate("team", "wire-team", { lane: "chat" }),
      ownerSays("first", "team", "Which photo?"),
      ownerSays("next", "team", "B", "first"),
    ]);
    const group = (await ok(
      await tool(f, agent, "chat", { workspaceId: WS_A, channelWireId: "wire-team" }),
    )) as ChatPage;
    expect(ids(group)).toEqual(["next", "first"]);
    group.messages.forEach(expectNoParent);
  });

  it("finds a late parent but never links across a restore in either direction", async () => {
    const f = await fixture();
    const { read } = await canvasRoom(f);
    const thread = "thread-room";
    fromComputer(f, WS_A, [ownerSays("old", thread, "B"), ownerSays("reply", thread, "A", "late")]);
    const history = async () => ((await ok(await read())) as ChatPage).messages;
    expectNoParent((await history())[0]!);
    fromComputer(f, WS_A, [ownerSays("late", thread, "B")]);
    const [parent, reply] = await history();
    expect.soft(reply).toMatchObject({
      messageId: "reply",
      parentMessageId: "late",
      parentRelaySeq: parent!.relaySeq,
    });
    expect(
      f.storage.rotateWorkspaceIdentity({
        workspaceId: WS_A,
        ownerUserId: OWNER,
        replicationEpoch: "restored",
        streamIdentity: "new-stream",
        rotatedAtMs: 20,
      }),
    ).toBe("rotated");
    fromComputer(f, WS_A, [
      ownerSays("late", thread, "Replacement"),
      ownerSays("new", thread, "A", "old"),
    ]);
    const restored = await history();
    expect(restored.map((m) => m.messageId)).toEqual(["new", "late", "late", "reply", "old"]);
    restored.forEach(expectNoParent);
  });

  it("charges a repeated parent once and keeps the question when the reply budget runs out", async () => {
    const f = await fixture();
    const { agent } = await canvasRoom(f);
    const threadId = "thread-room";
    const parent = (id: string) =>
      chatMessageAppend(id, threadId, "B", {
        authorUserId: OWNER,
        pad: "x".repeat(CHAT_HISTORY_SCAN_BYTES / 2),
      });
    fromComputer(f, WS_A, [
      parent("first"),
      parent("second"),
      ownerSays("question", threadId, "Which photo?", "first"),
      {
        opKind: "chat.decision.set",
        payload: { threadId, messageId: "question", state: "open", atMs: 5 },
      },
      ownerSays("one", threadId, "A", "second"),
      ownerSays("two", threadId, "Keep the photos.", "second"),
    ]);
    const read = async (before?: number | null, limit = 3) =>
      (await ok(
        await tool(f, agent, "chat", {
          workspaceId: WS_A,
          channelWireId: ROOM,
          limit,
          before,
        }),
      )) as ChatPage;
    const recent = await read();
    const older = await read(recent.olderCursor);
    expect(older.messages[0]).toMatchObject({ messageId: "second" });
    const link = { parentMessageId: "second", parentRelaySeq: older.messages[0]!.relaySeq };
    expect(recent.messages).toMatchObject([
      link,
      link,
      { messageId: "question", decisionState: "open" },
    ]);
    const question = recent.messages[2]!;
    expectNoParent(question);

    // Reading the open question alone restores its link to the other answer.
    const single = await read(Number(question.relaySeq) + 1, 1);
    const [first] = (await read(older.olderCursor)).messages;
    expect(first).toMatchObject({ messageId: "first" });
    expect(single.messages).toEqual([
      { ...question, parentMessageId: "first", parentRelaySeq: first!.relaySeq },
    ]);
  });

  it("keeps a page of replies within the byte limit and resumes without losing a message", async () => {
    const f = await fixture();
    const { agent } = await canvasRoom(f);
    const thread = "thread-room";
    const replies = Array.from({ length: 90 }, (_, index) => `reply-${index}`);
    const body = "x".repeat(6_000);
    fromComputer(f, WS_A, [
      ownerSays("answer", thread, "B"),
      ...replies.map((id) => ownerSays(id, thread, body, "answer")),
    ]);
    const page = async (before?: number | null, limit = 100) => {
      const response = await tool(f, agent, "chat", {
        workspaceId: WS_A,
        channelWireId: ROOM,
        limit,
        before,
      });
      expect((await response.clone().arrayBuffer()).byteLength).toBeLessThanOrEqual(
        AGENT_CHAT_WAIT_MAX_RESPONSE_BYTES,
      );
      return (await ok(response)) as ChatPage;
    };
    const first = await page();
    expect(first.olderCursor).toBe(first.messages.at(-1)!.relaySeq);
    const second = await page(first.olderCursor);
    expect(second.olderCursor).toBeNull();
    expect([...ids(first), ...ids(second)]).toEqual([...replies.toReversed(), "answer"]);
    expect([...first.messages, ...second.messages].slice(0, -1).every((m) => m.body === body)).toBe(
      true,
    );

    // A message whose body cannot fit even on its own page cannot supply readable evidence.
    fromComputer(f, WS_A, [
      ownerSays("oversized", thread, "x".repeat(AGENT_CHAT_WAIT_MAX_RESPONSE_BYTES), "answer"),
      ownerSays("small", thread, "A", "oversized"),
    ]);
    const small = await page();
    expect(ids(small)).toEqual(["small"]);
    const large = await page(small.olderCursor);
    expect(large.messages[0]).toMatchObject({
      messageId: "oversized",
      body: null,
      bodyTooLarge: true,
    });
    expectNoParent(small.messages[0]!);
    expectNoParent(large.messages[0]!);

    // Measure the existing frame and decision. Leave enough for the cursor reserve,
    // but too little for a parent. The question and its answer link must still fit.
    const poll = (messageId: string, text: string, parent?: string) => [
      ownerSays(messageId, thread, text, parent),
      {
        opKind: "chat.decision.set",
        payload: {
          threadId: thread,
          messageId,
          state: "resolved",
          atMs: 5,
          options: ["A", "B"],
          chosenOption: "B",
          resolvedByMessageId: "answer",
        },
      },
    ];
    fromComputer(f, WS_A, poll("test", "x"));
    const frame = Buffer.byteLength(JSON.stringify(await page(undefined, 1)));
    const full = "x".repeat(AGENT_CHAT_WAIT_MAX_RESPONSE_BYTES - frame - 24);
    fromComputer(f, WS_A, poll("poll", full, "reply-0"));
    const [question] = (await page(undefined, 2)).messages;
    expect(question!.body === full).toBe(true);
    expect(question).toMatchObject({
      decisionState: "resolved",
      chosenOption: "B",
      resolvedByMessageId: "answer",
    });
    expectNoParent(question!);
    // Even a single-message reread cannot fit this link alongside the decision.
    expect((await page(Number(question!.relaySeq) + 1, 1)).messages).toEqual([question]);
  });

  it("learns nothing of where other people posted in it", async () => {
    const f = await fixture();
    const { agent } = await canvasRoom(f);
    await expectHiddenChatUnseen(f.storage, WS_A, {
      seen: (id) => ownerSays(id, "thread-room", "hello", "hidden-0"),
      hidden: (id, pad) =>
        chatMessageAppend(id, "thread-room", "from Ben", { authorUserId: BEN, pad }),
      windows: 1,
      read: (page) => tool(f, agent, "chat", { workspaceId: WS_A, channelWireId: ROOM, ...page }),
    });
  });

  it("takes no part while the canvas is shared, and afterwards reads only its person's messages there", async () => {
    const f = await fixture();
    const { agent, read, roomChat, send, shareCanvas } = await canvasRoom(f);
    fromComputer(f, WS_A, [ownerSays("private", "thread-room", "@Helper while private")]);
    let answer = await waitOnce(f, agent);
    expect(ids(answer)).toEqual(["private"]);
    expect(await roomChat()).toEqual(["private"]);

    const { shareId, roomShareId } = await shareCanvas();
    await ok(
      await send(BEN, `/sync/shares/${roomShareId}/log`, {
        originId: "ben-computer",
        ops: sequenced([
          chatMessageAppend("from-ben", "thread-room", "hello", {
            authorUserId: BEN,
            authorDisplayName: "Ben",
          }),
        ]),
      }),
    );
    fromComputer(f, WS_A, [
      ownerSays("shared", "thread-room", "@Helper while shared", "from-ben"),
      {
        opKind: "chat.decision.set",
        payload: {
          threadId: "thread-room",
          messageId: "private",
          state: "resolved",
          atMs: 5,
          options: ["A", "B"],
          chosenOption: "B",
          resolvedByMessageId: "from-ben",
        },
      },
    ]);
    answer = await waitOnce(f, agent, { cursor: answer.cursor });
    expect(ids(answer)).toEqual([]);
    await expectRefused(await read());

    // Once the share ends, the Room shows the agent its person's messages alone, and a new mention wakes it.
    await ok(await f.h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" })));
    expect(await roomChat()).toEqual(["shared", "private"]);
    const history = await ok(await read());
    expect(JSON.stringify(history)).not.toContain("from-ben");
    expect(JSON.stringify(history)).not.toContain("parentRelaySeq");
    expect(JSON.stringify(history)).not.toContain("chosenOption");
    fromComputer(f, WS_A, [ownerSays("after", "thread-room", "@Helper after")]);
    expect(ids(await waitOnce(f, agent, { cursor: answer.cursor }))).toEqual(["after"]);
  });

  it("counts a share of the Room alone, of the whole version, an invite by email, a path in another case, and a share it can't read", async () => {
    const f = await fixture();
    const { read, roomChat, send } = await canvasRoom(f);
    fromComputer(f, WS_A, [ownerSays("private", "thread-room", "hello")]);
    const share = async (body: Record<string, unknown>) =>
      (await ok(await send(OWNER, `/sync/${WS_A}/shares`, body))) as {
        shareId: string;
      };
    const revoke = async (shareId: string) =>
      await ok(await f.h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" })));

    for (const body of [
      { recipientUserId: BEN, channelWireId: ROOM },
      { recipientUserId: BEN, paths: [], versionId: "v1", access: "view" },
      { recipientEmail: "invitee@example.test", paths: [`${CANVAS}/notes.md`], access: "view" },
      { recipientUserId: BEN, paths: [`${CANVAS.toUpperCase()}/notes.md`], access: "view" },
    ]) {
      const { shareId } = await share(body);
      await expectRefused(await read());
      await revoke(shareId);
      expect(await roomChat()).toEqual(["private"]);
    }

    const { shareId } = await share({
      recipientUserId: BEN,
      paths: [OTHER_CANVAS],
      access: "view",
    });
    expect(await roomChat()).toEqual(["private"]);
    (f.storage as StorageContext).db
      .prepare("UPDATE sync_relay_shares SET selector_json = '{' WHERE share_id = ?")
      .run(shareId);
    await expectRefused(await read());
  });

  it("posts in a private Room, and is refused there, in a new thread or a reply, while it's shared", async () => {
    const f = await fixture();
    const { agent, shareCanvas } = await canvasRoom(f);
    const { message } = (await ok(await post(f, agent, { channelWireId: ROOM }))) as {
      message: { threadId: string };
    };
    const before = logOf(f, WS_A).length;

    const { shareId } = await shareCanvas();
    // A retry of the post that landed before the share answers with it, and writes nothing.
    expect(await ok(await post(f, agent, { channelWireId: ROOM }))).toMatchObject({ message });
    for (const [place, idempotencyKey] of [
      [{ channelWireId: ROOM }, "post-2"],
      [{ threadId: message.threadId }, "post-3"],
      [{ threadId: "thread-room" }, "post-4"],
    ] as const) {
      await expectCode(
        await post(f, agent, { ...place, idempotencyKey }),
        403,
        "personal_agent_room_shared",
      );
    }
    expect(logOf(f, WS_A)).toHaveLength(before);

    await ok(await f.h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" })));
    await ok(await post(f, agent, { threadId: message.threadId, idempotencyKey: "post-5" }));
  });
});

describe("removing a personal agent", () => {
  it("reserves the last roster place for one agent, whether new or restored", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "view" }] });
    await ok(await owner(f, `/${agent.agentId}/remove`, { method: "POST" }));
    const db = (f.storage as StorageContext).db;
    const add = db.prepare(`INSERT INTO sync_relay_personal_agents
      (agent_id, owner_user_id, name, hue, status, epoch, created_at_ms)
      SELECT ?, owner_user_id, name, hue, 'signed_out', 1, created_at_ms
      FROM sync_relay_personal_agents WHERE agent_id = ?`);
    const id = (i: number) =>
      `p-${i.toString(2).padStart(26, "0").replaceAll("0", "a").replaceAll("1", "b")}`;
    for (let i = 0; i < PERSONAL_AGENTS_PER_ACCOUNT_LIMIT; i++) add.run(id(i), agent.agentId);
    const client = await registerClient(f);
    const requestId = await beginRequest(f, client, WS_A);
    expect((await allow(f, requestId)).status).toBe(404);
    const restore = () => owner(f, `/${agent.agentId}/restore`, { method: "POST" });
    const full = await restore();
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({
      code: "conflict",
      error: `This account allows up to ${PERSONAL_AGENTS_PER_ACCOUNT_LIMIT} personal agents and already has ${PERSONAL_AGENTS_PER_ACCOUNT_LIMIT}. Remove an agent before restoring this one.`,
    });
    await ok(
      await allow(f, await beginRequest(f, client, WS_A), {
        agent: { kind: "existing", agentId: id(0) },
      }),
    );
    await ok(await owner(f, `/${id(1)}/remove`, { method: "POST" }));
    expect((await restore()).status).toBe(200);
    expect(count(f, "sync_relay_personal_agents", "status != 'removed'")).toBe(
      PERSONAL_AGENTS_PER_ACCOUNT_LIMIT,
    );
  });
  it("removes an active personal agent in one step, ends its credentials, and restores it signed out", async () => {
    const f = await fixture();
    const agent = await signIn(f, {
      reach: [{ workspaceId: WS_A, level: "view" }],
    });
    expect((await tool(f, agent, "workspaces", {})).status).toBe(200);

    const removed = await ok(await owner(f, `/${agent.agentId}/remove`, { method: "POST" }));
    expect(removed.agent).toMatchObject({ agentId: agent.agentId, status: "removed" });
    expect((await tool(f, agent, "workspaces", {})).status).toBe(404);

    const restored = await ok(await owner(f, `/${agent.agentId}/restore`, { method: "POST" }));
    expect(restored.agent).toMatchObject({ agentId: agent.agentId, status: "signed_out" });
    expect((await tool(f, agent, "workspaces", {})).status).toBe(404);
  });
});
