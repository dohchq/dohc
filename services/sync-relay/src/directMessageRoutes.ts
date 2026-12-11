import { DRAIN_TIMEOUT_HEADER, jsonResponse } from "@dohc/service-http";
import {
  DIRECT_ACTIVITY_MAX_WAIT_MS,
  DIRECT_ATTACHMENT_FILENAME_HEADER,
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  DIRECT_MESSAGE_BODY_MAX_BYTES,
  DIRECT_PAGE_MAX,
  DIRECT_ROUTES,
  isDirectAttachmentFilename,
  isDirectAttachmentMimeType,
  isDirectId,
  isDirectMessageBody,
  type DirectConversationList,
  type DirectMemberPick,
  type DirectMessagePage,
  type DirectResolution,
  type DirectSendResult,
} from "@dohc/security-contract/direct-messages";
import { accountDisplayName, type LookupUserDisplayName } from "./accountDisplayName";
import type { RelayRouteDeclarations } from "./relayRoutes";
import { conditionalJsonResponse } from "./conditionalJson";
import { DiscussionActivityCapacityError, type DiscussionActivityHub } from "./discussionActivity";
import { badRequest, notFound, relayError, RelayError } from "./errors";
import { guardedStreamResponse } from "./linkResponseStreams";
import { readStreamedBytes } from "./relayBytes";
import { parseShareId, parseWorkspaceId, readJsonObject } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";

// The relay half of DIRECT_ROUTES in packages/security-contract/src/directMessages.ts.
// Every route acts as the signed-in account. Storage checks that the account
// is in the conversation, inside the transaction that reads or writes it.

/** Upload receipt timeout matching `UPLOAD_BODY_RECEIPT_MS` in `accountOperationRoutes.ts`. */
export const DIRECT_UPLOAD_BODY_RECEIPT_MS = 60_000;

export type DirectMessageRoute =
  | { route: "direct-conversations" }
  | { route: "direct-resolve" }
  | { route: "direct-send" }
  | { route: "direct-send-attached" }
  | { route: "direct-upload-attachment" }
  | { route: "direct-staged-attachment"; attachmentId: string }
  | { route: "direct-attachment"; conversationId: string; attachmentId: string }
  | { route: "direct-activity" }
  | { route: "direct-messages"; conversationId: string }
  | { route: "direct-read"; conversationId: string }
  | { route: "direct-block"; conversationId: string };

export const DIRECT_MESSAGE_ROUTE_DECLARATIONS = {
  "direct-conversations": { tier: "handler", pattern: DIRECT_ROUTES.conversations },
  "direct-resolve": { tier: "handler", pattern: DIRECT_ROUTES.resolve },
  "direct-send": { tier: "handler", pattern: DIRECT_ROUTES.send },
  "direct-send-attached": { tier: "handler", pattern: DIRECT_ROUTES.sendAttached },
  "direct-upload-attachment": {
    tier: "handler",
    pattern: DIRECT_ROUTES.uploadAttachment,
    body: DIRECT_ATTACHMENT_MAX_BYTES,
    streams: (_route, method) => method === "POST",
  },
  "direct-staged-attachment": { tier: "handler", pattern: DIRECT_ROUTES.deleteStagedAttachment },
  "direct-attachment": { tier: "handler", pattern: DIRECT_ROUTES.downloadAttachment },
  "direct-activity": { tier: "handler", pattern: DIRECT_ROUTES.activity },
  "direct-messages": { tier: "handler", pattern: DIRECT_ROUTES.messages },
  "direct-read": { tier: "handler", pattern: DIRECT_ROUTES.read },
  "direct-block": { tier: "handler", pattern: DIRECT_ROUTES.block },
} as const satisfies RelayRouteDeclarations<DirectMessageRoute>;

const CONVERSATION_ACTIONS = {
  messages: "direct-messages",
  read: "direct-read",
  block: "direct-block",
} as const;

/** Parses `/sync/direct/...`; null for any other path. "direct" is reserved as a workspace id. */
export function parseDirectMessageRoute(parts: readonly string[]): DirectMessageRoute | null {
  if (parts[0] !== "sync" || parts[1] !== "direct") return null;
  if (parts.length === 3) {
    if (parts[2] === "conversations") return { route: "direct-conversations" };
    if (parts[2] === "resolve") return { route: "direct-resolve" };
    if (parts[2] === "send") return { route: "direct-send" };
    if (parts[2] === "send-attached") return { route: "direct-send-attached" };
    if (parts[2] === "attachments") return { route: "direct-upload-attachment" };
    if (parts[2] === "activity") return { route: "direct-activity" };
  }
  if (parts.length === 4 && parts[2] === "attachments" && isDirectId(parts[3])) {
    return { route: "direct-staged-attachment", attachmentId: parts[3] };
  }
  if (
    parts.length === 5 &&
    parts[2] === "conversations" &&
    isDirectId(parts[3]) &&
    Object.hasOwn(CONVERSATION_ACTIONS, parts[4]!)
  ) {
    const route = CONVERSATION_ACTIONS[parts[4] as keyof typeof CONVERSATION_ACTIONS];
    return { route, conversationId: parts[3] };
  }
  if (
    parts.length === 6 &&
    parts[2] === "conversations" &&
    isDirectId(parts[3]) &&
    parts[4] === "attachments" &&
    isDirectId(parts[5])
  ) {
    return { route: "direct-attachment", conversationId: parts[3], attachmentId: parts[5] };
  }
  throw notFound();
}

/** Each account's direct activity waits in its own group. */
export function directWaitGroup(userId: string): string {
  return `direct:${userId}`;
}

type DirectRouteStorage = Pick<
  SyncRelayStorage,
  | "resolveDirectPick"
  | "findDirectConversation"
  | "directPerson"
  | "admitDirectAttachmentUpload"
  | "stageDirectAttachment"
  | "sendDirectMessage"
  | "listDirectConversations"
  | "readDirectMessages"
  | "readDirectAttachment"
  | "deleteDirectAttachment"
  | "markDirectRead"
  | "setDirectBlock"
  | "directRevision"
  | "showsOnPhone"
>;

function parsePick(value: unknown): DirectMemberPick {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw badRequest("person is {workspaceId, memberId}");
  const pick = value as Record<string, unknown>;
  if (typeof pick.workspaceId !== "string" || typeof pick.memberId !== "string")
    throw badRequest("person is {workspaceId, memberId}");
  return {
    workspaceId: parseWorkspaceId(pick.workspaceId),
    memberId: pick.memberId === "owner" ? "owner" : parseShareId(pick.memberId),
  };
}

function parseCount(value: string | null, name: string): number | undefined {
  if (value === null) return undefined;
  if (!/^\d{1,15}$/u.test(value)) throw badRequest(`${name} must be a whole number`);
  return Number(value);
}

function parseUploadFilename(request: Request): string {
  const raw = request.headers.get(DIRECT_ATTACHMENT_FILENAME_HEADER);
  if (raw === null) throw badRequest(`${DIRECT_ATTACHMENT_FILENAME_HEADER} header is required`);
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw badRequest("filename header is not valid URI encoding");
  }
  if (!isDirectAttachmentFilename(decoded)) throw badRequest("filename is invalid");
  return decoded;
}

function parseUploadMimeType(request: Request): string {
  const raw =
    request.headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "application/octet-stream";
  const normalized = raw.toLowerCase();
  if (!isDirectAttachmentMimeType(normalized)) throw badRequest("mimeType is invalid");
  return normalized;
}

function contentDispositionAttachment(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]|["\\;]/gu, "_");
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function throwAttachmentLimitError(refusal: {
  reason: "staged_limit_reached" | "attachment_limit_reached";
  limit: number;
  used: number;
  unit: string;
}): never {
  const staged = refusal.reason === "staged_limit_reached";
  throw relayError(
    staged ? "direct_staged_limit_reached" : "direct_attachment_limit_reached",
    `${staged ? "Pending direct message attachments" : "Direct message attachments"} exceeded their limit of ${refusal.limit} ${refusal.unit} (used ${refusal.used} ${refusal.unit}).`,
  );
}

const noStore = { "cache-control": "private, no-store" };

export function createDirectMessageRoutes(options: {
  storage: DirectRouteStorage;
  activity: Pick<DiscussionActivityHub, "wait" | "wake">;
  nowMs: () => number;
  newId: () => string;
  lookupUserDisplayName?: LookupUserDisplayName;
  admitBlobBytes(callerKey: string, byteLength: number): (() => void) | null;
  uploadBodyReceiptMs?: number;
}) {
  const { storage, activity } = options;
  const uploadBodyReceiptMs = options.uploadBodyReceiptMs ?? DIRECT_UPLOAD_BODY_RECEIPT_MS;
  // The relay's own names table knows most accounts. The account service fills in the rest, once per request.
  const namer = () => {
    const names = new Map<string, Promise<string | null>>();
    return <T extends { name: string | null } | { authorName: string | null }>(
      id: string,
      entry: T,
    ): Promise<T> => {
      const known = "name" in entry ? entry.name : entry.authorName;
      if (known !== null) return Promise.resolve(entry);
      let name = names.get(id);
      if (!name) names.set(id, (name = accountDisplayName(options.lookupUserDisplayName, id)));
      return name.then((found) =>
        "name" in entry ? { ...entry, name: found } : { ...entry, authorName: found },
      );
    };
  };
  const wake = (userIds: readonly string[]) => {
    for (const userId of userIds) activity.wake(directWaitGroup(userId));
  };

  const resolve = (
    actor: { userId: string; clientKind?: string },
    input: Record<string, unknown>,
  ) => {
    const pick = parsePick(input.person);
    if (actor.clientKind === "phone" && !storage.showsOnPhone(actor.userId, pick.workspaceId))
      throw notFound();
    const other = storage.resolveDirectPick(actor.userId, pick);
    if (!other) throw notFound();
    return other;
  };
  const admitTransfer = (userId: string, byteLength: number): (() => void) => {
    const release = options.admitBlobBytes(`direct:${userId}`, byteLength);
    if (!release)
      throw relayError("server_busy", "Too many transfers are in flight. Try again shortly.");
    return release;
  };

  return async function respondToDirectMessages(
    request: Request,
    route: DirectMessageRoute,
    actor: { userId: string; clientKind?: string },
  ): Promise<Response> {
    const { userId } = actor;
    const url = new URL(request.url);
    switch (route.route) {
      case "direct-conversations": {
        if (request.method !== "GET") throw relayError("method_not_allowed");
        const name = namer();
        const listed = storage.listDirectConversations(userId);
        const body: DirectConversationList = {
          revision: listed.revision,
          conversations: await Promise.all(
            listed.conversations.map(async (conversation) => ({
              ...conversation,
              person: await name(conversation.person.personId, conversation.person),
              last: await name(conversation.last.authorId, conversation.last),
            })),
          ),
        };
        return conditionalJsonResponse(request, body, noStore);
      }
      case "direct-resolve": {
        if (request.method !== "POST") throw relayError("method_not_allowed");
        const other = resolve(actor, await readJsonObject(request));
        const person = storage.directPerson(userId, other);
        const body: DirectResolution = {
          conversationId: storage.findDirectConversation(userId, other),
          person: await namer()(person.personId, person),
        };
        return jsonResponse(body, 200, noStore);
      }
      case "direct-send":
      case "direct-send-attached": {
        if (request.method !== "POST") throw relayError("method_not_allowed");
        const input = await readJsonObject(request);
        if (!isDirectId(input.messageId)) throw badRequest("messageId is invalid");
        const attached = route.route === "direct-send-attached";
        let attachmentIds: string[] | undefined;
        let body: string;
        if (attached) {
          if (
            !Array.isArray(input.attachmentIds) ||
            input.attachmentIds.length < 1 ||
            input.attachmentIds.length > DIRECT_ATTACHMENTS_MAX_PER_MESSAGE ||
            !input.attachmentIds.every(isDirectId) ||
            new Set(input.attachmentIds).size !== input.attachmentIds.length
          )
            throw badRequest(
              `attachmentIds must be 1 to ${DIRECT_ATTACHMENTS_MAX_PER_MESSAGE} unique attachment ids`,
            );
          attachmentIds = input.attachmentIds;
          const rawBody = input.body ?? "";
          if (
            typeof rawBody !== "string" ||
            Buffer.byteLength(rawBody) > DIRECT_MESSAGE_BODY_MAX_BYTES
          )
            throw badRequest(`body must be at most ${DIRECT_MESSAGE_BODY_MAX_BYTES} bytes`);
          body = rawBody;
        } else {
          if (input.attachmentIds !== undefined)
            throw badRequest("use send-attached to send attachments");
          if (!isDirectMessageBody(input.body))
            throw badRequest(`body must be 1 to ${DIRECT_MESSAGE_BODY_MAX_BYTES} bytes`);
          body = input.body;
        }
        if ((input.conversationId === undefined) === (input.person === undefined))
          throw badRequest("send names a conversationId or a person");
        let target: { conversationId: string } | { personId: string };
        if (input.conversationId !== undefined) {
          if (!isDirectId(input.conversationId)) throw badRequest("conversationId is invalid");
          target = { conversationId: input.conversationId };
        } else {
          target = { personId: resolve(actor, input) };
        }
        const result = storage.sendDirectMessage({
          callerUserId: userId,
          target,
          messageId: input.messageId,
          body,
          ...(attachmentIds ? { attachmentIds } : {}),
          nowMs: options.nowMs(),
          newId: options.newId,
        });
        if (!result.ok) {
          switch (result.reason) {
            case "not_found":
              throw notFound();
            case "blocked":
              throw relayError("direct_blocked");
            case "message_id_taken":
              throw relayError("direct_message_id_taken");
            case "rate_limited":
              throw relayError("direct_rate_limited");
            case "limit_reached":
              throw relayError("direct_limit_reached");
            case "invalid_attachments":
              throw badRequest("attachmentIds are invalid");
            case "attachment_limit_reached":
              throwAttachmentLimitError(result);
          }
        }
        wake(result.wake);
        const answer: DirectSendResult = { conversationId: result.conversationId, seq: result.seq };
        return jsonResponse(answer, 200, noStore);
      }
      case "direct-upload-attachment": {
        if (request.method !== "POST") throw relayError("method_not_allowed");
        const filename = parseUploadFilename(request);
        const mimeType = parseUploadMimeType(request);
        const rawLength = request.headers.get("content-length")?.trim();
        const declared = rawLength && /^\d{1,15}$/u.test(rawLength) ? Number(rawLength) : undefined;
        if (declared !== undefined && declared > DIRECT_ATTACHMENT_MAX_BYTES)
          throw relayError(
            "payload_too_large",
            `Direct message attachment upload exceeded its limit of ${DIRECT_ATTACHMENT_MAX_BYTES} bytes (used ${declared} bytes).`,
          );
        if (declared === 0) throw badRequest("attachment body must not be empty");
        const releaseBytes = admitTransfer(userId, declared ?? DIRECT_ATTACHMENT_MAX_BYTES);
        try {
          const admitted = storage.admitDirectAttachmentUpload(userId, options.nowMs());
          if (admitted === "not_found") throw notFound();
          if (admitted === "rate_limited") throw relayError("direct_rate_limited");
          const bytes = await readStreamedBytes(
            request,
            DIRECT_ATTACHMENT_MAX_BYTES,
            uploadBodyReceiptMs,
          );
          if (bytes.byteLength === 0) throw badRequest("attachment body must not be empty");
          const staged = storage.stageDirectAttachment({
            callerUserId: userId,
            filename,
            mimeType,
            content: bytes,
            nowMs: options.nowMs(),
            newId: options.newId,
          });
          if (!staged.ok) {
            if (staged.reason === "not_found") throw notFound();
            throwAttachmentLimitError(staged);
          }
          return jsonResponse(staged.attachment, 200, noStore);
        } finally {
          releaseBytes();
        }
      }
      case "direct-staged-attachment": {
        if (request.method !== "DELETE") throw relayError("method_not_allowed");
        if (
          !storage.deleteDirectAttachment({
            callerUserId: userId,
            attachmentId: route.attachmentId,
          }).ok
        )
          throw notFound();
        return jsonResponse({ ok: true }, 200, noStore);
      }
      case "direct-attachment": {
        if (request.method === "DELETE") {
          const removed = storage.deleteDirectAttachment({
            callerUserId: userId,
            conversationId: route.conversationId,
            attachmentId: route.attachmentId,
          });
          if (!removed.ok) throw notFound();
          wake(removed.wake);
          return jsonResponse({ ok: true }, 200, noStore);
        }
        if (request.method !== "GET") throw relayError("method_not_allowed");
        const found = storage.readDirectAttachment(
          userId,
          route.conversationId,
          route.attachmentId,
        );
        if (!found) throw notFound();
        const { attachment: meta } = found;
        const releaseBytes = admitTransfer(userId, meta.byteLength);
        let streamed = false;
        try {
          const loaded = storage.readDirectAttachment(
            userId,
            route.conversationId,
            route.attachmentId,
            true,
          );
          if (!loaded?.content) throw notFound();
          const response = guardedStreamResponse(
            loaded.content,
            {
              "content-type": meta.previewable ? meta.mimeType : "application/octet-stream",
              "x-content-type-options": "nosniff",
              "cache-control": "private, no-store",
              "content-disposition": contentDispositionAttachment(meta.filename),
              "content-length": String(meta.byteLength),
              [DRAIN_TIMEOUT_HEADER]: "1",
            },
            {
              register: () => () => undefined,
              release: () => releaseBytes(),
              terminatedMessage: "direct attachment access changed during stream",
              guard: () => {
                if (!storage.readDirectAttachment(userId, route.conversationId, route.attachmentId))
                  throw notFound();
              },
              signal: request.signal,
            },
          );
          streamed = true;
          return response;
        } finally {
          if (!streamed) releaseBytes();
        }
      }
      case "direct-messages": {
        if (request.method !== "GET") throw relayError("method_not_allowed");
        const after = parseCount(url.searchParams.get("after"), "after");
        const before = parseCount(url.searchParams.get("before"), "before");
        if (after !== undefined && before !== undefined)
          throw badRequest("give after or before, not both");
        const limit = parseCount(url.searchParams.get("limit"), "limit") ?? DIRECT_PAGE_MAX;
        const page = storage.readDirectMessages(userId, route.conversationId, {
          after,
          before,
          limit,
        });
        if (!page) throw notFound();
        const name = namer();
        const body: DirectMessagePage = {
          conversationId: route.conversationId,
          messages: await Promise.all(
            page.messages.map((message) => name(message.authorId, message)),
          ),
          more: page.more,
        };
        return jsonResponse(body, 200, noStore);
      }
      case "direct-read": {
        if (request.method !== "POST") throw relayError("method_not_allowed");
        const input = await readJsonObject(request);
        if (!Number.isSafeInteger(input.seq) || (input.seq as number) < 0)
          throw badRequest("seq must be a whole number");
        if (!storage.markDirectRead(userId, route.conversationId, input.seq as number))
          throw notFound();
        wake([userId]);
        return jsonResponse({ ok: true }, 200, noStore);
      }
      case "direct-block": {
        if (request.method !== "POST") throw relayError("method_not_allowed");
        const input = await readJsonObject(request);
        if (typeof input.blocked !== "boolean") throw badRequest("block takes {blocked}");
        if (
          !storage.setDirectBlock({
            viewerUserId: userId,
            conversationId: route.conversationId,
            blocked: input.blocked,
            nowMs: options.nowMs(),
          })
        ) {
          throw notFound();
        }
        wake([userId]);
        return jsonResponse({ ok: true }, 200, noStore);
      }
      case "direct-activity": {
        if (request.method !== "GET") throw relayError("method_not_allowed");
        const since = parseCount(url.searchParams.get("since"), "since") ?? 0;
        const waitMs = Math.min(
          DIRECT_ACTIVITY_MAX_WAIT_MS,
          parseCount(url.searchParams.get("waitMs"), "waitMs") ?? 0,
        );
        if (waitMs > 0 && storage.directRevision(userId) <= since) {
          try {
            await activity.wait(directWaitGroup(userId), `direct:${userId}`, {
              holdMs: waitMs,
              signal: request.signal,
              shouldPark: () => storage.directRevision(userId) <= since,
            });
          } catch (error) {
            if (error instanceof DiscussionActivityCapacityError) {
              throw new RelayError(
                "server_busy",
                "Your server is holding as many change requests as it can. Try again shortly.",
              );
            }
            throw error;
          }
        }
        return jsonResponse({ revision: storage.directRevision(userId) }, 200, noStore);
      }
    }
  };
}
