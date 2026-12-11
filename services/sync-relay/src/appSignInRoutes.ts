import type { PublicEditRelease } from "@dohc/security-contract";
import type { AppPublicationLimits } from "@dohc/security-contract/app-publication";
import { LINK_SECRET_PATTERN } from "@dohc/security-contract/wire-patterns";
import type { TokenBucketLimiter } from "@dohc/service-http";
import { AppSignInInputError, type AppAuth } from "@dohc/workspace-auth/appAuth";
import { badRequest, notFound, relayError } from "./errors";
import { hashLinkProfileSecret, type ValidatedLinkCapability } from "./linkSecurity";
import type { SyncRelayStorage } from "./storage";

export type LinkAppSignInRoute = {
  route: "link-app-sign-in";
  publicationId: string;
  step: "code" | "verify" | "session" | "sign-out";
};
/** The owner's list of the people signed in to a share's apps, or one of them. */
export type OwnerAppUsersRoute = {
  route: "owner-app-users";
  workspaceId: string;
  shareId: string;
  appUserId?: string;
};
export const APP_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const APP_SIGN_IN_BODY_BYTES = 1024;
/** Share-web's header for a visitor's app session. Only share-web, with its exchange key, may send it. */
export const APP_USER_SESSION_HEADER = "x-dohc-app-user-session";
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * A share-link visitor's sign-in to the apps on that link. The scope is the link's share, so one sign-in covers the
 * apps its owner shared together, and a session never reaches another share or workspace.
 */
export function createAppSignIn(options: {
  storage: SyncRelayStorage;
  appAuth?: AppAuth;
  /** Whether this relay can email codes. Without it, sessions still resolve and end. */
  emails: boolean;
  limits?: AppPublicationLimits;
  linkKey: string | Uint8Array;
  publicEditRelease?: PublicEditRelease;
  nowMs(): number;
  /** Share-web, with its exchange key, carrying a visitor's link capability. */
  fromShareWeb(request: Request): boolean;
  requireLinkRead(
    request: Request,
    capabilityLimiter: TokenBucketLimiter,
    grantLimiter: TokenBucketLimiter,
  ): { capability: ValidatedLinkCapability };
  capabilityLimiter: TokenBucketLimiter;
  grantLimiter: TokenBucketLimiter;
}) {
  const { storage, appAuth } = options;
  const sessionToken = (request: Request) => {
    const token = request.headers.get(APP_USER_SESSION_HEADER);
    if (token === null) return null;
    if (!appAuth || !SESSION_TOKEN.test(token) || !options.fromShareWeb(request)) throw notFound();
    return token;
  };
  const scopeOf = (shareId: string) => {
    const share = storage.getShare(shareId);
    if (!share) throw notFound();
    return {
      workspaceId: share.workspaceId,
      appScopeId: share.shareId,
      owner: share.granterUserId,
    };
  };
  return {
    /** The visitor's app user id for a backend call, or undefined when signed out or expired. */
    async appUserOf(
      request: Request,
      capability: ValidatedLinkCapability,
    ): Promise<string | undefined> {
      const token = sessionToken(request);
      if (token === null) return undefined;
      const { workspaceId, appScopeId } = scopeOf(capability.shareId);
      // A database failure throws, so it answers 503 instead of signing the visitor out.
      return (await appAuth!.resolveSession({ workspaceId, appScopeId, token }))?.appUserId;
    },

    async respond(request: Request, route: LinkAppSignInRoute): Promise<Response> {
      if (!options.limits || !options.fromShareWeb(request)) throw notFound();
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const { capability } = options.requireLinkRead(
        request,
        options.capabilityLimiter,
        options.grantLimiter,
      );
      const profileSecret = request.headers.get("x-dohc-link-profile-secret");
      if (profileSecret === null || !LINK_SECRET_PATTERN.test(profileSecret)) throw notFound();
      // Only a live app on this link can sign anyone in. A replaced version answers for its successor.
      const app = storage.authorizeLinkAppPublication({
        publicationId: route.publicationId,
        capabilityHash: capability.session.capabilityHash,
        profileTokenHash: hashLinkProfileSecret(profileSecret, options.linkKey),
        limits: options.limits,
        publicEditRelease: options.publicEditRelease,
        nowMs: options.nowMs(),
      });
      const { workspaceId, appScopeId, owner } = scopeOf(app.shareId);
      const scope = { workspaceId, appScopeId };
      // Only once the link may open the app, so a stranger learns nothing about this server.
      const unavailable = !app.descriptor.signIn
        ? "This app doesn't sign people in."
        : !appAuth || (route.step === "code" && !options.emails)
          ? "This dohc server can't sign people in to apps."
          : null;
      if (unavailable !== null || !appAuth)
        return Response.json(
          { code: "app_sign_in_unavailable", message: unavailable },
          { status: 409 },
        );
      if (route.step === "session" || route.step === "sign-out") {
        const token = sessionToken(request);
        if (token === null) throw notFound();
        if (route.step === "sign-out") {
          await appAuth.signOut({ ...scope, token });
          return new Response(null, { status: 204 });
        }
        return Response.json({ user: await appAuth.resolveSession({ ...scope, token }) });
      }
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const keys = body && typeof body === "object" ? Object.keys(body).sort().join() : "";
      if (keys !== (route.step === "code" ? "email" : "code,email"))
        throw relayError("bad_request", "An app sign-in needs an email address and a code.");
      const clientAddress = request.headers.get("x-dohc-relay-client-ip") ?? "";
      try {
        if (route.step === "code") {
          const sent = await appAuth.sendCode({
            ...scope,
            ownerUserId: owner,
            email: String(body!.email),
            clientAddress,
          });
          return sent.ok ? Response.json({ ok: true }) : Response.json(sent, { status: 429 });
        }
        const signedIn = await appAuth.verifyCode({
          ...scope,
          email: String(body!.email),
          code: String(body!.code),
          clientAddress,
        });
        if (signedIn.ok) {
          const { ok: _ok, ...session } = signedIn;
          return Response.json(session);
        }
        return Response.json(signedIn, {
          status: signedIn.code === "APP_SIGN_IN_LIMITED" ? 429 : 400,
        });
      } catch (error) {
        if (!(error instanceof AppSignInInputError)) throw error;
        return Response.json(
          { ok: false, code: "APP_SIGN_IN_INPUT", message: error.message },
          { status: 400 },
        );
      }
    },

    /** Lists the people signed in to a share's apps for its owner, or removes one. */
    async respondToOwner(
      request: Request,
      route: OwnerAppUsersRoute,
      ownerUserId: string,
    ): Promise<Response> {
      const share = storage.getShare(route.shareId);
      if (
        !share ||
        share.workspaceId !== route.workspaceId ||
        share.granterUserId !== ownerUserId ||
        !storage.workspaces.isOwnedBy(route.workspaceId, ownerUserId)
      )
        throw notFound();
      // A server that can't sign people in to apps has no one to list or remove.
      const scope = { workspaceId: route.workspaceId, appScopeId: route.shareId };
      if (route.appUserId !== undefined) {
        if (request.method !== "DELETE") throw relayError("method_not_allowed");
        const removed =
          !!appAuth && (await appAuth.removeUser({ ...scope, appUserId: route.appUserId }));
        return Response.json({ removed });
      }
      if (request.method !== "GET") throw relayError("method_not_allowed");
      const query = new URL(request.url).searchParams;
      for (const key of query.keys())
        if (!["afterAppUserId", "limit"].includes(key) || query.getAll(key).length !== 1)
          throw badRequest("Invalid app user selection.");
      const limit = Number(query.get("limit") ?? 100);
      const after = query.get("afterAppUserId") ?? undefined;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (after && !APP_USER_ID.test(after))
      )
        throw badRequest("Invalid app user selection.");
      const page = appAuth
        ? await appAuth.listUsers({ ...scope, afterAppUserId: after, limit })
        : { users: [] };
      return Response.json(page, { headers: { "cache-control": "private, no-store" } });
    },
  };
}
