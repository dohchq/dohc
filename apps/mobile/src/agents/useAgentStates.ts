import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { agentState, NO_FACTS, type AgentState } from "./agentState";

const noSubscribe = () => () => undefined;

/**
 * What the open workspace's chats say of their agents, by the threads each holds. Runs and open questions are read only
 * while `visible`. The answer keeps its identity until something it says changes.
 */
export function useAgentStates(
  visible: boolean,
): (threadIds: readonly string[]) => AgentState | null {
  const { agents } = useAccountStores();
  useEffect(() => (visible ? agents?.want() : undefined), [visible, agents]);
  const facts = useSyncExternalStore(agents?.subscribe ?? noSubscribe, () =>
    agents ? agents.facts() : NO_FACTS,
  );
  return useCallback((threadIds) => agentState(facts, threadIds), [facts]);
}

/** Watches the open workspace's agents while `visible`, for a screen that shows the reply itself: a job seen to finish there has its beat. */
export function useWatchAgents(visible: boolean): void {
  const { agents } = useAccountStores();
  useEffect(() => (visible ? agents?.want() : undefined), [visible, agents]);
}
