import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { WorkReferences } from "./workReferences";
import { groupRows, usePendingSaved, usePendingSends } from "./pendingSends";
import { PendingSendRows } from "./PendingSendRows";
import type {
  ActorPresentation,
  ChatChannelRecord,
  CurrentWorkTarget,
  ChatDecisionRecord,
  ChatRunRecord,
  ChatMessageRecord,
  WorkspaceHeadingRecord,
} from "../../ipc/bridgeContract";
import {
  extractChatFileReferences,
  extractChatWorkReferenceTokens,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  MessageGoneLine,
  type ChatMessageListHandle,
  type ChatReactionControls,
} from "./chatMessages";
import { RetryRow } from "../ui/controls";
import { FailedRunLine, failedRunEnd, WaitingLine, type ChatWorking } from "./ChatThreadPanel";
import { isWorkspaceGroup } from "@dohc/security-contract/chat-wire-ids";
import { ThreadedChat } from "./ThreadedChat";
import { useMessageDelete } from "./messageDelete";
import {
  MentionComposer,
  type AddMessageFiles,
  type FileMentionCandidate,
  type MentionComposerHandle,
} from "./MentionComposer";
import { TextDraftValue, useTextDraft, type TextDraft } from "./textDraft";
import { agentMentionId, type Agent } from "../../settings/userSettings";
import { useAgentOffer } from "./AgentOffer";
import { AgentThreadLines } from "./AgentThreadLines";
import { DecisionStatus } from "./ChatPosts";
import { DECLINE_POLL_BODY, MultiPollDock, useBatchPolls } from "./MultiPollDock";
import { AgentPicker, type AgentSwitcher } from "./CanvasBar";
import { COLLECTION_CHANGE_FILE } from "../collections/collectionChangeFlow";
import { CollectionChangeCard } from "./CollectionChangeCard";
import {
  ComposerNotice,
  DispatchAnnouncement,
  PausedDispatchLine,
  dispatchAnnouncement,
  pausedDispatchWords,
} from "./ChatsControls";
import { openPollChoices, pollChoicesToSend, type ComposerPollDraft } from "./chatPoll";
import type { AgentSetupSummary } from "./ChatsView";
import { agentChatIdentity, type SettingsAgent } from "./agentChat";
import { focusMessage, TARGET_FLASH_MS } from "./landOnMessage";
import { WorkStatus } from "./WorkCard";
import { neutralPresentation } from "./actorPresentation";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import { keepChatView, type ChatViewCache } from "./chatViewCache";
import { useChatThreadView } from "./chatThreadView";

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

// A conversation: a group's chat lane or an agent DM. The lane shows every
// chat-lane thread of the group, since two devices can each start one before
// they sync; a new message goes on in the oldest. The first message starts
// it. Any message can start a thread, which opens beside the conversation.
export function ChatLane(props: {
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
  // A sent message asks an agent that Restricted Mode holds. The shell opens
  // main's trust dialog for the workspace named.
  onAgentWaitsForTrust?: (workspaceId: string) => void;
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
  access?: string;
  canAsk?: boolean;
  agentSwitcher?: AgentSwitcher;
  selectedAgent?: Agent;
  record?: { target: Extract<CurrentWorkTarget, { kind: "data" }>; version: number };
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
    onAgentWaitsForTrust: props.onAgentWaitsForTrust,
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
  const { agentSwitcher } = props;
  useEffect(() => {
    if (!agentSwitcher || agentSwitcher.focusDraft.current !== agentSwitcher.path) return;
    agentSwitcher.focusDraft.current = null;
    const focused = document.activeElement;
    if (
      focused === document.body ||
      focused?.matches('[data-editor-group-id][data-active="true"],.canvas-agent-picker')
    )
      composerHandle.current?.focusEnd();
  }, [agentSwitcher]);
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
  const links = useContext(WorkReferences);
  const record = props.record;
  const linkedRecords = props.viewCache?.linkedRecords;
  const [lastLink, setLastLink] = useState<{
    conversation: string;
    key: string;
    version: number;
  } | null>(null);
  const linkedRecord = linkedRecords
    ? linkedRecords.get(channelId)
    : lastLink?.conversation === conversation
      ? lastLink
      : null;
  const recordKey = record ? JSON.stringify(record.target) : null;
  const recordChanged =
    record &&
    linkedRecord &&
    recordKey === linkedRecord.key &&
    linkedRecord.version !== record.version;
  const linksRecord = useCallback(
    (body: string) =>
      !!record &&
      extractChatWorkReferenceTokens(body).some(({ reference }) => {
        const open = links?.view(reference)?.open;
        return (
          open?.to === "data" &&
          open.datasetId === record.target.expectedDatasetId &&
          open.tableId === record.target.tableId &&
          open.recordId === record.target.recordId
        );
      }),
    [record, links],
  );
  const send = useCallback(() => {
    const body = text.get().trim();
    if (body.length === 0 || props.locked) return;
    const asked = openPollChoices(poll);
    const options = asked ? pollChoicesToSend(asked) : null;
    if (asked && !options) return;
    const references = extractChatFileReferences(body);
    if (agentDm && record && recordKey && linksRecord(body)) {
      const link = { conversation, key: recordKey, version: record.version };
      if (linkedRecords) keepChatView(linkedRecords, channelId, link);
      setLastLink(link);
    } else if (agentDm) {
      linkedRecords?.delete(channelId);
      setLastLink(null);
    }
    pending.send({
      conversation,
      ...(threadId ? { threadId } : { start: { channelId, lane: "chat" } }),
      body,
      ...(options ? { options } : {}),
      ...(references.length > 0 ? { fileReferences: references } : {}),
      target: threadId
        ? { to: "chat", thread: threadId, channel: channelId }
        : { to: "chat-channel", channel: channelId },
    });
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
    agentDm,
    record,
    recordKey,
    linksRecord,
    linkedRecords,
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
        target: { to: "chat", thread: target, channel: channelId },
      });
      return true;
    },
    [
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
        if (saved && current === token.current) {
          input.onSaved?.();
          listRef.current?.scrollToEnd();
        }
        return saved;
      } finally {
        if (current === token.current) setSending(false);
      }
    },
    [answer, loading, props.locked, sending],
  );

  const answerSinglePoll = useCallback(
    (
      decision: ChatDecisionRecord,
      body: string,
      options: { chosenOption?: string; scanFiles?: boolean; label: string },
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
        ...(options.scanFiles ? { fileScanText: body } : {}),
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
    (decision: ChatDecisionRecord, option: string) =>
      answerSinglePoll(decision, option, { chosenOption: option, label: "choice" }),
    [answerSinglePoll],
  );

  const answerPollFreeForm = useCallback(
    (decision: ChatDecisionRecord, body: string) =>
      answerSinglePoll(decision, body, { scanFiles: true, label: "answer" }),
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
    changeSingleOtherText,
  } = batch;

  // A narrow thread hides the stream composer. Add chat still has to honor
  // the same guard as the selector while a reply or poll is in progress.
  const [adding, setAdding] = useState(false);
  const [replyBusy, setReplyBusy] = useState(false);
  const blocked =
    adding || replyBusy
      ? "Wait for the current action to finish"
      : batch.drafts.size
        ? "Finish your poll answers before switching"
        : null;
  const { path, block } = agentSwitcher ?? {};
  useLayoutEffect(() => {
    if (!path || !block || !blocked) return;
    block(path, blocked);
    return () => block(path, null);
  }, [path, block, blocked]);

  const submitBatchPolls = useCallback(() => {
    const first = batchPolls[0];
    if (!first) return;
    const formatted = formatBatch();
    if (!formatted) return;
    const resolvedIds = new Set(formatted.resolves.map((entry) => entry.messageId));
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
      onSaved: () => clearBatch(resolvedIds),
    });
  }, [batchPolls, clearBatch, formatBatch, sendPollAnswers]);

  const declineBatchPolls = useCallback(() => {
    const first = batchPolls[0];
    if (!first) return;
    const resolves = batchPolls.map((poll) => ({ messageId: poll.message.id }));
    const resolvedIds = new Set(resolves.map((entry) => entry.messageId));
    void sendPollAnswers({
      threadId: first.message.threadId,
      body: DECLINE_POLL_BODY,
      resolves,
      words: {
        stillOpen: "Sent your reply. dohc could not mark a question answered.",
        unshown: "Sent your reply. dohc could not show it yet.",
        failed: "dohc could not send that reply.",
      },
      onSaved: () => clearBatch(resolvedIds),
    });
  }, [batchPolls, clearBatch, sendPollAnswers]);

  const failedEnd = useMemo(
    () => (failedRun ? failedRunEnd(failedRun, runs, messages) : null),
    [failedRun, messages, runs],
  );
  // Under a message: its question, and why the agent didn't answer it. A
  // choice answers at once. Answer starts a reply in the question's thread.
  // Where a change card's reply posts, as a reply that fails to post names it.
  const replyPlace = agentDm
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
              onOtherDraftChange: (text: string) => changeSingleOtherText(message.id, text),
              onAnswerOption: (option: string) => chooseOption(decision, option),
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
      selectSingleOption,
      changeSingleOtherText,
      chooseOption,
      answerPollFreeForm,
      declinePoll,
      failedRun,
      failedEnd,
      retrying,
      retryRun,
      askAgain,
      waiting,
      waitingIds,
      waitingPresentation,
      pausedPostThreadIds,
      resuming,
      resumeDispatch,
    ],
  );
  const place = agentDm ? (props.agentName ?? "Your agent") : `# ${props.channel.name}`;

  return (
    <>
      <ThreadedChat
        key={`${workspaceId}:${channelId}`}
        deleteAction={messageDelete.action}
        replyCache={
          agentDm && props.viewCache ? { channelId, drafts: props.viewCache.replies } : undefined
        }
        onReplyBusy={agentSwitcher ? setReplyBusy : undefined}
        testIdPrefix="chats-lane"
        chatIds={reactionThreads}
        messages={messageDelete.shown(messages)}
        runs={runs}
        loading={loading}
        emptyLabel={agentDm ? "No messages yet." : `No messages in #${props.channel.name} yet.`}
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
                    canvasQuestion={props.canAsk}
                    onAddingChange={agentSwitcher ? setAdding : undefined}
                    agentPicker={
                      agentSwitcher && (
                        <AgentPicker
                          switcher={agentSwitcher}
                          agent={props.selectedAgent}
                          name={props.agentName ?? "Agent"}
                          blocked={blocked}
                        />
                      )
                    }
                    above={
                      props.access || recordChanged ? (
                        <div className="space-y-1 px-2.5 pt-2 text-xs leading-4 text-muted">
                          {props.access && <p>{props.access}.</p>}
                          {recordChanged && (
                            <p role="status" className="rounded-md bg-warning/10 p-2 text-ink">
                              This record changed since you asked. Check the reply against the
                              latest version.
                            </p>
                          )}
                        </div>
                      ) : undefined
                    }
                    testIdPrefix="chats-lane"
                    composerId="chats-lane-composer"
                    value={value}
                    sending={false}
                    placeholder={
                      agentDm
                        ? `Message ${props.agentName ?? "your agent"}`
                        : `Message #${props.channel.name}`
                    }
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
