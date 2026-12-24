import { createHash } from "node:crypto";
import { marker } from "@dohc/workspace-contracts/canvas";
import { cutText } from "@dohc/workspace-contracts/names";
import { isNoticeLine, NOTICE_TITLE_MAX_CHARS } from "@dohc/workspace-contracts/relay";
import type { WaitingAgentQuestion, WaitingAgentQuestions } from "../ipc/bridgeContract";
import type { NoticeStore } from "../notices/noticeStore";
import { THREAD_WIDGET_NOTICE_PREFIX } from "../notices/noticeTarget";
import { T3CodeError, type T3CodeThreadActivity } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";
import { each, unlessRefused } from "./threadWork";

// What waits on the person in the threads linked to their canvases, whether or
// not a window shows one. T3 Code sends dohc no signal, so dohc asks: one list
// of every thread with an open run answers for all links together, and only a
// thread that list says is waiting is asked about by itself. Main alone knows
// which thread a link names. Nothing here keeps what a question says.

const POLL_MS = 10_000;
// After a look T3 Code did not answer, such as while it is closed.
const POLL_MS_AFTER_FAILURE = 30_000;
const READ_MS = 15_000;
// A waiting thread that T3 Code lists as unchanged is asked again this often.
const CHECK_MS = 30_000;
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
  /** Every thread that has a Room's message in hand. A question there is the Room's to tell of. */
  toolThreadIds: ReadonlySet<string>;
  complete: boolean;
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
type Placed = WaitingAgentQuestion & { workspaceId: string; threadId: string; canvas: string };

const linkOf = (noticeId: string) =>
  noticeId.slice(THREAD_WIDGET_NOTICE_PREFIX.length).split(":")[0];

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
  owns(workspaceId: string): Promise<boolean>;
  /** Null when the canvas is gone. A settled canvas is still there. */
  canvasTitle(link: WaitLink): Promise<string | null>;
  rooms(workspaceId: string): Promise<RoomWaits>;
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
  let links: (WaitLink & { canvas: string })[] = [];
  // Whether the last look heard about every linked thread, and whether the links may have changed since.
  let whole = false;
  let stale = false;
  let looked = false;
  // The Notices posted and still listed. One from before a restart is `old`
  // until dohc knows whether its thread still waits.
  let posted: Map<string, { createdAtMs: number; old: boolean }> | null = null;
  const sent = new Map<string, string>();
  let revision = 0;
  let stopped = false;
  let again = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function readLinks() {
    const rows = await deps.links();
    const own = new Map<string, boolean>();
    const titles = new Map<string, string | null>();
    const here: typeof links = [];
    for (const row of rows) {
      if (!own.has(row.workspaceId)) own.set(row.workspaceId, await deps.owns(row.workspaceId));
      if (!own.get(row.workspaceId)) continue;
      const at = `${row.workspaceId}\n${row.canvasId}`;
      if (!titles.has(at)) titles.set(at, await deps.canvasTitle(row));
      const canvas = titles.get(at) ?? null;
      if (canvas !== null) here.push({ ...row, canvas });
    }
    return here;
  }

  /** Each wait at the widget that shows it: one in each home, on the first canvas that links its thread. */
  function placed(): Placed[] {
    return [...checked].flatMap(([threadId, { above, wait }]) => {
      if (!wait) return [];
      const at = above.findIndex((id) => links.some((link) => link.threadId === id));
      if (at === -1) return [];
      const homes = new Map<string, (typeof links)[number]>();
      for (const link of links)
        if (link.threadId === above[at] && !homes.has(link.workspaceId))
          homes.set(link.workspaceId, link);
      const hash = createHash("sha256")
        .update(JSON.stringify([threadId, wait.key]))
        .digest("hex")
        .slice(0, 40);
      return [...homes.values()].map((link) => {
        const id = `${THREAD_WIDGET_NOTICE_PREFIX}${link.id}:${hash}`;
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
          workspaceId: link.workspaceId,
          threadId,
          canvas: link.canvas,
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

  /** Asks T3 Code. Says whether it answered for every linked thread. */
  async function read(signal: AbortSignal): Promise<boolean> {
    const linked = new Set(links.map((link) => link.threadId));
    if (parents.size > PARENTS_MAX) parents.clear();
    const rows = new Map<string, T3CodeThreadActivity>();
    let cursor: number | undefined;
    do {
      const page = await t3.activity({ projectId: null, atWork: true, cursor }, signal);
      for (const row of page.threads) {
        rows.set(row.threadId, row);
        parents.set(row.threadId, row.subagentOf);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    let all = true;
    const ask = [...rows.values()].filter((row) => row.waiting !== false);
    const asked = new Set(ask.map((row) => row.threadId));
    // A wait that left the list is over only once its own thread says so. A
    // thread can slip between two pages.
    const left = [...checked].filter(([id, { wait }]) => wait && !asked.has(id));
    const check = async (threadId: string, row: T3CodeThreadActivity | undefined) => {
      const above = await chain(threadId, linked, signal);
      if (!above) {
        all = false;
        return;
      }
      if (!above.length) {
        checked.delete(threadId);
        return;
      }
      const was = checked.get(threadId);
      const runId = row?.runId ?? null;
      const updatedAtMs = row?.updatedAtMs ?? 0;
      if (was && row && was.runId === runId && nowMs() - was.atMs < CHECK_MS) {
        // A T3 Code that doesn't say what waits is asked by the clock alone.
        if (row.waiting === null || was.updatedAtMs === updatedAtMs) {
          was.above = above;
          return;
        }
      }
      const is = await unlessRefused(t3.thread(threadId, signal));
      if (is instanceof T3CodeError) {
        // A refusal doesn't say that the person answered.
        if (is.problem === "thread-gone") checked.delete(threadId);
        else all = false;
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
    return all;
  }

  /** Posts and withdraws Notices to match what waits. `sure` when nothing that waits can be missing. */
  async function notice(sure: boolean) {
    posted ??= new Map(
      (await notices.list()).notices
        .filter(
          (row) => row.store === "local" && row.noticeId.startsWith(THREAD_WIDGET_NOTICE_PREFIX),
        )
        .map((row) => [row.noticeId, { createdAtMs: row.createdAtMs, old: true }]),
    );
    const waits = new Map<string, Placed>();
    const threads = new Set<string>();
    const rooms = new Map<string, RoomWaits>();
    for (const wait of placed()) {
      if (!rooms.has(wait.workspaceId))
        rooms.set(wait.workspaceId, await deps.rooms(wait.workspaceId));
      // A Room's own Notice tells of a question there, and names its agent. A
      // thread linked in two homes is told of once.
      const inRoom = rooms.get(wait.workspaceId)!.toolThreadIds.has(wait.threadId);
      if ((inRoom && wait.requestId !== null) || threads.has(wait.threadId)) continue;
      threads.add(wait.threadId);
      waits.set(wait.id, wait);
    }
    for (const [id, was] of posted) {
      if (waits.has(id)) was.old = false;
      else if (!was.old || sure || !links.some((link) => link.id === linkOf(id))) {
        await notices.withdraw(id);
        posted.delete(id);
      }
    }
    for (const [id, wait] of waits) {
      if (posted.has(id) || wait.source.from !== "widget") continue;
      await notices.postNotice({
        workspaceId: wait.workspaceId,
        noticeId: id,
        kind: "agent-run",
        title: noticeTitle(wait.canvas, wait.requestId !== null),
        body: "",
        target: { path: marker(wait.source.canvasId), record: wait.source.linkId },
        onlyHere: true,
      });
      posted.set(id, { createdAtMs: nowMs(), old: false });
    }
  }

  async function snapshot(workspaceId: string): Promise<WaitingAgentQuestions> {
    const own = await deps.owns(workspaceId);
    const room = own ? await deps.rooms(workspaceId) : null;
    revision += 1;
    // Only a person's own home has threads that wait on them.
    if (!room) return { workspaceId, revision, waiting: [], complete: true };
    const told = new Set(
      room.waiting.filter((wait) => wait.requestId !== null).map((wait) => wait.toolThreadId),
    );
    const widgets = placed().filter(
      (wait) => wait.workspaceId === workspaceId && !told.has(wait.threadId),
    );
    const shown = new Set(widgets.map((wait) => wait.threadId));
    const waiting = [
      ...widgets,
      ...room.waiting.filter((wait) => !shown.has(wait.toolThreadId)),
    ].map(({ id, source, title, requestId, sinceMs }) => ({
      id,
      source,
      title,
      requestId,
      sinceMs,
    }));
    waiting.sort((a, b) => a.sinceMs - b.sinceMs || a.id.localeCompare(b.id));
    const linked = links.some((link) => link.workspaceId === workspaceId);
    return {
      workspaceId,
      revision,
      waiting,
      complete: room.complete && looked && !stale && (whole || !linked),
    };
  }

  async function publish(workspaceId: string) {
    const event = await snapshot(workspaceId);
    const now = said(event);
    if (stopped || sent.get(workspaceId) === now) return;
    sent.set(workspaceId, now);
    deps.changed(event);
  }

  /** Looks once. Returns how long until the next look, or null when nothing is linked. */
  async function look(): Promise<number | null> {
    const homes = new Set(links.map((link) => link.workspaceId));
    const settle = async (sure: boolean) => {
      await notice(sure);
      for (const link of links) homes.add(link.workspaceId);
      for (const workspaceId of homes) await publish(workspaceId);
    };
    links = await readLinks();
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
      whole = looked = true;
      await settle(true);
      return null;
    }
    if (went) await settle(false);
    let denied = false;
    try {
      whole = await read(AbortSignal.timeout(READ_MS));
    } catch (error) {
      whole = false;
      // The person took dohc's access away, so dohc can't tell when a wait ends.
      denied = error instanceof T3CodeError && error.problem === "not-allowed";
      if (denied) checked.clear();
      else if (!(error instanceof T3CodeError) || error.problem === "unexpected")
        deps.onError?.(error);
    }
    looked = true;
    await settle(whole || denied);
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
        stale = false;
        try {
          next = await look();
        } catch (error) {
          whole = false;
          next = POLL_MS_AFTER_FAILURE;
          deps.onError?.(error);
        }
      }
      running = null;
      if (next === null || stopped) return;
      timer = setTimeout(() => void run(), next);
      timer.unref?.();
    })();
    return running;
  }

  return {
    /** Looks now, then keeps looking while anything is linked. Call it when the links or dohc's access change. */
    look(): Promise<void> {
      stale = true;
      return run();
    },
    /** Starts looking again if nothing was linked before, as when a home opens or a canvas comes back. */
    resume(): void {
      if (timer === undefined) void run();
    },
    /** The person answered this question here, so it waits no longer. */
    answered(requestId: string): void {
      answered.add(requestId);
      if (answered.size > ANSWERED_MAX) answered.delete(answered.values().next().value!);
      void run();
    },
    /** A home's Room lines changed. */
    roomChanged(workspaceId: string): void {
      publish(workspaceId).catch((error: unknown) => deps.onError?.(error));
    },
    async read(workspaceId: string): Promise<WaitingAgentQuestions> {
      const event = await snapshot(workspaceId);
      // A window that read something else than was last sent is told of the next look either way.
      if (sent.get(workspaceId) !== said(event)) sent.delete(workspaceId);
      return event;
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
