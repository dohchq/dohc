import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ComponentRef,
  type RefObject,
} from "react";
import { AppState, Dimensions, type View } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { agentState, newestFinish, NO_FACTS, type AgentState } from "./agentState";

const noSubscribe = () => () => undefined;

/**
 * What the open workspace's chats say of their agents, by the threads each holds. Runs and open questions are read only
 * while `visible`, and a screen under another says nothing of a finish. The answer keeps its identity until something it
 * says changes.
 */
export function useAgentStates(
  visible: boolean,
): (threadIds: readonly string[]) => AgentState | null {
  const { agents } = useAccountStores();
  useEffect(() => (visible ? agents?.want() : undefined), [visible, agents]);
  const facts = useSyncExternalStore(agents?.subscribe ?? noSubscribe, () =>
    agents ? agents.facts() : NO_FACTS,
  );
  return useMemo(() => {
    const said = visible ? facts : { ...facts, done: NO_FACTS.done };
    return (threadIds) => agentState(said, threadIds);
  }, [facts, visible]);
}

/**
 * Plays a finish's one beat, from whatever shows it: `view`, while it's within the window, or the screen itself. True
 * when the finish has yet to have its moment, as its picture first draws.
 */
export function useFinishBeat(
  finish: number | undefined,
  view?: RefObject<ComponentRef<typeof View> | null>,
): boolean {
  const { agents } = useAccountStores();
  const fresh = useMemo(
    () => finish !== undefined && agents?.unclaimed(finish) === true,
    [finish, agents],
  );
  useEffect(() => {
    if (finish === undefined || !agents) return;
    let shown = true;
    const play = () => {
      if (shown && agents.claim(finish) && AppState.currentState === "active") haptics.finished();
    };
    // A list draws rows past its edges too.
    if (view?.current)
      view.current.measureInWindow((_x, y, _width, height) => {
        if (y + height > 0 && y < Dimensions.get("window").height) play();
      });
    else play();
    return () => {
      shown = false;
    };
  }, [finish, agents, view]);
  return fresh;
}

/** Watches the agents in a conversation's own threads while `visible`: the reply itself shows a job finish there. */
export function useWatchAgents(visible: boolean, threadIds: ReadonlySet<string>): void {
  const { agents } = useAccountStores();
  useEffect(() => (visible ? agents?.watch() : undefined), [visible, agents]);
  const newest = useCallback(
    () => (visible && agents ? newestFinish(agents.facts(), threadIds)?.finish : undefined),
    [visible, agents, threadIds],
  );
  useFinishBeat(useSyncExternalStore(agents?.subscribe ?? noSubscribe, newest));
}
