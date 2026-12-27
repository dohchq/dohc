import { afterEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type AccountSessions,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import {
  createAccountFeedWaits,
  currentAccountFeedCursor,
  readAccountFeed,
  type AccountFeedChanges,
} from "./accountFeed";
import { DiscussionActivityCapacityError, DiscussionActivityHub } from "./discussionActivity";
import { notifyAcceptedLiveUpdate } from "./relayWriteChanges";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  closeTestStorages,
  logOp,
  moment,
  resetOpSeq,
  sha256,
  testHandler,
  testStorage,
  type LogOp,
} from "./testing";

// The clock moves only where a test moves it, so an answer awaited without moving it came at once.
afterEach(async () => {
  vi.useRealTimers();
  await closeTestStorages();
});

const START = 50_000_000;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Answer = { cursor: string; changed?: AccountFeedChanges; replace?: true };

/** A relay with the page a.md in "trip", its owner's phone, and a count of the phone's sign-in checks. */
async function relay(options: { activity?: DiscussionActivityHub; checkMs?: number } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
  resetOpSeq();
  const storage = await testStorage();
  const context = storage as StorageContext;
  storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 });
  const identity = { replicationEpoch: "epoch-1", streamIdentity: "stream-1" };
  storage.claimWorkspaceIdentity({ workspaceId: "trip", ...identity });
  for (const content of ["one", "two"])
    storage.putBlob({
      workspaceId: "trip",
      sha256: sha256(content),
      content: Buffer.from(content),
      createdAtMs: 1,
    });
  let checks = 0;
  const revoked = new Set<string>();
  const resolve: ResolveAccountSession = async (incoming) => {
    checks += 1;
    if (options.checkMs) await sleep(options.checkMs);
    const session = /^Bearer (.+)$/u.exec(incoming.headers.get("authorization") ?? "")?.[1];
    if (!session || revoked.has(session)) throw new UnauthorizedError();
    return {
      userId: "ana",
      sessionId: session,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind: session === "phone" ? "phone" : "desktop",
    } satisfies AccountSession;
  };
  const accountSessions: AccountSessions = {
    list: async () => [],
    revoke: async ({ sessionId }) => {
      revoked.add(sessionId);
      return Number.MAX_SAFE_INTEGER;
    },
    phoneSessionIsCurrent: async ({ sessionId }) => !revoked.has(sessionId),
    read: async () => new Map(),
  };
  const h = testHandler(storage, {
    resolveAccountSession: resolve,
    resolvePhoneCapableAccountSession: resolve,
    accountSessions,
    discussionActivity: options.activity ?? new DiscussionActivityHub(),
    accountOperationRateLimiter: new TokenBucketLimiter(10_000, 1, 16),
  });
  const send = (session: string, path: string, init: RequestInit = {}) =>
    h(
      new Request(`http://relay.test${path}`, {
        ...init,
        headers: { authorization: `Bearer ${session}` },
      }),
    );
  /** Saves these to the log through the relay's own route, which wakes the feed. */
  const log = (...ops: LogOp[]) => appendLog(h, "ana", "trip", ops, identity);
  await log(moment("a.md", "one", { objectId: "page-a" }));
  let deliveries = 0;
  return {
    storage,
    log,
    checks: () => checks,
    cursor: () => currentAccountFeedCursor(storage, "trip"),
    ask: (since: string, hold = 25_000, signal?: AbortSignal) =>
      send("phone", `/sync/trip/ops/changes?since=${since}&hold=${hold}`, {
        ...(signal ? { signal } : {}),
      }),
    signOut: () => send("computer", "/sync/account/sessions/phone/revoke", { method: "POST" }),
    /** The journal accepts live edits to a.md, one unless `count` says more, received `ageMs` ago. */
    edit(ageMs = 0, count = 1) {
      context.tx(() => {
        const insert = context.db
          .prepare(`INSERT INTO sync_relay_live_update_journal (delivery_id,update_digest,workspace_id,main_version_id,object_id,
            lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,principal_kind,principal_id,
            accepting_host_epoch,received_at_ms,update_bytes,relay_database_namespace,accepted_event_count,
            accepted_evidence_digest,accepted_metadata_bytes)
            VALUES (?,?,'trip','main','page-a',?,'a.md','["a.md"]',0,'owner','ana',1,?,?,'namespace',1,?,1)`);
        for (let added = 0; added < count; added += 1)
          insert.run(
            `delivery-${++deliveries}`,
            "a".repeat(64),
            "b".repeat(64),
            Date.now() - ageMs,
            new Uint8Array([1]),
            "c".repeat(64),
          );
      });
      notifyAcceptedLiveUpdate(storage, "trip");
    },
  };
}

async function read(response: Response | Promise<Response>): Promise<Answer> {
  const answered = await response;
  expect(answered.status, await answered.clone().text()).toBe(200);
  return (await answered.json()) as Answer;
}

/** Asks for changes while nothing has changed, then an edit arrives and 300 ms of its gather pass. */
async function gathering(options?: Parameters<typeof relay>[0]) {
  const f = await relay(options);
  let answered = false;
  const since = f.cursor();
  const answer = f.ask(since).finally(() => {
    answered = true;
  });
  await pass(500);
  f.edit();
  await pass(300);
  return { ...f, since, answer, answered: () => answered };
}

it("answers steady typing about once a second, with every edit and few sign-in checks", async () => {
  // The phone is 80 ms away and asks again as soon as it is answered. A sign-in check takes 5 ms.
  const f = await relay({ checkMs: 5 });
  const stop = new AbortController();
  const answers: AccountFeedChanges[] = [];
  let since = f.cursor();
  const phone = (async () => {
    while (!stop.signal.aborted) {
      await sleep(40);
      const answer = await read(f.ask(since, 25_000, stop.signal));
      if (stop.signal.aborted) return;
      await sleep(40);
      since = answer.cursor;
      if (answer.changed) answers.push(answer.changed);
    }
  })();
  await pass(500);
  for (let count = 0; count < 20; count += 1) {
    f.edit();
    await pass(200);
  }
  await pass(3_000);
  const checks = f.checks();
  expect(since).toBe(f.cursor());
  expect.soft(answers).toEqual(Array.from({ length: 4 }, () => ({ pages: ["page-a"] })));
  expect.soft(checks).toBeLessThanOrEqual(18);
  stop.abort();
  await pass(100);
  await phone;
});

it.each([
  ["a chat", () => group(), { chats: [], pages: ["page-a"] }],
  [
    "a save",
    () => saved("b.md", "b.md", "write"),
    { files: ["page-b"], fileListUnchanged: true, pages: ["page-b", "page-a"] },
  ],
  [
    "a delete",
    () => saved("b.md", "b.md", "delete"),
    { files: ["page-b"], pages: ["page-b", "page-a"] },
  ],
  [
    "a rename",
    () => saved("b.md", "c.md", "rename"),
    { files: ["page-b"], pages: ["page-b", "page-a"] },
  ],
] as const)("answers %s at once, with the edits gathered so far", async (_name, op, changed) => {
  const f = await relay();
  await f.log(moment("b.md", "one", { objectId: "page-b" }));
  const answer = f.ask(f.cursor());
  await pass(500);
  f.edit();
  await pass(300);
  await f.log(op());
  expect(await read(answer)).toEqual({ ok: true, cursor: f.cursor(), changed });
  expect(Date.now()).toBe(START + 800);
});

/** A new Group in chat. */
function group() {
  const { opKind, payload } = chatChannelCreate("group");
  return logOp(opKind, payload);
}

/** The phone's own account read this chat, as an engine writes it. */
function readMark(threadId = "chat-1") {
  return logOp("chat.thread.read.set", {
    accountUserId: "ana",
    threadId,
    lastReadCreatedAtMs: 1,
    lastReadMessageId: "message-1",
    atMs: 1,
    lateMessageIds: [],
    ownerPrivateAccountId: "ana",
  });
}

/** A message in the chat the mark is for. */
function message() {
  const { opKind, payload } = chatMessageAppend("message-2", "chat-1", "Hello", {
    authorUserId: "ana",
  });
  return logOp(opKind, payload);
}

/** A change to page-b, as an engine writes it. */
function saved(from: string, to: string, operation: "write" | "delete" | "rename") {
  return moment(to, "two", {
    objectId: "page-b",
    operation,
    beforePath: from,
    beforeContent: "one",
    payload: { beforeObjectId: "page-b", beforePath: from },
  });
}

it("refuses a sign-in that ends while edits gather at once, and names no page", async () => {
  const f = await gathering();
  expect(f.answered()).toBe(false);
  expect((await f.signOut()).status).toBe(200);
  const refused = await f.answer;
  expect(refused.status).toBe(401);
  expect(await refused.text()).not.toContain("page-a");
  expect(Date.now()).toBe(START + 800);
});

it("checks the sign-in after the edits gather, before it reads again", async () => {
  const { storage, cursor, edit } = await relay();
  const since = cursor();
  edit();
  const reads = vi.spyOn(storage, "accountFeedJournalRows");
  const refused = expect(
    readAccountFeed(storage, createAccountFeedWaits(storage, new DiscussionActivityHub()), {
      workspaceId: "trip",
      userId: "ana",
      caller: "phone",
      since,
      holdMs: 25_000,
      signal: new AbortController().signal,
      authorize: async () => {
        throw new UnauthorizedError();
      },
    }),
  ).rejects.toThrow(UnauthorizedError);
  await pass(1_000);
  await refused;
  expect(reads).toHaveBeenCalledTimes(1);
});

it("answers replace, not the edits, after a restore while they gather", async () => {
  const f = await gathering();
  expect(
    f.storage.rotateWorkspaceIdentity({
      workspaceId: "trip",
      ownerUserId: "ana",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: Date.now(),
    }),
  ).toBe("rotated");
  await pass(700);
  expect(await read(f.answer)).toEqual({ ok: true, cursor: f.cursor(), replace: true });
});

it.each([
  ["a request that doesn't wait", 0, 0, 0],
  ["edits over a second old", 25_000, 1_001, 0],
  ["edits 400 ms old", 25_000, 400, 600],
  ["a request with 300 ms left", 300, 0, 300],
  ["edits from before the clock moved back an hour", 25_000, -3_600_000, 1_000],
])("gathers for the time left: %s", async (_name, hold, ageMs, waitedMs) => {
  const f = await relay();
  const since = f.cursor();
  f.edit(ageMs);
  let answeredAtMs: number | null = null;
  const answer = read(f.ask(since, hold)).finally(() => {
    answeredAtMs = Date.now();
  });
  if (waitedMs > 0) {
    await pass(waitedMs - 1);
    expect(answeredAtMs).toBeNull();
    await pass(1);
  }
  expect(await answer).toEqual({ ok: true, cursor: f.cursor(), changed: { pages: ["page-a"] } });
  expect(answeredAtMs).toBe(START + waitedMs);
});

it("answers edits at once when the server has no room to hold the request", async () => {
  const f = await relay({ activity: new DiscussionActivityHub({ maxTotalWaiters: 0 }) });
  const since = f.cursor();
  f.edit();
  expect(await read(f.ask(since))).toMatchObject({ changed: { pages: ["page-a"] } });
  expect(Date.now()).toBe(START);
});

it("answers edits at once when one part can't hold them all", async () => {
  const f = await relay();
  const since = f.cursor();
  f.edit(0, 1_001);
  const part = await read(f.ask(since));
  expect(part.changed).toEqual({ pages: ["page-a"] });
  expect(part.cursor).not.toBe(f.cursor());
  expect(Date.now()).toBe(START);
});

/** Asks for changes, then a chat is marked read and a second of the wait passes. */
async function marked(options?: Parameters<typeof relay>[0], hold = 25_000) {
  const f = await relay(options);
  let answered = false;
  const since = f.cursor();
  const answer = f.ask(since, hold).finally(() => {
    answered = true;
  });
  await pass(500);
  await f.log(readMark());
  await pass(1_000);
  return { ...f, since, answer, answered: () => answered };
}

it("answers a read mark, as from another device, 5 seconds after it arrives", async () => {
  const f = await marked();
  await pass(3_999);
  expect(f.answered()).toBe(false);
  await pass(1);
  expect(await read(f.answer)).toEqual({
    ok: true,
    cursor: f.cursor(),
    changed: { chats: ["chat-1"] },
  });
  expect(Date.now()).toBe(START + 5_500);
});

it("answers a message that arrives with a read mark at once", async () => {
  const f = await relay();
  const answer = f.ask(f.cursor());
  await pass(500);
  await f.log(readMark(), message());
  expect(await read(answer)).toMatchObject({ changed: { chats: ["chat-1"] } });
  expect(Date.now()).toBe(START + 500);
});

it.each([
  ["a message", () => message(), { chats: ["chat-1"] }],
  ["another read mark", () => readMark("chat-2"), { chats: ["chat-1", "chat-2"] }],
  ["a new Group", () => group(), { chats: ["chat-1"] }],
  [
    "a new page",
    () => moment("b.md", "one", { objectId: "page-b" }),
    { files: ["page-b"], pages: ["page-b"], chats: ["chat-1"] },
  ],
] as const)("answers %s at once while a read mark waits", async (_name, op, changed) => {
  const f = await marked();
  expect(f.answered()).toBe(false);
  await f.log(op());
  expect(await read(f.answer)).toEqual({ ok: true, cursor: f.cursor(), changed });
  expect(Date.now()).toBe(START + 1_500);
});

it("answers a message at once behind as many read marks as one part holds", async () => {
  const activity = new DiscussionActivityHub();
  const f = await relay({ activity });
  let answered = false;
  const answer = f.ask(f.cursor()).finally(() => {
    answered = true;
  });
  await pass(500);
  // Only the last of them wakes the feed, so it reads and holds all 1,000 at once.
  const wakes = vi.spyOn(activity, "wakeLog").mockImplementation(() => {});
  for (let batch = 0; batch < 4; batch += 1) {
    if (batch === 3) wakes.mockRestore();
    await f.log(...Array.from({ length: 250 }, () => readMark()));
  }
  await pass(1_000);
  expect(answered).toBe(false);
  await f.log(message());
  const first = await read(answer);
  expect(first).toMatchObject({ changed: { chats: ["chat-1"] } });
  expect(first.cursor).not.toBe(f.cursor());
  expect(await read(f.ask(first.cursor))).toEqual({
    ok: true,
    cursor: f.cursor(),
    changed: { chats: ["chat-1"] },
  });
  expect(Date.now()).toBe(START + 1_500);
});

it("answers a live edit at once while a read mark waits", async () => {
  const f = await marked();
  expect(f.answered()).toBe(false);
  f.edit();
  expect(await read(f.answer)).toEqual({
    ok: true,
    cursor: f.cursor(),
    changed: { pages: ["page-a"], chats: ["chat-1"] },
  });
  expect(Date.now()).toBe(START + 1_500);
});

it("keeps a read mark waiting through a wake that brought nothing", async () => {
  const activity = new DiscussionActivityHub();
  const f = await marked({ activity });
  activity.wakeLog("trip");
  await pass(1_000);
  activity.wakeLog("trip");
  await pass(2_999);
  expect(f.answered()).toBe(false);
  await pass(1);
  expect(await read(f.answer)).toMatchObject({ changed: { chats: ["chat-1"] } });
});

it("refuses a sign-in that ends while a read mark waits, and names no chat", async () => {
  const f = await marked();
  expect(f.answered()).toBe(false);
  expect((await f.signOut()).status).toBe(200);
  const refused = await f.answer;
  expect(refused.status).toBe(401);
  expect(await refused.text()).not.toContain("chat-1");
  expect(Date.now()).toBe(START + 1_500);
});

it("answers replace, not the read mark, after a restore while it waits", async () => {
  const f = await marked();
  expect(f.answered()).toBe(false);
  expect(
    f.storage.rotateWorkspaceIdentity({
      workspaceId: "trip",
      ownerUserId: "ana",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: Date.now(),
    }),
  ).toBe("rotated");
  await pass(4_000);
  expect(await read(f.answer)).toEqual({ ok: true, cursor: f.cursor(), replace: true });
});

it("answers a read mark at once when the request that waited with it was dropped", async () => {
  const f = await relay();
  const since = f.cursor();
  const dropped = new AbortController();
  const first = f.ask(since, 25_000, dropped.signal);
  await pass(500);
  await f.log(readMark());
  await pass(4_000);
  dropped.abort();
  await Promise.allSettled([first]);
  expect(await read(f.ask(since))).toEqual({
    ok: true,
    cursor: f.cursor(),
    changed: { chats: ["chat-1"] },
  });
  expect(Date.now()).toBe(START + 4_500);
});

it("answers a read mark by the request's deadline", async () => {
  const f = await marked({}, 2_000);
  await pass(499);
  expect(f.answered()).toBe(false);
  await pass(1);
  expect(await read(f.answer)).toMatchObject({ changed: { chats: ["chat-1"] } });
  expect(Date.now()).toBe(START + 2_000);
});

it("answers a read mark at once when the server has no room left to hold the request", async () => {
  const activity = new DiscussionActivityHub();
  const f = await relay({ activity });
  const answer = f.ask(f.cursor());
  await pass(500);
  vi.spyOn(activity, "wait").mockImplementation(() => {
    throw new DiscussionActivityCapacityError();
  });
  await f.log(readMark());
  expect(await read(answer)).toMatchObject({ changed: { chats: ["chat-1"] } });
  expect(Date.now()).toBe(START + 500);
});
