import { createRequestLog } from "@dohc/service-http";
import { AUTOMATION_REPLICA_BEARER_PREFIX } from "./automationReplicaCredential";
import { isServiceHostEnrollmentPath } from "./serviceHostEnrollmentRoutes";
import { RELAY_ROUTES } from "./relayRoutes";

// Routes answered before or around the route parser: in main.ts and at the top of dispatch.
export const RELAY_ENTRY_PATTERNS = [
  "/internal/account-deletion",
  "/internal/sign-up-invite",
  "/ready",
  "/health",
  "/sync/:workspaceId/live-host",
  "/sync/:workspaceId/live-host/kept-edits",
  "/sync/:workspaceId/live-host/journal",
  "/sync/live/personal-document",
  "/sync/live/named-tickets",
  "/sync/live/desktop-open",
  "/sync/live/desktop-ready",
  "/sync/live/member-open",
  "/sync/live/member-ready",
  "/sync/live/link-tickets",
  "/sync/live/link-session",
  "/sync/live/link-document",
  "/sync/live/named-sessions",
  "/sync/live/named-sessions/resolve",
  "/sync/live/named-documents",
  "/sync/live/named-collections",
  "/sync/named-chat/*",
  "/sync/push/*",
  // Service-to-service replication, which a bearer kind selects.
  "replication",
] as const;

export const SYNC_RELAY_REQUEST_LOG = createRequestLog("sync-relay", [
  ...Object.values(RELAY_ROUTES).map((route) => route.pattern),
  ...RELAY_ENTRY_PATTERNS,
]);

type RelayEntryPattern = (typeof RELAY_ENTRY_PATTERNS)[number];
// main.ts answers these four before relayHandler and marks them in their own branches.
const MARKED_IN_MAIN: ReadonlySet<string> = new Set([
  "/internal/account-deletion",
  "/internal/sign-up-invite",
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
  if (isServiceHostEnrollmentPath(pathname))
    return pathname.endsWith("/kept-edits")
      ? "/sync/:workspaceId/live-host/kept-edits"
      : pathname.endsWith("/journal")
        ? "/sync/:workspaceId/live-host/journal"
        : "/sync/:workspaceId/live-host";
  if (pathname.startsWith("/sync/named-chat/")) return "/sync/named-chat/*";
  if (pathname.startsWith("/sync/push/")) return "/sync/push/*";
  return LITERAL_ENTRIES.has(pathname) ? (pathname as RelayEntryPattern) : undefined;
}
