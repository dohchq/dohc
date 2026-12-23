import type { StorageContext } from "./storage/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import { agentChannelWireId } from "@dohc/security-contract/chat-wire-ids";

import type {
  ConsentCredentials,
  CredentialFence,
  CredentialFenceChange,
  CredentialFenceListener,
} from "@dohc/workspace-auth/credentialFence";
import type { WorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import {
  createAccountSessionResolver,
  UnauthorizedError,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";

import { PERSONAL_WRITE_WORKSPACE_HEADER } from "./collectionWriteRoutes";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorResponse, notFound } from "./errors";
import { pkceS256Challenge } from "./linkSecurity";

import { type PersonalRunningEntry } from "./personalAgents";
import {
  personalAgentOrigin,
  personalCollectionOrigin,
  PERSONAL_MESSAGE_ID_PREFIX,
  PERSONAL_THREAD_ID_PREFIX,
} from "./relayLogInputs";
import type { createSyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";

import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  inspect,
  inspectDatabase,
  json,
  jsonBody,
  moment,
  putBlob,
  RELAY_EXCHANGE_KEY,
  reopenTestStorage,
  request,
  resolveTestAccountSession,
  sequenced,
  SHARE_WEB_ORIGIN,
  storagePath,
  testHandler,
  testStorage,
  type ChatOp,
  type HandlerOverrides,
} from "./testing";
import { holdLogReaders } from "./testing/logWakes";

const OWNER = "owner";
const DELETION_KEY = "personal-agent-deletion-key-at-least-32-bytes";
const OTHER = "other-account";
const WS_A = "workspace-a";
const WS_B = "workspace-b";
const OTHER_WS = "workspace-other";
const REDIRECT = "http://127.0.0.1:43110/callback";
const VERIFIER = "agent-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
// A session began before any password change unless a test starts it with
// `startSession`, as a browser that signs in again does.
const SESSIONS: Record<string, string> = {
  "owner-session": OWNER,
  "owner-new-session": OWNER,
  "other-session": OTHER,
  "joiner-session": "joiner-account",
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

/** The Postgres fence as the relay sees it: epochs, when sessions began, and the notification channel. */
class FakeFence implements CredentialFence {
  readonly epochs = new Map<string, number>();
  readonly changes: CredentialFenceChange[] = [];
  readonly changedSinceCalls: number[] = [];
  down = false;
  listener: CredentialFenceListener | undefined;
  /** A commit that lands just after consent's read. */
  afterConsentRead: (() => void) | undefined;
  private clock = 1_000;
  /** The order each account's last password change and each session's start committed in. */
  private order = 0;
  private readonly lastChange = new Map<string, number>();
  private readonly sessionStarts = new Map<string, number>();

  async readEpoch(userId: string): Promise<number> {
    this.assertUp();
    return this.epochs.get(userId) ?? 0;
  }

  async readConsentCredentials(
    userId: string,
    sessionId: string,
  ): Promise<ConsentCredentials | null> {
    this.assertUp();
    const read = {
      epoch: this.epochs.get(userId) ?? 0,
      sessionCurrent:
        (this.sessionStarts.get(sessionId) ?? 0) >= (this.lastChange.get(userId) ?? 0),
    };
    const commit = this.afterConsentRead;
    this.afterConsentRead = undefined;
    commit?.();
    return read;
  }

  async changedSince(positionMs: number): Promise<CredentialFenceChange[]> {
    this.changedSinceCalls.push(positionMs);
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
  changePassword(userId: string, changedAtMs?: number): CredentialFenceChange {
    this.clock += 1_000;
    const change = {
      userId,
      epoch: (this.epochs.get(userId) ?? 0) + 1,
      changedAtMs: changedAtMs ?? this.clock,
    };
    this.epochs.set(userId, change.epoch);
    this.lastChange.set(userId, ++this.order);
    this.changes.push(change);
    return change;
  }

  /** A browser signs in, so its session begins after every change so far. */
  startSession(sessionId: string): void {
    this.sessionStarts.set(sessionId, ++this.order);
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
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  await Promise.all(handlers.splice(0).map((h) => h.dispose()));
  await closeTestStorages();
});

function handler(
  storage: SyncRelayStorage,
  f: Pick<Fixture, "now" | "fence" | "activity">,
  overrides: HandlerOverrides = {},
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
    ...overrides,
  });
  handlers.push(h);
  return h;
}

function probe(): PersonalRunningEntry {
  return {
    agentId: "probe",
    ownerUserId: "probe",
    connectionId: "probe",
    fenceEpoch: 0,
    workspaceIds: [],
    kind: "wait",
    terminate: () => {},
  };
}

/** The fence listener comes up and catches up, so running work can start. */
async function listening(f: Pick<Fixture, "fence" | "h">): Promise<void> {
  f.fence.listener!.onUp();
  await vi.waitFor(() => f.h.personalAgents.register(probe())());
}

async function fixture(overrides: HandlerOverrides = {}): Promise<Fixture> {
  const storage = await testStorage();
  const parts = {
    now: { value: 10_000 },
    fence: new FakeFence(),
    activity: new DiscussionActivityHub(),
  };
  const h = handler(storage, parts, overrides);
  await claimWorkspace(h, OWNER, WS_A);
  await claimWorkspace(h, OWNER, WS_B);
  await claimWorkspace(h, OTHER, OTHER_WS);
  const f = { storage, dbPath: storagePath(storage), h, ...parts };
  if (h.personalAgents.fence) await listening(f);
  return f;
}

function resourceFor(workspaceId: string): string {
  return `${SHARE_WEB_ORIGIN}/mcp/agent/w/${encodeURIComponent(workspaceId)}`;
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
  ip?: string,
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
  if (ip !== undefined) forwarded.headers.set("x-dohc-relay-client-ip", ip);
  return f.h(forwarded);
}

async function registerClient(
  f: Fixture,
  reported: { clientName?: string; clientVersion?: string } = { clientName: "Test agent" },
): Promise<string> {
  const body = await ok(
    await internal(f, "agent-clients", {
      registration: "registered",
      redirectUris: [REDIRECT],
      ...reported,
    }),
  );
  return String(body.clientId);
}

function begin(f: Fixture, clientId: string, resource: string, ip?: string): Promise<Response> {
  return internal(
    f,
    "agent-authorizations",
    {
      clientId,
      resource,
      redirectUri: REDIRECT,
      codeChallenge: pkceS256Challenge(VERIFIER),
      codeChallengeMethod: "S256",
      state: "agent-state",
    },
    {},
    ip,
  );
}

async function beginRequest(
  f: Fixture,
  clientId: string,
  workspaceId = WS_A,
  ip?: string,
): Promise<string> {
  return String((await ok(await begin(f, clientId, resourceFor(workspaceId), ip))).requestId);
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
  input: {
    clientId: string;
    workspaceId?: string;
    agent?: AgentChoice;
    reach?: Reach;
    session?: string;
  },
): Promise<{ code: string; resource: string }> {
  const workspaceId = input.workspaceId ?? WS_A;
  const requestId = await beginRequest(f, input.clientId, workspaceId);
  const allowed = await ok(await allow(f, requestId, input));
  expect(allowed).toMatchObject({ redirectUri: REDIRECT, state: "agent-state" });
  return { code: String(allowed.code), resource: resourceFor(workspaceId) };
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

async function signIn(
  f: Fixture,
  input: {
    clientId?: string;
    workspaceId?: string;
    agent?: AgentChoice;
    reach?: Reach;
    session?: string;
  } = {},
): Promise<Signed> {
  const clientId = input.clientId ?? (await registerClient(f));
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
  userId = OWNER,
): Promise<Response> {
  return f.h(
    request(
      userId,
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

async function roster(f: Fixture, userId = OWNER) {
  return (await ok(await owner(f, "", { method: "GET" }, userId))) as {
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

function count(f: Fixture, table: string, where = "1", ...params: unknown[]): number {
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
  it("refuses an approval from the owner's phone session sent as a cookie", async () => {
    // Better Auth answers for the cookie; the relay's default account resolver judges its kind.
    const auth = {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const token = /(?:^|;\s*)session=([^;]+)/u.exec(headers.get("cookie") ?? "")?.[1];
          const clientKind =
            token === "owner-phone" ? "phone" : token === "owner-session" ? "browser" : undefined;
          return clientKind
            ? {
                user: { id: OWNER },
                session: { id: token, userId: OWNER, expiresAt: 8_000_000_000_000, clientKind },
              }
            : null;
        },
      },
    } as unknown as WorkspaceAuth;
    const f = await fixture({ resolveAccountSession: createAccountSessionResolver(auth) });
    const requestId = await beginRequest(f, await registerClient(f), WS_A);
    const phone = await allow(f, requestId, { session: "owner-phone" });
    const unknown = await allow(f, requestId, { session: "nobody" });
    expect({ status: phone.status, body: await phone.text() }).toEqual({
      status: unknown.status,
      body: await unknown.text(),
    });
    expect(phone.status).toBe(401);
    expect((await roster(f)).agents).toEqual([]);
    await ok(await allow(f, requestId, { session: "owner-session" }));
  });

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

  it("adds the version and sign-in columns to a relay without them, and fills them at the next sign-in", async () => {
    const f = await fixture();
    const agent = await signIn(f);
    await f.h.dispose();
    closeTestStorage(f.storage);
    const db = inspectDatabase(f.dbPath);
    db.exec(`ALTER TABLE sync_relay_agent_clients DROP COLUMN reported_version;
      ALTER TABLE sync_relay_personal_agents DROP COLUMN reported_version;
      ALTER TABLE sync_relay_personal_agents DROP COLUMN signed_in_at_ms;
      DELETE FROM sync_relay_migrations WHERE migration_id = 'personal-agent-activity-v1';`);
    db.close();
    const storage = reopenTestStorage(f.dbPath);
    const reopened = { ...f, storage, h: handler(storage, f) };

    expect((await roster(reopened)).agents).toEqual([
      expect.objectContaining({
        agentId: agent.agentId,
        reportedProduct: "Test agent",
        reportedVersion: null,
        signedInAtMs: null,
      }),
    ]);
    f.now.value += 1_000;
    await signIn(reopened, {
      clientId: await registerClient(reopened, { clientName: "Test agent", clientVersion: "1.0" }),
      agent: { kind: "existing", agentId: agent.agentId },
    });
    expect((await roster(reopened)).agents).toEqual([
      expect.objectContaining({
        agentId: agent.agentId,
        reportedProduct: "Test agent",
        reportedVersion: "1.0",
        signedInAtMs: f.now.value,
      }),
    ]);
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
  extra: Record<string, unknown> = {},
): ChatOp {
  return chatMessageAppend(messageId, threadId, body, {
    authorUserId: OWNER,
    authorDisplayName: "Ada",
    ...extra,
  });
}

function fileThread(threadId: string, binding: Record<string, string>): ChatOp {
  return {
    opKind: "chat.thread.create",
    payload: { threadId, title: "", createdAtMs: 2, linkedAtMs: 2, ...binding },
  };
}

function chats(f: Fixture, workspaceId: string, agentId: string): void {
  fromComputer(f, workspaceId, [
    chatChannelCreate("wire-team"),
    chatThreadCreate("thread-team", "wire-team"),
    chatThreadCreate("thread-other", "wire-team"),
    chatThreadCreate("thread-dm", agentChannelWireId(agentId)),
  ]);
}

/** A personal agent's tool call, as share-web forwards it. A stream is sent as the body as it arrives. */
function tool(
  f: Fixture,
  agent: Pick<Signed, "accessToken" | "resource">,
  action: string,
  body: unknown,
  signal?: AbortSignal,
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
      ...(body instanceof ReadableStream
        ? { body, duplex: "half" }
        : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    } as RequestInit),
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

async function parked(f: Fixture, count: number): Promise<void> {
  await vi.waitFor(() => expect(f.activity.stats().waiters).toBe(count));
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

describe("who hears a personal agent's chat", () => {
  it("wakes every held log reader when its post or delete lands, and none on their replays", async () => {
    const f = await fixture();
    const agent = await signIn(f, { reach: [{ workspaceId: WS_A, level: "comment" }] });
    chats(f, WS_A, agent.agentId);
    const posted = holdLogReaders(f.activity, WS_A);
    const { message } = (await ok(await post(f, agent, { threadId: "thread-team" }))) as {
      message: Record<string, string>;
    };
    await posted.expectAllAnswered();
    const reposted = holdLogReaders(f.activity, WS_A);
    await ok(await post(f, agent, { threadId: "thread-team" }));
    await reposted.expectNoneAnswered();

    const remove = () =>
      tool(f, agent, "delete", {
        workspaceId: WS_A,
        threadId: message.threadId,
        messageId: message.messageId,
      });
    const deleted = holdLogReaders(f.activity, WS_A);
    await ok(await remove());
    await deleted.expectAllAnswered();
    const redeleted = holdLogReaders(f.activity, WS_A);
    await ok(await remove());
    await redeleted.expectNoneAnswered();
  });
});

describe("a personal agent's Collection writes", () => {
  const SCHEMA = "name: Packing\nfields:\n  Title:\n    type: text\n";
  const RECORD = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\nSocks\n";
  const created = (path = "trip/packing/Socks.md", text = RECORD) => ({
    basedOnPath: null,
    basedOnBlobSha256: null,
    operation: "write",
    afterPath: path,
    afterContentKind: "text",
    afterContentBase64: Buffer.from(text).toString("base64"),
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
      undefined,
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
    fromComputer(f, WS_A, [ownerSays("shared", "thread-room", "@Helper while shared")]);
    answer = await waitOnce(f, agent, { cursor: answer.cursor });
    expect(ids(answer)).toEqual([]);
    await expectRefused(await read());

    // Once the share ends, the Room shows the agent its person's messages alone, and a new mention wakes it.
    await ok(await f.h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" })));
    expect(await roomChat()).toEqual(["shared", "private"]);
    fromComputer(f, WS_A, [ownerSays("after", "thread-room", "@Helper after")]);
    expect(ids(await waitOnce(f, agent, { cursor: answer.cursor }))).toEqual(["after"]);
  });

  it("pages its person's messages alone once the share ends, one to a page, with no cursor at anyone else's", async () => {
    const f = await fixture();
    const { agent, send, shareCanvas } = await canvasRoom(f);
    fromComputer(f, WS_A, [ownerSays("first", "thread-room", "before")]);
    const { shareId, roomShareId } = await shareCanvas();
    await ok(
      await send(BEN, `/sync/shares/${roomShareId}/log`, {
        originId: "ben-computer",
        ops: sequenced(
          ["ben-1", "ben-2", "ben-3"].map((id) =>
            chatMessageAppend(id, "thread-room", id, {
              authorUserId: BEN,
              authorDisplayName: "Ben",
            }),
          ),
        ),
      }),
    );
    fromComputer(f, WS_A, [ownerSays("last", "thread-room", "during")]);
    await ok(await f.h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" })));
    const others = new Set(
      logOf(f, WS_A)
        .filter((row) => payloadOf(row).authorUserId === BEN)
        .map((row) => row.relaySeq),
    );
    expect(others.size).toBe(3);

    const pages: unknown[][] = [];
    let before: number | null | undefined;
    do {
      const page = (await ok(
        await tool(f, agent, "chat", {
          workspaceId: WS_A,
          channelWireId: ROOM,
          limit: 1,
          ...(before === undefined ? {} : { before }),
        }),
      )) as ChatPage;
      pages.push(ids(page));
      before = page.olderCursor;
      expect(before !== null && others.has(before)).toBe(false);
    } while (before !== null && pages.length < 10);
    expect(pages).toEqual([["last"], ["first"]]);
  });

  it("counts a share of a file in the canvas and a link left on a share of it, but not another canvas's share", async () => {
    const f = await fixture();
    const { agent, read, roomChat, send } = await canvasRoom(f);
    fromComputer(f, WS_A, [ownerSays("private", "thread-room", "@Helper hello")]);
    const shareOf = async (paths: string[]) =>
      (await ok(
        await send(OWNER, `/sync/${WS_A}/shares`, { recipientUserId: BEN, paths, access: "view" }),
      )) as { shareId: string; grantId: string };

    await shareOf([OTHER_CANVAS]);
    expect(await roomChat()).toEqual(["private"]);

    const file = await shareOf([`${CANVAS}/notes.md`]);
    await expectRefused(await read());
    expect(ids(await waitOnce(f, agent))).toEqual([]);
    await ok(await f.h(request(OWNER, `/sync/shares/${file.shareId}/revoke`, { method: "POST" })));
    expect(await roomChat()).toEqual(["private"]);

    // A workspace invite link that is on counts before anyone joins through it.
    const inviteLink = (action: string) =>
      send(OWNER, `/sync/${WS_A}/members/invite-link`, { action, workspaceName: "Home" });
    await ok(await inviteLink("turn-on"));
    await expectRefused(await read());
    await ok(await inviteLink("turn-off"));
    expect(await roomChat()).toEqual(["private"]);

    const canvas = await shareOf([CANVAS]);
    await ok(await send(OWNER, `/sync/${WS_A}/shares/${canvas.shareId}/links`, { access: "view" }));
    await ok(
      await send(OWNER, `/sync/shares/${canvas.shareId}/grants/${canvas.grantId}/revoke`, {
        workspaceId: WS_A,
      }),
    );
    await expectRefused(await read());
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

  it("takes no part in a canvas Room of a home its person joined", async () => {
    const f = await fixture();
    joinCommunity(f, { level: "comment" });
    fromComputer(f, COMMUNITY, [
      chatChannelCreate("wire-team", { name: "Team" }),
      chatThreadCreate("thread-team", "wire-team"),
      chatMessageAppend("from-other", "thread-team", "hi", {
        authorUserId: OTHER,
        authorDisplayName: "Oli",
      }),
      chatChannelCreate(ROOM, { folderPath: CANVAS, type: "chat" }),
      chatThreadCreate("thread-room", ROOM, { lane: "chat" }),
    ]);
    await groupRule(f, "wire-team", "comment");
    await groupRule(f, ROOM, "comment");
    const agent = await signIn(f, { reach: [{ workspaceId: COMMUNITY, level: "comment" }] });
    // An ordinary Group keeps everyone's messages; only a Room is filtered.
    expect(
      ids(
        (await ok(
          await tool(f, agent, "chat", { workspaceId: COMMUNITY, channelWireId: "wire-team" }),
        )) as ChatPage,
      ),
    ).toEqual(["from-other"]);
    await expectRefused(
      await tool(f, agent, "chat", { workspaceId: COMMUNITY, channelWireId: ROOM }),
    );
    await expectCode(
      await post(f, agent, { workspaceId: COMMUNITY, channelWireId: ROOM }),
      403,
      "personal_agent_room_shared",
    );
  });

  it("holds a wait past a mention in a shared Room, and answers the next message it hears", async () => {
    const f = await fixture();
    const { agent, shareCanvas } = await canvasRoom(f);
    fromComputer(f, WS_A, [chatThreadCreate("thread-dm", agentChannelWireId(agent.agentId))]);
    const { cursor } = await waitOnce(f, agent);
    await shareCanvas();
    fromComputer(f, WS_A, [ownerSays("in-room", "thread-room", "@Helper look")]);
    const held = tool(f, agent, "wait", { cursor });
    await parked(f, 1);
    fromComputer(f, WS_A, [ownerSays("in-dm", "thread-dm", "hello")]);
    expect(ids((await ok(await held)) as WaitAnswer)).toEqual(["in-dm"]);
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

  it("answers a held wait without a Room message once a share begins before it answers", async () => {
    const f = await fixture();
    const { agent, shareCanvas } = await canvasRoom(f);
    fromComputer(f, WS_A, [chatThreadCreate("thread-dm", agentChannelWireId(agent.agentId))]);
    const { cursor } = await waitOnce(f, agent);
    const held = tool(f, agent, "wait", { cursor });
    await parked(f, 1);

    // The wait checks its authority once on waking and once more before it
    // answers. The share lands at that second check, after the scan found the message.
    const fresh = f.h.linkAuthority.freshPersonal.bind(f.h.linkAuthority);
    let checks = 0;
    vi.spyOn(f.h.linkAuthority, "freshPersonal").mockImplementation(async (authority) => {
      if (++checks === 2) await shareCanvas();
      return await fresh(authority);
    });
    fromComputer(f, WS_A, [
      ownerSays("in-room", "thread-room", "@Helper look"),
      ownerSays("in-dm", "thread-dm", "hello"),
    ]);
    expect(ids((await ok(await held)) as WaitAnswer)).toEqual(["in-dm"]);
    expect(checks).toBe(2);
  });
});

// The agent's person is a member of OTHER's workspace, which members know as "Community".
const COMMUNITY = OTHER_WS;
const MEMBER_ID = "member-ada";
type FolderRule = { members: Level | null; people: Array<{ email: string; level: Level }> };
// Hides its folder from every member but ben, whom the relay can't match to the person.
const HIDING_RULE: FolderRule = {
  members: null,
  people: [{ email: "ben@dohc.test", level: "edit" }],
};

function joinCommunity(f: Fixture, input: { level?: Level; role?: "admin" } = {}): void {
  expect(
    f.storage.members.invite({
      workspaceId: COMMUNITY,
      actorUserId: OTHER,
      workspaceName: "Community",
      email: "ada@dohc.test",
      recipientUserId: OWNER,
      newMemberId: () => MEMBER_ID,
      newGrantId: () => "grant-ada",
      newShareId: () => "share-community",
      nowMs: 5,
    }),
  ).toMatchObject({ ok: true });
  if (input.level) memberLevel(f, input.level);
  if (input.role)
    expect(
      f.storage.members.setRole({
        workspaceId: COMMUNITY,
        actorUserId: OTHER,
        memberId: MEMBER_ID,
        role: input.role,
      }),
    ).toEqual({ ok: true });
}

function memberLevel(f: Fixture, level: Level): void {
  expect(
    f.storage.members.setLevel({
      workspaceId: COMMUNITY,
      actorUserId: OTHER,
      level,
      workspaceName: undefined,
      newShareId: () => "unused-share",
      nowMs: 6,
    }),
  ).toEqual({ ok: true });
}

const communitySeqs = new WeakMap<SyncRelayStorage, number>();

/** OTHER writes a file in the community; its object id is `object-<path>`. */
async function communityWrite(f: Fixture, path: string, text: string): Promise<string> {
  const sha = await putBlob(f.h, OTHER, COMMUNITY, text);
  const originSeq = communitySeqs.get(f.storage) ?? 0;
  communitySeqs.set(f.storage, originSeq + 1);
  await appendLog(f.h, OTHER, COMMUNITY, [
    moment(path, text, { originSeq, objectId: `object-${path}` }),
  ]);
  return sha;
}

function communityGroups(f: Fixture): void {
  fromComputer(f, COMMUNITY, [
    chatChannelCreate("wire-team", { name: "Team", purpose: "Day to day" }),
    chatThreadCreate("thread-team", "wire-team"),
    chatChannelCreate("wire-news", { name: "Announcements" }),
    chatThreadCreate("thread-news", "wire-news"),
    chatChannelCreate("wire-secret", { name: "Secret" }),
    chatThreadCreate("thread-secret", "wire-secret"),
  ]);
}

/** OTHER sets a Group's rule, as Members does. */
async function groupRule(f: Fixture, channelWireId: string, level: "none" | "view" | "comment") {
  const response = await f.h(
    request(OTHER, `/sync/${COMMUNITY}/members/groups/${channelWireId}/rule`, {
      ...jsonBody({ level }),
      method: "PUT",
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

/** OTHER sets a folder's rule, as Members settings does. */
async function folderRule(f: Fixture, folder: string, rule: FolderRule): Promise<void> {
  const response = await f.h(
    request(OTHER, `/sync/${COMMUNITY}/members/folder-rules`, jsonBody({ folder, ...rule })),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

async function removeFromCommunity(f: Fixture): Promise<void> {
  const response = await f.h(
    request(OTHER, `/sync/${COMMUNITY}/members/${MEMBER_ID}/remove`, jsonBody({})),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

const BOTH_COMMENT: Reach = [
  { workspaceId: WS_A, level: "comment" },
  { workspaceId: COMMUNITY, level: "comment" },
];

describe("a personal agent in a workspace its person joined", () => {
  it("lists a file kept in parts only in a home its person owns", async () => {
    const f = await fixture();
    joinCommunity(f, { level: "view" });
    const agent = await signIn(f, { reach: BOTH_COMMENT });
    const large = await communityWrite(f, "video.mov", "in parts");
    await communityWrite(f, "note.md", "note");
    await putBlob(f.h, OWNER, WS_A, "in parts");
    await appendLog(f.h, OWNER, WS_A, [moment("video.mov", "in parts", { originSeq: 0 })]);
    vi.spyOn(f.storage.largeFiles, "stored").mockImplementation(
      (_, sha256s) => new Set([...sha256s].filter((sha) => sha === large)),
    );
    const paths = async (workspaceId: string) =>
      ((await ok(await tool(f, agent, "files", { workspaceId }))).files as { path: string }[]).map(
        (file) => file.path,
      );
    expect(await paths(WS_A)).toEqual(["video.mov"]);
    expect(await paths(COMMUNITY)).toEqual(["note.md"]);
    // The same bytes are here whole too, which only the owner may read.
    for (const [action, data] of [
      ["file", { path: "video.mov" }],
      ["blob", { sha256: large }],
    ] as const) {
      const read = (workspaceId: string) => tool(f, agent, action, { workspaceId, ...data });
      expect(await (await read(WS_A)).text()).toBe("in parts");
      await expectRefused(await read(COMMUNITY));
    }
  });

  it("trims a joined canvas layout for a personal agent and keeps its owner’s copy intact", async () => {
    const f = await fixture();
    joinCommunity(f, { level: "view" });
    const agent = await signIn(f, { reach: BOTH_COMMENT });
    const path = CANVAS + "/canvas.dohc.json";
    const raw = JSON.stringify({
      id: CANVAS.slice(7),
      title: "Shop",
      version: 1,
      roomId: "room",
      channelName: "Shop",
      cards: [
        {
          id: CANVAS.slice(7),
          reference: "r".repeat(43),
          bounds: { x: 0, y: 0, width: 440, height: 320 },
          z: 0,
          view: { kind: "table", search: "private name" },
        },
      ],
    });
    const sha = await communityWrite(f, path, raw);
    await putBlob(f.h, OWNER, WS_A, raw);
    await appendLog(f.h, OWNER, WS_A, [moment(path, raw, { originSeq: 0 })]);
    for (const workspaceId of [WS_A, COMMUNITY]) {
      const read = (action: string, data: Record<string, unknown>) =>
        tool(f, agent, action, { workspaceId, ...data });
      const listed = await ok(await read("files", {}));
      const [{ blobSha256 }] = listed.files as [{ blobSha256: string }];
      expect.soft(blobSha256 === sha).toBe(workspaceId === WS_A);
      const direct = await (await read("file", { path })).text();
      expect.soft(direct.includes("private name")).toBe(workspaceId === WS_A);
      expect.soft(JSON.parse(direct).title).toBe("Shop");
      expect.soft(await (await read("blob", { sha256: blobSha256 })).text()).toBe(direct);
      const original = await read("blob", { sha256: sha });
      if (workspaceId === WS_A) expect(await original.text()).toBe(raw);
      else await expectRefused(original);
    }
  });

  it("signs in at a joined workspace for a member who owns none, again once signed out, and never once the membership ends", async () => {
    const f = await fixture();
    expect(
      f.storage.members.invite({
        workspaceId: COMMUNITY,
        actorUserId: OTHER,
        workspaceName: "Community",
        email: "joiner@dohc.test",
        recipientUserId: "joiner-account",
        newMemberId: () => "member-joiner",
        newGrantId: () => "grant-joiner",
        newShareId: () => "share-community",
        nowMs: 5,
      }),
    ).toMatchObject({ ok: true });
    const session = "joiner-session";
    const reach: Reach = [{ workspaceId: COMMUNITY, level: "comment" }];
    const clientId = await registerClient(f);
    const asked = await beginRequest(f, clientId, COMMUNITY);
    expect(await ok(await consent(f, asked, session))).toMatchObject({
      workspaceId: COMMUNITY,
      workspaces: [{ workspaceId: COMMUNITY, name: "Community", role: "member" }],
    });
    await expectRefused(await consent(f, asked));
    const agent = await signIn(f, { clientId, workspaceId: COMMUNITY, session, reach });
    expect((await ok(await tool(f, agent, "workspaces", {}))).workspaces).toEqual([
      expect.objectContaining({ workspaceId: COMMUNITY, role: "member" }),
    ]);

    await ok(await owner(f, `/${agent.agentId}/sign-out`, { method: "POST" }, "joiner-account"));
    const again = await signIn(f, {
      clientId,
      workspaceId: COMMUNITY,
      session,
      reach,
      agent: { kind: "existing", agentId: agent.agentId },
    });
    expect(again.agentId).toBe(agent.agentId);

    const response = await f.h(
      request(OTHER, `/sync/${COMMUNITY}/members/member-joiner/remove`, jsonBody({})),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const ended = await beginRequest(f, clientId, COMMUNITY);
    await expectRefused(await consent(f, ended, session));
    await expectRefused(await allow(f, ended, { session, reach }));
  });

  it("acts at the lower of its own level and its person's, in the workspace and in a Group", async () => {
    const f = await fixture();
    joinCommunity(f, { level: "view" });
    communityGroups(f);
    const agent = await signIn(f, {
      reach: [
        { workspaceId: WS_A, level: "view" },
        { workspaceId: COMMUNITY, level: "comment" },
      ],
    });
    expect((await ok(await tool(f, agent, "workspaces", {}))).workspaces).toContainEqual({
      workspaceId: COMMUNITY,
      name: "Community",
      level: "view",
      role: "member",
      dmChannelWireId: null,
    });
    await expectCode(
      await post(f, agent, { workspaceId: COMMUNITY, channelWireId: "wire-team" }),
      403,
      "personal_agent_view_only",
    );

    memberLevel(f, "edit");
    await groupRule(f, "wire-team", "comment");
    await ok(await setReach(f, agent, [{ workspaceId: COMMUNITY, level: "view" }]));
    await ok(await tool(f, agent, "chat", { workspaceId: COMMUNITY, channelWireId: "wire-team" }));
    await expectCode(
      await post(f, agent, {
        workspaceId: COMMUNITY,
        channelWireId: "wire-team",
        idempotencyKey: "post-2",
      }),
      403,
      "personal_agent_view_only",
    );
    await ok(await setReach(f, agent, [{ workspaceId: COMMUNITY, level: "comment" }]));
    const { message } = (await ok(
      await post(f, agent, {
        workspaceId: COMMUNITY,
        channelWireId: "wire-team",
        idempotencyKey: "post-3",
      }),
    )) as { message: Record<string, unknown> };
    expect(message).toMatchObject({ channelWireId: "wire-team", authorDisplayName: "Helper" });
    expect(payloadOf(logOf(f, COMMUNITY).at(-1)!)).toMatchObject({
      authorUserId: OWNER,
      authorAgentId: agent.agentId,
    });
  });

  it("keeps a hidden folder's files, bytes and Comments and a hidden Group out of reach, and posts nowhere members only read", async () => {
    const f = await fixture();
    joinCommunity(f);
    communityGroups(f);
    await groupRule(f, "wire-secret", "none");
    await groupRule(f, "wire-news", "view");
    const open = await communityWrite(f, "plans/a.md", "open plan");
    await folderRule(f, "hidden", HIDING_RULE);
    const hidden = await communityWrite(f, "hidden/b.md", "hidden plan");
    fromComputer(f, COMMUNITY, [
      fileThread("thread-open", { linkedObjectId: "object-plans/a.md" }),
      ownerSays("on-open", "thread-open", "a note"),
      fileThread("thread-hidden", { linkedObjectId: "object-hidden/b.md" }),
      ownerSays("on-hidden", "thread-hidden", "a secret note"),
    ]);
    const agent = await signIn(f, { reach: BOTH_COMMENT });
    const read = (action: string, fields: Record<string, unknown>) =>
      tool(f, agent, action, { workspaceId: COMMUNITY, ...fields });
    const postIn = (fields: Record<string, unknown>) =>
      post(f, agent, {
        workspaceId: COMMUNITY,
        idempotencyKey: `post-${JSON.stringify(fields)}`,
        ...fields,
      });

    const listed = await ok(await read("files", {}));
    expect(listed.files).toEqual([
      expect.objectContaining({ path: "plans/a.md", blobSha256: open }),
    ]);
    expect(JSON.stringify(listed)).not.toContain("hidden/");
    expect(await (await read("blob", { sha256: open })).text()).toBe("open plan");
    await expectRefused(await read("blob", { sha256: hidden }));

    expect(await ok(await read("groups", {}))).toEqual({
      ok: true,
      workspaceId: COMMUNITY,
      groups: [
        { channelWireId: "wire-team", name: "Team", purpose: "Day to day" },
        { channelWireId: "wire-news", name: "Announcements", purpose: null },
      ],
    });
    await expectRefused(await read("chat", { channelWireId: "wire-secret" }));
    await expectRefused(await postIn({ channelWireId: "wire-secret" }));
    await expectRefused(await postIn({ threadId: "thread-secret" }));
    await ok(await read("chat", { channelWireId: "wire-news" }));
    await expectCode(await postIn({ channelWireId: "wire-news" }), 403, "personal_agent_view_only");

    expect(
      ids((await ok(await read("discussion", { threadId: "thread-open" }))) as ChatPage),
    ).toEqual(["on-open"]);
    await expectRefused(await read("discussion", { threadId: "thread-hidden" }));
    await expectRefused(await read("discussion", { filePath: "hidden/b.md" }));
    await expectRefused(await postIn({ threadId: "thread-hidden" }));
    await expectRefused(await postIn({ filePath: "hidden/b.md" }));
    await ok(await postIn({ filePath: "plans/a.md" }));
  });

  it("spans owned and joined workspaces, and once its person is removed answers not-found there and ends a running wait", async () => {
    const f = await fixture();
    joinCommunity(f);
    communityGroups(f);
    const sha = await communityWrite(f, "plans/a.md", "plan");
    fromComputer(f, COMMUNITY, [
      fileThread("thread-plan", { linkedObjectId: "object-plans/a.md" }),
    ]);
    const agent = await signIn(f, { reach: BOTH_COMMENT });
    chats(f, WS_A, agent.agentId);
    expect((await ok(await tool(f, agent, "workspaces", {}))).workspaces).toEqual([
      expect.objectContaining({
        workspaceId: WS_A,
        level: "comment",
        role: "owner",
        dmChannelWireId: agentChannelWireId(agent.agentId),
      }),
      {
        workspaceId: COMMUNITY,
        name: "Community",
        level: "comment",
        role: "member",
        dmChannelWireId: null,
      },
    ]);
    fromComputer(f, WS_A, [ownerSays("in-a", "thread-dm", "hello")]);
    fromComputer(f, COMMUNITY, [ownerSays("in-community", "thread-team", "@Helper hello")]);
    const answer = await waitOnce(f, agent);
    expect(ids(answer).sort()).toEqual(["in-a", "in-community"]);
    expect(Object.keys(answer.cursor.seqs).sort()).toEqual([WS_A, COMMUNITY].sort());

    const running = tool(f, agent, "wait", { cursor: answer.cursor });
    await parked(f, 2);
    await removeFromCommunity(f);
    const ended = (await ok(await running)) as WaitAnswer;
    expect(ended.messages).toEqual([]);
    expect(Object.keys(ended.cursor.seqs)).toEqual([WS_A]);
    expect(f.activity.stats().waiters).toBe(0);

    expect((await ok(await tool(f, agent, "workspaces", {}))).workspaces).toEqual([
      expect.objectContaining({ workspaceId: WS_A }),
    ]);
    for (const [action, fields] of [
      ["files", {}],
      ["blob", { sha256: sha }],
      ["file", { path: "plans/a.md" }],
      ["groups", {}],
      ["chat", { channelWireId: "wire-team" }],
      ["discussion", { threadId: "thread-plan" }],
      ["discussion", { filePath: "plans/a.md" }],
    ] as const) {
      await expectRefused(await tool(f, agent, action, { workspaceId: COMMUNITY, ...fields }));
    }
    await expectRefused(
      await post(f, agent, {
        workspaceId: COMMUNITY,
        channelWireId: "wire-team",
        idempotencyKey: "post-after",
      }),
    );
    expect((await roster(f)).workspaces).toContainEqual({
      workspaceId: COMMUNITY,
      name: "Community",
      role: "ended",
    });

    // A membership started again for others never tells the ended member its new name.
    expect(f.storage.members.end({ workspaceId: COMMUNITY, actorUserId: OTHER, nowMs: 8 })).toEqual(
      { ok: true },
    );
    expect(
      f.storage.members.invite({
        workspaceId: COMMUNITY,
        actorUserId: OTHER,
        workspaceName: "Private new project",
        email: "joiner@dohc.test",
        recipientUserId: "joiner-account",
        newMemberId: () => "member-joiner",
        newGrantId: () => "grant-joiner",
        newShareId: () => "share-community-new",
        nowMs: 9,
      }),
    ).toMatchObject({ ok: true });
    expect((await roster(f)).workspaces).toContainEqual({
      workspaceId: COMMUNITY,
      name: null,
      role: "ended",
    });

    // A change elsewhere keeps the ended workspace as it was, never higher, and Remove drops it.
    const keeping = (level: "comment" | "edit"): Reach => [
      { workspaceId: WS_A, level: "view" },
      { workspaceId: COMMUNITY, level },
    ];
    expect((await setReach(f, agent, keeping("edit"))).status).toBe(400);
    expect((await setReach(f, agent, keeping("comment"))).status).toBe(200);
    expect((await setReach(f, agent, [{ workspaceId: WS_A, level: "view" }])).status).toBe(200);
    expect((await roster(f)).workspaces.map((workspace) => workspace.workspaceId)).not.toContain(
      COMMUNITY,
    );
    expect((await setReach(f, agent, keeping("comment"))).status).toBe(400);
  });

  it("never takes Edit in a joined workspace, by consent or a reach change, and refuses a Collection write there even from an Edit row", async () => {
    const f = await fixture();
    joinCommunity(f, { level: "edit", role: "admin" });
    const SCHEMA = "name: Packing\nfields:\n  Title:\n    type: text\n";
    await communityWrite(f, "trip/packing/collection.yaml", SCHEMA);
    const joinedEdit: Reach = [
      { workspaceId: WS_A, level: "edit" },
      { workspaceId: COMMUNITY, level: "edit" },
    ];
    const clientId = await registerClient(f);
    await expectRefused(
      await allow(f, await beginRequest(f, clientId, COMMUNITY), { reach: joinedEdit }),
    );
    const agent = await signIn(f, {
      clientId,
      reach: [
        { workspaceId: WS_A, level: "edit" },
        { workspaceId: COMMUNITY, level: "comment" },
      ],
    });
    expect((await setReach(f, agent, joinedEdit)).status).toBe(400);
    expect((await roster(f)).agents[0]?.reach).toEqual([
      { workspaceId: WS_A, level: "edit" },
      { workspaceId: COMMUNITY, level: "comment" },
    ]);

    // A row no route writes any more still writes nothing.
    const db = inspectDatabase(f.dbPath);
    db.prepare(
      "UPDATE sync_relay_personal_agent_reach SET level = 'edit' WHERE workspace_id = ?",
    ).run(COMMUNITY);
    db.close();
    const before = logOf(f, COMMUNITY).length;
    await expectCode(
      await tool(
        f,
        agent,
        "collection-writes",
        {
          workspaceId: COMMUNITY,
          submitId: "submit-1",
          changes: [
            {
              basedOnPath: null,
              basedOnBlobSha256: null,
              operation: "write",
              afterPath: "trip/packing/Socks.md",
              afterContentKind: "text",
              afterContentBase64: Buffer.from(
                "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\nSocks\n",
              ).toString("base64"),
              recordedAtMs: 1,
            },
          ],
        },
        undefined,
        { [PERSONAL_WRITE_WORKSPACE_HEADER]: encodeURIComponent(COMMUNITY) },
      ),
      403,
      "personal_agent_out_of_reach",
    );
    expect(logOf(f, COMMUNITY)).toHaveLength(before);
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
