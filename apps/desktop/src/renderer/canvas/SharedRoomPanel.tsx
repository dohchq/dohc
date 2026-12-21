import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatMessageRecord, SharedRoom } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { RetryRow } from "../ui/controls";
import type { ComposerPollDraft } from "../workbench/chatPoll";
import { ChatLane } from "../workbench/ChatLane";
import { createTextDraft, type TextDraft } from "../workbench/textDraft";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { roomDraft } from "./CanvasRoom";

export type { SharedRoom };

const READ_ONLY = "You can read this Room. Posting needs Comment or Edit on the canvas.";
const WITHHELD = "Not sent. This Room became read-only for you before it was sent.";
const NO_CANDIDATES: never[] = [];
const scopeOf = (viewWorkspaceId: string, room: SharedRoom) =>
  "dohc:shared-room:" + JSON.stringify([room.recipientUserId, viewWorkspaceId, room.roomShareId]);
// A draft that can't be saved on this device still holds while the Room is open.
const keepQuiet = () => undefined;

/** The unsent post in a received Room, kept on this device. None at View. */
export function useSharedRoomDraft(viewWorkspaceId: string, room: SharedRoom): TextDraft | null {
  const scope = scopeOf(viewWorkspaceId, room);
  const draft = useMemo(() => roomDraft(scope, keepQuiet), [scope]);
  return room.access === "read-write" ? draft : null;
}

/**
 * The Room a received canvas came with, read and posted to under the Room's
 * own chat grant. The view's workspace id only scopes this device's copy and
 * drafts. No agent runs here. Each check of the Room hands it a new `room`.
 */
export function SharedRoomPanel(props: {
  viewWorkspaceId: string;
  room: SharedRoom;
  // Why the Room couldn't be checked just now, shown in place of the composer.
  unchecked?: ReactNode;
  onError: (message: string, cause?: unknown, retry?: () => void) => void;
}) {
  const { viewWorkspaceId, room, unchecked, onError } = props;
  const channel = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-room:${room.roomShareId}:${room.channelWireId}`,
    load: async () =>
      (
        await bridge().listChatChannels({ workspaceId: viewWorkspaceId, localOnly: true })
      ).channels.find((entry) => entry.wireId === room.channelWireId) ?? null,
  });
  // A check of the Room pulls it in, so a channel this device couldn't read reads again.
  const readAgain = useRef<(() => Promise<void>) | null>(null);
  readAgain.current = channel.value === null || channel.error ? channel.retry : null;
  useEffect(() => void readAgain.current?.(), [room]);
  const scope = scopeOf(viewWorkspaceId, room);
  const draft = useSharedRoomDraft(viewWorkspaceId, room);
  const [idle] = useState(() => createTextDraft(""));
  const [poll, setPoll] = useState<ComposerPollDraft | null>(null);
  const replyDraft = useCallback(
    (id: string) => roomDraft(`${scope}:reply:${id}`, keepQuiet),
    [scope],
  );
  // Where a post stands changes no message in the store, so no thread's
  // revision moves when it's sent. Any chat change here reads the Room whole.
  const [revision, setRevision] = useState(0);
  useEffect(
    () =>
      bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId === viewWorkspaceId && event.chatChanged)
          setRevision((value) => value + 1);
      }),
    [viewWorkspaceId],
  );
  const [sending, setSending] = useState(false);
  const sendAgain = useCallback(async () => {
    setSending(true);
    try {
      await bridge().sendSharedRoomPosts({ workspaceId: viewWorkspaceId });
    } catch (error) {
      onError("dohc could not send your post.", error, () => void sendAgain());
    } finally {
      setSending(false);
    }
  }, [onError, viewWorkspaceId]);
  const delivery = useCallback(
    (message: ChatMessageRecord) =>
      message.delivery === "waiting" ? (
        <p className="mt-1 text-[12px] text-muted" data-testid="shared-room-post-waiting">
          Waiting to send
        </p>
      ) : message.delivery === "not-sent" ? (
        <RetryRow
          testId="shared-room-post-not-sent"
          disabled={sending}
          onRetry={() => void sendAgain()}
        >
          Not sent
        </RetryRow>
      ) : message.delivery === "withheld" ? (
        <p className="mt-1 text-[12px] text-muted" data-testid="shared-room-post-withheld">
          {WITHHELD}
        </p>
      ) : null,
    [sendAgain, sending],
  );
  if (!channel.value)
    return channel.error || channel.value === null ? (
      <div className="cv-empty">
        <RetryRow testId="shared-room-unread" onRetry={() => void channel.retry()}>
          This Room can't be shown right now.
        </RetryRow>
      </div>
    ) : (
      <p role="status" className="cv-empty">
        Opening Room…
      </p>
    );
  return (
    <div className="cv-room" data-shared-room>
      <ChatLane
        workspaceId={viewWorkspaceId}
        channel={channel.value}
        revision={revision}
        mentionCandidates={NO_CANDIDATES}
        draft={{ text: draft ?? idle, poll, onPollChange: setPoll }}
        {...(draft ? {} : { readOnly: unchecked ?? READ_ONLY })}
        messageFooter={delivery}
        room={{
          resolving: false,
          title: "Room",
          picker: null,
          picture: null,
          emptyLabel: draft ? "Send a message to the Room" : "No messages in this Room yet",
          replyDraft,
        }}
        onError={onError}
      />
    </div>
  );
}
