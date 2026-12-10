import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_UPLOAD_REQUEST_BYTES,
} from "@dohc/security-contract/app-backend";
import { APP_COLLECTION_REQUEST_BYTES } from "@dohc/security-contract/app-publication";
import { LAST_SEEN_MAX_BODY_BYTES } from "@dohc/workspace-contracts/last-seen";
import {
  AUTOMATION_HOST_MAX_BODY_BYTES,
  AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES,
  AUTOMATION_PRESS_MAX_BODY_BYTES,
} from "@dohc/workspace-contracts/relay";
import { accountOperationMaxBodyBytes } from "./accountOperationRoutes";
import { ACCOUNT_WORKSPACE_MAX_BODY_BYTES } from "./accountWorkspaceRoutes";
import { AUTOMATION_SERVER_MAX_BODY_BYTES } from "./automationServerRoutes";
import { datasetReplicaRequestBytes } from "./datasetReplicaRoutes";
import { datasetRequestBytes } from "./datasetRoutes";
import { DIRECT_MESSAGE_ROUTE_DECLARATIONS } from "./directMessageRoutes";
import { MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES } from "./incomingWebhookRoutes";
import { LINK_EXCHANGE_MAX_BODY_BYTES } from "./linkCredentialRoutes";
import { MEMBER_APP_UPLOAD_BYTES } from "./memberAppRoutes";
import {
  MAX_HTTP_APPROVAL_BODY_BYTES,
  MAX_OUTBOUND_DISPATCH_BODY_BYTES,
} from "./outboundWebhookRoutes";
import { parseRoute, type SyncRelayRoute } from "./relayRoute";
import { MAX_BLOB_BYTES } from "./wireLimits";
import { WORKSPACE_MEMBER_ROUTE_DECLARATIONS } from "./workspaceMemberRoutes";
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
  readonly body?: number | ((route: R) => number);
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
  "app-backend": {
    tier: "handler",
    pattern: "/sync/:scope/app-publications/:publicationId/backend/*",
    body: (route) =>
      route.workspaceId !== undefined && route.action === "invoke"
        ? APP_BACKEND_BULK_LIMITS.requestBytes
        : route.action === "upload"
          ? APP_BACKEND_UPLOAD_REQUEST_BYTES
          : DEFAULT_BODY_BYTES,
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
  "chat-wakes": { tier: "handler", pattern: "/sync/wakes" },
  "chat-wake": { tier: "handler", pattern: "/sync/wakes/:wakeId/:action" },
  "personal-agents": { tier: "handler", pattern: "/sync/personal-agents" },
  "personal-agent": { tier: "handler", pattern: "/sync/personal-agents/:agentId/:action" },
  "account-sessions": { tier: "handler", pattern: "/sync/account/sessions" },
  "account-session-revoke": {
    tier: "handler",
    pattern: "/sync/account/sessions/:sessionId/revoke",
  },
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
    body: (route) =>
      route.action === "upload" ? APP_BACKEND_UPLOAD_REQUEST_BYTES : DEFAULT_BODY_BYTES,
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
  "share-automation-presses": {
    tier: "signed-in",
    pattern: "/sync/shares/:shareId/automation-presses",
    body: AUTOMATION_PRESS_MAX_BODY_BYTES,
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
    streams: (route, method) => route.action === "import" && method === "POST",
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
  "owner-app-publication": { tier: "bearer", pattern: "/sync/:workspaceId/app-publications/*" },
  "member-apps": {
    tier: "handler",
    pattern: "/sync/:workspaceId/member-apps/*",
    body: (route) => (route.action === "apps" ? MEMBER_APP_UPLOAD_BYTES : DEFAULT_BODY_BYTES),
    streams: (route, method) => route.action === "apps" && method === "POST",
  },
  "held-documents": { tier: "bearer", pattern: "/sync/:workspaceId/held-documents/*" },
  "live-pauses": { tier: "bearer", pattern: "/sync/:workspaceId/live-pauses/*" },
  "live-notes": { tier: "bearer", pattern: "/sync/:workspaceId/live-notes/*" },
  "blob-have": { tier: "owner", pattern: "/sync/:workspaceId/blobs/have" },
  blob: { tier: "owner", pattern: "/sync/:workspaceId/blobs/:sha256", body: MAX_BODY_BYTES },
  gc: { tier: "owner", pattern: "/sync/:workspaceId/maintenance/gc" },
  log: { tier: "owner", pattern: "/sync/:workspaceId/log", body: MAX_BODY_BYTES },
  "log-coordinate": { tier: "owner", pattern: "/sync/:workspaceId/log/:originId/:originSeq" },
  bootstrap: { tier: "owner", pattern: "/sync/:workspaceId/bootstrap" },
  epoch: { tier: "owner", pattern: "/sync/:workspaceId/epoch" },
  presence: { tier: "owner", pattern: "/sync/:workspaceId/presence" },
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
  ...WORKSPACE_MEMBER_ROUTE_DECLARATIONS,
  ...DIRECT_MESSAGE_ROUTE_DECLARATIONS,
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

/**
 * The largest body a request's handler reads. The adapter refuses a larger one
 * before the handler runs. Paths outside `parseRoute`, such as a hosted
 * replica's feed and the live session routes, keep the largest cap and bound
 * their own bodies.
 */
export function maxRequestBodyBytes(url: URL): number {
  const route = parsed(url);
  if (!route) return MAX_BODY_BYTES;
  const { body = DEFAULT_BODY_BYTES } = relayRouteDeclaration(route);
  return typeof body === "number" ? body : body(route);
}

/** Whether a request's body streams to its handler. Classified by the same parse as dispatch, so every spelling of the path streams. */
export function streamsRequestBody(url: URL, method: string): boolean {
  const route = parsed(url);
  const streams = route && relayRouteDeclaration(route).streams;
  return streams === true || (typeof streams === "function" && streams(route!, method));
}
