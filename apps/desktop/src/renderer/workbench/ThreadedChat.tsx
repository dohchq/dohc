import { ArrowDown, MessageSquareText, MoreHorizontal, SquareTerminal } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  ChatMessageRecord,
  ChatRunRecord,
  WorkspaceHeadingRecord,
} from "../../ipc/bridgeContract";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { PRESS } from "../ui/controls";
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
import { JumpToLatest } from "./JumpToLatest";
import {
  ChatThreadPanel,
  splitThreads,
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
import { PendingSendRows } from "./pendingSends";

// Within this distance of the end the reader is following the conversation.
// Matches the list's own maintain-at-end threshold.
const FOLLOW_THRESHOLD_PX = 40;

// Under this width a thread takes the conversation's place instead of
// opening beside it.
const SIDE_BY_SIDE_PX = 720;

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
  emptyLabel: string;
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
  composer: (inset: "stream" | "narrow") => ReactNode;
  // Shown in a thread instead of its composer, when the reader can't reply.
  replyNotice?: ReactNode;
  // Sends a reply in a message's thread; true once it's sent. `answers` is
  // the question the reply answers, after the reader pressed its Answer.
  onSendReply: (rootId: string, body: string, answers?: string) => boolean | Promise<boolean>;
  replyDisabled?: boolean;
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
  // An agent at work, and the message it answers.
  working?: ChatWorking | null;
  workingMessageId?: string | null;
  listRef: RefObject<ChatMessageListHandle | null>;
  firstUnreadMessageId?: string | null;
  flashMessageId?: string | null;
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
  // Messages the reader had seen when last at the end.
  const seenCount = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const streamListRef = useRef<ChatMessageListHandle | null>(null);
  const threadListRef = useRef<ChatMessageListHandle | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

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

  const chatIds = props.chatIds?.join("\n") ?? "";
  useEffect(() => {
    const node = rootRef.current;
    if (!node || !chatIds) return;
    const hides = chatIds.split("\n").map((id) => showChat(id, node));
    return () => hides.forEach((hide) => hide());
  }, [chatIds]);

  const threads = useMemo(() => splitThreads(props.messages), [props.messages]);
  const stream = threads.top;
  const streamShown = !(narrow && openRootId !== null);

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
  useEffect(() => {
    if (atEnd) seenCount.current = stream.length;
  }, [atEnd, stream.length]);
  const newCount = atEnd ? 0 : Math.max(0, stream.length - seenCount.current);

  // A jump to a reply opens its thread and scrolls there once the thread's list is up.
  const rootOfReply = useMemo(
    () =>
      new Map(
        [...threads.replies].flatMap(([rootId, replies]) =>
          replies.map((reply) => [reply.id, rootId] as const),
        ),
      ),
    [threads],
  );
  const pendingJump = useRef<string | null>(null);
  // Shows a thread, or none. A question's Answer holds only while its thread stays open.
  const showThread = useCallback((rootId: string | null) => {
    setOpenRootId(rootId);
    setAnswering((current) => (current?.rootId === rootId ? current : null));
  }, []);
  useImperativeHandle(
    listRef,
    () => ({
      scrollToEnd: () => streamListRef.current?.scrollToEnd(),
      getScrollableNode: () => streamListRef.current?.getScrollableNode() ?? null,
      scrollToMessage: (messageId) => {
        const rootId = rootOfReply.get(messageId);
        if (rootId === undefined) return streamListRef.current?.scrollToMessage(messageId) ?? false;
        if (rootId === openRootId)
          return threadListRef.current?.scrollToMessage(messageId) ?? false;
        pendingJump.current = messageId;
        showThread(rootId);
        return true;
      },
    }),
    [openRootId, rootOfReply, showThread],
  );
  useEffect(() => {
    const messageId = pendingJump.current;
    if (messageId && threadListRef.current?.scrollToMessage(messageId)) pendingJump.current = null;
  });

  const openThread = useCallback((messageId: string) => showThread(messageId), [showThread]);
  const closeThread = useCallback(() => {
    pendingJump.current = null;
    showThread(null);
  }, [showThread]);
  // Answer puts the cursor in its thread's reply box, once. A reply still
  // sending locks the box, so the cursor goes there when the send ends,
  // unless the person has put it somewhere else since pressing Answer.
  const answerFocus = useRef<{ from: Element | null } | null>(null);
  const answer = useCallback(
    (messageId: string) => {
      const rootId = rootOfReply.get(messageId) ?? messageId;
      answerFocus.current = { from: document.activeElement };
      setAnswering({ rootId, messageId });
      setOpenRootId(rootId);
    },
    [rootOfReply],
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
  const replyDraft = openRootId ? (replyDrafts.get(openRootId) ?? "") : "";
  const setReplyDraft = useCallback(
    (value: string) => {
      if (!openRootId) return;
      setReplyDrafts((drafts) => new Map(drafts).set(openRootId, value));
    },
    [openRootId],
  );
  const { onSendReply } = props;
  const sendReply = useCallback(async () => {
    const rootId = openRootId;
    const body = (rootId ? (replyDrafts.get(rootId) ?? "") : "").trim();
    if (!rootId || body.length === 0 || replying) return;
    const answers = answering?.rootId === rootId ? answering.messageId : undefined;
    const sent = () => {
      if (answers) setAnswering((current) => (current?.messageId === answers ? null : current));
      threadListRef.current?.scrollToEnd();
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
      if ((await sending) && mounted.current) sent();
    } finally {
      if (mounted.current) setReplying(false);
    }
  }, [answering, onSendReply, openRootId, replyDrafts, replying]);

  // The thread the working agent answers in, if it was asked in one.
  const workingRootId = useMemo(() => {
    const asking = props.workingMessageId;
    if (!asking) return null;
    for (const [rootId, replies] of threads.replies) {
      if (replies.some((reply) => reply.id === asking)) return rootId;
    }
    return null;
  }, [props.workingMessageId, threads.replies]);
  const working = props.working ?? null;

  const { renderMessageFooter, mentionCandidates, runs } = props;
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
          <RunDetails run={run} reported={message.authorReported} />
        </div>
      ) : null;
    },
    [detailsId, prefix, runs],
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
              onOpen={() => openThread(message.id)}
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
      openThread,
      prefix,
      renderMessageFooter,
      runDetails,
      threads.replies,
      working,
      workingRootId,
    ],
  );
  const streamActions = useCallback(
    (message: ChatMessageRecord) => (
      <>
        <button
          type="button"
          data-testid={`${prefix}-reply-in-thread`}
          aria-label="Reply in thread"
          title="Reply in thread"
          onClick={() => openThread(message.id)}
          className={TOOLBAR_BUTTON}
        >
          <MessageSquareText size={15} strokeWidth={1.9} aria-hidden />
        </button>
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
    [deleteAction, moreAction, openThread, prefix],
  );
  const threadActions = useCallback(
    (message: ChatMessageRecord) => (
      <>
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
    [deleteAction, moreAction, prefix],
  );

  const openRoot = openRootId
    ? (stream.find((message) => message.id === openRootId) ?? null)
    : null;
  const openReplies = openRootId ? (threads.replies.get(openRootId) ?? []) : [];
  // A thread whose message is gone closes.
  useEffect(() => {
    if (openRootId && !props.loading && !openRoot) setOpenRootId(null);
  }, [openRoot, openRootId, props.loading]);

  return (
    <div ref={rootRef} data-testid={prefix} className="flex min-h-0 flex-1">
      {streamShown ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {props.header}
          {props.banner}
          <ChatMessageList
            testIdPrefix={prefix}
            messages={stream}
            loading={props.loading}
            emptyLabel={props.emptyLabel}
            emptyPicture={EMPTY_ART.posts}
            failed={props.failed}
            listRef={streamListRef}
            mentionCandidates={mentionCandidates}
            onOpenPath={props.onOpenPath}
            flashMessageId={props.flashMessageId}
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
          />
          <span role="status" aria-live="polite" className="sr-only">
            {newCount > 0 ? `${newCount} ${newCount === 1 ? "new message" : "new messages"}` : ""}
          </span>
          {atEnd ? null : newCount > 0 ? (
            <div className="relative h-0">
              <button
                type="button"
                data-testid={`${prefix}-new-messages`}
                onClick={() => streamListRef.current?.scrollToEnd()}
                className={`dohc-popover dohc-pop-in absolute bottom-2 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-panel px-3 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-hover active:bg-selected ${PRESS}`}
              >
                <ArrowDown size={12} aria-hidden />
                <span className="tabular-nums">{newCount}</span>
                {newCount === 1 ? "new message" : "new messages"}
              </button>
            </div>
          ) : (
            <JumpToLatest
              testId={`${prefix}-scroll-to-end`}
              onJump={() => streamListRef.current?.scrollToEnd()}
            />
          )}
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
              {props.notice}
              {props.composer(narrow ? "narrow" : "stream")}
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
                  value={replyDraft}
                  sending={replying}
                  disabled={props.replyDisabled === true}
                  placeholder="Reply…"
                  sendLabel="Send reply"
                  candidates={mentionCandidates}
                  fileCandidates={props.fileCandidates}
                  loadFileHeadings={props.loadFileHeadings}
                  onAddFiles={props.onAddFiles}
                  onChange={setReplyDraft}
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
