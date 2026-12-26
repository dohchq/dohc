import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { deleteSessionCookie } from "better-auth/cookies";
import {
  normalizeShareDiscussionDisplayName,
  SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT,
} from "@dohc/security-contract/share-discussion";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  sessionMiddleware,
} from "better-auth/api";
import { bearer, deviceAuthorization, magicLink, organization } from "better-auth/plugins";
import type { Pool } from "pg";
import type { SessionKind } from "./session";
import { SIGN_UP_INVITE_LINK_HEADER, type AdmitAccount, type SignUpAdmission } from "./signUp";
import { accountEmail } from "./email";
import type { SendEmail } from "./smtp";

/** Verification and reset links expire one hour after dohc sends them. */
export const EMAIL_LINK_TTL_SECONDS = 3600;

/** A magic link works for 15 minutes and only once. */
export const MAGIC_LINK_TTL_SECONDS = 900;

/** The OAuth providers an operator can turn on, each with its own client. */
export interface SignInProviders {
  google?: { clientId: string; clientSecret: string };
  github?: { clientId: string; clientSecret: string };
}

/** The device sign-in clients this server accepts, and the kind of session each one gets. */
const DEVICE_CLIENT_KINDS: ReadonlyMap<string, "phone" | "desktop"> = new Map([
  ["dohc-phone", "phone"],
  ["dohc-desktop", "desktop"],
]);

/** The only Better Auth endpoints a phone session may use: reading its own session and ending it. */
const PHONE_AUTH_PATHS: ReadonlySet<string> = new Set(["/get-session", "/sign-out"]);

/**
 * The only address header this auth surface trusts. The host sets it from the
 * connecting socket and strips every client-supplied forwarding header first.
 */
export const CLIENT_IP_HEADER = "x-dohc-auth-client-ip";

interface WorkspaceAuthOptions {
  pool: Pool;
  baseURL: string;
  secret: string;
  // Reads a session and its user in one query. Better Auth calls this option
  // experimental and applies it to every joined read, so only the sync relay,
  // which does nothing but check sessions, turns it on.
  joinedReads?: boolean;
  // share-web forwards its validated viewer Origin when proxying browser auth.
  trustedOrigins?: string[];
  // Delivers account email. A caller with no
  // transport must refuse the request that would send mail (workspace-api
  // answers 503) rather than report a send that never happened.
  sendEmail?: SendEmail;
  // Closed sign-up. Without it, anyone who reaches the server can create an
  // account. The hook runs on every user insert, so no route can skip it.
  // Admission trusts the typed address, and anyone could have typed the
  // sign-up password, so on a closed server no password works until someone
  // opens the emailed link and chooses one there.
  admitAccount?: AdmitAccount;
  // Google and GitHub sign-in, each only when the operator configured it.
  socialProviders?: SignInProviders;
  // Emailed sign-in links. Only a server that can send email turns them on.
  magicLink?: boolean;
  accountDeletion?: {
    preview(user: { id: string; email: string }): Promise<Record<string, unknown>>;
    delete(
      user: { id: string; email: string },
      token: string,
      confirmPassword: () => Promise<void>,
    ): Promise<Record<string, unknown>>;
  };
  onAuthEvent?: (
    event: { kind: "signup_completed" } | { kind: "signin_completed"; clientKind: SessionKind },
  ) => void;
}

export function createWorkspaceAuth(options: WorkspaceAuthOptions) {
  const passwordAttemptLimit = { window: 60, max: 10 };
  // The browser account pages live at the auth origin, so every emailed link
  // points at a dohc page that then calls /api/auth itself.
  const page = (path: string): string => new URL(path, options.baseURL).toString();
  const send = options.sendEmail ?? unavailableEmail;
  const admitAccount = options.admitAccount;
  const closed = admitAccount !== undefined;
  // Overlapping requests can both observe an unverified account. Coalesce
  // their callbacks locally without recording an account ID in analytics.
  const recentSignups = new Set<string>();
  const reportSignup = (userId: string) => {
    if (!options.onAuthEvent || recentSignups.has(userId)) return;
    recentSignups.add(userId);
    setTimeout(() => recentSignups.delete(userId), 60_000).unref();
    options.onAuthEvent({ kind: "signup_completed" });
  };
  // A closed server proves the mailbox with a password reset token: opening
  // the link sets the password, verifies the address, and signs out every
  // session, so a password typed by someone else never becomes usable.
  const sendPasswordLink = async (email: string, next: string | null): Promise<void> => {
    await auth.api.requestPasswordReset({ body: { email, ...(next ? { redirectTo: next } : {}) } });
  };
  // Better Auth commits each step of a reset on its own. Signing out first
  // means a failure in between leaves an unverified account nobody is in.
  // Anyone could have typed the sign-up name too, so the same write that
  // verifies the address replaces it with the name sent alongside the token,
  // or none.
  const verifyOnPasswordReset = async (userId: string, name: string): Promise<void> => {
    const { internalAdapter } = await auth.$context;
    await internalAdapter.deleteUserSessions(userId);
    await internalAdapter.updateUser(userId, { name, emailVerified: true });
    reportSignup(userId);
  };
  // Better Auth drops `name` from the reset body before onPasswordReset runs,
  // so a hook reads it first and hands it over through the request they share.
  const setupNames = new WeakMap<Request, string>();
  // Tracks in-flight requests inside one endpoint invocation so a device-code
  // approval or token exchange started before an account proved its mailbox
  // cannot outrace email-link verification and leave an extra session behind.
  const magicLinkPromotions = new WeakSet<object>();
  const verifiedDeviceExchanges = new WeakSet<object>();
  const unverifiedDeviceApprovals = new WeakMap<object, { codeId: string; userId: string }>();
  const auth = betterAuth({
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const body: unknown = ctx.body;
        if (!body || typeof body !== "object") return;
        // An ID token from the client would skip the browser round trip, and
        // with it the provider's own consent screen.
        if ((ctx.path === "/sign-in/social" || ctx.path === "/link-social") && "idToken" in body)
          refuseSignInKind();
        if (ctx.path === "/device/code") {
          delete (body as { scope?: unknown }).scope;
        }
        if (ctx.path === "/device/approve") {
          const userCode =
            "userCode" in body && typeof body.userCode === "string" ? body.userCode : "";
          const headers = ctx.headers ?? ctx.request?.headers;
          if (userCode && headers) {
            const session = await auth.api.getSession({ headers });
            if (session && !session.user.emailVerified) {
              const record = await ctx.context.adapter.findOne<{
                id: string;
                status?: string | null;
                userId?: string | null;
              }>({
                model: "deviceCode",
                where: [{ field: "userCode", value: userCode.replace(/-/g, "") }],
              });
              if (record && record.status === "pending" && record.userId === session.user.id) {
                await ctx.context.adapter.update({
                  model: "deviceCode",
                  where: [{ field: "id", value: record.id }],
                  update: { scope: UNVERIFIED_DEVICE_SCOPE },
                });
                unverifiedDeviceApprovals.set(ctx.context, {
                  codeId: record.id,
                  userId: session.user.id,
                });
              }
            }
          }
        }
        if (ctx.path === "/device/token") {
          const deviceCode =
            "device_code" in body && typeof body.device_code === "string" ? body.device_code : "";
          const clientId =
            "client_id" in body && typeof body.client_id === "string" ? body.client_id : "";
          if (deviceCode) {
            const record = await ctx.context.adapter.findOne<{
              id: string;
              status?: string | null;
              userId?: string | null;
              scope?: string | null;
              clientId?: string | null;
              lastPolledAt?: Date | string | null;
              pollingInterval?: number | null;
              expiresAt?: Date | string | null;
            }>({
              model: "deviceCode",
              where: [{ field: "deviceCode", value: deviceCode }],
            });
            // Stop pending polls before Better Auth's handler runs so a
            // concurrent verified approval cannot race into consumeOne and fail
            // the session-verification guard with invalid_grant.
            if (record?.status === "pending") {
              if (!DEVICE_CLIENT_KINDS.has(clientId))
                throw new APIError("BAD_REQUEST", {
                  error: "invalid_grant",
                  error_description: "Invalid client ID",
                });
              if (record.clientId && record.clientId !== clientId)
                throw new APIError("BAD_REQUEST", {
                  error: "invalid_grant",
                  error_description: "Client ID mismatch",
                });
              if (record.lastPolledAt && record.pollingInterval) {
                if (Date.now() - new Date(record.lastPolledAt).getTime() < record.pollingInterval)
                  throw new APIError("BAD_REQUEST", {
                    error: "slow_down",
                    error_description: "Polling too frequently",
                  });
              }
              await ctx.context.adapter.update({
                model: "deviceCode",
                where: [{ field: "id", value: record.id }],
                update: { lastPolledAt: new Date() },
              });
              if (record.expiresAt && new Date(record.expiresAt) < new Date()) {
                await ctx.context.adapter.delete({
                  model: "deviceCode",
                  where: [{ field: "id", value: record.id }],
                });
                throw new APIError("BAD_REQUEST", {
                  error: "expired_token",
                  error_description: "Device code has expired",
                });
              }
              throw new APIError("BAD_REQUEST", {
                error: "authorization_pending",
                error_description: "Authorization pending",
              });
            }
            const owner = record?.userId
              ? await ctx.context.internalAdapter.findUserById(record.userId)
              : null;
            if (record?.scope === UNVERIFIED_DEVICE_SCOPE && (!owner || owner.emailVerified)) {
              await ctx.context.adapter.delete({
                model: "deviceCode",
                where: [{ field: "id", value: record.id }],
              });
              refuseInvalidDeviceGrant();
            }
            // Guard device exchanges by default unless the initial read
            // already establishes verified ownership, so a poll starting before
            // ownership assignment cannot skip session verification checks.
            if (
              record?.status === "approved" &&
              record.scope !== UNVERIFIED_DEVICE_SCOPE &&
              owner?.emailVerified === true
            ) {
              verifiedDeviceExchanges.add(ctx.context);
            }
          }
        }
        if (ctx.path === "/sign-in/magic-link") {
          // Anyone could type the name for someone else's address.
          delete (body as { name?: unknown }).name;
          // A closed server sends no link to an address it would not admit,
          // so it can't be used to mail strangers, and answers the same either way.
          const email = "email" in body && typeof body.email === "string" ? body.email : "";
          if (
            admitAccount &&
            email &&
            !(await ctx.context.internalAdapter.findUserByEmail(email))
          ) {
            const admission = await admitAccount(email, null);
            if (admission === "unavailable") refuseUnadmitted(admission);
            if (admission === "refused") return ctx.json({ status: true });
          }
        }
        if (admitAccount && ctx.path === "/reset-password" && ctx.request && "name" in body)
          setupNames.set(ctx.request, chosenName(body.name));
      }),
      after: createAuthMiddleware(async (ctx) => {
        const approval = unverifiedDeviceApprovals.get(ctx.context);
        if (ctx.path === "/device/approve" && approval) {
          const owner = await ctx.context.internalAdapter.findUserById(approval.userId);
          if (!owner || owner.emailVerified) {
            await ctx.context.adapter.delete({
              model: "deviceCode",
              where: [{ field: "id", value: approval.codeId }],
            });
            throw new APIError("UNAUTHORIZED", {
              error: "unauthorized",
              error_description: "Sign in again to approve this device.",
            });
          }
        }
        if (ctx.path === "/device/token") {
          const returned: unknown = ctx.context.returned;
          if (
            returned &&
            typeof returned === "object" &&
            "scope" in returned &&
            (returned as { scope?: unknown }).scope === UNVERIFIED_DEVICE_SCOPE
          ) {
            (returned as { scope: string }).scope = "";
          }
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (
            user: { email: string; emailVerified?: boolean },
            context: { path?: string; headers?: Headers; request?: Request } | null,
          ) => {
            // A provider that has not verified the address can't claim it here,
            // or someone could open work shared with it.
            if (isOAuthCallback(context?.path) && user.emailVerified !== true)
              throw new APIError("FORBIDDEN", {
                code: "PROVIDER_EMAIL_UNVERIFIED",
                message: "Verify this email with your sign-in provider, then try again.",
              });
            if (!admitAccount) return;
            const headers = context?.headers ?? context?.request?.headers;
            refuseUnadmitted(
              await admitAccount(user.email, headers?.get(SIGN_UP_INVITE_LINK_HEADER) || null),
            );
          },
          after: async (user) => {
            // Count the first verified mailbox even if sign-up policy changes
            // between account creation and verification. Providers and new
            // magic-link users already have one at creation.
            if (user.emailVerified) reportSignup(user.id);
          },
        },
        update: {
          // Opening a sign-in link proves the mailbox, and Better Auth already
          // removed any password and session from before. The name came with
          // that earlier sign-up, so it goes too.
          before: async (data, context) => {
            if (context?.path === "/magic-link/verify" && data.emailVerified === true) {
              magicLinkPromotions.add(context.context);
              return { data: { ...data, name: "" } };
            }
          },
          // Belt-and-suspenders sweep after the request finishes so any
          // pre-verification desktop code or session is cleared while keeping
          // the new browser session.
          after: async (updated, context) => {
            if (context?.path !== "/magic-link/verify" || updated.emailVerified !== true) return;
            await revokeUserAccessExcept(
              context.context.adapter,
              updated.id,
              context.context.newSession?.session.id,
            );
            reportSignup(updated.id);
          },
        },
      },
      // dohc asks a provider only who is signing in and never calls its API,
      // so it keeps none of the provider's tokens.
      account: {
        create: { before: async (account) => withoutProviderTokens(account) },
        update: { before: async (account) => withoutProviderTokens(account) },
      },
      session: {
        // The kind goes into the same insert that creates the session, so no
        // token exists without one.
        create: {
          before: async (session, context) => {
            const clientKind = kindOfNewSession(context);
            // Clear unverified device codes and prior sessions before the
            // verified browser session is created.
            if (
              context?.path === "/magic-link/verify" &&
              magicLinkPromotions.has(context.context)
            ) {
              await revokeUserAccessExcept(context.context.adapter, session.userId);
            }
            if (
              context?.path === "/device/token" &&
              !verifiedDeviceExchanges.has(context.context)
            ) {
              const owner = await context.context.internalAdapter.findUserById(session.userId);
              if (!owner || owner.emailVerified) refuseInvalidDeviceGrant();
            }
            return { data: { clientKind } };
          },
          after: async (session, context) => {
            // Re-check after insert so an exchange that passed before verification
            // cannot survive a concurrent magic-link cleanup.
            if (
              context?.path === "/device/token" &&
              !verifiedDeviceExchanges.has(context.context)
            ) {
              const owner = await context.context.internalAdapter.findUserById(session.userId);
              if (!owner || owner.emailVerified) {
                await context.context.adapter.delete({
                  model: "session",
                  where: [{ field: "id", value: session.id }],
                });
                refuseInvalidDeviceGrant();
              }
            }
            if (!options.onAuthEvent) return;
            const kind = (session as Record<string, unknown>).clientKind;
            const clientKind: SessionKind =
              kind === "desktop" || kind === "phone" ? kind : "browser";
            options.onAuthEvent({ kind: "signin_completed", clientKind });
          },
        },
        update: {
          before: async (session) => {
            if (Object.hasOwn(session, "clientKind"))
              throw new APIError("FORBIDDEN", {
                code: "SESSION_KIND_FIXED",
                message: "A sign-in keeps the kind it was created with.",
              });
          },
        },
      },
    },
    session: {
      additionalFields: { clientKind: { type: "string", required: true, input: false } },
    },
    baseURL: options.baseURL,
    secret: options.secret,
    basePath: "/api/auth",
    // Its answer carries every session's token. The relay lists sessions without
    // them. dohc keeps no provider tokens, so the routes that use them are off.
    disabledPaths: ["/list-sessions", "/get-access-token", "/refresh-token", "/account-info"],
    database: options.pool,
    experimental: { joins: options.joinedReads ?? false },
    ...(options.socialProviders ? { socialProviders: options.socialProviders } : {}),
    // Linking a provider to an existing account needs that account's address
    // verified (Better Auth's default). Provider tokens are dropped before
    // they are stored; encryption stays on in case one ever is.
    account: { encryptOAuthTokens: true, accountLinking: { requireLocalEmailVerified: true } },
    // A failed provider or link sign-in comes back to the sign-in page, which
    // shows fixed words and never the error it was sent.
    onAPIError: { errorURL: page("/account/sign-in?error=1") },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: closed,
      resetPasswordTokenExpiresIn: EMAIL_LINK_TTL_SECONDS,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token, url: originalUrl }) => {
        const next = emailedLinkNextPage(originalUrl);
        // Until the address is verified, nobody has chosen a password yet.
        const settingUp = closed && !user.emailVerified;
        // The flag only makes the page ask for a name; the server applies one
        // only while the account is unverified.
        const url = page(
          `/account/reset-password?token=${encodeURIComponent(token)}${settingUp ? "&setup=1" : ""}${next ? `&next=${encodeURIComponent(next)}` : ""}`,
        );
        await send(
          accountEmail(
            settingUp
              ? {
                  to: user.email,
                  url,
                  subject: "Set your dohc password",
                  heading: "Set your password",
                  body: "Choose a password to finish setting up your account. This link works for 1 hour.",
                  action: "Choose a password",
                  note: "If you did not create an account, ignore this email. Nobody can sign in until a password is set.",
                }
              : {
                  to: user.email,
                  url,
                  subject: "Reset your dohc password",
                  heading: "Reset your password",
                  body: "Choose a new password for your account. This link works for 1 hour.",
                  action: "Choose a new password",
                  note: "If you did not ask for a new password, ignore this email. Your password stays as it is.",
                },
          ),
        );
      },
      ...(closed
        ? {
            onExistingUserSignUp: async ({
              user,
            }: {
              user: { email: string; emailVerified: boolean };
            }) => {
              if (!user.emailVerified) await sendPasswordLink(user.email, null);
            },
            onPasswordReset: async (
              { user }: { user: { id: string; emailVerified: boolean } },
              request?: Request,
            ) => {
              if (!user.emailVerified)
                await verifyOnPasswordReset(user.id, (request && setupNames.get(request)) ?? "");
            },
          }
        : {}),
    },
    emailVerification: {
      sendOnSignUp: true,
      afterEmailVerification: async (user) => {
        reportSignup(user.id);
      },
      expiresIn: EMAIL_LINK_TTL_SECONDS,
      sendVerificationEmail: async ({ user, token, url: originalUrl }) => {
        const next = emailedLinkNextPage(originalUrl);
        if (closed) return sendPasswordLink(user.email, next);
        const url = page(
          `/account/verify-email?token=${encodeURIComponent(token)}&next=${encodeURIComponent(next ?? "/account")}`,
        );
        await send(
          accountEmail({
            to: user.email,
            url,
            subject: "Verify your dohc email",
            heading: "Verify your email",
            body: "Verify this address to finish setting up your account. This link works for 1 hour.",
            action: "Verify email",
            note: "Until you verify your email, you cannot open work shared with this address.",
          }),
        );
      },
      // A verification link sent while sign-up was open would keep whatever
      // password the account already has.
      ...(closed
        ? {
            beforeEmailVerification: async () => {
              throw new APIError("FORBIDDEN", {
                code: "PASSWORD_LINK_REQUIRED",
                message: "This server now asks you to choose a password from the emailed link.",
              });
            },
          }
        : {}),
    },
    ...(options.trustedOrigins ? { trustedOrigins: options.trustedOrigins } : {}),
    // The host derives the client address from the socket and its own trusted
    // proxy list, then hands it over in this one header. Reading any other
    // forwarding header would let a caller pick its own rate-limit bucket.
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
    // Guessing a password, farming accounts, and pumping out email are the
    // three ways a public sign-in page gets abused. The general budget stays
    // wide enough for a desktop polling the device endpoint every few seconds.
    rateLimit: {
      enabled: true,
      window: 60,
      max: 600,
      customRules: {
        "/sign-in/email": passwordAttemptLimit,
        "/account/delete": passwordAttemptLimit,
        "/sign-up/email": { window: 3600, max: 10 },
        "/request-password-reset": { window: 3600, max: 5 },
        "/forget-password": { window: 3600, max: 5 },
        "/send-verification-email": { window: 3600, max: 5 },
        "/reset-password": { window: 3600, max: 10 },
        "/sign-in/magic-link": { window: 3600, max: 5 },
        "/sign-in/social": { window: 60, max: 20 },
      },
    },
    plugins: [
      ...(options.accountDeletion
        ? [
            {
              id: "dohc-account-deletion",
              endpoints: {
                accountDeletionPreview: createAuthEndpoint(
                  "/account/deletion-preview",
                  { method: "POST", use: [sessionMiddleware], requireHeaders: true },
                  async (ctx) => {
                    const user = ctx.context.session.user;
                    return ctx.json({
                      ...(await options.accountDeletion!.preview(user)),
                      // An account from a provider or a link has no password to
                      // confirm with until its owner sets one.
                      hasPassword: await hasPassword(ctx.context.internalAdapter, user.id),
                    });
                  },
                ),
                deleteServerAccount: createAuthEndpoint(
                  "/account/delete",
                  { method: "POST", use: [sessionMiddleware], requireHeaders: true },
                  async (ctx) => {
                    const body: unknown = ctx.body;
                    const token =
                      body && typeof body === "object" && "previewToken" in body
                        ? body.previewToken
                        : undefined;
                    if (typeof token !== "string" || token.length > 512)
                      throw new APIError("BAD_REQUEST", {
                        code: "PREVIEW_REQUIRED",
                        message: "Review account deletion before continuing.",
                      });
                    return ctx.json(
                      await options.accountDeletion!.delete(
                        ctx.context.session.user,
                        token,
                        async () => {
                          const password =
                            body && typeof body === "object" && "password" in body
                              ? body.password
                              : undefined;
                          if (
                            !(await hasPassword(
                              ctx.context.internalAdapter,
                              ctx.context.session.user.id,
                            ))
                          )
                            throw new APIError("BAD_REQUEST", {
                              code: "PASSWORD_NOT_SET",
                              message: "Set a password first to confirm account deletion.",
                            });
                          if (typeof password !== "string" || password.length === 0)
                            throw new APIError("BAD_REQUEST", {
                              code: "PASSWORD_REQUIRED",
                              message: "Enter your server account password to delete this account.",
                            });
                          try {
                            await ctx.context.password.checkPassword(
                              ctx.context.session.user.id,
                              ctx,
                            );
                          } catch (error) {
                            if (
                              error instanceof APIError &&
                              error.body?.code === "INVALID_PASSWORD"
                            )
                              throw new APIError("BAD_REQUEST", {
                                code: "INVALID_PASSWORD",
                                message:
                                  "The password is incorrect. Enter your server account password.",
                              });
                            throw error;
                          }
                        },
                      ),
                    );
                  },
                ),
              },
            },
          ]
        : []),
      // The desktop authenticates API calls with `Authorization: Bearer
      // <session token>` (the device flow's access_token IS a session token).
      bearer(),
      phoneSessionGuard(),
      confirmedSignOut(),
      ...(options.magicLink
        ? [
            magicLink({
              expiresIn: MAGIC_LINK_TTL_SECONDS,
              storeToken: "hashed",
              // The email opens a dohc page with a button, so a mail scanner
              // that fetches every link can't use up the token.
              sendMagicLink: async ({ email, token, url: originalUrl }) => {
                const next = emailedLinkNextPage(originalUrl);
                await send(
                  accountEmail({
                    to: email,
                    url: page(
                      `/account/magic-link?token=${encodeURIComponent(token)}${next ? `&next=${encodeURIComponent(next)}` : ""}`,
                    ),
                    subject: "Sign in to dohc",
                    heading: "Sign in to dohc",
                    body: "Use this link to sign in. It works once, for 15 minutes.",
                    action: "Sign in",
                    note: "If you did not ask to sign in, ignore this email. Nobody can sign in without it.",
                  }),
                );
              },
            }),
          ]
        : []),
      organization(),
      deviceAuthorization({
        // Desktop polls every few seconds; keep the code lifetime short.
        expiresIn: "10m",
        interval: "3s",
        // Checked when a code is issued and again when it is exchanged, which
        // also requires the same ID the code was issued to.
        validateClient: (clientId) => DEVICE_CLIENT_KINDS.has(clientId),
      }),
    ],
  });
  return auth;
}

/**
 * Signs out every account whose email is not verified, including desktop
 * sign-ins approved but not yet collected. A closed server runs this before it
 * serves requests: a session from while sign-up was open never proved its
 * mailbox, and closed sign-in refuses to create a new one.
 */
export async function signOutUnverifiedAccounts(pool: Pool): Promise<void> {
  await pool.query(`
    with unverified as (select "id" from "user" where not "emailVerified"),
      signed_out as (delete from "session" where "userId" in (select "id" from unverified))
    delete from "deviceCode" where "userId" in (select "id" from unverified)`);
}

/**
 * The kind of session a device code would create once approved, or null for a
 * code this server doesn't know. The approval page shows it before anyone approves.
 */
export async function deviceCodeKind(
  auth: WorkspaceAuth,
  userCode: string,
): Promise<"phone" | "desktop" | null> {
  const { adapter } = await auth.$context;
  const code = await adapter.findOne<{ clientId: string | null }>({
    model: "deviceCode",
    // Better Auth stores user codes without their dashes.
    where: [{ field: "userCode", value: userCode.replace(/-/g, "") }],
  });
  const clientId = code?.clientId;
  return (clientId ? DEVICE_CLIENT_KINDS.get(clientId) : undefined) ?? null;
}

/**
 * The kind of the session the current endpoint is creating. The device token
 * endpoint has already consumed the approved code and checked that the poll's
 * client ID is one of ours and the one the code was issued to. Every other way
 * of creating a session is refused.
 */
function kindOfNewSession(context: { path?: string; body?: unknown } | null): SessionKind {
  if (context?.path === "/device/token") {
    const body = context.body;
    const clientId =
      body && typeof body === "object" && "client_id" in body ? body.client_id : undefined;
    const kind = typeof clientId === "string" ? DEVICE_CLIENT_KINDS.get(clientId) : undefined;
    if (kind) return kind;
  } else if (
    context?.path === "/sign-in/email" ||
    context?.path === "/sign-up/email" ||
    context?.path === "/magic-link/verify" ||
    isOAuthCallback(context?.path)
  ) {
    return "browser";
  }
  return refuseSignInKind();
}

function refuseSignInKind(): never {
  throw new APIError("FORBIDDEN", {
    code: "SIGN_IN_KIND_UNKNOWN",
    message: "dohc can't start a sign-in this way.",
  });
}

const UNVERIFIED_DEVICE_SCOPE = "__dohc_unverified_device";

function refuseInvalidDeviceGrant(): never {
  throw new APIError("BAD_REQUEST", {
    error: "invalid_grant",
    error_description: "Invalid device code",
  });
}

async function revokeUserAccessExcept(
  adapter: {
    deleteMany(query: {
      model: string;
      where: { field: string; value: string; operator?: "ne" }[];
    }): Promise<unknown>;
  },
  userId: string,
  keptSessionId?: string,
): Promise<void> {
  await adapter.deleteMany({
    model: "deviceCode",
    where: [{ field: "userId", value: userId }],
  });
  await adapter.deleteMany({
    model: "session",
    where: [
      { field: "userId", value: userId },
      ...(keptSessionId ? [{ field: "id", operator: "ne" as const, value: keptSessionId }] : []),
    ],
  });
}

/** Better Auth names the route when called directly, and the request path through its router. */
function isOAuthCallback(path: string | undefined): boolean {
  return path === "/callback/:id" || /^\/callback\/[a-z]+$/.test(path ?? "");
}

async function hasPassword(
  adapter: {
    findAccounts(userId: string): Promise<{ providerId: string; password?: string | null }[]>;
  },
  userId: string,
): Promise<boolean> {
  return (await adapter.findAccounts(userId)).some(
    (account) =>
      account.providerId === "credential" &&
      typeof account.password === "string" &&
      account.password.length > 0,
  );
}

const PROVIDER_TOKENS = ["accessToken", "refreshToken", "idToken"] as const;

function withoutProviderTokens(account: Record<string, unknown>) {
  if (PROVIDER_TOKENS.every((field) => account[field] == null)) return;
  return { data: { ...account, accessToken: null, refreshToken: null, idToken: null } };
}

/**
 * Refuses a phone session on every Better Auth endpoint except reading and
 * ending it, so a phone's token can't approve a device sign-in, change the
 * password, or reach any plugin added later. Before hooks all see the request
 * as it arrived, so this reads both credentials the endpoint could use: the
 * signed session cookie, and the Bearer token `bearer()` turns into one.
 * Either one being a phone session refuses the request.
 */
function phoneSessionGuard() {
  return {
    id: "dohc-phone-session-guard",
    hooks: {
      before: [
        {
          matcher: (context) => !PHONE_AUTH_PATHS.has(context.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const tokens = new Set<string>();
            const cookie = await ctx.getSignedCookie(
              ctx.context.authCookies.sessionToken.name,
              ctx.context.secret,
            );
            if (cookie) tokens.add(cookie);
            for (const header of [
              ctx.request?.headers.get("authorization"),
              ctx.headers?.get("authorization"),
            ]) {
              if (!header || header.slice(0, 7).toLowerCase() !== "bearer ") continue;
              // A signed token is `<token>.<signature>`, possibly URL-encoded.
              const token = decoded(header.slice(7).trim()).split(".")[0];
              if (token) tokens.add(token);
            }
            for (const token of tokens) {
              const found = await ctx.context.internalAdapter.findSession(token);
              const kind: unknown = found?.session.clientKind;
              if (found && kind !== "desktop" && kind !== "browser")
                throw new APIError("FORBIDDEN", {
                  code: "PHONE_SESSION_REFUSED",
                  message: "A phone sign-in can't do this. Use dohc on a computer.",
                });
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/**
 * Better Auth's own sign-out answers success even when deleting the session
 * failed. This one refuses, and leaves the cookie so the person can try again.
 */
function confirmedSignOut() {
  return {
    id: "dohc-confirmed-sign-out",
    endpoints: {
      signOut: createAuthEndpoint(
        "/sign-out",
        { method: "POST", operationId: "signOut", requireHeaders: true },
        async (ctx) => {
          const token = await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          );
          if (token) {
            try {
              // `internalAdapter.deleteSession` reads the session first and skips the delete if that fails.
              await ctx.context.adapter.delete({
                model: "session",
                where: [{ field: "token", value: token }],
              });
            } catch (error) {
              ctx.context.logger.error("Failed to delete session from database", error);
              throw new APIError("SERVICE_UNAVAILABLE", {
                code: "SIGN_OUT_UNCONFIRMED",
                message: "Signing out could not be confirmed. It may still take effect. Try again.",
              });
            }
          }
          deleteSessionCookie(ctx);
          return ctx.json({ success: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The page an emailed link should continue, if Better Auth's link carries one:
 * a device sign-in, the join page, or the workspaces page an invitation email
 * opens. The invite token never rides in the link; the join page asks for the
 * invite link again when its tab lost it.
 */
export function emailedLinkNextPage(betterAuthUrl: string): string | null {
  const callback = isAccountNextPath(new URL(betterAuthUrl).searchParams.get("callbackURL"));
  return callback === "/account" ? null : callback;
}

/**
 * The pages an account page may continue to: the account, billing, a device
 * sign-in, the workspaces page, or the join page that holds an invite link's
 * token in its tab. `//host` and `/\host` leave this origin, so only these
 * exact paths pass.
 */
export function isAccountNextPath(value: string | null): string | null {
  return value === "/account" ||
    value === "/billing" ||
    value === "/join" ||
    value === "/workspaces" ||
    (value !== null && /^\/device\?user_code=[A-Za-z0-9%_-]+$/.test(value))
    ? value
    : null;
}

/** The name other people see, normalized as the relay shows it. */
function chosenName(value: unknown): string {
  const invalid = (message: string) =>
    new APIError("BAD_REQUEST", { code: "INVALID_NAME", message });
  const name = normalizeShareDiscussionDisplayName(value);
  if (!name.ok) {
    throw invalid(
      name.reason === "too-long"
        ? `Enter a name of ${SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT} characters or fewer.`
        : "Enter your name.",
    );
  }
  // The relay hides any name that looks like an address.
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(name.value)) {
    throw invalid(
      "Enter a name instead of an email address. Other people see it beside your work.",
    );
  }
  return name.value;
}

function refuseUnadmitted(admission: SignUpAdmission): void {
  if (admission === "refused") {
    throw new APIError("FORBIDDEN", {
      code: "SIGN_UP_CLOSED",
      message:
        "This server creates accounts only for approved or invited email addresses. Ask the server owner to approve this address, or ask someone here to share work with it.",
    });
  }
  if (admission === "unavailable") {
    throw new APIError("SERVICE_UNAVAILABLE", {
      code: "SIGN_UP_CHECK_UNAVAILABLE",
      message: "dohc could not check whether this address is invited. Try again in a minute.",
    });
  }
}

async function unavailableEmail(_message: Parameters<SendEmail>[0]): Promise<void> {
  throw new Error("Account email delivery is not configured.");
}

export type WorkspaceAuth = ReturnType<typeof createWorkspaceAuth>;
