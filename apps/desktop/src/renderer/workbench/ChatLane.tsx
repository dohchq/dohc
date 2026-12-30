import type { MenuItem } from "../ui/Menu";
import { TriangleAlert } from "lucide-react";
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
import { hasBlockingModal } from "../modalFocus";
import { bridge } from "../bridge";
import { groupRows, usePendingSaved, usePendingSends } from "./pendingSends";
import { PendingSendRows } from "./PendingSendRows";
import type {
  ChatChannelRecord,
  ChatDecisionRecord,
  ChatRunRecord,
  ChatMessageRecord,
} from "../../ipc/bridgeContract";
import {
  extractChatFileReferences,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import { MessageGoneLine, type ChatReactionControls } from "./chatMessages";
import { useSeenWidget } from "../canvas/seen";
import { decisionOn, decisionImages, type DecisionCard } from "@dohc/workspace-contracts/canvas";
import { CompareOnCanvas, QuestionAttachments } from "../canvas/needsYou/QuestionAttachments";
import { GhostButton, RetryRow } from "../ui/controls";
import { FailedRunLine, failedRunEnd, WaitingLine, type ChatWorking } from "./ChatThreadPanel";
import { isWorkspaceGroup } from "@dohc/security-contract/chat-wire-ids";
import { ThreadedChat, type ThreadedChatHandle } from "./ThreadedChat";
import { RunFiles, useRunFiles } from "./RunFiles";
import { useMessageDelete } from "./messageDelete";
import {
  MentionComposer,
  type AddMessageFiles,
  type FileMentionCandidate,
  type MentionComposerHandle,
} from "./MentionComposer";
import { TextDraftValue, type TextDraft } from "./textDraft";
import { agentMentionId, type Agent } from "../../settings/userSettings";
import { useAgentOffer } from "./AgentOffer";
import { AgentThreadLines } from "./AgentThreadLines";
import { changeFileOf, DecisionStatus } from "./ChatPosts";
import {
  beginPollSend,
  DECLINE_POLL_BODY,
  MultiPollDock,
  takeAnswers,
  useBatchPolls,
  writtenPollAnswers,
} from "./MultiPollDock";
import { CollectionChangeCard } from "./CollectionChangeCard";
import {
  DispatchAnnouncement,
  PausedDispatchLine,
  dispatchAnnouncement,
  pausedDispatchWords,
} from "./ChatsControls";
import { openPollChoices, pollChoicesToSend, type ComposerPollDraft } from "./chatPoll";
import { agentChatIdentity, type SettingsAgent } from "./agentChat";
import { focusMessage, TARGET_FLASH_MS } from "./landOnMessage";
import { WorkStatus } from "./WorkCard";
import { neutralPresentation } from "./actorPresentation";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import { type ChatThreadReads, type TrackAnswer, useChatThreadView } from "./chatThreadView";
import { agentModelTool, ModelPicker, usePickedModel } from "./ModelPicker";

const NO_IDS: readonly string[] = [];
const NO_MESSAGES: ChatMessageRecord[] = [];
const NO_DECISIONS: ChatDecisionRecord[] = [];
const SETTLE_MS = 250;
const NO_RUNS: Readonly<Record<string, ChatRunRecord>> = {};

// A Room's conversation. The lane shows every chat-lane thread of the Room's
// channel, since two devices can each start one before they sync; a new
// message goes on in the oldest. The first message starts it. Any message can
// start a thread, which opens beside the conversation.
export function ChatLane(props: {
  /** Only a private Room can preview local question files and recover local runs. */
  privateRoom?: boolean;
  canCompare?: (message: ChatMessageRecord) => boolean;
  comparisons?: readonly DecisionCard[];
  compare?: (decision: DecisionCard["decision"], inRoom?: boolean) => void;
  workspaceId: string;
  channel: ChatChannelRecord;
  // The host's last reads, so an unchanged Room opened again reads nothing more.
  reads?: ChatThreadReads;
  mentionCandidates: readonly MentionCandidate[];
  fileCandidates?: readonly FileMentionCandidate[];
  onAddFiles?: AddMessageFiles;
  onOpenPath?: (path: string, headingAnchor?: string, expectedObjectId?: string) => void;
  onError: (message: string, cause?: unknown, retry?: () => void) => void;
  // What a change card's Apply or Undo did, when it finishes after the chat closed.
  onNotice?: (message: string) => void;
  // Opens Settings at Agents, from a failed run whose agent is gone.
  onOpenAgentSettings?: () => void;
  asking?: boolean;
  onAskAgent?: (message: ChatMessageRecord, revealRoom: () => void) => void;
  canAskAgent?: (message: ChatMessageRecord) => boolean;
  // Undo run in an ended run's details, where this home can undo it.
  onUndoRun?: (run: ChatRunRecord, message: ChatMessageRecord) => void;
  // Bumped by the host when a thread starts.
  revision: number;
  // The agents in Settings, to name and color the one at work here.
  agents?: readonly SettingsAgent[];
  // Agent replies are paused on this computer, which holds each request
  // instead of the busy agent.
  dispatchPaused?: boolean;
  // The unsent message, poll and answers to polls, kept by the Room. The text
  // is a store, so a keystroke renders only the composer.
  draft: {
    text: TextDraft;
    answers: TextDraft;
    poll: ComposerPollDraft | null;
    onPollChange: (poll: ComposerPollDraft | null) => void;
  };
  // One line over the composer when something stops the agent answering,
  // with the action that fixes it.
  notice?: ReactNode;
  // Shown in place of every composer when the reader can read but not post.
  // Polls, questions, Collection changes and reactions then only show.
  readOnly?: ReactNode;
  // More under a message, after its question and its agent's lines.
  messageFooter?: (message: ChatMessageRecord) => ReactNode;
  selectedAgent?: Agent;
  room: {
    focusComposer?: () => void;
    agentActions?: MenuItem[];
    onLocalPost?: () => void;
    title: string;
    canvasTitles?: ReadonlyMap<string, string>;
    picker: ReactNode;
    picture: ReactNode;
    emptyLabel?: string;
    replyDraft: (messageId: string) => TextDraft;
  };
  onAnswering?: TrackAnswer;
  // A message to land on once it loads, such as the reply a notice named.
  // One the lane does not hold leaves it at its end, and says so.
  focusMessageId?: string;
  focusThreadId?: string;
  onFocusLanded?: (messageId: string) => void;
}) {
  const { workspaceId, onError, focusMessageId } = props;
  const { room } = props;
  const { text, answers, poll, onPollChange: setPoll } = props.draft;
  const channelId = props.channel.id;
  const dispatchPaused = props.dispatchPaused === true;
  // The message settling into place: one this person sent, or the last of an agent's run.
  const [settledMessageId, setSettledMessageId] = useState<string | null>(null);
  // While the window is away, the motion would wait for it and play late.
  const settle = (messageId: string) => {
    if (!document.hidden) setSettledMessageId(messageId);
  };
  const view = useChatThreadView({
    workspaceId,
    scope: { lane: channelId, withPosts: false },
    reads: props.reads,
    computerPaused: dispatchPaused,
    revision: props.revision,
    focusMessageId,
    retryWords: "dohc could not start your agent's run again.",
    onError,
    onAnswered: settle,
    onAnswering: (send, history) => {
      const finish = props.onAnswering?.(send, history);
      if (finish === null) return null;
      if (!send.messageId || !send.resolves) return finish ?? (() => {});
      beginPollSend(answers, send.resolves, send.messageId, send.parentMessageId);
      const sent = takeAnswers(
        answers,
        send.resolves.map(({ messageId }) => messageId),
      );
      return (result) => {
        finish?.(result);
        // On partial success the Room clears each draft as its decision lands.
        if (result && !("failure" in result) && !result.resolveFailures?.length) sent();
      };
    },
  });
  const { show, refresh, stop, resume, retryRun, readAgain, answer } = view;
  const { loading, failed, gone, dispatch, firstUnreadMessageId } = view;
  const { stopping, resuming, retrying } = view.busy;
  // The conversation's threads, oldest first. A new message goes in the first.
  const laneIds = view.shown?.laneIds ?? NO_IDS;
  const threadId = laneIds[0] ?? null;
  const postThreadIds = view.shown?.postThreadIds ?? NO_IDS;
  const messages = view.shown?.messages ?? NO_MESSAGES;
  const decisions = view.shown?.decisions ?? NO_DECISIONS;
  const runs = view.shown?.runs ?? NO_RUNS;
  const [sending, setSending] = useState(false);
  // Every response is guarded by the mount token so a slow answer for a group
  // the user left never repaints the one they opened.
  const token = useRef(0);
  // Only a run seen at work here settles, so opening a Room never replays one.
  const seenRuns = useRef(new Set<string>());
  const listRef = useRef<ThreadedChatHandle | null>(null);
  const savedPost = useRef<string | null>(null);
  const failureLine = useRef<HTMLElement | null>(null);
  const composerHandle = useRef<MentionComposerHandle>(null);
  const focusComposer = room.focusComposer;
  useLayoutEffect(() => {
    if (!focusComposer) return;
    if (!hasBlockingModal()) composerHandle.current?.focusEnd({ preventScroll: true });
    focusComposer();
  }, [focusComposer]);
  // The model control shows beside the agent picker, for an agent dohc starts.
  const targetAgentId = props.selectedAgent?.id;
  const modelTool = targetAgentId ? agentModelTool(props.selectedAgent) : null;
  const [pickedModel, pickModel] = usePickedModel(workspaceId, targetAgentId, modelTool, channelId);
  // Only the main composer targets an agent. Replies and poll answers keep their recipients.
  const routing = useMemo(
    () => ({
      ...(targetAgentId ? { targetAgentId } : {}),
      ...(targetAgentId && modelTool && pickedModel
        ? { agentModel: { tool: modelTool, id: pickedModel } }
        : {}),
    }),
    [targetAgentId, modelTool, pickedModel],
  );
  // Two polls can point to the same answer. Focus it on every jump, even
  // when the previous flash is still visible.
  const [flash, setFlash] = useState<{ messageId: string; from?: Element | null } | null>(null);
  const jumpToMessage = useCallback((messageId: string, from?: Element | null) => {
    if (!listRef.current?.scrollToMessage(messageId)) return false;
    setFlash({ messageId, from });
    return true;
  }, []);
  const landed = useRef<string | null>(null);
  const onFocusLanded = useRef(props.onFocusLanded);
  onFocusLanded.current = props.onFocusLanded;
  const agentOffer = useAgentOffer({
    workspaceId,
    scope: `${workspaceId}:lane:${channelId}`,
    setup: null,
    dispatch: null,
    reach: undefined,
  });

  useEffect(() => {
    setSending(false);
    return () => {
      token.current += 1;
      seenRuns.current.clear();
      savedPost.current = null;
    };
  }, [channelId, workspaceId]);

  const origin = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (focusMessageId) origin.current = document.activeElement;
  }, [focusMessageId, channelId]);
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
      if (landed.current === key || !jumpToMessage(focusMessageId, origin.current)) return;
      landed.current = key;
      onFocusLanded.current?.(focusMessageId);
    });
    return () => cancelAnimationFrame(frame);
  }, [channelId, focusMessageId, jumpToMessage, loading, messages]);
  // A row the list mounts for the scroll paints a frame later.
  useEffect(() => {
    if (!flash) return;
    const frame = requestAnimationFrame(() => {
      // Loading a Room can take longer than moving on to another widget.
      if (
        flash.from === undefined ||
        document.activeElement === flash.from ||
        document.activeElement === document.body
      ) {
        // Centering a long reply can leave its recovery controls below the list.
        const line = failureLine.current;
        if (
          line?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId === flash.messageId
        ) {
          focusMessage(line.closest("[data-chat-virtualized]") ?? document, flash.messageId);
          const nearest = { block: "nearest", container: "nearest" } as const;
          line.scrollIntoView?.(nearest);
        } else focusMessage(document, flash.messageId);
      }
    });
    const timer = window.setTimeout(() => setFlash(null), TARGET_FLASH_MS);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [flash]);

  useEffect(() => {
    if (settledMessageId === null) return;
    const timer = window.setTimeout(() => setSettledMessageId(null), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settledMessageId]);
  const liveRunId = dispatch?.liveRunId ?? null;
  useEffect(() => {
    if (liveRunId !== null) seenRuns.current.add(liveRunId);
    if (seenRuns.current.size === 0) return;
    let last: string | undefined;
    for (const message of messages.toReversed()) {
      const run = runs[message.id];
      if (run?.endedAtMs === undefined || !seenRuns.current.delete(run.runId)) continue;
      if (run.exitCode === 0) last ??= message.id;
    }
    if (last !== undefined) settle(last);
  }, [liveRunId, messages, runs]);

  const pending = usePendingSends();
  const widget = useSeenWidget();
  const conversation = `group:${channelId}`;
  const onLocalPost = room.onLocalPost;
  // A pending send sits above the composer, outside the list. Scrolling
  // before its saved row mounts can leave a whole day divider and message
  // below the viewport. Follow the send that just saved, even when
  // another is queued, unless the reader has scrolled into history.
  useLayoutEffect(() => {
    if (!savedPost.current || !messages.some((message) => message.id === savedPost.current)) return;
    savedPost.current = null;
    listRef.current?.scrollToEnd("follow");
  }, [messages]);
  const send = useCallback(() => {
    if (props.privateRoom && pending.sessionState !== "ready") return;
    const body = text.get().trim();
    if (body.length === 0) return;
    const asked = openPollChoices(poll);
    const options = asked ? pollChoicesToSend(asked) : null;
    if (asked && !options) return;
    const references = extractChatFileReferences(body);
    const id = pending.send({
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
    widget?.mine(id);
    onLocalPost?.();
    text.set("");
    setPoll(null);
    listRef.current?.scrollToEnd("resume");
  }, [
    channelId,
    conversation,
    pending,
    props.privateRoom,
    poll,
    setPoll,
    text,
    threadId,
    routing,
    onLocalPost,
    widget,
  ]);
  usePendingSaved((saved) => {
    const rootId = saved.conversation.startsWith("reply:") ? saved.conversation.slice(6) : null;
    if (saved.conversation !== conversation && !messages.some((each) => each.id === rootId)) return;
    if (saved.conversation === conversation) savedPost.current = saved.id;
    const message =
      saved.message && rootId ? { ...saved.message, parentMessageId: rootId } : saved.message;
    show({
      threadId: saved.threadId,
      ...(saved.thread ? { thread: saved.thread } : {}),
      ...(message ? { message } : {}),
    });
    settle(saved.id);
    void refresh(saved.threadId);
  });

  // A reply goes under the message the thread hangs from. A reply to an
  // earlier post goes on in that post. A reply after Answer answers its question.
  const answerInReply = useCallback(
    async (rootId: string, body: string, answers: string) => {
      const root = messages.find((message) => message.id === rootId)?.threadId;
      const target = root ?? threadId;
      if (!target) return false;
      const references = extractChatFileReferences(body);
      return answer(
        {
          threadId: target,
          messageId: `message-${crypto.randomUUID()}`,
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
    [answer, messages, postThreadIds, threadId],
  );
  const sendReply = useCallback(
    (rootId: string, body: string, answers?: string) => {
      if (props.privateRoom && pending.sessionState !== "ready") return false;
      if (answers) return answerInReply(rootId, body, answers);
      const root = messages.find((message) => message.id === rootId)?.threadId;
      const target = root ?? threadId;
      if (!target) return false;
      const references = extractChatFileReferences(body);
      const id = pending.send({
        conversation: `reply:${rootId}`,
        queue: conversation,
        threadId: target,
        ...(root !== undefined && postThreadIds.includes(root) ? {} : { parentMessageId: rootId }),
        body,
        ...(references.length > 0 ? { fileReferences: references } : {}),
        target: { to: "chat", thread: target, channel: channelId },
      });
      widget?.mine(id);
      return true;
    },
    [
      answerInReply,
      channelId,
      conversation,
      messages,
      pending,
      postThreadIds,
      props.privateRoom,
      threadId,
      widget,
    ],
  );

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
      if (input.resolves.length === 0 || sending || loading) return false;
      const references = input.fileScanText ? extractChatFileReferences(input.fileScanText) : [];
      const current = token.current;
      setSending(true);
      try {
        const saved = await answer(
          {
            threadId: input.threadId,
            messageId: `message-${crypto.randomUUID()}`,
            body: input.body,
            ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
            ...(references.length > 0 ? { fileReferences: references } : {}),
            resolves: [...input.resolves],
          },
          input.words,
        );
        if (saved && current === token.current) {
          input.onSaved?.();
          listRef.current?.scrollToEnd();
        }
        return saved;
      } finally {
        if (current === token.current) setSending(false);
      }
    },
    [answer, loading, sending],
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

  const resumeDispatch = useCallback(
    (targetThreadId?: string) => void resume(targetThreadId),
    [resume],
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

  // The agent at work on this computer. Its answer lands in the thread it was
  // asked in, or at the end of the conversation. Anyone who can post here can
  // stop it.
  const liveAgentId = dispatch?.liveAgent?.agentId;
  const liveAgentName = dispatch?.liveAgent?.name;
  const liveStartedAtMs = dispatch?.liveStartedAtMs;
  const working = useMemo<ChatWorking | null>(() => {
    if (liveRunId === null) return null;
    const identity =
      liveAgentId !== undefined && liveAgentName !== undefined
        ? agentChatIdentity({ agentId: liveAgentId, name: liveAgentName }, props.agents ?? [])
        : { label: "Your agent", presentation: neutralPresentation };
    return {
      agentName: identity.label,
      presentation: identity.presentation,
      stopping,
      ...(liveStartedAtMs === undefined ? {} : { startedAtMs: liveStartedAtMs }),
      onStop: () => void stopRun(),
    };
  }, [liveAgentId, liveAgentName, liveRunId, liveStartedAtMs, props.agents, stopping, stopRun]);
  // The messages that wait for the agent to end its run, which none do while
  // a pause holds them.
  const waiting = dispatchPaused ? undefined : dispatch?.waiting;
  const busyCanvas = waiting?.roomFolder ? room.canvasTitles?.get(waiting.roomFolder) : undefined;
  const waitingIds = useMemo(() => new Set(waiting?.triggerMessageIds), [waiting]);
  // Reactions live with each message's own thread: the conversation's, or an
  // earlier post's.
  const reactionThreads = useMemo(() => [...laneIds, ...postThreadIds], [laneIds, postThreadIds]);
  const { viewerAuthorId } = view.reactions;
  // Only a Group's messages can be deleted, not General's.
  const messageDelete = useMessageDelete({
    workspaceId,
    viewerAuthorId,
    enabled: isWorkspaceGroup(props.channel.wireId ?? null, props.channel.kind),
  });
  const readOnly = props.readOnly !== undefined;
  const readOnlyNotice = (testId: string) =>
    readOnly ? (
      <div className="mx-5 mb-3 text-sm text-muted" data-testid={testId}>
        {props.readOnly}
      </div>
    ) : undefined;
  const reactionControls: ChatReactionControls | undefined =
    reactionThreads.length > 0
      ? {
          reactions: view.reactions.reactions,
          viewerAuthorId,
          readOnly,
          onToggle: view.reactions.toggle,
        }
      : undefined;

  const decisionsByMessage = useMemo(
    () => new Map(decisions.map((decision) => [decision.messageId, decision])),
    [decisions],
  );
  // Keep a linked question out of the batch editor. Both places answer
  // through the same draft, including notes and partially saved replies.
  const comparisonFor = useCallback(
    (message: ChatMessageRecord) => {
      const poll = decisionsByMessage.get(message.id);
      if (
        !props.compare ||
        !props.comparisons?.length ||
        !poll ||
        (poll.state === "open" && !props.canCompare?.(message)) ||
        changeFileOf(message) !== undefined ||
        postThreadIds.includes(message.threadId)
      )
        return;
      const card = decisionOn(props.comparisons, poll);
      if (card && decisionImages(card.decision, message, poll)) return card;
    },
    [props.compare, props.canCompare, props.comparisons, decisionsByMessage, postThreadIds],
  );
  const isExcludedFromBatch = useCallback(
    (message: ChatMessageRecord) =>
      changeFileOf(message) !== undefined ||
      postThreadIds.includes(message.threadId) ||
      !!comparisonFor(message),
    [postThreadIds, comparisonFor],
  );
  const shownMessages = messageDelete.shown(messages);
  const batch = useBatchPolls({
    resetKey: `${workspaceId}:${channelId}`,
    inlineNotes: true,
    answers,
    replyDraft: room.replyDraft,
    messages: shownMessages,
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

  // The highlighted message and the answer controls must point to the same poll.
  const { setActiveId, setCollapsed } = batch;
  const focusedPoll = focusMessageId && batch.pollIds.has(focusMessageId) ? focusMessageId : null;
  useEffect(() => {
    if (!focusedPoll) return;
    setActiveId(focusedPoll);
    setCollapsed(false);
  }, [focusedPoll, setActiveId, setCollapsed]);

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

  const failedRun = props.privateRoom && !readOnly ? dispatch?.failedRun : undefined;
  const failedEnd = useMemo(() => {
    if (!failedRun) return null;
    // A deleted row has no footer. Use the last remaining reply, then the request.
    const available = shownMessages.filter((message) => message.deletedAtMs === undefined);
    const id = failedRunEnd(failedRun, runs, available);
    return available.some((message) => message.id === id) ? id : null;
  }, [failedRun, shownMessages, runs]);
  // A reply can be folded, virtualized away, or still mounted just outside
  // the list. Watch only the recovery line, in its own scrolling pane.
  const [failureVisible, setFailureVisible] = useState(false);
  const watchFailure = useCallback((target: HTMLElement | null) => {
    if (!target) return;
    failureLine.current = target;
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (entries) => {
              if (failureLine.current === target)
                setFailureVisible((entries.at(-1)?.intersectionRatio ?? 0) >= 0.9);
            },
            { root: target.closest("[data-chat-virtualized]"), threshold: 0.9 },
          );
    setFailureVisible(true);
    observer?.observe(target);
    return () => {
      observer?.disconnect();
      failureLine.current = null;
      setFailureVisible(false);
    };
  }, []);
  const runFiles = useRunFiles(
    workspaceId,
    channelId,
    shownMessages,
    runs,
    props.onOpenPath &&
      !readOnly &&
      !props.channel.roomShared &&
      props.channel.fileLinks?.kind === "any"
      ? props.fileCandidates
      : undefined,
  );
  // In a narrow thread, reveal the Room composer before inserting the
  // mention. The reply keeps its own draft. Neither draft is sent.
  const [mentionAgain, setMentionAgain] = useState<string>();
  useLayoutEffect(() => {
    if (!mentionAgain) return;
    composerHandle.current?.mention(agentMentionId(mentionAgain));
    setMentionAgain(undefined);
  }, [mentionAgain]);
  const recovery = useCallback(
    (inThread: boolean) =>
      failedRun && (
        <FailedRunLine
          ref={failedEnd ? watchFailure : undefined}
          inThread={inThread}
          testIdPrefix="chats-lane"
          failed={failedRun}
          busy={retrying}
          className={failedEnd ? "mt-1" : "mx-3 my-2 max-h-[40%] overflow-y-auto"}
          onRetry={failedRun.retryable ? () => void retryRun() : undefined}
          onOpenAgentSettings={props.onOpenAgentSettings}
          onAskAgain={!props.asking && !sending ? setMentionAgain : undefined}
        />
      ),
    [
      failedRun,
      failedEnd,
      watchFailure,
      retrying,
      retryRun,
      props.onOpenAgentSettings,
      props.asking,
      sending,
    ],
  );
  const markAnswer = useCallback(
    async (decision: ChatDecisionRecord) => {
      const posted = batch.posted.get(decision.messageId);
      if (readOnly || sending || !posted || decision.state !== "open") return;
      const current = token.current;
      setSending(true);
      try {
        const { resolved } = await bridge().resolveChatDecision({
          workspaceId,
          threadId: decision.threadId,
          messageId: decision.messageId,
          resolvedByMessageId: posted.messageId,
          ...(posted.chosenOption !== undefined && { chosenOption: posted.chosenOption }),
        });
        if (current !== token.current) return;
        show({ decisions: [resolved] });
        void refresh();
      } catch (error) {
        if (current !== token.current) return;
        onError("dohc could not mark the question answered.", error);
        void refresh();
      } finally {
        if (current === token.current) setSending(false);
      }
    },
    [batch.posted, readOnly, sending, workspaceId, show, refresh, onError],
  );
  const renderFooter = useCallback(
    (
      message: ChatMessageRecord,
      answer: () => void,
      place: "stream" | "thread",
      revealStream?: () => void,
    ) => {
      const decision = decisionsByMessage.get(message.id);
      const saved = runFiles?.get(message.id);
      const asked = decision ? changeFileOf(message) : undefined;
      const appliedBy =
        decision?.state === "resolved"
          ? shownMessages.find((reply) => reply.id === decision.resolvedByMessageId)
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
      const stagedDraft = readOnly ? undefined : batch.drafts.get(message.id);
      const selectedOption = stagedDraft?.mode === "option" ? stagedDraft.option : undefined;
      const pollReply =
        decision?.options?.length &&
        changeFile === undefined &&
        decision.threadId === message.threadId &&
        appliedBy?.threadId === message.threadId &&
        appliedBy.id !== message.id &&
        appliedBy.deletedAtMs === undefined
          ? appliedBy
          : undefined;
      const answerText = pollReply?.body.trim();
      const declined = !decision?.chosenOption && answerText === DECLINE_POLL_BODY;
      const showAnswer =
        !readOnly && !declined && answerText && answerText !== decision?.chosenOption;
      // Under a message: its question, and why the agent didn't answer it. A
      // choice answers at once. Answer starts a reply in the question's thread.
      const resolve = readOnly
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
        !readOnly && !inBatch && decision?.state === "open" && (decision.options?.length ?? 0) > 0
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
      const comparison = comparisonFor(message);
      // Deselecting an option hides its note. Until the comparison has
      // adopted it, keep the Room controls that can reveal it again.
      const linked =
        comparison && !Object.hasOwn(batch.stored, message.id) && decision?.state === "open";
      const retryMark = !readOnly && decision?.state === "open" && batch.posted.has(message.id);
      const compareOnCanvas = props.compare &&
        (comparison || props.canCompare?.(message)) &&
        !postThreadIds.includes(message.threadId) &&
        decision?.options?.length === 2 &&
        changeFile === undefined && (
          <CompareOnCanvas
            key={message.id}
            message={message}
            poll={decision}
            placed={comparison?.decision}
            compare={props.compare}
          />
        );
      const localNotes =
        decision?.state === "resolved" &&
        !sending &&
        !batch.posted.has(message.id) &&
        Object.hasOwn(batch.stored, message.id)
          ? writtenPollAnswers(batch.stored[message.id], decision.options)
          : [];
      return (
        <>
          {props.privateRoom &&
          !linked &&
          decision?.state === "open" &&
          changeFile === undefined &&
          message.attachments?.length ? (
            <QuestionAttachments
              message={message}
              workspaceId={workspaceId}
              onOpenPath={props.onOpenPath}
            />
          ) : null}
          {!linked || retryMark ? compareOnCanvas : null}
          {changeFile !== undefined ? (
            <CollectionChangeCard
              key={`${workspaceId}:${message.id}:${asked}`}
              workspaceId={workspaceId}
              message={message}
              path={changeFile}
              appliedBy={appliedBy}
              undoneBy={undoneBy}
              locked={readOnly}
              onOpenPath={props.onOpenPath}
              onReply={(input) => replyToChange(message, changeFile, input)}
              onError={onError}
              onNotice={props.onNotice}
              chatName={room.title}
              testIdPrefix="chats-lane"
            />
          ) : retryMark ? (
            <RetryRow
              testId="chats-lane-mark-again"
              disabled={sending}
              onRetry={() => void markAnswer(decision)}
            >
              Sent your answer. The question is still open.
            </RetryRow>
          ) : linked ? (
            <div
              role="group"
              aria-label="Comparison actions"
              data-comparison-actions
              className="mt-1 flex flex-wrap items-center gap-2"
            >
              {compareOnCanvas}
              <GhostButton onClick={() => props.compare?.(comparison.decision, true)}>
                Answer here
              </GhostButton>
            </div>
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
          {showAnswer && pollReply ? (
            <button
              type="button"
              className="block min-h-6 rounded text-[12px] text-muted underline decoration-line underline-offset-2 hover:text-ink hover:decoration-ink"
              onClick={() => jumpToMessage(pollReply.id)}
            >
              Show answer
            </button>
          ) : null}
          {localNotes.length > 0 && (
            <div className="mt-2 text-[13px]">
              <p className="text-xs text-muted">Your draft on this computer</p>
              {localNotes.map((note, index) => (
                <blockquote
                  key={index}
                  className="my-1 whitespace-pre-wrap border-l-2 border-line pl-2 [overflow-wrap:anywhere]"
                >
                  {note}
                </blockquote>
              ))}
              <GhostButton onClick={takeAnswers(answers, [message.id])}>Dismiss draft</GhostButton>
            </div>
          )}
          {message.work ? <WorkStatus testIdPrefix="chats-lane" work={message.work} /> : null}
          {saved && props.onOpenPath && (
            <RunFiles workspaceId={workspaceId} paths={saved} open={props.onOpenPath} />
          )}
          {/* A wide thread repeats its parent beside the stream. Keep one recovery line. */}
          {message.id === failedEnd &&
          (place === "stream" || revealStream || message.parentMessageId)
            ? recovery(place === "thread")
            : null}
          {waiting && waitingIds.has(message.id) ? (
            <WaitingLine
              testIdPrefix="chats-lane"
              agentName={waiting.name}
              canvas={busyCanvas}
              presentation={neutralPresentation}
              className="mt-1"
            />
          ) : null}
          {pausedPostThreadIds.has(message.threadId) && message.parentMessageId === undefined ? (
            <PausedDispatchLine
              inline
              testIdPrefix="chats-lane"
              locked={false}
              resuming={resuming}
              onResume={() => resumeDispatch(message.threadId)}
            />
          ) : null}
          {props.messageFooter?.(message)}
        </>
      );
    },
    [
      readOnly,
      props.privateRoom,
      props.compare,
      props.canCompare,
      comparisonFor,
      postThreadIds,
      props.messageFooter,
      runFiles,
      decisionsByMessage,
      messages,
      shownMessages,
      jumpToMessage,
      workspaceId,
      props.onOpenPath,
      onError,
      props.onNotice,
      room.title,
      replyToChange,
      answers,
      sending,
      batch.pollIds,
      batch.drafts,
      batch.stored,
      batch.posted,
      markAnswer,
      batch.pickOption,
      batch.changeText,
      selectSingleOption,
      selectSingleOther,
      chooseOption,
      answerPollFreeForm,
      declinePoll,
      failedEnd,
      recovery,
      waiting,
      busyCanvas,
      waitingIds,
      pausedPostThreadIds,
      resuming,
      resumeDispatch,
    ],
  );
  const modelPicker =
    modelTool && props.selectedAgent ? (
      <ModelPicker
        agent={props.selectedAgent}
        tool={modelTool}
        model={pickedModel}
        onPick={pickModel}
      />
    ) : null;
  const roomPicker = (
    <>
      {room.picker}
      {modelPicker}
    </>
  );

  return (
    <>
      <ThreadedChat
        key={`${workspaceId}:${channelId}`}
        deleteAction={messageDelete.action}
        asking={props.asking}
        revealComposer={(!!focusComposer || !!mentionAgain) && !props.asking}
        onAskAgent={props.asking ? undefined : props.onAskAgent}
        canAskAgent={props.canAskAgent}
        replyNotice={
          readOnlyNotice("chats-lane-thread-read-only") ?? (props.asking ? <></> : undefined)
        }
        replyDraftStore={room.replyDraft}
        testIdPrefix="chats-lane"
        chatIds={reactionThreads}
        messages={shownMessages}
        runs={runs}
        {...(props.onUndoRun ? { onUndoRun: props.onUndoRun } : {})}
        loading={loading}
        emptyPicture={room.picture}
        emptyLabel={room.emptyLabel}
        failed={
          failed ? (
            <RetryRow testId="chats-lane-retry" onRetry={readAgain}>
              dohc could not load this chat.
            </RetryRow>
          ) : undefined
        }
        place={room.title}
        header={
          !computerPausedStrip && pausedLaneThreadId !== null ? (
            <PausedDispatchLine
              testIdPrefix="chats-lane"
              locked={false}
              resuming={resuming}
              onResume={() => resumeDispatch(pausedLaneThreadId)}
            />
          ) : null
        }
        banner={
          <>
            {props.privateRoom && pending.sessionState === "failed" && (
              <RetryRow testId="chats-lane-session-retry" onRetry={pending.retrySession}>
                dohc could not check who is signed in.
              </RetryRow>
            )}
            {computerPausedStrip ? (
              <PausedDispatchLine
                testIdPrefix="chats-lane"
                computer
                locked={false}
                resuming={resuming}
                onResume={() => resumeDispatch()}
              />
            ) : null}
            {!failedEnd ? (
              recovery(false)
            ) : failedRun && !failureVisible ? (
              <GhostButton
                size="toolbar"
                className="mx-3 my-1 shrink-0"
                onClick={() => jumpToMessage(failedEnd)}
              >
                <TriangleAlert size={14} className="shrink-0 text-danger" aria-hidden />
                <span className="truncate">{failedRun.words}</span>
                <span className="ml-auto shrink-0 font-medium text-ink">Show failure</span>
              </GhostButton>
            ) : null}
          </>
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
        centerNoticeWhenEmpty
        composerNotice={readOnlyNotice("chats-lane-read-only")}
        composer={(inset) => (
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
                  backgroundDraft={text}
                  pickedAgentId={targetAgentId}
                  agentPicker={roomPicker}
                  agentActions={room.agentActions}
                  testIdPrefix="chats-lane"
                  composerId="chats-lane-composer"
                  value={value}
                  sending={false}
                  placeholder={
                    props.selectedAgent
                      ? `Ask ${props.selectedAgent.name} in Room…`
                      : "Message the room…"
                  }
                  // A private Room can post immediately. Starting the chat lane
                  // joins its oldest thread if history hasn't reached us yet.
                  sendDisabled={Boolean(
                    failed || (props.privateRoom ? pending.sessionState !== "ready" : loading),
                  )}
                  sendLabel="Send message"
                  candidates={props.mentionCandidates}
                  fileCandidates={props.fileCandidates}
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
        )}
        onSendReply={sendReply}
        replySendDisabled={props.privateRoom && pending.sessionState !== "ready"}
        mentionCandidates={props.mentionCandidates}
        fileCandidates={props.fileCandidates}
        onAddFiles={props.onAddFiles}
        onOpenPath={props.onOpenPath}
        reactionControls={reactionControls}
        renderMessageFooter={renderFooter}
        working={working}
        workingMessageId={dispatch?.liveTriggerMessageId ?? null}
        listRef={listRef}
        firstUnreadMessageId={firstUnreadMessageId}
        flashMessageId={flash?.messageId}
        settledMessageId={settledMessageId}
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
