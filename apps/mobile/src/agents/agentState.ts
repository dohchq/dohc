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
// lives, through leases, screens and the background: when it last heard of each run going, against the others, and
// which runs a Notice ended. A time can't order runs, since a computer that was away posts its Notice late. So once the
// phone has heard of runs in a chat, those it heard of last must all be over before the chat says how anything ended.
// One that went without a Notice, as when its computer went to sleep, leaves the chat saying nothing until its Notice or
// a later run comes. Runs that ended unheard go by when the server took their Notices, the only order there is.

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
}

/** By thread, what is known of the open workspace's agents. */
export interface AgentFacts {
  readonly working: ReadonlyMap<
    string,
    readonly { readonly agentId: string; readonly name: string }[]
  >;
  readonly asking: ReadonlySet<string>;
  /** The newest end of a run that came and went unheard. */
  readonly unheard: ReadonlyMap<string, Ending>;
  /** The runs heard of last in it, together, each with its end, or null while none is known. */
  readonly last: ReadonlyMap<
    string,
    { readonly order: number; readonly ends: readonly (Ending | null)[] }
  >;
}

export interface AgentStates {
  facts(): AgentFacts;
  /** How much it keeps, for its tests. */
  remembered(): { readonly heard: number; readonly over: number; readonly answered: number };
  /** Called only when the facts change. */
  subscribe(listener: () => void): () => void;
  /** Reads runs and open questions, and follows Notices, until the returned function runs. */
  want(): () => void;
  /** Follows this phone's answers, whether or not a screen wants the rest, until the returned function runs. */
  start(): () => void;
}

/** How long a run's end is news. Its Notice stays in Notices. */
export const ENDED_SHOWN_MS = 24 * 60 * 60 * 1000;
/** How far the server's clock may run ahead of the phone's before an end's age means nothing. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/** How many runs it remembers before it lets go of the ones a later run in their thread has replaced. */
const HEARD_MAX = 500;

export const NO_FACTS: AgentFacts = {
  working: new Map(),
  asking: new Set(),
  unheard: new Map(),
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
  let order = 0;
  let ends: (Ending | null)[] = [];
  let unheard: Ending | null = null;
  for (const thread of threadIds) {
    const last = facts.last.get(thread);
    if (last && last.order >= order) {
      ends = last.order > order ? [...last.ends] : [...ends, ...last.ends];
      order = last.order;
    }
    const end = facts.unheard.get(thread);
    if (end && (!unheard || unheard.atMs < end.atMs)) unheard = end;
  }
  const known = ends.filter((end) => end !== null);
  if (known.length < ends.length) return null;
  const { atMs } = unheard ?? { atMs: -Infinity };
  if (known.every((end) => end.atMs < atMs)) return unheard;
  // Of runs last heard of together, nothing says which ended last, so only what holds for all of them is said.
  return known.every((end) => end.text === known[0]!.text) ? known[0]! : null;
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
  /** Each run heard of: its thread, and where the last time it was heard going falls among the others'. */
  const heard = new Map<string, { readonly thread: string; order: number }>();
  /** The runs a Notice ended and when, which neither a failed read nor the server letting the Notice go undoes. */
  const over = new Map<string, number>();
  /** When the newest run to end unheard in each thread did, though the server lets its Notice go before an older one. */
  const newestUnheard = new Map<string, number>();
  /** Threads it had to forget a run of whose end it never knew. That run's Notice would pass for an unheard one's. */
  const patchy = new Set<string>();
  /** The runs the last answer that differed named, and how many there were. */
  let going = "";
  let order = 0;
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
    // This list knows of them, and so does any after it.
    for (const [messageId, from] of answered)
      if (from !== null && list.asOf >= from && !answers.has(messageId)) answered.delete(messageId);
    return [...threads].sort();
  }

  function compute() {
    if (wants === 0) return;
    if (expiry !== null) clearTimeout(expiry);
    expiry = null;
    const now = Date.now();
    const { current, agentRuns } = notices.state();
    const ends = new Map<string, Ending>();
    const unheard = new Map<string, Ending>();
    const mine = current
      ? agentRuns.filter((notice) => notice.workspaceId === workspaceId && notice.target?.thread)
      : [];
    for (const notice of mine) {
      const run = notice.target?.run;
      if (run === undefined) continue;
      over.set(run, notice.createdAtMs);
      ends.set(run, { atMs: notice.createdAtMs, text: endOf(notice, now) });
    }

    // Each run is as late as the last answer that named it, so one that outlasts another comes after it. Only an answer
    // moves one: another's Notice says nothing of whether it still went.
    const named = wakes.runsHeard(workspaceId);
    const ids = JSON.stringify(named.map((run) => run.runId).sort());
    if (ids !== going) {
      going = ids;
      order += 1;
      for (const { runId, threadId } of named)
        if (!over.has(runId)) heard.set(runId, { thread: threadId, order });
    }

    const working = new Map<string, { agentId: string; name: string }[]>();
    for (const { runId, threadId, agentId, agentName } of wakes.runs(workspaceId))
      if (!over.has(runId))
        working.set(threadId, [...(working.get(threadId) ?? []), { agentId, name: agentName }]);
    const last = new Map<string, { order: number; ends: (Ending | null)[] }>();
    for (const [runId, run] of heard) {
      // One whose Notice the server has since let go is over, and that end is no longer news.
      const atMs = over.get(runId);
      const end = ends.get(runId) ?? (atMs === undefined ? null : { atMs, text: null });
      const known = last.get(run.thread);
      if (!known || known.order < run.order)
        last.set(run.thread, { order: run.order, ends: [end] });
      else if (known.order === run.order) known.ends.push(end);
    }
    for (const notice of mine) {
      const { thread, run } = notice.target!;
      if (run !== undefined && heard.has(run)) continue;
      const newest = newestUnheard.get(thread!) ?? 0;
      if (notice.createdAtMs < newest) continue;
      newestUnheard.set(thread!, notice.createdAtMs);
      // In a patchy thread it may be a forgotten run's, late, so it says nothing but that something ended.
      const text = patchy.has(thread!) ? null : endOf(notice, now);
      unheard.set(thread!, { atMs: notice.createdAtMs, text });
    }
    for (const [thread, atMs] of newestUnheard)
      if (!unheard.has(thread)) unheard.set(thread, { atMs, text: null });
    if (current) forget(ends, last);

    // Until the server has said which runs go now, one that does could have an older end shown for it.
    const known = current && wakes.runsKnown(workspaceId);
    if (known) {
      const left = [...ends.values(), ...unheard.values()]
        .filter((end) => end.text !== null)
        .map((end) => end.atMs + ENDED_SHOWN_MS - now);
      if (left.length > 0) expiry = setTimeout(compute, Math.min(...left));
    }
    const next: AgentFacts = {
      working,
      asking: new Set(asking()),
      unheard: known ? unheard : new Map(),
      last: known ? last : new Map(),
    };
    const said = JSON.stringify([
      [...next.working].sort(byKey),
      [...next.asking],
      [...next.unheard].sort(byKey),
      [...next.last].sort(byKey),
    ]);
    if (said === key) return;
    key = said;
    facts = next;
    for (const listener of listeners) listener();
  }

  /** Lets go of what can no longer change an answer, so a workspace left open for weeks keeps little. */
  function forget(
    ends: ReadonlyMap<string, Ending>,
    last: ReadonlyMap<string, { readonly order: number }>,
  ) {
    for (const [runId, { thread, order: at }] of heard) {
      // While its Notice is listed, it must still be told from a run nobody heard of.
      if (at === last.get(thread)!.order || ends.has(runId)) continue;
      if (!over.has(runId)) {
        if (heard.size <= HEARD_MAX) continue;
        patchy.add(thread);
      }
      heard.delete(runId);
    }
    const listed = new Set(wakes.runsHeard(workspaceId).map((run) => run.runId));
    for (const runId of over.keys())
      if (!ends.has(runId) && !heard.has(runId) && !listed.has(runId)) over.delete(runId);
  }

  return {
    facts: () => facts,
    remembered: () => ({ heard: heard.size, over: over.size, answered: answered.size }),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    want() {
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
        if (wants === 0) leave();
      };
    },
    start() {
      followAnswers();
      compute();
      return outbox.subscribe(() => {
        followAnswers();
        compute();
      });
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
