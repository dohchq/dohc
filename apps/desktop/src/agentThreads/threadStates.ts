import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";
import { MAX_FORWARD_ROWS, type ForwardLedger, type ForwardRow } from "./forwardLedger";
import { forwardIdOf } from "./forwarding";
import { T3CodeError, type T3CodeRun, type T3CodeThreadState } from "./t3Code";
import type { T3CodeConnection } from "./t3CodeConnection";

// What an agent thread is doing with the last message dohc forwarded to it
// from each chat thread, for the line at the foot of the chat (ADR 0016): in
// line, working, waiting on the person in the tool, or finished with nothing
// posted. dohc asks the tool every few seconds while a message is in line or
// in work, and stops when none is. When work ends with no reply, dohc reminds
// the thread once, and records the reminder before it sends it.
//
// A row is the one for its agent and chat thread only while the map holds
// that same object. Everything that waits, on the chat store, the tool, or
// the ledger, checks that again before it changes anything, so work that
// began for a row which was since replaced or forgotten changes nothing.

export type AgentThreadLineState =
  /** The tool took the message, and other work is ahead of it. */
  | "in-line"
  | "working"
  /** Something waits on the person in the tool: the thread's own question, an approval, or another request. */
  | "waiting-in-tool"
  /** The work ended, dohc reminded the thread once, and it posted nothing. */
  | "silent";

export interface AgentThreadLine {
  agentId: string;
  /** The chat thread the forwarded message is in. */
  chatThreadId: string;
  state: AgentThreadLineState;
  /** When this state began. */
  sinceMs: number;
  /** When the message went to the thread, so a chat can tell its newest line. */
  forwardedAtMs: number;
  /**
   * The tool's id for the question the thread waits on, when what it waits on
   * is a question. The question itself is never kept here.
   */
  questionId: string | null;
  /**
   * The thread waits on its person. True for a message whose own work waits,
   * and for one in line while anything in the thread does.
   */
  threadWaiting: boolean;
  /** Present while dohc's status reads of the tool keep failing: when one last answered. */
  uncheckedSinceMs?: number;
}

export interface ThreadStatesDependencies {
  ledger: ForwardLedger;
  tool: {
    thread(threadId: string, signal: AbortSignal): Promise<T3CodeThreadState>;
    /** One page of the threads at work, with whether each waits on the person. */
    activity: T3CodeConnection["activity"];
    /** Where one run stands, asked by its id. The tool lists only a thread's newest runs. */
    run(threadId: string, runId: string, signal: AbortSignal): Promise<T3CodeRun["state"]>;
    forward(input: {
      threadId: string;
      message: string;
      how: "line" | "steer";
      forwardId: string;
      stillGoes?(): boolean;
    }): Promise<{ runId: string | null } | "held" | void>;
  };
  chats: Pick<LinkedChatStore, "listMessagesPage">;
  /**
   * The reminder for a row, or null when its agent no longer serves the
   * workspace with that thread, so the row has nothing left to show. "later"
   * when it can't go yet: the row waits, and a later look asks again.
   * `stillGoes` is asked just before it goes, and when it says no, the
   * reminder waits as "later" does.
   */
  reminder(row: ForwardRow): Promise<{ text: string; stillGoes?(): boolean } | "later" | null>;
  /** A workspace's lines changed. */
  onChange(workspaceId: string): void;
  onError?(error: unknown): void;
  nowMs?: () => number;
  /** How long between two looks at the tool while a message is in line or in work. */
  pollMs?: number;
  /** How many rows are kept. The ledger keeps as many. */
  maxRows?: number;
}

const POLL_MS = 4_000;
// After a look that failed, such as the tool not running, dohc waits longer.
const POLL_MS_AFTER_FAILURE = 30_000;
const STATUS_READ_MS = 10_000;
const FAILED_LOOKS_BEFORE_UNCHECKED = 2;
const PAGE = 200;

/** What `read` gives, or a refusal once T3 Code has taken too long. */
export function bounded<T>(
  read: (signal: AbortSignal) => Promise<T>,
  ms = STATUS_READ_MS,
): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new T3CodeError(
        "not-running",
        `T3 Code did not answer within ${ms / 1_000} seconds.`,
      );
      reject(error);
      stop.abort(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([read(stop.signal), late]).finally(() => clearTimeout(timer));
}

const keyOf = (row: Pick<ForwardRow, "workspaceId" | "agentId" | "chatThreadId">) =>
  [row.workspaceId, row.agentId, row.chatThreadId].join("\n");

type Phase = { phase: "in-line" | "working" | "ended"; run?: T3CodeRun };
type Answer<T> = { value: T; atMs: number };

export function createThreadStates(dependencies: ThreadStatesDependencies) {
  const { ledger, chats } = dependencies;
  const nowMs = dependencies.nowMs ?? Date.now;
  const pollMs = dependencies.pollMs ?? POLL_MS;
  const maxRows = dependencies.maxRows ?? MAX_FORWARD_ROWS;
  // The rows in the order they last changed, oldest first.
  const rows = new Map<string, ForwardRow>();
  const lines = new Map<string, AgentThreadLine>();
  // The last message order read in each row's chat thread, so a reply is looked for once.
  const read = new Map<string, number>();
  const lastAnswer = new Map<string, { atMs: number; failedLooks: number }>();
  // What waits on the person in each row's thread, and since when dohc has seen it wait.
  // `box` is the private box dohc saw in a run, which other work there can put out of sight.
  interface Asks {
    what: string;
    questionId: string | null;
    sinceMs: number;
    box: { runId: string; itemId: string } | null;
  }
  const asks = new Map<string, Asks>();
  // The rows whose thread the last look heard about.
  const heard = new Set<string>();
  // Those of them whose thread has no private box that dohc never saw.
  const cleared = new Set<string>();
  const answeredThisLook = new Map<string, number | false>();
  let stopped = false;
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: Promise<void> | null = null;
  // What a look that is asked for during another must cover: every workspace, or these.
  let wantsAll = false;
  const wants = new Set<string>();
  let wantsPoll = false;

  const isCurrent = (row: ForwardRow) => !stopped && rows.get(keyOf(row)) === row;
  const failed = (error: unknown) => {
    try {
      dependencies.onError?.(error);
    } catch {}
  };

  // The ledger's reads and writes, in the order they were asked for. A message
  // forwarded before the saved rows were read is taken in after them, so it
  // meets the row it may already have.
  let writes: Promise<void> = ledger.list().then((saved) => {
    for (const row of saved.slice(-maxRows)) rows.set(keyOf(row), row);
    ready = true;
  }, failed);
  const loaded = writes;
  const write = (work: () => Promise<void>): Promise<void> => {
    const done = writes.then(work);
    writes = done.catch(failed);
    return done;
  };

  /** Forgets a row while it is still the one for its agent and chat thread. */
  const drop = (row: ForwardRow): boolean => {
    if (rows.get(keyOf(row)) !== row) return false;
    const key = keyOf(row);
    rows.delete(key);
    lines.delete(key);
    read.delete(key);
    lastAnswer.delete(key);
    asks.delete(key);
    heard.delete(key);
    cleared.delete(key);
    void write(() => ledger.remove(row)).catch(() => undefined);
    return true;
  };

  const ask = <T>(reading: (signal: AbortSignal) => Promise<T>): Promise<Answer<T>> =>
    bounded((signal) => reading(signal).then((value) => ({ value, atMs: nowMs() })));

  async function status<T>(row: ForwardRow, asking: Promise<Answer<T>>): Promise<T> {
    const key = keyOf(row);
    try {
      const { value, atMs } = await asking;
      if (isCurrent(row)) answeredThisLook.set(key, atMs);
      return value;
    } catch (error) {
      answeredThisLook.set(key, false);
      throw error;
    }
  }

  function tallyLook(key: string): void {
    const outcome = answeredThisLook.get(key);
    if (outcome === undefined || !rows.has(key)) return;
    if (outcome !== false) {
      lastAnswer.set(key, { atMs: outcome, failedLooks: 0 });
      return;
    }
    const seen = lastAnswer.get(key);
    if (!seen) return;
    const failedLooks = seen.failedLooks + 1;
    lastAnswer.set(key, { ...seen, failedLooks });
    const line = lines.get(key);
    if (failedLooks >= FAILED_LOOKS_BEFORE_UNCHECKED && line && line.uncheckedSinceMs === undefined)
      lines.set(key, { ...line, uncheckedSinceMs: seen.atMs });
  }

  /** Puts `next` in place of `was` while `was` is still current. The promise settles when it is saved. */
  const replace = (was: ForwardRow, next: ForwardRow): Promise<void> | null => {
    if (!isCurrent(was)) return null;
    const key = keyOf(next);
    rows.delete(key);
    rows.set(key, next);
    return write(() => ledger.put(next));
  };

  /** Whether the agent posted in the chat thread after the message went. */
  async function replied(row: ForwardRow): Promise<boolean> {
    const key = keyOf(row);
    let after = read.get(key) ?? row.afterOrder;
    for (;;) {
      const page = await chats.listMessagesPage({
        workspaceId: row.workspaceId,
        threadId: row.chatThreadId,
        ...(after < 0 ? {} : { afterMessageOrder: after }),
        limit: PAGE,
      });
      if (!isCurrent(row)) return false;
      if (page.messages.some((message) => message.authorAgentId === row.agentId)) return true;
      after += page.messages.length;
      read.set(key, after);
      if (page.nextAfterMessageOrder === null || page.messages.length === 0) return false;
    }
  }

  /** Where the work a message started stands. */
  async function phaseOf(
    row: ForwardRow,
    runId: string | null,
    thread: T3CodeThreadState,
  ): Promise<Phase> {
    // Work the tool gave no id for is over when the thread is doing nothing.
    if (runId === null) return { phase: thread.working ? "working" : "ended" };
    const run = thread.runs.find((entry) => entry.id === runId);
    if (run && run.state !== "ended") return { phase: run.state, run };
    if (runId === thread.activeRunId) return { phase: "working" };
    // dohc asks for the run itself in two cases. The tool lists only a
    // thread's newest work, and a person can put work waiting there in another
    // order, so the list says nothing of a run it does not hold. And a run the
    // list shows as over may go on in another run after the tool restarted,
    // which only the answer for the run itself tells.
    return {
      phase: await status(
        row,
        ask((signal) => dependencies.tool.run(row.toolThreadId, runId, signal)),
      ),
      run,
    };
  }

  /** Sets the row's line. A state that goes on keeps the time it began. */
  function show(
    row: ForwardRow,
    state: AgentThreadLineState,
    sentAtMs: number,
    toolMs: number,
    waiting: { on: boolean; questionId: string | null } = { on: false, questionId: null },
  ): void {
    if (!isCurrent(row)) return;
    const key = keyOf(row);
    const before = lines.get(key);
    const { questionId, on: threadWaiting } = waiting;
    const same = before?.state === state;
    if (
      same &&
      before.questionId === questionId &&
      before.threadWaiting === threadWaiting &&
      before.uncheckedSinceMs === undefined
    )
      return;
    const now = nowMs();
    // The tool's time for a state is when it began, unless the line was in
    // another state since then, as work that waited on the person and went on.
    const sinceMs = same
      ? before.sinceMs
      : before && toolMs <= before.sinceMs
        ? now
        : Math.min(now, Math.max(toolMs, sentAtMs));
    lines.set(key, {
      agentId: row.agentId,
      chatThreadId: row.chatThreadId,
      state,
      sinceMs,
      forwardedAtMs: row.forwardedAtMs,
      questionId,
      threadWaiting,
    });
  }

  /**
   * Whether the tool's list of the threads at work says that this one waits on
   * the person. It counts a private box however much came after it. Null when
   * the list doesn't say.
   */
  async function listedWaiting(threadId: string): Promise<boolean | null> {
    try {
      return await bounded(async (signal) => {
        for (let cursor: number | undefined; ;) {
          const page = await dependencies.tool.activity(
            { projectId: null, open: true, cursor },
            signal,
          );
          const row = page.threads.find((entry) => entry.threadId === threadId);
          if (row) return row.waiting;
          if (page.nextCursor === null || page.nextCursor <= (cursor ?? 0)) return null;
          signal.throwIfAborted();
          cursor = page.nextCursor;
        }
      });
    } catch (error) {
      failed(error);
      return null;
    }
  }

  /**
   * The thread, with the private box dohc saw there while T3 Code doesn't say
   * that it is over, and whether dohc knows what waits there. The newest
   * activity can leave out a box, which nothing else in the thread's own state
   * tells of. `lists` holds what the list said in this look, by thread.
   */
  async function withBox(
    row: ForwardRow,
    thread: T3CodeThreadState,
    lists: Map<string, Promise<boolean | null>>,
  ): Promise<{ thread: T3CodeThreadState; sure: boolean }> {
    const key = keyOf(row);
    if (!thread.mayHideBox) cleared.add(key);
    const box = asks.get(key)?.box;
    const seen = box && box.runId === thread.activeRunId ? box : null;
    if (!thread.mayHideBox || thread.waitingOnPerson || (!seen && cleared.has(key)))
      return { thread, sure: true };
    let listed = lists.get(row.toolThreadId);
    if (!listed) lists.set(row.toolThreadId, (listed = listedWaiting(row.toolThreadId)));
    const waiting = await listed;
    if (waiting === false) {
      if (isCurrent(row)) cleared.add(key);
      return { thread, sure: true };
    }
    if (!seen) return { thread, sure: false };
    return {
      thread: {
        ...thread,
        waitingOnPerson: true,
        waitingItemId: seen.itemId,
        privateBox: seen.itemId,
      },
      sure: waiting === true,
    };
  }

  /**
   * Sets a row's line from what its thread is doing, and reminds the thread
   * when its work ended in silence. `sure` is whether dohc knows what waits there.
   */
  async function follow(row: ForwardRow, thread: T3CodeThreadState, sure: boolean): Promise<void> {
    const { reminder } = row;
    const key = keyOf(row);
    const { questionId } = thread;
    const what = questionId ?? thread.waitingItemId ?? "";
    if (!thread.waitingOnPerson) asks.delete(key);
    else {
      const was = asks.get(key);
      const { activeRunId: runId, privateBox: itemId } = thread;
      let box = was?.box?.runId === runId && thread.mayHideBox ? was.box : null;
      if (runId !== null && itemId !== undefined)
        box = was?.box?.runId === runId && was.box.itemId === itemId ? was.box : { runId, itemId };
      if (was?.what !== what || was.questionId !== questionId || was.box !== box)
        asks.set(key, {
          what,
          questionId,
          sinceMs: was?.what === what ? was.sinceMs : nowMs(),
          box,
        });
    }
    // What the thread waits on, for a message whose work waits or is in line behind work that does.
    const waiting = thread.waitingOnPerson
      ? { on: true, questionId: thread.questionId }
      : { on: false, questionId: null };
    // A question can outlive the work that asked it. dohc stops asking about a
    // silent row, so the row isn't one while something may wait there.
    const quiet = (sentAtMs: number, toolMs: number) => {
      if (thread.waitingOnPerson) show(row, "waiting-in-tool", sentAtMs, nowMs(), waiting);
      else if (sure) show(row, "silent", sentAtMs, toolMs);
    };
    if (reminder.state === "recorded") {
      // dohc stopped between recording the reminder and learning whether the
      // tool took it. None follows it. The line goes by the work the thread
      // has had since, which the reminder's work is part of if it went.
      const since = thread.runs.filter((entry) => entry.requestedAtMs >= reminder.atMs);
      if (since.some((entry) => entry.state === "working") || thread.working)
        return thread.waitingOnPerson
          ? show(row, "waiting-in-tool", reminder.atMs, nowMs(), waiting)
          : show(row, "working", reminder.atMs, reminder.atMs);
      if (since.some((entry) => entry.state === "in-line"))
        return show(row, "in-line", reminder.atMs, reminder.atMs, waiting);
      return quiet(reminder.atMs, nowMs());
    }
    const sentAtMs = reminder.state === "sent" ? reminder.atMs : row.forwardedAtMs;
    const { phase, run } = await phaseOf(
      row,
      reminder.state === "sent" ? reminder.runId : row.runId,
      thread,
    );
    if (phase === "in-line")
      return show(row, "in-line", sentAtMs, run?.requestedAtMs ?? sentAtMs, waiting);
    if (phase === "working")
      return thread.waitingOnPerson
        ? show(row, "waiting-in-tool", sentAtMs, nowMs(), waiting)
        : show(row, "working", sentAtMs, run?.startedAtMs ?? sentAtMs);
    if (reminder.state === "sent") return quiet(sentAtMs, run?.endedAtMs ?? nowMs());

    const message = await dependencies.reminder(row);
    if (!isCurrent(row) || message === "later") return;
    if (message === null) {
      drop(row);
      return;
    }
    const recorded: ForwardRow = { ...row, reminder: { state: "recorded", atMs: nowMs() } };
    // Recorded, and saved, before it goes.
    try {
      await replace(row, recorded);
    } catch (error) {
      // Not saved, so not sent. The row is as it was, and the next look tries again.
      if (isCurrent(recorded)) rows.set(keyOf(row), row);
      throw error;
    }
    if (!isCurrent(recorded)) return;
    const sent = await dependencies.tool.forward({
      threadId: row.toolThreadId,
      message: message.text,
      how: "line",
      forwardId: `remind-${forwardIdOf(row.workspaceId, row.agentId, row.messageId, row.toolThreadId)}`,
      ...(message.stillGoes && { stillGoes: message.stillGoes }),
    });
    // Nothing went, so the row waits as it did before the reminder was recorded.
    if (sent === "held") {
      await replace(recorded, row);
      return;
    }
    const at = nowMs();
    const reminded: ForwardRow = {
      ...recorded,
      reminder: { state: "sent", runId: sent?.runId ?? null, atMs: at },
    };
    const saved = replace(recorded, reminded);
    show(reminded, "in-line", at, at, waiting);
    await saved;
  }

  /**
   * Looks once: drops the answered rows, and asks each tool thread what it is
   * doing. A row whose line is settled is looked at for a reply only, and
   * only when its workspace's chat changed.
   */
  async function look(scope: { all: boolean; workspaces: ReadonlySet<string> }): Promise<boolean> {
    await loaded;
    let anyFailed = false;
    answeredThisLook.clear();
    const threads = new Map<string, Promise<Answer<T3CodeThreadState>>>();
    const lists = new Map<string, Promise<boolean | null>>();
    const changed = new Set<string>();
    for (const first of [...rows.values()]) {
      if (stopped) return false;
      if (!isCurrent(first)) continue;
      const key = keyOf(first);
      const before = lines.get(key);
      const asked = asks.get(key);
      const wasHeard = heard.has(key);
      const settled = before?.state === "silent";
      const chatChanged = scope.all || scope.workspaces.has(first.workspaceId);
      try {
        if ((chatChanged || !settled) && (await replied(first))) {
          drop(first);
        } else if (!settled && isCurrent(first)) {
          let thread = threads.get(first.toolThreadId);
          if (!thread) {
            thread = ask((signal) => dependencies.tool.thread(first.toolThreadId, signal));
            thread.catch(() => undefined);
            threads.set(first.toolThreadId, thread);
          }
          const state = await status(first, thread);
          const known = isCurrent(first) ? await withBox(first, state, lists) : null;
          if (known && isCurrent(first)) {
            await follow(first, known.thread, known.sure);
            // A reminder puts another row in place for the same message.
            const { messageId, toolThreadId } = rows.get(key) ?? {};
            if (messageId === first.messageId && toolThreadId === first.toolThreadId) {
              if (known.sure) heard.add(key);
              else heard.delete(key);
            }
          }
        }
      } catch (error) {
        if (error instanceof T3CodeError && error.problem === "thread-gone") {
          // The thread is gone from the tool: nothing is in line or in work there.
          for (const row of [...rows.values()])
            if (row.toolThreadId === first.toolThreadId && drop(row)) changed.add(row.workspaceId);
        } else {
          anyFailed = true;
          heard.delete(key);
          cleared.delete(key);
          failed(error);
        }
      }
      tallyLook(key);
      if (
        lines.get(key) !== before ||
        asks.get(key) !== asked ||
        heard.has(key) !== wasHeard ||
        !rows.has(key)
      )
        changed.add(first.workspaceId);
    }
    for (const workspaceId of changed) {
      try {
        dependencies.onChange(workspaceId);
      } catch (error) {
        failed(error);
      }
    }
    return anyFailed;
  }

  /** Whether any row still waits on the tool, so dohc must look again. */
  const unsettled = () => [...rows.keys()].some((key) => lines.get(key)?.state !== "silent");

  function run(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (checking) return checking;
    clearTimeout(timer);
    timer = undefined;
    checking = (async () => {
      let anyFailed = false;
      try {
        while ((wantsAll || wantsPoll || wants.size > 0) && !stopped) {
          const scope = { all: wantsAll, workspaces: new Set(wants) };
          wantsAll = false;
          wantsPoll = false;
          wants.clear();
          anyFailed = await look(scope);
        }
      } finally {
        checking = null;
      }
      if (stopped || !unsettled()) return;
      timer = setTimeout(
        () => {
          wantsPoll = true;
          void run();
        },
        anyFailed ? POLL_MS_AFTER_FAILURE : pollMs,
      );
      timer.unref?.();
    })();
    return checking;
  }

  const changedNow = (workspaceId: string) => {
    try {
      dependencies.onChange(workspaceId);
    } catch (error) {
      failed(error);
    }
  };

  return {
    /**
     * The tool took a message. Its line shows from now, in place of an older
     * one for that agent and chat thread. A message reported again for the
     * same thread, as when it could not be marked read and went a second
     * time, keeps its row, so a reminder already recorded for it is not sent
     * again. The same message taken by another thread, after the agent was
     * pointed at it, is that thread's work and starts a row of its own. Nothing here
     * waits: the row is taken in, and saved, behind the caller, once the
     * saved rows are read.
     */
    forwarded(row: Omit<ForwardRow, "reminder">): void {
      void loaded.then(() => {
        if (stopped) return;
        const key = keyOf(row);
        const had = rows.get(key);
        if (had?.messageId === row.messageId && had.toolThreadId === row.toolThreadId) return;
        const next: ForwardRow = { ...row, reminder: { state: "none" } };
        lines.delete(key);
        asks.delete(key);
        heard.delete(key);
        cleared.delete(key);
        read.delete(key);
        lastAnswer.delete(key);
        rows.delete(key);
        rows.set(key, next);
        void write(() => ledger.put(next)).catch(() => undefined);
        // More rows than the ledger keeps: the oldest give way.
        const changed = new Set([row.workspaceId]);
        for (const oldest of rows.values()) {
          if (rows.size <= maxRows) break;
          if (drop(oldest)) changed.add(oldest.workspaceId);
        }
        for (const workspaceId of changed) changedNow(workspaceId);
        wantsPoll = true;
        void run();
      });
    },
    /**
     * Looks now. Call it with a workspace when one of its chats changed, so a
     * reply takes its line away at once, and with none to look at every row.
     */
    check(workspaceId?: string): Promise<void> {
      if (workspaceId === undefined) wantsAll = true;
      else wants.add(workspaceId);
      return run();
    },
    /** The lines of a workspace's chats, as of the last look. */
    lines(workspaceId: string): AgentThreadLine[] {
      return [...rows.entries()].flatMap(([key, row]) => {
        const line = lines.get(key);
        return row.workspaceId === workspaceId && line ? [line] : [];
      });
    },
    pending(workspaceId: string): string[] {
      return [...rows.entries()].flatMap(([key, row]) =>
        row.workspaceId === workspaceId && !lines.has(key)
          ? [`${row.agentId}:${row.chatThreadId}`]
          : [],
      );
    },
    /**
     * The rows of every workspace whose threads dohc still asks about, with
     * what waits on the person in each and whether the last look heard about
     * it. Null when the saved rows can't be read.
     */
    async followed() {
      await loaded;
      if (!ready) return null;
      return [...rows].flatMap(([key, row]) => {
        const line = lines.get(key);
        if (line?.state === "silent") return [];
        return [{ ...row, line, asks: asks.get(key), heard: heard.has(key) }];
      });
    },
    /** Forgets every row that matches, such as a workspace's when it leaves this computer or an agent's when it is removed. */
    async forget(match: (row: ForwardRow) => boolean): Promise<void> {
      await loaded;
      const changed = new Set<string>();
      for (const row of [...rows.values()])
        if (match(row) && drop(row)) changed.add(row.workspaceId);
      for (const workspaceId of changed) changedNow(workspaceId);
      await writes;
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
