import { createCanvasThreads } from "./canvasThreads";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browser, startFakeT3Code } from "../testing/fakeT3Code";
import { T3CodeError } from "./t3Code";
import { createT3CodeConnection } from "./t3CodeConnection";
import { createT3CodeSignInStore } from "./t3CodeSignInStore";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const cipher = {
  isAvailable: () => true,
  encrypt: (plain: string) => Buffer.from(`sealed:${plain}`).toString("base64"),
  decrypt: (sealed: string) =>
    Buffer.from(sealed, "base64").toString("utf8").slice("sealed:".length),
};

async function setup(options: { fetch?: typeof fetch } = {}) {
  const t3 = await startFakeT3Code();
  cleanups.push(t3.close);
  const home = await mkdtemp(join(tmpdir(), "dohc-t3-connection-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "userdata"), { recursive: true });
  await writeFile(
    join(home, "userdata", "server-runtime.json"),
    JSON.stringify({ origin: t3.origin }),
  );
  const store = createT3CodeSignInStore({ dir: home, cipher });
  t3.tools.t3_thread_send = () => ({ threadId: "t1", runId: "run-1" });
  const connection = createT3CodeConnection({
    home,
    store,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const forward = (forwardId: string) =>
    connection.forward({ threadId: "t1", message: "hello", how: "line", forwardId });
  return { t3, home, store, connection, forward };
}

const problemOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => (error instanceof T3CodeError ? error.problem : error),
  );

describe("dohc's connection to T3 Code", () => {
  it("is not allowed until the person signs in, then keeps the sign-in and forwards", async () => {
    const { t3, connection, forward } = await setup();

    expect(await connection.signedInUntil()).toBeNull();
    expect(await problemOf(forward("f1"))).toBe("not-allowed");

    await connection.signIn({ open: browser });

    expect(await connection.signedInUntil()).toBeGreaterThan(Date.now());
    await forward("f2");
    expect(t3.calls.at(-1)).toEqual({
      tool: "t3_thread_send",
      args: { threadId: "t1", message: "hello", mode: "queue", clientRequestId: "f2" },
    });
  });

  it.each([
    ["run_not_found", "run-gone"],
    ["broader than parent mode", "needs-more-access"],
  ])("keeps the shared session after T3 Code says %s", async (words, problem) => {
    const methods: (string | undefined)[] = [];
    const { t3, connection, forward } = await setup({
      fetch: (input, init) => {
        methods.push(init?.method);
        return fetch(input, init);
      },
    });
    await connection.signIn({ open: browser });
    await forward("f1");
    t3.tools.t3_thread_send = () => {
      throw new Error(words);
    };
    expect(await problemOf(forward("f2"))).toBe(problem);
    expect(methods).not.toContain("DELETE");
  });

  it("asks whether a message still goes once its session is open, and sends nothing when it doesn't", async () => {
    let requests = 0;
    const counted: typeof fetch = (input, init) => {
      requests += 1;
      return fetch(input, init);
    };
    const { t3, connection } = await setup({ fetch: counted });
    await connection.signIn({ open: browser });
    const asked: number[] = [];
    const send = (goes: boolean) =>
      connection.forward({
        threadId: "t1",
        message: "hello",
        how: "line",
        forwardId: `f-${goes}`,
        stillGoes: () => {
          asked.push(requests);
          return goes;
        },
      });

    const before = requests;
    expect(await send(false)).toBe("held");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeGreaterThan(before);
    expect(t3.calls.filter((call) => call.tool === "t3_thread_send")).toEqual([]);

    expect(await send(true)).toEqual({ runId: "run-1" });
    expect(t3.calls.filter((call) => call.tool === "t3_thread_send")).toHaveLength(1);
  });

  it("keeps the shared session when one thread is gone, and ends it when T3 Code refuses otherwise", async () => {
    const { t3, connection, forward } = await setup();
    await connection.signIn({ open: browser });
    t3.refusals.t3_thread_send = "thread_not_found";
    expect(await problemOf(forward("f1"))).toBe("thread-gone");
    t3.refusals.t3_thread_send = "runtime_mode_escalation_denied";
    expect(await problemOf(forward("f2"))).toBe("needs-more-access");
    delete t3.refusals.t3_thread_send;
    await forward("f3");
    expect(t3.ended).toBe(0);
    t3.refusals.t3_thread_send = "Busy.";
    expect(await problemOf(forward("f4"))).toBe("refused");
    await vi.waitFor(() => expect(t3.ended).toBe(1));
  });

  it("keeps the shared session when dohc itself stops a read, and ends it when T3 Code is late", async () => {
    const methods: (string | undefined)[] = [];
    const { t3, connection, forward } = await setup({
      fetch: (input, init) => {
        methods.push(init?.method);
        return fetch(input, init);
      },
    });
    await connection.signIn({ open: browser });
    await forward("f1");
    const ended = () => methods.filter((method) => method === "DELETE").length;
    const stopWith = async (reason?: Error) => {
      const stop = new AbortController();
      const asked = new Promise<void>((resolve) => {
        t3.tools.t3_thread_list = async () => {
          resolve();
          await new Promise(() => {});
        };
      });
      const read = problemOf(connection.activity({ projectId: null }, stop.signal));
      await asked;
      stop.abort(reason);
      expect(await read).toBe("not-running");
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await stopWith();
    expect(ended()).toBe(0);
    await forward("f2");
    await stopWith(new T3CodeError("not-running", "T3 Code did not answer in time."));
    expect(ended()).toBe(1);
  });

  it("opens a session anew after one failed to open for a read that was stopped meanwhile", async () => {
    let open = false;
    let asked = (_refuse: () => void) => {};
    const opening = new Promise<() => void>((resolve) => (asked = resolve));
    const { connection, forward } = await setup({
      fetch: (input, init) =>
        open
          ? fetch(input, init)
          : new Promise((_, reject) => asked(() => reject(new TypeError("fetch failed")))),
    });
    open = true;
    await connection.signIn({ open: browser });
    open = false;
    const stop = new AbortController();
    const read = problemOf(connection.activity({ projectId: null }, stop.signal));
    const refuse = await opening;
    stop.abort();
    refuse();
    expect(await read).toBe("not-running");
    open = true;
    await forward("f1");
  });

  it("drops a sign-in T3 Code no longer takes", async () => {
    const { t3, store, connection, forward } = await setup();
    await store.save({
      origin: t3.origin,
      token: "revoked",
      expiresAtMs: Date.now() + 60_000,
      access: null,
    });

    expect(await problemOf(forward("f1"))).toBe("not-allowed");

    expect(await store.load()).toBeNull();
    expect(await connection.signedInUntil()).toBeNull();
  });

  it("does not keep a sign-in the person cancelled while it waited to be saved", async () => {
    const { t3, home, store } = await setup();
    let saving!: () => void;
    const savingStarted = new Promise<void>((resolve) => (saving = resolve));
    let finishSave!: () => void;
    const held = new Promise<void>((resolve) => (finishSave = resolve));
    const saved: Array<string | null> = [];
    const connection = createT3CodeConnection({
      home,
      store: {
        ...store,
        save: async (signIn) => {
          saved.push(signIn.access);
          saving();
          await held;
          await store.save(signIn);
        },
      },
      codes: { available: () => true, make: async () => t3.issueCode() },
    });

    // One sign-in is being saved. A second, for more, gets its answer from T3
    // Code and waits behind the first.
    const first = connection.signIn({ open: browser });
    await savingStarted;
    const cancel = new AbortController();
    const answered = vi.spyOn(cancel.signal, "removeEventListener");
    const second = connection.signIn({
      open: browser,
      signal: cancel.signal,
      access: "full-access",
    });
    const refused = problemOf(second);
    // The sign-in stops listening for a cancel once T3 Code has answered it.
    await vi.waitFor(() => expect(answered).toHaveBeenCalled());
    cancel.abort();
    finishSave();
    await first;

    expect(await refused).toBe("not-allowed");
    expect(saved).toEqual([null]);
    expect((await store.load())?.access).toBeNull();
    expect(await connection.access()).toBeNull();
  });

  it("says when a private box may lie behind a thread's newest activity, and asks which threads at work wait", async () => {
    const { t3, connection } = await setup();
    await connection.signIn({ open: browser });
    const box = { itemId: "box", type: "secret_request", runId: "run", status: "waiting" };
    const other = { itemId: "tool", type: "dynamic_tool", runId: "run", status: "completed" };
    const read = async (activeRunId: string | null, items: unknown[], more: object) => {
      t3.tools.t3_thread_read = () => ({
        thread: {
          title: "Shop",
          activeRunId,
          pendingRequestCount: 0,
          archived: false,
          settled: false,
        },
        recentRuns: [],
        items,
        ...more,
      });
      return connection.thread("t1");
    };
    const older = { earlierPosition: 40 };
    expect(await read("run", [box], older)).toMatchObject({
      waitingOnPerson: true,
      waitingItemId: "box",
      privateBox: "box",
      mayHideBox: false,
    });
    const hidden = await read("run", [other], older);
    expect(hidden).toMatchObject({ waitingOnPerson: false, mayHideBox: true });
    expect(hidden.privateBox).toBeUndefined();
    // Nothing is older than what T3 Code gave, or no work goes on that could wait on a box.
    expect(await read("run", [other], {})).toMatchObject({ mayHideBox: false });
    expect(await read(null, [box], older)).toMatchObject({
      waitingOnPerson: false,
      mayHideBox: false,
    });

    t3.tools.t3_thread_list = () => ({ threads: [], nextCursor: null });
    await connection.activity({ projectId: null, open: true });
    expect(t3.calls.at(-1)!.args).toEqual({
      allProjects: true,
      settled: false,
      includeSubagents: true,
      limit: 100,
      statuses: ["preparing", "starting", "running", "waiting"],
    });
  });

  it("forgets the sign-in on request", async () => {
    const { connection, forward } = await setup();
    await connection.signIn({ open: browser });
    await forward("f1");

    await connection.forget();

    expect(await connection.signedInUntil()).toBeNull();
    expect(await problemOf(forward("f2"))).toBe("not-allowed");
  });
});

it("keeps canvas links local, rechecks membership and answers only the selected child's pending question", async () => {
  const { t3, home, connection } = await setup();
  await connection.signIn({ open: browser });
  const parent = {
    threadId: "parent",
    title: "Shop",
    projectId: "shop",
    model: "codex",
    pendingRequestCount: 0,
    status: "idle",
    activeRunId: null,
    settled: false,
    archived: false,
  };
  const child = {
    ...parent,
    threadId: "worker",
    title: "Shipping",
    parentThreadId: "parent",
    relationshipToParent: "subagent",
    status: "waiting",
    pendingRequestCount: 1,
  };
  const unrelated = { ...child, threadId: "fork", relationshipToParent: "fork" };
  t3.tools.t3_thread_list = () => ({ threads: [parent, child, unrelated], nextCursor: null });
  t3.tools.t3_thread_read = ({ threadId }) => ({
    thread: threadId === "worker" ? child : parent,
    recentRuns: [],
    items: [],
  });
  t3.tools.t3_pending_request = () => ({ requestIds: ["q"] });
  const owns = vi.fn(async () => true);
  const file = join(home, "links.json");
  const canvasExists = vi.fn(async () => true);
  const start = () =>
    createCanvasThreads({ file, connection, owns, canvasExists, open: vi.fn(), changed: vi.fn() });
  const { handlers, hasLinks } = start();
  const ctx = {
    operation: { assertCurrent: vi.fn(), signal: new AbortController().signal },
    event: null,
  };
  const scope = { workspaceId: "home", canvasId: crypto.randomUUID() };
  const bounds = { x: 2, y: 3, width: 430, height: 400 };
  const link = await handlers.linkCanvasThread(
    { ...scope, source: { kind: "existing", threadId: "parent" }, bounds },
    ctx,
  );
  expect(await start().handlers.listCanvasThreads(scope, ctx)).toEqual([link]);
  expect(link).not.toHaveProperty("threadId");
  expect(t3.calls.some((call) => call.tool === "t3_thread_send")).toBe(false);
  const target = { ...scope, linkId: link.id };
  const request = { ...target, childId: "worker", requestId: "q", answers: { delivery: "Yes" } };
  await expect(
    handlers.readCanvasThread({ ...target, canvasId: crypto.randomUUID() }, ctx),
  ).rejects.toThrow("no longer linked");
  owns.mockResolvedValueOnce(false);
  expect(await handlers.listCanvasThreads(scope, ctx)).toBeNull();
  owns.mockResolvedValueOnce(false);
  await expect(handlers.readCanvasThread(target, ctx)).rejects.toThrow("own home");
  await expect(
    handlers.answerCanvasThreadQuestion({ ...request, childId: "fork" }, ctx),
  ).rejects.toThrow("child thread");
  expect(await handlers.readCanvasThread({ ...target, childId: "worker" }, ctx)).toMatchObject({
    title: "Shipping",
    questionId: "q",
    waiting: true,
    children: [{ id: "worker" }],
  });
  const listed = t3.tools.t3_thread_list;
  t3.tools.t3_thread_list = () => ({ threads: [parent], nextCursor: 100 });
  expect(await handlers.readCanvasThread({ ...target, childId: "worker" }, ctx)).toMatchObject({
    title: "Shipping",
    questionId: "q",
    more: true,
  });
  t3.tools.t3_thread_list = listed;
  expect(await handlers.answerCanvasThreadQuestion(request, ctx)).toEqual({ status: "answered" });
  child.pendingRequestCount = 2;
  expect(await handlers.answerCanvasThreadQuestion(request, ctx)).toEqual({ status: "closed" });
  expect(t3.calls.filter((c) => c.args.action === "respond").map((c) => c.args)).toEqual([
    { action: "respond", threadId: "worker", requestId: "q", answers: { delivery: "Yes" } },
  ]);
  t3.tools.t3_thread_read = ({ view }) => ({
    thread: { ...parent, status: "running", activeRunId: "run" },
    recentRuns: [],
    items: view === "activity" ? [{ type: "secret_request", runId: "run", status: "waiting" }] : [],
  });
  expect(await handlers.readCanvasThread(target, ctx)).toMatchObject({
    waiting: true,
    questionId: null,
  });
  // Only a run that did its work counts as finished, even with others after it.
  const quiet = t3.tools.t3_thread_read;
  const at = (minute: number) => `2026-11-14T01:0${minute}:00.000Z`;
  t3.tools.t3_thread_read = ({ threadId }) => ({
    thread: threadId === "worker" ? { ...child, status: "idle", pendingRequestCount: 0 } : parent,
    recentRuns:
      threadId === "worker"
        ? [{ status: "completed", completedAt: at(5) }]
        : [
            { status: "running", completedAt: null },
            { status: "interrupted", completedAt: at(4) },
            { status: "failed", completedAt: at(3) },
            { status: "completed", completedAt: at(2) },
            { status: "completed", completedAt: at(1) },
          ],
    items: [],
  });
  const main = [Date.parse(at(2)), Date.parse(at(1))];
  expect(await handlers.readCanvasThread(target, ctx)).toMatchObject({
    finishedAtMs: { main, child: [] },
  });
  expect(await handlers.readCanvasThread({ ...target, childId: "worker" }, ctx)).toMatchObject({
    finishedAtMs: { main, child: [Date.parse(at(5))] },
  });
  t3.tools.t3_thread_read = quiet;
  // Undo moves a thread only while it is still where that move left it.
  const moved = { ...bounds, x: 90 };
  expect(await handlers.moveCanvasThread({ ...target, bounds: moved }, ctx)).toBe(true);
  const back = { ...target, bounds, from: moved };
  expect(await handlers.moveCanvasThread(back, ctx)).toBe(true);
  expect(await handlers.moveCanvasThread(back, ctx)).toBe(false);
  expect(await handlers.moveCanvasThread({ ...back, linkId: crypto.randomUUID() }, ctx)).toBe(
    false,
  );
  expect(await handlers.listCanvasThreads(scope, ctx)).toEqual([link]);
  canvasExists.mockResolvedValueOnce(false);
  expect(await hasLinks()).toBe(false);
  // Redo removes a thread only while it lies where Undo put it back.
  expect(await handlers.unlinkCanvasThread({ ...target, from: moved }, ctx)).toBeNull();
  expect(await hasLinks()).toBe(true);
  expect(await handlers.unlinkCanvasThread({ ...target, from: bounds }, ctx)).not.toBeNull();
  expect(await hasLinks()).toBe(true);
  expect(await start().hasLinks()).toBe(false);
  await expect(
    handlers.sendCanvasThread({ ...target, message: "hello", requestId: crypto.randomUUID() }, ctx),
  ).rejects.toMatchObject({
    code: "action-refused",
    message: expect.stringContaining("no longer linked"),
  });
  await handlers.linkCanvasThread(
    { ...scope, source: { kind: "undo", linkId: link.id }, bounds },
    ctx,
  );
  expect(await start().hasLinks()).toBe(true);
  // Undo leaves alone a thread someone linked again themselves, and says so by its new id.
  await handlers.unlinkCanvasThread(target, ctx);
  const again = await handlers.linkCanvasThread(
    { ...scope, source: { kind: "existing", threadId: "parent" }, bounds: moved },
    ctx,
  );
  expect(again.id).not.toBe(link.id);
  expect(
    await handlers.linkCanvasThread(
      { ...scope, source: { kind: "undo", linkId: link.id }, bounds },
      ctx,
    ),
  ).toEqual(again);
});
