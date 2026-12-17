import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { closeServer, jsonResponse, serveFetchHandler, waitsOnQuery } from "@dohc/service-http";
import {
  APP_LAUNCH_PURGE_BATCH,
  APP_LAUNCH_PURGE_KEY_HEADER,
  APP_LAUNCH_PURGE_PATH,
  appLaunchPurgeKey,
} from "@dohc/security-contract/account-deletion";
import { appBackendLimit } from "@dohc/security-contract/app-backend";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import {
  ACCOUNT_DELETION_KEY_HEADER,
  ACCOUNT_DELETION_PATH,
  accountDeletionFenceKey,
  accountDeletionKey,
} from "@dohc/workspace-auth/accountDeletion";
import type { CredentialFence } from "@dohc/workspace-auth/credentialFence";
import type {
  AccountSessions,
  ResolveAccountSession,
  ResolveActor,
} from "@dohc/workspace-auth/session";
import { SIGN_UP_INVITE_PATH, signUpInviteKey } from "@dohc/workspace-auth/signUp";
import type { NamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-transport";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { ACCOUNT_PLAN_PATH, createAccountPlanRoute } from "./accountLimitRoutes";
import { isCompressibleRelayRead } from "./accountOperationRoutes";
import { RELAY_API_VERSIONS, relayApiVersionRefusal, relayApiVersionsFor } from "./apiVersion";
import {
  AUTOMATION_REPLICA_BEARER_PREFIX,
  authorizeAutomationReplication,
  carriesAutomationReplicaBearer,
} from "./automationReplicaCredential";
import type { startAutomationServer } from "./automationServer";
import type { RelayDatasetHost } from "./datasetHost";
import type { createDeviceControl } from "./deviceControl";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorBody, errorResponse, notFound, relayError } from "./errors";
import type { HeldDocumentHost } from "./heldDocumentRoutes";
import { isLinkLivePath } from "./linkEndpointPath";
import { createLinkLiveResolver } from "./linkLiveBrowserAuth";
import { createLinkLiveHttp } from "./linkLiveHttp";
import { liveNoteStanding, normalizeLinkRefusal, opaqueLinkRefusal } from "./linkRefusal";
import { hashRelayExchangeKey, verifyRelayExchangeKey } from "./linkSecurity";
import { createLiveConnectionAdmission } from "./liveConnectionAdmission";
import { createLiveMembershipRegistry } from "./liveMembership";
import type { LiveDocumentKey } from "@dohc/live-session-contract/live-update-admission";
import type { OwnerOutboxAdmission } from "./ownerOutboxDelivery";
import {
  createLiveRooms,
  LiveRoomBindingEndedError,
  LiveRoomTerminalHostError,
  type LiveRooms,
} from "./liveRoom";
import { isObjectMutationFenced } from "./storage/serviceHostEnrollment";
import { createLiveTickets } from "./liveTickets";
import { createNamedDesktopLive } from "./namedDesktopLive";
import type { NamedLiveBrowserHttpLimits } from "./namedLiveBrowserHttp";
import type { parseNamedLiveConfig } from "./namedLiveConfig";
import { captureOwnerLiveFrameHost, type NamedFrameNativeHost } from "./namedLiveFrameHost";
import { createLiveHostReports } from "./namedLiveHostReports";
import {
  createNamedLiveRoutes,
  createOwnerLiveRoutes,
  createPersonalLiveRoutes,
} from "./namedLiveRoutes";
import { createPersonalLiveDocumentRoute } from "./personalLiveDocumentRoutes";
import {
  createPhoneMemberLiveSessions,
  createPhonePages,
  type PhoneMemberLiveSessions,
  type PhonePages,
} from "./phonePages";
import { PresenceHub } from "./presence";
import { relayClientAddress } from "./relayClientAddress";
import { guardRelayResponses } from "./relayResponseStanding";
import {
  maxRequestBodyBytes,
  oversizedBodyAnswer,
  parseLiveRoute,
  streamsRequestBody,
  type LiveBodyBudgets,
  type LiveRouteHandlers,
} from "./relayRoutes";
import type { LiveHostChanges } from "./relayWriteChanges";
import { createPublicationFeedRoutes, publicationFeedPattern } from "./publicationFeedRoutes";
import { relayEntryPattern, SYNC_RELAY_REQUEST_LOG } from "./requestLog";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { selfHostedLiveHostId, type startSelfHostedLiveHost } from "./selfHostedLiveHost";
import type { ServerCopies } from "./serverCopies";
import {
  createSyncRelayHandler,
  requestBodyCaller,
  type CreateSyncRelayHandlerOptions,
} from "./server";
import { authorizeServiceHostReplication } from "./serviceHostCredential";
import {
  createServiceHostEnrollmentRoutes,
  serviceHostReadiness,
} from "./serviceHostEnrollmentRoutes";
import { createServiceHostReplication } from "./serviceHostReplication";
import type { startServiceLiveHost } from "./serviceLiveHost";
import { createSignUpInviteRoute } from "./signUpInviteRoute";
import type { DeletionManifest } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import type { LiveJournalHistoryAuthority } from "./storage/liveJournalHistory";
import { liveRoomPaused } from "./storage/liveRoomPauses";
import type { SyncRelayStorage } from "./storage/types";

export type NamedLiveConfig = ReturnType<typeof parseNamedLiveConfig>;
type RelayApplication = ReturnType<typeof createSyncRelayHandler>;
type ServiceLiveHost = Awaited<ReturnType<typeof startServiceLiveHost>>;
/** What the relay reads of a session service: captures, a link reader's early state, and held documents. */
export type ServiceHostPort = Pick<ServiceLiveHost, "readAwakeState"> &
  HeldDocumentHost & {
    captureNative(binding: LiveObjectBinding, signal: AbortSignal): Promise<NamedFrameNativeHost>;
  };

export interface Relay {
  /** http://host:port the server bound. */
  readonly url: string;
  /**
   * Ends live sockets and waits for upgrades in flight, closes the server within `gracePeriodMs` (default 0), then
   * closes the rooms, the server work and the application. Idempotent. Runs every step and rejects with the first
   * failure. Closes only what startRelay made: never storage, the dataset host, the live hosts, or anything else
   * the caller passed or a port returned.
   */
  close(options?: { gracePeriodMs?: number }): Promise<void>;
}

export interface RelayOptions {
  /** Opened and seeded by the caller. */
  storage: SyncRelayStorage;
  deployment?: { history: LiveJournalHistoryAuthority };
  /** The caller opens and closes it. */
  datasetHost?: RelayDatasetHost;
  accounts: RelayAccounts;
  /** Signs live tickets, and issues links. */
  linkKey?: string;
  /** Checks share-web's exchange hop. Without it, development and tests let every caller through. */
  exchangeKey?: string;
  /** Service-host replication bearers. Needs `deployment` and `linkKey`. */
  serviceReplication?: true;
  /** Automation-replica bearers for this server's copies. Needs `deployment` and `linkKey`. */
  automationReplication?: true;
  shareWeb?: { origin: string; url?: string; browserSessions?: NamedLiveBrowserHttpLimits };
  /** Public Edit links. Link live routes need it too. */
  publicEditRelease?: CreateSyncRelayHandlerOptions["publicEditRelease"];
  /** Absent: every live path gives a bare 404 and every live upgrade is destroyed (or goes to the device). */
  live?: {
    config: NamedLiveConfig;
    /** Absent: startRelay binds first and allows the loopback host:port it bound. */
    hosts?: ReadonlySet<string>;
    /** The one instance the caller also hands its hosts. */
    frameChanges: LiveHostChanges;
    link?: true;
    /** Desktop, member and phone editing. */
    editor?: NamedLiveBrowserLimits;
  };
  /** Called once, after pending account deletions are fenced and before listen. The caller keeps and closes what it starts. */
  liveHosts?: () => RelayLiveHosts | Promise<RelayLiveHosts>;
  /** Called once, after the live hosts start and before listen. startRelay closes the result. */
  serverWork?: (application: RelayServerWorkHost) => Promise<RelayServerWork>;
  /** Default: an ephemeral port on 127.0.0.1. */
  listen?: { port: number; host: string };
  /** Options only main passes, unchanged. */
  application?: Pick<
    CreateSyncRelayHandlerOptions,
    | "onWorkspaceCreated"
    | "pushVapidPublicKey"
    | "billingUrl"
    | "pushHosts"
    | "apnsConfig"
    | "sendShareInvitationEmail"
    | "secretKeyring"
    | "appExternalTransport"
    | "appPublicationLimits"
    | "appCollectionPolicy"
    | "noticePostRateLimiter"
    | "relayPublicOrigin"
    | "automationServer"
  >;
  engineApiMin?: number;
  /** Keys the public app review feed. Absent: its routes answer 404. */
  publicationFeedKey?: string;
  trustedProxies?: ReadonlySet<string>;
  /** /health also reports the presence hub, for tests. */
  healthPresence?: true;
}

export type AccountLookups = Pick<
  CreateSyncRelayHandlerOptions,
  | "resolveUserIdByEmail"
  | "lookupUserEmail"
  | "lookupUserEmails"
  | "lookupVerifiedUserEmail"
  | "lookupUserDisplayName"
  | "lookupUserDisplayNames"
>;
type AccountDeletions = ReturnType<typeof createAccountDeletionRoute>;

export interface RelayAccounts {
  actor: ResolveActor;
  session?: ResolveAccountSession;
  /** Absent: owner live is off. */
  phoneCapableSession?: ResolveAccountSession;
  sessions?: AccountSessions;
  credentialFence?: CredentialFence;
  lookups?: AccountLookups;
  /** Keys /internal/*, which answer only from 32 characters. */
  internalKey?: string;
  /** Keys /internal/account-plans/*, which don't exist without it. */
  accountPlanKey?: string;
  inviteLinkSignUp?: boolean;
  /** Fences the account deletions a previous run left pending. startRelay finishes them once it listens. */
  pendingDeletions?(
    deletions: Pick<AccountDeletions, "fence">,
  ): Promise<readonly { user_id: string; email: string }[]>;
}

export interface RelayLiveHosts {
  /** Read on every capture. */
  service?: () => ServiceHostPort | undefined;
  selfHosted?: Awaited<ReturnType<typeof startSelfHostedLiveHost>>;
  /** Takes every upgrade no live route takes. */
  device?: ReturnType<typeof createDeviceControl>;
  /** The hosts' step of an account deletion, between server work and datasets. */
  deleteWorkspaces?(manifest: DeletionManifest): Promise<void>;
}

export interface RelayServerWork {
  automations?: Awaited<ReturnType<typeof startAutomationServer>> | undefined;
  copies?: ServerCopies | undefined;
  /** /ready reports off, on or unavailable. */
  automationsOn: boolean;
}

export type RelayServerWorkHost = Pick<
  RelayApplication,
  "readOwnerShares" | "executeOutboundWebhook" | "endPhoneAppLaunches"
>;

const NOT_FOUND = () =>
  Promise.resolve(Response.json({ ok: false, error: "not found" }, { status: 404 }));
const OWNER_LIVE_UPGRADE = /^\/sync\/workspaces\/[^/]+\/live\/owner(?:\?|$)/;
// Bodies that handlers have read and not yet answered. Handlers read only
// after checking the caller's credential; past either limit the caller gets
// server_busy and retries. One credential's share covers the uploads and log
// push a desktop sends at once.
const BODIES_IN_FLIGHT = {
  maxBytes: 256 * 1024 * 1024,
  maxBytesPerCaller: 128 * 1024 * 1024,
  caller: requestBodyCaller,
};

/**
 * The relay: its application, live routes, account deletion, request pipeline and upgrades, listening. Reads no
 * environment variable, installs no signal handler and never exits. A start that fails partway closes what it made.
 */
export async function startRelay(options: RelayOptions): Promise<Relay> {
  const { storage, deployment, datasetHost, accounts, linkKey, shareWeb, publicEditRelease } =
    options;
  const shareWebOrigin = shareWeb?.origin;
  const relayExchangeKey = options.exchangeKey;
  const relayExchangeKeyHash =
    relayExchangeKey === undefined ? undefined : hashRelayExchangeKey(relayExchangeKey);
  const namedBrowserSessionLimits = shareWeb?.browserSessions;
  const desktopEditorLimits = options.live?.editor;
  const frameChanges = options.live?.frameChanges;
  const resolveActor = accounts.actor;
  const resolveAccountSession = accounts.session;
  const resolvePhoneCapableAccountSession = accounts.phoneCapableSession;
  const lookupUserDisplayName = accounts.lookups?.lookupUserDisplayName;
  const lookupUserDisplayNames = accounts.lookups?.lookupUserDisplayNames;
  const internalKey = accounts.internalKey ?? "";
  const engineApiMin = options.engineApiMin ?? RELAY_API_VERSIONS.min;
  const listenOn = options.listen ?? { port: 0, host: "127.0.0.1" };
  // A URL and a Host header put an IPv6 address in brackets.
  const urlHost = listenOn.host.includes(":") ? `[${listenOn.host}]` : listenOn.host;

  // One wait hub for every route that writes the log, so a write any of them takes wakes every wait on it.
  const discussionActivity = new DiscussionActivityHub();
  const automationReplicaKey =
    options.automationReplication && deployment && linkKey
      ? { key: Buffer.from(linkKey), namespace: deployment.history.namespace }
      : undefined;
  const automationReplication = automationReplicaKey
    ? createServiceHostReplication({
        storage,
        prefix: AUTOMATION_REPLICA_BEARER_PREFIX,
        activity: discussionActivity,
        authorize: (input) =>
          authorizeAutomationReplication(storage, { ...automationReplicaKey, ...input }),
        lookupUserDisplayName,
        lookupUserDisplayNames,
      })
    : undefined;
  const serviceReplication =
    options.serviceReplication && deployment && linkKey
      ? (() => {
          const credential = { key: Buffer.from(linkKey), namespace: deployment.history.namespace };
          return createServiceHostReplication({
            storage,
            prefix: "dohc-service-v1.",
            hostedFeed: true,
            activity: discussionActivity,
            authorize: (input) =>
              authorizeServiceHostReplication(storage, { ...credential, ...input }),
            lookupUserDisplayName,
            lookupUserDisplayNames,
          });
        })()
      : undefined;

  // One in-memory presence hub for the whole process: the ephemeral awareness
  // transport is never persisted, so it lives only here and is lost on restart
  // (by design — presence is not durable).
  const presence = new PresenceHub();

  let hosts: RelayLiveHosts = {};
  let work: RelayServerWork | undefined;
  let liveRooms: LiveRooms | undefined;
  let phonePages: PhonePages | undefined;
  let ownerLive: ReturnType<typeof createOwnerLiveRoutes> | undefined;
  let namedLive: ReturnType<typeof createNamedLiveRoutes> | undefined;
  let linkLive: ReturnType<typeof createNamedLiveRoutes> | undefined;
  let linkLiveHttp: ReturnType<typeof createLinkLiveHttp> | undefined;
  let desktopLive: ReturnType<typeof createNamedLiveRoutes> | undefined;
  let phoneLive: ReturnType<typeof createNamedLiveRoutes> | undefined;
  let phoneMemberSessions: PhoneMemberLiveSessions | undefined;
  let desktopAdmission: ReturnType<typeof createNamedDesktopLive> | undefined;
  let memberAdmission: ReturnType<typeof createNamedDesktopLive> | undefined;
  let serviceEnrollment: ReturnType<typeof createServiceHostEnrollmentRoutes> | undefined;
  let personalLiveDocument: ReturnType<typeof createPersonalLiveDocumentRoute> | undefined;
  let personalLive: ReturnType<typeof createPersonalLiveRoutes> | undefined;
  const serviceHost = () => hosts.service?.();

  const relayApplication = createSyncRelayHandler({
    ...options.application,
    ...accounts.lookups,
    discussionActivity,
    liveRooms: () => liveRooms,
    // Only a session service keeps hosted replicas, so only it holds documents for released retained work.
    heldDocumentHost: () =>
      storage.getLiveHostControl()?.configuredMode === "service" ? serviceHost() : undefined,
    storage,
    resolveActor,
    ...(resolveAccountSession ? { resolveAccountSession } : {}),
    ...(resolvePhoneCapableAccountSession ? { resolvePhoneCapableAccountSession } : {}),
    ...(accounts.sessions ? { accountSessions: accounts.sessions } : {}),
    ownerLiveSockets: () =>
      ownerLive || desktopLive || phoneLive || phoneMemberSessions
        ? {
            stopSession: (userId, sessionId) => {
              ownerLive?.stopSession(userId, sessionId);
              desktopLive?.stopSession(userId, sessionId);
              phoneLive?.stopSession(userId, sessionId);
              phoneMemberSessions?.stopSession(userId, sessionId);
            },
            stopPhoneWorkspace: (userId, workspaceId) => {
              ownerLive?.stopPhoneWorkspace(userId, workspaceId);
              phoneLive?.stopPhoneWorkspace(userId, workspaceId);
              phoneMemberSessions?.stopPhoneWorkspace(userId, workspaceId);
            },
          }
        : undefined,
    liveSockets: () =>
      ownerLive ||
      namedLive ||
      linkLive ||
      personalLive ||
      desktopLive ||
      phoneLive ||
      phoneMemberSessions
        ? {
            stopWorkspace: (workspaceId) => {
              ownerLive?.stopWorkspace(workspaceId);
              namedLive?.stopWorkspace(workspaceId);
              linkLive?.stopWorkspace(workspaceId);
              personalLive?.stopWorkspace(workspaceId);
              desktopLive?.stopWorkspace(workspaceId);
              phoneLive?.stopWorkspace(workspaceId);
              phoneMemberSessions?.stopWorkspace(workspaceId);
            },
          }
        : undefined,
    ...(accounts.credentialFence ? { credentialFence: accounts.credentialFence } : {}),
    presence,
    linkKey,
    shareWebOrigin,
    relayExchangeKey,
    // The relay has already ended these launches, so every later call share-web makes for them is refused.
    // This ends share-web's own state without waiting for that call.
    // Share-web ends only these launches, so a purge that arrives late can't end a newer one.
    endShareWebAppLaunches: (launchHashes) => {
      const origin = shareWeb?.url;
      if (!shareWebOrigin || !origin || !relayExchangeKey) return;
      for (let start = 0; start < launchHashes.length; start += APP_LAUNCH_PURGE_BATCH)
        fetch(new URL(APP_LAUNCH_PURGE_PATH, origin), {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "content-type": "application/json",
            [APP_LAUNCH_PURGE_KEY_HEADER]: appLaunchPurgeKey(relayExchangeKey),
          },
          body: JSON.stringify({
            launchHashes: launchHashes.slice(start, start + APP_LAUNCH_PURGE_BATCH),
          }),
        })
          .then(async (response) => {
            await response.body?.cancel();
            if (!response.ok)
              console.error(`Share-web refused the end of phone app sessions: ${response.status}.`);
          })
          .catch(() => console.error("Share-web did not confirm the end of phone app sessions."));
    },
    namedBrowserSessionLimits,
    publicEditRelease,
    datasetHost,
    pressDataset: (auth, input, signal) => {
      const automations = work?.automations;
      if (!automations) throw notFound();
      return automations.pressDataset(auth, input, signal);
    },
    serverRuns: () => work?.automations?.runs,
    workspaceSecretsChanged: (workspaceId) => work?.automations?.secretsChanged(workspaceId),
    serverCopies: () => work?.copies,
    phonePages: () => phonePages,
    liveHost: () => hosts.selfHosted,
  });
  // The live routes, which the relay answers outside its application, and the browser session routes the application answers.
  const liveRoutes: LiveRouteHandlers = {
    "live-host": (request) => serviceEnrollment?.(request),
    "live-host-kept-edits": (request) => serviceEnrollment?.(request),
    "live-host-journal": (request) => serviceEnrollment?.(request),
    "personal-document": (request) => personalLiveDocument?.(request),
    "personal-tickets": (request) => personalLive?.handle(request),
    "named-tickets": (request) => namedLive?.handle(request),
    "desktop-open": (request) => desktopAdmission?.handle(request),
    "desktop-ready": (request) => desktopAdmission?.handle(request),
    "member-open": (request) => memberAdmission?.handle(request),
    "member-ready": (request) => memberAdmission?.handle(request),
    "link-tickets": (request) => linkLive?.handle(request),
    "link-session": (request) => linkLiveHttp?.(request),
    "link-document": (request) => linkLiveHttp?.(request),
    "link-document-state": (request) => linkLiveHttp?.(request),
    "named-sessions": relayApplication,
    "named-sessions-resolve": relayApplication,
    "named-chat-messages": relayApplication,
  };
  const relayHandler = guardRelayResponses(storage, (request) => {
    const path = new URL(request.url).pathname;
    if (request.headers.get("authorization")?.startsWith("Bearer dohc-service-v1."))
      return serviceReplication?.(request) ?? NOT_FOUND();
    if (carriesAutomationReplicaBearer(request.headers))
      return automationReplication?.(request) ?? NOT_FOUND();
    const live = parseLiveRoute(path);
    if (!live) return relayApplication(request);
    return liveRoutes[live](request) ?? NOT_FOUND();
  });
  const deletions = createAccountDeletionRoute({
    storage: storage as StorageContext,
    key: accountDeletionKey(internalKey),
    fenceKey: accountDeletionFenceKey(internalKey),
    ...(datasetHost && {
      deletePurgedFiles: (workspaceIds: readonly string[]) =>
        datasetHost.collectFiles(workspaceIds),
    }),
    ...accountDeletionSteps({
      application: relayApplication,
      liveRoutes: () => [
        namedLive,
        linkLive,
        personalLive,
        desktopLive,
        phoneLive,
        phoneMemberSessions,
        ownerLive,
      ],
      serverWork: () => work,
      liveHosts: () => hosts,
      datasetHost,
      shareWeb,
      exchangeKey: relayExchangeKey,
    }),
  });
  const signUpInvites =
    internalKey.length >= 32
      ? createSignUpInviteRoute({
          storage,
          key: signUpInviteKey(internalKey),
          inviteLinkKey: accounts.inviteLinkSignUp ? (linkKey ?? null) : null,
        })
      : undefined;
  const publicationFeed = options.publicationFeedKey
    ? createPublicationFeedRoutes({
        storage: storage as StorageContext,
        key: options.publicationFeedKey,
      })
    : undefined;
  const accountPlans =
    (accounts.accountPlanKey?.length ?? 0) >= 32
      ? createAccountPlanRoute({ storage, key: accounts.accountPlanKey! })
      : undefined;
  const fetchHandler = async (request: Request): Promise<Response> => {
    const entry = relayEntryPattern(
      request.headers.get("authorization"),
      new URL(request.url).pathname,
    );
    if (entry) SYNC_RELAY_REQUEST_LOG.mark(request, entry);
    // These answer before relayHandler, whatever the bearer, so each marks its own route.
    if (internalKey.length >= 32 && new URL(request.url).pathname === ACCOUNT_DELETION_PATH) {
      SYNC_RELAY_REQUEST_LOG.mark(request, "/internal/account-deletion");
      return deletions.handle(request);
    }
    // The user ID stays out of the request log.
    if (new URL(request.url).pathname.startsWith(ACCOUNT_PLAN_PATH)) {
      SYNC_RELAY_REQUEST_LOG.mark(request, "/internal/account-plans");
      return accountPlans ? accountPlans(request) : NOT_FOUND();
    }
    if (signUpInvites && new URL(request.url).pathname === SIGN_UP_INVITE_PATH) {
      SYNC_RELAY_REQUEST_LOG.mark(request, "/internal/sign-up-invite");
      return signUpInvites(request);
    }
    const feedPattern = publicationFeedPattern(new URL(request.url).pathname);
    if (feedPattern) {
      SYNC_RELAY_REQUEST_LOG.mark(request, feedPattern);
      return publicationFeed?.(request) ?? NOT_FOUND();
    }
    if (new URL(request.url).pathname === "/ready") {
      SYNC_RELAY_REQUEST_LOG.mark(request, "/ready");
      const selfHost = hosts.selfHosted;
      const ready = !storage.unavailable.aborted && !selfHost?.unavailable;
      const automations = work?.automations;
      return Response.json(
        {
          ok: ready,
          service: "sync-relay",
          selfHostedLive: !!selfHost && ready,
          apiVersions: RELAY_API_VERSIONS,
          engineApiMin,
          automations: !work?.automationsOn
            ? "off"
            : automations && !automations.unavailable
              ? "on"
              : "unavailable",
        },
        { status: ready ? 200 : 503, headers: { "cache-control": "no-store" } },
      );
    }
    if (new URL(request.url).pathname === "/health") {
      SYNC_RELAY_REQUEST_LOG.mark(request, "/health");
      // The presence hub footprint is exposed only when asked, so integration
      // tests can assert parked waiters are released on disconnect;
      // production health stays a bare liveness probe.
      return Response.json(
        {
          ok: !storage.unavailable.aborted,
          service: "sync-relay",
          ...(options.healthPresence ? { presence: presence.stats() } : {}),
        },
        { status: storage.unavailable.aborted ? 503 : 200 },
      );
    }
    const refusal = relayApiVersionRefusal(
      request.headers,
      relayApiVersionsFor(request, engineApiMin),
    );
    const result = refusal ? errorResponse(refusal) : await relayHandler(request);
    const path = new URL(request.url).pathname;
    return normalizeLinkRefusal(result, path, isLinkLivePath(path));
  };

  // The live routes' body caps that this server's config sets.
  const liveBodyBudgets: LiveBodyBudgets = {
    ...(options.live ? { liveTransport: options.live.config.transport.maxRequestBytes } : {}),
    ...(namedBrowserSessionLimits
      ? { browserSession: namedBrowserSessionLimits.maxRequestBytes }
      : {}),
  };
  const trustedProxies = options.trustedProxies ?? new Set<string>();
  const server = serveFetchHandler({
    handler: fetchHandler,
    compress: isCompressibleRelayRead,
    decompressRequest: true,
    streamBody: streamsRequestBody,
    // Reads kept open to hear of a change. `hold`: a page's log, chat and comment activity, sent on by the share
    // service, presence, and a session's operation changes. `wait`: a computer's chat wakes and a session's notices.
    // `waitMs`: a computer's button presses.
    waits: waitsOnQuery("hold", "wait", "waitMs"),
    requestLog: SYNC_RELAY_REQUEST_LOG,
    bodiesInFlight: BODIES_IN_FLIGHT,
    busy: () => errorBody("server_busy"),
    maxBodyBytes: (url) => maxRequestBodyBytes(url, liveBodyBudgets),
    oversized: (url, { limit, bytes, declared }) => {
      const answer = oversizedBodyAnswer(url);
      return answer === "opaque-link-refusal"
        ? opaqueLinkRefusal()
        : answer === "not-found"
          ? errorBody("not_found")
          : errorResponse(
              relayError(
                "payload_too_large",
                declared
                  ? `Request body declared ${bytes} bytes. The limit is ${limit} bytes.`
                  : appBackendLimit("Request body", limit, bytes, "bytes", true),
              ),
            );
    },
    // Never echo internal error details (or anything derived from the request)
    // back to the caller.
    failure: () => jsonResponse({ ok: false, error: "internal error" }, 500),
    prepareHeaders: (headers, incoming, url) => {
      // Only the keyed share-web exchange hop can select a forwarded bucket.
      if (
        !isLinkExchangePath(url.pathname) ||
        headers.get("x-dohc-relay-client-ip") === null ||
        !(
          relayExchangeKeyHash !== undefined &&
          verifyRelayExchangeKey(headers.get("x-dohc-relay-exchange-key"), relayExchangeKeyHash)
        )
      ) {
        headers.set(
          "x-dohc-relay-client-ip",
          relayClientAddress(
            url.pathname,
            incoming.socket.remoteAddress,
            headers.get("x-forwarded-for"),
            trustedProxies,
          ),
        );
      }
    },
  });

  // Each live upgrade, until its handshake settles, so close can wait for it.
  const upgrading = new Set<Promise<void>>();
  const liveUpgradeRoutes = (url: string) => {
    if (OWNER_LIVE_UPGRADE.test(url)) return ownerLive ?? null;
    if (url.startsWith("/sync/live/named?")) return namedLive ?? null;
    if (url.startsWith("/sync/live/link?")) return linkLive ?? null;
    if (url.startsWith("/sync/live/personal?")) return personalLive ?? null;
    if (url.startsWith("/sync/live/desktop?")) return desktopLive ?? null;
    if (url.startsWith("/sync/live/phone?")) return phoneLive ?? null;
    return undefined;
  };
  let closing: Promise<void> | undefined;
  const close = (gracePeriodMs = 0) =>
    (closing ??= (async () => {
      const failures: unknown[] = [];
      const step = async (run: () => unknown) => {
        try {
          await run();
        } catch (error) {
          failures.push(error);
        }
      };
      for (const routes of [linkLive, personalLive, desktopLive, ownerLive, phoneLive, namedLive])
        await step(() => routes?.close());
      await Promise.allSettled(upgrading);
      if (server.listening) await step(() => closeServer(server, gracePeriodMs));
      // The rooms save through the hosts the caller closes, so they save what they hold first.
      await step(() => liveRooms?.close());
      await step(() => (work?.automations ?? work?.copies)?.close());
      await step(() => relayApplication.dispose());
      if (failures.length) throw failures[0];
    })());

  const liveHostNames = new Set(options.live?.hosts);
  function wireLive() {
    const selfHost = hosts.selfHosted;
    const deviceControl = hosts.device;
    // Browsers are told why live editing stopped while the self-hosted session host cannot continue the document.
    const sessionHostBlocked = selfHost
      ? (document: { workspaceId: string; objectId: string }) =>
          storage.getLiveHostControl()?.configuredMode === "service"
            ? selfHost.sessionBlock(document)
            : undefined
      : undefined;
    const readiness =
      selfHost &&
      deployment &&
      serviceHostReadiness({
        storage,
        history: deployment.history,
        host: selfHost,
        activation: storage.createServiceActivationStore(deployment.history),
      });
    const liveNote = readiness
      ? (document: { workspaceId: string; objectId: string }) => {
          if (storage.getLiveHostControl()?.configuredMode !== "service") return undefined;
          const row = storage.readServiceHostEnrollmentByObjectId(
            document.workspaceId,
            document.objectId,
          );
          return row ? liveNoteStanding(row.note.state, () => readiness.state(row)) : undefined;
        }
      : undefined;
    if (selfHost && deployment)
      serviceEnrollment = createServiceHostEnrollmentRoutes({
        storage,
        history: deployment.history,
        host: selfHost,
        resolveActor,
        rooms: () => liveRooms,
      });
    // Every relay answers a personal open. Only one running the self-hosted live host hosts it.
    personalLiveDocument = createPersonalLiveDocumentRoute({
      storage,
      linkAuthority: relayApplication.linkAuthority,
      personalAgents: relayApplication.personalAgents,
      limiter: relayApplication.personalLimiter,
      nowMs: () => Date.now(),
      ...(selfHost && deployment
        ? {
            live: {
              host: selfHost,
              history: deployment.history,
              hostId: selfHostedLiveHostId(deployment.history.namespace),
            },
          }
        : {}),
    });
    if (!options.live) return;
    const namedLiveConfig = options.live.config;
    const captureNative = async (
      binding: LiveObjectBinding,
      signal: AbortSignal,
    ): Promise<NamedFrameNativeHost> => {
      const mode = storage.getLiveHostControl()?.configuredMode;
      const host =
        mode === "service" ? serviceHost() : mode === "device" ? deviceControl : undefined;
      if (!host) throw new Error("Named live host is unavailable.");
      return host.captureNative(binding, signal);
    };
    // A link reader's early state, from the configured host only, which answers only for a note it holds awake.
    // The engine is not told the client's output bound, and an answer past it fails the whole engine connection, so
    // this reads under the bound a socket's opening sync uses, never a smaller one.
    const readAwakeState = async (binding: LiveObjectBinding, signal: AbortSignal) => {
      const mode = storage.getLiveHostControl()?.configuredMode;
      const host =
        mode === "service" ? serviceHost() : mode === "device" ? deviceControl : undefined;
      return host?.readAwakeState(binding, namedLiveConfig.host.maxSyncOutputBytes, signal);
    };
    const hostReports = createLiveHostReports({ storage, captureNative });
    const tickets = createLiveTickets({
      storage,
      audience: shareWebOrigin!,
      key: linkKey!,
      hostReports,
    });
    const admission = createLiveConnectionAdmission();
    const membership = createLiveMembershipRegistry(
      {
        maxSessions: namedLiveConfig.transport.maxConnections,
        maxMembers: namedLiveConfig.transport.maxConnections,
        maxSnapshotBytes: namedLiveConfig.frames.receive.maxFrameBytes,
      },
      storage.readLiveAuthority.bind(storage),
    );
    const bounds = namedLiveConfig.host;
    const everyRoom = createLiveRooms({
      storage,
      maxUpdateBytes: Math.min(bounds.maxSubmissionBytes, bounds.maxAppliedUpdateBytes),
      maxNoteBytes: bounds.maxAdmissionBytes,
      maxAppliedBytes: Math.min(bounds.maxSubmissionBytes, bounds.maxAppliedUpdateBytes),
      policy: namedLiveConfig.validation,
      validate: namedLiveConfig.validate,
      // A room saves as the workspace's owner, whoever is connected.
      openSaver: (document, signal) =>
        openLiveRoomSaver(
          {
            storage,
            selfHost,
            captureNative,
            bounds,
            validate: namedLiveConfig.validate,
          },
          document,
          signal,
        ),
    });
    // A desktop that hosts its own notes takes each edit itself, so only a session service's notes edit in a room.
    const rooms: LiveRooms = {
      ...everyRoom,
      join: (host, joinOptions) =>
        storage.getLiveHostControl()?.configuredMode === "service"
          ? everyRoom.join(host, joinOptions)
          : host,
    };
    liveRooms = rooms;
    // A paused note is refused to editors as a held one is: only its owner can start it again.
    const editorsBlocked = (document: { workspaceId: string; objectId: string }) =>
      liveRoomPaused(storage as StorageContext, document) ? "held" : sessionHostBlocked?.(document);
    const sharedNamedLive = {
      rooms,
      kind: "named" as const,
      storage,
      lookupUserDisplayName,
      hosts: liveHostNames,
      publicOrigin: shareWebOrigin!,
      exchangeKey: relayExchangeKey!,
      limits: namedLiveConfig.transport,
      frames: namedLiveConfig.frames,
      bounds: namedLiveConfig.host,
      validate: namedLiveConfig.validate,
      captureNative,
      membership,
      admission,
    };
    namedLive = createNamedLiveRoutes({
      ...sharedNamedLive,
      sessions: { resolve: relayApplication.resolveNamedBrowserSession },
      tickets,
      sessionHostBlocked: editorsBlocked,
      liveNote,
    });
    if (options.live.link && publicEditRelease) {
      linkLive = createNamedLiveRoutes({
        kind: "link",
        storage,
        hosts: liveHostNames,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedLiveConfig.transport,
        frames: namedLiveConfig.frames,
        bounds: namedLiveConfig.host,
        validate: namedLiveConfig.validate,
        sessions: createLinkLiveResolver({
          storage,
          linkKey: linkKey!,
          publicEditRelease,
          linkAuthority: relayApplication.linkAuthority,
        }),
        tickets,
        captureNative,
        membership,
        rooms,
        admission,
        sessionHostBlocked: editorsBlocked,
        liveNote,
      });
      linkLiveHttp = createLinkLiveHttp({
        storage,
        hosts: liveHostNames,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedLiveConfig.transport,
        linkKey: linkKey!,
        publicEditRelease,
        sessionHostBlocked: editorsBlocked,
        liveNote,
        linkAuthority: relayApplication.linkAuthority,
        readAwakeState,
        frames: namedLiveConfig.frames.receive,
      });
    }
    // A personal agent edits only through the self-hosted live host, and only while it is the configured host.
    if (selfHost && deployment) {
      const hostId = selfHostedLiveHostId(deployment.history.namespace);
      personalLive = createPersonalLiveRoutes({
        storage,
        hosts: liveHostNames,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedLiveConfig.transport,
        frames: namedLiveConfig.frames,
        bounds: namedLiveConfig.host,
        validate: namedLiveConfig.validate,
        tickets,
        captureNative,
        admission,
        sessionHostBlocked: editorsBlocked,
        linkAuthority: relayApplication.linkAuthority,
        personalAgents: relayApplication.personalAgents,
        limiter: relayApplication.personalLimiter,
        supported: () => {
          const control = storage.getLiveHostControl();
          return control?.configuredMode === "service" && control.configuredHostId === hostId;
        },
      });
    }
    if (desktopEditorLimits) {
      const openOptions = {
        storage,
        resolveActor,
        publicOrigin: shareWebOrigin!,
        hosts: liveHostNames,
        limits: namedBrowserSessionLimits!,
        editorLimits: desktopEditorLimits,
        tickets,
        changes: frameChanges!,
        readinessLimits: selfHostLiveProfile().desktopReadiness,
        // As for an agent's open: only a relay running the self-hosted live host hosts a member's.
        hostsMemberDocuments: () => {
          const control = storage.getLiveHostControl();
          return (
            !!selfHost &&
            !!deployment &&
            control?.configuredMode === "service" &&
            control.configuredHostId === selfHostedLiveHostId(deployment.history.namespace)
          );
        },
        hostBlocked: (document: { workspaceId: string; objectId: string }) =>
          storage.getLiveHostControl()?.configuredMode === "service"
            ? selfHost?.blocked(document)
            : undefined,
        blocked: editorsBlocked,
      };
      desktopAdmission = createNamedDesktopLive(openOptions);
      // A member's browser, through share-web, into the sessions its live socket resolves.
      const browserSessions = relayApplication.namedBrowserSessions;
      if (browserSessions)
        memberAdmission = createNamedDesktopLive({
          ...openOptions,
          browser: { exchangeKey: relayExchangeKey!, sessions: browserSessions },
        });
      desktopLive = createNamedLiveRoutes({
        rooms,
        kind: "named",
        desktopBearer: true,
        ...(resolveAccountSession && accounts.sessions
          ? { resolveAccountSession, accountSessions: accounts.sessions }
          : {}),
        storage,
        lookupUserDisplayName,
        hosts: liveHostNames,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedLiveConfig.transport,
        frames: namedLiveConfig.frames,
        bounds: namedLiveConfig.host,
        validate: namedLiveConfig.validate,
        sessions: desktopAdmission,
        tickets,
        captureNative,
        membership,
        admission,
      });
    }
    if (resolvePhoneCapableAccountSession)
      ownerLive = createOwnerLiveRoutes({
        rooms,
        storage,
        // The Bearer sign-in, a phone's included. A phone also needs a ticket, which only an uncached sign-in read admits.
        resolveAccountSession: resolvePhoneCapableAccountSession,
        ...(accounts.sessions ? { accountSessions: accounts.sessions, tickets } : {}),
        lookupUserDisplayName,
        hosts: liveHostNames,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedLiveConfig.transport,
        frames: namedLiveConfig.frames,
        bounds: namedLiveConfig.host,
        validate: namedLiveConfig.validate,
        captureNative,
        admission,
      });
    // A phone opens its pages only through the self-hosted live host, with a ticket only its sign-in redeems, and edits
    // within the editor limits the desktop's admission sends.
    if (selfHost && deployment && accounts.sessions && desktopEditorLimits) {
      const hostId = selfHostedLiveHostId(deployment.history.namespace);
      let phoneNamedTickets: ReturnType<typeof createLiveTickets> | undefined;
      if (resolvePhoneCapableAccountSession) {
        phoneNamedTickets = createLiveTickets({
          storage,
          audience: shareWebOrigin!,
          key: createHmac("sha256", linkKey!).update("dohc-phone-named-live-ticket").digest(),
          hostReports,
        });
        phoneMemberSessions = createPhoneMemberLiveSessions({
          storage,
          maxSessions:
            namedBrowserSessionLimits?.maxSessions ?? namedLiveConfig.transport.maxConnections,
        });
        phoneLive = createNamedLiveRoutes({
          ...sharedNamedLive,
          phoneBearer: true,
          resolveAccountSession: resolvePhoneCapableAccountSession,
          accountSessions: accounts.sessions,
          phoneSessions: phoneMemberSessions,
          tickets: phoneNamedTickets,
        });
      }
      phonePages = createPhonePages({
        storage,
        history: deployment.history,
        host: selfHost,
        supported: () => {
          const control = storage.getLiveHostControl();
          return control?.configuredMode === "service" && control.configuredHostId === hostId;
        },
        tickets,
        ...(phoneNamedTickets && phoneMemberSessions
          ? { phoneNamedTickets, phoneMemberSessions }
          : {}),
        sessions: accounts.sessions,
        nowMs: () => Date.now(),
        editorLimits: desktopEditorLimits,
      });
    }
  }

  try {
    const pendingDeletions = (await accounts.pendingDeletions?.(deletions)) ?? [];
    hosts = (await options.liveHosts?.()) ?? {};
    const device = hosts.device;
    if (options.live || device)
      server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const routes = options.live ? liveUpgradeRoutes(request.url ?? "") : undefined;
        if (routes) {
          const settled: Promise<void> = routes
            .handleUpgrade(request, socket, head)
            .catch(() => void socket.destroy())
            .finally(() => upgrading.delete(settled));
          upgrading.add(settled);
        } else if (routes === undefined && device) device.handleUpgrade(request, socket, head);
        else socket.destroy();
      });
    if (options.live && !options.live.hosts) {
      await listen(server, listenOn);
      liveHostNames.add(`${urlHost}:${boundPort(server)}`);
    }
    wireLive();
    work = await options.serverWork?.({
      readOwnerShares: relayApplication.readOwnerShares,
      executeOutboundWebhook: relayApplication.executeOutboundWebhook,
      endPhoneAppLaunches: relayApplication.endPhoneAppLaunches,
    });
    if (!server.listening) await listen(server, listenOn);
    void (async () => {
      for (const job of pendingDeletions)
        await deletions
          .purge(job.user_id, job.email)
          .catch(() => console.error("[sync-relay] Account deletion remains pending."));
    })();
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  return {
    url: `http://${urlHost}:${boundPort(server)}`,
    close: (closeOptions) => close(closeOptions?.gracePeriodMs),
  };
}

/**
 * Opens a live room's owner saver capture, distinguishing permanent/terminal failures (which must
 * pause with a recovery copy so Stop/Restore/Rotation never deadlock) from genuinely transient
 * host restarts or mutation fences (which retry with backoff).
 */
export async function openLiveRoomSaver(
  deps: {
    storage: SyncRelayStorage;
    selfHost?: Pick<Awaited<ReturnType<typeof startSelfHostedLiveHost>>, "diverged" | "blocked">;
    captureNative(binding: LiveObjectBinding, signal: AbortSignal): Promise<NamedFrameNativeHost>;
    bounds: Parameters<typeof captureOwnerLiveFrameHost>[0]["bounds"];
    validate: OwnerOutboxAdmission["validate"];
  },
  document: LiveDocumentKey,
  signal: AbortSignal,
) {
  const { storage, selfHost, captureNative, bounds, validate } = deps;
  const ownerUserId = storage.workspaces.owner(document.workspaceId);
  if (!ownerUserId) throw new LiveRoomTerminalHostError("The workspace has no owner.");
  const current = storage.resolveCurrentLiveDocumentBinding({
    document,
    actor: { kind: "owner", userId: ownerUserId },
  });
  // A moved, deleted or replaced file, or an ended lineage, doesn't come back by itself.
  if (
    (current.kind !== "current" && current.reason === "stale-document") ||
    !storage.liveRoomLineageIsCurrent(document)
  )
    throw new LiveRoomBindingEndedError();
  // Check terminal host states before treating `host-unavailable` as transient: a diverged store
  // or terminally blocked note may leave the service daemon detached/stopped.
  const identity = storage.getWorkspaceIdentity(document.workspaceId);
  if (selfHost && identity && selfHost.diverged({ workspaceId: document.workspaceId, ...identity }))
    throw new LiveRoomTerminalHostError("The live editing copy diverged from the relay.");
  const block = selfHost?.blocked(document);
  if (block !== undefined && block !== "history-over-budget")
    throw new LiveRoomTerminalHostError(`The live host blocked this note (${block}).`);
  if (current.kind !== "current") {
    if (current.reason !== "host-unavailable")
      throw new LiveRoomTerminalHostError("The owner's binding is not current.");
    // `host-unavailable` covers both transient host restarts / mutation fences AND non-self-healing
    // enrollment states (retired, paused, owner-stopped, identity mismatch, or lapsed Edit grant).
    if (
      !storage.serviceHostDocumentEnabled(document) &&
      !isObjectMutationFenced(storage, document.workspaceId, document.objectId)
    )
      throw new LiveRoomTerminalHostError("Live editing for this note has ended.");
    throw new Error("The live host is unavailable.");
  }
  return captureOwnerLiveFrameHost({
    authenticatedUserId: ownerUserId,
    storage,
    native: await captureNative(current.binding, signal),
    bounds,
    validate,
  });
}

/** An account deletion's steps outside the relay database, in their order. Exported for the test that pins it. */
export function accountDeletionSteps(relay: {
  application: Pick<RelayApplication, "deleteAccount">;
  liveRoutes(): readonly (
    | { deleteAccount(userId: string, workspaceIds: readonly string[]): void }
    | undefined
  )[];
  serverWork(): RelayServerWork | undefined;
  liveHosts(): RelayLiveHosts;
  datasetHost?: Pick<RelayDatasetHost, "deleteWorkspaces"> | undefined;
  shareWeb?: { origin: string; url?: string } | undefined;
  exchangeKey?: string | undefined;
}) {
  return {
    invalidate(userId: string, manifest: DeletionManifest) {
      const ids = manifest.workspaces.map((row) => row.workspaceId);
      relay.application.deleteAccount(userId, ids, manifest.shareIds);
      for (const routes of relay.liveRoutes()) routes?.deleteAccount(userId, ids);
      relay.serverWork()?.automations?.deleteAccount(userId);
    },
    async deleteRuntime(userId: string, manifest: DeletionManifest) {
      const ids = manifest.workspaces.map((row) => row.workspaceId);
      if (relay.shareWeb) {
        const origin = relay.shareWeb.url;
        const relayExchangeKey = relay.exchangeKey;
        if (!origin || !relayExchangeKey) throw new Error("Share-web deletion is unavailable.");
        const batches = Math.max(
          1,
          Math.ceil(
            Math.max(ids.length, manifest.grantIds.length, manifest.publicationIds.length) / 8,
          ),
        );
        for (let i = 0; i < batches; i++) {
          const response = await fetch(new URL(ACCOUNT_DELETION_PATH, origin), {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
            headers: {
              "content-type": "application/json",
              [ACCOUNT_DELETION_KEY_HEADER]: accountDeletionKey(relayExchangeKey),
            },
            body: JSON.stringify({
              userId,
              workspaceIds: ids.slice(i * 8, i * 8 + 8),
              grantIds: manifest.grantIds.slice(i * 8, i * 8 + 8),
              publicationIds: manifest.publicationIds.slice(i * 8, i * 8 + 8),
            }),
          });
          const result: unknown = await response.json();
          if (
            !response.ok ||
            !result ||
            typeof result !== "object" ||
            !("finished" in result) ||
            result.finished !== true
          )
            throw new Error("Share-web deletion is unfinished.");
        }
      }
      const work = relay.serverWork();
      await (work?.automations ?? work?.copies)?.deleteWorkspaces(ids);
      await relay.liveHosts().deleteWorkspaces?.(manifest);
      await relay.datasetHost?.deleteWorkspaces(manifest.datasets);
    },
  };
}

async function listen(
  server: ReturnType<typeof serveFetchHandler>,
  at: { port: number; host: string },
) {
  server.listen(at.port, at.host);
  await once(server, "listening");
}

function boundPort(server: ReturnType<typeof serveFetchHandler>): number {
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

// Share-web forwards the visitor's address on these paths, for their per-network limits.
function isLinkExchangePath(pathname: string): boolean {
  try {
    const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    return (
      (parts.length === 2 && parts[0] === "sync" && parts[1] === "link-exchange") ||
      (parts.length === 6 &&
        parts.slice(0, 3).join("/") === "sync/link/app-publications" &&
        parts[4] === "sign-in")
    );
  } catch {
    return false;
  }
}
