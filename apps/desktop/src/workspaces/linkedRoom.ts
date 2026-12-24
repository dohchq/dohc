import { isChatShareAccessValue, type ChatShareAccess } from "@dohc/security-contract/share-grant";
import {
  agentIdForChannelWireId,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import type { ChatMessage, LinkedChatStore } from "@dohc/workspace-contracts/engine";
import type { SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import { isCanvasFolder } from "../canvasFolder";
import { relayRequest } from "./relayRequest";
import type { ShareViewIdentity } from "./registryStore";
import { recordedShareSelector } from "./shareViewRecords";
import { relayUrlsMatch } from "./syncCode";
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

/** The relay didn't answer whether this Room is open to this person. */
export class RoomUncheckedError extends Error {
  constructor(options?: ErrorOptions) {
    super("dohc can't reach the server to check this Room. Try again when you're online.", options);
    this.name = "RoomUncheckedError";
  }
}

// The relay's answer that a share isn't open to this account.
class ShareClosed extends Error {}
const closed = () => new ShareClosed();

async function shareDetail(relay: SyncRelayConnection, shareId: string, signal?: AbortSignal) {
  const response = await relayRequest({
    relay,
    path: `/sync/shares/${encodeURIComponent(shareId)}`,
    ...(signal ? { init: { signal } } : {}),
    errors: { 403: closed, 404: closed, 410: closed },
    label: "Share request",
  });
  const body = (await response.json()) as Record<string, unknown>;
  // The grant and its generation, as the relay states them now. An answer
  // without them checked nothing.
  const pin = receivedReferencePin(body);
  if (!pin || body.shareId !== shareId) {
    throw new Error("The server's share answer is malformed.");
  }
  return { body, pin };
}

/**
 * The relay's current answer for this canvas's Room, or null when any part of
 * it can't be confirmed: the canvas share ended, it names no Room, or the
 * Room's grant isn't a chat grant from the same owner and home on an ordinary
 * channel. Throws `RoomUncheckedError` when the relay doesn't answer, or its
 * answer is malformed or names no level this app reads.
 * Ask on every use; a held answer outlives a change of level.
 */
export async function resolveLinkedRoom(
  view: { workspaceId: string; shareView: ShareViewIdentity; forPrivateAsk?: boolean },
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
    !isCanvasFolder(pinned.paths[0]!) ||
    // Only the server the canvas came from speaks for its Room.
    !shareView.relayUrl ||
    !relayUrlsMatch(shareView.relayUrl, relay.baseUrl)
  )
    return null;
  try {
    const canvas = await shareDetail(relay, shareView.shareId, signal);
    const roomShareId = canvas.body.roomShareId;
    // Edit and Comment have the same Room access. A question also needs the
    // canvas grant it started with, both before and after pulling the Room.
    const pin = shareView.receivedIdentity;
    if (
      (view.forPrivateAsk &&
        (!pin ||
          canvas.pin.grantId !== pin.grantId ||
          canvas.pin.generation !== pin.generation ||
          canvas.pin.receivedSource !== pin.receivedSource ||
          canvas.body.access !== pinned.access)) ||
      canvas.body.granterUserId !== shareView.granterUserId ||
      typeof roomShareId !== "string" ||
      !roomShareId
    )
      return null;
    const room = await shareDetail(relay, roomShareId, signal);
    const selector = room.body.selector as Record<string, unknown> | null | undefined;
    const wire = selector?.channelWireId;
    if (
      room.body.granterUserId !== shareView.granterUserId ||
      room.pin.receivedSource !== canvas.pin.receivedSource ||
      selector?.kind !== "chat" ||
      typeof wire !== "string" ||
      !wire ||
      wire === GENERAL_CHANNEL_WIRE_ID ||
      agentIdForChannelWireId(wire) !== null
    )
      return null;
    // A Room grant with no level this app reads checked nothing.
    if (!isChatShareAccessValue(room.body.access)) {
      throw new Error("The server's Room answer names no level this app reads.");
    }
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
  } catch (error) {
    if (signal?.aborted || error instanceof ShareClosed) return null;
    // A session the relay turned down checked nothing either.
    throw new RoomUncheckedError({ cause: error });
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

// Every term a Room's grant holds a post or a read to.
export const grantOf = (room: LinkedRoom) =>
  JSON.stringify([
    room.roomShareId,
    room.channelWireId,
    room.access,
    room.recipientUserId,
    room.grant.grantId,
    room.grant.generation,
  ]);

// Brings the Room's channel into the view's copy under the Room's own share.
// It only pulls: a read sends none of this view's posts. Returns once every
// page is in.
export async function pullLinkedRoom(
  client: Pick<EngineRelayWorkspaceClient, "pullSharedChannel">,
  room: LinkedRoom,
  signal?: AbortSignal,
  onApplied?: () => void,
): Promise<{ applied: number; nextCursor: number }> {
  const { applied, nextCursor } = await client.pullSharedChannel({
    shareId: room.roomShareId,
    channelWireId: room.channelWireId,
    signal,
    onApplied,
  });
  return { applied, nextCursor };
}

/**
 * Reads one message of a received canvas's Room for someone's own agent. Each
 * read resolves the Room, pulls its channel into the view's copy, resolves it
 * again, then reads that copy. It answers with the Room as that read confirmed
 * it, so a caller can hold on to that grant. Null when any step fails or stops,
 * when a regrant overtakes the read, or when the message isn't a chat in that
 * Room the relay has accepted.
 */
export function createLinkedRoomReader(dependencies: {
  resolve(viewWorkspaceId: string, signal?: AbortSignal): Promise<LinkedRoom | null>;
  // Throws unless the pull is complete. It never sends this view's posts.
  pull(viewWorkspaceId: string, room: LinkedRoom, signal?: AbortSignal): Promise<unknown>;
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
  ): Promise<{ room: LinkedRoom; message: LinkedRoomMessage } | null> {
    try {
      const room = await dependencies.resolve(viewWorkspaceId, signal);
      if (!room || signal?.aborted) return null;
      const key = JSON.stringify([viewWorkspaceId, room.roomShareId]);
      const grant = grantOf(room);
      latestGrant.set(key, grant);
      await dependencies.pull(viewWorkspaceId, room, signal);
      if (signal?.aborted) return null;
      // The rows the pull brought in count only if the grant held throughout.
      const after = await dependencies.resolve(viewWorkspaceId, signal);
      if (!after || grantOf(after) !== grant) return null;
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
        // The copy can't tell this person's sent posts from unsent ones, so
        // none of their own rows is read.
        message.authorUserId === room.recipientUserId
      )
        return null;
      return {
        room,
        message: {
          messageId,
          threadId,
          body: message.body,
          authorUserId: message.authorUserId ?? null,
          authorKind: message.author.kind,
          createdAtMs: message.createdAtMs,
        },
      };
    } catch {
      return null;
    }
  };
}
