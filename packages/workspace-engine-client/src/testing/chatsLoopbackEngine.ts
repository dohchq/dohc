import { nameSlug as slug } from "@dohc/workspace-contracts/names";
import {
  chatMentionTokens,
  scanMentionTokens,
  normalizeHandle,
} from "@dohc/workspace-contracts/chat-mentions";
import { createHash } from "node:crypto";
import { classifyEngineFilePath } from "@dohc/security-contract";
import { hasIgnoredSegment, validateUserWritePath } from "@dohc/workspace-core";
import type { Event, JsonValue, Request, Response } from "../protocol";
import type { EngineTransport } from "../ydoc/ydocLiveAdapter";
import { asObject, optionalString } from "./json";
import type { ChatReportedAgent } from "@dohc/workspace-contracts/engine";
import { OPEN_QUESTIONS_MAX } from "@dohc/workspace-contracts/open-questions";
import {
  isChatWorkStatus,
  isWorkUrl,
  type ChatWorkReport,
} from "@dohc/workspace-contracts/chat-work";
import {
  CHATS_METHOD,
  type ChatActor,
  type ChatAgentReadState,
  type ChatAttachment,
  type ChatBookmark,
  type ChatChannel,
  type ChatDecision,
  type ChatDispatch,
  type ChatDispatchClaim,
  type ChatFeedReadState,
  type ChatFeedItem,
  type ChatFollow,
  type ChatLocalAttachmentParams,
  type ChatMention,
  type ChatMessage,
  type ChatProjectionFileAccess,
  type ChatReaction,
  type ChatRun,
  type ChatsJsonObject,
  type ChatStreamPosition,
  type ChatThread,
  type ChatThreadPause,
  type ChatThreadReadState,
} from "../chats/chatsWireContract";

const INBAND_CONTENT_CAP_BYTES = 48 * 1024;
const MAX_PAGE_LIMIT = 500;
const DEFAULT_PAGE_LIMIT = 200;
// The longest ID the desktop opens a thread or message by, as the engine counts it.
const DESKTOP_ID_MAX = 200;

interface WorkspaceState {
  channels: Map<string, ChatChannel & { wireId: string | null }>;
  threads: Map<string, ChatThread>;
  messages: Map<string, ChatMessage>;
  threadMessages: Map<string, string[]>;
  attachments: Map<string, ChatAttachment>;
  decisions: Map<string, ChatDecision>;
  reactions: Map<string, ChatReaction>;
  contentRevisions: Map<string, number>;
  mentions: ChatMention[];
  // Each reader's place in each thread, by agentReadKey.
  agentReads: Map<string, ChatAgentReadState>;
  humanReads: Map<string, number>;
  humanReadStates: Map<string, ChatThreadReadState>;
  followRecords: Map<string, ChatFollow>;
  feedReads: Map<string, ChatFeedReadState>;
  bookmarks: Map<string, ChatBookmark>;
  dispatches: Map<string, ChatDispatch>;
  runs: Map<string, ChatRun>;
  runLinks: Map<string, string>;
  pauses: Map<string, ChatThreadPause>;
  // Each automation message's chain depth, which stays in the engine.
  chainDepths: Map<string, number>;
  // File threads created untitled. Each takes its first message's first
  // line, as in the engine.
  untitled: Set<string>;
}

type LedgerEntry = { fingerprint: string; result: JsonValue };

/** The engine's rule: an automation message names its Collection automation, and only it does. */
function messageAutomation(authorKind: string, value: unknown): ChatMessage["automation"] {
  if (value === undefined || value === null) {
    if (authorKind === "automation") throw new Error("invalid-input");
    return undefined;
  }
  if (authorKind !== "automation" || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid-input");
  const { automationId, chainDepth, ...rest } = value as Record<string, unknown>;
  const match =
    typeof automationId === "string" ? /^collection:[A-Za-z0-9_-]+#.+$/su.exec(automationId) : null;
  if (
    Object.keys(rest).length > 0 ||
    !match ||
    automationId !== (automationId as string).trim() ||
    typeof chainDepth !== "number" ||
    !Number.isInteger(chainDepth) ||
    chainDepth < 1 ||
    chainDepth > 64
  ) {
    throw new Error("invalid-input");
  }
  return { automationId: automationId as string };
}

function strictObject(
  value: JsonValue,
  label: string,
  allowed: readonly string[],
): ChatsJsonObject {
  const object = asObject(value, label);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new Error("invalid-parameters");
  }
  return object;
}

// The daemon's rule: only an agent's message names its agent, and only a
// person's message wakes agents, each once by a valid id.
function messageAgents(params: ChatsJsonObject): {
  authorAgentId: string | undefined;
  wakeAgentIds: string[];
} {
  const authorAgentId = optionalString(params, "authorAgentId");
  if (
    authorAgentId !== undefined &&
    (params.authorKind !== "agent" || !AGENT_ID_PATTERN.test(authorAgentId))
  ) {
    throw new Error("invalid-input");
  }
  const listed = params.wakeAgentIds ?? [];
  const valid = Array.isArray(listed)
    ? listed.filter(
        (agentId): agentId is string =>
          typeof agentId === "string" && AGENT_ID_PATTERN.test(agentId),
      )
    : [];
  const wakeAgentIds = [...new Set(valid)];
  if (
    !Array.isArray(listed) ||
    valid.length !== listed.length ||
    (listed.length > 0 && params.authorKind !== "human") ||
    wakeAgentIds.length > MAX_WAKE_AGENTS
  ) {
    throw new Error("invalid-input");
  }
  return { authorAgentId, wakeAgentIds };
}

const MAX_WAKE_AGENTS = 64;

const MAX_REPORTED_AGENT_CHARS = 64;

// The daemon's rule: only an agent's message carries what it reported. Each
// part is printable text with no surrounding space, a version needs its
// product, and a report with no parts is no report.
function messageReported(params: ChatsJsonObject): ChatReportedAgent | undefined {
  if (params.authorReported === undefined) return undefined;
  const reported = strictObject(params.authorReported, "authorReported", [
    "product",
    "version",
    "model",
  ]);
  const parts: ChatReportedAgent = {};
  for (const key of ["product", "version", "model"] as const) {
    const value = optionalString(reported, key);
    if (value === undefined) continue;
    if (
      value === "" ||
      value.length > MAX_REPORTED_AGENT_CHARS ||
      value.trim() !== value ||
      /\p{Cc}/u.test(value)
    ) {
      throw new Error("invalid-input");
    }
    parts[key] = value;
  }
  if (Object.keys(parts).length === 0) return undefined;
  if (
    params.authorKind !== "agent" ||
    (parts.version !== undefined && parts.product === undefined)
  ) {
    throw new Error("invalid-input");
  }
  return parts;
}

// The daemon's rule: only an agent's message reports work, with a known
// status and, when it gives a link, a web address.
function messageWork(params: ChatsJsonObject): ChatWorkReport | undefined {
  if (params.work === undefined) return undefined;
  const work = strictObject(params.work, "work", ["status", "url"]);
  const url = optionalString(work, "url");
  if (
    params.authorKind !== "agent" ||
    !isChatWorkStatus(work.status) ||
    (url !== undefined && !isWorkUrl(url))
  ) {
    throw new Error("invalid-input");
  }
  return { status: work.status, ...(url !== undefined ? { url } : {}) };
}

// The daemon's rule: a thread's Work card is its newest work report.
function threadWork(state: WorkspaceState, threadId: string) {
  const newest = threadMessages(state, threadId)
    .filter((message) => message.work !== undefined)
    .at(-1);
  if (!newest?.work) return undefined;
  return {
    ...newest.work,
    messageId: newest.id,
    author: newest.author,
    ...(newest.authorOwnerDisplayName
      ? { authorOwnerDisplayName: newest.authorOwnerDisplayName }
      : {}),
    ...(newest.authorUserId ? { authorUserId: newest.authorUserId } : {}),
    ...(newest.authorAgentId ? { authorAgentId: newest.authorAgentId } : {}),
    reportedAtMs: newest.createdAtMs,
  };
}

function requiredString(object: ChatsJsonObject, key: string, code = "invalid-input"): string {
  const value = object[key];
  if (typeof value !== "string") throw new Error(code);
  return value;
}

// The place unnamed agents share. No agent id is empty.
const OUTSIDE_RUN_READER = "";
const agentReadKey = (reader: string, threadId: string) => `${reader}\0${threadId}`;
const MAX_AGENT_REQUESTERS = 64;
const MAX_AUTHOR_USER_ID_CHARS = 200;

type AgentReader =
  | { kind: "run"; runId: string }
  | { kind: "unnamed"; requesters: string[]; unattributedCounts: boolean }
  | {
      kind: "connected";
      agentId: string;
      handle: string;
      requesters: string[];
      unattributedCounts: boolean;
    };

// The engine's handle rule: one mention token, stored as mentions store it.
function mentionHandle(value: string): string {
  const input = value.trim();
  const token = scanMentionTokens("@" + input)[0];
  if (
    !token ||
    token.end !== 1 + input.replace(/[._-]+$/u, "").length ||
    !/^[\p{L}\p{N}\p{M}._-]+$/u.test(input)
  ) {
    throw new Error("invalid-message-body");
  }
  return normalizeHandle(token.handle);
}

// The engine's reader rules. Each kind takes only its own fields. An agent
// you run has a valid id, a handle, and at most 64 accounts, each kept once.
// The binding is the reader as sent, so a cursor works only for that reader.
function agentReaderParam(params: ChatsJsonObject): { reader: AgentReader; binding: string } {
  const value = params.reader ?? null;
  const kind = asObject(value, "reader").kind;
  if (kind === "run") {
    const runId = requiredString(
      strictObject(value, "reader", ["kind", "runId"]),
      "runId",
      "invalid-parameters",
    );
    return { reader: { kind: "run", runId }, binding: `run\0${runId}` };
  }
  if (kind !== "unnamed" && kind !== "connected") throw new Error("invalid-parameters");
  const object = strictObject(
    value,
    "reader",
    kind === "unnamed"
      ? ["kind", "requesters", "unattributedCounts"]
      : ["kind", "agentId", "handle", "requesters", "unattributedCounts"],
  );
  const listed = Array.isArray(object.requesters) ? object.requesters : [];
  const requesters = listed.filter((account): account is string => typeof account === "string");
  const unattributedCounts = object.unattributedCounts;
  if (
    !Array.isArray(object.requesters) ||
    requesters.length !== listed.length ||
    typeof unattributedCounts !== "boolean"
  ) {
    throw new Error("invalid-parameters");
  }
  const counts = unattributedCounts ? "1" : "0";
  const agentId =
    kind === "connected" ? requiredString(object, "agentId", "invalid-parameters") : "";
  const handle = kind === "connected" ? requiredString(object, "handle", "invalid-parameters") : "";
  const binding = (
    kind === "connected"
      ? ["connected", agentId, handle, counts, ...requesters]
      : ["unnamed", counts, ...requesters]
  ).join("\0");
  if (
    (kind === "connected" && !AGENT_ID_PATTERN.test(agentId)) ||
    requesters.length > MAX_AGENT_REQUESTERS
  )
    throw new Error("invalid-input");
  const accounts: string[] = [];
  for (const requester of requesters) {
    const account = normalizeAuthorUserId(requester);
    if (!accounts.includes(account)) accounts.push(account);
  }
  if (kind === "unnamed")
    return { reader: { kind, requesters: accounts, unattributedCounts }, binding };
  const normalized = {
    agentId,
    handle: mentionHandle(handle),
    requesters: accounts,
    unattributedCounts,
  };
  return { reader: { kind: "connected", ...normalized }, binding };
}

// A post by the reader's person, not from the CLI: by one of its accounts,
// or with no account when that counts.
function byRequester(
  message: ChatMessage,
  reader: { requesters: string[]; unattributedCounts: boolean },
): boolean {
  return (
    message.author.kind === "human" &&
    message.origin === undefined &&
    (message.authorUserId === undefined
      ? reader.unattributedCounts
      : reader.requesters.includes(message.authorUserId))
  );
}

// The engine stores an account id trimmed, and refuses an empty or long one.
function normalizeAuthorUserId(value: string): string {
  const account = value.trim();
  if (account === "" || account.length > MAX_AUTHOR_USER_ID_CHARS)
    throw new Error("invalid-sender");
  return account;
}

function readCoordinate(value: JsonValue): { createdAtMs: number; messageId: string } {
  const object = strictObject(value, "after", ["createdAtMs", "messageId"]);
  const createdAtMs = optionalInteger(object, "createdAtMs");
  const messageId = optionalString(object, "messageId");
  if (createdAtMs === undefined || messageId === undefined) throw new Error("invalid-parameters");
  return { createdAtMs, messageId };
}

// Messages after the first one `posted` matches in each thread, in thread order.
function messagesAfterFirstPost(
  state: WorkspaceState,
  posted: (message: ChatMessage) => boolean,
): ChatMessage[] {
  const after: ChatMessage[] = [];
  for (const ids of state.threadMessages.values()) {
    let found = false;
    for (const id of ids) {
      const message = state.messages.get(id);
      if (!message) continue;
      if (found) after.push(message);
      else found = posted(message);
    }
  }
  return after;
}

function isAgentChat(state: WorkspaceState, thread: ChatThread | undefined): boolean {
  const channelId = thread?.channelId;
  return channelId !== undefined && state.channels.get(channelId)?.kind === "agent";
}

function optionalBoolean(object: ChatsJsonObject, key: string): boolean | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error("invalid-parameters");
  return value;
}

function optionalSafeInteger(
  object: ChatsJsonObject,
  key: string,
  minimum = 0,
): number | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error("invalid-parameters");
  }
  return value as number;
}

function requiredSafeInteger(object: ChatsJsonObject, key: string, code = "invalid-input"): number {
  const value = object[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(code);
  return value as number;
}

function optionalInteger(object: ChatsJsonObject, key: string): number | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) throw new Error("invalid-parameters");
  return value as number;
}

function requiredInteger(object: ChatsJsonObject, key: string): number {
  const value = object[key];
  if (!Number.isSafeInteger(value)) throw new Error("invalid-input");
  return value as number;
}

function requiredBoolean(object: ChatsJsonObject, key: string): boolean {
  const value = object[key];
  if (typeof value !== "boolean") throw new Error("invalid-input");
  return value;
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function jsonResult(value: unknown): JsonValue {
  return jsonClone(value) as JsonValue;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeNonempty(value: string, code: string): string {
  const normalized = value.normalize("NFC").trim();
  if (normalized.length === 0) throw new Error(code);
  return normalized;
}

function normalizeTrimmed(value: string, code: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) throw new Error(code);
  return normalized;
}

const MAX_MESSAGE_BODY_BYTES = 64 * 1024;

// Mirrors the daemon `normalize_body` (dohc-engine-domain chats.rs): CRLF/CR -> LF,
// trimEnd only (leading whitespace preserved), non-empty, <= 64 KiB UTF-8. Used for
// both the stored body and the idempotency fingerprint so the loopback matches the
// daemon byte-for-byte instead of NFC-trimming both ends.
function normalizeMessageBody(value: string): string {
  const normalized = value.replace(/\r\n?/gu, "\n").trimEnd();
  if (
    normalized.length === 0 ||
    new TextEncoder().encode(normalized).length > MAX_MESSAGE_BODY_BYTES
  ) {
    throw new Error("invalid-message-body");
  }
  return normalized;
}

function normalizePath(path: string): string {
  const normalized = path.normalize("NFC").replaceAll("\\", "/").trim();
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === "" || part === "." || part === "..") ||
    /[\u0000-\u001f\u007f]/u.test(normalized)
  ) {
    throw new Error("invalid-path");
  }
  return normalized;
}

// Bookmark projections are plaintext, so only a canonical Tracked path may
// enter the projection queue.
function normalizeTrackedPath(path: string): string {
  const normalized = validateUserWritePath(path);
  if (!normalized.ok || classifyEngineFilePath(path).kind !== "tracked") {
    throw new Error("invalid-path");
  }
  return normalized.normalized;
}

function validateProjectionPath(path: string): string {
  if (
    path.length === 0 ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path[1] === ":" ||
    path.includes("..") ||
    hasIgnoredSegment(path)
  ) {
    throw new Error("invalid-bookmark-target");
  }
  return path;
}

function base32LowercaseNoPadding(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let output = "";
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

function projectionPath(workspaceId: string, threadId: string): string {
  const normalizeField = (value: string): string => {
    const normalized = value.normalize("NFC");
    if (
      normalized.length === 0 ||
      normalized === "." ||
      normalized === ".." ||
      /[/\\\u0000-\u001f\u007f]/u.test(normalized)
    ) {
      throw new Error("invalid-path");
    }
    return normalized;
  };
  const digest = createHash("sha256")
    .update(`v1\0${normalizeField(workspaceId)}\0${normalizeField(threadId)}\0thread`, "utf8")
    .digest();
  return `.dohc/chats/v1-${base32LowercaseNoPadding(digest)}.md`;
}

function reactionId(
  messageId: string,
  emoji: string,
  authorId: string,
  kind: "human" | "agent",
  agentId: string,
): string {
  const hash = createHash("sha256")
    .update(messageId)
    .update("\0")
    .update(emoji)
    .update("\0")
    .update(authorId);
  if (kind === "agent") hash.update("\0agent\0").update(agentId);
  return `reaction_${base32LowercaseNoPadding(hash.digest().subarray(0, 16))}`;
}

function attachmentId(
  messageId: string,
  objectId: string,
  headingAnchor?: string,
  headingOccurrence?: number,
): string {
  const hash = createHash("sha256");
  if (headingAnchor === undefined) {
    hash.update(`${messageId}file${objectId}`);
  } else {
    hash.update(`${messageId}\0file\0${objectId}\0${headingAnchor}\0${headingOccurrence ?? 0}`);
  }
  return hash.digest("hex");
}

function reactionCellKey(
  messageId: string,
  emoji: string,
  authorId: string,
  kind: "human" | "agent",
  agentId: string,
): string {
  return `${messageId}\0${emoji}\0${authorId}\0${kind}\0${agentId}`;
}

function bookmarkKey(ownerUserId: string, bookmarkId: string): string {
  return `${ownerUserId}\0${bookmarkId}`;
}

function bookmarkId(
  ownerUserId: string,
  targetKind: "message" | "thread",
  targetId: string,
): string {
  const digest = createHash("sha256")
    .update(ownerUserId)
    .update("\0")
    .update(targetKind)
    .update("\0")
    .update(targetId)
    .digest()
    .subarray(0, 16);
  return `bookmark_${base32LowercaseNoPadding(digest)}`;
}

function openingQuote(body: string): string | undefined {
  const lines: string[] = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith(">")) break;
    lines.push(line.slice(line.startsWith("> ") ? 2 : 1));
  }
  const quote = lines
    .join(" ")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return quote ? quote.slice(0, 1000) : undefined;
}

function threadMessages(state: WorkspaceState, threadId: string): ChatMessage[] {
  return (state.threadMessages.get(threadId) ?? [])
    .map((messageId) => state.messages.get(messageId))
    .filter((message): message is ChatMessage => message !== undefined)
    .sort((left, right) => left.createdAtMs - right.createdAtMs || compareText(left.id, right.id));
}

// The engine's rule: a message names each agent request that has not
// finished, one per agent it asked. A request absorbed into a live run shows
// as running. A completed run whose failure desktop handled (a nonzero exit,
// or no reply) failed.
function withAgentRequests(state: WorkspaceState, message: ChatMessage): ChatMessage {
  const agentRequests = [...state.dispatches.values()]
    .filter((dispatch) => dispatch.triggerMessageId === message.id)
    .sort((left, right) => compareText(left.agentId, right.agentId))
    .flatMap((dispatch) => agentRequest(state, dispatch) ?? []);
  return agentRequests.length > 0 ? { ...message, agentRequests } : message;
}

function agentRequest(
  state: WorkspaceState,
  dispatch: ChatDispatch,
): NonNullable<ChatMessage["agentRequests"]>[number] | null {
  if (dispatch.state === "pending") return { agentId: dispatch.agentId, state: "waiting" as const };
  const found = dispatch.runId ? state.runs.get(dispatch.runId) : undefined;
  const run = found?.agentId === dispatch.agentId ? found : undefined;
  const requestState =
    dispatch.state === "running" ||
    (dispatch.state === "done" && run && run.endedAtMs === undefined)
      ? "running"
      : dispatch.state === "failed" || (dispatch.state === "done" && run?.failureHandled)
        ? "failed"
        : null;
  if (!requestState) return null;
  const failureReason =
    dispatch.failureReason ??
    run?.failureReason ??
    (dispatch.state === "done" && run?.exitCode === 0 ? "no-reply" : undefined);
  return {
    agentId: dispatch.agentId,
    state: requestState,
    ...(dispatch.runId ? { runId: dispatch.runId } : {}),
    ...(run ? { startedAtMs: run.startedAtMs } : {}),
    ...(requestState === "failed"
      ? {
          ...(failureReason ? { failureReason } : {}),
          ...(run?.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
          ...(run?.logPath ? { logPath: run.logPath } : {}),
        }
      : {}),
  };
}

function compareStreamPosition(left: ChatStreamPosition, right: ChatStreamPosition): number {
  return (
    left.createdAtMs - right.createdAtMs ||
    (left.lane === right.lane ? 0 : left.lane === "posts" ? -1 : 1) ||
    compareText(left.id, right.id)
  );
}

// Every item in a group's stream, oldest first: each post's first message and
// each conversation's top-level messages.
function streamItems(state: WorkspaceState, channelId: string) {
  const items: Array<{
    position: ChatStreamPosition;
    order: number;
    message: ChatMessage;
    reactions: ChatReaction[];
  }> = [];
  for (const thread of state.threads.values()) {
    if (thread.channelId !== channelId) continue;
    const messages = threadMessages(state, thread.id);
    if (thread.lane === "chat") {
      messages.forEach((message, order) => {
        if (message.parentMessageId) return;
        items.push({
          position: { createdAtMs: message.createdAtMs, lane: "chat", id: message.id },
          order,
          message,
          reactions: activeMessageReactions(state, message.id),
        });
      });
    } else if (messages[0]) {
      items.push({
        position: { createdAtMs: thread.createdAtMs, lane: "posts", id: thread.id },
        order: 0,
        message: messages[0],
        reactions: activeMessageReactions(state, messages[0].id),
      });
    }
  }
  return items.sort((left, right) => compareStreamPosition(left.position, right.position));
}

function streamPost(state: WorkspaceState, threadId: string) {
  const replies = threadMessages(state, threadId).slice(1);
  const work = threadWork(state, threadId);
  const repliers = new Map<
    string,
    { author: ChatActor; authorUserId?: string; authorAgentId?: string; lastReplyAtMs: number }
  >();
  for (const reply of replies) {
    const key = JSON.stringify([
      reply.author.kind,
      reply.author.displayName,
      reply.authorUserId ?? null,
      reply.authorAgentId ?? null,
    ]);
    repliers.set(key, {
      author: reply.author,
      ...(reply.authorUserId ? { authorUserId: reply.authorUserId } : {}),
      ...(reply.authorAgentId ? { authorAgentId: reply.authorAgentId } : {}),
      lastReplyAtMs: Math.max(repliers.get(key)?.lastReplyAtMs ?? 0, reply.createdAtMs),
    });
  }
  const latestAgent = replies.filter((reply) => reply.author.kind === "agent").at(-1);
  const lastReply = replies.at(-1);
  return {
    replyCount: replies.length,
    repliers: [...repliers.values()]
      .sort(
        (left, right) =>
          right.lastReplyAtMs - left.lastReplyAtMs ||
          compareText(left.author.displayName, right.author.displayName),
      )
      .slice(0, 3),
    ...(lastReply ? { lastReplyAtMs: lastReply.createdAtMs } : {}),
    ...(latestAgent
      ? {
          latestAgentReply: {
            id: latestAgent.id,
            author: latestAgent.author,
            ...(latestAgent.authorOwnerDisplayName
              ? { authorOwnerDisplayName: latestAgent.authorOwnerDisplayName }
              : {}),
            ...(latestAgent.authorUserId ? { authorUserId: latestAgent.authorUserId } : {}),
            ...(latestAgent.authorAgentId ? { authorAgentId: latestAgent.authorAgentId } : {}),
            createdAtMs: latestAgent.createdAtMs,
            bodyExcerpt: [...latestAgent.body].slice(0, 280).join(""),
          },
        }
      : {}),
    openDecisionCount: [...state.decisions.values()].filter(
      (decision) =>
        decision.threadId === threadId &&
        decision.state === "open" &&
        state.messages.has(decision.messageId),
    ).length,
    ...(work ? { work } : {}),
  };
}

function activeMessageReactions(state: WorkspaceState, messageId: string): ChatReaction[] {
  return [...state.reactions.values()]
    .filter((reaction) => reaction.messageId === messageId && reaction.state === "added")
    .sort((left, right) => left.atMs - right.atMs || compareText(left.reactionId, right.reactionId))
    .map(jsonClone);
}

function activeFollowTargets(
  state: WorkspaceState,
  workspace: string,
  ownerUserId: string,
): Set<string> {
  return new Set(
    [...state.followRecords.values()]
      .filter(
        (follow) =>
          follow.workspaceId === workspace &&
          follow.ownerUserId === ownerUserId &&
          follow.state === "following",
      )
      .map((follow) => `${follow.targetKind}\0${follow.targetId}`),
  );
}

function personalFeedMessages(
  state: WorkspaceState,
  workspace: string,
  ownerUserId: string,
): ChatMessage[] {
  const follows = activeFollowTargets(state, workspace, ownerUserId);
  return [...state.messages.values()]
    .filter((message) => {
      const thread = state.threads.get(message.threadId);
      const channel = thread?.channelId ? state.channels.get(thread.channelId) : undefined;
      const openingMessageId = thread ? threadMessages(state, thread.id)[0]?.id : undefined;
      return (
        message.workspaceId === workspace &&
        !!thread &&
        (follows.has(`thread\0${thread.id}`) ||
          (message.id === openingMessageId &&
            channel?.wireId !== null &&
            channel?.wireId !== undefined &&
            follows.has(`channel\0${channel.wireId}`)) ||
          (message.author.kind === "human" &&
            message.authorUserId !== undefined &&
            follows.has(`person\0${message.authorUserId}`)) ||
          (message.author.kind === "agent" &&
            message.authorUserId !== undefined &&
            follows.has(`agent\0${message.authorUserId}`)))
      );
    })
    .sort((left, right) => right.createdAtMs - left.createdAtMs || compareText(right.id, left.id));
}

function mentionHandles(body: string): string[] {
  return [...new Set(chatMentionTokens(body).map((token) => normalizeHandle(token.handle)))];
}

const EMOJI_ATOM =
  "(?:[#*0-9]\\uFE0F?\\u20E3|\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}|\\p{Regional_Indicator}\\p{Regional_Indicator}|\\p{Extended_Pictographic}[\\p{Emoji_Modifier}\\uFE0F\\u20E3]*)";
const EMOJI_GRAPHEME_PATTERN = new RegExp(`^${EMOJI_ATOM}(?:\\u200D${EMOJI_ATOM})*$`, "u");

function validateEmoji(value: string): string {
  const emoji = value.normalize("NFC").trim();
  if (emoji.length === 0 || emoji.length > 32) throw new Error("invalid-message-body");
  const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(emoji)];
  if (segments.length !== 1 || !EMOJI_GRAPHEME_PATTERN.test(emoji)) {
    throw new Error("invalid-message-body");
  }
  return emoji;
}

function pageLimit(params: ChatsJsonObject): number {
  const value = optionalSafeInteger(params, "pageLimit", 1) ?? DEFAULT_PAGE_LIMIT;
  if (value > MAX_PAGE_LIMIT) throw new Error("invalid-parameters");
  return value;
}

function encodeCursor(binding: string, index: number): string {
  return Buffer.from(JSON.stringify({ version: 1, binding, index }), "utf8").toString("base64url");
}

function encodeFeedCursor(message: ChatMessage): string {
  return Buffer.from(JSON.stringify([message.createdAtMs, message.id]), "utf8").toString(
    "base64url",
  );
}

function decodeFeedCursor(cursor: string): {
  createdAtMs: number;
  messageId: string;
} {
  try {
    if (cursor.length === 0 || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
      throw new Error();
    }
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url") !== cursor) {
      throw new Error();
    }
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 2 ||
      !Number.isSafeInteger(decoded[0]) ||
      typeof decoded[1] !== "string" ||
      decoded[1].length === 0 ||
      decoded[1].length > 256
    ) {
      throw new Error();
    }
    return { createdAtMs: decoded[0] as number, messageId: decoded[1] };
  } catch {
    throw new Error("invalid-follow-target");
  }
}

function decodeCursor(params: ChatsJsonObject, binding: string): number {
  const raw = optionalString(params, "cursor");
  if (raw === undefined) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      version?: unknown;
      binding?: unknown;
      index?: unknown;
    };
    if (
      parsed.version !== 1 ||
      parsed.binding !== binding ||
      !Number.isSafeInteger(parsed.index) ||
      (parsed.index as number) < 0
    ) {
      throw new Error();
    }
    return parsed.index as number;
  } catch {
    throw new Error("invalid-cursor");
  }
}

const DEFAULT_AGENT_ID = "default";
// The settings file's agent id rule.
const AGENT_ID_PATTERN = /^(?=.{1,64}$)[a-z](?:-?[a-z0-9])*$/u;

// The engine's slug for a chat whose slug another holds: the slug and a hash
// of it and the chat's id. Agent chat slugs are short enough to keep whole.
function collisionSlug(taken: ReadonlySet<string>, requested: string, identity: string): string {
  for (let attempt = 0n; ; attempt += 1n) {
    const hash = createHash("sha256").update(requested).update("\0").update(identity);
    if (attempt > 0n) {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64BE(attempt);
      hash.update("\0").update(bytes);
    }
    const candidate = `${requested}-${hash.digest("hex")}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function dispatchKey(triggerMessageId: string, agentId: string): string {
  return `${triggerMessageId}\0${agentId}`;
}

function compareDispatches(left: ChatDispatch, right: ChatDispatch): number {
  return (
    left.createdAtMs - right.createdAtMs ||
    compareText(left.triggerMessageId, right.triggerMessageId) ||
    compareText(left.agentId, right.agentId)
  );
}

// The engine's chat page cut: rows fit 256 KiB serialized, and the first row
// always ships unless it alone exceeds the 700 KiB frame cap.
const CHAT_PAGE_BYTE_BUDGET = 256 * 1024;
const SINGLE_ROW_HARD_CAP_BYTES = 700 * 1024;

function byteBudgetPage<T>(rows: readonly T[]): T[] {
  let remaining = CHAT_PAGE_BYTE_BUDGET;
  let included = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row), "utf8");
    if (included === 0 && size > SINGLE_ROW_HARD_CAP_BYTES)
      throw new Error("row-exceeds-wire-limit");
    remaining -= size;
    if (included > 0 && remaining < 0) break;
    included += 1;
  }
  return rows.slice(0, included);
}

function page<T>(
  rows: readonly T[],
  params: ChatsJsonObject,
  binding: string,
): { values: T[]; nextCursor: string | null } {
  const start = decodeCursor(params, binding);
  const limit = pageLimit(params);
  const values = rows.slice(start, start + limit).map(jsonClone);
  const next = start + values.length;
  return {
    values,
    nextCursor: next < rows.length ? encodeCursor(binding, next) : null,
  };
}

function allowedKeys(method: string): readonly string[] {
  switch (method) {
    case CHATS_METHOD.channelCreate:
      return ["channelId", "name", "kind", "type", "purpose", "folderPath", "nowMs"];
    case CHATS_METHOD.channelEnsureAgent:
      return ["agentId", "name", "nowMs"];
    case CHATS_METHOD.channelEnsureGeneral:
      return ["nowMs"];
    case CHATS_METHOD.channelFindBySlug:
      return ["slug"];
    case CHATS_METHOD.channelsList:
    case CHATS_METHOD.threadsList:
      return ["pageLimit", "cursor"];
    case CHATS_METHOD.readStateListUnreadFileThreads:
      return ["pageLimit", "afterThreadId"];
    case CHATS_METHOD.channelGetWireId:
      return ["channelId"];
    case CHATS_METHOD.threadStart:
      return [
        "channelId",
        "threadId",
        "messageId",
        "title",
        "lane",
        "ownThread",
        "authorKind",
        "authorDisplayName",
        "authorOwnerDisplayName",
        "authorUserId",
        "authorActorKey",
        "origin",
        "body",
        "needsDecision",
        "options",
        "attachments",
        "automation",
        "authorAgentId",
        "authorReported",
        "work",
        "wakeAgentIds",
        "nowMs",
        "stageReceipt",
      ];
    case CHATS_METHOD.threadCreate:
      return ["threadId", "title", "linkedFile", "nowMs"];
    case CHATS_METHOD.threadsListForFile:
      return ["objectId", "pageLimit", "cursor"];
    case CHATS_METHOD.threadsListForChannel:
      return ["channelId", "lane", "pageLimit", "cursor"];
    case CHATS_METHOD.streamList:
      return ["channelId", "before", "pageLimit"];
    case CHATS_METHOD.threadGet:
    case CHATS_METHOD.threadFindChannelId:
    case CHATS_METHOD.threadRevision:
    case CHATS_METHOD.dispatchIsThreadPaused:
    case CHATS_METHOD.dispatchGetThreadPauseState:
      return ["threadId"];
    case CHATS_METHOD.dispatchLatestRunForThread:
      return ["threadId", "agentId"];
    case CHATS_METHOD.threadGetProjection:
      return ["threadId", "linkedFileAccess"];
    case CHATS_METHOD.messageSend:
      return [
        "threadId",
        "messageId",
        "authorKind",
        "authorDisplayName",
        "authorOwnerDisplayName",
        "authorUserId",
        "parentMessageId",
        "authorActorKey",
        "origin",
        "body",
        "needsDecision",
        "options",
        "attachments",
        "automation",
        "authorAgentId",
        "authorReported",
        "work",
        "wakeAgentIds",
        "nowMs",
        "stageReceipt",
      ];
    case CHATS_METHOD.messagesList:
      return ["threadId", "limit", "afterMessageOrder"];
    case CHATS_METHOD.messageGet:
      return ["messageId"];
    case CHATS_METHOD.readStateGet:
      return ["threadId"];
    case CHATS_METHOD.readStateMarkThreadRead:
      return ["threadId", "upToSequence", "expectedRevision", "replicationOwnerUserId", "nowMs"];
    case CHATS_METHOD.readStateMarkAccountRead:
      return ["threadId", "messageId", "replicationOwnerUserId", "nowMs"];
    case CHATS_METHOD.readStateSeedAccount:
      return ["accountUserId", "seedLocal", "nowMs"];
    case CHATS_METHOD.decisionResolve:
      return [
        "threadId",
        "messageId",
        "resolvedByMessageId",
        "chosenOption",
        "nowMs",
        "stageReceipt",
      ];
    case CHATS_METHOD.reactionSet:
      return [
        "threadId",
        "messageId",
        "emoji",
        "author",
        "replicationAuthorId",
        "state",
        "nowMs",
        "stageReceipt",
      ];
    case CHATS_METHOD.decisionsListOpen:
      return ["ownerUserId"];
    case CHATS_METHOD.decisionsListForThread:
    case CHATS_METHOD.reactionsList:
    case CHATS_METHOD.attachmentsListForThread:
      return ["threadId", "pageLimit", "cursor"];
    case CHATS_METHOD.attachmentsListFileMentions:
      return ["objectId", "pathHint", "pageLimit", "cursor"];
    case CHATS_METHOD.mentionsListForHandle:
      return ["handle", "pageLimit", "cursor"];
    case CHATS_METHOD.agentReadListUnreadRequests:
    case CHATS_METHOD.agentReadListUnreadThreads:
      return ["reader", "pageLimit", "cursor"];
    case CHATS_METHOD.agentReadListRequestsPage:
      return ["reader", "channelId", "threadId", "after", "pageLimit"];
    case CHATS_METHOD.dispatchListPending:
    case CHATS_METHOD.dispatchOpenRuns:
      return ["pageLimit", "cursor"];
    case CHATS_METHOD.dispatchListFailedRunRecoveries:
      return ["threadId", "pageLimit", "cursor"];
    case CHATS_METHOD.agentReadMarkThreadRead:
      return ["reader", "threadId", "upTo", "lastArrivedMessageId", "expectedRevision"];
    case CHATS_METHOD.followsSet:
      return ["ownerUserId", "replicationOwnerUserId", "targetKind", "targetId", "state", "nowMs"];
    case CHATS_METHOD.followsList:
      return ["ownerUserId", "state", "pageLimit", "cursor"];
    case CHATS_METHOD.followsEnsureDefaults:
      return ["ownerUserId"];
    case CHATS_METHOD.feedMarkSeen:
      return ["ownerUserId", "replicationOwnerUserId", "headCursor", "nowMs"];
    case CHATS_METHOD.feedListPersonal:
      return ["ownerUserId", "limit", "cursor"];
    case CHATS_METHOD.bookmarkSave:
      return ["ownerUserId", "targetKind", "targetId", "mode", "destinationPath", "nowMs"];
    case CHATS_METHOD.bookmarksList:
      return ["ownerUserId", "state", "pageLimit", "cursor"];
    case CHATS_METHOD.bookmarkFind:
    case CHATS_METHOD.bookmarkArchive:
    case CHATS_METHOD.bookmarkMarkPending:
      return ["ownerUserId", "bookmarkId"];
    case CHATS_METHOD.bookmarkListPending:
      return ["ownerUserId", "limit", "pageLimit", "cursor"];
    case CHATS_METHOD.bookmarkMarkReady:
      return [
        "ownerUserId",
        "bookmarkId",
        "generation",
        "projectedAtMs",
        "projectionObjectId",
        "projectionPath",
      ];
    case CHATS_METHOD.bookmarkMarkFailed:
      return ["ownerUserId", "bookmarkId", "generation", "failureReason"];
    case CHATS_METHOD.bookmarkRetryFailed:
      return ["ownerUserId", "bookmarkId", "generation"];
    case CHATS_METHOD.bookmarkMarkStale:
      return ["ownerUserId", "bookmarkId", "generation", "failureReason"];
    case CHATS_METHOD.dispatchEnqueue:
      return ["triggerMessageId", "agentId", "threadId", "nowMs"];
    case CHATS_METHOD.dispatchClaimNextPending:
      return ["agentId", "runId", "command", "logPath", "nowMs"];
    case CHATS_METHOD.dispatchListRunMessages:
      return ["runId", "pageLimit", "cursor"];
    case CHATS_METHOD.dispatchRunIdForMessage:
      return ["messageId"];
    case CHATS_METHOD.dispatchRunRecordsForThread:
      return ["threadId", "limit", "pageLimit", "cursor"];
    case CHATS_METHOD.dispatchGetRunRecord:
    case CHATS_METHOD.dispatchMarkFailureHandled:
      return ["runId"];
    case CHATS_METHOD.dispatchRecentCount:
      return ["threadId", "sinceMs"];
    case CHATS_METHOD.dispatchFailPendingForThread:
      return ["threadId", "agentId", "reason"];
    case CHATS_METHOD.dispatchCoverDelivered:
      return ["runId", "messageIds"];
    case CHATS_METHOD.dispatchRecordRunMessage:
      return ["messageId", "runId"];
    case CHATS_METHOD.dispatchSetThreadPaused:
      return ["threadId", "paused", "reason"];
    case CHATS_METHOD.dispatchRequeueFailedTrigger:
      return ["triggerMessageId", "runId"];
    case CHATS_METHOD.dispatchComplete:
      return ["runId", "exitCode", "nowMs"];
    case CHATS_METHOD.dispatchFail:
      return ["runId", "reason", "exitCode", "nowMs"];
    default:
      throw new Error(`Unsupported loopback method: ${method}`);
  }
}

export class ChatsLoopbackEngine implements EngineTransport {
  readonly requests: Request[] = [];
  readonly responses: Response[] = [];

  private readonly workspaces = new Map<string, WorkspaceState>();
  private readonly ledger = new Map<string, LedgerEntry>();
  private clock = 1;

  onEvent(_handler: (event: Event) => void): () => void {
    return () => undefined;
  }

  /** Nothing to release: the engine lives in memory. An adapter needs a client it can close. */
  close(): void {}

  readDispatch(
    workspace: string,
    triggerMessageId: string,
    agentId = DEFAULT_AGENT_ID,
  ): ChatDispatch | undefined {
    const dispatch = this.workspaces
      .get(workspace)
      ?.dispatches.get(dispatchKey(triggerMessageId, agentId));
    return dispatch === undefined ? undefined : jsonClone(dispatch);
  }

  reclaimRunningDispatches(workspace: string, nowMs: number): string[] {
    const state = this.workspaces.get(workspace);
    if (state === undefined) return [];
    const running = [...state.dispatches.values()]
      .filter((dispatch) => dispatch.state === "running")
      .sort(
        (left, right) =>
          left.updatedAtMs - right.updatedAtMs ||
          compareText(left.triggerMessageId, right.triggerMessageId) ||
          compareText(left.agentId, right.agentId),
      );
    if (running.length === 0) return [];

    const atMs = this.tick(nowMs);
    const requeued: string[] = [];
    for (const dispatch of running) {
      const run = dispatch.runId === undefined ? undefined : state.runs.get(dispatch.runId);
      if (run !== undefined && run.endedAtMs === undefined) {
        run.endedAtMs = atMs;
        run.exitCode = -1;
        run.failureReason = "reclaimed-crashed";
      }
      if (dispatch.runId !== undefined) this.requeueRunRequests(state, dispatch.runId, 2, atMs);
      if (dispatch.attemptCount < 2) {
        dispatch.state = "pending";
        delete dispatch.runId;
        delete dispatch.failureReason;
        requeued.push(dispatch.triggerMessageId);
      } else {
        dispatch.state = "failed";
        dispatch.failureReason = "reclaim-exhausted";
      }
      dispatch.updatedAtMs = atMs;
    }
    return requeued;
  }

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(jsonClone(request));
    const result = this.handleRequest(request);
    const response = { id: request.id, result };
    this.responses.push(jsonClone(response));
    return response;
  }

  private handleRequest(request: Request): JsonValue {
    if (typeof request.workspace !== "string") throw new Error("workspace-unavailable");
    const workspace = request.workspace;
    const state = this.workspace(workspace);
    const params = strictObject(
      request.params,
      `${request.method} params`,
      allowedKeys(request.method),
    );
    switch (request.method) {
      case CHATS_METHOD.channelCreate:
        return this.channelCreate(state, workspace, params);
      case CHATS_METHOD.channelEnsureGeneral:
        return this.channelEnsure(state, workspace, params, "general", "channel");
      case CHATS_METHOD.channelEnsureAgent:
        return this.agentChannelEnsure(state, workspace, params);
      case CHATS_METHOD.channelsList:
        return this.channelsList(state, workspace, params);
      case CHATS_METHOD.channelFindBySlug:
        return this.channelFindBySlug(state, params);
      case CHATS_METHOD.channelGetWireId:
        return this.channelGetWireId(state, params);
      case CHATS_METHOD.threadStart:
        return this.replay(request, workspace, params, false, () =>
          this.threadStart(state, workspace, params),
        );
      case CHATS_METHOD.threadCreate:
        return this.replay(request, workspace, params, true, () =>
          this.threadCreate(state, workspace, params),
        );
      case CHATS_METHOD.threadsList:
        return this.threadsList(state, workspace, params);
      case CHATS_METHOD.threadsListForFile:
        return this.threadsListForFile(state, workspace, params);
      case CHATS_METHOD.threadsListForChannel:
        return this.threadsListForChannel(state, workspace, params);
      case CHATS_METHOD.threadFindChannelId:
        return this.threadFindChannelId(state, params);
      case CHATS_METHOD.threadGet: {
        const thread = this.requireThread(state, requiredString(params, "threadId"));
        const stored = thread.channelId ? state.channels.get(thread.channelId) : undefined;
        if (thread.channelId && !stored) throw new Error("channel-not-found");
        const { wireId: _wireId, ...channel } = stored ?? { wireId: null };
        const work = threadWork(state, thread.id);
        return jsonResult({
          thread,
          channel: stored ? channel : null,
          messageCount: threadMessages(state, thread.id).length,
          ...(work ? { work } : {}),
        });
      }
      case CHATS_METHOD.streamList:
        return this.streamList(state, params);
      case CHATS_METHOD.threadRevision:
        return jsonResult({
          revision: state.contentRevisions.get(requiredString(params, "threadId")) ?? 0,
        });
      case CHATS_METHOD.threadGetProjection:
        return this.threadProjection(state, workspace, params);
      case CHATS_METHOD.messageSend:
        return this.replay(request, workspace, params, false, () =>
          this.messageSend(state, workspace, params),
        );
      case CHATS_METHOD.messagesList:
        return this.messagesList(state, params);
      case CHATS_METHOD.messageGet: {
        const message = state.messages.get(requiredString(params, "messageId"));
        if (!message) throw new Error("message-not-found");
        return jsonResult({ message: withAgentRequests(state, message) });
      }
      case CHATS_METHOD.readStateGet:
        return this.readStateGet(state, workspace, params);
      case CHATS_METHOD.readStateMarkThreadRead:
        return this.readStateMark(state, workspace, params);
      // The loopback keeps local counts: it checks the message and moves nothing.
      case CHATS_METHOD.readStateMarkAccountRead: {
        const threadId = requiredString(params, "threadId");
        this.requireThread(state, threadId);
        if (state.messages.get(requiredString(params, "messageId"))?.threadId !== threadId)
          throw new Error("message-not-found");
        return this.readStateGet(state, workspace, params);
      }
      // The loopback keeps local counts, so it never records an account.
      case CHATS_METHOD.readStateSeedAccount:
        return jsonResult({ recorded: false });
      case CHATS_METHOD.readStateListUnreadFileThreads:
        return this.listUnreadFileThreads(state, params);
      case CHATS_METHOD.decisionResolve:
        return this.replay(request, workspace, params, true, () =>
          this.decisionResolve(state, params),
        );
      case CHATS_METHOD.decisionsListForThread:
        return this.decisionsList(state, workspace, params);
      case CHATS_METHOD.decisionsListOpen:
        return this.openQuestions(state, params);
      case CHATS_METHOD.reactionSet:
        return this.replay(request, workspace, params, true, () => this.reactionSet(state, params));
      case CHATS_METHOD.reactionsList:
        return this.reactionsList(state, workspace, params);
      case CHATS_METHOD.attachmentsListForThread:
        return this.attachmentsList(state, workspace, params);
      case CHATS_METHOD.attachmentsListFileMentions:
        return this.fileMentions(state, workspace, params);
      case CHATS_METHOD.mentionsListForHandle:
        return this.mentionsList(state, workspace, params);
      case CHATS_METHOD.agentReadListUnreadRequests:
        return this.agentUnreadRequests(state, workspace, params);
      case CHATS_METHOD.agentReadListRequestsPage:
        return this.agentRequestsPage(state, params);
      case CHATS_METHOD.agentReadListUnreadThreads:
        return this.agentUnreadThreads(state, workspace, params);
      case CHATS_METHOD.agentReadMarkThreadRead:
        return this.agentMarkRead(state, workspace, params);
      case CHATS_METHOD.followsSet:
        return this.followSet(state, workspace, params);
      case CHATS_METHOD.followsList:
        return this.followsList(state, workspace, params);
      case CHATS_METHOD.followsEnsureDefaults:
        return this.ensureDefaultFollows(state, workspace, params);
      case CHATS_METHOD.feedMarkSeen:
        return this.feedMarkSeen(state, workspace, params);
      case CHATS_METHOD.feedListPersonal:
        return this.feedList(state, workspace, params);
      case CHATS_METHOD.bookmarkSave:
        return this.bookmarkSave(state, workspace, params);
      case CHATS_METHOD.bookmarksList:
        return this.bookmarksList(state, params);
      case CHATS_METHOD.bookmarkFind:
        return this.bookmarkFind(state, params);
      case CHATS_METHOD.bookmarkListPending:
        return this.bookmarkListPending(state, workspace, params);
      case CHATS_METHOD.bookmarkMarkReady:
        return this.bookmarkMarkReady(state, params);
      case CHATS_METHOD.bookmarkArchive:
        return this.bookmarkArchive(state, params);
      case CHATS_METHOD.bookmarkMarkPending:
        return this.replay(request, workspace, params, true, () =>
          this.bookmarkMarkPending(state, params),
        );
      case CHATS_METHOD.bookmarkMarkFailed:
        return this.bookmarkTransition(state, params, "failed");
      case CHATS_METHOD.bookmarkRetryFailed:
        return this.bookmarkRetryFailed(state, params);
      case CHATS_METHOD.bookmarkMarkStale:
        return this.bookmarkTransition(state, params, "stale");
      case CHATS_METHOD.dispatchEnqueue:
        return this.dispatchEnqueue(state, workspace, params);
      case CHATS_METHOD.dispatchClaimNextPending:
        return this.claimNextPending(state, workspace, params);
      case CHATS_METHOD.dispatchListPending:
        return this.dispatchListPending(state, workspace, params);
      case CHATS_METHOD.dispatchOpenRuns:
        return this.dispatchOpenRuns(state, workspace, params);
      case CHATS_METHOD.dispatchListRunMessages:
        return this.listRunMessages(state, workspace, params);
      case CHATS_METHOD.dispatchRunIdForMessage:
        return this.runIdForMessage(state, params);
      case CHATS_METHOD.dispatchRunRecordsForThread:
        return this.runRecordsForThread(state, workspace, params);
      case CHATS_METHOD.dispatchLatestRunForThread: {
        const threadId = requiredString(params, "threadId");
        const agentId = optionalString(params, "agentId");
        const run = [...state.runs.values()]
          .filter(
            (candidate) =>
              candidate.threadId === threadId &&
              (agentId === undefined || candidate.agentId === agentId),
          )
          .sort(
            (left, right) =>
              right.startedAtMs - left.startedAtMs || compareText(right.runId, left.runId),
          )[0];
        return jsonResult(run ?? null);
      }
      case CHATS_METHOD.dispatchGetRunRecord:
        return this.getRunRecord(state, params);
      case CHATS_METHOD.dispatchIsThreadPaused:
        return jsonResult(state.pauses.get(requiredString(params, "threadId"))?.paused ?? false);
      case CHATS_METHOD.dispatchGetThreadPauseState:
        return jsonResult(state.pauses.get(requiredString(params, "threadId")) ?? null);
      case CHATS_METHOD.dispatchRecentCount:
        return this.recentCount(state, params);
      case CHATS_METHOD.dispatchFailPendingForThread:
        return this.failPending(state, params);
      case CHATS_METHOD.dispatchCoverDelivered:
        return this.coverDelivered(state, workspace, params);
      case CHATS_METHOD.dispatchRecordRunMessage:
        return this.recordRunMessage(state, workspace, params);
      case CHATS_METHOD.dispatchSetThreadPaused:
        return this.setThreadPaused(state, workspace, params);
      case CHATS_METHOD.dispatchMarkFailureHandled:
        return this.markFailureHandled(state, workspace, params);
      case CHATS_METHOD.dispatchRequeueFailedTrigger:
        return this.requeueFailed(state, workspace, params);
      case CHATS_METHOD.dispatchListFailedRunRecoveries:
        return this.failedRunRecoveries(state, workspace, params);
      case CHATS_METHOD.dispatchComplete:
        return this.dispatchComplete(state, workspace, params);
      case CHATS_METHOD.dispatchFail:
        return this.dispatchFail(state, workspace, params);
      default:
        throw new Error(`Unsupported loopback method: ${request.method}`);
    }
  }

  private replay(
    request: Request,
    workspace: string,
    params: ChatsJsonObject,
    required: boolean,
    operation: () => JsonValue,
  ): JsonValue {
    const key = request.idempotencyKey;
    if (required && (typeof key !== "string" || key.length === 0)) {
      throw new Error("idempotency-key-required");
    }
    if (typeof key !== "string" || key.length === 0) return operation();
    const ledgerKey = `${workspace}\0${request.method}\0${key}`;
    const fingerprint = this.writeFingerprint(request.method, workspace, params);
    const prior = this.ledger.get(ledgerKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("idempotency-key-reuse-mismatch");
      return jsonClone(prior.result);
    }
    const result = operation();
    this.ledger.set(ledgerKey, { fingerprint, result: jsonClone(result) });
    return result;
  }

  private writeFingerprint(method: string, workspace: string, params: ChatsJsonObject): string {
    switch (method) {
      case CHATS_METHOD.threadStart:
        optionalSafeInteger(params, "nowMs");
        return JSON.stringify([
          normalizeTrimmed(requiredString(params, "threadId"), "invalid-input"),
          requiredString(params, "messageId", "invalid-message-body"),
          requiredString(params, "channelId"),
          optionalString(params, "title")?.trim() ?? "",
          normalizeMessageBody(requiredString(params, "body", "invalid-message-body")),
          requiredString(params, "authorKind", "invalid-sender"),
          normalizeTrimmed(
            requiredString(params, "authorDisplayName", "invalid-sender"),
            "invalid-sender",
          ),
          this.optionalNormalizedString(params, "authorUserId", "invalid-sender"),
          this.normalizedOrigin(params),
          optionalBoolean(params, "needsDecision") ?? false,
          this.attachmentFingerprint(params),
          ...this.agentsFingerprint(params),
        ]);
      case CHATS_METHOD.threadCreate: {
        optionalSafeInteger(params, "nowMs");
        const linked = strictObject(params.linkedFile ?? null, "linkedFile", [
          "objectId",
          "pathHint",
        ]);
        const pathHint = optionalString(linked, "pathHint");
        return JSON.stringify([
          workspace,
          normalizeTrimmed(requiredString(params, "threadId"), "invalid-input"),
          optionalString(params, "title")?.trim() ?? "",
          normalizeTrimmed(requiredString(linked, "objectId", "invalid-path"), "invalid-path"),
          pathHint === undefined ? "" : normalizePath(pathHint),
        ]);
      }
      case CHATS_METHOD.messageSend:
        optionalSafeInteger(params, "nowMs");
        return JSON.stringify([
          requiredString(params, "threadId"),
          requiredString(params, "messageId", "invalid-message-body"),
          normalizeMessageBody(requiredString(params, "body", "invalid-message-body")),
          requiredString(params, "authorKind", "invalid-sender"),
          normalizeTrimmed(
            requiredString(params, "authorDisplayName", "invalid-sender"),
            "invalid-sender",
          ),
          this.optionalNormalizedString(params, "authorUserId", "invalid-sender"),
          optionalString(params, "parentMessageId") ?? "",
          this.normalizedOrigin(params),
          optionalBoolean(params, "needsDecision") ?? false,
          this.attachmentFingerprint(params),
          ...this.agentsFingerprint(params),
        ]);
      case CHATS_METHOD.decisionResolve:
        optionalSafeInteger(params, "nowMs");
        return JSON.stringify([
          normalizeTrimmed(requiredString(params, "threadId"), "invalid-input"),
          requiredString(params, "messageId"),
          requiredString(params, "resolvedByMessageId", "invalid-message-body"),
        ]);
      case CHATS_METHOD.reactionSet: {
        optionalSafeInteger(params, "nowMs");
        const author = strictObject(params.author ?? null, "author", [
          "authorId",
          "kind",
          "displayName",
          "agentId",
        ]);
        const authorId = normalizeTrimmed(
          requiredString(author, "authorId", "invalid-sender"),
          "invalid-sender",
        );
        const replicationAuthorId = optionalString(params, "replicationAuthorId");
        const normalizedReplicationAuthorId =
          replicationAuthorId === undefined
            ? undefined
            : normalizeTrimmed(replicationAuthorId, "invalid-sender");
        if (
          normalizedReplicationAuthorId !== undefined &&
          normalizedReplicationAuthorId !== authorId
        ) {
          throw new Error("invalid-sender");
        }
        return JSON.stringify([
          normalizeTrimmed(requiredString(params, "threadId"), "invalid-input"),
          requiredString(params, "messageId"),
          validateEmoji(requiredString(params, "emoji", "invalid-message-body")),
          authorId,
          normalizedReplicationAuthorId ?? "",
          requiredString(author, "kind", "invalid-sender"),
          optionalString(author, "agentId") ?? "",
          normalizeTrimmed(
            requiredString(author, "displayName", "invalid-sender"),
            "invalid-sender",
          ),
          requiredString(params, "state", "invalid-parameters"),
        ]);
      }
      case CHATS_METHOD.bookmarkMarkPending:
        return JSON.stringify([
          workspace,
          normalizeTrimmed(
            requiredString(params, "ownerUserId", "invalid-follow-target"),
            "invalid-follow-target",
          ),
          normalizeTrimmed(
            requiredString(params, "bookmarkId", "invalid-bookmark-target"),
            "invalid-bookmark-target",
          ),
        ]);
      default:
        throw new Error(`Unsupported replay method: ${method}`);
    }
  }

  private optionalNormalizedString(params: ChatsJsonObject, key: string, code: string): string {
    const value = optionalString(params, key);
    return value === undefined ? "" : normalizeTrimmed(value, code);
  }

  // Mirrors the daemon's message hash, which it takes after checking the
  // agents: the author's agent, then each agent it wakes once, in first-listed order.
  private agentsFingerprint(params: ChatsJsonObject): [string, string, string] {
    const { authorAgentId, wakeAgentIds } = messageAgents(params);
    const reported = messageReported(params);
    const work = messageWork(params);
    return [
      authorAgentId ?? "",
      wakeAgentIds.join(","),
      (reported === undefined ? "" : JSON.stringify(reported)) +
        (work === undefined ? "" : JSON.stringify(work)),
    ];
  }

  private normalizedOrigin(params: ChatsJsonObject): string {
    const origin = optionalString(params, "origin");
    if (origin !== undefined && origin !== "cli" && origin !== "app")
      throw new Error("invalid-message-body");
    return origin ?? "";
  }

  private attachmentFingerprint(
    params: ChatsJsonObject,
  ): Array<[string, string, string, string, number | null]> {
    const values = params.attachments;
    if (values === undefined) return [];
    if (!Array.isArray(values)) throw new Error("invalid-parameters");
    const seen = new Set<string>();
    const normalized: Array<[string, string, string, string, number | null]> = [];
    for (const [index, value] of values.entries()) {
      const input = strictObject(value, `attachments[${index}]`, [
        "objectId",
        "pathHint",
        "headingText",
        "headingAnchor",
        "headingOccurrence",
      ]);
      const objectId = normalizeTrimmed(
        requiredString(input, "objectId", "invalid-path"),
        "invalid-path",
      );
      const pathHintInput = optionalString(input, "pathHint");
      const pathHint = pathHintInput === undefined ? "" : normalizePath(pathHintInput);
      const headingTextInput = optionalString(input, "headingText");
      const headingAnchorInput = optionalString(input, "headingAnchor");
      const headingOccurrence = optionalSafeInteger(input, "headingOccurrence");
      const headingCount = [headingTextInput, headingAnchorInput, headingOccurrence].filter(
        (entry) => entry !== undefined,
      ).length;
      if (headingCount !== 0 && headingCount !== 3) throw new Error("invalid-path");
      const headingText =
        headingTextInput === undefined ? "" : normalizeNonempty(headingTextInput, "invalid-path");
      const headingAnchor =
        headingAnchorInput === undefined
          ? ""
          : normalizeNonempty(headingAnchorInput, "invalid-path");
      const dedup = `${objectId}\0${headingAnchor}\0${headingOccurrence ?? ""}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      normalized.push([objectId, pathHint, headingText, headingAnchor, headingOccurrence ?? null]);
    }
    return normalized;
  }

  private channelJson(channel: ChatChannel & { wireId?: string | null }): ChatChannel {
    return {
      workspaceId: channel.workspaceId,
      channelId: channel.channelId,
      name: channel.name,
      slug: channel.slug,
      kind: channel.kind,
      type: channel.type,
      purpose: channel.purpose,
      ...(channel.folderPath !== undefined ? { folderPath: channel.folderPath } : {}),
      ...(channel.agentId !== undefined ? { agentId: channel.agentId } : {}),
      createdAtMs: channel.createdAtMs,
      updatedAtMs: channel.updatedAtMs,
    };
  }

  private channelCreate(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const channelId = requiredString(params, "channelId");
    const name = normalizeNonempty(
      requiredString(params, "name", "invalid-channel-name"),
      "invalid-channel-name",
    );
    const kind = requiredString(params, "kind");
    if (kind !== "channel" && kind !== "dm" && kind !== "agent") {
      throw new Error("invalid-channel-kind");
    }
    const type = optionalString(params, "type") ?? "posts";
    if (type !== "posts" && type !== "chat" && type !== "both") {
      throw new Error("invalid-channel-type");
    }
    const purpose = (optionalString(params, "purpose") ?? "").trim();
    if (purpose.length > 200 || /[\r\n]/u.test(purpose)) throw new Error("invalid-channel-purpose");
    const folderPath = optionalString(params, "folderPath")?.trim();
    if (folderPath && kind !== "channel") throw new Error("invalid-channel-folder");
    if (
      folderPath !== undefined &&
      (folderPath.length === 0 ||
        folderPath.startsWith("/") ||
        folderPath.includes("\\") ||
        folderPath
          .split("/")
          .some((segment) => segment === "" || segment === "." || segment === "..") ||
        /[\p{Cc}]/u.test(folderPath))
    ) {
      throw new Error("invalid-channel-folder");
    }
    if (state.channels.has(channelId)) throw new Error("target-exists");
    const channelSlug = slug(name);
    if ([...state.channels.values()].some((channel) => channel.slug === channelSlug)) {
      throw new Error("channel-exists");
    }
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    const channel: ChatChannel & { wireId: string | null } = {
      workspaceId: workspace,
      channelId,
      name,
      slug: channelSlug,
      kind,
      type,
      purpose,
      ...(folderPath ? { folderPath } : {}),
      createdAtMs: atMs,
      updatedAtMs: atMs,
      wireId: channelId,
    };
    state.channels.set(channelId, channel);
    return jsonResult(this.channelJson(channel));
  }

  private channelEnsure(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
    name: string,
    kind: "channel",
  ): JsonValue {
    const wantedSlug = slug(name);
    const existing = [...state.channels.values()].find((channel) => channel.slug === wantedSlug);
    if (existing) return jsonResult(this.channelJson(existing));
    return this.channelCreate(state, workspace, {
      channelId: "channel-general",
      name,
      kind,
      ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    });
  }

  // The engine's rule: one chat per agent. The default agent's chat is "My
  // agent"; another agent's chat takes the agent's name and a reserved slug.
  private agentChannelEnsure(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const agentId = requiredString(params, "agentId", "invalid-input");
    if (!AGENT_ID_PATTERN.test(agentId)) throw new Error("invalid-input");
    const existing = [...state.channels.values()].find((channel) => channel.agentId === agentId);
    if (existing) return jsonResult(this.channelJson(existing));
    const isDefault = agentId === DEFAULT_AGENT_ID;
    const name = isDefault
      ? "My agent"
      : normalizeNonempty(
          requiredString(params, "name", "invalid-channel-name"),
          "invalid-channel-name",
        );
    const channelSlug = isDefault ? "my-agent" : `my-agent-${agentId}`;
    // The engine gives each agent's chat the same id on every computer.
    const channelId = agentId.startsWith("p-")
      ? `personal-dm:${agentId}`
      : `channel-agent-${agentId}`;
    if (state.channels.has(channelId)) throw new Error("target-exists");
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    // A group an earlier build named like this chat keeps its name and moves
    // to a slug no agent chat can have.
    const group = [...state.channels.values()].find((channel) => channel.slug === channelSlug);
    if (group) {
      const taken = new Set([...state.channels.values()].map((channel) => channel.slug));
      group.slug = collisionSlug(taken, channelSlug, group.channelId);
    }
    const channel: ChatChannel & { wireId: string | null } = {
      workspaceId: workspace,
      channelId,
      name,
      slug: channelSlug,
      kind: "agent",
      type: "posts",
      purpose: "",
      agentId,
      createdAtMs: atMs,
      updatedAtMs: atMs,
      wireId: isDefault ? "channel_wire_agent_v1" : `channel_wire_agent_v1_${agentId}`,
    };
    state.channels.set(channelId, channel);
    return jsonResult(this.channelJson(channel));
  }

  private channelsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const channels = [...state.channels.values()]
      .filter((channel) => channel.workspaceId === workspace)
      .sort(
        (left, right) =>
          left.createdAtMs - right.createdAtMs || compareText(left.channelId, right.channelId),
      )
      .map((channel) => {
        const threads = [...state.threads.values()].filter(
          (thread) => thread.channelId === channel.channelId,
        );
        return {
          ...this.channelJson(channel),
          threadCount: threads.length,
          unreadCount: threads.reduce((count, thread) => {
            const total = threadMessages(state, thread.id).length;
            return count + Math.max(0, total - (state.humanReads.get(thread.id) ?? 0));
          }, 0),
          wireId: channel.wireId,
        };
      });
    const result = page(channels, params, `${workspace}\0channels`);
    return jsonResult({
      channels: result.values,
      nextCursor: result.nextCursor,
    });
  }

  private channelFindBySlug(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const wanted = requiredString(params, "slug");
    const channel = [...state.channels.values()].find((candidate) => candidate.slug === wanted);
    return jsonResult(channel ? this.channelJson(channel) : null);
  }

  private channelGetWireId(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const channel = state.channels.get(requiredString(params, "channelId"));
    if (!channel) throw new Error("channel-not-found");
    return jsonResult({ wireId: channel.wireId });
  }

  private threadStart(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const channelId = requiredString(params, "channelId");
    if (!state.channels.has(channelId)) throw new Error("channel-not-found");
    const threadId = requiredString(params, "threadId");
    if (state.threads.has(threadId)) throw new Error("target-exists");
    const body = normalizeMessageBody(requiredString(params, "body", "invalid-message-body"));
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    const requestedTitle = optionalString(params, "title")?.trim();
    const title = requestedTitle || body.split("\n")[0]?.slice(0, 80) || "New chat";
    const requestedLane = optionalString(params, "lane") ?? "posts";
    if (requestedLane !== "posts" && requestedLane !== "chat")
      throw new Error("invalid-thread-lane");
    // An agent DM is one conversation, as in the engine.
    const agentDm =
      state.channels.get(channelId)?.kind === "agent" &&
      optionalBoolean(params, "ownThread") !== true;
    if (agentDm && requestedTitle) throw new Error("invalid-thread-title");
    const lane = agentDm ? "chat" : requestedLane;
    // One chat lane per channel: a second start appends to the oldest,
    // the way the engine does, and the caller's thread id is not used.
    const existingLane =
      lane === "chat"
        ? [...state.threads.values()]
            .filter((thread) => thread.channelId === channelId && thread.lane === "chat")
            .sort(
              (a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            )[0]
        : undefined;
    if (existingLane) {
      const message = this.insertMessage(state, workspace, params, existingLane.id, atMs);
      existingLane.updatedAtMs = atMs;
      this.bumpThreadRevision(state, existingLane.id);
      return jsonResult({ thread: existingLane, message });
    }
    const thread: ChatThread = {
      id: threadId,
      workspaceId: workspace,
      title,
      createdAtMs: atMs,
      updatedAtMs: atMs,
      lane,
      channelId,
    };
    state.threads.set(threadId, thread);
    const message = this.insertMessage(state, workspace, params, threadId, atMs);
    this.bumpThreadRevision(state, threadId);
    return jsonResult({ thread, message });
  }

  private threadCreate(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    if (state.threads.has(threadId)) throw new Error("target-exists");
    const linked = strictObject(params.linkedFile ?? null, "linkedFile", ["objectId", "pathHint"]);
    const objectId = normalizeNonempty(
      requiredString(linked, "objectId", "invalid-path"),
      "invalid-path",
    );
    const pathHint = optionalString(linked, "pathHint");
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    const typed = optionalString(params, "title")?.trim();
    if (!typed) state.untitled.add(threadId);
    const thread: ChatThread = {
      id: threadId,
      workspaceId: workspace,
      title: typed || "New chat",
      createdAtMs: atMs,
      updatedAtMs: atMs,
      linkedFile: {
        objectId,
        linkedAtMs: atMs,
        ...(pathHint === undefined ? {} : { pathHint: normalizePath(pathHint) }),
      },
    };
    state.threads.set(threadId, thread);
    return jsonResult(thread);
  }

  private threadsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threads = [...state.threads.values()]
      .filter((thread) => thread.workspaceId === workspace)
      .sort((left, right) => left.createdAtMs - right.createdAtMs || compareText(left.id, right.id))
      .map((thread) => ({
        workspaceId: thread.workspaceId,
        threadId: thread.id,
        title: thread.title,
        createdAtMs: thread.createdAtMs,
        updatedAtMs: thread.updatedAtMs,
        lane: thread.lane ?? "posts",
        channelId: thread.channelId ?? null,
        linkedObjectId: thread.linkedFile?.objectId ?? null,
      }));
    const result = page(threads, params, `${workspace}\0threads`);
    return jsonResult({
      threads: result.values,
      nextCursor: result.nextCursor,
    });
  }

  private messageSend(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    const thread = this.requireThread(state, threadId);
    const message = this.insertMessage(
      state,
      workspace,
      params,
      threadId,
      this.tick(optionalSafeInteger(params, "nowMs")),
    );
    thread.updatedAtMs = Math.max(thread.updatedAtMs, message.createdAtMs);
    this.bumpThreadRevision(state, threadId);
    return jsonResult(message);
  }

  private messagesList(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const messages = threadMessages(state, threadId);
    // Message orders count from zero, so a page starts after the named one.
    const start = (optionalSafeInteger(params, "afterMessageOrder") ?? -1) + 1;
    const limit = Math.min(optionalSafeInteger(params, "limit", 1) ?? 100, 500);
    const rows = messages.slice(start, start + limit);
    const next = start + rows.length < messages.length ? start + rows.length - 1 : null;
    return jsonResult({
      messages: rows.map((message) => withAgentRequests(state, message)),
      nextAfterMessageOrder: next,
    });
  }

  private readStateGet(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    return jsonResult(
      state.humanReadStates.get(threadId) ?? {
        workspaceId: workspace,
        threadId,
        lastReadSequence: 0,
        revision: 0,
        updatedAtMs: 0,
      },
    );
  }

  private readStateMark(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    const messageCount = threadMessages(state, threadId).length;
    this.requireThread(state, threadId);
    const previous = state.humanReadStates.get(threadId);
    const expected = optionalSafeInteger(params, "expectedRevision");
    if (expected !== undefined && expected !== (previous?.revision ?? 0)) {
      throw new Error("read-state-revision-mismatch");
    }
    const upTo = Math.min(
      requiredSafeInteger(params, "upToSequence", "invalid-read-cursor"),
      messageCount,
    );
    if (previous && upTo <= previous.lastReadSequence) {
      return jsonResult(previous);
    }
    const result: ChatThreadReadState = {
      workspaceId: workspace,
      threadId,
      lastReadSequence: upTo,
      revision: (previous?.revision ?? 0) + 1,
      updatedAtMs: this.tick(optionalSafeInteger(params, "nowMs")),
    };
    state.humanReads.set(threadId, upTo);
    state.humanReadStates.set(threadId, result);
    return jsonResult(result);
  }

  private listUnreadFileThreads(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const limit = pageLimit(params);
    const afterThreadId = optionalString(params, "afterThreadId");
    return jsonResult(
      [...state.threads.values()]
        .filter((thread) => thread.channelId === undefined && thread.linkedFile !== undefined)
        .filter((thread) => afterThreadId === undefined || thread.id > afterThreadId)
        .flatMap((thread) => {
          const messageCount = threadMessages(state, thread.id).length;
          const lastReadSequence = state.humanReadStates.get(thread.id)?.lastReadSequence ?? 0;
          return messageCount > Math.min(lastReadSequence, messageCount)
            ? [{ threadId: thread.id, messageCount, lastReadSequence }]
            : [];
        })
        .sort((left, right) =>
          left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0,
        )
        .slice(0, limit),
    );
  }

  private insertMessage(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
    threadId: string,
    atMs: number,
  ): ChatMessage {
    const options = params.options;
    // The daemon refuses options of the wrong type while it parses the request.
    if (options !== undefined && !Array.isArray(options)) throw new Error("invalid parameters");
    const pollOptions: string[] = [];
    if (Array.isArray(options)) {
      if (options.length > 12) throw new Error("A poll has at most twelve choices.");
      for (const raw of options) {
        if (typeof raw !== "string") throw new Error("invalid parameters");
        const option = raw.trim();
        if (!option || option.length > 200 || /[\r\n]/u.test(option)) {
          throw new Error("Each choice is one line of at most 200 characters.");
        }
        if (pollOptions.includes(option)) throw new Error("Each choice appears once.");
        pollOptions.push(option);
      }
    }
    const messageId = requiredString(params, "messageId", "invalid-message-body");
    if (state.messages.has(messageId)) throw new Error("target-exists");
    const authorKind = requiredString(params, "authorKind", "invalid-sender");
    // The engine's `parse_actor_kind`: only the relay writes a link message.
    if (authorKind === "link") throw new Error("only the relay writes a link message");
    if (authorKind !== "human" && authorKind !== "agent" && authorKind !== "automation")
      throw new Error("unknown chat actor kind");
    const automation = messageAutomation(authorKind, params.automation);
    const { authorAgentId, wakeAgentIds } = messageAgents(params);
    const authorReported = messageReported(params);
    const work = messageWork(params);
    const origin = optionalString(params, "origin");
    if (origin !== undefined && origin !== "cli" && origin !== "app")
      throw new Error("invalid-message-body");
    const body = normalizeMessageBody(requiredString(params, "body", "invalid-message-body"));
    const author: ChatActor = {
      kind: authorKind,
      displayName: normalizeNonempty(
        requiredString(params, "authorDisplayName", "invalid-sender"),
        "invalid-sender",
      ),
    };
    const message: ChatMessage = {
      id: messageId,
      workspaceId: workspace,
      threadId,
      author,
      body,
      createdAtMs: atMs,
      ...(automation ? { automation } : {}),
      ...(authorAgentId !== undefined ? { authorAgentId } : {}),
      ...(authorReported !== undefined ? { authorReported } : {}),
      ...(work !== undefined ? { work } : {}),
      attachments: [],
    };
    const ownerName = optionalString(params, "authorOwnerDisplayName");
    if (ownerName !== undefined) {
      if (authorKind === "human") throw new Error("invalid-sender");
      message.authorOwnerDisplayName = normalizeNonempty(ownerName, "invalid-sender");
    }
    const authorActorKey = optionalString(params, "authorActorKey");
    if (authorActorKey !== undefined) message.authorActorKey = authorActorKey;
    const authorUserId = optionalString(params, "authorUserId");
    const parentMessageId = optionalString(params, "parentMessageId");
    if (authorUserId !== undefined) message.authorUserId = normalizeAuthorUserId(authorUserId);
    if (
      parentMessageId !== undefined &&
      state.messages.get(parentMessageId)?.threadId !== threadId
    ) {
      throw new Error("message-not-found");
    }
    if (parentMessageId !== undefined) message.parentMessageId = parentMessageId;
    if (origin === "cli" || origin === "app") message.origin = origin;
    const attachmentValues = params.attachments;
    if (attachmentValues !== undefined) {
      if (!Array.isArray(attachmentValues)) throw new Error("invalid-parameters");
      const seen = new Set<string>();
      for (const [index, value] of attachmentValues.entries()) {
        const attachment = this.localAttachment(value, threadId, messageId, atMs, index);
        const dedup = `${attachment.objectId}\0${attachment.headingAnchor ?? ""}\0${attachment.headingOccurrence ?? ""}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        message.attachments.push(attachment);
        state.attachments.set(attachment.attachmentId, attachment);
        this.bumpThreadRevision(state, threadId);
      }
    }
    state.messages.set(messageId, message);
    // The engine's rule: a person's message requests each agent its sender
    // lists, its DM's agent included, in the message's own write.
    if (authorKind === "human" && origin !== "cli") {
      for (const agentId of wakeAgentIds) {
        const key = dispatchKey(messageId, agentId);
        if (state.dispatches.has(key)) continue;
        state.dispatches.set(key, {
          workspaceId: workspace,
          triggerMessageId: messageId,
          agentId,
          threadId,
          state: "pending",
          attemptCount: 0,
          createdAtMs: atMs,
          updatedAtMs: atMs,
        });
      }
    }
    if (automation)
      state.chainDepths.set(messageId, (params.automation as { chainDepth: number }).chainDepth);
    const ids = state.threadMessages.get(threadId) ?? [];
    ids.push(messageId);
    state.threadMessages.set(threadId, ids);
    const thread = state.threads.get(threadId);
    if (thread && ids.length === 1 && state.untitled.has(threadId))
      thread.title = body.split("\n")[0]?.slice(0, 80) || "New chat";
    for (const handle of mentionHandles(body)) {
      state.mentions.push({
        threadId,
        messageId,
        handle,
        authorKind,
        createdAtMs: atMs,
      });
    }
    if (optionalBoolean(params, "needsDecision") === true || pollOptions.length > 0) {
      state.decisions.set(messageId, {
        threadId,
        messageId,
        state: "open",
        atMs,
        ...(pollOptions.length > 0 ? { options: pollOptions } : {}),
      });
      this.bumpThreadRevision(state, threadId);
    }
    return message;
  }

  private localAttachment(
    value: JsonValue,
    threadId: string,
    messageId: string,
    atMs: number,
    index: number,
  ): ChatAttachment {
    const label = `attachments[${index}]`;
    const input = strictObject(value, label, [
      "objectId",
      "pathHint",
      "headingText",
      "headingAnchor",
      "headingOccurrence",
    ]) as ChatLocalAttachmentParams;
    const objectId = normalizeNonempty(
      requiredString(input, "objectId", "invalid-path"),
      "invalid-path",
    );
    const pathHint = optionalString(input, "pathHint");
    const headingText = optionalString(input, "headingText");
    const headingAnchor = optionalString(input, "headingAnchor");
    const headingOccurrence = optionalSafeInteger(input, "headingOccurrence");
    const headingCount = [headingText, headingAnchor, headingOccurrence].filter(
      (entry) => entry !== undefined,
    ).length;
    if (headingCount !== 0 && headingCount !== 3) throw new Error("invalid-path");
    const attachment: ChatAttachment = {
      attachmentId: attachmentId(messageId, objectId, headingAnchor, headingOccurrence),
      threadId,
      messageId,
      targetKind: "file",
      objectId,
      createdAtMs: atMs,
    };
    if (pathHint !== undefined) attachment.pathHint = normalizePath(pathHint);
    if (headingText !== undefined)
      attachment.headingText = normalizeNonempty(headingText, "invalid-path");
    if (headingAnchor !== undefined)
      attachment.headingAnchor = normalizeNonempty(headingAnchor, "invalid-path");
    if (headingOccurrence !== undefined) attachment.headingOccurrence = headingOccurrence;
    return attachment;
  }

  private threadsListForFile(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const objectId = normalizeNonempty(
      requiredString(params, "objectId", "invalid-path"),
      "invalid-path",
    );
    const rows = [...state.threads.values()]
      .filter(
        (thread) => thread.workspaceId === workspace && thread.linkedFile?.objectId === objectId,
      )
      .sort((left, right) => left.createdAtMs - right.createdAtMs || compareText(left.id, right.id))
      .map((thread) => {
        const quote = openingQuote(threadMessages(state, thread.id)[0]?.body ?? "");
        return quote === undefined ? thread : { ...thread, quote };
      });
    const result = page(rows, params, `${workspace}\0threadsForFile\0${objectId}`);
    return jsonResult({ threads: result.values, nextCursor: result.nextCursor });
  }

  private threadsListForChannel(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const channelId = requiredString(params, "channelId");
    if (!state.channels.has(channelId)) throw new Error("channel-not-found");
    const lane = optionalString(params, "lane") ?? "posts";
    const rows = [...state.threads.values()]
      .filter((thread) => thread.channelId === channelId && (thread.lane ?? "posts") === lane)
      .sort((left, right) => right.updatedAtMs - left.updatedAtMs || compareText(right.id, left.id))
      .map((thread) => {
        const messages = threadMessages(state, thread.id);
        const lastReadSequence = Math.min(state.humanReads.get(thread.id) ?? 0, messages.length);
        const opening = messages[0];
        const work = threadWork(state, thread.id);
        return {
          thread,
          ...(work ? { work } : {}),
          messageCount: messages.length,
          lastReadSequence,
          unreadCount: messages.length - lastReadSequence,
          openDecisionCount: [...state.decisions.values()].filter(
            (decision) =>
              decision.threadId === thread.id &&
              decision.state === "open" &&
              state.messages.has(decision.messageId),
          ).length,
          ...(opening
            ? {
                openingMessage: {
                  ...(opening.authorActorKey !== undefined
                    ? { authorActorKey: opening.authorActorKey }
                    : {}),
                  ...(opening.origin ? { origin: opening.origin } : {}),
                  id: opening.id,
                  author: opening.author,
                  ...(opening.authorOwnerDisplayName
                    ? { authorOwnerDisplayName: opening.authorOwnerDisplayName }
                    : {}),
                  ...(opening.authorUserId ? { authorUserId: opening.authorUserId } : {}),
                  createdAtMs: opening.createdAtMs,
                  bodySnippet:
                    opening.body.length > 500
                      ? `${opening.body.slice(0, 500).trimEnd()}…`
                      : opening.body,
                  ...(opening.automation ? { automation: opening.automation } : {}),
                  ...(opening.authorReported ? { authorReported: opening.authorReported } : {}),
                  ...(opening.authorAgentId ? { authorAgentId: opening.authorAgentId } : {}),
                  reactions: activeMessageReactions(state, opening.id),
                },
              }
            : {}),
        };
      });
    const result = page(rows, params, `${workspace}\0threadsForChannel\0${channelId}`);
    return jsonResult({ threads: result.values, nextCursor: result.nextCursor });
  }

  private streamList(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const channelId = requiredString(params, "channelId");
    if (!state.channels.has(channelId)) throw new Error("channel-not-found");
    const limit = optionalSafeInteger(params, "pageLimit", 1) ?? 50;
    if (limit > 100) throw new Error("invalid-cursor");
    let before: ChatStreamPosition | undefined;
    if (params.before !== undefined) {
      strictObject(params.before, "before", ["createdAtMs", "lane", "id"]);
      const object = asObject(params.before, "before");
      const lane = requiredString(object, "lane");
      if (lane !== "posts" && lane !== "chat") throw new Error("invalid-parameters");
      before = {
        createdAtMs: requiredSafeInteger(object, "createdAtMs", "invalid-cursor"),
        lane,
        id: requiredString(object, "id"),
      };
    }
    const all = streamItems(state, channelId);
    const end = before
      ? all.filter((item) => compareStreamPosition(item.position, before) < 0).length
      : all.length;
    const start = Math.max(0, end - limit);
    const items = all.slice(start, end).map(({ order: _order, ...item }) => {
      const decision = state.decisions.get(item.message.id);
      return {
        ...item,
        message: withAgentRequests(state, item.message),
        ...(decision ? { decision } : {}),
        ...(item.position.lane === "posts" ? { post: streamPost(state, item.position.id) } : {}),
      };
    });
    const read = all
      .filter((item) => {
        const cursor = state.humanReads.get(item.message.threadId) ?? 0;
        return item.position.lane === "posts" ? cursor >= 1 : item.order < cursor;
      })
      .at(-1);
    return jsonResult({
      items,
      nextBefore: start > 0 ? (items[0]?.position ?? null) : null,
      readPosition: read?.position ?? null,
    });
  }

  private threadFindChannelId(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const threadId = requiredString(params, "threadId", "invalid-parameters");
    if (threadId.length === 0 || threadId.length > 256 || /[\u0000-\u001f\u007f]/u.test(threadId)) {
      throw new Error("invalid-parameters");
    }
    return jsonResult(state.threads.get(threadId)?.channelId ?? null);
  }

  private threadProjection(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const thread = this.requireThread(state, requiredString(params, "threadId"));
    let access: ChatProjectionFileAccess = { kind: "unknown" };
    if (params.linkedFileAccess !== undefined) {
      const object = asObject(params.linkedFileAccess, "linkedFileAccess");
      const kind = requiredString(object, "kind", "invalid-path");
      if (kind === "allowed") {
        strictObject(params.linkedFileAccess, "linkedFileAccess", ["kind", "path"]);
        access = {
          kind: "allowed",
          path: normalizePath(requiredString(object, "path", "invalid-path")),
        };
      } else if (kind === "denied" || kind === "unknown") {
        strictObject(params.linkedFileAccess, "linkedFileAccess", ["kind"]);
        access = { kind };
      } else {
        throw new Error("invalid-path");
      }
    }
    const lines = [`# ${thread.title}`, "", "Read-only chat projection.", ""];
    if (thread.linkedFile) {
      lines.push(
        access.kind === "allowed" ? `Linked file: ${access.path}` : "Linked file: unavailable",
      );
      lines.push("");
    }
    for (const message of threadMessages(state, thread.id)) {
      const author =
        message.author.kind === "human"
          ? message.author.displayName
          : `${message.author.displayName} (${message.author.kind})`;
      lines.push(`## ${author}`, "", message.body, "");
    }
    const text = `${lines.join("\n").trimEnd()}\n`;
    if (Buffer.byteLength(text, "utf8") > INBAND_CONTENT_CAP_BYTES) {
      throw new Error("projection-exceeds-inband-limit");
    }
    return jsonResult({
      path: projectionPath(workspace, thread.id),
      readOnly: true,
      threadId: thread.id,
      text,
    });
  }

  private decisionResolve(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const messageId = requiredString(params, "messageId");
    const decision = state.decisions.get(messageId);
    if (!decision || decision.threadId !== threadId) throw new Error("decision-not-found");
    const resolvedByMessageId = normalizeNonempty(
      requiredString(params, "resolvedByMessageId", "invalid-message-body"),
      "invalid-message-body",
    );
    if (decision.state === "resolved") return jsonResult(decision);
    const chosen = optionalString(params, "chosenOption")?.trim();
    if (decision.options && decision.options.length > 0) {
      if (chosen) {
        if (!decision.options.includes(chosen)) throw new Error("invalid-poll-choice");
        decision.chosenOption = chosen;
      }
    } else if (chosen) {
      throw new Error("invalid-poll-choice");
    }
    decision.state = "resolved";
    decision.resolvedByMessageId = resolvedByMessageId;
    decision.atMs = Math.max(this.tick(optionalSafeInteger(params, "nowMs")), decision.atMs + 1);
    this.bumpThreadRevision(state, threadId);
    return jsonResult(decision);
  }

  private decisionsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const rows = [...state.decisions.values()]
      .filter(
        (decision) => decision.threadId === threadId && state.messages.has(decision.messageId),
      )
      .sort(
        (left, right) => left.atMs - right.atMs || compareText(left.messageId, right.messageId),
      );
    const result = page(rows, params, `${workspace}\0decisions\0${threadId}`);
    return jsonResult({ decisions: result.values, nextCursor: result.nextCursor });
  }

  // The loopback knows no hidden files or joined Groups. The engine's own tests
  // cover leaving those out.
  private openQuestions(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const owner = params.ownerUserId === null ? undefined : optionalString(params, "ownerUserId");
    const asked = [...state.decisions.values()]
      .flatMap((decision) => {
        const message = state.messages.get(decision.messageId);
        const channelId = state.threads.get(decision.threadId)?.channelId;
        const own =
          decision.state === "open" &&
          (!channelId || state.channels.get(channelId)?.kind !== "dm") &&
          message?.threadId === decision.threadId &&
          message.author.kind === "agent" &&
          (message.authorUserId === undefined || message.authorUserId === owner);
        return own ? [message] : [];
      })
      .sort(
        (left, right) => right.createdAtMs - left.createdAtMs || compareText(right.id, left.id),
      );
    const openable = asked.filter((message) =>
      [message.id, message.threadId, state.threads.get(message.threadId)?.channelId ?? ""].every(
        (id) => id.length <= DESKTOP_ID_MAX,
      ),
    );
    return jsonResult({
      questions: openable.slice(0, OPEN_QUESTIONS_MAX).map((message) => {
        const thread = state.threads.get(message.threadId);
        return {
          threadId: message.threadId,
          messageId: message.id,
          askedAtMs: message.createdAtMs,
          channelId: thread?.channelId ?? null,
          lane: thread?.lane ?? "posts",
        };
      }),
      truncated: openable.length < asked.length || openable.length > OPEN_QUESTIONS_MAX,
    });
  }

  private reactionSet(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const messageId = requiredString(params, "messageId");
    const message = state.messages.get(messageId);
    if (!message || message.threadId !== threadId) throw new Error("message-not-found");
    const emoji = validateEmoji(requiredString(params, "emoji", "invalid-message-body"));
    const authorInput = strictObject(params.author ?? null, "author", [
      "authorId",
      "kind",
      "displayName",
      "agentId",
    ]);
    const authorId = normalizeTrimmed(
      requiredString(authorInput, "authorId", "invalid-sender"),
      "invalid-sender",
    );
    const replicationAuthorId = optionalString(params, "replicationAuthorId");
    const normalizedReplicationAuthorId =
      replicationAuthorId === undefined
        ? undefined
        : normalizeTrimmed(replicationAuthorId, "invalid-sender");
    if (normalizedReplicationAuthorId !== undefined && normalizedReplicationAuthorId !== authorId) {
      throw new Error("invalid-sender");
    }
    const kind = requiredString(authorInput, "kind", "invalid-sender");
    // The engine's `parse_reactor_kind`.
    if (kind === "link") throw new Error("only the relay writes a link message");
    if (kind === "automation") throw new Error("an automation cannot react");
    if (kind !== "human" && kind !== "agent") throw new Error("unknown chat actor kind");
    const agentId = optionalString(authorInput, "agentId");
    // Only an agent's reaction names its agent, by a valid id.
    if (agentId !== undefined && (kind !== "agent" || !AGENT_ID_PATTERN.test(agentId)))
      throw new Error("invalid-input");
    const stateValue = requiredString(params, "state", "invalid-parameters");
    if (stateValue !== "added" && stateValue !== "removed") throw new Error("invalid-parameters");
    const key = reactionCellKey(messageId, emoji, authorId, kind, agentId ?? "");
    const prior = state.reactions.get(key);
    const reaction: ChatReaction = {
      reactionId: reactionId(messageId, emoji, authorId, kind, agentId ?? ""),
      threadId,
      messageId,
      emoji,
      author: {
        authorId,
        kind,
        displayName: normalizeTrimmed(
          requiredString(authorInput, "displayName", "invalid-sender"),
          "invalid-sender",
        ),
        ...(agentId === undefined ? {} : { agentId }),
      },
      state: stateValue,
      // The per-cell +1 bump keeps a stale or equal local time from losing.
      atMs: Math.max(this.tick(optionalSafeInteger(params, "nowMs")), (prior?.atMs ?? -1) + 1),
    };
    state.reactions.set(key, reaction);
    this.bumpThreadRevision(state, threadId);
    return jsonResult(reaction);
  }

  private reactionsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const rows = [...state.reactions.values()]
      .filter(
        (reaction) =>
          reaction.threadId === threadId &&
          reaction.state === "added" &&
          state.messages.has(reaction.messageId),
      )
      .sort(
        (left, right) => left.atMs - right.atMs || compareText(left.reactionId, right.reactionId),
      );
    const result = page(rows, params, `${workspace}\0reactions\0${threadId}`);
    return jsonResult({ reactions: result.values, nextCursor: result.nextCursor });
  }

  private attachmentsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const rows = [...state.attachments.values()]
      .filter(
        (attachment) =>
          attachment.threadId === threadId && state.messages.has(attachment.messageId),
      )
      .sort(
        (left, right) =>
          left.createdAtMs - right.createdAtMs ||
          compareText(left.attachmentId, right.attachmentId),
      );
    const result = page(rows, params, `${workspace}\0attachments\0${threadId}`);
    return jsonResult({ attachments: result.values, nextCursor: result.nextCursor });
  }

  private fileMentions(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const objectId = optionalString(params, "objectId")?.trim();
    const pathHintInput = optionalString(params, "pathHint");
    const pathHint = pathHintInput === undefined ? undefined : normalizePath(pathHintInput);
    if (!objectId && !pathHint) throw new Error("invalid-path");
    const rows = [...state.attachments.values()]
      .filter((attachment) =>
        objectId ? attachment.objectId === objectId : attachment.pathHint === pathHint,
      )
      .filter((attachment) => state.messages.has(attachment.messageId))
      .sort(
        (left, right) =>
          right.createdAtMs - left.createdAtMs ||
          compareText(right.attachmentId, left.attachmentId),
      )
      .slice(0, 2_000)
      .map((attachment) => {
        const message = state.messages.get(attachment.messageId)!;
        const thread = state.threads.get(attachment.threadId);
        if (!thread) throw new Error("state-corrupt");
        const channel = thread.channelId ? state.channels.get(thread.channelId) : undefined;
        return {
          attachment,
          message,
          thread,
          ...(channel
            ? {
                channel: {
                  workspaceId: channel.workspaceId,
                  channelId: channel.channelId,
                  name: channel.name,
                  slug: channel.slug,
                  kind: channel.kind,
                  createdAtMs: channel.createdAtMs,
                  updatedAtMs: channel.updatedAtMs,
                },
              }
            : {}),
        };
      });
    const selector = objectId ? `object:${objectId}` : `path:${pathHint}`;
    const result = page(rows, params, `${workspace}\0fileMentions\0${selector}`);
    return jsonResult({ mentions: result.values, nextCursor: result.nextCursor });
  }

  private mentionsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const handle = mentionHandle(requiredString(params, "handle", "invalid-message-body"));
    const rows = state.mentions
      .filter((mention) => mention.handle === handle)
      .filter(
        (mention) => state.messages.has(mention.messageId) && state.threads.has(mention.threadId),
      )
      // A message that woke a dohc agent is that agent's work.
      .filter(
        (mention) =>
          ![...state.dispatches.values()].some(
            (dispatch) => dispatch.triggerMessageId === mention.messageId,
          ),
      )
      .sort(
        (left, right) =>
          left.createdAtMs - right.createdAtMs || compareText(left.messageId, right.messageId),
      );
    const result = page(rows, params, `${workspace}\0mentions\0${handle}`);
    return jsonResult({ mentions: result.values, nextCursor: result.nextCursor });
  }

  // The engine's rule: a run names itself and reads as its agent while it
  // runs, an agent you run reads as itself, and unnamed agents share a place.
  private agentPlace(state: WorkspaceState, reader: AgentReader): string {
    if (reader.kind === "unnamed") return OUTSIDE_RUN_READER;
    if (reader.kind === "connected") return reader.agentId;
    const run = state.runs.get(reader.runId);
    if (!run || run.endedAtMs !== undefined) throw new Error("run-not-found");
    return run.agentId;
  }

  // One reader's unread requests, oldest first.
  private agentRequests(state: WorkspaceState, reader: AgentReader): ChatMessage[] {
    const place = this.agentPlace(state, reader);
    const candidates =
      reader.kind === "run"
        ? this.runRequests(state, place)
        : reader.kind === "unnamed"
          ? this.unnamedRequests(state, reader)
          : this.connectedRequests(state, reader);
    return [...new Set(candidates)]
      .filter((message) => {
        if (!state.threads.has(message.threadId)) return false;
        const read = state.agentReads.get(agentReadKey(place, message.threadId));
        return (
          !read ||
          message.createdAtMs > read.lastReadCreatedAtMs ||
          (message.createdAtMs === read.lastReadCreatedAtMs &&
            compareText(message.id, read.lastReadMessageId) > 0)
        );
      })
      .sort(
        (left, right) => left.createdAtMs - right.createdAtMs || compareText(left.id, right.id),
      );
  }

  // The requests the run's agent was woken for.
  private runRequests(state: WorkspaceState, agentId: string): ChatMessage[] {
    return [...state.dispatches.values()]
      .filter((dispatch) => dispatch.agentId === agentId)
      .flatMap((dispatch) => state.messages.get(dispatch.triggerMessageId) ?? []);
  }

  // A plain @agent no agent was woken for, and a reply in a thread an
  // unnamed agent posted in, each by its person and not from the CLI.
  // Agent chats belong to their agents.
  private unnamedRequests(
    state: WorkspaceState,
    reader: Extract<AgentReader, { kind: "unnamed" }>,
  ): ChatMessage[] {
    const unnamedPost = (message: ChatMessage) =>
      message.author.kind === "agent" && message.authorAgentId === undefined;
    const dispatched = new Set([...state.dispatches.values()].map((row) => row.triggerMessageId));
    const mentioned = state.mentions
      .filter((row) => row.handle === "agent" && !dispatched.has(row.messageId))
      .flatMap((row) => state.messages.get(row.messageId) ?? []);
    const replies = messagesAfterFirstPost(state, unnamedPost);
    return [...mentioned, ...replies].filter(
      (message) =>
        byRequester(message, reader) && !isAgentChat(state, state.threads.get(message.threadId)),
    );
  }

  // Its chat, a mention of its handle, and a reply in a thread it posted in,
  // each by its person and not from the CLI.
  private connectedRequests(
    state: WorkspaceState,
    reader: Extract<AgentReader, { kind: "connected" }>,
  ): ChatMessage[] {
    const chats = new Set(
      [...state.channels.values()]
        .filter((channel) => channel.agentId === reader.agentId)
        .map((channel) => channel.channelId),
    );
    const inChat = [...state.messages.values()].filter((message) => {
      const channelId = state.threads.get(message.threadId)?.channelId;
      return channelId !== undefined && chats.has(channelId);
    });
    const mentioned = state.mentions
      .filter((row) => row.handle === reader.handle)
      .flatMap((row) => state.messages.get(row.messageId) ?? []);
    const replies = messagesAfterFirstPost(
      state,
      (message) => message.authorAgentId === reader.agentId,
    );
    return [...inChat, ...mentioned, ...replies].filter((message) => byRequester(message, reader));
  }

  private agentUnreadRequests(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const { reader, binding } = agentReaderParam(params);
    const rows = this.agentRequests(state, reader).map((message) => ({
      threadId: message.threadId,
      messageId: message.id,
      authorKind: message.author.kind,
      createdAtMs: message.createdAtMs,
    }));
    const result = page(rows, params, `${workspace}\0agentRequests\0${binding}`);
    return jsonResult({ requests: result.values, nextCursor: result.nextCursor });
  }

  // One reader's unread requests after a coordinate, with what a waiting
  // agent shows. A Group or thread filter narrows them.
  private agentRequestsPage(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const { reader } = agentReaderParam(params);
    const channelId = optionalString(params, "channelId");
    const threadId = optionalString(params, "threadId");
    const after = params.after === undefined ? undefined : readCoordinate(params.after);
    const limit = pageLimit(params);
    const rows = this.agentRequests(state, reader).filter(
      (message) =>
        (after === undefined ||
          message.createdAtMs > after.createdAtMs ||
          (message.createdAtMs === after.createdAtMs &&
            compareText(message.id, after.messageId) > 0)) &&
        (channelId === undefined || state.threads.get(message.threadId)?.channelId === channelId) &&
        (threadId === undefined || message.threadId === threadId),
    );
    const values = rows.slice(0, limit).map((message) => {
      const chatId = state.threads.get(message.threadId)?.channelId;
      const channel = chatId === undefined ? undefined : state.channels.get(chatId);
      return {
        threadId: message.threadId,
        messageId: message.id,
        channel:
          channel === undefined
            ? null
            : {
                id: channel.channelId,
                kind: channel.kind,
                name: channel.name,
                slug: channel.slug,
                purpose: channel.purpose,
              },
        author: { kind: message.author.kind, displayName: message.author.displayName },
        body: message.body,
        createdAtMs: message.createdAtMs,
      };
    });
    const requests = byteBudgetPage(values);
    return jsonResult({ requests, more: rows.length > requests.length });
  }

  private agentUnreadThreads(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const { reader: agentReader, binding } = agentReaderParam(params);
    const reader = this.agentPlace(state, agentReader);
    const rows = [...state.threads.values()]
      .map((thread) => ({
        thread,
        latest: threadMessages(state, thread.id).at(-1),
      }))
      .filter((entry): entry is { thread: ChatThread; latest: ChatMessage } => {
        if (!entry.latest || entry.latest.author.kind !== "human") return false;
        // An unnamed reader leaves agent chats to their agents, and its
        // unread thread ends with its person's post.
        if (
          agentReader.kind === "unnamed" &&
          (isAgentChat(state, entry.thread) || !byRequester(entry.latest, agentReader))
        )
          return false;
        const read = state.agentReads.get(agentReadKey(reader, entry.thread.id));
        return (
          !read ||
          entry.latest.createdAtMs > read.lastReadCreatedAtMs ||
          (entry.latest.createdAtMs === read.lastReadCreatedAtMs &&
            compareText(entry.latest.id, read.lastReadMessageId) > 0)
        );
      })
      .sort(
        (left, right) =>
          right.latest.createdAtMs - left.latest.createdAtMs ||
          compareText(right.latest.id, left.latest.id),
      )
      .map((entry) => {
        const read = state.agentReads.get(agentReadKey(reader, entry.thread.id));
        return {
          ...entry.thread,
          lastRead: {
            createdAtMs: read?.lastReadCreatedAtMs ?? 0,
            messageId: read?.lastReadMessageId ?? "",
          },
        };
      });
    const result = page(rows, params, `${workspace}\0agentUnread\0${binding}`);
    return jsonResult({ threads: result.values, nextCursor: result.nextCursor });
  }

  private agentMarkRead(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const reader = this.agentPlace(state, agentReaderParam(params).reader);
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const upTo = strictObject(params.upTo ?? null, "upTo", ["createdAtMs", "messageId"]);
    const requested = {
      createdAtMs: requiredSafeInteger(upTo, "createdAtMs", "invalid-read-cursor"),
      messageId: requiredString(upTo, "messageId", "invalid-read-cursor"),
    };
    const prior = state.agentReads.get(agentReadKey(reader, threadId));
    const expected = optionalSafeInteger(params, "expectedRevision");
    if (expected !== undefined && expected !== (prior?.revision ?? 0)) {
      throw new Error("read-state-revision-mismatch");
    }
    const messages = threadMessages(state, threadId);
    const latest = messages.at(-1);
    const clamped =
      latest &&
      (requested.createdAtMs > latest.createdAtMs ||
        (requested.createdAtMs === latest.createdAtMs &&
          compareText(requested.messageId, latest.id) > 0))
        ? { createdAtMs: latest.createdAtMs, messageId: latest.id }
        : requested;
    const advances =
      !prior ||
      clamped.createdAtMs > prior.lastReadCreatedAtMs ||
      (clamped.createdAtMs === prior.lastReadCreatedAtMs &&
        compareText(clamped.messageId, prior.lastReadMessageId) > 0);
    const result: ChatAgentReadState = advances
      ? {
          workspaceId: workspace,
          threadId,
          lastReadCreatedAtMs: clamped.createdAtMs,
          lastReadMessageId: clamped.messageId,
          revision: (prior?.revision ?? 0) + 1,
          updatedAtMs: this.tick(),
        }
      : (prior ?? {
          workspaceId: workspace,
          threadId,
          lastReadCreatedAtMs: 0,
          lastReadMessageId: "",
          revision: 0,
          updatedAtMs: 0,
        });
    state.agentReads.set(agentReadKey(reader, threadId), result);
    return jsonResult(result);
  }

  private followSet(state: WorkspaceState, workspace: string, params: ChatsJsonObject): JsonValue {
    const ownerUserId = normalizeTrimmed(
      requiredString(params, "ownerUserId", "invalid-follow-target"),
      "invalid-follow-target",
    );
    const replicationOwner = optionalString(params, "replicationOwnerUserId");
    const replicationOwnerUserId =
      replicationOwner === undefined
        ? undefined
        : normalizeTrimmed(replicationOwner, "invalid-follow-target");
    if (replicationOwnerUserId !== undefined && replicationOwnerUserId !== ownerUserId) {
      throw new Error("invalid-follow-target");
    }
    const targetKind = requiredString(params, "targetKind");
    if (!["person", "agent", "channel", "thread"].includes(targetKind)) {
      throw new Error("invalid-follow-target");
    }
    const targetId = requiredString(params, "targetId", "invalid-follow-target");
    const followState = requiredString(params, "state");
    if (followState !== "following" && followState !== "unfollowed") {
      throw new Error("invalid-follow-target");
    }
    const key = `${ownerUserId}\0${targetKind}\0${targetId}`;
    const record: ChatFollow = {
      workspaceId: workspace,
      ownerUserId,
      targetKind: targetKind as ChatFollow["targetKind"],
      targetId,
      state: followState,
      updatedAtMs: this.tick(optionalSafeInteger(params, "nowMs")),
    };
    state.followRecords.set(key, record);
    return jsonResult(record);
  }

  private followsList(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const ownerUserId = requiredString(params, "ownerUserId", "invalid-follow-target");
    const wantedState = optionalString(params, "state");
    if (wantedState !== undefined && wantedState !== "following" && wantedState !== "unfollowed") {
      throw new Error("invalid-follow-target");
    }
    const follows = [...state.followRecords.values()]
      .filter(
        (follow) =>
          follow.workspaceId === workspace &&
          follow.ownerUserId === ownerUserId &&
          (wantedState === undefined || follow.state === wantedState),
      )
      .sort(
        (left, right) =>
          left.updatedAtMs - right.updatedAtMs || compareText(left.targetId, right.targetId),
      );
    const result = page(
      follows,
      params,
      `${workspace}\0follows\0${ownerUserId}\0${wantedState ?? ""}`,
    );
    return jsonResult({
      follows: result.values,
      nextCursor: result.nextCursor,
    });
  }

  private ensureDefaultFollows(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const owner = normalizeTrimmed(
      requiredString(params, "ownerUserId", "invalid-follow-target"),
      "invalid-follow-target",
    );
    for (const channel of state.channels.values()) {
      if (channel.kind === "dm" || !channel.wireId) continue;
      const key = `${owner}\0channel\0${channel.wireId}`;
      if (state.followRecords.has(key)) continue;
      state.followRecords.set(key, {
        workspaceId: workspace,
        ownerUserId: owner,
        targetKind: "channel",
        targetId: channel.wireId,
        state: "following",
        updatedAtMs: 0,
      });
    }
    return null;
  }

  private feedMarkSeen(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const ownerUserId = normalizeTrimmed(
      requiredString(params, "ownerUserId", "invalid-follow-target"),
      "invalid-follow-target",
    );
    const replicationOwner = optionalString(params, "replicationOwnerUserId");
    const replicationOwnerUserId =
      replicationOwner === undefined
        ? undefined
        : normalizeTrimmed(replicationOwner, "invalid-follow-target");
    if (replicationOwnerUserId !== undefined && replicationOwnerUserId !== ownerUserId) {
      throw new Error("invalid-follow-target");
    }
    const cursor = decodeFeedCursor(requiredString(params, "headCursor", "invalid-follow-target"));
    const visible = personalFeedMessages(state, workspace, ownerUserId).some(
      (message) => message.createdAtMs === cursor.createdAtMs && message.id === cursor.messageId,
    );
    if (!visible) throw new Error("invalid-follow-target");

    const prior = state.feedReads.get(ownerUserId);
    const requestedAtMs = this.tick(optionalSafeInteger(params, "nowMs"));
    const candidate: ChatFeedReadState = {
      workspaceId: workspace,
      ownerUserId,
      lastSeenCreatedAtMs: cursor.createdAtMs,
      lastSeenMessageId: cursor.messageId,
      updatedAtMs: Math.max(requestedAtMs, (prior?.updatedAtMs ?? -1) + 1),
    };
    const advances =
      prior === undefined ||
      candidate.lastSeenCreatedAtMs > prior.lastSeenCreatedAtMs ||
      (candidate.lastSeenCreatedAtMs === prior.lastSeenCreatedAtMs &&
        compareText(candidate.lastSeenMessageId, prior.lastSeenMessageId) >= 0);
    const result = advances ? candidate : prior;
    state.feedReads.set(ownerUserId, result);
    return jsonResult(result);
  }

  private feedList(state: WorkspaceState, workspace: string, params: ChatsJsonObject): JsonValue {
    const owner = requiredString(params, "ownerUserId", "invalid-follow-target");
    const follows = activeFollowTargets(state, workspace, owner);
    const feedMessages = personalFeedMessages(state, workspace, owner);
    const candidates: ChatFeedItem[] = feedMessages.map((message) => {
      const thread = state.threads.get(message.threadId)!;
      const channel = thread.channelId ? state.channels.get(thread.channelId) : undefined;
      const isOpeningMessage = threadMessages(state, thread.id)[0]?.id === message.id;
      const matchedBy: ChatFeedItem["matchedBy"] = [];
      if (
        message.authorUserId &&
        ((message.author.kind === "human" && follows.has(`person\0${message.authorUserId}`)) ||
          (message.author.kind === "agent" && follows.has(`agent\0${message.authorUserId}`)))
      ) {
        matchedBy.push(message.author.kind === "agent" ? "agent" : "person");
      }
      if (follows.has(`thread\0${thread.id}`)) matchedBy.push("thread");
      if (
        isOpeningMessage &&
        channel?.wireId !== null &&
        channel?.wireId !== undefined &&
        follows.has(`channel\0${channel.wireId}`)
      ) {
        matchedBy.push("channel");
      }
      const openingMessage = isOpeningMessage ? undefined : threadMessages(state, thread.id)[0];
      const parentMessage = message.parentMessageId
        ? state.messages.get(message.parentMessageId)
        : undefined;
      return {
        message,
        thread,
        reactions: activeMessageReactions(state, message.id),
        matchedBy,
        ...(parentMessage ? { parentMessage } : {}),
        ...(openingMessage ? { openingMessage } : {}),
        ...(channel
          ? {
              channel: {
                id: channel.channelId,
                workspaceId: channel.workspaceId,
                name: channel.name,
                slug: channel.slug,
                kind: channel.kind,
                type: channel.type,
                purpose: channel.purpose,
                ...(channel.folderPath !== undefined ? { folderPath: channel.folderPath } : {}),
                createdAtMs: channel.createdAtMs,
                updatedAtMs: channel.updatedAtMs,
              },
            }
          : {}),
      };
    });
    const limit = optionalSafeInteger(params, "limit", 1) ?? 20;
    if (limit > 100) throw new Error("invalid-follow-target");
    const cursorParams: ChatsJsonObject = {
      pageLimit: limit,
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    };
    const result = page(candidates, cursorParams, `${workspace}\0feed\0${owner}`);
    const head = candidates[0];
    return jsonResult({
      items: result.values,
      nextCursor: result.nextCursor,
      headCursor: head ? encodeFeedCursor(head.message) : null,
      readState: state.feedReads.get(owner) ?? null,
    });
  }

  private bookmarkSave(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const ownerUserId = requiredString(params, "ownerUserId", "invalid-follow-target");
    const targetKind = requiredString(params, "targetKind");
    if (targetKind !== "message" && targetKind !== "thread") {
      throw new Error("invalid-bookmark-target");
    }
    const targetId = requiredString(params, "targetId", "invalid-bookmark-target");
    const mode = requiredString(params, "mode");
    if (mode !== "live" && mode !== "snapshot") {
      throw new Error("invalid-bookmark-target");
    }
    const destinationPath = normalizeTrackedPath(
      requiredString(params, "destinationPath", "invalid-path"),
    );
    const thread =
      targetKind === "thread"
        ? this.requireThread(state, targetId)
        : this.requireThread(state, state.messages.get(targetId)?.threadId ?? "");
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    const existing = [...state.bookmarks.values()].find(
      (bookmark) =>
        bookmark.ownerUserId === ownerUserId &&
        bookmark.targetKind === targetKind &&
        bookmark.targetId === targetId,
    );
    if (existing) {
      const resetsProjection =
        existing.destinationPath !== destinationPath || existing.state === "archived";
      existing.threadId = thread.id;
      if (targetKind === "message") existing.messageId = targetId;
      else delete existing.messageId;
      existing.mode = mode;
      existing.destinationPath = destinationPath;
      existing.state = "active";
      existing.generation += 1;
      existing.projectionState = "pending";
      delete existing.failureReason;
      if (resetsProjection) delete existing.projectionObjectId;
      existing.updatedAtMs = atMs;
      return jsonResult(existing);
    }
    const bookmark: ChatBookmark = {
      bookmarkId: bookmarkId(ownerUserId, targetKind, targetId),
      workspaceId: workspace,
      ownerUserId,
      targetKind,
      targetId,
      threadId: thread.id,
      ...(targetKind === "message" ? { messageId: targetId } : {}),
      mode,
      destinationPath,
      state: "active",
      generation: 1,
      projectedGeneration: 0,
      projectionState: "pending",
      createdAtMs: atMs,
      updatedAtMs: atMs,
    };
    state.bookmarks.set(bookmarkKey(ownerUserId, bookmark.bookmarkId), bookmark);
    return jsonResult(bookmark);
  }

  private bookmarksList(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const ownerUserId = requiredString(params, "ownerUserId", "invalid-follow-target");
    const wantedState = optionalString(params, "state");
    if (wantedState !== undefined && wantedState !== "active" && wantedState !== "archived") {
      throw new Error("invalid-bookmark-target");
    }
    const bookmarks = [...state.bookmarks.values()]
      .filter(
        (bookmark) =>
          bookmark.ownerUserId === ownerUserId &&
          (wantedState === undefined || bookmark.state === wantedState),
      )
      .sort(
        (left, right) =>
          left.createdAtMs - right.createdAtMs || compareText(left.bookmarkId, right.bookmarkId),
      );
    const result = page(bookmarks, params, `bookmarks\0${ownerUserId}\0${wantedState ?? ""}`);
    return jsonResult({
      bookmarks: result.values,
      nextCursor: result.nextCursor,
    });
  }

  private bookmarkFind(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const owner = requiredString(params, "ownerUserId", "invalid-follow-target");
    const id = requiredString(params, "bookmarkId", "invalid-bookmark-target");
    return jsonResult(state.bookmarks.get(bookmarkKey(owner, id)) ?? null);
  }

  private bookmarkListPending(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const owner = requiredString(params, "ownerUserId", "invalid-follow-target");
    const logicalLimit = optionalSafeInteger(params, "limit", 1) ?? 50;
    if (logicalLimit > 200) throw new Error("invalid-parameters");
    const rows = [...state.bookmarks.values()]
      .filter(
        (bookmark) =>
          bookmark.ownerUserId === owner &&
          bookmark.state === "active" &&
          bookmark.projectionState === "pending",
      )
      .sort(
        (left, right) =>
          left.updatedAtMs - right.updatedAtMs || compareText(left.bookmarkId, right.bookmarkId),
      )
      .slice(0, logicalLimit);
    const result = page(rows, params, `${workspace}\0pendingBookmarks\0${owner}\0${logicalLimit}`);
    return jsonResult({ bookmarks: result.values, nextCursor: result.nextCursor });
  }

  private bookmarkMarkReady(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const bookmark = this.requireBookmark(state, params);
    const generation = requiredSafeInteger(params, "generation", "invalid-bookmark-target");
    const applied = bookmark.generation === generation && bookmark.projectionState === "pending";
    const projectionObjectId = optionalString(params, "projectionObjectId");
    const projectionPath = optionalString(params, "projectionPath");
    if ((projectionObjectId === undefined) !== (projectionPath === undefined)) {
      throw new Error("invalid-bookmark-target");
    }
    const projectionIdentity =
      projectionObjectId === undefined || projectionPath === undefined
        ? undefined
        : {
            objectId: normalizeTrimmed(projectionObjectId, "invalid-bookmark-target"),
            path: validateProjectionPath(projectionPath),
          };
    if (
      projectionIdentity !== undefined &&
      (projectionIdentity.objectId.length > 256 ||
        /[\u0000-\u001f\u007f]/u.test(projectionIdentity.objectId))
    ) {
      throw new Error("invalid-bookmark-target");
    }
    if (applied) {
      if (
        projectionIdentity !== undefined &&
        (projectionIdentity.path !== bookmark.destinationPath ||
          (bookmark.projectionObjectId !== undefined &&
            bookmark.projectionObjectId !== projectionIdentity.objectId))
      ) {
        throw new Error("invalid-bookmark-target");
      }
      bookmark.projectionState = "ready";
      bookmark.projectedGeneration = generation;
      bookmark.lastProjectedAtMs = optionalSafeInteger(params, "projectedAtMs") ?? this.tick();
      if (projectionIdentity !== undefined) {
        bookmark.projectionObjectId = projectionIdentity.objectId;
      }
      delete bookmark.failureReason;
      bookmark.updatedAtMs = bookmark.lastProjectedAtMs;
    }
    return jsonResult({ bookmark, applied });
  }

  private requireBookmark(state: WorkspaceState, params: ChatsJsonObject): ChatBookmark {
    const owner = requiredString(params, "ownerUserId", "invalid-follow-target");
    const id = requiredString(params, "bookmarkId", "invalid-bookmark-target");
    const bookmark = state.bookmarks.get(bookmarkKey(owner, id));
    if (!bookmark) throw new Error("invalid-bookmark-target");
    return bookmark;
  }

  private bookmarkArchive(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const bookmark = this.requireBookmark(state, params);
    if (bookmark.state === "active") {
      bookmark.state = "archived";
      bookmark.generation += 1;
      bookmark.projectionState = "pending";
      bookmark.updatedAtMs = this.tick();
    }
    return jsonResult(bookmark);
  }

  private bookmarkMarkPending(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const bookmark = this.requireBookmark(state, params);
    bookmark.generation += 1;
    bookmark.projectionState = "pending";
    delete bookmark.failureReason;
    bookmark.updatedAtMs = this.tick();
    return jsonResult(bookmark);
  }

  private bookmarkRetryFailed(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const bookmark = this.requireBookmark(state, params);
    const generation = requiredSafeInteger(params, "generation", "invalid-bookmark-target");
    const applied = bookmark.generation === generation && bookmark.projectionState === "failed";
    if (applied) {
      bookmark.projectionState = "pending";
      delete bookmark.failureReason;
      bookmark.updatedAtMs = this.tick();
    }
    return jsonResult({ bookmark, applied });
  }

  private bookmarkTransition(
    state: WorkspaceState,
    params: ChatsJsonObject,
    projectionState: "failed" | "stale",
  ): JsonValue {
    const bookmark = this.requireBookmark(state, params);
    const generation = requiredSafeInteger(params, "generation", "invalid-bookmark-target");
    const applied = bookmark.generation === generation && bookmark.projectionState === "pending";
    if (applied) {
      bookmark.projectionState = projectionState;
      const reason = optionalString(params, "failureReason")?.trim();
      if (reason) bookmark.failureReason = reason;
      else delete bookmark.failureReason;
      bookmark.updatedAtMs = this.tick();
    }
    return jsonResult({ bookmark, applied });
  }

  private dispatchEnqueue(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const triggerMessageId = requiredString(params, "triggerMessageId");
    const agentId = requiredString(params, "agentId", "invalid-input");
    if (!AGENT_ID_PATTERN.test(agentId)) throw new Error("invalid-input");
    const threadId = requiredString(params, "threadId");
    this.requireThread(state, threadId);
    const key = dispatchKey(triggerMessageId, agentId);
    if (state.dispatches.has(key)) {
      return jsonResult({ enqueued: false });
    }
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    state.dispatches.set(key, {
      workspaceId: workspace,
      triggerMessageId,
      agentId,
      threadId,
      state: "pending",
      attemptCount: 0,
      createdAtMs: atMs,
      updatedAtMs: atMs,
    });
    return jsonResult({ enqueued: true });
  }

  private claimNextPending(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const agentId = requiredString(params, "agentId", "invalid-input");
    if (!AGENT_ID_PATTERN.test(agentId)) throw new Error("invalid-input");
    const runId = normalizeNonempty(requiredString(params, "runId"), "invalid-input");
    const existingRun = state.runs.get(runId);
    if (existingRun) {
      const existingDispatch = [...state.dispatches.values()].find(
        (row) => row.state === "running" && row.runId === runId,
      );
      if (existingRun.endedAtMs === undefined && existingDispatch) {
        return jsonResult({
          dispatch: existingDispatch,
          run: existingRun,
          chainDepth: this.runChainDepth(state, runId),
        });
      }
      throw new Error("invalid-input");
    }
    if (
      [...this.workspaces.entries()].some(
        ([workspaceId, candidate]) => workspaceId !== workspace && candidate.runs.has(runId),
      )
    ) {
      throw new Error("invalid-input");
    }
    if ([...state.dispatches.values()].some((row) => row.state === "running")) return null;
    const dispatch = [...state.dispatches.values()]
      .filter(
        (row) =>
          row.agentId === agentId &&
          row.state === "pending" &&
          !(state.pauses.get(row.threadId)?.paused ?? false),
      )
      .sort(compareDispatches)[0];
    if (!dispatch) return null;
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    dispatch.state = "running";
    dispatch.runId = runId;
    dispatch.attemptCount += 1;
    dispatch.updatedAtMs = atMs;
    // Fold only triggers from the same place: the main stream, or one message's thread.
    const place = (messageId: string) => state.messages.get(messageId)?.parentMessageId ?? null;
    const canFold = (a: string, b: string) =>
      (!state.chainDepths.has(a) && !state.chainDepths.has(b)) ||
      (a.startsWith("message-owner-wake-") && b.startsWith("message-owner-wake-"));
    for (const other of state.dispatches.values()) {
      if (
        other.threadId === dispatch.threadId &&
        other.agentId === dispatch.agentId &&
        other.state === "pending" &&
        canFold(other.triggerMessageId, dispatch.triggerMessageId) &&
        place(other.triggerMessageId) === place(dispatch.triggerMessageId)
      ) {
        other.state = "done";
        other.runId = runId;
        other.attemptCount += 1;
        other.updatedAtMs = atMs;
      }
    }
    const run: ChatRun = {
      workspaceId: workspace,
      runId,
      agentId: dispatch.agentId,
      threadId: dispatch.threadId,
      triggerMessageId: dispatch.triggerMessageId,
      command: optionalString(params, "command") ?? "",
      startedAtMs: atMs,
      failureHandled: false,
    };
    const logPath = optionalString(params, "logPath");
    if (logPath !== undefined) run.logPath = logPath;
    state.runs.set(runId, run);
    return jsonResult({ dispatch, run, chainDepth: this.runChainDepth(state, runId) });
  }

  // The engine's rule: one more than the deepest automation message among
  // the run's triggers, or 0 when only people's messages started it.
  private runChainDepth(state: WorkspaceState, runId: string): number {
    let deepest = 0;
    for (const dispatch of state.dispatches.values()) {
      if (dispatch.runId !== runId) continue;
      const depth = state.chainDepths.get(dispatch.triggerMessageId);
      if (depth !== undefined) deepest = Math.max(deepest, depth + 1);
    }
    return deepest;
  }

  private dispatchListPending(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const rows = [...state.dispatches.values()]
      .filter((dispatch) => dispatch.state === "pending")
      .sort(compareDispatches);
    const result = page(rows, params, `${workspace}\0dispatchPending`);
    return jsonResult({ dispatches: result.values, nextCursor: result.nextCursor });
  }

  private dispatchOpenRuns(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const claims: ChatDispatchClaim[] = [];
    const unended = [...state.runs.values()].filter((run) => run.endedAtMs === undefined);
    for (const dispatch of state.dispatches.values()) {
      if (dispatch.state !== "running") continue;
      const runs = unended.filter(
        (run) =>
          run.runId === dispatch.runId &&
          run.triggerMessageId === dispatch.triggerMessageId &&
          run.agentId === dispatch.agentId,
      );
      if (runs.length !== 1) throw new Error("state-corrupt");
      claims.push({
        dispatch,
        run: runs[0]!,
        chainDepth: this.runChainDepth(state, runs[0]!.runId),
      });
    }
    if (unended.some((run) => !claims.some((claim) => claim.run.runId === run.runId))) {
      throw new Error("state-corrupt");
    }
    claims.sort(
      (left, right) =>
        left.dispatch.updatedAtMs - right.dispatch.updatedAtMs ||
        compareText(left.dispatch.triggerMessageId, right.dispatch.triggerMessageId),
    );
    const result = page(claims, params, `${workspace}\0openRuns`);
    return jsonResult({ claims: result.values, nextCursor: result.nextCursor });
  }

  private listRunMessages(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const runId = requiredString(params, "runId");
    const rows = [...state.runLinks.entries()]
      .filter(([, linkedRunId]) => linkedRunId === runId)
      .map(([messageId]) => messageId)
      .sort(compareText);
    const result = page(rows, params, `${workspace}\0runMessages\0${runId}`);
    return jsonResult({ messageIds: result.values, nextCursor: result.nextCursor });
  }

  private runIdForMessage(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    return jsonResult(state.runLinks.get(requiredString(params, "messageId")) ?? null);
  }

  private runRecordsForThread(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = requiredString(params, "threadId");
    const limit = optionalSafeInteger(params, "limit", 1);
    let selectedRuns = [...state.runs.values()]
      .filter((run) => run.threadId === threadId)
      .sort(
        (left, right) =>
          right.startedAtMs - left.startedAtMs || compareText(right.runId, left.runId),
      );
    if (limit !== undefined) selectedRuns = selectedRuns.slice(0, limit);
    const selectedIds = new Set(selectedRuns.map((run) => run.runId));
    const rows = [...state.runLinks.entries()]
      .filter(([, runId]) => selectedIds.has(runId))
      .map(([messageId, runId]) => ({ messageId, run: state.runs.get(runId)! }))
      .sort(
        (left, right) =>
          right.run.startedAtMs - left.run.startedAtMs ||
          compareText(right.run.runId, left.run.runId) ||
          compareText(left.messageId, right.messageId),
      );
    const result = page(rows, params, `${workspace}\0threadRuns\0${threadId}\0${limit ?? ""}`);
    const runs: Record<string, ChatRun> = {};
    for (const row of result.values) runs[row.messageId] = row.run;
    return jsonResult({ runs, nextCursor: result.nextCursor });
  }

  private getRunRecord(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    return jsonResult(state.runs.get(requiredString(params, "runId")) ?? null);
  }

  private recentCount(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const threadId = requiredString(params, "threadId");
    const sinceMs = params.sinceMs;
    if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) throw new Error("invalid-input");
    const exempt = (run: ChatRun): boolean => {
      if (run.failureReason === "cannot-verify-automation-wake") return true;
      const trigger = state.messages.get(run.triggerMessageId);
      const thread = trigger && state.threads.get(trigger.threadId);
      return (
        trigger?.author.kind === "human" &&
        thread?.lane === "chat" &&
        !!thread.channelId &&
        state.channels.get(thread.channelId)?.kind === "agent"
      );
    };
    return jsonResult(
      [...state.runs.values()].filter(
        (run) => run.threadId === threadId && run.startedAtMs >= sinceMs && !exempt(run),
      ).length,
    );
  }

  private failPending(state: WorkspaceState, params: ChatsJsonObject): JsonValue {
    const threadId = requiredString(params, "threadId");
    const agentId = requiredString(params, "agentId", "invalid-input");
    const reason = normalizeNonempty(requiredString(params, "reason"), "invalid-input");
    let changed = 0;
    for (const dispatch of state.dispatches.values()) {
      if (
        dispatch.threadId === threadId &&
        dispatch.agentId === agentId &&
        dispatch.state === "pending"
      ) {
        dispatch.state = "failed";
        dispatch.failureReason = reason;
        dispatch.updatedAtMs = this.tick();
        changed += 1;
      }
    }
    return jsonResult(changed);
  }

  private coverDelivered(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const runId = requiredString(params, "runId");
    const messageIds = params.messageIds;
    if (
      !Array.isArray(messageIds) ||
      messageIds.length > 100 ||
      !messageIds.every((id) => typeof id === "string")
    ) {
      throw new Error("invalid-parameters");
    }
    const run = state.runs.get(runId);
    if (!run || run.workspaceId !== workspace) throw new Error("run-not-found");
    if (run.endedAtMs !== undefined) return jsonResult(0);
    let covered = 0;
    for (const messageId of messageIds as string[]) {
      const dispatch = state.dispatches.get(dispatchKey(messageId, run.agentId));
      if (dispatch?.state !== "pending") continue;
      dispatch.state = "done";
      dispatch.runId = runId;
      dispatch.attemptCount += 1;
      dispatch.updatedAtMs = this.tick();
      covered += 1;
    }
    return jsonResult(covered);
  }

  private dispatchComplete(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const runId = requiredString(params, "runId");
    const run = state.runs.get(runId);
    if (!run || run.workspaceId !== workspace) throw new Error("run-not-found");
    const dispatch = state.dispatches.get(dispatchKey(run.triggerMessageId, run.agentId));
    if (!dispatch || dispatch.runId !== runId || dispatch.state !== "running") {
      throw new Error("run-state-mismatch");
    }
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    const exitCode = requiredInteger(params, "exitCode");
    run.endedAtMs = atMs;
    run.exitCode = exitCode;
    dispatch.state = "done";
    dispatch.updatedAtMs = atMs;
    return jsonResult({ completed: true });
  }

  private dispatchFail(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const runId = requiredString(params, "runId");
    const run = state.runs.get(runId);
    if (!run || run.workspaceId !== workspace) throw new Error("run-not-found");
    const dispatch = state.dispatches.get(dispatchKey(run.triggerMessageId, run.agentId));
    if (!dispatch || dispatch.runId !== runId || dispatch.state !== "running") {
      throw new Error("run-state-mismatch");
    }
    const reason = normalizeNonempty(requiredString(params, "reason"), "invalid-input");
    const atMs = this.tick(optionalSafeInteger(params, "nowMs"));
    run.endedAtMs = atMs;
    run.failureReason = reason;
    const exitCode = optionalInteger(params, "exitCode");
    if (exitCode !== undefined) run.exitCode = exitCode;
    dispatch.state = "failed";
    dispatch.failureReason = reason;
    dispatch.updatedAtMs = atMs;
    return jsonResult({ failed: true });
  }

  private recordRunMessage(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const messageId = requiredString(params, "messageId");
    const runId = requiredString(params, "runId");
    const run = state.runs.get(runId);
    if (!run || run.workspaceId !== workspace) throw new Error("run-not-found");
    const prior = state.runLinks.get(messageId);
    if (prior === runId) return jsonResult(false);
    if (prior !== undefined) throw new Error("state-corrupt");
    state.runLinks.set(messageId, runId);
    return jsonResult(true);
  }

  private setThreadPaused(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const paused = requiredBoolean(params, "paused");
    const reason = optionalString(params, "reason")?.trim();
    const pause: ChatThreadPause = {
      workspaceId: workspace,
      threadId: requiredString(params, "threadId"),
      paused,
      updatedAtMs: this.tick(),
    };
    if (paused && reason) pause.reason = reason;
    state.pauses.set(pause.threadId, pause);
    return jsonResult(pause);
  }

  private markFailureHandled(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const run = state.runs.get(requiredString(params, "runId"));
    if (!run || run.workspaceId !== workspace) throw new Error("run-not-found");
    run.failureHandled = true;
    return jsonResult(run);
  }

  private requeueFailed(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const triggerMessageId = requiredString(params, "triggerMessageId");
    const runId = requiredString(params, "runId");
    const run = state.runs.get(runId);
    if (
      !run ||
      run.triggerMessageId !== triggerMessageId ||
      !this.stoppedDispatch(state, workspace, run)
    )
      return jsonResult(false);
    return jsonResult(this.requeueRunRequests(state, runId, 2, this.tick()));
  }

  // The engine's rule: an interrupted run's covered triggers go back to the
  // queue unless they have used their attempts, whether or not its first
  // trigger goes back.
  private requeueRunRequests(
    state: WorkspaceState,
    runId: string,
    maxAttempts: number,
    atMs: number,
  ): boolean {
    let changed = false;
    for (const covered of state.dispatches.values()) {
      if (
        covered.runId !== runId ||
        (covered.state !== "done" && covered.state !== "failed") ||
        covered.attemptCount >= maxAttempts
      )
        continue;
      covered.state = "pending";
      delete covered.runId;
      delete covered.failureReason;
      covered.updatedAtMs = atMs;
      changed = true;
    }
    return changed;
  }

  private stoppedDispatch(
    state: WorkspaceState,
    workspace: string,
    run: ChatRun,
  ): ChatDispatch | undefined {
    const dispatch = state.dispatches.get(dispatchKey(run.triggerMessageId, run.agentId));
    if (
      run.workspaceId !== workspace ||
      run.endedAtMs === undefined ||
      dispatch?.runId !== run.runId
    )
      return undefined;
    if (dispatch.state === "failed") return dispatch;
    return dispatch.state === "done" &&
      ((run.exitCode !== undefined && run.exitCode !== 0) || run.failureHandled) &&
      ![...state.runLinks.values()].includes(run.runId)
      ? dispatch
      : undefined;
  }

  private failedRunRecoveries(
    state: WorkspaceState,
    workspace: string,
    params: ChatsJsonObject,
  ): JsonValue {
    const threadId = optionalString(params, "threadId");
    const rows = [...state.runs.values()]
      .flatMap((run) => {
        if (threadId !== undefined && run.threadId !== threadId) return [];
        const dispatch = this.stoppedDispatch(state, workspace, run);
        if (!dispatch) return [];
        const covered =
          dispatch.attemptCount >= 2
            ? [...state.dispatches.values()]
                .filter(
                  (request) =>
                    request.runId === run.runId &&
                    request.state === "done" &&
                    request.attemptCount < 2,
                )
                .sort(compareDispatches)[0]
            : undefined;
        return [
          {
            run,
            attemptCount: dispatch.attemptCount,
            ...(covered ? { retryCoveredMessageId: covered.triggerMessageId } : {}),
          },
        ];
      })
      .sort(
        ({ run: left }, { run: right }) =>
          left.startedAtMs - right.startedAtMs || compareText(left.runId, right.runId),
      );
    const result = page(rows, params, `${workspace}\0failedRunRecoveries\0${threadId ?? ""}`);
    return jsonResult({ recoveries: result.values, nextCursor: result.nextCursor });
  }

  private readSequence(messages: ChatMessage[], read: ChatAgentReadState): number {
    return messages.filter(
      (message) =>
        message.createdAtMs < read.lastReadCreatedAtMs ||
        (message.createdAtMs === read.lastReadCreatedAtMs &&
          compareText(message.id, read.lastReadMessageId) <= 0),
    ).length;
  }

  private requireThread(state: WorkspaceState, threadId: string): ChatThread {
    const thread = state.threads.get(threadId);
    if (!thread) throw new Error("thread-not-found");
    return thread;
  }

  private tick(candidate?: number): number {
    if (candidate !== undefined) {
      if (!Number.isSafeInteger(candidate) || candidate < 0) throw new Error("invalid-input");
      this.clock = Math.max(this.clock, candidate + 1);
      return candidate;
    }
    return this.clock++;
  }

  private workspace(id: string): WorkspaceState {
    let state = this.workspaces.get(id);
    if (!state) {
      state = {
        channels: new Map(),
        threads: new Map(),
        messages: new Map(),
        threadMessages: new Map(),
        attachments: new Map(),
        decisions: new Map(),
        reactions: new Map(),
        contentRevisions: new Map(),
        mentions: [],
        agentReads: new Map(),
        humanReads: new Map(),
        humanReadStates: new Map(),
        followRecords: new Map(),
        feedReads: new Map(),
        bookmarks: new Map(),
        dispatches: new Map(),
        runs: new Map(),
        runLinks: new Map(),
        pauses: new Map(),
        chainDepths: new Map(),
        untitled: new Set(),
      };
      this.workspaces.set(id, state);
    }
    return state;
  }

  private bumpThreadRevision(state: WorkspaceState, threadId: string): void {
    state.contentRevisions.set(threadId, (state.contentRevisions.get(threadId) ?? 0) + 1);
  }
}
