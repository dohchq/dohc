import { marker } from "@dohc/workspace-contracts/canvas";
import type { ViewState } from "../server/workspaceData";
import type { ChatGroup, WorkspaceFile } from "../server/workspaceReads";
import type { CanvasCard, ConnectedCanvas } from "./connected";
import type { Inventory } from "./connected/model";
import { roomGroup, type RoomBinding } from "./room/room";

export const gap = 12;

// Read top-to-bottom. Preserve neighboring columns where there is room for two labels.
// Desktop distances never turn into long blank scrolls or overlapping touch targets.
export function canvasRows(cards: readonly CanvasCard[], width: number, fontScale: number) {
  const ordered = [...cards].sort(
    (a, b) =>
      a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x || b.z - a.z || a.id.localeCompare(b.id),
  );
  const rows: CanvasCard[][] = [];
  const pair = width >= 296 * Math.max(1, fontScale) + gap;
  for (let i = 0; i < ordered.length; i++) {
    const first = ordered[i]!;
    const second = ordered[i + 1];
    if (pair && second) {
      const a = first.bounds;
      const b = second.bounds;
      if (
        (a.x + a.width <= b.x || b.x + b.width <= a.x) &&
        b.y - a.y < Math.min(a.height, b.height) / 2
      ) {
        rows.push(a.x < b.x ? [first, second] : [second, first]);
        i++;
        continue;
      }
    }
    rows.push([first]);
  }
  return rows;
}

export function selectedCanvas<T extends Pick<ConnectedCanvas, "id" | "status">>(
  entries: readonly T[],
  id: string | null,
): T | undefined {
  return (
    entries.find((entry) => entry.id === id) ??
    entries.find((entry) => entry.status === "ready") ??
    entries[0]
  );
}

export type RoomPin = RoomBinding & { readonly channelName: string };

export function roomBinding(
  pin: RoomPin,
  home: Pick<Inventory, "workspaceId" | "instance" | "status" | "canvases">,
  mounted?: {
    files: ViewState<readonly WorkspaceFile[]>;
    chats: ViewState<readonly ChatGroup[]>;
  },
): (RoomPin & { revalidating?: boolean }) | null {
  const { workspaceId, instance } = home;
  if (workspaceId !== pin.workspaceId || instance !== pin.instance) return null;
  const current = home.canvases.find((entry) => entry.id === pin.canvasId);
  if (
    mounted &&
    (home.status === "loading" || (home.status === "ready" && current?.status === "loading"))
  ) {
    // An upload invalidates the file list but retains its last value. A feed reset clears it.
    const { files, chats } = mounted;
    const path = marker(pin.canvasId);
    const group = roomGroup(pin, chats.value);
    if (
      files.fromCache ||
      files.problem ||
      !files.value?.some((file) => file.path === path) ||
      (home.status === "loading" && !files.stale) ||
      chats.stale ||
      chats.fromCache ||
      chats.problem ||
      !group ||
      group.archived ||
      chats.value?.some(
        (other) =>
          other !== group && (other.id === pin.groupId || other.channelWireId === pin.roomId),
      )
    )
      return null;
    return { ...pin, revalidating: true };
  }
  if (
    home.status !== "ready" ||
    current?.status !== "ready" ||
    current.roomId !== pin.roomId ||
    current.groupId !== pin.groupId
  )
    return null;
  return {
    workspaceId,
    instance,
    canvasId: current.id,
    channelName: current.layout.channelName,
    canvasTitle: current.layout.title,
    roomId: current.roomId,
    groupId: current.groupId,
  };
}
