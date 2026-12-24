import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { NO_QUESTIONS } from "../server/openQuestions";
import type { NoticeRecord } from "../server/notices";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import { agentFacts, agentState, type AgentState } from "./agentState";

const noSubscribe = () => () => undefined;
const NO_RUNS: readonly PhoneAgentRun[] = [];
const NO_NOTICES: readonly NoticeRecord[] = [];

/**
 * What the open workspace's chats say of their agents, by the threads each holds. Runs and open questions are read only
 * while `visible`. The answer keeps its identity until something it says could change.
 */
export function useAgentStates(
  visible: boolean,
): (threadIds: readonly string[]) => AgentState | null {
  const { data, wakes, questions, notices } = useAccountStores();
  const workspaceId = data?.workspaceId ?? null;
  useEffect(
    () => (visible && wakes && workspaceId !== null ? wakes.wantRuns(workspaceId) : undefined),
    [visible, wakes, workspaceId],
  );
  useEffect(() => (visible ? questions?.want() : undefined), [visible, questions]);
  const runs = useSyncExternalStore(wakes?.subscribe ?? noSubscribe, () =>
    wakes && workspaceId !== null ? wakes.runs(workspaceId) : NO_RUNS,
  );
  const asked = useSyncExternalStore(questions?.subscribe ?? noSubscribe, () =>
    questions ? questions.state() : NO_QUESTIONS,
  );
  const listed = useSyncExternalStore(notices?.subscribe ?? noSubscribe, () =>
    notices ? notices.state().notices : NO_NOTICES,
  );
  const facts = useMemo(
    () => (workspaceId === null ? null : agentFacts(workspaceId, runs, asked, listed)),
    [workspaceId, runs, asked, listed],
  );
  return useCallback(
    (threadIds) => (facts ? agentState(facts, threadIds, Date.now()) : null),
    [facts],
  );
}
