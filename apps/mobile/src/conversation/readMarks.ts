import { compareMessageOrder } from "@dohc/workspace-contracts/chat-order";
import type { ChatMessage, GroupStream } from "../server/workspaceReads";

/** The store's mark, which the screen sends without waiting for it. */
type Marks = {
  markRead(threadId: string, messageId: string, clears: boolean, shown?: readonly string[]): void;
};

/**
 * Marks each thread of `messages` read at its newest message, while `visible`. `clears`: each is its thread's newest,
 * on a screen the server has answered. A message that arrives late leaves the newest as it was, so the mark also says
 * which messages the screen shows.
 */
export function markShown(
  data: Marks | null,
  messages: readonly ChatMessage[] | null,
  visible: boolean,
  clears: boolean,
): void {
  if (!data || !messages || !visible) return;
  const threads = new Map<string, { newest: ChatMessage; shown: string[] }>();
  for (const message of messages) {
    const known = threads.get(message.threadId) ?? { newest: message, shown: [] };
    if (compareMessageOrder(message, known.newest) > 0) known.newest = message;
    known.shown.push(message.id);
    threads.set(message.threadId, known);
  }
  for (const { newest, shown } of threads.values())
    data.markRead(newest.threadId, newest.id, clears, shown);
}

/**
 * The messages of a thread opened at `anchor` that the person has had on screen: those through the newest of the
 * anchor and the messages in `onScreen`. Without an anchor, or with one these messages lack, the list opens at the
 * end and shows the newest, so this is all of them.
 */
export function shownMessages(
  messages: readonly ChatMessage[],
  anchor: string | null,
  onScreen: ReadonlySet<string>,
): readonly ChatMessage[] {
  const opened = messages.find((message) => message.id === anchor);
  if (!opened) return messages;
  let newest = opened;
  for (const message of messages)
    if (onScreen.has(message.id) && compareMessageOrder(message, newest) > 0) newest = message;
  return messages.filter((message) => compareMessageOrder(message, newest) <= 0);
}

/**
 * Marks each post shown read up to its own message, while `visible`, for a post whose thread has an unread message by
 * the counts the chat list read. A post's replies stay as they were.
 */
export function markShownPosts(
  data: Marks | null,
  posts: readonly ChatMessage[] | null,
  unreadThreadIds: ReadonlySet<string> | null,
  visible: boolean,
): void {
  if (!data || !posts || !unreadThreadIds || !visible) return;
  for (const post of posts)
    if (unreadThreadIds.has(post.threadId)) data.markRead(post.threadId, post.id, false);
}

export function markShownLanes(
  data: Marks | null,
  items: readonly { readonly lane: "posts" | "chat"; readonly message: ChatMessage }[] | null,
  shown: "posts" | "chat" | null,
  unreadThreadIds: ReadonlySet<string> | null,
  visible: boolean,
  chatClears: boolean,
): void {
  const lane = (which: "posts" | "chat") =>
    items && (shown === null || shown === which)
      ? items.filter((item) => item.lane === which).map((item) => item.message)
      : null;
  markShown(data, lane("chat"), visible, chatClears);
  markShownPosts(data, lane("posts"), unreadThreadIds, visible);
}

/**
 * Whether a stream shows every message of each chat thread in it: none has a reply the stream leaves out, so a mark on
 * its newest message reads all of them.
 */
export function showsEveryMessage(
  stream: GroupStream,
  messagesByThread: Readonly<Record<string, number>>,
): boolean {
  const shown = new Map<string, number>();
  for (const { lane, message } of stream.items)
    if (lane === "chat") shown.set(message.threadId, (shown.get(message.threadId) ?? 0) + 1);
  return (
    shown.size > 0 && [...shown].every(([id, count]) => (messagesByThread[id] ?? count) === count)
  );
}
