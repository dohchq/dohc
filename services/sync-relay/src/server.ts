import { createAppExternalCalls } from "./appExternalCalls";
import { accountIsFenced } from "./storage/accountDeletion";
import {
  createRelayCallers,
  createRelayDispatch,
  type RelayRouteHandler,
  type RelayRouteHandlers,
} from "./relayDispatch";
import { FORMAT_TWO_NOTES_HEADER } from "@dohc/workspace-contracts/relay-values";
export { SYNC_RELAY_REQUEST_LOG } from "./requestLog";
import { createWorkReferenceRoutes } from "./workReferenceRoutes";
import { parsePublicEditRelease, type PublicEditRelease } from "@dohc/security-contract";
import { normalizeLinkRefusal } from "./linkRefusal";
import type { AppPublicationLimits } from "@dohc/security-contract/app-publication";
import type { AppBackendAdmissionLimits } from "./appBackendAdmission";
import { createDatasetAppRoutes, createDatasetRoutes } from "./datasetRoutes";
import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-host";
import { createAppEventWaits } from "./appEventWaits";
import { createDatasetReplicaRoutes } from "./datasetReplicaRoutes";
import { createDatasetRecoveryExport } from "./datasetRecoveryExport";
import type { RelayDatasetHost } from "./datasetHost";
import { hashLinkProfileSecret } from "./linkSecurity";
import { LINK_SECRET_PATTERN } from "@dohc/security-contract/wire-patterns";
import { createOwnerAppPublicationRoutes } from "./ownerAppPublicationRoutes";
import { createMemberAppRoutes } from "./memberAppRoutes";
import { createPhoneApps } from "./phoneApps";
import { createPhoneCollections } from "./phoneCollections";
import { createNamedAppsRoute, NAMED_APPS_PATH } from "./namedAppsRoute";
import { createNamedCanvasesRoute, NAMED_CANVASES_PATH } from "./namedCanvasesRoute";
import {
  createNamedCollectionAttachmentsRoute,
  createNamedCollectionsRoute,
  NAMED_COLLECTION_ATTACHMENT_READ_PATH,
  NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH,
  NAMED_COLLECTIONS_PATH,
} from "./namedCollectionsRoute";
import type { PhoneAppLaunchScope } from "./storage/phoneApps";
import { readOwnerAppResponses } from "./ownerAppResponseRoutes";
import { createLinkAppPublicationRoutes } from "./linkAppPublicationRoutes";
import { createLinkAppCollectionRoutes, type AppCollectionPolicy } from "./appCollectionRoutes";
import { createAppSignIn } from "./appSignInRoutes";
import { createNamedRecipientChat } from "./namedRecipientChat";
import { createPushDeviceRoutes } from "./pushDeviceRoutes";
import {
  PUSH_DEVICE_PREFERENCES_PATH,
  PUSH_DEVICES_PATH,
} from "@dohc/workspace-contracts/push-subscriptions";
import type { ApnsConfig } from "./pushConfig";
import { createNamedRecipientDocuments } from "./namedRecipientDocuments";
import { TokenBucketLimiter, type DeclaredHttpsTransport } from "@dohc/service-http";
import { createCanvasMoveRoutes } from "./canvasMoveRoutes";
import {
  createCollectionWriteRateLimiter,
  createCollectionWriteRoutes,
  createLinkCollectionWriteAdmission,
  createLinkCollectionWriteRoute,
  createPersonalCollectionWriteRoute,
  type LinkCollectionWriteAdmission,
  readOwnerCollectionWrites,
} from "./collectionWriteRoutes";
import { createHeldDocumentRoutes, type HeldDocumentHost } from "./heldDocumentRoutes";
import type { LiveRooms } from "./liveRoom";
import { liveEditors } from "./liveEditors";
import { parseRoute } from "./relayRoute";
import { createLiveRoomPauseRoutes } from "./liveRoomPauseRoutes";
import { createLiveNoteRoutes } from "./liveNoteRoutes";
import { randomUUID } from "node:crypto";
import {
  createNamedLiveBrowserHttp,
  type NamedLiveBrowserHttpLimits,
} from "./namedLiveBrowserHttp";
import {
  UnauthorizedError,
  type AccountSessions,
  type ResolveAccountSession,
  type ResolveActor,
} from "@dohc/workspace-auth/session";
import {
  MEMBER_IDENTITY_MAX_AGE_MS,
  createNamedShareTransportRoutes,
} from "./namedShareTransportRoutes";
import { createKeyEnvelopeRoutes } from "./keyEnvelopeRoutes";
import {
  createWorkspaceSecretRateLimiter,
  createWorkspaceSecretRoutes,
} from "./workspaceSecretRoutes";
import { workspaceSecretKeyring, type WorkspaceSecretKeyring } from "./workspaceSecretCrypto";
import {
  createOutboundWebhookLimiters,
  createOutboundWebhookRoutes,
  executeRelayOutboundWebhook,
  type OutboundWebhookExecutionDependencies,
  type OutboundWebhookLimiters,
} from "./outboundWebhookRoutes";
import {
  createIncomingWebhookLimiters,
  createIncomingWebhookRoutes,
  MAX_LISTED_CANVAS_LIST_FOLDERS,
} from "./incomingWebhookRoutes";
import type {
  OutboundWebhookDispatchRequest,
  OutboundWebhookDispatchResponse,
} from "@dohc/workspace-contracts/http-step-approvals";
import {
  createNoticeRoutes,
  createNoticeWaits,
  NOTICE_POST_BUCKET_CAPACITY,
  NOTICE_POST_MAX_SENDERS,
  NOTICE_POST_REFILL_PER_SECOND,
} from "./noticeRoutes";
import {
  createAutomationPressRateLimiters,
  createAutomationPressRoutes,
} from "./automationPressRoutes";
import {
  AUTOMATION_HOST_BUCKET_CAPACITY,
  AUTOMATION_HOST_MAX_OWNERS,
  AUTOMATION_HOST_REFILL_PER_SECOND,
  createAutomationHostRoutes,
} from "./automationHostRoutes";
import { createAutomationServerRoutes, type ServerRuns } from "./automationServerRoutes";
import { createWorkspaceBlobRoutes } from "./workspaceBlobRoutes";
import { createAccountFeedWaits } from "./accountFeed";
import {
  createAccountOperationRateLimiter,
  createAccountOperationRoute,
} from "./accountOperationRoutes";
import { createChatWakeRoutes, createChatWakeWaits } from "./chatWakeRoutes";
import type { ServerCopies } from "./serverCopies";
import type { AccountFileWriteLiveHost } from "./accountFileWrites";
import type { PhonePages } from "./phonePages";
import { createAccountSessionRoutes } from "./accountSessionRoutes";
import { createAccountUsageRoute } from "./accountLimitRoutes";
import type { OwnerLiveSockets } from "./namedLiveRoutes";
import { bearerAccountSession, createAccountWorkspaceRoutes } from "./accountWorkspaceRoutes";
import { createPhoneCanvasRoutes } from "./phoneCanvasRoutes";
import { createWorkspaceReplicationRoutes } from "./workspaceReplicationRoutes";
import { createLinkResponseStreams } from "./linkResponseStreams";
import { createLinkCredentialRoutes } from "./linkCredentialRoutes";
import { createAgentChatRoutes } from "./agentChatRoutes";
import { createAgentConnectionRoutes } from "./agentConnectionRoutes";
import { createPersonalAgentToolRoutes } from "./personalAgentRoutes";
import {
  createPersonalAgents,
  respondToWorkspaceName,
  type PersonalAgents,
} from "./personalAgents";
import type { CredentialFence } from "@dohc/workspace-auth/credentialFence";
import type { SendEmail } from "@dohc/workspace-auth/smtp";
import type { AppAuth } from "@dohc/workspace-auth/appAuth";
import {
  accountDisplayName,
  createMentionAccountNameRefresher,
  readAccountDisplayNames,
  type LookupUserDisplayNames,
} from "./accountDisplayName";
import { createDiscussionRoutes } from "./discussionRoutes";
import { shareSenderLabel as formatShareSender } from "@dohc/security-contract/share-labels";
import { createShareReadQueries } from "./shareReadQueries";
import { createLinkChatRoutes } from "./linkChatRoutes";
import { createLinkReadRoutes } from "./linkReadRoutes";
import {
  createLinkAuthorityResolver,
  type LinkAuthority,
  type LinkAuthorityResolver,
  type LinkJsonResponse,
} from "./linkAuthority";
import { createShareSummaries } from "./shareSummaries";
import { createShareGrantRoutes, type ShareGrantTransitionRoute } from "./shareGrantRoutes";
import { canvasShareActivity, createCanvasShareRoutes } from "./canvasShareRoutes";
import { canvasAppFor } from "./storage/canvasApps";
import type { StorageContext } from "./storage/context";
import { createShareInvitationEmailer } from "./shareInvitationEmail";
import { canvasInvitationUrlFor } from "./shareInvitationMessage";
import { createShareInventoryRoutes } from "./shareInventoryRoutes";
import {
  hashRelayExchangeKey,
  LinkEgressRateLimiter,
  LINK_EXCHANGE_BUCKET_CAPACITY,
  LINK_EXCHANGE_REFILL_PER_SECOND,
  LINK_EXCHANGE_MAX_IPS,
  LINK_EXCHANGE_GLOBAL_BUCKET_CAPACITY,
  LINK_EXCHANGE_GLOBAL_REFILL_PER_SECOND,
  LINK_READ_BUCKET_CAPACITY,
  LINK_READ_REFILL_PER_SECOND,
  LINK_READ_MAX_CAPABILITIES,
  LINK_GRANT_LOG_READ_BUCKET_CAPACITY,
  LINK_GRANT_LOG_READ_REFILL_PER_SECOND,
  LINK_GRANT_READ_BUCKET_CAPACITY,
  LINK_GRANT_READ_REFILL_PER_SECOND,
  LINK_LOG_READ_BUCKET_CAPACITY,
  LINK_LOG_READ_REFILL_PER_SECOND,
  mintLinkBearer,
  mintLinkHandoffCode,
  validateLinkCapability,
  verifyRelayExchangeKey,
} from "./linkSecurity";
import { DiscussionActivityHub } from "./discussionActivity";
import { createWorkspaceMemberRoutes, type WorkspaceMemberRoute } from "./workspaceMemberRoutes";
import { PresenceHub } from "./presence";
import { OwnerListeners } from "./ownerListeners";
import { createPresenceRoutes } from "./presenceRoutes";
import { createProposalRoutes } from "./proposalRoutes";
import { parseShareId, parseWorkspaceId } from "./requestInputs";
import type { ShareSelector } from "./shareFilter";
import { type SyncRelayStorage } from "./storage";
import type { AutomationServer } from "./storage/automationHosts";
import {
  authorizeShareAction,
  type AuthorizedShareAction,
  type ShareAction,
} from "./shareAuthorization";
import { errorResponse, invalidLinkCapability, notFound, RelayError, relayError } from "./errors";
import { MAX_LOG_PAGE_SIZE } from "./wireLimits";
import { serverLogLine } from "./serverLogWords";

export { MAX_BLOB_BYTES, MAX_PAYLOAD_JSON_BYTES } from "./wireLimits";
export { MAX_KEY_ENVELOPE_BYTES } from "./keyEnvelopeRoutes";
export { ACCOUNT_NAME_LOOKUP_DEADLINE_MS } from "./accountDisplayName";
export { LINK_FRESHNESS_PAGE_BUDGET, MAX_RAW_ROWS_PER_SHARE_PAGE } from "./shareReadQueries";

export type SyncRelayHandler = (request: Request) => Promise<Response>;

export interface CreateSyncRelayHandlerOptions {
  appPublicationLimits?: AppPublicationLimits;
  appCollectionPolicy?: AppCollectionPolicy;
  appBackendAdmissionLimits?: Partial<AppBackendAdmissionLimits>;
  datasetHost?: RelayDatasetHost;
  liveRooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
  // The session host's read of what its hosted replicas hold for released retained work.
  heldDocumentHost?: () => HeldDocumentHost | undefined;
  storage: SyncRelayStorage;
  resolveActor: ResolveActor;
  // The browser sign-in behind a cookie, for state bound to it such as push subscriptions,
  // and an agent's sign-in approval. It refuses phone sessions.
  resolveAccountSession?: ResolveAccountSession;
  // The Bearer sign-in of the account routes the phone uses, a phone's included.
  // Only those routes take it. Without it the server serves no account routes.
  resolvePhoneCapableAccountSession?: ResolveAccountSession;
  // The accounts' sign-ins in Better Auth's session table, which the account routes list and revoke.
  accountSessions?: AccountSessions;
  // The owner's live connections, which a revoke or Show on phone turned off ends before it answers.
  ownerLiveSockets?: () => OwnerLiveSockets | undefined;
  // All live connections for a workspace across owner, member, link, personal, desktop, and phone routes.
  liveSockets?: () => { stopWorkspace(workspaceId: string): void } | undefined;
  // The accounts' password fences in Postgres. Absent means personal agents can't sign in here.
  credentialFence?: CredentialFence;
  /** Where an account changes its plan, shown beside its usage. */
  billingUrl?: string | null;
  // The phone's APNs topic and environments. Absent means phone alerts are unavailable here.
  apnsConfig?: ApnsConfig;
  nowMs?: () => number;
  // A clock that only moves forward, for idle windows. Defaults to performance.now().
  elapsedMs?: () => number;
  // Maps a verified email to its account id. An unknown or unverified address returns null.
  // Absent means email-addressed grants are unavailable; grants by user id still work.
  resolveUserIdByEmail?: (email: string) => Promise<string | null> | string | null;
  // Returns an address only when the account has verified it server-side.
  lookupVerifiedUserEmail?: (userId: string) => Promise<string | null> | string | null;
  // Display-only reverse lookup for share listings; never used for authz.
  lookupUserEmail?: (userId: string) => Promise<string | null> | string | null;
  lookupUserEmails?: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  sendShareInvitationEmail?: SendEmail;
  // Share-link visitors' sign-ins to apps. It emails codes only when sendShareInvitationEmail's mail server is set.
  appAuth?: AppAuth;
  // Better Auth display name for discussion authorship; never used for authz.
  lookupUserDisplayName?: (userId: string) => Promise<string | null> | string | null;
  lookupUserDisplayNames?: LookupUserDisplayNames;
  newShareId?: () => string;
  newGrantId?: () => string;
  // Ids the relay mints — proposal ids, and the moment and object
  // ids a proposal's accept stamps on the granter's own log. Minted, never
  // taken from the recipient: a recipient-supplied moment id could name a
  // moment the granter already holds. Injectable so tests can pin them.
  newId?: () => string;
  // The EPHEMERAL awareness transport (presence/typing). Injectable so a
  // self-hoster's single relay process shares one hub across requests, and so
  // tests can assert it holds only in-memory state (never a storage row).
  // Absent => a fresh in-memory hub, which is correct for production too.
  presence?: PresenceHub;
  // Wake-only long-poll coordination. Durable revisions and data stay in
  // storage, so replacing this hub cannot invalidate a client watermark.
  discussionActivity?: DiscussionActivityHub;
  ownerListeners?: OwnerListeners;
  // Relay-instance HMAC key. When absent, every link route refuses without
  // touching storage. main.ts requires it outside development and test.
  linkKey?: string | Uint8Array;
  // The keys that seal workspace secrets; built from linkKey alone when absent.
  secretKeyring?: WorkspaceSecretKeyring | null;
  shareWebOrigin?: string;
  relayExchangeKey?: string;
  // Ends share-web's phone app sessions for these launch IDs' hashes once the relay has deleted them.
  endShareWebAppLaunches?: (launchHashes: readonly string[]) => void;
  namedBrowserSessionLimits?: NamedLiveBrowserHttpLimits;
  publicEditRelease?: PublicEditRelease;
  // Rate limit for direct writes to a Collection's own files under Edit.
  collectionWriteRateLimiter?: TokenBucketLimiter;
  // Link direct-write bodies the relay holds in memory at once.
  linkCollectionWriteAdmission?: LinkCollectionWriteAdmission;
  linkExchangeRateLimiter?: TokenBucketLimiter;
  linkExchangeGlobalRateLimiter?: TokenBucketLimiter;
  linkExchangeGrantRateLimiter?: TokenBucketLimiter;
  linkRedeemRateLimiter?: TokenBucketLimiter;
  linkReadRateLimiter?: TokenBucketLimiter;
  linkGrantReadRateLimiter?: TokenBucketLimiter;
  linkLogReadRateLimiter?: TokenBucketLimiter;
  linkGrantLogReadRateLimiter?: TokenBucketLimiter;
  linkGrantEgressRateLimiter?: LinkEgressRateLimiter;
  // A signed-in person's reads of their apps' Collection changes, keyed by person.
  appEventReadRateLimiter?: TokenBucketLimiter;
  // Posts of notices to other people, keyed by sender.
  noticePostRateLimiter?: TokenBucketLimiter;
  // Changes to a workspace's automation host, and to the server's runs, keyed by owner.
  automationHostRateLimiter?: TokenBucketLimiter;
  workspaceSecretRateLimiter?: TokenBucketLimiter;
  outboundWebhookLimiters?: OutboundWebhookLimiters;
  resolveOutboundDestination?: OutboundWebhookExecutionDependencies["resolveDestination"];
  sendOutboundRequest?: OutboundWebhookExecutionDependencies["sendRequest"];
  readOutboundRequest?: OutboundWebhookExecutionDependencies["readRequest"];
  appExternalTransport?: DeclaredHttpsTransport;
  // This server while it runs workspaces' automations; absent when it does not.
  automationServer?: AutomationServer;
  pressDataset?: Parameters<typeof createDatasetRoutes>[2]["pressDataset"];
  // This server's runs, for their owners; undefined while it runs no automations.
  serverRuns?: () => ServerRuns | undefined;
  // A workspace's secrets changed, so this server's automations recheck the steps that use them.
  workspaceSecretsChanged?: (workspaceId: string) => void;
  serverCopies?: () => ServerCopies | undefined;
  // A phone's page opens for live editing; undefined while this server hosts no live pages for the phone.
  phonePages?: () => PhonePages | undefined;
  // The self-hosted live host, for retiring idle enrollments on owner file lifecycle mutations.
  liveHost?: () => AccountFileWriteLiveHost | undefined;
  // An account's reads and writes through those copies, keyed by sign-in.
  accountOperationRateLimiter?: TokenBucketLimiter;
  // This server's public HTTPS origin, which issues its accounts' actor keys. The phone's chat writes need it.
  relayPublicOrigin?: string;
  // Button presses from shared views, per grant, and the host's answers, per owner.
  automationPressRateLimiters?: ReturnType<typeof createAutomationPressRateLimiters>;
  linkFreshnessPageSize?: number;
  linkCurrentFileLimit?: number;
  newLinkBearer?: () => string;
  newLinkHandoffCode?: () => string;
  onWorkspaceCreated?: () => void;
  /** Test-only override for the relay's shared in-flight blob transfer budget. */
  inFlightBlobBudget?: { maxTotalBytes?: number; maxPerCallerBytes?: number };
}

const MAX_LINK_CURRENT_FILES = 5_000;

export function createSyncRelayHandler({
  appPublicationLimits,
  appCollectionPolicy,
  appBackendAdmissionLimits,
  datasetHost,
  liveRooms = () => undefined,
  heldDocumentHost = () => undefined,
  storage,
  resolveActor,
  resolveAccountSession,
  resolvePhoneCapableAccountSession,
  accountSessions,
  ownerLiveSockets = () => undefined,
  credentialFence,
  billingUrl = null,
  apnsConfig,
  nowMs = () => Date.now(),
  elapsedMs,
  resolveUserIdByEmail,
  lookupVerifiedUserEmail,
  lookupUserEmail,
  lookupUserEmails,
  sendShareInvitationEmail,
  appAuth,
  lookupUserDisplayName: lookupAccountDisplayName,
  lookupUserDisplayNames,
  newShareId = () => randomUUID(),
  newGrantId = () => randomUUID(),
  newId = () => randomUUID(),
  presence = new PresenceHub(),
  discussionActivity = new DiscussionActivityHub(),
  ownerListeners = new OwnerListeners(discussionActivity),
  linkKey,
  secretKeyring = workspaceSecretKeyring({ linkKey }),
  shareWebOrigin,
  relayExchangeKey,
  endShareWebAppLaunches,
  namedBrowserSessionLimits,
  publicEditRelease: releaseInput,
  collectionWriteRateLimiter = createCollectionWriteRateLimiter(),
  linkCollectionWriteAdmission = createLinkCollectionWriteAdmission(),
  linkExchangeRateLimiter = new TokenBucketLimiter(
    LINK_EXCHANGE_BUCKET_CAPACITY,
    LINK_EXCHANGE_REFILL_PER_SECOND,
    LINK_EXCHANGE_MAX_IPS,
  ),
  linkExchangeGlobalRateLimiter = new TokenBucketLimiter(
    LINK_EXCHANGE_GLOBAL_BUCKET_CAPACITY,
    LINK_EXCHANGE_GLOBAL_REFILL_PER_SECOND,
    1,
  ),
  linkExchangeGrantRateLimiter = new TokenBucketLimiter(
    LINK_GRANT_READ_BUCKET_CAPACITY,
    LINK_GRANT_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  linkRedeemRateLimiter = new TokenBucketLimiter(
    LINK_READ_BUCKET_CAPACITY,
    LINK_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  linkReadRateLimiter = new TokenBucketLimiter(
    LINK_READ_BUCKET_CAPACITY,
    LINK_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  linkGrantReadRateLimiter = new TokenBucketLimiter(
    LINK_GRANT_READ_BUCKET_CAPACITY,
    LINK_GRANT_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  linkLogReadRateLimiter = new TokenBucketLimiter(
    LINK_LOG_READ_BUCKET_CAPACITY,
    LINK_LOG_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  linkGrantLogReadRateLimiter = new TokenBucketLimiter(
    LINK_GRANT_LOG_READ_BUCKET_CAPACITY,
    LINK_GRANT_LOG_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  linkGrantEgressRateLimiter = new LinkEgressRateLimiter(),
  appEventReadRateLimiter = new TokenBucketLimiter(
    LINK_LOG_READ_BUCKET_CAPACITY,
    LINK_LOG_READ_REFILL_PER_SECOND,
    LINK_READ_MAX_CAPABILITIES,
  ),
  noticePostRateLimiter = new TokenBucketLimiter(
    NOTICE_POST_BUCKET_CAPACITY,
    NOTICE_POST_REFILL_PER_SECOND,
    NOTICE_POST_MAX_SENDERS,
  ),
  automationPressRateLimiters = createAutomationPressRateLimiters(),
  automationHostRateLimiter = new TokenBucketLimiter(
    AUTOMATION_HOST_BUCKET_CAPACITY,
    AUTOMATION_HOST_REFILL_PER_SECOND,
    AUTOMATION_HOST_MAX_OWNERS,
  ),
  workspaceSecretRateLimiter = createWorkspaceSecretRateLimiter(),
  outboundWebhookLimiters = createOutboundWebhookLimiters(),
  resolveOutboundDestination,
  sendOutboundRequest,
  readOutboundRequest,
  appExternalTransport,
  linkFreshnessPageSize = MAX_LOG_PAGE_SIZE,
  linkCurrentFileLimit = MAX_LINK_CURRENT_FILES,
  newLinkBearer = () => mintLinkBearer(),
  newLinkHandoffCode = () => mintLinkHandoffCode(),
  automationServer,
  pressDataset,
  serverRuns = () => undefined,
  workspaceSecretsChanged = () => undefined,
  serverCopies = () => undefined,
  phonePages,
  liveHost,
  liveSockets,
  accountOperationRateLimiter = createAccountOperationRateLimiter(),
  relayPublicOrigin,
  onWorkspaceCreated,
  inFlightBlobBudget,
}: CreateSyncRelayHandlerOptions): SyncRelayHandler & {
  resolveNamedBrowserSession: ReturnType<typeof createNamedLiveBrowserHttp>["resolve"];
  /** The browser sessions share-web's live socket resolves, when named browser sessions are enabled. */
  namedBrowserSessions: ReturnType<typeof createNamedLiveBrowserHttp>["sessions"] | undefined;
  /** The link resolver the MCP tool loop's routes use, for the live routes main composes. */
  linkAuthority: LinkAuthorityResolver;
  /** Personal agents' running work and fence, for the routes main composes. */
  personalAgents: PersonalAgents;
  /** The personal agent tools' per-connection limiter, which the personal live open shares. */
  personalLimiter: TokenBucketLimiter;
  /** Stops the fence listener. The Postgres pool can end once it settles. */
  dispose(): Promise<void>;
  /** Ends phone app launches in `scope`, on the relay and then in share-web. */
  endPhoneAppLaunches(scope: PhoneAppLaunchScope): void;
  deleteAccount(userId: string, workspaceIds: readonly string[], shareIds: readonly string[]): void;
  readOwnerShares(ownerUserId: string, path: string): Promise<{ status: number; body: unknown }>;
  executeOutboundWebhook(input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly request: OutboundWebhookDispatchRequest;
    readonly signal?: AbortSignal;
  }): Promise<{ httpStatus: number; body: OutboundWebhookDispatchResponse }>;
} {
  // Every committed log append wakes the log's held reads, whichever route wrote it.
  discussionActivity.followLog(storage);
  const accountActor = resolveActor;
  const requireUnfencedActor = (actor: Awaited<ReturnType<ResolveActor>>) => {
    if (accountIsFenced(storage, actor.userId)) throw notFound();
    return actor;
  };
  resolveActor = (request, workspaceId) => {
    const actor = accountActor(request, workspaceId);
    return typeof (actor as { then?: unknown }).then === "function"
      ? Promise.resolve(actor).then(requireUnfencedActor)
      : requireUnfencedActor(actor as Awaited<ReturnType<ResolveActor>>);
  };
  // Each name the relay looks up becomes the account's current name, which
  // mentions match when a message arrives.
  const lookupUserDisplayName =
    lookupAccountDisplayName &&
    (async (userId: string) => {
      const token = storage.beginAccountNameLookup();
      try {
        const name = await lookupAccountDisplayName(userId);
        storage.recordAccountName(userId, name, nowMs(), token.generation);
        return name;
      } finally {
        token.finish();
      }
    });
  const lookupRecordedUserDisplayNames = (ids: readonly string[]) =>
    readAccountDisplayNames(ids, {
      lookupUserDisplayNames:
        lookupUserDisplayNames &&
        (async (batch) => {
          const names = await lookupUserDisplayNames(batch);
          // As with a single lookup, clear the recorded name for a missing account.
          return new Map(batch.map((id) => [id, names.get(id) ?? null]));
        }),
      lookupUserDisplayName: lookupAccountDisplayName,
      beginLookup: () => storage.beginAccountNameLookup(),
      onResolved: (names, generation) => {
        try {
          storage.recordAccountNames(names, nowMs(), generation);
        } catch (error) {
          console.error("[sync-relay] account name record failed", serverLogLine(error));
        }
      },
    });
  const refreshMentionAccountNames = createMentionAccountNameRefresher({
    storage,
    lookupUserDisplayNames,
    lookupUserDisplayName: lookupAccountDisplayName,
    nowMs,
  });
  const publicEditRelease = parsePublicEditRelease(releaseInput);
  const respondToDataset = datasetHost
    ? createDatasetRoutes(datasetHost, storage, {
        limits: appBackendAdmissionLimits,
        nowMs,
        pressDataset,
      })
    : undefined;
  const respondToDatasetReplica = datasetHost
    ? createDatasetReplicaRoutes(datasetHost, storage, { limits: appBackendAdmissionLimits, nowMs })
    : undefined;
  const respondToDatasetExport = datasetHost
    ? createDatasetRecoveryExport(datasetHost, storage, {
        limits: appBackendAdmissionLimits,
        nowMs,
      })
    : undefined;
  const appEventWaits = datasetHost
    ? createAppEventWaits(storage, datasetHost.datasetRevision)
    : undefined;
  const fromDesktop = (request: Request, userId: string) => async () => {
    const sessionResolver = resolvePhoneCapableAccountSession ?? resolveAccountSession;
    if (!sessionResolver) return false;
    const session = await bearerAccountSession(storage, sessionResolver, request);
    return session.clientKind === "desktop" && session.userId === userId;
  };
  const {
    admitLinkBlobBytes,
    registerLinkStream,
    respondWithLinkBytes,
    terminateLinkStreamsForGrant,
    terminateLinkStreamsForShare,
  } = createLinkResponseStreams(nowMs, inFlightBlobBudget);
  const respondToDatasetApp = datasetHost
    ? createDatasetAppRoutes(datasetHost, storage, {
        limits: appBackendAdmissionLimits,
        nowMs,
        shareSenderLabel,
        publications: appPublicationLimits !== undefined,
        events: appEventWaits,
        registerLinkStream,
        external: createAppExternalCalls({
          storage,
          keyring: secretKeyring,
          nowMs,
          ...(appExternalTransport ? { transport: appExternalTransport } : {}),
        }),
      })
    : undefined;
  if (
    publicEditRelease &&
    (!linkKey || !shareWebOrigin || !relayExchangeKey || !namedBrowserSessionLimits)
  ) {
    throw new TypeError(
      "Public Edit release requires link credentials, viewer origin, relay exchange, and named browser sessions.",
    );
  }
  if (namedBrowserSessionLimits && (!shareWebOrigin || !relayExchangeKey)) {
    throw new TypeError(
      "Named browser sessions require configured viewer origin and relay exchange.",
    );
  }
  const resolveNamedActor: ResolveActor = async (request, workspaceId) => {
    request.signal.throwIfAborted();
    const actor = await resolveActor(request, workspaceId);
    request.signal.throwIfAborted();
    if (actor.workspaceId !== workspaceId) return actor;
    await claimPendingShares(actor.userId, request.signal);
    request.signal.throwIfAborted();
    return actor;
  };
  const namedBrowser = namedBrowserSessionLimits
    ? createNamedLiveBrowserHttp({
        storage,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedBrowserSessionLimits,
        now: nowMs,
        elapsedNow: elapsedMs,
        resolveActor: resolveNamedActor,
      })
    : undefined;
  const namedDocuments = namedBrowserSessionLimits
    ? createNamedRecipientDocuments({
        storage,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedBrowserSessionLimits,
        resolveActor: resolveNamedActor,
        maxFiles: linkCurrentFileLimit,
        shareSenderLabel,
      })
    : undefined;
  const relayExchangeKeyHash =
    relayExchangeKey === undefined ? undefined : hashRelayExchangeKey(relayExchangeKey);

  const hasValidRelayExchangeKey = (request: Request): boolean => {
    // An unconfigured key permits the request — that only occurs in
    // development and test; production and self-host require the key.
    if (relayExchangeKeyHash === undefined) return true;
    const presented = request.headers.get("x-dohc-relay-exchange-key");
    return verifyRelayExchangeKey(presented, relayExchangeKeyHash);
  };
  const phoneApps = createPhoneApps({
    storage,
    limits: appPublicationLimits,
    sessions: accountSessions,
    launchable: !!shareWebOrigin && !!relayExchangeKeyHash && !!respondToDatasetApp,
    nowMs,
    endShareWebLaunches: endShareWebAppLaunches,
    served(auth, publicationId, reviewing) {
      if (!datasetHost) throw notFound();
      return datasetHost.servedPublication(auth, publicationId, reviewing);
    },
    async authorName(userId) {
      const name = await accountDisplayName(lookupUserDisplayName, userId);
      const email = await lookupUserEmail?.(userId);
      return name || email ? formatShareSender(name, email) : null;
    },
  });
  // Share-web, with the exchange key and no person's credential, redeeming a grant or acting under a launch ID.
  const fromShareWeb = (request: Request) =>
    !request.headers.has("cookie") &&
    !request.headers.has("authorization") &&
    !!shareWebOrigin &&
    !!relayExchangeKeyHash &&
    request.headers.get("origin") === shareWebOrigin &&
    hasValidRelayExchangeKey(request);
  // The same, carrying a visitor's link capability: the only way an app sign-in reaches the relay.
  const fromShareWebForLink = (request: Request) =>
    !request.headers.has("cookie") &&
    !!shareWebOrigin &&
    !!relayExchangeKeyHash &&
    request.headers.get("origin") === shareWebOrigin &&
    hasValidRelayExchangeKey(request);
  // Narrow cookie exception confined strictly to `/sync/link/app-publications/:id/sign-in/account`.
  const fromShareWebForAccountSignIn = (request: Request) =>
    request.headers.has("cookie") &&
    !!shareWebOrigin &&
    !!relayExchangeKeyHash &&
    request.headers.get("origin") === shareWebOrigin &&
    hasValidRelayExchangeKey(request);

  const {
    chatResolverFor,
    filteredLogPage,
    newestFilteredOpFreshness,
    namedShareBlob,
    linkRevisionByteLength,
  } = createShareReadQueries(storage, linkFreshnessPageSize, linkKey);

  async function shareSenderLabel(
    granterUserId: string,
    knownEmail?: string | null,
  ): Promise<string> {
    const name = await accountDisplayName(lookupUserDisplayName, granterUserId);
    const email = knownEmail === undefined ? await lookupUserEmail?.(granterUserId) : knownEmail;
    return formatShareSender(name, email);
  }

  // Delivers the share notices this person can receive now, before their
  // pull; only those look up a granter's name, once per granter. A failure
  // leaves a delivery waiting for the next pull. The share routes do no
  // delivery work, so sharing takes the same time whether or not the
  // address has an account.
  const deliverPendingShareNotices = async (userId: string): Promise<void> => {
    const pending = storage.pendingShareNotices(userId);
    if (pending.length === 0) return;
    const granterIds = [...new Set(pending.map((row) => row.granterUserId))];
    const emailGranterIds = [
      ...new Set(pending.filter((row) => row.showsGranterEmail).map((row) => row.granterUserId)),
    ];
    const [names, emailLookup] = await Promise.all([
      lookupRecordedUserDisplayNames(granterIds).catch((error: unknown) => {
        console.error("[sync-relay] share notice failed", serverLogLine(error));
        return new Map<string, string | null>();
      }),
      (async (): Promise<{
        emails: ReadonlyMap<string, string | null>;
        failedIds: ReadonlySet<string>;
      }> => {
        if (emailGranterIds.length === 0) return { emails: new Map(), failedIds: new Set() };
        if (lookupUserEmails) {
          const emails = new Map<string, string | null>();
          const failedIds = new Set<string>();
          const batchSize = 200;
          for (let start = 0; start < emailGranterIds.length; start += batchSize) {
            const batch = emailGranterIds.slice(start, start + batchSize);
            try {
              const found = await lookupUserEmails(batch);
              for (const [id, email] of found) emails.set(id, email);
            } catch (error) {
              console.error("[sync-relay] share notice failed", serverLogLine(error));
              for (const id of batch) failedIds.add(id);
            }
          }
          return { emails, failedIds };
        }
        if (!lookupUserEmail) return { emails: new Map(), failedIds: new Set() };
        const emails = new Map<string, string | null>();
        const failedIds = new Set<string>();
        await Promise.all(
          emailGranterIds.map(async (granterUserId) => {
            try {
              emails.set(granterUserId, (await lookupUserEmail(granterUserId)) ?? null);
            } catch (error) {
              console.error("[sync-relay] share notice failed", serverLogLine(error));
              failedIds.add(granterUserId);
            }
          }),
        );
        return { emails, failedIds };
      })(),
    ]);
    for (const { grantId, granterUserId, showsGranterEmail } of pending) {
      if (showsGranterEmail && emailLookup.failedIds.has(granterUserId)) continue;
      try {
        const senderEmail = showsGranterEmail
          ? (emailLookup.emails.get(granterUserId) ?? null)
          : null;
        const senderLabel = formatShareSender(names.get(granterUserId) ?? null, senderEmail);
        storage.noticeShareReceived({ grantId, senderLabel, senderEmail, nowMs: nowMs() });
      } catch (error) {
        console.error("[sync-relay] share notice failed", serverLogLine(error));
      }
    }
  };

  // Claim email invites only after the authenticated account verifies its address.
  // One lookup per account at a time, so a slower lookup can't store an older
  // email over a newer one. `refreshedAt` lets the member feed skip a repeat
  // lookup within `maxAgeMs`.
  const accountRefreshes = new Map<
    string,
    { done: Promise<void>; callers: (AbortSignal | undefined)[] }
  >();
  const refreshedAt = new Map<string, number>();
  const refreshAccount = async (
    userId: string,
    callers: (AbortSignal | undefined)[],
  ): Promise<void> => {
    const startedAt = nowMs();
    if (!lookupVerifiedUserEmail) {
      storage.refreshAccountEmail(userId, null, startedAt);
      return;
    }
    // A failed lookup throws and keeps the stored email: design §1 makes it an error.
    const email = await lookupVerifiedUserEmail(userId);
    // Once every caller has cancelled, the result is dropped: nothing is stored or claimed.
    if (callers.every((signal) => signal?.aborted)) return;
    storage.refreshAccountEmail(userId, { verifiedEmail: email }, startedAt);
    // Kept in refresh order and capped: forgetting the oldest only costs a lookup.
    refreshedAt.delete(userId);
    refreshedAt.set(userId, startedAt);
    if (refreshedAt.size > 10_000) refreshedAt.delete(refreshedAt.keys().next().value!);
    if (email && storage.claimPendingSharesForEmail(email, userId) > 0) {
      await accountDisplayName(lookupUserDisplayName, userId);
    }
  };
  // Returns the shared refresh itself, adding no awaits of its own.
  const claimPendingShares = (
    userId: string,
    signal?: AbortSignal,
    maxAgeMs?: number,
  ): Promise<void> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const last = refreshedAt.get(userId);
    if (maxAgeMs !== undefined && last !== undefined && nowMs() - last < maxAgeMs)
      return Promise.resolve();
    let running = accountRefreshes.get(userId);
    if (!running) {
      const callers: (AbortSignal | undefined)[] = [];
      const started = { done: refreshAccount(userId, callers), callers };
      running = started;
      accountRefreshes.set(userId, started);
      const clear = () => {
        if (accountRefreshes.get(userId) === started) accountRefreshes.delete(userId);
      };
      started.done.then(clear, clear);
    }
    running.callers.push(signal);
    return signal ? running.done.then(() => signal.throwIfAborted()) : running.done;
  };

  function requireShareAction(
    shareId: string,
    actorUserId: string,
    action: "propose",
  ): AuthorizedShareAction<ShareSelector>;
  function requireShareAction(
    shareId: string,
    actorUserId: string,
    action: ShareAction,
  ): AuthorizedShareAction;
  function requireShareAction(
    shareId: string,
    actorUserId: string,
    action: ShareAction,
  ): AuthorizedShareAction {
    const result = authorizeShareAction({ storage, actorUserId, shareId, action });
    if (result.ok) return result;
    if (storage.listRemovedSharesForRecipient(actorUserId, shareId).length > 0)
      throw relayError("share_access_removed");
    if (result.reason === "denied" && (action === "append" || action === "propose")) {
      throw relayError("share_read_only");
    }
    throw notFound();
  }

  const {
    respondToSharePresence,
    respondToWorkspacePresence,
    deleteAccount: deletePresenceAccount,
  } = createPresenceRoutes(
    presence,
    nowMs,
    storage,
    claimPendingShares,
    requireShareAction,
    chatResolverFor,
    // Presence names people without recording the name. A write would make
    // every waiting poll prepare its snapshot again.
    lookupAccountDisplayName,
  );

  function requireShareWorkspace(share: { workspaceId: string }, workspaceId: string): void {
    if (share.workspaceId !== workspaceId) throw notFound();
  }

  function shareActionGuard(
    shareId: string,
    actorUserId: string,
    action: "append" | "propose",
    workspaceId: string,
  ): () => void {
    return () => {
      const fresh = requireShareAction(shareId, actorUserId, action);
      if (fresh.share.workspaceId !== workspaceId) throw notFound();
    };
  }

  const { respondToWorkspaceRegistration, respondToWorkspaceReplication } =
    createWorkspaceReplicationRoutes(
      storage,
      nowMs,
      discussionActivity,
      ownerListeners,
      lookupUserDisplayName,
      refreshMentionAccountNames,
      onWorkspaceCreated,
      Boolean(appPublicationLimits && datasetHost && linkKey && shareWebOrigin),
      { liveHost, liveRooms, liveSockets },
    );

  const respondToWorkspaceBlobs = createWorkspaceBlobRoutes(storage, nowMs);

  const respondToKeyEnvelopes = createKeyEnvelopeRoutes(storage, nowMs);
  const respondToWorkspaceSecrets = createWorkspaceSecretRoutes({
    storage,
    keyring: secretKeyring,
    nowMs,
    rateLimiter: workspaceSecretRateLimiter,
    secretsChanged: workspaceSecretsChanged,
  });
  const outboundWebhookInFlight = new Map<string, number>();
  const readOwnerShares = async (
    ownerUserId: string,
    path: string,
  ): Promise<{ status: number; body: unknown }> => {
    const request = new Request(new URL(path, "http://relay.invalid"));
    const url = new URL(request.url);
    let response: Response;
    try {
      const parts = url.pathname
        .split("/")
        .filter(Boolean)
        .map((part) => decodeURIComponent(part));
      const actor = { userId: ownerUserId };
      if (url.pathname === "/sync/shares") {
        response = await ownerShareReads.respondToShareInventory(
          request,
          { route: "shares-list" },
          actor,
        );
      } else if (
        parts.length === 4 &&
        parts[0] === "sync" &&
        parts[2] === "shares" &&
        parts[3] === "links"
      ) {
        response = await ownerShareReads.respondToWorkspaceLinkInventory(
          request,
          parseWorkspaceId(parts[1]),
          actor,
        );
      } else if (parts.length === 3 && parts[0] === "sync" && parts[2] === "webhooks") {
        // The canvas list folders, as the owner's webhook listing gives them.
        const workspaceId = parseWorkspaceId(parts[1]);
        if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
        const folders = storage.canvasListFolders(workspaceId);
        response = Response.json(
          folders.length <= MAX_LISTED_CANVAS_LIST_FOLDERS ? { canvasListFolders: folders } : {},
        );
      } else {
        throw notFound();
      }
    } catch (error) {
      response = errorResponse(error);
    }
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  const outboundWebhookDeps: OutboundWebhookExecutionDependencies = {
    storage,
    keyring: secretKeyring,
    readOwnerShares,
    approvalRateLimiter: outboundWebhookLimiters.approval,
    accountRateLimiter: outboundWebhookLimiters.account,
    workspaceRateLimiter: outboundWebhookLimiters.workspace,
    accountInFlight: outboundWebhookInFlight,
    nowMs,
    ...(resolveOutboundDestination ? { resolveDestination: resolveOutboundDestination } : {}),
    ...(sendOutboundRequest ? { sendRequest: sendOutboundRequest } : {}),
    ...(readOutboundRequest ? { readRequest: readOutboundRequest } : {}),
  };
  const respondToOutboundWebhooks = createOutboundWebhookRoutes(outboundWebhookDeps);
  const incomingWebhookLimiters = createIncomingWebhookLimiters();
  const incomingWebhooks = createIncomingWebhookRoutes({
    storage,
    linkKey,
    ...(relayPublicOrigin ? { publicOrigin: relayPublicOrigin } : {}),
    nowMs,
    limiters: incomingWebhookLimiters,
    automationServer: automationServer ?? null,
    secretKeyring: secretKeyring ?? null,
    ...(datasetHost ? { datasetWebhooks: datasetHost.webhooks } : {}),
  });

  const noticeWaits = createNoticeWaits(storage, discussionActivity);
  const respondToNotices = createNoticeRoutes(
    storage,
    nowMs,
    lookupUserDisplayName,
    claimPendingShares,
    deliverPendingShareNotices,
    noticePostRateLimiter,
    {
      resolveAccountSession: resolvePhoneCapableAccountSession,
      limiter: accountOperationRateLimiter,
      waits: noticeWaits,
    },
  );
  const respondToAutomationHost = createAutomationHostRoutes(
    storage,
    nowMs,
    automationHostRateLimiter,
    automationServer ?? null,
  );
  const respondToAutomationServer = createAutomationServerRoutes(
    storage,
    serverRuns,
    nowMs,
    automationHostRateLimiter,
  );
  const ownerSockets: OwnerLiveSockets = {
    stopSession: (userId, sessionId) => ownerLiveSockets()?.stopSession(userId, sessionId),
    stopPhoneWorkspace: (userId, workspaceId) =>
      ownerLiveSockets()?.stopPhoneWorkspace(userId, workspaceId),
  };
  const phoneCollections = createPhoneCollections({ storage, host: datasetHost });
  const respondToPhoneCanvas = resolvePhoneCapableAccountSession
    ? createPhoneCanvasRoutes({
        storage,
        phoneCollections,
        listRevision: datasetHost?.offlineAccessFingerprint,
        lookupUserDisplayName,
        refreshMentionAccountNames,
        reads: { chatResolverFor },
        activity: discussionActivity,
        linkKey,
        registerLinkStream,
        admitLinkBlobBytes,
        resolveAccountSession: resolvePhoneCapableAccountSession,
        lookupVerifiedUserEmail,
        sender: (userId) => shareSenderLabel(userId, null),
        limiter: accountOperationRateLimiter,
        maxFiles: linkCurrentFileLimit,
        nowMs,
      })
    : undefined;
  const respondToAccountWorkspaces = resolvePhoneCapableAccountSession
    ? createAccountWorkspaceRoutes({
        storage,
        resolveAccountSession: resolvePhoneCapableAccountSession,
        sockets: ownerSockets,
        fileWritesAvailable: () => serverCopies() !== undefined,
        limiter: accountOperationRateLimiter,
        nowMs,
        hidden: (userId, workspaceId) => {
          phoneApps.end({ userId, workspaceId });
          serverCopies()?.endHold(workspaceId, userId);
        },
      })
    : undefined;
  const accountFeedWaits = createAccountFeedWaits(storage, discussionActivity);
  const chatWakeWaits = createChatWakeWaits(storage, discussionActivity);
  // A credential change makes the account's held feed, wake, and Notice reads check it now.
  const wakeAccountWaits = (userId: string) => {
    accountFeedWaits.wakeAccount(userId);
    chatWakeWaits.wakeAccount(userId);
    noticeWaits.wakeAccount(userId);
  };
  const accountUsageSessions = resolvePhoneCapableAccountSession ?? resolveAccountSession;
  const respondToAccountSessions =
    resolvePhoneCapableAccountSession && accountSessions
      ? createAccountSessionRoutes({
          storage,
          resolveAccountSession: resolvePhoneCapableAccountSession,
          sessions: accountSessions,
          feedWaits: { wakeAccount: wakeAccountWaits },
          nowMs,
          sockets: ownerSockets,
          revoked: (userId, sessionId) => {
            ownerListeners.endSession(userId, sessionId);
            phoneApps.end({ userId, sessionId });
          },
        })
      : undefined;
  const namedCollections =
    accountUsageSessions && shareWebOrigin && relayExchangeKeyHash
      ? createNamedCollectionsRoute({
          storage,
          collections: phoneCollections,
          resolveAccountSession: accountUsageSessions,
          publicOrigin: shareWebOrigin,
          hasExchangeKey: hasValidRelayExchangeKey,
          limiter: accountOperationRateLimiter,
          nowMs,
        })
      : undefined;
  const namedCollectionAttachments =
    accountUsageSessions && shareWebOrigin && relayExchangeKeyHash
      ? createNamedCollectionAttachmentsRoute({
          storage,
          collections: phoneCollections,
          resolveAccountSession: accountUsageSessions,
          publicOrigin: shareWebOrigin,
          hasExchangeKey: hasValidRelayExchangeKey,
          limiter: accountOperationRateLimiter,
          nowMs,
        })
      : undefined;
  const namedApps =
    accountUsageSessions && shareWebOrigin && relayExchangeKeyHash
      ? createNamedAppsRoute({
          storage,
          datasetHost,
          resolveAccountSession: accountUsageSessions,
          lookupUserDisplayName,
          publicOrigin: shareWebOrigin,
          hasExchangeKey: hasValidRelayExchangeKey,
          limiter: accountOperationRateLimiter,
          nowMs,
        })
      : undefined;
  const namedCanvases =
    accountUsageSessions && shareWebOrigin && relayExchangeKeyHash
      ? createNamedCanvasesRoute({
          storage,
          datasetHost,
          collections: phoneCollections,
          resolveAccountSession: accountUsageSessions,
          publicOrigin: shareWebOrigin,
          hasExchangeKey: hasValidRelayExchangeKey,
          limiter: accountOperationRateLimiter,
          nowMs,
        })
      : undefined;
  const respondToAccountOperation = resolvePhoneCapableAccountSession
    ? createAccountOperationRoute({
        storage,
        resolveAccountSession: resolvePhoneCapableAccountSession,
        copies: serverCopies,
        nowMs,
        limiter: accountOperationRateLimiter,
        feedWaits: accountFeedWaits,
        wakeWaits: chatWakeWaits,
        lookupUserDisplayName,
        refreshMentionAccountNames,
        refreshAccountEmail: (userId, signal) =>
          claimPendingShares(userId, signal, MEMBER_IDENTITY_MAX_AGE_MS),
        serverUrl: relayPublicOrigin,
        phoneApps,
        ...(linkKey && shareWebOrigin
          ? {
              phoneShareLinks: {
                linkKey,
                shareWebOrigin,
                newId,
                newShareId,
                newGrantId,
                newLinkBearer,
              },
            }
          : {}),
        phoneCollections,
        ...(phonePages ? { phonePages } : {}),
        ...(liveHost ? { liveHost } : {}),
        liveRooms,
        ...(shareWebOrigin && relayExchangeKeyHash
          ? { browser: { origin: shareWebOrigin, hasExchangeKey: hasValidRelayExchangeKey } }
          : {}),
        admitBlobBytes: admitLinkBlobBytes,
        readOwnerShares,
      })
    : undefined;
  // The owner's computers claim wakes here; the phone reads wakes through its operations route.
  const respondToChatWakes = resolveAccountSession
    ? createChatWakeRoutes({
        storage,
        resolveAccountSession,
        waits: chatWakeWaits,
        nowMs,
        limiter: accountOperationRateLimiter,
      })
    : undefined;
  const automationPresses = createAutomationPressRoutes({
    storage,
    nowMs,
    newId,
    claimPendingShares,
    activity: discussionActivity,
    rateLimiters: automationPressRateLimiters,
  });

  const emailInvitation = createShareInvitationEmailer({
    storage,
    nowMs,
    sendEmail: sendShareInvitationEmail,
    lookupVerifiedUserEmail,
    lookupUserDisplayName: lookupAccountDisplayName,
    relayPublicOrigin,
    shareWebOrigin,
  });
  /** A canvas share's own address, for Copy invitation; nothing for any other share. */
  const canvasInvitation = (shareId: string): { canvasInvitationUrl?: string } => {
    const url =
      storage.canvasRoomShareId(shareId) === null
        ? null
        : canvasInvitationUrlFor(shareId, { relay: relayPublicOrigin, browser: shareWebOrigin });
    return url === null ? {} : { canvasInvitationUrl: url };
  };
  const respondToWorkspaceMembers = createWorkspaceMemberRoutes({
    storage,
    nowMs,
    newId,
    newShareId,
    newGrantId,
    claimPendingShares,
    resolveUserIdByEmail,
    lookupUserEmail,
    lookupUserEmails,
    lookupUserDisplayName,
    lookupRecordedDisplayNames: lookupRecordedUserDisplayNames,
    linkKey,
    shareWebOrigin,
    hasValidRelayExchangeKey,
    discussionActivity,
    emailInvitation,
    browserOrigin: namedBrowser ? shareWebOrigin : undefined,
    reachChanged: (workspaceId) => phoneApps.end({ joined: true, workspaceId }),
  });
  const respondToNamedShareTransport = createNamedShareTransportRoutes(
    storage,
    nowMs,
    claimPendingShares,
    requireShareAction,
    shareActionGuard,
    filteredLogPage,
    namedShareBlob,
    discussionActivity,
    lookupUserDisplayName,
    linkKey,
    refreshMentionAccountNames,
  );

  const namedChat = namedBrowserSessionLimits
    ? createNamedRecipientChat({
        storage,
        publicOrigin: shareWebOrigin!,
        exchangeKey: relayExchangeKey!,
        limits: namedBrowserSessionLimits,
        resolveActor,
        lookupUserDisplayName,
        refreshMentionAccountNames,
        claimPendingShares,
        activity: discussionActivity,
        nowMs,
        requireShareAction,
        reads: { chatResolverFor },
      })
    : undefined;

  // The phone's own route, outside share-web: a Bearer phone session only.
  const pushDevices = resolvePhoneCapableAccountSession
    ? createPushDeviceRoutes({
        storage,
        resolveAccountSession: resolvePhoneCapableAccountSession,
        apns: apnsConfig,
        nowMs,
      })
    : undefined;

  const { respondToShareProposals, respondToWorkspaceProposals } = createProposalRoutes(
    storage,
    nowMs,
    newId,
    lookupUserEmail,
    claimPendingShares,
    requireShareAction,
    shareActionGuard,
  );

  const respondToCanvasMoves = createCanvasMoveRoutes({
    storage,
    lookupUserDisplayName,
    nowMs,
    newId,
    claimPendingShares,
    // The checks that open the app's own page, so a widget moves only while its app opens.
    opensApp(at, reference) {
      const publicationId = canvasAppFor(storage as StorageContext, at.grantId, reference);
      if (!publicationId || !datasetHost || !respondToCanvasApp) return false;
      try {
        const app = datasetHost.servedPublication(
          {
            kind: "named",
            ...at,
            canvas: { reference, sessionId: "" },
            launch: { authorizeOperation() {}, async recheck() {} },
          },
          publicationId,
        );
        return !!app && !app.local && app.authority.caller.kind === "named";
      } catch (error) {
        if (error instanceof DatasetHostError) return false;
        if (error instanceof RelayError && error.statusCode < 500) return false;
        throw error;
      }
    },
  });

  const respondToCollectionWrites = createCollectionWriteRoutes({
    storage,
    lookupUserDisplayName,
    rateLimiter: collectionWriteRateLimiter,
    nowMs,
    newId,
    claimPendingShares,
  });

  const {
    grantedShareSummary,
    receivedShareSummary,
    linkGrantBody,
    namedGrantTransitionBody,
    dependentGrantSummary,
    independentGrantSummary,
    linkInventorySummary,
    namedBrowserInvitation,
  } = createShareSummaries(
    storage,
    (shareId, reader) => {
      const membership = storage.members.membershipByShare(shareId);
      return membership
        ? { subjectName: membership.workspaceName }
        : storage.getShareLabels(shareId, reader);
    },
    lookupUserEmail,
    namedBrowser ? shareWebOrigin : undefined,
  );

  const shareInventoryRoutes = (claim: (userId: string) => Promise<void>) =>
    createShareInventoryRoutes(
      storage,
      nowMs,
      claim,
      lookupUserEmail,
      requireShareAction,
      grantedShareSummary,
      receivedShareSummary,
      independentGrantSummary,
      linkInventorySummary,
      namedBrowserInvitation,
      publicEditRelease,
      shareSenderLabel,
      undefined,
      lookupUserEmails,
      linkKey,
      shareWebOrigin,
      lookupUserDisplayName,
      lookupRecordedUserDisplayNames,
      canvasInvitation,
    );
  const { respondToShareInventory, respondToWorkspaceLinkInventory } =
    shareInventoryRoutes(claimPendingShares);
  // The server reads the owner's shares without the owner there, so it
  // binds none of the owner's pending invites; the roster reads only the
  // shares the owner granted.
  const ownerShareReads = shareInventoryRoutes(async () => undefined);

  const { respondToShareGrantTransition, respondToWorkspaceShareCreation } = createShareGrantRoutes(
    storage,
    nowMs,
    newShareId,
    newGrantId,
    newId,
    newLinkBearer,
    resolveUserIdByEmail,
    lookupUserEmail,
    linkKey,
    shareWebOrigin,
    requireShareWorkspace,
    terminateLinkStreamsForGrant,
    terminateLinkStreamsForShare,
    canvasShareActivity(storage, discussionActivity),
    linkGrantBody,
    namedGrantTransitionBody,
    dependentGrantSummary,
    namedBrowserInvitation,
    emailInvitation,
    publicEditRelease,
    liveRooms,
  );
  const respondToCanvasShares = createCanvasShareRoutes({
    storage,
    datasetHost,
    nowMs,
    newShareId,
    newGrantId,
    resolveUserIdByEmail,
    lookupUserEmail,
    namedBrowserInvitation,
    emailShareInvitation: emailInvitation,
    canvasInvitation,
  });

  const requireLinkCapability = (request: Request) => {
    if (!linkKey) throw invalidLinkCapability();
    const match = /^LinkCapability ([A-Za-z0-9_-]{43})$/u.exec(
      request.headers.get("authorization") ?? "",
    );
    if (!match) throw invalidLinkCapability();
    const capabilityToken = match[1]!;
    const capability = validateLinkCapability({
      storage,
      publicEditRelease,
      capabilityToken,
      linkKey,
      nowMs: nowMs(),
    });
    if (!capability) throw invalidLinkCapability();
    return { capabilityToken, capability };
  };
  const requireLinkRead = (
    request: Request,
    capabilityRateLimiter: TokenBucketLimiter,
    grantRateLimiter: TokenBucketLimiter,
  ) => {
    const { capabilityToken, capability } = requireLinkCapability(request);
    const admittedAtMs = nowMs();
    const admitted =
      capabilityRateLimiter.allow(capability.session.capabilityHash, admittedAtMs) &&
      grantRateLimiter.allow(capability.grantId, admittedAtMs);
    if (!admitted) throw relayError("link_read_rate_limited");
    return { capabilityToken, capability };
  };

  const limitAppEvents = (route: { action: string }, userId: string) => {
    if (route.action === "events" && !appEventReadRateLimiter.allow(userId, nowMs()))
      throw relayError("link_read_rate_limited");
  };

  const requireFreshLinkRead = (
    capabilityToken: string,
    expected: { shareId: string; grantId: string; generation: number },
  ) => {
    if (!linkKey) throw invalidLinkCapability();
    const fresh = validateLinkCapability({
      storage,
      publicEditRelease,
      capabilityToken,
      linkKey,
      nowMs: nowMs(),
    });
    if (
      !fresh ||
      fresh.shareId !== expected.shareId ||
      fresh.grantId !== expected.grantId ||
      fresh.generation !== expected.generation
    ) {
      throw invalidLinkCapability();
    }
    return fresh;
  };

  const personalAgents = createPersonalAgents({
    storage,
    fence: credentialFence,
    activity: discussionActivity,
    nowMs,
    onFence: wakeAccountWaits,
  });

  // The routes share-web's MCP tool loop calls take a link holder's
  // capability or a connected agent's access token through this one resolver.
  // The link read routes also take a workspace member's account.
  const linkAuthority = createLinkAuthorityResolver({
    storage,
    personalAgents,
    linkKey,
    publicEditRelease,
    relayExchangeKeyConfigured: relayExchangeKeyHash !== undefined,
    hasValidRelayExchangeKey,
    nowMs,
    requireLinkCapability,
    requireFreshLinkRead,
    // A member's browser reads refresh their account email as the feed does,
    // so a rule that named their old address stops reaching them.
    resolveActor: async (request, workspaceId) => {
      const actor = await resolveActor(request, workspaceId);
      if (actor.workspaceId === workspaceId)
        await claimPendingShares(actor.userId, request.signal, MEMBER_IDENTITY_MAX_AGE_MS);
      return actor;
    },
    // A personal agent's requests refresh its person's email on the same terms.
    refreshAccountEmail: (userId) =>
      claimPendingShares(userId, undefined, MEMBER_IDENTITY_MAX_AGE_MS),
    publicOrigin: shareWebOrigin,
  });
  const respondToLinkCollectionWrites = linkKey
    ? createLinkCollectionWriteRoute({
        storage,
        rateLimiter: collectionWriteRateLimiter,
        admission: linkCollectionWriteAdmission,
        linkKey,
        linkAuthority,
        nowMs,
        newId,
      })
    : null;

  const linkJsonResponse: LinkJsonResponse = (authority, body, signal) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const settleEgress = linkGrantEgressRateLimiter.reserve(
      authority.grantId,
      bytes.byteLength,
      nowMs(),
    );
    if (!settleEgress) throw relayError("link_read_rate_limited");
    // An agent's answer stops once its token expires or its connection or link ends.
    let stream: { signal: AbortSignal; guard(): void } | undefined;
    if (authority.credential !== undefined && authority.credential.kind === "agent") {
      const agent: LinkAuthority = authority;
      stream = {
        signal,
        guard: () => {
          linkAuthority.fresh(agent);
        },
      };
    }
    return respondWithLinkBytes(
      bytes,
      authority.shareId,
      authority.grantId,
      () => undefined,
      settleEgress,
      { "content-type": "application/json" },
      stream,
    );
  };

  const {
    respondToLinkDiscussion,
    respondToLinkDiscussionActivity,
    respondToShareDiscussion,
    respondToShareDiscussionActivity,
    respondToShareDiscussionModeration,
  } = createDiscussionRoutes(
    storage,
    resolveActor,
    nowMs,
    lookupUserDisplayName,
    claimPendingShares,
    requireShareAction,
    requireShareWorkspace,
    linkKey,
    relayExchangeKeyHash !== undefined,
    hasValidRelayExchangeKey,
    requireLinkRead,
    requireFreshLinkRead,
    linkJsonResponse,
    linkReadRateLimiter,
    linkGrantReadRateLimiter,
    discussionActivity,
    linkAuthority,
  );

  const { respondToLinkExchange, respondToLinkRefresh, respondToLinkHandoff, respondToLinkRedeem } =
    createLinkCredentialRoutes(
      storage,
      linkKey,
      relayExchangeKeyHash !== undefined,
      hasValidRelayExchangeKey,
      requireLinkRead,
      nowMs,
      newId,
      newGrantId,
      newLinkBearer,
      newLinkHandoffCode,
      linkExchangeRateLimiter,
      linkExchangeGlobalRateLimiter,
      linkExchangeGrantRateLimiter,
      linkRedeemRateLimiter,
      linkReadRateLimiter,
      linkGrantReadRateLimiter,
      publicEditRelease,
    );

  const { respondToAgentSignIn, respondToLinkAgents } = createAgentConnectionRoutes({
    storage,
    linkKey,
    shareWebOrigin,
    relayExchangeKeyConfigured: relayExchangeKeyHash !== undefined,
    hasValidRelayExchangeKey,
    nowMs,
    newId,
    newLinkBearer,
    linkExchangeRateLimiter,
    linkExchangeGlobalRateLimiter,
    requireShareWorkspace,
    publicEditRelease,
    activity: discussionActivity,
    personalAgents,
    resolveAccountSession,
  });

  const respondToAgentChat = createAgentChatRoutes({
    storage,
    linkKey,
    relayExchangeKeyConfigured: relayExchangeKeyHash !== undefined,
    hasValidRelayExchangeKey,
    nowMs,
    activity: discussionActivity,
    reads: { chatResolverFor },
    refreshMentionAccountNames,
  });

  const respondToPersonalAgentTools = createPersonalAgentToolRoutes({
    storage,
    linkAuthority,
    personalAgents,
    nowMs,
    activity: discussionActivity,
    limiter: linkReadRateLimiter,
    admitBlobBytes: admitLinkBlobBytes,
    maxFiles: linkCurrentFileLimit,
    lookupUserDisplayName,
    refreshMentionAccountNames,
    collectionWrites: createPersonalCollectionWriteRoute({
      storage,
      rateLimiter: collectionWriteRateLimiter,
      admission: linkCollectionWriteAdmission,
      nowMs,
      newId,
      lookupUserDisplayName,
    }),
  });

  const respondToLinkChat = createLinkChatRoutes({
    storage,
    linkKey,
    nowMs,
    linkAuthority,
    linkJsonResponse,
    readLimiters: { capability: linkReadRateLimiter, grant: linkGrantReadRateLimiter },
    followLimiters: { capability: linkLogReadRateLimiter, grant: linkGrantLogReadRateLimiter },
    activity: discussionActivity,
    reads: { chatResolverFor },
    refreshMentionAccountNames,
  });

  const respondToLinkRead = createLinkReadRoutes(
    storage,
    nowMs,
    linkCurrentFileLimit,
    linkAuthority,
    linkJsonResponse,
    filteredLogPage,
    newestFilteredOpFreshness,
    linkRevisionByteLength,
    linkReadRateLimiter,
    linkGrantReadRateLimiter,
    linkLogReadRateLimiter,
    linkGrantLogReadRateLimiter,
    linkGrantEgressRateLimiter,
    discussionActivity,
    admitLinkBlobBytes,
    respondWithLinkBytes,
    linkKey,
    lookupUserDisplayName,
  );

  const respondToHeldDocuments = createHeldDocumentRoutes({ storage, host: heldDocumentHost });
  const respondToLivePauses = createLiveRoomPauseRoutes(storage);
  const respondToLiveNotes = createLiveNoteRoutes(storage);
  const respondToOwnerAppPublication = createOwnerAppPublicationRoutes({
    storage,
    limits: appPublicationLimits,
    collectionsEnabled: appCollectionPolicy !== undefined,
    endShareWebLaunches: endShareWebAppLaunches,
    ...(datasetHost
      ? {
          readiness: datasetHost.publicationReadiness,
          publishCanvasApp: datasetHost.publishCanvasApp,
          isOwnerPublicationServable(
            workspaceId: string,
            ownerUserId: string,
            publicationId: string,
          ) {
            try {
              const served = datasetHost.servedPublication(
                { kind: "named", workspaceId, userId: ownerUserId, device: "phone" },
                publicationId,
                false,
              );
              return !!served && !served.local;
            } catch (error) {
              if (storage.unavailable.aborted) throw error;
              return false;
            }
          },
        }
      : {}),
    nowMs,
  });
  const respondToMemberApps = datasetHost
    ? createMemberAppRoutes({
        host: datasetHost,
        storage,
        limits: appPublicationLimits,
        ...(shareWebOrigin ? { shareWebOrigin } : {}),
        authorName: (userId) => accountDisplayName(lookupUserDisplayName, userId),
      })
    : undefined;
  const respondToLinkAppPublication = createLinkAppPublicationRoutes({
    storage,
    limits: appPublicationLimits,
    linkKey: linkKey!,
    publicEditRelease,
    nowMs,
    requireCollectionFile: datasetHost?.requireCollectionFile,
    requireLinkRead,
    capabilityLimiter: linkReadRateLimiter,
    grantLimiter: linkGrantReadRateLimiter,
    egress: linkGrantEgressRateLimiter,
    streams: { admitLinkBlobBytes, respondWithLinkBytes },
  });
  const respondToLinkAppCollection = createLinkAppCollectionRoutes({
    storage,
    limits: appPublicationLimits,
    policy: appCollectionPolicy,
    linkKey: linkKey!,
    publicEditRelease,
    nowMs,
    requireLinkRead,
    capabilityLimiter: linkReadRateLimiter,
    grantLimiter: linkGrantReadRateLimiter,
    egress: linkGrantEgressRateLimiter,
    streams: { admitLinkBlobBytes, respondWithLinkBytes },
  });
  const appSignIn = createAppSignIn({
    storage,
    appAuth,
    emails: !!sendShareInvitationEmail,
    limits: appPublicationLimits,
    linkKey: linkKey!,
    publicEditRelease,
    nowMs,
    fromShareWeb: fromShareWebForLink,
    fromShareWebForAccount: fromShareWebForAccountSignIn,
    resolveAccountSession: resolvePhoneCapableAccountSession ?? resolveAccountSession,
    lookupVerifiedUserEmail,
    requireLinkRead,
    capabilityLimiter: linkReadRateLimiter,
    grantLimiter: linkGrantReadRateLimiter,
  });
  const callers = createRelayCallers({
    storage,
    resolveActor,
    resolveDesktopSession: resolvePhoneCapableAccountSession ?? resolveAccountSession,
    issuesLinks: !!linkKey && !!shareWebOrigin,
    ...(linkKey ? { linkKey } : {}),
  });
  const respondToWorkReferences: RelayRouteHandler<
    "work-reference" | "work-references" | "share-work-references" | "internal-work-reference"
  > = async (request, route) => {
    if (request.headers.has("cookie")) throw notFound();
    if (
      route.route === "internal-work-reference" &&
      (!relayExchangeKeyHash || !hasValidRelayExchangeKey(request))
    )
      throw notFound();
    const respond = createWorkReferenceRoutes(storage, linkKey, nowMs);
    if (request.headers.get("authorization")?.startsWith("LinkCapability ")) {
      const { capabilityToken, capability } = requireLinkCapability(request);
      const secret = request.headers.get("x-dohc-link-profile-secret");
      const datasetAuth =
        secret && linkKey && LINK_SECRET_PATTERN.test(secret)
          ? {
              kind: "link" as const,
              capabilityHash: capability.session.capabilityHash,
              profileTokenHash: hashLinkProfileSecret(secret, linkKey),
            }
          : undefined;
      return await respond(request, route, {
        kind: "link",
        grantId: capability.grantId,
        generation: capability.generation,
        datasetAuth,
        requireSession: () => {
          requireFreshLinkRead(capabilityToken, capability);
        },
      });
    }
    const actor = await resolveActor(
      request,
      route.route === "work-references" ? route.workspaceId : "",
    );
    return await respond(request, route, { kind: "user", userId: actor.userId });
  };
  const respondToCanvasApp: RelayRouteHandler<"canvas-app"> | undefined =
    datasetHost && respondToDatasetApp && appPublicationLimits && accountUsageSessions
      ? async (request, route) => {
          const session = () => bearerAccountSession(storage, accountUsageSessions, request);
          const caller = await session();
          if (caller.clientKind !== "desktop") throw notFound();
          const { grant, share } = requireShareAction(route.shareId, caller.userId, "read");
          const publicationId = canvasAppFor(
            storage as StorageContext,
            grant.grantId,
            route.reference,
          );
          if (!publicationId) throw notFound();
          const auth = {
            kind: "named" as const,
            workspaceId: share.workspaceId,
            userId: caller.userId,
            grantId: grant.grantId,
            canvas: { reference: route.reference, sessionId: caller.sessionId },
            launch: {
              authorizeOperation: check,
              async recheck() {
                const again = await session();
                if (
                  again.sessionId !== caller.sessionId ||
                  again.userId !== caller.userId ||
                  again.clientKind !== "desktop"
                )
                  throw notFound();
                check();
              },
            },
          };
          const resolve = () => {
            try {
              return datasetHost.servedPublication(auth, publicationId);
            } catch (error) {
              if (error instanceof DatasetHostError) throw notFound();
              throw error;
            }
          };
          const app = resolve();
          const accessRevision = app?.authority.authorityToken;
          if (!app || !accessRevision || app.local || app.authority.caller.kind !== "named")
            throw notFound();
          function check() {
            if (resolve()?.authority.authorityToken !== accessRevision) throw notFound();
          }
          if (route.action === "descriptor") {
            if (request.method !== "GET" || new URL(request.url).search) throw notFound();
            await auth.launch.recheck();
            return Response.json(
              {
                publicationId,
                authorityRevision: app.authorityRevision,
                accessRevision,
                files: app.candidate.files,
              },
              { headers: { "cache-control": "private, no-store" } },
            );
          }
          if (request.headers.get("x-dohc-canvas-revision") !== accessRevision) throw notFound();
          const answer = await respondToDatasetApp(
            request,
            {
              route: "app-backend",
              publicationId,
              workspaceId: share.workspaceId,
              action: route.action,
              sha256: route.sha256,
            },
            auth,
            true,
          );
          try {
            await auth.launch.recheck();
            return answer;
          } catch (error) {
            await answer.body?.cancel().catch(() => {});
            throw error;
          }
        }
      : undefined;
  const respondToNamedDataset: RelayRouteHandler<"named-dataset"> | undefined = respondToDataset
    ? async (request, route) => {
        const authorization = request.headers.get("authorization");
        if (
          request.headers.has("cookie") ||
          request.headers.has("x-dohc-dataset-grant") ||
          !/^Bearer [^\s]+$/.test(authorization ?? "")
        )
          throw notFound();
        const actorRequest = new Request(request.url, {
          headers: { authorization: authorization! },
          signal: request.signal,
        });
        const actor = await resolveActor(actorRequest, "");
        const granted = requireShareAction(route.shareId, actor.userId, "read");
        if (
          granted.grant.principalKind !== "user" ||
          granted.grant.principalUserId !== actor.userId ||
          granted.grant.parentGrantId !== null
        )
          throw notFound();
        const auth = {
          kind: "named" as const,
          workspaceId: granted.share.workspaceId,
          userId: actor.userId,
          grantId: granted.grant.grantId,
        };
        const fingerprint = datasetHost!.offlineAccessFingerprint(auth);
        const response = await respondToDataset(
          request,
          {
            route: "dataset",
            workspaceId: granted.share.workspaceId,
            datasetId: route.datasetId,
            action: route.action,
            named: true,
          },
          auth,
          undefined,
          async () => {
            if ((await resolveActor(actorRequest, "")).userId !== actor.userId) throw notFound();
          },
        );
        const currentFingerprint = datasetHost!.offlineAccessFingerprint(auth);
        if (fingerprint !== currentFingerprint) {
          await response.body?.cancel();
          return Response.json(
            { message: "Collection access changed. Refresh the Collection." },
            {
              status: 409,
              headers: {
                "cache-control": "no-store",
                "x-dohc-dataset-access": currentFingerprint,
              },
            },
          );
        }
        response.headers.set("x-dohc-dataset-access", fingerprint);
        return response;
      }
    : undefined;
  const respondToWorkspaceDataset: RelayRouteHandler<"dataset" | "dataset-replica"> | undefined =
    respondToDataset
      ? async (request, route, actor) => {
          const grant = request.headers.get("x-dohc-dataset-grant");
          if (route.route === "dataset" && route.action === "export") {
            if (
              !respondToDatasetExport ||
              grant !== null ||
              !route.datasetId ||
              new URL(request.url).search
            )
              throw notFound();
            return respondToDatasetExport(
              request,
              { workspaceId: route.workspaceId, datasetId: route.datasetId, action: "export" },
              { kind: "named", workspaceId: route.workspaceId, userId: actor.userId },
            );
          }
          if (route.route === "dataset-replica") {
            if (!respondToDatasetReplica || grant !== null) throw notFound();
            return await respondToDatasetReplica(request, route, {
              kind: "named",
              workspaceId: route.workspaceId,
              userId: actor.userId,
            });
          }
          return await respondToDataset(
            request,
            route,
            {
              kind: "named",
              workspaceId: route.workspaceId,
              userId: actor.userId,
              ...(grant === null ? {} : { grantId: parseShareId(grant) }),
            },
            fromDesktop(request, actor.userId),
            async () => {
              const again = await callers.bearer(request, route.workspaceId);
              if (again.workspaceId !== route.workspaceId || again.userId !== actor.userId)
                throw notFound();
            },
          );
        }
      : undefined;
  const respondToOwnerApps: RelayRouteHandler<
    "owner-app-publication" | "owner-app-responses"
  > = async (request, route, actor) => {
    if (route.route === "owner-app-responses")
      return readOwnerAppResponses(request, route, actor.userId, storage);
    const answer = await respondToOwnerAppPublication(
      request,
      route,
      actor.userId,
      fromDesktop(request, actor.userId),
    );
    // Withdrawing, reactivating, and changing Collection approval each move the authority revision.
    if (
      answer.ok &&
      "publicationId" in route &&
      route.action !== "read" &&
      route.action !== "readiness"
    )
      for (const scope of [{ userId: actor.userId }, { joined: true as const }])
        phoneApps.end({
          ...scope,
          workspaceId: route.workspaceId,
          publicationId: route.publicationId,
        });
    return answer;
  };
  const respondToAppBackend: RelayRouteHandler<"app-backend"> | undefined = respondToDatasetApp
    ? async (request, route) => {
        if (!route.workspaceId) {
          if (!appPublicationLimits || !linkKey || request.headers.has("cookie")) throw notFound();
          const { capability } =
            route.action === "events"
              ? requireLinkRead(request, linkLogReadRateLimiter, linkGrantLogReadRateLimiter)
              : requireLinkCapability(request);
          const secret = request.headers.get("x-dohc-link-profile-secret");
          if (!secret || !LINK_SECRET_PATTERN.test(secret)) throw notFound();
          const appUserId = await appSignIn.appUserOf(request, capability);
          const auth = {
            kind: "link" as const,
            capabilityHash: capability.session.capabilityHash,
            profileTokenHash: hashLinkProfileSecret(secret, linkKey),
            ...(appUserId ? { appUserId } : {}),
          };
          return await respondToDatasetApp(request, route, auth);
        }
        const launchId = request.headers.get("x-dohc-app-launch");
        if (route.action === "redeem" || launchId !== null) {
          if (!fromShareWeb(request)) throw notFound();
          const scope = { workspaceId: route.workspaceId, publicationId: route.publicationId };
          if (route.action === "redeem") {
            if (launchId !== null) throw notFound();
            return await phoneApps.redeem(request, scope);
          }
          // A phone launch reaches its own app's bundle and backend, never activation or the share summary.
          if (route.action === "activate" || route.action === "summary") throw notFound();
          const { userId, guard } = await phoneApps.authorizeLaunch(launchId!, scope);
          limitAppEvents(route, userId);
          // The guard goes with the request: rechecked after its body, and inside each commit.
          const answer = await respondToDatasetApp(
            request,
            route,
            { kind: "named", workspaceId: route.workspaceId, userId, launch: guard },
            true,
          );
          // The backend's work may have waited, so its answer goes back only while the launch still holds.
          try {
            await guard.recheck();
          } catch (error) {
            await answer.body?.cancel().catch(() => {});
            throw error;
          }
          return answer;
        }
        const authorization = request.headers.get("authorization");
        let actorRequest: Request;
        if (request.headers.has("cookie")) {
          // Browser account authority is accepted only through the trusted viewer.
          if (
            authorization ||
            !shareWebOrigin ||
            !relayExchangeKeyHash ||
            request.headers.get("origin") !== shareWebOrigin ||
            !hasValidRelayExchangeKey(request)
          )
            throw notFound();
          actorRequest = request;
        } else {
          if (!/^Bearer [^\s]+$/.test(authorization ?? "")) throw notFound();
          actorRequest = new Request(request.url, {
            headers: { authorization: authorization! },
            signal: request.signal,
          });
        }
        request.signal.throwIfAborted();
        const actor = await resolveActor(actorRequest, route.workspaceId);
        request.signal.throwIfAborted();
        if (actor.workspaceId !== route.workspaceId) throw notFound();
        if (!storage.workspaces.isOwnedBy(route.workspaceId, actor.userId)) {
          await claimPendingShares(actor.userId, request.signal);
          request.signal.throwIfAborted();
        }
        limitAppEvents(route, actor.userId);
        const sessionResolver = resolvePhoneCapableAccountSession ?? resolveAccountSession;
        const desktop =
          route.action === "activate" &&
          !!sessionResolver &&
          (await bearerAccountSession(storage, sessionResolver, actorRequest).then(
            (session) => session.clientKind === "desktop" && session.userId === actor.userId,
            () => false,
          ));
        const auth = {
          kind: "named" as const,
          workspaceId: route.workspaceId,
          userId: actor.userId,
          ...(desktop ? { device: "desktop" as const } : {}),
        };
        const signedIn = async () => {
          const again = await resolveActor(actorRequest, actor.workspaceId);
          if (again.workspaceId !== actor.workspaceId || again.userId !== actor.userId)
            throw notFound();
        };
        return await respondToDatasetApp(request, route, auth, false, signedIn);
      }
    : undefined;
  const respondToLiveRoom: RelayRouteHandler<"live-pauses" | "live-notes"> = async (
    request,
    route,
    actor,
  ) =>
    route.route === "live-notes"
      ? await respondToLiveNotes(request, route, actor.userId)
      : await respondToLivePauses(request, route, actor.userId);
  // Desktop and agent credentials only, never ambient browser cookies. A read with `scope` or `wait` takes the account session itself.
  const respondToNoticeRoute: RelayRouteHandler<"notices" | "notice-marks"> = async (
    request,
    route,
  ) =>
    await respondToNotices(request, route, async () => {
      const authorization = request.headers.get("authorization");
      if (request.headers.has("cookie") || !/^Bearer [^\s]+$/.test(authorization ?? ""))
        throw notFound();
      const actor = await resolveActor(
        new Request(request.url, {
          headers: { authorization: authorization! },
          signal: request.signal,
        }),
        "",
      );
      return actor.userId;
    });
  // The account's own Bearer sign-in, from its computer or its phone, never ambient browser cookies.
  const respondToPersonalAgents:
    | RelayRouteHandler<"personal-agents" | "personal-agent">
    | undefined = resolvePhoneCapableAccountSession
    ? async (request, route) => {
        const session = await bearerAccountSession(
          storage,
          resolvePhoneCapableAccountSession,
          request,
        );
        return await personalAgents.respondToOwner(request, route, session.userId);
      }
    : undefined;
  const respondToShareInventoryRoute: RelayRouteHandler<
    "shares-list" | "share" | "share-move-path" | "share-access" | "share-copy"
  > = async (request, route, actor) => {
    const response = await respondToShareInventory(request, route, actor);
    if (route.route === "share-move-path") terminateLinkStreamsForShare(route.shareId);
    return response;
  };
  const respondToGrantTransition: RelayRouteHandler<ShareGrantTransitionRoute["route"]> = (
    request,
    route,
    actor,
  ) => respondToShareGrantTransition(request, route, actor);
  const respondToMembers: RelayRouteHandler<Exclude<WorkspaceMemberRoute["route"], "members">> = (
    request,
    route,
    actor,
  ) => respondToWorkspaceMembers(request, route, actor);
  const respondToShareCreation: RelayRouteHandler<
    "share-link-create-atomic" | "share-link-create" | "shares-create"
  > = async (request, route, actor) => {
    if (route.route === "share-link-create-atomic" && request.method === "GET") {
      return await respondToWorkspaceLinkInventory(request, route.workspaceId, actor);
    }
    return await respondToWorkspaceShareCreation(request, route, actor);
  };
  const respondToWorkspaceLog: RelayRouteHandler<"log" | "log-coordinate"> = async (
    request,
    route,
    actor,
  ) =>
    await respondToWorkspaceReplication(request, route, actor, undefined, async () => {
      const current = await resolveActor(request, route.workspaceId);
      if (current.userId !== actor.userId || current.signIn?.sessionId !== actor.signIn?.sessionId)
        throw notFound();
    });
  const handlers: RelayRouteHandlers = {
    "incoming-webhook": (request, route) =>
      incomingWebhooks.respondToPublicIngress(request, route.token),
    "work-reference": respondToWorkReferences,
    "work-references": respondToWorkReferences,
    "share-work-references": respondToWorkReferences,
    "internal-work-reference": respondToWorkReferences,
    "link-exchange": async (request) => {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      return await respondToLinkExchange(request);
    },
    "link-refresh": (request) => {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      return respondToLinkRefresh(request);
    },
    "link-handoff": (request) => {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      return respondToLinkHandoff(request);
    },
    "agent-clients": respondToAgentSignIn,
    "agent-authorizations": respondToAgentSignIn,
    "agent-token": respondToAgentSignIn,
    "agent-introspect": respondToAgentSignIn,
    "agent-chat": respondToAgentChat,
    "personal-agent-tools": respondToPersonalAgentTools,
    "link-redeem": async (request, route) => {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const actor = await callers.signedIn(request, route);
      return await respondToLinkRedeem(request, actor.userId);
    },
    "link-discussion": (request) => respondToLinkDiscussion(request),
    "link-discussion-activity": (request) => respondToLinkDiscussionActivity(request),
    "link-chat-channels": respondToLinkChat,
    "link-chat-messages": respondToLinkChat,
    "link-collection-writes": respondToLinkCollectionWrites
      ? (request) => respondToLinkCollectionWrites(request)
      : undefined,
    "share-discussion": (request, route) => respondToShareDiscussion(request, route.shareId),
    "share-discussion-activity": (request, route) =>
      respondToShareDiscussionActivity(request, route.shareId),
    "share-discussion-moderation": (request, route) =>
      respondToShareDiscussionModeration(request, route.shareId),
    "link-share": respondToLinkRead,
    "link-current": respondToLinkRead,
    "link-log": respondToLinkRead,
    "link-blob": respondToLinkRead,
    "named-dataset": respondToNamedDataset,
    "canvas-app": respondToCanvasApp,
    dataset: respondToWorkspaceDataset,
    "dataset-replica": respondToWorkspaceDataset,
    "member-apps":
      respondToMemberApps &&
      (async (request, route) => {
        const authorization = request.headers.get("authorization");
        if (request.headers.has("cookie") || !/^Bearer [^\s]+$/.test(authorization ?? ""))
          throw notFound();
        const actor = await resolveNamedActor(
          new Request(request.url, {
            headers: { authorization: authorization! },
            signal: request.signal,
          }),
          route.workspaceId,
        );
        if (actor.workspaceId !== route.workspaceId) throw notFound();
        return await respondToMemberApps(request, route, actor.userId);
      }),
    "owner-app-publication": respondToOwnerApps,
    "owner-app-responses": respondToOwnerApps,
    "app-backend": respondToAppBackend,
    "link-app-publication": respondToLinkAppPublication,
    "link-app-collection": respondToLinkAppCollection,
    "link-app-sign-in": (request, route) => appSignIn.respond(request, route),
    "owner-app-users": (request, route, actor) =>
      appSignIn.respondToOwner(request, route, actor.userId),
    "automation-presses": (request, route, actor) =>
      automationPresses.respondToHost(request, route, actor.userId),
    "held-documents": (request, route, actor) =>
      respondToHeldDocuments(request, route, actor.userId),
    "live-pauses": respondToLiveRoom,
    "live-notes": respondToLiveRoom,
    "automation-host": (request, route, actor) =>
      respondToAutomationHost(request, route, actor.userId),
    "automation-server": async (request, route, actor) => {
      let recheckDesktopHttpApproval: (() => Promise<void>) | undefined;
      if (route.action === "allow") {
        try {
          const owner = await callers.desktopOwner(request, route.workspaceId);
          if (owner.session.userId !== actor.userId) throw notFound();
          recheckDesktopHttpApproval = owner.recheck;
        } catch {
          recheckDesktopHttpApproval = undefined;
        }
      }
      return await respondToAutomationServer(request, route, actor.userId, {
        ...(recheckDesktopHttpApproval ? { recheckDesktopHttpApproval } : {}),
      });
    },
    "account-workspaces": respondToAccountWorkspaces,
    "phone-canvases": respondToPhoneCanvas,
    "phone-canvas": respondToPhoneCanvas,
    "phone-canvas-file": respondToPhoneCanvas,
    "phone-canvas-room": respondToPhoneCanvas,
    "phone-canvas-lists": respondToPhoneCanvas,
    "account-workspace": respondToAccountWorkspaces,
    "account-workspace-last-seen": respondToAccountWorkspaces,
    "account-sessions": respondToAccountSessions,
    "account-session-revoke": respondToAccountSessions,
    "account-usage": accountUsageSessions
      ? createAccountUsageRoute({
          storage,
          resolveAccountSession: accountUsageSessions,
          billingUrl,
        })
      : undefined,
    "account-operation": respondToAccountOperation,
    members: async (request, route) => {
      // Phones released with Direct messages read this list for New message; answer like the removed routes
      // rather than with a 401, which would sign them out.
      if (
        request.method === "GET" &&
        resolvePhoneCapableAccountSession &&
        !request.headers.has("cookie") &&
        /^Bearer [^\s]+$/.test(request.headers.get("authorization") ?? "")
      ) {
        const session = await bearerAccountSession(
          storage,
          resolvePhoneCapableAccountSession,
          request,
        ).catch((error: unknown) => {
          if (error instanceof UnauthorizedError) return null;
          throw error;
        });
        if (session?.clientKind === "phone") throw notFound();
      }
      return await respondToWorkspaceMembers(
        request,
        route,
        await callers.signedIn(request, route),
      );
    },
    "chat-runners": respondToChatWakes,
    "chat-wakes": respondToChatWakes,
    "chat-wake": respondToChatWakes,
    notices: respondToNoticeRoute,
    "notice-marks": respondToNoticeRoute,
    "personal-agents": respondToPersonalAgents,
    "personal-agent": respondToPersonalAgents,
    "workspace-name": (request, route, actor) =>
      respondToWorkspaceName(storage, request, route.workspaceId, actor.userId),
    "workspace-secrets": (request, route, owner) =>
      respondToWorkspaceSecrets(request, route, owner.session.userId, owner.recheck),
    "workspace-secret": (request, route, owner) =>
      respondToWorkspaceSecrets(request, route, owner.session.userId, owner.recheck),
    "workspace-webhooks": (request, route, owner) =>
      incomingWebhooks.respondToOwnerManagement(
        request,
        route,
        owner.session.userId,
        owner.recheck,
      ),
    "workspace-webhook": (request, route, owner) =>
      incomingWebhooks.respondToOwnerManagement(
        request,
        route,
        owner.session.userId,
        owner.recheck,
      ),
    "workspace-webhook-rotate": (request, route, owner) =>
      incomingWebhooks.respondToOwnerManagement(
        request,
        route,
        owner.session.userId,
        owner.recheck,
      ),
    "workspace-http-approvals": (request, route, owner) =>
      respondToOutboundWebhooks(request, route, owner.session.userId, owner.recheck),
    "workspace-outbound-dispatch": (request, route, owner) =>
      respondToOutboundWebhooks(request, route, owner.session.userId, owner.recheck),
    workspaces: (request, _route, actor) => respondToWorkspaceRegistration(request, actor),
    "shares-list": respondToShareInventoryRoute,
    share: respondToShareInventoryRoute,
    "share-move-path": respondToShareInventoryRoute,
    "share-access": respondToShareInventoryRoute,
    "share-copy": respondToShareInventoryRoute,
    "share-link-rotate": respondToGrantTransition,
    "share-link-retune": respondToGrantTransition,
    "share-grant-promote": respondToGrantTransition,
    "share-grant-retune": respondToGrantTransition,
    "share-grant-revoke": respondToGrantTransition,
    "share-grant-invitation-email": respondToGrantTransition,
    "share-undo": respondToGrantTransition,
    "share-leave": respondToGrantTransition,
    "share-revoke": respondToGrantTransition,
    "share-link-agents": respondToLinkAgents,
    "share-link-agent-disconnect": respondToLinkAgents,
    "share-log": respondToNamedShareTransport,
    "share-blob": respondToNamedShareTransport,
    "share-proposals": (request, route, actor) =>
      respondToShareProposals(request, route, actor.userId),
    "share-proposal-withdraw": (request, route, actor) =>
      respondToShareProposals(request, route, actor.userId),
    "share-collection-writes": (request, route, actor) =>
      respondToCollectionWrites(request, route, actor.userId),
    "share-canvas-moves": (request, route, actor) =>
      respondToCanvasMoves(request, route, actor.userId),
    "share-automation-presses": (request, route, actor) =>
      automationPresses.respondToSharePress(request, route.shareId, actor.userId),
    "share-presence": (request, route, actor) =>
      respondToSharePresence(request, route.shareId, actor.userId),
    "members-invite": respondToMembers,
    "members-level": respondToMembers,
    "members-invite-link": respondToMembers,
    "members-leave": respondToMembers,
    "members-end": respondToMembers,
    "members-folder-rules": respondToMembers,
    "members-folder-markers": respondToMembers,
    "members-role": respondToMembers,
    "members-remove": respondToMembers,
    "members-let-back-in": respondToMembers,
    "members-group-rule": respondToMembers,
    "members-join-preview": respondToMembers,
    "members-join": respondToMembers,
    "members-workspaces": respondToMembers,
    "members-group-create": respondToMembers,
    "members-message-delete": respondToMembers,
    "owner-collection-writes": (request, route, actor) =>
      readOwnerCollectionWrites(request, route, actor.userId, storage),
    // The granter's half. Ownership is derived from the workspace, never from
    // the share, which is why accept and decline live in the workspace
    // namespace rather than the share's: a recipient can never accept its own changes.
    "workspace-proposals": (request, route, actor) =>
      respondToWorkspaceProposals(request, route, actor.userId),
    "workspace-proposal": (request, route, actor) =>
      respondToWorkspaceProposals(request, route, actor.userId),
    "workspace-proposal-op": (request, route, actor) =>
      respondToWorkspaceProposals(request, route, actor.userId),
    "workspace-proposal-settle": (request, route, actor) =>
      respondToWorkspaceProposals(request, route, actor.userId),
    presence: (request, route, actor) =>
      respondToWorkspacePresence(request, route.workspaceId, actor.userId),
    bootstrap: (request, route, actor) => respondToWorkspaceReplication(request, route, actor),
    epoch: (request, route, actor) =>
      respondToWorkspaceReplication(
        request,
        route,
        actor,
        () => {
          if (!storage.workspaces.isOwnedBy(route.workspaceId, actor.userId)) throw notFound();
        },
        async () => {
          const current = await resolveActor(request, route.workspaceId);
          if (current.userId !== actor.userId) throw notFound();
        },
        epochArrivalDrainGen.get(request),
      ),
    gc: (request, route) => respondToWorkspaceBlobs(request, route),
    "share-link-create-atomic": respondToShareCreation,
    "share-link-create": respondToShareCreation,
    "shares-create": respondToShareCreation,
    "canvas-shares-create": respondToCanvasShares,
    blob: (request, route) => respondToWorkspaceBlobs(request, route),
    "blob-have": (request, route) => respondToWorkspaceBlobs(request, route),
    "large-files": (request, route) => respondToWorkspaceBlobs(request, route),
    "large-file": (request, route, actor) =>
      respondToWorkspaceBlobs(request, route, () => {
        if (!storage.workspaces.isOwnedBy(route.workspaceId, actor.userId)) throw notFound();
      }),
    keys: (request, route) => respondToKeyEnvelopes(request, route.workspaceId),
    log: respondToWorkspaceLog,
    "log-coordinate": respondToWorkspaceLog,
  };
  // Snapshots a workspace's drain generation when an epoch request arrives, before async auth runs,
  // so an overlapping request delayed in auth cannot rotate past edits drained while it waited.
  const epochArrivalDrainGen = new WeakMap<Request, number>();
  const dispatchRoute = createRelayDispatch(callers, handlers);
  const dispatch: SyncRelayHandler = async (request) => {
    try {
      const pathname = new URL(request.url).pathname;
      if (
        pathname === "/sync/live/named-sessions" ||
        pathname === "/sync/live/named-sessions/resolve"
      ) {
        return namedBrowser ? await namedBrowser(request) : errorResponse(notFound());
      }
      if (pathname === NAMED_COLLECTIONS_PATH) {
        return namedCollections ? await namedCollections(request) : errorResponse(notFound());
      }
      if (pathname === NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH) {
        return namedCollectionAttachments
          ? await namedCollectionAttachments.upload(request)
          : errorResponse(notFound());
      }
      if (pathname === NAMED_COLLECTION_ATTACHMENT_READ_PATH) {
        return namedCollectionAttachments
          ? await namedCollectionAttachments.read(request)
          : errorResponse(notFound());
      }
      if (pathname === NAMED_APPS_PATH) {
        return namedApps ? await namedApps(request) : errorResponse(notFound());
      }
      if (pathname === NAMED_CANVASES_PATH) {
        return namedCanvases ? await namedCanvases(request) : errorResponse(notFound());
      }
      if (pathname === "/sync/live/named-documents") {
        return namedDocuments ? await namedDocuments(request) : errorResponse(notFound());
      }
      if (pathname.startsWith("/sync/named-chat/")) {
        return namedChat ? await namedChat(request) : errorResponse(notFound());
      }
      if (
        pathname === `/sync${PUSH_DEVICES_PATH}` ||
        pathname === `/sync${PUSH_DEVICE_PREFERENCES_PATH}`
      ) {
        return pushDevices ? await pushDevices(request) : errorResponse(notFound());
      }
      if (pathname.startsWith("/sync/push/")) return errorResponse(notFound());
      if (request.method === "POST") {
        let parsed: ReturnType<typeof parseRoute> | undefined;
        try {
          parsed = parseRoute(request);
        } catch {
          // Unknown/invalid routes still flow through dispatchRoute for standard error handling.
        }
        if (parsed?.route === "epoch") {
          epochArrivalDrainGen.set(
            request,
            liveEditors(storage).workspaceDrainGeneration(parsed.workspaceId),
          );
        }
      }
      return await dispatchRoute(request);
    } catch (error) {
      return errorResponse(error);
    }
  };
  const handle: SyncRelayHandler = async (request) => {
    const result = await dispatch(request);
    const answer = await normalizeLinkRefusal(result, new URL(request.url).pathname);
    const vouched = new Response(answer.body, answer);
    vouched.headers.set(FORMAT_TWO_NOTES_HEADER, "1");
    return vouched;
  };
  return Object.assign(handle, {
    linkAuthority,
    personalAgents,
    personalLimiter: linkReadRateLimiter,
    dispose() {
      accountFeedWaits.close();
      appEventWaits?.close();
      chatWakeWaits.close();
      noticeWaits.close();
      return personalAgents.dispose();
    },
    endPhoneAppLaunches: (scope: PhoneAppLaunchScope) => phoneApps.end(scope),
    deleteAccount(userId: string, workspaceIds: readonly string[], shareIds: readonly string[]) {
      // Held reads check the fenced account now.
      wakeAccountWaits(userId);
      ownerListeners.deleteAccount(userId);
      personalAgents.deleteAccount(userId);
      presence.deleteAccount(userId, workspaceIds);
      deletePresenceAccount(userId);
      namedBrowser?.deleteAccount(userId, workspaceIds);
      for (const shareId of shareIds) terminateLinkStreamsForShare(shareId);
    },
    resolveNamedBrowserSession: (request: Request, discriminator: string) =>
      namedBrowser?.resolve(request, discriminator) ?? Promise.resolve(null),
    namedBrowserSessions: namedBrowser?.sessions,
    /**
     * A GET of the owner's share listings, answered in process as the
     * routes answer the owner, so the server's automations find a
     * workspace's editors the way the owner's computers do. Only
     * `/sync/shares` and `/sync/:workspaceId/shares/links` are served.
     */
    readOwnerShares,
    executeOutboundWebhook: (input: {
      readonly workspaceId: string;
      readonly ownerUserId: string;
      readonly request: OutboundWebhookDispatchRequest;
      readonly signal?: AbortSignal;
    }) => executeRelayOutboundWebhook(outboundWebhookDeps, input),
  });
}

const SESSION_COOKIE = /(?:^|;)\s*(?:__Secure-)?better-auth\.session_token\s*=([^;]*)/gu;

/**
 * The one credential a request presents, which keys its share of bodies in
 * flight. A request that presents an `Authorization` header and a session
 * cookie, or two session cookies, could vary the one its handler ignores, so
 * it shares the client address's share with every request that presents none.
 * Anyone with a link can mint capabilities, so all of them share one share.
 */
export function requestBodyCaller(headers: Headers): string {
  const authorization = headers.get("authorization");
  if (authorization?.startsWith("LinkCapability ")) return "link";
  const cookies = [...(headers.get("cookie") ?? "").matchAll(SESSION_COOKIE)];
  if (authorization !== null && cookies.length === 0) {
    const bearer = /^bearer (.*)$/iu.exec(authorization)?.[1]?.trim();
    // The relay's own credentials, such as a service host's, are whole values.
    if (!bearer || bearer.startsWith("dohc-")) return `authorization ${authorization}`;
    return `session ${sessionToken(bearer)}`;
  }
  if (authorization === null && cookies.length === 1) {
    // Read as better-auth reads a cookie value: trimmed and unquoted.
    const value = cookies[0]![1]!.trim();
    return `session ${sessionToken(value.startsWith('"') ? value.slice(1, -1) : value)}`;
  }
  return `address ${headers.get("x-dohc-relay-client-ip") ?? ""}`;
}

// A session token is also accepted signed, as `token.signature`, and encoded.
function sessionToken(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {}
  return decoded.split(".", 1)[0]!;
}
