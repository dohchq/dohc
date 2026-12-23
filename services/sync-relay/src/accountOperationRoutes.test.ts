import { PHONE_READS, type PhoneReadName } from "@dohc/workspace-contracts/phone-reads";
import { isCompressibleRelayRead } from "./accountOperationRoutes";
import { streamsRequestBody } from "./relayRoutes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import {
  CHATS_METHOD,
  ChatsLiveAdapter,
  type EngineTransport,
  type JsonValue,
} from "@dohc/workspace-engine-client";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { cliThreadId } from "@dohc/workspace-operations/chats";
import { parseAccessRule } from "@dohc/security-contract/access-rules";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { namedShareOrigin } from "./relayLogInputs";
import {
  ChatsLoopbackEngine,
  VersionedLoopbackEngine,
} from "@dohc/workspace-engine-client/testing";
import { cleanupLiveDeliveryFixtures } from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport";

import { phoneWriteIds, runPhoneWrite, type PhoneWrite } from "./accountChatWrites";
import { ACCOUNT_READ_DEADLINE_MS } from "./accountOperations";
import { untilAborted } from "./namedLiveFrameHost";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { DiscussionActivityHub } from "./discussionActivity";
import type { AutomationReplica } from "./automationReplicas";
import { startServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";
import { CHAT_WAKE_CONFIRM_MS, chatWakeId } from "./storage/chatWakes";
import type { StorageContext } from "./storage/context";
import { newCanvas, marker, print } from "@dohc/workspace-contracts/canvas";
import {
  appendLog,
  resetOpSeq,
  sha256,
  moment,
  putBlob,
  closeTestStorages,
  denialBytes,
  json,
  testHandler,
  testStorage,
} from "./testing";
import { PhoneWriteEngine, seedPhoneChats } from "./testing/phoneWriteEngine";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  await closeTestStorages();
  cleanupLiveDeliveryFixtures();
});

const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "desktop",
  } satisfies AccountSession;
};
const signedIn = (userId: string, sessionId = "phone") => ({
  authorization: `Bearer session:${userId}:${sessionId}`,
});

function op(
  workspaceId: string,
  operation: string,
  args: unknown = {},
  headers: Record<string, string> = signedIn("ana"),
): Request {
  return new Request(`http://relay.test/sync/${encodeURIComponent(workspaceId)}/ops/${operation}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: typeof args === "string" ? args : JSON.stringify(args),
  });
}

/**
 * One engine for chats and files, which fails a method on request. Its file
 * listing can also name `listedHidden`, as an engine that kept a secret file,
 * or a path it ignores, among the others would.
 */
class TestEngine implements EngineTransport {
  readonly chats = new ChatsLoopbackEngine();
  readonly files = new VersionedLoopbackEngine();
  readonly failing = new Map<string, Error>();
  readonly listedHidden: string[] = [];
  onEvent() {
    return () => undefined;
  }
  close() {}
  async sendRequest(request: Parameters<EngineTransport["sendRequest"]>[0]) {
    const failure = this.failing.get(request.method);
    if (failure) throw failure;
    if (request.method.startsWith("chats.")) return await this.chats.sendRequest(request);
    const response = await this.files.sendRequest(request);
    if (request.method !== "versionedText.list" || this.listedHidden.length === 0) return response;
    const page = response.result as { files: Array<Record<string, JsonValue>> };
    const listed = this.listedHidden.map((path) => ({
      ...page.files[0]!,
      path,
      objectId: `object-${path}`,
    }));
    return { ...response, result: { ...page, files: [...page.files, ...listed] } };
  }
  methods(): string[] {
    return [...this.chats.requests, ...this.files.requests].map((request) => request.method);
  }
}

async function serverCopies(storage: SyncRelayStorage, engine: TestEngine) {
  const syncs: string[] = [];
  let held: Promise<void> | null = null;
  let requestId = 0;
  let opensCaughtUp = true;
  let opens = true;
  let holdsWork = false;
  const lifetime = new AbortController();
  const copies = await startServerCopies({
    storage,
    root: "unused",
    engineExecutable: "unused",
    relayOrigin: "https://relay.example.test",
    key: new Uint8Array(32),
    namespace: "test",
    startReplicas: async (hooks) => {
      const open = new Map<string, AutomationReplica>();
      const pass = () => {
        const wanted = hooks.wanted();
        for (const [workspaceId, reasons] of wanted) {
          const row = storage.joinAutomationWorkspace({ workspaceId, nowMs: 1, reasons });
          if (!row || open.has(workspaceId) || !opens) continue;
          let running = 0;
          const copy = {
            workspaceId,
            ownerUserId: row.ownerUserId,
            incarnation: row.incarnation,
            reasons: row.reasons,
            startedAtMs: 1,
            pulledHead: opensCaughtUp ? storage.automationWorkspaceLogHead(workspaceId) : 0,
            root: "unused",
            metadataDir: "unused",
            client: engine as unknown as EngineClient,
            workspace: workspaceId,
            signal: lifetime.signal,
            nextRequestId: () => ++requestId,
            withRecordWork: <T>(work: () => Promise<T>) => work(),
            get holdsWork() {
              return holdsWork;
            },
            busy: () => running > 0,
            step: async () => true,
            sync: async (signal?: AbortSignal) => {
              syncs.push(workspaceId);
              running += 1;
              try {
                const head = storage.automationWorkspaceLogHead(workspaceId);
                const wait = held ?? Promise.resolve();
                await (signal ? untilAborted(wait, signal) : wait);
                copy.pulledHead = Math.max(copy.pulledHead, head);
              } finally {
                running -= 1;
              }
            },
          } satisfies AutomationReplica;
          open.set(workspaceId, copy);
          hooks.onChanged?.(workspaceId);
        }
        for (const workspaceId of [...open.keys()])
          if (!wanted.has(workspaceId)) open.delete(workspaceId);
      };
      return {
        unavailable: false,
        replica: (id) => open.get(id),
        reconcile: () => queueMicrotask(pass),
        deleteWorkspaces: async () => undefined,
        failedSyncs: () => new Map(),
        settled: async () => undefined,
        close: async () => undefined,
      };
    },
  });
  cleanup.push(async () => {
    lifetime.abort();
    await copies.close();
  });
  return {
    copies,
    syncs,
    opensBehind() {
      opensCaughtUp = false;
    },
    setHoldsWork(value: boolean) {
      holdsWork = value;
    },
    holdOpens() {
      opens = false;
    },
    holdSyncs() {
      let release!: () => void;
      held = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        held = null;
        release();
      };
    },
  };
}

async function relay(
  options: {
    resolve?: ResolveAccountSession;
    limiter?: TokenBucketLimiter;
    activity?: DiscussionActivityHub;
    /** False for a server whose copies aren't running. */
    copies?: boolean;
    lookupUserDisplayName?: (userId: string) => Promise<string | null> | string | null;
  } = {},
) {
  const storage = await testStorage();
  for (const [workspaceId, ownerUserId] of [
    ["trip", "ana"],
    ["notes", "ana"],
    ["budget", "ben"],
  ] as const) {
    storage.workspaces.claim({ workspaceId, ownerUserId, createdAtMs: 1 });
    if (workspaceId !== "notes")
      storage.claimWorkspaceIdentity({
        workspaceId,
        replicationEpoch: "epoch",
        streamIdentity: "stream",
      });
  }
  const engine = new TestEngine();
  const run = await serverCopies(storage, engine);
  const activity = options.activity ?? new DiscussionActivityHub();
  const h = testHandler(storage, {
    resolveAccountSession: options.resolve ?? resolveAccountSession,
    resolvePhoneCapableAccountSession: options.resolve ?? resolveAccountSession,
    serverCopies: () => (options.copies === false ? undefined : run.copies),
    ...(options.limiter ? { accountOperationRateLimiter: options.limiter } : {}),
    ...(options.lookupUserDisplayName
      ? { lookupUserDisplayName: options.lookupUserDisplayName }
      : {}),
    discussionActivity: activity,
  });
  return { storage, engine, h, activity, ...run };
}

async function seedTrip(engine: TestEngine) {
  const chats = new ChatsLiveAdapter(engine, "trip", { workspaceId: "trip" });
  engine.files.seedTextFile({
    workspace: "trip",
    path: "docs/plan.md",
    text: "# Plan\n\nStay in Alfama.\n",
    objectId: "object-plan",
  });
  const planning = await chats.createChannel({ workspaceId: "trip", name: "Planning" });
  const author = { kind: "human" as const, displayName: "Ana" };
  const started = await chats.startChannelThread({
    workspaceId: "trip",
    channelId: planning.channelId,
    threadId: "thread-stay",
    messageId: "message-stay",
    author,
    authorActorKey: null,
    body: "Where do we stay?",
    attachments: [
      { objectId: "object-plan", pathHint: "docs/plan.md" },
      { objectId: "object-env", pathHint: ".env" },
    ],
  });
  const onPage = await chats.createThread({
    workspaceId: "trip",
    title: "Plan",
    linkedFile: { objectId: "object-plan", pathHint: "docs/plan.md" },
  });
  await chats.sendMessage({
    workspaceId: "trip",
    threadId: onPage.id,
    messageId: "message-page",
    author,
    authorActorKey: null,
    body: "Looks good.",
  });
  const onSecret = await chats.createThread({
    workspaceId: "trip",
    title: "Keys",
    linkedFile: { objectId: "object-env", pathHint: ".env" },
  });
  return { planning, thread: started.thread, onPage, onSecret };
}

async function answer(response: Response, read?: PhoneReadName) {
  expect(response.status, await response.clone().text()).toBe(200);
  const result = (await json(response)).result as Record<string, unknown>;
  // The phone parses these reads with the contract, so an answer that drifts from it fails here too.
  if (read) PHONE_READS[read].parse(result);
  return result;
}

/**
 * Appends one row to a workspace's log and wakes its waits, as the relay's
 * log routes do. A moment also places its object at its path, or deletes it.
 * It calls wakeLog itself, so a test that needs a route to wake the feed
 * writes through that route instead.
 */
function logWriter(
  storage: SyncRelayStorage,
  activity: DiscussionActivityHub,
  workspaceId = "trip",
) {
  const context = storage as StorageContext;
  let originSeq = 0;
  const append = (opKind: string, payload: Record<string, unknown>) =>
    context.tx(() => {
      const row = context.db
        .prepare(`INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms)
      VALUES (?, 'origin-test', ?, ?, ?, 1) RETURNING relay_seq`)
        .get(workspaceId, ++originSeq, opKind, JSON.stringify(payload))!;
      const relaySeq = Number(row.relay_seq);
      if (opKind === "moment.append") {
        context.db
          .prepare(`INSERT INTO sync_relay_object_moments (workspace_id, object_id, relay_seq, moment_id, version_id, path, recorded_at_ms)
        VALUES (?, ?, ?, ?, 'main', ?, 1)`)
          .run(
            workspaceId,
            String(payload.objectId),
            relaySeq,
            `moment-${relaySeq}`,
            payload.path ?? null,
          );
      }
      return relaySeq;
    });
  return (opKind: string, payload: Record<string, unknown>) => {
    const relaySeq = append(opKind, payload);
    activity.wakeLog(workspaceId);
    return relaySeq;
  };
}

function changes(
  since: string,
  options: {
    hold?: number;
    headers?: Record<string, string>;
    workspaceId?: string;
    signal?: AbortSignal;
  } = {},
): Request {
  const query = new URLSearchParams({
    since,
    ...(options.hold === undefined ? {} : { hold: String(options.hold) }),
  });
  return new Request(
    `http://relay.test/sync/${options.workspaceId ?? "trip"}/ops/changes?${query}`,
    {
      headers: options.headers ?? signedIn("ana"),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
}

async function feed(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return await json(response);
}

describe("an account's reads through the server's copy", () => {
  it("refuses a request without a Bearer session, one with a cookie, and a fenced account, before it opens a copy", async () => {
    const { storage, h, syncs } = await relay();
    const missing = await denialBytes(await h(op("trip", "groups", {}, {})));
    expect(await denialBytes(await h(op("trip", "groups", {}, { cookie: "session=ana" })))).toBe(
      missing,
    );
    expect(
      await denialBytes(
        await h(op("trip", "groups", {}, { ...signedIn("ana"), cookie: "session=ana" })),
      ),
    ).toBe(missing);
    expect(
      (await h(op("trip", "groups", {}, { authorization: "Bearer user:ana" }))).status,
      "a sign-in it cannot validate",
    ).toBe(401);
    createAccountDeletionRoute({
      storage: storage as StorageContext,
      key: "bearer-test",
      fenceKey: "fence-test",
      invalidate() {},
      deleteRuntime: async () => {},
    }).fence("ana", "ana@example.test");
    expect(await denialBytes(await h(op("trip", "groups")))).toBe(missing);
    expect(syncs).toEqual([]);
  });

  it("answers another account's workspace, a missing one and an impossible ID alike, without reading the arguments", async () => {
    const { h, syncs } = await relay();
    const missing = await denialBytes(await h(op("nowhere", "groups")));
    let pulled = false;
    const unread = new Request("http://relay.test/sync/budget/ops/groups", {
      method: "POST",
      headers: { ...signedIn("ana"), "content-type": "application/json" },
      duplex: "half",
      body: new ReadableStream(
        {
          pull(controller) {
            pulled = true;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    } as RequestInit & { duplex: "half" });
    expect(await denialBytes(await h(unread))).toBe(missing);
    expect(pulled, "the body of a request for another account's workspace").toBe(false);
    expect(await denialBytes(await h(op("link", "groups")))).toBe(missing);
    expect(await denialBytes(await h(op("account", "groups")))).toBe(missing);
    expect(await denialBytes(await h(op("trip/x", "groups")))).toBe(missing);
    expect(syncs).toEqual([]);
  });

  it("refuses arguments over 256 KiB, and streams them so the owner is checked first", async () => {
    const { h, syncs } = await relay();
    const response = await h(op("trip", "documentRead", { path: "a".repeat(256 * 1024) }));
    expect(response.status).toBe(413);
    expect(streamsRequestBody(new URL("http://relay.test//sync/trip/%6Fps/groups"), "POST")).toBe(
      true,
    );
    expect(syncs).toEqual([]);
  });
});

describe("an account read's deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers server_busy before the phone's 15 s wait, whether the copy is opening, syncing, or reading", async () => {
    expect(ACCOUNT_READ_DEADLINE_MS).toBeLessThan(15_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { storage, activity, engine, h, holdOpens, holdSyncs, opensBehind, syncs } =
      await relay();
    await seedTrip(engine);
    opensBehind();
    logWriter(storage, activity)("files.change", {});
    const late = async (request: Request, wait: () => Promise<unknown>) => {
      const response = h(request);
      await wait();
      await vi.advanceTimersByTimeAsync(ACCOUNT_READ_DEADLINE_MS);
      const busy = await response;
      expect(busy.status).toBe(503);
      expect(await json(busy)).toMatchObject({ ok: false, code: "server_busy" });
    };
    const release = holdSyncs();
    await late(op("trip", "groups"), () => expect.poll(() => syncs.length).toBe(1));
    release();
    await answer(await h(op("trip", "groups")));
    const send = engine.sendRequest.bind(engine);
    engine.sendRequest = async (request) =>
      request.method === "versionedText.read"
        ? await new Promise<never>(() => undefined)
        : await send(request);
    await late(op("trip", "documentRead", { path: "docs/plan.md" }), async () => undefined);
    holdOpens();
    await late(op("budget", "groups", {}, signedIn("ben")), async () => undefined);
    expect(syncs).toHaveLength(2);
  });
});

describe("secret files through the server's copy", () => {
  it("reads a secret file's page exactly as a missing one, without asking the engine", async () => {
    const { engine, h } = await relay();
    await seedTrip(engine);
    const missing = (path: string) => ({
      ok: false,
      reason: `dohc: No document at ${path}.`,
      refusal: "missing",
    });
    expect(
      await answer(
        await h(op("trip", "documentRead", { path: "docs/missing.md" })),
        "documentRead",
      ),
    ).toEqual(missing("docs/missing.md"));
    const reads = engine.files.requests.length;
    for (const [path, normalized] of [
      [".env", ".env"],
      ["a/.env/b.md", "a/.env/b.md"],
      ["x.env", "x.env"],
      [".env.local", ".env.local"],
      ["%2Eenv", ".env"],
      ["notes/.ENV.md", "notes/.ENV.md"],
    ] as const) {
      expect(
        await answer(await h(op("trip", "documentRead", { path })), "documentRead"),
        path,
      ).toEqual(missing(normalized));
    }
    expect(engine.files.requests.slice(reads).map((request) => request.method)).toEqual([]);
  });

  it("lists a secret file's chats exactly as a missing file's, and reads its threads and attachments as missing", async () => {
    const { engine, h } = await relay();
    const { onSecret } = await seedTrip(engine);
    expect(await answer(await h(op("trip", "fileChats", { path: "%2Eenv" })), "fileChats")).toEqual(
      {
        ok: true,
        path: ".env",
        fileObjectId: null,
        threads: [],
      },
    );
    expect(
      await answer(await h(op("trip", "fileChats", { path: "docs/missing.md" })), "fileChats"),
    ).toEqual({
      ok: true,
      path: "docs/missing.md",
      fileObjectId: null,
      threads: [],
    });
    // The thread's file is nowhere in the copy, as a secret file never is.
    expect(
      await answer(await h(op("trip", "chat", { threadId: onSecret.id })), "chatThread"),
    ).toEqual({
      ok: false,
      reason: `chat thread not found: ${onSecret.id}`,
      refusal: "missing",
    });
    expect(
      await answer(await h(op("trip", "chat", { threadId: "thread-nowhere" })), "chatThread"),
    ).toEqual({
      ok: false,
      reason: "chat thread not found: thread-nowhere",
      refusal: "missing",
    });
    for (const target of [onSecret.id, cliThreadId(onSecret.id)]) {
      expect(await json(await h(op("trip", "show", { target, peek: true })))).toMatchObject({
        code: "bad_request",
        error: `dohc: no such thread or message: ${target}`,
      });
    }
    const ambiguous = await json(await h(op("trip", "show", { target: "th_", peek: true })));
    expect(ambiguous).toMatchObject({
      code: "bad_request",
      error: expect.stringContaining("ambiguous thread or message prefix"),
    });
    expect(String(ambiguous.error)).not.toContain(cliThreadId(onSecret.id));
    expect(
      JSON.stringify(await answer(await h(op("trip", "groupsFull")), "groupsFull")),
    ).not.toContain(onSecret.id);

    const shown = await answer(await h(op("trip", "show", { target: "th_stay", peek: true })));
    expect(shown.messages).toMatchObject([
      { attachments: [{ objectId: "object-plan", pathHint: "docs/plan.md" }] },
    ]);
    const stream = await answer(await h(op("trip", "chat", { group: "planning" })), "chatStream");
    expect(JSON.stringify(stream)).not.toContain("object-env");
  });
});

describe("an account's change feed", () => {
  it("compresses allowlisted relay reads only and excludes every secret, credential, and guarded stream route", () => {
    const bearer = { authorization: "Bearer tok" };
    const link = { authorization: "LinkCapability cap" };
    const req = (
      method: string,
      path: string,
      headers: Record<string, string> = bearer,
      response?: Response,
    ) => {
      const url = new URL(`https://relay.test${path}`);
      return isCompressibleRelayRead(url, new Request(url, { method, headers }), response);
    };
    const sha = "a".repeat(64);

    // Positive Bearer reads (including fixed searchWorkspace typo)
    for (const [method, path] of [
      ["POST", "/sync/trip/ops/groupsFull"],
      ["POST", "/sync/trip/ops/documentRead"],
      ["POST", "/sync/trip/ops/chatContext"],
      ["POST", "/sync/trip/ops/searchWorkspace"],
      ["GET", "/sync/notices?scope=phone"],
      ["GET", "/sync/account/workspaces"],
      ["GET", "/sync/trip/ops/changes?since=0.0.0&hold=0"],
      ["GET", "/sync/trip/ops/wakeChanges?since=0"],
      ["GET", "/sync/trip/log?since=0"],
      ["GET", "/sync/trip/hosted/log?since=0"],
      ["GET", "/sync/shares/s1/log?since=0"],
      ["GET", `/sync/trip/blobs/${sha}`],
      ["GET", `/sync/trip/hosted/blobs/${sha}`],
      ["GET", `/sync/shares/s1/blobs/${sha}`],
      ["GET", "/sync/trip/presence"],
      ["POST", "/sync/trip/presence"],
      ["GET", "/sync/shares/s1/presence"],
      ["POST", "/sync/shares/s1/presence"],
      ["GET", "/sync/trip/live-host"],
      ["GET", "/sync/trip/live-pauses"],
      ["GET", "/sync/trip/live-host/kept-edits"],
      ["GET", "/sync/trip/live-host/journal"],
      ["GET", "/sync/trip/datasets"],
      ["POST", "/sync/trip/datasets/00000000-0000-4000-8000-000000000001/invoke"],
      ["GET", "/sync/trip/proposals"],
      ["GET", "/sync/shares"],
      ["GET", "/sync/shares/s1/discussion"],
      ["GET", "/sync/shares/s1/discussion/activity"],
      ["GET", `/sync/trip/app-publications/${sha}`],
    ] as const) {
      expect(req(method, path), `${method} ${path}`).toBe(true);
    }

    // Positive link/share-web reads (LinkCapability / DohcMember / DohcOwner / DohcAgent)
    for (const [method, path] of [
      ["GET", "/sync/link/share"],
      ["GET", "/sync/link/current"],
      ["GET", "/sync/link/log"],
      ["GET", "/sync/link/chat/channels"],
      ["GET", "/sync/link/chat/messages"],
      ["GET", "/sync/link/discussion"],
      ["GET", "/sync/link/discussion/activity"],
      ["GET", "/sync/named-chat/channels"],
      ["GET", "/sync/named-chat/messages"],
      ["GET", "/sync/live/named-documents"],
      ["POST", "/sync/live/named-documents"],
      ["GET", "/sync/live/named-collections"],
      ["POST", "/sync/live/named-collections"],
    ] as const) {
      expect(req(method, path, link), `${method} ${path}`).toBe(true);
    }

    // Negative BREACH / secret / credential / guarded stream routes
    for (const [method, path, hdrs] of [
      ["POST", "/sync/link-exchange", {}],
      ["POST", "/sync/link-refresh", link],
      ["POST", "/sync/link-handoff", link],
      ["POST", "/sync/link-redeem", bearer],
      ["POST", "/sync/link/agent-token", {}],
      ["GET", "/sync/link/agent-authorizations", {}],
      ["POST", "/sync/live/named-tickets", bearer],
      ["POST", "/sync/live/personal-tickets", bearer],
      ["POST", "/sync/live/desktop-open", bearer],
      ["POST", "/sync/live/member-open", bearer],
      ["POST", "/sync/trip/ops/openPage", bearer],
      ["POST", "/sync/trip/ops/appLaunch", bearer],
      ["POST", "/sync/trip/ops/search", bearer],
      ["GET", "/sync/trip/ops/fileBytes?path=a.png", bearer],
      ["GET", `/sync/link/blobs/${sha}`, link],
      ["GET", "/sync/link/app-publications", link],
      ["GET", `/sync/link/app-publications/${sha}`, link],
      ["GET", `/sync/link/app-publications/${sha}/blobs/${sha}`, link],
      ["POST", `/sync/link/app-publications/${sha}/collection`, link],
      ["POST", `/sync/link/app-publications/${sha}/backend/invoke`, link],
      ["GET", `/sync/link/app-publications/${sha}/backend/events`, link],
      ["GET", "/sync/trip/datasets/00000000-0000-4000-8000-000000000001/export", bearer],
      ["POST", "/sync/trip/datasets/00000000-0000-4000-8000-000000000001/export", bearer],
      ["GET", "/sync/trip/datasets/00000000-0000-4000-8000-000000000001/%65xport", bearer],
      ["POST", "/sync/trip/datasets/00000000-0000-4000-8000-000000000001/file", bearer],
      ["POST", `/sync/trip/app-publications/${sha}/backend/redeem`, bearer],
      ["GET", `/sync/trip/app-publications/${sha}/backend/redeem`, bearer],
      ["GET", `/sync/trip/app-publications/${sha}/backend/%72edeem`, bearer],
      ["GET", "/sync/trip/shares/links", bearer],
      ["POST", "/sync/trip/shares/s1/links", bearer],
      ["GET", "/sync/trip/members", bearer],
      ["GET", "/sync/trip/webhooks", bearer],
      ["GET", "/sync/trip/keys", bearer],
      ["GET", "/sync/trip/secrets", bearer],
      ["GET", "/sync/trip/secrets/API_KEY", bearer],
      ["POST", "/internal/account-deletion", bearer],
      ["GET", "/sync/internal/work-references", bearer],
      ["GET", "/sync/account/sessions", bearer],
      ["POST", "/sync/trip/ops/documentRead", { ...bearer, cookie: "s=1" }],
      ["POST", "/sync/trip/ops/documentRead", {}],
      ["POST", "/sync/trip/log", bearer],
      ["GET", "/sync/direct/conversations/c1/attachments/a1", bearer],
      // Direct messages were removed: their old reads answer 404, never compressed.
      ["GET", "/sync/direct/conversations", bearer],
      ["GET", "/sync/direct/conversations/conv1/messages", bearer],
    ] as const) {
      expect(req(method, path, hdrs), `DENY ${method} ${path}`).toBe(false);
    }

    // Set-Cookie on response ALWAYS disables compression
    expect(
      req(
        "GET",
        "/sync/trip/log",
        bearer,
        new Response("{}", { headers: { "set-cookie": "a=1" } }),
      ),
    ).toBe(false);
  });

  it("leaves out changes on secret files, and keeps waiting through them", async () => {
    let checks = 0;
    const { storage, activity, h } = await relay({
      resolve: async (request) => {
        checks += 1;
        return await resolveAccountSession(request);
      },
    });
    const write = logWriter(storage, activity);
    write("moment.append", { objectId: "object-keys", path: "docs/keys.md", versionId: "main" });
    // A thread made on .env whose object now sits at a public path stays hidden, as its reads hide it.
    write("moment.append", { objectId: "object-moved", path: "docs/moved.md", versionId: "main" });
    const start = write("chat.thread.create", {
      threadId: "thread-keys",
      linkedObjectId: "object-moved",
      linkedPathHint: ".env",
    });
    const held = h(changes(`0.${start}.0`, { hold: 30_000 }));
    await expect.poll(() => activity.stats().waiters).toBe(1);
    const parked = checks;
    write("moment.append", { objectId: "object-env", path: ".env", versionId: "main" });
    write("moment.append", {
      objectId: "object-ignored",
      path: "docs/.DS_Store.",
      versionId: "main",
    });
    write("chat.message.append", { threadId: "thread-keys", messageId: "m" });
    await expect.poll(() => checks).toBeGreaterThan(parked);
    await expect.poll(() => activity.stats().waiters).toBe(1);
    const last = write("moment.append", {
      objectId: "object-keys",
      path: ".env.local",
      versionId: "main",
    });
    expect(await feed(await held)).toEqual({
      ok: true,
      cursor: `0.${last}.0`,
      changed: { files: ["object-keys"], pages: ["object-keys"] },
    });
  });
});

describe("whether the server's copy lists every file where the log puts it", () => {
  beforeEach(resetOpSeq);
  async function trip() {
    const fixture = await relay();
    const { storage, engine, h } = fixture;
    storage.putBlob({
      workspaceId: "trip",
      sha256: sha256("text"),
      content: Buffer.from("text"),
      createdAtMs: 1,
    });
    /** A file the log puts at `logged`, or nowhere, and the copy lists at `listed`, or nowhere. */
    const file = async (objectId: string, logged: string | null, listed: string | null) => {
      if (logged !== null)
        await appendLog(h, "ana", "trip", [moment(logged, "text", { objectId })], {
          replicationEpoch: "epoch",
          streamIdentity: "stream",
        });
      if (listed !== null)
        engine.files.seedTextFile({ workspace: "trip", path: listed, text: "text", objectId });
    };
    const settled = async () => {
      const list = await answer(await h(op("trip", "listFiles")), "listFiles");
      expect(list.ok).toBe(true);
      return list.settled;
    };
    return { ...fixture, file, settled };
  }

  it("says so when every shown file is there, and nothing of a hidden one", async () => {
    const { file, settled } = await trip();
    await file("plan", "docs/plan.md", "docs/plan.md");
    await file("env", ".env", null);
    expect(await settled()).toBe(true);
  });

  it.each([
    ["a rename the copy holds back", "docs/new.md", "docs/plan.md"],
    ["a new file the copy holds back", "docs/plan.md", null],
    ["a file the log doesn't place", null, "docs/plan.md"],
  ])("doesn't with %s", async (_name, logged, listed) => {
    const { file, settled } = await trip();
    await file("other", "other.md", "other.md");
    await file("plan", logged, listed);
    expect(await settled()).toBeUndefined();
  });

  it("doesn't while the copy holds work, as a rename a later save at the old path hides in the log", async () => {
    const { file, settled, setHoldsWork } = await trip();
    await file("plan", "docs/plan.md", "docs/plan.md");
    await file("plan", "docs/new.md", null);
    await file("plan", "docs/plan.md", null);
    setHoldsWork(true);
    expect(await settled()).toBeUndefined();
    setHoldsWork(false);
    expect(await settled()).toBe(true);
  });
});

describe("an account's chat writes through the server's copy", () => {
  const ORIGIN = "https://relay.example.test";
  type AccessChange = "sign-in" | "owner" | "show on phone";
  const ACCESS_CHANGES: readonly AccessChange[] = ["owner"];

  /**
   * The route over one copy of "trip", whose engine writes a receipt for each
   * keyed stage and whose step pushes the receipts' rows to the relay's log,
   * which accepts them. The account's name comes from `named`. Access can
   * change at a numbered check of the sign-in: the first is before the
   * arguments, then after them, after the name lookup, once the copy is open,
   * and once the write's lock is held.
   */
  async function writeRelay(
    options: {
      limiter?: TokenBucketLimiter;
      nowMs?: () => number;
      activity?: DiscussionActivityHub;
    } = {},
  ) {
    const storage = await testStorage();
    const context = storage as StorageContext;
    storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 });
    storage.claimWorkspaceIdentity({
      workspaceId: "trip",
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });
    const row = storage.joinAutomationWorkspace({
      workspaceId: "trip",
      nowMs: 1,
      reasons: ["account"],
    })!;
    const engine = new PhoneWriteEngine("trip", "server-copy");
    engine.files.seedTextFile({
      workspace: "trip",
      path: "README.md",
      text: "# Trip\n",
      objectId: "object-readme",
    });
    const seeded = await seedPhoneChats(
      new ChatsLiveAdapter(engine.chats, "trip", { workspaceId: "trip" }),
      "trip",
      "ana",
    );
    const syncs: string[] = [];
    let syncError: Error | null = null;
    let heldStep: { reached(): void; open: Promise<void> } | null = null;
    let stepError: Error | null = null;
    let requestId = 0;
    const lifetime = new AbortController();
    const copy: AutomationReplica = {
      workspaceId: "trip",
      ownerUserId: "ana",
      incarnation: row.incarnation,
      reasons: row.reasons,
      startedAtMs: 1,
      pulledHead: 0,
      root: "unused",
      metadataDir: "unused",
      client: engine as unknown as EngineClient,
      workspace: "trip",
      signal: lifetime.signal,
      nextRequestId: () => ++requestId,
      withRecordWork: (work) => work(),
      holdsWork: false,
      busy: () => false,
      sync: async () => {
        syncs.push("trip");
        if (syncError !== null) throw syncError;
      },
      // As a copy's step does, it gives up, rejecting, when its caller's signal aborts.
      step: async (signal) => {
        const held = heldStep;
        heldStep = null;
        if (held !== null) {
          held.reached();
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            void held.open.then(resolve);
          });
        }
        if (stepError !== null) throw stepError;
        engine.push((pushed) =>
          context.tx(() =>
            context.db
              .prepare(`INSERT INTO sync_relay_log
          (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES ('trip', 'server-copy', ?, ?, ?, 1)`)
              .run(pushed.originSeq, pushed.kind, JSON.stringify(pushed.payload)),
          ),
        );
        return true;
      },
    };
    let open = false;
    let closes = 0;
    let pass = () => {};
    const copies = await startServerCopies({
      storage,
      root: "unused",
      engineExecutable: "unused",
      relayOrigin: ORIGIN,
      key: new Uint8Array(32),
      namespace: "test",
      startReplicas: async (hooks) => {
        pass = () => {
          const reasons = hooks.wanted().get("trip");
          const joined =
            reasons === undefined
              ? null
              : storage.joinAutomationWorkspace({ workspaceId: "trip", nowMs: 1, reasons });
          const opens =
            joined?.incarnation === copy.incarnation && joined.ownerUserId === copy.ownerUserId;
          // The copy opens before the hook, whose recheck reads it.
          const was = open;
          open = opens;
          if (opens && !was) hooks.onChanged?.("trip");
          if (was && !opens) closes += 1;
        };
        return {
          unavailable: false,
          replica: (id) => (id === "trip" && open ? copy : undefined),
          reconcile: () => queueMicrotask(pass),
          deleteWorkspaces: async () => undefined,
          failedSyncs: () => new Map(),
          settled: async () => undefined,
          close: async () => undefined,
        };
      },
    });
    cleanup.push(async () => {
      lifetime.abort();
      await copies.close();
    });

    let checks = 0;
    let changeAt: { check: number; kind: AccessChange } | null = null;
    let heldCheck: { at: number; reached(): void; open: Promise<void> } | null = null;
    let signedOut = false;
    let name: () => string | null = () => "Ana";
    const change = (kind: AccessChange) => {
      if (kind === "sign-in") signedOut = true;
      else if (kind === "owner")
        context.tx(() =>
          context.db
            .prepare(
              "UPDATE sync_relay_workspaces SET owner_user_id = 'ben' WHERE workspace_id = 'trip'",
            )
            .run(),
        );
      else storage.setShowOnPhone({ userId: "ana", workspaceId: "trip", showOnPhone: false });
    };
    // The computers' routes and the phone's share one counted check, as one resolver served both before.
    const resolve: ResolveAccountSession = async (request) => {
      const session = await resolveAccountSession(request);
      checks += 1;
      if (changeAt !== null && checks === changeAt.check) change(changeAt.kind);
      if (heldCheck !== null && checks === heldCheck.at) {
        const hold = heldCheck;
        heldCheck = null;
        hold.reached();
        await hold.open;
      }
      return signedOut ? { ...session, sessionId: "another" } : session;
    };
    const h = testHandler(storage, {
      resolveAccountSession: resolve,
      resolvePhoneCapableAccountSession: resolve,
      serverCopies: () => copies,
      accountOperationRateLimiter: options.limiter ?? new TokenBucketLimiter(10_000, 1, 16),
      lookupUserDisplayName: () => name(),
      relayPublicOrigin: ORIGIN,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      ...(options.activity ? { discussionActivity: options.activity } : {}),
    });
    return {
      storage,
      engine,
      copy,
      h,
      syncs,
      seeded,
      change,
      /** How many times a request has checked its sign-in. */
      checks: () => checks,
      write: (operation: string, args: unknown) => h(op("trip", operation, args)),
      rows: () =>
        Number(
          context.db.prepare("SELECT count(*) AS n FROM sync_relay_account_operations").get()?.n,
        ),
      changeAt: (check: number, kind: AccessChange) => {
        changeAt = { check, kind };
      },
      holdCheck: (nth: number) => {
        let reached!: () => void, release!: () => void;
        const waiting = new Promise<void>((resolve) => {
          reached = resolve;
        });
        heldCheck = {
          at: checks + nth,
          reached,
          open: new Promise<void>((resolve) => {
            release = resolve;
          }),
        };
        return { reached: waiting, release: () => release() };
      },
      named: (next: () => string | null) => {
        name = next;
      },
      failSync: (error: Error | null) => {
        syncError = error;
      },
      failStep: (error: Error | null) => {
        stepError = error;
      },
      /** Runs a pass of the copies now, which closes the copy unless something still needs it. */
      reconcile: () => pass(),
      copyOpen: () => open,
      closes: () => closes,
      holdStep: () => {
        let reached!: () => void, release!: () => void;
        const waiting = new Promise<void>((resolve) => {
          reached = resolve;
        });
        heldStep = {
          reached,
          open: new Promise<void>((resolve) => {
            release = resolve;
          }),
        };
        return { reached: waiting, release: () => release() };
      },
      /** Runs a write on the copy as an earlier request did, which gave up waiting for its publication at once. */
      earlier: (write: PhoneWrite) => {
        let ms = 0;
        return runPhoneWrite({
          storage,
          copy,
          write,
          writer: { accountId: "ana", displayName: "Ana", serverUrl: ORIGIN },
          authorize: async () => undefined,
          nowMs: () => ms,
          pause: async (wait) => {
            ms += wait;
          },
          deadlineMs: 1_000,
        });
      },
    };
  }
  type WriteRelay = Awaited<ReturnType<typeof writeRelay>>;
  const schemaRefusal = (operation: string) => ({
    ok: false,
    code: "bad_request",
    error: `the arguments do not fit ${operation}`,
  });

  it("saves each write as the session's account by its name now, and answers a retry from its row with the author it first had", async () => {
    const f = await writeRelay();
    const { planning } = f.seeded;
    const post = {
      operationId: "op-post",
      groupId: planning.channelId,
      title: "Dinner",
      body: "Where?",
    };
    const posted = await json(await f.write("post", post));
    const ids = phoneWriteIds("ana", "trip", "op-post");
    expect(posted).toEqual({
      ok: true,
      result: {
        ok: true,
        state: "saved",
        threadId: ids.threadId,
        messageId: ids.messageId("post"),
      },
      cursor: "0.0.0",
    });
    expect(f.engine.writes).toMatchObject([
      {
        method: CHATS_METHOD.threadStart,
        params: { authorDisplayName: "Ana", authorUserId: "ana" },
      },
    ]);
    expect(
      await answer(
        await f.write("send", {
          operationId: "op-send",
          streamId: planning.channelId,
          body: "Lunch?",
        }),
      ),
    ).toMatchObject({
      ok: true,
      state: "saved",
      threadId: phoneWriteIds("ana", "trip", "op-send").threadId,
    });
    expect(
      await answer(
        await f.write("reply", {
          operationId: "op-reply",
          threadId: "thread-stay",
          parentMessageId: "message-stay",
          body: "By the river.",
        }),
      ),
    ).toEqual({
      ok: true,
      state: "saved",
      threadId: "thread-stay",
      messageId: phoneWriteIds("ana", "trip", "op-reply").messageId("reply"),
    });
    expect(
      await answer(
        await f.write("reply", {
          operationId: "op-answer",
          threadId: "thread-stay",
          body: "Alfama",
          resolves: { messageId: "message-poll", chosenOption: " Alfama " },
        }),
      ),
    ).toMatchObject({ ok: true, state: "saved", threadId: "thread-stay" });
    for (const state of ["added", "removed"]) {
      expect(
        await answer(
          await f.write("react", {
            operationId: `op-${state}`,
            messageId: "message-stay",
            emoji: "👍",
            state,
          }),
        ),
        state,
      ).toMatchObject({ ok: true, state: "saved", threadId: "thread-stay" });
    }

    f.named(() => "Ana Maria");
    await answer(
      await f.write("reply", { operationId: "op-renamed", threadId: "thread-stay", body: "Hi" }),
    );
    expect(f.engine.writes.at(-1)).toMatchObject({
      method: CHATS_METHOD.messageSend,
      params: { authorDisplayName: "Ana Maria" },
    });
    const writes = f.engine.writes.length;
    expect((await json(await f.write("post", post))).result).toEqual(posted.result);
    expect(f.engine.writes).toHaveLength(writes);

    const lost = { operationId: "op-lost", threadId: "thread-stay", body: "Baixa" };
    f.engine.failing.set(CHATS_METHOD.messageSend, new Error("the engine went away"));
    expect(await f.earlier({ operation: "reply", args: lost })).toMatchObject({
      ok: true,
      state: "pending",
    });
    f.engine.failing.clear();
    expect(await answer(await f.write("reply", lost))).toMatchObject({
      ok: true,
      state: "saved",
      threadId: "thread-stay",
    });
    expect(f.engine.writes.at(-1)).toMatchObject({
      method: CHATS_METHOD.messageSend,
      params: { authorDisplayName: "Ana", body: "Baixa" },
    });
  });

  it("answers a hidden target with the same status, type and bytes as a missing one, for each write", async () => {
    const f = await writeRelay();
    const { onSecret } = f.seeded;
    const bytes = async (operation: string, args: Record<string, unknown>, id: string) => {
      const response = await f.write(operation, args);
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        body: (await response.text()).replaceAll(id, "<id>"),
      };
    };
    const cases: Array<
      [
        label: string,
        hidden: Record<string, unknown>,
        hiddenId: string,
        absent: Record<string, unknown>,
        absentId: string,
      ]
    > = [
      [
        "a reply",
        { threadId: onSecret.id },
        onSecret.id,
        { threadId: "thread-nowhere" },
        "thread-nowhere",
      ],
      [
        "a reply under a parent",
        { threadId: "thread-stay", parentMessageId: "message-secret" },
        "message-secret",
        { threadId: "thread-stay", parentMessageId: "message-nowhere" },
        "message-nowhere",
      ],
      [
        "an answer",
        { threadId: onSecret.id, resolves: { messageId: "message-secret" } },
        onSecret.id,
        { threadId: "thread-nowhere", resolves: { messageId: "message-secret" } },
        "thread-nowhere",
      ],
    ];
    let next = 0;
    for (const [label, hidden, hiddenId, absent, absentId] of cases) {
      const answered = await bytes(
        "reply",
        { operationId: `op-${++next}`, body: "Hi", ...hidden },
        hiddenId,
      );
      expect(answered.status, label).toBe(200);
      expect(answered.body, label).toContain('"refusal":"missing"');
      expect(
        await bytes("reply", { operationId: `op-${++next}`, body: "Hi", ...absent }, absentId),
        label,
      ).toEqual(answered);
    }
    const reaction = (messageId: string) => ({
      operationId: `op-${++next}`,
      messageId,
      emoji: "👍",
      state: "added",
    });
    const reacted = await bytes("react", reaction("message-secret"), "message-secret");
    expect(reacted.body).toContain('"refusal":"missing"');
    expect(await bytes("react", reaction("message-nowhere"), "message-nowhere")).toEqual(reacted);
    expect(
      await answer(
        await f.write("post", { operationId: "op-post", groupId: "channel-nowhere", body: "Hi" }),
      ),
    ).toEqual({ ok: false, reason: "dohc: no such group: channel-nowhere", refusal: "missing" });
    expect(
      await answer(
        await f.write("send", { operationId: "op-send", streamId: "channel-nowhere", body: "Hi" }),
      ),
    ).toEqual({ ok: false, reason: "dohc: no such group: channel-nowhere", refusal: "missing" });
    expect(f.rows()).toBe(0);
    expect(f.engine.writes).toEqual([]);
  });

  const RETRY_NOW = 50_000_000;
  // A saved message's wake, claimed by one computer a day before the route's clock and never confirmed.
  const unconfirmedWake = (
    f: WriteRelay,
    operationId: string,
    messageId: string,
    threadId: string,
  ) => {
    const claude = {
      target: "mention:claude",
      candidates: ["mac", "laptop"].map((installId) => ({
        installId,
        agentId: "default",
        label: installId,
        matched: { handle: "claude" },
      })),
    };
    f.storage.recordAccountOperation({
      accountId: "ana",
      operationId,
      binding: { workspaceId: "trip", operation: "send", args: { operationId } },
      incarnation: 1,
      replicationEpoch: "epoch",
      streamIdentity: "stream",
      command: {},
      writesMessage: true,
      nowMs: RETRY_NOW,
    });
    f.storage.advanceAccountOperation({
      accountId: "ana",
      operationId,
      stage: "saved",
      message: "published",
      result: { threadId },
      nowMs: RETRY_NOW,
      wakes: { publish: { messageId, threadId, held: false, targets: [claude] } },
    });
    const wakeId = chatWakeId("ana", "trip", messageId, "mention:claude", 1);
    f.storage.claimChatWake({ accountId: "ana", wakeId, installId: "mac", nowMs: RETRY_NOW });
    // The laptop, where a retry goes, declared its agent then, so its lease holds a day later.
    f.storage.replaceChatRunners({
      accountId: "ana",
      workspaceId: "trip",
      installId: "laptop",
      computerLabel: "laptop",
      runners: [{ agentId: "default", handle: "claude", displayName: "Claude", enabled: true }],
      nowMs: RETRY_NOW,
    });
    return wakeId;
  };
  // The Mac, which wins unconfirmedWake's claims, declares its agent switched off under `displayName`, which no mention
  // names.
  const nameMac = (f: WriteRelay, displayName: string) =>
    f.storage.replaceChatRunners({
      accountId: "ana",
      workspaceId: "trip",
      installId: "mac",
      computerLabel: "mac",
      runners: [
        {
          agentId: "default",
          handle: displayName.toLowerCase().replaceAll(" ", ""),
          displayName,
          enabled: false,
        },
      ],
      nowMs: RETRY_NOW,
    });

  it("answers as missing, with no result and no further change, when access ends at any check of a write", async () => {
    const { h } = await relay();
    const missing = await denialBytes(await h(op("nowhere", "groups")));
    const write = { operationId: "op-gone", threadId: "thread-stay", body: "Hi" };
    const points: Array<
      [
        label: string,
        run: (f: WriteRelay, kind: AccessChange) => Promise<Response>,
        rows: number,
        writes: number,
      ]
    > = [
      [
        "after the arguments arrive",
        async (f, kind) => {
          f.changeAt(2, kind);
          return await f.write("reply", write);
        },
        0,
        0,
      ],
      [
        "while publication waits for the copy's step",
        async (f, kind) => {
          const held = f.holdStep();
          const writing = f.write("reply", write);
          await held.reached;
          f.change(kind);
          held.release();
          return await writing;
        },
        1,
        1,
      ],
      [
        "while a retry's replay reads its thread",
        async (f, kind) => {
          f.engine.failing.set(CHATS_METHOD.messageSend, new Error("the engine went away"));
          expect(await f.earlier({ operation: "reply", args: write })).toMatchObject({
            ok: true,
            state: "pending",
          });
          f.engine.failing.clear();
          const held = f.engine.hold(CHATS_METHOD.threadGet);
          const writing = f.write("reply", write);
          await held.reached;
          f.change(kind);
          held.release();
          return await writing;
        },
        1,
        0,
      ],
    ];
    for (const [label, run, rows, writes] of points) {
      for (const kind of ACCESS_CHANGES) {
        const f = await writeRelay();
        const response = await run(f, kind);
        expect(await denialBytes(response), `${label}, ${kind}`).toBe(missing);
        expect(f.rows(), `${label}, ${kind}`).toBe(rows);
        expect(f.engine.writes, `${label}, ${kind}`).toHaveLength(writes);
      }
    }
  });

  const LATE = RETRY_NOW + CHAT_WAKE_CONFIRM_MS;

  it("answers a hidden or missing thread alike, and refuses other arguments, another account, and a workspace hidden from the phone", async () => {
    const f = await writeRelay({ nowMs: () => LATE });
    const { onSecret } = f.seeded;
    const hidden = unconfirmedWake(f, "op-hidden", "message-hidden", onSecret.id);
    nameMac(f, "Hidden Claude");
    const missing = await denialBytes(await f.h(op("nowhere", "groups")));
    const bytes = async (args: Record<string, string>) =>
      (await (await f.write("chatContext", args)).text()).replaceAll(
        Object.values(args)[0]!,
        "<id>",
      );
    const secret = await bytes({ threadId: onSecret.id });
    expect(secret).toBe(await bytes({ threadId: "thread-nowhere" }));
    expect(secret).toContain('"refusal":"missing"');
    expect(secret).not.toContain(hidden);
    expect(secret).not.toContain("Hidden Claude");
    expect(await answer(await f.write("chatContext", { group: "group-nowhere" }))).toEqual({
      ok: false,
      reason: "no such group: group-nowhere",
      refusal: "missing",
    });

    for (const args of [
      {},
      { threadId: "" },
      { group: "a", threadId: "b" },
      { group: "a", before: 1 },
      { threadId: "thread-stay", before: 0 },
      { threadId: "thread-stay", before: 1.5 },
      { threadId: "thread-stay", messageIds: ["message-stay"] },
      { threadId: "x".repeat(257) },
    ]) {
      const response = await f.write("chatContext", args);
      expect({ status: response.status, body: await json(response) }, JSON.stringify(args)).toEqual(
        { status: 400, body: schemaRefusal("chatContext") },
      );
    }
    expect(
      await denialBytes(
        await f.h(op("trip", "chatContext", { threadId: "thread-stay" }, signedIn("ben"))),
      ),
    ).toBe(missing);
    f.change("show on phone");
    expect(await denialBytes(await f.write("chatContext", { threadId: "thread-stay" }))).toBe(
      missing,
    );
  });
});

describe("a Member's phone reads in a workspace they joined", () => {
  beforeEach(resetOpSeq);
  const RULE = parseAccessRule("people:\n  cara@dohc.test: edit\n")!;
  async function joined() {
    const fixture = await relay();
    const { storage, engine } = fixture;
    expect(
      storage.members.invite({
        workspaceId: "trip",
        actorUserId: "ana",
        workspaceName: "Lisbon",
        email: "ben@dohc.test",
        recipientUserId: "ben",
        newMemberId: () => "member-ben",
        newGrantId: () => "grant-ben",
        newShareId: () => "share-trip",
        nowMs: 1,
      }),
    ).toMatchObject({ ok: true });
    const seeded = await seedTrip(engine);
    engine.files.seedTextFile({
      workspace: "trip",
      path: "private/budget.md",
      text: "# Budget\n",
      objectId: "object-budget",
    });
    const chats = new ChatsLiveAdapter(engine, "trip", { workspaceId: "trip" });
    const onBudget = await chats.createThread({
      workspaceId: "trip",
      title: "Budget",
      linkedFile: { objectId: "object-budget", pathHint: "private/budget.md" },
    });
    const ruled = storage.changeFolderRule({
      workspaceId: "trip",
      actorUserId: "ana",
      change: { kind: "create", folder: "private", rule: RULE },
      nowMs: 2,
    });
    expect(ruled).toMatchObject({ ok: true });
    return { ...fixture, ...seeded, onBudget };
  }
  const asBen = signedIn("ben");
  const files = (result: Record<string, unknown>) =>
    (result.files as Array<{ path: string }>).map((file) => file.path);

  function phoneLayout() {
    const plan = newCanvas("Shop");
    const path = marker(plan.id);
    const card = {
      id: plan.id,
      reference: "r".repeat(43),
      bounds: { x: 0, y: 0, width: 440, height: 320 },
      z: 1,
    };
    const original = print({
      ...plan,
      cards: [{ ...card, view: { kind: "table", search: "owner-only" } }],
    });
    const clean = print({ ...plan, cards: [{ ...card, view: { kind: "table" } }] });
    return { path, original, clean };
  }

  it("keeps private canvas searches out of a member's phone text and byte reads", async () => {
    const { engine, h } = await joined();
    const { path, original, clean } = phoneLayout();
    engine.files.seedTextFile({
      workspace: "trip",
      path,
      text: original,
      objectId: "object-layout",
    });
    await putBlob(h, "ana", "trip", original);
    await appendLog(h, "ana", "trip", [moment(path, original, { objectId: "object-layout" })], {
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });
    for (const [headers, expected] of [
      [signedIn("ana"), original],
      [asBen, clean],
    ] as const) {
      const bytes = await h(
        new Request("http://relay.test/sync/trip/ops/fileBytes?path=" + encodeURIComponent(path), {
          headers,
        }),
      );
      expect(bytes.status).toBe(200);
      expect.soft(await bytes.text()).toBe(expected);
      const conditional = new Headers(headers);
      conditional.set("if-none-match", bytes.headers.get("etag")!);
      expect(
        (
          await h(
            new Request(
              "http://relay.test/sync/trip/ops/fileBytes?path=" + encodeURIComponent(path),
              { headers: conditional },
            ),
          )
        ).status,
      ).toBe(304);
      const text = await answer(await h(op("trip", "readText", { path }, headers)), "readText");
      expect.soft(text).toMatchObject({ text: expected });
    }
  });
  it("lists a canvas layout without its size to a Member, at its own path or renamed", async () => {
    const { engine, h } = await joined();
    const { path: layout, original } = phoneLayout();
    const { path: moved, original: movedText } = phoneLayout();
    const renamed = "docs/backup.md";
    const seeded = [
      { path: layout, text: original, objectId: "object-layout" },
      { path: renamed, text: movedText, objectId: "object-moved" },
    ];
    for (const file of seeded) {
      engine.files.seedTextFile({ workspace: "trip", ...file });
      await putBlob(h, "ana", "trip", file.text);
    }
    await appendLog(
      h,
      "ana",
      "trip",
      [
        moment(layout, original, { objectId: "object-layout" }),
        moment(moved, movedText, { objectId: "object-moved" }),
        moment(renamed, movedText, {
          operation: "rename",
          objectId: "object-moved",
          beforePath: moved,
          beforeContent: movedText,
        }),
      ],
      { replicationEpoch: "epoch", streamIdentity: "stream" },
    );
    const sizes = async (headers: Record<string, string>) => {
      const result = await answer(await h(op("trip", "listFiles", {}, headers)), "listFiles");
      return new Map(
        (result.files as Array<{ path: string; byteLength: number | null }>).map((file) => [
          file.path,
          file.byteLength,
        ]),
      );
    };
    const [ana, ben] = [await sizes(signedIn("ana")), await sizes(asBen)];
    for (const { path, text } of seeded) {
      expect.soft(ana.get(path)).toBe(Buffer.byteLength(text));
      expect.soft(ben.get(path)).toBeNull();
    }
    expect(ben.get("docs/plan.md")).toBe(ana.get("docs/plan.md"));
    expect(ben.get("docs/plan.md")).toEqual(expect.any(Number));
  });

  it.each(["readText", "documentRead"] as const)(
    "uses the revision returned by the copy when a renamed layout changes during %s",
    async (operation) => {
      const { engine, h } = await joined();
      const { path: layout, original, clean } = phoneLayout();
      const path = "docs/backup.md";
      const objectId = "object-layout";
      const identity = { replicationEpoch: "epoch", streamIdentity: "stream" };
      engine.files.seedTextFile({ workspace: "trip", path, text: original, objectId });
      await putBlob(h, "ana", "trip", original);
      await putBlob(h, "ana", "trip", "updated");
      await appendLog(
        h,
        "ana",
        "trip",
        [
          moment(layout, original, { objectId }),
          moment(path, original, {
            operation: "rename",
            objectId,
            beforePath: layout,
            beforeContent: original,
          }),
        ],
        identity,
      );
      const send = engine.sendRequest.bind(engine);
      let changed = false;
      vi.spyOn(engine, "sendRequest").mockImplementation(async (req) => {
        const result = await send(req);
        if (!changed && req.method === "versionedText.read") {
          changed = true;
          await appendLog(
            h,
            "ana",
            "trip",
            [moment(path, "updated", { objectId, beforePath: path, beforeContent: original })],
            identity,
          );
        }
        return result;
      });
      const result = await answer(await h(op("trip", operation, { path }, asBen)), operation);
      expect(changed).toBe(true);
      expect(result).toMatchObject(
        operation === "readText" ? { text: clean } : { ok: false, refusal: "missing" },
      );
    },
  );

  it("reads a renamed and edited layout as a layout for a Member before the relay has the edit", async () => {
    const { engine, h } = await joined();
    const { path: layout, original } = phoneLayout();
    const { original: edited, clean } = phoneLayout();
    const path = "docs/backup.md";
    const objectId = "object-layout";
    engine.files.seedTextFile({ workspace: "trip", path, text: edited, objectId });
    await putBlob(h, "ana", "trip", original);
    await appendLog(
      h,
      "ana",
      "trip",
      [
        moment(layout, original, { objectId }),
        moment(path, original, {
          operation: "rename",
          objectId,
          beforePath: layout,
          beforeContent: original,
        }),
      ],
      { replicationEpoch: "epoch", streamIdentity: "stream" },
    );
    const read = async (operation: "readText" | "documentRead", headers?: typeof asBen) =>
      await answer(await h(op("trip", operation, { path }, headers)), operation);
    expect(await read("readText", asBen)).toMatchObject({ text: clean });
    expect(await read("documentRead", asBen)).toMatchObject({ ok: false, refusal: "missing" });
    expect(await read("readText")).toMatchObject({ text: edited });
    expect(await read("documentRead")).toMatchObject({ ok: true });
  });

  it("lists and opens a file kept in parts only for the owner", async () => {
    const { engine, storage, h } = await joined();
    const path = "docs/film.mov";
    const bytes = Buffer.from("in parts");
    engine.files.seedBinaryFile({ workspace: "trip", path, bytes: [...bytes], objectId: "film" });
    const large = await putBlob(h, "ana", "trip", bytes);
    await putBlob(h, "ana", "trip", "text");
    const logged = [
      moment(path, "in parts", { objectId: "film" }),
      moment("docs/plan.md", "text", { objectId: "object-plan" }),
    ];
    await appendLog(h, "ana", "trip", logged, {
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });
    vi.spyOn(storage.largeFiles, "stored").mockImplementation(
      (_, sha256s) => new Set([...sha256s].filter((sha256) => sha256 === large)),
    );
    for (const [headers, owner] of [
      [signedIn("ana"), true],
      [asBen, false],
    ] as const) {
      const list = await answer(await h(op("trip", "listFiles", {}, headers)), "listFiles");
      if (!owner) expect(list).toMatchObject({ settled: true });
      const listed = files(list);
      expect(listed.includes(path)).toBe(owner);
      expect(listed).toContain("docs/plan.md");
      const url = `http://relay.test/sync/trip/ops/fileBytes?path=${path}`;
      expect((await h(new Request(url, { headers }))).status).toBe(owner ? 200 : 404);
    }
  });

  it("lists, reads and comments only within the Member's reach", async () => {
    const { h, onBudget } = await joined();
    expect(files(await answer(await h(op("trip", "listFiles")), "listFiles"))).toContain(
      "private/budget.md",
    );
    expect(files(await answer(await h(op("trip", "listFiles", {}, asBen)), "listFiles"))).toEqual([
      "docs/plan.md",
    ]);
    expect(
      JSON.stringify(
        await answer(await h(op("trip", "readText", { path: "private/budget.md" }, asBen))),
      ),
    ).toBe(
      JSON.stringify(
        await answer(await h(op("trip", "readText", { path: "private/nothing.md" }, asBen))),
      ).replace("nothing", "budget"),
    );
    expect(
      await answer(
        await h(op("trip", "documentRead", { path: "private/budget.md" }, asBen)),
        "documentRead",
      ),
    ).toMatchObject({ ok: false, refusal: "missing" });
    expect(
      await answer(
        await h(op("trip", "documentRead", { path: "docs/plan.md" }, asBen)),
        "documentRead",
      ),
    ).toMatchObject({ ok: true });
    expect(
      JSON.stringify(
        await answer(await h(op("trip", "fileChats", { path: "private/budget.md" })), "fileChats"),
      ),
    ).toContain(onBudget.id);
    expect(
      JSON.stringify(await answer(await h(op("trip", "groupsFull", {}, asBen)), "groupsFull")),
    ).toContain("Planning");
    expect(
      JSON.stringify(
        await answer(
          await h(op("trip", "fileChats", { path: "private/budget.md" }, asBen)),
          "fileChats",
        ),
      ),
    ).toBe(
      JSON.stringify(
        await answer(
          await h(op("trip", "fileChats", { path: "private/none.md" }, asBen)),
          "fileChats",
        ),
      ).replace("none", "budget"),
    );
    expect(
      await answer(await h(op("trip", "chat", { threadId: onBudget.id }, asBen)), "chatThread"),
    ).toMatchObject({ ok: false, refusal: "missing" });
    expect(
      await answer(await h(op("trip", "chat", { threadId: onBudget.id })), "chatThread"),
    ).toMatchObject({
      ok: true,
    });
  });

  it("refuses the owner's writes, marks, wakes, contexts and page opens alike, and a workspace they left", async () => {
    const { storage, h } = await joined();
    const missing = await denialBytes(await h(op("notes", "createPage", {}, asBen)));
    for (const operation of [
      "send",
      "react",
      "markRead",
      "retryWake",
      "chatContext",
      "openPage",
      "createPage",
      "renameFile",
      "deleteFile",
      "createSketch",
      "saveSketch",
      "listDocumentCollections",
      "createDocumentCollectionRecord",
    ])
      expect(await denialBytes(await h(op("trip", operation, {}, asBen))), operation).toBe(missing);
    expect((await h(changes("0.0.0", { headers: asBen }))).status).toBe(200);
    const wakes = new Request("http://relay.test/sync/trip/ops/wakeChanges?since=0", {
      headers: asBen,
    });
    expect(await denialBytes(await h(wakes))).toBe(missing);
    expect(
      storage.members.remove({
        workspaceId: "trip",
        actorUserId: "ana",
        memberId: "member-ben",
        nowMs: 3,
      }),
    ).toMatchObject({ ok: true });
    expect(await denialBytes(await h(op("trip", "groups", {}, asBen)))).toBe(missing);
  });

  it("answers the feed only within the Member's reach, and replaces it when their reach narrows", async () => {
    const { storage, activity, h } = await joined();
    const { cursor } = await json(await h(op("trip", "groups", {}, asBen)));
    expect(String(cursor)).toMatch(/^\d+\.\d+\.\d+\.[0-9a-f]{16}$/u);
    const write = logWriter(storage, activity);
    write("moment.append", {
      objectId: "object-budget",
      path: "private/budget.md",
      versionId: "main",
    });
    write("chat.thread.create", {
      threadId: "thread-budget",
      linkedObjectId: "object-budget",
      linkedPathHint: "private/budget.md",
    });
    write("chat.message.append", { threadId: "thread-budget", messageId: "m" });
    write("chat.channel.create", { channelId: "c" });
    const last = write("moment.append", {
      objectId: "object-plan",
      path: "docs/plan.md",
      versionId: "main",
    });
    const delivered = await feed(await h(changes(String(cursor), { headers: asBen })));
    expect(delivered).toMatchObject({
      cursor: expect.stringMatching(new RegExp(`^0\\.${last}\\.0\\.`, "u")),
      changed: { files: ["object-plan"], pages: ["object-plan"] },
    });
    expect(
      storage.changeFolderRule({
        workspaceId: "trip",
        actorUserId: "ana",
        change: { kind: "create", folder: "docs", rule: RULE },
        nowMs: 4,
      }),
    ).toMatchObject({ ok: true });
    const replaced = await feed(await h(changes(String(delivered.cursor), { headers: asBen })));
    expect(replaced).toMatchObject({ replace: true });
    expect(replaced.cursor).not.toBe(delivered.cursor);
    expect(await feed(await h(changes(String(replaced.cursor), { headers: asBen })))).toMatchObject(
      {
        changed: {},
      },
    );
    expect(
      await feed(await h(changes(String(replaced.cursor).split(".").slice(0, 3).join(".")))),
      "the owner's cursor names no reach",
    ).toMatchObject({ changed: {} });
  });

  async function joinedChat(options?: Parameters<typeof relay>[0]) {
    const fixture = await relay(options);
    const { storage, engine, activity } = fixture;
    expect(
      storage.members.invite({
        workspaceId: "trip",
        actorUserId: "ana",
        workspaceName: "Lisbon",
        email: "ben@dohc.test",
        recipientUserId: "ben",
        newMemberId: () => "member-ben",
        newGrantId: () => "grant-ben",
        newShareId: () => "share-trip",
        nowMs: 1,
      }),
    ).toMatchObject({ ok: true });
    const seeded = await seedTrip(engine);
    const write = logWriter(storage, activity);
    write("moment.append", {
      objectId: "object-plan",
      path: "docs/plan.md",
      versionId: "main",
    });
    write("moment.append", {
      objectId: "object-budget",
      path: "private/budget.md",
      versionId: "main",
    });
    expect(
      storage.changeFolderRule({
        workspaceId: "trip",
        actorUserId: "ana",
        change: { kind: "create", folder: "private", rule: RULE },
        nowMs: 2,
      }),
    ).toMatchObject({ ok: true });
    const chats = new ChatsLiveAdapter(engine, "trip", { workspaceId: "trip" });
    const planningWire =
      (await chats.getChannelWireId({
        workspaceId: "trip",
        channelId: seeded.planning.channelId,
      })) ?? "wire-planning";
    write("chat.channel.create", {
      channelId: seeded.planning.channelId,
      wireId: planningWire,
      name: "Planning",
      slug: "planning",
      kind: "channel",
      type: "both",
      createdAtMs: 1,
    });
    write("chat.channel.create", {
      channelId: "channel-readonly",
      wireId: "wire-readonly",
      name: "Announcements",
      slug: "announcements",
      kind: "channel",
      type: "both",
      createdAtMs: 1,
    });
    write("chat.channel.create", {
      channelId: "channel-hidden",
      wireId: "wire-hidden",
      name: "Secret",
      slug: "secret",
      kind: "channel",
      type: "both",
      createdAtMs: 1,
    });
    write("chat.channel.create", {
      channelId: "channel-dm",
      wireId: "wire-dm",
      name: "DM",
      slug: "dm",
      kind: "dm",
      type: "chat",
      createdAtMs: 1,
    });
    write("chat.channel.create", {
      channelId: "channel-general",
      wireId: GENERAL_CHANNEL_WIRE_ID,
      name: "General",
      slug: "general",
      kind: "channel",
      type: "both",
      createdAtMs: 1,
    });
    write("chat.thread.create", {
      threadId: "thread-stay",
      title: "",
      channelWireId: planningWire,
      lane: "posts",
      createdAtMs: 1,
    });
    write("chat.thread.create", {
      threadId: "thread-hidden",
      title: "",
      channelWireId: "wire-hidden",
      lane: "posts",
      createdAtMs: 1,
    });
    write("chat.thread.create", {
      threadId: "thread-file",
      title: "",
      linkedObjectId: "object-plan",
      linkedAtMs: 1,
      createdAtMs: 1,
    });
    expect(
      storage.members.setGroupRule({
        workspaceId: "trip",
        channelWireId: "wire-readonly",
        actorUserId: "ana",
        level: "view",
        nowMs: 3,
      }),
    ).toMatchObject({ ok: true });
    expect(
      storage.members.setGroupRule({
        workspaceId: "trip",
        channelWireId: "wire-hidden",
        actorUserId: "ana",
        level: null,
        nowMs: 4,
      }),
    ).toMatchObject({ ok: true });
    return { ...fixture, ...seeded, planningWire };
  }

  it("refuses hidden, view-only, non-Group, file-comment, forged-author, decision, hidden-phone, and revoked Member writes", async () => {
    let releaseLookup: (() => void) | undefined;
    let enteredLookup: (() => void) | undefined;
    const { storage, h, planningWire } = await joinedChat({
      copies: false,
      lookupUserDisplayName: async () => {
        if (enteredLookup) {
          enteredLookup();
          await new Promise<void>((resolve) => {
            releaseLookup = resolve;
          });
        }
        return "Ben";
      },
    });
    const memberOrigin = namedShareOrigin("share-trip", "ben", "browser-chat");
    const countMemberRows = () =>
      storage
        .fetchLogPage({ workspaceId: "trip", sinceRelaySeq: 0, limit: 100 })
        .rows.filter((row) => row.originId === memberOrigin).length;

    for (const groupId of ["wire-hidden", "wire-dm", GENERAL_CHANNEL_WIRE_ID, "wire-none"]) {
      expect(
        await answer(
          await h(op("trip", "post", { operationId: `op-${groupId}`, groupId, body: "hi" }, asBen)),
        ),
        groupId,
      ).toMatchObject({ ok: false, refusal: "missing" });
    }
    for (const threadId of ["thread-hidden", "thread-file", "thread-none"]) {
      expect(
        await answer(
          await h(
            op("trip", "reply", { operationId: `op-${threadId}`, threadId, body: "hi" }, asBen),
          ),
        ),
        threadId,
      ).toMatchObject({ ok: false, refusal: "missing" });
    }
    expect(
      await answer(
        await h(
          op("trip", "post", { operationId: "op-ro", groupId: "wire-readonly", body: "hi" }, asBen),
        ),
      ),
    ).toEqual({ ok: false, refusal: "refused", reason: "Couldn't send" });

    for (const bad of [
      { operationId: "op-a1", groupId: planningWire, body: "hi", authorKind: "agent" },
      { operationId: "op-a2", groupId: planningWire, body: "hi", authorDisplayName: "Ana" },
      { operationId: "op-a3", groupId: planningWire, body: "hi", authorUserId: "ana" },
      { operationId: "op-d1", groupId: planningWire, body: "hi", needsDecision: true },
      { operationId: "op-d2", groupId: planningWire, body: "hi", options: ["A", "B"] },
    ]) {
      expect((await h(op("trip", "post", bad, asBen))).status).toBe(400);
    }
    expect(
      (
        await h(
          op(
            "trip",
            "reply",
            {
              operationId: "op-d3",
              threadId: "thread-stay",
              body: "A",
              resolves: { messageId: "m-1", chosenOption: "A" },
            },
            asBen,
          ),
        )
      ).status,
    ).toBe(400);

    const waitLookup = new Promise<void>((resolve) => {
      enteredLookup = resolve;
    });
    const inflight = h(
      op(
        "trip",
        "post",
        { operationId: "op-race-phone", groupId: planningWire, body: "hi" },
        asBen,
      ),
    );
    await waitLookup;
    expect(storage.setShowOnPhone({ userId: "ben", workspaceId: "trip", showOnPhone: false })).toBe(
      true,
    );
    enteredLookup = undefined;
    releaseLookup!();
    expect((await inflight).status).toBe(404);
    expect(countMemberRows()).toBe(0);

    expect(storage.setShowOnPhone({ userId: "ben", workspaceId: "trip", showOnPhone: true })).toBe(
      true,
    );
    const waitRevoke = new Promise<void>((resolve) => {
      enteredLookup = resolve;
    });
    const revoking = h(
      op(
        "trip",
        "post",
        { operationId: "op-race-revoke", groupId: planningWire, body: "hi" },
        asBen,
      ),
    );
    await waitRevoke;
    expect(
      storage.members.remove({
        workspaceId: "trip",
        actorUserId: "ana",
        memberId: "member-ben",
        nowMs: 20,
      }),
    ).toMatchObject({ ok: true });
    enteredLookup = undefined;
    releaseLookup!();
    expect((await revoking).status).toBe(404);
    expect(countMemberRows()).toBe(0);

    const raced = await joinedChat({ copies: false });
    const racedOrigin = namedShareOrigin("share-trip", "ben", "browser-chat");
    const realAppend = raced.storage.appendBrowserChatBatch.bind(raced.storage);
    const hideFileSpy = vi
      .spyOn(raced.storage, "appendBrowserChatBatch")
      .mockImplementationOnce((batch) => {
        expect(
          raced.storage.changeFolderRule({
            workspaceId: "trip",
            actorUserId: "ana",
            change: { kind: "create", folder: "docs", rule: RULE },
            nowMs: 30,
          }),
        ).toMatchObject({ ok: true });
        return realAppend(batch);
      });
    expect(
      (
        await raced.h(
          op(
            "trip",
            "post",
            {
              operationId: "op-guard-file",
              groupId: raced.planningWire,
              body: "See @[docs/plan.md]",
            },
            asBen,
          ),
        )
      ).status,
    ).toBe(503);
    hideFileSpy.mockRestore();

    const hidePhoneSpy = vi
      .spyOn(raced.storage, "appendBrowserChatBatch")
      .mockImplementationOnce((batch) => {
        raced.storage.setShowOnPhone({ userId: "ben", workspaceId: "trip", showOnPhone: false });
        return realAppend(batch);
      });
    expect(
      (
        await raced.h(
          op(
            "trip",
            "post",
            {
              operationId: "op-guard-phone",
              groupId: raced.planningWire,
              body: "Should roll back",
            },
            asBen,
          ),
        )
      ).status,
    ).toBe(404);
    hidePhoneSpy.mockRestore();
    expect(
      raced.storage
        .fetchLogPage({ workspaceId: "trip", sinceRelaySeq: 0, limit: 100 })
        .rows.filter((row) => row.originId === racedOrigin),
    ).toHaveLength(0);
  });
  it("enforces searchWorkspace auth, invalid-arg 400s, showOnPhone 404s, and Member reach isolation over HTTP", async () => {
    const { h, storage, engine } = await joinedChat();
    engine.files.seedTextFile({
      workspace: "trip",
      path: "docs/plan.md",
      text: "# Plan\n\nVisible quartz details\n",
      objectId: "object-plan",
    });
    vi.spyOn(engine, "sendRequest").mockImplementation(async (request) => {
      if (request.method === "retrieval.query") {
        const prefix = (request.params as { pathPrefix?: string } | undefined)?.pathPrefix;
        const hits = [
          {
            id: "h-private",
            kind: "page",
            title: "Secret Budget",
            snippet: "CONFIDENTIAL quartz",
            path: "private/budget.md",
            objectId: "object-budget",
            matchedTerms: ["quartz"],
            related: [
              {
                kind: "page",
                edge: "wikilink",
                direction: "out",
                title: "Secret",
                path: "private/budget.md",
              },
            ],
          },
          {
            id: "h-plan",
            kind: "page",
            title: "Plan",
            snippet: "Visible quartz details",
            path: "docs/plan.md",
            objectId: "object-plan",
            matchedTerms: ["quartz"],
            related: [
              {
                kind: "page",
                edge: "wikilink",
                direction: "out",
                title: "Secret",
                path: "private/budget.md",
              },
            ],
          },
        ].filter((item) => !prefix || item.path === prefix || item.path.startsWith(`${prefix}/`));
        return {
          id: request.id,
          result: {
            versionId: "main",
            results: hits,
            neighbors: [],
            complete: true,
            indexBuilding: false,
            policyDegraded: false,
            mountsCovered: true,
            sharedChannelRowsUncovered: 0,
            truncated: false,
          },
        };
      }
      return await Object.getPrototypeOf(engine).sendRequest.call(engine, request);
    });

    expect((await h(op("trip", "searchWorkspace", { query: "   " }))).status).toBe(400);
    expect(await answer(await h(op("trip", "searchWorkspace", { query: "quartz" })))).toMatchObject(
      {
        ok: true,
        results: expect.arrayContaining([
          expect.objectContaining({ path: "private/budget.md" }),
          expect.objectContaining({ path: "docs/plan.md" }),
        ]),
      },
    );

    const memberRes = await answer(
      await h(op("trip", "searchWorkspace", { query: "quartz" }, asBen)),
    );
    expect(memberRes).toEqual({
      ok: true,
      results: [
        {
          path: "docs/plan.md",
          title: "Plan",
          snippet: "Visible quartz details",
        },
      ],
      indexBuilding: false,
      truncated: false,
      complete: true,
    });
    expect(JSON.stringify(memberRes)).not.toContain("private/budget");
    expect(JSON.stringify(memberRes)).not.toContain("CONFIDENTIAL");

    storage.setShowOnPhone({ userId: "ben", workspaceId: "trip", showOnPhone: false });
    expect((await h(op("trip", "searchWorkspace", { query: "quartz" }, asBen))).status).toBe(404);
  });
});
