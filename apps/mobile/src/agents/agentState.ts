import { agentStateWords } from "@dohc/interface-words/notices";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import type { ChatWakes } from "../conversation/chatWakeState";
import type { NoticeStore } from "../server/noticeStore";
import type { OpenQuestionStore } from "../server/openQuestions";
import type { Outbox } from "../server/outbox";

// What a chat's row and a canvas's Room card say of the agents in it: one is working, or one needs you. Each comes from
// something the server said, and anything else says nothing. Nothing here never means an agent is idle or done: dohc
// can't see agents it didn't start, and an older computer or server reports none. How a run ended is in Notices.
//
// One end is shown as it happens, for a moment: a job this person asked for that they were watching finish. The phone
// must have seen that very run going, without a break since, and then get its own Notice, saying the agent replied and
// the owner asked. It says nothing of any other run, and a run that ended unwatched, or before, never has its moment.
//
// One store per open workspace, over the stores that read each part.

export interface AgentState {
  readonly kind: "working" | "needs-you" | "done";
  /** The one agent working, shown before `text` and cut short before it. */
  readonly name?: string;
  readonly agentId?: string;
  readonly text: string;
  /** Which finish `done` shows, for its one beat. */
  readonly finish?: number;
}

/** A job just seen to finish. Those heard of together share a number, and the newest has the highest. */
interface Finish {
  readonly agentId: string;
  readonly name: string;
  readonly finish: number;
}

/** By thread, what is known of the open workspace's agents. */
export interface AgentFacts {
  readonly working: ReadonlyMap<
    string,
    readonly { readonly agentId: string; readonly name: string }[]
  >;
  readonly asking: ReadonlySet<string>;
  /** The agent whose job was just seen to finish in it. */
  readonly done: ReadonlyMap<string, Finish>;
}

export interface AgentStates {
  facts(): AgentFacts;
  /** Called only when the facts change. */
  subscribe(listener: () => void): () => void;
  /** Reads runs until the returned function runs, for a screen that shows the replies themselves. */
  watch(): () => void;
  /** Reads runs and open questions until the returned function runs. */
  want(): () => void;
  /** Whether a finish has yet to have its moment. */
  unclaimed(finish: number): boolean;
  /** Whether a finish on screen has its beat now: true once, and never for one older than another that had it. */
  claim(finish: number): boolean;
  /** The app left the foreground: nothing is watched, whenever its screens hear of it. */
  pause(): void;
  /** Back, it watches a run again once the server says anew that it's going. */
  resume(): void;
  /** Follows this phone's answers, whether or not a screen wants the rest, until the returned function runs. */
  start(): () => void;
}

export const NO_FACTS: AgentFacts = { working: new Map(), asking: new Set(), done: new Map() };

/** How long a finished job stays in sight. */
export const DONE_MS = 2_600;
/** How long after it was last seen going a run's Notice still ends it before the person's eyes. */
const WATCHED_MS = 30_000;
/** How long one screen may take to hand over to the next. A finish and the runs watched stay through it. */
export const HANDOFF_MS = 100;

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
  const done = newestFinish(facts, threadIds);
  return done && { kind: "done", ...done, text: agentStateWords.isDone };
}

/** The newest finish in these threads. */
export function newestFinish(facts: AgentFacts, threadIds: Iterable<string>): Finish | null {
  let newest: Finish | null = null;
  for (const thread of threadIds) {
    const done = facts.done.get(thread);
    if (done && done.finish > (newest?.finish ?? 0)) newest = done;
  }
  return newest;
}

/** All a label says, for VoiceOver. */
export const spokenState = ({ name, text }: AgentState): string =>
  name ? `${name} ${text}` : text;

export function createAgentStates(options: {
  readonly workspaceId: string;
  readonly scope: { readonly origin: string; readonly accountId: string };
  readonly wakes: Pick<ChatWakes, "wantRuns" | "runs" | "recheckRuns" | "subscribe">;
  readonly questions: Pick<OpenQuestionStore, "state" | "subscribe" | "want" | "reread">;
  readonly notices: Pick<NoticeStore, "state" | "subscribe">;
  readonly outbox: Pick<Outbox, "state" | "subscribe">;
}): AgentStates {
  const { workspaceId, scope, wakes, questions, notices, outbox } = options;
  const listeners = new Set<() => void>();
  /**
   * The questions this phone answered, by ID: null while an answer is on its way, then the number of the first list to
   * know of it. Until that one, a list may still name the question.
   */
  const answered = new Map<string, number | null>();
  /** Those of them an answer the outbox holds now names. */
  let answers: ReadonlyMap<string, "sending" | "saved"> = new Map();
  /**
   * The first list to trust: one asked for since this store started. The list outlives a workspace switch, and answers
   * settled before the switch may not be on it.
   */
  let since = Infinity;
  /** The runs seen going on this visit, and when each last was. */
  const watched = new Map<
    string,
    {
      readonly threadId: string;
      readonly agentId: string;
      readonly name: string;
      /** The last answer still named it: nothing publishes again while that holds. */
      going: boolean;
      seenAt: number;
    }
  >();
  const done = new Map<string, Finish & { readonly until: number }>();
  let finishes = 0;
  let claimed = 0;
  let paused = false;
  /** The runs held since before nobody last looked. Each may have ended then, and a new answer names it anew. */
  let old: ReadonlySet<PhoneAgentRun> = new Set();
  let fading: ReturnType<typeof setTimeout> | null = null;
  let facts = NO_FACTS;
  let key = "";
  let wants = 0;
  let release: (() => void)[] = [];
  let leaving: ReturnType<typeof setTimeout> | null = null;

  /** Follows this phone's answers, whatever the list names yet, and with no screen wanting any of it. */
  function followAnswers() {
    const state = outbox.state();
    const next = new Map<string, "sending" | "saved">();
    // One the server refused, or that waits for the person and was never tried, answers nothing, but takes nothing from
    // another that does. Any other may be on the server already, or gets there with nothing more from the person.
    if (state?.status === "ready")
      for (const record of state.records) {
        const { origin, accountId, workspaceId: at, write, stage } = record;
        if (origin !== scope.origin || accountId !== scope.accountId || at !== workspaceId)
          continue;
        if (write.operation !== "reply" || !write.args.resolves) continue;
        if (stage === "refused" || (record.withheld && !record.attempted)) continue;
        const { messageId } = write.args.resolves;
        if (stage === "saved" || next.get(messageId) !== "saved")
          next.set(messageId, stage === "saved" ? "saved" : "sending");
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
    if (!list.confirmed || list.asOf < since) return [];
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
    // A run is over once its Notice is here, even a dismissed one, whatever the last answer about runs said.
    const ended = new Map(
      notices
        .state()
        .agentRuns.filter((notice) => notice.workspaceId === workspaceId)
        .map((notice) => [notice.target?.run, notice] as const),
    );
    const now = performance.now();
    const finish = finishes + 1;
    const live = new Set(wakes.runs(workspaceId).map((run) => run.runId));
    for (const [runId, run] of watched) {
      if (run.going) run.seenAt = now;
      run.going = live.has(runId);
      const { threadId, agentId, name, seenAt } = run;
      const notice = ended.get(runId);
      if (!notice && now - seenAt <= WATCHED_MS) continue;
      watched.delete(runId);
      if (!notice || now - seenAt > WATCHED_MS) continue;
      if (notice.runResult?.outcome !== "finished" || notice.runResult.askedBy !== "owner")
        continue;
      finishes = finish;
      done.set(threadId, { agentId, name, finish, until: now + DONE_MS });
    }
    for (const [thread, { until }] of done) if (until <= now) done.delete(thread);
    if (fading !== null) clearTimeout(fading);
    fading = null;
    if (done.size > 0)
      fading = setTimeout(compute, Math.min(...[...done.values()].map((each) => each.until)) - now);
    const working = new Map<string, { agentId: string; name: string }[]>();
    for (const run of wakes.runs(workspaceId)) {
      const { runId, threadId, agentId, agentName: name } = run;
      if (ended.has(runId)) continue;
      working.set(threadId, [...(working.get(threadId) ?? []), { agentId, name }]);
      if (!paused && !old.has(run))
        watched.set(runId, { threadId, agentId, name, going: true, seenAt: now });
    }
    const threads = asking();
    const landed = [...done].map(
      ([thread, { agentId, name, finish }]) => [thread, { agentId, name, finish }] as const,
    );
    const said = JSON.stringify([
      [...working].sort(([a], [b]) => (a < b ? -1 : 1)),
      threads,
      landed,
    ]);
    if (said !== key) {
      key = said;
      facts = { working, asking: new Set(threads), done: new Map(landed) };
      for (const listener of listeners) listener();
    }
  }

  /** Looked away: what ends now ends unwatched. */
  function lookAway() {
    watched.clear();
    done.clear();
    if (fading !== null) clearTimeout(fading);
    fading = null;
  }

  /** Looks again, at nothing it held until the server says it still goes. */
  function lookAnew() {
    old = new Set(wakes.runs(workspaceId));
    wakes.recheckRuns(workspaceId);
  }

  function leave() {
    if (leaving !== null) clearTimeout(leaving);
    leaving = null;
    for (const each of release) each();
    release = [];
    lookAway();
    // Nothing follows it any more, so nothing it says holds.
    facts = NO_FACTS;
    key = "";
  }

  function watch() {
    wants += 1;
    if (leaving !== null) {
      clearTimeout(leaving);
      leaving = null;
      compute();
    } else if (wants === 1) {
      lookAnew();
      release = [
        ...[wakes, questions, notices].map((source) => source.subscribe(compute)),
        wakes.wantRuns(workspaceId),
      ];
      compute();
    }
    let wanted = true;
    return () => {
      if (!wanted) return;
      wanted = false;
      wants -= 1;
      if (wants === 0) leaving = setTimeout(leave, HANDOFF_MS);
    };
  }

  return {
    facts: () => facts,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    watch,
    want() {
      const unwatch = watch();
      const unasked = questions.want();
      return () => {
        unwatch();
        unasked();
      };
    },
    unclaimed: (finish) => finish > claimed,
    claim(finish) {
      if (finish <= claimed) return false;
      claimed = finish;
      return true;
    },
    pause() {
      paused = true;
      if (leaving !== null) leave();
      lookAway();
      compute();
    },
    resume() {
      if (!paused) return;
      paused = false;
      lookAnew();
      compute();
    },
    start() {
      since = questions.reread();
      followAnswers();
      compute();
      return outbox.subscribe(() => {
        followAnswers();
        compute();
      });
    },
  };
}
