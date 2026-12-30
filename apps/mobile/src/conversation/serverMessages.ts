import { markColor } from "../palette";
import { formatDay } from "../dateFormat";
import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  chatMentions,
  formatChatWorkReferenceToken,
  scanChatLinks,
} from "@dohc/workspace-contracts/chat-mentions";
import { continuesRun } from "@dohc/workspace-contracts/conversation";
import { chatWords } from "@dohc/interface-words/notices";
import { accountDisplayNameOf } from "@dohc/security-contract/share-discussion";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { accountAuthorName, cutText } from "@dohc/workspace-contracts/names";
import { postText } from "@dohc/workspace-contracts/post-text";
import type {
  ChatAttachment,
  ChatMessage,
  ChatThread,
  GroupStream,
  StreamItem,
  StreamPosition,
} from "../server/workspaceReads";
import { decisionOf, type Shown } from "./decisionAnswers";
import type { PhoneMention } from "./mentionDraft";
import type { LocalRow } from "./outboxMessages";
import type { Author, Message, Segment } from "./types";

// A chat's messages from the server, as the conversation draws them: under a line for each day, with a follow-up
// that continues its author's run drawn without its avatar and byline.

export type ConversationItem =
  | { readonly type: "day"; readonly key: string; readonly label: string }
  /** The line above the first message the reader hadn't read when the conversation opened. */
  | { readonly type: "unread"; readonly key: string; readonly count: number }
  | {
      readonly type: "message";
      readonly key: string;
      readonly message: Message;
      readonly continued: boolean;
      readonly afterExtras: boolean;
    };

let formatOffset = Number.NaN;
let timeFormat: Intl.DateTimeFormat;
let dayFormat: Intl.DateTimeFormat;
// A time shows hours and minutes, so every moment in one minute formats the same. Cleared with the formats.
const TIMES_KEPT = 512;
const times = new Map<number, string>();
function ensureFormats() {
  const offset = new Date().getTimezoneOffset();
  if (offset === formatOffset) return;
  formatOffset = offset;
  timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  times.clear();
}
export const timeOf = (ms: number) => {
  ensureFormats();
  const minute = Math.floor(ms / 60_000);
  const kept = times.get(minute);
  if (kept !== undefined) return kept;
  if (times.size >= TIMES_KEPT) times.clear();
  const made = timeFormat.format(ms);
  times.set(minute, made);
  return made;
};

/**
 * Who wrote a message. Its ID is the author's kind and display name, so a person and an agent that share a name are
 * two authors. The server keeps no colour for a person, so their mark takes a fill by their name, the same in every
 * chat.
 */
function author(entry: ChatMessage): Author {
  const id = `${entry.authorKind}:${entry.authorName}`;
  if (entry.authorKind === "agent")
    return {
      id,
      name: entry.authorName,
      kind: "agent",
      ...(entry.authorReported ? { reported: entry.authorReported } : {}),
    };
  return personAuthor(id, entry.authorName);
}

/** Up to two initials from a person's name, for their mark. */
export const personInitials = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase() ?? "")
    .join("");

/** A person by name, with their initials and the fill their name takes in every chat. */
export function personAuthor(id: string, name: string): Author {
  const initials = personInitials(name);
  return { id, name, kind: "person", initials, hue: markColor(name) };
}

/**
 * The author of a message only this phone has: the account, by the name the server will give the message, from its
 * name as the server has it (`SignIn.accountName`). Until that name is read, `accountName` is undefined and it's You.
 */
export const localAuthor = (accountName: string | null | undefined): Author =>
  personAuthor(
    "local:you",
    accountName === undefined
      ? chatWords.you
      : accountAuthorName(accountDisplayNameOf(accountName)),
  );

// Times, dates, prices and choices like Yes/No can all appear in a short answer.
const address = /:\/\/|mailto:|\S@|\\|(?:^|[\s(<~.])\/\S|[\p{L}\d-]\.\p{L}{2,}/iu;
const canQuote = (text: string, message: ChatMessage) =>
  !address.test(text) &&
  text !== message.authorUserId &&
  text !== message.id &&
  text !== message.threadId;

// A bounded prefix keeps the work per reply small even when many replies quote one long message.
// Drop complete links via the chat parser, then any token cut short at the edge of the prefix.
function replyExcerpt(message: ChatMessage, limit: number): string {
  const words = bodySegments(message.body.slice(0, 512), [])
    .map((part) => ("text" in part ? part.text : " "))
    .join("")
    .replace(/@\[[^\r\n]*/gu, " ")
    .replace(/\[([^[\]\r\n]+)\]\(\S+/gu, "$1")
    .split(/\s+/u)
    .filter((word) => word && canQuote(word, message));
  return cutText(words.join(" "), limit);
}

function parentLabel(parent: ChatMessage | undefined, question: ChatMessage | undefined): string {
  if (!parent) return `${chatWords.reply} · ${chatWords.workLinkUnavailable}`;
  const author = accountDisplayNameOf(parent.authorName);
  const name = author && !author.includes("@[") && canQuote(author, parent) ? author : "";
  const source = question && (replyExcerpt(question, 48) || chatWords.answer);
  const excerpt = replyExcerpt(parent, question ? 20 : 80);
  const target = excerpt ? `“${excerpt}”` : name || (parent.body ? chatWords.workLink : "");
  const label = target ? chatWords.replyTo(target) : chatWords.reply;
  return [source, label, excerpt && name].filter(Boolean).join(" · ");
}

/**
 * Index the full thread once for its rows and controls. A poll answer can sit beside its question.
 * A unique resolution identifies a quoted “B” unless another question may sit below that answer.
 */
export function threadMessages(thread: ChatThread | null) {
  const byId = new Map<string, ChatMessage>();
  const duplicates = new Set<string>();
  const questions = new Map<string, ChatMessage | null>();
  for (const entry of thread?.messages ?? []) {
    if (byId.has(entry.id)) duplicates.add(entry.id);
    byId.set(entry.id, entry);
    const answer = entry.resolvedByMessageId;
    if (entry.needsDecision && entry.decisionState === "resolved" && answer !== null) {
      questions.set(answer, questions.has(answer) ? null : entry);
    }
  }
  const shown: Shown = (id) => byId.get(id);
  const visible = (entry: ChatMessage | null | undefined) =>
    entry &&
    entry.threadId === thread?.id &&
    entry.deletedAtMs === undefined &&
    !duplicates.has(entry.id)
      ? entry
      : undefined;
  // A reply to an ancestor can discuss a nested poll. Deletion clears the poll fields, so
  // tombstones count too. Keep just the quote for each ancestor, visiting it once across all chains.
  const visited = new Set<string>();
  for (const entry of thread?.messages ?? []) {
    if (entry.threadId !== thread?.id) continue;
    if (!entry.needsDecision && entry.deletedAtMs === undefined) continue;
    let id = entry.parentMessageId;
    while (id !== null && !visited.has(id)) {
      visited.add(id);
      const ancestor = byId.get(id);
      if (!ancestor || ancestor.threadId !== entry.threadId) break;
      questions.delete(id);
      id = ancestor.parentMessageId;
    }
  }
  const bases =
    thread?.messages.map((entry) => {
      const id = entry.parentMessageId;
      if (id === null || entry.deletedAtMs !== undefined) return serverMessage(entry, null, shown);
      const parent = id !== entry.id && visible(entry) ? visible(byId.get(id)) : undefined;
      const question = visible(questions.get(id));
      const source =
        question && question.id !== id && question.id !== entry.id ? question : undefined;
      return serverMessage(entry, null, shown, parentLabel(parent, source));
    }) ?? null;
  return { byId, shown, bases };
}

// A read that keeps an unchanged message's object and reply context keeps its drawn message too. A
// question or poll is drawn again each time: its card shows the replies the read has.
const plainMessages = new WeakMap<
  ChatMessage,
  { readonly key: string; readonly message: Message }
>();

/** A message from the server, with its question or poll as the server has it. */
export function serverMessage(
  entry: ChatMessage,
  replies: { count: number; lastMs: number } | null,
  shown?: Shown,
  replyContext?: string,
): Message {
  if (entry.decisionState !== null) return drawnMessage(entry, replies, shown, replyContext);
  ensureFormats();
  const key = `${formatOffset}:${replies ? `${replies.count}:${replies.lastMs}` : ""}`;
  const kept = plainMessages.get(entry);
  if (kept && kept.key === key && kept.message.replyContext === replyContext) return kept.message;
  const message = drawnMessage(entry, replies, shown, replyContext);
  plainMessages.set(entry, { key, message });
  return message;
}

function drawnMessage(
  entry: ChatMessage,
  replies: { count: number; lastMs: number } | null,
  shown?: Shown,
  replyContext?: string,
): Message {
  const deleted = entry.deletedAtMs !== undefined;
  const decision = deleted ? null : decisionOf(entry, [], shown);
  return {
    id: entry.id,
    threadId: entry.threadId,
    author: author(entry),
    at: timeOf(entry.createdAtMs),
    minute: Math.floor(entry.createdAtMs / 60_000),
    run: {
      createdAtMs: entry.createdAtMs,
      authorKind: entry.authorKind,
      authorDisplayName: entry.authorName,
      authorGroup: entry.authorName,
      authorUserId: entry.authorUserId,
    },
    body: deleted ? [] : [{ text: entry.body }],
    ...(!deleted && replyContext ? { replyContext } : {}),
    ...(!deleted && entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
    ...(deleted ? { deleted: true as const } : {}),
    ...(replies ? { replies: { count: replies.count, last: timeOf(replies.lastMs) } } : {}),
    ...(decision ? { decision } : {}),
  };
}

/**
 * A post, message or reply only this phone has, by `you`. Its ID is the one the server will give it, so the row keeps
 * its place when a read brings the server's. It has no time of its own: its state shows in the time's place.
 */
export function localMessage(row: LocalRow, you: Author): Message {
  return {
    id: row.messageId,
    author: you,
    at: "",
    minute: 0,
    ...(row.title ? { title: [{ text: row.title }] } : {}),
    ...(row.lane === "posts" ? { post: true as const } : {}),
    ...(row.waitsFor ? { waitsFor: row.waitsFor } : {}),
    body: [{ text: row.mark.body }],
    local: row.mark,
    ...(row.replyable
      ? {
          replyable: {
            operationId: row.mark.operationId,
            messageId: row.messageId,
            threadId: row.threadId,
          },
        }
      : {}),
  };
}

/**
 * `body` with each `@handle` that names one of `candidates` drawn as a mention, and each file link drawn as its file,
 * as the desktop's chat draws them. A file link the message attached keeps its file's object, so it still opens the
 * file after a rename.
 */
export function bodySegments(
  body: string,
  candidates: readonly PhoneMention[],
  attachments: readonly ChatAttachment[] = [],
): Segment[] {
  const { files, works } = scanChatLinks(body);
  const objects = attachedObjects(
    files.map((file) => file.path),
    attachments,
  );
  const marks = [
    ...chatMentions(body, candidates, files).map(({ start, end, candidate }) => ({
      start,
      end,
      segment: {
        mention: body.slice(start + 1, end),
        ...(candidate.kind === "agent" ? { agent: true } : {}),
      } as Segment,
    })),
    ...files.map((file) => ({
      start: file.start,
      end: file.end,
      segment: {
        file: file.path,
        ...(file.headingAnchor ? { heading: file.headingAnchor } : {}),
        ...(objects.has(file.path) ? { objectId: objects.get(file.path)! } : {}),
      },
    })),
    ...works.map((work) => ({
      start: work.start,
      end: work.end,
      segment: { work: work.reference },
    })),
  ].sort((a, b) => a.start - b.start);
  const segments: Segment[] = [];
  let at = 0;
  for (const { start, end, segment } of marks) {
    if (start > at) segments.push({ text: body.slice(at, start) });
    segments.push(segment);
    at = end;
  }
  if (at < body.length || segments.length === 0) segments.push({ text: body.slice(at) });
  return segments;
}

/**
 * Each linked path's attached object, as the desktop resolves file mentions (chatFileMentions.ts): an attachment sent
 * at that exact path first, then one at the path without its edge spaces. Each attachment names one path.
 */
function attachedObjects(
  paths: readonly string[],
  attachments: readonly ChatAttachment[],
): ReadonlyMap<string, string> {
  const objects = new Map<string, string>();
  if (attachments.length === 0) return objects;
  const unused = attachments.filter(
    (attachment): attachment is { objectId: string; pathHint: string } =>
      attachment.objectId !== null && attachment.pathHint !== null,
  );
  const unique = [...new Set(paths)];
  const assign = (match: (path: string, hint: string) => boolean) => {
    for (const path of unique) {
      if (objects.has(path)) continue;
      const index = unused.findIndex((attachment) => match(path, attachment.pathHint));
      if (index < 0) continue;
      objects.set(path, unused[index]!.objectId);
      unused.splice(index, 1);
    }
  };
  assign((path, hint) => hint === path);
  assign((path, hint) => path.trim() !== path && hint === path.trim());
  return objects;
}

/** The message with its mentions of `candidates` and its files drawn, or the same message when its text has none. */
export function withLinks(message: Message, candidates: readonly PhoneMention[]): Message {
  const attachments = message.attachments ?? [];
  const body = linked(message.body, candidates, attachments);
  const title = message.title && linked(message.title, candidates, attachments);
  return body === message.body && title === message.title
    ? message
    : { ...message, body, ...(title ? { title } : {}) };
}

function linked(
  segments: readonly Segment[],
  candidates: readonly PhoneMention[],
  attachments: readonly ChatAttachment[],
) {
  const [only] = segments;
  if (segments.length !== 1 || only === undefined || !("text" in only)) return segments;
  const drawn = bodySegments(only.text, candidates, attachments);
  return drawn.some((segment) => !("text" in segment)) ? drawn : segments;
}

export const segmentWords = (segment: Segment): string =>
  "text" in segment
    ? segment.text
    : "mention" in segment
      ? `@${segment.mention}`
      : "work" in segment
        ? formatChatWorkReferenceToken(segment.work)
        : segment.file.slice(segment.file.lastIndexOf("/") + 1);

const drawsAsPicture = (path: string) =>
  fileKindForPath(path).displayKind === "image" && !path.toLowerCase().endsWith(".svg");

export interface LinkedFile {
  readonly path: string;
  readonly heading?: string;
  /** The attached file's object, which finds its current path after a rename. */
  readonly objectId?: string;
}

type Block =
  | { readonly kind: "words"; readonly segments: readonly Segment[] }
  | { readonly kind: "picture"; readonly path: string; readonly objectId?: string }
  | { readonly kind: "files"; readonly files: readonly LinkedFile[] };

const isPicture = (segment: Segment) =>
  "file" in segment && segment.heading === undefined && drawsAsPicture(segment.file);

function lines(segments: readonly Segment[]): Segment[][] {
  const split: Segment[][] = [[]];
  for (const segment of segments) {
    if (!("text" in segment)) {
      split.at(-1)!.push(segment);
      continue;
    }
    segment.text.split("\n").forEach((text, index) => {
      if (index > 0) split.push([]);
      if (text !== "") split.at(-1)!.push({ text });
    });
  }
  return split;
}

const blank = (segment: Segment) => "text" in segment && segment.text.trim() === "";

/**
 * A message's words, pictures and files as the phone lays them out: each picture on its own, a line of only file links
 * as a row of files, and every other line among the words.
 */
export function bodyBlocks(segments: readonly Segment[]): Block[] {
  const blocks: Block[] = [];
  let words: Segment[] = [];
  const flush = () => {
    const first = words.findIndex((segment) => !blank(segment));
    if (first >= 0) {
      const start = blocks.length > 0 ? first : 0;
      let end = words.length - 1;
      while (end > first && blank(words[end]!)) end -= 1;
      const kept = words.slice(start, end + 1);
      const trim = (index: number, edge: RegExp) => {
        const segment = kept[index]!;
        if ("text" in segment) kept[index] = { text: segment.text.replace(edge, "") };
      };
      if (blocks.length > 0) trim(0, /^\s+/u);
      trim(kept.length - 1, /\s+$/u);
      blocks.push({ kind: "words", segments: kept });
    }
    words = [];
  };
  const addFile = (file: LinkedFile) => {
    const previous = blocks.at(-1);
    if (previous?.kind === "files") (previous.files as LinkedFile[]).push(file);
    else blocks.push({ kind: "files", files: [file] });
  };
  for (const line of lines(segments)) {
    const onlyFiles =
      line.some((segment) => "file" in segment) &&
      line.every((segment) => "file" in segment || blank(segment));
    if (onlyFiles) flush();
    else if (words.length > 0) words.push({ text: "\n" });
    for (const segment of line) {
      if ("file" in segment && isPicture(segment)) {
        flush();
        blocks.push({
          kind: "picture",
          path: segment.file,
          ...(segment.objectId ? { objectId: segment.objectId } : {}),
        });
      } else if (onlyFiles) {
        if ("file" in segment)
          addFile({
            path: segment.file,
            ...(segment.heading ? { heading: segment.heading } : {}),
            ...(segment.objectId ? { objectId: segment.objectId } : {}),
          });
      } else words.push(segment);
    }
  }
  flush();
  return blocks;
}

const dayKey = (ms: number) => {
  const date = new Date(ms);
  return date.getFullYear() * 10_000 + date.getMonth() * 100 + date.getDate();
};

const datedLabel = (at: number, year: number) =>
  new Date(at).getFullYear() === year ? dayFormat.format(at) : formatDay(at);

export interface Unread {
  readonly firstId: string;
  readonly count: number;
}

const itemPosition = (item: StreamItem): StreamPosition =>
  item.position ?? {
    createdAtMs: item.message.createdAtMs,
    lane: item.lane,
    id: item.lane === "posts" ? item.message.threadId : item.message.id,
  };

function compareStreamPosition(left: StreamPosition, right: StreamPosition): number {
  if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
  if (left.lane !== right.lane) return left.lane === "posts" ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * The first unread item in a stream's loaded window, derived per thread so a newer read post cannot hide earlier
 * unread chat messages, and comparing full stream positions (time, lane, id) when bounding a chat thread by `read`.
 */
export function streamUnread(
  items: readonly StreamItem[],
  read: GroupStream["readPosition"],
  unreadByThread: Readonly<Record<string, number>>,
  messagesByThread: Readonly<Record<string, number>> = {},
): Unread | null {
  if (items.length === 0) return null;
  const chatByThread = new Map<string, number[]>();
  const unreadIndices = new Set<number>();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.lane === "chat") {
      const list = chatByThread.get(item.message.threadId);
      if (list) list.push(index);
      else chatByThread.set(item.message.threadId, [index]);
      continue;
    }
    const unread = unreadByThread[item.message.threadId] ?? 0;
    if (unread <= 0) continue;
    const total = messagesByThread[item.message.threadId];
    const openingUnread =
      total !== undefined
        ? unread >= total
        : read === null || compareStreamPosition(itemPosition(item), read) > 0;
    if (openingUnread) unreadIndices.add(index);
  }

  const readThreadId =
    read !== null && read.lane === "chat"
      ? (items.find(
          (item) => item.lane === "chat" && compareStreamPosition(itemPosition(item), read) === 0,
        )?.message.threadId ?? null)
      : null;

  for (const [threadId, indices] of chatByThread) {
    const unread = unreadByThread[threadId] ?? 0;
    if (unread <= 0) continue;
    // Count back across every shown item only when the stream holds every message of the thread (no replies or
    // truncation omitted); otherwise bound by `read` (the channel's newest read top-level item) so replies cannot
    // pull the New line above already-read messages.
    const total = messagesByThread[threadId];
    const allMessagesShown = total !== undefined && indices.length >= total;
    const readIsThisThread =
      read !== null &&
      read.lane === "chat" &&
      (readThreadId === threadId || (readThreadId === null && chatByThread.size === 1));
    const boundedByRead = read !== null && (readIsThisThread || !allMessagesShown);
    const eligible = boundedByRead
      ? indices.filter((index) => compareStreamPosition(itemPosition(items[index]!), read) > 0)
      : indices;
    for (const index of eligible.slice(-unread)) unreadIndices.add(index);
  }

  if (unreadIndices.size === 0) return null;
  let firstIndex = items.length;
  for (const index of unreadIndices) {
    if (index < firstIndex) firstIndex = index;
  }
  const first = items[firstIndex];
  return first ? { firstId: first.message.id, count: unreadIndices.size } : null;
}

/** The first unread message in a thread's loaded window, clamped to what is loaded. */
export function threadUnread(
  messages: readonly { readonly id: string }[],
  unreadCount: number,
): Unread | null {
  if (unreadCount <= 0 || messages.length === 0) return null;
  const count = Math.min(unreadCount, messages.length);
  const first = messages[messages.length - count];
  return first ? { firstId: first.id, count } : null;
}

/** The latched unread boundary for one conversation key. */
export interface UnreadLatch {
  readonly key: string;
  readonly unread: Unread | null;
}

/**
 * Computes the next unread latch for `key`. Keeps the latched value while `key` stays; clears a prior key's latch when
 * `key` changes before the new boundary settles; when `final` is false (a cached read that may miss newer messages),
 * latches a found boundary without locking `null`.
 */
export function nextUnreadLatch(
  kept: UnreadLatch | null,
  key: string,
  ready: boolean,
  find: () => Unread | null,
  final = true,
): { readonly next: UnreadLatch | null; readonly unread: Unread | null } {
  if (kept?.key === key) return { next: kept, unread: kept.unread };
  if (!ready) return { next: null, unread: null };
  const unread = find();
  if (unread !== null || final) return { next: { key, unread }, unread };
  return { next: null, unread: null };
}

/** Whether the New line has been on screen since `unread` was taken, or is still away above it. */
export interface UnreadSeen {
  readonly unread: Unread | null;
  readonly state: "away" | "seen";
}

/**
 * Reconciles the unread pill against the currently viewable list keys. Once seen, the line stays seen; when the New
 * line sits below the viewport on open (as in a thread opened at its post), the upward pill stays hidden; flinging past
 * the line from below marks it seen; an unchanged state keeps its object so scrolling draws nothing.
 */
export function reconcileUnreadSeen(
  seen: UnreadSeen | null,
  unread: Unread | null,
  items: readonly ConversationItem[],
  unreadIndex: number,
  viewableKeys: ReadonlySet<string>,
): UnreadSeen | null {
  if (!unread || unreadIndex < 0) return seen;
  if (seen?.unread === unread && seen.state === "seen") return seen;
  const unreadKey = items[unreadIndex]?.key;
  if ((unreadKey !== undefined && viewableKeys.has(unreadKey)) || viewableKeys.has(unread.firstId))
    return { unread, state: "seen" };
  const minVisible = items.findIndex((item) => viewableKeys.has(item.key));
  if (minVisible < 0) return seen;
  if (minVisible < unreadIndex)
    return seen?.unread === unread && seen.state === "away" ? { unread, state: "seen" } : seen;
  if (seen?.unread === unread && seen.state === "away") return seen;
  return { unread, state: "away" };
}

/**
 * The server's messages under their days, then the messages only this phone has, each with its own byline. `unread`
 * puts the New line above the first message the reader hadn't read, which starts its own run.
 */
export function conversationItems(
  messages: readonly Message[],
  nowMs: number,
  local: readonly Message[] = [],
  unread?: Unread | null,
): ConversationItem[] {
  const today = dayKey(nowMs);
  const previousDay = new Date(nowMs);
  const year = previousDay.getFullYear();
  const yesterday = dayKey(previousDay.setDate(previousDay.getDate() - 1));
  ensureFormats();
  const items: ConversationItem[] = [];
  let day: number | null = null;
  for (const [index, entry] of messages.entries()) {
    const at = entry.minute * 60_000;
    const key = dayKey(at);
    if (key !== day) {
      day = key;
      const label =
        key === today
          ? workspaceWords.today
          : key === yesterday
            ? workspaceWords.yesterday
            : datedLabel(at, year);
      items.push({ type: "day", key: `day:${key}`, label });
    }
    const previous = index > 0 ? messages[index - 1] : undefined;
    const first = unread != null && unread.count > 0 && entry.id === unread.firstId;
    if (first) items.push({ type: "unread", key: `unread:${unread.firstId}`, count: unread.count });
    // A follow-up after a thread link sits a little further away, so it doesn't read as part of it.
    items.push({
      type: "message",
      key: entry.id,
      message: entry,
      continued: !first && entry.run !== undefined && continuesRun(previous?.run, entry.run),
      afterExtras: previous?.replies !== undefined,
    });
  }
  for (const [index, entry] of local.entries()) {
    const previous = index > 0 ? local[index - 1] : messages[messages.length - 1];
    items.push({
      type: "message",
      key: entry.id,
      message: entry,
      continued: false,
      afterExtras: previous?.replies !== undefined,
    });
  }
  return items;
}

const words = (segments: readonly Segment[]) => segments.map(segmentWords).join("");

/**
 * A post as a posts Group's feed draws it, as the desktop's card does (`postText`): its title heads it, or its first
 * line when the title is the one derived from that line or none is known, and the rest of its text follows. Its time is
 * the clock today and the day before that.
 */
export function asPost(message: Message, title: string | undefined, nowMs: number): Message {
  const body = words(message.body);
  const newline = body.indexOf("\n");
  // A deleted post shows no heading, as the desktop's card does, though its thread keeps a title from its first line.
  const { heading, excerpt } = message.deleted
    ? { heading: "", excerpt: "" }
    : title
      ? postText(title, body)
      : {
          heading: (newline === -1 ? body : body.slice(0, newline)).trim(),
          excerpt: newline === -1 ? "" : body.slice(newline + 1).trim(),
        };
  const atMs = message.minute * 60_000;
  ensureFormats();
  return {
    ...message,
    title: [{ text: heading }],
    body: [{ text: excerpt }],
    ...(message.local
      ? {}
      : {
          at:
            dayKey(atMs) === dayKey(nowMs)
              ? timeOf(atMs)
              : datedLabel(atMs, new Date(nowMs).getFullYear()),
        }),
  };
}

/**
 * A posts Group's feed, newest first: the posts only this phone has, each followed by the replies that wait for it,
 * then its other messages, as answers, then the server's.
 */
export function feedItems(
  messages: readonly Message[],
  local: readonly Message[] = [],
): ConversationItem[] {
  const posts = local.filter((message) => message.post).reverse();
  const ids = new Set(posts.map((post) => post.id));
  const replies = local.filter((message) => !message.post);
  return [
    ...posts.flatMap((post) => [post, ...replies.filter((reply) => reply.waitsFor === post.id)]),
    ...replies.filter((reply) => reply.waitsFor === undefined || !ids.has(reply.waitsFor)),
    ...[...messages].reverse(),
  ].map((message) => ({
    type: "message",
    key: message.id,
    message,
    continued: false,
    afterExtras: false,
  }));
}
