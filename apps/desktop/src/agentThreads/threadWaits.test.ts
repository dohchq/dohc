import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WaitingAgentQuestions, type WaitingAgentQuestion } from "../ipc/bridgeContract";
import { agentNotices } from "../notices/agentNotices";
import { createNoticeStore } from "../notices/noticeStore";
import { sentNoticeTarget } from "../notices/noticeTarget";
import { browser, startFakeT3Code } from "../testing/fakeT3Code";
import { createCanvasThreads } from "./canvasThreads";
import { createT3CodeConnection } from "./t3CodeConnection";
import { createT3CodeSignInStore } from "./t3CodeSignInStore";
import { createThreadWaits, type RoomThreads, type RoomWaits, type WaitLink } from "./threadWaits";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const cipher = {
  isAvailable: () => true,
  encrypt: (plain: string) => Buffer.from(plain).toString("base64"),
  decrypt: (sealed: string) => Buffer.from(sealed, "base64").toString("utf8"),
};
const SECRET_TITLE = "Private title from the first message";
const bounds = { x: 0, y: 0, width: 400, height: 300 };
const at = (ms: number) => new Date(ms).toISOString();

const CARDS = {
  shown: ["card"],
  second: ["card", "card-2"],
  hidden: [],
  stale: ["card"],
};
interface Thread {
  title: string;
  parent: string | null;
  status: string;
  asks: { questions: string[]; approval: string | null };
  settled: boolean;
  // A card that asks to link something, which T3 Code doesn't count among the
  // thread's requests. A read of the thread shows only its newest items, so not
  // always the card. One the thread went on without still reads as waiting.
  card: keyof typeof CARDS | null;
  // A private box an agent opened, which goes out of sight in the same way.
  box: "shown" | "hidden" | null;
  updatedAtMs: number;
}

async function setup() {
  const t3 = await startFakeT3Code();
  cleanups.push(t3.close);
  const home = await mkdtemp(join(tmpdir(), "dohc-thread-waits-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "userdata"), { recursive: true });
  const runtimeFile = join(home, "userdata", "server-runtime.json");
  await writeFile(runtimeFile, JSON.stringify({ origin: t3.origin }));
  let closed = false;

  const threads = new Map<string, Thread>();
  let clock = 1_800_000_000_000;
  const put = (id: string, more: Partial<Thread> = {}) =>
    threads.set(id, {
      title: SECRET_TITLE,
      parent: null,
      status: "running",
      asks: { questions: [], approval: null },
      settled: false,
      card: null,
      box: null,
      ...threads.get(id),
      updatedAtMs: (clock += 1),
      ...more,
    });
  const asking = ({ asks }: Thread) => asks.questions.length + (asks.approval ? 1 : 0);
  const threadOf = (id: unknown) => {
    const thread = threads.get(String(id));
    if (!thread) throw new Error("thread_not_found");
    return thread;
  };
  const wire = (id: string, thread: Thread) => ({
    threadId: id,
    title: thread.title,
    projectId: "p",
    model: "codex",
    status: thread.status,
    parentThreadId: thread.parent,
    relationshipToParent: thread.parent && "subagent",
    pendingRequestCount: asking(thread),
    activeRunId: thread.status === "running" ? `run-${id}` : null,
    latestRunId: `run-${id}`,
    updatedAt: at(thread.updatedAtMs),
    archived: false,
    settled: thread.settled,
  });
  // Newest activity first, and fewer to a page than asked for when they are large.
  t3.tools.t3_thread_list = ({ statuses, settled, limit, cursor }) => {
    const all = [...threads]
      .filter(
        ([, thread]) =>
          (!statuses || (statuses as string[]).includes(thread.status)) &&
          (settled === undefined || thread.settled === settled),
      )
      .sort(([, a], [, b]) => b.updatedAtMs - a.updatedAtMs);
    const from = Number(cursor ?? 0);
    const to = from + Math.min(Number(limit), state.rowsToAPage);
    return {
      // Only the list says that a thread waits for input.
      threads: all.slice(from, to).map(([id, thread]) => ({
        ...wire(id, thread),
        waitingForInput:
          asking(thread) > 0 ||
          thread.box !== null ||
          (thread.card !== null && thread.card !== "stale"),
      })),
      nextCursor: to < all.length ? to : null,
    };
  };
  t3.tools.t3_thread_read = ({ threadId, view }) => {
    const thread = threadOf(threadId);
    return {
      thread: wire(String(threadId), thread),
      recentRuns: [],
      items: [
        ...(thread.card ? CARDS[thread.card] : []).map((itemId) => ({
          itemId,
          type: "link_request",
        })),
        ...(thread.box === "shown" ? [{ itemId: "box", type: "secret_request" }] : []),
        ...(thread.asks.approval
          ? [{ itemId: thread.asks.approval, type: "approval_request" }]
          : []),
      ].flatMap((item) =>
        view === "activity"
          ? [{ ...item, status: "waiting", runId: `run-${String(threadId)}` }]
          : [],
      ),
    };
  };
  t3.tools.t3_pending_request = ({ action, threadId }) => {
    const thread = threadOf(threadId);
    if (action === "list") return { requestIds: thread.asks.questions };
    thread.asks = { ...thread.asks, questions: thread.asks.questions.slice(1) };
    return {};
  };

  const connection = createT3CodeConnection({
    home,
    store: createT3CodeSignInStore({ dir: home, cipher }),
    fetch: (...input) => (closed ? Promise.reject(new TypeError("fetch failed")) : fetch(...input)),
  });
  await connection.signIn({ open: browser });

  const canvases = new Map<string, string>();
  const canvas = (title: string) => {
    const canvasId = crypto.randomUUID();
    canvases.set(canvasId, title);
    return { workspaceId: "home", canvasId };
  };
  const own = new Set(["home"]);
  const owns = async (workspaceId: string) => own.has(workspaceId);
  const state = {
    room: { waiting: [], complete: true } as RoomWaits,
    roomThreads: { following: new Map(), telling: new Set() } as RoomThreads,
    rowsToAPage: 100,
    signedOut: false,
    unreadable: new Set<string>(),
    // Holds back the next read of the saved links, after it was made.
    holdLinks: null as Promise<void> | null,
    // Holds back the next change of Notices.
    holdNotices: null as Promise<void> | null,
    aheadMs: 0,
  };
  const context = {
    operation: { assertCurrent: () => {}, signal: new AbortController().signal },
    event: null,
  };

  // dohc itself, which a restart makes again over the same files.
  const start = () => {
    const events: WaitingAgentQuestions[] = [];
    const notices = createNoticeStore({
      directory: join(home, "notices"),
      session: async () => null,
      installId: () => "install",
      onChanged: () => {},
    });
    const post = vi.spyOn(notices, "postNotice");
    const errors: unknown[] = [];
    const canvasThreads = createCanvasThreads({
      file: join(home, "links.json"),
      connection,
      owns,
      canvasExists: async ({ canvasId }) => canvases.has(canvasId),
      open: async () => {},
      changed: () => void waits.look(),
      answered: (requestId, status) => waits.answered(requestId, status),
    });
    const waits = createThreadWaits({
      t3: connection,
      links: async () => {
        const links = await canvasThreads.links();
        const hold = state.holdLinks;
        state.holdLinks = null;
        await hold;
        return links;
      },
      owns: async (workspaceId) => own.has(workspaceId) || (state.signedOut ? null : false),
      canvasTitle: async ({ canvasId }) => {
        if (state.unreadable.has(canvasId)) throw new Error("The layout is damaged.");
        return canvases.get(canvasId) ?? null;
      },
      rooms: async () => state.room,
      roomThreads: async () => {
        const hold = state.holdNotices;
        state.holdNotices = null;
        await hold;
        return state.roomThreads;
      },
      nowMs: () => Date.now() + state.aheadMs,
      notices,
      changed: (event) => void events.push(WaitingAgentQuestions.parse(event)),
      onError: (error) => void errors.push(error),
      // Each look here is asked for.
      pollMs: 3_600_000,
    });
    cleanups.push(async () => {
      waits.stop();
      // After a stop this only waits for the look under way, which may still save a notice.
      await waits.look();
      expect(errors).toEqual([]);
    });
    return {
      waits,
      notices,
      errors,
      events,
      post,
      handlers: canvasThreads.handlers,
      link: async (scope: ReturnType<typeof canvas>, threadId: string) => {
        const { id } = await canvasThreads.handlers.linkCanvasThread(
          { ...scope, source: { kind: "existing", threadId }, bounds },
          context,
        );
        return { ...scope, linkId: id };
      },
      listed: async () => (await notices.list()).notices,
      read: async () => WaitingAgentQuestions.parse(await waits.read("home")),
    };
  };
  return {
    t3,
    home,
    threads,
    put,
    ask: (id: string, ...questions: string[]) => put(id, { asks: { questions, approval: null } }),
    canvas,
    canvases,
    own,
    state,
    context,
    connection,
    start,
    // Nothing listens at its address, as when the person quits T3 Code.
    close: () => void (closed = true),
    reopen: () => void (closed = false),
  };
}
const widget = (waiting: WaitingAgentQuestion[]) => waiting.map((wait) => wait.source);

it("tells of a question on another canvas once, says nothing it asks, and opens its widget", async () => {
  const { t3, home, put, ask, canvas, start } = await setup();
  put("thread-raw-id");
  const app = start();
  const target = await app.link(canvas("Launch"), "thread-raw-id");
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
  expect(await app.listed()).toEqual([]);

  ask("thread-raw-id", "q1");
  await app.waits.look();
  await app.waits.look();

  const { waiting, complete } = await app.read();
  expect(complete).toBe(true);
  expect(waiting).toEqual([
    {
      id: expect.any(String),
      source: { from: "widget", canvasId: target.canvasId, linkId: target.linkId },
      title: SECRET_TITLE,
      requestId: "q1",
      sinceMs: expect.any(Number),
    },
  ]);
  expect(app.events.at(-1)).toMatchObject({ waiting, complete: true });
  const [notice, ...others] = await app.listed();
  expect(others).toEqual([]);
  expect(notice).toMatchObject({
    store: "local",
    noticeId: waiting[0]!.id,
    title: 'A T3 Code thread on "Launch" is waiting for your answer',
    body: "",
  });
  const workspace = { workspaceId: "home" } as never;
  expect(
    sentNoticeTarget(
      notice!,
      { kind: "workspace", workspace, path: notice!.target!.path!, mount: null },
      false,
    ),
  ).toEqual({ to: "thread-widget", canvas: target.canvasId, link: target.linkId });
  // An agent that reads this home's Notices learns nothing of the person's thread.
  expect(agentNotices([notice!], [workspace], "home")).toEqual([]);
  const saved = await readFile(join(home, "notices", "local.json"), "utf8");
  for (const kept of [SECRET_TITLE, "thread-raw-id", "q1"]) expect(saved).not.toContain(kept);
  expect(JSON.stringify(waiting)).not.toContain("thread-raw-id");
  // dohc never asks what the question says.
  expect(t3.calls.filter((call) => call.args.action === "read")).toEqual([]);
});

it("takes the Notice back when the question is answered in T3 Code, and tells of the next one", async () => {
  const { ask, canvas, start } = await setup();
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);

  ask("a");
  await app.waits.look();
  expect(await app.listed()).toEqual([]);
  expect(app.events.at(-1)).toMatchObject({ waiting: [], complete: true });

  ask("a", "q2");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  expect(app.post).toHaveBeenCalledTimes(2);
});

it("takes the Notice back when the question is answered in the widget, though T3 Code lists it a while longer", async () => {
  const { t3, ask, canvas, start, context } = await setup();
  ask("a", "q1");
  const app = start();
  const target = await app.link(canvas("Launch"), "a");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);

  const respond = t3.tools.t3_pending_request!;
  t3.tools.t3_pending_request = (args) => (args.action === "respond" ? {} : respond(args));
  expect(
    await app.handlers.answerCanvasThreadQuestion(
      { ...target, requestId: "q1", answers: { q: "Yes" } },
      context,
    ),
  ).toEqual({ status: "answered" });
  await app.waits.look();
  expect(await app.listed()).toEqual([]);
  expect((await app.read()).waiting).toEqual([]);
});

it("takes the Notice back when the thread is unlinked, its canvas is deleted, or it is settled in T3 Code", async () => {
  const { put, ask, canvas, canvases, start, context, close } = await setup();
  for (const id of ["a", "b", "c"]) ask(id, `q-${id}`);
  const app = start();
  const a = await app.link(canvas("Launch"), "a");
  const b = await app.link(canvas("Plans"), "b");
  await app.link(canvas("Money"), "c");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(3);

  put("c", { settled: true });
  await app.waits.look();
  expect(await app.listed()).toHaveLength(2);
  // These need no answer from T3 Code.
  close();
  await app.handlers.unlinkCanvasThread(a, context);
  await app.waits.look();
  expect(widget((await app.read()).waiting)).toMatchObject([{ linkId: b.linkId }]);
  canvases.delete(b.canvasId);
  await app.waits.look();
  expect(await app.listed()).toEqual([]);
  // "c" is still linked, and T3 Code is closed.
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
});

it("claims nothing while T3 Code is closed, keeps what waited, and catches up when it opens", async () => {
  const { ask, canvas, start, close, reopen } = await setup();
  ask("a", "q1");
  ask("b");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.link(canvas("Plans"), "b");
  await app.waits.look();
  const { waiting } = await app.read();

  close();
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting, complete: false });
  expect(app.events.at(-1)).toMatchObject({ waiting, complete: false });
  expect(await app.listed()).toHaveLength(1);

  ask("a");
  ask("b", "q2");
  reopen();
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q2" }], complete: true });
  expect(await app.listed()).toMatchObject([
    { title: 'A T3 Code thread on "Plans" is waiting for your answer' },
  ]);
});

it("posts nothing twice after a restart, even dismissed, and takes back what was answered meanwhile", async () => {
  const { home, ask, canvas, start, close, reopen } = await setup();
  for (const id of ["a", "b", "c"]) ask(id, `q-${id}`);
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.link(canvas("Plans"), "b");
  await before.link(canvas("Money"), "c");
  await before.waits.look();
  const was = await before.read();
  expect(await before.listed()).toHaveLength(3);
  before.waits.stop();
  const dismissed = was.waiting.find((wait) => wait.requestId === "q-b")!;

  close();
  const app = start();
  await app.waits.look();
  // dohc doesn't know yet, so the Notices stay.
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
  expect(await app.listed()).toHaveLength(3);
  app.waits.stop();

  reopen();
  ask("c");
  const store = createNoticeStore({
    directory: join(home, "notices"),
    session: async () => null,
    installId: () => "install",
    onChanged: () => {},
  });
  await store.mark([{ store: "local", noticeId: dismissed.id }], "dismissed", null);
  const last = start();
  await last.waits.look();
  expect(last.post.mock.calls.map(([input]) => input.noticeId)).toEqual([dismissed.id]);
  expect((await last.listed()).map((row) => row.noticeId)).toEqual([
    was.waiting.find((wait) => wait.requestId === "q-a")!.id,
  ]);
  expect((await last.read()).waiting.map((wait) => wait.id).sort()).toEqual(
    was.waiting
      .filter((wait) => wait.requestId !== "q-c")
      .map((wait) => wait.id)
      .sort(),
  );
});

it("tells of a child thread at its parent's widget, and of one further down as T3 Code's to answer", async () => {
  const { put, ask, canvas, start } = await setup();
  put("parent", { status: "completed" });
  put("child", { parent: "parent", status: "completed" });
  put("stranger", { parent: "unlinked-parent", asks: { questions: ["no"], approval: null } });
  ask("child", "q1");
  put("child", { status: "running" });
  const app = start();
  const target = await app.link(canvas("Launch"), "parent");
  await app.waits.look();
  const source = { from: "widget", canvasId: target.canvasId, linkId: target.linkId };
  expect((await app.read()).waiting).toMatchObject([
    { source: { ...source, childId: "child" }, requestId: "q1" },
  ]);

  ask("child");
  put("child", { status: "completed" });
  put("grandchild", { parent: "child", asks: { questions: ["q2"], approval: null } });
  await app.waits.look();
  const { waiting } = await app.read();
  expect(waiting).toMatchObject([{ source, requestId: null }]);
  expect(waiting[0]!.source).not.toHaveProperty("childId");
  expect(await app.listed()).toMatchObject([
    { title: 'A T3 Code thread on "Launch" needs you in T3 Code' },
  ]);
});

it("drops everything when the person takes dohc's access away, and claims nothing", async () => {
  const { t3, ask, canvas, start, connection } = await setup();
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);

  await connection.forget();
  t3.calls.length = 0;
  await app.waits.look();
  expect(await app.listed()).toEqual([]);
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
  expect(t3.calls).toEqual([]);

  // The question still waits once the person allows dohc again.
  await connection.signIn({ open: browser });
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
});

it("posts one Notice for a thread on two canvases, and moves it when the first is unlinked", async () => {
  const { ask, canvas, start, context } = await setup();
  ask("a", "q1");
  const app = start();
  const first = await app.link(canvas("Launch"), "a");
  const second = await app.link(canvas("Plans"), "a");
  await app.waits.look();
  expect(widget((await app.read()).waiting)).toMatchObject([{ linkId: first.linkId }]);
  expect(await app.listed()).toHaveLength(1);

  await app.handlers.unlinkCanvasThread(first, context);
  await app.waits.look();
  expect(widget((await app.read()).waiting)).toMatchObject([{ linkId: second.linkId }]);
  expect(await app.listed()).toMatchObject([{ target: { record: second.linkId } }]);
});

it("tells each approval of one run apart, and leaves its answer to T3 Code", async () => {
  const { put, canvas, start } = await setup();
  // An old card, which T3 Code leaves open though the thread went on without it, tells none of them apart.
  put("a", { card: "shown", asks: { questions: [], approval: "item-1" } });
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  const [one] = (await app.read()).waiting;
  expect(one).toMatchObject({ requestId: null });
  put("a", { asks: { questions: [], approval: "item-2" } });
  await app.waits.look();
  const [two] = (await app.read()).waiting;
  expect(two!.id).not.toBe(one!.id);
  expect((await app.listed()).map((row) => row.noticeId)).toEqual([two!.id]);
});

it("gives each question once when a Room agent runs in a linked thread, and leaves its Notice to the Room", async () => {
  const { ask, canvas, start, state } = await setup();
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  const room = {
    id: "agent-waiting:chief:1",
    source: { from: "room" as const, chatThreadId: "chat", agentId: "chief" },
    title: "Chief",
    requestId: "q1",
    sinceMs: 1,
  };
  state.room = { waiting: [{ ...room, toolThreadId: "a" }], complete: true };
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set(["q1"]) };
  await app.waits.look();
  expect((await app.read()).waiting).toEqual([room]);
  expect(await app.listed()).toEqual([]);
  // dohc hasn't heard about a Room's thread yet.
  state.room = { ...state.room, waiting: [], complete: false };
  expect((await app.read()).complete).toBe(false);
});

it("gives nothing for a home that isn't the person's own", async () => {
  const { t3, ask, canvas, own, start, state } = await setup();
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  own.clear();
  state.room = { ...state.room, complete: false };
  t3.calls.length = 0;
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
  expect(await app.listed()).toEqual([]);
  expect(t3.calls).toEqual([]);
});

it("keeps a wait that slips out of T3 Code's list until its own thread says it is over", async () => {
  const { t3, ask, canvas, start } = await setup();
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  const list = t3.tools.t3_thread_list!;
  t3.tools.t3_thread_list = () => ({ threads: [], nextCursor: null });
  await app.waits.look();
  expect((await app.read()).waiting).toHaveLength(1);
  t3.tools.t3_thread_list = list;
  await app.waits.look();
  expect(app.post).toHaveBeenCalledTimes(1);
});

it("asks T3 Code once a look for 25 linked threads, and not at all when nothing is linked", async () => {
  const { t3, put, canvas, start, context } = await setup();
  const app = start();
  await app.waits.look();
  expect(t3.calls).toEqual([]);
  const scope = canvas("Launch");
  const links = [];
  for (let i = 0; i < 25; i++) {
    put(`t${i}`);
    links.push(await app.link(scope, `t${i}`));
  }
  await app.waits.look();
  t3.calls.length = 0;
  for (let i = 0; i < 6; i++) await app.waits.look();
  expect(t3.calls.map((call) => call.tool)).toEqual(Array(6).fill("t3_thread_list"));
  for (const link of links) await app.handlers.unlinkCanvasThread(link, context);
  await app.waits.look();
  t3.calls.length = 0;
  await app.waits.look();
  expect(t3.calls).toEqual([]);
});

it("never says all clear while it asks about a thread that was just linked", async () => {
  const { t3, ask, canvas, start } = await setup();
  const app = start();
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });

  ask("a", "q1");
  const list = t3.tools.t3_thread_list!;
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  const asked = new Promise<void>((resolve) => {
    t3.tools.t3_thread_list = async (args) => {
      resolve();
      await held;
      return list(args);
    };
  });
  await app.link(canvas("Launch"), "a");
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
  await asked;
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
  answer();
  await vi.waitFor(() =>
    expect(app.events.at(-1)).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true }),
  );
});

it("misses nothing in a home with no link, whatever goes on in another", async () => {
  const { ask, canvas, own, start, close } = await setup();
  own.add("other");
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  close();
  await app.waits.look();
  expect(await app.waits.read("other")).toMatchObject({ waiting: [], complete: true });
  expect(await app.read()).toMatchObject({ complete: false });
});

it("posts the Notice again when an unlink is undone, unless the person dismissed it", async () => {
  const { ask, canvas, start, context } = await setup();
  ask("a", "q1");
  ask("b", "q2");
  const app = start();
  const targets = [await app.link(canvas("Launch"), "a"), await app.link(canvas("Plans"), "b")];
  await app.waits.look();
  const [kept, dismissed] = await app.listed();
  await app.notices.mark([{ store: "local", noticeId: dismissed!.noticeId }], "dismissed", null);
  const unlinkAndUndo = async () => {
    for (const { linkId, ...scope } of targets) {
      await app.handlers.unlinkCanvasThread({ ...scope, linkId }, context);
      await app.waits.look();
      await app.handlers.linkCanvasThread(
        { ...scope, source: { kind: "undo", linkId }, bounds },
        context,
      );
    }
    await app.waits.look();
  };
  await unlinkAndUndo();
  expect((await app.listed()).map((row) => row.noticeId)).toEqual([kept!.noticeId]);
  expect((await app.read()).waiting).toHaveLength(2);
});

it("keeps looking when one canvas can't be read, and keeps that canvas's own waits", async () => {
  const { ask, canvas, start, state } = await setup();
  ask("a", "q1");
  ask("b");
  const app = start();
  const damaged = await app.link(canvas("Launch"), "a");
  await app.link(canvas("Plans"), "b");
  await app.waits.look();
  state.unreadable.add(damaged.canvasId);
  ask("b", "q2");
  await app.waits.look();
  expect((await app.listed()).map((row) => row.title).sort()).toEqual([
    'A T3 Code thread on "Launch" is waiting for your answer',
    'A T3 Code thread on "Plans" is waiting for your answer',
  ]);
  expect((await app.read()).complete).toBe(true);
});

it("says something may be missing when the links can't be read or the person is signed out", async () => {
  const { home, ask, canvas, own, start, state } = await setup();
  ask("a", "q1");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  own.clear();
  state.signedOut = true;
  await app.waits.look();
  expect(app.events.at(-1)).toMatchObject({ waiting: [], complete: false });
  expect(await app.listed()).toEqual([]);
  own.add("home");
  await app.waits.look();
  expect(app.events.at(-1)).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
  expect(await app.listed()).toHaveLength(1);

  const saved = await readFile(join(home, "links.json"), "utf8");
  await writeFile(join(home, "links.json"), "{");
  await app.waits.look();
  expect(app.errors.splice(0)).not.toEqual([]);
  expect(app.events.at(-1)).toMatchObject({ complete: false });
  await writeFile(join(home, "links.json"), saved);
  await app.waits.look();
  expect(app.events.at(-1)).toMatchObject({ complete: true });
});

it("leaves a question to the Room that follows its thread at first, and tells of it when the Room doesn't", async () => {
  const { ask, canvas, start, state } = await setup();
  ask("a", "q1");
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set() };
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  expect(await app.listed()).toEqual([]);
  expect((await app.read()).waiting).toHaveLength(1);
  state.aheadMs = 31_000;
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  // The Room tells of it after all, even one in another home. Its Notice is enough.
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set(["q1"]) };
  app.waits.roomChanged("home");
  await vi.waitFor(async () => expect(await app.listed()).toEqual([]));
});

it("asks about no thread by itself when T3 Code doesn't say what waits, and says so", async () => {
  const { t3, ask, canvas, start } = await setup();
  ask("a", "q1");
  const list = t3.tools.t3_thread_list!;
  t3.tools.t3_thread_list = (args) => {
    const page = list(args) as { threads: Record<string, unknown>[] };
    return {
      ...page,
      threads: page.threads.map(({ waitingForInput: _flag, ...row }) => row),
    };
  };
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  t3.calls.length = 0;
  await app.waits.look();
  expect(t3.calls.map((call) => call.tool)).toEqual(["t3_thread_list"]);
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
});

it("finds a question that outlives the run that asked it, also after a restart", async () => {
  const { put, canvas, start } = await setup();
  put("a", { status: "completed", asks: { questions: ["q1"], approval: null } });
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.waits.look();
  expect((await before.read()).waiting).toMatchObject([{ requestId: "q1" }]);
  before.waits.stop();
  const app = start();
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
  expect(await app.listed()).toHaveLength(1);
  expect(app.post).not.toHaveBeenCalled();
});

it("tells of a card that only T3 Code's list says waits, and says so when it can't tell what does", async () => {
  const { put, canvas, start } = await setup();
  put("a", { status: "completed", card: "shown" });
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  expect((await app.read()).waiting).toMatchObject([{ requestId: null }]);
  expect(await app.listed()).toMatchObject([
    { title: 'A T3 Code thread on "Launch" needs you in T3 Code' },
  ]);
  expect((await app.read()).complete).toBe(true);

  // The thread went on without it.
  put("a", { card: "stale" });
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
  expect(await app.listed()).toEqual([]);

  // Its next card is news, also after the person dismissed the Notice of one that is still there.
  put("a", { card: "shown" });
  await app.waits.look();
  const [first] = await app.listed();
  await app.notices.mark([{ store: "local", noticeId: first!.noticeId }], "dismissed", null);
  put("a", { card: "second" });
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
});

it("keeps the wait of a card the thread's newest items don't show, also after a restart", async () => {
  const { put, canvas, start } = await setup();
  put("a", { card: "shown" });
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.waits.look();
  const { waiting } = await before.read();
  expect(waiting).toMatchObject([{ requestId: null }]);
  // The agent goes on with its work while the card waits.
  for (let i = 0; i < 2; i++) {
    put("a", { card: "hidden" });
    await before.waits.look();
    expect(await before.read()).toMatchObject({ waiting, complete: true });
  }
  before.waits.stop();

  const app = start();
  // One look can fall between an answer and T3 Code's list. Two in a row don't.
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
  expect(await app.listed()).toHaveLength(1);
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ id: waiting[0]!.id }], complete: true });
  expect(await app.listed()).toHaveLength(1);
  for (const { post } of [before, app])
    expect(post.mock.calls.length).toBe(post === before.post ? 1 : 0);

  put("a", { card: null });
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
  expect(await app.listed()).toEqual([]);
});

it("tells of a wait it never saw what it is, once T3 Code lists it twice, and of the next one", async () => {
  const { put, canvas, start } = await setup();
  put("a");
  const app = start();
  await app.link(canvas("Launch"), "a");
  for (let i = 0; i < 2; i++) {
    put("a", { card: "hidden" });
    await app.waits.look();
    await app.waits.look();
    expect(await app.read()).toMatchObject({ waiting: [{ requestId: null }], complete: true });
    const [notice, ...others] = await app.listed();
    expect(others).toEqual([]);
    await app.notices.mark([{ store: "local", noticeId: notice!.noticeId }], "dismissed", null);
    put("a", { card: null });
    await app.waits.look();
  }
});

it("keeps the Notice of a private box the thread's newest items no longer show", async () => {
  const { put, canvas, start } = await setup();
  put("a", { box: "shown" });
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  const { waiting } = await app.read();
  expect(waiting).toMatchObject([{ requestId: null }]);
  put("a", { box: "hidden" });
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting, complete: true });
  expect(app.post).toHaveBeenCalledTimes(1);
  put("a", { box: null });
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
  expect(await app.listed()).toEqual([]);
});

it("posts nothing twice when the first look after a restart is cut off by another", async () => {
  const { t3, put, ask, canvas, start } = await setup();
  put("a", { card: "shown" });
  put("b");
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.link(canvas("Plans"), "b");
  await before.waits.look();
  before.waits.stop();
  put("a", { card: "hidden" });
  ask("b", "q1");

  const app = start();
  const read = t3.tools.t3_thread_read!;
  let cutOff = false;
  t3.tools.t3_thread_read = async (args) => {
    if (args.threadId !== "b" || cutOff) return read(args);
    cutOff = true;
    // By now dohc has read that "a" shows nothing.
    await new Promise((resolve) => setTimeout(resolve, 100));
    void app.waits.look();
    return new Promise(() => {});
  };
  await app.waits.look();
  await vi.waitFor(async () =>
    expect((await app.read()).waiting).toMatchObject([{ requestId: "q1" }]),
  );
  expect(cutOff).toBe(true);
  await app.waits.look();
  expect(await app.read()).toMatchObject({ complete: true });
  expect((await app.read()).waiting).toHaveLength(2);
  expect(app.post).toHaveBeenCalledTimes(1);
});

it.each([
  ["dohc told of", true],
  ["only the widget saw", false],
])(
  "says something may be missing after an answer to a question %s, until T3 Code told what is left",
  async (_, told) => {
    const { t3, put, ask, canvas, start, context } = await setup();
    put("a");
    if (told) ask("a", "q1", "q2");
    const app = start();
    const target = await app.link(canvas("Launch"), "a");
    await app.waits.look();
    expect(await app.read()).toMatchObject({
      waiting: told ? [{ requestId: "q1" }] : [],
      complete: true,
    });
    const events = app.events.length;
    if (!told) ask("a", "q1", "q2");
    const list = t3.tools.t3_thread_list!;
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    cleanups.push(() => answer());
    const asked = new Promise<void>((resolve) => {
      t3.tools.t3_thread_list = async (args) => {
        resolve();
        await held;
        return list(args);
      };
    });
    await app.handlers.answerCanvasThreadQuestion(
      { ...target, requestId: "q1", answers: { q: "Yes" } },
      context,
    );
    expect(await app.read()).toMatchObject({ waiting: [], complete: false });
    await asked;
    expect(await app.read()).toMatchObject({ waiting: [], complete: false });
    answer();
    await vi.waitFor(async () =>
      expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q2" }], complete: true }),
    );
    for (const { waiting, complete } of app.events.slice(events))
      expect(waiting.length > 0 || !complete).toBe(true);
  },
);

it("says something may be missing when the answer comes while the thread is asked", async () => {
  const { t3, ask, canvas, start } = await setup();
  ask("a", "q1", "q2");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  const events = app.events.length;
  const pending = t3.tools.t3_pending_request!;
  let answers = 1;
  // T3 Code gave the question as it was before the answer.
  t3.tools.t3_pending_request = (args) => {
    const was = pending(args);
    if (args.action === "list" && answers-- > 0) app.waits.answered("q1", "answered");
    return was;
  };
  ask("a", "q1", "q2");
  await app.waits.look();
  t3.tools.t3_pending_request = pending;
  for (const { waiting, complete } of app.events.slice(events))
    expect(waiting.length > 0 || !complete).toBe(true);
  expect(await app.read()).toMatchObject({ waiting: [], complete: false });
  ask("a", "q2");
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q2" }], complete: true });
});

it("posts no second Notice for a home here while it keeps the one of a home it can't tell the owner of", async () => {
  const { ask, canvas, own, start, state } = await setup();
  own.add("synced");
  ask("a", "q1");
  const before = start();
  await before.link({ ...canvas("Plans"), workspaceId: "synced" }, "a");
  await before.link(canvas("Launch"), "a");
  await before.waits.look();
  expect(await before.listed()).toHaveLength(1);
  before.waits.stop();

  own.delete("synced");
  state.signedOut = true;
  const app = start();
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  expect((await app.read()).waiting).toHaveLength(1);
  own.add("synced");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  expect(app.post).not.toHaveBeenCalled();

  // The home here can tell that it was answered, and what is asked next.
  own.delete("synced");
  app.waits.stop();
  const later = start();
  await later.waits.look();
  ask("a");
  later.waits.answered("q1", "answered");
  await vi.waitFor(async () => expect(await later.listed()).toEqual([]));
  ask("a", "q2");
  await later.waits.look();
  const [notice, ...others] = await later.listed();
  expect(others).toEqual([]);
  later.waits.stop();

  ask("a", "q3");
  own.add("synced");
  const back = start();
  await back.waits.look();
  back.waits.stop();
  own.delete("synced");
  ask("a", "q4");
  // Nothing told dohc of an answer: the question changed while it was closed.
  const last = start();
  await last.waits.look();
  expect(await last.listed()).toHaveLength(1);
  expect((await last.listed())[0]!.noticeId).not.toBe(notice!.noticeId);
  expect((await last.listed())[0]!.workspaceId).toBe("home");
});

it("says something may be missing once a child's own link is gone, until its parent's was asked", async () => {
  const { t3, put, ask, canvas, start, context } = await setup();
  put("parent");
  put("child", { parent: "parent" });
  ask("child", "q1");
  const app = start();
  const scope = canvas("Launch");
  const child = await app.link(scope, "child");
  await app.link(scope, "parent");
  await app.waits.look();
  const events = app.events.length;
  const read = t3.tools.t3_thread_read!;
  t3.tools.t3_thread_read = async (args) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return read(args);
  };
  await app.handlers.unlinkCanvasThread(child, context);
  await vi.waitFor(async () =>
    expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true }),
  );
  for (const { waiting, complete } of app.events.slice(events))
    expect(waiting.length > 0 || !complete).toBe(true);
});

it("goes through every thread after an answer here, since an older list may not name what is left", async () => {
  const { put, ask, canvas, start, state } = await setup();
  ask("a", "q1", "q2");
  put("a", { updatedAtMs: 1_700_000_000_000 });
  for (let i = 0; i < 4; i++) put(`other-${i}`, { updatedAtMs: 1_700_000_100_000 + i });
  put("newest");
  state.rowsToAPage = 2;
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  // T3 Code still gives the time of before the answer.
  put("a", { asks: { questions: ["q2"], approval: null }, updatedAtMs: 1_700_000_000_000 });
  app.waits.answered("q1", "answered");
  await vi.waitFor(async () =>
    expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q2" }], complete: true }),
  );
});

it("asks T3 Code nothing for links that changed or once it stopped while it took a Notice back", async () => {
  const { t3, put, ask, canvas, start, state, context } = await setup();
  for (const id of ["a", "b"]) ask(id, `q-${id}`);
  put("c");
  const app = start();
  const a = await app.link(canvas("Launch"), "a");
  const first = await app.link(canvas("Plans"), "b");
  await app.waits.look();
  let answer = () => {};
  state.holdNotices = new Promise<void>((resolve) => (answer = resolve));
  t3.calls.length = 0;
  await app.handlers.unlinkCanvasThread(a, context);
  await vi.waitFor(() => expect(state.holdNotices).toBeNull());
  app.waits.stop();
  answer();
  await app.waits.look();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(t3.calls).toEqual([]);

  const other = start();
  const c = await other.link(canvas("Hiring"), "c");
  ask("c", "q-c");
  await other.waits.look();
  state.holdNotices = new Promise<void>((resolve) => (answer = resolve));
  await other.handlers.unlinkCanvasThread(c, context);
  await vi.waitFor(() => expect(state.holdNotices).toBeNull());
  t3.calls.length = 0;
  await other.handlers.unlinkCanvasThread(first, context);
  answer();
  await vi.waitFor(async () => expect(await other.read()).toMatchObject({ complete: true }));
  await other.waits.look();
  expect(t3.calls).toEqual([]);
});

it("gives both questions while a Room and a widget name different ones, and one Notice for the widget's", async () => {
  const { put, ask, canvas, start, state } = await setup();
  ask("a", "q2");
  const app = start();
  await app.link(canvas("Launch"), "a");
  state.room = {
    waiting: [
      {
        id: "agent-waiting:chief:1",
        source: { from: "room", chatThreadId: "chat", agentId: "chief" },
        title: "Chief",
        requestId: "q1",
        sinceMs: 1,
        toolThreadId: "a",
      },
    ],
    complete: false,
  };
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set(["q1"]) };
  state.aheadMs = 31_000;
  await app.waits.look();
  state.aheadMs = 62_000;
  await app.waits.look();
  expect((await app.read()).waiting).toMatchObject([{ requestId: "q1" }, { requestId: "q2" }]);
  expect(await app.listed()).toHaveLength(1);

  // A widget's approval doesn't stand in for the Room's question either.
  put("a", { asks: { questions: [], approval: "item" } });
  await app.waits.look();
  expect((await app.read()).waiting).toMatchObject([{ requestId: "q1" }, { requestId: null }]);
  state.room = {
    ...state.room,
    waiting: state.room.waiting.map((wait) => ({ ...wait, requestId: null })),
  };
  expect((await app.read()).waiting).toMatchObject([{ source: { from: "widget" } }]);
  state.room = {
    ...state.room,
    waiting: state.room.waiting.map((wait) => ({ ...wait, requestId: "q1" })),
  };

  // Answered here, so the Room's older news of it is left out too.
  ask("a");
  state.room = { ...state.room, complete: true };
  await app.waits.look();
  app.waits.answered("q1", "answered");
  // The Room's thread may ask something else by now.
  await vi.waitFor(async () =>
    expect(await app.read()).toMatchObject({ waiting: [], complete: false }),
  );
});

it("leaves the Notice of a thread further down to the Room that tells of its question", async () => {
  const { put, canvas, start, state } = await setup();
  put("parent");
  put("child", { parent: "parent" });
  put("grandchild", { parent: "child", asks: { questions: ["q1"], approval: null } });
  const app = start();
  await app.link(canvas("Launch"), "parent");
  state.roomThreads = { following: new Map([["grandchild", 0]]), telling: new Set(["q1"]) };
  await app.waits.look();
  expect(await app.listed()).toEqual([]);
  expect((await app.read()).waiting).toMatchObject([{ requestId: null }]);
});

it("takes back what was answered during a restart, though another thread can't be checked", async () => {
  const { t3, put, ask, canvas, start } = await setup();
  ask("a", "q1");
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.waits.look();
  expect(await before.listed()).toHaveLength(1);
  before.waits.stop();

  ask("a", "q2");
  put("stranger", { parent: "private", asks: { questions: ["no"], approval: null } });
  const read = t3.tools.t3_thread_read!;
  t3.tools.t3_thread_read = (args) => {
    if (args.threadId === "private") throw new Error("capability_denied");
    return read(args);
  };
  const app = start();
  await app.waits.look();
  const { waiting, complete } = await app.read();
  expect(complete).toBe(false);
  expect(waiting).toMatchObject([{ requestId: "q2" }]);
  expect((await app.listed()).map((row) => row.noticeId)).toEqual([waiting[0]!.id]);
});

it("says something may be missing as soon as a deleted canvas is back, and looks", async () => {
  const { t3, ask, canvas, canvases, start } = await setup();
  ask("a", "q1");
  ask("b");
  const app = start();
  const back = await app.link(canvas("Launch"), "a");
  await app.link(canvas("Plans"), "b");
  canvases.delete(back.canvasId);
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
  // A canvas that changed in another way costs T3 Code nothing.
  t3.calls.length = 0;
  await app.waits.resume();
  expect(t3.calls).toEqual([]);

  canvases.set(back.canvasId, "Launch");
  expect(await app.waits.read("home")).toMatchObject({ waiting: [], complete: false });
  await app.waits.resume();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
});

it("changes no Notice from links that changed, or after it stopped, while they were read", async () => {
  const { ask, canvas, start, state, context } = await setup();
  ask("a", "q1");
  const app = start();
  const { linkId, ...scope } = await app.link(canvas("Launch"), "a");
  await app.waits.look();
  const withdraw = vi.spyOn(app.notices, "withdraw");
  let answer = () => {};
  state.holdLinks = new Promise<void>((resolve) => (answer = resolve));
  await app.handlers.unlinkCanvasThread({ ...scope, linkId }, context);
  await vi.waitFor(() => expect(state.holdLinks).toBeNull());
  await app.handlers.linkCanvasThread(
    { ...scope, source: { kind: "undo", linkId }, bounds },
    context,
  );
  answer();
  await app.waits.look();
  expect(withdraw).not.toHaveBeenCalled();
  expect(app.post).toHaveBeenCalledTimes(1);

  state.holdLinks = new Promise<void>((resolve) => (answer = resolve));
  await app.handlers.unlinkCanvasThread({ ...scope, linkId }, context);
  await vi.waitFor(() => expect(state.holdLinks).toBeNull());
  app.waits.stop();
  answer();
  await app.waits.look();
  expect(withdraw).not.toHaveBeenCalled();
});

it("keeps the Notices of a home it can't tell the owner of yet after a restart", async () => {
  const { ask, canvas, own, start, state } = await setup();
  ask("a", "q1");
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.waits.look();
  before.waits.stop();
  own.clear();
  state.signedOut = true;
  const app = start();
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  own.add("home");
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
  expect(app.post).not.toHaveBeenCalled();
});

it("takes back the Notice of a settled child that such a home keeps, once the same parent's link here was asked", async () => {
  const { t3, put, ask, canvas, own, start, state } = await setup();
  own.add("synced");
  put("parent");
  put("child", { parent: "parent" });
  put("alone");
  ask("child", "q1");
  ask("alone", "q2");
  const before = start();
  const synced = { ...canvas("Plans"), workspaceId: "synced" };
  await before.link(synced, "parent");
  await before.link(synced, "alone");
  await before.link(canvas("Launch"), "parent");
  await before.waits.look();
  expect(await before.listed()).toHaveLength(2);
  before.waits.stop();

  put("child", { settled: true });
  own.delete("synced");
  state.signedOut = true;
  const app = start();
  // Nothing goes while T3 Code hasn't told of every thread.
  const list = t3.tools.t3_thread_list!;
  t3.tools.t3_thread_list = () => {
    throw new Error("busy");
  };
  await app.waits.look().catch(() => {});
  expect(await app.listed()).toHaveLength(2);
  app.errors.length = 0;
  t3.tools.t3_thread_list = list;
  await app.waits.look();
  // No link here stands for the other thread, so its Notice stays.
  expect(await app.listed()).toHaveLength(1);
});

it("says at once that something may be missing after an answer or a new link, though T3 Code is stalled", async () => {
  const { t3, put, canvas, start } = await setup();
  put("a");
  put("b");
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  expect(app.events.at(-1)).toMatchObject({ waiting: [], complete: true });
  const list = t3.tools.t3_thread_list!;
  for (const change of [
    // Only the widget saw this question, and no look did.
    async () => app.waits.answered("q1", "answered"),
    async () => void (await app.link(canvas("Plans"), "b")),
  ]) {
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    cleanups.push(() => go());
    t3.tools.t3_thread_list = async (args) => {
      await held;
      return list(args);
    };
    await change();
    await vi.waitFor(() => expect(app.events.at(-1)).toMatchObject({ complete: false }));
    go();
    t3.tools.t3_thread_list = list;
    await vi.waitFor(() => expect(app.events.at(-1)).toMatchObject({ complete: true }));
  }
});

it("says at once that something may be missing for a home's first link, though no window read that home", async () => {
  const { t3, put, canvas, start } = await setup();
  put("a");
  const app = start();
  await app.waits.look();
  app.waits.roomChanged("home");
  await vi.waitFor(() => expect(app.events.at(-1)).toMatchObject({ waiting: [], complete: true }));
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  cleanups.push(() => go());
  const list = t3.tools.t3_thread_list!;
  t3.tools.t3_thread_list = async (args) => {
    await held;
    return list(args);
  };
  await app.link(canvas("Launch"), "a");
  await vi.waitFor(() => expect(app.events.at(-1)).toMatchObject({ complete: false }));
  go();
  await vi.waitFor(() => expect(app.events.at(-1)).toMatchObject({ complete: true }));
});

it("tells of a question again once the approval that hid it from an answer is over", async () => {
  const { t3, threads, put, ask, canvas, start, state, context } = await setup();
  ask("a", "q1");
  const app = start();
  const target = await app.link(canvas("Launch"), "a");
  await app.waits.look();
  const pending = t3.tools.t3_pending_request!;
  // An approval comes just as the person sends, so T3 Code takes no answer.
  t3.tools.t3_pending_request = (args) => {
    if (args.action !== "respond") return pending(args);
    // The list says nothing new of the thread yet.
    const { updatedAtMs } = threads.get("a")!;
    put("a", { asks: { questions: ["q1"], approval: "approval" }, updatedAtMs });
    throw new Error("The request is no longer pending.");
  };
  expect(
    await app.handlers.answerCanvasThreadQuestion(
      { ...target, requestId: "q1", answers: { q: "Yes" } },
      context,
    ),
  ).toEqual({ status: "closed" });
  await vi.waitFor(async () =>
    expect(await app.read()).toMatchObject({ waiting: [{ requestId: null }], complete: true }),
  );
  ask("a", "q1");
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
  expect(await app.listed()).toHaveLength(1);
  // A Room that follows the thread tells of it too.
  const source = { from: "room" as const, chatThreadId: "chat", agentId: "chief" };
  const room = { id: "room", source, title: "Chief", requestId: "q1", sinceMs: 1 };
  state.room = { waiting: [{ ...room, toolThreadId: "a" }], complete: true };
  expect((await app.read()).waiting).toMatchObject([{ source: { from: "room" } }]);
});

it("tells each home of a child's question at its own nearest link", async () => {
  const { t3, put, ask, canvas, own, start, context } = await setup();
  own.add("other");
  put("parent");
  put("child", { parent: "parent" });
  ask("child", "q1");
  const app = start();
  const parent = await app.link(canvas("Launch"), "parent");
  const child = await app.link({ ...canvas("Plans"), workspaceId: "other" }, "child");
  await app.waits.look();
  const read = async (home: string) => WaitingAgentQuestions.parse(await app.waits.read(home));
  const atParent = {
    waiting: [{ source: { linkId: parent.linkId, childId: expect.any(String) }, requestId: "q1" }],
    complete: true,
  };
  expect(await read("home")).toMatchObject(atParent);
  const [atChild, ...others] = (await read("other")).waiting;
  expect(others).toEqual([]);
  expect(atChild).toMatchObject({ source: { linkId: child.linkId }, requestId: "q1" });
  expect(atChild!.source).not.toHaveProperty("childId");
  // One thread, so one Notice, which moves to the link that is left.
  expect(await app.listed()).toHaveLength(1);
  await app.handlers.unlinkCanvasThread(child, context);
  await app.waits.look();
  expect(await read("home")).toMatchObject(atParent);
  expect(await app.listed()).toMatchObject([{ workspaceId: "home" }]);

  // T3 Code won't say what the child belongs to, so only its own link is sure of it.
  await app.link({ ...canvas("Plans"), workspaceId: "other" }, "child");
  put("top");
  put("parent", { parent: "top", settled: true });
  const look = t3.tools.t3_thread_read!;
  t3.tools.t3_thread_read = (args) => {
    if (args.threadId === "parent") throw new Error("runtime_mode_escalation_denied");
    return look(args);
  };
  app.waits.stop();
  const later = start();
  await later.waits.look();
  expect(WaitingAgentQuestions.parse(await later.waits.read("other"))).toMatchObject({
    waiting: [{ requestId: "q1" }],
    complete: false,
  });
  expect(await later.read()).toMatchObject({ complete: false });
});

it("never says all clear in a home whose child link moved to another home, though its parent is linked there", async () => {
  const { t3, put, ask, canvas, own, start, state, context } = await setup();
  own.add("other");
  put("parent");
  put("child", { parent: "parent" });
  ask("child", "q1");
  const app = start();
  await app.link(canvas("Launch"), "parent");
  const child = await app.link(canvas("Plans"), "child");
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  cleanups.push(() => go());
  const list = t3.tools.t3_thread_list!;
  t3.tools.t3_thread_list = async (args) => {
    await held;
    return list(args);
  };
  // One look sees both changes.
  let letLinksGo = () => {};
  state.holdLinks = new Promise<void>((resolve) => (letLinksGo = resolve));
  cleanups.push(() => letLinksGo());
  const before = app.events.length;
  await app.handlers.unlinkCanvasThread(child, context);
  await app.link({ ...canvas("Plans"), workspaceId: "other" }, "child");
  letLinksGo();
  const since = () => app.events.slice(before).filter((event) => event.workspaceId === "home");
  await vi.waitFor(() => expect(since()).not.toEqual([]));
  expect(since()).toMatchObject([{ waiting: [], complete: false }]);
  go();
  await vi.waitFor(() =>
    expect(since().at(-1)).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true }),
  );
});

it("asks once a look about a parent that several waiting threads share, also when T3 Code refuses", async () => {
  const { t3, put, ask, canvas, own, start } = await setup();
  own.add("other");
  put("parent", { settled: true });
  const app = start();
  for (const id of ["a", "b", "c"]) {
    put(id, { parent: "parent" });
    ask(id, `q-${id}`);
    await app.link(canvas(id), id);
  }
  put("elsewhere");
  await app.link({ ...canvas("Plans"), workspaceId: "other" }, "elsewhere");
  await app.waits.look();
  app.waits.stop();
  const read = t3.tools.t3_thread_read!;
  let asked = 0;
  t3.tools.t3_thread_read = (args) => {
    if (args.threadId !== "parent") return read(args);
    asked += 1;
    throw new Error("runtime_mode_escalation_denied");
  };
  const later = start();
  for (const looks of [1, 2]) {
    await later.waits.look();
    expect(asked).toBe(looks);
  }
});

it("looks by itself, less often after a failure, and gives up on a T3 Code that never answers", async () => {
  vi.useFakeTimers();
  cleanups.push(() => void vi.useRealTimers());
  const link: WaitLink = { id: "link", workspaceId: "home", canvasId: "canvas", threadId: "a" };
  let owned: boolean | null = true;
  const activity = vi.fn(async () => ({ threads: [], nextCursor: null }));
  const owns = vi.fn(async () => owned);
  const events: WaitingAgentQuestions[] = [];
  const waits = createThreadWaits({
    t3: { activity, look: vi.fn(), thread: vi.fn() },
    links: async () => [link],
    owns,
    canvasTitle: async () => "Launch",
    rooms: async () => ({ waiting: [], complete: true }),
    roomThreads: async () => ({ following: new Map(), telling: new Set() }),
    notices: {
      list: async () => ({ notices: [] }) as never,
      postNotice: vi.fn(),
      withdraw: vi.fn(),
    },
    changed: (event) => void events.push(event),
  });
  cleanups.push(waits.stop);
  await waits.look();
  expect(activity).toHaveBeenCalledTimes(1);
  expect(events.at(-1)?.complete).toBe(true);
  // This one is never answered.
  activity.mockReturnValueOnce(new Promise<never>(() => {}));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(activity).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(events.at(-1)?.complete).toBe(false);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(activity).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(activity).toHaveBeenCalledTimes(3);
  expect(events.at(-1)?.complete).toBe(true);

  // While dohc can't tell whose the home is, it asks T3 Code nothing and tries again.
  owned = null;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(events.at(-1)?.complete).toBe(false);
  owned = true;
  await vi.advanceTimersByTimeAsync(29_000);
  expect(activity).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(activity).toHaveBeenCalledTimes(4);
});

it("never says all clear when an unlink is undone while T3 Code is still asked", async () => {
  const { t3, ask, canvas, start, context } = await setup();
  ask("a", "q1");
  ask("b");
  const app = start();
  const { linkId, ...scope } = await app.link(canvas("Launch"), "a");
  await app.link(canvas("Plans"), "b");
  await app.waits.look();
  const list = t3.tools.t3_thread_list!;
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  const asked = new Promise<void>((resolve) => {
    t3.tools.t3_thread_list = async (args) => {
      resolve();
      await held;
      return list(args);
    };
  });
  await app.handlers.unlinkCanvasThread({ ...scope, linkId }, context);
  await asked;
  await app.handlers.linkCanvasThread(
    { ...scope, source: { kind: "undo", linkId }, bounds },
    context,
  );
  expect(await app.waits.read("home")).toMatchObject({ waiting: [], complete: false });
  answer();
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
});

it("reads only what changed since the last whole look, however many threads there are", async () => {
  const { t3, put, ask, canvas, start, state } = await setup();
  const longAgo = 1_700_000_000_000;
  for (let i = 0; i < 60; i++) put(`t${i}`, { updatedAtMs: longAgo + i * 1_000 });
  put("t1", { asks: { questions: ["q1"], approval: null }, updatedAtMs: longAgo });
  state.rowsToAPage = 25;
  const app = start();
  const scope = canvas("Launch");
  for (const id of ["t1", "t2"]) await app.link(scope, id);
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });

  const lists = async () => {
    t3.calls.length = 0;
    await app.waits.look();
    return t3.calls.filter((call) => call.tool === "t3_thread_list").length;
  };
  put("t59");
  await lists();
  t3.calls.length = 0;
  await app.waits.look();
  expect(t3.calls.map((call) => call.tool)).toEqual(["t3_thread_list"]);
  ask("t2", "q2");
  expect(await lists()).toBe(1);
  expect((await app.read()).waiting).toHaveLength(2);

  // Settled in T3 Code, so it left the list without a word. dohc asks the thread itself in a while.
  put("t1", { settled: true });
  state.aheadMs = 31_000;
  expect(await lists()).toBe(1);
  expect((await app.read()).waiting).toMatchObject([{ requestId: "q2" }]);

  // Another link may be to a thread that hasn't changed in a long time.
  put("t3", { asks: { questions: ["q3"], approval: null }, updatedAtMs: longAgo });
  await app.link(scope, "t3");
  await app.waits.look();
  expect((await app.read()).waiting).toHaveLength(2);
});

it("keeps the wait of a card whose thread is too far down the list to be read again", async () => {
  const { put, canvas, start, state } = await setup();
  put("a", { card: "shown", updatedAtMs: 1_700_000_000_000 });
  put("b", { updatedAtMs: 1_700_000_001_000 });
  for (const id of ["c", "d"]) put(id);
  state.rowsToAPage = 3;
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  state.aheadMs = 31_000;
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: null }], complete: true });
  expect(await app.listed()).toHaveLength(1);
  put("a", { card: null });
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [], complete: true });
});

it("misses no thread that slips between two pages after a restart, and says so when it can't be sure", async () => {
  const { t3, put, ask, canvas, start, state } = await setup();
  // The thread that asks is the first of the second page.
  for (let i = 0; i < 2; i++) put(`other-${i}`);
  ask("a", "q1");
  for (let i = 2; i < 6; i++) put(`other-${i}`);
  const before = start();
  await before.link(canvas("Launch"), "a");
  await before.waits.look();
  before.waits.stop();

  state.rowsToAPage = 4;
  const list = t3.tools.t3_thread_list!;
  // A thread on the first page is settled once that page was read.
  const settles = (times: number) => {
    let next = 5;
    t3.tools.t3_thread_list = (args) => {
      const page = list(args);
      if (args.cursor === undefined && times-- > 0) put(`other-${next--}`, { settled: true });
      return page;
    };
  };
  settles(1);
  const app = start();
  const withdraw = vi.spyOn(app.notices, "withdraw");
  await app.waits.look();
  expect(await app.read()).toMatchObject({ waiting: [{ requestId: "q1" }], complete: true });
  app.waits.stop();

  for (let i = 2; i < 6; i++) put(`other-${i}`, { settled: false });
  settles(3);
  const busy = start();
  const alsoWithdraw = vi.spyOn(busy.notices, "withdraw");
  await busy.waits.look();
  expect(await busy.read()).toMatchObject({ waiting: [], complete: false });
  for (const spy of [withdraw, alsoWithdraw, app.post, busy.post])
    expect(spy).not.toHaveBeenCalled();
});

it("posts nothing for a question when the Room that told of it is first to see its answer", async () => {
  const { ask, canvas, start, state } = await setup();
  ask("a", "q1");
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set(["q1"]) };
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  state.aheadMs = 31_000;
  ask("a");
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set() };
  app.waits.roomChanged("home");
  await app.read();
  await app.waits.look();
  expect(app.post).not.toHaveBeenCalled();
});

it("leaves a question to its Room while the Room looks again after a newer message", async () => {
  const { ask, canvas, start, state } = await setup();
  ask("a", "q1");
  state.roomThreads = { following: new Map([["a", 0]]), telling: new Set(["q1"]) };
  const app = start();
  await app.link(canvas("Launch"), "a");
  await app.waits.look();
  state.aheadMs = 60_000;
  state.roomThreads = {
    following: new Map([["a", Date.now() + state.aheadMs]]),
    telling: new Set(),
  };
  await app.waits.look();
  expect(app.post).not.toHaveBeenCalled();
  state.aheadMs = 120_000;
  await app.waits.look();
  expect(await app.listed()).toHaveLength(1);
});

it("posts nothing once the thread is unlinked, though dohc was about to", async () => {
  const { ask, canvas, start, state, context } = await setup();
  ask("a", "q1");
  const app = start();
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  state.holdNotices = held;
  const target = await app.link(canvas("Launch"), "a");
  await vi.waitFor(() => expect(state.holdNotices).toBeNull());
  await app.handlers.unlinkCanvasThread(target, context);
  answer();
  await app.waits.look();
  expect(app.post).not.toHaveBeenCalled();
});

it("takes the Notice of an unlinked thread back at once, though T3 Code is stalled", async () => {
  const { t3, ask, canvas, start, context } = await setup();
  ask("a", "q1");
  const app = start();
  const target = await app.link(canvas("Launch"), "a");
  await app.waits.look();
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  cleanups.push(() => answer());
  const asked = new Promise<void>((resolve) => {
    t3.tools.t3_thread_list = async () => {
      resolve();
      await held;
      return { threads: [], nextCursor: null };
    };
  });
  void app.waits.look();
  await asked;
  await app.handlers.unlinkCanvasThread(target, context);
  await vi.waitFor(async () => expect(await app.listed()).toEqual([]));
});

it("answers a child's question though T3 Code's first page doesn't hold the child", async () => {
  const { put, ask, canvas, start, state, context } = await setup();
  put("parent");
  put("child", { parent: "parent" });
  ask("child", "q1");
  put("other");
  state.rowsToAPage = 1;
  const app = start();
  const target = await app.link(canvas("Launch"), "parent");
  state.rowsToAPage = 2;
  await app.waits.look();
  state.rowsToAPage = 1;
  const answer = (childId: string) =>
    app.handlers.answerCanvasThreadQuestion(
      { ...target, childId, requestId: "q1", answers: { q: "Yes" } },
      context,
    );
  await expect(answer("other")).rejects.toThrow("no longer listed");
  expect(await answer("child")).toEqual({ status: "answered" });
});
