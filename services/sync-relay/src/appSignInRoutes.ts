import type { PublicEditRelease } from "@dohc/security-contract";
import type { AppPublicationLimits } from "@dohc/security-contract/app-publication";
import { LINK_SECRET_PATTERN } from "@dohc/security-contract/wire-patterns";
import type { TokenBucketLimiter } from "@dohc/service-http";
import { AppSignInInputError, type AppAuth } from "@dohc/workspace-auth/appAuth";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import { badRequest, notFound, relayError } from "./errors";
import { serverLogLine } from "./serverLogWords";
import { hashLinkProfileSecret, type ValidatedLinkCapability } from "./linkSecurity";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";

export type LinkAppSignInRoute = {
  route: "link-app-sign-in";
  publicationId: string;
  step: "code" | "verify" | "session" | "sign-out" | "account";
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
  /** Share-web, with its exchange key, carrying a visitor's link capability (no cookie). */
  fromShareWeb(request: Request): boolean;
  /** Narrow cookie exception strictly for 1-click "Continue as <name>" on `/sign-in/account`. */
  fromShareWebForAccount?(request: Request): boolean;
  resolveAccountSession?: ResolveAccountSession;
  lookupVerifiedUserEmail?: (userId: string) => Promise<string | null> | string | null;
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
  // A sign-in that can't be read answers busy, never signed out.
  const appUser = (scope: { workspaceId: string; appScopeId: string }, token: string) =>
    appAuth!.resolveSession({ ...scope, token }).catch((error: unknown) => {
      console.error("[sync-relay] An app sign-in could not be read.", serverLogLine(error));
      throw relayError("server_busy");
    });
  return {
    /** The visitor's app user id for a backend call, or undefined when signed out or expired. */
    async appUserOf(
      request: Request,
      capability: ValidatedLinkCapability,
    ): Promise<string | undefined> {
      const token = sessionToken(request);
      if (token === null) return undefined;
      const { workspaceId, appScopeId } = scopeOf(capability.shareId);
      return (await appUser({ workspaceId, appScopeId }, token))?.appUserId;
    },

    async respond(request: Request, route: LinkAppSignInRoute): Promise<Response> {
      const admittedOrigin =
        route.step === "account"
          ? Boolean(options.fromShareWebForAccount?.(request))
          : options.fromShareWeb(request);
      if (!options.limits || !admittedOrigin) throw notFound();
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const { capability } = options.requireLinkRead(
        request,
        options.capabilityLimiter,
        options.grantLimiter,
      );
      const profileSecret = request.headers.get("x-dohc-link-profile-secret");
      if (profileSecret === null || !LINK_SECRET_PATTERN.test(profileSecret)) throw notFound();
      const authorizePublication = () =>
        storage.authorizeLinkAppPublication({
          publicationId: route.publicationId,
          capabilityHash: capability.session.capabilityHash,
          profileTokenHash: hashLinkProfileSecret(profileSecret, options.linkKey),
          limits: options.limits!,
          publicEditRelease: options.publicEditRelease,
          nowMs: options.nowMs(),
        });
      // Only a live app on this link can sign anyone in. A replaced version answers for its successor.
      const app = authorizePublication();
      const { workspaceId, appScopeId, owner } = scopeOf(app.shareId);
      const scope = { workspaceId, appScopeId };
      // Only once the link may open the app, so a stranger learns nothing about this server.
      const unavailable = !app.descriptor.signIn
        ? "This app doesn't sign people in."
        : !appAuth ||
            (route.step === "code" && !options.emails) ||
            (route.step === "account" &&
              (!options.resolveAccountSession || !options.lookupVerifiedUserEmail))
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
        return Response.json({ user: await appUser(scope, token) });
      }
      if (route.step === "account") {
        if (
          request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
        ) {
          throw badRequest("An account sign-in needs a JSON body.");
        }
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        const keys =
          body && typeof body === "object" && !Array.isArray(body)
            ? Object.keys(body).sort().join()
            : "";
        if (
          keys !== "expectedUserId" ||
          typeof body!.expectedUserId !== "string" ||
          body!.expectedUserId.length === 0 ||
          body!.expectedUserId.length > 256
        ) {
          throw relayError("bad_request", "An account sign-in must name the expected account.");
        }
        const cookie = request.headers.get("cookie");
        if (!cookie) throw notFound();
        const accountChanged = (message: string) =>
          Response.json({ code: "APP_SIGN_IN_ACCOUNT_CHANGED", message }, { status: 409 });
        const resolveBrowser = () =>
          options.resolveAccountSession!(
            new Request(request.url, { headers: { cookie }, signal: request.signal }),
          );
        let caller;
        try {
          caller = await resolveBrowser();
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            return accountChanged("Your dohc sign-in ended. Sign in again or use an email code.");
          }
          throw error;
        }
        if (caller.clientKind !== "browser" || accountIsFenced(storage, caller.userId)) {
          throw notFound();
        }
        if (caller.userId !== body!.expectedUserId) {
          return accountChanged("Your dohc sign-in changed. Reload this page to continue.");
        }
        const verifiedEmail = await options.lookupVerifiedUserEmail!(caller.userId);
        if (!verifiedEmail) {
          return Response.json(
            {
              code: "app_sign_in_unavailable",
              message: "Your dohc account does not have a verified email address.",
            },
            { status: 409 },
          );
        }
        // Re-check session, fence, and live link publication after async lookup.
        let current;
        try {
          current = await resolveBrowser();
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            return accountChanged("Your dohc sign-in ended. Sign in again or use an email code.");
          }
          throw error;
        }
        if (
          current.clientKind !== "browser" ||
          current.sessionId !== caller.sessionId ||
          current.userId !== caller.userId ||
          accountIsFenced(storage, current.userId)
        ) {
          throw notFound();
        }
        const latestApp = authorizePublication();
        if (!latestApp.descriptor.signIn || latestApp.shareId !== app.shareId) {
          return Response.json(
            { code: "app_sign_in_unavailable", message: "This app doesn't sign people in." },
            { status: 409 },
          );
        }
        const clientAddress = request.headers.get("x-dohc-relay-client-ip") ?? "";
        try {
          const signedIn = await appAuth.issueSessionForEmail({
            ...scope,
            email: verifiedEmail,
            clientAddress,
          });
          if (signedIn.ok) {
            const { ok: _ok, ...session } = signedIn;
            return Response.json(session);
          }
          return Response.json(signedIn, { status: 429 });
        } catch (error) {
          if (!(error instanceof AppSignInInputError)) throw error;
          return Response.json(
            { ok: false, code: "APP_SIGN_IN_INPUT", message: error.message },
            { status: 400 },
          );
        }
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
        (after !== undefined && !APP_USER_ID.test(after))
      )
        throw badRequest("Invalid app user selection.");
      const page = appAuth
        ? await appAuth.listUsers({ ...scope, afterAppUserId: after, limit })
        : { users: [] };
      return Response.json(page, { headers: { "cache-control": "private, no-store" } });
    },
  };
}
