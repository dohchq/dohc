import type {
  CliGroup,
  CliRequest,
  CliResultByVerb,
  CliShowThreadResult,
  CliStreamPosition,
} from "@dohc/cli/protocol";
import type {
  AgentRunRecord,
  ChannelThreadSummary,
  ChatAgentReader,
  ChatChannelSummary,
  ChatMessage,
  ChatReaction,
  ChatStreamItem,
  ChatThread,
  LinkedChatStore,
  ThreadDispatchPauseState,
} from "@dohc/workspace-contracts/engine";
import { COMMENT_RESOLVED_EMOJI } from "@dohc/workspace-contracts/engine";
import { validateUserReadPath } from "@dohc/workspace-contracts/workspace-paths";
import {
  cliGroupKind,
  cliMessageId,
  cliShowMessage,
  cliThreadId,
  engineIdForHandle,
  FILES_GROUP,
  groupForCli,
  rawChatMessage,
  rawChatThread,
} from "./chatHandles";
import { failure, OperationError, pathRejected, type ErrorDetail } from "./results";

export { failure, OperationError, type ErrorDetail } from "./results";
export {
  authorForCli,
  cliGroupKind,
  cliMessageId,
  cliThreadId,
  FILES_GROUP,
  groupForCli,
} from "./chatHandles";

// The chat store reads these operations make, with the linked chat store's
// signatures. Each takes its workspace as the store does.
export type ChatReadStore = Pick<
  LinkedChatStore,
  | "ensureGeneralChannel"
  | "listChannels"
  | "getChannelWireId"
  | "listChannelThreads"
  | "listThreadsForFile"
  | "listThreads"
  | "listMessages"
  | "listThreadDecisions"
  | "listReactions"
  | "getThreadProjection"
  | "listGroupStream"
  | "listAgentUnreadThreads"
>;

// A thread's pause state and its latest run, as `show` and `chat` report them.
export type DispatchFacts = CliShowThreadResult["dispatch"];

// The two dispatch store reads a thread's dispatch facts come from.
export interface ThreadDispatchReads {
  getThreadDispatchPauseState(
    workspaceId: string,
    threadId: string,
  ):
    | Pick<ThreadDispatchPauseState, "paused">
    | null
    | Promise<Pick<ThreadDispatchPauseState, "paused"> | null>;
  latestRunForThread(
    workspaceId: string,
    threadId: string,
  ): ThreadRun | null | Promise<ThreadRun | null>;
}
type ThreadRun = Pick<
  AgentRunRecord,
  "endedAtMs" | "exitCode" | "failureReason" | "failureHandled"
>;

export async function readThreadDispatchState(
  store: ThreadDispatchReads,
  workspaceId: string,
  threadId: string,
): Promise<DispatchFacts> {
  const [pause, run] = await Promise.all([
    store.getThreadDispatchPauseState(workspaceId, threadId),
    store.latestRunForThread(workspaceId, threadId),
  ]);
  const failureReason =
    run?.failureReason ??
    (run?.endedAtMs !== undefined && run.exitCode === 0 && run.failureHandled ? "no-reply" : null);
  return {
    paused: pause?.paused ? "budget" : null,
    lastRun: run
      ? {
          state:
            run.endedAtMs === undefined
              ? "running"
              : failureReason || run.exitCode !== 0
                ? "failed"
                : "completed",
          failureReason,
          exitCode: run.exitCode ?? null,
        }
      : null,
  };
}

// The channels a read created: General, the first time a writable
// workspace's chats are listed.
export interface ProvisionedChannel {
  workspaceId: string;
  added: ChatChannelSummary[];
}

export interface ChatsHost {
  workspaceId: string;
  store: ChatReadStore;
  fileObjectId(path: string): Promise<string | null>;
  filePath(objectId: string): Promise<string | null>;
  dispatch(threadId: string): Promise<DispatchFacts>;
  // The threads on a shared file that nobody but the workspace's owner reads.
  ownerOnlyThreads?(objectId: string): Promise<ReadonlySet<string> | null | undefined>;
  // General is created only when the workspace is writable.
  writable: boolean;
  // Awaited as soon as General is created, before any later read, so a read
  // that fails afterwards has still reported the change.
  provisioned(change: ProvisionedChannel): void | Promise<void>;
  // How much of an engine failure a failed result reports (results.ts).
  errorDetail: ErrorDetail;
  // Direct lookups must apply the same visibility rules as the lists.
  // Hosts without direct lookups resolve handles through their lists.
  exact?: Pick<LinkedChatStore, "getThread" | "getMessage">;
}

export interface ChannelEntry {
  engine: ChatChannelSummary;
  cli: CliGroup;
}

export interface LoadedThread {
  thread: ChatThread;
  group: CliGroup;
  summary?: ChannelThreadSummary;
}

// An operation's arguments, less who is calling: the caller acts on that.
type Args<Verb extends CliRequest["verb"]> = Extract<
  CliRequest,
  { verb: Verb }
>["args"] extends infer Each
  ? Each extends unknown
    ? Omit<Each, "cwd" | "actor" | "agentId">
    : never
  : never;
type ShowStream = Extract<CliResultByVerb["show"], { stream: unknown }>;

// What marking a shown thread read needs, from the whole thread rather than
// the displayed branch: a person's place advances by the message count, an
// agent's to the latest message, with what arrived up to the last message to
// arrive. Both are null for an empty thread.
export interface ShownThreadRead {
  threadId: string;
  messageCount: number;
  latest: { createdAtMs: number; messageId: string } | null;
  lastArrivedMessageId: string | null;
}

export type ShowResult = ShowStream | { thread: CliShowThreadResult; read: ShownThreadRead };

async function provisionedChannels(host: ChatsHost): Promise<ChatChannelSummary[]> {
  // A read-only workspace's reads create nothing, so they report nothing.
  if (!host.writable) return await host.store.listChannels({ workspaceId: host.workspaceId });
  const before = await host.store.listChannels({ workspaceId: host.workspaceId });
  await host.store.ensureGeneralChannel({ workspaceId: host.workspaceId });
  const channels = await host.store.listChannels({ workspaceId: host.workspaceId });
  if (channels.length !== before.length) {
    const known = new Set(before.map((channel) => channel.id));
    await host.provisioned({
      workspaceId: host.workspaceId,
      added: channels.filter((channel) => !known.has(channel.id)),
    });
  }
  return channels;
}

export async function loadChannels(host: ChatsHost): Promise<ChannelEntry[]> {
  return (await provisionedChannels(host)).map((engine) => ({ engine, cli: groupForCli(engine) }));
}

export async function listChannelThreads(host: ChatsHost, channel: ChatChannelSummary) {
  // Any group can hold both lanes: an agent DM keeps its old posts beside its conversation.
  const pages = await Promise.all(
    (["posts", "chat"] as const).map((lane) =>
      host.store.listChannelThreads({
        workspaceId: host.workspaceId,
        channelId: channel.id,
        lane,
      }),
    ),
  );
  return pages.flat();
}

function withoutChannelMarker(value: string): string {
  return value.startsWith("#") ? value.slice(1) : value;
}

function ambiguous(label: string, input: string, ids: readonly string[]): never {
  throw new OperationError(`ambiguous ${label} prefix '${input}': ${ids.join(", ")}`);
}

function resolveIdPrefix<T>(
  input: string,
  label: string,
  values: readonly T[],
  idFor: (value: T) => string,
  aliasesFor: (value: T) => readonly string[] = () => [],
  missing = `no such ${label}: ${input}`,
): T {
  const handlesFor = (value: T) => [idFor(value), ...aliasesFor(value)];
  const exact = values.filter((value) => handlesFor(value).includes(input));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) ambiguous(label, input, exact.map(idFor));
  const matches = values.filter((value) =>
    handlesFor(value).some((handle) => handle.startsWith(input)),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) ambiguous(label, input, matches.map(idFor));
  throw new OperationError(missing);
}

export function resolveChannel(input: string, channels: readonly ChannelEntry[]): ChannelEntry {
  const normalized = withoutChannelMarker(input);
  const slugMatches = channels.filter(
    ({ engine, cli }) =>
      cli.slug === normalized || cli.name === normalized || engine.name === normalized,
  );
  if (slugMatches.length === 1) return slugMatches[0]!;
  if (slugMatches.length > 1) {
    ambiguous(
      "group",
      input,
      slugMatches.map(({ cli }) => cli.id),
    );
  }
  return resolveIdPrefix(
    normalized,
    "group",
    channels,
    ({ cli }) => cli.id,
    ({ engine }) => [engine.id],
    `No Group matches ${normalized}. Run dohc chat groups to list them.`,
  );
}

// A group named exactly, by name, #slug or id. A prefix names a thread or
// message instead.
export function exactChannel(
  input: string,
  channels: readonly ChannelEntry[],
): ChannelEntry | undefined {
  const normalized = withoutChannelMarker(input);
  const matches = channels.filter(({ engine, cli }) =>
    [cli.slug, cli.name, cli.id, engine.name, engine.id].includes(normalized),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// Every thread in the workspace. A thread no channel lists is linked to a
// file and goes to the files group.
export async function loadThreads(
  host: ChatsHost,
  channels: readonly ChannelEntry[],
): Promise<LoadedThread[]> {
  const summaries = await Promise.all(
    channels.map(async ({ engine, cli }) => ({
      cli,
      summaries: await listChannelThreads(host, engine),
    })),
  );
  const byId = new Map<string, LoadedThread>();
  for (const entry of summaries) {
    for (const summary of entry.summaries) {
      byId.set(summary.thread.id, {
        thread: summary.thread,
        group: entry.cli,
        summary,
      });
    }
  }
  const all = await host.store.listThreads({ workspaceId: host.workspaceId });
  for (const thread of all) {
    if (!byId.has(thread.id)) {
      byId.set(thread.id, { thread, group: FILES_GROUP });
    }
  }
  return [...byId.values()];
}

export async function loadMessagesByThread(
  host: ChatsHost,
  threads: readonly LoadedThread[],
): Promise<Map<string, ChatMessage[]>> {
  const entries = await Promise.all(
    threads.map(
      async (thread) =>
        [
          thread.thread.id,
          await host.store.listMessages({
            workspaceId: host.workspaceId,
            threadId: thread.thread.id,
          }),
        ] as const,
    ),
  );
  return new Map(entries);
}

// The engine ids `input` names whole: itself, and the id its CLI handle shortens.
function exactIds(input: string, handlePrefix: string, enginePrefix: string): string[] {
  return [...new Set([input, engineIdForHandle(input, handlePrefix, enginePrefix)])];
}

// What a read by id found, or undefined when the store says there is no such
// thread or message. Any other failure is thrown: it says nothing about the id.
async function orMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "thread-not-found" || error.message === "message-not-found")
    )
      return undefined;
    throw error;
  }
}

// The one thread or message `input` names whole, read by itself. Undefined
// when the host has no such reads, when no id matches or several do, or when
// a read fails: the lists then answer as they always have, with a prefix's
// matches, the refusal or the failure.
async function exactTarget(
  host: ChatsHost,
  channels: readonly ChannelEntry[],
  input: string,
  kinds: "thread" | "threadOrMessage",
): Promise<{ thread: LoadedThread; rootMessage?: ChatMessage } | undefined> {
  const { exact, workspaceId } = host;
  if (!exact) return undefined;
  const thread = async (threadId: string): Promise<LoadedThread | undefined> => {
    const found = await orMissing(() => exact.getThread({ workspaceId, threadId }));
    if (!found) return undefined;
    const channel = channels.find(({ engine }) => engine.id === found.thread.channelId);
    // No summary: the thread's own messages and decisions count it.
    return { thread: found.thread, group: channel?.cli ?? FILES_GROUP };
  };
  try {
    const [threads, messages] = await Promise.all([
      Promise.all(exactIds(input, "th_", "thread-").map(thread)),
      Promise.all(
        (kinds === "thread" ? [] : exactIds(input, "msg_", "message-")).map((messageId) =>
          orMissing(() => exact.getMessage({ workspaceId, messageId })),
        ),
      ),
    ]);
    const foundThreads = threads.filter((found) => found !== undefined);
    const foundMessages = messages.filter((found) => found !== undefined);
    if (foundThreads.length + foundMessages.length !== 1) return undefined;
    if (foundThreads[0]) return { thread: foundThreads[0] };
    const rootMessage = foundMessages[0]!;
    const owner = await thread(rootMessage.threadId);
    return owner && { thread: owner, rootMessage };
  } catch {
    return undefined;
  }
}

// The thread `input` names, by id or a prefix of one. An id reads that thread
// alone where the host can; a prefix reads every thread.
export async function findThread(
  host: ChatsHost,
  channels: readonly ChannelEntry[],
  input: string,
): Promise<LoadedThread> {
  const exact = await exactTarget(host, channels, input, "thread");
  return exact ? exact.thread : resolveThread(input, await loadThreads(host, channels));
}

// The thread, or the message and its thread, that `input` names by id or a
// prefix of one. An id reads what it names alone where the host can; a prefix
// reads every thread's messages, and returns the named thread's with it.
export async function findThreadOrMessage(
  host: ChatsHost,
  channels: readonly ChannelEntry[],
  input: string,
): Promise<{ thread: LoadedThread; rootMessage?: ChatMessage; messages?: ChatMessage[] }> {
  const exact = await exactTarget(host, channels, input, "threadOrMessage");
  if (exact) return exact;
  const threads = await loadThreads(host, channels);
  const messagesByThread = await loadMessagesByThread(host, threads);
  const found = resolveThreadOrMessage(input, threads, messagesByThread);
  return { ...found, messages: messagesByThread.get(found.thread.thread.id) ?? [] };
}

export function resolveThread(input: string, threads: readonly LoadedThread[]): LoadedThread {
  return resolveIdPrefix(
    input,
    "thread",
    threads,
    ({ thread }) => cliThreadId(thread.id),
    ({ thread }) => [thread.id],
  );
}

export function resolveMessageInThread(
  input: string,
  messages: readonly ChatMessage[],
): ChatMessage {
  return resolveIdPrefix(
    input,
    "message",
    messages,
    (message) => cliMessageId(message.id),
    (message) => [message.id],
  );
}

export function resolveThreadOrMessage(
  input: string,
  threads: readonly LoadedThread[],
  messagesByThread: ReadonlyMap<string, ChatMessage[]>,
): { thread: LoadedThread; rootMessage?: ChatMessage } {
  const candidates: Array<{
    id: string;
    thread: LoadedThread;
    rootMessage?: ChatMessage;
  }> = [];
  for (const thread of threads) {
    candidates.push({ id: cliThreadId(thread.thread.id), thread });
    for (const message of messagesByThread.get(thread.thread.id) ?? []) {
      candidates.push({
        id: cliMessageId(message.id),
        thread,
        rootMessage: message,
      });
    }
  }
  const resolved = resolveIdPrefix(
    input,
    "thread or message",
    candidates,
    (item) => item.id,
    (item) => [item.rootMessage?.id ?? item.thread.thread.id],
  );
  return {
    thread: resolved.thread,
    ...(resolved.rootMessage ? { rootMessage: resolved.rootMessage } : {}),
  };
}

function branchFromMessage(
  messages: readonly ChatMessage[],
  rootMessage: ChatMessage,
): ChatMessage[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  function isDescendant(message: ChatMessage): boolean {
    if (message.id === rootMessage.id) return true;
    let parentId = message.parentMessageId;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      if (parentId === rootMessage.id) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentMessageId;
    }
    return false;
  }
  return messages.filter(isDescendant);
}

// Counts for the whole thread. A channel's summary already has them; a thread
// without one counts the messages it was given and its decisions, read here
// unless the caller already has them.
export async function threadCounts(
  host: ChatsHost,
  loaded: LoadedThread,
  messages: readonly ChatMessage[],
  known?: Awaited<ReturnType<ChatReadStore["listThreadDecisions"]>>,
): Promise<{ commentCount: number; openDecisionCount: number }> {
  if (loaded.summary) {
    return {
      commentCount: Math.max(0, loaded.summary.messageCount - 1),
      openDecisionCount: loaded.summary.openDecisionCount,
    };
  }
  const decisions =
    known ?? (await host.store.listThreadDecisions(host.workspaceId, loaded.thread.id));
  return {
    commentCount: Math.max(0, messages.length - 1),
    openDecisionCount: decisions.filter((decision) => decision.state === "open").length,
  };
}

// Whether nobody but the workspace's owner reads a file's thread.
async function ownerOnlyMark(host: ChatsHost, { id, linkedFile }: ChatThread) {
  const only = linkedFile && (await host.ownerOnlyThreads?.(linkedFile.objectId));
  return only?.has(id) ? { ownerOnly: true as const } : {};
}

// The thread's counts come from all of its messages; the messages shown are
// the branch under `rootMessage` when one is named.
export async function buildThreadContent(
  host: ChatsHost,
  loaded: LoadedThread,
  allMessages: readonly ChatMessage[],
  rootMessage?: ChatMessage,
): Promise<Omit<CliShowThreadResult, "dispatch">> {
  const decisions = await host.store.listThreadDecisions(host.workspaceId, loaded.thread.id);
  const decisionByMessage = new Map(decisions.map((decision) => [decision.messageId, decision]));
  const counts = await threadCounts(host, loaded, allMessages, decisions);
  const selected = rootMessage ? branchFromMessage(allMessages, rootMessage) : [...allMessages];
  const messages = selected.map((message) =>
    cliShowMessage(message, decisionByMessage.get(message.id)),
  );
  return {
    thread: {
      id: cliThreadId(loaded.thread.id),
      title: loaded.thread.title,
      group: loaded.group,
      ...counts,
    },
    messages,
  };
}

// One page of a group's stream, read the same way by `dohc chat show <group>`
// and dohc_read_chat. `ids` picks CLI handles or engine ids for what it names.
async function readGroupStream(
  host: ChatsHost,
  channel: ChatChannelSummary,
  page: { before?: CliStreamPosition; limit?: number },
  ids: "cli" | "engine",
) {
  const before = page.before && {
    ...page.before,
    id:
      page.before.lane === "posts"
        ? engineIdForHandle(page.before.id, "th_", "thread-")
        : engineIdForHandle(page.before.id, "msg_", "message-"),
  };
  const stream = await host.store.listGroupStream({
    workspaceId: host.workspaceId,
    channelId: channel.id,
    ...(before ? { before } : {}),
    ...(page.limit ? { limit: page.limit } : {}),
  });
  const threadId = (id: string) => (ids === "cli" ? cliThreadId(id) : id);
  const messageId = (id: string) => (ids === "cli" ? cliMessageId(id) : id);
  const position = (value: ChatStreamItem["position"]): CliStreamPosition => ({
    ...value,
    id: value.lane === "posts" ? threadId(value.id) : messageId(value.id),
  });
  return {
    items: stream.items.map((item) => ({
      position: position(item.position),
      threadId: threadId(item.message.threadId),
      message: item.message,
      decision: item.decision,
      reactions: item.reactions,
      ...(item.post
        ? {
            post: {
              replyCount: item.post.replyCount,
              repliers: item.post.repliers.map((replier) => ({
                author: { kind: replier.author.kind, displayName: replier.author.displayName },
                lastReplyAtMs: replier.lastReplyAtMs,
              })),
              ...(item.post.lastReplyAtMs === undefined
                ? {}
                : { lastReplyAtMs: item.post.lastReplyAtMs }),
              ...(item.post.latestAgentReply
                ? {
                    latestAgentReply: {
                      id: messageId(item.post.latestAgentReply.id),
                      author: {
                        kind: item.post.latestAgentReply.author.kind,
                        displayName: item.post.latestAgentReply.author.displayName,
                      },
                      createdAtMs: item.post.latestAgentReply.createdAtMs,
                      bodyExcerpt: item.post.latestAgentReply.bodyExcerpt,
                    },
                  }
                : {}),
              openDecisionCount: item.post.openDecisionCount,
              ...(item.post.work
                ? {
                    work: {
                      status: item.post.work.status,
                      ...(item.post.work.url === undefined ? {} : { url: item.post.work.url }),
                      messageId: messageId(item.post.work.messageId),
                      author: {
                        kind: item.post.work.author.kind,
                        displayName: item.post.work.author.displayName,
                      },
                      reportedAtMs: item.post.work.reportedAtMs,
                    },
                  }
                : {}),
            },
          }
        : {}),
    })),
    nextBefore: stream.nextBefore && position(stream.nextBefore),
    readPosition: stream.readPosition && position(stream.readPosition),
  };
}

export async function listGroups(host: ChatsHost): Promise<CliResultByVerb["groups"]> {
  const channels = await loadChannels(host);
  return {
    groups: await Promise.all(
      channels.map(async ({ cli, engine }) => ({
        ...cli,
        channelWireId: await host.store
          .getChannelWireId({ workspaceId: host.workspaceId, channelId: engine.id })
          .catch(() => null),
      })),
    ),
  };
}

// A person's unread comes from each thread's read cursor. An agent's comes
// from the threads the engine reports unread for `reader`, while
// `stillUnread` holds for the thread as the answer goes.
export async function listGroupThreads(
  host: ChatsHost,
  input: {
    group: string;
    reader: ChatAgentReader | null;
    stillUnread?: (threadId: string, updatedAtMs: number) => boolean;
  },
): Promise<CliResultByVerb["threads"]> {
  const channel = resolveChannel(input.group, await loadChannels(host));
  const summaries = await listChannelThreads(host, channel.engine);
  const agentUnread = input.reader
    ? new Set(
        (await host.store.listAgentUnreadThreads(host.workspaceId, input.reader)).map(
          (thread) => thread.id,
        ),
      )
    : null;
  return {
    group: channel.cli,
    threads: summaries.map((summary) => ({
      id: cliThreadId(summary.thread.id),
      lane: summary.thread.lane,
      title: summary.thread.title,
      commentCount: Math.max(0, summary.messageCount - 1),
      openDecisionCount: summary.openDecisionCount,
      unread: agentUnread
        ? agentUnread.has(summary.thread.id) &&
          (input.stillUnread?.(summary.thread.id, summary.thread.updatedAtMs) ?? true)
        : summary.unreadCount > 0,
      updatedAtMs: summary.thread.updatedAtMs,
    })),
  };
}

export async function listGroupsWithThreads(
  host: ChatsHost,
): Promise<CliResultByVerb["groupsFull"]> {
  try {
    const channels = await provisionedChannels(host);
    const wireIds = await Promise.all(
      channels.map((channel) =>
        host.store
          .getChannelWireId({ workspaceId: host.workspaceId, channelId: channel.id })
          .catch(() => null),
      ),
    );
    const withThreads = [];
    for (const [index, channel] of channels.entries()) {
      const threads = await listChannelThreads(host, channel);
      withThreads.push({
        id: channel.id,
        channelWireId: wireIds[index] ?? null,
        name: channel.name,
        slug: channel.slug,
        kind: cliGroupKind(channel.kind),
        threadCount: threads.length,
        ...(channel.purpose ? { purpose: channel.purpose } : {}),
        threads: threads.map((entry) => ({
          id: entry.thread.id,
          title: entry.thread.title,
          messageCount: entry.messageCount,
          unreadCount: entry.unreadCount,
          lane: entry.thread.lane,
          updatedAtMs: entry.thread.updatedAtMs,
        })),
      });
    }
    return { ok: true as const, groups: withThreads };
  } catch (error) {
    return failure(error, "failed to list groups", host.errorDetail);
  }
}

interface FileComment {
  thread: Awaited<ReturnType<ChatReadStore["listThreadsForFile"]>>[number];
  messages: ChatMessage[];
  // The ✅ marks on the latest message. Any one of them resolves the comment,
  // so a reply opens it again.
  resolvedMarks: ChatReaction[];
}

// Each chat linked to the file, with its messages and the ✅ on its latest
// message. A file without an object id has none.
export async function readFileComments(
  store: Pick<ChatReadStore, "listThreadsForFile" | "listMessages" | "listReactions">,
  workspaceId: string,
  fileObjectId: string | null,
): Promise<FileComment[]> {
  const threads = fileObjectId
    ? await store.listThreadsForFile({ workspaceId, objectId: fileObjectId })
    : [];
  return await Promise.all(
    threads.map(async (thread) => {
      const [messages, reactions] = await Promise.all([
        store.listMessages({ workspaceId, threadId: thread.id }),
        store.listReactions({ workspaceId, threadId: thread.id }),
      ]);
      const latest = messages.at(-1);
      return {
        thread,
        messages,
        resolvedMarks: reactions.filter(
          (each) => each.messageId === latest?.id && each.emoji === COMMENT_RESOLVED_EMOJI,
        ),
      };
    }),
  );
}

// `path` is workspace-relative. `platform` is the one whose path rules apply.
export async function listFileChats(
  host: ChatsHost,
  path: string,
  platform: string,
): Promise<CliResultByVerb["fileChats"]> {
  const validated = validateUserReadPath(path, { platform });
  if (!validated.ok) return pathRejected(validated.reason, path);
  try {
    const fileObjectId = await host.fileObjectId(validated.normalized);
    const comments = await readFileComments(host.store, host.workspaceId, fileObjectId);
    const only = fileObjectId && comments.length && (await host.ownerOnlyThreads?.(fileObjectId));
    return {
      ok: true as const,
      path: validated.normalized,
      fileObjectId,
      threads: comments.map(({ thread, resolvedMarks }) => ({
        ...rawChatThread(thread),
        ...(thread.quote ? { quote: thread.quote } : {}),
        resolved: resolvedMarks.length > 0,
        ...(only && only.has(thread.id) ? { ownerOnly: true as const } : {}),
      })),
    };
  } catch (error) {
    return failure(error, `failed to list chats for: ${path}`, host.errorDetail);
  }
}

// A thread or a group's stream under engine ids. It never creates General.
export async function readChat(
  host: ChatsHost,
  args: Args<"chat">,
  audience: "cli" | "phone" = "cli",
): Promise<CliResultByVerb["chat"]> {
  if ("group" in args) {
    const { group, before, limit } = args;
    try {
      const channels = (await host.store.listChannels({ workspaceId: host.workspaceId })).map(
        (engine) => ({ engine, cli: groupForCli(engine) }),
      );
      const channel = resolveChannel(group, channels).engine;
      const page = await readGroupStream(
        host,
        channel,
        { ...(before ? { before } : {}), ...(limit ? { limit } : {}) },
        "engine",
      );
      return {
        ok: true as const,
        stream: {
          group: {
            id: channel.id,
            name: groupForCli(channel).name,
            kind: cliGroupKind(channel.kind),
          },
          ...page,
          items: page.items.map(({ message, decision, reactions, ...item }) => ({
            ...item,
            message: rawChatMessage(message, decision, reactions, audience),
          })),
        },
      };
    } catch (error) {
      return failure(error, `failed to read group: ${group}`, host.errorDetail);
    }
  }
  const { threadId } = args;
  try {
    // The thread first, so a thread the store doesn't list reads as missing whatever its messages would answer.
    const thread =
      (await host.exact
        ?.getThread({ workspaceId: host.workspaceId, threadId })
        .then((found) => found.thread)
        // The list answers for a thread this read can't give.
        .catch(() => undefined)) ??
      (await host.store.listThreads({ workspaceId: host.workspaceId })).find(
        (candidate) => candidate.id === threadId,
      );
    if (!thread) {
      return {
        ok: false as const,
        reason: `chat thread not found: ${threadId}`,
      };
    }
    const messages = await host.store.listMessages({
      workspaceId: host.workspaceId,
      threadId,
    });
    const currentPath = thread.linkedFile ? await host.filePath(thread.linkedFile.objectId) : null;
    const projection = await host.store
      .getThreadProjection({
        workspaceId: host.workspaceId,
        threadId: thread.id,
        linkedFileAccess: currentPath
          ? { kind: "allowed", path: currentPath }
          : { kind: "unknown" },
      })
      .catch((error: unknown) => {
        // The engine's refusal of a document over its answer limit. The messages were read whole.
        if (!(error instanceof Error && error.message === "projection-exceeds-inband-limit")) {
          throw error;
        }
        return {
          // Older callers require a path. No file is at this one, as at the engine's own.
          path: `.dohc/chats/${thread.id}.md`,
          readOnly: true as const,
          text: "This conversation is too long to show as one document. Read `messages` instead.",
        };
      });
    const decisions = await host.store.listThreadDecisions(host.workspaceId, thread.id);
    const decisionByMessage = new Map(decisions.map((decision) => [decision.messageId, decision]));
    // One read for the whole thread, never one per message.
    const reactionsByMessage = new Map<string, ChatReaction[]>();
    for (const reaction of await host.store.listReactions({
      workspaceId: host.workspaceId,
      threadId: thread.id,
    })) {
      const cells = reactionsByMessage.get(reaction.messageId);
      if (cells) cells.push(reaction);
      else reactionsByMessage.set(reaction.messageId, [reaction]);
    }
    return {
      ok: true as const,
      thread: { ...rawChatThread(thread), ...(await ownerOnlyMark(host, thread)) },
      dispatch: await host.dispatch(thread.id),
      messages: messages.map((message) =>
        rawChatMessage(
          message,
          decisionByMessage.get(message.id),
          reactionsByMessage.get(message.id) ?? [],
          audience,
        ),
      ),
      projection: {
        path: projection.path,
        readOnly: projection.readOnly,
        text: projection.text,
      },
    };
  } catch (error) {
    return failure(error, `failed to read chat: ${threadId}`, host.errorDetail);
  }
}

// A group's stream, or a thread with the branch under a named message. A
// stream marks nothing read; a thread returns what marking it read needs.
export async function showChat(host: ChatsHost, args: Args<"show">): Promise<ShowResult> {
  const channels = await loadChannels(host);
  const group = exactChannel(args.target, channels);
  if (group) {
    const page = await readGroupStream(host, group.engine, args, "cli");
    return {
      stream: {
        group: group.cli,
        ...page,
        // `show` has no reactions in its output.
        items: page.items.map(({ message, decision, reactions: _reactions, ...item }) => ({
          ...item,
          message: cliShowMessage(message, decision),
        })),
      },
    };
  }
  if (args.before || args.limit) {
    throw new OperationError("--before and --limit page a group's stream; name a group");
  }
  const target = await findThreadOrMessage(host, channels, args.target);
  const threadId = target.thread.thread.id;
  const messages =
    target.messages ?? (await host.store.listMessages({ workspaceId: host.workspaceId, threadId }));
  const content = await buildThreadContent(host, target.thread, messages, target.rootMessage);
  const thread = {
    ...content,
    thread: { ...content.thread, ...(await ownerOnlyMark(host, target.thread.thread)) },
    dispatch: await host.dispatch(threadId),
  };
  const latest =
    messages.length === 0
      ? null
      : messages.reduce((current, candidate) =>
          candidate.createdAtMs > current.createdAtMs ||
          (candidate.createdAtMs === current.createdAtMs && candidate.id > current.id)
            ? candidate
            : current,
        );
  return {
    thread,
    read: {
      threadId,
      messageCount: messages.length,
      latest: latest && { createdAtMs: latest.createdAtMs, messageId: latest.id },
      // The store lists a thread in the order its messages arrived.
      lastArrivedMessageId: messages.at(-1)?.id ?? null,
    },
  };
}
