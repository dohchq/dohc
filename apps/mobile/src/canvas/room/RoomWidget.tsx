import { useLayoutEffect, useMemo, type ComponentProps } from "react";
import { useAccountStores } from "../../account/AccountProvider";
import type { AgentState } from "../../agents/agentState";
import { useAgentStates } from "../../agents/useAgentStates";
import { views } from "../../server/workspaceData";
import type { ReadyCanvas } from "../connected/widget";
import type { WaitingRoom } from "../viewport";
import { Widget } from "../Widget";
import { roomGroup } from "./room";

import { useView } from "../../workspace/useView";

/** What the agents in the shown canvas's Room are doing, once the server has confirmed the canvas and its Room. */
function useRoomAgents(
  canvas: ReadyCanvas | null,
  workspaceId: string | null,
  instance: number | null,
  visible: boolean,
): AgentState | null {
  const { data } = useAccountStores();
  const agentsIn = useAgentStates(visible);
  const groups = useView(views.chats).state.value;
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

/** Only a question showing on the Room card needs the canvas to point the way. */
export function RoomWidget({
  canvas,
  workspaceId,
  instance,
  visible,
  row,
  inset,
  onWaiting,
  ...widget
}: Omit<ComponentProps<typeof Widget>, "agents"> & {
  canvas: ReadyCanvas | null;
  workspaceId: string | null;
  instance: number | null;
  visible: boolean;
  row: string;
  inset: number;
  onWaiting(room: WaitingRoom | null): void;
}) {
  const agents = useRoomAgents(canvas, workspaceId, instance, visible);
  const waiting = widget.source.kind === "room" && agents?.kind === "needs-you";
  useLayoutEffect(() => {
    if (!waiting) return;
    onWaiting({ row, inset });
    return () => onWaiting(null);
  }, [waiting, row, inset, onWaiting]);
  return <Widget {...widget} agents={widget.source.kind === "room" ? agents : null} />;
}
