import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { groupRows, PendingSendRows, usePendingSaved, usePendingSends } from "./pendingSends";
import type {
  ActorPresentation,
  ChatChannelRecord,
  ChatDecisionRecord,
  ChatRunRecord,
  ChatDispatchStateForThreadResult,
  ChatMessageRecord,
} from "../../ipc/bridgeContract";
import {
  extractChatFileReferences,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  CHAT_DISPATCH_POST_THREADS_MAX,
  type WorkspaceHeadingRecord,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { withErrorWords } from "../../ipc/errorWords";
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
import { useReactions } from "./reactionStore";
import {
  MentionComposer,
  type AddMessageFiles,
  type FileMentionCandidate,
  type MentionComposerHandle,
} from "./MentionComposer";
import { TextDraftValue, useTextDraft, type TextDraft } from "./textDraft";
import { agentMentionId } from "../../settings/userSettings";
import { useAgentOffer } from "./AgentOffer";
import { AgentThreadLines } from "./AgentThreadLines";
import { DecisionStatus } from "./ChatPosts";
import { DECLINE_POLL_BODY, MultiPollDock, useBatchPolls } from "./MultiPollDock";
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
import { compareMessageOrder } from "@dohc/workspace-contracts/chat-order";
import { answerPlace } from "@dohc/workspace-contracts/conversation";
import { keepChatView, type ChatViewCache } from "./chatViewCache";

// The change to a Collection's rules a message asks a person to apply.
const changeFileOf = (message: ChatMessageRecord) =>
  message.attachments?.find(
    (attachment) =>
      attachment.pathHint !== undefined && COLLECTION_CHANGE_FILE.test(attachment.pathHint),
  )?.pathHint;

type PaintedLane = {
  // The conversation's threads, oldest first.
  laneIds: string;
  // Each one's revision.
  revisions: string;
  // An agent DM's earlier posts, by id, last change and size.
  postsKey: string;
  // A run ends without a new message, so its details repaint when the run changes.
  liveRunId: string | null;
  // How many messages each conversation thread held when painted, to mark read.
  read: readonly { threadId: string; messageCount: number }[];
  readState: "retry" | "pending" | "done";
};

export interface LaneView {
  laneIds: readonly string[];
  postThreadIds: readonly string[];
  messages: ChatMessageRecord[];
  decisions: ChatDecisionRecord[];
  runs: Readonly<Record<string, ChatRunRecord>>;
}

const byAge = (
  left: { createdAtMs: number; id: string },
  right: { createdAtMs: number; id: string },
) => left.createdAtMs - right.createdAtMs || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

function postAsThread(messages: readonly ChatMessageRecord[]): ChatMessageRecord[] {
  const first = messages[0];
  if (!first) return [];
  return messages.map((message, at) =>
    at === 0 || message.parentMessageId ? message : { ...message, parentMessageId: first.id },
  );
}

// A conversation: a group's chat lane or an agent DM. The lane shows every
// chat-lane thread of the group, since two devices can each start one before
// they sync; a new message goes on in the oldest. The first message starts
// it. Any message can start a thread, which opens beside the conversation.
// Every response is guarded by the mount token so a slow answer for a group
// the user left never repaints the one they opened.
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
  // A message to land on once it loads, such as the reply a notice named.
  // One the lane does not hold leaves it at its end, and says so.
  focusMessageId?: string;
  focusThreadId?: string;
  onFocusLanded?: (messageId: string) => void;
  // What each conversation last showed. This one shows its own until it reads again.
  viewCache?: ChatViewCache | null;
}) {
  const [shownAtMount] = useState(() => props.viewCache?.lanes.get(props.channel.id) ?? null);
  // The conversation's threads, oldest first. A new message goes in the first.
  const [laneIds, setLaneIds] = useState<readonly string[]>(shownAtMount?.laneIds ?? []);
  const threadId = laneIds[0] ?? null;
  const [postThreadIds, setPostThreadIds] = useState<readonly string[]>(
    shownAtMount?.postThreadIds ?? [],
  );
  const [messages, setMessages] = useState<ChatMessageRecord[]>(shownAtMount?.messages ?? []);
  const [decisions, setDecisions] = useState<ChatDecisionRecord[]>(shownAtMount?.decisions ?? []);
  const [runs, setRuns] = useState<Readonly<Record<string, ChatRunRecord>>>(
    shownAtMount?.runs ?? {},
  );
  // The channel the messages above were read for.
  const [shownFor, setShownFor] = useState<string | null>(shownAtMount ? props.channel.id : null);
  const reactions = useReactions();
  const [loading, setLoading] = useState(!shownAtMount);
  const [failed, setFailed] = useState(false);
  const [gone, setGone] = useState(false);
  const reported = useRef(false);
  const ownText = useTextDraft();
  const text = props.draft?.text ?? ownText;
  const [ownPoll, setOwnPoll] = useState<ComposerPollDraft | null>(null);
  const poll = props.draft ? props.draft.poll : ownPoll;
  const setPoll = props.draft?.onPollChange ?? setOwnPoll;
  const [sending, setSending] = useState(false);
  const [dispatch, setDispatch] = useState<ChatDispatchStateForThreadResult | null>(null);
  const [stopping, setStopping] = useState(false);
  const [resuming, setResuming] = useState(false);
  // The first message the reader had not seen when the lane opened.
  const [firstUnreadMessageId, setFirstUnreadMessageId] = useState<string | null>(null);
  const token = useRef(0);
  const loadSequence = useRef(0);
  const loadsDone = useRef(0);
  const onThreadRead = useRef(props.onThreadRead);
  onThreadRead.current = props.onThreadRead;
  const listRef = useRef<ChatMessageListHandle | null>(null);
  const composerHandle = useRef<MentionComposerHandle>(null);
  const paintedRevision = useRef<PaintedLane | null>(null);
  const { workspaceId, onError, focusMessageId } = props;
  const focus = useRef(focusMessageId);
  focus.current = focusMessageId;
  const channelId = props.channel.id;
  // Lands once per message asked for: scrolls to it, washes it and moves
  // focus to it.
  const [flashMessageId, setFlashMessageId] = useState<string | null>(null);
  const landed = useRef<string | null>(null);
  const onFocusLanded = useRef(props.onFocusLanded);
  onFocusLanded.current = props.onFocusLanded;
  const flashTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);
  const agentDm = props.channel.kind === "agent";
  const chatAgentId = agentDm ? props.channel.agentId : undefined;
  const agentOffer = useAgentOffer({
    workspaceId,
    scope: `${workspaceId}:lane:${channelId}`,
    setup: props.agentSetup,
    dispatch: null,
    reach: props.workspacePath,
  });

  const markRead = useCallback(
    (painted: PaintedLane) => {
      if (painted.readState !== "retry" || painted.read.length === 0) return;
      const current = token.current;
      const isCurrent = () => current === token.current && paintedRevision.current === painted;
      painted.readState = "pending";
      void Promise.all(
        painted.read.map((read) =>
          bridge().markChatThreadRead({
            workspaceId,
            threadId: read.threadId,
            upToSequence: read.messageCount,
          }),
        ),
      ).then(
        () => {
          if (!isCurrent()) return;
          painted.readState = "done";
          onThreadRead.current?.();
        },
        () => {
          if (isCurrent()) painted.readState = "retry";
        },
      );
    },
    [workspaceId],
  );

  const revisionOf = useCallback(
    (id: string) =>
      bridge()
        .getChatThreadRevision({ workspaceId, threadId: id })
        .then((read) => read.revision),
    [workspaceId],
  );

  const readThread = useCallback(
    async (id: string) => {
      const [page, reacted, polled, ran] = await Promise.all([
        bridge().listChatMessages({ workspaceId, threadId: id }),
        bridge().listChatReactions({ workspaceId, threadId: id }),
        bridge().listChatThreadDecisions({ workspaceId, threadId: id }),
        // Without an agent's runs the chat still shows.
        bridge()
          .chatRunRecordsForThread({ workspaceId, threadId: id })
          .catch(() => null),
      ]);
      return {
        id,
        messages: page.messages,
        reacted,
        decisions: polled.decisions,
        runs: ran?.runs ?? {},
      };
    },
    [workspaceId],
  );

  const load = useCallback(
    async (force = false) => {
      const current = token.current;
      const sequence = ++loadSequence.current;
      const isCurrent = () => current === token.current && sequence === loadSequence.current;
      const askedFor = focus.current;
      const judge = (shown: readonly ChatMessageRecord[]) => {
        setFailed(false);
        reported.current = false;
        if (askedFor === undefined || shown.some((message) => message.id === askedFor)) return;
        setGone(true);
        onFocusLanded.current?.(askedFor);
      };
      try {
        const [listed, listedPosts] = await Promise.all([
          bridge().listChannelThreads({ workspaceId, channelId, lane: "chat" }),
          agentDm ? bridge().listChannelThreads({ workspaceId, channelId, lane: "posts" }) : null,
        ]);
        if (!isCurrent()) return;
        const lane = [...listed.threads].sort(byAge);
        const nextLaneIds = lane.map((each) => each.id);
        const laneKey = nextLaneIds.join("|");
        const posts = listedPosts?.threads ?? [];
        const postsKey = posts
          .map((post) => `${post.id}:${post.updatedAtMs}:${post.messageCount}`)
          .join("|");
        if (lane.length === 0 && posts.length === 0) {
          paintedRevision.current = null;
          setLaneIds([]);
          setPostThreadIds([]);
          setMessages([]);
          setDecisions([]);
          setRuns({});
          setDispatch(null);
          setShownFor(channelId);
          setLoading(false);
          judge([]);
          return;
        }
        // Read the watermark before content so a concurrent write cannot be
        // remembered as painted until its content has actually been loaded.
        // A run can start or end without a new message, so the dispatch is
        // read on every pass. Without it the lane shows no Stop, not no chat.
        // A reply to an earlier post can wait for the agent too, so the one
        // read covers the posts.
        const postIds = posts.slice(0, CHAT_DISPATCH_POST_THREADS_MAX).map((post) => post.id);
        const laneRest = nextLaneIds.slice(1, CHAT_DISPATCH_POST_THREADS_MAX + 1);
        const [revisionList, nextDispatch] = await Promise.all([
          Promise.all(nextLaneIds.map(revisionOf)),
          bridge()
            .chatDispatchStateForThread({
              workspaceId,
              threadId: nextLaneIds[0] ?? null,
              ...(postIds.length > 0 ? { postThreadIds: postIds } : {}),
              ...(laneRest.length > 0 ? { laneThreadIds: laneRest } : {}),
            })
            .catch(() => null),
        ]);
        if (!isCurrent()) return;
        setDispatch(nextDispatch);
        const nextRunId = nextDispatch?.liveRunId ?? null;
        const revisions = revisionList.join("|");
        const painted = paintedRevision.current;
        if (
          !force &&
          askedFor === undefined &&
          painted?.laneIds === laneKey &&
          painted.revisions === revisions &&
          painted.postsKey === postsKey &&
          painted.liveRunId === nextRunId
        ) {
          setFailed(false);
          reported.current = false;
          markRead(painted);
          return;
        }
        const ticket = reactions.ticket();
        const reads = await Promise.all([
          ...lane.map((each) => readThread(each.id)),
          ...posts.map((post) => readThread(post.id)),
        ]);
        reactions.ingest(reads.map((read) => ({ threadId: read.id, ...read.reacted, ticket })));
        if (!isCurrent()) return;
        const laneReads = reads.slice(0, lane.length);
        const postReads = reads.slice(lane.length);
        if (lane.length > 0 && paintedRevision.current?.laneIds !== laneKey) {
          // The earliest message the reader had not seen, in any of its threads.
          const firstUnread = lane
            .flatMap((each, at) => {
              const unread = laneReads[at]?.messages[each.lastReadSequence];
              return each.unreadCount > 0 && unread ? [unread] : [];
            })
            .sort(compareMessageOrder)[0];
          setFirstUnreadMessageId(firstUnread?.id ?? null);
        }
        const next: PaintedLane = {
          laneIds: laneKey,
          revisions,
          postsKey,
          liveRunId: nextRunId,
          read: laneReads.map((read) => ({
            threadId: read.id,
            messageCount: read.messages.length,
          })),
          readState: "retry",
        };
        paintedRevision.current = next;
        setLaneIds(nextLaneIds);
        setPostThreadIds(posts.map((post) => post.id));
        const shown = [
          ...postReads.flatMap((read) => postAsThread(read.messages)),
          ...laneReads.flatMap((read) => read.messages),
        ].sort(compareMessageOrder);
        setMessages(shown);
        judge(shown);
        setDecisions(reads.flatMap((read) => read.decisions));
        setRuns(Object.assign({}, ...reads.map((read) => read.runs)));
        setShownFor(channelId);
        setLoading(false);
        markRead(next);
        // A post shown here is read: there's nowhere else to open it.
        posts.forEach((post, at) => {
          const read = postReads[at];
          if (post.unreadCount === 0 || !read) return;
          void bridge()
            .markChatThreadRead({
              workspaceId,
              threadId: post.id,
              upToSequence: read.messages.length,
            })
            .then(
              () => {
                if (isCurrent()) onThreadRead.current?.();
              },
              () => {},
            );
        });
      } catch (error) {
        if (!isCurrent()) return;
        setLoading(false);
        setFailed(true);
        if (reported.current) return;
        reported.current = true;
        onError(ipcErrorMessage(error, "dohc could not load this chat."), error, () => {
          if (current !== token.current) return;
          reported.current = false;
          void load(true);
        });
      } finally {
        if (sequence === loadSequence.current) loadsDone.current = sequence;
      }
    },
    [agentDm, channelId, markRead, onError, reactions, readThread, revisionOf, workspaceId],
  );

  const rereadThread = useCallback(
    async (id: string) => {
      const painted = paintedRevision.current;
      const at = painted?.laneIds.split("|").indexOf(id) ?? -1;
      if (!painted || at < 0) return load(true);
      const current = token.current;
      const behind = loadsDone.current !== loadSequence.current;
      const sequence = ++loadSequence.current;
      const isCurrent = () => current === token.current && sequence === loadSequence.current;
      try {
        const ticket = reactions.ticket();
        const revision = await revisionOf(id);
        const read = await readThread(id);
        reactions.ingest([{ threadId: id, ...read.reacted, ticket }]);
        if (!isCurrent() || paintedRevision.current !== painted) return;
        const next: PaintedLane = {
          ...painted,
          revisions: painted.revisions
            .split("|")
            .map((each, index) => (index === at ? String(revision) : each))
            .join("|"),
          read: painted.read.map((each) =>
            each.threadId === id ? { threadId: id, messageCount: read.messages.length } : each,
          ),
          readState: "retry",
        };
        paintedRevision.current = next;
        loadsDone.current = sequence;
        setMessages((shown) =>
          [...shown.filter((each) => each.threadId !== id), ...read.messages].sort(
            compareMessageOrder,
          ),
        );
        setDecisions((shown) => [
          ...shown.filter((each) => each.threadId !== id),
          ...read.decisions,
        ]);
        setRuns((shown) => ({ ...shown, ...read.runs }));
        markRead(next);
        if (behind) void load();
      } catch {
        if (isCurrent()) void load(true);
      }
    },
    [load, markRead, reactions, readThread, revisionOf],
  );

  // A message that saved while a later step failed. Try again reloads the
  // conversation it saved in, while this lane still shows it.
  const reportUnshown = useCallback(
    (words: string, failure: string) => {
      const current = token.current;
      onError(words, failure, () => {
        if (current === token.current) void load(true);
      });
    },
    [load, onError],
  );

  const applyResolvedDecisions = useCallback((resolved: readonly ChatDecisionRecord[]) => {
    if (resolved.length === 0) return;
    const byId = new Map(resolved.map((entry) => [entry.messageId, entry]));
    setDecisions((existing) => existing.map((entry) => byId.get(entry.messageId) ?? entry));
  }, []);

  // An answer whose reply saved while one or more questions stayed open.
  // Try again marks every remaining question answered with that reply, while
  // this lane still shows it, and never posts the reply again.
  const reportStillOpen = useCallback(
    (
      words: string,
      failure: unknown,
      answers: readonly {
        threadId: string;
        messageId: string;
        resolvedByMessageId: string;
        chosenOption?: string;
      }[],
    ) => {
      if (answers.length === 0) return;
      const current = token.current;
      const report = (cause: unknown, pending: typeof answers) =>
        onError(words, cause, () => {
          if (current !== token.current) return;
          void (async () => {
            const resolved: ChatDecisionRecord[] = [];
            const remaining: (typeof answers)[number][] = [];
            let lastError: unknown;
            for (const entry of pending) {
              try {
                const { resolved: done } = await bridge().resolveChatDecision({
                  workspaceId,
                  ...entry,
                });
                resolved.push(done);
              } catch (error) {
                remaining.push(entry);
                lastError = error;
              }
            }
            if (current !== token.current) return;
            applyResolvedDecisions(resolved);
            if (resolved.length > 0) void load(true);
            if (remaining.length > 0) report(lastError, remaining);
          })();
        });
      report(failure, answers);
    },
    [applyResolvedDecisions, load, onError, workspaceId],
  );

  const viewCache = useRef(props.viewCache);
  viewCache.current = props.viewCache;
  useEffect(() => {
    const shown = viewCache.current?.lanes.get(channelId);
    setLaneIds(shown?.laneIds ?? []);
    setPostThreadIds(shown?.postThreadIds ?? []);
    setMessages(shown?.messages ?? []);
    setDecisions(shown?.decisions ?? []);
    setRuns(shown?.runs ?? {});
    setShownFor(shown ? channelId : null);
    ownText.set("");
    setOwnPoll(null);
    setSending(false);
    setDispatch(null);
    setStopping(false);
    setRetrying(false);
    setResuming(false);
    setFirstUnreadMessageId(null);
    setFailed(false);
    setGone(false);
    reported.current = false;
    paintedRevision.current = null;
    setLoading(!shown);
    return () => {
      token.current += 1;
    };
  }, [channelId, workspaceId]);

  // Keep what this conversation shows, including the user's own sends, so its
  // tab can show it again at once. An empty one isn't kept: its first send
  // starts the conversation, so it waits for a read that might find one started.
  useEffect(() => {
    if (shownFor !== channelId || !viewCache.current) return;
    if (laneIds.length === 0) {
      viewCache.current.lanes.delete(channelId);
      return;
    }
    keepChatView(viewCache.current.lanes, channelId, {
      laneIds,
      postThreadIds,
      messages,
      decisions,
      runs,
    });
  }, [channelId, decisions, laneIds, messages, postThreadIds, runs, shownFor]);

  useEffect(() => {
    void load();
    return () => {
      loadSequence.current += 1;
    };
  }, [load, props.revision]);

  const judged = useRef(focusMessageId);
  useEffect(() => {
    const asked = focusMessageId !== judged.current;
    judged.current = focusMessageId;
    if (!asked || focusMessageId === undefined) return;
    landed.current = null;
    setGone(false);
    void load(true);
  }, [focusMessageId, load]);

  const readAgain = () => {
    setLoading(shownFor !== channelId);
    reported.current = false;
    void load(true);
  };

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

  // A resume puts requests back to waiting on the busy agent, and no
  // activity says so, so the lane reads its dispatch again.
  const dispatchPaused = props.dispatchPaused === true;
  const wasPaused = useRef(dispatchPaused);
  useEffect(() => {
    const resumed = wasPaused.current && !dispatchPaused;
    wasPaused.current = dispatchPaused;
    if (resumed) void load();
  }, [dispatchPaused, load]);

  useEffect(() => {
    let queued = false;
    let active = true;
    const unsubscribe = bridge().onWorkspaceActivity((event) => {
      if ((event.workspaceId !== undefined && event.workspaceId !== workspaceId) || queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (active) void load();
      });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [load, workspaceId]);

  const pending = usePendingSends();
  const conversation = `group:${channelId}`;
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
      target: threadId
        ? { to: "chat", thread: threadId, channel: channelId }
        : { to: "chat-channel", channel: channelId },
    });
    text.set("");
    setPoll(null);
    listRef.current?.scrollToEnd();
  }, [channelId, conversation, pending, poll, props.locked, setPoll, text, threadId]);
  usePendingSaved((saved) => {
    const rootId = saved.conversation.startsWith("reply:") ? saved.conversation.slice(6) : null;
    if (saved.conversation !== conversation && !messages.some((each) => each.id === rootId)) return;
    if (saved.thread) setLaneIds((ids) => (ids.length > 0 ? ids : [saved.threadId]));
    const message =
      saved.message && rootId ? { ...saved.message, parentMessageId: rootId } : saved.message;
    if (message)
      setMessages((existing) =>
        existing.some((each) => each.id === message.id) ? existing : [...existing, message],
      );
    void rereadThread(saved.threadId);
  });

  // A reply goes under the message the thread hangs from. A reply to an
  // earlier post goes on in that post. A reply after Answer answers its question.
  const answerInReply = useCallback(
    async (rootId: string, body: string, answers: string) => {
      const root = messages.find((message) => message.id === rootId)?.threadId;
      const post = root !== undefined && postThreadIds.includes(root) ? root : undefined;
      const target = root ?? threadId;
      if (!target || props.locked) return false;
      const current = token.current;
      try {
        const references = extractChatFileReferences(body);
        const result = await bridge().sendChatMessage({
          workspaceId,
          threadId: target,
          body,
          ...(post ? {} : { parentMessageId: rootId }),
          ...(references.length > 0 ? { fileReferences: references } : {}),
          resolves: [{ messageId: answers }],
        });
        if (current !== token.current) return false;
        if (!("failure" in result)) {
          if (result.waitsForTrust) props.onAgentWaitsForTrust?.(workspaceId);
          loadSequence.current += 1;
          const reply = post ? { ...result.message, parentMessageId: rootId } : result.message;
          setMessages((existing) =>
            existing.some((message) => message.id === reply.id) ? existing : [...existing, reply],
          );
          applyResolvedDecisions(result.resolved ?? []);
        }
        const resolveFailure = result.resolveFailures?.[0];
        if (answers && resolveFailure) {
          reportStillOpen(
            "Sent your reply. dohc could not mark the question answered.",
            resolveFailure.failure,
            [
              {
                threadId: target,
                messageId: answers,
                resolvedByMessageId: result.message.id,
              },
            ],
          );
        } else if ("failure" in result)
          reportUnshown("Sent your reply. dohc could not show it yet.", result.failure);
        void load(true);
        return true;
      } catch (error) {
        if (current === token.current)
          onError(ipcErrorMessage(error, "dohc could not send that reply."), error);
        return false;
      }
    },
    [
      applyResolvedDecisions,
      load,
      messages,
      onError,
      postThreadIds,
      props.locked,
      props.onAgentWaitsForTrust,
      reportStillOpen,
      reportUnshown,
      threadId,
      workspaceId,
    ],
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
        const result = await bridge().sendChatMessage({
          workspaceId,
          threadId: input.threadId,
          body: input.body,
          ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
          ...(references.length > 0 ? { fileReferences: references } : {}),
          resolves: [...input.resolves],
        });
        if (current !== token.current) return false;
        input.onSaved?.();
        if (!("failure" in result)) {
          if (result.waitsForTrust) props.onAgentWaitsForTrust?.(workspaceId);
          loadSequence.current += 1;
          listRef.current?.scrollToEnd();
          setMessages((existing) =>
            existing.some((message) => message.id === result.message.id)
              ? existing
              : [...existing, result.message],
          );
          applyResolvedDecisions(result.resolved ?? []);
        }
        if (result.resolveFailures && result.resolveFailures.length > 0) {
          const choiceById = new Map(
            input.resolves.map((entry) => [entry.messageId, entry.chosenOption]),
          );
          reportStillOpen(
            input.words.stillOpen,
            result.resolveFailures[0]!.failure,
            result.resolveFailures.map((failed) => {
              const chosenOption = choiceById.get(failed.messageId);
              return {
                threadId: input.threadId,
                messageId: failed.messageId,
                resolvedByMessageId: result.message.id,
                ...(chosenOption !== undefined ? { chosenOption } : {}),
              };
            }),
          );
        } else if ("failure" in result) {
          reportUnshown(input.words.unshown, result.failure);
        }
        return true;
      } catch (error) {
        if (current === token.current) onError(ipcErrorMessage(error, input.words.failed), error);
        return false;
      } finally {
        if (current === token.current) {
          setSending(false);
          void load(true);
        }
      }
    },
    [
      applyResolvedDecisions,
      load,
      loading,
      onError,
      props.locked,
      props.onAgentWaitsForTrust,
      reportStillOpen,
      reportUnshown,
      sending,
      workspaceId,
    ],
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
      const current = token.current;
      const result = await bridge().sendChatMessage({
        workspaceId,
        threadId: target,
        body: input.body,
        ...(parentMessageId ? { parentMessageId } : {}),
        ...(input.resolves ? { resolves: [{ messageId: asked.id }] } : {}),
        ...(input.attach || !input.resolves
          ? { fileReferences: [{ path: input.attach ?? path }] }
          : {}),
      });
      if (current !== token.current) return;
      // A reply that saved is not posted again, so this does not throw for it.
      if (!("failure" in result)) {
        loadSequence.current += 1;
        setMessages((existing) =>
          existing.some((message) => message.id === result.message.id)
            ? existing
            : [...existing, result.message],
        );
        applyResolvedDecisions(result.resolved ?? []);
      }
      const resolveFailure = result.resolveFailures?.[0];
      if (resolveFailure)
        onError(
          ipcErrorMessage(resolveFailure.failure, "dohc could not mark this message answered."),
          resolveFailure.failure,
        );
      else if ("failure" in result)
        reportUnshown("Sent your reply. dohc could not show it yet.", result.failure);
      void load(true);
    },
    [applyResolvedDecisions, load, onError, postThreadIds, reportUnshown, workspaceId],
  );

  const liveRunId = dispatch?.liveRunId ?? null;
  const resumeDispatch = useCallback(
    async (targetThreadId?: string) => {
      if (props.locked || resuming) return;
      const current = token.current;
      setResuming(true);
      try {
        await (targetThreadId
          ? bridge().resumeThreadDispatch({ workspaceId, threadId: targetThreadId })
          : bridge().setChatDispatchPaused({ paused: false }));
        if (targetThreadId && current === token.current) void load();
      } catch (error) {
        if (current === token.current)
          onError(
            targetThreadId
              ? ipcErrorMessage(error, "dohc could not resume agent replies.")
              : withErrorWords("dohc could not resume agent replies on this computer.", error),
            error,
          );
      } finally {
        if (current === token.current) setResuming(false);
      }
    },
    [load, onError, props.locked, resuming, workspaceId],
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
    if (liveRunId === null || stopping) return;
    const current = token.current;
    setStopping(true);
    try {
      await bridge().stopAgentRun({ workspaceId, runId: liveRunId });
      if (current !== token.current) return;
      // Stop leaves with the strip, so the reader goes on in the composer.
      composerHandle.current?.focus();
      void load();
    } catch (error) {
      if (current === token.current)
        onError(ipcErrorMessage(error, "dohc could not stop this agent run."), error);
    } finally {
      if (current === token.current) setStopping(false);
    }
  }, [liveRunId, load, onError, stopping, workspaceId]);

  // Try again on an eligible failed run puts its request back in
  // line. The failure's own Try again only asks again: the run's update
  // refreshes the conversation.
  const failedRun = dispatch?.failedRun ?? null;
  const [retrying, setRetrying] = useState(false);
  const retryRun = useCallback(async () => {
    if (!failedRun?.retryable || retrying || threadId === null) return;
    const current = token.current;
    const input = { workspaceId, threadId, runId: failedRun.runId };
    const failed = (error: unknown) =>
      withErrorWords(`dohc could not start ${props.agentName ?? "your agent"}'s run again.`, error);
    setRetrying(true);
    try {
      await bridge().retryStoppedRun(input);
      if (current === token.current) void load();
    } catch (error) {
      if (current !== token.current) return;
      const again = () =>
        void bridge()
          .retryStoppedRun(input)
          .catch((retryError: unknown) => onError(failed(retryError), retryError, again));
      onError(failed(error), error, again);
    } finally {
      if (current === token.current) setRetrying(false);
    }
  }, [failedRun, load, onError, props.agentName, retrying, threadId, workspaceId]);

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
  const reactionViews = reactionThreads.map((id) => reactions.view(id));
  const viewerAuthorId = reactionViews.find((view) => view.viewerAuthorId)?.viewerAuthorId ?? "";
  // Only a Group's messages can be deleted: not General's, an agent's or a DM's.
  const messageDelete = useMessageDelete({
    workspaceId,
    viewerAuthorId,
    enabled: isWorkspaceGroup(props.channel.wireId ?? null, props.channel.kind),
  });
  const reactionControls: ChatReactionControls | undefined =
    reactionViews.length > 0
      ? {
          // One thread keeps its list as it is, so rows only redraw on a change.
          reactions:
            reactionViews.length === 1
              ? reactionViews[0]!.reactions
              : reactionViews.flatMap((view) => view.reactions),
          viewerAuthorId,
          readOnly: props.locked,
          onToggle: (input) => {
            const target = messages.find((message) => message.id === input.messageId)?.threadId;
            if (!viewerAuthorId || !target) return;
            reactions.toggle({ ...input, threadId: target, viewerAuthorId, onError });
          },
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
              onResume={() => void resumeDispatch(message.threadId)}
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
                onResume={() => void resumeDispatch(pausedLaneThreadId)}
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
              onResume={() => void resumeDispatch()}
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
