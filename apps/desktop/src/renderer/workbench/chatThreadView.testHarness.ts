import type {
  ChannelThreadRecord,
  ChatAttachmentRecord,
  ChatChannelRecord,
  ChatDecisionRecord,
  ChatDispatchStateForThreadResult,
  ChatMessageRecord,
  JoinedSharedChannelRow,
  ListChatChannelSharesResult,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import type { ChatListPort } from "./chatList";
import type { ChatThreadPort } from "./chatThreadView";

type Port = ChatThreadPort & ChatListPort;
type Method = keyof Port;

interface Thread {
  record: ChannelThreadRecord;
  lane: "chat" | "posts";
  revision: number;
  messages: ChatMessageRecord[];
  decisions: ChatDecisionRecord[];
  attachments: ChatAttachmentRecord[];
}

const IDLE: ChatDispatchStateForThreadResult = {
  liveRunId: null,
  liveTriggerMessageId: null,
  pendingCount: 0,
  paused: false,
};

// A chat held in memory, in the bridge's place. Each answer is taken when it
// is asked for; `hold` delays the answers of one method until released, and
// `fail` rejects its next call.
export function inMemoryChat(workspaceId = "workspace-a") {
  const threads = new Map<string, Thread>();
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  const calls: { method: Method; input: unknown }[] = [];
  const held = new Map<Method, Promise<void>>();
  const failing = new Map<Method, Error>();
  let dispatch = IDLE;
  let at = 0;
  // The Chats list: the workspace's channels, the shared channels it joined,
  // and what the relay answers under which account.
  const channels: ChatChannelRecord[] = [];
  const joined = new Map<string, JoinedSharedChannelRow>();
  let relay: ListChatChannelSharesResult["relay"] = {
    state: "answered",
    granted: [],
    received: [],
    removed: [],
  };
  let sessionKey: string | null = "session-a";

  const answer = async <T>(method: Method, input: unknown, read: () => T): Promise<T> => {
    calls.push({ method, input });
    const failure = failing.get(method);
    failing.delete(method);
    const value = failure ? null : read();
    await held.get(method);
    if (failure) throw failure;
    return value as T;
  };
  const thread = (id: string) => {
    const found = threads.get(id);
    if (!found) throw new Error(`No thread ${id}.`);
    return found;
  };
  const owns = (input: { workspaceId: string }) => {
    if (input.workspaceId !== workspaceId) throw new Error(`No workspace ${input.workspaceId}.`);
  };
  // One answer per named channel: the grant this workspace joined, or null.
  const joinedAnswers = (wireIds: Iterable<string>) =>
    [...new Set(wireIds)].map((channelWireId) => {
      const row = joined.get(channelWireId);
      return { channelWireId, joined: row ? { ...row } : null };
    });

  const port: Port = {
    listChannelThreads: (input) =>
      answer("listChannelThreads", input, () => {
        owns(input);
        return {
          threads: [...threads.values()]
            .filter((each) => each.record.channelId === input.channelId && each.lane === input.lane)
            .map((each) => ({ ...each.record })),
        };
      }),
    getChatThreadRevision: (input) =>
      answer("getChatThreadRevision", input, () => ({ revision: thread(input.threadId).revision })),
    listChatMessages: (input) =>
      answer("listChatMessages", input, () => ({
        messages: [...thread(input.threadId).messages],
      })),
    listChatReactions: (input) =>
      answer("listChatReactions", input, () => {
        thread(input.threadId);
        return { reactions: [], viewerAuthorId: "viewer" };
      }),
    listChatThreadDecisions: (input) =>
      answer("listChatThreadDecisions", input, () => ({
        decisions: [...thread(input.threadId).decisions],
      })),
    listChatThreadAttachments: (input) =>
      answer("listChatThreadAttachments", input, () => ({
        attachments: [...thread(input.threadId).attachments],
      })),
    chatRunRecordsForThread: (input) =>
      answer("chatRunRecordsForThread", input, () => ({ runs: {} })),
    chatDispatchStateForThread: (input) =>
      answer("chatDispatchStateForThread", input, () => ({ ...dispatch })),
    markChatThreadRead: (input) =>
      answer("markChatThreadRead", input, () => {
        const marked = thread(input.threadId);
        marked.record.lastReadSequence = input.upToSequence;
        marked.record.unreadCount = Math.max(0, marked.record.messageCount - input.upToSequence);
        return { lastReadSequence: input.upToSequence, revision: marked.revision };
      }),
    stopAgentRun: (input) =>
      answer("stopAgentRun", input, () => {
        dispatch = { ...dispatch, liveRunId: null, liveTriggerMessageId: null };
      }),
    resumeThreadDispatch: (input) =>
      answer("resumeThreadDispatch", input, () => {
        dispatch = { ...dispatch, paused: false };
      }),
    setChatDispatchPaused: (input) => answer("setChatDispatchPaused", input, () => {}),
    retryStoppedRun: (input) =>
      answer("retryStoppedRun", input, () => {
        dispatch = { ...dispatch, failedRun: undefined };
        return { retried: true } as unknown as Awaited<
          ReturnType<ChatThreadPort["retryStoppedRun"]>
        >;
      }),
    onWorkspaceActivity: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    listChatChannels: (input) =>
      answer("listChatChannels", input, () => {
        owns(input);
        return { channels: channels.map((each) => ({ ...each })), fileThreads: [] };
      }),
    // A full share read also answers the invitations it lists, as main does.
    listChatChannelShares: (input) =>
      answer("listChatChannelShares", input, () => {
        owns(input);
        const invited = relay.state === "answered" ? relay.received : [];
        return {
          joined: joinedAnswers([
            ...input.channelWireIds,
            ...invited.map((row) => row.channelWireId),
          ]),
          sessionKey,
          relay: structuredClone(relay),
        };
      }),
    listJoinedSharedChannels: (input) =>
      answer("listJoinedSharedChannels", input, () => {
        owns(input);
        return { joined: joinedAnswers(input.channelWireIds) };
      }),
  };

  return {
    port,
    calls: (method: Method) =>
      calls.filter((call) => call.method === method).map((call) => call.input),
    // A thread in a channel's chat lane, or among an agent DM's earlier posts.
    addThread(id: string, channelId: string, lane: "chat" | "posts" = "chat") {
      at += 1;
      threads.set(id, {
        record: {
          id,
          title: id,
          createdAtMs: at,
          updatedAtMs: at,
          channelId,
          messageCount: 0,
          lastReadSequence: 0,
          unreadCount: 0,
        },
        lane,
        revision: 0,
        messages: [],
        decisions: [],
        attachments: [],
      });
    },
    // A message saved in a thread, unread until marked.
    post(threadId: string, id: string, body = id): ChatMessageRecord {
      at += 1;
      const saved = thread(threadId);
      const message: ChatMessageRecord = {
        presentation: { group: "fixture", hue: null, self: false },
        id,
        threadId,
        authorKind: "human",
        authorDisplayName: "You",
        body,
        createdAtMs: at,
      };
      saved.messages.push(message);
      saved.revision += 1;
      saved.record.messageCount += 1;
      saved.record.unreadCount += 1;
      saved.record.updatedAtMs = at;
      return message;
    },
    // A file attached to a message.
    attach(threadId: string, messageId: string, attachmentId: string) {
      at += 1;
      thread(threadId).attachments.push({
        attachmentId,
        threadId,
        messageId,
        targetKind: "file",
        pathHint: `${attachmentId}.md`,
        createdAtMs: at,
      });
    },
    // A Group in the workspace's list. Its wire id is its id unless given.
    addChannel(id: string, overrides: Partial<ChatChannelRecord> = {}): ChatChannelRecord {
      at += 1;
      const record: ChatChannelRecord = {
        id,
        name: id,
        slug: id,
        kind: "channel",
        createdAtMs: at,
        updatedAtMs: at,
        threadCount: 0,
        unreadCount: 0,
        wireId: id,
        ...overrides,
      };
      channels.push(record);
      return record;
    },
    // This workspace joined a channel someone shared with it.
    joinShared(row: JoinedSharedChannelRow) {
      joined.set(row.channelWireId, row);
    },
    // What the relay answers from now on, under which account.
    setRelay(next: ListChatChannelSharesResult["relay"], key: string | null = sessionKey) {
      relay = next;
      sessionKey = key;
    },
    setDispatch(next: Partial<ChatDispatchStateForThreadResult>) {
      dispatch = { ...IDLE, ...next };
    },
    hold(method: Method) {
      let release = () => {};
      held.set(
        method,
        new Promise<void>((resolve) => {
          release = () => {
            held.delete(method);
            resolve();
          };
        }),
      );
      return release;
    },
    fail(method: Method, error = new Error("Offline")) {
      failing.set(method, error);
    },
    emit(event: WorkspaceActivityEvent = { workspaceId }) {
      for (const listener of listeners) listener(event);
    },
  };
}
