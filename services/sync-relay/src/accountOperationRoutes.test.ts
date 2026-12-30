import { createHash } from "node:crypto";
import { PHONE_READS, type PhoneReadName } from "@dohc/workspace-contracts/phone-reads";
import { isCompressibleRelayRead } from "./accountOperationRoutes";
import { filesForPhone } from "./fileBlocks";
import { streamsRequestBody } from "./relayRoutes";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import {
  CHATS_METHOD,
  ChatsLiveAdapter,
  VersionedLiveAdapter,
  type EngineTransport,
} from "@dohc/workspace-engine-client";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { cliThreadId } from "@dohc/workspace-operations/chats";
import {
  ChatsLoopbackEngine,
  VersionedLoopbackEngine,
} from "@dohc/workspace-engine-client/testing";
import { cleanupLiveDeliveryFixtures } from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport";

import { phoneWriteIds, runPhoneWrite, type PhoneWrite } from "./accountChatWrites";
import { ACCOUNT_READ_DEADLINE_MS, runAccountOperation } from "./accountOperations";
import { untilAborted } from "./namedLiveFrameHost";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { DiscussionActivityHub } from "./discussionActivity";
import type { AutomationReplica } from "./automationReplicas";
import { startServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";
import { CHAT_WAKE_CONFIRM_MS, chatWakeId } from "./storage/chatWakes";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  resetOpSeq,
  sha256,
  moment,
  closeTestStorages,
  denialBytes,
  json,
  resolveTestAccountSession,
  testHandler,
  testStorage,
} from "./testing";
import { testReplicas } from "./testing/replicas";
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

class TestEngine implements EngineTransport {
  readonly chats = new ChatsLoopbackEngine();
  readonly files = new VersionedLoopbackEngine();
  onEvent() {
    return () => undefined;
  }
  close() {}
  async sendRequest(request: Parameters<EngineTransport["sendRequest"]>[0]) {
    if (request.method.startsWith("chats.")) return await this.chats.sendRequest(request);
    return await this.files.sendRequest(request);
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
      return testReplicas((id) => open.get(id), { reconcile: () => queueMicrotask(pass) });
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

async function relay(resolve: ResolveAccountSession = resolveAccountSession) {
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
  const activity = new DiscussionActivityHub();
  const h = testHandler(storage, {
    resolveAccountSession: resolve,
    resolvePhoneCapableAccountSession: resolve,
    serverCopies: () => run.copies,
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
  await chats.startChannelThread({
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
  return { onPage, onSecret };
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
function logWriter(storage: SyncRelayStorage, activity: DiscussionActivityHub) {
  const workspaceId = "trip";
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

function changes(since: string, hold: number): Request {
  const query = new URLSearchParams({ since, hold: String(hold) });
  return new Request(`http://relay.test/sync/trip/ops/changes?${query}`, {
    headers: signedIn("ana"),
  });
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

describe("a slow request's time to arrive", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A server on a fake clock, for requests whose arguments arrive only when the test says so. */
  async function slowServer(owners: readonly string[] = ["ana"]) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Vitest's clock leaves AbortSignal.timeout on real time.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const late = new AbortController();
      setTimeout(() => late.abort(new DOMException("late", "TimeoutError")), ms);
      return late.signal;
    });
    const storage = await testStorage();
    for (const owner of owners) {
      const workspaceId = `home-${owner}`;
      storage.workspaces.claim({ workspaceId, ownerUserId: owner, createdAtMs: 1 });
      storage.claimWorkspaceIdentity({
        workspaceId,
        replicationEpoch: "epoch",
        streamIdentity: `stream-${owner}`,
      });
    }
    const resolve = vi.fn(resolveAccountSession);
    const save = vi.fn(async () => ({ ok: true }));
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolve,
      serverCopies: () => ({ withServerCopy: save, hold() {}, endHold() {} }) as never,
    });
    /** Sends a request, and returns once the server waits for the rest of its arguments. */
    const start = async (operation: string, owner = "ana") => {
      const bytesBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString("base64");
      const args = JSON.stringify(
        operation === "captureInboxPhoto"
          ? { requestId: "request-1", photo: { bytesBase64 } }
          : { requestId: "request-1", path: "photo.jpg", bytesBase64 },
      );
      const gone = new AbortController();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      let waits!: () => void;
      const waiting = new Promise<void>((done) => (waits = done));
      const request = new Request(`http://relay.test/sync/home-${owner}/ops/${operation}`, {
        method: "POST",
        headers: { ...signedIn(owner), "content-type": "application/json" },
        signal: gone.signal,
        duplex: "half",
        body: new ReadableStream<Uint8Array>(
          {
            start(controller) {
              body = controller;
              controller.enqueue(new TextEncoder().encode(args.slice(0, 20)));
            },
            pull: () => waits(),
          },
          { highWaterMark: 0 },
        ),
      } as RequestInit & { duplex: "half" });
      const answered = vi.fn();
      const answer = h(request);
      void answer.then(answered, answered);
      await Promise.race([waiting, answer]);
      return {
        answer,
        answered,
        leave: () => gone.abort(),
        arrive() {
          body.enqueue(new TextEncoder().encode(args.slice(20)));
          body.close();
        },
      };
    };
    return { storage, resolve, save, start };
  }

  it.each([
    ["uploadFile", 120_000],
    ["captureInboxPhoto", 120_000],
    ["saveSketch", 30_000],
    ["drawCanvas", 30_000],
    ["createPage", 10_000],
  ])("asks for %s again, and never refuses it for good, after %i ms", async (operation, limit) => {
    const { save, start } = await slowServer();
    const request = await start(operation);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(request.answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const late = await request.answer;
    expect(late.status).toBe(503);
    expect(await json(late)).toMatchObject({ ok: false, code: "server_busy" });
    expect(save).not.toHaveBeenCalled();
  });

  it("frees all 8 photo places, 2 for each account, after a timeout, a disconnect and a success", async () => {
    const owners = ["ana", "ben", "cam", "dee"];
    const { start } = await slowServer([...owners, "eve"]);
    const fill = async () => {
      const photos = [];
      for (const owner of [...owners, ...owners])
        photos.push(await start("captureInboxPhoto", owner));
      for (const [owner, reason] of [
        ["ana", "This account is sending 2 photos"],
        ["eve", "Your server is taking in 8 photos"],
      ] as const) {
        const refused = await (await start("captureInboxPhoto", owner)).answer;
        expect(refused.status).toBe(503);
        expect((await json(refused)).error).toContain(reason);
      }
      return photos;
    };
    for (const end of ["timeout", "disconnect", "success"] as const) {
      const photos = await fill();
      if (end === "timeout") await vi.advanceTimersByTimeAsync(120_000);
      for (const photo of photos) {
        if (end === "disconnect") photo.leave();
        if (end === "success") photo.arrive();
      }
      const ended = await Promise.allSettled(photos.map((photo) => photo.answer));
      if (end !== "disconnect")
        expect(
          ended.map((each) => each.status === "fulfilled" && each.value.status),
          end,
        ).toEqual(photos.map(() => (end === "timeout" ? 503 : 200)));
    }
    await fill();
  });

  it.each(["uploadFile", "captureInboxPhoto"])(
    "checks the sign-in and the owner again once %s has arrived",
    async (operation) => {
      const { storage, resolve, save, start } = await slowServer();
      const signedOut = await start(operation);
      resolve.mockRejectedValue(new UnauthorizedError());
      signedOut.arrive();
      expect((await signedOut.answer).status).toBe(401);
      resolve.mockImplementation(resolveAccountSession);

      const lost = await start(operation);
      vi.spyOn(storage, "phoneRole").mockReturnValue(null);
      lost.arrive();
      expect((await lost.answer).status).toBe(404);
      expect(save).not.toHaveBeenCalled();
    },
  );
});

it("tells the phone which chats on a shared file only the owner reads", async () => {
  const { engine, h, storage } = await relay();
  const { onPage } = await seedTrip(engine);
  const asked = vi.spyOn(storage, "ownerOnlyThreads");
  for (const [answered, ownerOnly] of [
    [[onPage.id], true],
    [[], undefined],
  ] as const) {
    asked.mockReturnValue([...answered]);
    const read = await answer(
      await h(op("trip", "fileChats", { path: "docs/plan.md" })),
      "fileChats",
    );
    const threads = read.threads as { id: string; ownerOnly?: boolean }[];
    expect(threads.map((thread) => [thread.id, thread.ownerOnly])).toEqual([
      [onPage.id, ownerOnly],
    ]);
    expect(asked).toHaveBeenLastCalledWith("trip", "object-plan");
  }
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

    // Asked for by ID, it reads as a missing thread does, beside the Group's whole count.
    const [group] = (await answer(await h(op("trip", "groupsFull")), "groupsFull"))
      .groups as Array<{ id: string }>;
    await new ChatsLiveAdapter(engine, "trip", { workspaceId: "trip" }).startChannelThread({
      workspaceId: "trip",
      channelId: group!.id,
      threadId: "thread-food",
      messageId: "message-food",
      author: { kind: "human", displayName: "Ana" },
      authorActorKey: null,
      body: "Where do we eat?",
    });
    const threads = ["thread-food", onSecret.id, "thread-nowhere"];
    const named = await answer(await h(op("trip", "groupsFull", { threads })), "groupsFull");
    expect(named).toMatchObject({
      ok: true,
      groups: [{ id: group!.id, threadCount: 2, threads: [{ id: "thread-food" }] }],
    });

    const shown = await answer(await h(op("trip", "show", { target: "th_stay", peek: true })));
    expect(shown.messages).toMatchObject([
      { attachments: [{ objectId: "object-plan", pathHint: "docs/plan.md" }] },
    ]);
    const stream = await answer(await h(op("trip", "chat", { group: "planning" })), "chatStream");
    expect(JSON.stringify(stream)).not.toContain("object-env");
  });
});

describe("a phone that holds a thread", () => {
  it("gets only the blocks that changed, whole ones for tags it made up, and nothing of a thread it can't read", async () => {
    const { engine, h, storage, copies } = await relay();
    const { onSecret } = await seedTrip(engine);
    const chats = new ChatsLiveAdapter(engine, "trip", { workspaceId: "trip" });
    const threadId = "thread-stay";
    const author = { kind: "human" as const, displayName: "Ana" };
    const say = (n: number) =>
      chats.sendMessage({
        workspaceId: "trip",
        threadId,
        messageId: `message-${n}`,
        author,
        authorActorKey: null,
        body: `Hotel ${n}`,
      });
    for (let n = 1; n < 40; n++) await say(n);
    const read = async (known?: unknown, thread = threadId) =>
      await h(op("trip", "chat", { threadId: thread, ...(known === undefined ? {} : { known }) }));
    const whole = async () =>
      PHONE_READS.chatThread.parse(await answer(await read(), "chatThread"));
    const changed = async (known: string[]) =>
      PHONE_READS.chatThreadChanges.parse(await answer(await read(known), "chatThreadChanges"));

    const first = await whole();
    if (!first.ok || !first.blocks) throw new Error("No tags");
    const { size, tags } = first.blocks;
    expect([size, tags.length]).toEqual([32, 2]);
    expect(await changed(tags)).toMatchObject({ total: 40, changed: [0, 1] });

    await say(40);
    const now = await whole();
    if (!now.ok || !now.blocks) throw new Error("No tags");
    const tail = { tag: now.blocks.tags[1], messages: now.messages.slice(size) };
    expect((await changed(tags)).changed).toEqual([0, tail]);
    // A tag names the block that has it, wherever the phone lists it, and one nothing has names none.
    const madeUp = "A".repeat(22);
    expect((await changed([madeUp, tags[0]!])).changed).toEqual([1, tail]);
    expect((await changed([madeUp])).changed).toEqual([
      { tag: tags[0], messages: now.messages.slice(0, size) },
      tail,
    ]);

    // A reaction on an old message changes its block, though the thread has the same messages.
    await chats.setReaction({
      workspaceId: "trip",
      threadId,
      messageId: "message-3",
      emoji: "👍",
      author: { authorId: "ana", kind: "human", displayName: "Ana" },
      state: "added",
    });
    expect((await changed(now.blocks.tags)).changed).toEqual([
      { tag: expect.any(String), messages: expect.any(Array) },
      1,
    ]);

    const hidden = await (await read(undefined, onSecret.id)).text();
    expect(JSON.parse(hidden)).toMatchObject({ result: { refusal: "missing" } });
    expect(await (await read(tags, onSecret.id)).text()).toBe(hidden);
    for (const known of [[], ["short"], Array(513).fill(madeUp), "all"])
      expect((await read(known)).status).toBe(400);
    expect((await h(op("trip", "chat", { group: "planning", known: tags }))).status).toBe(400);

    const as = (phone: boolean) =>
      runAccountOperation(
        { storage, copies },
        {
          owner: "ana",
          workspaceId: "trip",
          operation: "chat",
          args: { threadId, known: tags },
          visitor: {
            reason: "account",
            userId: "ana",
            caller: "session",
            signal: new AbortController().signal,
            phone,
          },
          authorize: async () => undefined,
        },
      );
    await expect(as(true)).resolves.toMatchObject({ result: { total: 41 } });
    await expect(as(false)).rejects.toMatchObject({ code: "bad_request" });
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
      ["POST", "/sync/trip/ops/collectionRecordsById"],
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
    const { storage, activity, h } = await relay(async (request) => {
      checks += 1;
      return await resolveAccountSession(request);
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
    const held = h(changes(`0.${start}.0`, 30_000));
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

  it("gives a phone that holds it only the blocks that changed, and nothing of a hidden file", async () => {
    const { h, file, engine, setHoldsWork, storage, copies } = await trip();
    const name = (n: number) => `docs/${String(n).padStart(2, "0")}.md`;
    for (let n = 0; n < 60; n++) await file(`page-${n}`, name(n), name(n));
    const read = (known?: unknown) => h(op("trip", "listFiles", known ? { known } : {}));
    const whole = async () => {
      const list = PHONE_READS.listFiles.parse(await answer(await read(), "listFiles"));
      if (!list.ok || !list.blocks) throw new Error("No tags");
      const { size, tags, counts } = list.blocks;
      return { list, counts, known: { size, tags } };
    };
    const changed = async (known: object) =>
      PHONE_READS.listFilesChanges.parse(await answer(await read(known), "listFilesChanges"));
    /** What a phone that holds `held` makes of `answered`. */
    const rebuilt = (
      { list, counts }: Awaited<ReturnType<typeof whole>>,
      answered: Awaited<ReturnType<typeof changed>>,
    ) =>
      answered.changed.flatMap((block) => {
        if (typeof block !== "number") return block.files;
        const start = counts.slice(0, block).reduce((sum, each) => sum + each, 0);
        return list.files.slice(start, start + counts[block]!);
      });

    const first = await whole();
    expect(first.known.tags.length).toBeGreaterThan(2);
    expect(await changed(first.known)).toEqual({
      ok: true,
      size: first.known.size,
      total: 60,
      changed: first.known.tags.map((_, index) => index),
      settled: true,
    });

    // One file more changes one block, and a hidden one none. Neither does a tag for a list that has the hidden file.
    await file("extra", "docs/30b.md", "docs/30b.md");
    const before = await (await read(first.known)).text();
    const listed = VersionedLiveAdapter.prototype.listTextFileMetadata;
    const copy = vi.spyOn(VersionedLiveAdapter.prototype, "listTextFileMetadata");
    onTestFinished(() => copy.mockRestore());
    copy.mockImplementation(async function (this: VersionedLiveAdapter, input) {
      const all = await listed.call(this, input);
      return [...all, { ...all[0]!, path: "docs/.env", objectId: "secret" }];
    });
    expect(await (await read(first.known)).text()).toBe(before);
    const more = await changed(first.known);
    expect(more.changed.filter((block) => typeof block !== "number")).toHaveLength(1);
    const second = await whole();
    expect(rebuilt(first, more)).toEqual(
      second.list.files.map(({ path, objectId }) => ({ path, objectId })),
    );
    const guess = createHash("sha256")
      .update(JSON.stringify([{ path: "docs/.env", objectId: "secret" }]))
      .digest("base64url")
      .slice(0, 22);
    const guessed = await changed({ ...second.known, tags: [guess, ...second.known.tags] });
    expect(guessed.changed).toEqual(second.known.tags.map((_, index) => index + 1));
    expect(await (await read({ size: 16, tags: [guess] })).text()).toBe(
      await (await read()).text(),
    );

    // Another file at the same path is another file, and a copy that holds work settles nothing.
    engine.files.seedTextFile({
      workspace: "trip",
      path: name(3),
      text: "text",
      objectId: "taken-over",
    });
    setHoldsWork(true);
    const taken = await changed(second.known);
    expect(taken.settled).toBeUndefined();
    expect(rebuilt(second, taken)).toContainEqual({ path: name(3), objectId: "taken-over" });

    for (const known of [
      { size: 16, tags: [] },
      { size: 16, tags: ["short"] },
      { size: 0, tags: [guess] },
      { size: 16, tags: Array(2049).fill(guess) },
      [guess],
    ])
      expect((await read(known)).status).toBe(400);
    const notPhone = (args: object) =>
      runAccountOperation(
        { storage, copies },
        {
          owner: "ana",
          workspaceId: "trip",
          operation: "listFiles",
          args,
          visitor: {
            reason: "account",
            userId: "ana",
            caller: "session",
            signal: new AbortController().signal,
            phone: false,
          },
          authorize: async () => undefined,
        },
      );
    // A list cut into more blocks than a phone may name goes whole, without tags. These paths each start a block.
    const starts = Array.from({ length: 40 }, (_, part) => {
      const files = Array.from({ length: 2000 }, (_, n) => ({
        path: `${part}/${n}`,
        objectId: "o",
      }));
      const cut = PHONE_READS.listFiles.parse(
        filesForPhone({ ok: true, files, folders: [] } as never, undefined),
      );
      if (!cut.ok || !cut.blocks) throw new Error("No tags");
      let at = 0;
      return cut.blocks.counts.flatMap((count) => ((at += count) < 2000 ? [files[at]!] : []));
    }).flat();
    const list = (length: number) =>
      ({ ok: true, files: starts.slice(0, length), folders: [] }) as never;
    expect(filesForPhone(list(2048), undefined)).toHaveProperty("blocks.tags.length", 2048);
    const over = list(2049);
    expect(filesForPhone(over, undefined)).toBe(over);

    await expect(notPhone({ known: second.known })).rejects.toMatchObject({ code: "bad_request" });
    expect((await notPhone({})).result).not.toHaveProperty("blocks");
  });
});

describe("an account's chat writes through the server's copy", () => {
  const ORIGIN = "https://relay.example.test";
  type AccessChange = "owner" | "show on phone";

  /**
   * The route over one copy of "trip", whose engine writes a receipt for each
   * keyed stage and whose step pushes the receipts' rows to the relay's log,
   * which accepts them. The account's name comes from `named`. Access can
   * change at a numbered check of the sign-in: the first is before the
   * arguments, then after them, after the name lookup, once the copy is open,
   * and once the write's lock is held.
   */
  async function writeRelay(
    options: { nowMs?: () => number; resolve?: ResolveAccountSession } = {},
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
    let heldStep: { reached(): void; open: Promise<void> } | null = null;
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
      sync: async () => undefined,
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
    const copies = await startServerCopies({
      storage,
      root: "unused",
      engineExecutable: "unused",
      relayOrigin: ORIGIN,
      key: new Uint8Array(32),
      namespace: "test",
      startReplicas: async (hooks) => {
        const pass = () => {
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
        };
        return testReplicas((id) => (id === "trip" && open ? copy : undefined), {
          reconcile: () => queueMicrotask(pass),
        });
      },
    });
    cleanup.push(async () => {
      lifetime.abort();
      await copies.close();
    });

    let checks = 0;
    let changeAt: { check: number; kind: AccessChange } | null = null;
    let name: () => string | null = () => "Ana";
    const change = (kind: AccessChange) => {
      if (kind === "owner")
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
      const session = await (options.resolve ?? resolveAccountSession)(request);
      checks += 1;
      if (changeAt !== null && checks === changeAt.check) change(changeAt.kind);
      return session;
    };
    const h = testHandler(storage, {
      resolveAccountSession: resolve,
      resolvePhoneCapableAccountSession: resolve,
      serverCopies: () => copies,
      accountOperationRateLimiter: new TokenBucketLimiter(10_000, 1, 16),
      lookupUserDisplayName: () => name(),
      relayPublicOrigin: ORIGIN,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
    return {
      storage,
      engine,
      h,
      seeded,
      change,
      write: (operation: string, args: unknown) => h(op("trip", operation, args)),
      rows: () =>
        Number(
          context.db.prepare("SELECT count(*) AS n FROM sync_relay_account_operations").get()?.n,
        ),
      changeAt: (check: number, kind: AccessChange) => {
        changeAt = { check, kind };
      },
      named: (next: () => string | null) => {
        name = next;
      },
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

  it("tags a thread without an answer it withholds, and gives it to the same tags once it publishes", async () => {
    const f = await writeRelay();
    const read = async (known?: string[]) =>
      await answer(await f.h(op("trip", "chat", { threadId: "thread-stay", known })));
    const before = PHONE_READS.chatThread.parse(await read());
    if (!before.ok || !before.blocks) throw new Error("No tags");
    const { tags } = before.blocks;

    const step = f.holdStep();
    const reply = {
      operationId: "op-answer",
      threadId: "thread-stay",
      body: "Alfama",
      resolves: { messageId: "message-poll", chosenOption: "Alfama" },
    };
    const writing = f.write("reply", reply);
    await step.reached;
    // The copy already has the answer.
    expect(f.engine.writes.at(-1)).toMatchObject({ params: { chosenOption: "Alfama" } });
    const withheld = PHONE_READS.chatThread.parse(await read());
    expect(withheld).toMatchObject({ messages: before.messages, blocks: { tags } });
    expect(await read(tags)).toMatchObject({ total: before.messages.length, changed: [0] });

    step.release();
    const saved = await answer(await writing);
    expect(saved).toMatchObject({ state: "saved" });
    const now = PHONE_READS.chatThreadChanges.parse(await read(tags));
    expect(now.total).toBe(before.messages.length + 1);
    expect(now.changed).toMatchObject([{ tag: expect.not.stringMatching(tags[0]!) }]);
    const messages = now.changed.flatMap((block) =>
      typeof block === "number" ? [] : block.messages,
    );
    expect(messages.at(-1)).toMatchObject({ id: saved.messageId, body: "Alfama" });
    expect(messages.find(({ id }) => id === "message-poll")).toMatchObject({
      decisionState: "resolved",
      resolvedByMessageId: saved.messageId,
    });
  });

  it("shows a phone the poll's images and another session the choice and its full reply", async () => {
    const { h, engine, seeded } = await writeRelay({ resolve: resolveTestAccountSession });
    const chats = new ChatsLiveAdapter(engine.chats, "trip", { workspaceId: "trip" });
    const attachments = [
      { objectId: "object-a", pathHint: "designs/A.png" },
      { objectId: "object-b", pathHint: "designs/B.png" },
    ];
    for (const { objectId, pathHint } of attachments)
      engine.files.seedBinaryFile({
        workspace: "trip",
        objectId,
        path: pathHint,
        bytes: [137, 80, 78, 71],
      });
    const { thread, message } = await chats.startChannelThread({
      workspaceId: "trip",
      channelId: seeded.planning.channelId,
      lane: "chat",
      author: { kind: "agent", displayName: "Nova" },
      authorUserId: "ana",
      authorActorKey: null,
      body: "Which design?",
      options: ["A", "B"],
      attachments,
    });
    const phone = { authorization: "Bearer phone:ana" };
    const desktop = { authorization: "Bearer user:ana" };
    const read = async (headers: Record<string, string>) =>
      PHONE_READS.chatThread.parse(
        await answer(await h(op("trip", "chat", { threadId: thread.id }, headers))),
      );
    const pictures = message.attachments.map(({ attachmentId, objectId, pathHint }) => ({
      attachmentId,
      objectId,
      pathHint,
    }));
    const stream = PHONE_READS.chatStream.parse(
      await answer(await h(op("trip", "chat", { group: seeded.planning.channelId }, phone))),
    );
    expect(
      stream.ok && stream.stream.items.find((item) => item.message.id === message.id)?.message,
    ).toMatchObject({ threadId: thread.id, attachments: pictures });
    expect(await read(phone)).toMatchObject({
      messages: [
        { id: message.id, decisionState: "open", options: ["A", "B"], attachments: pictures },
      ],
    });

    const reply = {
      operationId: "op-design",
      threadId: thread.id,
      body: "A\n\nKeep the newer photos",
      resolves: { messageId: message.id, chosenOption: "A" },
    };
    const saved = await answer(await h(op("trip", "reply", reply, phone)));
    expect(saved).toMatchObject({ ok: true, state: "saved", messageId: expect.any(String) });
    expect(await read(desktop)).toMatchObject({
      messages: [
        {
          id: message.id,
          decisionState: "resolved",
          attachments: pictures,
          chosenOption: "A",
          resolvedByMessageId: saved.messageId,
        },
        { id: saved.messageId, authorKind: "human", body: reply.body },
      ],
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
      [label: string, run: (f: WriteRelay) => Promise<Response>, rows: number, writes: number]
    > = [
      [
        "after the arguments arrive",
        async (f) => {
          f.changeAt(2, "owner");
          return await f.write("reply", write);
        },
        0,
        0,
      ],
      [
        "while publication waits for the copy's step",
        async (f) => {
          const held = f.holdStep();
          const writing = f.write("reply", write);
          await held.reached;
          f.change("owner");
          held.release();
          return await writing;
        },
        1,
        1,
      ],
      [
        "while a retry's replay reads its thread",
        async (f) => {
          f.engine.failing.set(CHATS_METHOD.messageSend, new Error("the engine went away"));
          expect(await f.earlier({ operation: "reply", args: write })).toMatchObject({
            ok: true,
            state: "pending",
          });
          f.engine.failing.clear();
          const held = f.engine.hold(CHATS_METHOD.threadGet);
          const writing = f.write("reply", write);
          await held.reached;
          f.change("owner");
          held.release();
          return await writing;
        },
        1,
        0,
      ],
    ];
    for (const [label, run, rows, writes] of points) {
      const f = await writeRelay();
      const response = await run(f);
      expect(await denialBytes(response), label).toBe(missing);
      expect(f.rows(), label).toBe(rows);
      expect(f.engine.writes, label).toHaveLength(writes);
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
