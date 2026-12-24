import { createRequestLog } from "@dohc/service-http";
import { AUTOMATION_REPLICA_BEARER_PREFIX } from "./automationReplicaCredential";
import { LIVE_ROUTES, parseLiveRoute, RELAY_ROUTES, type LiveRouteName } from "./relayRoutes";

// Routes answered before or around the route parser, besides the live routes: in main.ts and at the top of dispatch.
export const RELAY_ENTRY_PATTERNS = [
  "/internal/account-deletion",
  "/internal/account-plans",
  "/internal/sign-up-invite",
  "/internal/app-publications/changes",
  "/internal/app-publications/:publicationId/files/:sha256",
  "/ready",
  "/health",
  "/sync/live/named-documents",
  "/sync/live/named-collections",
  "/sync/live/named-collection-attachment/upload",
  "/sync/live/named-collection-attachment/read",
  "/sync/live/named-canvases",
  "/sync/live/named-account-devices",
  "/sync/live/named-account-devices/remove",
  "/sync/named-chat/*",
  "/sync/push/*",
  // Service-to-service replication, which a bearer kind selects.
  "replication",
] as const;

export const SYNC_RELAY_REQUEST_LOG = createRequestLog("sync-relay", [
  ...Object.values(RELAY_ROUTES).map((route) => route.pattern),
  ...Object.values(LIVE_ROUTES).map((route) => route.pattern),
  ...RELAY_ENTRY_PATTERNS,
]);

type RelayEntryPattern =
  | (typeof RELAY_ENTRY_PATTERNS)[number]
  | (typeof LIVE_ROUTES)[LiveRouteName]["pattern"];
// relay.ts answers these before relayHandler and marks them in their own branches.
const MARKED_IN_MAIN: ReadonlySet<string> = new Set([
  "/internal/account-deletion",
  "/internal/account-plans",
  "/internal/sign-up-invite",
  "/internal/app-publications/changes",
  "/ready",
  "/health",
]);
const LITERAL_ENTRIES: ReadonlySet<string> = new Set(
  RELAY_ENTRY_PATTERNS.filter(
    (pattern) => pattern.startsWith("/") && !/[:*]/u.test(pattern) && !MARKED_IN_MAIN.has(pattern),
  ),
);

/** The pattern of a route relayHandler answers before dispatch parses one, in relayHandler's own order: the bearer first. */
export function relayEntryPattern(
  authorization: string | null,
  pathname: string,
): RelayEntryPattern | undefined {
  if (
    authorization?.startsWith("Bearer dohc-service-v1.") ||
    authorization?.startsWith(`Bearer ${AUTOMATION_REPLICA_BEARER_PREFIX}`)
  )
    return "replication";
  const live = parseLiveRoute(pathname);
  if (live) return LIVE_ROUTES[live].pattern;
  if (pathname.startsWith("/sync/named-chat/")) return "/sync/named-chat/*";
  if (pathname.startsWith("/sync/push/")) return "/sync/push/*";
  return LITERAL_ENTRIES.has(pathname) ? (pathname as RelayEntryPattern) : undefined;
}
