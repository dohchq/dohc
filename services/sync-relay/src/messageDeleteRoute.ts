import { jsonResponse } from "@dohc/service-http";
import { MESSAGE_DELETE_ID_MAX_CHARS } from "@dohc/security-contract/message-delete";
import { notFound, relayError } from "./errors";
import { parseString, parseWorkspaceId, readJsonObject } from "./requestInputs";
import type { RelayRouteDeclarations } from "./relayRoutes";
import type { SyncRelayStorage } from "./storage";

export type MessageDeleteRoute = {
  route: "message-delete";
  workspaceId: string;
  messageId: string;
};

export const MESSAGE_DELETE_ROUTE_DECLARATIONS = {
  "message-delete": {
    tier: "signed-in",
    pattern: "/sync/:workspaceId/chat/messages/:messageId/delete",
  },
} as const satisfies RelayRouteDeclarations<MessageDeleteRoute>;

/** Parses `/sync/:workspaceId/chat/messages/:messageId/delete`; null for any other path. */
export function parseMessageDeleteRoute(parts: readonly string[]): MessageDeleteRoute | null {
  if (
    parts.length !== 6 ||
    parts[0] !== "sync" ||
    parts[2] !== "chat" ||
    parts[3] !== "messages" ||
    parts[5] !== "delete"
  )
    return null;
  try {
    return {
      route: "message-delete",
      workspaceId: parseWorkspaceId(parts[1]),
      messageId: parseString(parts[4], "messageId", MESSAGE_DELETE_ID_MAX_CHARS),
    };
  } catch {
    return null;
  }
}

/**
 * POST {threadId} → {messageId, threadId, deletedAtMs}. The workspace's owner deletes a message in a Group or a file's
 * Comments; storage decides who may, inside the transaction that deletes it. Every refusal answers not-found.
 */
export function createMessageDeleteRoute(options: {
  storage: Pick<SyncRelayStorage, "deleteWorkspaceMessage">;
  nowMs(): number;
  shareWebOrigin?: string;
}) {
  return async function respondToMessageDelete(
    request: Request,
    route: MessageDeleteRoute,
    actor: { userId: string },
  ): Promise<Response> {
    // A browser signs in with a cookie. Only the share site may send it here, so another site cannot delete on a
    // person's behalf.
    if (
      request.headers.has("cookie") &&
      (!options.shareWebOrigin || request.headers.get("origin") !== options.shareWebOrigin)
    )
      throw notFound();
    if (request.method !== "POST") throw relayError("method_not_allowed");
    const input = await readJsonObject(request);
    const threadId = parseString(input.threadId, "threadId", MESSAGE_DELETE_ID_MAX_CHARS);
    const deleted = options.storage.deleteWorkspaceMessage({
      workspaceId: route.workspaceId,
      threadId,
      messageId: route.messageId,
      actor: { kind: "account", userId: actor.userId },
      nowMs: options.nowMs(),
    });
    if (!deleted.ok) throw notFound();
    const { messageId, threadId: deletedThreadId, deletedAtMs } = deleted.tombstone.payload;
    return jsonResponse({ messageId, threadId: deletedThreadId, deletedAtMs }, 200, {
      "cache-control": "no-store",
    });
  };
}
