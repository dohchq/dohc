// The rules a conversation is drawn by, the same on the desktop, the phone and the share page. Each client turns its
// own messages into these shapes and keeps only how it draws them.

/** Whether two moments fall on the same local calendar day. */
export function sameChatDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return (
    x.getFullYear() === y.getFullYear() &&
    x.getMonth() === y.getMonth() &&
    x.getDate() === y.getDate()
  );
}

const RUN_WINDOW_MS = 5 * 60_000;

/** What decides whether a message joins the run before it. */
export interface RunMessage {
  readonly createdAtMs: number;
  /** human, agent, automation or link. */
  readonly authorKind: string;
  readonly authorDisplayName: string;
  /**
   * Who wrote it, as finely as the client tells authors apart: the desktop's presentation group, or the display name
   * where the client knows no more.
   */
  readonly authorGroup: string;
  /** The sender's account, for a signed-in send. */
  readonly authorUserId?: string | null | undefined;
}

/**
 * Whether a message continues the run before it, and so is drawn without its own avatar and byline: the same local
 * day, the same kind of author in the same group, and less than 5 minutes apart. Every connected agent shares one
 * group, so an agent's run also needs the same name. People on a relay can share one group too, so two messages from
 * different accounts never join.
 */
export function continuesRun(previous: RunMessage | undefined, message: RunMessage): boolean {
  if (previous === undefined) return false;
  const before = previous.authorUserId ?? null;
  const after = message.authorUserId ?? null;
  return (
    sameChatDay(previous.createdAtMs, message.createdAtMs) &&
    previous.authorKind === message.authorKind &&
    previous.authorGroup === message.authorGroup &&
    (message.authorKind !== "agent" || previous.authorDisplayName === message.authorDisplayName) &&
    (before === null || after === null || before === after) &&
    message.createdAtMs - previous.createdAtMs < RUN_WINDOW_MS
  );
}

/** What places a message in a thread. */
export interface ThreadMessage {
  readonly id: string;
  readonly parentMessageId?: string | null | undefined;
}

export interface Threads<M> {
  /** The conversation as the stream shows it, in the order given: every message that isn't a reply to a loaded one. */
  readonly top: readonly M[];
  /** Each thread's replies, in the order given, by the first message of their chain. */
  readonly replies: ReadonlyMap<string, readonly M[]>;
  /** The first message of the thread a reply sits in; undefined for a message on top or one not given. */
  rootOf(id: string): string | undefined;
}

/**
 * A conversation's messages, split into the stream and its threads. A reply to a reply joins its first message's
 * thread. A reply whose parent isn't given stays in the stream, so nothing is hidden.
 */
export function splitThreads<M extends ThreadMessage>(messages: readonly M[]): Threads<M> {
  const parents = new Map(messages.map((message) => [message.id, message.parentMessageId ?? null]));
  const top: M[] = [];
  const replies = new Map<string, M[]>();
  const roots = new Map<string, string>();
  for (const message of messages) {
    const root = chainRoot(message, (id) => parents.get(id));
    if (root === message.id) {
      top.push(message);
      continue;
    }
    roots.set(message.id, root);
    const thread = replies.get(root);
    if (thread) thread.push(message);
    else replies.set(root, [message]);
  }
  return { top, replies, rootOf: (id) => roots.get(id) };
}

/** Where an answer goes: a thread, and the message it hangs from, if any. */
export interface AnswerPlace {
  readonly threadId: string;
  readonly parentMessageId: string | null;
}

/**
 * Where an answer to `question` goes. A post's answer goes at the top of the post's thread. An answer beside the
 * question, such as a poll's choice or an applied change, goes under the question's own parent. Any other answer goes
 * under the first message of the question's reply chain that `parentOf` knows, which is the question itself when it
 * has no parent.
 */
export function answerPlace(
  question: ThreadMessage & { readonly threadId: string },
  parentOf: (id: string) => string | null | undefined,
  how: { readonly post: boolean; readonly beside: boolean },
): AnswerPlace {
  const { threadId } = question;
  if (how.post) return { threadId, parentMessageId: null };
  if (how.beside) return { threadId, parentMessageId: question.parentMessageId ?? null };
  return { threadId, parentMessageId: chainRoot(question, parentOf) };
}

// The first message of a reply chain that `parentOf` knows; undefined from it means not given. A chain that comes
// back on itself leaves the message where it is.
function chainRoot(
  message: ThreadMessage,
  parentOf: (id: string) => string | null | undefined,
): string {
  let root = message.id;
  let parent = message.parentMessageId ?? null;
  for (const seen = new Set([root]); parent !== null;) {
    if (seen.has(parent)) return message.id;
    const next = parentOf(parent);
    if (next === undefined) break;
    root = parent;
    seen.add(root);
    parent = next;
  }
  return root;
}
