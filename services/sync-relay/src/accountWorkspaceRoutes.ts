import { jsonResponse, type TokenBucketLimiter } from "@dohc/service-http";
import type { AccountSession, ResolveAccountSession } from "@dohc/workspace-auth/session";
import { parseWorkspaceLastSeenCursor } from "@dohc/workspace-contracts/last-seen";
import { conditionalJsonResponse } from "./conditionalJson";
import { badRequest, notFound, RelayError, relayError } from "./errors";
import { parseWorkspaceId, readJsonObject } from "./requestInputs";
import { accountIsFenced } from "./storage/accountDeletion";
import type { SyncRelayStorage } from "./storage";
import type { OwnerLiveSockets } from "./namedLiveRoutes";

export type AccountWorkspaceRoute =
  | { route: "account-open-questions" }
  | { route: "account-workspaces" }
  | { route: "account-workspace"; workspaceId: string }
  | { route: "account-workspace-last-seen"; workspaceId: string };

/** A "Show on phone" change is one small object. */
export const ACCOUNT_WORKSPACE_MAX_BODY_BYTES = 1024;

/** Parses `/sync/account/...` after its first two segments. */
export function parseAccountRoute(parts: readonly string[]): AccountWorkspaceRoute {
  if (parts[2] === "open-questions" && parts.length === 3)
    return { route: "account-open-questions" };
  if (parts[2] !== "workspaces") throw notFound();
  if (parts.length === 3) return { route: "account-workspaces" };
  if (parts.length === 4) {
    // An ID that cannot be a workspace answers as one this account does not own.
    try {
      return { route: "account-workspace", workspaceId: parseWorkspaceId(parts[3]) };
    } catch {
      throw notFound();
    }
  }
  if (parts.length === 5 && parts[4] === "last-seen") {
    try {
      return { route: "account-workspace-last-seen", workspaceId: parseWorkspaceId(parts[3]) };
    } catch {
      throw notFound();
    }
  }
  throw notFound();
}

/**
 * The signed-in account behind a request's Bearer session. A cookie is
 * refused, so a page in a browser can never act with the person's sign-in,
 * and so is a fenced account.
 */
export async function bearerAccountSession(
  storage: SyncRelayStorage,
  resolveAccountSession: ResolveAccountSession,
  request: Request,
): Promise<AccountSession> {
  const authorization = request.headers.get("authorization");
  if (request.headers.has("cookie") || !/^Bearer [^\s]+$/.test(authorization ?? ""))
    throw notFound();
  const session = await resolveAccountSession(
    new Request(request.url, {
      headers: { authorization: authorization! },
      signal: request.signal,
    }),
  );
  if (accountIsFenced(storage, session.userId)) throw notFound();
  return session;
}

/**
 * The workspaces a signed-in account owns, and whether each shows on its
 * phones, and, for a phone, the open questions its own agents asked in them.
 * Only a Bearer session reaches them. A workspace the account doesn't own
 * answers exactly as one that does not exist.
 */
export function createAccountWorkspaceRoutes(options: {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  sockets: Pick<OwnerLiveSockets, "stopPhoneWorkspace">;
  /** Runs once a workspace stops showing on the person's phone. */
  hidden?(userId: string, workspaceId: string): void;
  /** Whether this server can perform owner file lifecycle writes through ServerCopies. */
  fileWritesAvailable?(): boolean;
  limiter?: TokenBucketLimiter;
  nowMs?: () => number;
}) {
  const { storage } = options;
  const nowMs = options.nowMs ?? (() => Date.now());
  const sessionOf = (request: Request) =>
    bearerAccountSession(storage, options.resolveAccountSession, request);
  const account = async (request: Request) => (await sessionOf(request)).userId;

  return async function respondToAccountWorkspaces(
    request: Request,
    route: AccountWorkspaceRoute,
  ): Promise<Response> {
    if (route.route === "account-open-questions") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      const caller = await sessionOf(request);
      if (caller.clientKind !== "phone") throw notFound();
      if (options.limiter && !options.limiter.allow(caller.sessionId, nowMs())) {
        throw new RelayError(
          "server_busy",
          "This sign-in is asking faster than your server answers. Try again shortly.",
        );
      }
      // Nothing is awaited between the sign-in's check and the answer.
      return jsonResponse({ ok: true, ...storage.listOpenQuestions(caller.userId) }, 200, {
        "cache-control": "private, no-store",
      });
    }
    if (route.route === "account-workspace-last-seen") {
      if (request.method !== "GET" && request.method !== "PUT") {
        throw relayError("method_not_allowed");
      }
      const caller = await sessionOf(request);
      if (options.limiter && !options.limiter.allow(caller.sessionId, nowMs())) {
        throw new RelayError(
          "server_busy",
          "This sign-in is asking faster than your server answers. Try again shortly.",
        );
      }
      if (request.method === "GET") {
        const result = storage.getWorkspaceLastSeen({
          userId: caller.userId,
          workspaceId: route.workspaceId,
        });
        if (!result.found) throw notFound();
        return jsonResponse({
          ok: true,
          workspaceId: route.workspaceId,
          cursor: result.cursor,
        });
      }
      if (!storage.workspaces.isOwnedBy(route.workspaceId, caller.userId)) throw notFound();
      const body = await readJsonObject(request);
      const keys = Object.keys(body);
      if (keys.length !== 1 || keys[0] !== "cursor") {
        throw badRequest("the body must be exactly { cursor }");
      }
      const parsed = parseWorkspaceLastSeenCursor(body.cursor);
      if (!parsed.ok) throw badRequest(parsed.reason);
      // Reading the body waited, so recheck session identity and workspace access before writing.
      const current = await sessionOf(request);
      if (current.sessionId !== caller.sessionId || current.userId !== caller.userId) {
        throw notFound();
      }
      const merged = storage.mergeWorkspaceLastSeen({
        userId: caller.userId,
        workspaceId: route.workspaceId,
        cursor: parsed.cursor,
        nowMs: nowMs(),
      });
      if (merged === null) throw notFound();
      return jsonResponse({
        ok: true,
        workspaceId: route.workspaceId,
        cursor: merged,
      });
    }
    if (route.route === "account-workspaces") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      const userId = await account(request);
      const fileWritesAvailable = options.fileWritesAvailable?.() ?? false;
      return conditionalJsonResponse(request, {
        ok: true,
        workspaces: storage.listAccountWorkspaces(userId).map((workspace) => {
          const writes =
            fileWritesAvailable &&
            workspace.role === "owner" &&
            workspace.showOnPhone &&
            workspace.canOpen;
          return {
            ...workspace,
            fileWritesAvailable: writes,
            // Older servers have no captureInboxPhoto and can't list deleted pages or a page's
            // earlier versions, so a phone offers each only where this says so.
            ...(writes && {
              photoCaptureAvailable: true,
              deletedFilesAvailable: true,
              pageVersionsAvailable: true,
            }),
          };
        }),
      });
    }
    if (request.method !== "PATCH") throw relayError("method_not_allowed");
    const userId = await account(request);
    if (!storage.workspaces.isOwnedBy(route.workspaceId, userId)) throw notFound();
    const body = await readJsonObject(request);
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "showOnPhone" || typeof body.showOnPhone !== "boolean") {
      throw badRequest("the body must be exactly { showOnPhone: boolean }");
    }
    // Reading the body waited, so the sign-in and the workspace's ownership are checked again.
    if (
      (await account(request)) !== userId ||
      !storage.setShowOnPhone({
        userId,
        workspaceId: route.workspaceId,
        showOnPhone: body.showOnPhone,
      })
    ) {
      throw notFound();
    }
    // Turning it off ends the person's phone pages and apps in the workspace before the answer.
    if (!body.showOnPhone) {
      options.sockets.stopPhoneWorkspace(userId, route.workspaceId);
      options.hidden?.(userId, route.workspaceId);
    }
    return jsonResponse({
      ok: true,
      workspaceId: route.workspaceId,
      showOnPhone: body.showOnPhone,
    });
  };
}
