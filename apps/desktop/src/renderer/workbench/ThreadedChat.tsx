import { LockKeyhole, MessageSquareText, MoreHorizontal, SquareTerminal } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  ChatMessageRecord,
  ChatRunRecord,
  WorkspaceHeadingRecord,
} from "../../ipc/bridgeContract";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { splitThreads } from "@dohc/workspace-contracts/conversation";
import { CopyButton } from "../ui/CopyButton";
import { Menu } from "../ui/Menu";
import { chatWords } from "@dohc/interface-words/notices";
import { CopyMessageLink } from "./messageLinks";
import {
  ChatMessageList,
  STREAM_COLUMN,
  TOOLBAR_BUTTON,
  type ChatMessageListHandle,
  type ChatReactionControls,
} from "./chatMessages";
import { EMPTY_ART } from "./EmptyArt";
import { JumpToLatest, useArrivals } from "./JumpToLatest";
import {
  ChatThreadPanel,
  ThreadSummary,
  WorkingLine,
  WorkingRow,
  type ChatWorking,
} from "./ChatThreadPanel";
import {
  MentionComposer,
  type AddMessageFiles,
  type FileMentionCandidate,
} from "./MentionComposer";
import { RunDetails } from "./ChatPosts";
import { showChat } from "./chatsOnScreen";
import type { TextDraft } from "./textDraft";
import { PendingSendRows } from "./PendingSendRows";

// Within this distance of the end the reader is following the conversation.
// Matches the list's own maintain-at-end threshold.
const FOLLOW_THRESHOLD_PX = 40;

// Under this width a thread takes the conversation's place instead of
// opening beside it.
const SIDE_BY_SIDE_PX = 720;

export interface ThreadedChatHandle extends ChatMessageListHandle {
  // A send resumes following from history. Its saved row follows only
  // while the reader remains at the end.
  scrollToEnd: (mode?: "resume" | "follow") => void;
}

// A conversation whose messages can each start a thread, which opens beside
// it. The host loads and sends; this keeps which thread is open, each
// thread's unsent reply, and where the reader is. Key it by conversation so
// a thread from one never opens in another.
export function ThreadedChat(props: {
  testIdPrefix: string;
  // The conversation's threads, once it has one, so an agent's notice about
  // a run shown here is skipped.
  chatIds?: readonly string[];
  messages: readonly ChatMessageRecord[];
  loading: boolean;
  emptyLabel: string | undefined;
  emptyPicture?: ReactNode;
  failed?: ReactNode;
  // Where a thread is, for its header: "# general" or a name.
  place: ReactNode;
  // Over the conversation: its header and any banners. A thread opened
  // beside it runs the full height next to them.
  header?: ReactNode;
  banner?: ReactNode;
  // Under the messages, over the notice and composer, such as who's typing.
  belowList?: ReactNode;
  // One line over the composer when something is wrong, with its fix.
  notice?: ReactNode;
  centerNoticeWhenEmpty?: boolean;
  composer: (inset: "stream" | "narrow") => ReactNode;
  revealComposer?: boolean;
  // Shown instead of the composer, when the reader can't post.
  composerNotice?: ReactNode;
  // Shown in a thread instead of its composer, when the reader can't reply.
  replyNotice?: ReactNode;
  // Sends a reply in a message's thread; true once it's sent. `answers` is
  // the question the reply answers, after the reader pressed its Answer.
  onSendReply: (rootId: string, body: string, answers?: string) => boolean | Promise<boolean>;
  replyDisabled?: boolean;
  replySendDisabled?: boolean;
  replyDraftStore?: (messageId: string) => TextDraft;
  mentionCandidates: readonly MentionCandidate[];
  fileCandidates?: readonly FileMentionCandidate[];
  onAddFiles?: AddMessageFiles;
  loadFileHeadings?: (path: string) => Promise<readonly WorkspaceHeadingRecord[]>;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  reactionControls?: ChatReactionControls;
  // More under a message, such as its poll. `answer` opens the message's
  // thread with the reply box focused, and makes that reply its answer.
  // `place` says whether the message is in the stream or the thread panel.
  renderMessageFooter?: (
    message: ChatMessageRecord,
    answer: () => void,
    place: "stream" | "thread",
    revealStream?: () => void,
  ) => ReactNode;
  // The run behind each agent reply, by message, for its Run details.
  runs?: Readonly<Record<string, ChatRunRecord>>;
  // Undo run in an ended run's details, where the host can undo it.
  onUndoRun?: (run: ChatRunRecord, message: ChatMessageRecord) => void;
  // An agent at work, and the message it answers.
  working?: ChatWorking | null;
  workingMessageId?: string | null;
  listRef: RefObject<ThreadedChatHandle | null>;
  firstUnreadMessageId?: string | null;
  flashMessageId?: string | null;
  settledMessageId?: string | null;
  asking?: boolean;
  onAskAgent?: (message: ChatMessageRecord, revealRoom: () => void) => void;
  canAskAgent?: (message: ChatMessageRecord) => boolean;
  // Delete on a message the reader may delete, last on its hover bar.
  deleteAction?: (message: ChatMessageRecord, testId: string) => ReactNode;
}) {
  const { testIdPrefix: prefix, listRef, deleteAction } = props;
  const [openRootId, setOpenRootId] = useState<string | null>(null);
  const [answering, setAnswering] = useState<{ rootId: string; messageId: string } | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [replying, setReplying] = useState(false);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  // The width this platform's scrollbar takes, which is none where scrollbars
  // float over the content. The list keeps that room while its column is on,
  // and the composer keeps the same, so the two stay level. An empty box that
  // always scrolls gives the width before the first paint, list or no list.
  const [gutter, setGutter] = useState(0);
  const watchGutter = useCallback((probe: HTMLDivElement | null) => {
    if (!probe) return;
    const measure = () => setGutter(probe.offsetWidth - probe.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(probe);
    return () => observer.disconnect();
  }, []);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const streamListRef = useRef<ChatMessageListHandle | null>(null);
  const threadListRef = useRef<ChatMessageListHandle | null>(null);
  // Beside a narrow conversation there's no room for a thread, so it
  // takes the conversation's place.
  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < SIDE_BY_SIDE_PX);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const threads = useMemo(() => splitThreads(props.messages), [props.messages]);
  const stream = threads.top;
  const streamShown = !(narrow && openRootId !== null);
  // Opening or closing a thread ends the motion for good, so no copy ever plays it again.
  const settling = useRef({ id: props.settledMessageId, openRootId, ended: false });
  if (settling.current.id !== props.settledMessageId)
    settling.current = { id: props.settledMessageId, openRootId, ended: false };
  else if (settling.current.openRootId !== openRootId) settling.current.ended = true;
  const settledMessageId = settling.current.ended ? null : props.settledMessageId;

  const chatIds = props.chatIds?.join("\n") ?? "";
  useEffect(() => {
    const node = rootRef.current;
    if (!node || !chatIds) return;
    const hides = chatIds.split("\n").map((id) => showChat(id, node));
    return () => hides.forEach((hide) => hide());
  }, [chatIds]);

  // Follow the reader's position so arrivals while reading history are
  // counted instead of pulling the view to the end.
  const hasList = !props.loading && stream.length > 0;
  useEffect(() => {
    const node = hasList && streamShown ? streamListRef.current?.getScrollableNode() : null;
    if (!node) return;
    const reachesEnd = () =>
      node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_THRESHOLD_PX;
    const onScroll = () => setAtEnd(reachesEnd());
    // A pane or its messages can change size with no scroll, such as a window
    // that grows until every message fits. A resize can bring the reader to
    // the end. Only a scroll takes them from it, so a message that arrives
    // at the end is never counted while the list catches up.
    const onResize = () => {
      if (reachesEnd()) setAtEnd(true);
    };
    onScroll();
    node.addEventListener("scroll", onScroll, { passive: true });
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    resized?.observe(node);
    if (node.firstElementChild) resized?.observe(node.firstElementChild);
    return () => {
      node.removeEventListener("scroll", onScroll);
      resized?.disconnect();
    };
  }, [hasList, streamShown]);
  const { count, heard } = useArrivals(!atEnd, stream, prefix);
  const jump = useCallback(() => {
    // A send can save before the browser delivers the scroll event.
    setAtEnd(true);
    streamListRef.current?.scrollToEnd();
  }, []);
  const jumpToLatest = useMemo(
    () => (
      <JumpToLatest
        testId={`${prefix}-scroll-to-end`}
        shown={!atEnd}
        arrivals={{ count, heard }}
        onJump={jump}
      />
    ),
    [prefix, atEnd, count, heard, jump],
  );

  // Mount the destination list before scrolling. On narrow screens a jump
  // back to the conversation needs to close the thread first.
  const pendingJump = useRef<string | null>(null);
  // Shows a thread, or none. A question's Answer holds only while its thread stays open.
  const showThread = useCallback((rootId: string | null) => {
    setOpenRootId(rootId);
    setAnswering((current) => (current?.rootId === rootId ? current : null));
  }, []);
  useImperativeHandle(
    listRef,
    () => ({
      scrollToEnd: (mode) => {
        if (mode === "resume" && atEnd) return;
        if (mode === "follow" && !atEnd) return;
        jump();
      },
      getScrollableNode: () => streamListRef.current?.getScrollableNode() ?? null,
      scrollToMessage: (messageId) => {
        const rootId = threads.rootOf(messageId);
        if (rootId === undefined) {
          if (streamShown) return streamListRef.current?.scrollToMessage(messageId) ?? false;
          if (!stream.some((message) => message.id === messageId)) return false;
        }
        if (rootId === openRootId)
          return threadListRef.current?.scrollToMessage(messageId) ?? false;
        pendingJump.current = messageId;
        showThread(rootId ?? null);
        return true;
      },
    }),
    [openRootId, threads, stream, streamShown, showThread, atEnd, jump],
  );
  useEffect(() => {
    const messageId = pendingJump.current;
    const target = openRootId === null ? streamListRef : threadListRef;
    if (messageId && target.current?.scrollToMessage(messageId)) pendingJump.current = null;
  });

  const closeThread = useCallback(() => {
    pendingJump.current = null;
    showThread(null);
  }, [showThread]);
  // Mount the Room composer before its host focuses it. The reply keeps its own draft.
  if (props.revealComposer && !streamShown) closeThread();
  // Answer puts the cursor in its thread's reply box, once. A reply still
  // sending locks the box, so the cursor goes there when the send ends,
  // unless the person has put it somewhere else since pressing Answer.
  const answerFocus = useRef<{ from: Element | null } | null>(null);
  const answer = useCallback(
    (messageId: string) => {
      const rootId = threads.rootOf(messageId) ?? messageId;
      answerFocus.current = { from: document.activeElement };
      setAnswering({ rootId, messageId });
      setOpenRootId(rootId);
    },
    [threads],
  );
  useEffect(() => {
    const request = answerFocus.current;
    if (request === null || answering === null || answering.rootId !== openRootId || replying)
      return;
    answerFocus.current = null;
    const active = document.activeElement;
    if (active !== request.from && active !== null && active !== document.body) return;
    rootRef.current?.querySelector<HTMLTextAreaElement>("[data-thread-composer] textarea")?.focus();
  }, [answering, openRootId, replying]);
  const storedReply = useMemo(
    () => (openRootId ? props.replyDraftStore?.(openRootId) : undefined),
    [openRootId, props.replyDraftStore],
  );
  const replyDraft = useSyncExternalStore(
    storedReply?.subscribe ?? (() => () => {}),
    storedReply?.get ?? (() => (openRootId ? (replyDrafts.get(openRootId) ?? "") : "")),
  );
  const setReplyDraft = useCallback(
    (value: string) => {
      if (!openRootId) return;
      setReplyDrafts((previous) => {
        const next = new Map(previous);
        if (value) next.set(openRootId, value);
        else next.delete(openRootId);
        return next;
      });
    },
    [openRootId],
  );
  const { onSendReply } = props;
  const sendReply = useCallback(async () => {
    const rootId = openRootId;
    const body = replyDraft.trim();
    if (!rootId || body.length === 0 || replying) return;
    const answers = answering?.rootId === rootId ? answering.messageId : undefined;
    const sent = () => {
      if (answers) setAnswering((current) => (current?.messageId === answers ? null : current));
      threadListRef.current?.scrollToEnd();
      if (storedReply) {
        if (storedReply.get() === replyDraft) storedReply.set("");
        return;
      }
      setReplyDrafts((drafts) => {
        const next = new Map(drafts);
        next.delete(rootId);
        return next;
      });
    };
    const sending = onSendReply(rootId, body, answers);
    if (typeof sending === "boolean") {
      if (sending) sent();
      return;
    }
    setReplying(true);
    try {
      if (await sending) sent();
    } finally {
      setReplying(false);
    }
  }, [answering, onSendReply, openRootId, replyDraft, storedReply, replying]);

  // The thread the working agent answers in, if it was asked in one.
  const workingRootId = props.workingMessageId
    ? (threads.rootOf(props.workingMessageId) ?? null)
    : null;
  const working = props.working ?? null;

  const { renderMessageFooter, mentionCandidates, runs, onUndoRun } = props;
  const runDetails = useCallback(
    (message: ChatMessageRecord) => {
      const run = detailsId === message.id ? runs?.[message.id] : undefined;
      return run ? (
        <div
          role="group"
          aria-label="Run details"
          data-testid={`${prefix}-run-details`}
          className="mt-1.5 grid max-w-sm gap-2 rounded-lg border border-line bg-panel p-3"
        >
          <RunDetails
            run={run}
            reported={message.authorReported}
            {...(onUndoRun ? { onUndoRun: () => onUndoRun(run, message) } : {})}
          />
        </div>
      ) : null;
    },
    [detailsId, onUndoRun, prefix, runs],
  );
  const moreAction = useCallback(
    (message: ChatMessageRecord, testId: string) =>
      runs?.[message.id] ? (
        <MessageMore
          testId={testId}
          detailsShown={detailsId === message.id}
          onToggleDetails={() =>
            setDetailsId((shown) => (shown === message.id ? null : message.id))
          }
        />
      ) : null,
    [detailsId, runs],
  );
  const renderThreadFooter = useCallback(
    (message: ChatMessageRecord) =>
      // A deleted message keeps only its line.
      message.deletedAtMs !== undefined ? null : (
        <>
          {renderMessageFooter?.(
            message,
            () => answer(message.id),
            "thread",
            streamShown ? undefined : closeThread,
          )}
          {runDetails(message)}
        </>
      ),
    [answer, closeThread, renderMessageFooter, runDetails, streamShown],
  );
  const renderStreamFooter = useCallback(
    (message: ChatMessageRecord) => {
      const replies = threads.replies.get(message.id);
      // A deleted message keeps its replies and nothing else under its line.
      const deleted = message.deletedAtMs !== undefined;
      return (
        <>
          {deleted ? null : renderMessageFooter?.(message, () => answer(message.id), "stream")}
          {deleted ? null : runDetails(message)}
          {replies ? (
            <ThreadSummary
              testIdPrefix={prefix}
              replies={replies}
              mentionCandidates={mentionCandidates}
              onOpen={() => showThread(message.id)}
            />
          ) : null}
          {working && workingRootId === message.id && openRootId !== message.id ? (
            <WorkingLine testIdPrefix={prefix} working={working} className="mt-1" />
          ) : null}
        </>
      );
    },
    [
      answer,
      mentionCandidates,
      openRootId,
      showThread,
      prefix,
      renderMessageFooter,
      runDetails,
      threads.replies,
      working,
      workingRootId,
    ],
  );
  const { onAskAgent, canAskAgent } = props;
  const askAction = useCallback(
    (message: ChatMessageRecord) =>
      onAskAgent &&
      message.body.trim() &&
      message.deletedAtMs === undefined &&
      canAskAgent?.(message) !== false ? (
        <button
          type="button"
          aria-label="Ask my agent"
          title="Ask my agent privately"
          onClick={() => onAskAgent(message, closeThread)}
          className={TOOLBAR_BUTTON}
        >
          <LockKeyhole size={15} aria-hidden />
        </button>
      ) : null,
    [onAskAgent, canAskAgent, closeThread],
  );
  const streamActions = useCallback(
    (message: ChatMessageRecord) => (
      <>
        <button
          type="button"
          data-testid={`${prefix}-reply-in-thread`}
          aria-label="Reply in thread"
          title="Reply in thread"
          onClick={() => showThread(message.id)}
          className={TOOLBAR_BUTTON}
        >
          <MessageSquareText size={15} strokeWidth={1.9} aria-hidden />
        </button>
        {askAction(message)}
        <CopyButton
          iconOnly
          label={chatWords.copyText}
          getText={() => message.body}
          testId={`${prefix}-copy-text`}
          className="size-7"
        />
        <CopyMessageLink messageId={message.id} testId={`${prefix}-copy-link`} />
        {moreAction(message, `${prefix}-more`)}
        {deleteAction?.(message, `${prefix}-delete`)}
      </>
    ),
    [askAction, deleteAction, moreAction, showThread, prefix],
  );
  const threadActions = useCallback(
    (message: ChatMessageRecord) => (
      <>
        {askAction(message)}
        <CopyButton
          iconOnly
          label={chatWords.copyText}
          getText={() => message.body}
          testId={`${prefix}-thread-copy-text`}
          className="size-7"
        />
        <CopyMessageLink messageId={message.id} testId={`${prefix}-thread-copy-link`} />
        {moreAction(message, `${prefix}-thread-more`)}
        {deleteAction?.(message, `${prefix}-thread-delete`)}
      </>
    ),
    [askAction, deleteAction, moreAction, prefix],
  );

  const openRoot = openRootId
    ? (stream.find((message) => message.id === openRootId) ?? null)
    : null;
  const empty = !stream.length && !props.loading && !props.failed && !working && !openRootId;
  const centerNotice = empty && props.centerNoticeWhenEmpty;
  const openReplies = openRootId ? (threads.replies.get(openRootId) ?? []) : [];
  // A thread whose message is gone closes.
  useEffect(() => {
    if (openRootId && !props.loading && !openRoot) setOpenRootId(null);
  }, [openRoot, openRootId, props.loading]);

  return (
    <div
      ref={rootRef}
      data-testid={prefix}
      data-empty-chat={empty || undefined}
      className={`flex min-h-0 flex-1${props.asking ? " overflow-clip" : ""}`}
    >
      {streamShown ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {props.header}
          {props.banner}
          <ChatMessageList
            testIdPrefix={prefix}
            messages={stream}
            loading={props.loading}
            emptyLabel={props.emptyLabel}
            emptyPicture={props.emptyPicture ?? EMPTY_ART.posts}
            emptyAction={centerNotice ? props.notice : null}
            failed={props.failed}
            listRef={streamListRef}
            mentionCandidates={mentionCandidates}
            onOpenPath={props.onOpenPath}
            flashMessageId={props.flashMessageId}
            // An open thread shows its first message too, and that copy settles.
            settledMessageId={settledMessageId === openRootId ? null : settledMessageId}
            reactionControls={props.reactionControls}
            renderMessageFooter={renderStreamFooter}
            rowActions={streamActions}
            openMessageId={openRootId}
            firstUnreadMessageId={props.firstUnreadMessageId}
            footer={
              working && workingRootId === null ? (
                <div className={narrow ? undefined : STREAM_COLUMN}>
                  <WorkingRow
                    testIdPrefix={prefix}
                    working={working}
                    density={narrow ? "narrow" : "stream"}
                  />
                </div>
              ) : null
            }
            density={narrow ? "narrow" : "stream"}
            column={!narrow}
            jumpToLatest={jumpToLatest}
            following={atEnd}
          />
          <div
            ref={watchGutter}
            aria-hidden
            className="h-0 shrink-0 overflow-y-scroll [scrollbar-gutter:stable]"
          />
          <div
            className="flex shrink-0 flex-col"
            style={narrow ? undefined : { paddingRight: gutter }}
          >
            <div className={`flex flex-col ${narrow ? "" : STREAM_COLUMN}`}>
              {hasList ? props.failed : null}
              {props.belowList}
              {centerNotice ? null : props.notice}
              {props.asking
                ? null
                : (props.composerNotice ?? props.composer(narrow ? "narrow" : "stream"))}
            </div>
          </div>
        </div>
      ) : null}
      {openRootId ? (
        <ChatThreadPanel
          testIdPrefix={prefix}
          place={props.place}
          parent={openRoot}
          replies={openReplies}
          loading={props.loading}
          narrow={narrow}
          onClose={closeThread}
          mentionCandidates={mentionCandidates}
          onOpenPath={props.onOpenPath}
          reactionControls={props.reactionControls}
          renderMessageFooter={renderThreadFooter}
          rowActions={threadActions}
          listRef={threadListRef}
          flashMessageId={props.flashMessageId}
          settledMessageId={settledMessageId}
          working={working && workingRootId === openRootId ? working : null}
          banner={
            streamShown ? undefined : (
              <>
                {props.banner}
                {props.failed}
              </>
            )
          }
          composer={
            props.replyNotice ?? (
              <>
                <PendingSendRows
                  show={(row) => row.conversation === `reply:${openRootId}`}
                  testIdPrefix={`${prefix}-thread`}
                  className="mx-4 mb-2"
                />
                <MentionComposer
                  key={openRootId}
                  pinned
                  testIdPrefix={`${prefix}-thread`}
                  composerId={`${prefix}-thread-composer`}
                  replyAgentId={openRoot?.authorAgentId}
                  value={replyDraft}
                  sending={replying}
                  disabled={props.replyDisabled === true}
                  sendDisabled={props.replySendDisabled}
                  placeholder="Reply…"
                  sendLabel="Send reply"
                  candidates={mentionCandidates}
                  fileCandidates={props.fileCandidates}
                  loadFileHeadings={props.loadFileHeadings}
                  onAddFiles={props.onAddFiles}
                  backgroundDraft={storedReply}
                  onChange={storedReply?.set ?? setReplyDraft}
                  onSend={() => void sendReply()}
                  inset={narrow ? "narrow" : "thread"}
                />
              </>
            )
          }
        />
      ) : null}
    </div>
  );
}

// A message's other actions, after its reactions, reply, and copy.
function MessageMore(props: {
  testId: string;
  detailsShown: boolean;
  onToggleDetails: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Menu
      label="More"
      open={open}
      onOpenChange={setOpen}
      width={176}
      menuTestId={`${props.testId}-menu`}
      topLayer
      items={[
        {
          id: "run-details",
          label: props.detailsShown ? "Hide run details" : "Run details",
          icon: <SquareTerminal size={14} aria-hidden />,
          onSelect: props.onToggleDetails,
          testId: `${props.testId}-run-details`,
        },
      ]}
      trigger={(trigger) => (
        <button
          {...trigger}
          type="button"
          data-testid={props.testId}
          aria-label="More"
          title="More"
          className={TOOLBAR_BUTTON}
        >
          <MoreHorizontal size={15} strokeWidth={1.9} aria-hidden />
        </button>
      )}
    />
  );
}
