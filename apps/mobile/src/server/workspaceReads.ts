import { workspaceWords } from "@dohc/interface-words/workspace";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { FileChats, PHONE_READS, ThreadBlocks } from "@dohc/workspace-contracts/phone-reads";
import { z } from "zod";
import type { ReportedAgent } from "@dohc/interface-words/notices";
import { each, isFields, okAnswer, parse, segment, text, type Model } from "./api";
import { createSharedFlights, REQUEST_TIMEOUT_MS, ServerError, type ServerClient } from "./client";
import { asked, type Turn } from "./readLane";

/** A read's value, and the feed's cursor for what the server's copy had synced when it answered. */
export interface Read<T> {
  readonly value: T;
  readonly cursor: string;
  /** An older server left out thread lanes. The next chat refresh must read all of them. */
  readonly missingChatLanes?: true;
}

/** A cursor as the server writes one: the log floor, the log and the live-edit journal. */
const CURSOR = /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})$/;
export const isCursor = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const match = CURSOR.exec(value);
  if (!match) return false;
  return (
    Number.isSafeInteger(Number(match[1])) &&
    Number.isSafeInteger(Number(match[2])) &&
    Number.isSafeInteger(Number(match[3]))
  );
};

export function operation<T>(
  client: ServerClient,
  workspaceId: string,
  name: string,
  args: object,
  read: (result: unknown) => T | null,
  signal: AbortSignal,
  /** For an operation the relay's copy answers. */
  turn?: Turn,
): Promise<Read<T>> {
  return client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/${name}`,
    (body) => {
      const answer = okAnswer(body);
      if (!answer || !isCursor(answer.cursor)) return null;
      const value = read(answer.result);
      // The server's copy couldn't do the read, as when its engine failed: the answer is fine, the read isn't.
      if (value === null && isFields(answer.result) && answer.result.ok === false)
        throw new ServerError("refused", 200);
      return value === null ? null : { value, cursor: answer.cursor };
    },
    args,
    { signal, turn },
  );
}

/**
 * Asks with `known`, what this phone holds, and reads whole when the server refuses it, as one put back to an older
 * build does, or when its answer doesn't fit. A whole answer from that build has no tags, so this asks it only once. An
 * answer that was cut off fails like any other: the whole one is far longer, and what the phone holds is still right.
 */
async function askKnown<T>(
  ask: (args: object, read: (result: unknown) => T | null) => Promise<Read<T>>,
  known: unknown,
  changed: (result: unknown) => T | null,
  whole: (result: unknown) => T | null,
): Promise<Read<T>> {
  let unfit = false;
  try {
    return await ask({ known }, (result) => {
      const value = isFields(result) && "changed" in result ? changed(result) : whole(result);
      unfit = value === null;
      return value;
    });
  } catch (error) {
    if (
      !(error instanceof ServerError) ||
      (error.status !== 400 && !(unfit && error.problem === "invalid"))
    )
      throw error;
  }
  return ask({}, whole);
}

export const WorkspaceFile = z.object({
  path: z.string(),
  objectId: z.string(),
  /** A Markdown page, by the desktop's rule, which the phone opens to read. */
  page: z.boolean(),
});
export type WorkspaceFile = Model<typeof WorkspaceFile>;

/**
 * The server's tags for the blocks of a list it answered, by the list. They stay in memory, so a list restored from the
 * cache, or made any other way than from an answer, has none and is read whole.
 */
const fileBlocks = new WeakMap<readonly WorkspaceFile[], FileBlocks>();
interface FileBlocks {
  readonly size: number;
  readonly tags: readonly string[];
  readonly counts: readonly number[];
}
/** `to`, which has the same files as `from`, with the tags of `from`. */
export function withBlocksOf(from: readonly WorkspaceFile[], to: readonly WorkspaceFile[]) {
  const blocks = fileBlocks.get(from);
  if (blocks) fileBlocks.set(to, blocks);
  else fileBlocks.delete(to);
  return to;
}

const workspaceFile = ({ path, objectId }: { path: string; objectId: string }): WorkspaceFile => ({
  path,
  objectId,
  page: fileKindForPath(path).displayKind === "markdown",
});

function wholeFiles(result: unknown) {
  const answer = parse(PHONE_READS.listFiles, result);
  if (!answer?.ok) return null;
  const files = answer.files.map(workspaceFile);
  const { blocks } = answer;
  if (
    blocks &&
    blocks.counts.length === blocks.tags.length &&
    blocks.counts.reduce((sum, each) => sum + each, 0) === files.length
  )
    fileBlocks.set(files, blocks);
  return { settled: answer.settled === true, files };
}

/** The whole list from the blocks that changed and the ones `held` has, or null when they don't make one. */
function changedFiles(held: readonly WorkspaceFile[], blocks: FileBlocks, result: unknown) {
  const answer = parse(PHONE_READS.listFilesChanges, result);
  if (!answer) return null;
  const starts: number[] = [];
  let start = 0;
  for (const each of blocks.counts) {
    starts.push(start);
    start += each;
  }
  const files: WorkspaceFile[] = [];
  const tags: string[] = [];
  const counts: number[] = [];
  for (const block of answer.changed) {
    const kept = typeof block === "number";
    const tag = kept ? blocks.tags[block] : block.tag;
    if (tag === undefined) return null;
    const found = kept
      ? held.slice(starts[block], starts[block]! + blocks.counts[block]!)
      : block.files.map(workspaceFile);
    for (const file of found) files.push(file);
    if (files.length > answer.total) return null;
    tags.push(tag);
    counts.push(found.length);
  }
  if (files.length !== answer.total || new Set(tags).size !== tags.length) return null;
  fileBlocks.set(files, { size: answer.size, tags, counts });
  return { settled: answer.settled === true, files };
}

/**
 * Every file in the workspace, in lexical order, as the desktop lists them. Given the list this phone `held`, tagged by
 * the server, it asks for only the blocks of files that changed and puts the rest from `held` with them.
 */
export async function readFiles(
  client: ServerClient,
  workspaceId: string,
  signal: AbortSignal,
  turn: Turn = asked(),
  held?: readonly WorkspaceFile[] | null,
): Promise<Read<readonly WorkspaceFile[]> & { readonly unsettled?: true }> {
  const ask = (args: object, answer: (result: unknown) => ReturnType<typeof wholeFiles>) =>
    operation(client, workspaceId, "listFiles", args, answer, signal, turn);
  const blocks = held ? fileBlocks.get(held) : undefined;
  const read =
    held && blocks?.tags.length
      ? await askKnown(
          ask,
          { size: blocks.size, tags: blocks.tags },
          (result) => changedFiles(held, blocks, result),
          wholeFiles,
        )
      : await ask({}, wholeFiles);
  return {
    value: read.value.files,
    cursor: read.cursor,
    ...(read.value.settled ? {} : { unsettled: true }),
  };
}

const ChatGroupKind = z.enum(["group", "dm", "agent"]);
export type ChatGroupKind = Model<typeof ChatGroupKind>;

const ChatGroupType = z.enum(["posts", "chat", "both"]);

const ByThread = z.record(z.string(), z.number());

export const ChatGroup = z.object({
  id: z.string(),
  channelWireId: z.optional(z.string()),
  name: z.string(),
  kind: ChatGroupKind,
  type: z.optional(ChatGroupType),
  /** The threads in it, so a change to one can find the chat it's in. */
  threadIds: z.array(z.string()),
  /** The threads in its posts lane, each a post's own, whose answers go at its top. Absent when it has none. */
  postThreadIds: z.optional(z.array(z.string())),
  /** Each post's title, by its thread. Absent when it has no posts. */
  postTitles: z.optional(z.record(z.string(), z.string())),
  /** The account's unread messages across its threads. */
  unreadCount: z.number(),
  unreadThreadIds: z.array(z.string()),
  /** Each unread thread's count, so a thread read on this phone can come off the group's. */
  unreadByThread: ByThread,
  /** Each unread thread's messages, replies included, so a stream can tell whether it shows them all. */
  messagesByThread: ByThread,
  /** The relay currently archives agent chats whose agent no computer has now. */
  archived: z.optional(z.literal(true)),
  /** The owner's chats only: the folder a message's added files go into, which the server answers by the desktop's rule. */
  fileFolder: z.optional(z.string()),
});
export type ChatGroup = Model<typeof ChatGroup>;

/** The workspace's groups, person chats and agent chats, with the account's unread counts. A phone's read never creates General. */
export async function readChats(
  client: ServerClient,
  workspaceId: string,
  signal: AbortSignal,
  turn: Turn = asked(),
): Promise<Read<readonly ChatGroup[]>> {
  const read = await operation(
    client,
    workspaceId,
    "groupsFull",
    {},
    (result) => {
      const answer = parse(PHONE_READS.groupsFull, result);
      if (!answer?.ok) return null;
      const groups = answer.groups.map(chatGroup);
      if (!groups.every((group) => group !== null)) return null;
      return { groups, missingChatLanes: missingLanes(answer.groups) };
    },
    signal,
    turn,
  );
  return {
    value: read.value.groups,
    cursor: read.cursor,
    ...(read.value.missingChatLanes ? { missingChatLanes: true } : {}),
  };
}

const missingLanes = (groups: readonly GroupAnswer[]) =>
  groups.some((group) => group.threads.some((thread) => thread.lane === undefined));

/**
 * `previous` with only the threads in `changed` read again. The server answers every Group, so a rename, a new order or
 * a deleted Group shows too. Rejects as `invalid` when the answer doesn't add up to a whole list: a Group `previous`
 * lacks, or one whose thread count says something else changed. A server too old for the argument refuses with a 400.
 */
export function readChangedChats(
  client: ServerClient,
  workspaceId: string,
  previous: readonly ChatGroup[],
  changed: ReadonlySet<string>,
  signal: AbortSignal,
  turn: Turn,
): Promise<Read<readonly ChatGroup[]>> {
  return operation(
    client,
    workspaceId,
    "groupsFull",
    { threads: [...changed] },
    (result) => {
      const answer = parse(PHONE_READS.groupsFull, result);
      if (!answer?.ok || missingLanes(answer.groups)) return null;
      const before = new Map(previous.map((group) => [group.id, group]));
      const groups = answer.groups.map((group) => {
        const last = before.get(group.id);
        const next = chatGroup(group);
        const merged = last && next && mergeThreads(last, next, changed);
        return merged && merged.threadIds.length === group.threadCount ? merged : null;
      });
      return groups.every((group) => group !== null) ? groups : null;
    },
    signal,
    turn,
  );
}

/** `next`, which lists only the threads in `changed`, with every other thread of `last`. */
function mergeThreads(
  last: ChatGroup,
  next: ChatGroup,
  changed: ReadonlySet<string>,
): ChatGroup | null {
  const ids = (from: readonly string[] = [], to: readonly string[] = []) => [
    ...to,
    ...from.filter((id) => !changed.has(id)),
  ];
  const byThread = <V>(
    from: Readonly<Record<string, V>> = {},
    to: Readonly<Record<string, V>> = {},
  ) =>
    Object.fromEntries([
      ...Object.entries(to),
      ...Object.entries(from).filter(([id]) => !changed.has(id)),
    ]);
  const postThreadIds = ids(last.postThreadIds, next.postThreadIds);
  const unreadByThread = byThread(last.unreadByThread, next.unreadByThread);
  const unreadCount = Object.values(unreadByThread).reduce((sum, count) => sum + count, 0);
  if (!Number.isSafeInteger(unreadCount)) return null;
  return {
    ...next,
    threadIds: ids(last.threadIds, next.threadIds),
    ...(postThreadIds.length > 0
      ? { postThreadIds, postTitles: byThread(last.postTitles, next.postTitles) }
      : {}),
    unreadCount,
    unreadThreadIds: ids(last.unreadThreadIds, next.unreadThreadIds),
    unreadByThread,
    messagesByThread: byThread(last.messagesByThread, next.messagesByThread),
  };
}

type GroupAnswer = Extract<z.output<typeof PHONE_READS.groupsFull>, { ok: true }>["groups"][number];

/** A group as the phone keeps it, or null when its unread count is past a safe integer. */
function chatGroup(group: GroupAnswer): ChatGroup | null {
  const { threads, channelWireId, type, fileFolder } = group;
  const unreadCount = threads.reduce((sum, thread) => sum + thread.unreadCount, 0);
  if (!Number.isSafeInteger(unreadCount)) return null;
  const unread = threads.filter((thread) => thread.unreadCount > 0);
  // A thread names its lane, or none, as an older server's does.
  const posts = threads.filter((thread) => thread.lane === "posts");
  const archived = group.kind === "agent" && group.archived === true;
  return {
    id: group.id,
    ...(channelWireId ? { channelWireId } : {}),
    // The default agent's chat is always stored as "My agent"; the desktop says whose it was.
    name:
      archived && channelWireId === AGENT_CHANNEL_WIRE_ID ? workspaceWords.yourAgent : group.name,
    ...(group.archived ? { archived: true as const } : {}),
    kind: group.kind,
    ...(type ? { type } : {}),
    ...(typeof fileFolder === "string" ? { fileFolder } : {}),
    threadIds: threads.map((thread) => thread.id),
    ...(posts.length > 0
      ? {
          postThreadIds: posts.map((thread) => thread.id),
          postTitles: Object.fromEntries(posts.map((thread) => [thread.id, thread.title])),
        }
      : {}),
    unreadCount,
    unreadThreadIds: unread.map((thread) => thread.id),
    unreadByThread: Object.fromEntries(unread.map((thread) => [thread.id, thread.unreadCount])),
    messagesByThread: Object.fromEntries(unread.map((thread) => [thread.id, thread.messageCount])),
  };
}

/** A file a message names, by its object, its path when sent, or both. */
const ChatAttachment = z.object({
  /** Older servers and saved reads omit the identity a canvas comparison uses. */
  attachmentId: z.optional(z.string()),
  objectId: z.nullable(z.string()),
  pathHint: z.nullable(z.string()),
});
export type ChatAttachment = Model<typeof ChatAttachment>;

/** One person's or agent's reaction to a message. */
const ChatReaction = z.object({
  emoji: z.string(),
  authorId: z.string(),
  authorKind: z.enum(["human", "agent"]),
  authorName: z.string(),
  atMs: z.number(),
});
export type ChatReaction = Model<typeof ChatReaction>;

const ChatMessage = z.object({
  id: z.string(),
  threadId: z.string(),
  authorKind: z.enum(["human", "agent", "automation", "link"]),
  authorName: z.string(),
  /** The sender's account, for a signed-in send. */
  authorUserId: z.optional(z.string()),
  /** What an agent's client reported about itself, which dohc can't check. */
  authorReported: z.optional(
    z.object({
      product: z.optional(z.string()),
      version: z.optional(z.string()),
      model: z.optional(z.string()),
    }),
  ),
  body: z.string(),
  createdAtMs: z.number(),
  /** The message it replies to, or null for one at the top of its thread. */
  parentMessageId: z.nullable(z.string()),
  attachments: z.array(ChatAttachment),
  /** Whether it asks a question or a poll. The rest describe that decision, and are empty or null when it asks none. */
  needsDecision: z.boolean(),
  decisionState: z.nullable(z.enum(["open", "resolved"])),
  /** A poll's choices. A question has none. */
  options: z.array(z.string()),
  /** One explanation per choice, or null for a choice without one. Empty when the poll has none. */
  optionDetails: z.array(z.nullable(z.string())),
  chosenOption: z.nullable(z.string()),
  resolvedByMessageId: z.nullable(z.string()),
  reactions: z.array(ChatReaction),
  /** When the server deleted it. Absent on a message an older build kept. */
  deletedAtMs: z.optional(z.number()),
});
export type ChatMessage = Model<typeof ChatMessage>;

type MessageAnswer = Extract<
  z.output<typeof PHONE_READS.chatThread>,
  { ok: true }
>["messages"][number];

/** What an agent's client reported, or undefined when absent or empty. */
const readReported = (value: MessageAnswer["authorReported"]): ReportedAgent | undefined => {
  if (!value) return undefined;
  const { product, version, model } = value;
  if (product === undefined && version === undefined && model === undefined) return undefined;
  return value;
};

const chatMessage = (message: MessageAnswer): ChatMessage => {
  const authorReported = readReported(message.authorReported);
  return {
    id: message.id,
    threadId: message.threadId,
    authorKind: message.authorKind,
    authorName: message.authorDisplayName,
    ...(message.authorUserId === undefined ? {} : { authorUserId: message.authorUserId }),
    ...(authorReported === undefined ? {} : { authorReported }),
    body: message.body,
    createdAtMs: message.createdAtMs,
    parentMessageId: message.parentMessageId ?? null,
    attachments: message.attachments.map(({ objectId, pathHint, ...identity }) => ({
      ...identity,
      objectId: objectId ?? null,
      pathHint: pathHint ?? null,
    })),
    needsDecision: message.needsDecision,
    decisionState: message.decisionState ?? null,
    options: message.options ?? [],
    optionDetails: message.optionDetails ?? [],
    chosenOption: message.chosenOption ?? null,
    resolvedByMessageId: message.resolvedByMessageId ?? null,
    reactions: (message.reactions ?? []).map(({ authorDisplayName, ...reaction }) => ({
      ...reaction,
      authorName: authorDisplayName,
    })),
    ...(message.deletedAtMs === undefined ? {} : { deletedAtMs: message.deletedAtMs }),
  };
};

const Lane = z.enum(["posts", "chat"]);

const StreamPosition = z.object({ createdAtMs: z.number(), lane: Lane, id: z.string() });
export type StreamPosition = Model<typeof StreamPosition>;

const StreamItem = z.object({
  /** A post, which opens its thread, or a message in the chat's conversation. */
  lane: Lane,
  /** Full stream ordering key (time, lane, thread or message id). Optional for cached entries from older builds. */
  position: z.optional(StreamPosition),
  message: ChatMessage,
  /** The replies under a post, which open its thread. */
  replyCount: z.number(),
  lastReplyAtMs: z.nullable(z.number()),
});
export type StreamItem = Model<typeof StreamItem>;

/** A chat or thread the server no longer has, or this account can't reach, as the server's `missing` refusal says. */
const MissingChat = z.object({ kind: z.literal("missing") });
export type MissingChat = Model<typeof MissingChat>;

const missingChat = (result: unknown): MissingChat | null =>
  isFields(result) && result.ok === false && result.refusal === "missing"
    ? { kind: "missing" }
    : null;

const GroupStream = z.object({
  kind: z.literal("stream"),
  groupId: z.string(),
  name: z.string(),
  groupKind: ChatGroupKind,
  /** Oldest first. */
  items: z.array(StreamItem),
  /** The newest item the account has read, or null when it has read none. */
  readPosition: z.nullable(StreamPosition),
});
export type GroupStream = Model<typeof GroupStream>;
export const StreamOrMissing = z.union([GroupStream, MissingChat]);

/** The most a stream read asks for: the server's own cap. */
export const STREAM_PAGE = 100;

/** A chat's latest posts and messages, oldest first. */
export function readStream(
  client: ServerClient,
  workspaceId: string,
  groupId: string,
  signal: AbortSignal,
  turn: Turn = asked(),
): Promise<Read<GroupStream | MissingChat>> {
  return operation<GroupStream | MissingChat>(
    client,
    workspaceId,
    "chat",
    { group: groupId, limit: STREAM_PAGE },
    (result) => {
      const answer = parse(PHONE_READS.chatStream, result);
      if (!answer?.ok) return answer?.refusal === "missing" ? { kind: "missing" } : null;
      const { group, items, readPosition } = answer.stream;
      // The shared chat read also resolves names. Never put another Group above this one's composer.
      if (group.id !== groupId) return { kind: "missing" };
      return {
        kind: "stream",
        groupId: group.id,
        name: group.name,
        groupKind: group.kind,
        items: items.map(({ position, message, post }) => ({
          lane: position.lane,
          position,
          message: chatMessage(message),
          replyCount: post?.replyCount ?? 0,
          lastReplyAtMs: post?.lastReplyAtMs ?? null,
        })),
        readPosition,
      };
    },
    signal,
    turn,
  );
}

/** Which writes a chat's stream takes, as the server says for the account. */
const StreamLanes = z.object({
  kind: z.literal("lanes"),
  groupKind: ChatGroupKind,
  canPost: z.boolean(),
  canSend: z.boolean(),
});
export type StreamLanes = Model<typeof StreamLanes>;
export const LanesOrMissing = z.union([StreamLanes, MissingChat]);

interface StreamContexts {
  readonly flights: ReturnType<typeof createSharedFlights<unknown>>;
  /** Who shares each request. */
  readonly readers: Map<string, { readonly turn: Turn; readonly signal: AbortSignal }[]>;
}
const streamContexts = new WeakMap<ServerClient, StreamContexts>();

/**
 * Shares one in-flight `POST /sync/<ws>/ops/chatContext` (`{ group }`) request
 * between concurrent stream-lanes and wake-context readers. It takes the turn of whichever still wants it and goes first.
 */
export async function fetchSharedStreamContext<T>(
  client: ServerClient,
  workspaceId: string,
  groupId: string,
  parse: (body: unknown) => T | null,
  signal: AbortSignal,
  turn: Turn,
  fresh = false,
): Promise<T> {
  const send = (sharedSignal: AbortSignal, sharedTurn: Turn) =>
    client.send(
      "POST",
      `/sync/${segment(workspaceId)}/ops/chatContext`,
      (body) => (body === undefined ? null : body),
      { group: groupId },
      { signal: sharedSignal, turn: sharedTurn },
    );
  let raw: unknown;
  if (fresh) {
    raw = await send(signal, turn);
  } else {
    const { flights, readers } = streamContexts.get(client) ?? {
      flights: createSharedFlights<unknown>(),
      readers: new Map(),
    };
    streamContexts.set(client, { flights, readers });
    const key = JSON.stringify([workspaceId, groupId]);
    const own = { turn, signal };
    const answer = flights.get(key, signal, (sharedSignal) => {
      const sharing = [own];
      readers.set(key, sharing);
      const wanting = () =>
        sharing.filter((each) => !each.signal.aborted && each.turn.stillWanted?.() !== false);
      return send(sharedSignal, {
        get order() {
          return Math.max(...wanting().map((each) => each.turn.order));
        },
        stillWanted() {
          if (wanting().length > 0) return true;
          // A reader that comes after this starts a request of its own.
          flights.drop(key);
          return false;
        },
      }).finally(() => {
        if (readers.get(key) === sharing) readers.delete(key);
      });
    });
    const sharing = readers.get(key);
    if (sharing && !sharing.includes(own)) sharing.push(own);
    raw = await answer;
  }
  const parsed = parse(raw);
  if (parsed === null) throw new ServerError("invalid", 200);
  return parsed;
}

/**
 * The lanes of a chat's stream, from the server's context for the phone (`chatContext`, its stream form).
 * Shares an in-flight request with `readChatContext` when both ask for the same stream.
 */
export function readStreamLanes(
  client: ServerClient,
  workspaceId: string,
  groupId: string,
  signal: AbortSignal,
  turn: Turn = asked(),
): Promise<Read<StreamLanes | MissingChat>> {
  return fetchSharedStreamContext<Read<StreamLanes | MissingChat>>(
    client,
    workspaceId,
    groupId,
    (body) => {
      const answer = okAnswer(body);
      if (!answer || !isCursor(answer.cursor)) return null;
      const result = answer.result;
      const missing = missingChat(result);
      if (missing) return { value: missing, cursor: answer.cursor };
      if (isFields(result) && result.ok === false) throw new ServerError("refused", 200);
      if (!isFields(result) || result.ok !== true || !isFields(result.conversation)) return null;
      const stream = result.conversation;
      if (stream.kind !== "stream" || stream.groupId !== groupId) return null;
      const value = parse(StreamLanes, { ...stream, kind: "lanes" });
      return value && { value, cursor: answer.cursor };
    },
    signal,
    turn,
  );
}

/**
 * How this build turns the server's messages into a `ChatThread`. Raise it with any change to what `chatMessage` keeps:
 * a saved thread then reads whole again, since the server can't tell that this phone's copy lacks something.
 */
export const THREAD_FORMAT = 1;

const HeldBlocks = ThreadBlocks.extend({
  format: z.literal(THREAD_FORMAT),
  /** The messages the tags are for. */
  total: z.number(),
});
/** Whether these are the messages the tags are for, by their number. */
const tagsFit = (messages: readonly unknown[], { size, tags, total }: Model<typeof HeldBlocks>) =>
  messages.length === total && tags.length === Math.ceil(total / size);

const ChatThread = z
  .object({
    kind: z.literal("thread"),
    id: z.string(),
    title: z.string(),
    /** Oldest first. */
    messages: z.array(ChatMessage),
    /** The server's tags for `messages`, which ask it for only what changed. Absent from an older server. */
    blocks: z.optional(HeldBlocks).catch(undefined),
  })
  // A damaged saved thread reads as absent.
  .refine(({ messages, blocks }) => !blocks || tagsFit(messages, blocks));
export type ChatThread = Model<typeof ChatThread>;
export const ThreadOrMissing = z.union([ChatThread, MissingChat]);

function wholeThread(result: unknown): ChatThread | MissingChat | null {
  const answer = parse(PHONE_READS.chatThread, result);
  if (!answer?.ok) return answer?.refusal === "missing" ? { kind: "missing" } : null;
  const { thread, messages } = answer;
  const blocks =
    answer.blocks &&
    ({
      ...answer.blocks,
      format: THREAD_FORMAT,
      total: messages.length,
    } as const);
  return {
    kind: "thread",
    id: thread.id,
    title: thread.title,
    messages: messages.map(chatMessage),
    ...(blocks && tagsFit(messages, blocks) ? { blocks } : {}),
  };
}

/** The whole thread from the blocks that changed and the ones `held` has, or null when they don't make one. */
function changedThread(
  held: ChatThread & { blocks: NonNullable<ChatThread["blocks"]> },
  result: unknown,
): ChatThread | null {
  const answer = parse(PHONE_READS.chatThreadChanges, result);
  if (!answer) return null;
  const { size, total, changed, thread } = answer;
  const messages: ChatMessage[] = [];
  const tags: string[] = [];
  for (const [index, block] of changed.entries()) {
    const kept = typeof block === "number";
    const tag = kept ? held.blocks.tags[block] : block.tag;
    const found = kept
      ? held.messages.slice(block * held.blocks.size, (block + 1) * held.blocks.size)
      : block.messages.map(chatMessage);
    const last = index === changed.length - 1;
    if (
      tag === undefined ||
      (last ? found.length < 1 || found.length > size : found.length !== size)
    )
      return null;
    for (const message of found) messages.push(message);
    if (messages.length > total) return null;
    tags.push(tag);
  }
  // With every block full but the last, this also proves the size `held` was cut by.
  if (messages.length !== total || new Set(tags).size !== tags.length) return null;
  return {
    kind: "thread",
    id: thread.id,
    title: thread.title,
    messages,
    blocks: { format: THREAD_FORMAT, size, tags, total },
  };
}

/**
 * A thread, whole. Given the one this phone `held`, tagged by the server, it asks for only the blocks of messages that
 * changed and puts the rest from `held` with them.
 */
export async function readThread(
  client: ServerClient,
  workspaceId: string,
  threadId: string,
  signal: AbortSignal,
  turn: Turn = asked(),
  held?: ChatThread | MissingChat | null,
): Promise<Read<ChatThread | MissingChat>> {
  const read = (args: object, answer: (result: unknown) => ChatThread | MissingChat | null) =>
    operation(client, workspaceId, "chat", { threadId, ...args }, answer, signal, turn);
  if (held?.kind === "thread" && held.blocks?.tags.length && tagsFit(held.messages, held.blocks)) {
    const { blocks } = held;
    return askKnown(
      read,
      blocks.tags,
      (result) => changedThread({ ...held, blocks }, result),
      wholeThread,
    );
  }
  return read({}, wholeThread);
}

export const FileChatsRead = FileChats;
export type FileChatsRead = Model<typeof FileChatsRead>;

export function readFileChats(
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
  turn: Turn = asked(),
): Promise<Read<FileChatsRead>> {
  return operation<FileChatsRead>(
    client,
    workspaceId,
    "fileChats",
    { path },
    (result) => {
      const answer = parse(PHONE_READS.fileChats, result);
      if (!answer?.ok) return null;
      const { fileObjectId, threads } = answer;
      return { fileObjectId, threads };
    },
    signal,
    turn,
  );
}

/**
 * Marks the account's place in a thread at a message the phone showed. The server moves the mark only forward, but every
 * mark also reads the older messages that arrived late, so one that failed goes again only when its thread shows again:
 * its reply may be all that was lost. Resolves once the server took it, or a missing thread or message, which it answers
 * as reads do; rejects on any other answer. It goes after every read that waits for a place, one mark at a time, and
 * unless `stillWanted` says otherwise by then, only the sign-in's end stops it.
 */
export function markThreadRead(
  client: ServerClient,
  workspaceId: string,
  threadId: string,
  messageId: string,
  stillWanted?: () => boolean,
): Promise<void> {
  return client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/markRead`,
    (body) => {
      const answer = okAnswer(body);
      if (!answer || !isFields(answer.result)) return null;
      return answer.result.ok === true || missingChat(answer.result) ? undefined : null;
    },
    { threadId, messageId },
    { turn: { order: 0, alone: true, stillWanted } },
  );
}

/**
 * A page as the server's copy holds it: its Markdown, or why there is none, by the refusal the server names. `missing`
 * is a page not at its path, and the server answers a secret file's page the same way. Its `last` is the text this
 * workspace's store read before the page went, which it keeps showing. `too-large` is a file over the desktop's
 * editor limit, which the server refuses before reading it.
 */
export const PageRead = z.union([
  z.object({ kind: z.literal("page"), markdown: z.string(), objectId: z.optional(z.string()) }),
  z.object({ kind: z.literal("missing"), last: z.optional(z.string()) }),
  z.object({ kind: z.literal("too-large") }),
]);
export type PageRead = Model<typeof PageRead>;

export function readPage(
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
  turn: Turn = asked(),
): Promise<Read<PageRead>> {
  return operation<PageRead>(
    client,
    workspaceId,
    "documentRead",
    { path },
    (result) => {
      const answer = parse(PHONE_READS.documentRead, result);
      if (!answer?.ok) return answer?.refusal ? { kind: answer.refusal } : null;
      // A page is at most the editor's limit in UTF-8 bytes, so in UTF-16 units too.
      if (answer.markdown.length > LIVE_MARKDOWN_MAX_BYTES) return null;
      const { markdown, objectId } = answer;
      return { kind: "page", markdown, ...(objectId === undefined ? {} : { objectId }) };
    },
    signal,
    turn,
  );
}

/** What changed by kind, with the objects or threads the server knows changed. An empty list means some, unnamed. */
export interface FeedChanges {
  readonly files?: readonly string[];
  /** Every change in `files` only wrote new content. Absent when a file might have been added, moved or removed. */
  readonly fileListUnchanged?: true;
  readonly pages?: readonly string[];
  readonly chats?: readonly string[];
}

/** `replace` when the server can't continue from the cursor: everything read before must be read again. */
export type FeedAnswer =
  | { readonly cursor: string; readonly replace: true }
  | { readonly cursor: string; readonly replace: false; readonly changed: FeedChanges };

/** The longest the server holds a feed request open: its own cap is 30 s. */
export const FEED_HOLD_MS = 25_000;

const ids = (value: unknown): readonly string[] | null | undefined =>
  value === undefined ? undefined : each(value, (id) => (text(id, 256) ? id : null));

/** Waits up to `holdMs` for a change after `since`, and answers what changed and the next cursor. */
export function readChanges(
  client: ServerClient,
  workspaceId: string,
  since: string,
  options: {
    readonly holdMs: number;
    readonly signal: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<FeedAnswer> {
  const query = `since=${encodeURIComponent(since)}&hold=${options.holdMs}`;
  return client.send(
    "GET",
    `/sync/${segment(workspaceId)}/ops/changes?${query}`,
    (body) => {
      const answer = okAnswer(body);
      if (!answer || !isCursor(answer.cursor)) return null;
      if (answer.replace === true) return { cursor: answer.cursor, replace: true };
      const changed = answer.changed;
      if (!isFields(changed)) return null;
      const files = ids(changed.files),
        pages = ids(changed.pages),
        chats = ids(changed.chats);
      if (files === null || pages === null || chats === null) return null;
      const { fileListUnchanged } = changed;
      if (fileListUnchanged !== undefined && fileListUnchanged !== true) return null;
      return {
        cursor: answer.cursor,
        replace: false,
        changed: {
          ...(files ? { files } : {}),
          ...(fileListUnchanged ? { fileListUnchanged } : {}),
          ...(pages ? { pages } : {}),
          ...(chats ? { chats } : {}),
        },
      };
    },
    undefined,
    {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? options.holdMs + REQUEST_TIMEOUT_MS,
      held: options.holdMs > 0,
    },
  );
}

const parts = (cursor: string) => {
  const [floor, log, journal] = cursor.split(".");
  return [Number(floor), Number(log), Number(journal)] as const;
};

/**
 * The cursor that misses neither's changes. Two cursors past one restore take each position's lower value; across a
 * restore, the one from before it, which the server answers with `replace`.
 */
export function earlierCursor(a: string, b: string): string {
  return pick(a, b, Math.min);
}

/** The cursor past both. */
export function laterCursor(a: string, b: string): string {
  return pick(a, b, Math.max);
}

/** The restore floor the server wrote in the cursor. */
export const floorOf = (cursor: string) => parts(cursor)[0];

/** Whether `a` is at or past `b` on both log and journal within the same restore floor. */
export function cursorCovers(a: string, b: string): boolean {
  const [floorA, logA, journalA] = parts(a);
  const [floorB, logB, journalB] = parts(b);
  return floorA === floorB && logA >= logB && journalA >= journalB;
}

function pick(a: string, b: string, choose: (x: number, y: number) => number): string {
  const [floorA, logA, journalA] = parts(a);
  const [floorB, logB, journalB] = parts(b);
  if (floorA !== floorB) return choose(floorA, floorB) === floorA ? a : b;
  return `${floorA}.${choose(logA, logB)}.${choose(journalA, journalB)}`;
}

/** Where a work reference opens, or null where this account can't open it. */
export type WorkDestination = z.output<typeof PHONE_READS.workReferences>["references"][string];

/**
 * Where each work reference opens in the workspace, by reference. A reference the answer leaves out reads as null. A
 * canvas's answer names the feed cursor it is sure to hold, on a server that sends one.
 */
export async function readWorkReferences(
  client: ServerClient,
  workspaceId: string,
  references: readonly string[],
  signal: AbortSignal,
  purpose?: "canvas",
): Promise<{
  readonly references: Readonly<Record<string, WorkDestination>>;
  readonly cursor: string | null;
}> {
  return await client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/workReferences`,
    (body) => {
      const answer = okAnswer(body);
      const result = answer && parse(PHONE_READS.workReferences, answer.result);
      return result
        ? { references: result.references, cursor: isCursor(answer.cursor) ? answer.cursor : null }
        : null;
    },
    { references, ...(purpose === "canvas" ? { canvas: true } : {}) },
    { signal },
  );
}
