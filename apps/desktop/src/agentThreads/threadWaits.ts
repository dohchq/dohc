import { createHash } from "node:crypto";
import { marker } from "@dohc/workspace-contracts/canvas";
import { cutText } from "@dohc/workspace-contracts/names";
import { isNoticeLine, NOTICE_TITLE_MAX_CHARS } from "@dohc/workspace-contracts/relay";
import type { WaitingAgentQuestion, WaitingAgentQuestions } from "../ipc/contracts/agentThreads";
import type { NoticeStore } from "../notices/noticeStore";
import { THREAD_WIDGET_NOTICE_PREFIX } from "../notices/noticeTarget";
import { T3CodeError, type T3CodeAnswered, type T3CodeThreadActivity } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";
import { bounded } from "./threadStates";
import { each, unlessRefused } from "./threadWork";

// What waits on the person in the threads linked to their canvases, whether or
// not a window shows one. T3 Code sends dohc no signal, so dohc asks: one list
// of the threads that aren't settled answers for all links together, and only a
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
// T3 Code's clock can put two changes this far out of order.
const SLACK_MS = 60_000;
// How often dohc starts a list again that moved while it was read.
const LIST_TRIES = 3;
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
/** The threads that have a Room's message in hand, in any home, with when the newest went there, and the questions a Room has a Notice of. */
export interface RoomThreads {
  following: ReadonlyMap<string, number>;
  telling: ReadonlySet<string>;
}
interface Wait {
  title: string;
  requestId: string | null;
  // Names what waits, as a hash, so the next question or approval is another wait.
  mark: string;
  sinceMs: number;
}
interface Checked {
  runId: string | null;
  updatedAtMs: number;
  atMs: number;
  // The thread and those above it, up to the nearest one that is linked, or to
  // the top while more than one home has links.
  above: string[];
  wait: Wait | null;
}
type Link = WaitLink & { canvas: string };
// `question` is T3 Code's id for it even where the widget can't take the answer.
type Placed = WaitingAgentQuestion & { link: Link; threadId: string; question: string | null };

const hash = (...what: string[]) =>
  createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 32);
// A wait's id names its link, thread and question, the last two as hashes.
const waitId = (link: string, threadId: string, mark: string) =>
  `${THREAD_WIDGET_NOTICE_PREFIX}${link}:${hash(threadId)}:${mark}`;
const partsOf = (noticeId: string) =>
  noticeId.slice(THREAD_WIDGET_NOTICE_PREFIX.length).split(":") as [string, string, string];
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
  const isAnswered = (wait: Wait | null) => !!wait?.requestId && answered.has(wait.requestId);
  // Threads the last look's list said wait, though their own newest activity showed nothing.
  let unseen: ReadonlySet<string> = new Set();
  // The links whose home and canvas are the person's own and still here.
  let links: Link[] = [];
  // The links in a home whose owner dohc can't tell now, with the thread of each.
  let unknown: ReadonlyMap<string, string> = new Map();
  // The links the last look heard about. None when T3 Code left something out.
  let heard: ReadonlySet<string> = new Set();
  // How often the links or dohc's access changed. A look that began before a change tells nothing.
  let changes = 0;
  let looked = false;
  // When the newest activity was that the last look heard about. Null when the
  // next one has to go through every thread.
  let newest: number | null = null;
  let reading = new AbortController();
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
    const unsure = new Map<string, string>();
    for (const row of await deps.links()) {
      if (workspaceId !== undefined && row.workspaceId !== workspaceId) continue;
      if (!own.has(row.workspaceId)) own.set(row.workspaceId, await deps.owns(row.workspaceId));
      const mine = own.get(row.workspaceId);
      if (mine === null) unsure.set(row.id, row.threadId);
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
      if (!wait || isAnswered(wait)) return [];
      // Each home shows it at its own nearest link.
      const first = new Map<string, { link: Link; at: number }>();
      for (const [at, id] of above.entries())
        for (const link of links)
          if (link.threadId === id && !first.has(link.workspaceId))
            first.set(link.workspaceId, { link, at });
      return [...first.values()].map(({ link, at }) => {
        const id = waitId(link.id, threadId, wait.mark);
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

  /** Something may wait that dohc doesn't know of, and only a look through every thread tells. */
  function doubt() {
    heard = new Set();
    newest = null;
  }

  async function listedNotices() {
    posted ??= new Map(
      (await notices.list()).notices
        .filter(
          (row) => row.store === "local" && row.noticeId.startsWith(THREAD_WIDGET_NOTICE_PREFIX),
        )
        .map((row) => [row.noticeId, { createdAtMs: row.createdAtMs, old: true }]),
    );
    return posted;
  }

  /** The hash that names what waits in a thread which shows nothing: the one its Notice from before a restart has, if any. */
  function markOfUnseen({ threadId, updatedAtMs }: T3CodeThreadActivity): string {
    const thread = hash(threadId);
    for (const id of posted?.keys() ?? []) {
      const [, of, mark] = partsOf(id);
      if (of === thread) return mark;
    }
    return hash(threadId, `unseen:${updatedAtMs}`);
  }

  /** The hashes of the threads a link stands for: its own, and those under it that T3 Code listed. */
  function linkedHashes(): Set<string> {
    const linked = new Set(links.map((link) => link.threadId));
    const under = (threadId: string) => {
      const seen = new Set<string>();
      for (let at: string | null = threadId; at !== null && !seen.has(at);) {
        if (linked.has(at)) return true;
        seen.add(at);
        at = parents.get(at) ?? null;
      }
      return false;
    };
    return new Set([...linked, ...[...parents.keys()].filter(under)].map((id) => hash(id)));
  }

  const lookAt = (threadId: string, signal: AbortSignal) =>
    unlessRefused(t3.look(threadId, signal));

  // The thread and those above it: up to one that is linked, or to the top
  // while more than one home has links. Empty when none is linked, and not
  // `sure` when T3 Code could not say what is further up.
  async function chain(
    threadId: string,
    linked: ReadonlySet<string>,
    lookUp: (threadId: string) => ReturnType<typeof lookAt>,
  ) {
    const toTop = links.some((link) => link.workspaceId !== links[0]?.workspaceId);
    const above: string[] = [];
    let sure = true;
    for (let at: string | null = threadId; at !== null && !above.includes(at);) {
      above.push(at);
      if (linked.has(at) && !toTop) break;
      if (!parents.has(at)) {
        const is = await lookUp(at);
        if (is instanceof T3CodeError && is.problem !== "thread-gone") {
          sure = false;
          break;
        }
        parents.set(at, is instanceof T3CodeError ? null : is.subagentOf);
      }
      at = parents.get(at) ?? null;
    }
    return { above: above.some((id) => linked.has(id)) ? above : [], sure };
  }

  /**
   * The threads that aren't settled. T3 Code lists the newest activity first,
   * and anything that happens in a thread counts, so after a whole look only
   * those that changed since are read. Null when the list kept moving.
   */
  async function list(signal: AbortSignal) {
    const since = newest === null ? null : newest - SLACK_MS;
    for (let tries = 0; tries < LIST_TRIES; tries++) {
      const rows = new Map<string, T3CodeThreadActivity>();
      let cursor: number | undefined;
      let last: string | undefined;
      for (;;) {
        const page = await t3.activity({ projectId: null, cursor }, signal);
        signal.throwIfAborted();
        // Each page starts with the last thread of the one before. If it
        // doesn't, the list moved and a thread may have slipped by.
        if (last !== undefined && page.threads[0]?.threadId !== last) break;
        for (const row of page.threads) rows.set(row.threadId, row);
        const end = page.threads.at(-1);
        if (page.nextCursor === null) return { rows, all: true };
        if (end && since !== null && end.updatedAtMs < since) return { rows, all: false };
        const next = page.nextCursor - 1;
        if (!end || next <= (cursor ?? 0)) return null;
        cursor = next;
        last = end.threadId;
      }
    }
    return null;
  }

  /** Asks T3 Code. Gives the threads that may wait though it did not answer for them, or null when any may. */
  async function read(signal: AbortSignal) {
    const linked = new Set(links.map((link) => link.threadId));
    const listed = await list(signal);
    if (!listed) return null;
    const { rows, all } = listed;
    if (parents.size > PARENTS_MAX) parents.clear();
    let newest: number | null = null;
    for (const row of rows.values()) {
      parents.set(row.threadId, row.subagentOf);
      newest = Math.max(newest ?? 0, row.updatedAtMs);
    }

    // An older T3 Code doesn't say what waits. Asking each thread would cost
    // too much, so dohc says that something may be missing.
    const unsure = new Set(
      [...rows.values()].filter((row) => row.waiting === null).map((row) => row.threadId),
    );
    const ask = [...rows.values()].filter((row) => row.waiting);
    const asked = new Set(ask.map((row) => row.threadId));
    const nothing = new Set<string>();
    let sure = true;
    const cannotTell = (threadId: string) => {
      unsure.add(threadId);
      doubt();
    };
    // A wait the list doesn't name is over only once its own thread says so.
    // One that wasn't reached has not changed, unless its thread was settled.
    const left = [...checked].filter(
      ([id, { wait, atMs }]) =>
        wait && !asked.has(id) && (all || rows.has(id) || nowMs() - atMs >= CHECK_MS),
    );
    // Threads that share a parent ask about it once a look, also when T3 Code refuses.
    const lookedUp = new Map<string, ReturnType<typeof lookAt>>();
    const lookUp = (threadId: string) => {
      const asked = lookedUp.get(threadId) ?? lookAt(threadId, signal);
      lookedUp.set(threadId, asked);
      return asked;
    };
    const check = async (threadId: string, row: T3CodeThreadActivity | undefined) => {
      const { above, sure: whole } = await chain(threadId, linked, lookUp);
      signal.throwIfAborted();
      if (!whole) {
        if (!above.length) return cannotTell(threadId);
        // It waits at the link dohc found. Another home may have one further up.
        sure = false;
        doubt();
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
        else cannotTell(threadId);
        return;
      }
      // Only the list tells a card that asks to link something from one the
      // thread went on without. A thread it didn't reach is as it was.
      const listed = row !== undefined || (!all && !rows.has(threadId));
      let mark: string | null = null;
      if (is.waitingOnPerson || (listed && is.waitingItemId))
        mark = hash(threadId, is.questionId ?? is.waitingItemId ?? `run:${is.activeRunId}`);
      // The thread can go on until a card or a private box isn't among its newest activity.
      else if (listed && was?.wait?.requestId === null) mark = was.wait.mark;
      else if (row && unseen.has(threadId)) mark = markOfUnseen(row);
      if (!is.closed && ((row && !mark) || (is.questionId && answered.has(is.questionId)))) {
        // It was answered just now, or something waits that dohc can't see. The
        // next look tells which.
        if (!mark) nothing.add(threadId);
        checked.delete(threadId);
        return cannotTell(threadId);
      }
      checked.set(threadId, {
        runId,
        updatedAtMs,
        atMs: nowMs(),
        above,
        wait:
          mark && !is.closed
            ? {
                title: is.title,
                requestId: is.questionId,
                mark,
                sinceMs: was?.wait?.mark === mark ? was.wait.sinceMs : nowMs(),
              }
            : null,
      });
    };
    await each(ask, (row) => check(row.threadId, row));
    await each(left, ([threadId]) => check(threadId, undefined));
    for (const [threadId, { wait }] of checked)
      if (!wait && !asked.has(threadId)) checked.delete(threadId);
    return { unsure, newest, nothing, sure };
  }

  /**
   * Withdraws the Notices of what no longer waits, and posts one for each new
   * wait. `unsure` holds the threads that may still wait. It is null when T3
   * Code wasn't just asked, so any may, and nothing is posted. A change of the
   * links ends it, and the look that follows does the rest.
   */
  async function notice(unsure: ReadonlySet<string> | null, change: number) {
    const over = () => stopped || change !== changes;
    const posted = await listedNotices();
    const maybe = unsure && new Set([...unsure].map((threadId) => hash(threadId)));
    const waits = new Map<string, Placed>();
    const threads = new Set<string>();
    const { following, telling } = await deps.roomThreads();
    for (const wait of placed()) {
      // A Room's own Notice tells of a question there, and names its agent. One
      // that can't be checked never does, so it only goes first.
      const sent = following.get(wait.threadId);
      const room =
        wait.question !== null &&
        (telling.has(wait.question) ||
          (sent !== undefined &&
            !posted.has(wait.id) &&
            nowMs() - Math.max(wait.sinceMs, sent) < ROOM_FIRST_MS));
      // A thread linked in two homes is told of once.
      if (room || threads.has(wait.threadId)) continue;
      threads.add(wait.threadId);
      waits.set(wait.id, wait);
    }
    const same = (one: string, other: string) =>
      partsOf(one).slice(1).join() === partsOf(other).slice(1).join();
    // A home whose owner dohc can't tell now keeps its Notices, unless a link here tells of the thread too.
    // T3 Code no longer lists a settled child, so a link here to its parent stands for it too.
    const here = unknown.size ? linkedHashes() : null;
    for (const [id, was] of posted) {
      if (over()) return;
      const [linkId, thread] = partsOf(id);
      const from = unknown.get(linkId);
      const kept = from !== undefined;
      const mayWait =
        links.some((link) => link.id === linkId) ||
        (kept && (here?.has(thread) || here?.has(hash(from))))
          ? !maybe || maybe.has(thread)
          : kept;
      if (waits.has(id) || (kept && [...waits.keys()].some((wait) => same(wait, id))))
        was.old = false;
      else if (!was.old || !mayWait) {
        // The same wait can come back, as when an unlink is undone.
        await notices.withdraw(id, { mayReturn: true });
        posted.delete(id);
      }
    }
    for (const [id, wait] of waits) {
      if (over() || !unsure) return;
      if (posted.has(id) || unsure.has(wait.threadId)) continue;
      // The Notice of the same wait that such a home keeps is enough.
      if ([...posted.keys()].some((other) => same(other, id))) continue;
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
    // Two questions in one thread are both given, since either may be the newer one.
    const others = rooms.filter(
      (wait) =>
        !widgets.some(
          (shown) =>
            shown.threadId === wait.toolThreadId &&
            shown.question === null &&
            wait.requestId === null,
        ),
    );
    const waiting = [...widgets, ...others].map(({ id, source, title, requestId, sinceMs }) => ({
      id,
      source,
      title,
      requestId,
      sinceMs,
    }));
    waiting.sort((a, b) => a.sinceMs - b.sinceMs || a.id.localeCompare(b.id));
    return {
      workspaceId,
      revision,
      waiting,
      complete:
        room.complete &&
        rooms.length === room.waiting.length &&
        !!saved &&
        saved.here.every((link) => heard.has(link.id)),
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
      await inOrder(() => notice(unsure, change));
      await publishAll();
    };
    const { here, unsure } = await readLinks();
    // The look that follows a change tells.
    if (stopped || change !== changes) return null;
    // A thread that is linked now may have waited for long.
    if (idsOf(here) !== idsOf(links)) newest = null;
    const gone = links.filter((was) => !here.some((link) => link.id === was.id));
    links = here;
    unknown = unsure;
    // A link that went and comes back must be heard about again.
    heard = new Set(links.flatMap(({ id }) => (heard.has(id) ? [id] : [])));
    looked = true;
    for (const link of links) homes.add(link.workspaceId);
    // A wait that loses a link may belong at one further up, which only T3 Code can tell.
    if ([...checked.values()].some((is) => gone.some((was) => is.above.includes(was.threadId))))
      doubt();
    // What the person unlinked or answered goes at once, before T3 Code is asked.
    let went = false;
    for (const [threadId, { above, wait }] of checked)
      if (!above.some((id) => links.some((link) => link.threadId === id)) || isAnswered(wait)) {
        checked.delete(threadId);
        // A link above it, or its next question, may be left.
        doubt();
        went = true;
      }
    if (!links.length) {
      await settle(new Set());
      return unknown.size ? POLL_MS_AFTER_FAILURE : null;
    }
    if (went) await settle(null);
    // Something may be missing until T3 Code answers, which can take long.
    else if (links.some((link) => !heard.has(link.id))) await publishAll();
    await listedNotices();
    if (stopped || change !== changes) return null;
    let whole = false;
    let maybe: ReadonlySet<string> | null = null;
    let nothing: ReadonlySet<string> = new Set();
    let seen: number | null = null;
    reading = new AbortController();
    const superseded = reading.signal;
    try {
      const said = await bounded((late) => read(AbortSignal.any([late, superseded])), READ_MS);
      if (said) ({ unsure: maybe, newest: seen, nothing } = said);
      whole = !!said && said.sure && !said.unsure.size;
    } catch (error) {
      if (superseded.aborted) return null;
      if (error instanceof T3CodeError && error.problem === "not-allowed") {
        // The person took dohc's access away or it ran out, so dohc can't tell when a wait ends.
        checked.clear();
        maybe = new Set();
      } else if (!(error instanceof T3CodeError) || error.problem === "unexpected")
        deps.onError?.(error);
    }
    if (stopped || change !== changes) return null;
    unseen = nothing;
    heard = new Set(whole ? links.map((link) => link.id) : []);
    newest = whole ? seen : null;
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
    // What T3 Code is still asked for the links as they were tells nothing now.
    reading.abort();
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
    /** The person sent an answer to this question here. Unless T3 Code said it was closed, it waits no longer. */
    answered(requestId: string, status: T3CodeAnswered): void {
      if (status === "closed") {
        // An approval can hide a question for a while, so its thread is asked again.
        for (const was of checked.values()) if (was.wait?.requestId === requestId) was.atMs = 0;
      } else answered.add(requestId);
      if (answered.size > ANSWERED_MAX) answered.delete(answered.values().next().value!);
      // Its thread may ask something else, also when no look has seen the question yet.
      doubt();
      void lookNow();
    },
    /** A home's Room lines changed, so a Room may tell now of what a widget's Notice told. */
    roomChanged(workspaceId: string): void {
      inOrder(async () => {
        if (looked) await notice(null, changes);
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
      reading.abort();
      clearTimeout(timer);
    },
  };
}
