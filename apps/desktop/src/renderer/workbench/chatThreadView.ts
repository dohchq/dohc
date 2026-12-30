import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { compareMessageOrder } from "@dohc/workspace-contracts/chat-order";
import {
  CHAT_DISPATCH_POST_THREADS_MAX,
  type ChatAttachmentRecord,
  type ChatDecisionRecord,
  type ChatDispatchStateForThreadResult,
  type ChatMessageRecord,
  type ChatReactionRecord,
  type ChatRunRecord,
  type DohcDesktopBridge,
  type SendChatMessagePayload,
  type SendChatMessageResult,
} from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { useSeenWidget } from "../canvas/seen";
import { ipcErrorMessage } from "../ipcError";
import { textHash } from "../textHash";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { keepChatView, type ChatViewCache } from "./chatViewCache";
import { useReactions, type ReactionRead, type ReactionStore } from "./reactionStore";

// What a thread view reads from main and asks it to do. The desktop bridge is
// the adapter in the app; tests install chatThreadView.testHarness's
// in-memory chat in its place.
export type ChatThreadPort = Pick<
  DohcDesktopBridge,
  | "listChannelThreads"
  | "getChatThreadRevision"
  | "listChatMessages"
  | "listChatReactions"
  | "listChatThreadDecisions"
  | "listChatThreadAttachments"
  | "chatRunRecordsForThread"
  | "chatDispatchStateForThread"
  | "markChatThreadRead"
  | "stopAgentRun"
  | "resumeThreadDispatch"
  | "setChatDispatchPaused"
  | "retryStoppedRun"
  | "sendChatMessage"
  | "resolveChatDecision"
  | "onWorkspaceActivity"
>;

// A reply sent at once, never through the pending sends, which may mark
// questions answered.
export type ChatThreadAnswer = Omit<SendChatMessagePayload, "workspaceId" | "sessionKey">;

// Captured at send time so a Room can keep a partial result after it unmounts.
export type TrackAnswer = (
  send: ChatThreadAnswer,
  history?: readonly ChatMessageRecord[],
) => ((result: SendChatMessageResult | null) => void) | null;

// What an answer's notices say.
export interface ChatThreadAnswerWords {
  // The reply saved and a question stayed open. Try again marks it answered
  // and never posts the reply again.
  stillOpen: string;
  // The reply saved and could not show yet. Try again reads again.
  unshown: string;
  // Nothing saved. Without it a failed send rejects, for a caller that
  // offers its own Try again.
  failed?: string;
}

// A conversation: a Group's chat lane, an agent DM with its earlier posts, or
// one post.
export type ChatThreadScope = { lane: string; withPosts: boolean } | { post: string };

// What a conversation shows, and what its tab keeps to show again at once.
export interface ChatThreadShown {
  // Its threads, oldest first. A new message goes in the first.
  laneIds: readonly string[];
  postThreadIds: readonly string[];
  // In conversation order.
  messages: ChatMessageRecord[];
  decisions: ChatDecisionRecord[];
  // A post's files. A lane shows each message's own.
  attachments: ChatAttachmentRecord[];
  runs: Readonly<Record<string, ChatRunRecord>>;
}

// A saved send, as a pending send or a reply reports it. `thread` marks the
// conversation `threadId` the send started.
export interface ChatThreadSaved {
  threadId?: string;
  thread?: unknown;
  message?: ChatMessageRecord;
  decisions?: readonly ChatDecisionRecord[];
}

export interface ChatThreadView {
  // The newest read, else what the tab last showed, with the saved sends no
  // later read has covered.
  shown: ChatThreadShown | null;
  // Nothing to show yet.
  loading: boolean;
  // The newest read failed. It stays failed while a read runs again.
  failed: boolean;
  // The message a focus asked for, when a read that began after the ask
  // did not hold it.
  gone: string | null;
  firstUnreadMessageId: string | null;
  // Never kept with the tab: null until this view's first read.
  dispatch: ChatDispatchStateForThreadResult | null;
  // Reads again past the revision check. A thread id reads only that thread.
  refresh: (threadId?: string) => Promise<void>;
  // Try again on a failed read: a new failure reports again.
  readAgain: () => void;
  show: (saved: ChatThreadSaved) => void;
  // True when the run stopped and this view is still open.
  stop: () => Promise<boolean>;
  // Without a thread: agent replies on this computer.
  resume: (threadId?: string) => Promise<void>;
  retryRun: () => Promise<void>;
  // Sends a reply once, even after the view closed, and never again. True
  // when it saved. Only while the view still shows the conversation it was
  // sent from, in the same visit, does it show the reply, say what failed
  // and read again.
  answer: (send: ChatThreadAnswer, words: ChatThreadAnswerWords) => Promise<boolean>;
  busy: { stopping: boolean; resuming: boolean; retrying: boolean };
  reactions: {
    reactions: ChatReactionRecord[];
    viewerAuthorId: string;
    toggle: (input: { messageId: string; emoji: string; nextState: "added" | "removed" }) => void;
  };
}

type ReadMark = { threadId: string; upToSequence: number };

interface LaneRead extends ChatThreadShown {
  dispatch: ChatDispatchStateForThreadResult | null;
  firstUnreadMessageId: string | null;
  // What the next read compares to skip reading content again.
  laneKey: string;
  revisions: string;
  postsKey: string;
  liveRunId: string | null;
  // Per thread, the saved-send clock when its content read began.
  readAt: Readonly<Record<string, number>>;
  // New after each content read: what it read up to.
  laneMarks: readonly ReadMark[];
  postMarks: readonly ReadMark[];
  reacted: readonly ReactionRead[];
  focus: { asked: string; found: boolean } | null;
  // The host's reads version when a lane's messages were read.
  version?: number;
}

// The last read of each lane a host showed, by workspace and conversation. One
// opened again shows its read once a check finds nothing changed, so an
// earlier version of it never shows.
export interface ChatThreadReads {
  lanes: Map<string, LaneRead>;
  // Whose each message is and its colour change with the account and the
  // workspace's server, and no revision says so. This moves with them, and a
  // read from an earlier version is never kept.
  version: number;
}

export const emptyChatThreadReads = (): ChatThreadReads => ({ lanes: new Map(), version: 0 });

// `linked`: the workspace has a server, which names its people.
export function useChatThreadReads(linked: boolean): ChatThreadReads {
  const [reads] = useState(emptyChatThreadReads);
  // In the commit where a Room begins its first read, so no change falls between.
  useLayoutEffect(() => {
    const drop = () => {
      reads.version += 1;
      reads.lanes.clear();
    };
    const stop = bridge().onCloudSessionChanged(drop);
    return () => {
      stop();
      // The workspace gained or lost its server.
      drop();
    };
  }, [reads, linked]);
  return reads;
}

interface Saved {
  at: number;
  threadId: string;
  started: boolean;
  message?: ChatMessageRecord;
  decisions: readonly ChatDecisionRecord[];
}

const NO_SAVED: readonly Saved[] = [];

// An earlier post shows as a thread hanging from its first message.
function postAsThread(messages: readonly ChatMessageRecord[]): ChatMessageRecord[] {
  const first = messages[0];
  if (!first) return [];
  return messages.map((message, at) =>
    at === 0 || message.parentMessageId ? message : { ...message, parentMessageId: first.id },
  );
}

function withSaved(base: ChatThreadShown | null, saved: readonly Saved[]): ChatThreadShown | null {
  if (saved.length === 0) return base;
  let laneIds = base?.laneIds ?? [];
  const started = saved.find((entry) => entry.started);
  if (laneIds.length === 0 && started) laneIds = [started.threadId];
  const messages = [...(base?.messages ?? [])];
  const known = new Set(messages.map((message) => message.id));
  const posts = new Set(base?.postThreadIds);
  for (const { message } of saved)
    if (message && !known.has(message.id)) {
      known.add(message.id);
      // A reply in an earlier post hangs from its first message, as a read shows it.
      const root =
        message.parentMessageId || !posts.has(message.threadId)
          ? undefined
          : messages.find((each) => each.threadId === message.threadId && !each.parentMessageId);
      messages.push(root ? { ...message, parentMessageId: root.id } : message);
    }
  const decided = new Map(
    saved.flatMap((entry) => entry.decisions.map((decision) => [decision.messageId, decision])),
  );
  const decisions = (base?.decisions ?? []).map((decision) => {
    const next = decided.get(decision.messageId);
    decided.delete(decision.messageId);
    return next ?? decision;
  });
  return {
    laneIds,
    postThreadIds: base?.postThreadIds ?? [],
    messages,
    decisions: [...decisions, ...decided.values()],
    attachments: base?.attachments ?? [],
    runs: base?.runs ?? {},
  };
}

// A fingerprint of each message with its question, and of each reaction under it. Whether a message
// was delivered, and to whom, is not part of it.
function itemsOf(shown: ChatThreadShown, reactions: ReactionStore): Record<string, string> {
  const items: Record<string, string> = {};
  const decided = new Map(shown.decisions.map((each) => [each.messageId, each]));
  const print = (...parts: unknown[]) => textHash(JSON.stringify(parts)).toString(36);
  for (const { id, body, deletedAtMs } of shown.messages) {
    const decision = decided.get(id);
    items[id] =
      deletedAtMs === undefined ? print(body, decision?.state, decision?.chosenOption) : "deleted";
  }
  for (const threadId of [...shown.laneIds, ...shown.postThreadIds]) {
    const view = reactions.view(threadId);
    for (const { messageId, emoji, authorId } of view.reactions)
      items[`${messageId}/${emoji}/${authorId === view.viewerAuthorId ? "me" : print(authorId)}`] =
        "";
  }
  return items;
}

// One conversation's thread view: its reads, their order, the tab's kept view,
// reactions, the agent's dispatch, read marks and run actions. Only the newest
// read of the open conversation changes it, so a slow answer for a
// conversation or workspace the user left never repaints the one they opened.
export function useChatThreadView(input: {
  workspaceId: string;
  // Null: nothing open, nothing read.
  scope: ChatThreadScope | null;
  viewCache?: ChatViewCache | null;
  // The host's last reads, for a conversation that unmounts while hidden.
  reads?: ChatThreadReads;
  // A new signed-in account reads again from nothing.
  accountKey?: string;
  // False while the reader's read is locked: nothing is marked read.
  markRead?: boolean;
  // False: workspace activity doesn't read again. The host calls refresh.
  live?: boolean;
  // Agent replies are paused on this computer. A resume reads again.
  computerPaused?: boolean;
  // A change reads again.
  revision?: number;
  // A new one reads past the revision check.
  focusMessageId?: string;
  // Try again on a failed run, when it cannot start again.
  retryWords: string;
  onError: (message: string, cause?: unknown, retry?: () => void) => void;
  onThreadRead?: () => void;
  // A question this view showed open, now answered.
  onResolved?: (decision: ChatDecisionRecord) => void;
  // An answer sent from here, as it shows.
  onAnswered?: (messageId: string) => void;
  onAnswering?: TrackAnswer;
}): ChatThreadView {
  const { workspaceId, onError, scope } = input;
  const open = scope !== null;
  const postId = scope && "post" in scope ? scope.post : null;
  const { lane: channelId, withPosts } =
    scope && "lane" in scope ? scope : { lane: "", withPosts: false };
  const signedIn = `${workspaceId}:${input.accountKey ?? ""}:`;
  const key = `${signedIn}${
    postId !== null ? `post:${postId}` : open ? `lane:${channelId}:${withPosts}` : "none"
  }`;
  const session = useWorkspaceSession();
  const reactions = useReactions();
  const widget = useSeenWidget();
  const callbacks = {
    widget,
    reactions,
    onError,
    onThreadRead: input.onThreadRead,
    onResolved: input.onResolved,
    onAnswered: input.onAnswered,
    onAnswering: input.onAnswering,
  };
  const latest = useRef(callbacks);
  latest.current = callbacks;
  const focus = useRef(input.focusMessageId);
  focus.current = input.focusMessageId;
  // Stamps saved sends, and each content read with when it began.
  const clock = useRef(0);
  // What the next read asks for. `whole` holds while a whole read has not landed.
  const wanted = useRef<{ force: boolean; thread?: string; whole: boolean }>({
    force: false,
    whole: false,
  });
  const base = useRef<LaneRead | undefined>(undefined);
  const keptReads = input.reads;

  const query = useWorkspaceQuery<LaneRead>(session, {
    key,
    manual: !open,
    load: async (signal) => {
      const desktop = bridge();
      const start = clock.current;
      const ask = wanted.current;
      const thread = ask.thread;
      ask.thread = undefined;
      const force = ask.force;
      const previous = base.current;
      const askedFor = focus.current;
      const version = keptReads?.version;
      // What this read answers, unless a newer one dropped it. The next read
      // compares with it even before it paints.
      const landed = (value: LaneRead) => {
        if (!signal.aborted) {
          ask.force = false;
          ask.whole = false;
          base.current = value;
        }
        return value;
      };
      // Without an agent's runs the chat still shows.
      const readRuns = (id: string) =>
        desktop
          .chatRunRecordsForThread({ workspaceId, threadId: id })
          .then((read) => read.runs)
          .catch(() => ({}));
      const readThread = async (id: string) => {
        const [page, reacted, polled, runs, filed] = await Promise.all([
          desktop.listChatMessages({ workspaceId, threadId: id }),
          desktop.listChatReactions({ workspaceId, threadId: id }),
          desktop.listChatThreadDecisions({ workspaceId, threadId: id }),
          readRuns(id),
          id === postId ? desktop.listChatThreadAttachments({ workspaceId, threadId: id }) : null,
        ]);
        return {
          id,
          messages: page.messages,
          reacted,
          decisions: polled.decisions,
          attachments: filed?.attachments ?? [],
          runs,
        };
      };

      const judged = (messages: readonly ChatMessageRecord[]) =>
        askedFor === undefined
          ? null
          : { asked: askedFor, found: messages.some((message) => message.id === askedFor) };

      // A post reads whole every time, and can't show without its dispatch.
      if (postId !== null) {
        const ticket = latest.current.reactions.ticket();
        const [read, dispatch] = await Promise.all([
          readThread(postId),
          desktop.chatDispatchStateForThread({ workspaceId, threadId: postId }),
        ]);
        return landed({
          laneIds: [postId],
          postThreadIds: [],
          messages: read.messages,
          decisions: read.decisions,
          attachments: read.attachments,
          runs: read.runs,
          dispatch,
          firstUnreadMessageId: null,
          laneKey: postId,
          revisions: "",
          postsKey: "",
          liveRunId: dispatch.liveRunId,
          readAt: { [postId]: start },
          laneMarks: [],
          postMarks: [{ threadId: postId, upToSequence: read.messages.length }],
          reacted: [{ threadId: postId, ...read.reacted, ticket }],
          focus: judged(read.messages),
        });
      }

      // One thread after a send, unless a whole read was dropped for it.
      const at = thread === undefined ? -1 : (previous?.laneIds.indexOf(thread) ?? -1);
      if (thread !== undefined && previous && at >= 0 && !ask.whole) {
        try {
          const ticket = latest.current.reactions.ticket();
          const { revision } = await desktop.getChatThreadRevision({
            workspaceId,
            threadId: thread,
          });
          const read = await readThread(thread);
          return landed({
            ...previous,
            revisions: previous.revisions
              .split("|")
              .map((each, index) => (index === at ? String(revision) : each))
              .join("|"),
            messages: [
              ...previous.messages.filter((each) => each.threadId !== thread),
              ...read.messages,
            ].sort(compareMessageOrder),
            decisions: [
              ...previous.decisions.filter((each) => each.threadId !== thread),
              ...read.decisions,
            ],
            runs: { ...previous.runs, ...read.runs },
            readAt: { ...previous.readAt, [thread]: start },
            laneMarks: previous.laneMarks.map((mark) =>
              mark.threadId === thread
                ? { threadId: thread, upToSequence: read.messages.length }
                : mark,
            ),
            reacted: [{ threadId: thread, ...read.reacted, ticket }],
            focus: null,
          });
        } catch {
          // The whole conversation reads instead.
        }
      }

      ask.whole = true;
      const [listed, listedPosts] = await Promise.all([
        desktop.listChannelThreads({ workspaceId, channelId, lane: "chat" }),
        withPosts ? desktop.listChannelThreads({ workspaceId, channelId, lane: "posts" }) : null,
      ]);
      const lane = [...listed.threads].sort(compareMessageOrder);
      const laneIds = lane.map((each) => each.id);
      const laneKey = laneIds.join("|");
      const posts = listedPosts?.threads ?? [];
      const postsKey = posts
        .map((post) => `${post.id}:${post.updatedAtMs}:${post.messageCount}`)
        .join("|");
      if (lane.length === 0 && posts.length === 0)
        return landed({
          laneIds: [],
          postThreadIds: [],
          messages: [],
          decisions: [],
          attachments: [],
          runs: {},
          dispatch: null,
          firstUnreadMessageId: null,
          laneKey,
          revisions: "",
          postsKey,
          liveRunId: null,
          readAt: {},
          laneMarks: [],
          postMarks: [],
          reacted: [],
          focus: judged([]),
        });
      // Read the watermark before content so a concurrent write cannot be
      // remembered as painted until its content has actually been loaded.
      // A run can start or end without a new message, so the dispatch is
      // read on every pass. Without it the lane shows no Stop, not no chat.
      // A reply to an earlier post can wait for the agent too, so the one
      // read covers the posts.
      const postIds = posts.slice(0, CHAT_DISPATCH_POST_THREADS_MAX).map((post) => post.id);
      const laneRest = laneIds.slice(1, CHAT_DISPATCH_POST_THREADS_MAX + 1);
      const [revisionList, dispatch] = await Promise.all([
        Promise.all(
          laneIds.map((id) =>
            desktop
              .getChatThreadRevision({ workspaceId, threadId: id })
              .then((read) => read.revision),
          ),
        ),
        desktop
          .chatDispatchStateForThread({
            workspaceId,
            threadId: laneIds[0] ?? null,
            ...(postIds.length > 0 ? { postThreadIds: postIds } : {}),
            ...(laneRest.length > 0 ? { laneThreadIds: laneRest } : {}),
          })
          .catch(() => null),
      ]);
      const revisions = revisionList.join("|");
      const liveRunId = dispatch?.liveRunId ?? null;
      const unchanged = (read: LaneRead) =>
        !force &&
        askedFor === undefined &&
        read.laneKey === laneKey &&
        read.revisions === revisions &&
        read.postsKey === postsKey &&
        read.liveRunId === liveRunId &&
        // A run stops being live before its end is saved, so one read in
        // between shows it with no end; read again until the end is there.
        !Object.values(read.runs).some(
          (run) => run.endedAtMs === undefined && run.runId !== liveRunId,
        );
      // Opened again with nothing unread, so there's no New divider to place.
      const kept = previous ? undefined : keptReads?.lanes.get(key);
      if (kept && unchanged(kept) && [...lane, ...posts].every((each) => each.unreadCount === 0))
        return landed({
          ...kept,
          // A reply can be linked to its run late, and no revision says so.
          runs: Object.assign(
            {},
            ...(await Promise.all([...lane, ...posts].map((each) => readRuns(each.id)))),
          ),
          dispatch,
          firstUnreadMessageId: null,
          readAt: Object.fromEntries(Object.keys(kept.readAt).map((id) => [id, start])),
          focus: null,
        });
      if (previous && unchanged(previous))
        // Nothing to show changed, so the view keeps what it holds and
        // doesn't render. A lane mark that failed tries again with a read
        // that shows the same, so that read still lands as a new one.
        return landed(
          previous.focus === null &&
            !markedLane.current?.failed &&
            JSON.stringify(previous.dispatch) === JSON.stringify(dispatch)
            ? previous
            : { ...previous, dispatch, focus: null },
        );
      const ticket = latest.current.reactions.ticket();
      const reads = await Promise.all([
        ...lane.map((each) => readThread(each.id)),
        ...posts.map((post) => readThread(post.id)),
      ]);
      const laneReads = reads.slice(0, lane.length);
      const postReads = reads.slice(lane.length);
      // The earliest message the reader had not seen when the conversation
      // opened, in any of its threads.
      const firstUnread =
        lane.length > 0 && previous?.laneKey !== laneKey
          ? (lane
              .flatMap((each, index) => {
                const unread = laneReads[index]?.messages[each.lastReadSequence];
                return each.unreadCount > 0 && unread ? [unread] : [];
              })
              .sort(compareMessageOrder)[0]?.id ?? null)
          : (previous?.firstUnreadMessageId ?? null);
      const messages = [
        ...postReads.flatMap((read) => postAsThread(read.messages)),
        ...laneReads.flatMap((read) => read.messages),
      ].sort(compareMessageOrder);
      return landed({
        laneIds,
        postThreadIds: posts.map((post) => post.id),
        messages,
        decisions: reads.flatMap((read) => read.decisions),
        attachments: [],
        runs: Object.assign({}, ...reads.map((read) => read.runs)),
        dispatch,
        firstUnreadMessageId: firstUnread,
        laneKey,
        revisions,
        postsKey,
        liveRunId,
        readAt: Object.fromEntries(reads.map((read) => [read.id, start])),
        laneMarks: laneReads.map((read) => ({
          threadId: read.id,
          upToSequence: read.messages.length,
        })),
        // A post shown here is read: there's nowhere else to open it.
        postMarks: posts.flatMap((post, index) => {
          const read = postReads[index];
          return post.unreadCount > 0 && read
            ? [{ threadId: post.id, upToSequence: read.messages.length }]
            : [];
        }),
        reacted: reads.map((read) => ({ threadId: read.id, ...read.reacted, ticket })),
        focus: judged(messages),
        version,
      });
    },
  });
  const value = query.value;
  // The owner of this view's reads, null once the view closes. An answer for
  // an earlier one is dropped.
  const owner = useRef<(() => Promise<void>) | null>(query.retry);
  if (owner.current !== query.retry) base.current = value;
  owner.current = query.retry;
  useEffect(() => {
    owner.current = query.retry;
    return () => {
      owner.current = null;
    };
  }, [query.retry]);

  const read = useCallback(
    (force: boolean, thread?: string) => {
      if (!open) return Promise.resolve();
      if (force) wanted.current.force = true;
      wanted.current.thread = thread;
      return query.retry();
    },
    [open, query.retry],
  );
  const refresh = useCallback((threadId?: string) => read(true, threadId), [read]);

  // What the tab last showed, until the first read lands.
  const kept = (cache: ChatViewCache | null | undefined) =>
    (postId !== null ? cache?.threads.get(postId) : cache?.lanes.get(channelId)) ?? null;
  const [restored, setRestored] = useState(() => ({ key, view: kept(input.viewCache) }));
  let restoredView = restored.view;
  if (restored.key !== key) {
    restoredView = kept(input.viewCache);
    setRestored({ key, view: restoredView });
  }

  // A just-started post keeps its first message as it opens from nothing open.
  const carry = useCallback(
    (current: { key: string; entries: readonly Saved[] }) =>
      current.key === key
        ? current.entries
        : postId !== null && current.key === `${signedIn}none`
          ? current.entries.filter((entry) => entry.threadId === postId)
          : NO_SAVED,
    [key, postId, signedIn],
  );
  const [saved, setSaved] = useState<{ key: string; entries: readonly Saved[] }>({
    key,
    entries: NO_SAVED,
  });
  const entries = useMemo(() => carry(saved), [carry, saved]);
  const show = useCallback(
    (input: ChatThreadSaved) => {
      const at = ++clock.current;
      const next: Saved[] = [];
      const threadId = input.message?.threadId ?? input.threadId;
      if (threadId !== undefined && (input.message || input.thread))
        next.push({
          at,
          threadId,
          started: input.thread !== undefined,
          ...(input.message ? { message: input.message } : {}),
          decisions: [],
        });
      for (const threadId of new Set(input.decisions?.map((decision) => decision.threadId)))
        next.push({
          at,
          threadId,
          started: false,
          decisions: input.decisions!.filter((decision) => decision.threadId === threadId),
        });
      if (next.length === 0) return;
      setSaved((current) => ({ key, entries: [...carry(current), ...next] }));
    },
    [carry, key],
  );
  // A read that began after a saved send covers it.
  const covered = useCallback(
    (entry: Saved) => value !== undefined && (value.readAt[entry.threadId] ?? -1) >= entry.at,
    [value],
  );
  useEffect(() => {
    setSaved((current) => {
      const carried = carry(current);
      return current.key === key && !carried.some(covered)
        ? current
        : { key, entries: carried.filter((entry) => !covered(entry)) };
    });
  }, [carry, covered, key]);
  const shown = useMemo(
    () =>
      withSaved(
        value ?? restoredView,
        entries.filter((entry) => !covered(entry)),
      ),
    [covered, entries, restoredView, value],
  );

  // What an answer finds when it lands, or when its notice's Try again runs.
  const now = useRef({ session, key, show, refresh, shown });
  now.current = { session, key, show, refresh, shown };
  const answer = useCallback(
    async (send: ChatThreadAnswer, words: ChatThreadAnswerWords) => {
      if (!open) return false;
      const from = { session, key };
      const here = () =>
        owner.current !== null &&
        now.current.session === from.session &&
        now.current.key === from.key;
      const finish = send.resolves?.length
        ? latest.current.onAnswering?.(send, now.current.shown?.messages)
        : undefined;
      if (finish === null) return false;
      let result: SendChatMessageResult;
      const sent = latest.current.widget;
      const end = sent?.writing();
      try {
        result = await bridge().sendChatMessage({ workspaceId, ...send });
        const open = new Set(result.resolveFailures?.map((each) => each.messageId));
        const resolved = send.resolves?.map((each) => each.messageId) ?? [];
        sent?.mine(result.message.id, ...resolved.filter((id) => !open.has(id)));
      } catch (error) {
        finish?.(null);
        if (words.failed === undefined) throw error;
        if (here()) latest.current.onError(ipcErrorMessage(error, words.failed), error);
        return false;
      } finally {
        end?.([]);
      }
      finish?.(result);
      if (!here()) return true;
      // Shows what saved, then tells the host each question it had shown open.
      const settle = (saved: ChatThreadSaved, resolved: readonly ChatDecisionRecord[]) => {
        const asked = new Set(
          now.current.shown?.decisions.flatMap((each) =>
            each.state === "open" ? [each.messageId] : [],
          ),
        );
        now.current.show({ ...saved, decisions: [...(saved.decisions ?? []), ...resolved] });
        for (const decision of resolved)
          if (asked.has(decision.messageId)) latest.current.onResolved?.(decision);
      };
      if (!("failure" in result)) {
        settle(
          { message: result.message, decisions: result.decision ? [result.decision] : [] },
          result.resolved ?? [],
        );
        latest.current.onAnswered?.(result.message.id);
      }
      const chosen = new Map(send.resolves?.map((each) => [each.messageId, each.chosenOption]));
      const stillOpen = (result.resolveFailures ?? []).map(({ messageId }) => {
        const chosenOption = chosen.get(messageId);
        return {
          workspaceId,
          threadId: send.threadId,
          messageId,
          resolvedByMessageId: result.message.id,
          ...(chosenOption !== undefined ? { chosenOption } : {}),
        };
      });
      // Try again marks each question still open answered with the reply.
      const report = (cause: unknown, pending: typeof stillOpen) =>
        latest.current.onError(words.stillOpen, cause, () => {
          if (!here()) return;
          void (async () => {
            const resolved: ChatDecisionRecord[] = [];
            const remaining: typeof stillOpen = [];
            let lastError: unknown;
            for (const entry of pending) {
              const end = sent?.writing();
              try {
                resolved.push((await bridge().resolveChatDecision(entry)).resolved);
                sent?.mine(entry.messageId);
              } catch (error) {
                remaining.push(entry);
                lastError = error;
              } finally {
                end?.([]);
              }
            }
            if (!here()) return;
            settle({}, resolved);
            if (resolved.length > 0) void now.current.refresh();
            if (remaining.length > 0) report(lastError, remaining);
          })();
        });
      if (stillOpen.length > 0) report(result.resolveFailures![0]!.failure, stillOpen);
      else if ("failure" in result)
        latest.current.onError(words.unshown, result.failure, () => {
          if (here()) void now.current.refresh();
        });
      void now.current.refresh();
      return true;
    },
    [key, open, session, workspaceId],
  );

  // Keep what this conversation shows, including the user's own sends, so its
  // tab can show it again at once. An empty one isn't kept: a lane's first send
  // starts the conversation, so it waits for a read that might find one started.
  const viewCache = useRef(input.viewCache);
  viewCache.current = input.viewCache;
  useEffect(() => {
    const views = postId !== null ? viewCache.current?.threads : viewCache.current?.lanes;
    const id = postId ?? channelId;
    if (!views || !shown || !open) return;
    if ((postId !== null ? shown.messages : shown.laneIds).length === 0) views.delete(id);
    else
      keepChatView(views, id, {
        laneIds: shown.laneIds,
        postThreadIds: shown.postThreadIds,
        messages: shown.messages,
        decisions: shown.decisions,
        attachments: shown.attachments,
        runs: shown.runs,
      });
  }, [channelId, open, postId, shown]);

  useEffect(() => {
    if (!keptReads || value?.version !== keptReads.version) return;
    // An automation's message links to its Collection's folder, which can move
    // without a word to this window. Only a new read finds it.
    if (value.messages.some((message) => message.automation)) return;
    keepChatView(keptReads.lanes, key, value);
  }, [key, keptReads, value]);

  // Reactions paint with the read that listed them.
  const reacted = value?.reacted;
  useLayoutEffect(() => {
    if (reacted && reacted.length > 0) reactions.ingest(reacted);
  }, [reactions, reacted]);

  // Mark what a read showed as read, once painted. A failed mark tries again
  // with the next read that shows the same. A post is marked once up to each
  // message.
  const markRead = input.markRead !== false;
  const markedLane = useRef<{ marks: readonly ReadMark[]; failed: boolean } | null>(null);
  const markedPosts = useRef<readonly ReadMark[] | null>(null);
  const markedUpTo = useRef({ key, upTo: new Map<string, number>() });
  if (markedUpTo.current.key !== key) markedUpTo.current = { key, upTo: new Map() };
  useEffect(() => {
    if (!value || !markRead) return;
    const reader = owner.current;
    const marked = () => latest.current.onThreadRead?.();
    if (markedPosts.current !== value.postMarks) {
      markedPosts.current = value.postMarks;
      const { upTo } = markedUpTo.current;
      for (const mark of value.postMarks) {
        if ((upTo.get(mark.threadId) ?? -1) >= mark.upToSequence) continue;
        upTo.set(mark.threadId, mark.upToSequence);
        void bridge()
          .markChatThreadRead({ workspaceId, ...mark })
          .then(
            () => {
              if (owner.current === reader) marked();
            },
            () => {
              if (upTo.get(mark.threadId) === mark.upToSequence) upTo.delete(mark.threadId);
            },
          );
      }
    }
    const last = markedLane.current;
    if ((last?.marks === value.laneMarks && !last.failed) || value.laneMarks.length === 0) return;
    const attempt = { marks: value.laneMarks, failed: false };
    markedLane.current = attempt;
    void Promise.all(
      value.laneMarks.map((mark) => bridge().markChatThreadRead({ workspaceId, ...mark })),
    ).then(
      () => {
        if (markedLane.current === attempt && owner.current === reader) marked();
      },
      () => {
        attempt.failed = true;
      },
    );
  }, [markRead, value, workspaceId]);

  // A read that began after a focus was asked, without the message asked for.
  const [gone, setGone] = useState<{ key: string; id: string } | null>(null);
  useEffect(() => {
    if (value?.focus && !value.focus.found) setGone({ key, id: value.focus.asked });
  }, [key, value]);
  // A conversation that opens with a focus judges it in its first read.
  const judged = useRef({ key, focus: input.focusMessageId });
  useEffect(() => {
    const opened = key !== judged.current.key;
    const asked = !opened && input.focusMessageId !== judged.current.focus;
    judged.current = { key, focus: input.focusMessageId };
    if (opened) setGone(null);
    if (!asked || input.focusMessageId === undefined) return;
    setGone(null);
    void read(true);
  }, [input.focusMessageId, key, read]);

  // A failure stands until a read of the same owner works, and reports once
  // until then or until Try again.
  const [failedOn, setFailedOn] = useState<(() => Promise<void>) | null>(null);
  // Whether a read is running matters only while a failure stands, so a
  // conversation without one doesn't render for a read that starts.
  const pending = failedOn !== null && query.pending;
  useEffect(() => {
    if (query.error !== null) setFailedOn(() => query.retry);
    else if (!pending) setFailedOn(null);
  }, [query.error, pending, query.retry]);
  const failed = query.error !== null || (failedOn === query.retry && pending);
  const reported = useRef(false);
  useEffect(() => {
    const error = query.error;
    if (error === null) {
      if (!pending) reported.current = false;
      return;
    }
    if (reported.current) return;
    reported.current = true;
    const reader = query.retry;
    latest.current.onError(ipcErrorMessage(error, "dohc could not load this chat."), error, () => {
      if (owner.current !== reader) return;
      reported.current = false;
      void read(true);
    });
  }, [query.error, pending, query.retry, read]);
  const [again, setAgain] = useState<(() => Promise<void>) | null>(null);
  const readAgain = useCallback(() => {
    const reader = query.retry;
    reported.current = false;
    setAgain(() => reader);
    void read(true).then(() => setAgain((current) => (current === reader ? null : current)));
  }, [query.retry, read]);
  const loading = shown === null && (!failed || again === query.retry);

  const revision = input.revision;
  const readRevision = useRef(revision);
  useEffect(() => {
    if (readRevision.current === revision) return;
    readRevision.current = revision;
    void read(false);
  }, [read, revision]);

  // A resume puts requests back to waiting on the busy agent, and no
  // activity says so, so the view reads its dispatch again.
  const paused = input.computerPaused === true;
  const wasPaused = useRef(paused);
  useEffect(() => {
    const resumed = wasPaused.current && !paused;
    wasPaused.current = paused;
    if (resumed) void read(false);
  }, [paused, read]);

  const live = open && input.live !== false;
  const firstRead = value === undefined && query.error === null;
  const waitingForHistory = useEffectEvent(() => firstRead);
  const filesToRefresh = useRef(false);
  useEffect(() => {
    if (!firstRead && filesToRefresh.current) {
      filesToRefresh.current = false;
      void read(false);
    }
  }, [firstRead, read]);

  // Listens from the commit that begins the first read, so no change comes
  // between that read and the listening: a host need not pass the same
  // activity on as a revision to cover it.
  useLayoutEffect(() => {
    if (!live) return;
    let queued = false;
    let active = true;
    const unsubscribe = bridge().onWorkspaceActivity((event) => {
      if ((event.workspaceId !== undefined && event.workspaceId !== workspaceId) || queued) return;
      // A stream of file edits must not keep retiring the first history read.
      // Check once after it lands. A mixed or broad event still reads at once.
      if (
        waitingForHistory() &&
        event.workspaceId === workspaceId &&
        event.paths?.length &&
        event.pathSetChanged === false &&
        !event.chatChanged &&
        !event.summaryChanged &&
        !event.pullShare &&
        !event.liveDocumentStopped
      ) {
        filesToRefresh.current = true;
        return;
      }
      filesToRefresh.current = false;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (active) void read(false);
      });
    });
    return () => {
      active = false;
      filesToRefresh.current = false;
      unsubscribe();
    };
  }, [live, read, workspaceId]);

  const dispatch = value?.dispatch ?? null;
  const [stopping, setStopping] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    setStopping(false);
    setResuming(false);
    setRetrying(false);
  }, [key, session]);

  const liveRunId = dispatch?.liveRunId ?? null;
  const stop = useCallback(async () => {
    if (liveRunId === null || stopping) return false;
    const reader = owner.current;
    const open = () => owner.current === reader;
    setStopping(true);
    try {
      await bridge().stopAgentRun({ workspaceId, runId: liveRunId });
      if (!open()) return false;
      void read(false);
      return true;
    } catch (error) {
      if (open())
        latest.current.onError(
          ipcErrorMessage(error, "dohc could not stop this agent run."),
          error,
        );
      return false;
    } finally {
      if (open()) setStopping(false);
    }
  }, [liveRunId, read, stopping, workspaceId]);

  const resume = useCallback(
    async (threadId?: string) => {
      if (resuming) return;
      const reader = owner.current;
      const open = () => owner.current === reader;
      setResuming(true);
      try {
        await (threadId
          ? bridge().resumeThreadDispatch({ workspaceId, threadId })
          : bridge().setChatDispatchPaused({ paused: false }));
        if (threadId && open()) void read(false);
      } catch (error) {
        if (open())
          latest.current.onError(
            threadId
              ? ipcErrorMessage(error, "dohc could not resume agent replies.")
              : withErrorWords("dohc could not resume agent replies on this computer.", error),
            error,
          );
      } finally {
        if (open()) setResuming(false);
      }
    },
    [read, resuming, workspaceId],
  );

  // Try again on an eligible failed run puts its request back in line. The
  // failure's own Try again only asks again: the run's update refreshes the
  // conversation.
  const failedRun = dispatch?.failedRun ?? null;
  const threadId = shown?.laneIds[0] ?? null;
  const { retryWords } = input;
  const retryRun = useCallback(async () => {
    if (!failedRun?.retryable || retrying || threadId === null) return;
    const reader = owner.current;
    const open = () => owner.current === reader;
    const ask = { workspaceId, threadId, runId: failedRun.runId };
    const words = (error: unknown) => withErrorWords(retryWords, error);
    setRetrying(true);
    try {
      await bridge().retryStoppedRun(ask);
      if (open()) void read(false);
    } catch (error) {
      if (!open()) return;
      const again = () =>
        void bridge()
          .retryStoppedRun(ask)
          .catch((retryError: unknown) =>
            latest.current.onError(words(retryError), retryError, again),
          );
      latest.current.onError(words(error), error, again);
    } finally {
      if (open()) setRetrying(false);
    }
  }, [failedRun, read, retryWords, retrying, threadId, workspaceId]);

  // Reactions live with each message's own thread: the conversation's, or an
  // earlier post's.
  const reactionViews = [...(shown?.laneIds ?? []), ...(shown?.postThreadIds ?? [])].map((id) =>
    reactions.view(id),
  );
  const viewerAuthorId = reactionViews.find((view) => view.viewerAuthorId)?.viewerAuthorId ?? "";
  const messages = shown?.messages;
  const toggle = useCallback(
    (input: { messageId: string; emoji: string; nextState: "added" | "removed" }) => {
      const target = messages?.find((message) => message.id === input.messageId)?.threadId;
      if (!viewerAuthorId || !target) return;
      const reaction = `${input.messageId}/${input.emoji}/me`;
      widget?.mine(reaction);
      reactions.toggle({
        ...input,
        threadId: target,
        viewerAuthorId,
        onError: (...failure) => {
          // It is about to be taken back.
          widget?.mine(reaction);
          onError(...failure);
        },
      });
    },
    [messages, onError, reactions, viewerAuthorId, widget],
  );

  // What a canvas widget shows of the conversation, once a read has landed.
  const reactionVersion = reactions.version();
  useEffect(() => {
    if (widget && value && shown)
      widget.items(`chat:${postId ?? channelId}`, itemsOf(shown, reactions));
  }, [widget, value, shown, reactions, reactionVersion, postId, channelId]);
  // While the agent's state can't be read, nothing says whether a run failed.
  const failedId = dispatch ? (failedRun?.runId ?? null) : undefined;
  useEffect(() => {
    if (widget && value && failedId !== undefined)
      widget.failed(`chat:${postId ?? channelId}`, failedId);
  }, [widget, value, failedId, postId, channelId]);

  return {
    shown,
    loading,
    failed,
    gone: gone?.key === key ? gone.id : null,
    firstUnreadMessageId: value?.firstUnreadMessageId ?? null,
    dispatch,
    refresh,
    readAgain,
    show,
    stop,
    resume,
    retryRun,
    answer,
    busy: { stopping, resuming, retrying },
    reactions: {
      // One thread keeps its list as it is, so rows only redraw on a change.
      reactions:
        reactionViews.length === 1
          ? reactionViews[0]!.reactions
          : reactionViews.flatMap((view) => view.reactions),
      viewerAuthorId,
      toggle,
    },
  };
}
