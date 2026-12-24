import { randomBytes } from "node:crypto";
import {
  BROWSER_ACCOUNT_DEVICE_REMOVE_ROUTE,
  isAccountSessionId,
  type BrowserAccountDeviceRemoved,
  type BrowserAccountDevices,
} from "@dohc/security-contract/account-devices";
import { isRecord } from "@dohc/workspace-core/records";
import { jsonResponse, readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import {
  UnauthorizedError,
  type AccountSession,
  type AccountSessions,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import type { AccountFeedWaits } from "./accountFeed";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { notFound, RelayError, relayError } from "./errors";
import { admitBrowserCaller } from "./namedCollectionsRoute";
import { accountIsFenced } from "./storage/accountDeletion";
import type { SyncRelayStorage } from "./storage";
import type { OwnerLiveSockets } from "./namedLiveRoutes";

export type AccountSessionRoute =
  | { route: "account-sessions" }
  | { route: "account-session-revoke"; sessionId: string };

/**
 * How long a revoke's fence holds before the account server answers. The
 * answer replaces it with the session's own expiry, or removes it. A revoke
 * that throws, or a relay that stops mid-revoke, leaves it until then.
 */
const REVOKE_FENCE_MS = 10 * 60_000;

/** A client sends its user agent with no length limit, so the list shows this many characters of it. */
export const ACCOUNT_SESSION_CLIENT_MAX_CHARS = 256;

/** Parses `/sync/account/sessions/...` after its first two segments. */
export function parseAccountSessionRoute(parts: readonly string[]): AccountSessionRoute {
  if (parts.length === 3) return { route: "account-sessions" };
  // An ID Better Auth could not have made answers like a session this account does not have.
  if (parts.length !== 5 || parts[4] !== "revoke" || !isAccountSessionId(parts[3]))
    throw notFound();
  return { route: "account-session-revoke", sessionId: parts[3] };
}

interface AccountSessionOptions {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  sessions: AccountSessions;
  limiter?: Pick<TokenBucketLimiter, "allow">;
  feedWaits: Pick<AccountFeedWaits, "wakeAccount">;
  nowMs: () => number;
  sockets: Pick<OwnerLiveSockets, "stopSession">;
  /** Runs once a session is revoked, or may have been. */
  revoked?(userId: string, sessionId: string): void;
}

// Counted apart from the sign-in's other requests, so a busy device can still sign itself or another one out.
const limiterKey = (sessionId: string) => `sessions:${sessionId}`;

/**
 * What both callers below answer, for a sign-in they admitted. No answer carries a session token. A session another
 * account holds answers exactly as one that does not exist.
 */
function accountSessionAnswers(options: AccountSessionOptions) {
  const { storage, sessions } = options;
  type Caller = Pick<AccountSession, "userId" | "sessionId">;
  return {
    async revoke(caller: Caller, sessionId: string) {
      // Registrations stop before the session goes, so a lookup already in flight can't bind after it.
      const fence = {
        userId: caller.userId,
        sessionId,
        attemptId: randomBytes(16).toString("base64url"),
      };
      storage.fencePushSession({ ...fence, expiresAtMs: options.nowMs() + REVOKE_FENCE_MS });
      // The store deletes the row only while the caller's own session is current. Revoking that session signs it out.
      // If this throws, the delete may still have landed, so the fence stays until its own expiry.
      const revokedExpiresAtMs = await sessions
        .revoke({
          userId: caller.userId,
          callerSessionId: caller.sessionId,
          sessionId,
        })
        .catch((error: unknown) => {
          // Its live connections end too. They come back only if the session is still there.
          options.sockets.stopSession(caller.userId, sessionId);
          options.feedWaits.wakeAccount(caller.userId);
          options.revoked?.(caller.userId, sessionId);
          throw error;
        });
      if (revokedExpiresAtMs === null) {
        storage.settlePushSessionFence({ ...fence, revokedExpiresAtMs });
        throw notFound();
      }
      // Its live connections end before the answer, first, since nothing here can fail. A feed held under it checks
      // it now, instead of at the end of its hold.
      options.sockets.stopSession(caller.userId, sessionId);
      options.feedWaits.wakeAccount(caller.userId);
      // A revoked session's alerts end before the answer, with every delivery queued for them.
      storage.settlePushSessionFence({ ...fence, revokedExpiresAtMs });
      options.revoked?.(caller.userId, sessionId);
      return { ok: true, sessionId } as const;
    },
    async list(caller: Caller) {
      const listed = await sessions.list(caller.userId);
      // The list is one snapshot. If the caller's session is missing from it, the caller was signed out meanwhile.
      if (!listed.some((session) => session.sessionId === caller.sessionId))
        throw new UnauthorizedError();
      if (accountIsFenced(storage, caller.userId)) throw notFound();
      return {
        ok: true as const,
        sessions: listed.map((session) => ({
          sessionId: session.sessionId,
          createdAtMs: session.createdAtMs,
          client:
            session.userAgent === null
              ? null
              : [...session.userAgent].slice(0, ACCOUNT_SESSION_CLIENT_MAX_CHARS).join(""),
          kind: session.clientKind,
          current: session.sessionId === caller.sessionId,
        })),
      };
    },
  };
}

/** An account's sign-ins, and ending one of them, for its phone and its computer. Only a Bearer session reaches them. */
export function createAccountSessionRoutes(options: AccountSessionOptions) {
  const answers = accountSessionAnswers(options);
  return async function respondToAccountSessions(
    request: Request,
    route: AccountSessionRoute,
  ): Promise<Response> {
    if (request.method !== (route.route === "account-sessions" ? "GET" : "POST"))
      throw relayError("method_not_allowed");
    const caller = await bearerAccountSession(
      options.storage,
      options.resolveAccountSession,
      request,
    );
    if (options.limiter && !options.limiter.allow(limiterKey(caller.sessionId), options.nowMs())) {
      throw new RelayError(
        "server_busy",
        "This sign-in is asking faster than your server answers. Try again shortly.",
      );
    }
    return jsonResponse(
      route.route === "account-session-revoke"
        ? await answers.revoke(caller, route.sessionId)
        : await answers.list(caller),
    );
  };
}

const MAX_BROWSER_REQUEST_BYTES = 1024;

/**
 * The same list and removal for a browser signed in on share-web, the only account settings a cookie reaches. It takes
 * a `browser` session alone, forwarded with share-web's Origin and exchange key and no Authorization. An ended sign-in
 * answers 401, so the page can ask for a new one. Everything else it refuses answers 404.
 */
export function createBrowserAccountDevicesRoute(
  options: AccountSessionOptions & {
    limiter: Pick<TokenBucketLimiter, "allow">;
    publicOrigin: string;
    hasExchangeKey(request: Request): boolean;
  },
) {
  const answers = accountSessionAnswers(options);
  const { limiter } = options;
  const admission = {
    ...options,
    limiter: {
      allow: (sessionId: string, nowMs: number) => limiter.allow(limiterKey(sessionId), nowMs),
    },
  };
  return async function respondToBrowserAccountDevices(request: Request): Promise<Response> {
    const { caller } = await admitBrowserCaller(request, admission, true, "unauthorized");
    const input: unknown = await readBoundedJson(
      request,
      MAX_BROWSER_REQUEST_BYTES,
      request.signal,
    ).catch(() => {
      throw notFound();
    });
    const removing = new URL(request.url).pathname === BROWSER_ACCOUNT_DEVICE_REMOVE_ROUTE;
    if (!isRecord(input) || Object.keys(input).join() !== (removing ? "sessionId" : ""))
      throw notFound();
    let body: BrowserAccountDevices | BrowserAccountDeviceRemoved;
    if (removing) {
      if (!isAccountSessionId(input.sessionId)) throw notFound();
      body = { ...(await answers.revoke(caller, input.sessionId)), accountId: caller.userId };
    } else body = { ...(await answers.list(caller)), accountId: caller.userId };
    return jsonResponse(body, 200, { "cache-control": "private, no-store" });
  };
}
