import { useCallback, useMemo, useRef, useState } from "react";
import type { ChatMessageRecord, LinkedRoom } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import type { ComposerPollDraft } from "../workbench/chatPoll";
import { ChatLane } from "../workbench/ChatLane";
import { createTextDraft, type TextDraft } from "../workbench/textDraft";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { roomDraft } from "./CanvasRoom";

export type { LinkedRoom };

const READ_ONLY = "You can read this Room. Posting needs Comment or Edit on the canvas.";
const NO_CANDIDATES: never[] = [];
const scopeOf = (viewWorkspaceId: string, room: LinkedRoom) =>
  "dohc:shared-room:" + JSON.stringify([room.recipientUserId, viewWorkspaceId, room.roomShareId]);
// A draft that can't be saved on this device still holds while the Room is open.
const keepQuiet = () => undefined;

/** The unsent post in a received Room, kept on this device. None at View. */
export function useSharedRoomDraft(viewWorkspaceId: string, room: LinkedRoom): TextDraft | null {
  const scope = scopeOf(viewWorkspaceId, room);
  const draft = useMemo(() => roomDraft(scope, keepQuiet), [scope]);
  return room.access === "read-write" ? draft : null;
}

/**
 * The Room a received canvas came with, read and posted to under the Room's
 * own chat grant. The view's workspace id only scopes this device's copy and
 * drafts. No agent runs here.
 */
export function SharedRoomPanel(props: {
  viewWorkspaceId: string;
  room: LinkedRoom;
  onAskAgent?: (message: ChatMessageRecord, revealRoom: () => void) => void;
  asking?: boolean;
  onError: (error: unknown) => void;
}) {
  const { viewWorkspaceId, room, onAskAgent, asking, onError } = props;
  const channel = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-room:${room.roomShareId}:${room.channelWireId}`,
    load: async () =>
      (
        await bridge().listChatChannels({ workspaceId: viewWorkspaceId, localOnly: true })
      ).channels.find((entry) => entry.wireId === room.channelWireId) ?? null,
  });
  const scope = scopeOf(viewWorkspaceId, room);
  const draft = useSharedRoomDraft(viewWorkspaceId, room);
  const [idle] = useState(() => createTextDraft(""));
  const [poll, setPoll] = useState<ComposerPollDraft | null>(null);
  const replyDraft = useCallback(
    (id: string) => roomDraft(`${scope}:reply:${id}`, keepQuiet),
    [scope],
  );
  const panel = useRef<HTMLDivElement>(null);
  const reveal = useCallback(() => panel.current?.scrollIntoView({ block: "nearest" }), []);
  const report = useCallback(
    (message: string, cause?: unknown) => onError(new Error(message, { cause })),
    [onError],
  );
  // Ask from a thread returns to the Room, then brings the Room into view.
  const askAgent = useCallback(
    (message: ChatMessageRecord, closeThread: () => void) =>
      onAskAgent?.(message, () => {
        closeThread();
        reveal();
      }),
    [onAskAgent, reveal],
  );
  if (!channel.value)
    return (
      <p role="status" className="cv-empty">
        {channel.error || channel.value === null
          ? "This Room can't be shown right now."
          : "Opening Room…"}
      </p>
    );
  return (
    <div className="cv-room" data-shared-room ref={panel}>
      <ChatLane
        workspaceId={viewWorkspaceId}
        channel={channel.value}
        revision={0}
        mentionCandidates={NO_CANDIDATES}
        draft={{ text: draft ?? idle, poll, onPollChange: setPoll }}
        {...(draft ? {} : { readOnly: READ_ONLY })}
        {...(onAskAgent ? { onAskAgent: askAgent } : {})}
        {...(asking !== undefined ? { asking } : {})}
        room={{
          resolving: false,
          title: "Room",
          picker: null,
          picture: null,
          emptyLabel: draft ? "Send a message to the Room" : "No messages in this Room yet",
          replyDraft,
        }}
        onError={report}
      />
    </div>
  );
}
