// The daemon client surface the desktop app, CLI, and tools import. Test
// fakes and fixture helpers live under `@dohc/workspace-engine-client/testing`.
export type { Event, JsonValue, Request, Response, Retryability } from "./protocol";

export type { SharedFileUpdate, SharedFileUpdateState } from "./ydoc/ydocWireContract";
export {
  DaemonRefusalError,
  WorkspaceDaemonRequester,
  engineStoreRefusalDetailOf,
  engineStoreRefusalOf,
  isConflictStaleTargetRefusal,
  isInvalidInputRefusal,
  isInvalidSearchPatternRefusal,
  isEngineStoreBusyRefusal,
  isFileLockedRefusal,
  isVolumeSharesNewFilesRefusal,
  isDocumentTooDenseRefusal,
  isIdempotencyKeyReuseRefusal,
  isNoteFormatOneLiveRefusal,
  isNoteFormatOneWaitingRefusal,
  isOwnerOutboxFrozenRefusal,
  isRestoreFencedRefusal,
  isYdocUpdateAdmissionRefusal,
  isTransientEngineRefusal,
  isYdocAuthorCapacityRefusal,
  isWorkspaceUpdatingRefusal,
  isYdocArtifactAssetsInvalidRefusal,
  isYdocObjectChangedRefusal,
  isYdocRemoteUpdatesPendingRefusal,
  isYdocUnsettledCloseRefusal,
  isYdocSeedFidelityRefusal,
  YdocUpdateNotRecordedError,
  DAEMON_ERROR_CODES,
  parseWireError,
  type CompletedDaemonBlob,
  type DaemonErrorCode,
  type EngineStoreRefusal,
} from "./live/daemonLiveAdapter";

export {
  YDOC_OPEN_DEADLINE_MS,
  YdocAdapterError,
  YdocOwnerDraftPendingError,
  buildRichdocSeed,
  YdocOpenTimedOutError,
  type EngineTransport,
  type SeedClients,
  type YdocDeliveredHead,
} from "./ydoc/ydocLiveAdapter";
export { YDOC_PENDING_MAX_BYTES, YDOC_PENDING_MAX_RECORDS } from "./ydoc/ydocPendingLimits";
export {
  YdocPendingEdits,
  detachedYdocEdit,
  type YdocEditOutcome,
  type YdocPendingEdit,
} from "./ydoc/ydocPendingEdits";
export {
  YdocReleasedWithSettleFailureError,
  openEngineYdocProviderSession,
  type EngineYdocProviderSession,
  type SettleTiming,
  type EngineYdocProviderSessionOptions,
} from "./ydoc/ydocProviderSession";
export {
  YDOC_METHOD,
  type ArtifactAssetDescriptor,
  type ChangeAttributionWire,
  type JsonObject,
  type PutSceneAssetResult,
  type SceneAssetFile,
  type YdocContentKind,
} from "./ydoc/ydocWireContract";

export { ChatsLiveAdapter } from "./chats/chatsLiveAdapter";
export {
  CHATS_METHOD,
  decodeChatsResult,
  type ChatChannel,
  type ChatChannelSummary,
  type ChatDispatch,
  type ChatDispatchClaim,
  type ChatRecoveriesPage,
  type ChatRunMessagesPage,
  type ChatUnreadFileThread,
} from "./chats/chatsWireContract";

export {
  VersionedLiveAdapter,
  type EngineReplacement,
  type StoredContent,
} from "./versioned/versionedLiveAdapter";
export { VersionFilesError, type VersionFilesOutcome } from "./versioned/versionFilesError";
export {
  VERSIONED_METHOD,
  type AgentAuthor,
  type WriteAuthor,
  type MomentRecord,
  type HistoryCursor,
  type HistoryDayPage,
  type HistoryMomentMetadata,
  type SecretMomentRecord,
  type VersionedComparisonRecord,
  type VersionedTextListEntry,
  type VersionedTextReadValue,
} from "./versioned/versionedWireContract";

export {
  KEY_ENVELOPE_METHOD,
  decodeKeyEnvelopeResult,
  type KeyEnvelopeDownloadResult,
  type KeyEnvelopeUploadResult,
} from "./relay/keyEnvelopeWireContract";
export { readOrdinaryPublicationState } from "./relay/ordinaryPublicationState";
export {
  MAX_PUBLICATION_STAGE_KEYS,
  decodeOrdinaryPublicationState,
  type OrdinaryPublicationState,
} from "./relay/ordinarySyncWireContract";

export {
  AUTOMATION_CLAIMED_EVENT,
  MAX_GRANULAR_CHAT_QUERY_CHARS,
  WORKSPACE_METHOD,
  decodeAutomationGroupHandover,
  decodeCollectionValue,
  decodeWorkspaceResult,
  encodeCollectionValue,
  type AutomationChangeKind,
  type AutomationClaim,
  type AutomationClaimSummary,
  type AutomationGroupHandover,
  type AutomationGroupRelayRecord,
  type AutomationPressActor,
  type AutomationReleaseGroupsResult,
  type AutomationWatchGroupsParams,
  type CaptureMoveFileResult,
  type CaptureRecoveryImportParams,
  type CaptureRecoveryImportResult,
  type CollectionPendingAdoptionCursor,
  type CollectionPendingAdoptionsPage,
  type ConflictFileState,
  type ConflictRecord,
  type GranularChatMessageSearchResponse,
  type GranularChatMessageSearchResult,
  type HeldChange,
  type KeptCopy,
  type KeptCopySaveResult,
  type RetainedCopiesDeleteResult,
  type RetainedCopiesListResult,
  type RetainedCopiesSummary,
  type RetainedCopy,
  type SearchQueryPageParams,
  type SearchResult,
  type SharedChangeAuthor,
  type WatcherStatusResult,
} from "./workspace/workspaceWireContract";

export {
  OwnerYDocOutbox,
  OwnerYDocOutboxReadChangedError,
  parseLiveObjectBinding,
  type LiveObjectBinding,
  type OwnerYDocOutboxEntry,
  type OwnerYDocOutboxRecovery,
} from "./ydoc/ownerYDocOutbox";

export type {
  HeldNoteChangeInput,
  HeldNoteChangeResult,
  OutsideChangeTakeResult,
} from "./workspace/workspaceWireContract";
