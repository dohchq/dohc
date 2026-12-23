import { chatWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import type { PhoneChatWake, PhoneMentionCandidate } from "@dohc/workspace-contracts/chat-wakes";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import {
  LegendList,
  type LegendListRef,
  type OnViewableItemsChangedInfo,
  type ViewabilityConfig,
} from "@legendapp/list/react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Dimensions, Platform, StyleSheet, Text, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount, useAccountStores, useSignIn } from "../account/AccountProvider";
import { roomLanes } from "../canvas/room/room";
import { canWriteFiles } from "../server/fileWrites";
import { serverName } from "../server/origin";
import { useAccountName } from "../account/useAccountName";
import { ProblemLine } from "../account/ProblemLine";
import { chatTitle } from "../chats/chatLabels";
import type { ChatKind } from "../chats/types";
import type { WakeTarget } from "../server/chatWakes";
import { canWriteGroupChat, writesIn } from "../server/phoneWrites";
import { views, type ViewState, type WorkspaceData } from "../server/workspaceData";
import type {
  ChatGroup,
  ChatGroupKind,
  ChatMessage,
  ChatThread,
  GroupStream,
  MissingChat,
} from "../server/workspaceReads";
import { useTheme, workspaceMarkFills } from "../theme";
import type { WakeRetry, WakeView } from "./chatWakeState";
import {
  EmptyLine,
  HoldRow,
  HoldScreen,
  NoWorkspace,
  ScreenFailure,
  useWorkspaceGap,
} from "../workspace/ListStates";
import { useKeptContentProblem, useProblemText, useView } from "../workspace/useView";
import { Composer, ComposerProblem, dockOffset, outboxProblem } from "./Composer";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import {
  answerRecords,
  answerTarget,
  answerWrite,
  decisionOf,
  shownById,
  unresolvedPostPollThreads,
  type Shown,
  type UnresolvedPostPoll,
} from "./decisionAnswers";
import {
  blockedBy,
  chatWrite,
  createWriteScope,
  groupForStream,
  joinedGroupLanes,
  laneSwitched,
  lanesOf,
  replyWrite,
  routeReply,
  threadReplyTarget,
  writableJoinedThread,
  type Lanes,
  type ReplyTarget,
} from "./conversationWrites";
import { PicturesProvider } from "./MessageFiles";
import { WorkLinksProvider } from "./WorkLinks";
import { MessageRow, PostRow } from "./MessageRow";
import { JumpToLatest, NewLine, useJumpToUnread, useUnreadOnce } from "./JumpToLatest";
import { useChatFiles, type ChatFiles } from "./useChatFiles";
import { ComposerBar, RevealAboveComposer, useRevealAboveComposer } from "./revealAboveComposer";
import { createDraftLanes } from "./drafts";
import { createPollDraftStore, PollDrafts } from "./pollDrafts";
import { heldPause, laneRows, streamRows, threadRows } from "./outboxMessages";
import { LaneComposers, LaneSwitch, type Lane } from "./LaneSwitch";
import { confirmedReactions, reactionRecords, withReactions } from "./reactions";
import { markShown, markShownLanes, shownMessages, showsEveryMessage } from "./readMarks";
import { UNSHOWN_MESSAGE, UNSHOWN_QUESTION, type ReplyTo } from "./ReplyContext";
import {
  asPost,
  conversationItems,
  feedItems,
  localMessage,
  localAuthor,
  type ConversationItem,
  type Unread,
  serverMessage,
  segmentWords,
  streamUnread,
  threadUnread,
  withLinks,
} from "./serverMessages";
import { phoneMentions, type PhoneMention } from "./mentionDraft";
import type { Message } from "./types";
import { useChatWakes } from "./useChatWakes";
import { useVisible } from "./useVisible";
import {
  useChoose,
  useConversationWrites,
  useJustSent,
  useLocalActions,
  useOutboxState,
  useReact,
  type AnswerActions,
  type JustSent,
  type LocalActions,
  type ReactActions,
} from "./useOutbox";

// A chat or thread opened from a Notice names its workspace, says it's a thread, and may name a message to open at.
// It shows only while that workspace is the one open, so it never reads the thread from another.
export function ServerConversation() {
  const {
    // oxlint-disable-next-line typescript/no-useless-default-assignment -- a route can omit id at runtime despite the declared type
    id = "",
    name,
    thread,
    workspace,
    message,
    reply,
    answer,
  } = useLocalSearchParams<{
    id: string;
    name?: string;
    thread?: string;
    workspace?: string;
    message?: string;
    /** A thread opened to reply to one of its messages. */
    reply?: string;
    /** A thread opened to answer one of its messages' questions. */
    answer?: string;
  }>();
  const { data } = useAccountStores();
  const { state: chatsState, retry: retryChats } = useView(views.chats);
  const chats = chatsState.value;
  const joined = data?.joined === true;
  const elsewhere = workspace !== undefined && data?.workspaceId !== workspace;
  const isThread = thread === "1" || id.startsWith("thread-") || id.startsWith("browser-thread:");
  const joinedThreadId = !elsewhere && isThread && joined ? id : null;
  const threadView = useMemo(
    () => (joinedThreadId !== null ? views.thread(joinedThreadId) : null),
    [joinedThreadId],
  );
  const { state: joinedThreadState } = useView(threadView);
  const threadKnown =
    joinedThreadId !== null &&
    chats?.some((each) => each.threadIds.includes(joinedThreadId)) === true;
  useEnsureThreadListed(
    joinedThreadId,
    chats,
    threadKnown,
    chatsState.loading,
    chatsState.problem,
    retryChats,
  );
  if (elsewhere) return <ElsewhereChat />;
  const listedGroup = isThread ? null : groupForStream(chats, id);
  const streamId = listedGroup?.id ?? id;
  const writesKey = `${data?.instance ?? 0}:${isThread ? id : streamId}`;
  const writes = writesIn(data);
  if (isThread) {
    const joinedWritable =
      joinedThreadId !== null &&
      (writableJoinedThread(chats, joinedThreadId) ||
        (joinedThreadState.value?.kind === "thread" &&
          joinedThreadState.value.access === "read-write"));
    return writes || joinedWritable ? (
      <WritableThread
        key={writesKey}
        threadId={id}
        messageId={message ?? null}
        replyId={routeReply(reply, workspace, data?.workspaceId ?? null)}
        answerId={joinedWritable ? null : routeReply(answer, workspace, data?.workspaceId ?? null)}
        joined={joinedWritable}
      />
    ) : (
      <Thread threadId={id} messageId={message ?? null} />
    );
  }
  if (writes) return <OwnerWritableStream key={writesKey} groupId={streamId} name={name ?? ""} />;
  if (canWriteGroupChat(data, listedGroup) && listedGroup?.channelWireId) {
    return (
      <WritableStream
        key={writesKey}
        groupId={streamId}
        postGroupId={listedGroup.channelWireId}
        name={name ?? listedGroup.name}
        lanes={joinedGroupLanes(listedGroup)}
        lanesProblem={null}
        joined
      />
    );
  }
  return <Stream groupId={streamId} name={name ?? listedGroup?.name ?? ""} />;
}

function useEnsureThreadListed(
  threadId: string | null,
  chats: readonly ChatGroup[] | null,
  known: boolean,
  loading: boolean,
  problem: unknown,
  retryChats: () => void,
): "asked" | "reading" | "read" | null {
  const [listRead, setListRead] = useState<{
    readonly threadId: string;
    readonly phase: "asked" | "reading" | "read";
  } | null>(null);
  const phase = threadId !== null && listRead?.threadId === threadId ? listRead.phase : null;
  useEffect(() => {
    if (threadId === null || chats === null || known || phase === "read") return;
    if (phase === null) {
      setListRead({ threadId, phase: "asked" });
      retryChats();
    } else if (loading) {
      if (phase !== "reading") setListRead({ threadId, phase: "reading" });
    } else if (phase === "reading" && problem === null) {
      setListRead({ threadId, phase: "read" });
    }
  }, [chats, known, phase, threadId, loading, problem, retryChats]);
  return phase;
}

/** Opens a thread in the open workspace, at a message, to reply to it or answer its question when one is named. */
function openThread(
  router: ReturnType<typeof useRouter>,
  workspaceId: string | null,
  threadId: string,
  at: {
    readonly message?: string;
    readonly reply?: string;
    readonly answer?: string;
  } = {},
) {
  router.push({
    pathname: "/chat/[id]",
    params: {
      id: threadId,
      thread: "1",
      ...(workspaceId === null ? {} : { workspace: workspaceId }),
      ...at,
    },
  });
}

/** A chat whose workspace is no longer the one open, as when another device hid it. */
function ElsewhereChat() {
  const theme = useTheme();
  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <ScreenFailure text={workspaceWords.chatMissing} />
    </View>
  );
}

/** What a writable stream or thread adds: outbox rows, reactions, Reply, answers, and the composer. */
interface ScreenWrites {
  /**
   * The messages only this phone has, given the IDs the screen's read shows, and the IDs of the questions and polls
   * among them, whose answers show here until the outbox saves them.
   */
  local(
    shown: ReadonlySet<string>,
    questions: ReadonlySet<string>,
    lanes?: ReadonlyMap<string, Lane>,
  ): readonly Message[];
  readonly justSent: JustSent;
  /** A message the server has, with this phone's reactions and answer over the server's. */
  message?(entry: ChatMessage, base: Message, shown: Shown): Message;
  readonly actions: LocalActions;
  readonly react?: ReactActions;
  /**
   * The answers its cards offer, given the screen's messages by ID and which of them are posts, each read when an
   * answer is given, so the actions stay the same object while reads change.
   */
  answers?(
    byId: () => ReadonlyMap<string, ChatMessage>,
    posts: () => ReadonlySet<string>,
  ): AnswerActions;
  /** Reply on a message. In a stream, `post` says it's a post, whose thread is its own. */
  reply(message: Message, post: boolean): void;
  /**
   * Null until the server says which lanes a stream takes, or its read fails. `mentions` are who the conversation's
   * context read says it can mention, or null while that read loads or after it failed.
   */
  readonly composer:
    | ((
        onLayoutHeight: (height: number) => void,
        title: string,
        mentions: readonly PhoneMentionCandidate[] | null,
      ) => ReactNode)
    | null;
  /** The composer's destination is known, so it shows before the first read answers. */
  readonly lanesKnown: boolean;
  /** Writes aren't blocked, and the screen still shows its activation, as they are when it's called. */
  writable(): boolean;
  readonly lane?: { readonly shown: Lane; choose(lane: Lane): void };
}

/**
 * The write plumbing a stream and a thread share. Every answer lands only while the screen still shows the same
 * sign-in, workspace store and chat or thread, so a slow enqueue can't clear another draft or paint its rows, and a
 * Discard confirmed after a change deletes nothing.
 */
function useScreenWrites(target: string, threads: readonly string[] = [], paused = false) {
  const signIn = useSignIn();
  const { data, outbox } = useAccountStores();
  const state = useOutboxState(outbox);
  const justSent = useJustSent(outbox);
  // The screen's store and target, from the commit that shows them until another replaces them or the screen closes,
  // so a controller made for them stops asking, and stays stopped if they return.
  const [scope] = useState(createWriteScope);
  const activation = useMemo(() => (data ? { store: data, target } : null), [data, target]);
  useLayoutEffect(() => (activation ? scope.show(activation) : undefined), [scope, activation]);
  const isCurrent = useCallback(
    () => signIn.isCurrent() && !!activation?.store.isOpen() && scope.shows(activation),
    [signIn, scope, activation],
  );
  const checking = useRef(paused);
  useLayoutEffect(() => {
    checking.current = paused;
  }, [paused]);
  const isPaused = useCallback(() => checking.current, []);
  const writes = useConversationWrites(outbox, isCurrent, isPaused);
  const blocked = state && !paused ? blockedBy(state) : "loading";
  // Read when called, for a step that runs after an alert or an answer: the outbox may have changed before a render.
  const writable = useCallback(
    () => isCurrent() && !isPaused() && blockedBy(outbox.state()) === null,
    [isCurrent, isPaused, outbox],
  );
  const actions = useLocalActions(writes, blocked !== null);
  const workspaceId = data?.workspaceId ?? null;
  const rowScope = useMemo(
    () =>
      workspaceId === null
        ? null
        : { origin: signIn.origin, accountId: signIn.userId, workspaceId },
    [signIn, workspaceId],
  );
  const react = useReact(writes, rowScope);
  const accountName = useAccountName(signIn);
  const you = useMemo(() => localAuthor(accountName, workspaceMarkFills), [accountName]);
  const reactionsByMessage = useMemo(
    () => (state && rowScope ? reactionRecords(state, rowScope) : null),
    [state, rowScope],
  );
  const answersByQuestion = useMemo(
    () => (state && rowScope ? answerRecords(state, rowScope) : null),
    [state, rowScope],
  );
  const unconfirmed = state?.unconfirmed;
  // A message this phone has no reaction or answer for keeps its object while the outbox changes, so its row doesn't
  // draw again.
  const [plain] = useState(() => new WeakMap<Message, Message>());
  const message = useCallback(
    (entry: ChatMessage, base: Message, shown: Shown) => {
      if (base.deleted) return base;
      const records = reactionsByMessage?.get(entry.id);
      const answers = answersByQuestion?.get(entry.id);
      if (records || answers) {
        const made = withReactions(
          base,
          confirmedReactions(entry.reactions, signIn.userId),
          records,
          unconfirmed,
        );
        const decision = answers ? decisionOf(entry, answers, shown) : null;
        return decision ? { ...made, decision } : made;
      }
      const kept = plain.get(base);
      if (kept) return kept;
      const made = withReactions(base, confirmedReactions(entry.reactions, signIn.userId));
      plain.set(base, made);
      return made;
    },
    [signIn, reactionsByMessage, answersByQuestion, unconfirmed, plain],
  );
  const chooser = useChoose(writes, workspaceId);
  const pause = rowScope ? heldPause(state, rowScope, [target, ...threads]) : null;
  const problem = useMemo(
    () => outboxProblem(state, blocked, () => outbox.wake()),
    [state, blocked, outbox],
  );
  const waiting = useMemo(
    () =>
      pause && rowScope
        ? {
            text: chatWords.waitingReason(pause, serverName(rowScope.origin)),
            retry: () => outbox.wake(rowScope),
          }
        : null,
    [outbox, pause, rowScope],
  );
  return {
    state,
    justSent,
    writes,
    blocked,
    actions,
    react,
    workspaceId,
    you,
    rowScope,
    message,
    problem,
    waiting,
    answersByQuestion,
    chooser,
    writable,
  };
}

/** The parent of each message a read shows, by ID: undefined for one it doesn't show. */
const parentsIn = (byId: ReadonlyMap<string, ChatMessage>) => (id: string) =>
  byId.get(id)?.parentMessageId;

/** The messages a read shows, by ID. */
const byIdOf = (messages: readonly ChatMessage[]): ReadonlyMap<string, ChatMessage> =>
  new Map(messages.map((entry) => [entry.id, entry]));

const questionsIn = (messages: readonly ChatMessage[]): ReadonlySet<string> =>
  new Set(
    messages
      .filter((entry) => entry.needsDecision && entry.deletedAtMs === undefined)
      .map((entry) => entry.id),
  );

/** A reply chosen in a stream: to an outbox post or send whose thread isn't known yet. */
interface StreamReply {
  readonly target: ReplyTarget;
  readonly to: ReplyTo;
}

const excerptOf = (message: Message) =>
  message.local?.body ?? message.body.map(segmentWords).join("");

const EMPTY_QUESTIONS: ReadonlySet<string> = new Set();
const NO_POSTS: ReadonlySet<string> = new Set();
const noPosts = () => NO_POSTS;

/** The value from an earlier render while `same` says it hasn't changed, so what's made from it isn't made again. */
function useKept<T>(value: T, same: (kept: T, next: T) => boolean): T {
  const kept = useRef(value);
  if (kept.current !== value && !same(kept.current, value)) kept.current = value;
  return kept.current;
}

/** The latest value, for a callback that reads it when called rather than being made again for it. */
function useLatest<T>(value: T): { readonly current: T } {
  const latest = useRef(value);
  latest.current = value;
  return latest;
}

const sameTitles = (
  kept: Readonly<Record<string, string>> | undefined,
  next: Readonly<Record<string, string>> | undefined,
) => {
  if (!kept || !next) return kept === next;
  const keys = Object.keys(next);
  return (
    keys.length === Object.keys(kept).length &&
    keys.every((key) => Object.hasOwn(kept, key) && kept[key] === next[key])
  );
};

const sameMentions = (
  kept: readonly PhoneMentionCandidate[] | undefined,
  next: readonly PhoneMentionCandidate[] | undefined,
) => (kept?.length ?? 0) === (next?.length ?? 0) && JSON.stringify(kept) === JSON.stringify(next);

/** The folder an owned chat adds files into, where this phone can write files and the server named one. */
function useFileFolder(group: { readonly fileFolder?: string } | null | undefined): string | null {
  const { data, workspaces } = useAccount();
  const current =
    workspaces.status === "ready"
      ? workspaces.workspaces.find((each) => each.workspaceId === data?.workspaceId)
      : null;
  return canWriteFiles(data, current) && group?.fileFolder !== undefined ? group.fileFolder : null;
}

function useDraftLanes(target: string) {
  const signIn = useSignIn();
  const { data, drafts } = useAccountStores();
  const [lanes] = useState(() =>
    createDraftLanes(drafts, (lane) =>
      JSON.stringify([signIn.origin, signIn.userId, data?.workspaceId, target, lane]),
    ),
  );
  useEffect(() => lanes.leave, [lanes]);
  return lanes;
}

/** Reset the stack title as soon as the previous Room stops being shown. */
export function RoomStatus({ loading, retry }: { loading?: boolean; retry?: () => void }) {
  const text = retry ? workspaceWords.chatFailed : workspaceWords.chatMissing;
  return (
    <>
      <Stack.Screen options={{ title: chatWords.room, headerTitle: chatWords.room }} />
      {loading && !retry ? <HoldScreen /> : <ScreenFailure text={text} onRetry={retry} />}
    </>
  );
}

interface StreamProps {
  groupId: string;
  name: string;
  room?: "ready" | "revalidating";
}

export function OwnerWritableStream({ groupId, name, room }: StreamProps) {
  const lanesView = useMemo(() => views.lanes(groupId), [groupId]);
  const { state: lanesState, retry: retryLanes } = useView(lanesView);
  const context = lanesState.value;
  const lanes = useMemo<Lanes | null>(
    () => (context?.kind === "lanes" ? lanesOf(context) : null),
    [context],
  );
  const problemText = useProblemText();
  const lanesProblem = useMemo(
    () =>
      lanesState.problem
        ? {
            text: `${chatWords.lanesFailed} ${problemText(lanesState.problem)}`,
            retry: retryLanes,
          }
        : null,
    [lanesState.problem, problemText, retryLanes],
  );
  if (room && !context) return <RoomStatus loading retry={lanesProblem?.retry} />;
  if (room && context && !roomLanes(context)) return <RoomStatus />;
  return (
    <WritableStream
      groupId={groupId}
      room={room}
      postGroupId={groupId}
      name={name}
      lanes={lanes}
      lanesProblem={lanesProblem}
      joined={false}
    />
  );
}

// A stream this account can write to. Its posts and messages go through the account's outbox. Reply on a message the
// server has opens its thread; on a post or send still in the outbox, the composer replies to it here, and the reply
// waits for the thread that write will name.
function WritableStream({
  groupId,
  postGroupId,
  name,
  room,
  lanes,
  lanesProblem,
  joined,
}: StreamProps & {
  postGroupId: string;
  lanes: Lanes | null;
  lanesProblem: { readonly text: string; readonly retry: () => void } | null;
  joined: boolean;
}) {
  const router = useRouter();
  const listed = useView(views.chats).state.value?.find((each) => each.id === groupId);
  const {
    state,
    justSent,
    writes,
    blocked,
    actions,
    react,
    workspaceId,
    you,
    rowScope,
    message,
    problem: outboxProblemNow,
    waiting,
    chooser,
    writable,
  } = useScreenWrites(postGroupId, listed?.threadIds, room === "revalidating");
  const { wakes } = useAccountStores();
  const refreshMentions = useCallback(() => {
    if (workspaceId !== null) wakes?.refresh(workspaceId);
  }, [workspaceId, wakes]);
  const switched = laneSwitched(listed);
  const folder = useFileFolder(joined ? null : listed);
  const files = useChatFiles(folder);
  const chatFiles = useChatFiles(switched ? folder : null);
  const [replyTo, setReplyTo] = useState<StreamReply | null>(null);
  const [lane, setLane] = useState<Lane>("posts");
  const shownLane = switched ? lane : null;
  const drafts = useDraftLanes(groupId);
  const draftLane =
    shownLane ?? (lanes && lanes.post !== lanes.send ? (lanes.post ? "posts" : "chat") : null);
  useEffect(() => drafts.choose(replyTo ? draftLane : null), [drafts, replyTo, draftLane]);
  const chooseLane = useCallback((next: Lane) => {
    setLane(next);
    setReplyTo(null);
  }, []);
  const local = useCallback(
    (
      shown: ReadonlySet<string>,
      questions: ReadonlySet<string>,
      read?: ReadonlyMap<string, Lane>,
    ) => {
      if (!state || !rowScope) return [];
      const rows = streamRows(
        state,
        rowScope,
        postGroupId,
        shown,
        joined ? EMPTY_QUESTIONS : questions,
      );
      return (shownLane && read ? laneRows(rows, shownLane, read) : rows).map((row) =>
        localMessage(row, you),
      );
    },
    [state, rowScope, postGroupId, joined, you, shownLane],
  );
  const answers = useCallback(
    (
      byIdNow: () => ReadonlyMap<string, ChatMessage>,
      postsNow: () => ReadonlySet<string>,
    ): AnswerActions => ({
      blocked: actions.blocked,
      problems: chooser.problems,
      choose: (entry, option) => {
        const byId = byIdNow();
        const question = byId.get(entry.id);
        if (!question) return Promise.resolve(false);
        const how = { post: postsNow().has(question.id), beside: true };
        return chooser.choose(answerPlace(question, parentsIn(byId), how), question.id, option);
      },
      answerFreeForm: (entry, body) => {
        const byId = byIdNow();
        const question = byId.get(entry.id);
        if (!question) return Promise.resolve(false);
        const how = { post: postsNow().has(question.id), beside: true };
        return chooser.answerFreeForm(
          answerPlace(question, parentsIn(byId), how),
          question.id,
          body,
        );
      },
      decline: (entry) => {
        const byId = byIdNow();
        const question = byId.get(entry.id);
        if (!question) return Promise.resolve(false);
        const how = { post: postsNow().has(question.id), beside: true };
        return chooser.decline(answerPlace(question, parentsIn(byId), how), question.id);
      },
      answer: (entry) => {
        const question = byIdNow().get(entry.id);
        if (!question) return;
        openThread(
          router,
          workspaceId,
          question.threadId,
          postsNow().has(question.id)
            ? { answer: question.id }
            : { message: question.id, answer: question.id },
        );
      },
    }),
    [actions.blocked, chooser, router, workspaceId],
  );
  const reply = useCallback(
    (entry: Message, post: boolean) => {
      const parent = entry.replyable;
      if (entry.local) {
        if (!parent) return;
        // Saved, with its thread named: the reply goes there, so it opens there.
        if (parent.threadId !== null)
          openThread(router, workspaceId, parent.threadId, { reply: parent.messageId });
        else
          setReplyTo({
            target: {
              kind: "outbox",
              operationId: parent.operationId,
              messageId: parent.messageId,
            },
            to: { name: entry.author.name, excerpt: excerptOf(entry) },
          });
        return;
      }
      if (!entry.threadId) return;
      // A post's thread is its own, so a reply to it goes at the top. A chat message's goes under it.
      openThread(
        router,
        workspaceId,
        entry.threadId,
        post ? {} : { message: entry.id, reply: entry.id },
      );
    },
    [router, workspaceId],
  );
  const lanesRetry = useMemo(
    () =>
      lanesProblem && {
        text: waiting ? `${lanesProblem.text} ${waiting.text}` : lanesProblem.text,
        retry: () => [lanesProblem.retry(), waiting?.retry()],
      },
    [lanesProblem, waiting],
  );
  const problem = outboxProblemNow ?? lanesRetry ?? waiting;
  const submit = useCallback(
    async (kind: "send" | "post" | "reply", body: string, title: string) => {
      if (workspaceId === null) return { kind: "blocked" as const };
      if (kind === "reply") {
        const chosen = replyTo;
        const next = chosen && replyWrite(chosen.target, body);
        if (!next) return { kind: "blocked" as const };
        const outcome = await writes.submit(workspaceId, next.write, next.dependsOn);
        // Kept: the reply context goes, unless another was chosen. One whose post or send can't take it stays, with
        // Send off, until the person cancels Reply or chooses another message, so its text never goes to the stream.
        if (outcome.kind === "kept" || outcome.kind === "withheld")
          setReplyTo((current) => (current === chosen ? null : current));
        return outcome;
      }
      if (joined && (kind === "send" || (kind === "post" && !lanes?.post)))
        return { kind: "blocked" as const };
      const write = chatWrite(
        kind === "send" ? { kind, streamId: groupId } : { kind, groupId: postGroupId },
        body,
        title,
      );
      return write ? writes.submit(workspaceId, write) : { kind: "blocked" as const };
    },
    [writes, workspaceId, groupId, postGroupId, joined, lanes, replyTo],
  );
  const cancelReply = useCallback(() => setReplyTo(null), []);
  const composerFor = useCallback(
    (
      own: Lanes,
      ownFiles: ChatFiles | null,
      shown: boolean,
      draft: string | null,
      onLayoutHeight: (height: number) => void,
      title: string,
      mentions: readonly PhoneMentionCandidate[] | null,
    ) =>
      own.post || own.send ? (
        <Composer
          placeholder={chatWords.messageTo(title)}
          {...(room ? { refreshRoomMentions: refreshMentions } : {})}
          lanes={own}
          blocked={blocked}
          problem={problem}
          replies={shown && replyTo !== null}
          replyTo={shown ? (replyTo?.to ?? null) : null}
          {...drafts.composer(draft, shown && replyTo !== null, submit, cancelReply)}
          onLayoutHeight={onLayoutHeight}
          mentions={mentions}
          revalidating={room === "revalidating"}
          files={ownFiles}
        />
      ) : null,
    [blocked, problem, replyTo, cancelReply, submit, drafts, room, refreshMentions],
  );
  const composer = useMemo(
    () =>
      lanes && (lanes.post || lanes.send)
        ? (
            onLayoutHeight: (height: number) => void,
            title: string,
            mentions: readonly PhoneMentionCandidate[] | null,
          ) =>
            shownLane ? (
              <LaneComposers
                lane={shownLane}
                onLayoutHeight={onLayoutHeight}
                render={(which, height) =>
                  composerFor(
                    { post: which === "posts" && lanes.post, send: which === "chat" && lanes.send },
                    which === "posts" ? files : chatFiles,
                    which === shownLane,
                    which,
                    height,
                    title,
                    mentions,
                  )
                }
              />
            ) : (
              composerFor(lanes, files, true, draftLane, onLayoutHeight, title, mentions)
            )
        : lanesRetry
          ? (onLayoutHeight: (height: number) => void) => (
              <ComposerProblem problem={lanesRetry} onLayoutHeight={onLayoutHeight} />
            )
          : null,
    [lanes, shownLane, draftLane, composerFor, files, chatFiles, lanesRetry],
  );
  const streamWrites = useMemo<ScreenWrites>(
    () => ({
      local,
      justSent,
      ...(joined ? {} : { message, react, answers }),
      actions,
      reply,
      composer,
      lanesKnown: lanes !== null && (lanes.post || lanes.send),
      writable,
      lane: { shown: lane, choose: chooseLane },
    }),
    [
      local,
      justSent,
      joined,
      message,
      react,
      answers,
      actions,
      reply,
      composer,
      writable,
      lane,
      chooseLane,
    ],
  );
  return <Stream groupId={groupId} name={name} room={room} writes={streamWrites} />;
}

// A thread this account can write to: every message in its composer is a reply. Reply on a message names it above the
// field, and the reply goes under it; with none chosen, it goes at the top of the thread. Answer on a question names
// it instead, and the reply answers it, where the desktop puts an answer (`answerPlace`). A thread opened to reply to
// a message, or to answer its question, starts with it chosen, once the read shows it.
function WritableThread({
  threadId,
  messageId,
  replyId,
  answerId,
  joined = false,
}: {
  threadId: string;
  messageId: string | null;
  replyId: string | null;
  answerId: string | null;
  joined?: boolean;
}) {
  const {
    state,
    justSent,
    writes,
    blocked,
    actions,
    react,
    workspaceId,
    you,
    rowScope,
    message,
    problem: outboxProblemNow,
    waiting,
    answersByQuestion,
    chooser,
    writable,
  } = useScreenWrites(threadId);
  const problemText = useProblemText();
  const view = useMemo(() => views.thread(threadId), [threadId]);
  const value = useView(view).state.value;
  const thread = value?.kind === "thread" ? value : null;
  // A post's thread takes its answers at its top. Which it is comes from the lane the chat list names for it, however
  // the thread was opened. One no chat lists, as a file's, is no post, but only once a current read of the list says
  // so: a cached list from before a new post doesn't name it. Null while that isn't known.
  const { state: chatsState, retry: retryChats } = useView(views.chats);
  const chats = chatsState.value;
  const group = chats?.find((each) => each.threadIds.includes(threadId)) ?? null;
  const files = useChatFiles(useFileFolder(joined ? null : group));
  const phase = useEnsureThreadListed(
    joined ? null : threadId,
    chats,
    group !== null,
    chatsState.loading,
    chatsState.problem,
    retryChats,
  );
  const post = useMemo(() => {
    if (group) return group.postThreadIds?.includes(threadId) === true;
    return chats !== null && phase === "read" ? false : null;
  }, [chats, group, phase, threadId]);
  // The message a reply goes under, or the question it answers, never both.
  const [chosen, setChosen] = useState<string | null>(joined || answerId === null ? replyId : null);
  const [answering, setAnswering] = useState<string | null>(joined ? null : answerId);
  const drafts = useDraftLanes(threadId);
  const picked = chosen !== null || answering !== null;
  useEffect(() => drafts.choose(picked ? "reply" : null), [drafts, picked]);
  // Only a message the read shows is named and replied under: one it doesn't is never guessed at. A chosen message the
  // read doesn't show, as one that went before the thread opened from a Notice, keeps the reply context with Send off
  // until the person cancels Reply or chooses another, so its text never goes to the thread's top.
  const replyTarget = useMemo(
    () => threadReplyTarget(threadId, chosen, thread?.messages ?? []),
    [threadId, chosen, thread],
  );
  const parent = useMemo((): ReplyTo | null => {
    if (chosen === null) return null;
    const entry = thread?.messages.find((each) => each.id === chosen);
    return entry ? { name: entry.authorName, excerpt: entry.body } : UNSHOWN_MESSAGE;
  }, [chosen, thread]);
  // While Answer names a question, the text only ever answers it. Once a read shows the question answered, or no longer
  // shows it, the context and text stay with Send off, until the person cancels Answer or chooses another message. A
  // deleted question is one the read no longer shows.
  const question = useMemo(() => {
    if (answering === null) return null;
    const messages = thread?.messages ?? [];
    const entry = messages.find((each) => each.id === answering && each.deletedAtMs === undefined);
    const to: ReplyTo = entry
      ? { name: entry.authorName, excerpt: entry.body, answers: true }
      : UNSHOWN_QUESTION;
    return {
      id: answering,
      target: answerTarget(
        entry,
        answersByQuestion?.get(answering),
        parentsIn(byIdOf(messages)),
        post,
      ),
      to,
    };
  }, [answering, thread, answersByQuestion, post]);
  // A failed read of the chat list shows in the composer while it keeps an answer off, chosen or offered by an open
  // question in the thread, with its cause and Try again. The outbox's own problem comes first.
  const answersWait =
    !joined &&
    post === null &&
    (question !== null ||
      (thread?.messages.some(
        (each) => each.decisionState === "open" && each.deletedAtMs === undefined,
      ) ??
        false));
  const problem = useMemo(
    () =>
      outboxProblemNow ??
      (answersWait && chatsState.problem
        ? {
            text: `${chatWords.lanesFailed} ${problemText(chatsState.problem)}`,
            retry: retryChats,
          }
        : waiting),
    [outboxProblemNow, answersWait, chatsState.problem, problemText, retryChats, waiting],
  );
  const local = useCallback(
    (shown: ReadonlySet<string>) =>
      state && rowScope
        ? threadRows(state, rowScope, threadId, shown).map((row) => localMessage(row, you))
        : [],
    [state, rowScope, threadId, you],
  );
  const reply = useCallback((entry: Message) => {
    if (entry.local) return;
    setChosen(entry.id);
    setAnswering(null);
  }, []);
  // A poll's answer waits until the chat list says whether this is a post's thread.
  const answers = useCallback(
    (byIdNow: () => ReadonlyMap<string, ChatMessage>): AnswerActions => ({
      blocked: actions.blocked || post === null,
      problems: chooser.problems,
      choose: (entry, option) => {
        const byId = byIdNow();
        const asked = byId.get(entry.id);
        if (!asked || post === null) return Promise.resolve(false);
        const how = { post, beside: true };
        return chooser.choose(answerPlace(asked, parentsIn(byId), how), asked.id, option);
      },
      answerFreeForm: (entry, body) => {
        const byId = byIdNow();
        const asked = byId.get(entry.id);
        if (!asked || post === null) return Promise.resolve(false);
        const how = { post, beside: true };
        return chooser.answerFreeForm(answerPlace(asked, parentsIn(byId), how), asked.id, body);
      },
      decline: (entry) => {
        const byId = byIdNow();
        const asked = byId.get(entry.id);
        if (!asked || post === null) return Promise.resolve(false);
        const how = { post, beside: true };
        return chooser.decline(answerPlace(asked, parentsIn(byId), how), asked.id);
      },
      answer: (entry) => {
        setAnswering(entry.id);
        setChosen(null);
      },
    }),
    [actions.blocked, chooser, post],
  );
  const submit = useCallback(
    async (_kind: "send" | "post" | "reply", body: string) => {
      if (workspaceId === null) return { kind: "blocked" as const };
      // Answering never falls back to an ordinary reply: a closed or waiting answer sends nothing.
      if (question) {
        const { target } = question;
        const write =
          target.kind === "answer" ? answerWrite(target.place, question.id, body) : null;
        if (!write) return { kind: "blocked" as const };
        const outcome = await writes.submit(workspaceId, write);
        if (outcome.kind === "kept" || outcome.kind === "withheld")
          setAnswering((current) => (current === question.id ? null : current));
        return outcome;
      }
      const next = replyTarget === null ? null : replyWrite(replyTarget, body);
      if (!replyTarget || !next) return { kind: "blocked" as const };
      const outcome = await writes.submit(workspaceId, next.write);
      const answered = replyTarget.parentMessageId;
      if (outcome.kind === "kept" || outcome.kind === "withheld")
        setChosen((current) => (current === answered ? null : current));
      return outcome;
    },
    [writes, workspaceId, replyTarget, question],
  );
  const cancelReply = useCallback(() => {
    setChosen(null);
    setAnswering(null);
  }, []);
  const composer = useMemo(
    () =>
      (
        onLayoutHeight: (height: number) => void,
        _title: string,
        mentions: readonly PhoneMentionCandidate[] | null,
      ) => (
        <Composer
          placeholder={chatWords.reply}
          lanes={REPLY_LANES}
          blocked={
            blocked ??
            (question?.target.kind === "waiting" || (question === null && replyTarget === null)
              ? "loading"
              : null)
          }
          problem={problem}
          replies
          replyTo={question?.to ?? parent}
          closed={question?.target.kind === "closed" ? chatWords.answerClosed : null}
          {...drafts.composer("reply", picked, submit, cancelReply)}
          onLayoutHeight={onLayoutHeight}
          mentions={mentions}
          files={files}
        />
      ),
    [blocked, problem, question, replyTarget, parent, cancelReply, submit, files, drafts, picked],
  );
  const threadWrites = useMemo<ScreenWrites>(
    () => ({
      local,
      justSent,
      ...(joined ? {} : { message, react, answers }),
      actions,
      reply,
      composer,
      lanesKnown: !picked && group !== null,
      writable,
    }),
    [
      local,
      justSent,
      joined,
      message,
      react,
      answers,
      actions,
      reply,
      composer,
      picked,
      group,
      writable,
    ],
  );
  return <Thread threadId={threadId} messageId={messageId} writes={threadWrites} />;
}

/** A thread takes replies, and never a post. */
const REPLY_LANES: Lanes = { post: false, send: true };
/** How long scrolling rests before a thread's read mark follows it. */
const MARK_SETTLE_MS = 300;
const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_COUNTS: Readonly<Record<string, number>> = {};

/** Loads thread reads only for resolved post polls without a preset choice, so their resolving reply shows on the feed. */
function usePostPollThreads(
  data: WorkspaceData | null,
  targets: readonly UnresolvedPostPoll[],
): readonly (readonly ChatMessage[])[] {
  const key = targets
    .map((target) => `${target.threadId}\t${target.resolvedByMessageId}`)
    .join("\n");
  const [tick, setTick] = useState(0);
  const refreshed = useRef(new Set<string>());
  useEffect(() => {
    if (!data || !key) return;
    const pairs = key.split("\n").map((entry) => {
      const [threadId = "", resolvedByMessageId = ""] = entry.split("\t");
      return { threadId, resolvedByMessageId };
    });
    const stops = pairs.map(({ threadId, resolvedByMessageId }) => {
      const view = views.thread(threadId);
      const stop = data.subscribe(view, () => setTick((count) => count + 1));
      const value = data.state(view).value;
      const refreshKey = `${data.instance}:${threadId}:${resolvedByMessageId}`;
      if (
        value?.kind === "thread" &&
        !value.messages.some((message) => message.id === resolvedByMessageId) &&
        !refreshed.current.has(refreshKey)
      ) {
        refreshed.current.add(refreshKey);
        data.invalidate(view);
      }
      return stop;
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, [data, key]);
  return useMemo(() => {
    void tick;
    if (!data || !key) return [];
    const loaded: (readonly ChatMessage[])[] = [];
    for (const entry of key.split("\n")) {
      const threadId = entry.split("\t")[0] ?? "";
      const value = data.state(views.thread(threadId)).value;
      if (value?.kind === "thread") loaded.push(value.messages);
    }
    return loaded;
  }, [data, key, tick]);
}

/** Reads a view shown from the cache once while `wanted`, so its read marks can clear. */
function useFreshRead(view: object, wanted: boolean, retry: () => void) {
  const read = useRef<object | null>(null);
  useEffect(() => {
    if (!wanted || read.current === view) return;
    read.current = view;
    retry();
  }, [view, wanted, retry]);
}

function Stream({ groupId, name, room, writes }: StreamProps & { writes?: ScreenWrites }) {
  const view = useMemo(() => views.stream(groupId), [groupId]);
  const { state, retry } = useView(view);
  const stream = state.value?.kind === "stream" ? state.value : null;
  const { data } = useAccountStores();
  const visible = useVisible() && room !== "revalidating";
  const chatsState = useView(views.chats).state;
  const chats = chatsState.value;
  // An agent's chat is named as the chat list names it, after the agent, never by its stored name.
  const listed = chats?.find((group) => group.id === groupId && group.kind === "agent");
  // A Group that only takes posts is a feed, as the desktop's posts lane is.
  const group = room
    ? (chats?.find((each) => each.id === groupId) ?? null)
    : groupForStream(chats, groupId);
  const [ownLane, setOwnLane] = useState<Lane>("posts");
  const lane = writes?.lane?.shown ?? ownLane;
  const chooseLane = writes?.lane?.choose ?? setOwnLane;
  const shownLane = laneSwitched(group) ? lane : null;
  const feed = group?.kind === "group" && (group.type === "posts" || shownLane === "posts");
  const items = useMemo(
    () => (shownLane ? stream?.items.filter((item) => item.lane === shownLane) : stream?.items),
    [stream, shownLane],
  );
  const hasGroup = group !== null;
  const clears =
    !state.fromCache &&
    stream !== null &&
    group !== null &&
    showsEveryMessage(stream, group.messagesByThread);
  const unreadKey = chats ? chats.flatMap((each) => each.unreadThreadIds).join("\n") : null;
  const unreadThreadIds = useMemo(
    () => (unreadKey === null ? null : new Set(unreadKey ? unreadKey.split("\n") : [])),
    [unreadKey],
  );
  useEffect(
    () =>
      markShownLanes(
        data,
        stream && (stream.groupKind !== "group" || hasGroup) ? stream.items : null,
        shownLane,
        unreadThreadIds,
        visible,
        clears,
      ),
    [data, stream, hasGroup, shownLane, unreadThreadIds, visible, clears],
  );
  useFreshRead(
    view,
    visible && state.fromCache === true && (group?.unreadThreadIds.length ?? 0) > 0,
    retry,
  );
  const byId = useMemo(() => byIdOf(stream?.items.map((item) => item.message) ?? []), [stream]);
  const postPollThreadIds = useMemo(() => unresolvedPostPollThreads(items ?? []), [items]);
  const postPollThreads = usePostPollThreads(data, postPollThreadIds);
  const shown = useMemo(
    () => shownById(stream?.items.map((item) => item.message) ?? [], postPollThreads),
    [stream, postPollThreads],
  );
  // A post keeps its object while its message's does, so its row doesn't draw again.
  const [postOf] = useState(() => new WeakMap<Message, Message>());
  const bases = useMemo(
    () =>
      items?.map((item) => {
        const base = serverMessage(
          item.message,
          item.replyCount > 0
            ? { count: item.replyCount, lastMs: item.lastReplyAtMs ?? item.message.createdAtMs }
            : null,
          workspaceMarkFills,
          shown,
        );
        if (item.lane !== "posts") return base;
        const kept = postOf.get(base);
        if (kept) return kept;
        const made = { ...base, post: true as const };
        postOf.set(base, made);
        return made;
      }) ?? null,
    [items, shown, postOf],
  );
  const decorate = writes?.message;
  const decorated = useMemo(
    () =>
      bases && items && decorate
        ? bases.map((base, index) => {
            const item = items[index];
            return item ? decorate(item.message, base, shown) : base;
          })
        : bases,
    [bases, items, decorate, shown],
  );
  // Only this Group's titles: a change to another chat's leaves its posts as they are.
  const titles = useKept(group?.postTitles, sameTitles);
  const [feedPosts] = useState(
    () =>
      new WeakMap<
        Message,
        { readonly title: string | undefined; readonly day: string; readonly post: Message }
      >(),
  );
  const messages = useMemo(() => {
    if (!feed || !decorated) return decorated;
    const now = Date.now();
    const day = new Date(now).toDateString();
    return decorated.map((entry) => {
      if (!entry.post || !entry.threadId) return entry;
      const title =
        titles && Object.hasOwn(titles, entry.threadId) ? titles[entry.threadId] : undefined;
      const kept = feedPosts.get(entry);
      if (kept && kept.title === title && kept.day === day) return kept.post;
      const post = asPost(entry, title, now);
      feedPosts.set(entry, { title, day, post });
      return post;
    });
  }, [feed, decorated, titles, feedPosts]);
  const localOf = writes?.local;
  const local = useMemo(() => {
    if (!localOf) return undefined;
    const rows = localOf(
      new Set(byId.keys()),
      questionsIn((items ?? []).map((item) => item.message)),
      new Map(stream?.items.map((item) => [item.message.id, item.lane])),
    );
    if (!feed) return rows;
    const now = Date.now();
    return rows.map((entry) =>
      entry.post ? asPost(entry, entry.title?.map(segmentWords).join(""), now) : entry,
    );
  }, [localOf, stream, items, byId, feed]);
  const posts = useMemo(
    () =>
      new Set(stream?.items.filter((item) => item.lane === "posts").map((item) => item.message.id)),
    [stream],
  );
  // Reply and the answers read the latest messages when used, so a read doesn't draw every row again.
  const postsNow = useLatest(posts);
  const byIdNow = useLatest(byId);
  const reply = writes?.reply;
  const onReply = useMemo(
    () => reply && ((message: Message) => reply(message, postsNow.current.has(message.id))),
    [reply, postsNow],
  );
  const answersOf = writes?.answers;
  const answers = useMemo(
    () =>
      answersOf?.(
        () => byIdNow.current,
        () => postsNow.current,
      ),
    [answersOf, byIdNow, postsNow],
  );
  // The wakes of the items the stream shows, read again when its read changes or a thread among them changes.
  const wakeTarget = useMemo<WakeTarget>(() => ({ kind: "stream", groupId }), [groupId]);
  const wakeThreads = useMemo(
    () => (stream ? new Set(stream.items.map((item) => item.message.threadId)) : null),
    [stream],
  );
  const writable = writes !== undefined && !writes.actions.blocked && !data?.joined;
  const wakes = useChatWakes(
    wakeTarget,
    wakeThreads,
    visible,
    stream,
    data?.joined ? null : (writes?.writable ?? null),
  );
  const lanes = useMemo(
    () => (shownLane ? <LaneSwitch lane={shownLane} onChoose={chooseLane} /> : null),
    [shownLane, chooseLane],
  );
  // Take the unread boundary once both the stream and chat list have settled (not stale/loading), or immediately from
  // an up-to-date cache when it already holds unread items (so markShownLanes can't move readPosition past them before
  // useFreshRead lands). Settle immediately when no live read is pending (same gate as useFreshRead), so later live
  // arrivals never latch a New line.
  const chatsSettled = chats !== null && !chatsState.stale && !chatsState.loading;
  const unread = useUnreadOnce(
    `${data?.workspaceId ?? ""}:${groupId}:${shownLane ?? ""}`,
    !feed &&
      stream !== null &&
      items !== undefined &&
      !state.stale &&
      !state.loading &&
      chatsSettled,
    () =>
      streamUnread(
        items ?? [],
        stream?.readPosition ?? null,
        group?.unreadByThread ?? EMPTY_COUNTS,
        group?.messagesByThread ?? EMPTY_COUNTS,
      ),
    !state.fromCache || (group?.unreadThreadIds.length ?? 0) === 0,
  );
  return (
    <Conversation
      title={
        room
          ? chatWords.roomTitle(chatTitle("group", name))
          : chatTitle(
              kindOf(listed?.kind ?? stream?.groupKind ?? "group"),
              listed?.name ?? stream?.name ?? name,
            )
      }
      state={state}
      messages={messages}
      retry={retry}
      feed={feed}
      unread={unread}
      {...(lanes ? { lanes } : {})}
      wakes={wakes.view}
      retryWakes={wakes.retry}
      wakeRetries={wakes.retries}
      {...(writable ? { onRetryWake: wakes.retryWake } : {})}
      {...(writes && onReply
        ? {
            local: local ?? EMPTY_MESSAGES,
            justSent: writes.justSent,
            actions: writes.actions,
            ...(writes.react ? { react: writes.react } : {}),
            onReply,
            ...(answers ? { answers } : {}),
            composer: writes.composer,
            lanesKnown: writes.lanesKnown,
          }
        : {})}
    />
  );
}

function Thread({
  threadId,
  messageId,
  writes,
}: {
  threadId: string;
  messageId: string | null;
  writes?: ScreenWrites;
}) {
  const view = useMemo(() => views.thread(threadId), [threadId]);
  const { state, retry } = useView(view);
  const thread = state.value?.kind === "thread" ? state.value : null;
  const { data } = useAccountStores();
  const visible = useVisible();
  // Every message that has been on screen, so the read position never moves back when the person scrolls up. A scroll
  // adds to it at once, and the read mark follows once scrolling rests, or when the thread hides or closes.
  const seen = useRef(new Set<string>());
  const [onScreen, setOnScreen] = useState<ReadonlySet<string>>(() => new Set());
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showSeen = useCallback(() => {
    if (settle.current !== null) clearTimeout(settle.current);
    settle.current = null;
    const now = seen.current;
    setOnScreen((known) => (known.size === now.size ? known : new Set(now)));
  }, []);
  const addOnScreen = useCallback(
    (ids: readonly string[]) => {
      let added = false;
      for (const id of ids) {
        if (seen.current.has(id)) continue;
        seen.current.add(id);
        added = true;
      }
      if (added && settle.current === null) settle.current = setTimeout(showSeen, MARK_SETTLE_MS);
    },
    [showSeen],
  );
  const fresh = !state.fromCache && state.value !== null;
  useEffect(() => {
    const shown = thread ? shownMessages(thread.messages, messageId, onScreen) : null;
    markShown(data, shown, visible, fresh && shown?.length === thread?.messages.length);
  }, [data, thread, messageId, onScreen, visible, fresh]);
  // Hiding or closing the thread marks what was seen while it showed, before the wait ends.
  const marks = useLatest({ data, thread, messageId, fresh });
  useEffect(() => {
    if (!visible) return;
    return () => {
      if (settle.current === null) return;
      showSeen();
      const now = marks.current;
      const messages = now.thread?.messages;
      const shown = messages ? shownMessages(messages, now.messageId, seen.current) : null;
      markShown(now.data, shown, true, now.fresh && shown?.length === messages?.length);
    };
  }, [visible, showSeen, marks]);
  useEffect(
    () => () => {
      if (settle.current !== null) clearTimeout(settle.current);
    },
    [],
  );
  useFreshRead(view, visible && state.fromCache === true, retry);
  const byId = useMemo(() => byIdOf(thread?.messages ?? []), [thread]);
  const shown = useMemo(() => shownById(thread?.messages ?? []), [thread]);
  const bases = useMemo(
    () =>
      thread?.messages.map((entry) => serverMessage(entry, null, workspaceMarkFills, shown)) ??
      null,
    [thread, shown],
  );
  const decorate = writes?.message;
  const messages = useMemo(
    () =>
      bases && thread && decorate
        ? bases.map((base, index) => {
            const entry = thread.messages[index];
            return entry ? decorate(entry, base, shown) : base;
          })
        : bases,
    [bases, thread, decorate, shown],
  );
  const localOf = writes?.local;
  const local = useMemo(() => localOf?.(new Set(byId.keys()), new Set()), [localOf, byId]);
  const reply = writes?.reply;
  const onReply = useMemo(() => reply && ((message: Message) => reply(message, false)), [reply]);
  const byIdNow = useLatest(byId);
  const answersOf = writes?.answers;
  const answers = useMemo(() => answersOf?.(() => byIdNow.current, noPosts), [answersOf, byIdNow]);
  // Wait until both the thread and chat list have settled so an in-flight chat-list refresh after a feed change cannot
  // latch a stale zero count before the new unread total lands.
  const { state: chatsState } = useView(views.chats);
  const chatsSnapshot = chatsState.value;
  const chatsSettled = chatsSnapshot !== null && !chatsState.stale && !chatsState.loading;
  const threadGroup = chatsSnapshot?.find((group) => threadId in group.unreadByThread) ?? null;
  const threadUnreadCount = threadGroup?.unreadByThread[threadId] ?? 0;
  const threadExpected = threadGroup?.messagesByThread[threadId];
  const cachedThreadComplete =
    state.fromCache === true &&
    thread !== null &&
    threadExpected !== undefined &&
    thread.messages.length >= threadExpected;
  const unread = useUnreadOnce(
    `${data?.workspaceId ?? ""}:${threadId}`,
    thread !== null &&
      chatsSettled &&
      !state.stale &&
      !state.loading &&
      (!state.fromCache || cachedThreadComplete),
    () => threadUnread(thread?.messages ?? [], threadUnreadCount),
    !state.fromCache,
  );
  const wakeTarget = useMemo<WakeTarget>(() => ({ kind: "thread", threadId }), [threadId]);
  const wakeThreads = useMemo(() => (thread ? new Set([threadId]) : null), [thread, threadId]);
  const writable = writes !== undefined && !writes.actions.blocked && !data?.joined;
  const wakes = useChatWakes(
    wakeTarget,
    wakeThreads,
    visible,
    thread,
    data?.joined ? null : (writes?.writable ?? null),
  );
  return (
    <Conversation
      title={thread?.title || workspaceWords.thread}
      state={state}
      messages={messages}
      retry={retry}
      unread={unread}
      wakes={wakes.view}
      retryWakes={wakes.retry}
      wakeRetries={wakes.retries}
      {...(writable ? { onRetryWake: wakes.retryWake } : {})}
      anchor={messageId}
      {...(messageId === null ? {} : { onShown: addOnScreen })}
      {...(writes && onReply
        ? {
            local: local ?? EMPTY_MESSAGES,
            justSent: writes.justSent,
            actions: writes.actions,
            ...(writes.react ? { react: writes.react } : {}),
            onReply,
            ...(answers ? { answers } : {}),
            composer: writes.composer,
            lanesKnown: writes.lanesKnown,
          }
        : {})}
    />
  );
}

const Conversation = memo(function Conversation({
  title,
  state,
  messages,
  retry,
  feed = false,
  unread = null,
  lanes,
  wakes,
  retryWakes,
  wakeRetries,
  onRetryWake,
  anchor = null,
  onShown,
  local,
  justSent,
  actions,
  react,
  onReply,
  answers,
  composer,
  lanesKnown = false,
}: {
  title: string;
  state: ViewState<GroupStream | ChatThread | MissingChat>;
  messages: readonly Message[] | null;
  retry(): void;
  /** A posts Group's feed: newest first, from the top, each post drawn as one. */
  feed?: boolean;
  /** Where the reader's unread messages started when the conversation opened, which the New line marks. */
  unread?: Unread | null;
  lanes?: ReactNode;
  /** The wakes of the messages its read shows, as last read, or null before a read. */
  wakes: WakeView | null;
  retryWakes(): void;
  /** Its lines' Try again states, by wake ID. */
  wakeRetries: ReadonlyMap<string, WakeRetry>;
  /** Try again on a line, where writes are on and not blocked. */
  onRetryWake?: (wake: PhoneChatWake) => void;
  /** The message to open at, rather than the end. */
  anchor?: string | null;
  /** Takes the IDs of the messages on screen each time they change. */
  onShown?: (messageIds: readonly string[]) => void;
  /** Where writes are on: the messages only this phone has, after the server's. */
  local?: readonly Message[];
  justSent?: JustSent;
  actions?: LocalActions;
  react?: ReactActions;
  onReply?: (message: Message) => void;
  answers?: AnswerActions;
  /** Where writes are on: the composer, or null until the server says which lanes the chat takes. */
  composer?: ScreenWrites["composer"];
  lanesKnown?: boolean;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { data } = useAccountStores();
  const workspaceId = data?.workspaceId ?? null;
  const problemText = useProblemText();
  const kept = useKeptContentProblem(state.problem, retry);
  const [composerHeight, setComposerHeight] = useState(90);
  const list = useRef<LegendListRef>(null);
  const insets = useSafeAreaInsets();
  const { bar, reveal } = useRevealAboveComposer(list);
  const pollDrafts = useMemo(() => createPollDraftStore(), [data?.instance]);
  // Each message's mentions and files are drawn once for the candidates a read names, and the server's messages apart
  // from this phone's, so an outbox change draws only its own rows again.
  const mentions = useKept(wakes?.mentions, sameMentions);
  const linked = useMemo(() => {
    const candidates: readonly PhoneMention[] = mentions?.length ? phoneMentions(mentions) : [];
    const kept = new WeakMap<Message, Message>();
    return (entry: Message) => {
      const known = kept.get(entry);
      if (known) return known;
      const made = withLinks(entry, candidates);
      kept.set(entry, made);
      return made;
    };
  }, [mentions]);
  const drawn = useMemo(() => (messages ?? EMPTY_MESSAGES).map(linked), [messages, linked]);
  const drawnLocal = useMemo(() => local?.map(linked), [local, linked]);
  const items = useMemo(
    () =>
      feed
        ? feedItems(drawn, drawnLocal)
        : conversationItems(drawn, Date.now(), drawnLocal, unread),
    [drawn, drawnLocal, feed, unread],
  );
  // A post this phone adds goes at the feed's top, so the feed shows it there.
  const localCount = local?.length ?? 0;
  const shownLocal = useRef(localCount);
  useEffect(() => {
    if (feed && localCount > shownLocal.current)
      void list.current?.scrollToOffset({ offset: 0, animated: true });
    shownLocal.current = localCount;
  }, [feed, localCount]);
  // Where the list opens: at the anchored message when this read has it, else at the end.
  const anchorIndex =
    anchor === null
      ? -1
      : items.findIndex((item) => item.type === "message" && item.message.id === anchor);
  // Only a post shows its replies' link.
  const openReplies = useCallback(
    (entry: Message) => {
      if (entry.threadId) openThread(router, workspaceId, entry.threadId);
    },
    [router, workspaceId],
  );
  // A post opens its thread at the post.
  const openPost = useCallback(
    (entry: Message) => {
      if (entry.threadId) openThread(router, workspaceId, entry.threadId, { message: entry.id });
    },
    [router, workspaceId],
  );
  const prefetchReplies = useCallback(
    (entry: Message) => {
      if (data && entry.threadId) data.prefetch(views.thread(entry.threadId));
    },
    [data],
  );
  // While the New line hasn't been on screen, a pill over the list goes up to it.
  // Keep one stable viewability callback from mount in chats so LegendList always reports when the New line arrives.
  const { trackViewable, pill: jumpToUnread } = useJumpToUnread(items, unread, list);
  const onShownNow = useLatest(onShown);
  const onViewableItemsChanged = useMemo(
    () =>
      feed
        ? undefined
        : ({ viewableItems }: OnViewableItemsChangedInfo<ConversationItem>) => {
            onShownNow.current?.(
              viewableItems.flatMap(({ item }) =>
                item.type === "message" ? [item.message.id] : [],
              ),
            );
            trackViewable(viewableItems);
          },
    [feed, onShownNow, trackViewable],
  );
  // Only a message the content read shows takes wakes, by its ID; one only this phone has never does. Its lines stay
  // while a read fails: the failure shows once for the conversation, below, not under every message, and no line
  // offers Try again until a read works.
  const retryOn = wakes?.failed === false ? onRetryWake : undefined;
  // Wakes and their Try again states change apart from the messages: their rows draw again.
  const wakeData = useMemo(() => ({ wakes, wakeRetries, retryOn }), [wakes, wakeRetries, retryOn]);
  const renderItem = useCallback(
    ({ item }: { item: ConversationItem }) => {
      if (item.type === "day")
        return (
          <View style={styles.dayRow}>
            <Text style={[styles.day, { color: theme.muted, backgroundColor: theme.panel2 }]}>
              {item.label}
            </Text>
          </View>
        );
      if (item.type === "unread") return <NewLine />;
      const own =
        item.message.local === undefined ? wakes?.byMessage.get(item.message.id) : undefined;
      const wakesOf = own
        ? { wakes: own, wakeRetries, ...(retryOn ? { onRetryWake: retryOn } : {}) }
        : {};
      return feed && item.message.post ? (
        <PostRow
          message={item.message}
          onOpen={openPost}
          onOpenReplies={openReplies}
          onPrefetch={prefetchReplies}
          {...(actions ? { actions } : {})}
          {...(react ? { react } : {})}
          {...(onReply ? { onReply } : {})}
          {...(answers ? { answers } : {})}
          {...wakesOf}
        />
      ) : (
        <MessageRow
          message={item.message}
          continued={item.continued}
          afterExtras={item.afterExtras}
          onOpenReplies={openReplies}
          onPrefetchReplies={prefetchReplies}
          {...(justSent && !feed ? { justSent } : {})}
          {...(actions ? { actions } : {})}
          {...(react ? { react } : {})}
          {...(onReply ? { onReply } : {})}
          {...(answers ? { answers } : {})}
          {...wakesOf}
        />
      );
    },
    [
      theme,
      feed,
      wakes,
      wakeRetries,
      retryOn,
      openPost,
      openReplies,
      prefetchReplies,
      justSent,
      actions,
      react,
      onReply,
      answers,
    ],
  );
  const itemType = useCallback(
    (item: ConversationItem) =>
      feed && item.type === "message" && item.message.post ? "post" : item.type,
    [feed],
  );
  // iOS can measure the list at full window height before the navigation bar takes its space.
  // Check the end once both the rows and the shorter viewport are ready, unless the reader moved.
  const opening = useMemo(() => {
    if (Platform.OS !== "ios" || feed || anchor !== null) return {};
    let loaded = false;
    let done = false;
    const settle = () => {
      const current = list.current;
      if (!loaded || done || !current) return;
      const { scroll, scrollLength, contentLength } = current.getState();
      if (!scrollLength || scrollLength >= Dimensions.get("window").height) return;
      done = true;
      if (contentLength > scroll + scrollLength + 1) void current.scrollToEnd({ animated: false });
    };
    return {
      onLayout: settle,
      onLoad() {
        loaded = true;
        settle();
      },
      onScrollBeginDrag() {
        done = true;
      },
    };
  }, [feed, anchor]);
  // A chat opens at its end, or at the anchored message, and holds to its end. A feed opens at its top.
  const ends = feed
    ? {}
    : {
        alignItemsAtEnd: true,
        initialScrollAtEnd: anchorIndex < 0,
        ...(anchorIndex < 0 ? {} : { initialScrollIndex: anchorIndex }),
        maintainScrollAtEnd: true,
        ...opening,
      };
  const gap = useWorkspaceGap();
  const screenOptions = useMemo(
    () => ({
      title,
      headerTitle: () => (
        <Text
          style={[styles.name, { color: theme.ink }]}
          numberOfLines={1}
          accessibilityRole="header"
        >
          {title}
        </Text>
      ),
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: true,
      headerTintColor: theme.ink,
    }),
    [title, theme],
  );
  const header = <Stack.Screen options={screenOptions} />;
  const readOnlyContent = useMemo(() => ({ paddingBottom: 24 + insets.bottom }), [insets.bottom]);
  const writableContent = useMemo(
    () => ({ paddingBottom: composer ? composerHeight + 24 : 24 + insets.bottom }),
    [composer, composerHeight, insets.bottom],
  );
  // No workspace open, as when another device hid the last one: the chat says why, as Home and Chats do.
  if (gap)
    return (
      <View style={[styles.screen, { backgroundColor: theme.bg }]}>
        {header}
        <NoWorkspace />
      </View>
    );
  if (state.value?.kind === "missing")
    return (
      <View style={[styles.screen, { backgroundColor: theme.bg }]}>
        {header}
        <ScreenFailure text={workspaceWords.chatMissing} />
      </View>
    );
  const firstRead = state.problem ? (
    <ScreenFailure
      text={workspaceWords.chatFailed}
      cause={problemText(state.problem)}
      onRetry={retry}
    />
  ) : (
    <HoldRow />
  );
  if (!messages && !(composer && lanesKnown && anchor === null)) {
    return (
      <View style={[styles.screen, { backgroundColor: theme.bg }]}>
        {header}
        {firstRead}
      </View>
    );
  }
  const waiting = !messages && items.length === 0;
  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      {header}
      {lanes}
      {/* What's shown stays while a refresh that failed, or a failing feed, waits for Try again. */}
      {kept && !waiting ? (
        <View style={[styles.problem, { borderBottomColor: theme.line }]}>
          <ProblemLine text={kept.text} onRetry={kept.retry} />
        </View>
      ) : wakes?.failed ? (
        // The agents' states couldn't be read: once for the conversation, with a Try again that only reads.
        <View style={[styles.problem, { borderBottomColor: theme.line }]}>
          <ProblemLine text={chatWords.wakeReadFailed} onRetry={retryWakes} />
        </View>
      ) : null}
      <PollDrafts value={pollDrafts}>
        <ComposerBar.Provider value={bar}>
          <RevealAboveComposer.Provider value={reveal}>
            <PicturesProvider>
              <WorkLinksProvider>
                {waiting ? (
                  firstRead
                ) : items.length === 0 ? (
                  <EmptyLine text={workspaceWords.noMessages} />
                ) : (
                  <View style={styles.screen}>
                    {composer === undefined ? (
                      <LegendList
                        key={feed ? "feed" : "chat"}
                        ref={list}
                        data={items}
                        extraData={wakeData}
                        keyExtractor={keyOf}
                        getItemType={itemType}
                        estimatedItemSize={64}
                        {...ends}
                        {...(onViewableItemsChanged
                          ? { onViewableItemsChanged, viewabilityConfig: onScreenConfig }
                          : {})}
                        contentContainerStyle={readOnlyContent}
                        renderItem={renderItem}
                      />
                    ) : (
                      // Where writes are on, the list rides the keyboard with the composer, and its end clears the composer.
                      <KeyboardAwareLegendList
                        key={feed ? "feed" : "chat"}
                        ref={list}
                        data={items}
                        extraData={wakeData}
                        keyExtractor={keyOf}
                        getItemType={itemType}
                        estimatedItemSize={64}
                        onScrollBeginDrag={dismissOnDrag}
                        {...ends}
                        keyboardOffset={Math.max(0, dockOffset(insets.bottom).opened)}
                        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
                        keyboardShouldPersistTaps="handled"
                        {...(onViewableItemsChanged
                          ? { onViewableItemsChanged, viewabilityConfig: onScreenConfig }
                          : {})}
                        contentContainerStyle={writableContent}
                        renderItem={renderItem}
                      />
                    )}
                    {jumpToUnread}
                  </View>
                )}
                {feed || items.length === 0 ? null : (
                  <JumpToLatest list={list} above={composer ? composerHeight : insets.bottom} />
                )}
                {composer
                  ? composer(
                      setComposerHeight,
                      title,
                      wakes && !wakes.failed && !wakes.stale ? wakes.mentions : null,
                    )
                  : null}
              </WorkLinksProvider>
            </PicturesProvider>
          </RevealAboveComposer.Provider>
        </ComposerBar.Provider>
      </PollDrafts>
    </View>
  );
});

// A message is on screen once it covers 1% of the list. The list's default of 0% also counts a message whose edge
// meets the list's edge with nothing of it showing.
const onScreenConfig: ViewabilityConfig = { viewAreaCoveragePercentThreshold: 1 };

const kindOf = (kind: ChatGroupKind): ChatKind => (kind === "dm" ? "person" : kind);
const keyOf = (item: ConversationItem) => item.key;
const dismissOnDrag =
  Platform.OS === "android" ? () => void KeyboardController.dismiss() : undefined;

const styles = StyleSheet.create({
  screen: { flex: 1 },
  name: {
    fontSize: 17,
    fontWeight: "600",
    ...(Platform.OS === "ios" ? { maxWidth: 260 } : { flexShrink: 1 }),
  },
  problem: { paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  dayRow: { alignItems: "center", paddingTop: 12, paddingBottom: 6 },
  day: {
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 11,
    overflow: "hidden",
  },
});
