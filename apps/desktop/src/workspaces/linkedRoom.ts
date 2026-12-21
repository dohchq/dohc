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
  // The account this device received the canvas as.
  recipientUserId: string;
  access: ChatShareAccess;
  // The Room grant as the relay states it now. A regrant changes it.
  grant: { grantId: string; generation: number };
}

async function shareDetail(relay: SyncRelayConnection, shareId: string, signal?: AbortSignal) {
  const response = await relayRequest({
    relay,
    path: `/sync/shares/${encodeURIComponent(shareId)}`,
    ...(signal ? { init: { signal } } : {}),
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
 * Room's grant isn't a chat grant from the same owner and home on an ordinary
 * channel.
 * Ask on every use; a held answer outlives a change of level.
 */
export async function resolveLinkedRoom(
  view: { workspaceId: string; shareView: ShareViewIdentity },
  relay: SyncRelayConnection,
  signal?: AbortSignal,
): Promise<LinkedRoom | null> {
  const { shareView } = view;
  const pinned = recordedShareSelector(shareView.grantedSelector);
  if (
    signal?.aborted ||
    shareView.ended ||
    !shareView.granterUserId ||
    !shareView.recipientUserId ||
    !pinned ||
    pinned.paths.length !== 1 ||
    !isCanvasFolder(pinned.paths[0]!)
  )
    return null;
  try {
    const canvas = await shareDetail(relay, shareView.shareId, signal);
    const roomShareId = canvas?.body.roomShareId;
    if (
      !canvas ||
      canvas.body.granterUserId !== shareView.granterUserId ||
      typeof roomShareId !== "string" ||
      !roomShareId
    )
      return null;
    const room = await shareDetail(relay, roomShareId, signal);
    const selector = room?.body.selector as Record<string, unknown> | null | undefined;
    const wire = selector?.channelWireId;
    if (
      !room ||
      room.body.granterUserId !== shareView.granterUserId ||
      room.pin.receivedSource !== canvas.pin.receivedSource ||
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
      recipientUserId: shareView.recipientUserId,
      access: room.body.access,
      grant: { grantId: room.pin.grantId, generation: room.pin.generation },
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

type RoomStore = Pick<LinkedChatStore, "listChannels" | "getThread" | "getMessage">;

/**
 * Reads one message of a received canvas's Room for someone's own agent. Each
 * read resolves the Room again, pulls its channel into the view's copy under
 * the Room's grant, then reads that copy. Null when any step fails or stops,
 * when a regrant overtakes the pull, or when the message isn't a chat in that
 * Room the relay has accepted.
 */
export function createLinkedRoomReader(dependencies: {
  resolve(viewWorkspaceId: string, signal?: AbortSignal): Promise<LinkedRoom | null>;
  // Sends this view's posts at read-write, then pulls the Room. Throws unless
  // the pull is complete.
  sync(viewWorkspaceId: string, room: LinkedRoom, signal?: AbortSignal): Promise<void>;
  store(viewWorkspaceId: string): Promise<RoomStore>;
}) {
  // The Room grant each view last resolved. A read under an older one stops.
  // Main's own state; the view's registry record never holds it.
  const latestGrant = new Map<string, string>();

  return async function readLinkedRoomMessage(
    viewWorkspaceId: string,
    threadId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<LinkedRoomMessage | null> {
    try {
      const room = await dependencies.resolve(viewWorkspaceId, signal);
      if (!room || signal?.aborted) return null;
      const key = JSON.stringify([viewWorkspaceId, room.roomShareId]);
      const grant = `${room.grant.grantId}:${room.grant.generation}`;
      latestGrant.set(key, grant);
      await dependencies.sync(viewWorkspaceId, room, signal);
      if (signal?.aborted || latestGrant.get(key) !== grant) return null;
      const store = await dependencies.store(viewWorkspaceId);
      const channel = (await store.listChannels({ workspaceId: viewWorkspaceId })).find(
        (each) => each.wireId === room.channelWireId,
      );
      const { thread } = await store.getThread({ workspaceId: viewWorkspaceId, threadId });
      const message = await store.getMessage({ workspaceId: viewWorkspaceId, messageId });
      if (
        signal?.aborted ||
        latestGrant.get(key) !== grant ||
        channel?.kind !== "channel" ||
        channel.type !== "chat" ||
        thread.channelId !== channel.id ||
        thread.lane !== "chat" ||
        message.threadId !== threadId ||
        message.deletedAtMs !== undefined ||
        // At View this view's posts aren't sent, so its own row may be one
        // the relay never accepted.
        (room.access !== "read-write" && message.authorUserId === room.recipientUserId)
      )
        return null;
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
  };
}
