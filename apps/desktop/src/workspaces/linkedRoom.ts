import { isChatShareAccessValue, type ChatShareAccess } from "@dohc/security-contract/share-grant";
import {
  agentIdForChannelWireId,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import type { ChatMessage, LinkedChatStore } from "@dohc/workspace-contracts/engine";
import type { SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { isCanvasFolder } from "../canvasFolder";
import { relayRequest } from "./relayRequest";
import type { ShareViewIdentity } from "./registryStore";
import { recordedShareSelector } from "./shareViewRecords";
import { receivedReferencePin } from "./workspaceFileReferenceScopes";

/**
 * The Room a received canvas came with. Every read and post goes to the relay
 * under `roomShareId`, the Room's own chat grant. `ownerWorkspaceId` is the
 * relay's opaque handle for the owner's home, never its id.
 */
export interface LinkedRoom {
  roomShareId: string;
  fileShareId: string;
  ownerWorkspaceId: string;
  channelWireId: string;
  granterUserId: string;
  access: ChatShareAccess;
}

async function shareDetail(relay: SyncRelayConnection, shareId: string) {
  const response = await relayRequest({
    relay,
    path: `/sync/shares/${encodeURIComponent(shareId)}`,
    label: "Share request",
  });
  const body = (await response.json()) as Record<string, unknown>;
  // The grant and its generation, as the relay states them now.
  const pin = receivedReferencePin(body);
  return pin && body.shareId === shareId ? { body, pin } : null;
}

/**
 * The relay's current answer for this canvas's Room, or null when any part of
 * it can't be confirmed: the canvas share ended, it names no Room, or the
 * Room's grant isn't a chat grant from the same owner on an ordinary channel.
 * Ask on every use; a held answer outlives a change of level.
 */
export async function resolveLinkedRoom(
  view: { workspaceId: string; shareView: ShareViewIdentity },
  relay: SyncRelayConnection,
): Promise<LinkedRoom | null> {
  const { shareView } = view;
  const pinned = recordedShareSelector(shareView.grantedSelector);
  if (
    shareView.ended ||
    !shareView.granterUserId ||
    !pinned ||
    pinned.paths.length !== 1 ||
    !isCanvasFolder(pinned.paths[0]!)
  )
    return null;
  try {
    const canvas = await shareDetail(relay, shareView.shareId);
    const roomShareId = canvas?.body.roomShareId;
    if (
      !canvas ||
      canvas.body.granterUserId !== shareView.granterUserId ||
      typeof roomShareId !== "string" ||
      !roomShareId
    )
      return null;
    const room = await shareDetail(relay, roomShareId);
    const selector = room?.body.selector as Record<string, unknown> | null | undefined;
    const wire = selector?.channelWireId;
    if (
      !room ||
      room.body.granterUserId !== shareView.granterUserId ||
      selector?.kind !== "chat" ||
      typeof wire !== "string" ||
      !wire ||
      wire === GENERAL_CHANNEL_WIRE_ID ||
      agentIdForChannelWireId(wire) !== null ||
      !isChatShareAccessValue(room.body.access)
    )
      return null;
    return {
      roomShareId,
      fileShareId: shareView.shareId,
      ownerWorkspaceId: canvas.pin.receivedSource,
      channelWireId: wire,
      granterUserId: shareView.granterUserId,
      access: room.body.access,
    };
  } catch {
    return null;
  }
}

export interface LinkedRoomMessage {
  messageId: string;
  threadId: string;
  body: string;
  authorUserId: string | null;
  authorKind: ChatMessage["author"]["kind"];
  createdAtMs: number;
}

/**
 * One message of the Room, from the view's own copy of it, which only the
 * Room's grant fills. Null when the message isn't in this Room's thread.
 */
export async function readLinkedRoomMessage(
  store: Pick<LinkedChatStore, "listChannels" | "getThread" | "getMessage">,
  viewWorkspaceId: string,
  room: LinkedRoom,
  threadId: string,
  messageId: string,
): Promise<LinkedRoomMessage | null> {
  try {
    const channels = await store.listChannels({ workspaceId: viewWorkspaceId });
    const channel = channels.find((each) => each.wireId === room.channelWireId);
    const { thread } = await store.getThread({ workspaceId: viewWorkspaceId, threadId });
    if (!channel || thread.channelId !== channel.id) return null;
    const message = await store.getMessage({ workspaceId: viewWorkspaceId, messageId });
    if (message.threadId !== threadId || message.deletedAtMs !== undefined) return null;
    return {
      messageId,
      threadId,
      body: message.body,
      authorUserId: message.authorUserId ?? null,
      authorKind: message.author.kind,
      createdAtMs: message.createdAtMs,
    };
  } catch {
    return null;
  }
}
