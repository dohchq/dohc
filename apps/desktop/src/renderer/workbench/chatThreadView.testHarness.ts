import type {
  ChannelThreadRecord,
  ChatAttachmentRecord,
  ChatChannelRecord,
  ChatDecisionRecord,
  ChatDispatchStateForThreadResult,
  ChatMessageRecord,
  ChatRunRecord,
  DohcDesktopBridge,
  JoinedSharedChannelRow,
  ListChatChannelSharesResult,
  SendChatMessageResult,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import type { ChatThreadPort } from "./chatThreadView";

// The Room also starts threads and follows the signed-in account and automations.
type Port = ChatThreadPort &
  Pick<
    DohcDesktopBridge,
    | "listChatChannels"
    | "listChatChannelShares"
    | "listJoinedSharedChannels"
    | "startChannelThread"
    | "onCloudSessionChanged"
    | "onCollectionAutomationsChanged"
  >;
type Method = keyof Port;

interface Thread {
  record: ChannelThreadRecord;
  lane: "chat" | "posts";
  revision: number;
  messages: ChatMessageRecord[];
  decisions: ChatDecisionRecord[];
  attachments: ChatAttachmentRecord[];
  runs: Record<string, ChatRunRecord>;
}

const IDLE: ChatDispatchStateForThreadResult = {
  liveRunId: null,
  liveTriggerMessageId: null,
  pendingCount: 0,
  paused: false,
};

// How the next send turns out: it saved while a later step failed, or the
// named questions stayed open.
interface NextSend {
  failure?: string;
  stillOpen?: readonly string[];
}

// A chat held in memory, in the bridge's place. Each answer is taken when it
// is asked for; `hold` delays the answers of one method until released, and
// `fail` rejects its next call.
export function inMemoryChat(workspaceId = "workspace-a") {
  const threads = new Map<string, Thread>();
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  const automationListeners = new Set<(event: { workspaceId: string }) => void>();
  const calls: { method: Method; input: unknown }[] = [];
  const held = new Map<Method, Promise<void>>();
  const failing = new Map<Method, Error>();
  let dispatch = IDLE;
  let at = 0;
  let sent = 0;
  let next: NextSend = {};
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
  const addThread = (id: string, channelId: string, lane: "chat" | "posts") => {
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
      runs: {},
    });
  };
  const owns = (input: { workspaceId: string }) => {
    if (input.workspaceId !== workspaceId) throw new Error(`No workspace ${input.workspaceId}.`);
  };
  const save = (threadId: string, id: string, body: string, parentMessageId?: string) => {
    at += 1;
    const saved = thread(threadId);
    const message: ChatMessageRecord = {
      presentation: { group: "fixture", hue: null, self: false },
      id,
      threadId,
      ...(parentMessageId ? { parentMessageId } : {}),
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
  };
  // Marks a question in a thread answered, and returns it as it now stands.
  const resolve = (threadId: string, messageId: string, by: string, chosenOption?: string) => {
    at += 1;
    const saved = thread(threadId);
    const index = saved.decisions.findIndex((each) => each.messageId === messageId);
    if (index < 0) throw new Error(`No question ${messageId}.`);
    const decision: ChatDecisionRecord = {
      ...saved.decisions[index]!,
      state: "resolved",
      resolvedByMessageId: by,
      atMs: at,
      ...(chosenOption !== undefined ? { chosenOption } : {}),
    };
    saved.decisions[index] = decision;
    saved.revision += 1;
    return { ...decision };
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
      answer("chatRunRecordsForThread", input, () => ({
        runs: { ...thread(input.threadId).runs },
      })),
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
    sendChatMessage: (input) =>
      answer("sendChatMessage", input, (): SendChatMessageResult => {
        owns(input);
        const shape = next;
        next = {};
        sent += 1;
        const message = save(input.threadId, `sent-${sent}`, input.body, input.parentMessageId);
        let decision: ChatDecisionRecord | undefined;
        if (input.needsDecision || input.options) {
          decision = {
            threadId: input.threadId,
            messageId: message.id,
            state: "open",
            atMs: message.createdAtMs,
            ...(input.options ? { options: [...input.options] } : {}),
          };
          thread(input.threadId).decisions.push(decision);
        }
        const open = new Set(shape.stillOpen);
        const resolved = (input.resolves ?? [])
          .filter((each) => !open.has(each.messageId))
          .map((each) => resolve(input.threadId, each.messageId, message.id, each.chosenOption));
        const resolveFailures = [...open].map((messageId) => ({ messageId, failure: "Busy" }));
        const failed = resolveFailures.length > 0 ? { resolveFailures } : {};
        if (shape.failure !== undefined)
          return {
            message: { id: message.id, threadId: input.threadId },
            failure: shape.failure,
            ...failed,
          };
        return {
          message: { ...message },
          ...(decision ? { decision: { ...decision } } : {}),
          resolved,
          ...failed,
        };
      }),
    // A new thread in the channel, opened by the message sent.
    startChannelThread: (input) =>
      answer("startChannelThread", input, () => {
        owns(input);
        sent += 1;
        const threadId = input.threadId ?? `thread-${sent}`;
        addThread(threadId, input.channelId, input.lane ?? "chat");
        const message = save(threadId, input.messageId ?? `sent-${sent}`, input.body);
        return {
          thread: { ...thread(threadId).record },
          message: { ...message },
          viewerAuthorId: "viewer",
        };
      }),
    resolveChatDecision: (input) =>
      answer("resolveChatDecision", input, () => {
        owns(input);
        return {
          resolved: resolve(
            input.threadId,
            input.messageId,
            input.resolvedByMessageId,
            input.chosenOption,
          ),
        };
      }),
    onWorkspaceActivity: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    // The signed-in account never changes here.
    onCloudSessionChanged: () => () => {},
    onCollectionAutomationsChanged: (listener) => {
      automationListeners.add(listener);
      return () => void automationListeners.delete(listener);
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
      addThread(id, channelId, lane);
    },
    // A message saved in a thread, unread until marked.
    post(threadId: string, id: string, body = id): ChatMessageRecord {
      return save(threadId, id, body);
    },
    // A message deleted elsewhere keeps its place without its words.
    remove(threadId: string, messageId: string) {
      at += 1;
      const saved = thread(threadId);
      saved.messages = saved.messages.map((each) =>
        each.id === messageId ? { ...each, body: "", deletedAtMs: at } : each,
      );
      saved.revision += 1;
    },
    // A message is linked to the finished run it came from. No revision says so.
    linkRun(threadId: string, messageId: string) {
      at += 1;
      thread(threadId).runs[messageId] = {
        runId: `run-${messageId}`,
        threadId,
        triggerMessageId: messageId,
        command: "nova reply",
        startedAtMs: at,
        endedAtMs: at,
        exitCode: 0,
      };
    },
    // An automation on this computer wrote a message, and its Collection is in
    // `collectionPath` now. No revision says so, only the automations notice.
    automate(threadId: string, messageId: string, collectionPath: string | null) {
      const saved = thread(threadId);
      saved.messages = saved.messages.map((each) =>
        each.id === messageId
          ? {
              ...each,
              authorKind: "automation",
              automation: { automationId: "restock", collectionPath },
            }
          : each,
      );
      for (const listener of automationListeners) listener({ workspaceId });
    },
    // A question in a thread, answered elsewhere.
    settle(threadId: string, messageId: string, by: string, chosenOption?: string) {
      resolve(threadId, messageId, by, chosenOption);
    },
    // A message in a thread asks a question, or a poll with options.
    ask(threadId: string, messageId: string, options?: readonly string[]) {
      at += 1;
      const saved = thread(threadId);
      saved.decisions.push({
        threadId,
        messageId,
        state: "open",
        atMs: at,
        ...(options ? { options: [...options] } : {}),
      });
      saved.revision += 1;
    },
    nextSend(shape: NextSend) {
      next = shape;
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
