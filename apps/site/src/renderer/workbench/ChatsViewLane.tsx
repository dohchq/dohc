import { choiceReplyBody } from "@dohc/interface-words/notices";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { hasBlockingModal } from "../../../../desktop/src/renderer/modalFocus";
import {
  groupRows,
  usePendingSaved,
  usePendingSends,
} from "../../../../desktop/src/renderer/workbench/pendingSends";
import { PendingSendRows } from "../../../../desktop/src/renderer/workbench/PendingSendRows";
import type {
  ActorPresentation,
  ChatChannelRecord,
  ChatDecisionRecord,
  ChatRunRecord,
  ChatMessageRecord,
  WorkspaceHeadingRecord,
} from "../../../../desktop/src/ipc/bridgeContract";
import {
  extractChatFileReferences,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  MessageGoneLine,
  type ChatMessageListHandle,
  type ChatReactionControls,
} from "../../../../desktop/src/renderer/workbench/chatMessages";
import { RetryRow } from "../../../../desktop/src/renderer/ui/controls";
import {
  FailedRunLine,
  failedRunEnd,
  WaitingLine,
  type ChatWorking,
} from "../../../../desktop/src/renderer/workbench/ChatThreadPanel";
import { isWorkspaceGroup } from "@dohc/security-contract/chat-wire-ids";
import { ThreadedChat } from "../../../../desktop/src/renderer/workbench/ThreadedChat";
import { useMessageDelete } from "../../../../desktop/src/renderer/workbench/messageDelete";
import {
  MentionComposer,
  type AddMessageFiles,
  type FileMentionCandidate,
  type MentionComposerHandle,
} from "../../../../desktop/src/renderer/workbench/MentionComposer";
import {
  createTextDraft,
  TextDraftValue,
  useTextDraft,
  type TextDraft,
} from "../../../../desktop/src/renderer/workbench/textDraft";
import { agentMentionId, type Agent } from "../../../../desktop/src/settings/userSettings";
import {
  useAgentOffer,
  type AgentSetupSummary,
} from "../../../../desktop/src/renderer/workbench/AgentOffer";
import { AgentThreadLines } from "../../../../desktop/src/renderer/workbench/AgentThreadLines";
import { DecisionStatus } from "../../../../desktop/src/renderer/workbench/ChatPosts";
import {
  DECLINE_POLL_BODY,
  MultiPollDock,
  takeAnswers,
  useBatchPolls,
} from "../../../../desktop/src/renderer/workbench/MultiPollDock";
import { COLLECTION_CHANGE_FILE } from "../../../../desktop/src/renderer/collections/collectionChangeFlow";
import { CollectionChangeCard } from "../../../../desktop/src/renderer/workbench/CollectionChangeCard";
import {
  ComposerNotice,
  DispatchAnnouncement,
  PausedDispatchLine,
  dispatchAnnouncement,
  pausedDispatchWords,
} from "../../../../desktop/src/renderer/workbench/ChatsControls";
import {
  openPollChoices,
  pollChoicesToSend,
  type ComposerPollDraft,
} from "../../../../desktop/src/renderer/workbench/chatPoll";
import {
  agentChatIdentity,
  type SettingsAgent,
} from "../../../../desktop/src/renderer/workbench/agentChat";
import {
  focusMessage,
  TARGET_FLASH_MS,
} from "../../../../desktop/src/renderer/workbench/landOnMessage";
import { WorkStatus } from "../../../../desktop/src/renderer/workbench/WorkCard";
import { neutralPresentation } from "../../../../desktop/src/renderer/workbench/actorPresentation";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import type { ChatViewCache } from "../../../../desktop/src/renderer/workbench/chatViewCache";
import { useChatThreadView } from "../../../../desktop/src/renderer/workbench/chatThreadView";
import {
  agentModelTool,
  ModelPicker,
  usePickedModel,
} from "../../../../desktop/src/renderer/workbench/ModelPicker";

// The change to a Collection's rules a message asks a person to apply.
const changeFileOf = (message: ChatMessageRecord) =>
  message.attachments?.find(
    (attachment) =>
      attachment.pathHint !== undefined && COLLECTION_CHANGE_FILE.test(attachment.pathHint),
  )?.pathHint;

const NO_IDS: readonly string[] = [];
const NO_MESSAGES: ChatMessageRecord[] = [];
const NO_DECISIONS: ChatDecisionRecord[] = [];
const NO_RUNS: Readonly<Record<string, ChatRunRecord>> = {};

// The old chat view's conversation: a group's chat lane or an agent DM. The
// lane shows every chat-lane thread of the group, since two devices can each
// start one before they sync; a new message goes on in the oldest. The first
// message starts it. Any message can start a thread, which opens beside the
// conversation. A Room's conversation is ChatLane.
export function ChatsViewLane(props: {
  workspaceId: string;
  channel: ChatChannelRecord;
  locked: boolean;
  // Why, in place of the composer, when locked.
  lockedLine?: string;
  mentionCandidates: readonly MentionCandidate[];
  fileCandidates?: readonly FileMentionCandidate[];
  onAddFiles?: AddMessageFiles;
  loadFileHeadings?: (path: string) => Promise<readonly WorkspaceHeadingRecord[]>;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  onError: (message: string, cause?: unknown, retry?: () => void) => void;
  // What a change card's Apply or Undo did, when it finishes after the chat closed.
  onNotice?: (message: string) => void;
  onThreadRead?: () => void;
  // Opens Settings at Agents, from a failed run whose agent is gone.
  onOpenAgentSettings?: () => void;
  // Bumped by the host when a thread starts.
  revision: number;
  // What a picked agent's offer says.
  agentSetup?: AgentSetupSummary | null;
  // The agents in Settings, to name and color the one at work here.
  agents?: readonly SettingsAgent[];
  // An agent DM's agent, by the name and colors its row shows.
  agentName?: string;
  agentPresentation?: ActorPresentation;
  // Agent replies are paused on this computer, which holds each request
  // instead of the busy agent.
  dispatchPaused?: boolean;
  workspacePath?: string;
  // An agent DM's unsent message and poll, kept with the tab's other drafts.
  // The text is a store, so a keystroke renders only the composer.
  draft?: {
    text: TextDraft;
    poll: ComposerPollDraft | null;
    onPollChange: (poll: ComposerPollDraft | null) => void;
  };
  // Over the conversation: its header and any banners. A thread opened beside
  // it runs the full height next to them.
  header?: ReactNode;
  // One line over the composer when something stops the agent answering,
  // with the action that fixes it.
  notice?: ReactNode;
  selectedAgent?: Agent;
  room?: {
    focusComposer?: () => void;
    resolving?: boolean;
    onLocalPost?: () => void;
    title: string;
    canvasTitles?: ReadonlyMap<string, string>;
    picker: ReactNode;
    picture: ReactNode;
    replyDraft: (messageId: string) => TextDraft;
  };
  // A message to land on once it loads, such as the reply a notice named.
  // One the lane does not hold leaves it at its end, and says so.
  focusMessageId?: string;
  focusThreadId?: string;
  onFocusLanded?: (messageId: string) => void;
  // What each conversation last showed. This one shows its own until it reads again.
  viewCache?: ChatViewCache | null;
}) {
  const { workspaceId, onError, focusMessageId } = props;
  const channelId = props.channel.id;
  const agentDm = props.channel.kind === "agent";
  const chatAgentId = agentDm ? props.channel.agentId : undefined;
  const dispatchPaused = props.dispatchPaused === true;
  const view = useChatThreadView({
    workspaceId,
    scope: { lane: channelId, withPosts: agentDm },
    viewCache: props.viewCache,
    computerPaused: dispatchPaused,
    revision: props.revision,
    focusMessageId,
    retryWords: `dohc could not start ${props.agentName ?? "your agent"}'s run again.`,
    onError,
    onThreadRead: props.onThreadRead,
  });
  const { show, refresh, stop, resume, retryRun, readAgain, answer: sendAnswer } = view;
  const { loading, failed, gone, dispatch, firstUnreadMessageId } = view;
  const { stopping, resuming, retrying } = view.busy;
  // The conversation's threads, oldest first. A new message goes in the first.
  const laneIds = view.shown?.laneIds ?? NO_IDS;
  const threadId = laneIds[0] ?? null;
  const postThreadIds = view.shown?.postThreadIds ?? NO_IDS;
  const messages = view.shown?.messages ?? NO_MESSAGES;
  const decisions = view.shown?.decisions ?? NO_DECISIONS;
  const runs = view.shown?.runs ?? NO_RUNS;
  const ownText = useTextDraft();
  const text = props.draft?.text ?? ownText;
  const [ownPoll, setOwnPoll] = useState<ComposerPollDraft | null>(null);
  const poll = props.draft ? props.draft.poll : ownPoll;
  const setPoll = props.draft?.onPollChange ?? setOwnPoll;
  const [sending, setSending] = useState(false);
  // Every response is guarded by the mount token so a slow answer for a group
  // the user left never repaints the one they opened.
  const token = useRef(0);
  const listRef = useRef<ChatMessageListHandle | null>(null);
  const composerHandle = useRef<MentionComposerHandle>(null);
  const focusComposer = props.room?.focusComposer;
  useLayoutEffect(() => {
    if (!focusComposer) return;
    if (!hasBlockingModal()) composerHandle.current?.focus({ preventScroll: true });
    focusComposer();
  }, [focusComposer]);
  // The model control shows beside the agent picker, for an agent dohc starts.
  const targetAgentId = props.room && !agentDm ? props.selectedAgent?.id : undefined;
  const modelTool = targetAgentId ? agentModelTool(props.selectedAgent) : null;
  const [pickedModel, pickModel] = usePickedModel(
    workspaceId,
    targetAgentId,
    modelTool,
    props.room ? channelId : undefined,
  );
  const routing = useMemo(
    () => ({
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(targetAgentId && modelTool && pickedModel
        ? { agentModel: { tool: modelTool, id: pickedModel } }
        : {}),
    }),
    [targetAgentId, modelTool, pickedModel],
  );
  const answer = useCallback<typeof sendAnswer>(
    (send, words) => sendAnswer({ ...send, ...routing }, words),
    [sendAnswer, routing],
  );
  // Lands once per message asked for: scrolls to it, washes it and moves
  // focus to it.
  const [flashMessageId, setFlashMessageId] = useState<string | null>(null);
  const landed = useRef<string | null>(null);
  const onFocusLanded = useRef(props.onFocusLanded);
  onFocusLanded.current = props.onFocusLanded;
  const flashTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);
  const agentOffer = useAgentOffer({
    workspaceId,
    scope: `${workspaceId}:lane:${channelId}`,
    setup: props.agentSetup,
    dispatch: null,
    reach: props.workspacePath,
  });

  useEffect(() => {
    ownText.set("");
    setOwnPoll(null);
    setSending(false);
    return () => {
      token.current += 1;
    };
  }, [channelId, workspaceId]);

  const judged = useRef(focusMessageId);
  useEffect(() => {
    const asked = focusMessageId !== judged.current;
    judged.current = focusMessageId;
    if (asked && focusMessageId !== undefined) landed.current = null;
  }, [focusMessageId]);
  useEffect(() => {
    if (gone !== null) onFocusLanded.current?.(gone);
  }, [gone]);

  useEffect(() => {
    if (
      focusMessageId === undefined ||
      loading ||
      !messages.some((message) => message.id === focusMessageId)
    )
      return;
    const key = `${channelId}:${focusMessageId}`;
    if (landed.current === key) return;
    const frame = requestAnimationFrame(() => {
      if (landed.current === key || !listRef.current?.scrollToMessage(focusMessageId)) return;
      landed.current = key;
      setFlashMessageId(focusMessageId);
      window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashMessageId(null), TARGET_FLASH_MS);
      onFocusLanded.current?.(focusMessageId);
    });
    return () => cancelAnimationFrame(frame);
  }, [channelId, focusMessageId, loading, messages]);
  // A row the list mounts for the scroll paints a frame later.
  useEffect(() => {
    if (flashMessageId === null) return;
    const frame = requestAnimationFrame(() => focusMessage(document, flashMessageId));
    return () => cancelAnimationFrame(frame);
  }, [flashMessageId]);

  const pending = usePendingSends();
  const conversation = `group:${channelId}`;
  const onLocalPost = props.room?.onLocalPost;
  const send = useCallback(() => {
    const body = text.get().trim();
    if (body.length === 0 || props.locked) return;
    const asked = openPollChoices(poll);
    const options = asked ? pollChoicesToSend(asked) : null;
    if (asked && !options) return;
    const references = extractChatFileReferences(body);
    pending.send({
      conversation,
      ...(threadId ? { threadId } : { start: { channelId, lane: "chat" } }),
      body,
      ...(options ? { options } : {}),
      ...(references.length > 0 ? { fileReferences: references } : {}),
      ...routing,
      target: threadId
        ? { to: "chat", thread: threadId, channel: channelId }
        : { to: "chat-channel", channel: channelId },
    });
    onLocalPost?.();
    text.set("");
    setPoll(null);
    listRef.current?.scrollToEnd();
  }, [
    channelId,
    conversation,
    pending,
    poll,
    props.locked,
    setPoll,
    text,
    threadId,
    routing,
    onLocalPost,
  ]);
  usePendingSaved((saved) => {
    const rootId = saved.conversation.startsWith("reply:") ? saved.conversation.slice(6) : null;
    if (saved.conversation !== conversation && !messages.some((each) => each.id === rootId)) return;
    const message =
      saved.message && rootId ? { ...saved.message, parentMessageId: rootId } : saved.message;
    show({
      threadId: saved.threadId,
      ...(saved.thread ? { thread: saved.thread } : {}),
      ...(message ? { message } : {}),
    });
    void refresh(saved.threadId);
  });

  // A reply goes under the message the thread hangs from. A reply to an
  // earlier post goes on in that post. A reply after Answer answers its question.
  const answerInReply = useCallback(
    async (rootId: string, body: string, answers: string) => {
      const root = messages.find((message) => message.id === rootId)?.threadId;
      const target = root ?? threadId;
      if (!target || props.locked) return false;
      const references = extractChatFileReferences(body);
      return answer(
        {
          threadId: target,
          body,
          ...(root !== undefined && postThreadIds.includes(root)
            ? {}
            : { parentMessageId: rootId }),
          ...(references.length > 0 ? { fileReferences: references } : {}),
          resolves: [{ messageId: answers }],
        },
        {
          stillOpen: "Sent your reply. dohc could not mark the question answered.",
          unshown: "Sent your reply. dohc could not show it yet.",
          failed: "dohc could not send that reply.",
        },
      );
    },
    [answer, messages, postThreadIds, props.locked, threadId],
  );
  const sendReply = useCallback(
    (rootId: string, body: string, answers?: string) => {
      if (answers) return answerInReply(rootId, body, answers);
      const root = messages.find((message) => message.id === rootId)?.threadId;
      const target = root ?? threadId;
      if (!target || props.locked) return false;
      const references = extractChatFileReferences(body);
      pending.send({
        conversation: `reply:${rootId}`,
        queue: conversation,
        threadId: target,
        ...(root !== undefined && postThreadIds.includes(root) ? {} : { parentMessageId: rootId }),
        body,
        ...(references.length > 0 ? { fileReferences: references } : {}),
        ...routing,
        target: { to: "chat", thread: target, channel: channelId },
      });
      return true;
    },
    [
      routing,
      answerInReply,
      channelId,
      conversation,
      messages,
      pending,
      postThreadIds,
      props.locked,
      threadId,
    ],
  );

  const answers = useMemo(() => createTextDraft(""), [channelId, workspaceId]);
  const sendPollAnswers = useCallback(
    async (input: {
      threadId: string;
      body: string;
      parentMessageId?: string;
      resolves: readonly { messageId: string; chosenOption?: string }[];
      fileScanText?: string;
      words: { stillOpen: string; unshown: string; failed: string };
      onSaved?: () => void;
    }): Promise<boolean> => {
      if (input.resolves.length === 0 || sending || loading || props.locked) return false;
      const references = input.fileScanText ? extractChatFileReferences(input.fileScanText) : [];
      const current = token.current;
      const sent = takeAnswers(
        answers,
        input.resolves.map(({ messageId }) => messageId),
      );
      setSending(true);
      try {
        const saved = await answer(
          {
            threadId: input.threadId,
            body: input.body,
            ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
            ...(references.length > 0 ? { fileReferences: references } : {}),
            resolves: [...input.resolves],
          },
          input.words,
        );
        if (saved) sent();
        if (saved && current === token.current) {
          input.onSaved?.();
          listRef.current?.scrollToEnd();
        }
        return saved;
      } finally {
        if (current === token.current) setSending(false);
      }
    },
    [answer, answers, loading, props.locked, sending],
  );

  const answerSinglePoll = useCallback(
    (
      decision: ChatDecisionRecord,
      body: string,
      options: { chosenOption?: string; fileScanText?: string; label: string },
    ) => {
      const asked = messages.find((message) => message.id === decision.messageId);
      const post = asked !== undefined && postThreadIds.includes(asked.threadId);
      const place = asked && answerPlace(asked, () => undefined, { post, beside: true });
      const target = place?.threadId ?? threadId;
      if (!target) return Promise.resolve(false);
      const parentMessageId = place?.parentMessageId;
      return sendPollAnswers({
        threadId: target,
        body,
        ...(parentMessageId ? { parentMessageId } : {}),
        fileScanText: options.fileScanText,
        resolves: [
          {
            messageId: decision.messageId,
            ...(options.chosenOption !== undefined ? { chosenOption: options.chosenOption } : {}),
          },
        ],
        words: {
          stillOpen: `Sent your ${options.label}. dohc could not mark the question answered.`,
          unshown: `Sent your ${options.label}. dohc could not show it yet.`,
          failed: `dohc could not send that ${options.label}.`,
        },
      });
    },
    [messages, postThreadIds, sendPollAnswers, threadId],
  );

  const chooseOption = useCallback(
    (decision: ChatDecisionRecord, option: string, note?: string) =>
      answerSinglePoll(decision, choiceReplyBody(option, note), {
        chosenOption: option,
        fileScanText: note?.trim(),
        label: "choice",
      }),
    [answerSinglePoll],
  );

  const answerPollFreeForm = useCallback(
    (decision: ChatDecisionRecord, body: string) =>
      answerSinglePoll(decision, body, { fileScanText: body, label: "answer" }),
    [answerSinglePoll],
  );

  const declinePoll = useCallback(
    (decision: ChatDecisionRecord) =>
      answerSinglePoll(decision, DECLINE_POLL_BODY, { label: "reply" }),
    [answerSinglePoll],
  );

  // Applying or undoing a change answers in the change's own place, as the person who clicked.
  // Apply answers the message's question, attaching the change a review applied instead. Undo attaches the change file again.
  const replyToChange = useCallback(
    async (
      asked: ChatMessageRecord,
      path: string,
      input: { body: string; resolves: boolean; attach?: string },
    ) => {
      const post = postThreadIds.includes(asked.threadId);
      const { threadId: target, parentMessageId } = answerPlace(asked, () => undefined, {
        post,
        beside: true,
      });
      // Only a send that saved nothing throws, so the card's Try again never
      // posts the reply twice.
      await answer(
        {
          threadId: target,
          body: input.body,
          ...(parentMessageId ? { parentMessageId } : {}),
          ...(input.resolves ? { resolves: [{ messageId: asked.id }] } : {}),
          ...(input.attach || !input.resolves
            ? { fileReferences: [{ path: input.attach ?? path }] }
            : {}),
        },
        {
          stillOpen: "dohc could not mark this message answered.",
          unshown: "Sent your reply. dohc could not show it yet.",
        },
      );
    },
    [answer, postThreadIds],
  );

  const liveRunId = dispatch?.liveRunId ?? null;
  const resumeDispatch = useCallback(
    (targetThreadId?: string) => {
      if (!props.locked) void resume(targetThreadId);
    },
    [props.locked, resume],
  );
  const computerPausedStrip =
    dispatchPaused &&
    dispatch !== null &&
    (dispatch.pendingCount > 0 || dispatch.postPending === true) &&
    liveRunId === null;
  const pausedLaneIds = [
    ...(dispatch?.paused && threadId ? [threadId] : []),
    ...laneIds.filter((id) => dispatch?.pausedOtherThreadIds?.includes(id)),
  ];
  const pausedLaneThreadId =
    (props.focusThreadId && pausedLaneIds.includes(props.focusThreadId)
      ? props.focusThreadId
      : pausedLaneIds[0]) ?? null;
  const pausedPostThreadIds = useMemo(
    () =>
      new Set((dispatch?.pausedOtherThreadIds ?? []).filter((id) => postThreadIds.includes(id))),
    [dispatch?.pausedOtherThreadIds, postThreadIds],
  );
  const stopRun = useCallback(async () => {
    // Stop leaves with the strip, so the reader goes on in the composer.
    if (await stop()) composerHandle.current?.focus();
  }, [stop]);
  const failedRun = dispatch?.failedRun ?? null;

  // The agent at work on this computer. Its answer lands in the thread it was
  // asked in, or at the end of the conversation. Anyone who can post here can
  // stop it.
  const liveAgentId = dispatch?.liveAgent?.agentId;
  const liveAgentName = dispatch?.liveAgent?.name;
  const liveStartedAtMs = dispatch?.liveStartedAtMs;
  const working = useMemo<ChatWorking | null>(() => {
    if (liveRunId === null) return null;
    const identity =
      liveAgentId !== undefined && liveAgentName !== undefined && liveAgentId !== chatAgentId
        ? agentChatIdentity({ agentId: liveAgentId, name: liveAgentName }, props.agents ?? [])
        : {
            label: props.agentName ?? "Your agent",
            presentation: props.agentPresentation ?? neutralPresentation,
          };
    return {
      agentName: identity.label,
      presentation: identity.presentation,
      stopping,
      ...(liveStartedAtMs === undefined ? {} : { startedAtMs: liveStartedAtMs }),
      ...(props.locked ? {} : { onStop: () => void stopRun() }),
    };
  }, [
    chatAgentId,
    liveAgentId,
    liveAgentName,
    liveRunId,
    liveStartedAtMs,
    props.agentName,
    props.agentPresentation,
    props.agents,
    props.locked,
    stopping,
    stopRun,
  ]);
  // The messages that wait for the agent to end its run, which none do while
  // a pause holds them. Another agent asked here takes the default agent color.
  const waiting = dispatchPaused ? undefined : dispatch?.waiting;
  const busyCanvas = waiting?.roomFolder
    ? props.room?.canvasTitles?.get(waiting.roomFolder)
    : undefined;
  const waitingIds = useMemo(() => new Set(waiting?.triggerMessageIds), [waiting]);
  const waitingPresentation =
    (waiting && waiting.agentId === chatAgentId ? props.agentPresentation : undefined) ??
    neutralPresentation;
  // Reactions live with each message's own thread: the conversation's, or an
  // earlier post's.
  const reactionThreads = useMemo(() => [...laneIds, ...postThreadIds], [laneIds, postThreadIds]);
  const { viewerAuthorId } = view.reactions;
  // Only a Group's messages can be deleted: not General's, an agent's or a DM's.
  const messageDelete = useMessageDelete({
    workspaceId,
    viewerAuthorId,
    enabled: isWorkspaceGroup(props.channel.wireId ?? null, props.channel.kind),
  });
  const reactionControls: ChatReactionControls | undefined =
    reactionThreads.length > 0
      ? {
          reactions: view.reactions.reactions,
          viewerAuthorId,
          readOnly: props.locked,
          onToggle: view.reactions.toggle,
        }
      : undefined;

  const decisionsByMessage = useMemo(
    () => new Map(decisions.map((decision) => [decision.messageId, decision])),
    [decisions],
  );
  const isExcludedFromBatch = useCallback(
    (message: ChatMessageRecord) =>
      changeFileOf(message) !== undefined || postThreadIds.includes(message.threadId),
    [postThreadIds],
  );
  const batch = useBatchPolls({
    resetKey: `${workspaceId}:${channelId}`,
    answers,
    locked: props.locked,
    messages: messageDelete.shown(messages),
    decisionsByMessage,
    isExcluded: isExcludedFromBatch,
  });
  const {
    polls: batchPolls,
    format: formatBatch,
    clear: clearBatch,
    selectSingleOption,
    selectSingleOther,
  } = batch;

  const submitBatchPolls = useCallback(() => {
    const first = batchPolls[0];
    if (!first) return;
    const formatted = formatBatch();
    if (!formatted) return;
    void sendPollAnswers({
      threadId: first.message.threadId,
      body: formatted.body,
      resolves: formatted.resolves,
      fileScanText: formatted.userNotesText,
      words: {
        stillOpen: "Sent your answers. dohc could not mark a question answered.",
        unshown: "Sent your answers. dohc could not show them yet.",
        failed: "dohc could not send your answers.",
      },
      onSaved: clearBatch,
    });
  }, [batchPolls, clearBatch, formatBatch, sendPollAnswers]);

  const declineBatchPolls = useCallback(() => {
    const first = batchPolls[0];
    if (!first) return;
    const resolves = batchPolls.map((poll) => ({ messageId: poll.message.id }));
    void sendPollAnswers({
      threadId: first.message.threadId,
      body: DECLINE_POLL_BODY,
      resolves,
      words: {
        stillOpen: "Sent your reply. dohc could not mark a question answered.",
        unshown: "Sent your reply. dohc could not show it yet.",
        failed: "dohc could not send that reply.",
      },
      onSaved: clearBatch,
    });
  }, [batchPolls, clearBatch, sendPollAnswers]);

  const failedEnd = useMemo(
    () => (failedRun ? failedRunEnd(failedRun, runs, messages) : null),
    [failedRun, messages, runs],
  );
  // Under a message: its question, and why the agent didn't answer it. A
  // choice answers at once. Answer starts a reply in the question's thread.
  // Where a change card's reply posts, as a reply that fails to post names it.
  const replyPlace = props.room
    ? props.room.title
    : agentDm
      ? `your chat with ${props.agentName ?? "your agent"}`
      : `#${props.channel.name}`;
  // A failed run's ask-again readies this composer; it never sends.
  const askAgain = useCallback((agentId: string, mention: boolean) => {
    if (mention) composerHandle.current?.mention(agentMentionId(agentId));
    else composerHandle.current?.focus();
  }, []);
  const renderFooter = useCallback(
    (
      message: ChatMessageRecord,
      answer: () => void,
      place: "stream" | "thread",
      revealStream?: () => void,
    ) => {
      const decision = decisionsByMessage.get(message.id);
      const asked = decision ? changeFileOf(message) : undefined;
      const appliedBy =
        decision?.state === "resolved"
          ? messages.find((reply) => reply.id === decision.resolvedByMessageId)
          : undefined;
      // The change a review applied, when it wasn't the one asked.
      const changeFile =
        asked === undefined ? undefined : ((appliedBy && changeFileOf(appliedBy)) ?? asked);
      const undoneBy =
        changeFile === undefined
          ? undefined
          : messages
              .filter(
                (reply) =>
                  reply.id !== appliedBy?.id &&
                  reply.createdAtMs > message.createdAtMs &&
                  reply.authorKind === "human" &&
                  changeFileOf(reply) === changeFile,
              )
              .at(-1);
      const inBatch = batch.pollIds.has(message.id);
      const stagedDraft = batch.drafts.get(message.id);
      const selectedOption = stagedDraft?.mode === "option" ? stagedDraft.option : undefined;
      const declined =
        decision?.state === "resolved" &&
        (decision.options?.length ?? 0) > 0 &&
        !decision.chosenOption &&
        appliedBy?.body.trim() === DECLINE_POLL_BODY;
      const resolve = props.locked
        ? undefined
        : !decision?.options?.length
          ? answer
          : !inBatch || sending
            ? undefined
            : (option?: string) => {
                if (!option) return;
                batch.pickOption(message.id, option);
                revealStream?.();
              };
      const singlePollActions =
        !props.locked &&
        !inBatch &&
        decision?.state === "open" &&
        (decision.options?.length ?? 0) > 0
          ? {
              onSelectOption: (option: string | undefined) =>
                selectSingleOption(message.id, option),
              otherDraft: stagedDraft?.mode === "other" ? stagedDraft.text : "",
              otherSelection: {
                selected: stagedDraft?.mode === "other",
                toggle: () => selectSingleOther(message.id),
              },
              onOtherDraftChange: (text: string) => batch.changeText(message.id, text),
              note: {
                text: stagedDraft?.mode === "option" ? stagedDraft.text : "",
                onChange: (text: string) => batch.changeText(message.id, text),
              },
              onAnswerOption: (option: string, note?: string) =>
                chooseOption(decision, option, note),
              onFreeForm: (body: string) => answerPollFreeForm(decision, body),
              onDecline: () => declinePoll(decision),
            }
          : {};
      return (
        <>
          {changeFile !== undefined ? (
            <CollectionChangeCard
              key={`${workspaceId}:${message.id}:${asked}`}
              workspaceId={workspaceId}
              message={message}
              path={changeFile}
              appliedBy={appliedBy}
              undoneBy={undoneBy}
              locked={props.locked}
              onOpenPath={props.onOpenPath}
              onReply={(input) => replyToChange(message, changeFile, input)}
              onError={onError}
              onNotice={props.onNotice}
              chatName={replyPlace}
              testIdPrefix="chats-lane"
            />
          ) : decision ? (
            <DecisionStatus
              decision={decision}
              selectedOption={selectedOption}
              declined={declined}
              sending={sending}
              testIdPrefix="chats-lane"
              {...(resolve ? { onResolve: resolve } : {})}
              {...singlePollActions}
            />
          ) : null}
          {message.work ? <WorkStatus testIdPrefix="chats-lane" work={message.work} /> : null}
          {failedRun && message.id === failedEnd ? (
            <FailedRunLine
              testIdPrefix="chats-lane"
              failed={failedRun}
              busy={retrying}
              className="mt-1"
              {...(failedRun.retryable && !props.locked ? { onRetry: () => void retryRun() } : {})}
              {...(props.onOpenAgentSettings
                ? { onOpenAgentSettings: props.onOpenAgentSettings }
                : {})}
              {...(chatAgentId ? { chatAgentId } : {})}
              {...(!props.locked && !sending && place === "stream" ? { onAskAgain: askAgain } : {})}
            />
          ) : null}
          {waiting && waitingIds.has(message.id) ? (
            <WaitingLine
              testIdPrefix="chats-lane"
              agentName={waiting.name}
              canvas={busyCanvas}
              presentation={waitingPresentation}
              className="mt-1"
            />
          ) : null}
          {pausedPostThreadIds.has(message.threadId) && message.parentMessageId === undefined ? (
            <PausedDispatchLine
              inline
              testIdPrefix="chats-lane"
              locked={props.locked}
              resuming={resuming}
              onResume={() => resumeDispatch(message.threadId)}
            />
          ) : null}
        </>
      );
    },
    [
      decisionsByMessage,
      messages,
      workspaceId,
      props.locked,
      props.onOpenPath,
      props.onOpenAgentSettings,
      chatAgentId,
      onError,
      props.onNotice,
      replyPlace,
      replyToChange,
      sending,
      batch.pollIds,
      batch.drafts,
      batch.pickOption,
      batch.changeText,
      selectSingleOption,
      selectSingleOther,
      chooseOption,
      answerPollFreeForm,
      declinePoll,
      failedRun,
      failedEnd,
      retrying,
      retryRun,
      askAgain,
      waiting,
      busyCanvas,
      waitingIds,
      waitingPresentation,
      pausedPostThreadIds,
      resuming,
      resumeDispatch,
    ],
  );
  const place =
    props.room?.title ?? (agentDm ? (props.agentName ?? "Your agent") : `# ${props.channel.name}`);
  const modelPicker =
    modelTool && props.selectedAgent ? (
      <ModelPicker
        agent={props.selectedAgent}
        tool={modelTool}
        model={pickedModel}
        onPick={pickModel}
      />
    ) : null;
  const roomPicker = props.room && (
    <>
      {props.room.picker}
      {modelPicker}
    </>
  );

  return (
    <>
      <ThreadedChat
        key={`${workspaceId}:${channelId}`}
        deleteAction={messageDelete.action}
        replyDraftStore={props.room?.replyDraft}
        testIdPrefix="chats-lane"
        chatIds={reactionThreads}
        messages={messageDelete.shown(messages)}
        runs={runs}
        loading={loading}
        emptyPicture={props.room?.picture}
        emptyLabel={
          props.room
            ? props.selectedAgent
              ? `Ask ${props.selectedAgent.name} to work on ${place}`
              : props.room.resolving
                ? "Checking your agent…"
                : props.notice
                  ? "Send a message to the Room"
                  : "Send a message or choose an agent"
            : agentDm
              ? "No messages yet."
              : `No messages in #${props.channel.name} yet.`
        }
        failed={
          failed ? (
            <RetryRow testId="chats-lane-retry" onRetry={readAgain}>
              dohc could not load this chat.
            </RetryRow>
          ) : undefined
        }
        place={place}
        header={
          <>
            {props.header}
            {!computerPausedStrip && pausedLaneThreadId !== null ? (
              <PausedDispatchLine
                testIdPrefix="chats-lane"
                locked={props.locked}
                resuming={resuming}
                onResume={() => resumeDispatch(pausedLaneThreadId)}
              />
            ) : null}
          </>
        }
        banner={
          computerPausedStrip ? (
            <PausedDispatchLine
              testIdPrefix="chats-lane"
              computer
              locked={props.locked}
              resuming={resuming}
              onResume={() => resumeDispatch()}
            />
          ) : null
        }
        belowList={
          <>
            {gone ? <MessageGoneLine testId="chats-lane-gone" className="mx-5 mt-2" /> : null}
            <AgentThreadLines
              workspaceId={workspaceId}
              chatThreadIds={reactionThreads}
              className="mx-5 mb-1 mt-2"
            />
          </>
        }
        notice={props.notice}
        centerNoticeWhenEmpty={!!props.room}
        composer={(inset) =>
          props.locked ? (
            <ComposerNotice testId="chats-lane-readonly" className="px-5 pb-4 pt-1">
              {props.lockedLine ?? "This Group is read-only for you."}
            </ComposerNotice>
          ) : (
            <>
              {batch.active && batch.polls.length > 0 ? (
                <MultiPollDock
                  testIdPrefix="chats-lane"
                  inset={inset}
                  polls={batch.polls}
                  drafts={batch.drafts}
                  activeMessageId={batch.activeId}
                  collapsed={batch.collapsed}
                  sending={sending}
                  onSelectPage={batch.setActiveId}
                  onCollapsedChange={batch.setCollapsed}
                  onPickOption={batch.pickOption}
                  onSelectOther={batch.selectOther}
                  onTextChange={batch.changeText}
                  onSubmit={submitBatchPolls}
                  onDecline={declineBatchPolls}
                />
              ) : null}
              <PendingSendRows
                show={groupRows(conversation, channelId)}
                testIdPrefix="chats-lane"
                className="mx-5 mb-2"
              />
              <TextDraftValue draft={text}>
                {(value) => (
                  <MentionComposer
                    pinned
                    backgroundDraft={props.room ? text : undefined}
                    agentPicker={roomPicker}
                    testIdPrefix="chats-lane"
                    composerId="chats-lane-composer"
                    value={value}
                    sending={false}
                    placeholder={
                      props.room
                        ? props.selectedAgent
                          ? `Message ${props.selectedAgent.name}…`
                          : "Message the room…"
                        : agentDm
                          ? `Message ${props.agentName ?? "your agent"}`
                          : `Message #${props.channel.name}`
                    }
                    sendDisabled={Boolean(
                      props.room && (loading || failed || props.room.resolving),
                    )}
                    sendLabel="Send message"
                    candidates={props.mentionCandidates}
                    fileCandidates={props.fileCandidates}
                    loadFileHeadings={props.loadFileHeadings}
                    onAddFiles={props.onAddFiles}
                    onChange={text.set}
                    poll={poll}
                    onPollChange={setPoll}
                    onSend={send}
                    onRosterPick={agentOffer.onRosterPick}
                    rosterScope={agentOffer.scope}
                    agentOffer={agentOffer.offer}
                    inset={inset}
                    handle={composerHandle}
                  />
                )}
              </TextDraftValue>
            </>
          )
        }
        replyNotice={
          props.locked ? (
            <ComposerNotice testId="chats-lane-thread-readonly" className="px-4 pb-4 pt-1">
              {props.lockedLine ?? "This Group is read-only for you."}
            </ComposerNotice>
          ) : undefined
        }
        onSendReply={sendReply}
        mentionCandidates={props.mentionCandidates}
        fileCandidates={props.fileCandidates}
        loadFileHeadings={props.loadFileHeadings}
        onAddFiles={props.onAddFiles}
        onOpenPath={props.onOpenPath}
        reactionControls={reactionControls}
        renderMessageFooter={renderFooter}
        working={working}
        workingMessageId={dispatch?.liveTriggerMessageId ?? null}
        listRef={listRef}
        firstUnreadMessageId={firstUnreadMessageId}
        flashMessageId={flashMessageId}
      />
      <DispatchAnnouncement
        testId="chats-lane-dispatch-announcement"
        text={
          computerPausedStrip || pausedLaneThreadId !== null
            ? pausedDispatchWords(computerPausedStrip)
            : dispatch && liveRunId !== null
              ? dispatchAnnouncement(true, dispatch.pendingCount)
              : pausedPostThreadIds.size > 0
                ? pausedDispatchWords(false)
                : ""
        }
      />
      {messageDelete.dialog}
    </>
  );
}
