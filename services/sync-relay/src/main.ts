import { parsePublicEditRelease } from "@dohc/security-contract";
import {
  accountDisplayName,
  backfillUnnamedAccounts,
  type LookupUserDisplayNames,
} from "./accountDisplayName";
import {
  APP_PUBLICATION_MAX_FILES,
  APP_PUBLICATION_MAX_METADATA_BYTES,
  APP_PUBLICATION_MAX_BUNDLE_BYTES,
} from "@dohc/security-contract/app-publication";
import {
  createAccountSessionResolver,
  createPhoneCapableAccountSessionResolver,
  createPostgresAccountSessions,
  createSessionActorResolver,
  UnauthorizedError,
  type AccountSessions,
  type ResolveAccountSession,
  type ResolveActor,
} from "@dohc/workspace-auth/session";
import {
  createPostgresCredentialFence,
  type CredentialFence,
} from "@dohc/workspace-auth/credentialFence";
import { androidPushConfig, readApnsConfig, readPushConfig } from "./pushConfig";
import { createPushSender } from "./pushSender";
import { createApnsClient } from "./apnsClient";
import {
  createAppAuth,
  purgeAppSignInWorkspaces,
  sweepAppSignIns,
} from "@dohc/workspace-auth/appAuth";
import { DEV_POSTGRES_URL } from "@dohc/workspace-auth/devPostgres";
import { ACCOUNT_POOL, closeTimedOutConnections } from "@dohc/workspace-auth/accountPool";
import { accountStoreGuard } from "@dohc/workspace-auth/accountStore";
import { createSignInTurns } from "@dohc/workspace-auth/signInTurns";
import { createSmtpSender, smtpSettingsFromEnv } from "@dohc/workspace-auth/smtp";
import { SHARE_INVITATION_EMAIL_TIMEOUT_MS } from "./shareInvitationEmail";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import {
  canonicalIpAddress,
  fatal,
  loopbackDeclaredHttpsTransport,
  parseGracePeriodMs,
  TokenBucketLimiter,
} from "@dohc/service-http";
import {
  AnalyticsConfigError,
  createServiceAnalyticsClient,
  readAnalyticsEnvConfig,
  type ServiceAnalyticsConfig,
} from "@dohc/service-http/telemetry";
import { Pool, type QueryConfig } from "pg";
import { compileDatasetOperations } from "./datasetCompiler";
import { createVerifiedEmailLookups } from "./verifiedEmailLookups";
import { fencePendingAccountDeletions } from "./accountDeletionRoute";
import type { StorageContext } from "./storage/context";
import { GRANTED_INVENTORY_PAGE_SIZE } from "./storage/limits";
import { startLiveJournalCheck } from "./storage/liveJournalCheck";
import { ENGINE_API_MIN_SETTING, RELAY_API_VERSIONS, engineApiMinimum } from "./apiVersion";
import { pruneAutomationPresses } from "./automationPressRoutes";
import {
  parseNamedLiveBrowserHttpLimits,
  type NamedLiveBrowserHttpLimits,
} from "./namedLiveBrowserHttp";
import { openSyncRelayStorage } from "./storage";
import type { SyncRelayOpenPart } from "./storage/types";
import { createDeviceControl } from "./deviceControl";
import { readOwnerAdmissionConfig, startOwnerAdmission } from "./ownerAdmissionConfig";
import { liveValidation } from "./liveValidation.js";
import { startRelayMainThreadTiming } from "./relayMainThreadTiming.js";
import { readRelayDeviceDeliveryConfig } from "./deviceLiveHostConfig";
import { parseDeviceControlLimits } from "@dohc/live-session-contract/device-control";
import { startPublicationOperator } from "./appPublicationOperator";
import { operatorSecretPath, operatorSocketPath } from "./appPublicationOperatorProtocol";
import { startRelayDeployment } from "./relayDeployment";
import { restartAfterFailedWrite } from "./restartAfterFailedWrite";
import { checkReaderConfig } from "./readerConfig";
import { startServiceLiveHost, deleteConfiguredServiceWorkspaceRoots } from "./serviceLiveHost";
import { startEngineProjection } from "./engineProjection";
import { parseNamedLiveConfig } from "./namedLiveConfig";
import {
  readAppBackendParticipantLimit,
  readAppCollectionPolicy,
  readAppPublicationConfig,
} from "./appPublicationConfig";
import { createNamedFrameChanges } from "./liveHostChanges";
import { parseNamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-transport";
import { createAutomationRecordHost } from "./automationRecordHost";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { startSelfHostedLiveHost, deleteSelfHostedWorkspaceRoots } from "./selfHostedLiveHost";
import {
  NOTICE_POST_BUCKET_CAPACITY,
  NOTICE_POST_MAX_SENDERS,
  NOTICE_POST_REFILL_PER_SECOND,
} from "./noticeRoutes";
import { automationServerLabel, startAutomationServer } from "./automationServer";
import { isPublicHttpsOrigin, removeAutomationReplicas } from "./automationReplicas";
import { tombstoneSettledOperations } from "./operationPublication";
import { sweepInBatches } from "./chatWakes";
import { startServerCopies, type ServerCopies } from "./serverCopies";
import { untilRelayAnswers } from "./relayAnswers";
import { readAccountLimitConfig } from "./accountLimitConfig";
import {
  startRelay,
  type AccountLookups,
  type RelayLiveHosts,
  type RelayServerWork,
  type RelayServerWorkHost,
} from "./relay";
import { relayError } from "./errors";
import { serverLogLine } from "./serverLogWords";
import { createStartTimeline } from "./startTimeline";
import { resealWorkspaceSecrets, workspaceSecretKeyring } from "./workspaceSecretCrypto";

// Node starting, and every module above loading.
const startTimeline = createStartTimeline();
startTimeline.done("code");

const RELAY_ANSWER_WAIT_MS = 120_000;
/** How long a stop waits for the second copy. A server without one doesn't wait. */
const SECOND_COPY_STOP_WAIT_MS = 10_000;
const SHUTDOWN_GRACE_PERIOD_MS = parseGracePeriodMs(
  process.env.NODE_ENV === "test"
    ? process.env.SYNC_RELAY_TEST_SHUTDOWN_GRACE_PERIOD_MS
    : undefined,
  10_000,
);
const requestedPort =
  process.env.SYNC_RELAY_PORT === undefined ? 1788 : Number(process.env.SYNC_RELAY_PORT);
const secret = process.env.BETTER_AUTH_SECRET ?? "";
const nodeEnv = process.env.NODE_ENV;
const isDevOrTest = nodeEnv === "development" || nodeEnv === "test";
const testAuthSeam = process.env.SYNC_RELAY_TEST_AUTH === "1" && isDevOrTest;
const linkKey = process.env.DOHC_RELAY_LINK_KEY;
const trustedProxies = new Set(
  (process.env.DOHC_RELAY_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const address = canonicalIpAddress(entry);
      if (!address)
        fatal("FATAL: DOHC_RELAY_TRUSTED_PROXIES must contain exact proxy IP addresses.");
      return address;
    }),
);
const relayExchangeKey = process.env.DOHC_RELAY_EXCHANGE_KEY;
const selfHostedLive = process.env.DOHC_SELF_HOST_LIVE === "1";
let analyticsConfig: ServiceAnalyticsConfig | null;
try {
  analyticsConfig = readAnalyticsEnvConfig(process.env);
} catch (error) {
  fatal(
    `FATAL: ${error instanceof AnalyticsConfigError ? error.message : "invalid analytics configuration"}`,
  );
}
const analytics = analyticsConfig
  ? createServiceAnalyticsClient({ service: "sync-relay", config: analyticsConfig })
  : null;
if (
  process.env.DOHC_SELF_HOST_LIVE !== undefined &&
  !["0", "1"].includes(process.env.DOHC_SELF_HOST_LIVE)
)
  fatal("FATAL: DOHC_SELF_HOST_LIVE must be 0 or 1.");
const liveProfile = selfHostedLive ? selfHostLiveProfile() : undefined;
// This server runs its owners' automations: on by default under the supported
// self-host profile, off for development relays and tests unless they ask.
const automationsSetting = process.env.DOHC_RELAY_AUTOMATIONS;
if (automationsSetting !== undefined && !["0", "1"].includes(automationsSetting))
  fatal("FATAL: DOHC_RELAY_AUTOMATIONS must be 0 or 1.");
const automationsOn =
  automationsSetting === undefined ? selfHostedLive : automationsSetting === "1";
// Files over the ordinary upload limit stay on the computer that has them until
// this is on. Off keeps serving the large files a home already synced.
const largeFilesSetting = process.env.DOHC_RELAY_LARGE_FILES;
if (largeFilesSetting !== undefined && !["0", "1"].includes(largeFilesSetting))
  fatal("FATAL: DOHC_RELAY_LARGE_FILES must be 0 or 1.");
const engineApiMin =
  engineApiMinimum() ??
  fatal(
    `FATAL: ${ENGINE_API_MIN_SETTING} must be a whole number from 1 to ${RELAY_API_VERSIONS.max}.`,
  );
// This server keeps copies of workspaces to run their automations and to answer their owners' phones.
// A self-hosted server always keeps them; a development relay only while it runs automations.
const copiesOn = automationsOn || selfHostedLive;
if (
  selfHostedLive &&
  (process.env.DOHC_RELAY_SERVICE_HOST_CONFIG ||
    process.env.DOHC_RELAY_DEVICE_DELIVERY_CONFIG ||
    process.env.DOHC_DEVICE_CONTROL_LIMITS)
) {
  fatal(
    "FATAL: The self-host live service cannot replace a manually configured service or device host.",
  );
}
// A live host without the Markdown reader starts, but its Edit shares never go live.
if (selfHostedLive || process.env.DOHC_RELAY_SERVICE_HOST_CONFIG) {
  const reader = checkReaderConfig(process.env.DOHC_ENGINE_READER_CONFIG);
  if ("problem" in reader)
    fatal(
      `FATAL: Edit shares need the Markdown reader, but ${reader.problem}. DOHC_ENGINE_READER_CONFIG holds the startup.json that stage-engine-reader.mjs --self-host writes. The self-host image reads /opt/dohc-reader/engine-reader/startup.json, which is missing if the image was built without the reader.`,
    );
  // The engines this relay starts get the value checked here.
  process.env.DOHC_ENGINE_READER_CONFIG = reader.config;
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname) ||
    hostname === "[::1]"
  );
}

function validateShareWebOrigin(value: string | undefined): string | undefined {
  if (value === undefined) {
    if (!isDevOrTest) {
      fatal("FATAL: DOHC_RELAY_SHARE_WEB_ORIGIN must be set outside development/test.");
    }
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fatal("FATAL: DOHC_RELAY_SHARE_WEB_ORIGIN must be an absolute HTTP(S) origin.");
  }
  if (
    value.trim() !== value ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    value.includes("@") ||
    parsed.pathname !== "/" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    fatal(
      "FATAL: DOHC_RELAY_SHARE_WEB_ORIGIN must be an origin without credentials, a path, a query, or a fragment.",
    );
  }
  if (!isDevOrTest && parsed.protocol !== "https:") {
    fatal("FATAL: DOHC_RELAY_SHARE_WEB_ORIGIN must use HTTPS outside development/test.");
  }
  if (isDevOrTest && parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    fatal(
      "FATAL: DOHC_RELAY_SHARE_WEB_ORIGIN must use HTTPS unless its HTTP hostname is loopback in development/test.",
    );
  }
  return parsed.origin;
}

const shareWebOrigin = validateShareWebOrigin(process.env.DOHC_RELAY_SHARE_WEB_ORIGIN);
if (shareWebOrigin && !process.env.DOHC_RELAY_SHARE_WEB_URL)
  fatal("DOHC_RELAY_SHARE_WEB_ORIGIN requires DOHC_RELAY_SHARE_WEB_URL for account deletion.");

// Reject an unparseable SYNC_RELAY_PORT up front: Number("abc") is NaN and
// server.listen(NaN) fails with an obscure downstream error. Port 0 is
// allowed (bind an ephemeral port, used by the integration harness).
if (
  process.env.SYNC_RELAY_PORT !== undefined &&
  (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535)
) {
  fatal(
    `FATAL: SYNC_RELAY_PORT must be an integer in 0-65535, got "${process.env.SYNC_RELAY_PORT}".`,
  );
}

const accountLimitConfig = (() => {
  try {
    return readAccountLimitConfig(process.env);
  } catch (error) {
    return fatal(`FATAL: ${(error as Error).message}`);
  }
})();

// In production the relay reuses workspace-api's Postgres for session and
// share-account lookups. Falling back to a localhost default there would
// silently point auth at the wrong database; fail fast instead. The default
// stays available for dev/test convenience only.
if (!isDevOrTest && !testAuthSeam && process.env.POSTGRES_URL === undefined) {
  fatal(
    "FATAL: POSTGRES_URL must be set outside development/test (it must match workspace-api's database).",
  );
}

if (!isDevOrTest && !linkKey) {
  fatal("FATAL: DOHC_RELAY_LINK_KEY must be set outside development/test.");
}

const secretKeys = process.env.DOHC_RELAY_SECRET_KEYS;
const secretKeyring = (() => {
  try {
    return workspaceSecretKeyring({ linkKey, secretKeys });
  } catch (error) {
    return fatal(`FATAL: ${error instanceof Error ? error.message : String(error)}`);
  }
})();

if (!isDevOrTest && !relayExchangeKey) {
  fatal("FATAL: DOHC_RELAY_EXCHANGE_KEY must be set outside development/test.");
}

if (relayExchangeKey !== undefined && relayExchangeKey.length < 32) {
  fatal("FATAL: DOHC_RELAY_EXCHANGE_KEY must be at least 32 characters.");
}

// Empty leaves the public app review feed off.
const publicationFeedKey = process.env.DOHC_RELAY_PUBLICATION_FEED_KEY || undefined;
if (publicationFeedKey !== undefined && publicationFeedKey.length < 32) {
  fatal(
    `FATAL: DOHC_RELAY_PUBLICATION_FEED_KEY must be at least 32 characters, got ${publicationFeedKey.length}. Leave it empty to turn the feed off.`,
  );
}

if (process.env.SYNC_RELAY_TEST_AUTH === "1" && !isDevOrTest) {
  fatal(
    `FATAL: SYNC_RELAY_TEST_AUTH=1 requires NODE_ENV=development or test, got NODE_ENV=${nodeEnv ?? "(unset)"}. ` +
      "This fake bearer seam is test-only — refusing to start.",
  );
}

if (!testAuthSeam && secret.length < 32) {
  fatal("BETTER_AUTH_SECRET must be set (>=32 chars) and must match workspace-api's secret.");
}

const publicEditRelease = parsePublicEditRelease(
  process.env.DOHC_PUBLIC_EDIT_RELEASE === undefined
    ? selfHostedLive
      ? { version: 1 }
      : undefined
    : JSON.parse(process.env.DOHC_PUBLIC_EDIT_RELEASE),
);
const appPublicationLimits = (() => {
  try {
    return readAppPublicationConfig(process.env.DOHC_RELAY_APP_PUBLICATIONS);
  } catch {
    fatal("FATAL: DOHC_RELAY_APP_PUBLICATIONS must be 0 or 1.");
  }
})();
const appBackendMaxParticipantsPerGrant = (() => {
  try {
    return readAppBackendParticipantLimit(
      process.env.DOHC_RELAY_APP_BACKEND_MAX_PARTICIPANTS_PER_GRANT,
    );
  } catch (error) {
    fatal(
      `FATAL: ${error instanceof Error ? error.message : "invalid app backend participant limit"}`,
    );
  }
})();
const appCollectionPolicy = (() => {
  try {
    return readAppCollectionPolicy(process.env.DOHC_RELAY_APP_COLLECTION_MAX_CREATES_PER_GRANT);
  } catch (error) {
    fatal(`FATAL: ${error instanceof Error ? error.message : "invalid app collection policy"}`);
  }
})();
if (appCollectionPolicy && !appPublicationLimits) {
  fatal("FATAL: App collections require DOHC_RELAY_APP_PUBLICATIONS=1.");
}
const namedBrowserSessionLimits = loadNamedBrowserSessionLimits();
const namedLiveConfig = (() => {
  const value =
    process.env.DOHC_RELAY_NAMED_LIVE_CONFIG ??
    (liveProfile && JSON.stringify(liveProfile.namedLive));
  if (value === undefined) return undefined;
  if (
    !namedBrowserSessionLimits ||
    !shareWebOrigin ||
    !relayExchangeKey ||
    !linkKey ||
    !process.env.DOHC_RELAY_NAMED_LIVE_HOSTS
  ) {
    fatal(
      "FATAL: Named live routes require browser sessions, viewer origin, relay exchange and link keys, and explicit relay Host values.",
    );
  }
  try {
    return parseNamedLiveConfig(
      JSON.parse(value),
      process.env.DOHC_RELAY_NAMED_EDITOR_LIMITS !== undefined || liveProfile
        ? {
            maxPendingAdmissionRequests: namedBrowserSessionLimits.maxPendingRequests,
            maxPendingReadinessRequests: selfHostLiveProfile().desktopReadiness.maxPendingRequests,
          }
        : undefined,
    );
  } catch {
    fatal(
      "FATAL: DOHC_RELAY_NAMED_LIVE_CONFIG must provide every named live budget and validation policy.",
    );
  }
})();
const frameChanges = namedLiveConfig
  ? createNamedFrameChanges(namedLiveConfig.maxListeners)
  : undefined;
const linkLiveEnabled =
  process.env.DOHC_RELAY_LINK_LIVE === "1" ||
  (selfHostedLive && process.env.DOHC_RELAY_LINK_LIVE === undefined);
if (
  process.env.DOHC_RELAY_LINK_LIVE !== undefined &&
  !["0", "1"].includes(process.env.DOHC_RELAY_LINK_LIVE)
)
  fatal("FATAL: DOHC_RELAY_LINK_LIVE must be 0 or 1.");
if (linkLiveEnabled && !namedLiveConfig)
  fatal("FATAL: Link live routes require configured live admission limits.");
const desktopEditorLimits = (() => {
  const value =
    process.env.DOHC_RELAY_NAMED_EDITOR_LIMITS ??
    (liveProfile && JSON.stringify(liveProfile.editor));
  if (value === undefined) return undefined;
  if (!namedLiveConfig || !namedBrowserSessionLimits)
    fatal("FATAL: Desktop live editing requires configured named live routes.");
  try {
    const limits = parseNamedLiveBrowserLimits(JSON.parse(value));
    if (limits.provider.frames.receive.maxFrameBytes > namedLiveConfig.frames.receive.maxFrameBytes)
      throw Error();
    return limits;
  } catch {
    fatal(
      "FATAL: DOHC_RELAY_NAMED_EDITOR_LIMITS must provide bounded editor limits within relay frame capacity.",
    );
  }
})();
const dbPath = process.env.SYNC_RELAY_DB_PATH ?? join(tmpdir(), "dohc-sync-relay.sqlite");
const deploymentConfig = process.env.DOHC_RELAY_DEPLOYMENT_CONFIG;
const expectedNamespace = process.env.DOHC_RECOVERY_NAMESPACE;
if (
  expectedNamespace !== undefined &&
  (!deploymentConfig || testAuthSeam || !process.env.POSTGRES_URL)
)
  fatal("FATAL: Paired recovery requires the relay deployment and its account store.");
if (!isDevOrTest && !deploymentConfig)
  fatal(
    "FATAL: DOHC_RELAY_DEPLOYMENT_CONFIG must name an initialized deployment outside development/test.",
  );
if (deploymentConfig && process.env.SYNC_RELAY_DB_PATH !== undefined)
  fatal("FATAL: The deployment config owns the relay database path. Remove SYNC_RELAY_DB_PATH.");
const projectionExecutable = process.env.DOHC_RELAY_ENGINE_EXECUTABLE;
const projectionOptIn = process.env.DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION;
if (projectionOptIn !== undefined && !["0", "1"].includes(projectionOptIn))
  fatal("FATAL: DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION must be 0 or 1.");
if (projectionOptIn !== undefined && !isDevOrTest)
  fatal("FATAL: DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION is allowed only in development/test.");
if (projectionOptIn === "1")
  console.warn(
    "WARNING: DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION=1 permits document projection without OS memory isolation on non-Linux platforms.",
  );
if (!isDevOrTest && !projectionExecutable)
  fatal("FATAL: Document sharing requires DOHC_RELAY_ENGINE_EXECUTABLE outside development/test.");

// Production auth intentionally reuses workspace-api's Better Auth database
// and BETTER_AUTH_SECRET. A bearer token minted by workspace-api's desktop
// device flow is valid here only when POSTGRES_URL and BETTER_AUTH_SECRET
// match that service exactly; the relay has no separate login system.
let pool: Pool | undefined;
// Share-grant account lookups: production resolves against Better
// Auth's user table on the same Postgres the session check uses; the test
// seam maps "<userId>@dohc.test" <-> "<userId>" so share E2E can address
// recipients by email without a user database.
const TEST_EMAIL_SUFFIX = "@dohc.test";
let resolveUserIdByEmail: (email: string) => Promise<string | null> | string | null;
let lookupUserEmail: (userId: string) => Promise<string | null> | string | null;
let lookupVerifiedUserEmail: (userId: string) => Promise<string | null> | string | null;
let lookupUserDisplayName: (userId: string) => Promise<string | null> | string | null;
let lookupUserDisplayNames: LookupUserDisplayNames;
// The test seam has no browser sign-ins, so it serves no push subscriptions
// and no personal agent sign-in. Its Bearer identities are desktop sign-ins, or
// phones for `phone:<user>`. A test that needs the routes only an owner's
// computers call, such as its agents' wakes and runs, asks for them.
const accountResolvers: {
  actor: ResolveActor;
  session?: ResolveAccountSession;
  phoneCapableSession?: ResolveAccountSession;
  sessions?: AccountSessions;
  credentialFence?: CredentialFence;
} = testAuthSeam
  ? {
      actor: createTestActorResolver(),
      phoneCapableSession: createTestAccountSessionResolver(),
      ...(process.env.SYNC_RELAY_TEST_COMPUTER_ROUTES === "1"
        ? { session: refusingPhones(createTestAccountSessionResolver()) }
        : {}),
    }
  : await (async () => {
      const { createWorkspaceAuth } = await import("@dohc/workspace-auth/betterAuth");
      const checkAccountStore = accountStoreGuard(expectedNamespace, fatal);
      pool = new Pool({
        // Each connection logs its own failure, idle or in use. The pool listens only
        // while a connection is idle, so without this a connection lost during a query
        // ends the process instead of failing that query in its caller.
        onConnect(client) {
          client.on("error", (error) =>
            console.error("[sync-relay] A database connection failed.", serverLogLine(error)),
          );
          return checkAccountStore(client);
        },
        connectionString: process.env.POSTGRES_URL ?? DEV_POSTGRES_URL,
        // A request waiting for a connection Postgres can't give fails instead of hanging.
        connectionTimeoutMillis: 5_000,
        ...ACCOUNT_POOL,
      });
      closeTimedOutConnections(pool);
      pool.on("error", () => undefined);
      if (expectedNamespace !== undefined || process.env.DOHC_POSTGRES_HOST)
        (await pool.connect()).release();
      const auth = createWorkspaceAuth({
        pool,
        baseURL:
          process.env.SYNC_RELAY_AUTH_BASE_URL ?? `http://localhost:${requestedPort || 1788}`,
        secret,
        joinedReads: true,
      });
      const credentialFence = createPostgresCredentialFence(pool);
      const turns = createSignInTurns({
        pool,
        sessionCookie: (await auth.$context).authCookies.sessionToken.name,
        busy(cause) {
          if (cause !== undefined)
            console.error("[sync-relay] A sign-in check could not finish.", serverLogLine(cause));
          return relayError("server_busy");
        },
      });
      return {
        actor: createSessionActorResolver(auth, turns),
        session: createAccountSessionResolver(auth, turns),
        phoneCapableSession: createPhoneCapableAccountSessionResolver(auth, turns),
        sessions: createPostgresAccountSessions(pool, turns),
        credentialFence,
      };
    })();
startTimeline.done("accounts");
const pushConfig = (() => {
  try {
    return readPushConfig(process.env);
  } catch (error) {
    fatal(
      `FATAL: ${error instanceof Error ? error.message : "Invalid push sender configuration."}`,
    );
  }
})();
const apnsConfig = (() => {
  try {
    return readApnsConfig(process.env);
  } catch (error) {
    fatal(`FATAL: ${error instanceof Error ? error.message : "Invalid APNs configuration."}`);
  }
})();
const androidPush = pool ? androidPushConfig(pushConfig) : undefined;
const smtpSettings = (() => {
  try {
    return smtpSettingsFromEnv(process.env);
  } catch (error) {
    fatal(`FATAL: ${error instanceof Error ? error.message : "Invalid SMTP configuration."}`);
  }
})();
const sendEmail =
  smtpSettings && createSmtpSender(smtpSettings, { timeoutMs: SHARE_INVITATION_EMAIL_TIMEOUT_MS });

const documentProjection = projectionExecutable
  ? await startEngineProjection({
      engineExecutable: projectionExecutable,
      allowUnisolatedProjection: projectionOptIn === "1",
    }).catch((error: unknown) =>
      fatal(`FATAL: Document projection could not start: ${serverLogLine(error)}`),
    )
  : undefined;
startTimeline.done("engine check");
const storageOptions = {
  workspaceQuotaBytes: accountLimitConfig.workspaceQuotaBytes,
  accountLimits: accountLimitConfig.limits,
  pushConfigured: Boolean(pool && pushConfig),
  apnsConfigured: Boolean(pool && apnsConfig),
  androidVapidKeyId: androidPush?.keyId,
  largeFiles: largeFilesSetting === "1",
  ...(namedLiveConfig ? { liveTickets: { ...namedLiveConfig.tickets, now: Date.now } } : {}),
  opened: (part: SyncRelayOpenPart) => startTimeline.done(`database ${part}`),
};
const deployment = deploymentConfig
  ? await startRelayDeployment(deploymentConfig, storageOptions, expectedNamespace)
  : undefined;
const storage = deployment?.storage ?? openSyncRelayStorage(dbPath, storageOptions);
let shuttingDown = false;
const copiesRoot = process.env.DOHC_RELAY_SERVICE_HOST_ROOT;
restartAfterFailedWrite({
  storage,
  folders: [
    ...(deployment?.directories ?? [dirname(resolve(dbPath))]),
    // A start also writes here.
    ...(copiesRoot ? [copiesRoot] : []),
  ],
  shuttingDown: () => shuttingDown,
  checkEveryMs:
    nodeEnv === "test" && process.env.SYNC_RELAY_TEST_RESTART_CHECK_MS
      ? Number(process.env.SYNC_RELAY_TEST_RESTART_CHECK_MS)
      : undefined,
});
if (secretKeyring && secretKeys?.trim()) {
  const counts = resealWorkspaceSecrets(storage, secretKeyring);
  console.log(
    `[sync-relay] workspace secrets on key ${secretKeyring.activeId}: ${counts.resealed} resealed, ${counts.current} already current, ${counts.unreadable} unreadable, ${counts.changed} changed while resealing`,
  );
}
// Worker files are disposable materializations. The relay database retains authority and recovery history.
const datasetDirectory =
  deployment?.datasetDirectory ?? (await mkdtemp(join(tmpdir(), "dohc-relay-datasets-")));
const datasetHost = await storage.createDatasetHost({
  directory: datasetDirectory,
  // Collection file bytes outlive the process, beside the database that names them.
  blobDirectory: deployment?.datasetBlobDirectory ?? `${dbPath}-dataset-blobs`,
  limits: appPublicationLimits ?? {
    maxFiles: APP_PUBLICATION_MAX_FILES,
    maxMetadataBytes: APP_PUBLICATION_MAX_METADATA_BYTES,
    maxBundleBytes: APP_PUBLICATION_MAX_BUNDLE_BYTES,
  },
  publicEditRelease,
  maxParticipantsPerGrant: appBackendMaxParticipantsPerGrant,
  compileOperations: compileDatasetOperations,
  startupExclusive: Boolean(deployment),
  onShutdownError(error) {
    console.error("[sync-relay] dataset shutdown failed", serverLogLine(error));
  },
});

if (
  copiesOn &&
  (!deployment ||
    !linkKey ||
    !process.env.DOHC_RELAY_SERVICE_HOST_ROOT ||
    !process.env.DOHC_RELAY_ENGINE_EXECUTABLE ||
    !process.env.DOHC_RELAY_PUBLIC_ORIGIN)
) {
  fatal(
    "FATAL: Copies of workspaces on this server require a deployment, the link key, a persistent host root, the native engine executable, and the public HTTPS relay origin.",
  );
}
// The copies sync with this origin, and it issues the actor key of each phone write.
if (copiesOn && !isPublicHttpsOrigin(process.env.DOHC_RELAY_PUBLIC_ORIGIN!)) {
  fatal(
    "FATAL: DOHC_RELAY_PUBLIC_ORIGIN must be exactly an HTTPS origin, such as https://relay.example.com, with no path or trailing slash.",
  );
}
const automationServer = automationsOn
  ? { label: automationServerLabel(process.env.DOHC_SERVER_NAME) }
  : undefined;
const automationReplicaKey = copiesOn
  ? { key: Buffer.from(linkKey!), namespace: deployment!.history.namespace }
  : undefined;
// One limit per person for notices to others, shared by the route and this server's automations.
const noticePostRateLimiter = new TokenBucketLimiter(
  NOTICE_POST_BUCKET_CAPACITY,
  NOTICE_POST_REFILL_PER_SECOND,
  NOTICE_POST_MAX_SENDERS,
);

// `test:<user>` is one sign-in per user. `test-session:<sign-in>:<user>` names another.
function createTestActorResolver() {
  return (request: Request, workspaceId: string) => {
    const authorization = request.headers.get("authorization") ?? "";
    const match = /^Bearer (?:test|test-session:([A-Za-z0-9-]+)):([A-Za-z0-9_.:-]+)$/u.exec(
      authorization,
    );
    if (!match) throw new UnauthorizedError();
    const userId = match[2]!;
    return {
      userId,
      workspaceId,
      signIn: { sessionId: `test:${match[1] ?? userId}`, clientKind: "desktop" as const },
    };
  };
}

function createTestAccountSessionResolver(): ResolveAccountSession {
  const resolveActor = createTestActorResolver();
  return async (request) => {
    // `phone:<user>` is that person's signed-in phone. Workspace routes take only `test:<user>`.
    const phone = /^Bearer phone:([A-Za-z0-9_.:-]+)$/u.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (phone)
      return {
        userId: phone,
        sessionId: `phone:${phone}`,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        clientKind: "phone",
      };
    const { userId, signIn } = resolveActor(request, "");
    return {
      userId,
      sessionId: signIn.sessionId,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      clientKind: "desktop",
    };
  };
}

function refusingPhones(resolve: ResolveAccountSession): ResolveAccountSession {
  return async (request) => {
    const session = await resolve(request);
    if (session.clientKind === "phone") throw new UnauthorizedError();
    return session;
  };
}

if (testAuthSeam) {
  resolveUserIdByEmail = (email) =>
    email.endsWith(TEST_EMAIL_SUFFIX) && email.length > TEST_EMAIL_SUFFIX.length
      ? email.slice(0, -TEST_EMAIL_SUFFIX.length)
      : null;
  lookupUserEmail = (userId) => `${userId}${TEST_EMAIL_SUFFIX}`;
  lookupVerifiedUserEmail = lookupUserEmail;
  lookupUserDisplayName = (userId) => userId;
  lookupUserDisplayNames = (userIds) => new Map(userIds.map((id) => [id, id]));
} else {
  // Better Auth's canonical table/column names on the shared Postgres.
  ({ resolveUserIdByEmail, lookupVerifiedUserEmail } = createVerifiedEmailLookups(pool!));
  lookupUserEmail = async (userId) => {
    const result = await pool!.query<{ email: string }>(
      'SELECT email FROM "user" WHERE id = $1 LIMIT 1',
      [userId],
    );
    return result.rows[0]?.email ?? null;
  };
  lookupUserDisplayName = async (userId) => {
    const result = await pool!.query<{ name: string | null }>(
      'SELECT name FROM "user" WHERE id = $1 LIMIT 1',
      [userId],
    );
    return result.rows[0]?.name ?? null;
  };
  lookupUserDisplayNames = async (userIds) => {
    if (userIds.length === 0) return new Map();
    const result = await pool!.query<{ id: string; name: string | null }>({
      text: 'SELECT id, name FROM "user" WHERE id = ANY($1::text[])',
      values: [userIds],
      query_timeout: 5_000,
    } as QueryConfig & { query_timeout: number });
    return new Map(result.rows.map((row) => [row.id, row.name]));
  };
}
const lookupUserEmails: AccountLookups["lookupUserEmails"] = async (userIds) => {
  if (userIds.length === 0) return new Map();
  if (testAuthSeam) return new Map(userIds.map((id) => [id, `${id}${TEST_EMAIL_SUFFIX}`]));
  const emails = new Map<string, string>();
  // The unpaginated inventory can span more than one roster.
  const batchSize = GRANTED_INVENTORY_PAGE_SIZE + 1;
  for (let start = 0; start < userIds.length; start += batchSize) {
    const result = await pool!.query<{ id: string; email: string }>({
      text: 'SELECT id, email FROM "user" WHERE id = ANY($1::text[])',
      values: [userIds.slice(start, start + batchSize)],
      query_timeout: 5_000,
    } as QueryConfig & { query_timeout: number });
    for (const row of result.rows) emails.set(row.id, row.email);
  }
  return emails;
};

function loadNamedBrowserSessionLimits(): NamedLiveBrowserHttpLimits | undefined {
  const value =
    process.env.DOHC_RELAY_NAMED_BROWSER_SESSION_LIMITS ??
    (liveProfile && JSON.stringify(liveProfile.browserSessions));
  if (value === undefined) return undefined;
  if (!shareWebOrigin || !shareWebOrigin.startsWith("https://")) {
    fatal(
      "FATAL: DOHC_RELAY_SHARE_WEB_ORIGIN must be an HTTPS origin when named browser sessions are enabled.",
    );
  }
  if (!relayExchangeKey) {
    fatal("FATAL: DOHC_RELAY_EXCHANGE_KEY must be set when named browser sessions are enabled.");
  }
  try {
    return parseNamedLiveBrowserHttpLimits(JSON.parse(value));
  } catch {
    fatal(
      "FATAL: DOHC_RELAY_NAMED_BROWSER_SESSION_LIMITS must be valid JSON with all required positive limits within their supported bounds, a safe expiry timestamp, and capacity for the named session envelopes.",
    );
  }
}

// Presses from shared views go when their retention ends, whether or not
// more arrive or any host lists them. Settled phone writes become tombstones,
// chat wakes end and go, expired phone sign-ins' alerts end, and replaced phone app versions no launch
// still runs go, on the same schedule.
const AUTOMATION_PRESS_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
startRelayMainThreadTiming();
setInterval(() => {
  try {
    storage.purgeExpiredShareRemovals(Date.now());
  } catch (error) {
    console.error("[sync-relay] share removal prune failed:", serverLogLine(error));
  }
  try {
    storage.sweepExpiredPushDevices(Date.now());
  } catch (error) {
    console.error("[sync-relay] phone alert sweep failed:", serverLogLine(error));
  }
  try {
    storage.incomingWebhooks.pruneExpiredDeliveries(Date.now());
  } catch (error) {
    console.error("[sync-relay] incoming webhook delivery prune failed:", serverLogLine(error));
  }
  pruneAutomationPresses(storage, Date.now()).catch((error: unknown) => {
    console.error("[sync-relay] automation press prune failed:", serverLogLine(error));
  });
  tombstoneSettledOperations(storage, Date.now()).catch((error: unknown) => {
    console.error("[sync-relay] account operation tombstones failed:", serverLogLine(error));
  });
  const nowMs = Date.now();
  sweepInBatches(() => storage.sweepChatWakes(nowMs)).catch((error: unknown) => {
    console.error("[sync-relay] chat wake sweep failed:", serverLogLine(error));
  });
  sweepInBatches(() => storage.reclaimOwnerPublicationBatch(nowMs)).catch((error: unknown) => {
    console.error("[sync-relay] replaced owner app sweep failed:", serverLogLine(error));
  });
  if (pool)
    sweepAppSignIns(pool).catch((error: unknown) => {
      console.error("[sync-relay] app sign-in sweep failed:", serverLogLine(error));
    });
}, AUTOMATION_PRESS_PRUNE_INTERVAL_MS).unref();

const host = testAuthSeam ? "127.0.0.1" : (process.env.SYNC_RELAY_BIND ?? "0.0.0.0");
const trustedOwnerAccount = async (accountId: string) => ({
  accountId,
  name: (await accountDisplayName(lookupUserDisplayName, accountId)) ?? "Unnamed",
});
const serviceHostConfig = process.env.DOHC_RELAY_SERVICE_HOST_CONFIG;
let deviceControl: ReturnType<typeof createDeviceControl> | undefined;
let ownerAdmissionRun: Awaited<ReturnType<typeof startOwnerAdmission>> | undefined;
let configuredServiceHost: Awaited<ReturnType<typeof startServiceLiveHost>> | undefined;
let selfHost: Awaited<ReturnType<typeof startSelfHostedLiveHost>> | undefined;
const serviceHost = () => selfHost?.current() ?? configuredServiceHost;
// The device and service hosts, started once pending account deletions are fenced.
async function startLiveHosts(): Promise<RelayLiveHosts> {
  const deviceDeliveryConfig = process.env.DOHC_RELAY_DEVICE_DELIVERY_CONFIG;
  const ownerAdmissionPath = process.env.DOHC_RELAY_OWNER_ADMISSION_CONFIG;
  if (ownerAdmissionPath && !deviceDeliveryConfig)
    fatal("FATAL: Private owner admission requires configured device delivery.");
  let ownerAdmission: ReturnType<typeof readOwnerAdmissionConfig> | undefined;
  if (deviceDeliveryConfig && (!deployment || process.env.DOHC_DEVICE_CONTROL_LIMITS === undefined))
    fatal("FATAL: Device delivery requires an initialized deployment and device control limits.");
  if (process.env.DOHC_DEVICE_CONTROL_LIMITS !== undefined) {
    try {
      const limits = parseDeviceControlLimits(JSON.parse(process.env.DOHC_DEVICE_CONTROL_LIMITS));
      const delivery = deviceDeliveryConfig
        ? readRelayDeviceDeliveryConfig(deviceDeliveryConfig, limits)
        : undefined;
      if (ownerAdmissionPath && delivery) {
        ownerAdmission = readOwnerAdmissionConfig(
          ownerAdmissionPath,
          delivery.workspaceIds,
          trustedOwnerAccount,
        );
      }
      deviceControl = createDeviceControl({
        storage,
        relayExchangeKey: relayExchangeKey ?? "",
        hosts: new Set((process.env.DOHC_RELAY_DEVICE_CONTROL_HOSTS ?? "").split(",")),
        limits,
        ...(delivery && deployment
          ? {
              delivery: {
                config: delivery,
                history: deployment.history,
                ownerAdmission: ownerAdmission?.admission,
                frameChanges,
              },
            }
          : {}),
      });
    } catch (error) {
      // A configuration file that cannot be read is named by its path.
      fatal(`FATAL: Invalid device control configuration. ${serverLogLine(error)}`);
    }
  }
  ownerAdmissionRun =
    ownerAdmission && deviceControl && deployment
      ? startOwnerAdmission({
          config: ownerAdmission,
          storage,
          history: deployment.history,
          control: deviceControl,
          onError: (error) =>
            console.error("[sync-relay] private owner delivery:", serverLogLine(error)),
        })
      : undefined;
  if (serviceHostConfig && !deployment)
    fatal("FATAL: A service host requires an initialized relay deployment.");
  configuredServiceHost =
    serviceHostConfig && deployment
      ? await startServiceLiveHost({
          trustedAccount: trustedOwnerAccount,
          configPath: serviceHostConfig,
          storage,
          history: deployment.history,
          frameChanges,
        })
      : undefined;
  if (
    selfHostedLive &&
    (!deployment ||
      !frameChanges ||
      !linkKey ||
      !process.env.DOHC_RELAY_SERVICE_HOST_ROOT ||
      !process.env.DOHC_RELAY_ENGINE_EXECUTABLE ||
      !process.env.DOHC_RELAY_PUBLIC_ORIGIN)
  ) {
    fatal(
      "FATAL: Self-host live editing requires a deployment, a persistent host root, the native engine executable, and the public HTTPS relay origin.",
    );
  }
  selfHost = selfHostedLive
    ? await startSelfHostedLiveHost({
        trustedAccount: trustedOwnerAccount,
        storage,
        history: deployment!.history,
        frameChanges: frameChanges!,
        root: process.env.DOHC_RELAY_SERVICE_HOST_ROOT!,
        engineExecutable: process.env.DOHC_RELAY_ENGINE_EXECUTABLE!,
        relayOrigin: process.env.DOHC_RELAY_PUBLIC_ORIGIN!,
        key: Buffer.from(linkKey!),
        onError: (error) =>
          console.error("[sync-relay] self-host live service:", serverLogLine(error)),
      })
    : undefined;
  if (publicEditRelease) {
    const mode = storage.getLiveHostControl()?.configuredMode;
    if (
      !linkLiveEnabled ||
      !namedLiveConfig ||
      (mode === "service"
        ? !configuredServiceHost && !selfHost
        : mode === "device"
          ? !deviceControl || !deviceDeliveryConfig || !ownerAdmission
          : true)
    ) {
      fatal(
        "FATAL: Public Edit release requires link live routes and the configured service host or device delivery with owner admission.",
      );
    }
  }
  if (namedLiveConfig && !configuredServiceHost && !selfHost && !deviceControl)
    fatal("FATAL: Named live routes require an authenticated service or device host.");
  startTimeline.done("live host");
  return {
    service: serviceHost,
    selfHosted: selfHost,
    device: deviceControl,
    async deleteWorkspaces(manifest) {
      const ids = manifest.workspaces.map((row) => row.workspaceId);
      if (selfHost) await selfHost.deleteWorkspaces(manifest.workspaces);
      else if (deployment && process.env.DOHC_RELAY_SERVICE_HOST_ROOT)
        await deleteSelfHostedWorkspaceRoots(
          process.env.DOHC_RELAY_SERVICE_HOST_ROOT,
          deployment.history.namespace,
          manifest.workspaces,
        );
      await configuredServiceHost?.deleteWorkspaces(ids);
      if (serviceHostConfig) await deleteConfiguredServiceWorkspaceRoots(serviceHostConfig, ids);
      // The workspaces' app users live in Postgres, which only main holds.
      if (pool) await purgeAppSignInWorkspaces(pool, ids);
    },
  };
}

let publicationOperator: Awaited<ReturnType<typeof startPublicationOperator>> | undefined;
let automations: Awaited<ReturnType<typeof startAutomationServer>> | undefined;
let copies: ServerCopies | undefined;
const relayAnswered = Promise.withResolvers<void>();
const relayProbe = new AbortController();
// A server that keeps no copies removes them at start. One that runs no automations ends that reason for every copy.
const automationRoot = process.env.DOHC_RELAY_SERVICE_HOST_ROOT
  ? join(process.env.DOHC_RELAY_SERVICE_HOST_ROOT, "automations")
  : undefined;
const copyReplicas =
  automationReplicaKey && automationRoot
    ? {
        root: automationRoot,
        engineExecutable: process.env.DOHC_RELAY_ENGINE_EXECUTABLE!,
        relayOrigin: process.env.DOHC_RELAY_PUBLIC_ORIGIN!,
        relayAnswers: relayAnswered.promise,
        ...automationReplicaKey,
      }
    : undefined;
// The publication operator, automations and copies, started once the live hosts are.
async function startServerWork(application: RelayServerWorkHost): Promise<RelayServerWork> {
  const selfHosted = selfHost;
  publicationOperator = await startPublicationOperator(
    storage,
    operatorSocketPath(),
    operatorSecretPath(),
    ({ ownerUserId, workspaceId, publicationId }) =>
      application.endPhoneAppLaunches({ userId: ownerUserId, workspaceId, publicationId }),
  );
  // Their phone writes settle first, in an engine started for that alone when the server has one.
  if (!copiesOn && automationRoot) {
    await removeAutomationReplicas(
      storage,
      automationRoot,
      deployment && process.env.DOHC_RELAY_ENGINE_EXECUTABLE
        ? {
            namespace: deployment.history.namespace,
            engineExecutable: process.env.DOHC_RELAY_ENGINE_EXECUTABLE,
          }
        : undefined,
    );
  }
  if (!automationsOn && copiesOn) storage.endCopyReasonEverywhere("automation");
  // No phone read is open at start, but one a crash cut short can leave the reason a pass gave back after "Show on phone" went off.
  if (copiesOn) storage.endAccountReasonsOfHiddenOrDisownedCopies();
  automations =
    automationServer && copyReplicas
      ? await startAutomationServer({
          storage,
          server: automationServer,
          datasetHost,
          replicas: copyReplicas,
          readOwnerShares: application.readOwnerShares,
          executeOutboundWebhook: application.executeOutboundWebhook,
          lookupUserDisplayName: (userId) => lookupUserDisplayName(userId),
          noticeLimiter: noticePostRateLimiter,
          ...(deployment && namedLiveConfig
            ? {
                recordDelivery: createAutomationRecordHost({
                  storage,
                  namespace: deployment.history.namespace,
                  serviceHost,
                  ...(deviceControl ? { deviceHost: deviceControl } : {}),
                  lookupUserDisplayName,
                  bounds: namedLiveConfig.host,
                  validate: namedLiveConfig.validate,
                }),
              }
            : {}),
          ...(selfHosted
            ? {
                live: {
                  ledger: (workspaceId: string) => selfHosted.automationLedger(workspaceId),
                  workspaces: () => selfHosted.automationWorkspaces(),
                  onEvent: selfHosted.onAutomationEvent,
                },
              }
            : {}),
          onError: (context, error) =>
            console.error(`[sync-relay] automations: ${context}:`, serverLogLine(error)),
          ...(analytics
            ? { onRunCompleted: (outcome) => analytics.track("server_automation_ran", { outcome }) }
            : {}),
        })
      : undefined;
  copies =
    automations?.copies ??
    (copyReplicas
      ? await startServerCopies({
          ...copyReplicas,
          storage,
          onError: (error, workspaceId) =>
            console.error(
              workspaceId === undefined
                ? "[sync-relay] copies of workspaces:"
                : `[sync-relay] copy of workspace "${workspaceId}":`,
              serverLogLine(error),
            ),
        })
      : undefined);
  startTimeline.done("apps and automations");
  return { automations, copies, automationsOn };
}

let journalCheck: ReturnType<typeof startLiveJournalCheck> | undefined;
// pg reads query_timeout from each query's config, but its QueryConfig type doesn't declare it.
const pushQuery = (text: string, values: unknown[]): QueryConfig & { query_timeout: number } => ({
  text,
  values,
  query_timeout: 5000,
});
const pushSender = createPushSender({
  storage: storage as StorageContext,
  config: pool ? pushConfig : undefined,
  apns: pool && apnsConfig ? createApnsClient(apnsConfig) : undefined,
  async lookupAccountName(userId, signal) {
    signal.throwIfAborted();
    const result = await pool!.query<{ name: string | null }>(
      pushQuery('SELECT name FROM "user" WHERE id = $1 LIMIT 1', [userId]),
    );
    signal.throwIfAborted();
    return result.rows[0]?.name ?? null;
  },
  async sessionIsValid(session, signal) {
    signal.throwIfAborted();
    const result = await pool!.query(
      pushQuery(
        `SELECT 1 FROM "session" s JOIN "user" u ON u.id = s."userId"
      WHERE s.id = $1 AND s."userId" = $2 AND s."expiresAt" > now()`,
        [session.sessionId, session.userId],
      ),
    );
    signal.throwIfAborted();
    return result.rowCount === 1;
  },
  onError: () => console.error("[sync-relay] Push delivery could not finish."),
  onApnsRefused: () =>
    console.error(
      "[sync-relay] Apple refused the APNs key, team, or topic. iPhone alerts wait 20 minutes.",
    ),
});

const relay = await startRelay({
  storage,
  deployment,
  datasetHost,
  accounts: {
    ...accountResolvers,
    lookups: {
      resolveUserIdByEmail,
      lookupUserEmail,
      lookupUserEmails,
      lookupVerifiedUserEmail,
      lookupUserDisplayName,
      lookupUserDisplayNames,
    },
    internalKey: secret,
    ...(accountLimitConfig.planKey ? { accountPlanKey: accountLimitConfig.planKey } : {}),
    async pendingDeletions(deletions) {
      startTimeline.done("collections");
      const pending = pool ? await fencePendingAccountDeletions(pool, deletions) : [];
      startTimeline.done("account deletions");
      return pending;
    },
  },
  linkKey,
  exchangeKey: relayExchangeKey,
  ...(publicationFeedKey ? { publicationFeedKey } : {}),
  serviceReplication: selfHostedLive || undefined,
  automationReplication: copiesOn || undefined,
  shareWeb: shareWebOrigin
    ? {
        origin: shareWebOrigin,
        url: process.env.DOHC_RELAY_SHARE_WEB_URL,
        browserSessions: namedBrowserSessionLimits,
      }
    : undefined,
  publicEditRelease,
  live: namedLiveConfig
    ? {
        config: namedLiveConfig,
        hosts: new Set(process.env.DOHC_RELAY_NAMED_LIVE_HOSTS!.split(",")),
        frameChanges: frameChanges!,
        link: linkLiveEnabled || undefined,
        editor: desktopEditorLimits,
      }
    : undefined,
  liveHosts: startLiveHosts,
  serverWork: startServerWork,
  listen: { port: requestedPort, host },
  application: {
    ...(analytics ? { onWorkspaceCreated: () => analytics.track("sync_workspace_activated") } : {}),
    billingUrl: accountLimitConfig.billingUrl,
    ...(apnsConfig ? { apnsConfig } : {}),
    ...(androidPush ? { androidPush } : {}),
    ...(sendEmail ? { sendShareInvitationEmail: sendEmail } : {}),
    // App sign-in codes go out through the same mail server, which answers within its 5 second timeout.
    ...(pool && shareWebOrigin
      ? {
          appAuth: createAppAuth({
            pool,
            secret,
            siteOrigin: shareWebOrigin,
            sendEmail:
              sendEmail ?? (() => Promise.reject(new Error("This dohc server can't email codes."))),
          }),
        }
      : {}),
    secretKeyring,
    ...(nodeEnv === "test" && process.env.DOHC_TEST_APP_EXTERNAL_ORIGIN
      ? {
          appExternalTransport: loopbackDeclaredHttpsTransport(
            process.env.DOHC_TEST_APP_EXTERNAL_ORIGIN,
          ),
        }
      : {}),
    appPublicationLimits,
    appCollectionPolicy,
    noticePostRateLimiter,
    relayPublicOrigin: process.env.DOHC_RELAY_PUBLIC_ORIGIN,
    ...(automationServer ? { automationServer } : {}),
  },
  engineApiMin,
  trustedProxies,
  healthPresence: testAuthSeam || undefined,
});
// First, so the work started below is not counted as binding the port.
startTimeline.done("listening");
journalCheck = startLiveJournalCheck((storage as StorageContext).db);
pushSender.start();
const accountNameBackfillAbort = new AbortController();
const accountNameBackfill = backfillUnnamedAccounts({
  storage,
  lookupUserDisplayNames,
  signal: accountNameBackfillAbort.signal,
  onError: (error) =>
    console.error("[sync-relay] account name backfill failed:", serverLogLine(error)),
});
if (copyReplicas)
  void untilRelayAnswers(copyReplicas.relayOrigin, {
    withinMs: RELAY_ANSWER_WAIT_MS,
    retryMs: 500,
    signal: relayProbe.signal,
  }).then(() => {
    if (!relayProbe.signal.aborted) relayAnswered.resolve();
  });
const actualPort = Number(new URL(relay.url).port) || requestedPort;
console.log(`[sync-relay] listening on ${host}:${actualPort}`);
console.log(`[sync-relay] ${startTimeline.line()}`);
console.log(`SYNC_RELAY_LISTENING host=${host} port=${actualPort}`);
if (testAuthSeam) console.log("[sync-relay] SYNC_RELAY_TEST_AUTH seam ENABLED (dev/test only)");

// The first SIGINT or SIGTERM stops new work, closes the relay, then what it ran on, then exits.
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  deviceControl?.close();
  void ownerAdmissionRun
    ?.close()
    .catch((error) =>
      console.error("[sync-relay] private owner delivery shutdown:", serverLogLine(error)),
    );
  void pushSender.close().catch(() => console.error("[sync-relay] Push sender could not close."));
  journalCheck?.close();
  relayProbe.abort();
  void (async () => {
    await relay.close({ gracePeriodMs: SHUTDOWN_GRACE_PERIOD_MS });
    await pushSender.close();
    await publicationOperator?.close();
    await documentProjection?.close();
    await ownerAdmissionRun?.close();
    await selfHost?.close();
    await configuredServiceHost?.close();
    await liveValidation.close();
    await datasetHost.close();
    if (!deployment)
      await rm(datasetDirectory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    // The fence listener holds a pool client, so it closes before the pool ends.
    accountNameBackfillAbort.abort();
    await accountNameBackfill;
    // What the second copy doesn't have by then, the next start sends.
    await Promise.race([
      deployment?.saved(),
      sleep(SECOND_COPY_STOP_WAIT_MS, undefined, { ref: false }),
    ]).catch(() => {});
    if (deployment) await deployment.close();
    else storage.close();
    try {
      await Promise.allSettled([analytics?.flush(), pool?.end()]);
    } finally {
      process.exit(0);
    }
  })();
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
