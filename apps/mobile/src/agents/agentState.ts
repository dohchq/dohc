import { agentStateWords } from "@dohc/interface-words/notices";
import type { AgentRunOutcome } from "@dohc/workspace-contracts/relay";
import type { ChatWakes } from "../conversation/chatWakeState";
import { answersStand, questionId } from "../notices/decisionStack";
import { answerLookup } from "../notices/noticeAnswers";
import type { NoticeStore } from "../server/noticeStore";
import type { NoticeRecord } from "../server/notices";
import type { OpenQuestionStore } from "../server/openQuestions";
import type { Outbox } from "../server/outbox";

// What a chat's row and a canvas's Room card say of the agents in it: one is working, one needs you, or how the last
// run ended. Each comes from something the server said, and anything else says nothing. Nothing here never means an
// agent is idle: dohc can't see agents it didn't start, and an older computer or server reports none.
//
// One store per open workspace, over the stores that read each part. A run seen here and gone without its Notice ended
// in a way nobody said, as when its computer went to sleep, so an ending from before it is no longer the last one and
// stays unsaid. That memory outlives the screens and the background, unlike the runs themselves.

export interface AgentState {
  readonly kind: "working" | "needs-you" | "ended";
  /** The one agent working, shown before `text` and cut short before it. */
  readonly name?: string;
  readonly text: string;
}

/** By thread, what is known of the open workspace's agents. */
export interface AgentFacts {
  /** The names of the agents running in it. */
  readonly working: ReadonlyMap<string, readonly string[]>;
  readonly asking: ReadonlySet<string>;
  /** Its newest run's end by the server's clock, with null words for one that says nothing any more, or never did. */
  readonly ended: ReadonlyMap<string, { readonly atMs: number; readonly text: string | null }>;
  /** A run seen in it ended unsaid: only an end after this counts for a chat that holds it. */
  readonly unsaid: ReadonlyMap<string, number>;
}

export interface AgentStates {
  facts(): AgentFacts;
  /** Called only when the facts change. */
  subscribe(listener: () => void): () => void;
  /** Reads runs and open questions, and follows Notices, until the returned function runs. */
  want(): () => void;
  stop(): void;
}

/** How long a run's end is news. Its Notice stays in Notices. */
export const ENDED_SHOWN_MS = 24 * 60 * 60 * 1000;
/** How far the server's clock may run ahead of the phone's before an end's age means nothing. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export const NO_FACTS: AgentFacts = {
  working: new Map(),
  asking: new Set(),
  ended: new Map(),
  unsaid: new Map(),
};

const outcomeWords: Record<AgentRunOutcome, string> = {
  finished: agentStateWords.replied,
  "no-reply": agentStateWords.noReply,
  "not-started": agentStateWords.notStarted,
  stopped: agentStateWords.stopped,
  failed: agentStateWords.unfinished,
  "timed-out": agentStateWords.unfinished,
  restarted: agentStateWords.unfinished,
  quit: agentStateWords.unfinished,
};

/** What the chat holding these threads says of its agents, or null for nothing. */
export function agentState(facts: AgentFacts, threadIds: readonly string[]): AgentState | null {
  const names = [...new Set(threadIds.flatMap((thread) => facts.working.get(thread) ?? []))];
  if (names.length === 1)
    return { kind: "working", name: names[0]!, text: agentStateWords.isWorking };
  if (names.length > 1) return { kind: "working", text: agentStateWords.manyWorking(names.length) };
  if (threadIds.some((thread) => facts.asking.has(thread)))
    return { kind: "needs-you", text: agentStateWords.needsYou };
  // The newest run decides, even when nothing says how it ended: an older run's end would pass for its.
  const unsaid = Math.max(...threadIds.map((thread) => facts.unsaid.get(thread) ?? -Infinity));
  let last: { readonly atMs: number; readonly text: string | null } | null = null;
  for (const thread of threadIds) {
    const end = facts.ended.get(thread);
    if (end && (!last || last.atMs < end.atMs)) last = end;
  }
  return last && last.text !== null && last.atMs > unsaid
    ? { kind: "ended", text: last.text }
    : null;
}

/** All a label says, for VoiceOver. */
export const spokenState = ({ name, text }: AgentState): string =>
  name ? `${name} ${text}` : text;

export function createAgentStates(options: {
  readonly workspaceId: string;
  readonly scope: { readonly origin: string; readonly accountId: string };
  readonly wakes: Pick<ChatWakes, "wantRuns" | "runs" | "runsKnown" | "subscribe">;
  readonly questions: Pick<OpenQuestionStore, "state" | "subscribe" | "want" | "reread">;
  readonly notices: Pick<NoticeStore, "state" | "subscribe">;
  readonly outbox: Pick<Outbox, "state" | "subscribe">;
}): AgentStates {
  const { workspaceId, scope, wakes, questions, notices, outbox } = options;
  const listeners = new Set<() => void>();
  // The last run seen in each thread, until its Notice comes, and the newest end known when it was. That end is unknown
  // until the Notices are confirmed.
  const seen = new Map<string, { readonly runId: string; after: number | null }>();
  // Questions this phone answered, and the list that will know. Until it does, an older list still names them.
  const answered = new Map<string, number | null>();
  let facts = NO_FACTS;
  let key = "";
  let wants = 0;
  let stopped = false;
  let release: (() => void)[] = [];
  let expiry: ReturnType<typeof setTimeout> | null = null;

  function endOf(notice: NoticeRecord, now: number): string | null {
    const age = now - notice.createdAtMs;
    return notice.runResult &&
      notice.readAtMs === null &&
      notice.dismissedAtMs === null &&
      age >= -CLOCK_SKEW_MS &&
      age < ENDED_SHOWN_MS
      ? outcomeWords[notice.runResult.outcome]
      : null;
  }

  function asking(): string[] {
    const list = questions.state();
    const answers = answerLookup(outbox.state(), scope);
    const threads = new Set<string>();
    for (const question of list.questions) {
      if (question.workspaceId !== workspaceId) continue;
      const id = questionId(question);
      const stand = answersStand(answers(question.workspaceId, question.messageId));
      if (stand === "sending") {
        answered.set(id, null);
        continue;
      }
      // Saved, or handed over to a read since it was sending: the next list decides.
      if (stand === "saved" || (stand === null && answered.get(id) === null)) {
        if ((answered.get(id) ?? null) === null) answered.set(id, questions.reread());
      } else if (stand === "unsent") answered.delete(id);
      const from = answered.get(id);
      if (typeof from === "number") {
        if (stand === "saved" || list.asOf < from) continue;
        answered.delete(id);
      }
      threads.add(question.threadId);
    }
    return list.confirmed ? [...threads] : [];
  }

  function compute() {
    if (wants === 0 || stopped) return;
    if (expiry !== null) clearTimeout(expiry);
    expiry = null;
    const now = Date.now();
    const { confirmed, latestRuns } = notices.state();
    const latest = new Map<string, NoticeRecord>();
    if (confirmed)
      for (const notice of latestRuns)
        if (notice.workspaceId === workspaceId) latest.set(notice.target!.thread!, notice);
    const newest = Math.max(0, ...[...latest.values()].map((notice) => notice.createdAtMs));

    const working = new Map<string, string[]>();
    for (const run of wakes.runs(workspaceId)) {
      // Its Notice came first: it's over, whatever the last answer about runs said.
      if (latest.get(run.threadId)?.target?.run === run.runId) continue;
      working.set(run.threadId, [...(working.get(run.threadId) ?? []), run.agentName].sort());
      seen.set(run.threadId, { runId: run.runId, after: confirmed ? newest : null });
    }
    const unsaid = new Map<string, number>();
    for (const [thread, run] of seen) {
      if (latest.get(thread)?.target?.run === run.runId) seen.delete(thread);
      else {
        if (run.after === null && confirmed) run.after = newest;
        unsaid.set(thread, run.after ?? Infinity);
      }
    }

    // Until the server has said which runs go now, one that does could have an older end shown for it.
    const ended = new Map<string, { atMs: number; text: string | null }>();
    if (wakes.runsKnown(workspaceId)) {
      let next = Infinity;
      for (const [thread, notice] of latest) {
        const text = endOf(notice, now);
        ended.set(thread, { atMs: notice.createdAtMs, text });
        if (text !== null) next = Math.min(next, notice.createdAtMs + ENDED_SHOWN_MS - now);
      }
      if (next !== Infinity) expiry = setTimeout(compute, next);
    }

    const threads = asking().sort();
    const sorted = <Value>(map: ReadonlyMap<string, Value>) =>
      [...map].sort(([a], [b]) => (a < b ? -1 : 1));
    const said = JSON.stringify([sorted(working), threads, sorted(ended), sorted(unsaid)]);
    if (said === key) return;
    key = said;
    facts = { working, asking: new Set(threads), ended, unsaid };
    for (const listener of listeners) listener();
  }

  return {
    facts: () => facts,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    want() {
      if (stopped) return () => undefined;
      wants += 1;
      if (wants === 1) {
        release = [
          ...[wakes, questions, notices, outbox].map((source) => source.subscribe(compute)),
          wakes.wantRuns(workspaceId),
          questions.want(),
        ];
        compute();
      }
      let wanted = true;
      return () => {
        if (!wanted) return;
        wanted = false;
        wants -= 1;
        if (wants > 0 || stopped) return;
        leave();
      };
    },
    stop() {
      stopped = true;
      leave();
      listeners.clear();
    },
  };

  function leave() {
    if (expiry !== null) clearTimeout(expiry);
    expiry = null;
    for (const each of release) each();
    release = [];
    // Nothing follows it any more, so nothing it says holds.
    facts = NO_FACTS;
    key = "";
  }
}
