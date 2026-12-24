import { createHash } from "node:crypto";
import { marker } from "@dohc/workspace-contracts/canvas";
import { cutText } from "@dohc/workspace-contracts/names";
import { isNoticeLine, NOTICE_TITLE_MAX_CHARS } from "@dohc/workspace-contracts/relay";
import type { WaitingAgentQuestion, WaitingAgentQuestions } from "../ipc/bridgeContract";
import type { NoticeStore } from "../notices/noticeStore";
import { THREAD_WIDGET_NOTICE_PREFIX } from "../notices/noticeTarget";
import { T3CodeError, type T3CodeThreadActivity } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";
import { bounded } from "./threadStates";
import { each, unlessRefused } from "./threadWork";

// What waits on the person in the threads linked to their canvases, whether or
// not a window shows one. T3 Code sends dohc no signal, so dohc asks: one list
// of every thread that isn't settled answers for all links together, and only a
// thread that list says is waiting is asked about by itself. A question can
// outlive the run that asked it. Main alone knows which thread a link names.
// Nothing here keeps what a question says.

const POLL_MS = 10_000;
// After a look T3 Code did not answer, such as while it is closed.
const POLL_MS_AFTER_FAILURE = 30_000;
const READ_MS = 15_000;
// A waiting thread that T3 Code lists as unchanged is asked again this often.
const CHECK_MS = 30_000;
// A Room that follows the thread has this long to tell of a question itself.
const ROOM_FIRST_MS = 30_000;
const PARENTS_MAX = 5_000;
const ANSWERED_MAX = 500;

export interface WaitLink {
  id: string;
  workspaceId: string;
  canvasId: string;
  threadId: string;
}
/** What waits on the person in the threads a home's Rooms forward to. */
export interface RoomWaits {
  waiting: (WaitingAgentQuestion & { toolThreadId: string })[];
  complete: boolean;
}
/** The threads that have a Room's message in hand, in any home, and the questions a Room has a Notice of. */
export interface RoomThreads {
  following: ReadonlySet<string>;
  telling: ReadonlySet<string>;
}
interface Wait {
  title: string;
  requestId: string | null;
  // Names what waits, so the next question or approval is another wait.
  key: string;
  sinceMs: number;
}
interface Checked {
  runId: string | null;
  updatedAtMs: number;
  atMs: number;
  // The thread and those above it, up to the nearest one that is linked.
  above: string[];
  wait: Wait | null;
}
type Link = WaitLink & { canvas: string };
// `question` is T3 Code's id for it even where the widget can't take the answer.
type Placed = WaitingAgentQuestion & { link: Link; threadId: string; question: string | null };

const hash = (...what: string[]) =>
  createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 32);
// A wait's id names its link, thread and question, the last two as hashes.
const waitId = (link: string, threadId: string, key: string) =>
  `${THREAD_WIDGET_NOTICE_PREFIX}${link}:${hash(threadId)}:${hash(threadId, key)}`;
const partsOf = (noticeId: string) =>
  noticeId.slice(THREAD_WIDGET_NOTICE_PREFIX.length).split(":") as [string, string];
const idsOf = (links: readonly WaitLink[]) => links.map((link) => link.id).join();

// A thread's title is often its first message, so the Notice names the canvas instead.
function noticeTitle(canvas: string, answerable: boolean): string {
  const lead = 'A T3 Code thread on "';
  const rest = answerable ? '" is waiting for your answer' : '" needs you in T3 Code';
  const room = NOTICE_TITLE_MAX_CHARS - lead.length - rest.length;
  const title = lead + cutText(canvas.trim(), room) + rest;
  return canvas.trim() && isNoticeLine(title, NOTICE_TITLE_MAX_CHARS)
    ? title
    : answerable
      ? "A T3 Code thread is waiting for your answer"
      : "A thread needs you in T3 Code";
}

const said = ({ waiting, complete }: WaitingAgentQuestions) => JSON.stringify([waiting, complete]);

export function createThreadWaits(deps: {
  t3: Pick<T3CodeConnection, "activity" | "look" | "thread">;
  /** Every saved link, oldest first. */
  links(): Promise<WaitLink[]>;
  /** Whether the home is the person's own. Null while dohc can't tell, as when they are signed out. */
  owns(workspaceId: string): Promise<boolean | null>;
  /** Null when the canvas is gone. A settled canvas is still there. */
  canvasTitle(link: WaitLink): Promise<string | null>;
  rooms(workspaceId: string): Promise<RoomWaits>;
  roomThreads(): Promise<RoomThreads>;
  notices: Pick<NoticeStore, "postNotice" | "withdraw" | "list">;
  changed(event: WaitingAgentQuestions): void;
  onError?(error: unknown): void;
  nowMs?: () => number;
  pollMs?: number;
}) {
  const { t3, notices } = deps;
  const nowMs = deps.nowMs ?? Date.now;
  const parents = new Map<string, string | null>();
  const checked = new Map<string, Checked>();
  // Questions the person answered here, which T3 Code may list a moment longer.
  const answered = new Set<string>();
  // The links whose home and canvas are the person's own and still here.
  let links: Link[] = [];
  // The links in a home whose owner dohc can't tell now.
  let unknown: ReadonlySet<string> = new Set();
  // The links the last look heard about. None when T3 Code left something out.
  let heard: ReadonlySet<string> = new Set();
  // How often the links or dohc's access changed. A look that began before a change tells nothing.
  let changes = 0;
  let looked = false;
  // Every home a window asked about or that has a link.
  const homes = new Set<string>();
  // The Notices posted and still listed. One from before a restart is `old`
  // until dohc knows whether its thread still waits.
  let posted: Map<string, { createdAtMs: number; old: boolean }> | null = null;
  const sent = new Map<string, string>();
  let revision = 0;
  let stopped = false;
  let again = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: Promise<unknown> = Promise.resolve();
  // One snapshot or change of Notices at a time, so a newer revision never holds older news.
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work);
    last = done.catch(() => undefined);
    return done;
  };

  async function readLinks(workspaceId?: string) {
    const own = new Map<string, boolean | null>();
    const titles = new Map<string, string | null>();
    const here: Link[] = [];
    const unsure = new Set<string>();
    for (const row of await deps.links()) {
      if (workspaceId !== undefined && row.workspaceId !== workspaceId) continue;
      if (!own.has(row.workspaceId)) own.set(row.workspaceId, await deps.owns(row.workspaceId));
      const mine = own.get(row.workspaceId);
      if (mine === null) unsure.add(row.id);
      if (!mine) continue;
      const at = `${row.workspaceId}\n${row.canvasId}`;
      // A canvas dohc can't read now is still there, and the desk says so itself.
      if (!titles.has(at)) titles.set(at, await deps.canvasTitle(row).catch(() => ""));
      const canvas = titles.get(at) ?? null;
      if (canvas !== null) here.push({ ...row, canvas });
    }
    return { here, unsure };
  }

  /** Each wait at the widget that shows it: one in each home, on the first canvas that links its thread. */
  function placed(): Placed[] {
    return [...checked].flatMap(([threadId, { above, wait }]) => {
      if (!wait || (wait.requestId && answered.has(wait.requestId))) return [];
      const at = above.findIndex((id) => links.some((link) => link.threadId === id));
      if (at === -1) return [];
      const first = new Map<string, Link>();
      for (const link of links)
        if (link.threadId === above[at] && !first.has(link.workspaceId))
          first.set(link.workspaceId, link);
      return [...first.values()].map((link) => {
        const id = waitId(link.id, threadId, wait.key);
        return {
          id,
          source: {
            from: "widget" as const,
            canvasId: link.canvasId,
            linkId: link.id,
            ...(at === 1 ? { childId: threadId } : {}),
          },
          title: wait.title,
          // The widget shows a thread and its children. One further down is answered in T3 Code.
          requestId: at > 1 ? null : wait.requestId,
          sinceMs: Math.min(wait.sinceMs, posted?.get(id)?.createdAtMs ?? wait.sinceMs),
          link,
          threadId,
          question: wait.requestId,
        };
      });
    });
  }

  // The thread and those above it, up to one that is linked. Empty when none is, null when T3 Code could not say.
  async function chain(threadId: string, linked: ReadonlySet<string>, signal: AbortSignal) {
    const above: string[] = [];
    for (let at: string | null = threadId; at !== null && !above.includes(at);) {
      above.push(at);
      if (linked.has(at)) return above;
      if (!parents.has(at)) {
        const is = await unlessRefused(t3.look(at, signal));
        if (is instanceof T3CodeError && is.problem !== "thread-gone") return null;
        parents.set(at, is instanceof T3CodeError ? null : is.subagentOf);
      }
      at = parents.get(at) ?? null;
    }
    return [];
  }

  /** Asks T3 Code. Gives the threads that may wait though it did not answer for them. */
  async function read(signal: AbortSignal): Promise<Set<string>> {
    const linked = new Set(links.map((link) => link.threadId));
    if (parents.size > PARENTS_MAX) parents.clear();
    const rows = new Map<string, T3CodeThreadActivity>();
    let cursor: number | undefined;
    do {
      const page = await t3.activity({ projectId: null, cursor }, signal);
      signal.throwIfAborted();
      for (const row of page.threads) {
        rows.set(row.threadId, row);
        parents.set(row.threadId, row.subagentOf);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    // An older T3 Code doesn't say what waits. Asking each thread would cost
    // too much, so dohc says that something may be missing.
    const unsure = new Set(
      [...rows.values()].filter((row) => row.waiting === null).map((row) => row.threadId),
    );
    const ask = [...rows.values()].filter((row) => row.waiting);
    const asked = new Set(ask.map((row) => row.threadId));
    // A wait that left the list is over only once its own thread says so. A
    // thread can slip between two pages.
    const left = [...checked].filter(([id, { wait }]) => wait && !asked.has(id));
    const check = async (threadId: string, row: T3CodeThreadActivity | undefined) => {
      const above = await chain(threadId, linked, signal);
      signal.throwIfAborted();
      if (!above) {
        unsure.add(threadId);
        return;
      }
      if (!above.length) {
        checked.delete(threadId);
        return;
      }
      const was = checked.get(threadId);
      const runId = row?.runId ?? null;
      const updatedAtMs = row?.updatedAtMs ?? 0;
      if (
        was &&
        row &&
        was.runId === runId &&
        was.updatedAtMs === updatedAtMs &&
        nowMs() - was.atMs < CHECK_MS
      ) {
        was.above = above;
        return;
      }
      const is = await unlessRefused(t3.thread(threadId, signal));
      signal.throwIfAborted();
      if (is instanceof T3CodeError) {
        // A refusal doesn't say that the person answered.
        if (is.problem === "thread-gone") checked.delete(threadId);
        else unsure.add(threadId);
        return;
      }
      const waits =
        is.waitingOnPerson && !is.closed && !(is.questionId && answered.has(is.questionId));
      const key = is.questionId ?? is.waitingItemId ?? `run:${is.activeRunId}`;
      checked.set(threadId, {
        runId,
        updatedAtMs,
        atMs: nowMs(),
        above,
        wait: waits
          ? {
              title: is.title,
              requestId: is.questionId,
              key,
              sinceMs: was?.wait?.key === key ? was.wait.sinceMs : nowMs(),
            }
          : null,
      });
    };
    await each(ask, (row) => check(row.threadId, row));
    await each(left, ([threadId]) => check(threadId, undefined));
    for (const [threadId, { wait }] of checked)
      if (!wait && !asked.has(threadId)) checked.delete(threadId);
    return unsure;
  }

  /** Posts and withdraws Notices to match what waits. `unsure` holds the threads that may still wait, or null for any of them. */
  async function notice(unsure: ReadonlySet<string> | null) {
    posted ??= new Map(
      (await notices.list()).notices
        .filter(
          (row) => row.store === "local" && row.noticeId.startsWith(THREAD_WIDGET_NOTICE_PREFIX),
        )
        .map((row) => [row.noticeId, { createdAtMs: row.createdAtMs, old: true }]),
    );
    const maybe = unsure && new Set([...unsure].map((threadId) => hash(threadId)));
    const waits = new Map<string, Placed>();
    const threads = new Set<string>();
    const { following, telling } = await deps.roomThreads();
    for (const wait of placed()) {
      // A Room's own Notice tells of a question there, and names its agent. One
      // that can't be checked never does, so it only goes first.
      const room =
        wait.question !== null &&
        (telling.has(wait.question) ||
          (following.has(wait.threadId) &&
            !posted.has(wait.id) &&
            nowMs() - wait.sinceMs < ROOM_FIRST_MS));
      // A thread linked in two homes is told of once.
      if (room || threads.has(wait.threadId)) continue;
      threads.add(wait.threadId);
      waits.set(wait.id, wait);
    }
    for (const [id, was] of posted) {
      const [linkId, thread] = partsOf(id);
      const mayWait =
        unknown.has(linkId) ||
        (links.some((link) => link.id === linkId) && (!maybe || maybe.has(thread)));
      if (waits.has(id)) was.old = false;
      else if (!was.old || !mayWait) {
        // The same wait can come back, as when an unlink is undone.
        await notices.withdraw(id, { mayReturn: true });
        posted.delete(id);
      }
    }
    for (const [id, wait] of waits) {
      if (posted.has(id)) continue;
      const { link } = wait;
      await notices.postNotice({
        workspaceId: link.workspaceId,
        noticeId: id,
        kind: "agent-run",
        title: noticeTitle(link.canvas, wait.requestId !== null),
        body: "",
        target: { path: marker(link.canvasId), record: link.id },
        onlyHere: true,
      });
      posted.set(id, { createdAtMs: nowMs(), old: false });
    }
  }

  async function snapshot(workspaceId: string): Promise<WaitingAgentQuestions> {
    const own = await deps.owns(workspaceId);
    const room = own ? await deps.rooms(workspaceId) : null;
    // The links as saved now, so one that no look has covered is never passed over.
    const saved = room && (await readLinks(workspaceId).catch(() => null));
    revision += 1;
    // Only a person's own home has threads that wait on them.
    if (!room) return { workspaceId, revision, waiting: [], complete: own === false };
    const rooms = room.waiting.filter((wait) => !answered.has(wait.requestId ?? ""));
    const told = new Set(rooms.map((wait) => wait.requestId));
    const widgets = placed().filter(
      (wait) =>
        wait.link.workspaceId === workspaceId &&
        (wait.question === null || !told.has(wait.question)),
    );
    const shown = new Set(widgets.map((wait) => wait.threadId));
    const waiting = [...widgets, ...rooms.filter((wait) => !shown.has(wait.toolThreadId))].map(
      ({ id, source, title, requestId, sinceMs }) => ({
        id,
        source,
        title,
        requestId,
        sinceMs,
      }),
    );
    waiting.sort((a, b) => a.sinceMs - b.sinceMs || a.id.localeCompare(b.id));
    return {
      workspaceId,
      revision,
      waiting,
      complete: room.complete && !!saved && saved.here.every((link) => heard.has(link.id)),
    };
  }

  const publish = (workspaceId: string) =>
    inOrder(async () => {
      const event = await snapshot(workspaceId);
      const now = said(event);
      if (stopped || sent.get(workspaceId) === now) return;
      sent.set(workspaceId, now);
      deps.changed(event);
    });
  async function publishAll() {
    for (const workspaceId of homes) await publish(workspaceId);
  }

  /** Looks once. Returns how long until the next look, or null when nothing is linked. */
  async function look(): Promise<number | null> {
    const change = changes;
    const settle = async (unsure: ReadonlySet<string> | null) => {
      await inOrder(() => notice(unsure));
      await publishAll();
    };
    const { here, unsure } = await readLinks();
    // The look that follows a change tells.
    if (stopped || change !== changes) return null;
    links = here;
    unknown = unsure;
    // A link that went and comes back must be heard about again.
    heard = new Set(links.flatMap(({ id }) => (heard.has(id) ? [id] : [])));
    looked = true;
    for (const link of links) homes.add(link.workspaceId);
    // What the person unlinked or answered goes at once, before T3 Code is asked.
    let went = false;
    for (const [threadId, { above, wait }] of checked)
      if (
        !above.some((id) => links.some((link) => link.threadId === id)) ||
        (wait?.requestId && answered.has(wait.requestId))
      ) {
        checked.delete(threadId);
        went = true;
      }
    if (!links.length) {
      await settle(new Set());
      return unknown.size ? POLL_MS_AFTER_FAILURE : null;
    }
    if (went) await settle(null);
    let whole = false;
    let maybe: ReadonlySet<string> | null = null;
    try {
      maybe = await bounded(read, READ_MS);
      whole = !maybe.size;
    } catch (error) {
      if (error instanceof T3CodeError && error.problem === "not-allowed") {
        // The person took dohc's access away or it ran out, so dohc can't tell when a wait ends.
        checked.clear();
        maybe = new Set();
      } else if (!(error instanceof T3CodeError) || error.problem === "unexpected")
        deps.onError?.(error);
    }
    heard = new Set(whole ? links.map((link) => link.id) : []);
    if (stopped || change !== changes) return null;
    await settle(maybe);
    return whole ? (deps.pollMs ?? POLL_MS) : POLL_MS_AFTER_FAILURE;
  }

  function run(): Promise<void> {
    again = true;
    if (running || stopped) return running ?? Promise.resolve();
    clearTimeout(timer);
    timer = undefined;
    running = (async () => {
      let next: number | null = null;
      while (again && !stopped) {
        again = false;
        try {
          next = await look();
        } catch (error) {
          heard = new Set();
          next = POLL_MS_AFTER_FAILURE;
          deps.onError?.(error);
          await publishAll().catch((failure: unknown) => deps.onError?.(failure));
        }
      }
      running = null;
      if (next === null || stopped) return;
      timer = setTimeout(() => void run(), next);
      timer.unref?.();
    })();
    return running;
  }

  /** Looks now, then keeps looking while anything is linked. Call it when the links or dohc's access change. */
  function lookNow(): Promise<void> {
    changes += 1;
    return run();
  }
  /** Looks if other links count now, as when a home opens or a canvas comes back. Costs T3 Code nothing otherwise. */
  async function resume(): Promise<void> {
    await running;
    const now = looked ? await readLinks().catch(() => null) : null;
    if (!now || idsOf(now.here) !== idsOf(links)) await lookNow();
  }

  return {
    look: lookNow,
    resume,
    /** The person answered this question here, so it waits no longer. */
    answered(requestId: string): void {
      answered.add(requestId);
      if (answered.size > ANSWERED_MAX) answered.delete(answered.values().next().value!);
      void run();
    },
    /** A home's Room lines changed, so a Room may tell now of what a widget's Notice told. */
    roomChanged(workspaceId: string): void {
      inOrder(async () => {
        if (looked && !stopped) await notice(null);
      })
        .then(() => publish(workspaceId))
        .catch((error: unknown) => deps.onError?.(error));
    },
    read(workspaceId: string): Promise<WaitingAgentQuestions> {
      homes.add(workspaceId);
      void resume();
      return inOrder(async () => {
        const event = await snapshot(workspaceId);
        // A window that read something else than was last sent is told of the next look either way.
        if (sent.get(workspaceId) !== said(event)) sent.delete(workspaceId);
        return event;
      });
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
