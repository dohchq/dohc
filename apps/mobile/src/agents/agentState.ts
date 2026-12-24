import { agentStateWords } from "@dohc/interface-words/notices";
import type { ChatWakes } from "../conversation/chatWakeState";
import type { NoticeStore } from "../server/noticeStore";
import type { OpenQuestionStore } from "../server/openQuestions";
import type { Outbox } from "../server/outbox";

// What a chat's row and a canvas's Room card say of the agents in it: one is working, or one needs you. Each comes from
// something the server said, and anything else says nothing. Nothing here never means an agent is idle or done: dohc
// can't see agents it didn't start, and an older computer or server reports none. How a run ended is in Notices.
//
// One store per open workspace, over the stores that read each part.

export interface AgentState {
  readonly kind: "working" | "needs-you";
  /** The one agent working, shown before `text` and cut short before it. */
  readonly name?: string;
  readonly agentId?: string;
  readonly text: string;
}

/** By thread, what is known of the open workspace's agents. */
export interface AgentFacts {
  readonly working: ReadonlyMap<
    string,
    readonly { readonly agentId: string; readonly name: string }[]
  >;
  readonly asking: ReadonlySet<string>;
}

export interface AgentStates {
  facts(): AgentFacts;
  /** Called only when the facts change. */
  subscribe(listener: () => void): () => void;
  /** Reads runs and open questions until the returned function runs. */
  want(): () => void;
  /** Follows this phone's answers, whether or not a screen wants the rest, until the returned function runs. */
  start(): () => void;
}

export const NO_FACTS: AgentFacts = { working: new Map(), asking: new Set() };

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
  return threadIds.some((thread) => facts.asking.has(thread))
    ? { kind: "needs-you", text: agentStateWords.needsYou }
    : null;
}

/** All a label says, for VoiceOver. */
export const spokenState = ({ name, text }: AgentState): string =>
  name ? `${name} ${text}` : text;

export function createAgentStates(options: {
  readonly workspaceId: string;
  readonly scope: { readonly origin: string; readonly accountId: string };
  readonly wakes: Pick<ChatWakes, "wantRuns" | "runs" | "subscribe">;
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
  let facts = NO_FACTS;
  let key = "";
  let wants = 0;
  let release: (() => void)[] = [];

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
    const over = new Set(
      notices
        .state()
        .agentRuns.filter((notice) => notice.workspaceId === workspaceId)
        .map((notice) => notice.target?.run),
    );
    const working = new Map<string, { agentId: string; name: string }[]>();
    for (const { runId, threadId, agentId, agentName } of wakes.runs(workspaceId))
      if (!over.has(runId))
        working.set(threadId, [...(working.get(threadId) ?? []), { agentId, name: agentName }]);
    const threads = asking();
    const said = JSON.stringify([[...working].sort(([a], [b]) => (a < b ? -1 : 1)), threads]);
    if (said === key) return;
    key = said;
    facts = { working, asking: new Set(threads) };
    for (const listener of listeners) listener();
  }

  function leave() {
    for (const each of release) each();
    release = [];
    // Nothing follows it any more, so nothing it says holds.
    facts = NO_FACTS;
    key = "";
  }

  return {
    facts: () => facts,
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
