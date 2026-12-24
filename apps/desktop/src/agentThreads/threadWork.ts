import { T3CodeError, type T3CodeThreadActivity } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";

// Whether an agent is at work in each thread linked to a canvas, or in a
// subagent under it. T3 Code sends dohc no signal when a run starts, so the
// window asks every few seconds while it can be seen. One read answers for
// every linked thread of a project.

export interface ThreadWork {
  working: boolean;
  // The newest run seen to end since dohc began to look.
  lastRun?: { id: string; finished: boolean; endedAtMs: number };
}

// T3 Code can list a thread this late in its newest-first order.
const LATE_MS = 60_000;
// After a longer gap, such as a hidden window, reading every thread that
// moved would cost too much, so each linked thread is asked for its own runs.
const GAP_MS = 120_000;
const PROMPT_CHECK_MS = 15_000;
// Homes and windows that ask together share one read.
const SHARED_MS = 3_000;
const READ_MS = 15_000;
const AT_WORK = ["preparing", "starting", "running"];
const OPEN = [...AT_WORK, "queued", "waiting"];
// These stop every read, so they aren't about one thread.
const UNREACHABLE = ["not-running", "not-this-computer", "not-allowed", "cannot-allow-here"];

interface Known {
  runId: string | null;
  open: boolean;
}

export function createThreadWork(
  t3: Pick<T3CodeConnection, "activity" | "conversation" | "thread">,
  nowMs: () => number = Date.now,
) {
  const projects = new Map<string, string>();
  const parents = new Map<string, string | null>();
  const known = new Map<string, Known>();
  const ends = new Map<string, NonNullable<ThreadWork["lastRun"]>>();
  const prompts = new Map<string, { runId: string | null; atMs: number; waiting: boolean }>();
  const readAt = new Map<string, number>();
  let last: { key: string; atMs: number; work: Promise<Map<string, ThreadWork>> } | null = null;
  let reads: Promise<unknown> = Promise.resolve();

  async function describe(threadId: string, signal: AbortSignal) {
    let thread;
    try {
      ({ thread } = await t3.conversation(threadId, signal));
    } catch (error) {
      if (!(error instanceof T3CodeError) || UNREACHABLE.includes(error.problem)) throw error;
      // A thread that is gone from T3 Code does no work, and must not hide the others'.
      return;
    }
    projects.set(threadId, thread.projectId);
    parents.set(
      threadId,
      thread.relationshipToParent === "subagent" ? (thread.parentThreadId ?? null) : null,
    );
  }
  // The linked threads this one works for: itself, and any it is a subagent under.
  async function linkedAbove(id: string, linked: Set<string>, signal: AbortSignal) {
    const above: string[] = [];
    const seen = new Set<string>();
    for (let at: string | null = id; at !== null && !seen.has(at); at = parents.get(at) ?? null) {
      seen.add(at);
      if (linked.has(at)) above.push(at);
      if (!parents.has(at)) await describe(at, signal);
    }
    return above;
  }
  async function waitsPrivately(row: T3CodeThreadActivity, signal: AbortSignal) {
    const was = prompts.get(row.threadId);
    if (was && was.runId === row.runId && nowMs() - was.atMs < PROMPT_CHECK_MS) return was.waiting;
    const { waitingOnPerson } = await t3.thread(row.threadId, signal);
    prompts.set(row.threadId, { runId: row.runId, atMs: nowMs(), waiting: waitingOnPerson });
    return waitingOnPerson;
  }
  function end(linked: string, run: NonNullable<ThreadWork["lastRun"]>) {
    if ((ends.get(linked)?.endedAtMs ?? 0) <= run.endedAtMs) ends.set(linked, run);
  }

  async function readProject(projectId: string, linked: Set<string>, signal: AbortSignal) {
    const startedAtMs = nowMs();
    const before = readAt.get(projectId);
    const rows = new Map<string, T3CodeThreadActivity>();
    const page = async (atWork: boolean, until: number) => {
      let cursor: number | undefined;
      do {
        const { threads, nextCursor } = await t3.activity({ projectId, atWork, cursor }, signal);
        for (const row of threads) {
          rows.set(row.threadId, row);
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

    const working = new Set<string>();
    for (const row of rows.values()) {
      const above = await linkedAbove(row.threadId, linked, signal);
      if (!above.length) continue;
      const was = known.get(row.threadId);
      const open = OPEN.includes(row.status);
      known.set(row.threadId, { runId: row.runId, open });
      if (open) {
        if (AT_WORK.includes(row.status) && !row.waiting && !(await waitsPrivately(row, signal)))
          for (const id of above) working.add(id);
        continue;
      }
      prompts.delete(row.threadId);
      if (row.runId === null || (was?.runId === row.runId && !was.open)) continue;
      let endedAtMs = row.updatedAtMs;
      if (!was) {
        // The first sight of this thread. Its run may be an old one.
        const run = (await t3.thread(row.threadId, signal)).runs.find(({ id }) => id === row.runId);
        if (!run?.endedAtMs || run.endedAtMs < before!) continue;
        endedAtMs = run.endedAtMs;
      }
      for (const id of above)
        end(id, { id: row.runId, finished: row.status === "completed", endedAtMs });
    }
    if (gap)
      for (const id of linked) {
        if (rows.has(id)) continue;
        const run = (await t3.thread(id, signal)).runs.find(({ state }) => state === "ended");
        // How it went isn't in this answer, and nobody was looking, so it never shows as a success.
        if (run?.endedAtMs && run.endedAtMs >= before)
          end(id, { id: run.id, finished: false, endedAtMs: run.endedAtMs });
      }
    readAt.set(projectId, startedAtMs);
    return working;
  }

  async function look(threadIds: string[], signal: AbortSignal) {
    for (const id of threadIds) if (!projects.has(id)) await describe(id, signal);
    const byProject = new Map<string, string[]>();
    for (const id of threadIds) {
      const projectId = projects.get(id);
      if (projectId) byProject.set(projectId, [...(byProject.get(projectId) ?? []), id]);
    }
    const work = new Map<string, ThreadWork>();
    for (const [projectId, ids] of byProject) {
      const working = await readProject(projectId, new Set(ids), signal);
      for (const id of ids) {
        const lastRun = ends.get(id);
        work.set(id, { working: working.has(id), ...(lastRun ? { lastRun } : {}) });
      }
    }
    return work;
  }

  return {
    /** What every linked thread is doing. Ask with all of them, so none is missed by another home's read. */
    read(threadIds: string[]): Promise<Map<string, ThreadWork>> {
      const key = JSON.stringify(threadIds);
      if (last?.key === key && nowMs() - last.atMs < SHARED_MS) return last.work;
      const work = reads.then(() => look(threadIds, AbortSignal.timeout(READ_MS)));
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
