import { workspaceWords } from "@dohc/interface-words/workspace";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { z } from "zod";
import { each, isFields, okAnswer, segment, text, type Fields, type Model } from "./api";
import { createSharedFlights, REQUEST_TIMEOUT_MS, ServerError, type ServerClient } from "./client";

/** A read's value, and the feed's cursor for what the server's copy had synced when it answered. */
export interface Read<T> {
  readonly value: T;
  readonly cursor: string;
}

/**
 * A cursor as the server writes one: the log floor, the log and the live-edit journal, and in a workspace the account
 * joined, a mark of what it reaches, which the server answers `replace` for once that changes.
 */
const CURSOR = /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})(\.[0-9a-f]{16})?$/;
export const isCursor = (value: unknown): value is string =>
  typeof value === "string" && CURSOR.test(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const string = (value: unknown, max = 1_048_576): value is string =>
  typeof value === "string" && value.length <= max;

function operation<T>(
  client: ServerClient,
  workspaceId: string,
  name: string,
  args: object,
  read: (result: unknown) => T | null,
  signal: AbortSignal,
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
    { signal },
  );
}

export const WorkspaceFile = z.object({
  path: z.string(),
  objectId: z.string(),
  /** A Markdown page, by the desktop's rule, which the phone opens to read. */
  page: z.boolean(),
});
export type WorkspaceFile = Model<typeof WorkspaceFile>;

/** Every file in the workspace, in lexical order, as the desktop lists them. */
export function readFiles(
  client: ServerClient,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Read<readonly WorkspaceFile[]>> {
  return operation(
    client,
    workspaceId,
    "listFiles",
    {},
    (result) => {
      const answer = okAnswer(result);
      return each(answer?.files, (file) =>
        isFields(file) && text(file.path) && text(file.objectId, 256)
          ? {
              path: file.path,
              objectId: file.objectId,
              page: fileKindForPath(file.path).displayKind === "markdown",
            }
          : null,
      );
    },
    signal,
  );
}

const ChatGroupKind = z.enum(["group", "dm", "agent"]);
export type ChatGroupKind = Model<typeof ChatGroupKind>;
const isGroupKind = (value: unknown): value is ChatGroupKind =>
  value === "group" || value === "dm" || value === "agent";

const ChatGroupType = z.enum(["posts", "chat", "both"]);
export type ChatGroupType = Model<typeof ChatGroupType>;
const isGroupType = (value: unknown): value is ChatGroupType =>
  value === "posts" || value === "chat" || value === "both";

const Access = z.enum(["read-write", "read-only"]);
const ByThread = z.record(z.string(), z.number());

export const ChatGroup = z.object({
  id: z.string(),
  channelWireId: z.optional(z.string()),
  name: z.string(),
  kind: ChatGroupKind,
  type: z.optional(ChatGroupType),
  access: z.optional(Access),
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
  /** An agent's chat whose agent none of the account's computers has now. Absent otherwise. */
  archived: z.optional(z.literal(true)),
  /** The owner's chats only: the folder a message's added files go into, which the server answers by the desktop's rule. */
  fileFolder: z.optional(z.string()),
});
export type ChatGroup = Model<typeof ChatGroup>;

/** The workspace's groups, direct messages and agent chats, with the account's unread counts. A phone's read never creates General. */
export function readChats(
  client: ServerClient,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Read<readonly ChatGroup[]>> {
  return operation(
    client,
    workspaceId,
    "groupsFull",
    {},
    (result) =>
      each(okAnswer(result)?.groups, (group) => {
        if (
          !isFields(group) ||
          !text(group.id, 256) ||
          !text(group.name, 500) ||
          !isGroupKind(group.kind)
        )
          return null;
        // A thread names its lane, or none, as an older server's does.
        const threads = each(group.threads, (thread) =>
          isFields(thread) &&
          text(thread.id, 256) &&
          count(thread.unreadCount) &&
          count(thread.messageCount) &&
          (thread.lane === undefined || isLane(thread.lane)) &&
          string(thread.title, 4096)
            ? {
                id: thread.id,
                unreadCount: thread.unreadCount,
                messageCount: thread.messageCount,
                post: thread.lane === "posts",
                title: thread.title,
              }
            : null,
        );
        if (threads === null) return null;
        const unreadCount = threads.reduce((sum, thread) => sum + thread.unreadCount, 0);
        const unread = threads.filter((thread) => thread.unreadCount > 0);
        const postThreadIds = threads.filter((thread) => thread.post).map((thread) => thread.id);
        const archived = group.kind === "agent" && group.archived === true;
        const channelWireId = text(group.channelWireId, 256) ? group.channelWireId : undefined;
        const type = isGroupType(group.type) ? group.type : undefined;
        const access =
          group.access === "read-write" || group.access === "read-only" ? group.access : undefined;
        const fileFolder = typeof group.fileFolder === "string" ? group.fileFolder : undefined;
        return Number.isSafeInteger(unreadCount)
          ? {
              id: group.id,
              ...(channelWireId ? { channelWireId } : {}),
              // The default agent's chat is always stored as "My agent"; the desktop says whose it was.
              name:
                archived && group.channelWireId === AGENT_CHANNEL_WIRE_ID
                  ? workspaceWords.yourAgent
                  : group.name,
              ...(archived ? { archived: true as const } : {}),
              kind: group.kind,
              ...(type ? { type } : {}),
              ...(access ? { access } : {}),
              ...(fileFolder === undefined ? {} : { fileFolder }),
              threadIds: threads.map((thread) => thread.id),
              ...(postThreadIds.length > 0
                ? {
                    postThreadIds,
                    postTitles: Object.fromEntries(
                      threads
                        .filter((thread) => thread.post)
                        .map((thread) => [thread.id, thread.title]),
                    ),
                  }
                : {}),
              unreadCount,
              unreadThreadIds: unread.map((thread) => thread.id),
              unreadByThread: Object.fromEntries(
                unread.map((thread) => [thread.id, thread.unreadCount]),
              ),
              messagesByThread: Object.fromEntries(
                unread.map((thread) => [thread.id, thread.messageCount]),
              ),
            }
          : null;
      }),
    signal,
  );
}

/** A file a message names, by its object, its path when sent, or both. */
const ChatAttachment = z.object({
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
});
export type ChatMessage = Model<typeof ChatMessage>;

const isAuthorKind = (value: unknown): value is ChatMessage["authorKind"] =>
  value === "human" || value === "agent" || value === "automation" || value === "link";
/** An optional field: null when absent, undefined when it fails `check`. */
const optional = <T>(value: unknown, check: (value: unknown) => value is T): T | null | undefined =>
  value === undefined ? null : check(value) ? value : undefined;
const id = (value: unknown): value is string => text(value, 256);
const nonEmpty = (value: unknown): value is string => text(value);
const isDecisionState = (value: unknown): value is "open" | "resolved" =>
  value === "open" || value === "resolved";

const readAttachment = (item: unknown): ChatAttachment | null => {
  if (!isFields(item)) return null;
  const objectId = optional(item.objectId, id),
    pathHint = optional(item.pathHint, nonEmpty);
  return objectId === undefined || pathHint === undefined ? null : { objectId, pathHint };
};

const readReaction = (item: unknown): ChatReaction | null =>
  isFields(item) &&
  text(item.emoji, 256) &&
  id(item.authorId) &&
  (item.authorKind === "human" || item.authorKind === "agent") &&
  string(item.authorDisplayName, 256) &&
  count(item.atMs)
    ? {
        emoji: item.emoji,
        authorId: item.authorId,
        authorKind: item.authorKind,
        authorName: item.authorDisplayName,
        atMs: item.atMs,
      }
    : null;

function readMessage(item: unknown): ChatMessage | null {
  if (
    !isFields(item) ||
    !id(item.id) ||
    !id(item.threadId) ||
    !isAuthorKind(item.authorKind) ||
    !text(item.authorDisplayName, 256) ||
    !string(item.body) ||
    !count(item.createdAtMs) ||
    typeof item.needsDecision !== "boolean"
  )
    return null;
  const authorUserId = optional(item.authorUserId, id);
  const parentMessageId = optional(item.parentMessageId, id);
  const decisionState = optional(item.decisionState, isDecisionState);
  const chosenOption = optional(item.chosenOption, nonEmpty);
  const resolvedByMessageId = optional(item.resolvedByMessageId, id);
  const attachments = each(item.attachments, readAttachment);
  const options =
    item.options === undefined
      ? []
      : each(item.options, (value) => (nonEmpty(value) ? value : null));
  const optionDetails =
    item.optionDetails === undefined
      ? []
      : Array.isArray(item.optionDetails) &&
          item.optionDetails.length === options?.length &&
          item.optionDetails.every((detail) => detail === null || nonEmpty(detail))
        ? (item.optionDetails as (string | null)[])
        : null;
  const reactions = item.reactions === undefined ? [] : each(item.reactions, readReaction);
  if (
    authorUserId === undefined ||
    parentMessageId === undefined ||
    decisionState === undefined ||
    chosenOption === undefined ||
    resolvedByMessageId === undefined ||
    attachments === null ||
    options === null ||
    optionDetails === null ||
    reactions === null
  )
    return null;
  // A message asks a decision exactly when it has a decision's state.
  if (item.needsDecision !== (decisionState !== null)) return null;
  return {
    id: item.id,
    threadId: item.threadId,
    authorKind: item.authorKind,
    authorName: item.authorDisplayName,
    ...(authorUserId === null ? {} : { authorUserId }),
    body: item.body,
    createdAtMs: item.createdAtMs,
    parentMessageId,
    attachments,
    needsDecision: item.needsDecision,
    decisionState,
    options,
    optionDetails,
    chosenOption,
    resolvedByMessageId,
    reactions,
  };
}

const Lane = z.enum(["posts", "chat"]);

const StreamItem = z.object({
  /** A post, which opens its thread, or a message in the chat's conversation. */
  lane: Lane,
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

const StreamPosition = z.object({ createdAtMs: z.number(), lane: Lane, id: z.string() });
type StreamPosition = Model<typeof StreamPosition>;

const GroupStream = z.object({
  kind: z.literal("stream"),
  name: z.string(),
  groupKind: ChatGroupKind,
  /** Oldest first. */
  items: z.array(StreamItem),
  /** The newest item the account has read, or null when it has read none. */
  readPosition: z.nullable(StreamPosition),
});
export type GroupStream = Model<typeof GroupStream>;
export const StreamOrMissing = z.union([GroupStream, MissingChat]);

const isLane = (value: unknown): value is "posts" | "chat" => value === "posts" || value === "chat";
const readPosition = (value: unknown): StreamPosition | null =>
  isFields(value) && count(value.createdAtMs) && isLane(value.lane) && id(value.id)
    ? { createdAtMs: value.createdAtMs, lane: value.lane, id: value.id }
    : null;

/** The most a stream read asks for: the server's own cap. */
export const STREAM_PAGE = 100;

/** A chat's latest posts and messages, oldest first. */
export function readStream(
  client: ServerClient,
  workspaceId: string,
  groupId: string,
  signal: AbortSignal,
): Promise<Read<GroupStream | MissingChat>> {
  return operation<GroupStream | MissingChat>(
    client,
    workspaceId,
    "chat",
    { group: groupId, limit: STREAM_PAGE },
    (result) => {
      const missing = missingChat(result);
      if (missing) return missing;
      const stream = okAnswer(result)?.stream;
      if (
        !isFields(stream) ||
        !isFields(stream.group) ||
        !text(stream.group.name, 500) ||
        !isGroupKind(stream.group.kind)
      )
        return null;
      const items = each(stream.items, (item) => {
        const message = isFields(item) ? readMessage(item.message) : null;
        const position = isFields(item) ? readPosition(item.position) : null;
        if (!isFields(item) || message === null || position === null) return null;
        const post: Fields | null = isFields(item.post) ? item.post : null;
        const replyCount = post && count(post.replyCount) ? post.replyCount : 0;
        return {
          lane: position.lane,
          message,
          replyCount,
          lastReplyAtMs: post && count(post.lastReplyAtMs) ? post.lastReplyAtMs : null,
        };
      });
      const read = stream.readPosition === null ? null : readPosition(stream.readPosition);
      if (items === null || (stream.readPosition !== null && read === null)) return null;
      return {
        kind: "stream",
        name: stream.group.name,
        groupKind: stream.group.kind,
        items,
        readPosition: read,
      };
    },
    signal,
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

const streamContextFlights = new WeakMap<
  ServerClient,
  ReturnType<typeof createSharedFlights<unknown>>
>();

/**
 * Shares one in-flight `POST /sync/<ws>/ops/chatContext` (`{ group }`) request
 * between concurrent stream-lanes and wake-context readers.
 */
export async function fetchSharedStreamContext<T>(
  client: ServerClient,
  workspaceId: string,
  groupId: string,
  parse: (body: unknown) => T | null,
  signal: AbortSignal,
  fresh = false,
): Promise<T> {
  const send = (sharedSignal: AbortSignal) =>
    client.send(
      "POST",
      `/sync/${segment(workspaceId)}/ops/chatContext`,
      (body) => (body === undefined ? null : body),
      { group: groupId },
      { signal: sharedSignal },
    );
  let raw: unknown;
  if (fresh) {
    raw = await send(signal);
  } else {
    let flights = streamContextFlights.get(client);
    if (!flights) {
      flights = createSharedFlights<unknown>();
      streamContextFlights.set(client, flights);
    }
    raw = await flights.get(JSON.stringify([workspaceId, groupId]), signal, send);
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
      return stream.kind === "stream" &&
        stream.groupId === groupId &&
        isGroupKind(stream.groupKind) &&
        typeof stream.canPost === "boolean" &&
        typeof stream.canSend === "boolean"
        ? {
            value: {
              kind: "lanes",
              groupKind: stream.groupKind,
              canPost: stream.canPost,
              canSend: stream.canSend,
            },
            cursor: answer.cursor,
          }
        : null;
    },
    signal,
  );
}

const memberAccess = (value: unknown): "read-write" | "read-only" | undefined =>
  value === "read-write" || value === "read-only" ? value : undefined;

const ChatThread = z.object({
  kind: z.literal("thread"),
  id: z.string(),
  title: z.string(),
  access: z.optional(Access),
  /** Oldest first. */
  messages: z.array(ChatMessage),
});
export type ChatThread = Model<typeof ChatThread>;
export const ThreadOrMissing = z.union([ChatThread, MissingChat]);

export function readThread(
  client: ServerClient,
  workspaceId: string,
  threadId: string,
  signal: AbortSignal,
): Promise<Read<ChatThread | MissingChat>> {
  return operation<ChatThread | MissingChat>(
    client,
    workspaceId,
    "chat",
    { threadId },
    (result) => {
      const missing = missingChat(result);
      if (missing) return missing;
      const answer = okAnswer(result);
      const thread = answer?.thread;
      if (!isFields(thread) || !text(thread.id, 256) || !string(thread.title, 4096)) return null;
      const messages = each(answer?.messages, readMessage);
      const access = memberAccess(thread.access);
      return (
        messages && {
          kind: "thread",
          id: thread.id,
          title: thread.title,
          ...(access ? { access } : {}),
          messages,
        }
      );
    },
    signal,
  );
}

const FileCommentThread = z.object({ id: z.string(), title: z.string(), updatedAtMs: z.number() });
export type FileCommentThread = Model<typeof FileCommentThread>;

export const FileChatsRead = z.object({
  fileObjectId: z.nullable(z.string()),
  access: z.optional(Access),
  threads: z.array(FileCommentThread),
});
export type FileChatsRead = Model<typeof FileChatsRead>;

export function readFileChats(
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
): Promise<Read<FileChatsRead>> {
  return operation<FileChatsRead>(
    client,
    workspaceId,
    "fileChats",
    { path },
    (result) => {
      const answer = okAnswer(result);
      if (!answer) return null;
      const id = answer.fileObjectId;
      const fileObjectId = id === null ? null : text(id, 256) ? id : undefined;
      const threads = each(answer.threads, (item) =>
        isFields(item) && text(item.id, 256) && string(item.title, 4096) && count(item.updatedAtMs)
          ? { id: item.id, title: item.title, updatedAtMs: item.updatedAtMs }
          : null,
      );
      if (fileObjectId === undefined || threads === null) return null;
      const access = memberAccess(answer.access);
      return { fileObjectId, ...(access ? { access } : {}), threads };
    },
    signal,
  );
}

/**
 * Marks the account's place in a thread at a message the phone showed. The server moves the mark only forward, so a
 * repeat, or an older one, changes nothing. Resolves once the server took it, or a missing thread or message, which it
 * answers as reads do; rejects on any other answer.
 */
export function markThreadRead(
  client: ServerClient,
  workspaceId: string,
  threadId: string,
  messageId: string,
  signal: AbortSignal,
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
    { signal },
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
): Promise<Read<PageRead>> {
  return operation<PageRead>(
    client,
    workspaceId,
    "documentRead",
    { path },
    (result) => {
      if (!isFields(result)) return null;
      // A page is at most the editor's limit in UTF-8 bytes, so in UTF-16 units too.
      if (result.ok === true) {
        if (!string(result.markdown, LIVE_MARKDOWN_MAX_BYTES)) return null;
        if (result.objectId !== undefined && !text(result.objectId, 256)) return null;
        return {
          kind: "page",
          markdown: result.markdown,
          ...(result.objectId !== undefined ? { objectId: result.objectId } : {}),
        };
      }
      if (result.refusal === "too-large") return { kind: "too-large" };
      return result.refusal === "missing" ? { kind: "missing" } : null;
    },
    signal,
  );
}

/** What changed by kind, with the objects or threads the server knows changed. An empty list means some, unnamed. */
export interface FeedChanges {
  readonly files?: readonly string[];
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
      return {
        cursor: answer.cursor,
        replace: false,
        changed: {
          ...(files ? { files } : {}),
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
  const [floor, log, journal, reach] = cursor.split(".");
  return [
    Number(floor),
    Number(log),
    Number(journal),
    reach === undefined ? "" : `.${reach}`,
  ] as const;
};

/**
 * The cursor that misses neither's changes. Two cursors past one restore take each position's lower value; across a
 * restore, the one from before it, which the server answers with `replace`. Two cursors from different reaches combine
 * to one with no mark, which the server also answers with `replace`.
 */
export function earlierCursor(a: string, b: string): string {
  return pick(a, b, Math.min);
}

/** The cursor past both. */
export function laterCursor(a: string, b: string): string {
  return pick(a, b, Math.max);
}

/** The mark of what the account reached when the server wrote the cursor, or "" for the owner's. */
export const reachOf = (cursor: string) => parts(cursor)[3];

function pick(a: string, b: string, choose: (x: number, y: number) => number): string {
  const [floorA, logA, journalA, reachA] = parts(a);
  const [floorB, logB, journalB, reachB] = parts(b);
  if (floorA !== floorB) return choose(floorA, floorB) === floorA ? a : b;
  const reach = reachA === reachB ? reachA : "";
  return `${floorA}.${choose(logA, logB)}.${choose(journalA, journalB)}${reach}`;
}
