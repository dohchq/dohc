import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatMessageRecord, SharedRoom } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { refuse } from "../reducedMotion";
import { RetryRow, SecondaryButton } from "../ui/controls";
import type { ComposerPollDraft } from "../workbench/chatPoll";
import { ChatLane } from "../workbench/ChatLane";
import { createTextDraft, type TextDraft } from "../workbench/textDraft";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { roomDraft, useRoomQuestion, useRoomReplyDraft } from "./CanvasRoom";
import { RoomMark } from "./RoomMark";

const READ_ONLY = "You can read this Room. Posting needs Comment or Edit on the canvas.";
const WITHHELD = "Not sent. The Room wasn't taking your posts when dohc tried to send it.";
const REFUSED = "Not sent. The server didn't accept it.";
const NO_CANDIDATES: never[] = [];
const scopeOf = (viewWorkspaceId: string, room: SharedRoom) =>
  "dohc:shared-room:" + JSON.stringify([room.recipientUserId, viewWorkspaceId, room.roomShareId]);
// Shakes this person's post when it turns out it could not be sent. One already so as it is shown stays still.
function Delivery(props: { state: ChatMessageRecord["delivery"]; children: ReactNode }) {
  const at = useRef<HTMLDivElement>(null);
  const refused = props.state === "refused" || props.state === "withheld";
  const before = useRef(refused);
  useEffect(() => {
    if (refused && !before.current) refuse(at.current?.closest("[data-message-id]"));
    before.current = refused;
  }, [refused]);
  return (
    <div ref={at} hidden={!props.children}>
      {props.children}
    </div>
  );
}
const line = (testId: string, words: string) => (
  <p className="mt-1 text-[12px] text-muted" data-testid={testId}>
    {words}
  </p>
);
// A draft that can't be saved on this device still holds while the Room is open.
const keepQuiet = () => undefined;
// The composer's text while it takes no post, which no one edits.
const IDLE = createTextDraft("");

/** The unsent post in a received Room, kept on this device. None at View. */
export function useSharedRoomDraft(viewWorkspaceId: string, room: SharedRoom): TextDraft | null {
  const scope = scopeOf(viewWorkspaceId, room);
  const draft = useMemo(() => roomDraft(scope, keepQuiet), [scope]);
  return room.access === "read-write" ? draft : null;
}

/**
 * The Room a received canvas came with, read and posted to under the Room's
 * own chat grant. The view's workspace id only scopes this device's copy and
 * drafts. Only a private question starts this person's agent.
 * Each check of the Room hands it a new `room`.
 */
export function SharedRoomPanel(props: {
  viewWorkspaceId: string;
  room: SharedRoom;
  folder: string;
  // Follow the paced canvas checks. Null holds the question until a foreground pull settles.
  questionRevision?: number | null;
  // Why the Room couldn't be checked just now, shown in place of the composer.
  unchecked?: ReactNode;
  onError: (message: string, cause?: unknown, retry?: () => void) => void;
}) {
  const { viewWorkspaceId, room, folder, unchecked, onError } = props;
  const session = useWorkspaceSession();
  const channel = useWorkspaceQuery(session, {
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
  const answers = useMemo(() => roomDraft(scope + ":answers", keepQuiet), [scope]);
  const [poll, setPoll] = useState<ComposerPollDraft | null>(null);
  const replyDraft = useRoomReplyDraft(scope, keepQuiet);
  const [sending, setSending] = useState(false);
  // The view owns the notice, so its retry can start after the Room closes.
  // Only update a panel that still shows the session that started the send.
  const shown = useRef<object | null>(null);
  useEffect(() => {
    shown.current = session;
    return () => {
      shown.current = null;
    };
  }, [session]);
  const sendAgain = useCallback(async () => {
    const asked = shown.current;
    if (asked !== null && asked !== session) return;
    if (asked) setSending(true);
    try {
      await bridge().sendSharedRoomPosts({ workspaceId: viewWorkspaceId });
    } catch (error) {
      if (shown.current === asked)
        onError("dohc could not send your post.", error, () => void sendAgain());
    } finally {
      if (asked && shown.current === asked) setSending(false);
    }
  }, [onError, session, viewWorkspaceId]);
  const writable = room.access === "read-write";
  const deliveryLine = useCallback(
    (message: ChatMessageRecord) =>
      message.delivery === "unanswered" && writable ? (
        // The relay may hold it, so it's never called not sent. Try again
        // sends it once more.
        <div
          className="mt-1 flex flex-wrap items-center gap-2"
          data-testid="shared-room-post-waiting"
        >
          <span className="text-[12px] text-muted">Waiting to send</span>
          <SecondaryButton size="compact" disabled={sending} onClick={() => void sendAgain()}>
            Try again
          </SecondaryButton>
        </div>
      ) : message.delivery === "waiting" || message.delivery === "unanswered" ? (
        // Its send is still running, or at View a Try again could only set it aside.
        line("shared-room-post-waiting", "Waiting to send")
      ) : message.delivery === "not-sent" ? (
        // At View a Try again could only set it aside, so it waits for Comment.
        writable ? (
          <RetryRow
            testId="shared-room-post-not-sent"
            disabled={sending}
            onRetry={() => void sendAgain()}
          >
            Not sent
          </RetryRow>
        ) : (
          line("shared-room-post-not-sent", "Not sent")
        )
      ) : message.delivery === "withheld" ? (
        line("shared-room-post-withheld", WITHHELD)
      ) : message.delivery === "refused" ? (
        line("shared-room-post-refused", REFUSED)
      ) : null,
    [sendAgain, sending, writable],
  );
  const delivery = useCallback(
    (message: ChatMessageRecord) =>
      message.authorUserId === room.recipientUserId ? (
        <Delivery state={message.delivery}>{deliveryLine(message)}</Delivery>
      ) : (
        deliveryLine(message)
      ),
    [deliveryLine, room.recipientUserId],
  );
  const panel = useRef<HTMLDivElement>(null);
  const reveal = useCallback(() => panel.current?.scrollIntoView({ block: "nearest" }), []);
  const question = useRoomQuestion({
    workspaceId: viewWorkspaceId,
    folder,
    draft,
    roomShareId: room.roomShareId,
    questionRevision: props.questionRevision,
  });
  const { onAskAgent } = question;
  const canAskAgent = useCallback(
    (message: ChatMessageRecord) => message.authorUserId !== room.recipientUserId,
    [room.recipientUserId],
  );
  // Ask from a thread returns to the Room, then brings the Room into view.
  const askAgent = useCallback(
    (message: ChatMessageRecord, closeThread: () => void) =>
      onAskAgent(message, () => {
        closeThread();
        reveal();
      }),
    [onAskAgent, reveal],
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
    <div className="cv-room" data-shared-room ref={panel}>
      <ChatLane
        workspaceId={viewWorkspaceId}
        channel={channel.value}
        revision={0}
        mentionCandidates={NO_CANDIDATES}
        draft={{
          text: draft ?? IDLE,
          answers,
          poll,
          onPollChange: setPoll,
        }}
        {...(draft ? {} : { readOnly: unchecked ?? READ_ONLY })}
        messageFooter={delivery}
        onAskAgent={askAgent}
        canAskAgent={canAskAgent}
        asking={!!question.panel}
        room={{
          title: "Room",
          picker: null,
          picture: <RoomMark />,
          ...(draft ? {} : { emptyLabel: "No messages in this Room yet" }),
          replyDraft,
        }}
        onError={onError}
      />
      {question.panel}
    </div>
  );
}
