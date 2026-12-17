import type { BinaryLike } from "node:crypto";
import type {
  AccountSession,
  ResolveAccountSession,
  ResolveActor,
} from "@dohc/workspace-auth/session";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { errorResponse, notFound, RelayError, relayError } from "./errors";
import { intakeAllows, intakeWorkspaceOf } from "./intakeScope";
import { parseRoute, type SyncRelayRoute } from "./relayRoute";
import { RELAY_ROUTES, relayRouteDeclaration, type CallerTier } from "./relayRoutes";
import { SYNC_RELAY_REQUEST_LOG } from "./requestLog";
import { parseStoredAnyShareSelectorJson } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import { workspaceIsDeleted } from "./storage/accountDeletion";

export type RelayRouteName = SyncRelayRoute["route"];
export type RelayRouteOf<K extends RelayRouteName> = Extract<SyncRelayRoute, { route: K }>;
type TierOf<K extends RelayRouteName> = (typeof RELAY_ROUTES)[K]["tier"];

export type Actor = Awaited<ReturnType<ResolveActor>>;

export interface DesktopOwner {
  readonly session: AccountSession;
  /** Refuses unless the same desktop session still owns the workspace. */
  recheck(): Promise<void>;
}

type CallerOf<T extends CallerTier> = T extends "handler"
  ? undefined
  : T extends "desktop-owner"
    ? DesktopOwner
    : Actor;

export type RelayRouteHandler<K extends RelayRouteName> = (
  request: Request,
  route: RelayRouteOf<K>,
  caller: CallerOf<TierOf<K>>,
) => Promise<Response> | Response;

/** Every parsed route's handler. Undefined means this server doesn't serve the route, so it answers 404. */
export type RelayRouteHandlers = {
  [K in RelayRouteName]:
    | ((
        request: Request,
        route: RelayRouteOf<K>,
        caller: CallerOf<TierOf<K>>,
      ) => Promise<Response> | Response)
    | undefined;
};

export interface RelayCallers {
  /** The account behind a cookie or a Bearer credential. Not its standing in the workspace. */
  signedIn(request: Request, route: SyncRelayRoute): ReturnType<ResolveActor>;
  /**
   * The account behind a Bearer credential, never a cookie. Not its standing in
   * the workspace. Dispatch refuses an account resolved for another workspace.
   */
  bearer(request: Request, workspaceId: string): ReturnType<ResolveActor>;
  desktopOwner(request: Request, workspaceId: string): Promise<DesktopOwner>;
  /** The only owner check in dispatch. */
  owns(workspaceId: string, userId: string): boolean;
  grantedWorkspaceShare(shareId: string, userId: string): boolean;
  /** The intake workspace the request reaches, or null. */
  intakeWorkspace(request: Request, route: SyncRelayRoute): string | null;
  readonly issuesLinks: boolean;
}

export function createRelayCallers({
  storage,
  resolveActor,
  resolveDesktopSession,
  issuesLinks,
  linkKey,
}: {
  storage: SyncRelayStorage;
  resolveActor: ResolveActor;
  resolveDesktopSession: ResolveAccountSession | undefined;
  issuesLinks: boolean;
  linkKey?: BinaryLike;
}): RelayCallers {
  const owns = (workspaceId: string, userId: string) =>
    storage.workspaces.isOwnedBy(workspaceId, userId);
  return {
    signedIn: (request, route) =>
      resolveActor(request, "workspaceId" in route ? (route.workspaceId ?? "") : ""),
    bearer(request, workspaceId) {
      const authorization = request.headers.get("authorization");
      if (request.headers.has("cookie") || !/^Bearer [^\s]+$/.test(authorization ?? ""))
        throw notFound();
      return resolveActor(
        new Request(request.url, {
          headers: { authorization: authorization! },
          signal: request.signal,
        }),
        workspaceId,
      );
    },
    async desktopOwner(request, workspaceId) {
      if (!resolveDesktopSession) throw notFound();
      const authorize = async () => {
        const session = await bearerAccountSession(storage, resolveDesktopSession, request);
        if (session.clientKind !== "desktop") throw notFound();
        if (workspaceIsDeleted(storage, workspaceId) || !owns(workspaceId, session.userId)) {
          throw notFound();
        }
        return session;
      };
      const session = await authorize();
      return {
        session,
        async recheck() {
          const current = await authorize();
          if (current.userId !== session.userId || current.sessionId !== session.sessionId) {
            throw notFound();
          }
        },
      };
    },
    owns,
    grantedWorkspaceShare(shareId, userId) {
      const stored = storage.getShare(shareId);
      const selector =
        stored?.granterUserId === userId
          ? parseStoredAnyShareSelectorJson(stored.selectorJson)
          : null;
      return !!selector && "kind" in selector && selector.kind === "workspace";
    },
    intakeWorkspace: (request, route) => intakeWorkspaceOf(storage, linkKey, request, route),
    issuesLinks,
  };
}

/**
 * Parses the request's route, marks it in the request log, lets through the
 * caller its tier names, and runs its handler with that caller. A stranger is
 * refused exactly like a workspace that doesn't exist.
 */
export function createRelayDispatch(
  callers: RelayCallers,
  handlers: RelayRouteHandlers,
): (request: Request) => Promise<Response> {
  // Each tier awaits its caller once, so a handler starts in the same tick it
  // did before routes shared this dispatcher. Long-poll waiters rely on that.
  return async (request) => {
    const route = parseRoute(request);
    SYNC_RELAY_REQUEST_LOG.mark(request, RELAY_ROUTES[route.route].pattern);
    const handler = handlers[route.route] as
      | ((request: Request, route: SyncRelayRoute, caller: unknown) => Promise<Response> | Response)
      | undefined;
    if (!handler) throw notFound();
    // An intake workspace serves only its own routes, checked once the tier has
    // authenticated. A handler authenticates its own callers.
    const closedToIntake = () => {
      if (!intakeAllows(route) && callers.intakeWorkspace(request, route) !== null)
        throw notFound();
    };
    const declaration = relayRouteDeclaration(route);
    // Only the workspace owner's own request hears which limit it reached.
    const asOwner = async (run: () => Promise<Response> | Response) => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof RelayError && error.limit)
          return errorResponse(error, { owner: true });
        throw error;
      }
    };
    if (declaration.tier === "handler") {
      closedToIntake();
      return await handler(request, route, undefined);
    }
    const { workspaceId } = route as { workspaceId: string };
    if (declaration.tier === "desktop-owner") {
      const owner = await callers.desktopOwner(request, workspaceId);
      closedToIntake();
      return await asOwner(() => handler(request, route, owner));
    }
    if (declaration.tier === "bearer") {
      const actor = await callers.bearer(request, workspaceId);
      if (actor.workspaceId !== workspaceId) throw notFound();
      // On an intake, only its owner signs in to the routes it serves.
      const intake = callers.intakeWorkspace(request, route);
      if (intake !== null && (!intakeAllows(route) || !callers.owns(intake, actor.userId)))
        throw notFound();
      return callers.owns(workspaceId, actor.userId)
        ? await asOwner(() => handler(request, route, actor))
        : await handler(request, route, actor);
    }
    const actor = await callers.signedIn(request, route);
    closedToIntake();
    if (declaration.issuesLink && request.method === "POST" && !callers.issuesLinks) {
      throw notFound();
    }
    if (
      declaration.shareManaged &&
      callers.grantedWorkspaceShare((route as { shareId: string }).shareId, actor.userId)
    ) {
      throw relayError("workspace_share_managed");
    }
    if (declaration.tier === "owner" && !callers.owns(workspaceId, actor.userId)) throw notFound();
    // A new workspace's claimant is its owner.
    return route.route === "workspaces" ||
      (typeof workspaceId === "string" && callers.owns(workspaceId, actor.userId))
      ? await asOwner(() => handler(request, route, actor))
      : await handler(request, route, actor);
  };
}
