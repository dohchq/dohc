import { T3CodeError, type T3CodeThreadActivity, type T3CodeThreadLook } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";

// Whether an agent is at work in each thread linked to a canvas, or in a
// subagent under it. T3 Code sends dohc no signal when a run starts, so the
// window asks every few seconds while it can be seen. One read answers for
// every linked thread of a project.

export interface ThreadWork {
  working: boolean;
  // The runs at work, so a run's end can be matched with the run that was seen.
  runIds: string[];
  // One of them waits on the person, for an answer or an approval.
  waiting?: true;
  // The newest run seen to end since dohc began to look.
  lastRun?: { id: string; finished: boolean; endedAtMs: number };
}

// T3 Code can list a thread this late in its newest-first order.
const LATE_MS = 60_000;
// After a longer gap, such as a hidden window, reading every thread that
// moved would cost too much, so each linked thread is asked for its own run.
const GAP_MS = 120_000;
const PROMPT_CHECK_MS = 15_000;
const SILENT_MS = 15_000;
const GONE_MS = 300_000;
// A run that ended longer ago than this is no news in any window.
const UNSURE_MS = 120_000;
// Windows that ask together share one read.
const SHARED_MS = 3_000;
const READ_MS = 15_000;
const TOGETHER = 5;
const PARENTS_MAX = 5_000;
const AT_WORK = ["preparing", "starting", "running"];
const OPEN = [...AT_WORK, "queued", "waiting"];
// These stop every read, so they aren't about one thread or project.
const UNREACHABLE = ["not-running", "not-this-computer", "not-allowed", "cannot-allow-here"];

interface Known {
  projectId: string;
  runId: string | null;
  open: boolean;
  atWork: boolean;
  waits: boolean;
  // When T3 Code was last asked about it alone, because no list had it.
  askedAtMs: number;
}
type Now = { working: Map<string, string[]>; waiting: Set<string> };
type Row = Omit<T3CodeThreadActivity, "updatedAtMs"> & { endedAtMs: number | null };

// The refusal itself when it is about one thread or project, which must not hide the others.
export async function unlessRefused<T>(answer: Promise<T>): Promise<T | T3CodeError> {
  try {
    return await answer;
  } catch (error) {
    if (!(error instanceof T3CodeError) || UNREACHABLE.includes(error.problem)) throw error;
    return error;
  }
}
// Every act of a batch ends before the first failure is thrown, so none writes into a later read.
export async function each<T>(all: Iterable<T>, act: (one: T) => Promise<void>) {
  const left = [...all];
  while (left.length)
    for (const done of await Promise.allSettled(left.splice(0, TOGETHER).map(act)))
      if (done.status === "rejected") throw done.reason;
}

export function createThreadWork(
  t3: Pick<T3CodeConnection, "activity" | "look" | "thread">,
  nowMs: () => number = Date.now,
) {
  const projects = new Map<string, string>();
  const parents = new Map<string, string | null>();
  const known = new Map<string, Known>();
  const ends = new Map<string, NonNullable<ThreadWork["lastRun"]>>();
  const prompts = new Map<string, { runId: string | null; atMs: number; waiting: boolean }>();
  const silentUntil = new Map<string, number>();
  // Threads T3 Code gave no answer about, and since when a run's end there is news.
  const unsure = new Map<string, { projectId: string; sinceMs: number; fromMs: number }>();
  // The same, for a linked thread whose project isn't known yet.
  const homeless = new Map<string, number>();
  const readAt = new Map<string, number>();
  const answers = new Map<string, Now & { failed: boolean }>();
  let last: { key: string; atMs: number; work: Promise<Map<string, ThreadWork>> } | null = null;
  let reads: Promise<unknown> = Promise.resolve();

  // One thread's own answer. A thread that gives none is left alone for a while.
  async function look(threadId: string, signal: AbortSignal): Promise<T3CodeThreadLook | null> {
    if ((silentUntil.get(threadId) ?? 0) > nowMs()) return null;
    const is = await unlessRefused(t3.look(threadId, signal));
    if (is instanceof T3CodeError) {
      const gone = is.problem === "thread-gone";
      if (gone) {
        known.delete(threadId);
        unsure.delete(threadId);
        parents.set(threadId, null);
      }
      silentUntil.set(threadId, nowMs() + (gone ? GONE_MS : SILENT_MS));
      return null;
    }
    silentUntil.delete(threadId);
    parents.set(threadId, is.subagentOf);
    return is;
  }
  // The linked threads this one works for: itself, and any it is a subagent under.
  // Null when none is known yet and T3 Code could not say.
  async function linkedAbove(id: string, linked: Set<string>, signal: AbortSignal) {
    const above: string[] = [];
    const seen = new Set<string>();
    for (let at: string | null = id; at !== null && !seen.has(at); at = parents.get(at) ?? null) {
      seen.add(at);
      if (linked.has(at)) above.push(at);
      if (!parents.has(at)) await look(at, signal);
      if (!parents.has(at) && !above.length) return null;
    }
    return above;
  }
  async function waitsOnPerson(row: Row, signal: AbortSignal) {
    if (row.waiting) return true;
    const was = prompts.get(row.threadId);
    if (was && was.runId === row.runId && nowMs() - was.atMs < PROMPT_CHECK_MS) return was.waiting;
    const is = await unlessRefused(t3.thread(row.threadId, signal));
    // A refusal doesn't say that the person answered.
    const waiting =
      is instanceof T3CodeError ? was?.runId === row.runId && was.waiting : is.waitingOnPerson;
    prompts.set(row.threadId, { runId: row.runId, atMs: nowMs(), waiting });
    return waiting;
  }

  async function readProject(
    projectId: string,
    linked: Set<string>,
    signal: AbortSignal,
  ): Promise<Now> {
    const startedAtMs = nowMs();
    const before = readAt.get(projectId);
    const rows = new Map<string, Row & { updatedAtMs?: number }>();
    const askAgain = (id: string) => {
      if (before !== undefined && !unsure.has(id))
        unsure.set(id, { projectId, sinceMs: before, fromMs: startedAtMs });
    };
    const page = async (open: boolean, until: number) => {
      let cursor: number | undefined;
      do {
        const { threads, nextCursor } = await t3.activity({ projectId, open, cursor }, signal);
        for (const row of threads) {
          rows.set(row.threadId, { ...row, endedAtMs: null });
          parents.set(row.threadId, row.subagentOf);
        }
        cursor = threads.some(({ updatedAtMs }) => updatedAtMs < until)
          ? undefined
          : (nextCursor ?? undefined);
      } while (cursor !== undefined);
    };
    await page(true, -Infinity);
    const gap = before !== undefined && startedAtMs - before > GAP_MS;
    if (before !== undefined && !gap) await page(false, before - LATE_MS);

    // A thread that was at work and is in no list now, such as one settled as it
    // ended, says itself how it went. One that waits is asked less often.
    const missing = new Set(gap ? [...linked].filter((id) => !rows.has(id)) : []);
    for (const [id, was] of known) {
      if (was.projectId !== projectId || rows.has(id)) continue;
      if (!was.open) known.delete(id);
      else if (gap || was.atWork || startedAtMs - was.askedAtMs >= PROMPT_CHECK_MS) missing.add(id);
    }
    for (const [id, was] of unsure) {
      if (was.projectId !== projectId) continue;
      if (startedAtMs - was.fromMs > UNSURE_MS) unsure.delete(id);
      else if (!rows.has(id)) missing.add(id);
    }
    await each(missing, async (id) => {
      const is = await look(id, signal);
      if (is) rows.set(id, is);
      else if (linked.has(id) && !known.has(id)) askAgain(id);
    });

    const working = new Map<string, string[]>();
    const asked: { row: Row; above: string[]; now: Known }[] = [];
    for (const row of rows.values()) {
      const { threadId, runId, status, waiting } = row;
      const above = await linkedAbove(threadId, linked, signal);
      if (!above) {
        askAgain(threadId);
        continue;
      }
      if (!above.length) {
        unsure.delete(threadId);
        known.delete(threadId);
        continue;
      }
      const was = known.get(threadId);
      const open = OPEN.includes(status);
      const atWork = AT_WORK.includes(status);
      const waits = open && (waiting || status === "waiting");
      const askedAtMs = missing.has(threadId) ? startedAtMs : 0;
      const now = { projectId, runId, open, atWork, waits, askedAtMs };
      if (open) {
        known.set(threadId, now);
        unsure.delete(threadId);
        if (atWork) asked.push({ row, above, now });
        continue;
      }
      prompts.delete(threadId);
      if (runId !== null && (was?.runId !== runId || was.open)) {
        let endedAtMs = row.endedAtMs ?? row.updatedAtMs;
        if (!was) {
          // The first sight of this thread. Its run may be an old one. Without
          // an answer the thread stays unknown, so the next read asks again.
          const is = row.endedAtMs === null ? await look(threadId, signal) : row;
          if (!is) {
            askAgain(threadId);
            continue;
          }
          endedAtMs = is.runId === runId ? (is.endedAtMs ?? undefined) : undefined;
          const sinceMs = unsure.get(threadId)?.sinceMs ?? before!;
          if (endedAtMs !== undefined && endedAtMs < sinceMs) endedAtMs = undefined;
        }
        if (endedAtMs !== undefined)
          for (const id of above)
            if ((ends.get(id)?.endedAtMs ?? 0) <= endedAtMs)
              ends.set(id, { id: runId, finished: status === "completed", endedAtMs });
      }
      known.set(threadId, now);
      unsure.delete(threadId);
    }
    await each(asked, async ({ row, above, now }) => {
      now.waits = await waitsOnPerson(row, signal);
      if (now.waits) return;
      for (const id of above)
        working.set(id, [...(working.get(id) ?? []), ...(row.runId === null ? [] : [row.runId])]);
    });
    // A read can fail to say how one stands, so this goes by what is known of it.
    const waiting = new Set<string>();
    for (const [id, is] of known)
      if (is.projectId === projectId && is.waits)
        for (const above of (await linkedAbove(id, linked, signal)) ?? []) waiting.add(above);
    if (parents.size > PARENTS_MAX) parents.clear();
    readAt.set(projectId, startedAtMs);
    return { working, waiting };
  }

  async function lookAll(wanted: string[], all: string[], fresh: boolean, signal: AbortSignal) {
    await each(
      all.filter((id) => !projects.has(id)),
      async (id) => {
        const is = await look(id, signal);
        const sinceMs = homeless.get(id);
        if (!is) {
          if (sinceMs === undefined) homeless.set(id, nowMs());
          return;
        }
        const { projectId } = is;
        projects.set(id, projectId);
        homeless.delete(id);
        // Reads of the project went on without it, so its own cutoff is older than theirs.
        if (sinceMs !== undefined && !known.has(id) && !unsure.has(id))
          unsure.set(id, {
            projectId,
            sinceMs: Math.min(sinceMs, readAt.get(projectId) ?? sinceMs),
            fromMs: nowMs(),
          });
      },
    );
    const work = new Map<string, ThreadWork>();
    for (const projectId of new Set(wanted.map((id) => projects.get(id)))) {
      if (projectId === undefined) continue;
      const linked = all.filter((id) => projects.get(id) === projectId);
      const read = await unlessRefused(readProject(projectId, new Set(linked), signal));
      const was = answers.get(projectId);
      if (read instanceof T3CodeError) {
        // The project may be gone, or its threads elsewhere. One refusal ends no light,
        // except for a window that asks what is true now.
        for (const id of linked) projects.delete(id);
        const kept: Now =
          was && !was.failed && !fresh ? was : { working: new Map(), waiting: new Set() };
        answers.set(projectId, { ...kept, failed: true });
      } else answers.set(projectId, { ...read, failed: false });
      const { working, waiting } = answers.get(projectId)!;
      for (const id of linked) {
        const lastRun = ends.get(id);
        work.set(id, {
          working: working.has(id),
          runIds: working.get(id) ?? [],
          ...(waiting.has(id) ? { waiting: true as const } : {}),
          ...(lastRun ? { lastRun } : {}),
        });
      }
    }
    return work;
  }

  return {
    /**
     * What each wanted thread is doing. `all` names the linked threads of every
     * home, so one home's read of a shared project misses none of another's.
     * A `fresh` read shares no answer from before it.
     */
    read(wanted: string[], all: string[], fresh = false): Promise<Map<string, ThreadWork>> {
      const key = JSON.stringify([wanted, all]);
      if (!fresh && last?.key === key && nowMs() - last.atMs < SHARED_MS) return last.work;
      const work = reads.then(() => lookAll(wanted, all, fresh, AbortSignal.timeout(READ_MS)));
      reads = work.catch(() => undefined);
      const mine = { key, atMs: nowMs(), work };
      last = mine;
      work.catch(() => {
        if (last === mine) last = null;
      });
      return work;
    },
  };
}
