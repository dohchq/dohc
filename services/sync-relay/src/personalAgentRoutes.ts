import { matchesSource, projectLayouts, readSharedLayout, type BlobSource } from "./sharedLayout";
import { jsonResponse, type TokenBucketLimiter } from "@dohc/service-http";
import { agentChannelWireId } from "@dohc/security-contract/chat-wire-ids";
import { MESSAGE_DELETE_ID_MAX_CHARS } from "@dohc/security-contract/message-delete";
import { chatMentionTokens } from "@dohc/workspace-contracts/chat-mentions";
import { engineTrim } from "@dohc/workspace-operations/chat-writes";
import {
  AGENT_CHAT_MAX_WAIT_MS,
  AGENT_CHAT_WAIT_MAX_RESPONSE_BYTES,
  agentHandle,
  agentMention,
  mentions,
  MAX_AGENT_CHAT_WAITS_PER_CONNECTION,
  MAX_AGENT_CHAT_WAITS_PER_LINK,
} from "./agentChatRoutes";
import {
  DiscussionActivityCapacityError,
  takeWaitSlot,
  releaseWaitSlot,
  ownerLogWaitGroup,
  type DiscussionActivityHub,
} from "./discussionActivity";
import {
  accountDisplayName,
  type LookupUserDisplayName,
  type RefreshMentionAccountNames,
} from "./accountDisplayName";
import { shownName } from "@dohc/workspace-contracts/names";
import { badRequest, notFound, relayError, type RelayError } from "./errors";
import type { LinkAuthorityResolver, PersonalAuthority } from "./linkAuthority";
import { linkChatMessage, LINK_CHAT_MAX_POST_BYTES, type LinkChatMessage } from "./linkChatRoutes";
import { guardedStreamResponse } from "./linkResponseStreams";
import { messageFromOp, type NamedChatMessage } from "./namedRecipientChat";
import { personalCredential, readPersonalBody, type PersonalAgents } from "./personalAgents";
import { parseString, parseWorkspaceId } from "./requestInputs";
import { MAX_SHARE_PATH_CHARS } from "@dohc/security-contract/share-selector";
import { MAIN_VERSION_ID, pathLevel, withheldLinkText } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import { CHAT_HISTORY_SCAN_BYTES, CHAT_HISTORY_SCAN_WINDOW } from "./storage/log";
import { PAGE_ATTACHMENTS, QUESTION_DECISIONS } from "./storage/openQuestions";
import {
  commentFileOf,
  currentFileAt,
  personalChannelLevel,
  personalFileLevel,
  type AppendPersonalChatPostResult,
  type CommentFile,
  type PersonalChatTarget,
  type PersonalCredential,
  type PersonalScope,
} from "./storage/personalAgentChat";
import { PERSONAL_AGENT_REACH_LIMIT, type PersonalReach } from "./storage/personalAgents";
import type { SyncRelayLogRow } from "./storage/types";
import { MAX_BLOB_BYTES } from "./wireLimits";
import { workspaceFileReach, workspaceGroupReachable } from "./workspaceReach";

// share-web calls these over the relay exchange key for a personal agent's
// tool calls. Every request authenticates the access token at the account's
// fence, then resolves the named workspace: in the agent's reach, owned by the
// account or joined by it as an active member, and not deleted. Each read and
// post then asks that reach for the file, Group, or channel it names, so the
// agent never reaches more than its person does. Ids resolve only inside that
// workspace. No field in a request can name the author.

export type PersonalAgentToolRoute = {
  route: "personal-agent-tools";
  action:
    | "workspaces"
    | "groups"
    | "post"
    | "delete"
    | "wait"
    | "chat"
    | "discussion"
    | "files"
    | "blob"
    | "file"
    | "collection-writes";
};

/** The most messages one wait answers with. */
export const PERSONAL_WAIT_MAX_MESSAGES = 100;
// The link wait's cap, with the account in place of the link. Reach holds only
// workspaces the account owns or joined, so no workspace holds more of its waits than this.
export const MAX_PERSONAL_WAITS_PER_ACCOUNT = MAX_AGENT_CHAT_WAITS_PER_LINK;
const CHAT_READ_DEFAULT_LIMIT = 50;
const CHAT_READ_MAX_LIMIT = 100;
const CHAT_ID_CHARS = 256;
const SHA256 = /^[0-9a-f]{64}$/u;

/**
 * A message for the agent, with the workspace and the place it is in: a
 * channel, or for a Comment, no channel and the file's path, which for a
 * deleted file is the path it last had. Exactly one of them is null.
 */
export type PersonalWaitMessage = LinkChatMessage & {
  workspaceId: string;
  channelWireId: string | null;
  filePath: string | null;
};

/** Where the next wait starts: a place in each workspace, and the workspace whose turn is first. */
export interface PersonalWaitCursor {
  v: 1;
  agentId: string;
  seqs: Record<string, number>;
  turn: string | null;
}

function fields(
  input: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): void {
  const allowed = new Set([...required, ...optional]);
  if (
    Object.keys(input).some((key) => !allowed.has(key)) ||
    required.some((key) => !(key in input))
  )
    throw badRequest("invalid request");
}

function boundedInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw badRequest(`${name} is invalid`);
  return value;
}

function waitCursor(value: unknown, agentId: string): PersonalWaitCursor | null {
  if (value === undefined) return null;
  const record = value as Record<string, unknown> | null;
  const seqs = record?.seqs as Record<string, unknown> | null | undefined;
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    Object.keys(record).sort().join() !== "agentId,seqs,turn,v" ||
    record.v !== 1 ||
    record.agentId !== agentId ||
    (record.turn !== null && typeof record.turn !== "string") ||
    !seqs ||
    typeof seqs !== "object" ||
    Array.isArray(seqs) ||
    Object.keys(seqs).length > PERSONAL_AGENT_REACH_LIMIT ||
    Object.values(seqs).some(
      (seq) => typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0,
    )
  ) {
    throw badRequest("cursor is invalid");
  }
  return {
    v: 1,
    agentId,
    seqs: seqs as Record<string, number>,
    turn: record.turn as string | null,
  };
}

function postRefusal(
  reason: Extract<AppendPersonalChatPostResult, { ok: false }>["reason"],
): RelayError {
  switch (reason) {
    case "not-authorized":
    case "not-found":
      return notFound();
    case "out-of-reach":
      return relayError("personal_agent_out_of_reach");
    case "read-only":
      return relayError("personal_agent_view_only");
    case "room-shared":
      return relayError("personal_agent_room_shared");
    case "idempotency-conflict":
      return relayError("conflict", "idempotency key was already used for a different message");
    case "workspace-quota":
      return relayError("quota_exceeded");
    case "invalid-input":
      return badRequest("chat message is invalid");
  }
}

function chatMessage(
  row: Pick<SyncRelayLogRow, "payloadJson" | "relaySeq" | "opKind" | "originId">,
): { message: NamedChatMessage; payload: Record<string, unknown> } | null {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payloadJson);
  } catch {
    return null;
  }
  const message = messageFromOp(
    { relaySeq: row.relaySeq, opKind: row.opKind, payload },
    row.originId,
  );
  return message ? { message, payload: payload as Record<string, unknown> } : null;
}

function replyId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CHAT_ID_CHARS &&
    value.trim() === value &&
    value.isWellFormed() &&
    !/\p{Cc}/u.test(value)
  );
}

// The message with its bytes in the answer, when they fit in `room`. The
// first message of an answer always goes in, without its body if need be.
function fitted<Message extends LinkChatMessage>(
  message: Message,
  room: number,
  first: boolean,
): { message: Message; bytes: number } | null {
  const bytes = Buffer.byteLength(JSON.stringify(message)) + 1;
  if (bytes <= room) return { message, bytes };
  if (!first) return null;
  const trimmed = { ...message, body: null, bodyTooLarge: true };
  return { message: trimmed, bytes: Buffer.byteLength(JSON.stringify(trimmed)) + 1 };
}

export function createPersonalAgentToolRoutes(input: {
  storage: SyncRelayStorage;
  linkAuthority: Pick<LinkAuthorityResolver, "personal" | "freshPersonal">;
  personalAgents: Pick<PersonalAgents, "register">;
  nowMs: () => number;
  activity: Pick<DiscussionActivityHub, "wait">;
  /** Admits requests per connection. */
  limiter: TokenBucketLimiter;
  /** Admits a blob's bytes in flight per connection; returns their release. */
  admitBlobBytes: (key: string, byteLength: number) => (() => void) | null;
  maxFiles: number;
  maxResponseBytes?: number;
  /** Names the person on each of their agent's posts. */
  lookupUserDisplayName?: LookupUserDisplayName;
  refreshMentionAccountNames?: RefreshMentionAccountNames;
  /** A Collection write at Edit, which reads its own body. */
  collectionWrites: (
    request: Request,
    authority: PersonalAuthority,
    fresh: () => Promise<PersonalCredential>,
  ) => Promise<Response>;
}) {
  const { storage, linkAuthority, nowMs, activity } = input;
  const maxResponseBytes = input.maxResponseBytes ?? AGENT_CHAT_WAIT_MAX_RESPONSE_BYTES;
  const waitsByConnection = new Map<string, number>();
  const waitsByAccount = new Map<string, number>();

  // The workspace is in reach and its account owns or joined it. One the
  // reach names that the account no longer reaches, such as one whose
  // membership ended, is not found; any other is out of reach.
  const reachIn = (authority: PersonalAuthority, workspaceId: string): PersonalReach => {
    const read = storage.readPersonalReach(personalCredential(authority), workspaceId, nowMs());
    if (read.ok) return read.reach;
    throw read.refusal === "not-found" ? notFound() : relayError("personal_agent_out_of_reach");
  };

  // A Comment's file, while the reach reads it.
  const reachedFile = (reach: PersonalReach, file: CommentFile | null): CommentFile => {
    if (!file || personalFileLevel(reach, file) === null) throw notFound();
    return file;
  };

  const scopeOf = (authority: PersonalAuthority): PersonalScope => {
    const scope = storage.readPersonalScope(personalCredential(authority), nowMs());
    if (!scope) throw notFound();
    return scope;
  };

  // The agent's current name and handle, and the workspaces it reaches, owned
  // first, each with its name, the agent's level where no rule narrows it, the
  // person's role, and in an owned workspace its DM. Sign-in and widening
  // reach append the DM, so it is there before any computer runs. A joined
  // workspace has none.
  function workspaces(authority: PersonalAuthority, body: Record<string, unknown>): Response {
    fields(body, [], []);
    const reached = storage.readPersonalWorkspaces(personalCredential(authority), nowMs());
    if (!reached) throw notFound();
    const { agentId, name } = reached;
    const dmChannelWireId = agentChannelWireId(agentId);
    return jsonResponse({
      ok: true,
      agent: { agentId, name, handle: agentHandle(name) },
      workspaces: reached.workspaces.map((workspace) => ({
        ...workspace,
        dmChannelWireId: workspace.role === "owner" ? dmChannelWireId : null,
      })),
    });
  }

  // The workspace's Groups the agent reaches, from the relay's log, as a
  // member's browser lists them: never General, a DM, or an agent chat.
  function groups(authority: PersonalAuthority, body: Record<string, unknown>): Response {
    fields(body, ["workspaceId"], []);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    const { selector } = reachIn(authority, workspaceId);
    const kinds = {
      channelKind: (channelWireId: string) =>
        storage.findChannelCreateKind(workspaceId, channelWireId),
    };
    const files = workspaceFileReach(selector);
    return jsonResponse({
      ok: true,
      workspaceId,
      groups: storage
        .listChannelCreates(workspaceId)
        .filter((group) => workspaceGroupReachable(group.channelWireId, kinds))
        .map((group) => ({
          channelWireId: group.channelWireId,
          name: withheldLinkText(group.name, files),
          purpose: group.purpose === null ? null : withheldLinkText(group.purpose, files),
        })),
    });
  }

  // The relay writes the post from the agent's origin. The storage write reads
  // the agent's authority, reach, and ownership again inside its transaction.
  async function post(
    authority: PersonalAuthority,
    body: Record<string, unknown>,
    person: string | null,
    signal: AbortSignal,
  ): Promise<Response> {
    fields(
      body,
      ["workspaceId", "body", "idempotencyKey"],
      ["channelWireId", "threadId", "filePath"],
    );
    const workspaceId = parseWorkspaceId(body.workspaceId);
    if (["channelWireId", "threadId", "filePath"].filter((key) => key in body).length !== 1) {
      throw badRequest("name a channel, a thread, or a file");
    }
    const target: PersonalChatTarget =
      "threadId" in body
        ? { threadId: parseString(body.threadId, "threadId", CHAT_ID_CHARS) }
        : "filePath" in body
          ? { filePath: parseString(body.filePath, "filePath", MAX_SHARE_PATH_CHARS) }
          : { channelWireId: parseString(body.channelWireId, "channelWireId", CHAT_ID_CHARS) };
    if (typeof body.body !== "string" || typeof body.idempotencyKey !== "string")
      throw badRequest("chat message is invalid");
    let current = authority;
    if (input.refreshMentionAccountNames && chatMentionTokens(body.body).length > 0) {
      const read = storage.readPersonalReach(personalCredential(current), workspaceId, nowMs());
      if (read.ok) {
        await input.refreshMentionAccountNames(workspaceId, [body.body]);
        signal.throwIfAborted();
        current = await linkAuthority.freshPersonal(authority);
      }
    }
    const result = storage.appendPersonalChatPost({
      ...personalCredential(current),
      now: nowMs,
      workspaceId,
      target,
      body: body.body,
      idempotencyKey: body.idempotencyKey,
      person,
    });
    if (!result.ok) throw postRefusal(result.reason);
    const read = chatMessage(result.row)?.message;
    if (!read) throw new Error("stored personal agent post is not a chat message");
    const message: PersonalWaitMessage = {
      ...linkChatMessage(read),
      workspaceId,
      channelWireId: result.channelWireId,
      filePath: result.filePath,
    };
    return jsonResponse({ ok: true, message });
  }

  // The relay deletes only a message at the agent's own origin, in a workspace
  // its account owns or in a place its person reads. The storage write reads
  // the agent's authority and reach again.
  function deleteMessage(authority: PersonalAuthority, body: Record<string, unknown>): Response {
    fields(body, ["workspaceId", "threadId", "messageId"], []);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    const deleted = storage.deleteWorkspaceMessage({
      workspaceId,
      threadId: parseString(body.threadId, "threadId", MESSAGE_DELETE_ID_MAX_CHARS),
      messageId: parseString(body.messageId, "messageId", MESSAGE_DELETE_ID_MAX_CHARS),
      actor: { kind: "personal-agent", credential: personalCredential(authority) },
      nowMs: nowMs(),
    });
    if (!deleted.ok) throw notFound();
    const { messageId, threadId, deletedAtMs } = deleted.tombstone.payload;
    return jsonResponse({ ok: true, workspaceId, messageId, threadId, deletedAtMs });
  }

  function pageOf(body: Record<string, unknown>): {
    cursor: number | null;
    direction: "older";
    limit: number;
  } {
    return {
      cursor:
        body.before === undefined
          ? null
          : boundedInteger(body.before, "before", 0, Number.MAX_SAFE_INTEGER),
      direction: "older",
      limit:
        body.limit === undefined
          ? CHAT_READ_DEFAULT_LIMIT
          : boundedInteger(body.limit, "limit", 1, CHAT_READ_MAX_LIMIT),
    };
  }

  function roomQuestions(owner: string, reach: PersonalReach) {
    const { workspaceId } = reach;
    const files = workspaceFileReach(reach.selector);
    const budget = { remaining: QUESTION_DECISIONS, attachments: PAGE_ATTACHMENTS };
    return (message: NamedChatMessage) => {
      if (
        message.deletedAtMs !== undefined ||
        message.authorUserId !== owner ||
        !message.body?.trim() ||
        !Number.isSafeInteger(message.createdAtMs)
      )
        return;
      const { threadId, messageId, relaySeq, createdAtMs } = message;
      const decision = storage.roomDecision(
        { workspaceId, threadId, messageId, relaySeq, createdAtMs, files },
        budget,
      );
      if (budget.remaining < 0) return "full";
      if (!decision) return;
      const { decisionState, answer, chosenOption } = decision;
      const options = decision.options.map(engineTrim);
      // Redacting individual labels could make two choices indistinguishable.
      if (options.some((label) => withheldLinkText(label, files) !== label))
        return { decisionState };
      const question = {
        decisionState,
        currentFiles: decision.currentFiles,
        ...(options.length ? { options } : {}),
      };
      if (!answer) return question;
      const read = chatMessage(answer);
      if (
        !read ||
        read.message.threadId !== threadId ||
        read.message.authorKind !== "human" ||
        read.message.authorUserId !== owner ||
        read.payload.origin !== undefined ||
        !read.message.body?.trim() ||
        !Number.isSafeInteger(read.message.createdAtMs)
      )
        return { decisionState };
      return {
        ...question,
        resolvedByMessageId: read.message.messageId,
        resolvedByRelaySeq: answer.relaySeq,
        ...(chosenOption ? { chosenOption } : {}),
      };
    };
  }

  // Only for threads already bound to this private Room. A page looks up at most
  // two identities per message, with its own byte allowance and no history walk.
  function roomParents(workspaceId: string, owner: string, pageBytes: number) {
    const floor = storage.getEpochLogFloor(workspaceId);
    const budget = { bytes: CHAT_HISTORY_SCAN_BYTES };
    const sequences = new Map<string, number | null>();
    const chatThreads = new Map<string, boolean>();
    function sequence(threadId: string, messageId: string) {
      const key = threadId + "\0" + messageId;
      const cached = sequences.get(key);
      if (cached !== undefined) return cached;
      const row = storage.roomReplyEndpoint({ workspaceId, threadId, messageId, floor }, budget);
      const message = row && chatMessage(row)?.message;
      // Match the private history projection, including the owner's browser and
      // agent messages. The parent must be readable even when fetched alone.
      const seq =
        message &&
        message.threadId === threadId &&
        message.messageId === messageId &&
        message.authorUserId === owner &&
        typeof message.authorKind === "string" &&
        message.body?.trim() &&
        message.body.isWellFormed() &&
        Number.isSafeInteger(message.createdAtMs) &&
        Number.isSafeInteger(message.relaySeq) &&
        message.relaySeq < Number.MAX_SAFE_INTEGER &&
        fitted(linkChatMessage(message), pageBytes, false)
          ? message.relaySeq
          : null;
      sequences.set(key, seq);
      return seq;
    }
    return (child: NamedChatMessage, parentMessageId: unknown) => {
      const { threadId, messageId, relaySeq } = child;
      if (
        !replyId(parentMessageId) ||
        !replyId(messageId) ||
        !replyId(threadId) ||
        parentMessageId === messageId ||
        relaySeq <= floor ||
        child.deletedAtMs !== undefined
      )
        return;
      if (!chatThreads.has(threadId))
        chatThreads.set(threadId, storage.findThreadCreateLane(workspaceId, threadId) === "chat");
      if (!chatThreads.get(threadId) || sequence(threadId, messageId) !== relaySeq) return;
      // A parent may sync after its reply.
      const parentRelaySeq = sequence(threadId, parentMessageId);
      if (parentRelaySeq) return { parentMessageId, parentRelaySeq };
    };
  }

  // The messages of a page whose thread `kept` keeps, as many as fit in an
  // answer that also holds `frame`. One check per thread on the page.
  function fittedPage(
    page: ReturnType<SyncRelayStorage["fetchChatMessages"]>,
    frame: Record<string, string>,
    kept: (threadId: string) => boolean,
    ownerOnly: string[] = [],
    privateRoom?: { owner: string; reach: PersonalReach },
  ) {
    const messages: (LinkChatMessage & { ownerOnly?: true })[] = [];
    let olderCursor = page.hasMore ? page.nextCursor : null;
    let room =
      maxResponseBytes -
      Buffer.byteLength(
        JSON.stringify({
          ok: true,
          ...frame,
          messages: [],
          olderCursor: Number.MAX_SAFE_INTEGER,
        }),
      );
    const questionFor = privateRoom && roomQuestions(privateRoom.owner, privateRoom.reach);
    const parentFor =
      privateRoom && roomParents(privateRoom.reach.workspaceId, privateRoom.owner, room);
    const keeps = new Map<string, boolean>();
    for (const row of page.rows) {
      const read = chatMessage(row);
      if (!read) continue;
      const { threadId } = read.message;
      if (!keeps.has(threadId)) keeps.set(threadId, kept(threadId));
      if (!keeps.get(threadId)) continue;
      const mark = ownerOnly.includes(threadId) ? { ownerOnly: true as const } : {};
      const message = { ...linkChatMessage(read.message), ...mark };
      const decision = questionFor?.(read.message);
      // Stop at a page boundary before dropping optional context. A single oversized
      // question must still advance the cursor and keep its body whenever it fits.
      const enriched = decision === "full" ? null : { ...message, ...decision };
      let next = enriched && fitted(enriched, room, false);
      if (!next && messages.length === 0) {
        if (enriched && "currentFiles" in enriched && enriched.currentFiles)
          next = fitted({ ...enriched, currentFiles: undefined }, room, false);
        next ??= fitted(message, room, true);
      }
      if (!next) {
        olderCursor = messages[messages.length - 1]!.relaySeq;
        break;
      }
      // Only spend bytes left after fitting the existing body and decision.
      if (!next.message.bodyTooLarge && parentFor) {
        const parent = parentFor(read.message, read.payload.parentMessageId);
        if (parent) next = fitted({ ...next.message, ...parent }, room, false) ?? next;
      }
      messages.push(next.message);
      room -= next.bytes;
    }
    return { messages, olderCursor };
  }

  // A page of a channel's messages, newest first, older than `before`.
  function chat(authority: PersonalAuthority, body: Record<string, unknown>): Response {
    fields(body, ["workspaceId", "channelWireId"], ["before", "limit"]);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    const channelWireId = parseString(body.channelWireId, "channelWireId", CHAT_ID_CHARS);
    const request = pageOf(body);
    const reach = reachIn(authority, workspaceId);
    return storage.readShareTx(() => {
      const kind = storage.findChannelCreateKind(workspaceId, channelWireId);
      if (personalChannelLevel(reach, channelWireId, kind, authority.agentId) === null)
        throw notFound();
      // The agent takes no part in a Room while anyone else can read it. Others
      // post there only while it is shared, so afterwards it reads only its
      // person's messages there.
      const room = storage.roomSharing(workspaceId, channelWireId);
      if (room === "shared") throw notFound();
      const page = storage.fetchChatMessages({
        workspaceId,
        channelWireId,
        ...request,
        ...(room === "private" ? { authorUserId: authority.ownerUserId } : {}),
      });
      // A thread is the channel's only when its first create names the channel
      // and no file, as a share link reads it.
      const { messages, olderCursor } = fittedPage(
        page,
        { workspaceId, channelWireId },
        (threadId) =>
          storage.findThreadCreateChannelWireId(workspaceId, threadId) === channelWireId,
        [],
        room === "private" ? { owner: authority.ownerUserId, reach } : undefined,
      );
      return jsonResponse({ ok: true, workspaceId, channelWireId, messages, olderCursor });
    });
  }

  // A page of the Comment messages on a current file, or in one Comment
  // thread, newest first, older than `before`. A thread answers on a current
  // file or a deleted one, with the path the file has or last had.
  function discussion(authority: PersonalAuthority, body: Record<string, unknown>): Response {
    fields(body, ["workspaceId"], ["filePath", "threadId", "before", "limit"]);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    if ("filePath" in body === "threadId" in body) throw badRequest("name a file or a thread");
    if ("threadId" in body) {
      return threadDiscussion(
        authority,
        workspaceId,
        parseString(body.threadId, "threadId", CHAT_ID_CHARS),
        pageOf(body),
      );
    }
    const named = parseString(body.filePath, "filePath", MAX_SHARE_PATH_CHARS);
    const request = pageOf(body);
    const reach = reachIn(authority, workspaceId);
    const { objectId, filePath } = reachedFile(reach, currentFileAt(storage, workspaceId, named));
    const page = storage.fetchCommentMessages({
      workspaceId,
      objectId,
      path: filePath,
      ...request,
    });
    // A thread is the file's only when its first create binds this file and no other.
    const { messages, olderCursor } = fittedPage(
      page,
      { workspaceId, filePath },
      (threadId) => commentFileOf(storage, workspaceId, threadId)?.objectId === objectId,
      storage.ownerOnlyThreads(workspaceId, objectId),
    );
    return jsonResponse({ ok: true, workspaceId, filePath, messages, olderCursor });
  }

  // A thread on no file, on one the reach hides, or on one whose current or
  // last path is secret or unknown, is not found.
  function threadDiscussion(
    authority: PersonalAuthority,
    workspaceId: string,
    threadId: string,
    request: ReturnType<typeof pageOf>,
  ): Response {
    const reach = reachIn(authority, workspaceId);
    const file = reachedFile(reach, commentFileOf(storage, workspaceId, threadId));
    const { objectId, filePath } = file;
    const page = storage.fetchThreadMessages({ workspaceId, threadId, ...request });
    const { messages, olderCursor } = fittedPage(
      page,
      { workspaceId, threadId, filePath },
      () => true,
      storage.ownerOnlyThreads(workspaceId, objectId),
    );
    return jsonResponse({ ok: true, workspaceId, threadId, filePath, messages, olderCursor });
  }

  // The workspace's current files on its main version that the reach reads.
  // Folder markers reach no agent.
  function files(authority: PersonalAuthority, body: Record<string, unknown>): Response {
    fields(body, ["workspaceId"], []);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    const access = reachIn(authority, workspaceId);
    const reach = workspaceFileReach(access.selector);
    const snapshot = storage.readCurrentFileState({
      workspaceId,
      versionId: MAIN_VERSION_ID,
      selectorPaths: [],
      limit: input.maxFiles,
      visible: (path) => pathLevel(reach, path) !== null,
    });
    const layouts = projectLayouts(storage, workspaceId, true);
    const files = snapshot.files.map((file) => {
      const blobSha256 = layouts.project(file.path, file.blobSha256, MAIN_VERSION_ID);
      if (!blobSha256) throw notFound();
      return { ...file, blobSha256 };
    });
    layouts.save();
    return jsonResponse({
      ok: true,
      workspaceId,
      files,
      truncated: snapshot.tooMany,
    });
  }

  // A current file's bytes, at a path the reach reads. The download is
  // running work: a revoking commit ends it, and each chunk checks the agent's
  // authority at the account's current fence, its reach, and that the bytes
  // still belong to a current file it reads, again.
  function blob(
    authority: PersonalAuthority,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Response {
    fields(body, ["workspaceId", "sha256"], []);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    if (typeof body.sha256 !== "string" || !SHA256.test(body.sha256))
      throw badRequest("sha256 is invalid");
    const requested = body.sha256;
    const reach = reachIn(authority, workspaceId);
    const lookup = (current: PersonalReach, sha256: string, source: BlobSource) => {
      const files = workspaceFileReach(current.selector);
      return {
        workspaceId,
        versionId: MAIN_VERSION_ID,
        selectorPaths: [] as readonly string[],
        sha256,
        epochLogFloor: storage.getEpochLogFloor(workspaceId),
        visible: (path: string) =>
          pathLevel(files, path) !== null &&
          matchesSource(storage, workspaceId, MAIN_VERSION_ID, sha256, path, source),
        pastHidden: true as const,
      };
    };
    const serve = (sha256: string, source: BlobSource) => {
      const query = lookup(reach, sha256, source);
      const byteLength = storage.currentFileBlobByteLength(query);
      if (byteLength === null) return null;
      const contentKind = storage.currentFileBlobContentKind(query);
      return stream(
        authority,
        workspaceId,
        sha256,
        byteLength,
        contentKind ? { "x-dohc-content-kind": contentKind } : {},
        signal,
        (current) =>
          storage.currentFileBlobByteLength(lookup(current, sha256, source)) === byteLength,
        source === "layout" ? requested : undefined,
      );
    };
    const direct = serve(requested, "owner");
    if (direct) return direct;
    throw notFound();
  }

  function file(
    authority: PersonalAuthority,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Response {
    fields(body, ["workspaceId", "path"], []);
    const workspaceId = parseWorkspaceId(body.workspaceId);
    const path = body.path;
    if (
      typeof path !== "string" ||
      !path ||
      path.length > MAX_SHARE_PATH_CHARS ||
      /[\u0000-\u001f\u007f]/u.test(path)
    )
      throw badRequest("path is invalid");
    const reads = (reach: PersonalReach) =>
      pathLevel(workspaceFileReach(reach.selector), path) !== null;
    const holds = (sha256: string) =>
      storage.currentFileBlobByteLength({
        workspaceId,
        versionId: MAIN_VERSION_ID,
        selectorPaths: [path],
        sha256,
        epochLogFloor: storage.getEpochLogFloor(workspaceId),
        visible: (candidate) => candidate === path,
      });
    const access = reachIn(authority, workspaceId);
    if (!reads(access)) throw notFound();
    const [found] = storage.readCurrentFileState({
      workspaceId,
      versionId: MAIN_VERSION_ID,
      selectorPaths: [path],
      limit: 1,
    }).files;
    if (found?.path !== path) throw notFound();
    const layouts = projectLayouts(storage, workspaceId, true);
    const served = layouts.project(path, found.blobSha256, MAIN_VERSION_ID);
    if (!served) throw notFound();
    layouts.save();
    return stream(
      authority,
      workspaceId,
      found.blobSha256,
      holds(found.blobSha256),
      { "x-dohc-content-kind": found.contentKind },
      signal,
      (reach) => reads(reach) && holds(found.blobSha256) !== null,
      served === found.blobSha256 ? undefined : served,
    );
  }

  function stream(
    authority: PersonalAuthority,
    workspaceId: string,
    sha256: string,
    byteLength: number | null,
    headers: Record<string, string>,
    signal: AbortSignal,
    reached: (reach: PersonalReach) => boolean,
    projected?: string,
  ): Response {
    if (
      byteLength === null ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      byteLength > MAX_BLOB_BYTES
    )
      throw notFound();
    const releaseBytes = input.admitBlobBytes(authority.callerKey, byteLength);
    if (!releaseBytes) throw relayError("link_read_rate_limited");
    let terminateStream: (() => void) | undefined;
    let unregister: (() => void) | undefined;
    let streamOwnsAdmission = false;
    try {
      unregister = input.personalAgents.register({
        agentId: authority.agentId,
        ownerUserId: authority.ownerUserId,
        connectionId: authority.connectionId,
        fenceEpoch: authority.fenceEpoch,
        workspaceIds: [workspaceId],
        kind: "stream",
        terminate: () => terminateStream?.(),
      });
      const raw = storage.getBlob(workspaceId, sha256);
      if (!raw || raw.byteLength !== byteLength) throw notFound();
      const bytes = projected ? readSharedLayout(raw, projected) : raw;
      if (!bytes) throw notFound();
      let fresh = authority;
      const response = guardedStreamResponse(
        bytes,
        {
          "content-length": String(bytes.byteLength),
          "content-type": "application/octet-stream",
          ...headers,
        },
        {
          register: (terminate) => {
            terminateStream = terminate;
            return unregister!;
          },
          release: () => releaseBytes(),
          terminatedMessage: "personal agent access changed during stream",
          refresh: async () => {
            fresh = await linkAuthority.freshPersonal(authority);
          },
          guard: () => {
            const read = storage.readPersonalReach(personalCredential(fresh), workspaceId, nowMs());
            if (!read.ok || !reached(read.reach)) throw notFound();
          },
          signal,
        },
      );
      streamOwnsAdmission = true;
      return response;
    } finally {
      if (!streamOwnsAdmission) {
        unregister?.();
        releaseBytes();
      }
    }
  }

  async function wait(
    authority: PersonalAuthority,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    fields(body, [], ["cursor", "timeoutMs"]);
    const timeoutMs =
      body.timeoutMs === undefined
        ? AGENT_CHAT_MAX_WAIT_MS
        : boundedInteger(body.timeoutMs, "timeoutMs", 0, AGENT_CHAT_MAX_WAIT_MS);
    const cursor = waitCursor(body.cursor, authority.agentId);
    const deadline = nowMs() + timeoutMs;
    const { agentId, ownerUserId, connectionId } = authority;
    let current = authority;
    let scope = scopeOf(current);
    if (
      (waitsByConnection.get(connectionId) ?? 0) >= MAX_AGENT_CHAT_WAITS_PER_CONNECTION ||
      (waitsByAccount.get(ownerUserId) ?? 0) >= MAX_PERSONAL_WAITS_PER_ACCOUNT
    ) {
      throw relayError("link_read_rate_limited");
    }
    takeWaitSlot(waitsByConnection, connectionId);
    takeWaitSlot(waitsByAccount, ownerUserId);
    // Running work ending: Sign out, a reach change, a reset, or the fence going quiet.
    const ended = new AbortController();
    const held = AbortSignal.any([signal, ended.signal]);
    let unregister: (() => void) | undefined;
    try {
      unregister = input.personalAgents.register({
        agentId,
        ownerUserId,
        connectionId,
        fenceEpoch: authority.fenceEpoch,
        workspaceIds: scope.reach.map((entry) => entry.workspaceId),
        kind: "wait",
        terminate: () => ended.abort(),
      });
      const seqs = new Map(Object.entries(cursor?.seqs ?? {}));
      let turn = cursor?.turn ?? null;

      // A workspace new to reach starts where its reach began; one that left drops out.
      const place = (entry: PersonalScope["reach"][number]) =>
        Math.max(seqs.get(entry.workspaceId) ?? entry.startSeq, entry.startSeq);

      // The messages found, and the room left in the answer after them.
      const scan = (
        within: PersonalScope,
      ): { found: PersonalWaitMessage[]; behind: boolean; room: number } => {
        const reach = [...within.reach].sort((a, b) =>
          a.workspaceId < b.workspaceId ? -1 : a.workspaceId > b.workspaceId ? 1 : 0,
        );
        const placed = new Map(reach.map((entry) => [entry.workspaceId, place(entry)]));
        seqs.clear();
        for (const [id, seq] of placed) seqs.set(id, seq);
        const found: PersonalWaitMessage[] = [];
        if (reach.length === 0) return { found, behind: false, room: 0 };
        let start = turn === null ? 0 : reach.findIndex((entry) => entry.workspaceId >= turn!);
        if (start < 0) start = 0;
        turn = reach[(start + 1) % reach.length]!.workspaceId;
        const mention = agentMention(within.name);
        const dm = agentChannelWireId(agentId);
        let rows = CHAT_HISTORY_SCAN_WINDOW;
        let bytes = CHAT_HISTORY_SCAN_BYTES;
        let firstOfScan = true;
        let room =
          maxResponseBytes -
          Buffer.byteLength(
            JSON.stringify({
              ok: true,
              messages: [],
              more: true,
              cursor: {
                v: 1,
                agentId,
                seqs: Object.fromEntries(
                  reach.map((entry) => [entry.workspaceId, Number.MAX_SAFE_INTEGER]),
                ),
                turn: reach.reduce(
                  (longest, entry) =>
                    entry.workspaceId.length > longest.length ? entry.workspaceId : longest,
                  "",
                ),
              },
            }),
          );
        let full = false;
        for (let visited = 0; visited < reach.length && !full && rows > 0 && bytes > 0; visited++) {
          const entry = reach[(start + visited) % reach.length]!;
          const after = seqs.get(entry.workspaceId)!;
          if (after >= entry.headSeq) continue;
          const window = storage.readPersonalWaitWindow({
            workspaceId: entry.workspaceId,
            afterSeq: after,
            maxRows: rows,
            maxBytes: bytes,
            firstOfScan,
          });
          if (window.rows > 0) firstOfScan = false;
          rows -= window.rows;
          bytes -= window.bytes;
          let reached = window.edgeSeq;
          for (const row of window.messages) {
            const message = forAgent(row, entry.workspaceId, within, mention, dm);
            if (!message) continue;
            const next = fitted(message, room, found.length === 0);
            if (!next) {
              // It comes first next time.
              reached = row.relaySeq - 1;
              full = true;
              break;
            }
            found.push(next.message);
            room -= next.bytes;
            if (found.length === PERSONAL_WAIT_MAX_MESSAGES) {
              reached = row.relaySeq;
              full = true;
              break;
            }
          }
          seqs.set(entry.workspaceId, reached);
        }
        return {
          found,
          behind: reach.some((entry) => seqs.get(entry.workspaceId)! < entry.headSeq),
          room,
        };
      };

      const caughtUp = (within: PersonalScope | null) =>
        within !== null && within.reach.every((entry) => place(entry) >= entry.headSeq);

      // A level change moves no log head, so the wait compares each workspace's level itself.
      const reachOf = (within: PersonalScope) =>
        new Map(within.reach.map((entry) => [entry.workspaceId, entry.listedLevel]));
      const sameReach = (before: Map<string, string>, within: PersonalScope | null) =>
        within !== null &&
        within.reach.length === before.size &&
        within.reach.every((entry) => before.get(entry.workspaceId) === entry.listedLevel);

      // One subscription per workspace in reach, all released together. The
      // last re-reads the heads once every subscription is in place.
      const park = async (within: PersonalScope): Promise<void> => {
        const parked = new AbortController();
        const before = reachOf(within);
        const ids = within.reach.map((entry) => entry.workspaceId);
        const holdMs = Math.max(1, deadline - nowMs());
        try {
          await Promise.race(
            ids.map((workspaceId, index) =>
              activity.wait(
                ownerLogWaitGroup(workspaceId),
                `personal:${connectionId}:${workspaceId}`,
                {
                  holdMs,
                  signal: AbortSignal.any([held, parked.signal]),
                  personal: true,
                  shouldPark:
                    index < ids.length - 1
                      ? () => true
                      : () => {
                          try {
                            const now = storage.readPersonalScope(
                              personalCredential(current),
                              nowMs(),
                            );
                            return caughtUp(now) && sameReach(before, now);
                          } catch {
                            return false;
                          }
                        },
                },
              ),
            ),
          );
        } catch (error) {
          if (error instanceof DiscussionActivityCapacityError)
            throw relayError("link_read_rate_limited");
          throw error;
        } finally {
          parked.abort();
        }
      };

      // With nothing left in reach there is nothing to hold on. A change in
      // reach answers, so the agent learns of it.
      let result = scan(scope);
      while (
        result.found.length === 0 &&
        !result.behind &&
        scope.reach.length > 0 &&
        !held.aborted &&
        nowMs() < deadline
      ) {
        const before = reachOf(scope);
        await park(scope);
        current = await linkAuthority.freshPersonal(current);
        scope = scopeOf(current);
        if (!sameReach(before, scope)) break;
        result = scan(scope);
      }
      if (signal.aborted) throw notFound();
      current = await linkAuthority.freshPersonal(current);
      scope = scopeOf(current);
      const inReach = new Map(scope.reach.map((entry) => [entry.workspaceId, entry]));
      for (const id of [...seqs.keys()]) if (!inReach.has(id)) seqs.delete(id);
      const size = (message: PersonalWaitMessage) => Buffer.byteLength(JSON.stringify(message));
      let room = result.room;
      const answer: {
        ok: true;
        messages: PersonalWaitMessage[];
        cursor: PersonalWaitCursor;
        more: boolean;
      } = {
        ok: true,
        // A file can move to a secret path, and a rule can hide a Group or a
        // folder, while the wait holds, so each message is placed and read
        // again. A message deleted meanwhile leaves. A link hidden since the
        // scan reads longer; a message that no longer fits the answer's room
        // goes without its body.
        messages: result.found.flatMap((message) => {
          const entry = inReach.get(message.workspaceId);
          if (entry === undefined || !reaches(entry, agentId, message)) return [];
          if (storage.messageDeleted(message.workspaceId, message.threadId, message.messageId))
            return [];
          // A Comment names its file where it is now, never where the scan found it.
          const read =
            message.channelWireId === null
              ? {
                  ...message,
                  filePath:
                    commentFileOf(storage, message.workspaceId, message.threadId)?.filePath ?? null,
                }
              : message;
          const grown = size(read) - size(message);
          if (grown <= room) {
            room -= grown;
            return [read];
          }
          return [{ ...read, body: null, bodyTooLarge: true }];
        }),
        cursor: { v: 1, agentId, seqs: Object.fromEntries(seqs), turn },
        more: result.behind,
      };
      return jsonResponse(answer);
    } finally {
      unregister?.();
      releaseWaitSlot(waitsByConnection, connectionId);
      releaseWaitSlot(waitsByAccount, ownerUserId);
    }
  }

  // The reach reads the message's channel, or its Comment's file. A Room
  // others can read takes no part, also when its share began while a wait held.
  function reaches(
    reach: PersonalReach,
    agentId: string,
    message: { workspaceId: string; channelWireId: string | null; threadId: string },
  ): boolean {
    if (message.channelWireId !== null)
      return (
        personalChannelLevel(
          reach,
          message.channelWireId,
          storage.findChannelCreateKind(message.workspaceId, message.channelWireId),
          agentId,
        ) !== null && storage.roomSharing(message.workspaceId, message.channelWireId) !== "shared"
      );
    const file = commentFileOf(storage, message.workspaceId, message.threadId);
    return file !== null && personalFileLevel(reach, file) !== null;
  }

  function forAgent(
    row: SyncRelayLogRow,
    workspaceId: string,
    scope: PersonalScope,
    mention: string,
    dm: string,
  ): PersonalWaitMessage | null {
    const read = chatMessage(row);
    if (
      !read ||
      read.message.authorKind !== "human" ||
      read.message.authorUserId !== scope.connection.ownerUserId ||
      read.payload.origin !== undefined
    )
      return null;
    const { threadId } = read.message;
    const channelWireId = storage.findThreadCreateChannelWireId(workspaceId, threadId);
    if (channelWireId === undefined) return null;
    // Outside its own DM, another agent's DM and a thread on a file included,
    // a message counts by a mention or a thread the agent posted in.
    if (
      channelWireId !== dm &&
      !mentions(read.message.body, mention) &&
      !storage.personalAgentPostedIn({ agentId: scope.connection.agentId, workspaceId, threadId })
    )
      return null;
    // A Comment on a deleted file names the path the file last had. One whose
    // file is or was last at a secret path, or that the relay never placed,
    // stays out.
    const entry = scope.reach.find((reached) => reached.workspaceId === workspaceId);
    if (
      !entry ||
      !reaches(entry, scope.connection.agentId, { workspaceId, channelWireId, threadId })
    )
      return null;
    const filePath =
      channelWireId === null ? commentFileOf(storage, workspaceId, threadId)?.filePath : null;
    if (filePath === undefined) return null;
    return {
      ...linkChatMessage(read.message),
      workspaceId,
      channelWireId,
      filePath,
    };
  }

  return async function respondToPersonalAgentTools(
    request: Request,
    route: PersonalAgentToolRoute,
  ): Promise<Response> {
    if (request.method !== "POST") throw relayError("method_not_allowed");
    const authority = await linkAuthority.personal(request);
    if (!input.limiter.allow(authority.callerKey, nowMs()))
      throw relayError("link_read_rate_limited");
    // A write checks the fence again once its larger body is in, and its commit reads that epoch.
    if (route.action === "collection-writes") {
      return await input.collectionWrites(request, authority, async () =>
        personalCredential(await linkAuthority.freshPersonal(authority)),
      );
    }
    const body = await readPersonalBody(request, LINK_CHAT_MAX_POST_BYTES);
    switch (route.action) {
      // A post or a read checks the fence again once its body is in, and a
      // post's write reads that epoch. A wait checks before it answers, and a
      // file stream before each chunk.
      case "workspaces":
        return workspaces(await linkAuthority.freshPersonal(authority), body);
      case "groups":
        return groups(await linkAuthority.freshPersonal(authority), body);
      case "post": {
        // The name is read first, so no wait falls between the fresh check and the write.
        // The engine refuses a post whose name shows nothing, so such a name is left off.
        const name = await accountDisplayName(input.lookupUserDisplayName, authority.ownerUserId);
        const person = shownName(name ?? "") || null;
        return await post(
          await linkAuthority.freshPersonal(authority),
          body,
          person,
          request.signal,
        );
      }
      case "delete":
        return deleteMessage(await linkAuthority.freshPersonal(authority), body);
      case "wait":
        return await wait(authority, body, request.signal);
      case "chat":
        return chat(await linkAuthority.freshPersonal(authority), body);
      case "discussion":
        return discussion(await linkAuthority.freshPersonal(authority), body);
      case "files":
        return files(await linkAuthority.freshPersonal(authority), body);
      case "blob":
        return blob(authority, body, request.signal);
      case "file":
        return file(authority, body, request.signal);
      default:
        throw notFound();
    }
  };
}
