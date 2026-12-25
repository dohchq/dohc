import { fatal, installShutdown, parseGracePeriodMs, withConnectRetry } from "@dohc/service-http";
import { createServiceAnalyticsClient } from "@dohc/service-http/telemetry";
import {
  createWorkspaceAuth,
  deviceCodeKind,
  signOutUnverifiedAccounts,
} from "@dohc/workspace-auth/betterAuth";
import { signUpInviteKey } from "@dohc/workspace-auth/signUp";
import { ACCOUNT_POOL, closeTimedOutConnections } from "@dohc/workspace-auth/accountPool";
import { accountStoreGuard } from "@dohc/workspace-auth/accountStore";
import {
  createSmtpSender,
  refuseEmail,
  type EmailMessage,
  type SendEmail,
} from "@dohc/workspace-auth/smtp";
import { Pool } from "pg";
import { accountEmailDelivery } from "./emailDelivery";
import { ConfigError, readConfig, type WorkspaceApiConfig } from "./config";
import { createCrashReportIntake, createPostgresCrashReportStore } from "./crashReports";
import { createReadinessProbe } from "./readiness";
import { createRouter, type AuthGateway } from "./routes";
import { createWorkspaceServer } from "./server";
import { createSignUpAdmission } from "./signUpAdmission";
import { createAccountDeletion } from "./accountDeletion";

// The auth host: one Postgres, Better Auth on /api/auth/*, and the browser
// account pages that drive it. This file owns the process — env, database,
// sockets, shutdown — and routes.ts owns request handling.

let config: WorkspaceApiConfig;
try {
  config = readConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`FATAL: ${error.message}`);
  process.exit(1);
}

// NODE_ENV=test may capture mail in memory so a test can read the link back.
// Every other environment sends over SMTP or refuses: a server with no
// transport must not pretend a verification email went out.
const captured: EmailMessage[] = [];
const deliverEmail: SendEmail = config.smtp
  ? createSmtpSender(config.smtp)
  : config.emailTransport === "capture"
    ? async (message) => {
        captured.push(message);
      }
    : refuseEmail;

const email = accountEmailDelivery(deliverEmail);
const namespace = process.env.DOHC_RECOVERY_NAMESPACE;
if (namespace !== undefined && (!process.env.POSTGRES_URL || config.testAuthSeam))
  fatal("FATAL: Paired recovery requires the configured account store.");
const pool = new Pool({
  onConnect: accountStoreGuard(namespace, fatal),
  connectionString: config.postgresUrl,
  connectionTimeoutMillis: 3000,
  ...ACCOUNT_POOL,
});
closeTimedOutConnections(pool);
// Each connection logs its own failure, idle or in use. A query on a failed
// connection still fails in its caller. The pool also reports an idle
// connection's failure, which the connection's own listener logs.
pool.on("connect", (client) =>
  client.on("error", () => console.error("[workspace-api] A database connection failed.")),
);
pool.on("error", () => undefined);
if (namespace !== undefined || process.env.DOHC_POSTGRES_HOST) (await pool.connect()).release();
const analytics = config.analytics
  ? createServiceAnalyticsClient({ service: "workspace-api", config: config.analytics })
  : null;
const accountDeletion = createAccountDeletion({
  pool,
  secret: config.secret,
  serverOrigin: config.baseURL,
  relayUrl: config.internalRelayUrl,
  fetch: withConnectRetry(fetch),
  ...(analytics ? { onDeleted: () => analytics.track("drive_account_deleted") } : {}),
});
const auth = createWorkspaceAuth({
  accountDeletion,
  pool,
  baseURL: config.baseURL,
  secret: config.secret,
  sendEmail: email.sendEmail,
  socialProviders: config.signIn.providers,
  magicLink: config.signIn.magicLink,
  ...(analytics
    ? {
        onAuthEvent: (event) => {
          if (event.kind === "signup_completed") analytics.track("drive_signup_completed");
          else analytics.track("drive_signin_completed", { client_kind: event.clientKind });
        },
      }
    : {}),
  ...(config.trustedOrigins.length > 0 ? { trustedOrigins: config.trustedOrigins } : {}),
  ...(config.signUp
    ? {
        admitAccount: createSignUpAdmission({
          ...config.signUp,
          key: signUpInviteKey(config.secret),
          fetch: withConnectRetry(fetch),
        }),
      }
    : {}),
});

// On a closed server, someone may have signed up with another person's
// address while sign-up was open. They must not still be signed in when the
// server starts taking requests.
if (config.signUp) {
  try {
    await signOutUnverifiedAccounts(pool);
  } catch {
    console.error("FATAL: Signing out accounts without a verified email failed.");
    process.exit(1);
  }
}

const gateway: AuthGateway = {
  handler: (request) =>
    email.handle(
      request,
      (forwarded) => auth.handler(forwarded),
      async () => (await auth.api.getSession({ headers: request.headers }))?.user.email ?? null,
    ),
  api: {
    getSession: ({ headers }) => auth.api.getSession({ headers }),
    deviceVerify: async ({ query, headers }) => {
      const { status } = await auth.api.deviceVerify({ query, headers });
      return { status, deviceKind: await deviceCodeKind(auth, query.user_code) };
    },
  },
};

// Test-only seam: approves a device code as a seeded test user so the desktop
// E2E can drive the real flow without a browser. Double-gated in readConfig by
// DOHC_TEST_AUTH and NODE_ENV, and the process binds loopback while it is on.
async function handleTestDeviceApprove(request: Request): Promise<Response> {
  const { userCode, email } = (await request.json()) as { userCode?: string; email?: string };
  if (!userCode) return Response.json({ ok: false, error: "userCode required" }, { status: 400 });
  const testEmail = email ?? "e2e-test-user@dohc.test";
  const password = "e2e-test-password-123";
  try {
    await auth.api.signUpEmail({ body: { email: testEmail, password, name: "E2E Test User" } });
  } catch {
    // Already seeded — sign-in below is the real assertion.
  }
  const signin = await auth.api.signInEmail({
    body: { email: testEmail, password },
    returnHeaders: true,
  });
  const cookie = signin.headers.get("set-cookie")?.split(";")[0] ?? "";
  await auth.api.deviceVerify({ query: { user_code: userCode }, headers: { cookie } });
  await auth.api.deviceApprove({ body: { userCode }, headers: { cookie } });
  return Response.json({ ok: true, email: testEmail });
}

// Expired crash reports go on a timer, not only when a new report arrives,
// and whether or not crash reports are on now: a server that stopped taking
// them still deletes the ones it has. A database without the table has none.
const crashReportStore = createPostgresCrashReportStore(pool);
const UNDEFINED_TABLE = "42P01";
function deleteExpiredCrashReports(): void {
  crashReportStore.deleteExpired().catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === UNDEFINED_TABLE) return;
    console.error("[workspace-api] Deleting expired crash reports failed.");
  });
}
deleteExpiredCrashReports();
setInterval(deleteExpiredCrashReports, 60 * 60 * 1000).unref();

const router = createRouter({
  auth: gateway,
  readiness: createReadinessProbe(pool, {
    emailConfigured: config.emailTransport !== "none",
    crashReports: config.crashReports,
  }),
  descriptor: config.descriptor,
  emailTransport: config.emailTransport,
  allowedOrigins: config.allowedOrigins,
  closedSignUp: config.signUp !== null,
  signIn: config.signIn,
  ...(config.crashReports
    ? { crashReports: createCrashReportIntake({ store: crashReportStore }) }
    : {}),
  seams: {
    ...(config.testAuthSeam ? { deviceApprove: handleTestDeviceApprove } : {}),
    ...(config.emailTransport === "capture" ? { sentEmails: () => captured } : {}),
  },
});

const server = createWorkspaceServer(router, config.trustedProxies);
server.listen(config.port, config.bindHost, () => {
  const resume = () => {
    void accountDeletion
      .resume()
      .catch(() => console.error("[workspace-api] Resuming account deletion failed."));
  };
  resume();
  setInterval(resume, 60_000).unref();
  console.log(`[workspace-api] listening on ${config.bindHost}:${config.port} (auth at /api/auth)`);
  console.log(`[workspace-api] email transport: ${config.emailTransport}`);
  if (config.testAuthSeam)
    console.log("[workspace-api] DOHC_TEST_AUTH seam ENABLED (dev/test only)");
  if (config.crashReports) console.log("[workspace-api] crash reports: on");
  if (config.signUp)
    console.log(
      `[workspace-api] sign-up: closed, ${config.signUp.emails.size} approved addresses and pending invites`,
    );
});

installShutdown(server, {
  gracePeriodMs: parseGracePeriodMs(
    process.env.NODE_ENV === "test"
      ? process.env.DOHC_WORKSPACE_API_TEST_SHUTDOWN_GRACE_PERIOD_MS
      : undefined,
    10_000,
  ),
  onClosed: async () => {
    try {
      await Promise.allSettled([analytics?.flush(), pool.end()]);
    } finally {
      process.exit(0);
    }
  },
});
