import { APP_BACKEND_BULK_LIMITS } from "@dohc/security-contract/app-backend";
import { APP_COLLECTION_REQUEST_BYTES } from "@dohc/security-contract/app-publication";
import { LAST_SEEN_MAX_BODY_BYTES } from "@dohc/workspace-contracts/last-seen";
import {
  AUTOMATION_HOST_MAX_BODY_BYTES,
  AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES,
  AUTOMATION_PRESS_MAX_BODY_BYTES,
} from "@dohc/workspace-contracts/relay";
import { accountOperationMaxBodyBytes } from "./accountOperationRoutes";
import { ACCOUNT_WORKSPACE_MAX_BODY_BYTES } from "./accountWorkspaceRoutes";
import { APP_SIGN_IN_BODY_BYTES } from "./appSignInRoutes";
import { automationPressBodyBytes } from "./automationPressRoutes";
import { AUTOMATION_SERVER_MAX_BODY_BYTES } from "./automationServerRoutes";
import { datasetReplicaRequestBytes } from "./datasetReplicaRoutes";
import { datasetRequestBytes } from "./datasetRoutes";
import { MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES } from "./incomingWebhookRoutes";
import { LINK_EXCHANGE_MAX_BODY_BYTES } from "./linkCredentialRoutes";
import { isLinkEndpointPath } from "./linkEndpointPath";
import { NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH } from "./namedCollectionsRoute";
import {
  MAX_HTTP_APPROVAL_BODY_BYTES,
  MAX_OUTBOUND_DISPATCH_BODY_BYTES,
} from "./outboundWebhookRoutes";
import {
  PERSONAL_LIVE_DOCUMENT_MAX_BODY_BYTES,
  PERSONAL_LIVE_DOCUMENT_PATH,
} from "./personalLiveDocumentRoutes";
import { MAX_CANVAS_MOVES_BODY_BYTES } from "./canvasMoveRoutes";
import { parseRoute, type SyncRelayRoute } from "./relayRoute";
import { isServiceHostEnrollmentPath } from "./serviceHostEnrollmentRoutes";
import { MAX_BLOB_BYTES } from "./wireLimits";
import { MESSAGE_DELETE_ROUTE_DECLARATIONS } from "./messageDeleteRoute";
import { BROWSER_WORKSPACES_ROUTE_DECLARATIONS } from "./browserWorkspacesRoute";
import { CANVAS_SHARE_ROUTE_DECLARATIONS } from "./canvasShareRoutes";
import { WORKSPACE_SECRET_MAX_BODY_BYTES } from "./workspaceSecretRoutes";

/**
 * Who dispatch lets through before a route's handler runs.
 * - `handler`: dispatch resolves no caller; the handler authenticates.
 * - `bearer`: an account, from a Bearer credential for this workspace and never a cookie.
 *   Not its standing in the workspace, which the handler checks.
 * - `desktop-owner`: a desktop's Bearer session whose account owns the workspace, which isn't deleted.
 * - `signed-in`: an account, from a cookie or a Bearer credential. Not its standing in the workspace, which the handler checks.
 * - `owner`: a signed-in account that owns the workspace.
 */
export type CallerTier = "handler" | "bearer" | "desktop-owner" | "signed-in" | "owner";

/** What a parsed route declares about itself, for everything that reads it before its handler runs. */
export interface RelayRouteDeclaration<R extends { route: string } = SyncRelayRoute> {
  /** The pattern the request log counts it under. Ids are placeholders; a tail that can hold more than one id is `*`. */
  readonly pattern: string;
  readonly tier: CallerTier;
  /** The largest body its handler reads, which the adapter refuses past before the handler runs. 256 KiB when absent. */
  readonly body?: number | ((route: R, url: URL) => number);
  /** Whether its handler authenticates before it reads the body, and bounds the body's size and receipt time itself. */
  readonly streams?: true | ((route: R, method: string) => boolean);
  /** A POST answers 404 when this server issues no links. Checked right after the caller resolves. */
  readonly issuesLink?: true;
  /**
   * Refuses the granter of a workspace share, whose people join and leave through its members routes.
   * Anyone else gets their usual answer and learns nothing about the share.
   */
  readonly shareManaged?: true;
}

// A tier that names a workspace needs the workspace in the route, and shareManaged needs the share.
type ShapedDeclaration<R extends { route: string }> = RelayRouteDeclaration<R> & {
  readonly tier: [R] extends [{ workspaceId: string }] ? CallerTier : "handler" | "signed-in";
  readonly shareManaged?: [R] extends [{ shareId: string }] ? true : never;
};

/** One declaration per route of `routes`, each typed by its own route. */
export type RelayRouteDeclarations<R extends { route: string }> = {
  readonly [K in R["route"]]: ShapedDeclaration<Extract<R, { route: K }>>;
};

// Headroom over the blob cap so a maximal valid blob PUT still passes.
const MAX_BODY_BYTES = MAX_BLOB_BYTES + 1024 * 1024;
const DEFAULT_BODY_BYTES = 256 * 1024;
// Up to 100 paths of up to 1,024 characters each.
const SHARE_PATHS_BODY_BYTES = 1024 * 1024;
const onPost = (_route: unknown, method: string) => method === "POST";

export const RELAY_ROUTES = {
  "internal-work-reference": { tier: "handler", pattern: "/sync/internal/work-references" },
  "share-work-references": { tier: "handler", pattern: "/sync/shares/:shareId/work-references" },
  "work-reference": { tier: "handler", pattern: "/sync/work-references/:reference" },
  "work-references": { tier: "handler", pattern: "/sync/:workspaceId/work-references" },
  "link-app-publication": { tier: "handler", pattern: "/sync/link/app-publications/*" },
  // Its handler reserves the link's bytes before reading, so the body arrives first.
  "link-app-collection": {
    tier: "handler",
    pattern: "/sync/link/app-publications/:publicationId/collection",
    body: APP_COLLECTION_REQUEST_BYTES,
  },
  "link-app-sign-in": {
    tier: "handler",
    pattern: "/sync/link/app-publications/:publicationId/sign-in/:step",
    body: APP_SIGN_IN_BODY_BYTES,
  },
  "canvas-app": {
    tier: "handler",
    pattern: "/sync/shares/:shareId/apps/*",
    streams: (route, method) => route.action === "upload" && method === "POST",
  },
  "app-backend": {
    tier: "handler",
    pattern: "/sync/:scope/app-publications/:publicationId/backend/*",
    body: (route) =>
      route.workspaceId !== undefined && route.action === "invoke"
        ? APP_BACKEND_BULK_LIMITS.requestBytes
        : DEFAULT_BODY_BYTES,
    streams: (route, method) => route.action === "upload" && method === "POST",
  },
  "link-exchange": {
    tier: "handler",
    pattern: "/sync/link-exchange",
    body: LINK_EXCHANGE_MAX_BODY_BYTES,
  },
  "link-refresh": {
    tier: "handler",
    pattern: "/sync/link-refresh",
    body: LINK_EXCHANGE_MAX_BODY_BYTES,
  },
  "link-handoff": { tier: "handler", pattern: "/sync/link-handoff" },
  "link-redeem": { tier: "handler", pattern: "/sync/link-redeem" },
  "agent-authorizations": { tier: "handler", pattern: "/sync/link/agent-authorizations/*" },
  "agent-chat": { tier: "handler", pattern: "/sync/link/agent-chat/:action" },
  "personal-agent-tools": {
    tier: "handler",
    pattern: "/sync/link/personal-agent/:action",
    streams: (route) => route.action === "collection-writes",
  },
  "agent-clients": { tier: "handler", pattern: "/sync/link/agent-clients" },
  "agent-token": { tier: "handler", pattern: "/sync/link/agent-token" },
  "agent-introspect": { tier: "handler", pattern: "/sync/link/agent-introspect" },
  "link-share": { tier: "handler", pattern: "/sync/link/share" },
  "link-current": { tier: "handler", pattern: "/sync/link/current" },
  "link-log": { tier: "handler", pattern: "/sync/link/log" },
  "link-discussion": { tier: "handler", pattern: "/sync/link/discussion" },
  "link-discussion-activity": { tier: "handler", pattern: "/sync/link/discussion/activity" },
  "link-collection-writes": {
    tier: "handler",
    pattern: "/sync/link/collection-writes",
    streams: true,
  },
  "link-chat-channels": { tier: "handler", pattern: "/sync/link/chat/channels" },
  "link-chat-messages": { tier: "handler", pattern: "/sync/link/chat/messages" },
  "link-blob": { tier: "handler", pattern: "/sync/link/blobs/:sha256" },
  workspaces: { tier: "signed-in", pattern: "/sync/workspaces" },
  "workspace-name": { tier: "bearer", pattern: "/sync/workspaces/:workspaceId/name" },
  "chat-runners": { tier: "handler", pattern: "/sync/workspaces/:workspaceId/runners" },
  "chat-runs": { tier: "handler", pattern: "/sync/workspaces/:workspaceId/runs" },
  "chat-wakes": { tier: "handler", pattern: "/sync/wakes" },
  "chat-wake": { tier: "handler", pattern: "/sync/wakes/:wakeId/:action" },
  "personal-agents": { tier: "handler", pattern: "/sync/personal-agents" },
  "personal-agent": { tier: "handler", pattern: "/sync/personal-agents/:agentId/:action" },
  "account-sessions": { tier: "handler", pattern: "/sync/account/sessions" },
  "account-usage": { tier: "handler", pattern: "/sync/account/usage" },
  "phone-canvases": { tier: "handler", pattern: "/sync/account/received-canvases" },
  "phone-canvas": { tier: "handler", pattern: "/sync/account/received-canvases/:shareId" },
  "phone-canvas-lists": {
    tier: "handler",
    pattern: "/sync/account/received-canvases/:shareId/lists",
    streams: onPost,
  },
  "phone-canvas-room": {
    tier: "handler",
    pattern: "/sync/account/received-canvases/:shareId/room",
    streams: onPost,
  },
  "phone-canvas-file": {
    tier: "handler",
    pattern: "/sync/account/received-canvases/:shareId/files/:revision",
  },
  "account-session-revoke": {
    tier: "handler",
    pattern: "/sync/account/sessions/:sessionId/revoke",
  },
  "account-open-questions": { tier: "handler", pattern: "/sync/account/open-questions" },
  "account-workspaces": {
    tier: "handler",
    pattern: "/sync/account/workspaces",
    body: ACCOUNT_WORKSPACE_MAX_BODY_BYTES,
  },
  "account-workspace": {
    tier: "handler",
    pattern: "/sync/account/workspaces/:workspaceId",
    body: ACCOUNT_WORKSPACE_MAX_BODY_BYTES,
  },
  "account-workspace-last-seen": {
    tier: "handler",
    pattern: "/sync/account/workspaces/:workspaceId/last-seen",
    body: LAST_SEEN_MAX_BODY_BYTES,
  },
  notices: { tier: "handler", pattern: "/sync/notices" },
  "notice-marks": { tier: "handler", pattern: "/sync/notices/marks", streams: onPost },
  "shares-list": { tier: "signed-in", pattern: "/sync/shares" },
  "named-dataset": {
    tier: "handler",
    pattern: "/sync/shares/:shareId/datasets/*",
    streams: (route, method) => route.action === "upload" && method === "POST",
  },
  share: { tier: "signed-in", pattern: "/sync/shares/:shareId" },
  "share-access": { tier: "signed-in", pattern: "/sync/shares/:shareId/access" },
  "share-move-path": { tier: "signed-in", pattern: "/sync/shares/:shareId/move-path" },
  "share-undo": { tier: "signed-in", shareManaged: true, pattern: "/sync/shares/:shareId/undo" },
  "share-leave": { tier: "signed-in", pattern: "/sync/shares/:shareId/leave" },
  "share-revoke": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/shares/:shareId/revoke",
  },
  "share-link-rotate": {
    tier: "signed-in",
    shareManaged: true,
    issuesLink: true,
    pattern: "/sync/shares/:shareId/links/:grantId/rotate",
  },
  "share-link-retune": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/shares/:shareId/links/:grantId/retune",
  },
  "share-grant-promote": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/shares/:shareId/grants/:grantId/promote",
  },
  "share-grant-retune": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/grants/:grantId/retune",
  },
  "share-grant-revoke": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/shares/:shareId/grants/:grantId/revoke",
  },
  "share-grant-invitation-email": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/grants/:grantId/invitation-email",
  },
  "share-log": { tier: "signed-in", pattern: "/sync/shares/:shareId/log", body: MAX_BODY_BYTES },
  "share-discussion": { tier: "handler", pattern: "/sync/shares/:shareId/discussion" },
  "share-discussion-activity": {
    tier: "handler",
    pattern: "/sync/shares/:shareId/discussion/activity",
  },
  "share-discussion-moderation": { tier: "handler", pattern: "/sync/shares/:shareId/discussion/*" },
  "share-presence": { tier: "signed-in", pattern: "/sync/shares/:shareId/presence" },
  "share-blob": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/blobs/:sha256",
    body: MAX_BODY_BYTES,
  },
  "share-proposals": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/proposals",
    body: MAX_BODY_BYTES,
  },
  "share-proposal-withdraw": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/proposals/:proposalId/withdraw",
  },
  "share-collection-writes": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/collection-writes",
    streams: true,
  },
  "share-canvas-moves": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/canvas-moves",
    body: MAX_CANVAS_MOVES_BODY_BYTES,
  },
  "share-automation-presses": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/automation-presses",
    body: (_, url) => automationPressBodyBytes(url),
  },
  "account-operation": {
    tier: "handler",
    pattern: "/sync/:workspaceId/ops/:operation",
    body: (route) => accountOperationMaxBodyBytes(route.operation),
    streams: true,
  },
  dataset: {
    tier: "bearer",
    pattern: "/sync/:workspaceId/datasets/*",
    body: (route) => Math.max(datasetRequestBytes(route.action, true), DEFAULT_BODY_BYTES),
    streams: (route, method) =>
      (route.action === "import" || route.action === "upload") && method === "POST",
  },
  "dataset-replica": {
    tier: "bearer",
    pattern: "/sync/:workspaceId/datasets/:datasetId/replica/:action",
    body: (route) => datasetReplicaRequestBytes(route.action),
  },
  "automation-presses": {
    tier: "bearer",
    pattern: "/sync/:workspaceId/automation-presses/*",
    body: AUTOMATION_PRESS_MAX_BODY_BYTES,
  },
  "automation-server": {
    tier: "bearer",
    pattern: "/sync/:workspaceId/automation-server/:action",
    body: AUTOMATION_SERVER_MAX_BODY_BYTES,
  },
  // A release carries the Group handover, so it takes more.
  "automation-host": {
    tier: "bearer",
    pattern: "/sync/:workspaceId/automation-host/*",
    body: (route) =>
      route.action === "release"
        ? AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES
        : AUTOMATION_HOST_MAX_BODY_BYTES,
  },
  "owner-collection-writes": {
    tier: "owner",
    pattern: "/sync/:workspaceId/collection-writes/:grantId",
  },
  "owner-app-responses": { tier: "bearer", pattern: "/sync/:workspaceId/app-responses/:grantId" },
  "owner-app-users": { tier: "bearer", pattern: "/sync/:workspaceId/app-users/*" },
  "owner-app-publication": { tier: "bearer", pattern: "/sync/:workspaceId/app-publications/*" },
  "held-documents": { tier: "bearer", pattern: "/sync/:workspaceId/held-documents/*" },
  "live-pauses": { tier: "bearer", pattern: "/sync/:workspaceId/live-pauses/*" },
  "live-notes": { tier: "bearer", pattern: "/sync/:workspaceId/live-notes/*" },
  "blob-have": { tier: "owner", pattern: "/sync/:workspaceId/blobs/have" },
  blob: { tier: "owner", pattern: "/sync/:workspaceId/blobs/:sha256", body: MAX_BODY_BYTES },
  "large-files": { tier: "owner", pattern: "/sync/:workspaceId/files" },
  "large-file": { tier: "owner", pattern: "/sync/:workspaceId/files/:sha256" },
  gc: { tier: "owner", pattern: "/sync/:workspaceId/maintenance/gc" },
  log: { tier: "owner", pattern: "/sync/:workspaceId/log", body: MAX_BODY_BYTES },
  "log-coordinate": { tier: "owner", pattern: "/sync/:workspaceId/log/:originId/:originSeq" },
  bootstrap: { tier: "owner", pattern: "/sync/:workspaceId/bootstrap" },
  epoch: { tier: "owner", pattern: "/sync/:workspaceId/epoch" },
  presence: { tier: "owner", pattern: "/sync/:workspaceId/presence" },
  "owner-only-threads": { tier: "owner", pattern: "/sync/:workspaceId/owner-only-threads" },
  keys: { tier: "owner", pattern: "/sync/:workspaceId/keys" },
  "workspace-secrets": { tier: "desktop-owner", pattern: "/sync/:workspaceId/secrets" },
  "workspace-secret": {
    tier: "desktop-owner",
    pattern: "/sync/:workspaceId/secrets/:name",
    body: WORKSPACE_SECRET_MAX_BODY_BYTES,
  },
  "workspace-http-approvals": {
    tier: "desktop-owner",
    pattern: "/sync/:workspaceId/webhooks/http-approvals",
    body: MAX_HTTP_APPROVAL_BODY_BYTES,
  },
  "workspace-outbound-dispatch": {
    tier: "desktop-owner",
    pattern: "/sync/:workspaceId/webhooks/outbound-dispatch",
    body: MAX_OUTBOUND_DISPATCH_BODY_BYTES,
  },
  "incoming-webhook": { tier: "handler", pattern: "/sync/hooks/:token", streams: onPost },
  "workspace-webhooks": {
    tier: "desktop-owner",
    pattern: "/sync/:workspaceId/webhooks",
    body: MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES,
  },
  "workspace-webhook": {
    tier: "desktop-owner",
    pattern: "/sync/:workspaceId/webhooks/:webhookId",
    body: MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES,
  },
  "workspace-webhook-rotate": {
    tier: "desktop-owner",
    pattern: "/sync/:workspaceId/webhooks/:webhookId/rotate",
    body: MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES,
  },
  "share-link-agents": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/:workspaceId/shares/:shareId/links/:grantId/agents",
  },
  "share-link-agent-disconnect": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/:workspaceId/shares/:shareId/links/:grantId/agents/:connectionId/disconnect",
  },
  "share-copy": {
    tier: "signed-in",
    shareManaged: true,
    pattern: "/sync/:workspaceId/shares/:shareId/grants/:grantId/copy",
  },
  "shares-create": {
    tier: "owner",
    pattern: "/sync/:workspaceId/shares",
    body: SHARE_PATHS_BODY_BYTES,
  },
  "share-link-create-atomic": {
    tier: "owner",
    issuesLink: true,
    pattern: "/sync/:workspaceId/shares/links",
    body: SHARE_PATHS_BODY_BYTES,
  },
  "share-link-create": {
    tier: "owner",
    shareManaged: true,
    issuesLink: true,
    pattern: "/sync/:workspaceId/shares/:shareId/links",
  },
  "workspace-proposals": { tier: "owner", pattern: "/sync/:workspaceId/proposals" },
  "workspace-proposal": { tier: "owner", pattern: "/sync/:workspaceId/proposals/:proposalId" },
  "workspace-proposal-op": {
    tier: "owner",
    pattern: "/sync/:workspaceId/proposals/:proposalId/ops/:opIndex",
  },
  "workspace-proposal-settle": {
    tier: "owner",
    pattern: "/sync/:workspaceId/proposals/:proposalId/:decision",
  },
  ...MESSAGE_DELETE_ROUTE_DECLARATIONS,
  ...BROWSER_WORKSPACES_ROUTE_DECLARATIONS,
  ...CANVAS_SHARE_ROUTE_DECLARATIONS,
} as const satisfies RelayRouteDeclarations<SyncRelayRoute>;

/** The declaration of a parsed route. Each entry takes its own route, so the parsed one fits it. */
export function relayRouteDeclaration(route: SyncRelayRoute): RelayRouteDeclaration {
  return RELAY_ROUTES[route.route] as RelayRouteDeclaration;
}

function parsed(url: URL): SyncRelayRoute | undefined {
  try {
    return parseRoute({ url: url.href });
  } catch {
    return undefined;
  }
}

/** Body caps the server's config sets. A live route whose budget isn't set takes the cap of the path's parse. */
export interface LiveBodyBudgets {
  /** Live tickets and the link live routes: the named live transport's request limit. */
  readonly liveTransport?: number;
  /** Desktop and member admission and the named browser session routes. */
  readonly browserSession?: number;
}

/** What a live path declares about itself, for everything that reads it before its handler runs. */
export interface LiveRouteDeclaration {
  /** The raw pathname, matched exactly. Absent for the live-host routes, whose path names a workspace. */
  readonly path?: string;
  /** The pattern the request log counts it under. */
  readonly pattern: string;
  /** The largest body its handler reads: bytes, or the budget that sets it. */
  readonly body?: number | keyof LiveBodyBudgets;
  /** An oversized body answers 404, like a request the route refuses. A link route's opaque refusal comes first. */
  readonly oversized?: "not-found";
}

const ticket = { body: "liveTransport", oversized: "not-found" } as const;
const admission = { body: "browserSession", oversized: "not-found" } as const;
const link = { body: "liveTransport" } as const;
// The enrollment routes read at most 16 KiB.
const enrollment = { body: 16 * 1024 } as const;
const exact = <
  const P extends string,
  const D extends Omit<LiveRouteDeclaration, "path" | "pattern">,
>(
  path: P,
  declaration: D,
) => ({ path, pattern: path, ...declaration });

/**
 * Paths the relay matches by raw pathname before `parseRoute`: the live
 * session routes, and the named browser session routes the application
 * answers. Any other spelling of the path, such as a trailing slash, an
 * encoded character, or a workspace called `live`, takes its parse.
 */
export const LIVE_ROUTES = {
  "live-host": { pattern: "/sync/:workspaceId/live-host", ...enrollment },
  "live-host-kept-edits": { pattern: "/sync/:workspaceId/live-host/kept-edits", ...enrollment },
  "live-host-journal": { pattern: "/sync/:workspaceId/live-host/journal", ...enrollment },
  "personal-document": exact(PERSONAL_LIVE_DOCUMENT_PATH, {
    body: PERSONAL_LIVE_DOCUMENT_MAX_BODY_BYTES,
  }),
  "personal-tickets": exact("/sync/live/personal-tickets", ticket),
  "named-tickets": exact("/sync/live/named-tickets", ticket),
  "desktop-open": exact("/sync/live/desktop-open", admission),
  "desktop-ready": exact("/sync/live/desktop-ready", admission),
  "link-tickets": exact("/sync/live/link-tickets", link),
  "link-session": exact("/sync/live/link-session", link),
  "link-document": exact("/sync/live/link-document", link),
  "link-document-state": exact("/sync/live/link-document-state", link),
  "named-sessions": exact("/sync/live/named-sessions", admission),
  "named-sessions-resolve": exact("/sync/live/named-sessions/resolve", admission),
  "named-chat-messages": {
    path: "/sync/named-chat/messages",
    pattern: "/sync/named-chat/*",
    body: "browserSession",
  },
} as const satisfies Record<string, LiveRouteDeclaration>;

export type LiveRouteName = keyof typeof LIVE_ROUTES;

/** Every live route's handler. One that answers undefined isn't served by this relay. */
export type LiveRouteHandlers = Record<
  LiveRouteName,
  (request: Request) => Promise<Response> | undefined
>;

const LIVE_PATHS: ReadonlyMap<string, LiveRouteName> = new Map(
  Object.entries(LIVE_ROUTES).flatMap(([name, declaration]: [string, LiveRouteDeclaration]) =>
    declaration.path ? [[declaration.path, name as LiveRouteName]] : [],
  ),
);

/** The live route a raw pathname names, if any. */
export function parseLiveRoute(pathname: string): LiveRouteName | undefined {
  if (isServiceHostEnrollmentPath(pathname))
    return pathname.endsWith("/kept-edits")
      ? "live-host-kept-edits"
      : pathname.endsWith("/journal")
        ? "live-host-journal"
        : "live-host";
  return LIVE_PATHS.get(pathname);
}

const LIVE_DECLARATIONS: Readonly<Record<LiveRouteName, LiveRouteDeclaration>> = LIVE_ROUTES;

/** How the adapter answers a body past its cap: a link's opaque refusal, a 404, or a 413 that names the limit. */
export function oversizedBodyAnswer(url: URL): "opaque-link-refusal" | "not-found" | "too-large" {
  if (isLinkEndpointPath(url.pathname)) return "opaque-link-refusal";
  const live = parseLiveRoute(url.pathname);
  return live && LIVE_DECLARATIONS[live].oversized === "not-found" ? "not-found" : "too-large";
}

/**
 * The largest body a request's handler reads. The adapter refuses a larger one
 * before the handler runs. A live route takes its own cap, or its budget's.
 * Paths outside both tables, such as a hosted replica's feed, keep the
 * largest cap and bound their own bodies.
 */
export function maxRequestBodyBytes(url: URL, budgets: LiveBodyBudgets = {}): number {
  const live = parseLiveRoute(url.pathname);
  const liveBody = live && LIVE_DECLARATIONS[live].body;
  const liveBytes = typeof liveBody === "string" ? budgets[liveBody] : liveBody;
  if (liveBytes !== undefined) return liveBytes;
  const route = parsed(url);
  if (!route) return MAX_BODY_BYTES;
  const { body = DEFAULT_BODY_BYTES } = relayRouteDeclaration(route);
  return typeof body === "number" ? body : body(route, url);
}

/** Whether a request's body streams to its handler. Classified by the same parse as dispatch, so every spelling of the path streams. */
export function streamsRequestBody(url: URL, method: string): boolean {
  if (url.pathname === NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH && method === "POST") return true;
  const route = parsed(url);
  const streams = route && relayRouteDeclaration(route).streams;
  return streams === true || (typeof streams === "function" && streams(route!, method));
}
