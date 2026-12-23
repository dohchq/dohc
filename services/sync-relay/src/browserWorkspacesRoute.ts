import {
  BROWSER_WORKSPACES_ROUTE,
  type BrowserWorkspaceList,
} from "@dohc/security-contract/workspace-members";
import { jsonResponse } from "@dohc/service-http";
import { notFound, relayError } from "./errors";
import type { RelayRouteDeclarations } from "./relayRoutes";
import { accountIsFenced } from "./storage/accountDeletion";
import type { SyncRelayStorage } from "./storage";

export type BrowserWorkspacesRoute = { route: "browser-workspaces" };

export const BROWSER_WORKSPACES_ROUTE_DECLARATIONS = {
  "browser-workspaces": { tier: "signed-in", pattern: BROWSER_WORKSPACES_ROUTE },
} as const satisfies RelayRouteDeclarations<BrowserWorkspacesRoute>;

/** Parses `/sync/members/workspaces`; null for any other path. */
export function parseBrowserWorkspacesRoute(
  parts: readonly string[],
): BrowserWorkspacesRoute | null {
  return parts.length === 3 &&
    parts[0] === "sync" &&
    parts[1] === "members" &&
    parts[2] === "workspaces"
    ? { route: "browser-workspaces" }
    : null;
}

/**
 * GET → BrowserWorkspaceList: the workspaces the signed-in browser's account
 * owns, so the share site can open the person's own canvas.
 */
export function createBrowserWorkspacesRoute(options: {
  storage: SyncRelayStorage;
  shareWebOrigin?: string;
  hasValidRelayExchangeKey(request: Request): boolean;
}) {
  return function respondToBrowserWorkspaces(
    request: Request,
    _route: BrowserWorkspacesRoute,
    actor: { userId: string },
  ): Response {
    // Only share-web asks, for the browser signed in with this cookie.
    if (
      !request.headers.has("cookie") ||
      !options.shareWebOrigin ||
      request.headers.get("origin") !== options.shareWebOrigin ||
      !options.hasValidRelayExchangeKey(request)
    )
      throw notFound();
    if (request.method !== "GET") throw relayError("method_not_allowed");
    const body: BrowserWorkspaceList & { joined: [] } = {
      ok: true,
      // A fenced account owns nothing.
      owned: accountIsFenced(options.storage, actor.userId)
        ? []
        : options.storage
            .listAccountWorkspaces(actor.userId)
            .map(({ workspaceId, name }) => ({ workspaceId, name })),
      // A share-web from before joined workspaces ended still reads this list.
      joined: [],
    };
    return jsonResponse(body, 200, { "cache-control": "private, no-store" });
  };
}
