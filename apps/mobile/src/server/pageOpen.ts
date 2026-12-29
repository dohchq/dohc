import type { NamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-limits";
import { readLimits } from "../pages/liveBridge";
import { accountOperations, isFields, text } from "./api";
import type { ServerClient } from "./client";

// The account operation that opens a page to edit it live. `ready` carries a one-use ticket for the page's live
// connection: it stays in this answer and the socket's protocols, never in the web view, a URL or a log.

export type PageOpen =
  | {
      readonly status: "ready";
      readonly objectId: string;
      readonly lineageClaimId: string;
      readonly ticket: string;
      readonly limits: NamedLiveBrowserLimits;
    }
  | { readonly status: "preparing" }
  | { readonly status: "refused"; readonly reason: string; readonly objectId?: string };

function readOpen(result: unknown): PageOpen | null {
  if (!isFields(result)) return null;
  if (result.status === "preparing") return { status: "preparing" };
  if (result.status === "refused") {
    if (result.reason === "paused" && text(result.objectId, 256))
      return { status: "refused", reason: "paused", objectId: result.objectId };
    return text(result.reason, 128) ? { status: "refused", reason: result.reason } : null;
  }
  const limits = readLimits(result.editorLimits);
  if (
    result.status !== "ready" ||
    (result.mode !== undefined && result.mode !== "owner") ||
    !text(result.objectId, 256) ||
    !text(result.lineageClaimId, 256) ||
    !text(result.ticket, 1024) ||
    !limits
  )
    return null;
  return {
    status: "ready",
    objectId: result.objectId,
    lineageClaimId: result.lineageClaimId,
    ticket: result.ticket,
    limits,
  };
}

export function openPage(
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
  expectedObjectId?: string,
): Promise<PageOpen> {
  return accountOperations(client, workspaceId, signal).run(
    "openPage",
    { path, expectedObjectId },
    readOpen,
  );
}
