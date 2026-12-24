import { agentStateWords } from "@dohc/interface-words/notices";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import type { OpenQuestion } from "@dohc/workspace-contracts/phone-reads";
import type { AgentRunOutcome } from "@dohc/workspace-contracts/relay";
import type { NoticeRecord } from "../server/notices";

// What a chat's row and a canvas's Room card say of the agents in it: one is working, one needs you, or how the last
// run ended. Each comes from something the server said, and anything else says nothing. Nothing here never means an
// agent is idle: dohc can't see agents it didn't start, and an older computer or server reports none.

export interface AgentState {
  readonly kind: "working" | "needs-you" | "ended";
  readonly text: string;
}

/** What the phone knows of agents in the open workspace. */
export interface AgentFacts {
  readonly runs: readonly PhoneAgentRun[];
  /** The threads of the open questions, from a list whose latest read answered. */
  readonly asking: ReadonlySet<string>;
  /** Each thread's newest agent-run Notice, unread or not. */
  readonly latest: ReadonlyMap<string, NoticeRecord>;
}

/** How long a run's end is news. Its Notice stays in Notices. */
export const ENDED_SHOWN_MS = 24 * 60 * 60 * 1000;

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

export function agentFacts(
  workspaceId: string,
  runs: readonly PhoneAgentRun[],
  questions: { readonly questions: readonly OpenQuestion[]; readonly confirmed: boolean } | null,
  notices: readonly NoticeRecord[],
): AgentFacts {
  const latest = new Map<string, NoticeRecord>();
  for (const notice of notices) {
    const thread = notice.target?.thread;
    if (notice.kind !== "agent-run" || notice.workspaceId !== workspaceId || thread === undefined)
      continue;
    const known = latest.get(thread);
    if (!known || known.createdAtMs < notice.createdAtMs) latest.set(thread, notice);
  }
  return {
    runs,
    asking: new Set(
      questions?.confirmed
        ? questions.questions
            .filter((question) => question.workspaceId === workspaceId)
            .map((question) => question.threadId)
        : [],
    ),
    latest,
  };
}

/** What the chat holding these threads says of its agents, or null for nothing. */
export function agentState(
  facts: AgentFacts,
  threadIds: readonly string[],
  nowMs: number,
): AgentState | null {
  const threads = new Set(threadIds);
  const working = facts.runs.filter((run) => threads.has(run.threadId));
  if (working.length > 0)
    return {
      kind: "working",
      text: agentStateWords.working([...new Set(working.map((run) => run.agentName))]),
    };
  if (threadIds.some((thread) => facts.asking.has(thread)))
    return { kind: "needs-you", text: agentStateWords.needsYou };
  let last: NoticeRecord | null = null;
  for (const thread of threadIds) {
    const notice = facts.latest.get(thread);
    if (notice && (!last || last.createdAtMs < notice.createdAtMs)) last = notice;
  }
  // The newest run decides, even when its computer didn't say how it ended: an older run's end would pass for its.
  if (!last?.runResult || last.readAtMs !== null || nowMs - last.createdAtMs > ENDED_SHOWN_MS)
    return null;
  return { kind: "ended", text: outcomeWords[last.runResult.outcome] };
}
