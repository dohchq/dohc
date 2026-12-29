import {
  CHAT_WAKE_WAIT_MAX_MS,
  PHONE_MENTION_CANDIDATES_MAX,
  ChatWakeView,
  PhoneChatContext,
  PhoneWakeChanges,
  type PhoneAgentRuns,
  type PhoneChatWake,
  type PhoneMentionCandidate,
} from "@dohc/workspace-contracts/chat-wakes";
import { z } from "zod";
import { isFields, okAnswer, parse, segment, text } from "./api";
import { isRefusalReason } from "./chatWrites";
import { REQUEST_TIMEOUT_MS, ServerError, type ServerClient } from "./client";
import { asked, type Turn } from "./readLane";
import { fetchSharedStreamContext, isCursor, type MissingChat } from "./workspaceReads";

// The relay also sends lane permissions. Older replies can omit fields that only the lane reader uses.
const [stream, thread] = PhoneChatContext.shape.conversation.options;
const Context = PhoneChatContext.extend({
  conversation: z.discriminatedUnion("kind", [
    stream.pick({ kind: true, groupId: true }).strip(),
    thread.pick({ kind: true, threadId: true, nextBefore: true }).strip(),
  ]),
}).strip();

export function phoneWakeChanges(body: unknown) {
  const answer = parse(PhoneWakeChanges, body);
  if (!answer) return null;
  const { ok: _ok, ...change } = answer;
  return change;
}

/** A conversation whose wakes the phone reads: a chat's stream, or a thread. */
export type WakeTarget =
  | { readonly kind: "stream"; readonly groupId: string }
  | { readonly kind: "thread"; readonly threadId: string };

/**
 * One page of a conversation's context: who it can mention, its wakes, the wake cursor it was read at, and a thread's
 * older boundary.
 */
export interface ChatContextPage {
  readonly kind: "context";
  readonly mentions: readonly PhoneMentionCandidate[];
  readonly wakes: readonly PhoneChatWake[];
  readonly wakeCursor: string;
  /** The message order before which a thread's older page starts, or null once its first message is covered. */
  readonly nextBefore: number | null;
}

/** The longest the server holds a wake-changes request open: the contract's `CHAT_WAKE_WAIT_MAX_MS`. */
export const WAKE_HOLD_MS = CHAT_WAKE_WAIT_MAX_MS;

/** One context page: a stream's newest items, or a thread's newest messages before `before`. */
export function readChatContext(
  client: ServerClient,
  workspaceId: string,
  target: WakeTarget,
  signal: AbortSignal,
  before?: number,
  fresh = false,
  turn: Turn = asked(),
): Promise<ChatContextPage | MissingChat> {
  const read = (body: unknown): ChatContextPage | MissingChat | null => {
    const answer = okAnswer(body);
    if (!answer || !isCursor(answer.cursor)) return null;
    const { result } = answer;
    if (isFields(result) && result.ok === false) {
      if (result.refusal === "missing") return { kind: "missing" };
      // The server's copy couldn't do the read: the answer is fine, the read isn't.
      throw new ServerError("refused", 200);
    }
    const parsed = parse(Context, result);
    if (!parsed) return null;
    const { conversation, mentions, wakes, wakeCursor } = parsed;
    if (target.kind === "stream")
      return conversation.kind === "stream" && conversation.groupId === target.groupId
        ? { kind: "context", mentions, wakes, wakeCursor, nextBefore: null }
        : null;
    if (conversation.kind !== "thread" || conversation.threadId !== target.threadId) return null;
    if (wakes.some((wake) => wake.threadId !== target.threadId)) return null;
    // An older page starts before the page it follows, so paging always ends.
    const { nextBefore } = conversation;
    if (nextBefore !== null && before !== undefined && nextBefore >= before) return null;
    return { kind: "context", mentions, wakes, wakeCursor, nextBefore };
  };
  if (target.kind === "stream")
    return fetchSharedStreamContext(client, workspaceId, target.groupId, read, signal, turn, fresh);
  return client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/chatContext`,
    read,
    { threadId: target.threadId, ...(before === undefined ? {} : { before }) },
    { signal, turn },
  );
}

/** A conversation's context across its pages. */
export interface ConversationContext {
  /** Each page's candidates, newest page first, without repeats, and at most 256, as one page's are. */
  readonly mentions: readonly PhoneMentionCandidate[];
  readonly wakes: readonly PhoneChatWake[];
  readonly wakeCursor: string;
}

/**
 * Every wake of a conversation the phone shows, and who it can mention. A stream's context covers the items its read
 * shows. The phone's thread read has no message order, so a thread's pages are followed to its first message. The
 * cursor is the earliest page's, so a change during the paging is still answered by `readWakeChanges`.
 */
export async function readConversationWakes(
  client: ServerClient,
  workspaceId: string,
  target: WakeTarget,
  signal: AbortSignal,
  fresh = false,
  turn: Turn = asked(),
): Promise<ConversationContext | MissingChat> {
  const mentions = new Map<string, PhoneMentionCandidate>();
  const wakes: PhoneChatWake[] = [];
  let wakeCursor: string | null = null;
  let before: number | undefined;
  for (;;) {
    const page = await readChatContext(client, workspaceId, target, signal, before, fresh, turn);
    if (page.kind === "missing") return page;
    for (const row of page.mentions)
      if (mentions.size < PHONE_MENTION_CANDIDATES_MAX) mentions.set(JSON.stringify(row), row);
    wakes.push(...page.wakes);
    wakeCursor =
      wakeCursor === null ? page.wakeCursor : earlierWakeCursor(wakeCursor, page.wakeCursor);
    if (page.nextBefore === null) return { mentions: [...mentions.values()], wakes, wakeCursor };
    before = page.nextBefore;
  }
}

/** `replace` when every context must be read again. Otherwise the threads whose wakes changed, which may be none. */
export type WakeChanges = (
  | { readonly cursor: string; readonly replace: true }
  | { readonly cursor: string; readonly replace: false; readonly threads: readonly string[] }
) & {
  /** The agents running now, when the read asked. Absent from a server older than this. */
  readonly runs?: PhoneAgentRuns;
};

/**
 * Waits up to `holdMs` for a wake change after `since` in the workspace, and answers what changed and the next cursor.
 * With `runs`, the last answer's digest or empty, it also answers the agents running there, and a change to them ends
 * the wait. Only such a read may have no `since`, which a server older than runs refuses with a 400.
 */
export function readWakeChanges(
  client: ServerClient,
  workspaceId: string,
  since: string | null,
  options: { readonly holdMs: number; readonly signal: AbortSignal; readonly runs?: string },
): Promise<WakeChanges> {
  const query = [
    ...(since === null ? [] : [`since=${encodeURIComponent(since)}`]),
    `hold=${options.holdMs}`,
    ...(options.runs === undefined ? [] : [`runs=${options.runs}`]),
  ].join("&");
  return client.send(
    "GET",
    `/sync/${segment(workspaceId)}/ops/wakeChanges?${query}`,
    (body): WakeChanges | null => {
      const answer = phoneWakeChanges(body);
      if (!answer) return null;
      return "replace" in answer ? answer : { ...answer, replace: false };
    },
    undefined,
    {
      signal: options.signal,
      timeoutMs: options.holdMs + REQUEST_TIMEOUT_MS,
      held: options.holdMs > 0,
    },
  );
}

/**
 * A Try again's answer. `retried` names the generation the server answered, which proves nothing ran; the phone shows
 * nothing of it and reads the conversation's context again. `refused` doesn't mean the wake didn't start. `missing`:
 * the server has no wake the account may see by that ID.
 */
export type RetryWakeAnswer =
  | { readonly kind: "retried"; readonly wake: ChatWakeView }
  | { readonly kind: "refused" }
  | { readonly kind: "missing" };

/** The `result` of a Try again's answer (services/sync-relay/src/accountChatWrites.ts `runAccountRetryWake`), or null. */
export function retryWakeResult(result: unknown): RetryWakeAnswer | null {
  if (!isFields(result)) return null;
  if (result.ok === true) {
    const wake = parse(ChatWakeView, result.wake);
    return wake && { kind: "retried", wake };
  }
  if (result.ok === false && result.refusal === "refused" && isRefusalReason(result.reason))
    return { kind: "refused" };
  if (result.ok === false && result.refusal === "missing" && text(result.reason))
    return { kind: "missing" };
  return null;
}

/** As long as a chat write waits: the relay syncs its copy, twice at most, before it answers. */
const RETRY_TIMEOUT_MS = 30_000;

/**
 * Tries a wake again, `POST /sync/<workspace>/ops/retryWake`. The same operation ID sent again answers the generation
 * the first answered. The cursor is checked, never used: a retry moves neither the feed nor the wake cursor.
 */
export function retryWake(
  client: ServerClient,
  workspaceId: string,
  operationId: string,
  wakeId: string,
  signal: AbortSignal,
): Promise<RetryWakeAnswer> {
  return client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/retryWake`,
    (body): RetryWakeAnswer | null => {
      const answer = okAnswer(body);
      if (!answer || !isCursor(answer.cursor)) return null;
      const result = retryWakeResult(answer.result);
      if (result?.kind === "retried" && result.wake.workspaceId !== workspaceId) return null;
      return result;
    },
    { operationId, wakeId },
    { signal, timeoutMs: RETRY_TIMEOUT_MS },
  );
}

/** The lower of two wake cursors. Each is decimal text without leading zeros, so a shorter one is lower. */
export function earlierWakeCursor(a: string, b: string): string {
  if (a.length !== b.length) return a.length < b.length ? a : b;
  return a <= b ? a : b;
}
