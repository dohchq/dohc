import type { Actor } from "@dohc/workspace-contracts";
import type { Pool } from "pg";
import type { WorkspaceAuth } from "./betterAuth";
import type { SignInTurns } from "./signInTurns";

/** An actor, and the sign-in its request was validated under when the resolver knows it. */
export type SignedInActor = Actor & {
  signIn?: { sessionId: string; clientKind: SessionKind };
};

export type ResolveActor = (
  request: Request,
  workspaceId: string,
) => SignedInActor | Promise<SignedInActor>;

// The caller supplies a validated session. Identity comes from its user,
// and the downstream authorization check enforces workspace membership.
export function actorFromSession(session: { user: { id: string } }, workspaceId: string): Actor {
  return { userId: session.user.id, workspaceId };
}

// Thrown shape the API layer maps to a 401 — statusForError keys on `code`.
export class UnauthorizedError extends Error {
  readonly statusCode = 401;
  readonly code = "unauthorized";
  constructor() {
    super("unauthorized");
  }
}

/**
 * What kind of sign-in created a session. The server records it in the same
 * insert that creates the session, and nothing changes it afterwards. It names
 * what the owner approved, not the hardware that holds the token.
 */
export type SessionKind = "phone" | "desktop" | "browser";

/** The session's recorded kind. A session without a known kind is refused. */
export function sessionKindOf(session: { session: { clientKind?: unknown } }): SessionKind {
  const kind = session.session.clientKind;
  if (kind === "phone" || kind === "desktop" || kind === "browser") return kind;
  throw new UnauthorizedError();
}

/** The request's validated session. With `turns`, the check waits for its account's turn. */
async function checkedSession(auth: WorkspaceAuth, request: Request, turns?: SignInTurns) {
  const check = () => auth.api.getSession({ headers: request.headers });
  const session = await (turns ? turns.forRequest(request, check) : check());
  if (!session) throw new UnauthorizedError();
  return session;
}

// The production ResolveActor: identity comes only from a validated Better
// Auth session (Bearer token from the desktop's device-flow login, or a
// browser cookie) — never from client-supplied ids. Workspace MEMBERSHIP is
// enforced downstream by the backend's authz (assertWorkspaceMember), which
// consumes the Actor this returns. A phone session reaches no workspace route:
// the phone works only through the account routes.
export function createSessionActorResolver(auth: WorkspaceAuth, turns?: SignInTurns): ResolveActor {
  return async (request, workspaceId) => {
    const session = await checkedSession(auth, request, turns);
    const clientKind = sessionKindOf(session);
    if (clientKind === "phone") throw new UnauthorizedError();
    return {
      ...actorFromSession(session, workspaceId),
      signIn: { sessionId: session.session.id, clientKind },
    };
  };
}

/** The account and the one sign-in a request was validated under. */
export interface AccountSession {
  userId: string;
  sessionId: string;
  expiresAtMs: number;
  clientKind: SessionKind;
  displayName?: string;
}

export type ResolveAccountSession = (request: Request) => Promise<AccountSession>;

// State bound to a sign-in, such as a browser's push subscription, ends with
// it: signing out or in again gives a different session id.
export function accountSessionFrom(session: {
  user: { id: string; name?: string };
  session: { id: string; userId: string; expiresAt: Date | string | number; clientKind?: unknown };
}): AccountSession {
  const expiresAtMs = new Date(session.session.expiresAt).getTime();
  if (
    session.session.userId !== session.user.id ||
    !session.session.id ||
    !Number.isSafeInteger(expiresAtMs)
  ) {
    throw new UnauthorizedError();
  }
  return {
    userId: session.user.id,
    sessionId: session.session.id,
    expiresAtMs,
    clientKind: sessionKindOf(session),
    ...(typeof session.user.name === "string" ? { displayName: session.user.name } : {}),
  };
}

/** Refuses a phone session, like every resolver a route gets by default. */
export function createAccountSessionResolver(
  auth: WorkspaceAuth,
  turns?: SignInTurns,
): ResolveAccountSession {
  const resolve = createPhoneCapableAccountSessionResolver(auth, turns);
  return async (request) => {
    const session = await resolve(request);
    if (session.clientKind === "phone") throw new UnauthorizedError();
    return session;
  };
}

/**
 * Also accepts a phone session. Only the account routes the phone uses take
 * this resolver; every other route gets one that refuses phones.
 */
export function createPhoneCapableAccountSessionResolver(
  auth: WorkspaceAuth,
  turns?: SignInTurns,
): ResolveAccountSession {
  return async (request) => accountSessionFrom(await checkedSession(auth, request, turns));
}

/** One of an account's sign-ins as its owner may see it. It never carries the session token. */
export interface AccountSessionSummary {
  sessionId: string;
  createdAtMs: number;
  /** The client's user agent when it signed in; null when it sent none. */
  userAgent: string | null;
  /** What signed in, as the server recorded it. Null when the row's kind is not one the server issues. */
  clientKind: SessionKind | null;
}

export interface AccountSessions {
  /** The account's unexpired sessions, newest first. */
  list(userId: string): Promise<AccountSessionSummary[]>;
  /**
   * Deletes one of the account's unexpired sessions while the caller's own is
   * still current, and returns when the deleted session would have expired.
   * Null when either is missing, expired, or another account's. Ending a
   * sign-in other than the caller's also deletes the account's unused device
   * codes, so one approved on a lost device can't sign it back in.
   */
  revoke(input: {
    userId: string;
    callerSessionId: string;
    sessionId: string;
  }): Promise<number | null>;
  /** Whether the account's phone sign-in `sessionId` exists and is unexpired, read afresh for `request` on every call. */
  phoneSessionIsCurrent(
    input: { userId: string; sessionId: string },
    request: Request,
  ): Promise<boolean>;
  /**
   * The sessions among these IDs that still exist, read from the table with no
   * cache, expired ones included. A session missing from the map was deleted.
   */
  read(sessionIds: readonly string[]): Promise<Map<string, StoredAccountSession>>;
}

/** A session as the table holds it now. */
export interface StoredAccountSession {
  userId: string;
  expiresAtMs: number;
  /** Null when the row's kind is not one the server issues. */
  clientKind: SessionKind | null;
}

const storedKind = (kind: string): SessionKind | null =>
  kind === "phone" || kind === "desktop" || kind === "browser" ? kind : null;

// Reads Better Auth's session table directly, because its own list returns every session's token.
export function createPostgresAccountSessions(pool: Pool, turns?: SignInTurns): AccountSessions {
  return {
    async list(userId) {
      const read = () =>
        pool.query<{
          id: string;
          createdAt: Date;
          userAgent: string | null;
          clientKind: string;
        }>(
          'select "id", "createdAt", "userAgent", "clientKind" from "session" where "userId" = $1 and "expiresAt" > now() order by "createdAt" desc, "id"',
          [userId],
        );
      const result = await (turns ? turns.read(read) : read());
      return result.rows.map((row) => ({
        sessionId: row.id,
        createdAtMs: row.createdAt.getTime(),
        userAgent: row.userAgent || null,
        clientKind: storedKind(row.clientKind),
      }));
    },
    async revoke({ userId, callerSessionId, sessionId }) {
      const result = await pool.query<{ expiresAt: Date }>(
        `with ended as (
            delete from "session" where "id" = $1 and "userId" = $2 and "expiresAt" > now()
            and exists (select 1 from "session" where "id" = $3 and "userId" = $2 and "expiresAt" > now())
            returning "id", "expiresAt"),
          codes as (
            delete from "deviceCode" where "userId" = $2 and exists (select 1 from ended where "id" <> $3))
          select "expiresAt" from ended`,
        [sessionId, userId, callerSessionId],
      );
      return result.rows[0]?.expiresAt.getTime() ?? null;
    },
    async phoneSessionIsCurrent({ userId, sessionId }, request) {
      const read = () =>
        pool.query(
          `select 1 from "session" where "id" = $1 and "userId" = $2 and "clientKind" = 'phone' and "expiresAt" > now()`,
          [sessionId, userId],
        );
      const result = await (turns ? turns.forAccount(userId, request, read) : read());
      return result.rowCount === 1;
    },
    async read(sessionIds) {
      if (sessionIds.length === 0) return new Map();
      const read = () =>
        pool.query<{ id: string; userId: string; expiresAt: Date; clientKind: string }>(
          'select "id", "userId", "expiresAt", "clientKind" from "session" where "id" = any($1::text[])',
          [sessionIds],
        );
      const result = await (turns ? turns.read(read) : read());
      return new Map(
        result.rows.map((row) => [
          row.id,
          {
            userId: row.userId,
            expiresAtMs: row.expiresAt.getTime(),
            clientKind: storedKind(row.clientKind),
          },
        ]),
      );
    },
  };
}
