import { decisionImages, isDecisionCard } from "@dohc/workspace-contracts/canvas";
import { z } from "zod";
import type { Message } from "../../conversation/types";
import type { CanvasLayout } from "../connected/model";
import type { SignIn } from "../../server/account";
import type { WorkspaceData } from "../../server/workspaceData";
import type { ChatGroup, MissingChat, StreamLanes } from "../../server/workspaceReads";

/** Supplied by the current ready canvas, never by a link or a saved route. */
export interface RoomBinding {
  readonly workspaceId: string;
  readonly instance: number;
  readonly canvasId: string;
  readonly roomId: string;
  readonly groupId: string;
  readonly channelName?: string;
  readonly canvasTitle?: string;
}

/** Display only. A renamed Group keeps its exact name, even if it ends in the canvas suffix. */
export function roomName(room: RoomBinding, name: string) {
  const suffix = " " + room.canvasId.slice(0, 12);
  if (name !== room.channelName || !name.endsWith(suffix)) return name;
  if (!z.uuidv4().safeParse(room.canvasId).success) return name;
  const title = name.slice(0, -suffix.length);
  return title && title.length <= 64 && title.trim() === title ? (room.canvasTitle ?? title) : name;
}

export function currentHome(
  room: RoomBinding,
  signIn: Pick<SignIn, "isCurrent"> | null,
  data: Pick<WorkspaceData, "workspaceId" | "instance" | "isOpen"> | null,
) {
  return (
    signIn?.isCurrent() === true &&
    data?.isOpen() === true &&
    data.workspaceId === room.workspaceId &&
    data.instance === room.instance
  );
}

export function roomGroup(room: RoomBinding, groups: readonly ChatGroup[] | null) {
  if (!room.workspaceId || !room.canvasId || !room.roomId || !room.groupId) return null;
  const group = groups?.find((each) => each.id === room.groupId);
  return group?.kind === "group" &&
    group.type === "chat" &&
    group.channelWireId === room.roomId &&
    group.fileFolder === `canvas-${room.canvasId}`
    ? group
    : null;
}

export const roomLanes = (context: StreamLanes | MissingChat) =>
  context.kind === "lanes" && context.groupKind === "group" && context.canSend && !context.canPost;

/** A layout names attachments, never file paths. Without a unique binding, show filenames alone. */
export function roomPictures(
  cards: CanvasLayout["cards"],
  message: Pick<Message, "id" | "threadId" | "attachments">,
  options: readonly string[],
) {
  const { id: messageId, threadId } = message;
  if (!threadId) return;
  const matches = cards
    .filter(isDecisionCard)
    .filter(({ decision }) => decision.threadId === threadId && decision.messageId === messageId);
  if (matches.length !== 1) return;
  const attachments = message.attachments?.flatMap(({ attachmentId, objectId, pathHint }) =>
    attachmentId
      ? [
          {
            attachmentId,
            threadId,
            messageId,
            objectId: objectId ?? undefined,
            pathHint: pathHint ?? undefined,
          },
        ]
      : [],
  );
  return decisionImages(
    matches[0]!.decision,
    { id: messageId, threadId, attachments },
    { messageId, threadId, options, state: "open" },
  );
}
