import { useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState, Dimensions } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { haptics } from "../haptics";
import { agentState, newestFinish, NO_FACTS, type AgentState } from "./agentState";
import { SightContext, type Measured } from "./Sight";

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
 * Plays a finish's one beat, from whatever shows it: `view`, while it's in sight, or the screen itself. True
 * when the finish has yet to have its moment, as its picture first draws.
 */
export function useFinishBeat(finish: number | undefined, view?: Measured): boolean {
  const { agents } = useAccountStores();
  const sight = useContext(SightContext);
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
    if (view?.current)
      // A list draws rows past its edges too.
      view.current.measureInWindow((_x, y, _width, height) => {
        const middle = y + height / 2;
        const within = (top: number, bottom: number) => {
          if (middle > top && middle < bottom) play();
        };
        if (sight?.current)
          sight.current.measureInWindow((_left, top, _across, tall) => within(top, top + tall));
        else within(0, Dimensions.get("window").height);
      });
    else play();
    return () => {
      shown = false;
    };
  }, [finish, agents, view, sight]);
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
