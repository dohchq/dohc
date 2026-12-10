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

/** What a parsed route declares about itself, for everything that reads it before its handler runs. */
export interface RelayRouteDeclaration<R extends { route: string } = SyncRelayRoute> {
  /** The pattern the request log counts it under. Ids are placeholders; a tail that can hold more than one id is `*`. */
  readonly pattern: string;
  /** The largest body its handler reads, which the adapter refuses past before the handler runs. 256 KiB when absent. */
  readonly body?: number | ((route: R) => number);
  /** Whether its handler authenticates before it reads the body, and bounds the body's size and receipt time itself. */
  readonly streams?: true | ((route: R, method: string) => boolean);
}

/** One declaration per route of `routes`, each typed by its own route. */
export type RelayRouteDeclarations<R extends { route: string }> = {
  readonly [K in R["route"]]: RelayRouteDeclaration<Extract<R, { route: K }>>;
};

// Headroom over the blob cap so a maximal valid blob PUT still passes.
const MAX_BODY_BYTES = MAX_BLOB_BYTES + 1024 * 1024;
const DEFAULT_BODY_BYTES = 256 * 1024;
// Up to 100 paths of up to 1,024 characters each.
const SHARE_PATHS_BODY_BYTES = 1024 * 1024;
const onPost = (_route: unknown, method: string) => method === "POST";

export const RELAY_ROUTES = {
  "internal-work-reference": { pattern: "/sync/internal/work-references" },
  "share-work-references": { pattern: "/sync/shares/:shareId/work-references" },
  "work-reference": { pattern: "/sync/work-references/:reference" },
  "work-references": { pattern: "/sync/:workspaceId/work-references" },
  "link-app-publication": { pattern: "/sync/link/app-publications/*" },
  // Its handler reserves the link's bytes before reading, so the body arrives first.
  "link-app-collection": {
    pattern: "/sync/link/app-publications/:publicationId/collection",
    body: APP_COLLECTION_REQUEST_BYTES,
  },
  "app-backend": {
    pattern: "/sync/:scope/app-publications/:publicationId/backend/*",
    body: (route) =>
      route.workspaceId !== undefined && route.action === "invoke"
        ? APP_BACKEND_BULK_LIMITS.requestBytes
        : route.action === "upload"
          ? APP_BACKEND_UPLOAD_REQUEST_BYTES
          : DEFAULT_BODY_BYTES,
  },
  "link-exchange": { pattern: "/sync/link-exchange", body: LINK_EXCHANGE_MAX_BODY_BYTES },
  "link-refresh": { pattern: "/sync/link-refresh", body: LINK_EXCHANGE_MAX_BODY_BYTES },
  "link-handoff": { pattern: "/sync/link-handoff" },
  "link-redeem": { pattern: "/sync/link-redeem" },
  "agent-authorizations": { pattern: "/sync/link/agent-authorizations/*" },
  "agent-chat": { pattern: "/sync/link/agent-chat/:action" },
  "personal-agent-tools": {
    pattern: "/sync/link/personal-agent/:action",
    streams: (route) => route.action === "collection-writes",
  },
  "agent-clients": { pattern: "/sync/link/agent-clients" },
  "agent-token": { pattern: "/sync/link/agent-token" },
  "agent-introspect": { pattern: "/sync/link/agent-introspect" },
  "link-share": { pattern: "/sync/link/share" },
  "link-current": { pattern: "/sync/link/current" },
  "link-log": { pattern: "/sync/link/log" },
  "link-discussion": { pattern: "/sync/link/discussion" },
  "link-discussion-activity": { pattern: "/sync/link/discussion/activity" },
  "link-collection-writes": { pattern: "/sync/link/collection-writes", streams: true },
  "link-chat-channels": { pattern: "/sync/link/chat/channels" },
  "link-chat-messages": { pattern: "/sync/link/chat/messages" },
  "link-blob": { pattern: "/sync/link/blobs/:sha256" },
  workspaces: { pattern: "/sync/workspaces" },
  "workspace-name": { pattern: "/sync/workspaces/:workspaceId/name" },
  "chat-runners": { pattern: "/sync/workspaces/:workspaceId/runners" },
  "chat-wakes": { pattern: "/sync/wakes" },
  "chat-wake": { pattern: "/sync/wakes/:wakeId/:action" },
  "personal-agents": { pattern: "/sync/personal-agents" },
  "personal-agent": { pattern: "/sync/personal-agents/:agentId/:action" },
  "account-sessions": { pattern: "/sync/account/sessions" },
  "account-session-revoke": { pattern: "/sync/account/sessions/:sessionId/revoke" },
  "account-workspaces": {
    pattern: "/sync/account/workspaces",
    body: ACCOUNT_WORKSPACE_MAX_BODY_BYTES,
  },
  "account-workspace": {
    pattern: "/sync/account/workspaces/:workspaceId",
    body: ACCOUNT_WORKSPACE_MAX_BODY_BYTES,
  },
  "account-workspace-last-seen": {
    pattern: "/sync/account/workspaces/:workspaceId/last-seen",
    body: LAST_SEEN_MAX_BODY_BYTES,
  },
  notices: { pattern: "/sync/notices" },
  "notice-marks": { pattern: "/sync/notices/marks", streams: onPost },
  "shares-list": { pattern: "/sync/shares" },
  "named-dataset": {
    pattern: "/sync/shares/:shareId/datasets/*",
    body: (route) =>
      route.action === "upload" ? APP_BACKEND_UPLOAD_REQUEST_BYTES : DEFAULT_BODY_BYTES,
  },
  share: { pattern: "/sync/shares/:shareId" },
  "share-access": { pattern: "/sync/shares/:shareId/access" },
  "share-move-path": { pattern: "/sync/shares/:shareId/move-path" },
  "share-undo": { pattern: "/sync/shares/:shareId/undo" },
  "share-leave": { pattern: "/sync/shares/:shareId/leave" },
  "share-revoke": { pattern: "/sync/shares/:shareId/revoke" },
  "share-link-rotate": { pattern: "/sync/shares/:shareId/links/:grantId/rotate" },
  "share-link-retune": { pattern: "/sync/shares/:shareId/links/:grantId/retune" },
  "share-grant-promote": { pattern: "/sync/shares/:shareId/grants/:grantId/promote" },
  "share-grant-retune": { pattern: "/sync/shares/:shareId/grants/:grantId/retune" },
  "share-grant-revoke": { pattern: "/sync/shares/:shareId/grants/:grantId/revoke" },
  "share-grant-invitation-email": {
    pattern: "/sync/shares/:shareId/grants/:grantId/invitation-email",
  },
  "share-log": { pattern: "/sync/shares/:shareId/log", body: MAX_BODY_BYTES },
  "share-discussion": { pattern: "/sync/shares/:shareId/discussion" },
  "share-discussion-activity": { pattern: "/sync/shares/:shareId/discussion/activity" },
  "share-discussion-moderation": { pattern: "/sync/shares/:shareId/discussion/*" },
  "share-presence": { pattern: "/sync/shares/:shareId/presence" },
  "share-blob": { pattern: "/sync/shares/:shareId/blobs/:sha256", body: MAX_BODY_BYTES },
  "share-proposals": { pattern: "/sync/shares/:shareId/proposals", body: MAX_BODY_BYTES },
  "share-proposal-withdraw": { pattern: "/sync/shares/:shareId/proposals/:proposalId/withdraw" },
  "share-collection-writes": { pattern: "/sync/shares/:shareId/collection-writes", streams: true },
  "share-automation-presses": {
    pattern: "/sync/shares/:shareId/automation-presses",
    body: AUTOMATION_PRESS_MAX_BODY_BYTES,
  },
  "account-operation": {
    pattern: "/sync/:workspaceId/ops/:operation",
    body: (route) => accountOperationMaxBodyBytes(route.operation),
    streams: true,
  },
  dataset: {
    pattern: "/sync/:workspaceId/datasets/*",
    body: (route) => Math.max(datasetRequestBytes(route.action, true), DEFAULT_BODY_BYTES),
    streams: (route, method) => route.action === "import" && method === "POST",
  },
  "dataset-replica": {
    pattern: "/sync/:workspaceId/datasets/:datasetId/replica/:action",
    body: (route) => datasetReplicaRequestBytes(route.action),
  },
  "automation-presses": {
    pattern: "/sync/:workspaceId/automation-presses/*",
    body: AUTOMATION_PRESS_MAX_BODY_BYTES,
  },
  "automation-server": {
    pattern: "/sync/:workspaceId/automation-server/:action",
    body: AUTOMATION_SERVER_MAX_BODY_BYTES,
  },
  // A release carries the Group handover, so it takes more.
  "automation-host": {
    pattern: "/sync/:workspaceId/automation-host/*",
    body: (route) =>
      route.action === "release"
        ? AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES
        : AUTOMATION_HOST_MAX_BODY_BYTES,
  },
  "owner-collection-writes": { pattern: "/sync/:workspaceId/collection-writes/:grantId" },
  "owner-app-responses": { pattern: "/sync/:workspaceId/app-responses/:grantId" },
  "owner-app-publication": { pattern: "/sync/:workspaceId/app-publications/*" },
  "member-apps": {
    pattern: "/sync/:workspaceId/member-apps/*",
    body: (route) => (route.action === "apps" ? MEMBER_APP_UPLOAD_BYTES : DEFAULT_BODY_BYTES),
    streams: (route, method) => route.action === "apps" && method === "POST",
  },
  "held-documents": { pattern: "/sync/:workspaceId/held-documents/*" },
  "live-pauses": { pattern: "/sync/:workspaceId/live-pauses/*" },
  "live-notes": { pattern: "/sync/:workspaceId/live-notes/*" },
  "blob-have": { pattern: "/sync/:workspaceId/blobs/have" },
  blob: { pattern: "/sync/:workspaceId/blobs/:sha256", body: MAX_BODY_BYTES },
  gc: { pattern: "/sync/:workspaceId/maintenance/gc" },
  log: { pattern: "/sync/:workspaceId/log", body: MAX_BODY_BYTES },
  "log-coordinate": { pattern: "/sync/:workspaceId/log/:originId/:originSeq" },
  bootstrap: { pattern: "/sync/:workspaceId/bootstrap" },
  epoch: { pattern: "/sync/:workspaceId/epoch" },
  presence: { pattern: "/sync/:workspaceId/presence" },
  keys: { pattern: "/sync/:workspaceId/keys" },
  "workspace-secrets": { pattern: "/sync/:workspaceId/secrets" },
  "workspace-secret": {
    pattern: "/sync/:workspaceId/secrets/:name",
    body: WORKSPACE_SECRET_MAX_BODY_BYTES,
  },
  "workspace-http-approvals": {
    pattern: "/sync/:workspaceId/webhooks/http-approvals",
    body: MAX_HTTP_APPROVAL_BODY_BYTES,
  },
  "workspace-outbound-dispatch": {
    pattern: "/sync/:workspaceId/webhooks/outbound-dispatch",
    body: MAX_OUTBOUND_DISPATCH_BODY_BYTES,
  },
  "incoming-webhook": { pattern: "/sync/hooks/:token", streams: onPost },
  "workspace-webhooks": {
    pattern: "/sync/:workspaceId/webhooks",
    body: MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES,
  },
  "workspace-webhook": {
    pattern: "/sync/:workspaceId/webhooks/:webhookId",
    body: MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES,
  },
  "workspace-webhook-rotate": {
    pattern: "/sync/:workspaceId/webhooks/:webhookId/rotate",
    body: MAX_INCOMING_WEBHOOK_ADMIN_BODY_BYTES,
  },
  "share-link-agents": { pattern: "/sync/:workspaceId/shares/:shareId/links/:grantId/agents" },
  "share-link-agent-disconnect": {
    pattern: "/sync/:workspaceId/shares/:shareId/links/:grantId/agents/:connectionId/disconnect",
  },
  "share-copy": { pattern: "/sync/:workspaceId/shares/:shareId/grants/:grantId/copy" },
  "shares-create": { pattern: "/sync/:workspaceId/shares", body: SHARE_PATHS_BODY_BYTES },
  "share-link-create-atomic": {
    pattern: "/sync/:workspaceId/shares/links",
    body: SHARE_PATHS_BODY_BYTES,
  },
  "share-link-create": { pattern: "/sync/:workspaceId/shares/:shareId/links" },
  "workspace-proposals": { pattern: "/sync/:workspaceId/proposals" },
  "workspace-proposal": { pattern: "/sync/:workspaceId/proposals/:proposalId" },
  "workspace-proposal-op": { pattern: "/sync/:workspaceId/proposals/:proposalId/ops/:opIndex" },
  "workspace-proposal-settle": { pattern: "/sync/:workspaceId/proposals/:proposalId/:decision" },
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
