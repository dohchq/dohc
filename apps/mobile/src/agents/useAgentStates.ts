import { useCallback, useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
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

/** Plays a finish's one beat, from whatever shows it. One that nothing on screen shows has none. */
export function useFinishBeat(finish: number | undefined): void {
  const { agents } = useAccountStores();
  useEffect(() => {
    if (finish !== undefined && agents?.claim(finish) && AppState.currentState === "active")
      haptics.finished();
  }, [finish, agents]);
}

/** Watches the agents in a conversation's own threads while `visible`: the reply itself shows a job finish there. */
export function useWatchAgents(visible: boolean, threadIds: ReadonlySet<string> | null): void {
  const { agents } = useAccountStores();
  useEffect(() => (visible ? agents?.watch() : undefined), [visible, agents]);
  const finish = useSyncExternalStore(agents?.subscribe ?? noSubscribe, () => {
    let newest: number | undefined;
    for (const [thread, done] of agents?.facts().done ?? [])
      if (threadIds?.has(thread) && done.finish > (newest ?? 0)) newest = done.finish;
    return newest;
  });
  useFinishBeat(finish);
}
