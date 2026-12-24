import { useCallback, useMemo, useSyncExternalStore, type ComponentProps } from "react";
import { useAccountStores } from "../../account/AccountProvider";
import type { AgentState } from "../../agents/agentState";
import { useAgentStates } from "../../agents/useAgentStates";
import { views } from "../../server/workspaceData";
import type { ReadyCanvas } from "../connected/widget";
import { Widget } from "../Widget";
import { roomGroup } from "./room";

const noSubscribe = () => undefined;

/** What the agents in the shown canvas's Room are doing, once the server has confirmed the canvas and its Room. */
function useRoomAgents(
  canvas: ReadyCanvas | null,
  workspaceId: string | null,
  instance: number | null,
  visible: boolean,
): AgentState | null {
  const { data } = useAccountStores();
  const agentsIn = useAgentStates(visible);
  const subscribe = useCallback(
    (listener: () => void) => (data ? data.subscribe(views.chats, listener) : noSubscribe),
    [data],
  );
  const groups = useSyncExternalStore(subscribe, () => data?.state(views.chats).value ?? null);
  return useMemo(() => {
    if (!canvas || workspaceId === null || instance === null || data?.instance !== instance)
      return null;
    const group = roomGroup(
      {
        workspaceId,
        instance,
        canvasId: canvas.id,
        roomId: canvas.roomId,
        groupId: canvas.groupId,
      },
      groups,
    );
    return group && agentsIn(group.threadIds);
  }, [canvas, workspaceId, instance, data, groups, agentsIn]);
}

/** A canvas's Room card. It follows its agents itself, so a change to them draws only this card again. */
export function RoomWidget({
  canvas,
  workspaceId,
  instance,
  visible,
  ...widget
}: Omit<ComponentProps<typeof Widget>, "agents"> & {
  canvas: ReadyCanvas | null;
  workspaceId: string | null;
  instance: number | null;
  visible: boolean;
}) {
  const agents = useRoomAgents(canvas, workspaceId, instance, visible);
  return <Widget {...widget} agents={widget.source.kind === "room" ? agents : null} />;
}
