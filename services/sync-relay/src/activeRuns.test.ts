import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { AGENT_RUN_LEASE_MS, PhoneWakeChanges } from "@dohc/workspace-contracts/chat-wakes";
import type { RelayNoticePage } from "@dohc/workspace-contracts/relay";
import { DiscussionActivityHub } from "./discussionActivity";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, denialBytes, testHandler, testStorage } from "./testing";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 50_000_000 });
});
afterEach(async () => {
  vi.useRealTimers();
  await closeTestStorages();
});

// Lets answers settle without moving the clock, as vi.waitFor would.
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function relay() {
  const storage = await testStorage();
  for (const [workspaceId, ownerUserId] of [
    ["trip", "ana"],
    ["diary", "ana"],
    ["bens", "ben"],
  ] as const)
    storage.workspaces.claim({ workspaceId, ownerUserId, createdAtMs: 1 });
  const context = storage as StorageContext;
  let seq = 0;
  const thread = (workspaceId: string, threadId: string, payload: object = {}) =>
    context.tx(() => {
      context.db
        .prepare(`INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms)
          VALUES (?, 'origin-test', ?, 'chat.thread.create', ?, 1)`)
        .run(workspaceId, ++seq, JSON.stringify({ threadId, ...payload }));
    });
  thread("trip", "thread-1");
  thread("trip", "thread-2");
  thread("trip", "thread-secret", { linkedPathHint: ".env" });
  thread("diary", "thread-diary");
  const signedOut = new Set<string>();
  const resolveAccountSession: ResolveAccountSession = async (request) => {
    const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(
      request.headers.get("authorization") ?? "",
    );
    if (!match || signedOut.has(match[2]!)) throw new UnauthorizedError();
    return {
      userId: match[1]!,
      sessionId: match[2]!,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind: match[2] === "phone" ? "phone" : match[2] === "browser" ? "browser" : "desktop",
    } satisfies AccountSession;
  };
  const hub = new DiscussionActivityHub();
  const h = testHandler(storage, {
    resolveAccountSession,
    resolvePhoneCapableAccountSession: resolveAccountSession,
    resolveActor: async (request: Request, workspaceId: string) => ({
      userId: (await resolveAccountSession(request)).userId,
      workspaceId,
    }),
    discussionActivity: hub,
    nowMs: () => Date.now(),
    accountOperationRateLimiter: new TokenBucketLimiter(10_000, 1, 16),
  });
  const call = (method: string, path: string, body?: unknown, as = "ana:mac") =>
    h(
      new Request(`http://relay.test${path}`, {
        method,
        headers: { authorization: `Bearer session:${as}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const declare = async (
    installId: string,
    agents: Record<string, string>,
    workspaceId = "trip",
  ) => {
    const response = await call("PUT", `/sync/workspaces/${workspaceId}/runners`, {
      installId,
      computerLabel: installId,
      runners: Object.entries(agents).map(([agentId, displayName]) => ({
        agentId,
        displayName,
        enabled: true,
      })),
    });
    expect(response.status).toBe(200);
  };
  await declare("mac", { nova: "Nova", atlas: "Atlas" });
  await declare("laptop", { nova: "Nova on the go" });
  await declare("mac", { nova: "Nova" }, "diary");
  const run = (overrides: Record<string, unknown> = {}) => ({
    installId: "mac",
    agentId: "nova",
    runId: "run-1",
    threadId: "thread-1",
    messageId: "message-1",
    startedAtMs: 100,
    ...overrides,
  });
  const report = async (overrides: Record<string, unknown> = {}, workspaceId = "trip") => {
    const response = await call("PUT", `/sync/workspaces/${workspaceId}/runs`, run(overrides));
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const read = async (query = "runs=", workspaceId = "trip") => {
    const response = await call(
      "GET",
      `/sync/${workspaceId}/ops/wakeChanges?${query}`,
      undefined,
      "ana:phone",
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return PhoneWakeChanges.parse(await response.json());
  };
  /** The run IDs one read answers. */
  const running = async (workspaceId = "trip") =>
    (await read("runs=", workspaceId)).runs!.active.map((each) => each.runId);
  /** Holds a read of what follows `digest`, and waits until it parks. */
  const hold = async (digest: string) => {
    let done = false;
    const answer = read(`runs=${digest}&hold=25000`).finally(() => (done = true));
    while (hub.stats().waiters === 0) await turn();
    return { answer, done: () => done };
  };
  const finish = async (runId: string, runResult?: unknown) => {
    const response = await call("POST", "/sync/notices", {
      noticeId: `agent-run:trip:${runId}`,
      recipientUserId: "ana",
      workspaceId: "trip",
      kind: "agent-run",
      title: "Nova replied",
      body: "Done",
      target: { thread: "thread-1", run: runId },
      originInstallId: "mac",
      ...(runResult === undefined ? {} : { runResult }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const results = async () => {
    const response = await call("GET", "/sync/notices?scope=phone", undefined, "ana:phone");
    const page = (await response.json()) as RelayNoticePage;
    return Object.fromEntries(
      page.notices.map((notice) => [notice.target?.run ?? notice.noticeId, notice.runResult]),
    );
  };
  return {
    storage,
    hub,
    thread,
    call,
    declare,
    run,
    report,
    read,
    running,
    hold,
    finish,
    results,
    signOut: (session: string) => signedOut.add(session),
  };
}

it("answers a run while its reports hold, and a waiting read when it starts, lapses, and resumes", async () => {
  const { storage, call, report, read, hold, hub } = await relay();
  const none = await read();
  expect(none).toEqual({
    ok: true,
    cursor: "0",
    threads: [],
    runs: { digest: none.runs!.digest, active: [] },
  });

  const starting = await hold(none.runs!.digest);
  await report();
  const { runs } = await starting.answer;
  expect(runs!.active).toEqual([
    {
      runId: "run-1",
      threadId: "thread-1",
      messageId: "message-1",
      agentId: "nova",
      agentName: "Nova",
      leaseMs: AGENT_RUN_LEASE_MS,
    },
  ]);

  // Renewed runs answer nothing new; one that stops being renewed is gone when its lease ends, not before.
  const lists = vi.spyOn(storage, "listWaitingChatWakes");
  const computer = call("GET", "/sync/wakes?installId=mac&since=0&wait=25000");
  while (hub.stats().waiters === 0) await turn();
  const listed = lists.mock.calls.length;
  await report();
  await turn();
  expect(lists, "a run wakes no computer").toHaveBeenCalledTimes(listed);
  vi.advanceTimersByTime(25_000);
  expect((await computer).status).toBe(200);
  await report();

  const renewed = await hold(runs!.digest);
  vi.advanceTimersByTime(10_000);
  await report();
  await turn();
  expect([renewed.done(), hub.stats().waiters]).toEqual([false, 1]);
  vi.advanceTimersByTime(15_000);
  expect((await renewed.answer).runs!.active, "its hold ended first").toMatchObject([
    { leaseMs: 15_000 },
  ]);
  const lapsing = await hold(runs!.digest);
  vi.advanceTimersByTime(14_999);
  await turn();
  expect(lapsing.done()).toBe(false);
  vi.advanceTimersByTime(1);
  expect((await lapsing.answer).runs).toEqual(none.runs);

  // The laptop woke: the same run goes on.
  await report();
  expect((await read()).runs!.digest).toBe(runs!.digest);
});

it("ends a run with its Notice for good, and never lets an earlier run replace a later one", async () => {
  const { report, read, running, finish, hold } = await relay();
  await report();
  const ending = await hold((await read()).runs!.digest);
  await finish("run-1");
  expect((await ending.answer).runs!.active).toEqual([]);
  await report();
  expect(await running(), "a late report").toEqual([]);
  vi.advanceTimersByTime(AGENT_RUN_LEASE_MS * 10);
  await report();
  expect(await running(), "a much later one").toEqual([]);

  // run-2 ended quietly, with no Notice, and its computer went on to run-3.
  await report({ runId: "run-2", startedAtMs: 200 });
  await report({ runId: "run-3", startedAtMs: 300, threadId: "thread-2" });
  await report({ runId: "run-2", startedAtMs: 200 });
  expect(await running()).toEqual(["run-3"]);
  // Another computer with the same agent has its own place and its own name for it.
  await report({ runId: "run-4", installId: "laptop", startedAtMs: 1 });
  expect((await read()).runs!.active.map((run) => [run.runId, run.agentName])).toEqual([
    ["run-3", "Nova"],
    ["run-4", "Nova on the go"],
  ]);
});

it("answers a run only to its account's phone, for a declared agent in a thread that phone shows", async () => {
  const { storage, call, run, report, read, running, signOut } = await relay();
  const missing = await denialBytes(await call("PUT", "/sync/workspaces/nowhere/runs", run()));
  for (const [path, as] of [
    ["/sync/workspaces/trip/runs", "ben:mac"],
    ["/sync/workspaces/bens/runs", "ana:mac"],
  ] as const)
    expect(await denialBytes(await call("PUT", path, run(), as))).toBe(missing);
  expect((await call("GET", "/sync/workspaces/trip/runs")).status).toBe(405);
  for (const body of [
    run({ agentName: "Nova" }),
    run({ agentId: "p-nova" }),
    run({ startedAtMs: "1" }),
    run({ startedAtMs: -1 }),
    run({ threadId: "" }),
    run({ messageId: undefined }),
  ])
    expect((await call("PUT", "/sync/workspaces/trip/runs", body)).status).toBe(400);
  // Its own browser runs no agent, and only its phone reads them; a computer still reads wakes.
  expect(
    await denialBytes(await call("PUT", "/sync/workspaces/trip/runs", run(), "ana:browser")),
  ).toBe(missing);
  const asPhone = (query: string) =>
    call("GET", `/sync/trip/ops/wakeChanges${query}`, undefined, "ana:phone");
  expect((await asPhone("?runs=x")).status).toBe(400);
  expect((await asPhone("")).status).toBe(400);
  for (const as of ["ana:mac", "ana:browser"]) {
    const other = (query: string) =>
      call("GET", `/sync/trip/ops/wakeChanges?${query}`, undefined, as);
    expect((await other("since=0&runs=")).status).toBe(404);
    expect((await other("since=0")).status).toBe(200);
  }

  const empty = (await read()).runs!;
  await report({ agentId: "ghost" });
  await report({ installId: "stranger" });
  await report({ threadId: "thread-secret" });
  expect((await read()).runs, "a hidden thread's run moves no digest").toEqual(empty);
  await report({ threadId: "thread-unknown", startedAtMs: 101, runId: "run-2" });
  expect((await read()).runs).toEqual(empty);
  await report({ startedAtMs: 102, runId: "run-3" });
  await report({ threadId: "thread-diary" }, "diary");
  expect([await running(), await running("diary")]).toEqual([["run-3"], ["run-1"]]);
  expect(await read("since=0"), "an earlier phone's answer").toEqual({
    ok: true,
    cursor: "0",
    threads: [],
  });

  expect(
    (await call("GET", "/sync/trip/ops/wakeChanges?runs=", undefined, "ben:phone")).status,
  ).toBe(404);
  storage.setShowOnPhone({ userId: "ana", workspaceId: "diary", showOnPhone: false });
  expect(
    (await call("GET", "/sync/diary/ops/wakeChanges?runs=", undefined, "ana:phone")).status,
  ).toBe(404);
  signOut("phone");
  expect(
    (await call("GET", "/sync/trip/ops/wakeChanges?runs=", undefined, "ana:phone")).status,
  ).toBe(401);
});

it("tells a waiting read when a run's thread arrives, or its computer stops declaring the agent", async () => {
  const { report, declare, read, hold, thread, running, hub } = await relay();
  const empty = (await read()).runs!;
  const waiting = await hold(empty.digest);
  // A new conversation's run can be reported before its thread syncs. A hidden one's stays unseen.
  await report({ threadId: "thread-new" });
  await report({ installId: "laptop", threadId: "thread-secret" });
  await turn();
  expect([waiting.done(), hub.stats().waiters]).toEqual([false, 1]);
  thread("trip", "thread-new");
  await report({ threadId: "thread-new" });
  const { runs } = await waiting.answer;
  expect(runs!.active).toMatchObject([{ runId: "run-1", threadId: "thread-new" }]);

  const renamed = await hold(runs!.digest);
  await declare("mac", { nova: "Nova Prime" });
  const named = (await renamed.answer).runs!;
  expect(named.active).toMatchObject([{ agentName: "Nova Prime" }]);
  // As when sync pauses there. Declaring the agent again brings no old run back.
  const paused = await hold(named.digest);
  await declare("mac", {});
  expect((await paused.answer).runs).toEqual(empty);
  await declare("mac", { nova: "Nova" });
  expect(await running()).toEqual([]);

  // A server clock set back gives no lease the phone would refuse.
  await report({ threadId: "thread-new" });
  vi.setSystemTime(Date.now() - 5_000);
  expect((await read()).runs!.active[0]!.leaseMs).toBe(AGENT_RUN_LEASE_MS);
});

it("keeps how a run ended with its Notice, and drops a result it doesn't know rather than the Notice", async () => {
  const { finish, results, storage } = await relay();
  await finish("run-1", { outcome: "finished", askedBy: "owner" });
  await finish("run-2", { outcome: "no-reply", askedBy: "automation" });
  await finish("run-3", { outcome: "stopped" });
  await finish("run-4", { outcome: "ascended", askedBy: "owner" });
  await finish("run-5", { outcome: "finished", askedBy: "nobody" });
  await finish("run-6");
  await finish("run-1", { outcome: "failed", askedBy: "automation" });
  expect(await results()).toEqual({
    "run-1": { outcome: "finished", askedBy: "owner" },
    "run-2": { outcome: "no-reply", askedBy: "automation" },
    "run-3": { outcome: "stopped" },
    "run-4": undefined,
    "run-5": undefined,
    "run-6": undefined,
  });
  // Only an agent-run Notice has one.
  storage.postNotice({
    noticeId: "mention-1",
    recipientUserId: "ana",
    reach: { workspaceId: "trip" },
    kind: "mention",
    title: "Ana mentioned you",
    body: "",
    target: { thread: "thread-1", run: "run-7" },
    runResult: { outcome: "finished" },
    originInstallId: "mac",
    senderUserId: "ana",
    senderLabel: "Ana",
    nowMs: Date.now(),
  });
  expect((await results())["run-7"]).toBeUndefined();
});
