import { agentStateWords } from "@dohc/interface-words/notices";
import type { AgentRunOutcome } from "@dohc/workspace-contracts/relay";
import type { ChatWakes } from "../conversation/chatWakeState";
import { answersStand } from "../notices/decisionStack";
import { answerLookup } from "../notices/noticeAnswers";
import type { NoticeStore } from "../server/noticeStore";
import type { NoticeRecord } from "../server/notices";
import type { OpenQuestionStore } from "../server/openQuestions";
import type { Outbox } from "../server/outbox";

// What a chat's row and a canvas's Room card say of the agents in it: one is working, one needs you, or how the last
// run ended. Each comes from something the server said, and anything else says nothing. Nothing here never means an
// agent is idle: dohc can't see agents it didn't start, and an older computer or server reports none.
//
// One store per open workspace, over the stores that read each part. It keeps two kinds of proof for as long as it
// lives, through leases, screens and the background: the order it first heard of each run in, and which runs a Notice
// ended. A time can't order runs, since a computer that was away posts its Notice late. So once the phone has heard of
// a run in a chat, the last one it heard of must be over before the chat says how anything ended. One that went without
// a Notice, as when its computer went to sleep, leaves the chat saying nothing until its Notice or a later run comes.
// Runs that all began and ended unheard go by when the server took their Notices, the only order there is.

export interface AgentState {
  readonly kind: "working" | "needs-you" | "ended";
  /** The one agent working, shown before `text` and cut short before it. */
  readonly name?: string;
  readonly agentId?: string;
  readonly text: string;
}

interface Ending {
  /** By the server's clock. */
  readonly atMs: number;
  /** Null once it's read, dismissed or old, or when its computer never said. */
  readonly text: string | null;
  /** The place of its run among those heard of, or null for one that ran unheard. */
  readonly order: number | null;
}

/** By thread, what is known of the open workspace's agents. */
export interface AgentFacts {
  readonly working: ReadonlyMap<
    string,
    readonly { readonly agentId: string; readonly name: string }[]
  >;
  readonly asking: ReadonlySet<string>;
  /** Its newest agent-run Notice's end. */
  readonly ended: ReadonlyMap<string, Ending>;
  /** The last run heard of in it, with its end once its Notice came. */
  readonly last: ReadonlyMap<string, { readonly order: number; readonly end: Ending | null }>;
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
  last: new Map(),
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
  // Two agents can share a name, and one agent can run on two computers.
  const agents = new Map(
    threadIds.flatMap((thread) =>
      (facts.working.get(thread) ?? []).map(({ agentId, name }) => [agentId, name] as const),
    ),
  );
  if (agents.size > 1) return { kind: "working", text: agentStateWords.manyWorking(agents.size) };
  for (const [agentId, name] of agents)
    return { kind: "working", name, agentId, text: agentStateWords.isWorking };
  if (threadIds.some((thread) => facts.asking.has(thread)))
    return { kind: "needs-you", text: agentStateWords.needsYou };
  const text = lastEnd(facts, threadIds)?.text;
  return text ? { kind: "ended", text } : null;
}

/** How the chat's last run ended, or null when nothing proves which that was. */
function lastEnd(facts: AgentFacts, threadIds: readonly string[]): Ending | null {
  let last: { readonly order: number; readonly end: Ending | null } | null = null;
  let newest: Ending | null = null;
  for (const thread of threadIds) {
    const heard = facts.last.get(thread);
    if (heard && (!last || last.order < heard.order)) last = heard;
    const end = facts.ended.get(thread);
    if (end && (!newest || newest.atMs < end.atMs)) newest = end;
  }
  if (!last) return newest;
  if (!last.end) return null;
  // An earlier run's Notice can come after the last one's.
  return newest && (newest.order === null || newest.order >= last.order) ? newest : last.end;
}

/** All a label says, for VoiceOver. */
export const spokenState = ({ name, text }: AgentState): string =>
  name ? `${name} ${text}` : text;

const byKey = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) =>
  a < b ? -1 : 1;

export function createAgentStates(options: {
  readonly workspaceId: string;
  readonly scope: { readonly origin: string; readonly accountId: string };
  readonly wakes: Pick<ChatWakes, "wantRuns" | "runs" | "runsHeard" | "runsKnown" | "subscribe">;
  readonly questions: Pick<OpenQuestionStore, "state" | "subscribe" | "want" | "reread">;
  readonly notices: Pick<NoticeStore, "state" | "subscribe">;
  readonly outbox: Pick<Outbox, "state" | "subscribe">;
}): AgentStates {
  const { workspaceId, scope, wakes, questions, notices, outbox } = options;
  const listeners = new Set<() => void>();
  /** Each run heard of: its thread, and its place among them. */
  const heard = new Map<string, { readonly thread: string; readonly order: number }>();
  /** The runs a Notice ended, which a later failed read doesn't undo. */
  const over = new Set<string>();
  /**
   * The questions this phone answered, by ID: null while an answer is on its way, then the number of the first list to
   * know of it. Until that one, a list may still name the question.
   */
  const answered = new Map<string, number | null>();
  /** Those of them an answer the outbox holds now names. */
  let answers: ReadonlyMap<string, "sending" | "saved"> = new Map();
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

  /** Follows this phone's answers, whatever the list names yet, and with no screen wanting any of it. */
  function followAnswers() {
    const state = outbox.state();
    const next = new Map<string, "sending" | "saved">();
    if (state?.status === "ready") {
      const lookup = answerLookup(state, scope);
      for (const { origin, accountId, workspaceId: at, write } of state.records) {
        if (origin !== scope.origin || accountId !== scope.accountId || at !== workspaceId)
          continue;
        if (write.operation !== "reply" || !write.args.resolves) continue;
        const { messageId } = write.args.resolves;
        const stand = answersStand(lookup(workspaceId, messageId));
        if (stand === "sending" || stand === "saved") next.set(messageId, stand);
        else answered.delete(messageId);
      }
    }
    answers = next;
    for (const [messageId, stand] of next)
      if (stand === "sending" || !answered.has(messageId)) answered.set(messageId, null);
    // Saved, or handed over to a read since: a list asked for now knows.
    const settled = [...answered].filter(
      ([messageId, from]) => from === null && next.get(messageId) !== "sending",
    );
    if (settled.length === 0) return;
    const from = questions.reread();
    for (const [messageId] of settled) answered.set(messageId, from);
  }

  function asking(): string[] {
    const list = questions.state();
    if (!list.confirmed) return [];
    const threads = new Set<string>();
    for (const { workspaceId: at, threadId, messageId } of list.questions) {
      const from = answered.get(messageId);
      if (at !== workspaceId || answers.has(messageId) || from === null) continue;
      if (from === undefined || list.asOf >= from) threads.add(threadId);
    }
    return [...threads].sort();
  }

  function compute() {
    if (wants === 0 || stopped) return;
    if (expiry !== null) clearTimeout(expiry);
    expiry = null;
    const now = Date.now();
    const { current, agentRuns } = notices.state();
    for (const run of wakes.runsHeard(workspaceId))
      if (!heard.has(run.runId)) heard.set(run.runId, { thread: run.threadId, order: heard.size });

    const ends = new Map<string, Ending>();
    const ended = new Map<string, Ending>();
    if (current)
      for (const notice of agentRuns) {
        const { thread, run } = notice.target ?? {};
        if (notice.workspaceId !== workspaceId || thread === undefined) continue;
        const order = (run !== undefined ? heard.get(run)?.order : undefined) ?? null;
        const end = { atMs: notice.createdAtMs, text: endOf(notice, now), order };
        if (run !== undefined) {
          over.add(run);
          ends.set(run, end);
        }
        // Newest first.
        if (!ended.has(thread)) ended.set(thread, end);
      }

    const working = new Map<string, { agentId: string; name: string }[]>();
    for (const { runId, threadId, agentId, agentName } of wakes.runs(workspaceId))
      if (!over.has(runId))
        working.set(threadId, [...(working.get(threadId) ?? []), { agentId, name: agentName }]);
    const last = new Map<string, { order: number; end: Ending | null }>();
    // In the order heard, so a thread keeps its last.
    for (const [runId, { thread, order }] of heard)
      last.set(thread, { order, end: ends.get(runId) ?? null });

    // Until the server has said which runs go now, one that does could have an older end shown for it.
    const known = current && wakes.runsKnown(workspaceId);
    if (known) {
      const left = [...ends.values(), ...ended.values()]
        .filter((end) => end.text !== null)
        .map((end) => end.atMs + ENDED_SHOWN_MS - now);
      if (left.length > 0) expiry = setTimeout(compute, Math.min(...left));
    }
    const next: AgentFacts = {
      working,
      asking: new Set(asking()),
      ended: known ? ended : new Map(),
      last: known ? last : new Map(),
    };
    const said = JSON.stringify([
      [...next.working].sort(byKey),
      [...next.asking],
      [...next.ended].sort(byKey),
      [...next.last].sort(byKey),
    ]);
    if (said === key) return;
    key = said;
    facts = next;
    for (const listener of listeners) listener();
  }

  const unfollow = outbox.subscribe(() => {
    followAnswers();
    compute();
  });
  followAnswers();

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
          ...[wakes, questions, notices].map((source) => source.subscribe(compute)),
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
      unfollow();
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
