import {
  AnalyticsConfigError,
  readAnalyticsEnvConfig,
  type ServiceAnalyticsConfig,
} from "@dohc/service-http/telemetry";
import type { SignInProviders } from "@dohc/workspace-auth/betterAuth";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import { normalizeEmail } from "@dohc/workspace-auth/signUp";
import {
  smtpSettingsFromEnv,
  SmtpConfigError,
  isLoopback,
  type SmtpSettings,
} from "@dohc/workspace-auth/smtp";
import { trustedAuthProxies } from "./clientAddress";

// Every environment variable this service reads, validated in one place. A
// misconfigured self-host stops at startup with the variable named, instead of
// discovering the problem when a person cannot receive a password reset.

/** The operator's configuration cannot run; the server must not start. */
export class ConfigError extends Error {}

export interface ServerDescriptor {
  name?: string;
  networkAccess?: "private" | "public";
  /** The auth origin: WORKSPACE_API_BASE_URL. */
  authUrl: string;
  /** The sync relay origin: DOHC_SERVER_RELAY_URL. */
  relayUrl: string | null;
  /** The share origin: DOHC_WEB_ORIGIN. */
  shareUrl: string | null;
}

export type EmailTransport = "smtp" | "capture" | "none";

/** Who may create an account when the operator closed sign-up. */
export interface ClosedSignUp {
  /** DOHC_SIGN_UP_EMAILS, normalized. */
  emails: ReadonlySet<string>;
  /** WORKSPACE_API_RELAY_URL: where this service asks about pending invites. */
  relayUrl: string;
}

export interface WorkspaceApiConfig {
  internalRelayUrl: string | null;
  port: number;
  /** Loopback whenever a test seam is on, so a seam is never reachable off-host. */
  bindHost: string;
  baseURL: string;
  secret: string;
  postgresUrl: string;
  /** Origins Better Auth accepts browser auth from. */
  trustedOrigins: string[];
  /** Origins answered with CORS headers. */
  allowedOrigins: string[];
  descriptor: ServerDescriptor;
  smtp: SmtpSettings | null;
  emailTransport: EmailTransport;
  /** The sign-in buttons beside the password form. */
  signIn: SignInOptions;
  /** Proxy addresses whose X-Forwarded-For this server may believe. */
  trustedProxies: Set<string>;
  /** The device-approval impersonation seam (development and test only). */
  testAuthSeam: boolean;
  /** Accept crash reports on POST /api/crash-reports. Off unless DOHC_CRASH_REPORTS=1. */
  crashReports: boolean;
  /** Null when anyone who can reach the server may create an account. */
  signUp: ClosedSignUp | null;
  /** Optional unlinkable server analytics. Null when unset (off by default). */
  analytics: ServiceAnalyticsConfig | null;
}

/** The ways to sign in this server offers besides a password. */
export interface SignInOptions {
  providers: SignInProviders;
  magicLink: boolean;
}

const DEFAULT_PORT = 1786;
const DEV_SEAM_SECRET = "dev-test-only-secret-0123456789abcdef";

export function readConfig(env: NodeJS.ProcessEnv): WorkspaceApiConfig {
  const nodeEnv = env.NODE_ENV;
  const isDevOrTest = nodeEnv === "development" || nodeEnv === "test";

  if (!isDevOrTest && !env.POSTGRES_URL?.trim()) {
    throw new ConfigError("POSTGRES_URL must be set outside development/test.");
  }

  const testAuthSeam = env.DOHC_TEST_AUTH === "1" && isDevOrTest;
  if (env.DOHC_TEST_AUTH === "1" && !isDevOrTest) {
    throw new ConfigError(
      `DOHC_TEST_AUTH=1 requires NODE_ENV=development or test, got NODE_ENV=${nodeEnv ?? "(unset)"}. ` +
        "This is a dangerous impersonation seam — refusing to start.",
    );
  }

  const secret = env.BETTER_AUTH_SECRET ?? "";
  if (!testAuthSeam && secret.length < 32) {
    throw new ConfigError(
      "BETTER_AUTH_SECRET must be set (>=32 chars) — generate one with `openssl rand -base64 32`.",
    );
  }

  const port = readPort(env.WORKSPACE_API_PORT);
  const baseURL = env.WORKSPACE_API_BASE_URL
    ? readOrigin(env.WORKSPACE_API_BASE_URL, "WORKSPACE_API_BASE_URL")
    : `http://localhost:${port}`;
  const shareUrl = env.DOHC_WEB_ORIGIN ? readOrigin(env.DOHC_WEB_ORIGIN, "DOHC_WEB_ORIGIN") : null;
  const relayUrl = env.DOHC_SERVER_RELAY_URL
    ? readOrigin(env.DOHC_SERVER_RELAY_URL, "DOHC_SERVER_RELAY_URL")
    : null;
  if ((relayUrl !== null && relayUrl !== baseURL) || (shareUrl !== null && shareUrl !== baseURL)) {
    throw new ConfigError(
      "WORKSPACE_API_BASE_URL, DOHC_SERVER_RELAY_URL, and DOHC_WEB_ORIGIN must use one public origin.",
    );
  }

  const name = env.DOHC_SERVER_NAME?.trim();
  if (name && (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)))
    throw new ConfigError(
      "DOHC_SERVER_NAME must be at most 100 characters without control characters.",
    );
  const networkAccess = env.DOHC_SERVER_NETWORK_ACCESS;
  if (networkAccess && networkAccess !== "private" && networkAccess !== "public")
    throw new ConfigError("DOHC_SERVER_NETWORK_ACCESS must be private or public.");

  let smtp: SmtpSettings | null;
  try {
    smtp = smtpSettingsFromEnv(env);
  } catch (error) {
    throw new ConfigError(error instanceof SmtpConfigError ? error.message : String(error));
  }

  // Outside NODE_ENV=test there is no substitute for a real transport: a
  // server with no SMTP refuses the routes that would send mail.
  const emailTransport: EmailTransport = smtp ? "smtp" : nodeEnv === "test" ? "capture" : "none";
  const seamActive = testAuthSeam || emailTransport === "capture";

  let analytics: ServiceAnalyticsConfig | null;
  try {
    analytics = readAnalyticsEnvConfig(env);
  } catch (error) {
    throw new ConfigError(error instanceof AnalyticsConfigError ? error.message : String(error));
  }

  return {
    internalRelayUrl: env.WORKSPACE_API_RELAY_URL
      ? readInternalRelayOrigin(env.WORKSPACE_API_RELAY_URL)
      : null,
    port,
    bindHost: seamActive ? "127.0.0.1" : "0.0.0.0",
    baseURL,
    secret: secret.length >= 32 ? secret : DEV_SEAM_SECRET,
    postgresUrl: env.POSTGRES_URL ?? DEV_POSTGRES_URL,
    trustedOrigins: shareUrl ? [shareUrl] : [],
    allowedOrigins: [...new Set([baseURL, ...(shareUrl ? [shareUrl] : [])])],
    descriptor: {
      authUrl: baseURL,
      relayUrl,
      shareUrl,
      ...(name ? { name } : {}),
      ...(networkAccess === "private" || networkAccess === "public" ? { networkAccess } : {}),
    },
    smtp,
    emailTransport,
    signIn: readSignInProviders(env, emailTransport),
    trustedProxies: readTrustedProxies(env.DOHC_AUTH_TRUSTED_PROXIES),
    testAuthSeam,
    crashReports: readSwitch(env.DOHC_CRASH_REPORTS, "DOHC_CRASH_REPORTS"),
    signUp: readSignUp(env.DOHC_SIGN_UP_EMAILS, env.WORKSPACE_API_RELAY_URL),
    analytics,
  };
}

// Each provider is on only with both its client ID and secret. Half of a pair
// stops the server, naming the missing variable.
export function readSignInProviders(
  env: NodeJS.ProcessEnv,
  emailTransport: EmailTransport,
): SignInOptions {
  const providers: SignInProviders = {};
  for (const [provider, prefix] of [
    ["google", "DOHC_AUTH_GOOGLE"],
    ["github", "DOHC_AUTH_GITHUB"],
  ] as const) {
    const clientId = env[`${prefix}_CLIENT_ID`]?.trim() ?? "";
    const clientSecret = env[`${prefix}_CLIENT_SECRET`]?.trim() ?? "";
    if (!clientId && !clientSecret) continue;
    if (!clientId || !clientSecret)
      throw new ConfigError(
        `${prefix}_${clientId ? "CLIENT_SECRET" : "CLIENT_ID"} must be set with ${prefix}_${clientId ? "CLIENT_ID" : "CLIENT_SECRET"}.`,
      );
    providers[provider] = { clientId, clientSecret };
  }
  return { providers, magicLink: emailTransport !== "none" };
}

function readSignUp(emails: string | undefined, relayUrl: string | undefined): ClosedSignUp | null {
  const listed = (emails ?? "")
    .split(",")
    .map(normalizeEmail)
    .filter((email) => email.length > 0);
  if (listed.length === 0) return null;
  const invalid = listed.find((email) => !/^[^\s@]+@[^\s@]+$/.test(email));
  if (invalid !== undefined) {
    throw new ConfigError(
      `DOHC_SIGN_UP_EMAILS must list email addresses separated by commas, got "${invalid}".`,
    );
  }
  if (!relayUrl?.trim()) {
    throw new ConfigError(
      "DOHC_SIGN_UP_EMAILS requires WORKSPACE_API_RELAY_URL, so people with a pending invite can sign up.",
    );
  }
  return { emails: new Set(listed), relayUrl: readInternalRelayOrigin(relayUrl) };
}

function readInternalRelayOrigin(relayUrl: string): string {
  let url: URL;
  try {
    url = new URL(relayUrl);
  } catch {
    throw new ConfigError(
      `WORKSPACE_API_RELAY_URL must be an absolute http(s) origin, got "${relayUrl}".`,
    );
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new ConfigError(
      `WORKSPACE_API_RELAY_URL must be an http(s) origin with no path or credentials, got "${relayUrl}".`,
    );
  }
  return url.origin;
}

function readTrustedProxies(value: string | undefined): Set<string> {
  try {
    return trustedAuthProxies(value);
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
}

function readSwitch(value: string | undefined, name: string): boolean {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "" || trimmed === "0") return false;
  if (trimmed === "1") return true;
  throw new ConfigError(`${name} must be 0 or 1, got "${value}".`);
}

function readPort(value: string | undefined): number {
  if (value === undefined || value.trim().length === 0) return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(
      `WORKSPACE_API_PORT must be a port number from 1 to 65535, got "${value}".`,
    );
  }
  return port;
}

/** An absolute http(s) origin: scheme and host only, no path, no credentials. */
function readOrigin(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an absolute http(s) origin, got "${value}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${name} must use http or https, got "${value}".`);
  }
  if (url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname)) {
    throw new ConfigError(`${name} must be an origin with no path or credentials, got "${value}".`);
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname))
    throw new ConfigError(`${name} must use HTTPS unless it is loopback.`);
  return url.origin;
}
