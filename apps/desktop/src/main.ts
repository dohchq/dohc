import { documentWords } from "@dohc/interface-words/documents";
import { activityAffectsFiles, ISLAND_APP_ROOT } from "./ipc/bridgeConstants";
import { createChatLinksReader } from "./workspaces/chatLinks";
import { workspaceRootForOperation, workspaceRootsMatch } from "./workspaces/workspaceRootsMatch";
import { createActorPresentationRequest } from "./workspaces/actorPresentation";
import { agentColorsForPresentation } from "./settings/userSettingsStore";
import { createChatFileMentionsReader } from "./workspaces/chatFileMentions";
import { createWorkspaceLinksReader } from "./workspaces/workspaceLinks";
import { createWorkspaceGraphConnections } from "./workspaces/workspaceGraphConnections";
import { createWorkspaceRetrievalReader } from "./workspaces/workspaceRetrieval";
import { agentRunHistoryOperations } from "./ipc/agentRunHistoryOperations";
import { captureOperations } from "./ipc/captureOperations";
import { drawingOperations } from "./ipc/drawingOperations";
import { readDrawing } from "./workspaces/drawingEdit";
import { linksOperations } from "./ipc/linksOperations";
import { retrievalOperations } from "./ipc/retrievalOperations";
import { heldChangeOperations } from "./ipc/heldChangeOperations";
import { privateCopyReviewOperations } from "./ipc/privateCopyReviewOperations";
import { actionRequestOperations } from "./ipc/actionRequestOperations";
import { createWorkspaceHeldChanges } from "./workspaces/workspaceHeldChanges";
import {
  shareHandoffOperations,
  shareMountOperations,
  shareProposalOperations,
  sharedChannelOperations,
  relayShareOperations,
} from "./ipc/shareOperations";
import {
  createOperationHistory,
  undoWorkspaceHistoryOperation,
} from "./workspaces/workspaceHistoryOperations";
import { saveReceivedText } from "./cli/saveReceivedText";
import { readReceivedCanvas } from "./cli/receivedCanvas";
import { createReceivedFileReferenceScopes } from "./workspaces/workspaceFileReferenceScopes";
import { mountRootFor } from "./workspaces/shareMounts";
import {
  createHistoryCollectionRemote,
  serverHistorySources,
} from "./workspaces/historyCollectionRemote";
import { forgetWorkspacePresentation } from "./workspaces/actorPresentation";
import {
  createEngineFileResolver,
  resolveEngineFileTargets,
  workspaceFileRef,
} from "./workspaces/resolveEngineFiles";
import { createTypingQuitRecovery } from "./workspaces/typingQuitRecovery";
import {
  typingRecoveryFailure,
  hasUnresolvedTypingCheckpoints,
  flushTypingCheckpoints,
  importTypingCheckpoints,
  type TypingRecoveryFailure,
} from "./workspaces/outageTypingRecovery";
import { actOnTypingCopy, type TypingCopyResult } from "./workspaces/typingRecoveryActions";
import {
  appViewOperations,
  browserViewOperations,
  appPreviewOperations,
  visualPreviewOperations,
  liveDraftRecoveryOperations,
  setAsideDraftOperations,
  workLinkOperations,
  type WorkspaceActivatedMessage,
} from "./ipc/bridgeContract";
import { statusStopsWorkspace, stoppedWorkspaceCall } from "./ipc/stoppedWorkspaceCalls";
import { createWorkLinkActivations, createWorkLinks } from "./workspaces/workLinks";
import { makeAfterCapture, makeFolderReference } from "./workspaces/folderReference";
import { createLargeFiles } from "./workspaces/largeFiles";
import { createDescribeWorkReferencesHandler } from "./ipc/workLinksIpc";
import { parseWorkLinkUrl } from "@dohc/workspace-contracts/work-links";
import { workspaceHistoryPersonIsNamed } from "./ipc/recordHistoryIpc";
import { JOINED_BY_ANOTHER_ACCOUNT, MEMBERSHIP_ENDED } from "./ipc/joinedAccountWords";
import { otherAccountOpen, SharedDocumentWaitingError } from "./ipc/sharedDocumentOpenState";
import { net, clipboard } from "electron";
import { writeWorkspaceFilesAs } from "./workspaces/workspaceFileWrites";
import { createDesktopAutomationControls } from "./workspaces/desktopAutomationControls";
import { defaultWorkspaceRoot, parseDohcSiteConfig } from "@dohc/workspace-core";
import {
  ownerShareLabels,
  refreshOwnerShareLabels,
  createOwnerShareLabelRefresh,
} from "./workspaces/ownerShareLabels";
import { listCanvasLayouts, readCanvasLayout } from "./workspaces/roomLayout";
import { describeAutomationDataset } from "./workspaces/automationDatasetDescription";
import {
  addressDatasets,
  datasetPathOf,
  invalidateDatasetAddresses,
  isDatasetDescriptor,
  unclaimedDatasetFolders,
  uniqueDatasetPaths,
} from "./workspaces/datasetAddress";
import { createChatDispatchNotices } from "./agents/chatDispatchNotices";
import {
  finishRebuildDrafts,
  hasWorkspaceLiveDrafts,
  listKeptTyping,
  listLiveDraftRecovery,
  removeKeptTyping,
  removeLiveDraftCopies,
  preserveLiveDraft,
  workspaceDraftStore,
} from "./workspaces/liveDraftRecovery";
import { createKeptTypingRemoval } from "./workspaces/keptTypingRemoval";
import { setAsideDraftFiles } from "./workspaces/setAsideDraftFiles";
import { isRoomOrAutomationRun, tokenMatches } from "./cli/socketAdmission";
import {
  createPhysicalWorkspaceRemoval,
  createWorkspaceForget,
} from "./workspaces/physicalWorkspaceRemoval";
import { createNamedDesktopLiveCapture } from "./workspaces/namedDesktopLive";
import {
  createDesktopWorkspaceCallbacks,
  type DesktopWorkspaceCallbacksDependencies,
} from "./workspaces/desktopWorkspaceCallbacks";
import { createWorkspaceFileProtocol } from "./security/workspaceFileProtocol";
import {
  CollectionMoveUnfinishedError,
  AppInspectionError,
  CollectionServerUnreachableError,
  ipcWireError,
  T3_CODE_CANNOT_ALLOW_HERE,
  readError,
  USE_THIS_COMPUTER,
  withErrorWords,
  WORKSPACE_NOT_SYNCED,
} from "./ipc/errorWords";
import { parseShareLinkPublication } from "./workspaces/datasetBoundApps";
import { assertRootNotPrivacyDenied, withPrivacyDenial } from "./workspaces/privacyDenial";
import { onNetworkShare } from "./workspaces/networkShare";
import {
  confirmCloudSyncFolder,
  createCloudSyncConfirmationTracker,
  detectCloudSyncFolder,
  matchesRegisteredWorkspaceRoot,
} from "./workspaces/cloudSyncFolder";
import {
  createUpdateActions,
  createUpdateInstall,
  registerUpdatesIpcHandlers,
} from "./ipc/updatesIpc";
import { registerSystemMotionIpc } from "./ipc/systemMotionIpc";
import { registerWorkspaceCopyIpc } from "./ipc/workspaceCopyIpc";
import { registerWorkspaceFolderNameIpc } from "./ipc/workspaceFolderNameIpc";
import { JournalError } from "@dohc/app-backend-runtime/journal";
import { createIslandUpdate, workshopIslandUpdateRefusal } from "./workspaces/workshopIslandUpdate";
import { registerSystemPrivacySettingsIpc } from "./ipc/systemPrivacySettingsIpc";
import { createWindowIpc } from "./ipc/windowIpc";
import { createAgentRunsIpc } from "./ipc/agentRunsIpc";
import { createPrivateAsks } from "./agents/privateAsk";
import { privateAskEvidence } from "./agents/privateAskEvidence";
import { privateAskOperations } from "./ipc/bridgeContract";
import { registerCollectionAutomationsIpc } from "./ipc/collectionAutomationsIpc";
import { registerStopAndRestoreIpc, watchReleaseOutsideFile } from "./ipc/stopAndRestoreIpc";
import { createServerRuns } from "./automations/serverRuns";
import { readServerDataset } from "./automations/serverDataset";
import {
  collectionPlace,
  createBackgroundDatasetRouter,
  createAttachmentCollectionsSendUp,
  createCollectionsSendUp,
  collectionOnAnotherServer,
  sendCollectionsUp,
  finishedTransfer,
  movedTransfer,
} from "./workspaces/collectionMove";
import {
  createPressWindows,
  refreshSharedButtonInspections,
  registerAutomationButtonsIpc,
} from "./ipc/automationButtonsIpc";
import { RECORD_ID_FRONTMATTER_KEY } from "@dohc/workspace-contracts/collection";
import { parseCollectionRecordFields } from "@dohc/workspace-contracts/collection-values";
import type { ChatThread, MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import type { AppResponseUndoSelection } from "./workspaces/ownerAppResponseModeration";
import { RECORD_NOT_FOUND } from "@dohc/automation-executor/collection-automation-run";
import { windowsProbeOwner } from "./agents/agentProbeProcess";
import { detectAgentTools, toolVersion } from "./agents/agentToolDetection";
import {
  registerOwnerAppPublicationIpc,
  createOwnerAppPublicationHandler,
} from "./ipc/ownerAppPublicationIpc";
import { atSyncedHead, createPhoneAppSender } from "./workspaces/phoneAppSender";
import {
  createLocalOwnerAppPublicationHandler,
  candidateDigest,
  collectionNotSetUp,
  standaloneApp,
  localOwnerCliCaller,
} from "./ipc/localOwnerAppPublication";
import {
  createDiagnosticScrubber,
  createDryRunAppHost,
  resolveDryRunData,
  verifyLocalAppFrontend,
} from "./workspaces/appFrontendVerifier";
import { closeAppPreview, openAppPreview, previewOwner } from "./window/appPreviewWindow";
import { createVisualPreviewHandlers } from "./ipc/visualPreviewIpc";
import { denyVisualPermissions, visualPreviewHost } from "./security/visualPreviewHost";
import { previewStagedApp } from "./workspaces/localStagedApps";
import { receivedCanvasApp } from "./workspaces/receivedCanvasApp";
import { runAppFrontendBrowserVerification } from "./window/appFrontendVerifyBrowser";
import {
  adoptLocalDatasetStore,
  createLocalDatasetHost,
  localDatasetStoreExists,
  localDatasetStoreId,
  readLocalAppApproval,
  readLocalAppApprovals,
  reconcileExistingLocalCollectionApps,
  type LocalDatasetHost,
} from "./workspaces/localDatasetHost";
import { finalizeWorkSummary } from "./workspaces/workSummary";
import { localCollectionAuthor } from "./workspaces/localCollectionApps";
import {
  admitCollectionsStore,
  collectionsHolderRequired,
  canOpenWithoutStore,
  CollectionsRefusalError,
  keepCollectionsHere,
  keepQuestionWords,
  type CollectionsHolderCheck,
  type KeepQuestion,
} from "./workspaces/collectionsHolder";
import { localCollectionEngine } from "./workspaces/localCollectionEngine";
import { createInstalledDatasetCompiler } from "./workspaces/installedDatasetCompiler";
import {
  createDatasetAuthorityRouter,
  createRemoteDatasetData,
  onServer,
  reachingServer,
  resolveRemoteDatasetArtifacts,
  type OwnerDatasetData,
  type RemoteDatasetData,
} from "./workspaces/remoteDataset";
import { createNamedDatasetData } from "./workspaces/namedDataset";
import {
  createNamedDatasetCacheRegistry,
  savedPagesAuthority,
} from "./workspaces/namedDatasetCache";
import { namedDatasetFetch } from "./workspaces/namedDatasetTransport";
import { writeDatasetRecoveryExport } from "./workspaces/datasetRecoveryExport";
import { openRemoteDatasetRecoveryExport } from "./workspaces/remoteDatasetRecoveryExport";
import { accountSwitchWarning } from "./workspaces/accountSwitchWarning";
import {
  createOwnerDatasetCopyRegistry,
  NoCollectionCopyError,
  datasetCopyOwnerKey,
} from "./workspaces/ownerDatasetCopyRegistry";
import {
  createUnpersistedOfflineWritesTracker,
  letGoOf,
  listChangeArrived,
} from "./workspaces/offlineCollectionWrites";
import {
  collectionsServer,
  createServerHomeData,
  signedOutServer,
  type SavedCollectionsList,
} from "./workspaces/collectionsHome";
import {
  createServerCollectionsTransport,
  type ServerCollectionsTransport,
  type ServerOwnerDatasetCopy,
} from "./workspaces/serverDatasetApps";
import { localStateOpened, LocalStateUnavailableError } from "./workspaces/workspaceLocalState";
import { createRemoteDatasetReplicaSource } from "./workspaces/remoteDatasetReplica";
import { createDatasetHandler, type HeldDatasetCall } from "./ipc/datasetIpc";
import type { AppOperationRefusal } from "@dohc/app-backend-runtime";
import { numberMarks } from "@dohc/workspace-contracts/typed-number";
import type { MoveWidgets } from "@dohc/workspace-contracts/canvas";
import { moveReceivedWidgets } from "./workspaces/moveReceivedWidgets";
import { datasetOperations } from "./ipc/datasetOperations";
import { type DatasetPlace, runDesktopDataset } from "@dohc/cli/dataset";
import { createHash } from "node:crypto";
import {
  createDatasetSources,
  type SourceCreationProgress,
} from "./workspaces/datasetSourceCreation";
import { flushDatasetSourceCapture } from "./workspaces/datasetSourceCapture";
import { createLocalAppLaunchHost, type LocalAppLaunchHost } from "./workspaces/localAppLaunch";
import {
  createPersonalAppPublication,
  createPersonalApps,
  personalAppEdits,
  personalAppFolder,
  writePersonalTypes,
} from "./workspaces/personalApps";
import { createSharedAppVerifier } from "./workspaces/sharedAppVerifier";
import { appFileInside, LIVE_RELOAD_UNAVAILABLE, registerAppViews } from "./window/appViews";
import { registerBrowserViews } from "./window/browserViews";
import { createBrowserAutomation } from "./window/browserAutomation";
import { collectBlockedDohcOrigins } from "./security/dohcOrigins";
import { appNetworkTestSeam } from "./security/appNetworkGuard";
import { prepareLocalAppPublication } from "./workspaces/ownerAppPublication";
import type { LocalAppPrepared } from "./workspaces/localAppStore";
import { askAgentFromApp } from "./workspaces/appAskAgent";
import { createDesktopAppRuntimeLauncher } from "./workspaces/localAppBackendRuntime";
import {
  registerOwnerAppResponsesIpc,
  createOwnerAppResponsesHandler,
} from "./ipc/ownerAppResponsesIpc";
import {
  createInstalledAppCompiler,
  thisComputerAppCompilerRefusal,
} from "./workspaces/installedAppCompiler";
import { createPresenceIpc } from "./ipc/presenceIpc";
import { readWorkspaceEnginePolicy } from "./workspaces/workspaceEnginePolicyFile";
import { createWorkspaceEngineIpc } from "./ipc/workspaceEngineIpc";
import { collectionAutomationAuthor } from "./ipc/engineHistoryIpc";
import { createSettingsIpc } from "./ipc/settingsIpc";
import { ownerOnlyThreadsReader, sentEverything } from "./workspaces/ownerOnlyThreads";
import { createChatScopeCapability } from "./ipc/chatScope";
import { registerChatsIpcHandlers } from "./ipc/chatsIpc";
import { protectedCopyHandlers, workspaceVersionHandlers } from "./ipc/workspaceVersionsIpc";
import {
  agentRunUndoOperations,
  liveNoteOperations,
  protectedCopyOperations,
} from "./ipc/writeOperations";
import { createInboxIpcHandlers } from "./ipc/inboxIpc";
import { inboxReadOperations, inboxWriteOperations } from "./ipc/inboxOperations";
import {
  IncomingWebhookCreatedResult,
  type IncomingWebhookCreateInput,
  type IncomingWebhookUpdateInput,
  type IncomingWebhooksState,
} from "@dohc/workspace-contracts/incoming-webhooks";
import { prepareMoveWorkspacePathAs } from "./workspaces/workspaceFileMoves";
import { listInboxItems, type WorkspaceInboxHost } from "./workspaces/workspaceInbox";
import { createShareProposalsIpc } from "./ipc/shareProposalsIpc";
import { createShareDirectWriteDelivery } from "./ipc/shareDirectWriteDelivery";
import { registerSharedViewsIpcHandlers } from "./ipc/sharedViewsIpc";
import {
  classifyShareViewRebuildError,
  closeCopyIgnoring,
  closeLivePages,
  createShareViewRebuilds,
  holdShareViewCopy,
  logUnlessClosedCopy,
  parseShareViewRebuildAnswer,
  shareViewRebuildStop,
} from "./workspaces/shareViewRebuild";
import {
  createWorkspaceSyncStop,
  reopenWithoutSync,
  withWorkspaceSyncTransition,
  type SyncPauseReopen,
} from "./workspaces/stopWorkspaceSync";
import { registerCloudIpcHandlers } from "./ipc/cloudIpc";
import { createIntakePublication, drainLocalIntakesBeforeSync } from "./ipc/intakePublication";
import { createSharedChannelsIpc } from "./ipc/sharedChannelsIpc";
import { createShareHandoffIpcHandlers, sendShareHandoffStatus } from "./ipc/shareHandoffIpc";
import { createDesktopSharedChannelSync } from "./workspaces/desktopSharedChannelSync";
import { canvasFileMoveOperations } from "./ipc/canvasFileMoveOperations";
import { createCanvasFileMoves } from "./workspaces/canvasFileMoves";
import { createShareChangeGate } from "./workspaces/shareChangeGate";
import { createEditorDraftAsks } from "./window/editorDraftAsks";
import { atOneVersion, createWorkspaceFilesIpc } from "./ipc/workspaceFilesIpc";
import {
  removeEarlierMarkedCopies,
  removeMarkedCopies,
  systemMarkedCopies,
} from "./workspaces/markedCopies";
import { settingsOperations } from "./ipc/settingsOperations";
import { workspaceFileOperations } from "./ipc/workspaceFileOperations";
import { registerWorkspaceHeadingsIpcHandlers } from "./ipc/workspaceFilesIpc";
import { createExplorerMenuIpc } from "./ipc/explorerMenuIpc";
import { explorerMenuOperations } from "./ipc/explorerMenuOperations";
import {
  createWorkspaceRootApproval,
  registerWorkspaceRegistryIpcHandlers,
  registerOpenWorkspaceIpcHandler,
} from "./ipc/workspaceRegistryIpc";
import { createAppLifecycle } from "./appLifecycle";
import { captureOpenPathFailureTarget } from "./window/openPathFailureTarget";
import { createOpenPathFailures } from "./window/openPathFailures";
import { createWorkspaceFileOpens } from "./window/workspaceFileOpens";
import { confirmOpenPathWorkspace, createOpenPathOpener } from "./workspaces/openPathTarget";
import { folderIdentitySync, folderNamesSync } from "./workspaces/workspaceRootIdentity";
import { runInWorkspaceAuthorityLane } from "./workspaces/workspaceAuthorityLane";
import { randomUUID } from "node:crypto";
import {
  accessCliQueries,
  createAccessAcquisition,
  createAccessOwner,
  ownerAccessRoster,
  refreshAccessObservations,
} from "./access/accessOwner";
import {
  accessChatKind,
  locateAccessVersionPath,
  resolveAccessFileObject,
  resolveAccessObject,
} from "./access/accessObjectResolution";
import { createShareCopyHandler, createShareCopyReader } from "./ipc/shareCopyHandler";
import { shareCopyOperations } from "./ipc/shareCopyOperations";
import { createShareLinkAgentActions } from "./ipc/shareLinkAgentActions";
import { createCanvasShareActions } from "./ipc/canvasShareActions";
import { createMessageDeleteAction } from "./ipc/messageDeleteAction";
import { removeDirectCache } from "./workspaces/directCacheCleanup";
import { createEndedCopies, type ShareStanding } from "./workspaces/endedCopy";
import { WorkspaceCopyStoppedError } from "./workspaces/copyWorkspaceFiles";
import { createPrivateCopies } from "./workspaces/privateCopies";
import { createPrivateCopyReviews } from "./workspaces/privateCopyReviews";
import { createActionApprovals } from "./workspaces/actionApprovals";
import { isInsideOrUnknown } from "./security/pathContainment";
import { readSharedViewProjectionDebt } from "./workspaces/sharedView";
import {
  findUnsentFiles,
  type StoredCopyFile,
  type UnsentFiles,
} from "./workspaces/endedCopyFiles";
import { sharedViewHistory } from "./workspaces/sharedViewHistory";
import { messageDeleteOperations } from "./ipc/messageDeleteOperations";
import { accessOperations } from "./ipc/accessOperations";
import { assertResolvedWorkspacePath } from "./workspaces/workspaceRealPath";
import {
  VersionedLiveAdapter,
  decodeAutomationGroupHandover,
  type AutomationGroupRelayRecord,
  type EngineStoreRefusal,
} from "@dohc/workspace-engine-client";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  systemPreferences,
  session,
  shell,
  Tray,
  utilityProcess,
  webContents,
  type IpcMainInvokeEvent,
  type IpcMainEvent,
  type WebContents,
} from "electron";
import {
  watch,
  existsSync,
  lstatSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { webhookListingOf, webhooksAShareWouldPause } from "./ipc/incomingWebhookShareReach";
import { homedir, hostname, release as osRelease, type as osType } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  McpConfigResult,
  type AgentThreadLinesEvent,
  DesktopUserSettingsResult,
  SyncStatusResult,
  RebuildEngineStoreResult,
  WorkspaceSummary,
  UpdateStateEvent,
  ShareHandoffStatus,
  crashReportOperations,
  collectionCopiesLeftOperations,
  oldWindowOperations,
  reportingOperations,
  usageRecordOperations,
  noticeOperations,
  scheduleHostOperations,
  chatDispatchNoticeOperations,
  phoneAppOperations,
  chatDispatchPauseOperations,
  agentThreadOperations,
  agentsListeningOperations,
  agentSecretOperations,
  personalAgentsOperations,
  type ScheduleHostResult,
  type NoticeRef,
  type NoticeRow,
  workspaceSearchOperations,
  workspaceVersionOperations,
  connectServerOperations,
  windowEvents,
} from "./ipc/bridgeContract";
import { CHANNELS } from "./ipc/channels";
import { createSitesIpcHandlers } from "./ipc/sitesIpc";
import { createShareMountIpcHandlers } from "./ipc/shareMountIpc";
import { createEngineYDocSessionIpc } from "./workspaces/engineYDocSessionIpc";
import {
  createBackgroundLiveStart,
  syncedNotePaths,
  writtenOnlyBy,
} from "./workspaces/backgroundLiveStart";
import { createShowOnPhone } from "./workspaces/showOnPhone";
import { createAccountDevices } from "./workspaces/accountDevices";
import { readCloudAccountUsage } from "./workspaces/cloudAccountUsage";
import { listCloudSyncedHomes, pendingJoinFor } from "./workspaces/cloudSyncedHomes";
import { createIdleLiveHostingRelease } from "./workspaces/idleLiveHosting";
import { holdsRoom } from "./workspaces/ownerLivePause";
import { createDocumentProjectionWorker } from "./workspaces/documentProjection";
import { createLocalChangeAuthor } from "@dohc/workspace-core";
import { CreateCollectionRecordPayload } from "./ipc/bridgeContract";
import {
  collectionRecordWrites,
  type CollectionRecordEditContext,
} from "@dohc/automation-executor/collection-record-edits";
import {
  createRecordByHand,
  desktopRecordEditContext,
  type DesktopRecordEditHost,
  type LocalPersonAuthor,
} from "./workspaces/desktopRecordEdits";
import { deleteWorkspacePathByHand } from "./workspaces/workspaceFileMoves";
import { createWorkspaceFileMutationOwner } from "./workspaces/workspaceFileMutationOwner";
import { workspaceSearchHandlers } from "./ipc/workspaceSearchIpc";
import { scheduleHostHandlers } from "./ipc/scheduleHostIpc";
import { workspaceSecretsHandlers } from "./ipc/workspaceSecretsIpc";
import { workspaceSecretsOperations } from "./ipc/workspaceSecretsOperations";
import { incomingWebhooksHandlers } from "./ipc/incomingWebhooksIpc";
import { incomingWebhooksOperations } from "./ipc/incomingWebhooksOperations";
import {
  createLocalWorkspaceSecretStore,
  type LocalWorkspaceSecretStore,
  WorkspaceSecretStorageUnavailableError,
  WorkspaceSecretVaultCorruptError,
} from "./workspaces/localWorkspaceSecretStore";
import { copyLocalWorkspaceSecrets } from "./workspaces/copyLocalWorkspaceSecrets";
import {
  createLocalHttpApprovalStore,
  type LocalHttpApprovalStore,
} from "./workspaces/localHttpApprovalStore";
import { createLocalAppExternal, type LocalAppExternal } from "./workspaces/localAppExternal";
import { createLocalOutboundWebhookExecutor } from "./workspaces/localOutboundWebhookExecutor";
import { sendWebhookThroughRelay } from "./workspaces/relayWebhookSend";
import {
  createRelayShareResponses,
  type RelayShareCredentials,
} from "./workspaces/relayShareResponses";
import {
  createRelayShareJson,
  relayShareErrorCopy,
  type RelayShareJsonOptions,
  type RelayShareRetainedDependentSetResult,
  type RelayShareRetainedNotFoundResult,
  type RelayShareRetainedUnavailableResult,
} from "./workspaces/relayShareJson";
import { movedCollectionRemote } from "./workspaces/movedCollectionRemote";
import {
  readIncomingWebhooks,
  parseIncomingWebhooksList,
  relayErrorMessage,
} from "./workspaces/incomingWebhooksRelay";
import { loopbackDeclaredHttpsTransport } from "@dohc/service-http";
import type { HttpStepApprovalWriteInput } from "@dohc/workspace-contracts/http-step-approvals";
import type { CollectionHttpApprovalGate } from "@dohc/automation-executor/collection-automations";
import type { AutomationHttpWebhookExecutor } from "@dohc/automation-executor/collection-automation-run";
import {
  MAX_WORKSPACE_SECRETS,
  projectWorkspaceSecretMetadata,
  WorkspaceSecretSummary,
  type CopyLocalWorkspaceSecretsInput,
  type CopyLocalWorkspaceSecretsResult,
  type WorkspaceSecretsState,
  type WorkspaceSecretWriteInput,
} from "@dohc/workspace-contracts/workspace-secrets";
import { registerOperations, type OperationBoundary } from "./ipc/operationTable";
import { windowEventEmitter } from "./ipc/windowEventTable";
// Refuses a repeated channel or operation name before any window opens.
import { assertRegistrationComplete } from "./ipc/operationTables";
import { createUsageStore, USAGE_SNAPSHOT_NAME } from "./usage/usageStore";
import { createRendererUsage } from "./usage/rendererUsage";
import { DESKTOP_USAGE_COVERAGE } from "./usage/cliUsage";
import { usageRecordHandlers } from "./usage/usageRecord";

import { createPresencePollRegistry } from "./collab/presencePollRegistry";

import { createDesktopRendererWorkspaceRetirement } from "./mainRendererWorkspaceRetirement";
import { RendererWorkspaceSessionOwner } from "./window/rendererWorkspaceSessionOwner";
import { currentWindowSession, windowShowsWorkspace } from "./window/workspaceWindowReuse";
import { createOldWindows } from "./window/oldWindows";
import { createExactRendererWorkspaceReferenceOwner } from "./window/exactRendererWorkspaceReference";
import {
  createRendererWorkspaceOperationRunner,
  type ExactRendererWorkspaceOperation,
} from "./window/rendererWorkspaceOperation";
import { desktopMarks } from "./performance/desktopMarks";
import { launchMarks, logLaunchMarksOnce } from "./performance/launchMarks";
import {
  publicUpdateState,
  resolveUpdateChannel,
  startAutoUpdates,
  type AutoUpdateController,
  type PublicUpdateState,
} from "./updates/electronUpdater";
import {
  alphaBuildPreloadArguments,
  initialUpdateState,
  isAlphaBuild,
} from "./updates/updateMachine";
import { createUpdateAfterFailure } from "./updates/updateAfterFailure";
import {
  confirmDownloadDialog,
  confirmRestartDialog,
  showDownloadingDialog,
} from "./updates/failureDialogs";
import { finishLaunch } from "./launch/launchMarker";
import { startupFailureBox } from "./launch/startupFailureBox";
import { createExitRounds, createQuitGuard, type ExitKind } from "./quitGuard";
import { createVersionRounds } from "./versionRounds";
import { decideNavigation } from "./security/electronSecurity";
import { windowsAppUserModelId } from "./systemThemeIcon";
import { createDesktopTray } from "./window/desktopTray";
import { linuxTrayShown } from "./window/linuxTrayShown";
import { createDesktopWindows } from "./window/desktopWindows";
import { showMessageBox } from "./window/messageBox";
import { renderHtmlToPdf } from "./window/documentPdfExport";
import {
  createMainWindow,
  navigationPolicy,
  rememberChromeTheme,
  titleBarOverlayOptions,
  watchGpuReport,
} from "./window/createMainWindow";
import {
  assertNotStateFolder,
  overlapsStateFolder,
  canonicalWorkspaceRoot,
  createWorkspaceFolder,
  createWorkspaceFolderWithFreshness,
  joinFolderIdentity,
  movableWorkspaceFolder,
  type CreatedWorkspace,
} from "./workspaces/createWorkspaceFolder";
import { createFolder } from "./workspaces/workspaceFiles";
import {
  completePendingEngineStoreMove,
  EngineStoreRecoveryFailedError,
  moveEngineStoreAside,
  withEngineStoreRecoveredUnderEngineStoreLock,
} from "./workspaces/engineStoreRebuild";
import {
  completeWorkspaceJoinBootstrap,
  effectiveHome,
  findWorkspace,
  listWorkspaces,
  markWorkspaceOpened,
  registerWorkspace,
  removeWorkspace as removeRegisteredWorkspace,
  setWorkspaceRemote,
  pauseWorkspaceRemote,
  acknowledgeWorkspaceShareSkips,
  updateWorkspaceShareMounts,
  markWorkspaceShareRosterPulled,
  setWorkspaceShareRoster,
  setWorkspaceAutomationHost,
  setWorkspaceShareView,
  updateWorkspaceSharedChannels,
  reconcileWorkspaceRecipientShares,
  stateDir,
} from "./workspaces/WorkspaceRegistry";
import {
  recipientShareNeedsRecheck,
  readReceivedShareListing,
  reconcileRecipientSharesAfterLookup,
} from "./workspaces/recipientShareReconciliation";
import {
  createReceivedShareAcquisition,
  createReceivedShareStore,
  listReceivedInventory,
} from "./workspaces/receivedShareStore";
import {
  workspaceSyncPauseStatus,
  type WorkspaceSyncPause,
} from "@dohc/workspace-contracts/workspace-sync";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { syncPauseFor } from "./workspaces/syncPauseFor";
import { createShareRosters, createHistoryLabels, roomWiring } from "./automations/shareRoster";
import {
  listRosterGrants,
  lookupHistoryAccounts,
  rosterResponse,
} from "@dohc/automation-executor/roster-listing";
import {
  canAutoUpdateApp,
  isSoloPersonalLiveReloadAllowed,
  syncedLiveReloadRoster,
} from "./workspaces/liveReloadPolicy";
import { captureLiveBuild } from "./workspaces/liveBuildCapture";
import { checkKeptRules, type AppWaits } from "./workspaces/appApproval";
import {
  CollectionAutomations,
  type CollectionAutomationsOptions,
  type AutomationSwitchedOff,
  type CollectionAutomationRetry,
  type PressWaitReason,
} from "@dohc/automation-executor/collection-automations";
import { AutomationScheduler } from "@dohc/automation-executor/automation-scheduler";
import {
  parseReachHandover,
  type ReachRelayRecord,
} from "@dohc/automation-executor/reach-verdicts";
import {
  computerLabel,
  computersOfAnswer,
  createAutomationHosts,
  hostOfAnswer,
  createWorkspaceHosts,
  refusalOfAnswer,
  relayUnreachable,
} from "./automations/automationHost";
import { createScheduleRecords } from "./automations/scheduleRecords";
import { skippedRunsNotice } from "@dohc/automation-executor/skipped-runs-notice";
import { groupMessagesNotice } from "@dohc/automation-executor/group-messages-notice";
import { createRunNowIntents, type RunNowIntent } from "./automations/runNowIntents";
import {
  joinedThroughServer,
  provedNeverShared,
  readSyncHistory,
  recordSynced,
  runSchedulesOn,
  scheduleComputer,
  workspaceMadeBy,
  type Computer,
} from "./workspaces/syncHistory";
import {
  closeActivity,
  holdBackground,
  leaveForeground,
  releaseBackground,
} from "./workspaces/activityRelease";
import { automationPressRelay, relayPressTransport } from "./automations/relayedPresses";
import {
  AutomationRunWait,
  SHARED_BUTTON_UNCHECKED,
} from "@dohc/automation-executor/button-presser";
import {
  createRelayedPressHost,
  relayedPressFailureNotice,
  type RelayedPressHost,
} from "@dohc/automation-executor/relayed-presses";
import {
  retryAutomationRun,
  retryFromFailureNotice,
  sendFailureNotices,
  switchedOffNotice,
  switcherNameFor,
  whoChangedLast,
  whoSwitchedOff,
} from "./automations/automationNotices";
import { automationFailedNoticeId } from "@dohc/automation-executor/automation-failed-notice";
import { createAutomationFormulaEvaluator } from "@dohc/automation-executor/automation-evaluator-host";
import { createAutomationRunStore } from "@dohc/automation-executor/automation-run-store";
import { localAutomationStoreFolder } from "./automations/localAutomationStore";
import {
  findChatMessage,
  hasChatMessage,
  readChatDirectory,
} from "@dohc/automation-executor/automation-chat";
import { wakeAgent, wokenAgent, type WokenAgent } from "./automations/automationAgentWake";
import {
  createAutomationWakeConsumer,
  createAutomationWakeIntents,
} from "./automations/automationWakeIntents";
import { currentChatWakeAgent } from "./chatWakes/chatWakeAgent";
import { createAgentRunReports } from "./chatWakes/agentRunReports";
import { createChatWakeClient } from "./chatWakes/chatWakeClient";
import {
  chatWakeThreadVisibility,
  type ChatWakeAgent,
  type ChatWakeThreadVisibility,
  type ChatWakeWorkspace,
} from "./chatWakes/chatWakeConsumer";
import { createChatWakeIntents } from "./chatWakes/chatWakeIntents";
import { createChatWakeNotices } from "./chatWakes/chatWakeNotices";
import { createChatRunnerLedger } from "./chatWakes/chatRunnerLedger";
import { createChatRunnerRoster } from "./chatWakes/chatRunnerRoster";
import {
  CHAT_RUNNER_COMPUTER_LABEL_MAX_CHARS,
  isChatWakeLine,
} from "@dohc/workspace-contracts/chat-wakes";
import {
  chatWakeBackoffMs,
  createChatWakeLifetime,
  sleepUnlessAborted,
  type ChatWakeSession,
} from "./chatWakes/chatWakeLifetime";
import type { AutomationChatMessage } from "@dohc/automation-executor/automation-chat";
import { createAutomationEvaluator } from "@dohc/app-backend-runtime/automation";
import {
  createWorkspaceAuthorityOwner,
  type WorkspaceAuthorityBinding,
  type WorkspaceAuthorityLease,
  type PhysicalWorkspace,
  type WorkspaceAuthorityOperation,
  type WorkspaceAuthorityReservation,
} from "./workspaces/workspaceAuthorityOwner";
import {
  type RegistryEntry,
  type ShareMountRecord,
  type ShareViewIdentity,
} from "./workspaces/registryStore";
import {
  SHARE_VIEW_REOPEN_MESSAGE,
  shareViewIdentityIsIntact,
  shareViewIsPresent,
} from "./workspaces/shareViewMarker";
import {
  joinedByAccount,
  receivedShareSignIn,
  shareViewTakesPosts,
  writableLocalHome,
  shareViewWriteLevel,
  shareViewWriterOf,
  shareViewWriteScopeOf,
  workspaceCreateOffers,
  workspaceWriteRefusal,
} from "./workspaces/shareWriteGate";
import { storedShareViewReach } from "./workspaces/shareViewReach";
import {
  workspaceSummariesFrom,
  workspaceSummaryFor,
} from "./workspaces/workspaceSummaryProjection";
import {
  RELAY_FETCH_TIMEOUT_MS,
  joinedSharedChannelForWireId,
  isCollectionFilePath,
  relayFetchWithTimeout,
} from "./workspaces/sharedChannels";
import { collectionStopped } from "./workspaces/setupRetry";
import {
  accountReadReplicationOwner,
  resolveChatRelayIdentity,
  resolveWorkspaceRelayAuthorId,
  workspaceRemoteMatchesCredentials,
  type ChatRelayIdentityTarget,
} from "./workspaces/chatRelayIdentity";
import { createChatWrites } from "./workspaces/chatWrites";
import { localPersonOwnsWorkspace } from "./workspaces/localPersonOwns";
import { createNoticeStore, type NoticeSession, type NoticeStore } from "./notices/noticeStore";
import { createSharedAppWaits } from "./notices/sharedAppWaits";
import { createWorkspaceRefusalNotices } from "./notices/workspaceRefusalNotices";
import { noticeReachFor } from "./notices/noticeReach";
import { agentNotices } from "./notices/agentNotices";
import { agentCommentNotice } from "./notices/agentCommentNotice";
import { z } from "zod";
import {
  createCloudCredentialStore,
  systemKeyCipherFor,
  type TokenCipher,
} from "./workspaces/cloudCredentialStore";
import { createCloudSessionEnd } from "./workspaces/cloudSessionEnd";
import { createCanvasThreads } from "./agentThreads/canvasThreads";
import { createThreadWaits } from "./agentThreads/threadWaits";
import { createAgentThreads, forwardProblemWords } from "./agentThreads/agentThreads";
import { cliForThread } from "./agentThreads/forwardedText";
import { createForwardLedger } from "./agentThreads/forwardLedger";
import { readT3CodeAddress, T3CodeError } from "./agentThreads/t3Code";
import { createAgentThreadChanges } from "./agentThreads/threadChanges";
import { createT3CodeCodeMaker } from "./agentThreads/t3CodeCli";
import { createT3CodeConnection, type T3CodeConnection } from "./agentThreads/t3CodeConnection";
import { createT3CodeSignInStore } from "./agentThreads/t3CodeSignInStore";
import { readOrCreateLocalInstallationId } from "./workspaces/localInstallationIdentity";
import { createLocalAuthorship } from "./workspaces/localAuthorship";
import {
  createCloudLogin,
  runCloudLogoutTransition,
  settleStartupAccountCaches,
  type CloudLogin,
} from "./workspaces/cloudLogin";
import { createServerAccountDeletion } from "./workspaces/serverAccountDeletion";
import { registerServerAccountIpc } from "./ipc/serverAccountIpc";
import { registerEndedCopyIpc } from "./ipc/endedCopyIpc";
import {
  canonicalCloudOrigin,
  insecureLoopbackServersForTests,
  signedInServerName,
} from "./workspaces/cloudConfiguration";
import { createJoinedWorkspaceRunner } from "./workspaces/createJoinedWorkspace";
import {
  createOwnerLiveDocumentActions,
  createRelaySharesIpcHandlers,
  stopNamedOwnerLiveDocument,
  type OwnerLiveDocumentActionDependencies,
} from "./ipc/relaySharesIpc";
import { pushRecordedFirst } from "./ipc/ownerRelayShareHandler";
import { requireCredentials } from "./workspaces/credentialScopedOperation";
import { createExactMountOperationRunner } from "./workspaces/exactMountOperation";
import { CredentialSessionCache } from "./workspaces/credentialSessionCache";
import { WindowAccount } from "./workspaces/windowAccount";
import { createRelaySyncEngine } from "./workspaces/relaySyncEngine";
import { signalChatWrite, subscribeChatWrites } from "./workspaces/chatWriteSignals";
import { signalCollectionChange } from "./workspaces/collectionChangeSignals";
import {
  createLinkedRoomReader,
  pullLinkedRoom,
  resolveLinkedRoom,
  type LinkedRoom,
} from "./workspaces/linkedRoom";
import { createLinkedRoomSync, type LinkedRoomRelay } from "./workspaces/linkedRoomPosts";
import { createMoveAcceptedEditsGuard } from "./workspaces/moveAcceptedEditsGuard";
import { createRelayLogWait } from "./workspaces/relayLogWait";
import {
  awaitCredentialGeneration,
  chatShareSessionKey,
  handleRelayUnauthorized,
  RelaySessionError,
} from "./mainChatIpcHandlers";
import { buildShareCode, relayUrlsMatch } from "./workspaces/syncCode";
import {
  assertRealMountRoot,
  mountStoreWorkspaceIdFor,
  shareViewFilesMountProjection,
  updateShareMountRecords,
  usableShareMountRecord,
} from "./workspaces/shareMounts";
import { createShareMountCommands } from "./workspaces/shareMountCommands";
import { createShareSkipRecorder } from "./workspaces/shareSkipRecorder";
import {
  AUTOMATION_SERVER_INSTALL_ID,
  RelayUnauthorizedError,
  SharedFileReadOnlyError,
  ShareUnavailableError,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import { type ShareAccess, visibleSharePath } from "@dohc/security-contract/share-selector";
import {
  fetchShareViewInfo,
  fetchShareViewAccess,
  fetchShareViewReach,
  probeShareViewLog,
  fetchShareAutomationSwitchable,
} from "./workspaces/shareViewInfo";
import { installWorkspaceDataKey } from "./workspaces/workspaceDataKey";
import {
  enrollWorkspaceKeyEnvelope,
  readProtectedFilesNeed,
} from "./workspaces/workspaceKeyEnvelopeEnrollment";
import { bootstrapJoinedWorkspace } from "./workspaces/workspaceJoinEnrollment";
import {
  readWorkspaceDataKeyForEnrollment,
  readWorkspaceSecretState,
} from "./workspaces/workspaceSecretEnrollmentState";
import {
  closeActivityFirst,
  closeWorkspaceActivityAndRelay,
  settleYDocsAfterFileObservation,
  createWorkspaceActivity,
  WorkspaceActivityState,
} from "./workspaces/workspaceActivity";
import type { WorkspaceEngineCapture } from "./workspaces/workspaceEngineCapture";
import { probeEngineStoreRefusal } from "./workspaces/workspaceEngineCapture";
import { createDesktopEngine } from "./workspaces/desktopEngine";
import { createOwnerLiveDelivery } from "./workspaces/ownerLiveDelivery";
import { createEngineOwnerOutbox } from "./workspaces/ownerLiveEngine";
import { createUnwrittenReleases } from "./workspaces/ownerLiveReleases";
import { readOwnerDraftState } from "./workspaces/ownerDraftRead";
import {
  createOwnerPendingShare,
  listOwnerPendingSharePaths,
} from "./workspaces/ownerPendingShare";
import { createNotSentWhileOpen, sharedByListing } from "./workspaces/notSentWhileOpen";
import { onWorkspaceCaptureSettled } from "./workspaces/captureActivityBridge";
import { resumeWorkspaceLinkRewrites } from "./workspaces/workspaceLinkRewrites";
import {
  createWorkspaceShareMoves,
  withinShareMove,
  type RecordShareMove,
} from "./workspaces/workspaceShareMoves";
import { createServerOwnerConnection } from "./workspaces/serverOwnerConnection";
import { createReceivedShareEngineAccess } from "./workspaces/receivedShareEngineAccess";
import { standaloneShareCollectionSource } from "./workspaces/receivedShareCollections";
import { shareRecordStatuses } from "./workspaces/shareRecordStatus";
import { createReceivedShareRecord } from "./workspaces/receivedShareRecordCreation";
import {
  engineGrantedSelector,
  membershipWaitsToSend,
  recordedShareSelector,
} from "./workspaces/shareViewRecords";
import { WorkspaceDaemonRequester } from "@dohc/workspace-engine-client";
import { createCaptureLiveStores } from "./workspaces/workspaceEngineCaptureLiveStore";
import type { ActiveAgentRun } from "./agents/activeAgentRun";
import { startWorkspaceFileObservation } from "./workspaces/workspaceFileObservation";
import { createWorkspaceFilesWorker } from "./workspaces/workspaceFilesWorker";
import {
  createRustEngineDaemon,
  EngineClient,
  defaultEngineBinaryPath,
} from "@dohc/workspace-engine-client/daemon";
import {
  broadcastWorkspaceActivity,
  coalesceWorkspaceActivity,
  workspaceActivityPayload,
  type WorkspaceActivityScope,
} from "./ipc/workspaceActivityBroadcast";
import { WorkspaceFileListingCache } from "./workspaces/workspaceFileListingCache";
import {
  assertServerKeepsWorkspace,
  fetchRelayKeyEnvelope,
  probeRelayWorkspace,
} from "./workspaces/relayWorkspaceProbe";
import {
  relayOpenConfiguration,
  type EngineRelayWorkspaceClient,
} from "./workspaces/engineRelayClient";
import type { JsonValue } from "@dohc/workspace-engine-client";
import type { ListedReach } from "@dohc/security-contract/listed-reach";
// The proposal routes that do not go through the engine: reviewing,
// settling, listing and withdrawing read and write only relay state.
import {
  listMyShareProposals,
  listShareProposals,
  readShareProposal,
  readShareProposalOp,
  sendShareProposal,
  settleShareProposal,
  withdrawShareProposal,
} from "./workspaces/shareProposalRelay";
import {
  type AttachedEngineWorkspace,
  type EngineWorkspace,
  type EngineWorkspaceRunOptions,
  type EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import {
  createDesktopLinkedChatStore,
  type DesktopLinkedChatStore,
} from "./workspaces/liveLinkedChatStore";
import {
  captureForWorkspace,
  captureRefusal,
  type EngineFeature,
} from "./workspaces/engineCaptureGate";
import {
  AgentIntegrationState,
  createAgentIntegration,
  type StartedAgentRun,
} from "./agents/AgentIntegration";
import {
  createChatDispatchService,
  type ChatDispatchPresenceInput,
  type ChatDispatchWorkspace,
} from "./agents/chatDispatchService";
import { createCanvasBuildCheck, ownRoomMessage, type RoomWorkspace } from "./workspaces/room";
import { createOwedRunNotices } from "./agents/owedRunNotices";
import { agentMemoryId, createAgentMemory } from "./agents/agentMemory";
import { createRecentAgentWork } from "./agents/recentAgentWork";
import { createRunModels } from "./agents/runModels";
import { agentToolDriver } from "./agents/agentToolDriver";
import { launchProfile, profileTool } from "./agents/agentToolCatalog";
import {
  isAppImageBoot,
  isTemporaryMacAppPath,
  resolveDohcMcpLaunch,
} from "./agents/dohcMcpCommand";
import { resolveDohcCliBinDirectory } from "./agents/chatRunnerProcess";
import { refreshLinuxStableCliBin } from "./agents/linuxStableCliBin";
import { CHAT_AGENT_PRESENCE_TOPIC } from "./collab/agentPresence";
import {
  createLiveAgentDispatchStore,
  type LiveAgentDispatchStoreHandle,
} from "./agents/liveAgentDispatchStore";
import { createOwnedSiteCatalog } from "./workspaces/ownedSiteCatalog";
import { listSiteRoots } from "./workspaces/sitePackage";
import { resolveShutdownDeadlineExitCode, WILL_QUIT_BUDGET_MS } from "./shutdownBudgets";

import {
  prepareWorkspaceFileRead,
  readWorkspaceText,
  resolveWorkspaceDocument,
  resolveWorkspaceFile,
  withExclusiveWorkspaceOperation,
  withStaleSensitiveWorkspaceOperation,
  writeWorkspaceText,
} from "./workspaces/workspaceAssets";
import {
  createShareViewFiles,
  ShareViewFilesState,
  signedInAccountFrom,
  type ShareViewFiles,
  type ShareViewFilesTarget,
} from "./workspaces/shareViewFiles";
import {
  resolveRegisteredShareViewFilesTarget,
  storedShareMounts,
} from "./workspaces/shareViewFilesTarget";
import { createOwnedProjectionRepairer } from "./workspaces/ownedProjectionRepair";
import { createOwnedWorkspaceFileReader } from "./workspaces/ownedWorkspaceFileReader";
import {
  createDesktopWorkspaceReads,
  type DesktopWorkspaceReadsDependencies,
} from "./workspaces/desktopWorkspaceReads";
import {
  workspaceDatabaseWorker,
  createWorkspaceDatabaseAccess,
} from "./workspaces/workspaceDatabase";
import { registerDesktopDatabaseIpcHandlers } from "./ipc/desktopDatabaseIpc";

import {
  createDesktopChatBookmarks,
  type DesktopChatBookmarkProjectionState,
} from "./workspaces/desktopChatBookmarks";
import { readCachedUserSettingsFile } from "./settings/userSettingsStore";
import { runLogKeepDays } from "./agents/runLogRetention";
import {
  agentIdsToWake,
  agentYouRun,
  forwardingAgents,
  automationAgent,
  listAgents,
  type Agent,
  type ThemeMode,
} from "./settings/userSettings";
import { createAgentWaits } from "./agents/agentWaits";
import { createAgentSecrets } from "./settings/agentSecrets";
import { createPersonalAgentRoster } from "./agents/personalAgentRoster";
import { createSearchRegistry } from "./workspaces/workspaceSearch";
import { WorkspaceSearchOwner } from "./workspaces/workspaceSearchOwner";
import { createWorkspaceSearchDaemonQuery } from "./workspaces/workspaceSearchDaemon";
import { rgPath } from "@vscode/ripgrep";
import { createDesktopCliServer, workspaceRequesters } from "./cli/desktopCliServer";
import { createAgentRunUndoActions } from "./ipc/agentRunUndoActions";
import { type DeclaredReadHandlers, windowReads } from "./ipc/declaredReads";
import { createWorkspaceVersionActions } from "./ipc/workspaceVersionActions";
import { startCliServer, type AgentSecretHashes, type CliRunMessageLink } from "./cli/cliServer";
import { makeProcessDiagnosticsNonFatal } from "./process/stdioResilience";
import {
  adoptLoginShellPath,
  hasControllingTerminal,
  needsLoginShellPath,
} from "./process/loginShellPath";
import {
  guardedMoveToApplications,
  installedAppVersion,
  offerMoveToApplications,
} from "./moveToApplications";
import { installCrashCapture } from "./crashReports/crashCapture";
import {
  createCodeFrames,
  createCodeLocations,
  crashReportRoot,
  type CrashEvent,
} from "./crashReports/crashReport";
import { confirmCrashReportSend } from "./crashReports/crashReportConsent";
import { createForgottenShareViews } from "./workspaces/forgottenShareViews";
import { createCrashReportPreview } from "./crashReports/crashReportPreview";
import { createCrashReportStore, crashReportEndpoint } from "./crashReports/crashReportStore";
import { REPORTING_BUILD, resolveReporting } from "./telemetry/reportingConfig";
import {
  classifyServerKind,
  countBucket,
  crashSignalFromEvent,
  createTelemetry,
  createWorkspaceOpenTriggers,
  privacyInEffect,
  updateEventFromTransition,
  usageEventFor,
  type WorkspaceKind,
  type WorkspaceOpenTrigger,
} from "./telemetry/telemetry";
import { diagnosticsText, saveDiagnostics } from "./telemetry/diagnostics";
import {
  createShareHandoffIntentSlot,
  focusShareHandoffWindow,
  registerShareHandoffProtocol,
} from "./shareHandoffIngress";
import { createShareHandoffRedemptionCoordinator } from "./shareHandoffRedemption";

// A launcher that exited leaves main's stdout/stderr a pipe with no reader, and
// a pipe write throws synchronously. Diagnostics must never be able to crash the
// app they are diagnosing. This runs before main does any work; module-eval-time
// logging in the imports above is still unguarded, which is why this stays a
// top-level statement rather than moving inside app.whenReady.
makeProcessDiagnosticsNonFatal();

// Finder and the Dock start a packaged dohc with launchd's PATH, where the
// dohc CLI's node, npm-installed agents, and Homebrew tools are missing. A
// Linux desktop's launcher starts it with the session's PATH, which misses
// what only the shell adds, such as nvm and its npm-installed agents. The
// login shell's PATH is read once, in parallel with startup, once this
// instance holds the single-instance lock, unless a Linux terminal started
// dohc (needsLoginShellPath). Agent runs and agent detection wait for it, at
// most for its timeout.
let loginShellPathRead: Promise<void> = Promise.resolve();

let usageStore: ReturnType<typeof createUsageStore> | undefined;
let usageLoad: ReturnType<typeof setImmediate> | undefined;
// A closing window's webContents is destroyed before the window is, and any
// call on it then throws, so send only while both are open.
function sendIfOpen(window: BrowserWindow, channel: string, ...args: unknown[]): void {
  if (!window.isDestroyed() && !window.webContents.isDestroyed())
    window.webContents.send(channel, ...args);
}

// The windowEvents rows, sent to the open windows each row's audience names.
const windowEmit = windowEventEmitter(windowEvents, {
  all: () => BrowserWindow.getAllWindows(),
  workspaceIdOf: (contents) => rendererWorkspaceSessions.current(contents)?.workspaceId,
});

// Each window reports it to Notices, with Try again to read the file again.
function usageRecordStopped(): void {
  windowEmit.usageRecordStopped();
}
function recordDesktopUsageSuccess(invocation: {
  capabilityId: string;
  door: "renderer" | "automation";
}): void {
  usageStore?.recordSuccess(invocation);
  telemetry.track({
    name: "feature_used",
    capability_id: invocation.capabilityId,
    door: invocation.door,
  });
  if (invocation.door === "renderer") telemetry.markActive();
}
const rendererUsage = createRendererUsage<IpcMainInvokeEvent>((invocation) =>
  recordDesktopUsageSuccess(invocation),
);

const crashFacts = () => ({
  atMs: Date.now(),
  version: app.getVersion(),
  channel: resolveUpdateChannel(app.getVersion()),
  packaged: app.isPackaged,
  system: `${osType()} ${osRelease()}`,
  arch: process.arch,
  electron: process.versions.electron ?? "unknown",
  uptimeSeconds: Math.round(process.uptime()),
});
const codeRoots = [
  crashReportRoot({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
  }),
];

// Crashes are recorded on this computer before anything else can crash. A
// detailed report leaves only when the person confirms in main's own
// dialog, and only to the report server this build names.
const crashReports = createCrashReportStore({
  path: join(stateDir(), "crash-report.json"),
  endpoint: crashReportEndpoint(process.env.DOHC_CRASH_REPORT_URL, app.isPackaged),
  facts: crashFacts,
  codeFrame: createCodeFrames(codeRoots, process.platform),
  onChanged: () => windowEmit.crashReportChanged(),
});
// Share views the person forgot here, so their folders open as those shares
// again. Main's own record, in this computer's dohc profile.
const forgottenShareViews = createForgottenShareViews({
  file: join(stateDir(), "forgotten-share-views.json"),
});
// The secrets agents you run prove themselves with (settings/agentSecrets.ts).
const agentSecrets = createAgentSecrets(join(stateDir(), "agent-secrets.json"));
// The hashes an agent you run in settings proves itself against.
async function agentSecretHashes(agentId: string): Promise<AgentSecretHashes> {
  const agent = agentYouRun((await readCachedUserSettingsFile(stateDir())).settings, agentId);
  return agent
    ? { hashes: await agentSecrets.hashes(agent), thread: !!agent.thread }
    : { hashes: [] };
}

// A preview left by a dohc that ended while its dialog was open goes now.
const crashReportPreview = createCrashReportPreview({
  path: join(stateDir(), "crash-report-to-send.txt"),
  openPath: (path) => shell.openPath(path),
});
void crashReportPreview.remove();
// Usage and short error reports. Only a packaged build that names a PostHog
// project sends them, and only as the switches in Privacy allow.
const telemetry = createTelemetry({
  reporting: resolveReporting({
    build: REPORTING_BUILD,
    packaged: app.isPackaged,
    env: process.env,
    argv: process.argv,
  }),
  statePath: join(stateDir(), "reporting.json"),
  facts: () => ({
    atMs: Date.now(),
    version: app.getVersion(),
    channel: resolveUpdateChannel(app.getVersion()),
    os: osType(),
    osVersion: osRelease(),
    arch: process.arch,
    electron: process.versions.electron ?? "unknown",
  }),
  serverKind: () =>
    classifyServerKind(
      credentialSessionCache.snapshot().credentials?.serverUrl ??
        listWorkspaces().find((workspace) => workspace.remote)?.remote?.serverUrl,
    ),
  locate: createCodeLocations(codeRoots, process.platform),
  readCode: (path) => readFile(join(codeRoots[0]!, path), "utf8"),
});
const readPrivacy = () =>
  readCachedUserSettingsFile(stateDir()).then(privacyInEffect, () => ({
    usageReports: false,
    errorReports: false,
  }));
if (telemetry.available.usage || telemetry.available.errors) {
  void readPrivacy().then((privacy) => telemetry.setPrivacy(privacy));
}
let launchAnalyticsRecorded = false;
let previousUpdateState: PublicUpdateState | null = null;
const workspaceOpenTriggers = createWorkspaceOpenTriggers<WebContents>();

function noteWorkspaceActivationTrigger(
  window: BrowserWindow,
  workspaceId: string,
  trigger: WorkspaceOpenTrigger,
): void {
  if (rendererWorkspaceSessions.current(window.webContents)?.workspaceId === workspaceId) return;
  workspaceOpenTriggers.noteActivation(window.webContents, workspaceId, trigger);
}

function workspaceKindOf(workspace: RegistryEntry | null | undefined): WorkspaceKind | undefined {
  if (!workspace) return undefined;
  if (workspace.shareView !== undefined) return "received_share";
  if (workspace.remote !== undefined) return "synced";
  return "local";
}

function recordLaunchAnalytics(): void {
  if (launchAnalyticsRecorded) return;
  launchAnalyticsRecorded = true;
  const workspaces = listWorkspaces();
  const syncedCount = workspaces.filter(
    (workspace) => workspace.remote !== undefined || workspace.shareView !== undefined,
  ).length;
  telemetry.track({
    name: "app_launched",
    workspace_count_bucket: countBucket(workspaces.length),
    synced_workspace_count_bucket: countBucket(syncedCount),
    has_agents_configured: cachedAgents.length > 0,
  });
  telemetry.observePreviousCrash(crashReports.read().report);
}

function recordCrash(event: CrashEvent): void {
  crashReports.record(event);
  telemetry.reportError({ kind: "crash", event });
  const signal = crashSignalFromEvent(event);
  if (signal) telemetry.track(signal);
}
installCrashCapture<WebContents>({
  process,
  app,
  isWindowPage: (contents: WebContents) =>
    BrowserWindow.fromWebContents(contents)?.webContents === contents,
  record: recordCrash,
});

const shareHandoffIntentSlot = createShareHandoffIntentSlot();
registerShareHandoffProtocol(app, process);

// Custom scheme that serves a workspace file's bytes to the renderer:
//   dohc-file://<workspaceId>/<relative/path>
// Used as <img>/<audio> src so large binaries skip IPC. Must be declared
// before app `ready`.
const DOHC_FILE_SCHEME = "dohc-file";
const { workerDatabaseReader, editWorkspaceDatabaseInWorker } =
  createWorkspaceDatabaseAccess(workspaceDatabaseWorker);
const {
  readOwnedWorkspaceText,
  readOwnedWorkspaceTextFor,
  readOwnedWorkspaceAsset,
  readOwnedWorkspaceAssetFor,
  listOwnedWorkspaceFilesFor,
  lookupOwnedWorkspaceFilesFor,
  ownedWorkspaceReadsFor,
} = createDesktopWorkspaceReads({
  listDiskFiles: (rootPath, scope) => workspaceFilesWorker.list(rootPath, scope),
  listCachedFiles: (workspace, load) =>
    canUseCachedFileListing(workspace.workspaceId, workspace.attachmentId)
      ? workspaceFileListings.list({
          workspaceId: workspace.workspaceId,
          attachmentId: workspace.attachmentId,
          allowCached: true,
          load,
        })
      : load(),
  withPhysicalWorkspaceOperation,
  isRecordValue,
  get desktopEngine(): DesktopWorkspaceReadsDependencies["desktopEngine"] {
    return desktopEngine;
  },
  get shareViewFiles(): DesktopWorkspaceReadsDependencies["shareViewFiles"] {
    return shareViewFiles;
  },
  get ensureOwnedProjectionTargetCurrent(): DesktopWorkspaceReadsDependencies["ensureOwnedProjectionTargetCurrent"] {
    return ensureOwnedProjectionTargetCurrent;
  },
});
protocol.registerSchemesAsPrivileged([
  {
    scheme: DOHC_FILE_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

function requireWorkspace(workspaceId: string) {
  const workspace = findWorkspace(workspaceId);
  if (!workspace) throw new Error("This workspace is not open. Open it again.");
  return workspace;
}

// Read-only shared views: a shared view is a read-only local workspace.
// `sharedViewOf` is the one authoritative predicate; every mutation surface
// (file writes, agent runs, and the MCP config)
// routes through it so a shared view can never be changed, only read. The
// renderer also hides its edit affordances; this main-process layer is the
// enforcement that cannot be skipped. Every caller that asks only "is this a
// share view?" reads the object's presence, never its level.
function sharedViewOf(workspaceId: string): ReturnType<typeof shareViewWriteScopeOf> {
  const entry = findWorkspace(workspaceId);
  return entry ? shareViewWriteScopeOf(entry.shareView, cachedCredentials) : null;
}

// The workspace write boundary, over the rule in `shareWriteGate.ts`. It
// refuses on the PRESENCE of a share view at every level, which is what the
// 27 handlers behind it need: they write the workspace FOLDER, and a share
// view's folder is a projection of its engine store. The file changes an edit
// grant admits are routed through ShareViewFiles instead of this disk gate.
function assertWritableWorkspace(workspace: { workspaceId: string }): void {
  const refusal = workspaceWriteRefusal(findWorkspace(workspace.workspaceId)?.shareView);
  if (refusal) throw new Error(refusal);
}

// Agents may read a shared view (the copyable MCP config serves a read-only
// profile), but a managed agent run writes into the workspace, so it is
// refused with honest copy.
function assertAgentRunnableWorkspace(workspaceId: string): void {
  if (sharedViewOf(workspaceId)) {
    throw new Error("Agents cannot run in a shared view because it is read-only.");
  }
}

let autoUpdateController: AutoUpdateController | null = null;
let autoUpdateStartup: Promise<AutoUpdateController | null> | null = null;

// app.getAppPath() is unreliable here: when Electron is launched with a
// direct script path (as the e2e harness does, and as a plain built binary
// is), it resolves to the launched script's own directory (dist/main) rather
// than the package root, with no upward package.json search — it silently
// pointed resource resolution at dist/main/resources. import.meta.dirname is
// the currently executing module's own directory (dist/main at runtime), so two
// levels up reaches apps/desktop deterministically regardless of how
// Electron was launched. Every dev-mode resolver walks from here, so this
// one call site is the only place that encodes that layout.
function desktopPackageRootInDev(): string {
  return join(import.meta.dirname, "..", "..");
}

function resourcesBasePath(): string {
  return app.isPackaged ? process.resourcesPath : join(desktopPackageRootInDev(), "resources");
}

// Automation runs finished, an Undo put records back, a claim failed, or a
// retry queued one: poke the windows on that workspace to read its run
// history and dataset records again. A poke, not the record, so nothing here can go stale or leak across
// workspaces.
function notifyAutomationRunsChanged(workspaceId: string): void {
  windowEmit.automationRunsChanged({ workspaceId });
}

// The windows that pressed a Button field hear how its run went, while they
// still show the workspace they pressed in.
const pressWindows = createPressWindows<WebContents>(
  (sender) => rendererWorkspaceSessions.current(sender)?.workspaceId ?? null,
);

// The person a press acts for: the signed-in account, read after the
// credential cache is warm, or this computer's own id when signed out.
async function pressingPerson(): Promise<string> {
  await warmCredentialCache();
  return localUserId();
}

// Whether this computer's person owns the workspace: a workspace that never
// synced is its computer's person's, and a synced one is its owner
// account's. A shared view is never this person's.
async function localPersonOwns(workspaceId: string): Promise<boolean> {
  await warmCredentialCache();
  return localPersonOwnsWorkspace(findWorkspace(workspaceId), cachedCredentials);
}

// A Collection automation step started or stopped waiting for a current
// editor: the windows on that workspace re-list the hold notices.
function notifyAutomationHoldsChanged(workspaceId: string): void {
  windowEmit.automationHoldsChanged({ workspaceId });
}

// The automations main read from a workspace changed, or a shared view's host
// answered a Button check: the windows on that workspace re-read the ⚡ field
// marks and their Buttons' states.
function notifyCollectionAutomationsChanged(workspaceId: string): void {
  windowEmit.collectionAutomationsChanged({ workspaceId });
}

// A change to a Collection's fields or rules applied: the windows on that
// workspace read that Collection again where they show it.
function notifyCollectionRulesChanged(workspaceId: string, datasetId: string): void {
  signalCollectionChange(workspaceId, datasetId);
  windowEmit.collectionRulesChanged({ workspaceId, datasetId });
  actionApprovals.rulesChanged(workspaceId, datasetId);
  phoneAppSender?.datasetsChanged(workspaceId);
}

// Records in a Collection on this computer changed: the windows on that workspace
// read them again where they show them, at most once each 150 ms per Collection.
const RECORDS_CHANGED_MS = 150;
const recordsChangedSoon = new Set<string>();
function notifyCollectionRecordsChanged(workspaceId: string, datasetId: string): void {
  const key = `${workspaceId} ${datasetId}`;
  if (recordsChangedSoon.has(key)) return;
  recordsChangedSoon.add(key);
  setTimeout(() => {
    recordsChangedSoon.delete(key);
    windowEmit.collectionRecordsChanged({ workspaceId, datasetId });
    signalCollectionChange(workspaceId, datasetId);
  }, RECORDS_CHANGED_MS);
}

// This computer's copy of a syncing workspace's Collection, or its saved
// Collections list without a Collection, changed from the server: the windows
// on that workspace read it again where they show it.
function notifyCollectionCopyChanged(
  workspaceId: string,
  datasetId?: string,
  revision?: number,
): void {
  windowEmit.collectionCopyChanged(
    datasetId === undefined ? { workspaceId } : { workspaceId, datasetId },
  );
  if (datasetId !== undefined) signalCollectionChange(workspaceId, datasetId);
  if (datasetId !== undefined && revision !== undefined) {
    activeDatasetHostsByWorkspace
      .get(workspaceId)
      ?.notifyExternalDatasetChanged(datasetId, revision);
  }
  phoneAppSender?.datasetsChanged(workspaceId);
}

// Whether another of the owner's computers is connected to this workspace's server.
const anotherComputerListens = (workspaceId: string): boolean =>
  withWorkspaceAttachment(
    { workspaceId },
    (lease) => workspaceActivity.syncSnapshot(lease.state.activity)?.anotherListens,
  ) === true;

const shareDirectWriteDelivery = createShareDirectWriteDelivery<WebContents>({
  targets: () => BrowserWindow.getAllWindows().map((window) => window.webContents),
  currentSession: (sender) =>
    currentWindowSession(rendererWorkspaceSessions.current(sender), workspaceAuthorities),
  isSharedView: (workspaceId) => shareViewIsPresent(findWorkspace(workspaceId)?.shareView),
});

// Main's queue of direct pushes and offered apps, once the IPC handlers are registered.
let shareDirectWrites: {
  proposeFiles: ReturnType<typeof createShareProposalsIpc>["proposeFiles"];
  shareViewEdited(workspaceId: string): void;
  pushNow(workspaceId: string): Promise<void>;
  recordCreated(workspaceId: string): void;
} | null = null;

const {
  withWorkspaceAttachment,
  withWorkspaceAttachmentAsync,
  notifyStatusChanged,
  createRelayOnChange,
  onWatcherBatch,
  onObservationResync,
} = createDesktopWorkspaceCallbacks<DesktopWorkspaceAuthorityState>({
  findWorkspace,
  requireWorkspaceAuthority,
  notifyRenderer,
  get workspaceAuthorities(): DesktopWorkspaceCallbacksDependencies<DesktopWorkspaceAuthorityState>["workspaceAuthorities"] {
    return workspaceAuthorities;
  },
  get chatDispatchService(): DesktopWorkspaceCallbacksDependencies<DesktopWorkspaceAuthorityState>["chatDispatchService"] {
    return chatDispatchService;
  },
  collectionAutomationsOf: (state) => state.collectionAutomations,
});

// The AppImage's stable MCP launcher. Its first copy of dohc's Node.js is about
// 120 MB, and writing it during startup held up the first workspace shell on a
// slow disk. The refresh starts once the launch settles, or sooner when a
// config request needs it. Agent runs use the launcher inside the AppImage.
let linuxStableCliBinRefresh: Promise<string | undefined> | undefined;
function linuxStableCliBinDir(): Promise<string | undefined> {
  if (!app.isPackaged || process.platform !== "linux" || !isAppImageBoot())
    return Promise.resolve(undefined);
  linuxStableCliBinRefresh ??= refreshLinuxStableCliBin({
    resourcesCliBinDir: resolveDohcCliBinDirectory({
      appRoot: desktopPackageRootInDev(),
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    }),
    targetDir: join(stateDir(), "cli-bin"),
    onError: (error) => console.error("[desktop] Stable Linux cli-bin refresh failed:", error),
  });
  return linuxStableCliBinRefresh;
}

// Lazy: safeStorage and userData are only safe to touch after app ready, and
// handlers register inside whenReady. The session token never crosses IPC.
let cachedCloudLogin: CloudLogin | null = null;
function cloudLogin(): CloudLogin {
  if (!cachedCloudLogin) {
    cachedCloudLogin = createCloudLogin({
      allowInsecureLoopbackForTests:
        !app.isPackaged && insecureLoopbackServersForTests(process.env),
      store: createCloudCredentialStore({
        dir: stateDir(),
        cipher: systemKeyCipher(),
      }),
    });
  }
  return cachedCloudLogin;
}

// Live file-watch → history pipeline. Pushes a renderer notification whenever
// a settled batch is recorded so the file tree, timeline, and sync status
// refresh without polling. A scoped push reaches only windows whose active
// workspace matches, so a window on
// workspace B never refetches its world for workspace A's activity. Only a
// genuinely cross-workspace event (logout, registry change, daemon
// relaunch) broadcasts scope-free.
const workspaceFilesWorker = createWorkspaceFilesWorker();
const workspaceFileListings = new WorkspaceFileListingCache();

function canUseCachedFileListing(workspaceId: string, attachmentId: symbol): boolean {
  return (
    withWorkspaceActivityState(workspaceId, (lease) => {
      const entry = lease.state.activity.entry;
      return (
        lease.binding.attachmentId === attachmentId &&
        entry !== null &&
        entry.fileObservationFailure === null &&
        entry.handle.isHealthy?.() === true
      );
    }) ?? false
  );
}

function resolveActivityScope(scope?: WorkspaceActivityScope): WorkspaceActivityScope | undefined {
  if (!scope) return undefined;
  for (const workspace of listWorkspaces()) {
    const mounts = storedShareMounts(workspace);
    const mount = mounts.find(
      (mount) =>
        usableShareMountRecord(mounts, mount) &&
        mountStoreWorkspaceIdFor(workspace.workspaceId, mount.shareId) === scope.workspaceId,
    );
    if (mount) {
      return {
        workspaceId: workspace.workspaceId,
        ...(scope.summaryChanged ? { summaryChanged: true } : {}),
        ...(scope.chatChanged ? { chatChanged: true } : {}),
        ...(scope.pathSetChanged !== undefined ? { pathSetChanged: scope.pathSetChanged } : {}),
        ...(scope.paths
          ? { paths: scope.paths.map((path) => `shared-with-me/${mount.label}/${path}`) }
          : {}),
      };
    }
  }
  return scope;
}

const notifyRendererCoalesced = coalesceWorkspaceActivity(sendRendererActivity);
function notifyRenderer(scope?: WorkspaceActivityScope): void {
  const resolved = resolveActivityScope(scope);
  const activityEvent = workspaceActivityPayload(resolved);
  workspaceFileListings.invalidate(activityEvent);
  if (activityAffectsFiles(activityEvent)) invalidateDatasetAddresses(activityEvent);
  notifyRendererCoalesced(resolved);
}

function sendRendererActivity(scope?: WorkspaceActivityScope): void {
  const canvasNamed = (scope?.paths ?? scope?.namedPaths)?.some((path) =>
    path.endsWith("/canvas.dohc.json"),
  );
  if (canvasNamed) cachedAgentThreads?.canvasLinksChanged();
  // Activity that names no paths, as after a large pull, may have brought a canvas back.
  if (canvasNamed || !scope || (!scope.paths && activityAffectsFiles(scope)))
    void cachedThreadWaits?.resume();
  broadcastWorkspaceActivity({
    windows: BrowserWindow.getAllWindows(),
    activeWorkspaceIdOf: (webContentsId) => {
      const sender = webContents.fromId(webContentsId);
      return sender ? rendererWorkspaceSessions.current(sender)?.workspaceId : undefined;
    },
    scope,
  });
  // A level or role change reaches the registry before this ping.
  refreshApplicationMenuOffers();
}

// A cloud session transition (login, logout, account switch, or a relay
// proving the session dead) re-scopes every renderer cache tied to the
// signed-in account. The generic activity ping deliberately reaches only
// cheap local refreshes, so account-scoped caches get their own signal. It
// carries the new session's key so a same-account token rotation invalidates
// nothing.
// The phase completes the two-moment contract: "changing" is transition
// start (views preserve same-session state and ask for nothing — the
// credential cache is mid-transition), "ready" is adoption end (views run
// their one revalidation against the settled session).
function notifyCloudSessionChanged(phase: "changing" | "ready"): void {
  notifyCloudSessionChangedWithKey(chatShareSessionKey(cachedCredentials), phase);
}
function notifyCloudSessionChangedWithKey(
  sessionKey: string | null,
  phase: "changing" | "ready",
): void {
  windowEmit.cloudSessionChanged({
    sessionKey,
    phase,
    settled: !ownerDatasetCopies.sessionChanging(),
    account: windowAccount.tell(),
  });
  // Another account can own other homes.
  if (phase === "ready") void cachedThreadWaits?.look();
}
// One session change, from its "changing" broadcast to its own "ready". Until
// that ready, no Collection opens signed out, so a page or agent never reads
// the last account's copy while another signs in. A ready from another session
// event lifts nothing. `sessionKey`: the incoming session's, which only a sign-in has.
function cloudSessionChange(sessionKey?: () => string | null): {
  notifySessionChanging(): void;
  notifyCloudSessionChanged(): void;
} {
  let end: (() => void) | undefined;
  return {
    notifySessionChanging: () => {
      end ??= ownerDatasetCopies.sessionChange();
      if (sessionKey) {
        windowAccount.signInStarted();
        notifyCloudSessionChangedWithKey(sessionKey(), "changing");
      } else notifyCloudSessionChanged("changing");
    },
    notifyCloudSessionChanged: () => {
      end?.();
      if (!ownerDatasetCopies.sessionChanging()) windowAccount.settled();
      notifyCloudSessionChanged("ready");
    },
  };
}

function workspaceSummaries(): WorkspaceSummary[] {
  return workspaceSummariesFrom(listWorkspaces());
}

// Every window's preload gets whether this packaged build is an alpha.
const preloadArguments = [
  ...alphaBuildPreloadArguments(isAlphaBuild(app.getVersion(), app.isPackaged)),
];

const desktopWindows = createDesktopWindows({
  app,
  Menu,
  dialog,
  process,
  workspaceSummaries,
  currentUpdateState,
  stateDir,
  readCachedUserSettingsFile,
  createMainWindow,
  // Menu clicks arrive after startup, when the settings owner exists.
  stepWindowZoom: (step) => settingsIpc.stepWindowZoom(step),
  focusedWindow: () => BrowserWindow.getFocusedWindow(),
  focusedWebContents: () => webContents.getFocusedWebContents(),
  // The same rule the Explorer menu and the write handlers ask.
  createOffersFor: (workspaceId) => workspaceCreateOffers(sharedViewOf(workspaceId)),
  preloadArguments,
  afterRendererCrashLoop,
  get rendererWorkspaceSessions(): Pick<
    RendererWorkspaceSessionOwner<WebContents>,
    "current" | "currentDocumentId" | "retireForReload" | "retireAfterCrash"
  > {
    return rendererWorkspaceSessions;
  },
  get exitRounds() {
    return exitRounds;
  },
  get versionRounds() {
    return versionRounds;
  },
});
const {
  workspaceWindows,
  prioritizePreferredWorkspace,
  trackWorkspaceWindow,
  liveWorkspaceWindow,
  targetWindow,
  sendWorkspaceActivated,
  applyZoomLevelToWindows,
  broadcastUserSettings,
  broadcastAgentColor,
  refreshApplicationMenu,
  refreshApplicationMenuOffers,
  refreshNativeWorkspaceSurfaces,
  prepareForRendererReload,
  prepareAfterRendererCrash,
  showOrCreateMainWindow,
} = desktopWindows;
// Synchronous mirror of the credential store for status derivation (the
// status handler path is hot). Refreshed at ready, login, and logout.
type CloudSessionCredentials = NonNullable<Awaited<ReturnType<CloudLogin["credentials"]>>>;
let cachedCredentials: CloudSessionCredentials | null = null;
// The account an agent's canvas browser stays away from. A refresh shows no account while it reads the store, so
// this changes only once the store answers.
let browserBlockedCredentials: CloudSessionCredentials | null = null;
let clearButtonInspections: (() => void) | undefined;
let retryStopAndRestoreReleases: (() => void) | undefined;
// The folders an account change has not removed yet, and the accounts that
// left, stay in this record. The next start removes those folders before any
// copy opens. Every window shows what is left.
const ownerDatasetCopies = createOwnerDatasetCopyRegistry({
  record: join(stateDir(), "dataset-copy-removals.json"),
  workspaces: () => listWorkspaces().map((workspace) => workspace.rootPath),
  onLeftover: () => windowEmit.collectionCopiesLeftChanged(),
  onListChangesSetAside: (path) =>
    void showMessageBox({
      type: "warning",
      message: "dohc couldn’t read some list changes saved on this computer",
      detail: `They may not have reached their server. The file is kept at:\n${path}`,
      buttons: ["OK"],
    }),
});
const LIST_CHANGES_CLOSED = "dohc can't open this list's saved changes on this computer.";
const unpersistedOfflineWrites = createUnpersistedOfflineWritesTracker();
const watchedOfflineWriteSenders = new Set<number>();
const namedDatasetPages = createNamedDatasetCacheRegistry({
  directory: () => join(stateDir(), "named-dataset-pages"),
});
// An older dohc's copy of the account's Direct messages; signed out, all of it goes.
const settleDirectCache = (account: CloudSessionCredentials | null = null) =>
  removeDirectCache(join(stateDir(), "direct-cache"), account);
let credentialCacheGeneration = 0;
// The server ended the last session and nobody has signed in since, so a
// later 401 is for the same ended session, not for an account change.
let sessionEndedByServer = false;
let receivedShareCredentialsChanged:
  | ((current: CloudSessionCredentials | null, settled: boolean) => void)
  | undefined;
// Who History credits this computer's edits to. A credential load's
// placeholder null never relabels edits made meanwhile.
const localAuthorship = createLocalAuthorship({
  installationId: () => localInstallationId(),
  loadCredentials: () => credentialSessionCache.warm(() => cloudLogin().credentials()),
});
let ownerDeliveryCredentialLifetime = new AbortController();
// The signed-in account's personal agents, which Settings › Agents, the @
// picker, and chat names read. Sign-in, each notice pull, and Settings ›
// Agents opening refresh it.
const personalAgentRoster = createPersonalAgentRoster({
  session: async () => {
    await warmCredentialCache();
    const { credentials, generation } = credentialSessionCache.snapshot();
    if (!credentials?.relayUrl) return null;
    return {
      key: chatShareSessionKey(credentials)!,
      // Server discovery accepts a server only when its relay and share-web share one origin.
      origin: new URL(credentials.relayUrl).origin,
      relay: {
        baseUrl: credentials.relayUrl,
        token: credentials.token,
        fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
      },
      isCurrent: () => credentialSessionCache.snapshot().generation === generation,
      unauthorized: async () => {
        await handleRelayUnauthorized({
          requestCredentials: credentials,
          currentCredentials: cachedCredentials,
          clearCachedCredentials: endSessionForServer,
          ...cloudSessionChange(),
          invalidatePersistedSessionIf: invalidateSessionAndDirectCache,
        });
      },
    };
  },
  onChanged: (personalAgents) => windowEmit.personalAgents(personalAgents),
});
// This computer's share of the account's chat wakes: messages from your
// phone that name an agent this computer runs. One reader per credential
// snapshot, from startup until quit, open window or not.
// Wake rows in each workspace's Notices. The file's row reaches every synced
// workspace of this account, read from the registry without opening any.
const chatWakeNotices = createChatWakeNotices({
  file: chatWakeIntentsFile(),
  ledgerFile: chatRunnerLedgerFile(),
  workspaces: () => chatWakeWorkspaceIds(cachedCredentials),
  report: (workspaceId, notice) => chatDispatchNotices.report(workspaceId, notice),
  clear: (workspaceId, reason) => chatDispatchNotices.clear(workspaceId, reason),
  log: (error) => console.error("[desktop] chat wake notice:", error),
});
// Which of this computer's agents each synced workspace can wake here. The
// session's workspaces are read with the cached credentials only while that
// session is current, which is when the two agree.
const chatRunners = createChatRunnerRoster({
  ledger: createChatRunnerLedger(chatRunnerLedgerFile()),
  client: (wakeSession) => createChatWakeClient({ relay: wakeSession.relay }),
  workspaces: (wakeSession) =>
    wakeSession.isCurrent() ? chatWakeWorkspaceIds(cachedCredentials) : [],
  agents: async () => listAgents((await readCachedUserSettingsFile(stateDir())).settings),
  computerLabel: () => {
    const label = computerLabel(hostname());
    return isChatWakeLine(label, CHAT_RUNNER_COMPUTER_LABEL_MAX_CHARS) ? label : "This computer";
  },
  sleep: sleepUnlessAborted,
  refreshSleep: sleepUnlessAborted,
  nowMs: () => Date.now(),
  backoffMs: chatWakeBackoffMs,
  timeout: (ms) => AbortSignal.timeout(ms),
  refused: (workspaceId, refusal) => chatWakeNotices.refused(workspaceId, refusal),
  accepted: (workspaceId) => chatWakeNotices.accepted(workspaceId),
  ledgerUnreadable: () => chatWakeNotices.ledgerUnreadable(),
  clearLedgerUnreadable: () => chatWakeNotices.clearLedgerUnreadable(),
  log: (error) => console.error("[desktop] chat runners:", error),
});
// The run this computer has going, for the owner's phone.
const agentRunReports = createAgentRunReports({
  session: () => chatWakeSession(cachedCredentials, credentialCacheGeneration),
  workspaces: () => chatWakeWorkspaceIds(cachedCredentials),
  client: (wakeSession) => createChatWakeClient({ relay: wakeSession.relay }),
  log: (error) => console.error("[desktop] agent run report:", error),
});
const chatWakes = createChatWakeLifetime({
  intents: createChatWakeIntents(chatWakeIntentsFile()),
  roster: chatRunners,
  client: (wakeSession) => createChatWakeClient({ relay: wakeSession.relay }),
  openWorkspace: openChatWakeWorkspace,
  sleep: sleepUnlessAborted,
  backoffMs: chatWakeBackoffMs,
  nowMs: () => Date.now(),
  report: (workspaceId, problem, intent) => chatWakeNotices.report(workspaceId, problem, intent),
  clear: (workspaceId, problem) => chatWakeNotices.clear(workspaceId, problem),
  log: (error) => console.error("[desktop] chat wake:", error),
});
// Disconnect ends this computer's sign-in on the server too, once the chat
// runners above are withdrawn with it.
const cloudSessionEnd = createCloudSessionEnd({
  runnersWithdrawn: () => chatWakes.withdrawn(),
  unconfirmed: (session) => windowEmit.signInNotEnded(session),
  log: (error) => console.error("[desktop] ending the sign-in:", error),
});
function chatWakeIntentsFile(): string {
  return join(stateDir(), "chat-wakes.json");
}
// Lazy, like the cloud login: safeStorage is only safe to touch after app ready.
let cachedAgentThreads: ReturnType<typeof createAgentThreads> | null = null;
let cachedT3Code: T3CodeConnection | null = null;
let cachedLocalWorkspaceSecrets: LocalWorkspaceSecretStore | null = null;
let cachedLocalHttpApprovals: LocalHttpApprovalStore | null = null;
function systemKeyCipher(): TokenCipher | undefined {
  return systemKeyCipherFor(safeStorage, {
    isPackaged: app.isPackaged,
    platform: process.platform,
    env: process.env,
  });
}
function localHttpApprovals(): LocalHttpApprovalStore {
  cachedLocalHttpApprovals ??= createLocalHttpApprovalStore({
    dir: stateDir(),
    cipher: systemKeyCipher(),
  });
  return cachedLocalHttpApprovals;
}
function localWorkspaceSecrets(): LocalWorkspaceSecretStore {
  cachedLocalWorkspaceSecrets ??= createLocalWorkspaceSecretStore({
    dir: stateDir(),
    cipher: systemKeyCipher(),
  });
  return cachedLocalWorkspaceSecrets;
}
function t3Code(): T3CodeConnection {
  // The home folder the process was given, as the agent tools are found. A
  // test run gives the app its own, so it never reaches the person's T3 Code.
  const home = join(homedir(), ".t3");
  cachedT3Code ??= createT3CodeConnection({
    home,
    // T3 Code's own program, which makes dohc's sign-in code after the person says yes in dohc.
    codes: createT3CodeCodeMaker({ home }),
    store: createT3CodeSignInStore({ dir: stateDir(), cipher: systemKeyCipher() }),
  });
  return cachedT3Code;
}
// The agents whose messages wait in each workspace, with why. Notices shows
// one row for the workspace: the first agent still waiting.
const forwardProblems = new Map<string, Map<string, unknown>>();
// Each change to a workspace's problems writes its row once: a change that
// lands while an earlier one reads the agents' names takes over the write.
const forwardNoticeWrites = new Map<string, number>();
async function reportForwardProblem(
  workspaceId: string,
  agentId: string,
  problem: unknown,
): Promise<void> {
  const waiting = forwardProblems.get(workspaceId) ?? new Map<string, unknown>();
  if (problem === null) waiting.delete(agentId);
  else waiting.set(agentId, problem);
  if (waiting.size === 0) forwardProblems.delete(workspaceId);
  else forwardProblems.set(workspaceId, waiting);
  const write = (forwardNoticeWrites.get(workspaceId) ?? 0) + 1;
  forwardNoticeWrites.set(workspaceId, write);
  const { agents } = (await readCachedUserSettingsFile(stateDir())).settings;
  if (forwardNoticeWrites.get(workspaceId) !== write) return;
  const first = forwardProblems.get(workspaceId)?.entries().next().value;
  if (first === undefined) {
    chatDispatchNotices.clear(workspaceId, "forward-stuck");
    return;
  }
  const [firstId, why] = first;
  chatDispatchNotices.report(workspaceId, {
    reason: "forward-stuck",
    ...(firstId ? { agentId: firstId } : {}),
    message: forwardProblemWords(agents[firstId]?.name ?? null, why),
  });
}

// Each snapshot of a workspace's lines has a later number than the one before.
let agentThreadLinesRevision = 0;
function agentThreadLinesOf(workspaceId: string): AgentThreadLinesEvent {
  agentThreadLinesRevision += 1;
  return {
    workspaceId,
    revision: agentThreadLinesRevision,
    lines: agentThreads().lines(workspaceId),
  };
}

// The title of a canvas on this computer that is still there, settled or not.
async function canvasTitleOf(scope: {
  workspaceId: string;
  canvasId: string;
}): Promise<string | null> {
  const workspace = findWorkspace(scope.workspaceId);
  if (!workspace || shareViewIsPresent(workspace.shareView)) return null;
  try {
    const record = await readCanvasLayout(workspace.rootPath, "canvas-" + scope.canvasId);
    return record && !record.layout.deleted ? record.layout.title : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
let cachedThreadWaits: ReturnType<typeof createThreadWaits> | undefined;
function threadWaits() {
  return (cachedThreadWaits ??= createThreadWaits({
    t3: t3Code(),
    links: () => canvasThreads().links(),
    async owns(workspaceId) {
      if (await localPersonOwns(workspaceId)) return true;
      // Signed out, dohc can't tell whose a synced home is.
      const workspace = findWorkspace(workspaceId);
      const synced = workspace && !shareViewIsPresent(workspace.shareView);
      return synced && cachedCredentials === null ? null : false;
    },
    canvasTitle: canvasTitleOf,
    rooms: (workspaceId) => agentThreads().waits(workspaceId),
    roomThreads: () => agentThreads().roomThreads(),
    notices: noticeStore(),
    changed: (event) => windowEmit.waitingAgentQuestions(event),
    onError: (error) => console.error("[desktop] threads that wait on you:", error),
  }));
}
let cachedCanvasThreads: ReturnType<typeof createCanvasThreads> | undefined;
function canvasThreads() {
  return (cachedCanvasThreads ??= createCanvasThreads({
    file: join(stateDir(), "canvas-threads.json"),
    connection: t3Code(),
    owns: localPersonOwns,
    canvasExists: async (scope) => (await canvasTitleOf(scope)) !== null,
    open: (url) => shell.openExternal(url),
    changed: () => {
      agentThreads().canvasLinksChanged();
      void threadWaits().look();
    },
    answered: (requestId, status) => threadWaits().answered(requestId, status),
  }));
}
function agentThreads(): ReturnType<typeof createAgentThreads> {
  const chats = <Result>(
    workspaceId: string,
    read: (store: DesktopLinkedChatStore) => Promise<Result>,
  ) => withWorkspaceAttachmentAsync({ workspaceId }, (lease) => read(linkedChatStoreFor(lease)));
  cachedAgentThreads ??= createAgentThreads({
    hasCanvasThreads: () => canvasThreads().hasLinks(),
    cli: {
      ...cliForThread(
        join(
          resolveDohcCliBinDirectory({
            appRoot: desktopPackageRootInDev(),
            isPackaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
          }),
          process.platform === "win32" ? "dohc.cmd" : "dohc",
        ),
        process.platform,
      ),
      agentSecret: agentSecrets.threadSecret,
    },
    t3Code: t3Code(),
    chats: {
      listAgentRequestsPage: (input) =>
        chats(input.workspaceId, (store) => store.listAgentRequestsPage(input)),
      listChannels: (input) => chats(input.workspaceId, (store) => store.listChannels(input)),
      getChannelWireId: (input) =>
        chats(input.workspaceId, (store) => store.getChannelWireId(input)),
      markThreadReadByAgent: (input) =>
        chats(input.workspaceId, (store) => store.markThreadReadByAgent(input)),
      getThread: (input) => chats(input.workspaceId, (store) => store.getThread(input)),
      listMessagesPage: (input) =>
        chats(input.workspaceId, (store) => store.listMessagesPage(input)),
    },
    ledger: createForwardLedger(join(stateDir(), "agent-thread-forwards.json")),
    roomHome,
    relistRoom,
    waitRoom: (workspaceId) => roomRosters.waitRoom(workspaceId),
    onLines: (workspaceId) => {
      windowEmit.agentThreadLines(agentThreadLinesOf(workspaceId));
      threadWaits().roomChanged(workspaceId);
    },
    onError: (error) => console.error("[desktop] agent threads:", error),
    readSettings: async () => (await readCachedUserSettingsFile(stateDir())).settings,
    workspace: (workspaceId) => {
      const workspace = findWorkspace(workspaceId);
      // A workspace is named for its folder.
      return workspace
        ? { name: basename(workspace.rootPath), ...workspaceRequesters(workspace) }
        : null;
    },
    onProblem: (workspaceId, agentId, problem) => {
      if (problem !== null)
        console.error(`[desktop] forwarding to ${agentId ?? "agents"} in ${workspaceId}:`, problem);
      void reportForwardProblem(workspaceId, agentId ?? "", problem);
    },
    notices: noticeStore(),
  });
  return cachedAgentThreads;
}
function chatRunnerLedgerFile(): string {
  return join(stateDir(), "chat-runners.json");
}
// The account's own synced workspaces on this computer, open in a window or
// not: not shares, not paused, and not a folder inside dohc's own.
function chatWakeWorkspaceIds(credentials: CloudSessionCredentials | null): string[] {
  if (!credentials) return [];
  return listWorkspaces()
    .filter(
      (workspace) =>
        workspace.remote !== undefined &&
        !sharedViewOf(workspace.workspaceId) &&
        workspaceRemoteMatchesCredentials(workspace.remote, credentials) &&
        !overlapsStateFolder(workspace.rootPath, stateDir()),
    )
    .map((workspace) => workspace.workspaceId);
}
// A URL with a user, query, or fragment never names an account scope.
function plainUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}
function chatWakeSession(
  credentials: CloudSessionCredentials | null,
  generation: number,
): ChatWakeSession | null {
  if (!credentials?.relayUrl || !plainUrl(credentials.serverUrl) || !plainUrl(credentials.relayUrl))
    return null;
  return {
    account: {
      scope: chatShareSessionKey(credentials)!,
      userId: credentials.userId,
      installId: localInstallationId(),
    },
    // The client sets each request's deadline, so a 25 s wait isn't cut at the usual 15 s.
    relay: { baseUrl: credentials.relayUrl, token: credentials.token },
    isCurrent: () => credentialSessionCache.snapshot().generation === generation,
    unauthorized: () => {
      void handleRelayUnauthorized({
        requestCredentials: credentials,
        currentCredentials: cachedCredentials,
        clearCachedCredentials: endSessionForServer,
        ...cloudSessionChange(),
        invalidatePersistedSessionIf: invalidateSessionAndDirectCache,
      }).catch((error: unknown) => console.error("[desktop] chat wake sign-in:", error));
    },
  };
}
const credentialSessionCache = new CredentialSessionCache<CloudSessionCredentials>(
  (snapshot, settled) => {
    ownerDeliveryCredentialLifetime.abort();
    ownerDeliveryCredentialLifetime = new AbortController();
    phoneAppSender?.credentialsChanged();
    const buttonAccountChanged =
      chatShareSessionKey(cachedCredentials) !== chatShareSessionKey(snapshot.credentials);
    cachedCredentials = snapshot.credentials;
    if (snapshot.credentials || settled) browserBlockedCredentials = snapshot.credentials;
    credentialCacheGeneration = snapshot.generation;
    if (snapshot.credentials !== null) sessionEndedByServer = false;
    chatWakes.credentialsChanged(
      chatWakeSession(snapshot.credentials, snapshot.generation),
      settled,
    );
    // Another account signed in, or the joined one back: File follows.
    refreshApplicationMenuOffers();
    receivedShareCredentialsChanged?.(cachedCredentials, settled);
    if (buttonAccountChanged) {
      personalAgentRoster.accountChanged();
      refreshSharedButtonInspections(
        () => clearButtonInspections?.(),
        activity.listOpenWorkspaceIds().filter((workspaceId) => sharedViewOf(workspaceId) !== null),
        notifyCollectionAutomationsChanged,
      );
    }
    if (settled) localAuthorship.credentialsSettled(snapshot.credentials?.userId ?? null);
    void ownerDatasetCopies
      .credentialsChanged(
        snapshot.credentials ? datasetCopyOwnerKey(snapshot.credentials) : null,
        snapshot.credentials?.relayUrl ? new URL(snapshot.credentials.relayUrl).origin : null,
      )
      .catch((error) => console.error("Collection copy cleanup failed", error));
    // A credential load publishes a temporary null first. Keep saved pages until the account is known.
    if (snapshot.credentials) {
      const nextOwnerKey = datasetCopyOwnerKey(snapshot.credentials);
      unpersistedOfflineWrites.clearOtherOwners(nextOwnerKey);
      void namedDatasetPages
        .credentialsChanged(nextOwnerKey)
        .catch((error) => console.error("Saved Collection page cleanup failed", error));
    }
    shareHandoffRedemption.credentialsChanged(settled);
    // The notice list shows the signed-in account's notices.
    notifyNoticesChanged();
    if (snapshot.credentials) void noticeStore().sync();
    if (snapshot.credentials) resumeAutomationSessionWaits();
    if (settled && snapshot.credentials) retryStopAndRestoreReleases?.();
    if (settled) {
      windowAccount.held(windowAccountOf(snapshot.credentials));
      // The windows opened as nobody's, and only now this computer could read its saved sign-in.
      if (snapshot.credentials && windowAccount.untold && !ownerDatasetCopies.sessionChanging())
        notifyCloudSessionChanged("ready");
    }
  },
);
const windowAccount = new WindowAccount();
const windowAccountOf = (credentials: CloudSessionCredentials | null) =>
  credentials && {
    key: datasetCopyOwnerKey(credentials),
    relay: credentials.relayUrl ? new URL(credentials.relayUrl).origin : null,
  };
/** The account a change can be sent as now: none while its session ran out or another signs in. */
const signedInAccount = () => windowAccountOf(cachedCredentials)?.key ?? null;
async function refreshCredentialCache(): Promise<void> {
  let refreshed = false;
  try {
    await credentialSessionCache.refresh(() => cloudLogin().credentials());
    refreshed = true;
  } finally {
    await settleStartupAccountCaches({
      cleanupSiblingCaches: async () => {
        if (!cachedCredentials) await namedDatasetPages.credentialsChanged(null);
      },
      reconcileDirectCache: async () => {
        if (refreshed) await settleDirectCache(cachedCredentials);
      },
    });
  }
}
async function warmCredentialCache(): Promise<void> {
  await credentialSessionCache.warm(() => cloudLogin().credentials());
  if (!cachedCredentials) await namedDatasetPages.credentialsChanged(null);
}
async function invalidateSessionAndDirectCache(expected: {
  serverUrl: string;
  userId: string;
  token: string;
}): Promise<void> {
  try {
    if (await cloudLogin().invalidateSessionIf(expected)) {
      await settleDirectCache();
    }
  } catch (error) {
    if (
      (await cloudLogin()
        .credentials()
        .catch(() => undefined)) === null
    ) {
      await settleDirectCache();
    }
    throw error;
  }
}
function signOutCachedCredentials(): void {
  clearCachedCredentials();
  windowAccount.signedOut();
}
function endSessionForServer(): void {
  clearCachedCredentials();
  sessionEndedByServer = true;
}
function clearCachedCredentials(): void {
  credentialSessionCache.clear();
  void namedDatasetPages
    .credentialsChanged(null)
    .catch((error) => console.error("Saved Collection page cleanup failed", error));
}

// Notices sent to the signed-in person, and this computer's own. The store
// pulls after workspace/share changes and settled press receipts, at sign-in,
// and when a window gains focus.
let cachedNoticeStore: NoticeStore | null = null;
// The signed-in session from one credential snapshot: the account and every
// reach read the same credentials, and the session stops being current as
// soon as the credentials change.
async function noticeSession(): Promise<NoticeSession | null> {
  await warmCredentialCache();
  const { credentials, generation } = credentialSessionCache.snapshot();
  if (!credentials?.relayUrl) return null;
  return {
    account: {
      key: chatShareSessionKey(credentials)!,
      userId: credentials.userId,
      relay: {
        baseUrl: credentials.relayUrl,
        token: credentials.token,
        fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
      },
    },
    isCurrent: () => credentialSessionCache.snapshot().generation === generation,
    // An owned workspace is named; a share view is reached through its share.
    reachFor: (workspaceId) => {
      const workspace = findWorkspace(workspaceId);
      return workspace ? noticeReachFor(workspace, credentials) : null;
    },
  };
}
function notifyNoticesChanged(): void {
  if (app.isReady()) void automationWakeConsumer.resume();
  windowEmit.noticesChanged();
}
function noticeStore(): NoticeStore {
  cachedNoticeStore ??= createNoticeStore({
    directory: join(stateDir(), "notices"),
    session: noticeSession,
    installId: localInstallationId,
    onChanged: notifyNoticesChanged,
    onPersonalAgentsRevision: (account, revision) =>
      personalAgentRoster.revisionSeen(account.key, revision),
    ...createWorkspaceRefusalNotices({
      sessions: () => desktopEngine.sessions,
      workspaces: listWorkspaces,
      withOperation: withPhysicalWorkspaceOperation,
      workspaceForRegistered: (workspace) => receivedShareEngine.workspaceForRegistered(workspace),
    }),
  });
  return cachedNoticeStore;
}
app.on("browser-window-focus", () => void noticeStore().sync());
// File's create items follow the focused window's workspace.
app.on("browser-window-focus", () => refreshApplicationMenuOffers());

// A link lands in liveWorkspaceWindow (showOrCreateMainWindow), so that window takes its handoff.
function takesShareHandoff(window: BrowserWindow | null): boolean {
  return window !== null && window === liveWorkspaceWindow();
}

let connectServerRequest: string | null = null;
const connectServer = {
  hold(serverUrl: string): void {
    const origin = canonicalCloudOrigin(
      serverUrl,
      !app.isPackaged && insecureLoopbackServersForTests(process.env),
    );
    if (origin !== null) connectServerRequest = origin;
  },
  async deliver(): Promise<void> {
    if (connectServerRequest === null) return;
    const window = await showOrCreateMainWindow();
    if (!window.isDestroyed()) window.webContents.send(CHANNELS.connectServerRequest);
  },
  take(window: BrowserWindow | null): string | null {
    if (!takesShareHandoff(window)) return null;
    const serverUrl = connectServerRequest;
    connectServerRequest = null;
    return serverUrl;
  },
};

function publishShareHandoffStatus(status: ShareHandoffStatus): void {
  const publicStatus = ShareHandoffStatus.parse(status);
  if (!app.isReady()) return;
  sendShareHandoffStatus<BrowserWindow>({
    windows: BrowserWindow.getAllWindows(),
    takesHandoff: takesShareHandoff,
    status: publicStatus,
    send: (win, windowStatus) => win.webContents.send(CHANNELS.shareHandoffStatus, windowStatus),
  });
}

const shareHandoffRedemption = createShareHandoffRedemptionCoordinator({
  intent: shareHandoffIntentSlot,
  createStatusId: randomUUID,
  credentialSnapshot: () => credentialSessionCache.snapshot(),
  fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
  handleUnauthorized: (requestCredentials) =>
    handleRelayUnauthorized({
      requestCredentials,
      currentCredentials: cachedCredentials,
      clearCachedCredentials: endSessionForServer,
      ...cloudSessionChange(),
      invalidatePersistedSessionIf: invalidateSessionAndDirectCache,
    }),
  publishStatus: publishShareHandoffStatus,
});
// When the window that took a handoff closes, the next workspace window takes
// it, so each window hears again whether it shows the handoff.
app.on("browser-window-created", (_event, window) => {
  window.once("closed", () =>
    setImmediate(() => publishShareHandoffStatus(shareHandoffRedemption.status())),
  );
});

async function loadAndCacheCurrentCredentials(): Promise<CloudSessionCredentials | null> {
  const loaded = await credentialSessionCache.adoptCurrent(() => cloudLogin().credentials());
  if (!loaded.current) {
    throw new Error("Your server session changed. Try again.");
  }
  return loaded.credentials;
}

// Trailing-slash-insensitive server-URL compare: the registry's recorded
// serverUrl must match the server that issued the cached token, or the workspace
// stays local-only. Otherwise machine B's token could be POSTed to server A
// (account takeover) and a re-pointed registry could mass-delete.
function normalizeServerUrl(url: string): string {
  return url.replace(/\/+$/, "");
}
async function remoteForWorkspace(workspace: RegistryEntry, options?: { allowPaused: boolean }) {
  await warmCredentialCache();
  const credentialGeneration = credentialCacheGeneration;
  const remote = workspace.remote ?? (options?.allowPaused ? workspace.pausedRemote : undefined);
  if (!remote)
    throw Object.assign(new Error("Sync this workspace before sharing."), {
      code: WORKSPACE_NOT_SYNCED,
    });
  const credentials = requireCredentials(cachedCredentials);
  if (!workspaceRemoteMatchesCredentials(remote, credentials)) {
    if (normalizeServerUrl(credentials.serverUrl) !== normalizeServerUrl(remote.serverUrl)) {
      throw new Error("Sign in to the server this workspace uses.");
    }
    throw new Error("Sign in to the account that synced this workspace.");
  }
  await recordSyncedIfNeeded(workspace);
  return { credentials, credentialGeneration };
}

// The session that reaches a Collection which went to a server. With no server
// for the workspace, as when starting to sync stopped after some went, it is the
// signed-in session. Each caller checks that it reaches that Collection's server.
async function sessionForMoved(workspace: RegistryEntry) {
  if (workspace.remote ?? workspace.pausedRemote)
    return remoteForWorkspace(workspace, { allowPaused: true });
  await warmCredentialCache();
  const credentialGeneration = credentialCacheGeneration;
  return { credentials: requireCredentials(cachedCredentials), credentialGeneration };
}

// The registry can know a workspace synced before its own folder does, as
// for one synced before the folder kept a record. Mark it in the folder,
// once per run, for a folder that is there.
const syncRecorded = new Set<string>();
async function recordSyncedIfNeeded(workspace: RegistryEntry): Promise<void> {
  if (syncRecorded.has(workspace.workspaceId)) return;
  if (!existsSync(join(workspace.rootPath, ".dohc", "manifest.json"))) return;
  await recordSynced(workspace.rootPath);
  syncRecorded.add(workspace.workspaceId);
}

// Relay-share HTTP: grant-side calls go to the SYNC RELAY (not the
// legacy workspace-api). The token is the same signed-in session bearer and
// only ever goes to the relay this machine signed in with.

const shareChanges = createShareChangeGate(relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS));
const relayShareFetch = shareChanges.fetch;

const relayShareUnauthorized = (credentials: RelayShareCredentials) =>
  handleRelayUnauthorized({
    requestCredentials: credentials,
    currentCredentials: cachedCredentials,
    clearCachedCredentials: endSessionForServer,
    ...cloudSessionChange(),
    invalidatePersistedSessionIf: invalidateSessionAndDirectCache,
  });

const relayShareResponses = createRelayShareResponses({
  fetch: relayShareFetch,
  sessionEnded: () => sessionEndedByServer,
  namedOffline: (send, signal, path) =>
    namedDatasetFetch(send, signal, isCollectionFilePath(path) ? null : undefined),
  unauthorized: relayShareUnauthorized,
});
const relayShareJsonTransport = createRelayShareJson({
  fetch: relayShareFetch,
  sessionEnded: () => sessionEndedByServer,
  unauthorized: relayShareUnauthorized,
});
function relayShareResponseWithCredentials(
  credentials: CloudSessionCredentials,
  path: string,
  init: RequestInit,
  classifyNamedOffline = false,
): Promise<Response> {
  return relayShareResponses.response(credentials, path, init, classifyNamedOffline);
}

async function relayShareJsonWithCredentials<T>(
  credentials: CloudSessionCredentials,
  path: string,
  init?: RequestInit,
): Promise<T>;
async function relayShareJsonWithCredentials<T>(
  credentials: CloudSessionCredentials,
  path: string,
  init: RequestInit | undefined,
  options: { retainDependentSetConflict: true },
): Promise<RelayShareRetainedDependentSetResult<T>>;
async function relayShareJsonWithCredentials<T>(
  credentials: CloudSessionCredentials,
  path: string,
  init: RequestInit | undefined,
  options: { retainNotFound: true },
): Promise<RelayShareRetainedNotFoundResult<T>>;
async function relayShareJsonWithCredentials<T>(
  credentials: CloudSessionCredentials,
  path: string,
  init: RequestInit | undefined,
  options: { retainUnavailable: true },
): Promise<RelayShareRetainedUnavailableResult<T>>;
async function relayShareJsonWithCredentials(
  credentials: CloudSessionCredentials,
  path: string,
  init?: RequestInit,
  options?: RelayShareJsonOptions,
): Promise<unknown> {
  const creation = /^\/sync\/([^/]+)\/shares(?:\/links)?$/.exec(path);
  if (
    creation &&
    credentials.relayUrl &&
    init?.method === "POST" &&
    typeof init.body === "string"
  ) {
    const workspace = findWorkspace(decodeURIComponent(creation[1]!));
    if (workspace && !shareViewIsPresent(workspace.shareView)) {
      const input = JSON.parse(init.body) as Record<string, unknown>;
      const labels = await labelsForOwnerShare(workspace, credentials, input);
      init = { ...init, body: JSON.stringify({ ...input, ...labels }) };
    }
  }
  return relayShareJsonTransport(credentials, path, init, options);
}

async function ownerGroupNames(workspace: EngineWorkspace) {
  const store = linkedChatStoreFor(workspace);
  const names = new Map<string, string>();
  for (const channel of await store.listChannels({ workspaceId: workspace.workspaceId })) {
    if (channel.kind !== "channel") continue;
    const wireId = await store.getChannelWireId({
      workspaceId: workspace.workspaceId,
      channelId: channel.id,
    });
    if (wireId) names.set(wireId, channel.name);
  }
  return names;
}

async function labelsForOwnerShare(
  workspace: EngineWorkspace,
  credentials: CloudSessionCredentials,
  selector: { paths?: unknown; channelWireId?: unknown },
  options: { refresh?: boolean; groupNames?: () => Promise<Map<string, string>> } = {},
) {
  const generation = credentialCacheGeneration;
  const lease = requireWorkspaceAuthority(workspace.workspaceId);
  try {
    lease.assertCurrent();
    if (
      cachedCredentials?.token !== credentials.token ||
      cachedCredentials.userId !== credentials.userId
    )
      throw new Error("Your server session changed. Try again.");
    if (
      workspace.attachmentId !== undefined &&
      workspace.attachmentId !== lease.binding.attachmentId
    )
      throw new Error("This workspace was closed. Open it again.");
    const lookup = async <T>(read: () => Promise<T>): Promise<T | null> => {
      try {
        return await read();
      } catch (error) {
        if (options.refresh) throw error;
        return null;
      }
    };
    const labels = await ownerShareLabels({
      rootPath: workspace.rootPath,
      selector,
      appName: async (path) => {
        const config = await lookup(() =>
          readWorkspaceTextIfPresent(workspace.rootPath, `${path}/dohc.json`),
        );
        return config && !config.truncated
          ? (parseDohcSiteConfig(config.text).config?.title ?? null)
          : null;
      },
      // A canvas folder that is gone keeps the folder's name, as an app without its config does.
      canvasName: async (folder) =>
        (
          await lookup(() =>
            readCanvasLayout(workspace.rootPath, folder).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
              throw error;
            }),
          )
        )?.layout.title ?? null,
      roomCanvasName: async (wireId) =>
        (await lookup(() => listCanvasLayouts(workspace.rootPath)))?.canvases.find(
          ({ layout }) => layout.roomId === wireId,
        )?.layout.title ?? null,
      groupName: async (wireId) =>
        (await lookup(options.groupNames ?? (() => ownerGroupNames(workspace))))?.get(wireId) ??
        null,
    });
    lease.assertCurrent();
    if (generation !== credentialCacheGeneration)
      throw new Error("Your server session changed. Try again.");
    return labels;
  } finally {
    lease.release();
  }
}

async function relayShareJson<T>(path: string, init?: RequestInit): Promise<T> {
  await warmCredentialCache();
  const credentials = requireCredentials(cachedCredentials, RelaySessionError);
  return relayShareJsonWithCredentials(credentials, path, init);
}

// Live account listings record removals; an exact-share read confirms resumptions.
async function reconcileReceivedShares(
  listing: unknown,
  acquisitionIsCurrent: () => boolean = () => true,
): Promise<void> {
  const parsed = readReceivedShareListing(listing);
  const credentials = cachedCredentials;
  const generation = credentialCacheGeneration;
  if (!parsed || !credentials?.relayUrl || !acquisitionIsCurrent()) return;
  for (const entry of listWorkspaces()) {
    try {
      const changed = await reconcileRecipientSharesAfterLookup({
        listing: parsed,
        credentials,
        currentEntry: () => findWorkspace(entry.workspaceId),
        updateEntry: (reconcile) => reconcileWorkspaceRecipientShares(entry.workspaceId, reconcile),
        isCurrent: () => generation === credentialCacheGeneration && acquisitionIsCurrent(),
        lookupShare: (shareId) =>
          relayShareJsonWithCredentials<unknown>(
            credentials,
            `/sync/shares/${encodeURIComponent(shareId)}`,
          ),
        onLookupError: (shareId, error) =>
          console.warn(`[desktop] received share lookup for ${shareId}:`, error),
      });
      if (changed) notifyRenderer({ workspaceId: entry.workspaceId, summaryChanged: true });
    } catch (error) {
      console.warn(`[desktop] received share reconciliation for ${entry.workspaceId}:`, error);
    }
  }
}

// Account-wide observations belong to stateDir and never authorize workspace operations.
const receivedShareStore = createReceivedShareStore(join(stateDir(), "received-shares"));
const receivedShareAcquisition = createReceivedShareAcquisition({
  store: receivedShareStore,
  scope: () =>
    cachedCredentials?.relayUrl
      ? {
          userId: cachedCredentials.userId,
          relayUrl: cachedCredentials.relayUrl,
          generation: credentialCacheGeneration,
        }
      : null,
  list: async (scope) => {
    const credentials = cachedCredentials;
    if (!credentials || scope.generation !== credentialCacheGeneration)
      throw new Error("Server session changed.");
    return listReceivedInventory(
      (path) => relayShareJsonWithCredentials<unknown>(credentials, path),
      () => {
        if (scope.generation !== credentialCacheGeneration)
          throw new Error("Server session changed.");
      },
    );
  },
  onLive: (inventory, _scope, isCurrent) => reconcileReceivedShares(inventory, isCurrent),
  logError: (error) => console.warn("[desktop] received share observation:", error),
});

receivedShareCredentialsChanged = (current, settled) => {
  const scope = (credentials: CloudSessionCredentials | null) =>
    credentials?.relayUrl
      ? {
          userId: credentials.userId,
          relayUrl: credentials.relayUrl,
          generation: credentialCacheGeneration,
        }
      : null;
  receivedShareAcquisition.credentialsChanged(scope(current), settled);
};

// The account file remains while another registered workspace can use it.
function removeWorkspace(workspaceId: string): void {
  removeRegisteredWorkspace(workspaceId);
  if (listWorkspaces().length !== 0) return;
  receivedShareAcquisition.retire();
  if (cachedCredentials?.relayUrl)
    receivedShareStore.remove({
      userId: cachedCredentials.userId,
      relayUrl: cachedCredentials.relayUrl,
      generation: credentialCacheGeneration,
    });
}

// Existing received-copy recovery uses a live listing, without refreshing the Access store.
let removalRecheck: { generation: number; startedAt: number; pending: Promise<void> } | null = null;
async function recheckRemovedShares(workspaceId: string): Promise<void> {
  const entry = findWorkspace(workspaceId);
  if (!entry || !recipientShareNeedsRecheck(entry)) return;
  await warmCredentialCache();
  const credentials = cachedCredentials;
  if (!credentials?.relayUrl) return;
  const generation = credentialCacheGeneration;
  if (removalRecheck?.generation === generation && Date.now() - removalRecheck.startedAt < 30_000) {
    return removalRecheck.pending;
  }
  const pending = (async () => {
    try {
      const listing = await awaitCredentialGeneration({
        capturedGeneration: generation,
        currentGeneration: () => credentialCacheGeneration,
        run: () => relayShareJsonWithCredentials<unknown>(credentials, "/sync/shares"),
      });
      await reconcileReceivedShares(listing, () => generation === credentialCacheGeneration);
    } catch (error) {
      console.warn(`[desktop] share removal recheck for ${workspaceId}:`, error);
    }
  })();
  removalRecheck = { generation, startedAt: Date.now(), pending };
  await pending;
}

const rosterContexts = new Map<string, { generation: number; binding: unknown }>();
function rosterContext(workspaceId: string): unknown {
  let binding: unknown = null;
  try {
    binding = workspaceAuthorities.currentBinding(workspaceId);
  } catch {
    /* The attachment retired. */
  }
  let context = rosterContexts.get(workspaceId);
  if (!context || context.generation !== credentialCacheGeneration || context.binding !== binding) {
    context = { generation: credentialCacheGeneration, binding };
    rosterContexts.set(workspaceId, context);
  }
  return context;
}

const roomRosters = roomWiring(() => shareRosters, signalChatWrite);
// Each open workspace's copy of the grants its owner gave, for the automation
// reach check.
const sharedAppWaits = createSharedAppWaits({
  store: noticeStore,
  shares: (workspaceId) => shareRosters.observation(workspaceId).listing,
  refresh: (workspaceId) => shareRosters.sharesNow(workspaceId),
  canvasTitle: async (workspaceId, folder) => {
    const root = findWorkspace(workspaceId)?.rootPath;
    return (root && (await readCanvasLayout(root, folder))?.layout.title) || folder;
  },
});
const shareRosters = createShareRosters({
  findWorkspace,
  context: rosterContext,
  saveRoster: setWorkspaceShareRoster,
  markRosterPulled: markWorkspaceShareRosterPulled,
  listRoster: async (workspace) => {
    sharedAppWaits.listingShares(workspace.workspaceId);
    let credentials: CloudSessionCredentials;
    try {
      ({ credentials } = await remoteForWorkspace(workspace, { allowPaused: true }));
    } catch (error) {
      // Signed out, or signed in to another account or server: the message
      // says which, and dohc could not ask.
      return {
        kind: "unanswered",
        next: error instanceof Error ? error.message : "Sign in to your server first.",
        partial: false,
      };
    }
    if (!credentials.relayUrl) {
      return {
        kind: "unanswered",
        next: "Reconnect your sharing server, then try again.",
        partial: false,
      };
    }
    return listRosterGrants(workspace.workspaceId, async (path) =>
      rosterResponse(await relayShareResponseWithCredentials(credentials, path, { method: "GET" })),
    );
  },
  localUserId: async () => {
    await warmCredentialCache().catch(() => undefined);
    return cachedCredentials?.userId ?? null;
  },
  // This computer's own id for its person names them, signed in or not, only
  // where nobody else ever had a part in the workspace.
  localPersonId: async (workspace) => {
    const proved = await provedNeverShared(workspace, () =>
      withEngineAdapter(workspace, (adapter) => adapter.remoteChangesApplied()).catch(() => null),
    );
    return proved ? localInstallationId() : null;
  },
  syncHistory: (workspace) => readSyncHistory(workspace.rootPath),
  logError: (workspaceId, error) =>
    console.warn(`[desktop] share roster refresh failed for ${workspaceId}:`, error),
  onChanged: (workspaceId) => notifyRenderer({ workspaceId, chatChanged: true, paths: [] }),
  // The renderer re-reads what each Group's messages may link, which the
  // roster decides. A Room run stops once its canvas is shared, or once
  // dohc can't tell.
  onListed: (workspaceId) => {
    collectionAutomationsOf(workspaceId)?.rosterChanged();
    roomSharingChanged(workspaceId);
    void sharedAppWaits.sharesListed(workspaceId);
  },
  // Agents' watches and threads read again what a Room held back.
  onRoomListed: roomRosters.onRoomListed,
  // A Room run stops only if the listing it asks for next gets no answer either.
  onUnanswered: (workspaceId) => {
    notifyRenderer({ workspaceId });
    void chatDispatchService
      .roomSharesUnanswered(workspaceId, () => shareRosters.relist(workspaceId))
      .catch((error) => {
        console.warn(`[desktop] stopping a Room run in ${workspaceId} failed:`, error);
      });
  },
});

const ownerOnlyThreads = ownerOnlyThreadsReader(async (workspaceId, path) => {
  const workspace = findWorkspace(workspaceId);
  const sync = withWorkspaceActivityState(workspaceId, ({ state }) =>
    state.activity.entry?.engine?.snapshot(),
  );
  if (!workspace?.remote || workspace.shareView || !sentEverything(sync)) return null;
  const { credentials } = await remoteForWorkspace(workspace);
  return relayShareJsonWithCredentials(credentials, path, { signal: AbortSignal.timeout(3_000) });
});

const historyLabelWindows = new Map<WebContents, ReturnType<typeof createHistoryLabels>>();
/** A home's shares changed: refresh what's received, history labels and rosters. */
function notifySharesChanged(workspaceId: string): void {
  receivedShareAcquisition.invalidate();
  invalidateHistoryLabels(workspaceId);
  shareRosters.sharesChanged(workspaceId);
}

function invalidateHistoryLabels(workspaceId: string | null): void {
  for (const labels of historyLabelWindows.values()) labels.invalidate(workspaceId);
}
function historyLabelsFor(sender: WebContents): ReturnType<typeof createHistoryLabels> {
  const existing = historyLabelWindows.get(sender);
  if (existing) return existing;
  const labels = createHistoryLabels({
    snapshot: (workspaceId) => {
      const workspace = findWorkspace(workspaceId);
      const remote = workspace?.remote ?? workspace?.pausedRemote;
      return {
        roster: shareRosters.observation(workspaceId).listing,
        shareView: workspace?.shareView,
        owner:
          !sender.isDestroyed() &&
          !!remote &&
          !workspace?.shareView &&
          workspaceRemoteMatchesCredentials(remote, cachedCredentials),
        context: rosterContext(workspaceId),
        inventory: workspace?.shareRoster?.version,
      };
    },
    ready: (workspaceId) => {
      if (
        !sender.isDestroyed() &&
        rendererWorkspaceSessions.current(sender)?.workspaceId === workspaceId
      )
        sender.send(CHANNELS.historyNamesChanged, { workspaceId });
    },
    lookupAccounts: async (workspaceId, ids) => {
      const workspace = findWorkspace(workspaceId);
      if (!workspace?.remote || workspace.shareView) return null;
      await warmCredentialCache();
      const { credentials } = await remoteForWorkspace(workspace);
      return lookupHistoryAccounts(
        workspaceId,
        async (path) => {
          const response = await relayShareResponseWithCredentials(credentials, path, {
            method: "GET",
          });
          return { status: response.status, body: await response.json().catch(() => undefined) };
        },
        ids,
      );
    },
  });
  if (!sender.isDestroyed()) {
    historyLabelWindows.set(sender, labels);
    sender.once("destroyed", () => {
      labels.invalidate(null);
      historyLabelWindows.delete(sender);
    });
  }
  return labels;
}

const accessAcquisition = createAccessAcquisition({
  roster: (workspaceId, options) => shareRosters.requestRefresh(workspaceId, options),
  received: () => receivedShareAcquisition.refresh(),
});
const accessScopeIds = new WeakMap<object, string>();
type AccessWorkspaceOperation = {
  workspace: RegistryEntry & { attachmentId: symbol };
  signal: AbortSignal;
  assertCurrent(): void;
};
const accessOwner = createAccessOwner<AccessWorkspaceOperation>({
  scope: (operation) => {
    const context = rosterContext(operation.workspace.workspaceId) as object;
    let id = accessScopeIds.get(context);
    if (!id) {
      id = randomUUID();
      accessScopeIds.set(context, id);
    }
    return id;
  },
  assertCurrent: (operation) => operation.assertCurrent(),
  account: () =>
    cachedCredentials
      ? {
          userId: cachedCredentials.userId,
          email: cachedCredentials.email,
          relayUrl: cachedCredentials.relayUrl,
          generation: credentialCacheGeneration,
        }
      : null,
  roster: ({ workspace }) =>
    ownerAccessRoster(workspace, cachedCredentials, shareRosters.observation),
  received: () => receivedShareAcquisition.observation(),
  refresh: (operation, options) =>
    refreshAccessObservations(operation, warmCredentialCache, accessAcquisition, options),
  resolve: async (operation, ref) => {
    const workspace = operation.workspace;
    return resolveAccessObject(workspace, ref, {
      filePathForObjectId: (objectId) =>
        resolveAccessFileObject(
          workspace,
          objectId,
          (work) => withEngineAdapter(receivedShareEngine.workspaceForRegistered(workspace), work),
          operation.signal,
        ),
      locatePath: async (path, versionId) => {
        if (versionId !== null && versionId !== "main") {
          return withEngineAdapter(
            receivedShareEngine.workspaceForRegistered(workspace),
            (adapter) => locateAccessVersionPath(workspace.workspaceId, path, versionId, adapter),
          );
        }
        try {
          const located = await assertResolvedWorkspacePath({
            rootPath: workspace.rootPath,
            absolutePath: join(workspace.rootPath, path),
            spelled: path,
            label: "File path",
            access: "read",
          });
          const stat = await lstat(located.resolvedAbsolute).catch((error) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          });
          return { path: located.relative.replaceAll("\\", "/"), exists: stat !== null };
        } catch {
          return null;
        }
      },
      chatKind: (channelWireId) =>
        accessChatKind(workspace.workspaceId, channelWireId, linkedChatStoreFor(workspace)),
    });
  },
  permissions: async (operation, datasetId, after) => {
    const { workspace, signal } = operation;
    const authority = await collectionsAuthorityFor(workspace, signal);
    const page = {
      action: "permissions" as const,
      workspaceId: workspace.workspaceId,
      datasetId,
      after,
      limit: 100,
    };
    if (authority.kind === "server")
      return authority.server.data(signal, () => operation.assertCurrent()).permissions!(page);
    const { local } = authority;
    const data = createDatasetAuthorityRouter(local, {
      status: (id) => finishedTransferOf(workspace, local, id, signal),
      marker: (id) => local.transferStatus(id),
      remote: async (targetOrigin) =>
        (await movedCollectionOf(workspace, targetOrigin, signal, () => operation.assertCurrent()))
          .data,
    });
    return data.permissions!(page);
  },
});

// One formula evaluator for every open workspace. Its worker thread starts
// on the first run and stops when idle. The worker runs from the staged
// runtime, like the dataset child, because the main bundle cannot resolve
// the package's own worker file.
const automationEvaluator = createAutomationFormulaEvaluator(() =>
  createAutomationEvaluator({
    entryPath: join(resourcesBasePath(), "app-backend-runtime", "automation-worker.mjs"),
  }),
);

function collectionAutomationsOf(workspaceId: string): CollectionAutomations | undefined {
  return withWorkspaceAttachment({ workspaceId }, (lease) => lease.state.collectionAutomations);
}

// A Collection automation that wrote a moment, as History shows it.
function automationAuthor(
  workspaceId: string,
  automationId: string,
): ReturnType<typeof collectionAutomationAuthor> {
  return collectionAutomationAuthor(collectionAutomationsOf(workspaceId), automationId);
}

// Shared channels: one best-effort refresh pass over every shared
// channel this workspace has joined — push the member's local channel ops,
// pull everyone else's. Never throws (transient failures log and retry on
// the next pass); a revoked share is marked ended in the registry so it
// stops syncing while the local copy stays readable. Runs from the Chats
// IPC surface (fresh on open, prompt push after a send) and from the
// workspace's relay sync engine cadence.
//
// Concurrency: those triggers can fire together for
// the same workspace, and overlapping passes would race the per-share
// cursor/peer state in engine.db — so passes are serialized per workspace
// (queued, never dropped). Every relay request inside a pass is also bounded
// by a timeout so a hung relay can't block the awaited listChatChannels path.

interface DesktopWorkspaceAuthorityState extends DesktopChatBookmarkProjectionState {
  activity: WorkspaceActivityState;
  collectionAutomations: CollectionAutomations;
  /** This attachment's local dataset host, opened on first use and closed after the executor at disposal. */
  datasetHost: DatasetHostSlot;
  /** The Collections this computer kept before the workspace synced, as they go to its server. */
  collectionsSendUp: ReturnType<typeof createCollectionsSendUp>;
  // Takes Button presses from shared views while this computer runs the
  // workspace's schedules.
  relayedPresses: RelayedPressHost;
  shareMountCommands: ReturnType<typeof createShareMountCommandsFor>;
  shareViewFiles: ShareViewFilesState;
  operationLanes: Map<string, Promise<void>>;
  sharedChannelSyncCursor: string | null;
  agentIntegration: AgentIntegrationState;
  linkedChatStore: DesktopLinkedChatStore | null;
  agentDispatchStoreHandle: LiveAgentDispatchStoreHandle | null;
  dispatchAgentRunId: string | null;
  dispatchSync: Promise<boolean> | null;
  retainedActivity: boolean;
  // Background work (a dispatch run, a schedule run) using the activity now.
  backgroundHolds: number;
  activityOpening: Promise<SyncStatusResult> | null;
  activityClosing: Promise<void> | null;
  activityBootstrap: {
    entry: object;
    capture: object | null;
  } | null;
  outageTypingRecoveredForEntry: object | null;
  pendingCliRunMessageLinks: Set<string>;
  lastEngineStoreRebuildResult: RebuildEngineStoreResult | null;
}

type DesktopWorkspaceAuthorityLease = WorkspaceAuthorityLease<
  RegistryEntry,
  DesktopWorkspaceAuthorityState
>;

async function noteFileBytes(rootPath: string, path: string): Promise<number | null> {
  try {
    const info = await lstat((await resolveWorkspaceFile(rootPath, path, "read")).realTarget);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

type DesktopWorkspaceOperation = WorkspaceAuthorityOperation<
  RegistryEntry,
  DesktopWorkspaceAuthorityState
>;

function createDesktopWorkspaceAuthorityState(
  binding: WorkspaceAuthorityBinding<RegistryEntry>,
): DesktopWorkspaceAuthorityState {
  const datasetHost: DatasetHostSlot = { pending: null };
  const collectionAutomations = createCollectionAutomationsFor(binding, datasetHost);
  automationScheduler.add(
    binding.workspaceId,
    collectionAutomations,
    workspaceHosts.open(binding.workspaceId),
  );
  return {
    activity: new WorkspaceActivityState(),
    collectionAutomations,
    datasetHost,
    relayedPresses: createRelayedPressHostFor(binding.workspaceId),
    shareMountCommands: createShareMountCommandsFor(binding),
    shareViewFiles: new ShareViewFilesState(),
    operationLanes: new Map(),
    sharedChannelSyncCursor: null,
    bookmarkProjectionPending: false,
    bookmarkProjectionRunning: false,
    agentIntegration: new AgentIntegrationState(),
    linkedChatStore: null,
    agentDispatchStoreHandle: null,
    dispatchAgentRunId: null,
    dispatchSync: null,
    retainedActivity: false,
    backgroundHolds: 0,
    activityOpening: null,
    activityClosing: null,
    activityBootstrap: null,
    outageTypingRecoveredForEntry: null,
    pendingCliRunMessageLinks: new Set(),
    lastEngineStoreRebuildResult: null,
    collectionsSendUp: collectionsSendUpFor(binding),
  };
}

type PhysicalRelayWorkspace = Pick<RegistryEntry, "workspaceId" | "rootPath" | "shareMounts"> & {
  attachmentId: symbol;
};

function workspaceSessionTargetForPhysicalWorkspace(
  targetWorkspaceId: string,
  workspace: PhysicalRelayWorkspace,
): string | EngineWorkspace {
  if (targetWorkspaceId !== workspace.workspaceId) return targetWorkspaceId;
  return {
    workspaceId: workspace.workspaceId,
    rootPath: workspace.rootPath,
    attachmentId: workspace.attachmentId,
  };
}

function relayCloseTargetsForPhysicalWorkspace(
  workspace: PhysicalRelayWorkspace,
): Array<string | EngineWorkspace> {
  const mountStoreWorkspaceIds = new Set(
    storedShareMounts(workspace).map((mount) =>
      mountStoreWorkspaceIdFor(workspace.workspaceId, mount.shareId),
    ),
  );
  return [
    workspaceSessionTargetForPhysicalWorkspace(workspace.workspaceId, workspace),
    ...mountStoreWorkspaceIds,
  ];
}

let appViews:
  | ReturnType<typeof registerAppViews<DesktopRendererWorkspaceOperation["workspace"]>>
  | undefined;
let browserViews: ReturnType<typeof registerBrowserViews> | undefined;
const workspaceAuthorities = createWorkspaceAuthorityOwner({
  findWorkspace,
  canonicalizeRoot: (rootPath) => realpathSync.native(rootPath),
  rootIdentity: (rootPath) => folderIdentitySync(rootPath),
  createState: (binding) => {
    const state = createDesktopWorkspaceAuthorityState(binding);
    setImmediate(() => chatWakes.resume());
    return state;
  },
  disposeState: async (state, binding, workspaceAtDisposal) => {
    await backgroundLiveStart.drop(binding.workspaceId);
    await appViews?.closeWorkspace(binding.workspaceId);
    browserViews?.closeWorkspace(binding.workspaceId);
    forgetWorkspacePresentation(binding.workspaceId);
    phoneAppSender?.close(binding.workspaceId);
    const physicalWorkspace = {
      ...workspaceAtDisposal,
      rootPath: binding.canonicalRootPath,
      attachmentId: binding.attachmentId,
    };
    const relayCloseTargets = relayCloseTargetsForPhysicalWorkspace(physicalWorkspace);
    shareRosters.close(binding.workspaceId);
    invalidateHistoryLabels(binding.workspaceId);
    rosterContexts.delete(binding.workspaceId);
    automationScheduler.remove(binding.workspaceId);
    automationHosts.close(binding.workspaceId);
    workspaceHosts.close(binding.workspaceId);
    pressWindows.forget(binding.workspaceId);
    state.relayedPresses.stop();
    state.activityBootstrap = null;
    state.outageTypingRecoveredForEntry = null;
    workspaceFileListings.invalidate({ workspaceId: binding.workspaceId });
    await closeActivityFirst(
      () =>
        workspaceActivity.close(physicalWorkspace, state.activity, {
          expectedRootPath: binding.canonicalRootPath,
          preserveStatus: false,
        }),
      () => [
        // The executor hands its held dataset claims back before the host closes.
        state.collectionAutomations
          .dispose()
          .finally(() => closeLocalDatasetHost(state.datasetHost)),
        state.linkedChatStore?.close() ?? Promise.resolve(),
        state.agentDispatchStoreHandle?.close() ?? Promise.resolve(),
        Promise.resolve().then(() => agentIntegration.disposeState(state.agentIntegration)),
        ...relayCloseTargets.map((target) => closeRelayTransportWorkspace(target)),
        engineYDocSessionIpc.retireAuthority(binding.attachmentId),
      ],
    );
  },
});
function requireWorkspaceAuthority(workspaceId: string): DesktopWorkspaceAuthorityLease {
  return workspaceAuthorities.acquire(workspaceId);
}

function withPhysicalWorkspaceOperation<Result>(
  workspaceId: string,
  work: (operation: DesktopWorkspaceOperation) => Result | Promise<Result>,
): Promise<Result> {
  return workspaceAuthorities.withOperation(workspaceId, work);
}

// An agent's call into Collections, app publication or app responses: the
// operation the socket admitted it to, and the key its pending work goes by.
type AgentCaller = {
  readonly key: string;
  readonly operation: DesktopWorkspaceOperation;
  /** A Room agent's call. */
  readonly room?: true;
};

// An agent's call runs in its admitted operation, never in another workspace.
async function inAdmittedOperation<Result>(
  caller: AgentCaller,
  workspaceId: string,
  work: (operation: DesktopWorkspaceOperation) => Promise<Result>,
): Promise<Result> {
  if (caller.operation.workspace.workspaceId !== workspaceId)
    throw new Error("This workspace changed while this ran. Try again.");
  return work(caller.operation);
}

type DesktopRendererWorkspaceOperation = ExactRendererWorkspaceOperation<
  DesktopWorkspaceOperation["workspace"],
  DesktopWorkspaceAuthorityState,
  NonNullable<ReturnType<RendererWorkspaceSessionOwner<WebContents>["current"]>>
>;

type DesktopWorkspaceAuthorityBinding = WorkspaceAuthorityBinding<RegistryEntry>;

function physicalWorkspaceRegistration(workspace: RegistryEntry) {
  return {
    persist: () => registerWorkspace(workspace),
    rollback: () => {
      const current = findWorkspace(workspace.workspaceId);
      if (!current) return;
      if (current.rootPath !== workspace.rootPath) {
        throw new Error("The workspace registry binding changed before registration rollback.");
      }
      removeWorkspace(workspace.workspaceId);
    },
  };
}

// Register, then tell every window: a workspace created or attached from the
// manager window must show up in the other windows' switchers at once.
function registerPhysicalWorkspace(workspace: RegistryEntry): DesktopWorkspaceAuthorityBinding {
  const binding = workspaceAuthorities.registerBinding(
    workspace,
    physicalWorkspaceRegistration(workspace),
  );
  notifyRenderer();
  return binding;
}

function registerReservedPhysicalWorkspace(
  reservation: WorkspaceAuthorityReservation,
  workspace: RegistryEntry,
): DesktopWorkspaceAuthorityBinding {
  const binding = workspaceAuthorities.registerReservedBinding(
    reservation,
    workspace,
    physicalWorkspaceRegistration(workspace),
  );
  notifyRenderer();
  return binding;
}

async function removeWorkspaceSecrets(workspaceId: string): Promise<void> {
  const [secrets, approvals] = await Promise.allSettled([
    localWorkspaceSecrets().clearWorkspace(workspaceId),
    localHttpApprovals().clearWorkspace(workspaceId),
  ]);
  if (secrets.status === "rejected") throw secrets.reason;
  if (approvals.status === "rejected") throw approvals.reason;
}

let cachedSetAsideDrafts: ReturnType<typeof setAsideDraftFiles> | null = null;
function setAsideDrafts() {
  cachedSetAsideDrafts ??= setAsideDraftFiles(join(stateDir(), "set-aside-drafts"), (change) => {
    for (const window of BrowserWindow.getAllWindows())
      if (desktopWindows.showsNotices(window))
        sendIfOpen(window, CHANNELS.setAsideDraftChanged, change);
  });
  return cachedSetAsideDrafts;
}

const keptTypingRemoval = createKeptTypingRemoval({
  liveDraftDirectory: () => join(stateDir(), "live-draft-recovery"),
  setAsideDrafts,
  flushTyping: flushTypingCheckpoints,
  hasSecrets: (workspaceId) => localWorkspaceSecrets().hasSaved(workspaceId),
  ask: async ({ typing, secrets }) => {
    const answer = await showMessageBox({
      type: "warning",
      title: "Remove this workspace from the list?",
      message: `This workspace has ${[typing && "typing waiting to recover", secrets && "secrets saved on this computer"].filter(Boolean).join(" and ")}.`,
      detail: secrets
        ? "Removing it deletes them from this computer. The folder stays. This cannot be undone."
        : "Removing it deletes its kept copies from dohc. The folder stays. This cannot be undone.",
      buttons: ["Remove from list", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    });
    return answer.response === 0;
  },
});

const removePhysicalWorkspace = createPhysicalWorkspaceRemoval({
  retireBinding: (binding, retirement) => workspaceAuthorities.retireBinding(binding, retirement),
  removeSecrets: removeWorkspaceSecrets,
  findWorkspace,
  removeWorkspace: (workspaceId) => {
    removeWorkspace(workspaceId);
    // The declarations ledger still names it under its account, so the next publish withdraws it there.
    void chatWakes.runnersChanged();
    // Every removal comes through here, a forgotten workspace and a join that
    // was undone alike. Forwarding lets the workspace go and files nothing after.
    cachedAgentThreads?.unwatch(workspaceId);
    cachedAgentThreads?.canvasLinksChanged();
    void cachedThreadWaits?.look();
    forwardProblems.delete(workspaceId);
    chatDispatchNotices.clear(workspaceId, "forward-stuck");
    privateCopyReviews.forget(workspaceId);
    actionApprovals.forget(workspaceId);
  },
  confirmRemoval: keptTypingRemoval.confirmRemoval,
  removeDrafts: keptTypingRemoval.removeDrafts,
  onError: (workspaceId, error) =>
    console.warn(
      `[desktop] Could not remove recovery records for workspace "${workspaceId}":`,
      error,
    ),
});

// What the server says now about a copy that looks ended. Only the grant's own
// route proves an end: it answers a removed grant with its own code, so a
// proxy's 404 or another account's refusal never reads as one.
async function endedShareStanding(
  workspaceId: string,
  view: ShareViewIdentity,
): Promise<ShareStanding> {
  await warmCredentialCache().catch(() => undefined);
  const credentials = cachedCredentials;
  if (!joinedByAccount(view, credentials)) return "unknown";
  try {
    await fetchShareViewAccess({
      relay: { baseUrl: credentials.relayUrl, token: credentials.token },
      shareId: view.shareId,
      signal: AbortSignal.timeout(RELAY_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    return error instanceof ShareUnavailableError ? "removed" : "unknown";
  }
  // The copy still says it ended, so let it find the share again.
  void recheckRemovedShares(workspaceId).catch((error: unknown) =>
    console.warn(`[desktop] share removal recheck for ${workspaceId}:`, error),
  );
  return "open";
}

// Forget: close every handle the app holds on the workspace and drop its
// registry row. The folder is untouched; opening it again re-adopts the
// manifest and its identity, and a share view's folder opens as that share.
const forgetWorkspace = createWorkspaceForget({
  currentBinding: (workspaceId) => workspaceAuthorities.currentBinding(workspaceId),
  findWorkspace,
  removePhysicalWorkspace,
  forgottenShareViews,
  shareStanding: endedShareStanding,
  removeSecrets: removeWorkspaceSecrets,
  clearNotices: (workspaceId) => chatDispatchNotices.clearWorkspace(workspaceId),
  notifyRenderer,
});

// A copy whose share or membership ended. Its window and the CLI share these.
const endedCopies = createEndedCopies({
  findWorkspace,
  listWorkspaces,
  shareStanding: endedShareStanding,
  folderIdentity: (workspace) =>
    movableWorkspaceFolder({ ...workspace, homeDir: effectiveHome(), stateDir: stateDir() }),
  isInside: isInsideOrUnknown,
  unsentFiles: (workspace) => endedCopyUnsentFiles(workspace),
  hasTyping: async (workspaceId) => {
    await flushTypingCheckpoints(workspaceId);
    return hasWorkspaceLiveDrafts(join(stateDir(), "live-draft-recovery"), workspaceId);
  },
  hasSecrets: (workspaceId) => localWorkspaceSecrets().hasSaved(workspaceId),
  removeSecrets: removeWorkspaceSecrets,
  setShareView: setWorkspaceShareView,
  currentBinding: (workspaceId) => workspaceAuthorities.currentBinding(workspaceId),
  removePhysicalWorkspace,
  forgottenShareViews,
  trashItem: (path) => shell.trashItem(path),
  removed: (workspaceId) => {
    chatDispatchNotices.clearWorkspace(workspaceId);
    notifyNoticesChanged();
    refreshNativeWorkspaceSurfaces();
    notifyRenderer();
  },
  logError: (message, error) => console.warn(message, error),
});

// What waits for a person is answered in the workspace's window.
async function showWhereToAnswer(workspaceId: string): Promise<void> {
  const shows = (window: BrowserWindow) =>
    windowShowsWorkspace(
      rendererWorkspaceSessions.current(window.webContents),
      workspaceId,
      workspaceAuthorities,
    );
  const window = workspaceWindows.answering().find(shows);
  if (window) {
    // Someone may be typing somewhere else, so an open window only asks to
    // be seen. A new one comes to the front, where no key press can approve.
    if (!window.isFocused()) window.flashFrame(true);
    return;
  }
  const entry = findWorkspace(workspaceId);
  if (!entry) throw new Error("This workspace isn't on dohc's list.");
  await desktopWindows.openWorkspaceInWindow(workspaceSummaryFor(entry), shows);
}
const privateCopyReviews = createPrivateCopyReviews({
  changed: (workspaceId) => windowEmit.privateCopyReviewsChanged({ workspaceId }),
  show: showWhereToAnswer,
  report: (error) => console.error("[desktop] private copy merge:", error),
});
const actionApprovals = createActionApprovals({
  changed: (workspaceId) => windowEmit.actionRequestsChanged({ workspaceId }),
  show: showWhereToAnswer,
});

// Private copies of this computer's workspaces. dohc copy runs them.
const privateCopies = createPrivateCopies({
  file: () => join(stateDir(), "private-copies.json"),
  workspaceName: (workspaceId) => {
    const entry = findWorkspace(workspaceId);
    return entry ? basename(entry.rootPath) : null;
  },
  workspaceRoots: () => listWorkspaces().map((entry) => entry.rootPath),
  workspace: async (workspaceId) => {
    const entry = findWorkspace(workspaceId);
    if (!entry)
      throw new WorkspaceCopyStoppedError(
        "This copy's workspace isn't on dohc's list. Open its folder in dohc, then try again.",
      );
    if (shareViewIsPresent(entry.shareView))
      throw new WorkspaceCopyStoppedError("Only the owner of this workspace can copy it.");
    if (entry.joinBootstrapPending)
      throw new WorkspaceCopyStoppedError(
        "This workspace hasn't finished its first sync, so it isn't all here to copy.",
      );
    const { workspace } = await requireEngineCapture(entry, "Versions");
    const read = async <T>(work: (engine: VersionedLiveAdapter) => Promise<T>): Promise<T> => {
      const answer = await withEngineAdapter(workspace, async (adapter) => ({
        value: await work(adapter),
      }));
      if (!answer) throw new Error("dohc could not read this workspace. Restart dohc.");
      return answer.value;
    };
    const active = await read((adapter) => adapter.getActiveVersion({ workspaceId }));
    if (active && active.id !== "main")
      throw new WorkspaceCopyStoppedError(
        "Private copies work with Main. Switch the workspace to Main, then try again.",
      );
    return {
      workspaceId,
      name: basename(workspace.rootPath),
      rootPath: workspace.rootPath,
      read,
      collections: async () => {
        const { signal } = new AbortController();
        const stored = await localDatasetStoreExists(workspace.rootPath);
        const synced = collectionsServer(entry) !== null;
        // Says when records should be here, such as after their store was lost.
        if (!stored && !synced)
          await admitCollectionsStore(
            workspace.rootPath,
            workspaceId,
            collectionsHolderCheck(workspaceId),
          );
        return {
          local: stored ? await localDatasetHostFor(workspace, signal) : null,
          synced,
          server: (datasetId) => keptServerCollection(entry, datasetId, signal),
        };
      },
      write: (approved) =>
        withPhysicalWorkspaceOperation(workspaceId, (operation) =>
          workspaceVersions.mergeCopy(operation, approved),
        ),
    };
  },
  // Beside dohc's own folder, never in it: that folder can be a workspace.
  copiesHome: () => join(effectiveHome(), "dohc-copies"),
  stateDir,
  createFolder: async (rootPath) =>
    (
      await createWorkspaceFolderWithFreshness({
        rootPath,
        homeDir: effectiveHome(),
        stateDir: stateDir(),
        computer: thisComputer(),
        kind: "personal",
        newFolderOnly: true,
      })
    ).workspace,
  copyFolder: (copy) =>
    movableWorkspaceFolder({ ...copy, homeDir: effectiveHome(), stateDir: stateDir() }),
  openFolder: async ({ workspaceId, rootPath }, work) => {
    await desktopEngine.startup;
    const sessions = desktopEngine.sessions;
    if (!sessions) throw new Error("dohc could not open the copy. Restart dohc.");
    const folder = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
    try {
      return await sessions.run(folder, (binding) =>
        work(new VersionedLiveAdapter(binding.client, binding.workspace, { workspaceId }), folder),
      );
    } finally {
      await sessions.closeWorkspace(folder);
    }
  },
  reviews: privateCopyReviews,
  person: localPerson,
  trashItem: (path) => shell.trashItem(path),
  now: Date.now,
});

// The files of an ended copy its share may not hold: deliveries the server
// never confirmed, what earlier steps recorded, and files on disk that differ
// from the copy's store. Every read leaves the copy as it is.
async function endedCopyUnsentFiles(listed: RegistryEntry): Promise<UnsentFiles> {
  const view = listed.shareView!;
  const reported = [...(view.unsavedPaths ?? []), ...(view.unconfirmedChanges?.paths ?? [])];
  let complete = view.unsavedPaths !== null && view.unconfirmedChanges?.unchecked !== true;
  let stored: StoredCopyFile[] | null = null;
  try {
    await desktopEngine.startup;
    await withPhysicalWorkspaceOperation(listed.workspaceId, async ({ workspace }) => {
      const grantedSelector = recordedShareSelector(view.grantedSelector);
      if (!grantedSelector) throw new Error("This copy's share record is damaged.");
      const { workspaceId, rootPath, attachmentId } = workspace;
      const store = receivedShareEngine.storeFor({
        engineWorkspaceId: workspaceId,
        rootPath,
        attachmentId,
      });
      // A copy keeps its files on main, even when the share was of a saved version.
      stored = await store.listTextFileMetadata({ workspaceId, versionId: "main" });
      const [unconfirmed, debt] = await Promise.all([
        store.listUnconfirmedSharePaths({
          workspaceId,
          shareId: view.shareId,
          grantedSelector: { ...grantedSelector, versionId: null },
        }),
        readSharedViewProjectionDebt(rootPath, view.shareId),
      ]);
      reported.push(...unconfirmed.paths, ...debt.pendingPaths, ...debt.collisionPaths);
      if (unconfirmed.unchecked || debt.pullInFlight) complete = false;
    });
  } catch (error) {
    console.warn("[desktop] could not read an ended copy's records", error);
    complete = false;
  }
  const files = await findUnsentFiles({ rootPath: listed.rootPath, stored, reported });
  return { ...files, complete: complete && files.complete };
}

const createJoinedWorkspace = createJoinedWorkspaceRunner({
  canonicalizeRoot: canonicalWorkspaceRoot,
  reserve: (input) => workspaceAuthorities.reserveBinding(input),
  createFolder: (input) =>
    createWorkspaceFolder({
      ...input,
      homeDir: effectiveHome(),
      stateDir: stateDir(),
      computer: thisComputer(),
    }),
  register: registerReservedPhysicalWorkspace,
  // Notices then offers the typing the failed join kept.
  remove: async (binding, cleanup) => {
    await removePhysicalWorkspace(binding, cleanup, undefined, { keepLocalData: true });
    notifyNoticesChanged();
  },
  release: (reservation, cleanup) => workspaceAuthorities.releaseReservation(reservation, cleanup),
  closeRelay: (workspaceId) => closeRelayTransportWorkspace(workspaceId),
  rollbackComplete: () => {
    refreshNativeWorkspaceSurfaces();
    notifyRenderer();
  },
  unkeptTyping: async (workspaceId) => {
    await flushTypingCheckpoints(workspaceId).catch(() => undefined);
    return [...(typingRecoveryFailures.get(workspaceId)?.values() ?? [])].flatMap((failure) =>
      failure.kind === "checkpoint" ? [failure.path] : [],
    );
  },
  logError: (message, error) => console.error(message, error),
});

const {
  presencePollRegistry,
  presenceMutationOwner,
  presenceRelayTransportForScope,
  registerPresenceIpcHandlers,
} = createPresenceIpc<WebContents>({
  warmCredentialCache,
  currentCredentials: () => cachedCredentials,
  normalizeServerUrl,
  findWorkspace,
});
const relayShareDiscussionActivityPolls = createPresencePollRegistry();

const desktopChatBookmarks = createDesktopChatBookmarks({
  findWorkspace,
  requireWorkspaceAuthority,
  canonicalWorkspaceFor,
  linkedChatStoreFor,
  warmCredentialCache,
  localUserId,
  sharedViewOf,
  filesWritten: (workspaceId, paths) => notifyRenderer({ workspaceId, paths }),
  activity: {
    listOpenWorkspaceIds: () => activity.listOpenWorkspaceIds(),
    engineCaptureFor: (workspaceId, rootPath) => activity.engineCaptureFor(workspaceId, rootPath),
  },
});
const { queueChatBookmarkProjection, projectPendingChatBookmarks } = desktopChatBookmarks;

const {
  runWorkspaceSharedChannelPass,
  syncWorkspaceSharedChannels,
  syncSharedChannelsForChatTarget,
  syncRendererWorkspaceSharedChannels,
} = createDesktopSharedChannelSync<
  DesktopWorkspaceAuthorityState,
  DesktopRendererWorkspaceOperation
>({
  workspaceAuthorities,
  findWorkspace,
  warmCredentialCache,
  currentCredentialGeneration: () => credentialCacheGeneration,
  currentCredentials: () => cachedCredentials,
  normalizeServerUrl,
  receivedShareEngine: {
    relayForRegistered: (workspace) => receivedShareEngine.relayForRegistered(workspace),
  },
  updateWorkspaceSharedChannels,
  notifyRenderer,
  projectPendingChatBookmarksAfterPull: projectPendingChatBookmarks,
  linkedChatStoreFor,
  recheckRemovedShares,
});

// The copyable MCP launch config for a workspace. The user's AI tool spawns the
// dohc MCP stdio server with these args; --workspace scopes every tool to this
// root (path containment), --home points it at the desktop registry/state dir.
// The command comes from resolveDohcMcpCommand: a packaged install's own
// shipped cli-bin launcher by absolute path, the workspace bin `dohc-mcp` in
// dev, with DOHC_MCP_COMMAND as the explicit override.
// The MCP profile a workspace hands out: `null` for a workspace this
// machine owns, and the share's level for a share view.
//
// The two questions compose, and in this order. PRESENCE decides whether a
// share profile applies at all — a marker whose value was lost is still a
// share view, and reading it as an ordinary workspace would hand out the full
// write-capable server. Readability only decides how much the profile opens,
// so a present marker with no readable grant or identity falls to `view`,
// which registers no write tools at all.
function mcpShareAccessOf(shareView: unknown): ShareAccess | null {
  const scope = shareViewWriteScopeOf(shareView, cachedCredentials);
  return scope === null ? null : (scope.access ?? "view");
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MCP_LAUNCHER_UNAVAILABLE_MESSAGE =
  "dohc could not prepare its MCP launcher. Restart dohc to try again.";
const MCP_TEMPORARY_COPY_MESSAGE =
  "dohc is running from a disk image or a temporary copy. Move dohc to Applications, then open it again.";

async function mcpConfigFor(
  rootPath: string,
  shareAccess: ShareAccess | null,
): Promise<McpConfigResult> {
  const launch = resolveDohcMcpLaunch({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    devResourcesPath: resourcesBasePath(),
    linuxStableCliBinDir: await linuxStableCliBinDir(),
  });
  if (launch === null) {
    return {
      unavailable: true,
      message:
        process.platform === "darwin" && isTemporaryMacAppPath(process.resourcesPath)
          ? MCP_TEMPORARY_COPY_MESSAGE
          : MCP_LAUNCHER_UNAVAILABLE_MESSAGE,
    };
  }
  const workspacePath = resolve(rootPath);
  const home = stateDir();
  const args = [...launch.args, "--workspace", workspacePath, "--home", home];
  if (shareAccess) args.push("--share-access", shareAccess);
  return {
    command: launch.command,
    args,
    workspacePath,
    home,
  };
}

// Test-only sync timing seams (hermetic E2E: the offline-rejoin spec cannot
// wait out production backoff). Ignored outside DOHC_DESKTOP_TEST like every
// other DOHC_TEST_* seam.
function testSyncTimingOverrides(): {
  debounceMs?: number;
  initialBackoffMs?: number;
} {
  if (process.env.DOHC_DESKTOP_TEST !== "1" || app.isPackaged) return {};
  const debounce = Number(process.env.DOHC_TEST_SYNC_DEBOUNCE_MS);
  const backoff = Number(process.env.DOHC_TEST_SYNC_BACKOFF_MS);
  return {
    ...(Number.isFinite(debounce) && debounce > 0 ? { debounceMs: debounce } : {}),
    ...(Number.isFinite(backoff) && backoff > 0 ? { initialBackoffMs: backoff } : {}),
  };
}

// Test-only network-share seam: every workspace reads as on a network
// share, so its notice can be seen on any computer.
function testNetworkShare(): boolean {
  return (
    process.env.DOHC_DESKTOP_TEST === "1" &&
    !app.isPackaged &&
    process.env.DOHC_TEST_NETWORK_SHARE === "1"
  );
}

function testCloudSyncFolder(): { service: string | null } | null {
  if (process.env.DOHC_DESKTOP_TEST !== "1" || app.isPackaged) return null;
  const raw = process.env.DOHC_TEST_CLOUD_SYNC_FOLDER?.trim();
  if (!raw) return null;
  return { service: raw === "1" ? null : raw };
}

const cloudSyncConfirmations = createCloudSyncConfirmationTracker({
  filePath: () => join(stateDir(), "confirmed-cloud-sync-folders.json"),
});

function testCaptureSeams(): {
  capture: { settleDebounceMs?: number; openSettleGate?: () => Promise<void> };
  beforeTypingImport?: () => Promise<void>;
  typingSessionRegistered?: () => Promise<void>;
} {
  if (process.env.DOHC_DESKTOP_TEST !== "1" || app.isPackaged) return { capture: {} };
  const debounce = Number(process.env.DOHC_TEST_YDOC_SETTLE_DEBOUNCE_MS);
  const gate = process.env.DOHC_TEST_YDOC_OPEN_SETTLE_GATE;
  const importGate = process.env.DOHC_TEST_TYPING_IMPORT_GATE;
  return {
    capture: {
      ...(Number.isFinite(debounce) && debounce > 0 ? { settleDebounceMs: debounce } : {}),
      ...(gate
        ? {
            openSettleGate: async () => {
              while (existsSync(gate)) {
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
            },
          }
        : {}),
    },
    ...(importGate
      ? {
          beforeTypingImport: async () => {
            if (!existsSync(importGate)) return;
            await writeFile(importGate + ".waiting", "waiting");
            await new Promise<void>((resolve, reject) => {
              const watcher = watch(dirname(importGate), () => {
                if (!existsSync(importGate)) {
                  watcher.close();
                  resolve();
                }
              });
              watcher.on("error", (error) => {
                watcher.close();
                reject(error);
              });
              if (!existsSync(importGate)) {
                watcher.close();
                resolve();
              }
            });
          },
          typingSessionRegistered: async () => {
            if (existsSync(importGate)) await writeFile(importGate + ".opened", "registered");
          },
        }
      : {}),
  };
}

function relayClientForWorkspace(input: {
  workspaceId: string;
  rootPath: string;
  accountId: string;
  attachmentId?: symbol;
  relay: Pick<SyncRelayConnection, "baseUrl" | "token">;
}): EngineRelayWorkspaceClient {
  if (!desktopEngine.relayClient) {
    throw new Error("Rust engine relay client is unavailable.");
  }
  return desktopEngine.relayClient.bind(input);
}

const scheduleShareLabelRefresh = createOwnerShareLabelRefresh((error) =>
  console.error("[desktop] share label refresh failed", error),
);

function engineForWorkspace(
  workspace: { workspaceId: string; rootPath: string; attachmentId?: symbol },
  capture: WorkspaceEngineCapture | null,
  engineOptions: { joinBootstrap?: boolean } = {},
) {
  const entry = findWorkspace(workspace.workspaceId);
  if (entry?.joinBootstrapPending && !engineOptions.joinBootstrap) return null;
  const remote = entry?.remote;
  const credentials = cachedCredentials;
  if (!remote || !credentials) return null;
  if (!capture || !credentials.relayUrl) return null;
  if (!workspace.attachmentId) {
    throw new Error("Open this workspace again to start sync.");
  }
  // Only sync when the session belongs to the server this workspace is bound
  // to; a mismatch keeps it local-only (no token leak, no mass-delete).
  if (!workspaceRemoteMatchesCredentials(remote, credentials)) return null;
  const relay = {
    baseUrl: credentials.relayUrl,
    token: credentials.token,
  };
  const daemonRelay = relayClientForWorkspace({
    workspaceId: workspace.workspaceId,
    rootPath: workspace.rootPath,
    accountId: credentials.userId,
    attachmentId: workspace.attachmentId,
    relay,
  });
  // The files a home's first download has written, until that pull finishes.
  let downloaded = engineOptions.joinBootstrap ? new Set<string>() : null;
  const refreshShareLabels = () =>
    scheduleShareLabelRefresh(workspace.workspaceId, () => {
      let groups: Promise<Map<string, string>> | undefined;
      return refreshOwnerShareLabels({
        workspaceId: workspace.workspaceId,
        list: async () => {
          const listing = await relayShareJsonWithCredentials<{
            granted: Array<{
              shareId: string;
              workspaceId: string;
              selector: unknown;
              subjectName?: string | null;
              revokedAtMs?: number | null;
              status?: string;
            }>;
          }>(credentials, "/sync/shares");
          let cursor: string | undefined;
          do {
            const page = await relayShareJsonWithCredentials<{
              links: Array<{
                shareId: string;
                selector: unknown;
                subjectName?: string | null;
                revokedAtMs?: number | null;
                status?: string;
              }>;
              nextCursor?: string;
            }>(
              credentials,
              `/sync/${encodeURIComponent(workspace.workspaceId)}/shares/links${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
            );
            listing.granted.push(
              ...page.links.map((row) => ({ ...row, workspaceId: workspace.workspaceId })),
            );
            cursor = page.nextCursor;
          } while (cursor);
          return listing;
        },
        labels: (selector) =>
          labelsForOwnerShare(workspace, credentials, selector, {
            refresh: true,
            groupNames: () => (groups ??= ownerGroupNames(workspace)),
          }),
        update: (shareId, labels) =>
          relayShareJsonWithCredentials(
            credentials,
            `/sync/shares/${encodeURIComponent(shareId)}`,
            { method: "PUT", body: JSON.stringify(labels) },
          ),
        changed: () => shareRosters.sharesChanged(workspace.workspaceId),
      });
    });
  return createRelaySyncEngine({
    rootDir: workspace.rootPath,
    relay,
    operations: {
      // Turning sync on already claimed this workspace.
      claim: async () => {
        await assertServerKeepsWorkspace((signal) =>
          probeRelayWorkspace({ workspaceId: workspace.workspaceId, relay, signal }),
        );
        await daemonRelay.claim();
      },
      push: () => daemonRelay.push(),
      // Each page's files, once written, go to the Collection automation
      // executor: a pull need not leave a watcher batch.
      pull: async (runBatch, filesArriving) => {
        try {
          const pulled = await daemonRelay.pull(
            (apply) =>
              runBatch((materializePage) =>
                apply(async (changed) => {
                  await materializePage(changed);
                  if (downloaded) {
                    for (const { path, operation } of changed) {
                      if (operation === "delete") downloaded.delete(path);
                      else downloaded.add(path);
                    }
                    windowEmit.homeDownloadProgress({
                      workspaceId: workspace.workspaceId,
                      files: downloaded.size,
                    });
                  }
                  await withWorkspaceAttachmentAsync(workspace, (lease) =>
                    workspaceActivity.handlePulledPaths(
                      lease.state.activity,
                      changed.map((change) => change.path),
                    ),
                  ).catch((error) =>
                    console.error(
                      `[desktop] reload pulled file consumers for ${workspace.workspaceId}:`,
                      error,
                    ),
                  );
                }),
              ),
            filesArriving,
          );
          downloaded = null;
          return pulled;
        } finally {
          withWorkspaceAttachment(workspace, (lease) =>
            workspaceActivity.pullFinished(lease.state.activity),
          );
        }
      },
      recoverOrigin: () => daemonRelay.recoverOrigin(),
    },
    // Workspace activity keeps the Collections wait, so it outlasts this
    // engine when the person signs out.
    afterPass: async ({ failed }) => {
      const collections =
        withWorkspaceAttachment(workspace, (lease) =>
          workspaceActivity.syncPassEnded(
            canonicalWorkspaceFor(lease),
            lease.state.activity,
            failed,
            () => daemonRelay.collectionsWaiting(),
          ),
        ) ?? Promise.resolve(false);
      const notSent = failed
        ? false
        : notSentWhileOpen.read(workspace.workspaceId, () => daemonRelay.firstExportsHeldOpen());
      const passphrase =
        withWorkspaceAttachment(workspace, (lease) =>
          workspaceActivity.checkProtectedFiles(
            canonicalWorkspaceFor(lease),
            lease.state.activity,
            () =>
              readProtectedFilesNeed(
                workspace.rootPath,
                () =>
                  readWorkspaceSecretState(
                    receivedShareEngine.workspaceForRegistered(canonicalWorkspaceFor(lease)),
                    requireEngineSessions(),
                  ),
                failed ? null : daemonRelay,
              ),
          ),
        ) ?? false;
      const [collectionsChanged, notSentChanged, passphraseChanged] = await Promise.all([
        collections,
        notSent,
        passphrase,
      ]);
      return collectionsChanged || notSentChanged || passphraseChanged;
    },
    capture,
    onChange: createRelayOnChange(workspace),
    // Joined shared channels refresh on the same cadence as the
    // workspace's own sync (best-effort; never fails the pass).
    syncSharedChannels: async () => {
      const outcome = await withWorkspaceAttachmentAsync(workspace, () =>
        runWorkspaceSharedChannelPass(workspace.workspaceId),
      );
      if (outcome.changed)
        void collectionAutomationsOf(workspace.workspaceId)?.groupMessagesArrived();
      return outcome.changed;
    },
    pagePulled: (paths) => {
      const syncedNotes = syncedNotePaths(paths);
      if (syncedNotes.length > 0) backgroundLiveStart.pulled(workspace.workspaceId, syncedNotes);
    },
    // A replicated chat message can mark a live bookmark pending without
    // touching the file watcher. Project immediately after the pull commits;
    // the periodic worker remains only a crash/retry backstop.
    afterSuccessfulPull: ({ recovered, applied, uploadRefused }) => {
      void roomRosters.pulled(workspace.workspaceId, recovered, applied);
      if (applied) {
        notifyRenderer({ workspaceId: workspace.workspaceId, chatChanged: true });
        ownerDatasetCopies.stir(workspace.workspaceId);
      }
      // Work that uploads waits for room on the server. Trying it now would
      // start another pass, and that pass would end here again.
      if (!uploadRefused) backgroundLiveStart.retry(workspace.workspaceId);
      // A deferred wake's message or decision may have arrived. An empty pull brought nothing to wait for.
      void chatWakes.pulled({ applied, recovered });
      void noticeStore().sync();
      if (recovered) receivedShareAcquisition.relayAnswered();
      if (!uploadRefused) void workspaceShareMoves?.synced(workspace.workspaceId, recovered);
      refreshShareLabels();
      automationHosts.relayAnswered(workspace.workspaceId);
      collectionAutomationsOf(workspace.workspaceId)?.relayAnswered();
      void collectionAutomationsOf(workspace.workspaceId)?.groupMessagesArrived();
      // The relay answers again, so this computer may be the host again.
      if (recovered)
        withWorkspaceAttachment(
          { workspaceId: workspace.workspaceId },
          (lease) => lease.state.relayedPresses,
        )?.start();
      phoneAppSender?.pulled(workspace.workspaceId, !!applied, uploadRefused);
      return withWorkspaceAttachmentAsync(workspace, () =>
        projectPendingChatBookmarks(workspace.workspaceId),
      );
    },
    // Recorded durably before each pull request goes out.
    pullStarting: () => {
      withWorkspaceAttachment(workspace, (lease) =>
        workspaceActivity.pullStarting(lease.state.activity),
      );
      return shareRosters.pullStarting(workspace.workspaceId);
    },
    // Another device's edits reach this one, and a document open here, while
    // nobody touches this desktop: the relay answers a held read when the log
    // changes. The rare pull covers a change that answer missed.
    waitForChange: createRelayLogWait({ workspaceId: workspace.workspaceId, relay }),
    idlePullMs: 5 * 60_000,
    // A freshly joined workspace's engine is pull-first: no push before the
    // first successful pull.
    ...(engineOptions.joinBootstrap ? { joinBootstrap: true } : {}),
    ...testSyncTimingOverrides(),
  });
}

const typingQuitRecovery = createTypingQuitRecovery({
  hasWindows: () => desktopWindows.workspaceWindows.allLive().length > 0,
  unresolved: hasUnresolvedTypingCheckpoints,
  flush: flushTypingCheckpoints,
  quit: () => app.quit(),
  beforeQuit: (event) => quitGuard.beforeQuit(event),
  confirmLoss: async () => {
    const answer = await showMessageBox({
      type: "warning",
      title: "Quit without your typing?",
      message: "dohc could not keep your typing on this computer.",
      detail: "Any typing dohc has not kept is lost when it quits.",
      buttons: ["Quit anyway", "Go back"],
      defaultId: 1,
      cancelId: 1,
    });
    return answer.response === 0;
  },
});
function beforeQuitWithTypingRecovery(event: { preventDefault(): void }): void {
  typingQuitRecovery.beforeQuit(event);
}

const typingRecoveryFailures = new Map<string, Map<string, TypingRecoveryFailure>>();
const importedTypingCheckpoints = new Map<
  string,
  Awaited<ReturnType<VersionedLiveAdapter["importRecovery"]>>
>();
const dismissedTypingCheckpoints = new Set<string>();
const typingRecoveryImports = new Map<symbol, Promise<void>>();
function reportTypingRecoveryFailure(workspaceId: string, failure: TypingRecoveryFailure): void {
  let failures = typingRecoveryFailures.get(workspaceId);
  if (!failures) {
    failures = new Map();
    typingRecoveryFailures.set(workspaceId, failures);
  }
  failures.set(failure.kind + ":" + (failure.checkpointId ?? failure.path), failure);
  notifyRenderer({ workspaceId });
}
function recoverOutageTyping(
  workspace: CreatedWorkspace & { attachmentId: symbol },
): Promise<void> {
  const current = () =>
    workspaceAuthorities.isCurrentAttachment(workspace.workspaceId, workspace.attachmentId);
  const existing = typingRecoveryImports.get(workspace.attachmentId);
  if (existing) return existing;
  const pending = (async () => {
    await testCaptureSeams().beforeTypingImport?.();
    let unread = false;
    await importTypingCheckpoints(
      join(stateDir(), "live-draft-recovery"),
      workspace.workspaceId,
      async (input) => {
        if (!current()) throw new Error("Workspace changed before typing recovery.");
        const result = await requireEngineSessions().withRetryBudget(120_000, () =>
          requireEngineSessions().run(
            workspace,
            async (binding) =>
              new VersionedLiveAdapter(binding.client, binding.workspace, {
                workspaceId: workspace.workspaceId,
              }).importRecovery(input),
            { retryTransportErrors: true },
          ),
        );
        if (!current()) throw new Error("Workspace changed during typing recovery.");
        return result;
      },
      (failure) => {
        if (!failure.checkpointId) unread = true;
        if (current()) reportTypingRecoveryFailure(workspace.workspaceId, failure);
      },
      (path, checkpointId, result) => {
        importedTypingCheckpoints.set(`${workspace.workspaceId}:${checkpointId}`, result);
        if (current()) {
          typingRecoveryFailures.get(workspace.workspaceId)?.delete("import:" + checkpointId);
          notifyRenderer({ workspaceId: workspace.workspaceId });
        }
      },
    );
    // Every file could be read this time, so an earlier failure to read one ends.
    if (
      !unread &&
      current() &&
      typingRecoveryFailures.get(workspace.workspaceId)?.delete("import:")
    )
      notifyRenderer({ workspaceId: workspace.workspaceId });
  })()
    .catch((error) => {
      if (current())
        reportTypingRecoveryFailure(workspace.workspaceId, {
          kind: "import",
          path: "",
          detail: String(error),
        });
    })
    .finally(() => typingRecoveryImports.delete(workspace.attachmentId));
  typingRecoveryImports.set(workspace.attachmentId, pending);
  return pending;
}

const workspaceActivity = createWorkspaceActivity(notifyRenderer, {
  onHeldFiles: (workspaceId, heldFiles) => windowEmit.captureHolds({ workspaceId, heldFiles }),
  cloudStateFor: (workspaceId) => {
    const workspace = findWorkspace(workspaceId);
    const remote = workspace?.remote;
    return {
      syncPause: workspace ? syncPauseFor(workspace, localInstallationId()) : undefined,
      ...(remote &&
      cachedCredentials?.relayUrl &&
      workspaceRemoteMatchesCredentials(remote, cachedCredentials)
        ? { syncsWithServer: true }
        : {}),
      // Legacy and different-account bindings stay local-only.
      ...(remote && !workspaceRemoteMatchesCredentials(remote, cachedCredentials)
        ? {
            syncBlocked: cachedCredentials
              ? ("account-unconfirmed" as const)
              : ("not-connected" as const),
          }
        : {}),
    };
  },
  engineFor: engineForWorkspace,
  sendWorkspaceName: async (workspace) => {
    const registered = findWorkspace(workspace.workspaceId);
    const credentials = cachedCredentials;
    // Only the owner names the workspace, from a session on its server.
    if (
      !registered?.remote ||
      registered.joinedCopy ||
      registered.joinBootstrapPending ||
      registered.shareView ||
      !credentials ||
      !workspaceRemoteMatchesCredentials(registered.remote, credentials)
    )
      return;
    await relayShareJsonWithCredentials(
      credentials,
      `/sync/workspaces/${encodeURIComponent(workspace.workspaceId)}/name`,
      { method: "PUT", body: JSON.stringify({ name: basename(workspace.rootPath) }) },
    );
  },
  collectionsWaitingFor: async (workspace) => {
    const waiting = await withEngineAdapter(workspace, (adapter) => adapter.collectionsWaiting());
    if (waiting === null) throw new Error("The workspace engine is not running.");
    return waiting;
  },
  onNetworkShare: (rootPath) =>
    testNetworkShare() ? Promise.resolve(true) : onNetworkShare(rootPath),
  cloudSyncFolder: async (rootPath) => {
    const match = testCloudSyncFolder() ?? (await detectCloudSyncFolder(rootPath));
    if (!match) return null;
    const acknowledged = await cloudSyncConfirmations.isConfirmed(rootPath);
    return acknowledged
      ? { service: match.service, acknowledged: true }
      : { service: match.service };
  },
  // The engine capture gate (engineCaptureGate.ts) owns the shared-view rule:
  // main only states whether the workspace is one, and the decision
  // carries the cause.
  captureFor: (workspace, hooks) =>
    captureForWorkspace(
      {
        workspaceId: workspace.workspaceId,
        rootPath: workspace.rootPath,
        attachmentId: workspace.attachmentId,
        shareView: sharedViewOf(workspace.workspaceId) !== null,
      },
      hooks,
      requireEngineSessions(),
      {
        ...testCaptureSeams().capture,
        onOutsideChangeTaken: () => {
          ownerLive.ownerEditLanded(workspace.workspaceId);
          ownerLive.retryOwnerDelivery(workspace.workspaceId);
        },
        onTextKept: (kept) =>
          windowEmit.liveDraftRecoveryChanged({ workspaceId: workspace.workspaceId, kept }),
        waitForTypingRecovery: async () => {
          await testCaptureSeams().typingSessionRegistered?.();
          await recoverOutageTyping(workspace);
        },
        aroundVersionSwitch: async (work) => {
          phoneAppSender?.versionSwitched(workspace.workspaceId);
          try {
            return await work();
          } finally {
            phoneAppSender?.versionSwitched(workspace.workspaceId);
          }
        },
        // Notices shows the drafts main keeps as they change, and typing
        // recovery each checkpoint write that fails or lands.
        ...workspaceDraftStore(
          join(stateDir(), "live-draft-recovery"),
          workspace.workspaceId,
          () => windowEmit.liveDraftRecoveryChanged({ workspaceId: workspace.workspaceId }),
          {
            resolved: (path) => {
              typingRecoveryFailures.get(workspace.workspaceId)?.delete("checkpoint:" + path);
              notifyRenderer({ workspaceId: workspace.workspaceId });
            },
            failed: (path, error) =>
              reportTypingRecoveryFailure(
                workspace.workspaceId,
                typingRecoveryFailure("checkpoint", path, error),
              ),
          },
        ),
      },
    ),
  onWatcherBatch: (workspace, events) => {
    onWatcherBatch(workspace, events);
    const attachmentId = workspace.attachmentId;
    let capture: WorkspaceEngineCapture | null = null;
    try {
      capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
    } catch {
      // The workspace closed; it has no pages open.
    }
    for (const event of events) {
      // dohc marks the pages its own delete or move removes.
      if (
        event.operation !== "delete" ||
        !attachmentId ||
        capture?.removalInProgress(event.path) !== false
      )
        continue;
      whenFileGone(workspace.rootPath, event.path, () =>
        engineYDocSessionIpc.noteDeletedOutside(attachmentId, event.path),
      );
    }
    const paths = events.map((event) => event.path);
    phoneAppSender?.filesChanged(workspace.workspaceId, paths);
    appViews?.filesChanged(workspace.workspaceId, paths);
  },
  onObservationResync: async (workspace) => {
    await onObservationResync(workspace);
    phoneAppSender?.schedule(workspace.workspaceId);
    appViews?.filesChanged(workspace.workspaceId, null);
  },
  observationFor: (workspace, callbacks) => {
    const daemon = desktopEngine.daemon;
    if (!daemon) throw new Error("Workspace file observation requires the engine daemon.");
    return startWorkspaceFileObservation(
      {
        ...workspace,
        ...(sharedViewOf(workspace.workspaceId) ? { captureMode: "none" as const } : {}),
      },
      requireEngineSessions(),
      daemon,
      {
        ...callbacks,
        facts(facts) {
          workspaceFileListings.observe(workspace.workspaceId, workspace.attachmentId, facts);
          callbacks.facts(facts);
        },
      },
    );
  },
});

// An editor's replace-on-save takes a file away for a moment, so only one
// still gone when checked is gone.
function whenFileGone(rootPath: string, path: string, act: () => void): void {
  void lstat(join(rootPath, path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") act();
  });
}

function withWorkspaceActivityState<Result>(
  workspaceId: string,
  work: (
    lease: DesktopWorkspaceAuthorityLease,
    workspace: RegistryEntry & { attachmentId: symbol },
  ) => Result,
): Result {
  const lease = requireWorkspaceAuthority(workspaceId);
  try {
    return work(lease, canonicalWorkspaceFor(lease));
  } finally {
    lease.release();
  }
}

// Compatibility-shaped ingress for existing main-process callers. The
// service itself owns no registry: every operation first resolves the current
// physical attachment and then works only with that authority-owned state.
const activity = {
  open: (workspace: RegistryEntry) =>
    workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) => {
      const canonical = canonicalWorkspaceFor(lease);
      assertNotStateFolder(canonical.rootPath, stateDir());
      return workspaceActivity.open(canonical, lease.state.activity);
    }),
  close: (
    workspaceId: string,
    options?: {
      preserveStatus?: boolean;
      preserveAgentRun?: boolean;
      notify?: boolean;
      expectedRootPath?: string;
      ignoreFailure?: (error: unknown) => boolean;
    },
  ) => {
    if (!findWorkspace(workspaceId)) return Promise.resolve(false);
    return workspaceAuthorities.withAuthority(workspaceId, (lease) => {
      lease.state.activityBootstrap = null;
      lease.state.outageTypingRecoveredForEntry = null;
      workspaceFileListings.invalidate({ workspaceId });
      return workspaceActivity.close(canonicalWorkspaceFor(lease), lease.state.activity, options);
    });
  },
  enableCloud: (workspace: RegistryEntry, options?: { joinBootstrap?: boolean }) =>
    workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) =>
      workspaceActivity.enableCloud(canonicalWorkspaceFor(lease), lease.state.activity, options),
    ),
  isCloudActive: (workspaceId: string): boolean =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.isCloudActive(lease.state.activity),
    ) === true,
  protectedFilesUnlocked: (workspace: RegistryEntry, options?: { confirmed?: boolean }) =>
    workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) =>
      workspaceActivity.protectedFilesUnlocked(
        canonicalWorkspaceFor(lease),
        lease.state.activity,
        options,
      ),
    ),
  prepareSyncPause: (workspace: RegistryEntry) =>
    workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) =>
      workspaceActivity.prepareSyncPause(canonicalWorkspaceFor(lease), lease.state.activity),
    ),
  holdNotesForCopy: (workspace: RegistryEntry) =>
    workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) =>
      workspaceActivity.holdNotesForCopy(canonicalWorkspaceFor(lease), lease.state.activity),
    ),
  recordSyncPauseReopenFailed: (workspaceId: string): void =>
    withWorkspaceActivityState(workspaceId, (lease, workspace) =>
      workspaceActivity.recordSyncPauseReopenFailed(workspace, lease.state.activity),
    ),
  readCollectionsWaiting: (workspace: RegistryEntry): Promise<boolean> =>
    workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) =>
      workspaceActivity.readCollectionsWaiting(canonicalWorkspaceFor(lease), lease.state.activity),
    ),
  reconcileCloud: (): void => {
    for (const workspaceId of workspaceAuthorities.workspaceIds()) {
      withWorkspaceActivityState(workspaceId, (lease) =>
        workspaceActivity.reconcileCloud(lease.state.activity, engineForWorkspace, false),
      );
    }
    notifyRenderer();
  },
  stopEngines: async (): Promise<void> => {
    await backgroundLiveStart.drop();
    await Promise.all(
      workspaceAuthorities
        .workspaceIds()
        .map((workspaceId) =>
          workspaceAuthorities.withAuthority(workspaceId, (lease) =>
            workspaceActivity.stopEngine(lease.state.activity, false),
          ),
        ),
    );
    notifyRenderer();
  },
  getStatus: (workspaceId: string) =>
    withWorkspaceActivityState(workspaceId, (lease, workspace) => ({
      ...workspaceActivity.getStatus(workspace, lease.state.activity),
      ...ownerLive.status(workspaceId),
      ownerPendingShare: [...ownerPendingShare.paths(workspaceId)],
      notSentWhileOpen: [...notSentWhileOpen.paths(workspaceId)],
      pendingShareWhileOpen: pendingShareWhileOpen(workspaceId),
      ...(phoneAppSender?.notSent(workspaceId).length
        ? { appsNotSent: phoneAppSender.notSent(workspaceId) }
        : {}),
    })),
  recordShareViewStoreRefusal: (
    workspaceId: string,
    refusal: EngineStoreRefusal | null,
    detail: string | null,
  ): void =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.recordShareViewStoreRefusal(lease.state.activity, refusal, detail),
    ),
  listOpenWorkspaceIds: () =>
    workspaceAuthorities
      .workspaceIds()
      .filter((workspaceId) =>
        withWorkspaceActivityState(workspaceId, (lease) =>
          workspaceActivity.isOpen(lease.state.activity),
        ),
      ),
  queueCloudSync: (workspaceId: string): void => {
    if (!findWorkspace(workspaceId)) return;
    ownerLive.retryOwnerDelivery(workspaceId);
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.queueCloudSync(lease.state.activity),
    );
  },
  // Starts the pass under the lease and waits for it outside, so a pass that
  // waits on an unreachable server holds no workspace authority. After a
  // pause there is no sync to retry: Try again repeats the reopen that ends
  // the Collections wait.
  retryCloudSync: (workspaceId: string, reason: "person" | "reconnect"): Promise<void> => {
    const reopen = withWorkspaceActivityState(
      workspaceId,
      (lease, workspace) =>
        workspaceActivity.getStatus(workspace, lease.state.activity).collectionsWaitingForSync ===
        "reopen",
    );
    if (reopen) {
      if (reason !== "person") return Promise.resolve();
      const workspace = requireWorkspace(workspaceId);
      return withWorkspaceSyncTransition(workspaceId, () =>
        desktopEngine.withOwnerHostPaused(async () => {
          const { failure } = await reopenWithoutSync(syncPauseReopen, workspace);
          if (failure) throw failure.error;
        }),
      );
    }
    return withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.retryCloudSync(lease.state.activity, reason),
    );
  },
  retryFileObservation: (workspaceId: string): Promise<void> =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.retryFileObservation(lease.state.activity),
    ),
  checkFolderNow: (workspaceId: string): Promise<void> =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.checkFolderNow(lease.state.activity),
    ),
  syncNow: (workspaceId: string): Promise<void> =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.syncNow(lease.state.activity),
    ),
  pushRecorded: (workspaceId: string): Promise<void> =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.pushRecorded(lease.state.activity),
    ),
  drainRecorded: (workspaceId: string): Promise<void> =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.drainRecorded(lease.state.activity),
    ),
  syncSnapshot: (workspaceId: string) =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.syncSnapshot(lease.state.activity),
    ),
  reconnectCloudSyncs: (which: "all" | "failing"): void => {
    for (const workspaceId of workspaceAuthorities.workspaceIds()) {
      // Started inside the promise, so a workspace closing under the loop
      // fails its own retry and not the others.
      void Promise.resolve()
        .then(() => {
          const wanted =
            which === "all" ||
            withWorkspaceActivityState(
              workspaceId,
              (lease, workspace) =>
                workspaceActivity.getStatus(workspace, lease.state.activity).syncFailure,
            );
          return wanted ? activity.retryCloudSync(workspaceId, "reconnect") : undefined;
        })
        .catch((error: unknown) => {
          console.error(`[desktop] sync retry on reconnecting failed for ${workspaceId}:`, error);
        });
    }
  },
  queueCloudPull: (workspaceId: string): void => {
    if (!findWorkspace(workspaceId)) return;
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.queueCloudPull(lease.state.activity),
    );
  },
  cloudSyncOffline: (workspaceId: string): boolean =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.cloudSyncOffline(lease.state.activity),
    ),
  catchUpCloudSync: (workspaceId: string, signal: AbortSignal): Promise<void> =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.catchUpCloudSync(lease.state.activity, signal),
    ),
  setAgentRun: (workspaceId: string, run: ActiveAgentRun | null) =>
    workspaceAuthorities.withAuthority(workspaceId, (lease) =>
      workspaceActivity.setAgentRun(canonicalWorkspaceFor(lease), lease.state.activity, run),
    ),
  claimAgentRun: (
    workspaceId: string,
    run: ActiveAgentRun,
    expectedRootPath?: string,
    secret?: string,
  ) =>
    workspaceAuthorities.withAuthority(workspaceId, (lease) =>
      workspaceActivity.claimAgentRun(
        canonicalWorkspaceFor(lease),
        lease.state.activity,
        run,
        expectedRootPath,
        secret,
      ),
    ),
  clearAgentRun: (workspaceId: string, agentRunId: string, expectedRootPath?: string) =>
    workspaceAuthorities.withAuthority(workspaceId, (lease) =>
      workspaceActivity.clearAgentRun(lease.state.activity, agentRunId, expectedRootPath),
    ),
  hasAgentRun: (workspaceId: string, expectedRootPath?: string) =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.hasAgentRun(lease.state.activity, expectedRootPath),
    ),
  agentRunSlot: (workspaceId: string) =>
    withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.agentRunSlot(lease.state.activity),
    ),
  roomHome: (workspaceId: string) => roomHome(workspaceId),
  relistRoom,
  waitRoom: (workspaceId: string) => roomRosters.waitRoom(workspaceId),
  // A reaction made here before the home synced carries this computer's id, not a user's.
  ownRoomMessage: (workspaceId: string) => {
    const own = ownRoomMessage(roomHome(workspaceId));
    const here = localInstallationId();
    return (message: Parameters<typeof own>[0]) => {
      const { authorUserId, ...unstamped } = message;
      return own(authorUserId === here ? unstamped : message);
    };
  },
  // A run has a workspace only while it holds that workspace's slot.
  agentRunWorkspace: (runId: string) =>
    workspaceAuthorities
      .workspaceIds()
      .find((workspaceId) =>
        withWorkspaceActivityState(
          workspaceId,
          (lease) => workspaceActivity.agentRun(lease.state.activity)?.agentRunId === runId,
        ),
      ),
  // Matches the live run holding this secret without acquiring offline workspaces.
  agentRunBySecret: (runSecret: string) => {
    for (const workspaceId of workspaceAuthorities.workspaceIds()) {
      const slot = withWorkspaceActivityState(workspaceId, (lease) =>
        workspaceActivity.agentRunSlot(lease.state.activity),
      );
      if (slot && slot.secret !== null && tokenMatches(slot.secret, runSecret)) return slot;
    }
    return null;
  },
  engineCaptureFor: (workspaceId: string, expectedRootPath?: string) => {
    if (!findWorkspace(workspaceId)) return null;
    return withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.engineCaptureFor(lease.state.activity, expectedRootPath),
    );
  },
  workspaceRootPath: (workspaceId: string) => {
    if (!findWorkspace(workspaceId)) return null;
    return withWorkspaceActivityState(workspaceId, (lease) =>
      workspaceActivity.workspaceRootPath(lease.state.activity),
    );
  },
  registerExpectedEngineEvents: (
    workspaceId: string,
    events: Parameters<WorkspaceEngineCapture["registerExpectedEngineEvents"]>[0],
  ) =>
    withWorkspaceActivityState(workspaceId, (lease, workspace) =>
      workspaceActivity.registerExpectedEngineEvents(workspace, lease.state.activity, events),
    ),
};
// Local agent integration: owns the per-workspace active-run slot and
// persists agent-run records. The run slot is wired into the watcher
// (workspaceActivity.setAgentRun) so a run's writes are attributed to the
// agent. The user's AI tool launches its own MCP server from the Settings
// config snippet.
const agentIntegration = createAgentIntegration({
  workspaceIds: () => workspaceAuthorities.workspaceIds(),
  localPersonId: localUserId,
  installId: localInstallationId,
  acquire: (workspaceId) => {
    const lease = requireWorkspaceAuthority(workspaceId);
    const workspace = canonicalWorkspaceFor(lease);
    return {
      attachmentId: lease.binding.attachmentId,
      workspaceId,
      rootPath: workspace.rootPath,
      state: lease.state.agentIntegration,
      assertCurrent: () => lease.assertCurrent(),
      setAgentRun: async (run: ActiveAgentRun | null) => {
        if (run) {
          const previous = lease.state.agentIntegration.activeRun?.id;
          if (previous) {
            await workspaceActivity.clearAgentRun(
              lease.state.activity,
              previous,
              workspace.rootPath,
            );
          }
          lease.assertCurrent();
          if (
            !(await workspaceActivity.claimAgentRun(
              workspace,
              lease.state.activity,
              run,
              workspace.rootPath,
            ))
          ) {
            throw new Error("Another agent run is already active in this workspace.");
          }
          return;
        }
        const ownedRunId = lease.state.agentIntegration.activeRun?.id;
        if (ownedRunId) {
          await workspaceActivity.clearAgentRun(
            lease.state.activity,
            ownedRunId,
            workspace.rootPath,
          );
        }
        lease.assertCurrent();
      },
      release: () => lease.release(),
    };
  },
  onRunEnded: ({ attachmentId, workspaceId }) => {
    void chatDispatchService.scanWorkspace(workspaceId, attachmentId).catch((error) => {
      console.error("[desktop] post-panel-run dispatch scan:", error);
    });
  },
});
// Linked chats and dispatch use the same physical authority as every other
// workspace-owned resource. Each call into either store reacquires that exact
// binding, so a detached and reattached workspace cannot reuse the old store.
function linkedChatStoreFor(
  workspaceOrLease: EngineWorkspace | DesktopWorkspaceAuthorityLease,
): DesktopLinkedChatStore {
  const ownsLease = !("binding" in workspaceOrLease);
  const lease = ownsLease
    ? requireWorkspaceAuthority(workspaceOrLease.workspaceId)
    : workspaceOrLease;
  try {
    lease.assertCurrent();
    if (
      !("binding" in workspaceOrLease) &&
      workspaceOrLease.attachmentId !== undefined &&
      workspaceOrLease.attachmentId !== lease.binding.attachmentId
    ) {
      throw new Error("This workspace was closed. Open it again.");
    }
    const existing = lease.state.linkedChatStore;
    if (existing) return existing;
    if (!desktopEngine.sessions) {
      throw new Error("Rust engine workspace sessions are unavailable.");
    }
    const current = findWorkspace(lease.binding.workspaceId);
    if (!current) {
      throw new Error("This workspace is not open. Open it again.");
    }
    const binding = lease.binding;
    const engineWorkspace = receivedShareEngine.workspaceForRegistered({
      ...current,
      rootPath: binding.canonicalRootPath,
      attachmentId: binding.attachmentId,
    });
    const store = createDesktopLinkedChatStore(engineWorkspace, {
      sessions: desktopEngine.sessions,
      runWithAuthority: (work) => workspaceAuthorities.withBinding(binding, () => work()),
      // Only the owner's own synced workspace reads by account. A received
      // share or a local-only workspace keeps its local counts.
      accountReadOwner: () => {
        const entry = findWorkspace(binding.workspaceId);
        return entry && !shareViewIsPresent(entry.shareView)
          ? resolveWorkspaceRelayAuthorId(entry, cachedCredentials)
          : undefined;
      },
    });
    lease.state.linkedChatStore = store;
    return store;
  } finally {
    if (ownsLease) lease.release();
  }
}

function agentDispatchStoreHandleFor(workspace: {
  workspaceId: string;
  rootPath: string;
  attachmentId?: symbol;
}): LiveAgentDispatchStoreHandle {
  const lease = requireWorkspaceAuthority(workspace.workspaceId);
  try {
    lease.assertCurrent();
    if (
      workspace.attachmentId !== undefined &&
      workspace.attachmentId !== lease.binding.attachmentId
    ) {
      throw new Error("This workspace was closed. Open it again.");
    }
    const existing = lease.state.agentDispatchStoreHandle;
    if (existing) return existing;
    if (!desktopEngine.sessions) {
      throw new Error("Rust engine workspace sessions are unavailable.");
    }
    const binding = lease.binding;
    const handle = createLiveAgentDispatchStore(
      {
        workspaceId: binding.workspaceId,
        rootPath: binding.canonicalRootPath,
        attachmentId: binding.attachmentId,
      },
      desktopEngine.sessions,
      {
        runWithAuthority: (work) => workspaceAuthorities.withBinding(binding, () => work()),
      },
    );
    lease.state.agentDispatchStoreHandle = handle;
    return handle;
  } finally {
    lease.release();
  }
}

// One daemon round-trip per read, through the workspace-attachment authority
// sandwich. Returns null when the daemon has no workspace sessions (engine
// unavailable), so callers can answer with an empty result — collections.list
// says "no collections" — while surfaces that must not guess raise a visible
// error.
// With `untilRecorded`, work the engine refuses because a new home's files are
// still being recorded waits for them, until that signal ends.
async function withEngineAdapter<T>(
  workspace: EngineWorkspace,
  work: (adapter: VersionedLiveAdapter, assertCurrent?: () => void) => Promise<T>,
  untilRecorded?: AbortSignal,
): Promise<T | null> {
  const sessions = desktopEngine.sessions;
  if (!sessions) return null;
  if (untilRecorded)
    return await sessions.withRetryBudget(
      120_000,
      () => runEngineAdapter(sessions, workspace, work, { retryInitialCapture: true }),
      untilRecorded,
    );
  return await runEngineAdapter(sessions, workspace, work);
}

async function runEngineAdapter<T>(
  sessions: EngineWorkspaceSessions,
  workspace: EngineWorkspace,
  work: (adapter: VersionedLiveAdapter, assertCurrent?: () => void) => Promise<T>,
  options?: EngineWorkspaceRunOptions,
): Promise<T> {
  const read = async (engineWorkspace: EngineWorkspace) =>
    await sessions.run(
      engineWorkspace,
      async (binding) =>
        await work(
          new VersionedLiveAdapter(binding.client, binding.workspace, {
            workspaceId: workspace.workspaceId,
          }),
          () => sessions.assertCurrentBinding(engineWorkspace, binding),
        ),
      options,
    );
  const registered = findWorkspace(workspace.workspaceId);
  if (!registered) return await read(workspace);
  if (
    workspace.attachmentId === undefined &&
    !workspaceRootsMatch(registered.rootPath, workspace.rootPath)
  ) {
    throw new Error("This workspace changed while this ran. Try again.");
  }
  return await withWorkspaceAttachmentAsync(
    workspace,
    async (lease) => await read(engineWorkspaceForAuthority(lease)),
  );
}

async function readCollectionsWaitingIfOpen(workspace: RegistryEntry): Promise<boolean | null> {
  const sessions = desktopEngine.sessions;
  if (!sessions) return null;
  return await withWorkspaceAttachmentAsync(workspace, async (lease) => {
    return await sessions.runIfOpen(
      engineWorkspaceForAuthority(lease),
      async (binding) =>
        await new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: workspace.workspaceId,
        }).collectionsWaiting(),
    );
  });
}

const workspaceLinks = createWorkspaceLinksReader(withEngineAdapter, () => shareViewFiles);
const workspaceConnections = createWorkspaceGraphConnections<PhysicalWorkspace<RegistryEntry>>({
  withAdapter: withEngineAdapter,
  receivedCollections: (workspace) =>
    standaloneShareCollectionSource(workspace, receivedShareEngine),
  apps: async ({ rootPath }) =>
    listSiteRoots(rootPath, {
      files: (await workspaceFilesWorker.list(rootPath)).files.filter(
        (file) => !isSharedWithMePath(file.path),
      ),
    }),
  approvals: (workspace) => readLocalAppApprovals(workspace.rootPath),
  groups: async (workspace) =>
    (await linkedChatStoreFor(workspace).listChannels({ workspaceId: workspace.workspaceId })).map(
      ({ id, kind, name, slug }) => ({ id, kind, name, slug }),
    ),
});
const workspaceRetrieval = createWorkspaceRetrievalReader({
  withAdapter: withEngineAdapter,
  syncWorkspaceSharedChannels,
});
const workspaceHeldChanges = createWorkspaceHeldChanges(withEngineAdapter);
// Live notes whose file changed outside dohc, as the engine holds them now.
async function workspaceOutsideChanges(workspace: EngineWorkspace) {
  const changes = await withEngineAdapter(workspace, (adapter) => adapter.outsideChanges());
  if (changes === null) throw new Error("The workspace engine is not running.");
  return {
    outsideChanges: changes.map(({ path, firstObservedAtMs }) => ({ path, firstObservedAtMs })),
  };
}
async function workspaceDrawing(
  workspace: EngineWorkspace & { shareView?: unknown },
  input: { path: string; points?: boolean },
) {
  if (shareViewIsPresent(workspace.shareView))
    throw new Error("Only the original workspace reads drawings.");
  return await readDrawing(
    engineYDocSessionIpc,
    { workspaceId: workspace.workspaceId, ...input },
    async (path) =>
      (await (await prepareWorkspaceFileRead(workspace.rootPath, path)).readAsset()).bytes.toString(
        "utf8",
      ),
  );
}
const receivedScopes = createReceivedFileReferenceScopes<EngineWorkspace>({
  findWorkspace,
  currentAttachment: (workspaceId) => workspaceAuthorities.currentBinding(workspaceId).attachmentId,
  isCurrentAttachment: (workspaceId, attachment) =>
    workspaceAuthorities.isCurrentAttachment(workspaceId, attachment),
  warmCredentials: warmCredentialCache,
  credentials: () => cachedCredentials,
  credentialGeneration: () => credentialCacheGeneration,
  mountWorkspace: (workspace, mount) =>
    receivedShareEngine.workspaceFor({
      engineWorkspaceId: mountStoreWorkspaceIdFor(workspace.workspaceId, mount.shareId),
      rootPath: mountRootFor(workspace.rootPath, mount.label),
    }),
});
const resolveEngineFiles = createEngineFileResolver(withEngineAdapter, receivedScopes);

// The human author every renderer-sent chat message is attributed to. Main
// derives it — the renderer never supplies identity. At alpha the desktop's
// preferred local profile name. Email remains an auth/contact identifier and
// is never reused as a public chat display name.
let cachedAgents: readonly Agent[] = [];
let cachedPreferredName: string | undefined;
function localUserDisplayName(): string {
  return cachedPreferredName ?? "You";
}

// The opaque per-install reactor id used when signed out (no cloud user id). A
// stable uuid persisted in stateDir — never the email — so a signed-out
// reaction cell is stable across restarts without leaking PII into the CRDT.
// Memoized after the first read, so the sync fs touch happens at most once
// and an id that could not be saved stays the same for this process.
let cachedLocalInstallationId: string | null = null;
function localInstallationId(): string {
  return (cachedLocalInstallationId ??= readOrCreateLocalInstallationId(
    join(stateDir(), "dohc-local-id.json"),
    (message, error) => console.error(`[desktop] ${message}`, error),
  ));
}

// This installation, with its computer's name as settings show it.
function thisComputer(): Computer {
  return { installId: localInstallationId(), label: computerLabel(hostname()) };
}

// The local user's stable, opaque reactor identity. This value
// becomes a replicated CRDT author key, so it must never be the raw email — a
// raw email would replicate to every peer (PII/GDPR exposure) and persist in
// the immutable CRDT history. Prefer the Better Auth user id (an opaque uuid)
// when signed in; the relay verifies
// authorId === actor.userId server-side. Signed out falls back to a persisted
// per-install uuid. The email→display-name mapping stays LOCAL in
// localUserDisplayName(). It is the account the credential cache last settled
// on, so the null a credential reload publishes while it reads the store never
// credits this person's work to the installation.
function localUserId(): string {
  return localAuthorship.personId();
}

// The person a request is made by, read when it arrives, before it waits for
// its workspace.
function localPerson(): Promise<LocalPersonAuthor> {
  return localAuthorship.person();
}

// The verified relay identity for a signed-in chat message. A
// signed-in session always carries the opaque Better Auth user id that the relay
// verifies as `actor.userId`. Signed-out sends omit `authorUserId`. Reactions
// still use the stable local fallback id offline. The email stays display-only.
async function chatRelayIdentityFor(
  workspaceId: string,
  target: ChatRelayIdentityTarget,
  store: DesktopLinkedChatStore,
) {
  await warmCredentialCache();
  const workspace = requireWorkspace(workspaceId);
  const capturedGeneration = credentialCacheGeneration;
  const credentials = cachedCredentials;
  return awaitCredentialGeneration({
    capturedGeneration,
    currentGeneration: () => credentialCacheGeneration,
    run: () =>
      resolveChatRelayIdentity({
        workspace,
        credentials,
        store,
        target,
      }),
  });
}

function workspaceForDispatch(workspaceId: string): ChatDispatchWorkspace | null {
  const workspace = findWorkspace(workspaceId);
  if (!workspace || sharedViewOf(workspaceId)) {
    return null;
  }
  const lease = requireWorkspaceAuthority(workspaceId);
  try {
    if (overlapsStateFolder(lease.binding.canonicalRootPath, stateDir())) return null;
    return {
      workspaceId: lease.binding.workspaceId,
      rootPath: lease.binding.canonicalRootPath,
      attachmentId: lease.binding.attachmentId,
    };
  } finally {
    lease.release();
  }
}

function syncDispatchWorkspaces(): ChatDispatchWorkspace[] {
  const credentials = cachedCredentials;
  if (!credentials) return [];
  return listWorkspaces()
    .filter(
      (workspace) =>
        workspace.remote !== undefined &&
        workspaceRemoteMatchesCredentials(workspace.remote, credentials),
    )
    .map((workspace) => workspaceForDispatch(workspace.workspaceId))
    .filter((workspace): workspace is ChatDispatchWorkspace => workspace !== null);
}

// The workspace a chat wake names, held open for background work: this
// account's own synced workspace on this computer, not a share, through the
// attachment it was opened on. Null once that is no longer so.
async function openChatWakeWorkspace(
  wakeSession: ChatWakeSession,
  workspaceId: string,
): Promise<ChatWakeWorkspace | null> {
  const owned = () => {
    const registered = findWorkspace(workspaceId);
    return (
      wakeSession.isCurrent() &&
      registered !== null &&
      !sharedViewOf(workspaceId) &&
      registered.remote !== undefined &&
      workspaceRemoteMatchesCredentials(registered.remote, cachedCredentials)
    );
  };
  if (!owned()) return null;
  // Owned and not a share, so a refusal here is a folder inside dohc's own. That isn't a workspace that stopped
  // syncing, so it throws and isn't reported as parked.
  const dispatchWorkspace = workspaceForDispatch(workspaceId);
  if (dispatchWorkspace === null)
    throw new Error("dohc does not start agents in a workspace inside its own folder.");
  await desktopEngine.startup;
  const { workspace, release } = await withWorkspaceAttachmentAsync(
    dispatchWorkspace,
    async (lease) => {
      const registered = canonicalWorkspaceFor(lease);
      return { workspace: registered, release: await acquireDispatchRunActivity(registered) };
    },
  );
  const current = () =>
    owned() && workspaceAuthorities.isCurrentAttachment(workspaceId, workspace.attachmentId);
  if (!current()) {
    await release();
    return null;
  }
  if (!activity.engineCaptureFor(workspaceId, workspace.rootPath)) {
    await release();
    throw new Error(captureRefusal("Chats"));
  }
  const store = () => linkedChatStoreFor(workspace);
  return {
    current,
    requestSync: () => {
      void syncWorkspaceForDispatch(workspace).catch((error: unknown) =>
        console.error("[desktop] chat wake sync:", error),
      );
    },
    message: (_threadId, messageId) => findChatMessage(store(), workspaceId, messageId),
    threadVisibility: (threadId) => chatWakeThreadVisibilityIn(workspace, threadId),
    decisions: (threadId) => store().listThreadDecisions(workspaceId, threadId),
    agent: (agentId) => chatWakeAgent(workspace, agentId),
    recordTrigger: (trigger) => chatDispatchService.recordTrigger(workspace, trigger),
    dispatch: () => {
      void chatDispatchService
        .scanWorkspace(workspaceId, workspace.attachmentId)
        .catch(logUnlessClosedCopy("[desktop] chat dispatch scan:"));
    },
    release,
  };
}

// Whether a wake's thread reads as the server's filtered reads would, from
// where its file is now, and on a deleted file from every thread's hint on it.
async function chatWakeThreadVisibilityIn(
  workspace: AttachedEngineWorkspace,
  threadId: string,
): Promise<ChatWakeThreadVisibility> {
  const store = linkedChatStoreFor(workspace);
  let thread: ChatThread;
  try {
    ({ thread } = await store.getThread({ workspaceId: workspace.workspaceId, threadId }));
  } catch (error) {
    if (error instanceof Error && error.message === "thread-not-found") return "missing";
    throw error;
  }
  const linked = thread.linkedFile;
  if (linked === undefined) return chatWakeThreadVisibility(thread, undefined, process.platform);
  const [placement] = await resolveEngineFiles(workspace, [
    workspaceFileRef(workspace.workspaceId, linked.objectId),
  ]);
  const hints =
    placement?.status === "absent"
      ? (
          await store.listThreadsForFile({
            workspaceId: workspace.workspaceId,
            objectId: linked.objectId,
          })
        ).flatMap((each) =>
          each.linkedFile?.pathHint !== undefined ? [each.linkedFile.pathHint] : [],
        )
      : [];
  return chatWakeThreadVisibility(thread, placement, process.platform, hints);
}

// The candidate's agent as settings have it now. Dispatch admits it while
// replies aren't paused here.
function chatWakeAgent(
  _workspace: AttachedEngineWorkspace,
  agentId: string,
): Promise<ChatWakeAgent | null> {
  return currentChatWakeAgent({
    agentId,
    agents: async () => listAgents((await readCachedUserSettingsFile(stateDir())).settings),
    repliesPaused: () => chatDispatchService.isPaused(),
  });
}

// Tray-only scans use a scoped capture instead of retaining a file watcher.
// Actual runs acquire activity temporarily so their writes are captured and
// attributed. Normal renderer/CLI opens retain activity for the app session.
function canonicalWorkspaceFor(
  lease: DesktopWorkspaceAuthorityLease,
): RegistryEntry & { attachmentId: symbol } {
  lease.assertCurrent();
  const workspace = findWorkspace(lease.binding.workspaceId);
  if (!workspace) {
    throw new Error("This workspace is not open. Open it again.");
  }
  return {
    ...workspace,
    rootPath: lease.binding.canonicalRootPath,
    attachmentId: lease.binding.attachmentId,
  };
}

function withEngineStoreRecoveredForAuthority<Result>(
  lease: DesktopWorkspaceAuthorityLease,
  body: () => Promise<Result>,
): Promise<Result> {
  const workspace = canonicalWorkspaceFor(lease);
  // Recovery writes in the workspace's .dohc, so a refused folder stops here.
  assertNotStateFolder(workspace.rootPath, stateDir());
  return runInWorkspaceAuthorityLane(lease, "engine-store", () =>
    withEngineStoreRecoveredUnderEngineStoreLock(workspace, body, (rootPath) =>
      completePendingEngineStoreMoveForWorkspace(workspace, rootPath),
    ),
  );
}

function completePendingEngineStoreMoveForWorkspace(
  workspace: AttachedEngineWorkspace,
  rootPath: string,
): Promise<void> {
  const sessions = requireEngineSessions();
  return completePendingEngineStoreMove(rootPath, {
    rebuildGate: {
      begin: () => sessions.beginRebuild(workspace),
      end: () => sessions.endRebuild(workspace),
    },
  });
}

async function syncWorkspaceForDispatch(
  dispatchWorkspace: ChatDispatchWorkspace,
): Promise<boolean> {
  const workspaceId = dispatchWorkspace.workspaceId;
  return withWorkspaceAttachmentAsync(dispatchWorkspace, async (lease) => {
    const existing = lease.state.dispatchSync;
    if (existing) return await existing;
    const pending = Promise.resolve().then(async () => {
      const closing = lease.state.activityClosing;
      if (closing) await closing.catch(() => undefined);
      lease.assertCurrent();
      const workspace = canonicalWorkspaceFor(lease);
      if (sharedViewOf(workspaceId)) return false;
      try {
        return await withEngineStoreRecoveredForAuthority(lease, async () => {
          lease.assertCurrent();
          if (activity.listOpenWorkspaceIds().includes(workspaceId)) {
            const activityRootPath = activity.workspaceRootPath(workspaceId);
            if (
              activityRootPath === null ||
              !workspaceRootsMatch(activityRootPath, workspace.rootPath)
            ) {
              throw new Error("This workspace was closed. Open it again.");
            }
            ownerLive.retryOwnerDelivery(workspaceId);
            activity.queueCloudPull(workspaceId);
            return activity.engineCaptureFor(workspaceId, workspace.rootPath) !== null;
          }
          const { capture } = captureForWorkspace(
            {
              ...workspace,
              // Guarded above: a shared view already returned false.
              shareView: false,
            },
            {
              onCaptureOutcome: () => undefined,
              onAtomicPlacementUnavailable: () => undefined,
              onRecoveryUnavailable: () => undefined,
              onKeptFiles: () => undefined,
              onRetainedCopies: () => undefined,
              onHeldFiles: () => undefined,
            },
            requireEngineSessions(),
          );
          if (!capture) return false;
          try {
            const engine = engineForWorkspace(workspace, capture);
            if (!engine) return false;
            try {
              await engine.start();
              lease.assertCurrent();
              return true;
            } finally {
              await engine.stop().catch(() => undefined);
              const relayCloseTarget = workspace.remote
                ? workspaceSessionTargetForPhysicalWorkspace(workspace.workspaceId, workspace)
                : null;
              if (relayCloseTarget) {
                await closeRelayTransportWorkspace(relayCloseTarget).catch(() => undefined);
              }
            }
          } finally {
            await capture.stop().catch(() => undefined);
          }
        });
      } catch (error) {
        if (!(error instanceof EngineStoreRecoveryFailedError)) throw error;
        // The dispatch pump stops on false. A thrown sync error is logged, then
        // the pump scans anyway and can open the still-split store directly.
        console.error("[desktop] pending engine store move:", error);
        return false;
      }
    });
    lease.state.dispatchSync = pending;
    try {
      return await pending;
    } finally {
      if (lease.state.dispatchSync === pending) {
        lease.state.dispatchSync = null;
      }
    }
  });
}

interface WorkspaceActivityOpenOptions {
  afterActivityOpen?: () => Promise<void>;
  whileEngineStoreLockHeld?: () => Promise<void>;
  // Runs after reopen recovery has settled (resumed and completed a partial
  // move, or found nothing pending) but before activity.open starts the
  // daemon-owned capture. The rebuild's own reopen uses this to release the
  // request-scoped gate before capture.start()'s startup probe binds a
  // session — otherwise that probe races the still-raised gate and
  // self-refuses in the background.
  afterReopenRecoverySettled?: () => void;
}

async function ensureWorkspaceActivityOpenBody(
  lease: DesktopWorkspaceAuthorityLease,
  options: WorkspaceActivityOpenOptions = {},
): Promise<SyncStatusResult> {
  const workspace = canonicalWorkspaceFor(lease);
  // The capture credits edits to the settled account, so learn it before
  // the capture can take one.
  await localAuthorship.settled();
  lease.assertCurrent();
  let status: SyncStatusResult;
  for (;;) {
    const closing = lease.state.activityClosing;
    if (closing) {
      await closing.catch(() => undefined);
      lease.assertCurrent();
      continue;
    }
    const existing = lease.state.activityOpening;
    if (existing) {
      status = await existing;
      lease.assertCurrent();
      break;
    }
    const opening = activity.open(workspace);
    lease.state.activityOpening = opening;
    try {
      status = await opening;
      lease.assertCurrent();
      break;
    } finally {
      if (lease.state.activityOpening === opening) {
        lease.state.activityOpening = null;
      }
    }
  }
  await options.whileEngineStoreLockHeld?.();
  const openEntry = lease.state.activity.entry;
  if (openEntry !== null && lease.state.outageTypingRecoveredForEntry !== openEntry) {
    lease.state.outageTypingRecoveredForEntry = openEntry;
    void recoverOutageTyping(workspace);
  }
  return status;
}

async function ensureWorkspaceActivityOpen(
  workspace: CreatedWorkspace,
  options: WorkspaceActivityOpenOptions = {},
): Promise<SyncStatusResult> {
  return workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) =>
    withEngineStoreRecoveredForAuthority(lease, () =>
      ensureWorkspaceActivityOpenBody(lease, options),
    ),
  );
}

async function ensureWorkspaceActivityOpenUnderEngineStoreLock(
  workspace: CreatedWorkspace,
  options: WorkspaceActivityOpenOptions = {},
): Promise<SyncStatusResult> {
  return workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) => {
    const canonicalWorkspace = canonicalWorkspaceFor(lease);
    assertNotStateFolder(canonicalWorkspace.rootPath, stateDir());
    return withEngineStoreRecoveredUnderEngineStoreLock(
      canonicalWorkspace,
      () => ensureWorkspaceActivityOpenBody(lease, options),
      async (rootPath) => {
        await completePendingEngineStoreMoveForWorkspace(canonicalWorkspace, rootPath);
        lease.assertCurrent();
        options.afterReopenRecoverySettled?.();
      },
    );
  });
}

async function closeDispatchRunActivity(
  workspace: Pick<CreatedWorkspace, "workspaceId"> & { attachmentId?: symbol },
  options: {
    notifyRenderer?: boolean;
    unlessInUse?: boolean;
    ignoreFailure?: (error: unknown) => boolean;
  } = {},
): Promise<void> {
  return withWorkspaceAttachmentAsync(workspace, async (lease) => {
    const current = canonicalWorkspaceFor(lease);
    const relayCloseTarget = current.remote
      ? workspaceSessionTargetForPhysicalWorkspace(current.workspaceId, current)
      : null;
    const automations = lease.state.collectionAutomations;
    const joined = lease.state.activityClosing !== null;
    const closing = closeActivity(
      lease.state,
      () =>
        closeWorkspaceActivityAndRelay({
          closeActivity: async () => {
            await automations.close();
            automationHosts.close(current.workspaceId);
            await activity.close(current.workspaceId, {
              expectedRootPath: current.rootPath,
              preserveStatus: true,
              notify: options.notifyRenderer,
              ignoreFailure: closeCopyIgnoring(
                current.workspaceId,
                desktopEngine.sessions,
                options.ignoreFailure,
              ),
            });
          },
          ...(relayCloseTarget
            ? {
                closeRelay: () => closeRelayTransportWorkspace(relayCloseTarget),
              }
            : {}),
          onRelayCloseError: (error) =>
            console.error(
              `[desktop] relay workspace close failed for ${current.workspaceId}:`,
              error,
            ),
        }),
      options,
    );
    if (closing === null) return;
    await closing;
    forgetWorkspacePresentation(current.workspaceId);
    if (!joined) lease.assertCurrent();
  });
}

// The release closes a TRANSIENT open (background dispatch, runner self-test)
// once nothing owns the workspace: no window or CLI retains it and no other
// background run holds it. Decided from who owns it at release, not from
// whether it was open before: ownership can change while the run is in
// flight.
async function acquireDispatchRunActivity(
  workspace: CreatedWorkspace & { attachmentId?: symbol },
): Promise<() => Promise<void>> {
  return withWorkspaceAttachmentAsync(workspace, async (lease) => {
    const current = canonicalWorkspaceFor(lease);
    holdBackground(lease.state);
    try {
      await ensureWorkspaceActivityOpen(current);
    } catch (error) {
      releaseBackground(lease.state);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      withWorkspaceAttachment(current, (held) => releaseBackground(held.state));
      await closeDispatchRunActivity(current, { unlessInUse: true });
    };
  });
}

function openDispatchWorkspaces(): ChatDispatchWorkspace[] {
  return activity
    .listOpenWorkspaceIds()
    .filter((workspaceId) => activity.engineCaptureFor(workspaceId) !== null)
    .map(workspaceForDispatch)
    .filter((workspace): workspace is ChatDispatchWorkspace => workspace !== null);
}

async function publishAgentPresence(input: ChatDispatchPresenceInput): Promise<void> {
  await withWorkspaceAttachmentAsync(input, async () => {
    const transport = await presenceRelayTransportForScope({
      kind: "workspace",
      workspaceId: input.workspaceId,
    });
    if (!transport) return;
    const topics = [`chat:thread:${input.threadId}`, CHAT_AGENT_PRESENCE_TOPIC];
    if (input.leave) {
      await Promise.all(
        topics.map((topic) => transport.leave({ topic, clientId: input.clientId })),
      );
      return;
    }
    await Promise.all(
      topics.map((topic) =>
        transport.publish({
          topic,
          clientId: input.clientId,
          state: input.state ?? null,
        }),
      ),
    );
  });
}

function cliRunMessageLinkKey(link: CliRunMessageLink): string {
  return `${link.runId}\u0000${link.messageId}`;
}

function hasPendingCliRunMessageLink(workspace: ChatDispatchWorkspace, runId: string): boolean {
  const workspaceId = workspace.workspaceId;
  if (!findWorkspace(workspaceId)) return false;
  const lease = requireWorkspaceAuthority(workspaceId);
  try {
    if (
      workspace.attachmentId !== undefined &&
      workspace.attachmentId !== lease.binding.attachmentId
    ) {
      return false;
    }
    const prefix = `${runId}\u0000`;
    return [...lease.state.pendingCliRunMessageLinks].some((key) => key.startsWith(prefix));
  } finally {
    lease.release();
  }
}

function rememberPendingCliRunMessageLink(link: CliRunMessageLink, pending: boolean): void {
  if (!findWorkspace(link.workspaceId)) return;
  const lease = requireWorkspaceAuthority(link.workspaceId);
  if (pending) {
    lease.state.pendingCliRunMessageLinks.add(cliRunMessageLinkKey(link));
  } else {
    lease.state.pendingCliRunMessageLinks.delete(cliRunMessageLinkKey(link));
  }
  lease.release();
}

const chatDispatchNotices = createChatDispatchNotices((event) => {
  windowEmit.chatDispatchNotices(event);
});

// Each Claude Code, Codex, or OpenCode agent's thread in each workspace. Dispatch and
// Settings share one, so a change waits for a write in progress.
const agentMemory = createAgentMemory(() => join(stateDir(), "agent-memory.json"));
// The model a person picked for each message they sent an agent from this computer.
const runModels = createRunModels(() => join(stateDir(), "agent-run-models.json"));
const toolThreadStores = { env: process.env };
// Each saved Claude Code, Codex, or OpenCode agent and the id its thread here
// is kept under. Any other memory record holds no thread.
async function threadKeepers(rootPath: string): Promise<Map<string, string>> {
  const { agents } = (await readCachedUserSettingsFile(stateDir())).settings;
  return new Map(
    Object.entries(agents).flatMap(([id, agent]) => {
      const profile = agent.launch ? launchProfile(agent.launch) : undefined;
      return profile ? [[id, agentMemoryId(agent.memory, profile, rootPath)] as const] : [];
    }),
  );
}
async function toolThreadAgent(agentId: string, rootPath: string) {
  const agent = (await readCachedUserSettingsFile(stateDir())).settings.agents[agentId];
  const profile = agent?.launch ? launchProfile(agent.launch) : undefined;
  if (!agent || !profile)
    throw new Error("This agent no longer runs with Claude Code, Codex, or OpenCode.");
  return { profile, memoryId: agentMemoryId(agent.memory, profile, rootPath) };
}

function relistRoom(workspaceId: string): void {
  roomRosters.relistRoom(workspaceId);
}

function roomSharingChanged(workspaceId: string): void {
  void chatDispatchService.stopSharedRoomRun(workspaceId).catch((error) => {
    console.warn(`[desktop] stopping a Room run in ${workspaceId} failed:`, error);
  });
  notifyRenderer({ workspaceId });
}

// A home as its Rooms are checked: what this computer knows of its shares now,
// and whether that still holds.
function roomHome(workspaceId: string): RoomWorkspace | null {
  const entry = findWorkspace(workspaceId);
  return entry && { ...entry, roster: shareRosters.observation(workspaceId) };
}

// May an agent build on a Room's canvas. A run's prompt and each canvas command ask it.
const canvasBuildCheck = createCanvasBuildCheck({
  home: roomHome,
  activeVersionId: async ({ workspaceId, rootPath }) => {
    const capture = activity.engineCaptureFor(workspaceId, rootPath);
    return capture ? (await capture.listVersions()).activeVersionId : null;
  },
});
const recentAgentWork = createRecentAgentWork();
const chatDispatchService = createChatDispatchService({
  roomWorkspace: roomHome,
  listRoomShares: (workspaceId, signal) => shareRosters.forRoom(workspaceId, signal),
  canvasBuildCheck,
  onDispatchNotice: (workspace, notice) => {
    withWorkspaceAttachment(workspace, () =>
      chatDispatchNotices.report(workspace.workspaceId, notice),
    );
  },
  onThreadResumed: (workspace, threadId) => {
    withWorkspaceAttachment(workspace, () =>
      chatDispatchNotices.clear(workspace.workspaceId, "budget-paused", threadId),
    );
  },
  runNotices: {
    post: (input) => noticeStore().postNotice(input),
    owed: createOwedRunNotices(() => join(stateDir(), "owed-run-notices.json")),
    syncing: (workspaceId) => findWorkspace(workspaceId)?.remote !== undefined,
  },
  workspaceFor: workspaceForDispatch,
  listOpenWorkspaces: openDispatchWorkspaces,
  listSyncWorkspaces: syncDispatchWorkspaces,
  chatStoreFor: linkedChatStoreFor,
  dispatchStoreFor: (workspace) => agentDispatchStoreHandleFor(workspace).store,
  readDispatchAgents: async () =>
    listAgents((await readCachedUserSettingsFile(stateDir())).settings),
  readRunLogKeepDays: async () => runLogKeepDays(await readCachedUserSettingsFile(stateDir())),
  agentMemory,
  privateCopiesFor: async ({ workspaceId, rootPath }, options) => {
    const entry = findWorkspace(workspaceId);
    return !entry || shareViewIsPresent(entry.shareView) || entry.joinBootstrapPending
      ? null
      : privateCopies.forRun({ workspaceId, name: basename(rootPath) }, options);
  },
  runModelFor: runModels.modelFor,
  agentToolVersion: (tool, executable) => toolVersion(tool, executable, resourcesBasePath()),
  stateDir,
  appRoot: desktopPackageRootInDev,
  isPackaged: () => app.isPackaged,
  resourcesPath: () => (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  agentOwner: () => windowsProbeOwner(resourcesBasePath()),
  queueSync: syncWorkspaceForDispatch,
  prepareRunWorkspace: async (workspace) => {
    const { registered, release } = await withWorkspaceAttachmentAsync(workspace, async (lease) => {
      const registered = canonicalWorkspaceFor(lease);
      return {
        registered,
        release: await acquireDispatchRunActivity(registered),
      };
    });
    if (!activity.engineCaptureFor(registered.workspaceId, registered.rootPath)) {
      await release();
      throw new Error(captureRefusal("Chats"));
    }
    return release;
  },
  onMessagePosted: (workspace, threadId) => {
    withWorkspaceAttachment(workspace, () => {
      notifyStatusChanged(workspace);
      queueChatBookmarkProjection(workspace.workspaceId);
      activity.queueCloudSync(workspace.workspaceId);
      void withWorkspaceAttachmentAsync(workspace, () =>
        syncSharedChannelsForChatTarget(workspace.workspaceId, { threadId }),
      ).catch(logUnlessClosedCopy("[desktop] shared channel sync:"));
      void chatDispatchService
        .scanWorkspace(workspace.workspaceId, workspace.attachmentId)
        .catch(logUnlessClosedCopy("[desktop] chat dispatch scan:"));
    });
  },
  // The tray and every window show the pause, wherever it changed.
  onPausedChanged: (paused) => {
    if (paused) void privateAsks.cancelAll();
    void refreshDispatchTray().catch((error) => console.error("[desktop] dispatch tray:", error));
    windowEmit.chatDispatchPaused({ paused });
  },
  onRunUpdated: notifyStatusChanged,
  onRunEnded: ({ workspaceId }, { threadId, ...run }) =>
    recentAgentWork.runEnded(workspaceId, threadId, run),
  onRunFinished: ({ workspaceId }, channelId) =>
    windowEmit.agentRunFinished({ workspaceId, channelId }),
  setRunAttribution: (workspace, run) =>
    withWorkspaceAttachmentAsync(workspace, async (lease) => {
      const workspaceId = workspace.workspaceId;
      if (run) {
        // The secret goes to the run's slot only, never to capture or the engine.
        const { secret, ...attribution } = run;
        if (
          !(await activity.claimAgentRun(
            workspaceId,
            { ...attribution, onBehalfOf: localUserId() },
            lease.binding.canonicalRootPath,
            secret,
          ))
        ) {
          throw new Error("Another agent run is already active in this workspace.");
        }
        lease.assertCurrent();
        lease.state.dispatchAgentRunId = run.agentRunId;
        return;
      }
      const ownedRunId = lease.state.dispatchAgentRunId;
      if (ownedRunId) {
        await activity.clearAgentRun(workspaceId, ownedRunId, lease.binding.canonicalRootPath);
      }
      lease.assertCurrent();
      lease.state.dispatchAgentRunId = null;
    }),
  runSlotOccupied: (workspace) =>
    withWorkspaceAttachment(workspace, () => activity.hasAgentRun(workspace.workspaceId)) ?? false,
  hasPendingRunMessageLink: hasPendingCliRunMessageLink,
  publishPresence: publishAgentPresence,
  reportRun: (run) => agentRunReports.report(run),
  requeueFailedTrigger: (input) => {
    const workspace = workspaceForDispatch(input.workspaceId);
    return workspace &&
      (input.attachmentId === undefined || workspace.attachmentId === input.attachmentId)
      ? agentDispatchStoreHandleFor(workspace).requeueFailedTrigger(input)
      : false;
  },
  listFailedRunRecoveries: (workspace, threadId) => {
    const current = workspaceForDispatch(workspace.workspaceId);
    return current && current.attachmentId === workspace.attachmentId
      ? agentDispatchStoreHandleFor(workspace).listFailedRunRecoveries(
          workspace.workspaceId,
          threadId,
        )
      : [];
  },
  onError: logUnlessClosedCopy("[desktop] chat dispatch:"),
});

function assertChatRunnerIdle(workspaceId: string): void {
  if (chatDispatchService.hasLiveRun(workspaceId)) {
    throw new Error("An agent is already working in this workspace.");
  }
}

async function openWorkspaceActivityForOperation(
  operation: DesktopWorkspaceOperation,
  options: WorkspaceActivityOpenOptions,
  ensureOpen: (
    workspace: CreatedWorkspace,
    options: WorkspaceActivityOpenOptions,
  ) => Promise<SyncStatusResult>,
): Promise<SyncStatusResult> {
  // A fast renderer can ask to open a workspace while the daemon is still
  // handshaking (the window loads during it). Wait for the handshake instead
  // of building a capture over null engine sessions.
  await desktopEngine.startup;
  operation.assertCurrent();
  const canonicalWorkspace = operation.workspace;
  operation.state.retainedActivity = true;
  const result = await ensureOpen(canonicalWorkspace, options);
  await options.afterActivityOpen?.();
  operation.assertCurrent();
  const openEntry = operation.state.activity.entry;
  const capture = activity.engineCaptureFor(canonicalWorkspace.workspaceId);
  // Run workspace-open startup hooks only when the activity session newly
  // opens or newly acquires engine capture, not on every subsequent read/chat IPC.
  if (openEntry !== null && operation.state.activityBootstrap?.entry !== openEntry) {
    operation.state.activityBootstrap = { entry: openEntry, capture: null };
    void chatDispatchService
      .scanWorkspace(canonicalWorkspace.workspaceId, canonicalWorkspace.attachmentId)
      .catch(logUnlessClosedCopy("[desktop] chat dispatch workspace-open scan:"));
    queueChatBookmarkProjection(canonicalWorkspace.workspaceId);
    shareRosters.open(canonicalWorkspace.workspaceId);
  }
  // Automations run where changes are captured: never in a shared view.
  if (
    openEntry !== null &&
    capture !== null &&
    operation.state.activityBootstrap?.entry === openEntry &&
    operation.state.activityBootstrap.capture !== capture
  ) {
    operation.state.activityBootstrap = { entry: openEntry, capture };
    automationHosts.open(canonicalWorkspace.workspaceId);
    void operation.state.collectionAutomations.open();
    operation.state.relayedPresses.start();
    reconcileLocalCollectionApps(canonicalWorkspace);
    sendCollectionsUpFor(canonicalWorkspace);
    resumeLinkRewrites(canonicalWorkspace, operation.signal);
  }
  // The window's first status names live editing as every later read does, so
  // Notices does not take a missing field for a recovery.
  return { ...result, ...ownerLive.status(canonicalWorkspace.workspaceId) };
}

// Responses a local Collection app admitted before a quit, crash, or engine
// restart settle once the engine is back. Only an existing store opens.
function reconcileLocalCollectionApps(workspace: { workspaceId: string; rootPath: string }): void {
  void reconcileExistingLocalCollectionApps(workspace.rootPath, () =>
    localDatasetHostFor(workspace, new AbortController().signal),
  ).catch((error) => {
    if (!(error instanceof CollectionsRefusalError))
      console.warn("[desktop] local Collection app reconciliation:", error);
  });
}

// A workspace that syncs keeps its Collections on its server. Starting to sync
// sends the ones this computer kept first. One a workspace that already synced
// still keeps goes in the background when the workspace opens. Only an existing
// store opens. A Collection that didn't arrive says why when it is opened, and
// opening it tries again.
function collectionsSendUpFor(binding: WorkspaceAuthorityBinding<RegistryEntry>) {
  return createAttachmentCollectionsSendUp<RegistryEntry>(binding, {
    findWorkspace,
    retirementSignal: (workspaceId, attachmentId) =>
      workspaceAuthorities.attachmentRetirementSignal(workspaceId, attachmentId),
    storeExists: localDatasetStoreExists,
    localHost: localDatasetHostFor,
    transferSession,
    server: (workspace) => remoteForWorkspace(workspace, { allowPaused: true }),
    reported: (unsent) => {
      for (const [datasetId, error] of unsent)
        console.warn(
          `[desktop] Collection ${datasetId} didn't reach the workspace's server:`,
          error,
        );
      // The window's Collections list reads again, now with the ones that arrived.
      notifyRenderer({ workspaceId: binding.workspaceId });
    },
  });
}
function sendCollectionsUpFor(workspace: RegistryEntry & { attachmentId?: symbol }): void {
  if (!collectionsServer(workspace)) return;
  void withWorkspaceAttachment(workspace, (lease) =>
    lease.state.collectionsSendUp.start().catch((error: unknown) => {
      if (!(error instanceof CollectionsRefusalError))
        console.warn("[desktop] sending Collections to the workspace's server:", error);
    }),
  );
}

function resumeLinkRewrites(
  workspace: EngineWorkspace & { readOnly?: boolean; shareView?: unknown },
  signal: AbortSignal,
): void {
  if (workspace.readOnly || workspace.shareView !== undefined) return;
  void resumeWorkspaceLinkRewrites(workspace, {
    workspaceId: workspace.workspaceId,
    signal,
    history: {
      rewriteHistoryLinks: (input) =>
        withEngineAdapter(workspace, (adapter) => adapter.rewriteHistoryLinks(input)).then(
          (result) => {
            if (!result) throw new Error("The workspace engine is not running.");
            return result;
          },
        ),
    },
  })
    .then(() => workspaceShareMoves?.resume(workspace.workspaceId))
    .catch((error) => console.warn("[desktop] link rewrite recovery:", error));
}

function openWorkspaceActivityWith(
  workspace: CreatedWorkspace,
  options: WorkspaceActivityOpenOptions,
  ensureOpen: (
    workspace: CreatedWorkspace,
    options: WorkspaceActivityOpenOptions,
  ) => Promise<SyncStatusResult>,
): Promise<SyncStatusResult> {
  return withPhysicalWorkspaceOperation(workspace.workspaceId, (operation) =>
    openWorkspaceActivityForOperation(operation, options, ensureOpen),
  );
}

async function openWorkspaceActivity(
  workspace: CreatedWorkspace,
  options: WorkspaceActivityOpenOptions = {},
): Promise<SyncStatusResult> {
  return openWorkspaceActivityWith(workspace, options, ensureWorkspaceActivityOpen);
}

async function openWorkspaceActivityUnderEngineStoreLock(
  workspace: CreatedWorkspace,
  options: WorkspaceActivityOpenOptions = {},
): Promise<SyncStatusResult> {
  return openWorkspaceActivityWith(
    workspace,
    options,
    ensureWorkspaceActivityOpenUnderEngineStoreLock,
  );
}

async function startAgentRunWithWorkspaceActivity(
  workspace: CreatedWorkspace,
  agentId: string,
): Promise<StartedAgentRun> {
  let run: StartedAgentRun | undefined;
  await openWorkspaceActivity(workspace, {
    whileEngineStoreLockHeld: async () => {
      run = await agentIntegration.startAgentRun(workspace.workspaceId, agentId);
    },
  });
  if (!run) throw new Error("The agent run did not start.");
  return run;
}

async function requireEngineCaptureForOperation(operation: DesktopWorkspaceOperation) {
  await openWorkspaceActivityForOperation(operation, {}, ensureWorkspaceActivityOpen);
  operation.assertCurrent();
  const workspace = operation.workspace;
  const capture = activity.engineCaptureFor(workspace.workspaceId);
  if (!capture) {
    throw new Error(captureRefusal("Collections"));
  }
  return { workspace, capture };
}

// New record in a share view's Collection: the Collection page's New record,
// and an agent's in a joined workspace. Null when the Collection is this
// workspace's own.
async function createShareViewRecord(
  operation: DesktopWorkspaceOperation,
  input: CreateCollectionRecordPayload,
) {
  const files = createShareViewFilesForOperation(operation);
  const found = await createOwnedWorkspaceFileReader({
    workspace: operation.workspace,
    files,
  }).resolveShare(`${input.collectionPath}/collection.yaml`);
  operation.assertCurrent();
  if (found) {
    const resolved = resolveRegisteredShareViewFilesTarget(operation.workspace, found.target);
    if (!resolved || resolved.kind !== "standalone")
      throw new Error("Open this share as a workspace to create a record.");
    return await createReceivedShareRecord(input, {
      target: found.target,
      resolved,
      files,
      collectionPath: found.path.slice(0, -"/collection.yaml".length),
      assertCurrent: () => {
        operation.assertCurrent();
        if (
          JSON.stringify(
            resolveRegisteredShareViewFilesTarget(operation.workspace, found.target),
          ) !== JSON.stringify(resolved)
        ) {
          throw new Error("The shared file session changed. Open the Collection again.");
        }
      },
      checkAuthority: async () => {
        await warmCredentialCache();
        operation.assertCurrent();
        const credentials = cachedCredentials;
        // Another account is never asked about this share's access.
        if (sharedViewOf(operation.workspace.workspaceId)?.writer === "other")
          throw new SharedFileReadOnlyError(JOINED_BY_ANOTHER_ACCOUNT);
        if (
          !credentials?.relayUrl ||
          (resolved.relayUrl && !relayUrlsMatch(resolved.relayUrl, credentials.relayUrl))
        )
          return null;
        const generation = credentialCacheGeneration;
        try {
          const relay = { baseUrl: credentials.relayUrl, token: credentials.token };
          const info = await fetchShareViewInfo({ relay, shareId: resolved.shareId! });
          operation.assertCurrent();
          if (generation !== credentialCacheGeneration)
            throw new Error("The shared file session changed.");
          if (!info.selector) throw new Error("This Collection does not have Edit access.");
          if (info.selector.wholeWorkspace !== true) return { selector: info.selector };
          // The stored reach can predate the grant: the relay's reach now decides.
          const reach = await fetchShareViewReach({ relay, shareId: resolved.shareId! });
          operation.assertCurrent();
          if (generation !== credentialCacheGeneration)
            throw new Error("The shared file session changed.");
          return { selector: info.selector, reach };
        } catch (error) {
          operation.assertCurrent();
          if (generation !== credentialCacheGeneration)
            throw new Error("The shared file session changed.");
          if (
            error instanceof TypeError ||
            (error instanceof DOMException && error.name === "TimeoutError")
          )
            return null;
          throw error;
        }
      },
      withLease: (work) => withStaleSensitiveWorkspaceOperation(operation.workspace.rootPath, work),
      recordStatus: (path) =>
        requireEngineSessions().run(
          {
            workspaceId: resolved.storeWorkspaceId,
            rootPath: resolved.rootPath,
            shareMount: true,
            ...(resolved.kind === "standalone"
              ? { attachmentId: operation.workspace.attachmentId }
              : {}),
          },
          async (binding) => {
            const selector = recordedShareSelector(resolved.grantedSelector);
            const statuses = await shareRecordStatuses(
              new WorkspaceDaemonRequester(binding.client),
              {
                workspaceId: resolved.storeWorkspaceId,
                shareId: resolved.shareId!,
                paths: [path],
                grantedSelector: selector ? engineGrantedSelector(selector) : null,
              },
              { workspace: binding.workspace },
            );
            return statuses[path] ?? null;
          },
        ),
      shareViewEdited: () => {
        shareDirectWrites?.recordCreated(input.workspaceId);
        notifyRenderer({ workspaceId: input.workspaceId });
      },
    });
  }
  return null;
}

// Workspace authority for one collection write: a writable workspace with a
// running engine capture, plus the local engine adapter and capture
// announcements the adoption wait reads through. Collection writes land on
// the physical workspace's own engine (a received share view is refused as
// read-only before this). Without a caller's signal, the write lives as long
// as the workspace operation. `person` is read when the write was requested.
async function collectionEditContextFor(
  operation: DesktopWorkspaceOperation,
  person: LocalPersonAuthor,
  editSignal?: AbortSignal,
): Promise<CollectionRecordEditContext> {
  const { capture } = await requireEngineCaptureForOperation(operation);
  return collectionEditContextWith(operation, capture, editSignal ?? operation.signal, person);
}

function collectionEditContextWith(
  operation: DesktopWorkspaceOperation,
  capture: DesktopRecordEditHost["capture"],
  signal: AbortSignal,
  person: LocalPersonAuthor,
): CollectionRecordEditContext {
  const workspace = operation.workspace;
  assertWritableWorkspace(workspace);
  return desktopRecordEditContext({
    capture,
    workspaceRoot: workspace.rootPath,
    person,
    withAdapter: (work) => withEngineAdapter(workspace, work),
    onCaptureSettled: (listener) => {
      const daemon = desktopEngine.daemon;
      if (!daemon) throw new Error("The workspace engine is not running.");
      return onWorkspaceCaptureSettled(daemon, workspace.workspaceId, listener);
    },
    signal,
  });
}

function inboxHostForOperation<State>(
  operation: WorkspaceAuthorityOperation<RegistryEntry & { readonly attachmentId?: symbol }, State>,
): WorkspaceInboxHost {
  const workspace = operation.workspace;
  const capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
  if (!capture) {
    throw new Error("The workspace engine is not running.");
  }
  const history = createOperationHistory((work) => withEngineAdapter(workspace, work));
  return {
    capture,
    withAdapter: (work) => withEngineAdapter(workspace, work),
    onCaptureSettled: (listener) => {
      const daemon = desktopEngine.daemon;
      if (!daemon) throw new Error("The workspace engine is not running.");
      return onWorkspaceCaptureSettled(daemon, workspace.workspaceId, listener);
    },
    personDisplayName: localUserDisplayName,
    registeredRoots: () => listWorkspaces().map((entry) => entry.rootPath),
    moveFile: async ({ fromPath, toPath, author }) => {
      const complete = await prepareMoveWorkspacePathAs(operation, { fromPath, toPath }, author, {
        capture,
        requestId: `inbox-move:${randomUUID()}`,
        trashItem: (path) => shell.trashItem(path),
        beforeMove: (storedSpelling) =>
          moveAcceptedEdits.beforeMove(workspace.workspaceId, storedSpelling),
        linkRewrites: history.rewriteHistoryLinks
          ? {
              workspaceId: workspace.workspaceId,
              signal: operation.signal,
              history: { rewriteHistoryLinks: history.rewriteHistoryLinks.bind(history) },
            }
          : undefined,
        markDeleted: (path) => {
          if (workspace.attachmentId) {
            engineYDocSessionIpc
              .fileMutationPort()
              .markDeletedUnderPath(workspace.attachmentId, path);
          }
        },
      });
      const outcome = await complete();
      if (!outcome.ok) throw new Error(outcome.reason);
      return {
        fromPath: outcome.fromPath,
        toPath: outcome.toPath,
        ...(outcome.operationId ? { operationId: outcome.operationId } : {}),
      };
    },
    undoOperation: async (operationId, author) => {
      const resolvedAuthor: MomentWriteAuthor =
        author.kind === "agent"
          ? {
              ...author,
              onBehalfOf: author.onBehalfOf ?? (await localPerson()).humanId,
            }
          : author.kind === "human"
            ? author
            : await localPerson();
      const outcome = await undoWorkspaceHistoryOperation(
        operation,
        { operationId },
        resolvedAuthor,
        {
          history,
          agent: resolvedAuthor.kind === "agent",
        },
      );
      if (!outcome.ok) throw new Error(outcome.reason);
    },
    onChanged: (paths) => {
      notifyRenderer({
        workspaceId: workspace.workspaceId,
        ...(paths ? { paths: [...paths] } : {}),
      });
      activity.queueCloudSync(workspace.workspaceId);
    },
  };
}

// A workspace text file, or null when there is none.
async function readWorkspaceTextIfPresent(rootPath: string, relativePath: string) {
  try {
    return await readWorkspaceText(rootPath, relativePath);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "")) return null;
    throw error;
  }
}

// The one timer for every open workspace's schedules.
const automationScheduler = new AutomationScheduler({
  clock: {
    now: Date.now,
    monotonic: () => performance.now(),
    setTimer: (wake, delayMs) => setTimeout(wake, delayMs),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  },
  onError: (context, error) => console.warn(`[desktop] Schedules: ${context}:`, error),
  onRecord: (workspaceId, record) => {
    void scheduleRecords
      .save(workspaceId, record)
      .catch((error: unknown) =>
        console.warn(`[desktop] Schedules: keep the record of workspace "${workspaceId}":`, error),
      );
    void appLifecycle
      .backgroundReasonsChanged()
      .catch((error: unknown) => console.error("[desktop] dispatch tray:", error));
  },
  openInBackground: (workspaceId) => runSchedulesInBackground(workspaceId),
  // Posted to the owner, and kept here until it reaches the relay.
  onSkipped: (workspaceId, schedule, skipped) =>
    noticeStore().postNotice(skippedRunsNotice({ workspaceId, schedule, skipped })),
  onSkipWithdrawn: (workspaceId, schedule, skipped) =>
    noticeStore().withdraw(skippedRunsNotice({ workspaceId, schedule, skipped }).noticeId),
});

// What each workspace's schedules need when no window has it open.
const scheduleRecords = createScheduleRecords(join(stateDir(), "schedules"));
const runNowIntents = createRunNowIntents(join(stateDir(), "run-now.json"));

// The agent an automation wakes, on or off: dispatch says when it is off.
async function readyAgent(): Promise<WokenAgent | null> {
  return wokenAgent((await readCachedUserSettingsFile(stateDir())).settings);
}

// A wake that needs a runner waits while the automation agent is off.
async function agentRunnerReady(): Promise<boolean> {
  return automationAgent((await readCachedUserSettingsFile(stateDir())).settings)?.enabled === true;
}

async function wakeAutomationAgent(
  workspace: { workspaceId: string; rootPath: string; attachmentId?: symbol },
  signal: AbortSignal,
  message: AutomationChatMessage,
  waitForDispatch = false,
): Promise<void> {
  const { workspaceId } = workspace;
  await withWorkspaceAttachmentAsync(workspace, async (lease) => {
    signal.throwIfAborted();
    const place = { workspaceId, store: linkedChatStoreFor(lease) };
    const local = {
      writer: { via: "automation" as const, ...message.automation, local: true as const },
      signal,
      body: message.body,
      messageId: message.messageId,
      idempotencyKey: message.effectId,
      resolveAttachments: async () => [],
    };
    await wakeAgent(
      {
        posted: async (messageId) => {
          signal.throwIfAborted();
          const posted = await findChatMessage(place.store, workspaceId, messageId);
          if (posted === null) return null;
          const channelId = await place.store.findThreadChannelId({
            workspaceId,
            threadId: posted.threadId,
          });
          const agentId =
            channelId === null
              ? undefined
              : (await place.store.listChannels({ workspaceId })).find(
                  (channel) => channel.id === channelId,
                )?.agentId;
          if (agentId === undefined)
            throw new Error("dohc could not find the agent chat this automation's message is in.");
          return { threadId: posted.threadId, agentId };
        },
        readyAgent,
        agentChannelId: async (agent) => {
          signal.throwIfAborted();
          return (
            await place.store.ensureAgentChannel({
              workspaceId,
              agentId: agent.id,
              name: agent.name,
            })
          ).id;
        },
        threadExists: async (threadId) =>
          (await place.store.findThreadChannelId({ workspaceId, threadId })) !== null,
        start: ({ channelId, message: wake, ownThread }) =>
          chatWrites.startThread(place, {
            ...local,
            channelId,
            threadId: wake.threadId,
            ownThread,
          }),
        send: ({ message: wake }) =>
          chatWrites.sendMessage(place, { ...local, threadId: wake.threadId }),
        recordTrigger: (trigger) => {
          signal.throwIfAborted();
          return chatDispatchService.recordTrigger(workspace, trigger);
        },
        scan: () => {
          signal.throwIfAborted();
          const scan = chatDispatchService.scanWorkspace(workspaceId, lease.binding.attachmentId);
          if (waitForDispatch) return scan;
          void scan.catch(logUnlessClosedCopy("[desktop] chat dispatch scan:"));
        },
      },
      message,
    );
  });
}

const automationWakeConsumer = createAutomationWakeConsumer({
  intents: createAutomationWakeIntents(join(stateDir(), "automation-wakes.json")),
  pending: () => noticeStore().pendingAutomationWakes(),
  skipped: (intent) => noticeStore().skipAutomationWake(intent),
  ready: async (intent, needsRunner) => {
    const session = await noticeSession();
    return (
      session !== null &&
      session.account.key === intent.account &&
      session.reachFor(intent.workspaceId)?.workspaceId === intent.workspaceId &&
      (!needsRunner || (await agentRunnerReady())) &&
      session.isCurrent()
    );
  },
  enabledIfOpen: async (intent) => {
    const workspace = findWorkspace(intent.workspaceId);
    if (!workspace || workspace.shareView !== undefined) return undefined;
    return await withWorkspaceAttachment(workspace, (held) => {
      if (!workspaceActivity.isOpen(held.state.activity) || held.state.activityClosing)
        return undefined;
      return held.state.collectionAutomations.enabledForWake(intent.wake.automationId);
    });
  },
  enabled: async (intent) => {
    const workspace = findWorkspace(intent.workspaceId);
    if (!workspace || workspace.shareView !== undefined) return false;
    await desktopEngine.startup;
    const release = await acquireDispatchRunActivity(workspace);
    try {
      const automations = withWorkspaceAttachment(
        workspace,
        (held) => held.state.collectionAutomations,
      );
      if (!automations) throw new Error("dohc could not read this workspace's automations.");
      if (!activity.engineCaptureFor(workspace.workspaceId))
        throw new Error("dohc could not open this workspace's automations.");
      await automations.open();
      return await automations.enabledForWake(intent.wake.automationId);
    } finally {
      await release();
    }
  },
  dismiss: (intent) =>
    noticeStore().dismissFirst({ store: "account", noticeId: intent.noticeId }, intent.account),
  wake: async (intent, message) => {
    const session = await noticeSession();
    const signal = ownerDeliveryCredentialLifetime.signal;
    const workspace = findWorkspace(intent.workspaceId);
    if (
      !session ||
      session.account.key !== intent.account ||
      !session.isCurrent() ||
      session.reachFor(intent.workspaceId)?.workspaceId !== intent.workspaceId ||
      !workspace ||
      workspace.shareView !== undefined
    )
      throw new Error("The wake's account or workspace changed.");
    await desktopEngine.startup;
    signal.throwIfAborted();
    const release = await acquireDispatchRunActivity(workspace);
    try {
      signal.throwIfAborted();
      if (
        !session.isCurrent() ||
        session.reachFor(intent.workspaceId)?.workspaceId !== intent.workspaceId
      ) {
        throw new Error("The wake's account or workspace changed.");
      }
      const automations = withWorkspaceAttachment(
        workspace,
        (held) => held.state.collectionAutomations,
      );
      if (!automations) throw new Error("dohc could not read this workspace's automations.");
      if (!activity.engineCaptureFor(workspace.workspaceId))
        throw new Error("dohc could not open this workspace's automations.");
      await automations.open();
      if (await automations.enabledForWake(intent.wake.automationId))
        await wakeAutomationAgent(workspace, signal, message, true);
    } finally {
      await release();
    }
  },
  onError: (error) => console.error("[desktop] agent wake:", error),
});

// At start, every workspace this computer ran schedules for waits for its
// next due time, open or not.
async function watchRecordedSchedules(): Promise<void> {
  for (const { workspaceId, record } of await scheduleRecords.readAll()) {
    const workspace = findWorkspace(workspaceId);
    if (workspace === null || workspace.shareView !== undefined)
      await scheduleRecords
        .save(workspaceId, null)
        .catch((error: unknown) =>
          console.warn(`[desktop] Schedules: remove the record of "${workspaceId}":`, error),
        );
    else automationScheduler.watch(workspaceId, record);
  }
  await refreshDispatchTray();
}

// A schedule of a workspace no window has open is due. Open it the way
// background dispatch does, let the scheduler claim and the executor run,
// then close what this opened.
async function runSchedulesInBackground(workspaceId: string): Promise<void> {
  const registered = findWorkspace(workspaceId);
  if (registered === null || registered.shareView !== undefined) {
    automationScheduler.remove(workspaceId);
    await scheduleRecords.save(workspaceId, null);
    return;
  }
  await desktopEngine.startup;
  const release = await acquireDispatchRunActivity(registered);
  try {
    const automations = withWorkspaceAttachment(
      registered,
      (held) => held.state.collectionAutomations,
    );
    if (automations && activity.engineCaptureFor(workspaceId)) {
      automationHosts.open(workspaceId);
      await automations.open();
      await automationScheduler.idle();
      await automations.idle();
    }
  } finally {
    // A window or the CLI that opened the workspace meanwhile keeps it open.
    await release();
  }
}

// Run now on a skipped schedule's notice. The notice's first dismissal on
// the relay picks the one computer that runs it; this one opens the
// workspace the way a due time would, claims the run, and lets it run.
// Resolves to null once the run started here, or to why it did not.
async function runSkippedScheduleNow(
  ref: NoticeRef,
  account: string | null,
): Promise<string | null> {
  const listed = await noticeStore().list();
  const notice = listed.notices.find(
    (row) => row.store === ref.store && row.noticeId === ref.noticeId,
  );
  const automationId = notice?.target?.automation;
  if (
    !notice ||
    notice.kind !== "schedule-skipped" ||
    !automationId ||
    notice.workspaceId === null
  ) {
    return "This Notice has no schedule to run.";
  }
  // Saved before the dismissal, so a crash before the claim resumes it.
  const intent: RunNowIntent = {
    notice: ref,
    account,
    workspaceId: notice.workspaceId,
    automationId,
  };
  await runNowIntents.save(intent);
  return await continueRunNow(intent);
}

// The rest of a Run now, from its saved intent. The relay names this
// computer as the dismissal's winner, so asking again answers "first" again,
// and the engine's claim is one per notice, so a repeat runs nothing twice.
async function continueRunNow(intent: RunNowIntent): Promise<string | null> {
  const workspace = findWorkspace(intent.workspaceId);
  if (!workspace || workspace.shareView !== undefined) {
    await runNowIntents.remove(intent.notice);
    return "This workspace is not on this computer. Run it from the computer that has it.";
  }
  await desktopEngine.startup;
  const release = await acquireDispatchRunActivity(workspace);
  try {
    const automations = withWorkspaceAttachment(
      workspace,
      (held) => held.state.collectionAutomations,
    );
    if (!automations || !activity.engineCaptureFor(workspace.workspaceId)) {
      return "dohc could not open this workspace to run the automation.";
    }
    automationHosts.open(workspace.workspaceId);
    await automations.open();
    // Checked before the dismissal: a computer that cannot run it leaves
    // the notice for one that can.
    const refusal = await automations.runNowRefusal(intent.automationId);
    if (refusal !== null) {
      await runNowIntents.remove(intent.notice);
      return refusal;
    }
    const dismissal = await noticeStore().dismissFirst(intent.notice, intent.account);
    // The dismissal may have landed with its answer lost: the intent stays,
    // and the next start or window focus asks again.
    if (dismissal === "unanswered")
      return "dohc could not reach your server. It runs this once it does.";
    // Not first: another computer's Run now claimed it, or someone marked it Done, perhaps
    // before a phone restored it. Which one isn't known here, so the words claim neither.
    if (dismissal === "not-first") {
      await runNowIntents.remove(intent.notice);
      return "This Notice was already handled, so Run now will not start it.";
    }
    if (!(await automations.runNow(intent.automationId, intent.notice.noticeId))) {
      return "dohc could not start the automation. It will try again when you reopen or focus dohc.";
    }
    // The claim is in the engine now; it runs from there.
    await runNowIntents.remove(intent.notice);
    await automations.idle();
    return null;
  } finally {
    await release();
  }
}

// Try again from a failed run's notice, on the computer that ran it. A
// workspace no window has open opens the way a due schedule's does, and
// stays open until the run settles.
async function retryAutomationFromNotice(
  notice: NoticeRow,
  input: { automationId: string; claimId: string; startOver: boolean },
): Promise<CollectionAutomationRetry> {
  const workspace =
    notice.workspaceId !== null
      ? findWorkspace(notice.workspaceId)
      : (listWorkspaces().find((entry) => entry.shareView?.shareId === notice.recipientShareId) ??
        null);
  if (!workspace)
    return { status: "refused", reason: "This workspace is not on this computer anymore." };
  await desktopEngine.startup;
  const release = await acquireDispatchRunActivity(workspace);
  const automations = withWorkspaceAttachment(
    workspace,
    (held) => held.state.collectionAutomations,
  );
  let result: CollectionAutomationRetry | null = null;
  try {
    if (!automations)
      return {
        status: "refused",
        reason: "dohc could not open this workspace to run the automation.",
      };
    await automations.open();
    result = await automations.retry(input);
    return result;
  } finally {
    if (automations && result?.status === "queued") {
      void automations
        .idle()
        .finally(release)
        .catch((error: unknown) =>
          console.warn(`[desktop] Try again in ${workspace.workspaceId}:`, error),
        );
    } else {
      await release();
    }
  }
}

// Someone switched off an automation. The person who changed it last hears
// who did, as History names them, unless they did it themselves. Only the
// owner's computer keeps that History, and only a synced workspace has
// anyone else to tell.
async function sendSwitchedOffNotice(
  workspaceId: string,
  switched: AutomationSwitchedOff,
): Promise<void> {
  const history = ownerHistory(workspaceId);
  if (history === null) return;
  const path = `${switched.collectionPath}/automations.yaml`;
  const { capture, ownerUserId, grants } = history;
  const found = await whoSwitchedOff(capture, { path, id: switched.id, ownerUserId });
  if (found === null) return;
  const switcherName = switcherNameFor({
    switchedOffBy: found.switchedOffBy,
    recipient: found.lastChangedBy,
    ownerUserId,
    ownerName: cachedPreferredName ?? null,
    emailOf: (userId) =>
      grants.find((grant) => grant.recipientUserId === userId && grant.recipientEmail !== null)
        ?.recipientEmail ?? null,
  });
  const notice = switchedOffNotice({ workspaceId, switched, path, ...found, switcherName });
  if (notice !== null) await noticeStore().postNotice(notice);
}

// Who changed an automation last, as the owner's History names them. Null
// on any other computer, which does not keep who changed what.
async function automationLastChangedBy(
  workspaceId: string,
  automationId: string,
): Promise<string | null> {
  const history = ownerHistory(workspaceId);
  const parsed = collectionAutomationsOf(workspaceId)?.locate(automationId) ?? null;
  if (history === null || parsed === null) return null;
  return await whoChangedLast(history.capture, {
    path: `${parsed.collectionPath}/automations.yaml`,
    id: parsed.id,
    ownerUserId: history.ownerUserId,
  });
}

// The History of a synced workspace this computer owns, where it records
// who changed each file; null for any other, which has nobody else to tell.
function ownerHistory(workspaceId: string) {
  const entry = findWorkspace(workspaceId);
  const capture = activity.engineCaptureFor(workspaceId);
  if (!entry?.remote || entry.shareView !== undefined || !capture) return null;
  return {
    capture,
    ownerUserId: entry.remote.ownerUserId,
    grants: entry.shareRoster?.grants ?? [],
  };
}

// Every Run now a crash or a lost answer left unfinished.
let resumingRunNow: Promise<void> | null = null;
function resumeRunNow(): void {
  resumingRunNow ??= (async () => {
    for (const intent of await runNowIntents.list()) {
      const note = await continueRunNow(intent).catch((error: unknown) =>
        error instanceof Error ? error.message : String(error),
      );
      if (note !== null) console.warn(`[desktop] Run now for "${intent.notice.noticeId}": ${note}`);
    }
  })()
    .catch((error: unknown) =>
      console.warn("[desktop] Run now: read what was left unfinished:", error),
    )
    .finally(() => {
      resumingRunNow = null;
    });
}

// The last window closed and dohc stays in the tray for its schedules: a
// workspace no window, CLI call, or background run holds closes, and its
// schedules wait in their records.
async function releaseIdleWorkspaces(): Promise<void> {
  // Agent dispatch watches the open workspaces, and kept them open before
  // schedules could keep dohc running.
  if (dispatchKeepsRunning()) return;
  for (const workspaceId of activity.listOpenWorkspaceIds()) {
    const workspace = findWorkspace(workspaceId);
    if (!workspace) continue;
    // The windows left, so their hold goes, even while a background run
    // still holds the workspace: that run's release closes it.
    const left = withWorkspaceAttachment(workspace, (held) => {
      if (rendererWorkspaceSessions.isAttachmentOpen(held.binding.attachmentId)) return false;
      leaveForeground(held.state);
      return true;
    });
    if (left) {
      await closeDispatchRunActivity(workspace, { unlessInUse: true }).catch((error: unknown) =>
        console.warn(`[desktop] Could not close idle workspace "${workspaceId}":`, error),
      );
    }
  }
}

const AUTOMATION_HOST_REQUEST_TIMEOUT_MS = 15_000;

function announceScheduleHost(workspaceId: string): void {
  windowEmit.scheduleHostChanged(workspaceId);
}

// Which of the owner's computers runs each open synced workspace's
// schedules, as the relay records it.
const automationHosts = createAutomationHosts({
  installId: localInstallationId,
  label: () => computerLabel(hostname()),
  synced: (workspaceId) => findWorkspace(workspaceId)?.remote !== undefined,
  send: async (workspaceId, request, signal) => {
    const workspace = findWorkspace(workspaceId);
    if (!workspace) return null;
    let credentials: CloudSessionCredentials;
    try {
      ({ credentials } = await remoteForWorkspace(workspace));
    } catch {
      // Signed out, or signed in to another account or server.
      return null;
    }
    if (!credentials.relayUrl) return null;
    const response = await relayShareResponseWithCredentials(
      credentials,
      `/sync/${encodeURIComponent(workspaceId)}/automation-host/${request.action}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request.body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS)])
          : AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
      },
    );
    return { status: response.status, body: await response.json().catch(() => undefined) };
  },
  stored: (workspaceId) => findWorkspace(workspaceId)?.automationHost,
  store: (workspaceId, host) => {
    setWorkspaceAutomationHost(workspaceId, host);
    announceScheduleHost(workspaceId);
  },
  startedHere: (workspaceId, startAfterMs, floorMs) =>
    automationScheduler.startedHere(workspaceId, startAfterMs, floorMs),
  hostChanged: (workspaceId) => {
    collectionAutomationsOf(workspaceId)?.hostChanged();
    // Whether this computer takes shared Button presses follows the host. A home opened before
    // sync was on stopped its press loop, so start it again when the host changes.
    withWorkspaceAttachment({ workspaceId }, (lease) => lease.state.relayedPresses)?.start();
  },
  // The release waits until the engine here claims no more Group messages,
  // and carries what it decided so the next host claims each one once.
  finishHere: async (workspaceId, stillHandingOver) => {
    const automations = collectionAutomationsOf(workspaceId);
    const released = automations
      ? await automations.releaseGroupSubscriptions(stillHandingOver)
      : null;
    if (released === null) return null;
    const throughMs = await automationScheduler.finishHere(workspaceId);
    if (throughMs === null) return null;
    // Carried so a step stopped here stays stopped on the next host.
    const reach = automations ? await automations.reachHandover() : null;
    return {
      throughMs,
      groups: released.handover,
      groupsWatched: released.watchedGeneration,
      reach,
    };
  },
  logError: (workspaceId, error) =>
    console.warn(`[desktop] Schedules in ${workspaceId}: automation host:`, error),
});

// The runs, Undo, and held steps of the owner's self-hosted server, through
// the relay's owner routes. Only the owner's own session asks; any other
// answers that the server has none to show.
const serverRuns = createServerRuns(async (workspaceId, request) => {
  const workspace = findWorkspace(workspaceId);
  if (!workspace || workspace.shareView !== undefined) return null;
  // A sign-in dohc could not read is not a sign-out, so the ask fails. The
  // failure comes from the load this ask waited on, not from shared state.
  const unreadable = await credentialSessionCache.warm(() => cloudLogin().credentials());
  if (unreadable) throw unreadable.error;
  let credentials: CloudSessionCredentials;
  let credentialGeneration: number;
  if (!workspace.remote) {
    // A workspace whose sync is paused asks the server that holds its Collections.
    const server = await serverCollectionsFor(
      workspace,
      AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    );
    if (server === null) return null;
    ({ credentials, credentialGeneration } = server);
  } else
    try {
      ({ credentials, credentialGeneration } = await remoteForWorkspace(workspace));
    } catch {
      // Signed out, or signed in to another account or server.
      return null;
    }
  if (!credentials.relayUrl) return null;
  const query =
    request.method === "GET" && request.query
      ? `?${new URLSearchParams(request.query).toString()}`
      : "";
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/automation-server/${request.action}${query}`,
    request.method === "GET"
      ? { method: "GET", signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS) }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request.body),
          signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
        },
  );
  return {
    status: response.status,
    body: await response.json().catch(() => undefined),
    asker: {
      account: credentials.userId,
      current: () => credentialCacheGeneration === credentialGeneration,
    },
  };
});

type WorkspaceSecretsMutation =
  | { kind: "set"; secret: WorkspaceSecretWriteInput }
  | { kind: "delete"; name: string }
  | { kind: "clear-local" };

async function changeWorkspaceSecrets(
  workspaceId: string,
  mutation: WorkspaceSecretsMutation,
): Promise<WorkspaceSecretsState> {
  const state = await workspaceSecretsState(workspaceId, mutation);
  collectionAutomationsOf(workspaceId)?.rosterChanged();
  return state;
}

async function workspaceSecretsState(
  workspaceId: string,
  mutation?: WorkspaceSecretsMutation,
): Promise<WorkspaceSecretsState> {
  const state = await readWorkspaceSecrets(workspaceId, mutation);
  if (state.kind !== "ready") return state;
  const uses = collectionAutomationsOf(workspaceId)?.secretUses();
  const localCopies =
    state.storage === "server" && (await localWorkspaceSecrets().hasSaved(workspaceId));
  let localCopyNames: string[] | undefined;
  if (localCopies && localWorkspaceSecrets().canKeep()) {
    try {
      const saved = await localWorkspaceSecrets().list(workspaceId);
      if (saved.length > 0) localCopyNames = saved.map((entry) => entry.name);
    } catch {
      // Corrupt or unreadable local vault: keep localCopies: true so the owner can delete it.
    }
  }
  return {
    ...state,
    ...(uses ? { uses: Object.fromEntries(uses) } : {}),
    ...(localCopies ? { localCopies: true as const } : {}),
    ...(localCopyNames ? { localCopyNames } : {}),
  };
}

async function copyLocalWorkspaceSecretsToServer(
  workspaceId: string,
  input: CopyLocalWorkspaceSecretsInput,
): Promise<CopyLocalWorkspaceSecretsResult> {
  const entry = findWorkspace(workspaceId);
  if (entry === null || entry.shareView !== undefined) {
    throw new Error("Workspace secrets are only available in workspaces you own.");
  }
  if (entry.remote === undefined && entry.pausedRemote === undefined) {
    throw new Error("Turn on sync before copying local secrets to your server.");
  }
  const syncPaused = entry.remote === undefined && entry.pausedRemote !== undefined;
  const { credentials, credentialGeneration } = await remoteForWorkspace(entry, {
    allowPaused: true,
  });
  return copyLocalWorkspaceSecrets({
    workspaceId,
    input,
    syncPaused,
    credentials,
    credentialGeneration,
    currentGeneration: () => credentialCacheGeneration,
    normalizeServerUrl,
    store: localWorkspaceSecrets(),
    requestRelay: (path, init) =>
      relayShareResponseWithCredentials(credentials, path, {
        ...init,
        signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
      }),
    relay: relayShareResponses,
    onComplete: () => {
      collectionAutomationsOf(workspaceId)?.rosterChanged();
    },
    refreshState: () => workspaceSecretsState(workspaceId),
  });
}

async function readWorkspaceSecrets(
  workspaceId: string,
  mutation?: WorkspaceSecretsMutation,
): Promise<WorkspaceSecretsState> {
  const entry = findWorkspace(workspaceId);
  if (entry === null || entry.shareView !== undefined) return { kind: "none" };
  if (mutation?.kind === "clear-local") {
    await localWorkspaceSecrets().clearWorkspace(workspaceId);
    return readWorkspaceSecrets(workspaceId);
  }
  const syncPaused = entry.remote === undefined && entry.pausedRemote !== undefined;
  if (entry.remote === undefined && entry.pausedRemote === undefined) {
    const store = localWorkspaceSecrets();
    if (!store.canKeep()) {
      if (mutation) throw new WorkspaceSecretStorageUnavailableError();
      return {
        kind: "unavailable",
        storage: "local",
        message:
          "This computer's system keychain is unavailable, so dohc cannot save workspace secrets here.",
      };
    }
    try {
      const secrets =
        mutation?.kind === "set"
          ? await store.set(workspaceId, mutation.secret)
          : mutation?.kind === "delete"
            ? await store.remove(workspaceId, mutation.name)
            : await store.list(workspaceId);
      return { kind: "ready", storage: "local", secrets, limit: MAX_WORKSPACE_SECRETS };
    } catch (error) {
      if (!mutation && error instanceof WorkspaceSecretVaultCorruptError) {
        return { kind: "unavailable", storage: "local", message: error.message, canDelete: true };
      }
      throw error;
    }
  }
  let credentials: CloudSessionCredentials;
  let credentialGeneration: number;
  try {
    ({ credentials, credentialGeneration } = await remoteForWorkspace(entry, {
      allowPaused: true,
    }));
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Sign in to your server to manage this workspace's secrets.";
    if (mutation) throw new Error(message);
    return { kind: "unavailable", storage: "server", message };
  }
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc accessed workspace secrets.");
  }
  const basePath = `/sync/${encodeURIComponent(workspaceId)}/secrets`;
  const requestRelay = async (path: string, init: RequestInit) => {
    const response = await relayShareResponseWithCredentials(credentials, path, {
      ...init,
      signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    });
    return {
      response,
      status: response.status,
      body: await response.json().catch(() => undefined),
    };
  };
  const parseRelaySecretsResponse = (body: unknown): WorkspaceSecretsState => {
    if (!body || typeof body !== "object") {
      throw new Error("dohc could not read this workspace's secrets.");
    }
    const rawSecrets = (body as { secrets?: unknown }).secrets;
    const rawLimit = (body as { limit?: unknown }).limit;
    if (!Array.isArray(rawSecrets)) {
      throw new Error("dohc could not read this workspace's secrets.");
    }
    const secrets = rawSecrets.map((item) => WorkspaceSecretSummary.parse(item));
    const limit =
      typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1
        ? rawLimit
        : MAX_WORKSPACE_SECRETS;
    return {
      kind: "ready",
      storage: "server",
      secrets,
      limit,
      serverUrl: credentials.serverUrl,
      ...(credentials.email ? { accountEmail: credentials.email } : {}),
      ...(syncPaused ? { syncPaused: true as const } : {}),
    };
  };
  if (mutation) {
    const answer =
      mutation.kind === "set"
        ? await requestRelay(`${basePath}/${encodeURIComponent(mutation.secret.name)}`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              mutation.secret.mode === "update-hosts"
                ? {
                    mode: "update-hosts",
                    usage: "http-header",
                    allowedHosts: mutation.secret.allowedHosts,
                    expectedGeneration: mutation.secret.expectedGeneration,
                    expectedCreatedAtMs: mutation.secret.expectedCreatedAtMs,
                  }
                : mutation.secret.usage === "http-header"
                  ? {
                      mode: mutation.secret.mode,
                      usage: mutation.secret.usage,
                      value: mutation.secret.value,
                      allowedHosts: mutation.secret.allowedHosts,
                    }
                  : {
                      mode: mutation.secret.mode,
                      usage: mutation.secret.usage,
                      value: mutation.secret.value,
                    },
            ),
          })
        : await requestRelay(`${basePath}/${encodeURIComponent(mutation.name)}`, {
            method: "DELETE",
          });
    relayShareResponses.throwIfEnded(answer.response);
    if (credentialCacheGeneration !== credentialGeneration) {
      throw new Error("Your account changed while dohc updated workspace secrets.");
    }
    if (answer.status !== 200) {
      const errorText =
        answer.body && typeof (answer.body as { error?: unknown }).error === "string"
          ? (answer.body as { error: string }).error
          : "dohc could not update this workspace's secrets.";
      throw new Error(errorText);
    }
    return parseRelaySecretsResponse(answer.body);
  }
  const listed = await requestRelay(basePath, { method: "GET" }).catch((error: unknown) => {
    if (relayUnreachable(error)) return null;
    throw error;
  });
  if (listed === null) {
    return {
      kind: "unavailable",
      storage: "server",
      message: "dohc could not reach your server to load workspace secrets.",
    };
  }
  relayShareResponses.throwIfEnded(listed.response);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc loaded workspace secrets.");
  }
  if (listed.status === 503) {
    return {
      kind: "unavailable",
      storage: "server",
      message:
        (listed.body as { code?: unknown } | null)?.code === "server_busy"
          ? "Your server is busy. Try again later."
          : "This server is not configured for workspace secrets.",
    };
  }
  if (listed.status !== 200) {
    throw new Error("dohc could not load this workspace's secrets.");
  }
  return parseRelaySecretsResponse(listed.body);
}

async function resolveIncomingWebhooksRelay(workspaceId: string, requireWritable: boolean) {
  const entry = findWorkspace(workspaceId);
  if (entry === null || entry.shareView !== undefined) {
    if (requireWritable) {
      throw new Error("Incoming webhooks are available only in workspaces you own.");
    }
    return { kind: "none" as const };
  }
  if (entry.remote === undefined && entry.pausedRemote !== undefined) {
    const message = "Sync is paused for this workspace. Resume sync to manage incoming webhooks.";
    if (requireWritable) throw new Error(message);
    return { kind: "unavailable" as const, message };
  }
  if (entry.remote === undefined) {
    const message =
      "Incoming webhooks require a synced workspace (dohc Drive or your self-hosted server). Turn on sync to create a webhook URL.";
    if (requireWritable) throw new Error(message);
    return { kind: "unavailable" as const, message };
  }
  let credentials: CloudSessionCredentials;
  let credentialGeneration: number;
  try {
    ({ credentials, credentialGeneration } = await remoteForWorkspace(entry));
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Sign in to your server to manage this workspace's incoming webhooks.";
    if (requireWritable) throw new Error(message);
    return { kind: "unavailable" as const, message };
  }
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc accessed incoming webhooks.");
  }
  return {
    kind: "connected" as const,
    credentials,
    credentialGeneration,
    serverOrigin: new URL(credentials.serverUrl).origin,
  };
}

async function listIncomingWebhooksState(workspaceId: string): Promise<IncomingWebhooksState> {
  return (await readIncomingWebhooksState(workspaceId)).state;
}

async function readIncomingWebhooksState(workspaceId: string) {
  const connection = await resolveIncomingWebhooksRelay(workspaceId, false);
  if (connection.kind !== "connected")
    return { state: connection, canvasListFolders: null, none: false };
  return readIncomingWebhooks(
    { workspaceId, ...connection },
    {
      relay: relayShareResponses,
      currentGeneration: () => credentialCacheGeneration,
      timeoutMs: AUTOMATION_HOST_REQUEST_TIMEOUT_MS,
    },
  );
}

async function createIncomingWebhookState(
  workspaceId: string,
  input: IncomingWebhookCreateInput,
): Promise<IncomingWebhookCreatedResult> {
  const connection = await resolveIncomingWebhooksRelay(workspaceId, true);
  if (connection.kind !== "connected") {
    throw new Error("Incoming webhooks are unavailable for this workspace.");
  }
  const { credentials, credentialGeneration } = connection;
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/webhooks`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  relayShareResponses.throwIfEnded(response);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc created an incoming webhook.");
  }
  if (response.status !== 201) {
    throw new Error(relayErrorMessage(body, "dohc could not create this incoming webhook."));
  }
  if (!body || typeof body !== "object") {
    throw new Error("dohc could not read the new incoming webhook.");
  }
  const raw = body as Record<string, unknown>;
  return IncomingWebhookCreatedResult.parse({
    webhook: raw.webhook,
    token: raw.token,
    endpointUrl: raw.endpointUrl,
    webhooks: raw.webhooks,
    limit: raw.limit,
  });
}

async function updateIncomingWebhookState(
  workspaceId: string,
  input: IncomingWebhookUpdateInput,
): Promise<IncomingWebhooksState> {
  const connection = await resolveIncomingWebhooksRelay(workspaceId, true);
  if (connection.kind !== "connected") {
    throw new Error("Incoming webhooks are unavailable for this workspace.");
  }
  const { credentials, credentialGeneration, serverOrigin } = connection;
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(input.webhookId)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, webhookId: undefined }),
      signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  relayShareResponses.throwIfEnded(response);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc updated this incoming webhook.");
  }
  if (response.status === 404) throw new Error(missingWebhookMessage(input.webhookId));
  if (response.status !== 200) {
    throw new Error(relayErrorMessage(body, "dohc could not update this incoming webhook."));
  }
  return parseIncomingWebhooksList(body, serverOrigin);
}

async function rotateIncomingWebhookState(
  workspaceId: string,
  webhookId: string,
): Promise<IncomingWebhookCreatedResult> {
  const connection = await resolveIncomingWebhooksRelay(workspaceId, true);
  if (connection.kind !== "connected") {
    throw new Error("Incoming webhooks are unavailable for this workspace.");
  }
  const { credentials, credentialGeneration } = connection;
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/rotate`,
    {
      method: "POST",
      signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  relayShareResponses.throwIfEnded(response);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc rotated this incoming webhook.");
  }
  if (response.status === 404) throw new Error(missingWebhookMessage(webhookId));
  if (response.status !== 200) {
    throw new Error(relayErrorMessage(body, "dohc could not rotate this incoming webhook."));
  }
  if (!body || typeof body !== "object") {
    throw new Error("dohc could not read the rotated incoming webhook.");
  }
  const raw = body as Record<string, unknown>;
  return IncomingWebhookCreatedResult.parse({
    webhook: raw.webhook,
    token: raw.token,
    endpointUrl: raw.endpointUrl,
    webhooks: raw.webhooks,
    limit: raw.limit,
  });
}

function missingWebhookMessage(webhookId: string): string {
  return `No incoming webhook ${webhookId} in this workspace.`;
}

async function deleteIncomingWebhookState(
  workspaceId: string,
  webhookId: string,
): Promise<{ state: IncomingWebhooksState; deleted: boolean }> {
  const connection = await resolveIncomingWebhooksRelay(workspaceId, true);
  if (connection.kind !== "connected") {
    throw new Error("Incoming webhooks are unavailable for this workspace.");
  }
  const { credentials, credentialGeneration, serverOrigin } = connection;
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}`,
    {
      method: "DELETE",
      signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  relayShareResponses.throwIfEnded(response);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc deleted this incoming webhook.");
  }
  if (response.status !== 200) {
    throw new Error(relayErrorMessage(body, "dohc could not delete this incoming webhook."));
  }
  return {
    state: parseIncomingWebhooksList(body, serverOrigin),
    deleted: (body as { deleted?: unknown }).deleted !== false,
  };
}

async function incomingWebhookShareStops(
  workspaceId: string,
  sharePaths: readonly string[],
  // `pushed` says the caller already sent what sync recorded, and `collections`
  // are the Document Collections a canvas share includes.
  options?: { pushed: true; collections?: readonly string[] },
): Promise<Array<{ webhookId: string; name: string; collectionPath: string }> | "unknown"> {
  // The server's own list folders, which a canvas share leaves out. Without
  // them every webhook within a shared path counts.
  const reached = await webhooksAShareWouldPause(
    sharePaths,
    {
      pushRecorded: async () => {
        if (!options?.pushed)
          await pushRecordedFirst(
            () => activity.pushRecorded(workspaceId),
            "a share's webhook check",
          );
      },
      list: async () => webhookListingOf(await readIncomingWebhooksState(workspaceId)),
    },
    options?.collections,
  );
  if (reached === "unknown") return "unknown";
  return reached.map((webhook) => ({
    webhookId: webhook.webhookId,
    name: webhook.name,
    collectionPath: webhook.collectionPath,
  }));
}

const RelayHttpApprovals = z.object({
  approvals: z.array(z.string()),
  secrets: z.array(WorkspaceSecretSummary).optional(),
});

function workspaceHttpApprovalsFor(workspaceId: string): CollectionHttpApprovalGate {
  const read: CollectionHttpApprovalGate["read"] = async () => {
    const entry = findWorkspace(workspaceId);
    if (entry === null || entry.shareView !== undefined) {
      return { approved: new Set(), secrets: [] };
    }
    if (entry.remote === undefined && entry.pausedRemote !== undefined) return null;
    if (entry.remote === undefined) {
      const [approved, secrets] = await Promise.all([
        localHttpApprovals().approved(workspaceId),
        localWorkspaceSecrets()
          .list(workspaceId)
          .catch(() => null),
      ]);
      return { approved, secrets };
    }
    let credentials: CloudSessionCredentials;
    let credentialGeneration: number;
    try {
      ({ credentials, credentialGeneration } = await remoteForWorkspace(entry));
    } catch {
      return null;
    }
    if (credentialCacheGeneration !== credentialGeneration) return null;
    const response = await relayShareResponseWithCredentials(
      credentials,
      `/sync/${encodeURIComponent(workspaceId)}/webhooks/http-approvals`,
      {
        method: "GET",
        signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
      },
    ).catch(() => null);
    if (
      response === null ||
      credentialCacheGeneration !== credentialGeneration ||
      response.status !== 200
    ) {
      return null;
    }
    const body = RelayHttpApprovals.safeParse(await response.json().catch(() => undefined));
    if (!body.success) return null;
    return { approved: new Set(body.data.approvals), secrets: body.data.secrets ?? null };
  };
  return {
    read,
    approve: async (input) => {
      await approveWorkspaceHttpStep(workspaceId, input);
    },
  };
}

async function approveWorkspaceHttpStep(
  workspaceId: string,
  input: HttpStepApprovalWriteInput,
): Promise<void> {
  const entry = findWorkspace(workspaceId);
  if (entry === null || entry.shareView !== undefined) {
    throw new Error("Webhooks are only available in your own workspaces.");
  }
  if (entry.remote === undefined && entry.pausedRemote !== undefined) {
    throw new Error(
      "Sync is paused for this workspace. Resume sync before allowing webhook steps.",
    );
  }
  if (entry.remote === undefined) {
    await localHttpApprovals().approve(workspaceId, input);
    return;
  }
  const { credentials, credentialGeneration } = await remoteForWorkspace(entry);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc saved this webhook confirmation.");
  }
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/webhooks/http-approvals`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS),
    },
  );
  relayShareResponses.throwIfEnded(response);
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc saved this webhook confirmation.");
  }
  if (response.status !== 200) {
    const body = (await response.json().catch(() => undefined)) as
      | { message?: unknown; error?: unknown }
      | undefined;
    const message =
      typeof body?.message === "string"
        ? body.message
        : typeof body?.error === "string"
          ? body.error
          : "dohc could not save this webhook confirmation on your server.";
    throw new Error(message);
  }
}

function localAppExternalFor(workspaceId: string): LocalAppExternal {
  const origin =
    process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged
      ? process.env.DOHC_TEST_APP_EXTERNAL_ORIGIN
      : undefined;
  return createLocalAppExternal({
    workspaceId,
    secrets: localWorkspaceSecrets(),
    unavailable: () => {
      const entry = findWorkspace(workspaceId);
      if (entry === null || entry.shareView !== undefined)
        return "Apps can call outside services only in your own workspaces.";
      if (entry.remote === undefined && entry.pausedRemote !== undefined)
        return "Sync is paused for this workspace. Resume sync before this app calls outside services.";
      return null;
    },
    ...(origin ? { transport: loopbackDeclaredHttpsTransport(origin) } : {}),
  });
}

function workspaceHttpWebhookExecutorFor(workspaceId: string): AutomationHttpWebhookExecutor {
  const localExecutor = createLocalOutboundWebhookExecutor({
    workspaceId,
    secrets: localWorkspaceSecrets(),
  });
  return {
    execute: async (input) => {
      const entry = findWorkspace(workspaceId);
      if (entry === null || entry.shareView !== undefined) {
        return {
          ok: false,
          reason: "Webhooks are only available in your own workspaces.",
          beforeSend: true,
        };
      }
      if (entry.remote === undefined && entry.pausedRemote !== undefined) {
        return {
          ok: false,
          reason: "Sync is paused for this workspace. Resume sync before sending webhooks.",
          beforeSend: true,
        };
      }
      if (entry.remote === undefined) {
        return localExecutor.execute(input);
      }
      return sendWebhookThroughRelay(input, {
        workspaceId,
        session: () => remoteForWorkspace(entry),
        currentGeneration: () => credentialCacheGeneration,
        relay: relayShareResponses,
      });
    },
  };
}

// Which of the owner's computers runs a workspace's schedules, for settings
// and the ⚡ panel, after a choose or take-over when one is given. This
// computer acts on the answer at once.
async function scheduleHostState(
  workspaceId: string,
  change?: { action: "choose" | "take-over"; body: Record<string, string | number> },
  localOnly = false,
): Promise<ScheduleHostResult> {
  const entry = findWorkspace(workspaceId);
  if (entry === null || entry.shareView !== undefined || (localOnly && entry.remote !== undefined))
    return { kind: "none" };
  if (entry.remote === undefined) {
    const here = thisComputer();
    let host = await scheduleComputer(entry.rootPath, here);
    // Taking over, this computer runs them from now on. The other one stops
    // at its next read, and may have run anything before now.
    if (
      change?.action === "take-over" &&
      host !== null &&
      !(host.kind === "computer" && host.computer.installId === here.installId)
    ) {
      host = (await runSchedulesOn(entry.rootPath, here))
        ? { kind: "computer", computer: here }
        : null;
      if (host !== null) {
        automationScheduler.startedHere(workspaceId, null, null);
        collectionAutomationsOf(workspaceId)?.hostChanged();
        announceScheduleHost(workspaceId);
      }
    }
    if (host === null)
      return { kind: "note", message: "Turn on sync to run this workspace's schedules." };
    if (host.kind === "unreadable") {
      const { cause } = readError(host.error);
      return {
        kind: "no-computer",
        message: withErrorWords(
          "No computer runs this workspace's schedules, because dohc could not read which one should.",
          host.error,
        ),
        ...(cause ? { cause } : {}),
      };
    }
    const { computer } = host;
    if (computer.installId === here.installId) return { kind: "this-computer" };
    return {
      kind: "another-computer",
      label: computer.label,
      // An installation by this computer's name may be an earlier one here.
      sameName: computer.label === here.label,
      waits: workspaceHosts.waitsElsewhere(workspaceId),
    };
  }
  let credentials: CloudSessionCredentials;
  let credentialGeneration: number;
  try {
    ({ credentials, credentialGeneration } = await remoteForWorkspace(entry));
  } catch (error) {
    return {
      kind: "note",
      message: error instanceof Error ? error.message : "Sign in to your server first.",
    };
  }
  const path = `/sync/${encodeURIComponent(workspaceId)}/automation-host`;
  const request = async (init: RequestInit & { action?: string }) => {
    const response = await relayShareResponseWithCredentials(
      credentials,
      init.action ? `${path}/${init.action}` : path,
      { ...init, signal: AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS) },
    );
    return {
      response,
      status: response.status,
      body: await response.json().catch(() => undefined),
    };
  };
  let answer = change
    ? await request({
        action: change.action,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change.body),
      })
    : await request({ method: "GET" }).catch((error: unknown) => {
        // Offline, a read says so where the host shows. A choice still fails.
        if (relayUnreachable(error)) return null;
        throw error;
      });
  if (answer === null) {
    return {
      kind: "note",
      message: "dohc could not reach your server to check which computer runs schedules.",
    };
  }
  // Another computer changed the host first: show it as it is now.
  if (change && answer.status === 409) answer = await request({ method: "GET" });
  relayShareResponses.throwIfEnded(answer.response);
  // An answer for an account that signed out meanwhile belongs to no one here.
  if (credentialCacheGeneration !== credentialGeneration) {
    throw new Error("Your account changed while dohc asked. Open this setting again.");
  }
  // The server refused the choice, as when it runs no more workspaces: say why.
  const refusal = change ? refusalOfAnswer(answer) : undefined;
  if (refusal !== undefined) throw new Error(refusal);
  const answered = hostOfAnswer(answer);
  const computers = computersOfAnswer(answer);
  if (answered === undefined || computers === undefined) {
    throw new Error("dohc could not read which computer runs this workspace's schedules.");
  }
  const host = automationHosts.learned(workspaceId, answered);
  const installId = localInstallationId();
  return {
    kind: "relay",
    generation: host?.generation ?? 0,
    hostInstallId: host?.installId ?? null,
    handoverFrom: host?.handoverFrom ?? null,
    computers: computers.map((computer) => ({
      ...computer,
      thisComputer: computer.installId === installId,
    })),
  };
}

// Where each workspace's schedules and Group triggers run: the relay's
// host, or for a workspace that does not sync, the computer its folder names.
const workspaceHosts = createWorkspaceHosts({
  here: thisComputer,
  workspace: findWorkspace,
  relay: automationHosts,
  hasHostTriggers: (workspaceId) =>
    collectionAutomationsOf(workspaceId)?.hasHostTriggers() ?? false,
  hostChanged: (workspaceId) => {
    collectionAutomationsOf(workspaceId)?.hostChanged();
    announceScheduleHost(workspaceId);
  },
  elsewhereChanged: announceScheduleHost,
  logError: (workspaceId, error) =>
    console.warn(
      `[desktop] could not read where workspace ${workspaceId} runs its automations:`,
      error,
    ),
});

// The relay's last release or take over, read at this host generation, as
// the engine takes it: 0 for none, with the handover when a release left it
// for this computer. The engine checks a handover again before it takes it.
async function automationGroupRelayRecord(
  workspaceId: string,
  generation: number,
  signal: AbortSignal,
): Promise<AutomationGroupRelayRecord> {
  const kept = await automationHandoverRecord(workspaceId, generation, signal);
  if (kept === null) return { generation: 0, handover: null };
  return {
    generation: typeof kept.generation === "number" ? kept.generation : 0,
    handover: kept.groups === null ? null : decodeAutomationGroupHandover(kept.groups),
  };
}

// The same record, as the executor takes the last host's reach verdicts:
// verdicts it cannot read count as none, so it holds what it cannot prove.
async function automationReachRelayRecord(
  workspaceId: string,
  generation: number,
  signal: AbortSignal,
): Promise<ReachRelayRecord> {
  const kept = await automationHandoverRecord(workspaceId, generation, signal);
  if (kept === null) return { generation: 0, reach: null, everShared: false };
  if (typeof kept.everShared !== "boolean")
    throw new Error(
      "The relay's Group handover read did not say whether the workspace was shared.",
    );
  return {
    generation: typeof kept.generation === "number" ? kept.generation : 0,
    reach: kept.reach === null ? null : parseReachHandover(kept.reach),
    everShared: kept.everShared,
  };
}

// The relay's last release or take over at this host generation, or null
// for a workspace that does not sync. Throws when the relay does not answer,
// or when `signal` aborts.
async function automationHandoverRecord(
  workspaceId: string,
  generation: number,
  signal: AbortSignal,
): Promise<{
  generation: unknown;
  groups: NonNullable<unknown> | null;
  reach: NonNullable<unknown> | null;
  everShared: unknown;
} | null> {
  const entry = findWorkspace(workspaceId);
  if (!entry?.remote) return null;
  const { credentials } = await remoteForWorkspace(entry);
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/automation-host/groups?generation=${generation}`,
    {
      method: "GET",
      signal: AbortSignal.any([signal, AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS)]),
    },
  );
  const body: unknown = await response.json().catch(() => undefined);
  const kept =
    response.status === 200 &&
    body &&
    typeof body === "object" &&
    (body as { ok?: unknown }).ok === true
      ? (body as { generation?: unknown; groups?: unknown; reach?: unknown; everShared?: unknown })
      : undefined;
  if (
    kept === undefined ||
    !(kept.generation === null || Number.isSafeInteger(kept.generation)) ||
    kept.groups === undefined ||
    kept.reach === undefined
  ) {
    throw new Error(`The relay answered the Group handover read with ${response.status}.`);
  }
  return {
    generation: kept.generation,
    groups: kept.groups,
    reach: kept.reach,
    everShared: kept.everShared,
  };
}

// Whether any computer can run this workspace's schedules and Group
// triggers as it stands. One that synced before, or whose folder has no
// record, needs sync on.
async function hostCanRun(workspaceId: string): Promise<boolean> {
  const entry = findWorkspace(workspaceId);
  if (entry === null || entry.shareView !== undefined) return false;
  return entry.remote !== undefined || (await readSyncHistory(entry.rootPath)) === "never-synced";
}

// Windows sends every top-level window WM_TIMECHANGE when the system clock
// is set, and the scheduler checks its due times again.
const WM_TIMECHANGE = 0x001e;

// This computer's side of shared-view Button presses for one workspace: the
// owner's relay session, and presses run through the workspace's executor.
// A failure reaches the person who pressed as a notice.
function createRelayedPressHostFor(workspaceId: string): RelayedPressHost {
  return createRelayedPressHost({
    workspaceId,
    // The one automation host module decides where automations run; this
    // loop only asks it.
    host: {
      runsHere: () => automationHosts.runsHere(workspaceId),
      stillRuns: () => automationHosts.stillRuns(workspaceId),
      hold: () => automationHosts.hold(workspaceId),
      generation: () => {
        const host = findWorkspace(workspaceId)?.automationHost;
        return automationHosts.stillRuns(workspaceId) && host ? host.generation : null;
      },
    },
    transport: async () => {
      await warmCredentialCache();
      const credentials = cachedCredentials;
      const entry = findWorkspace(workspaceId);
      if (!credentials?.relayUrl || !entry?.remote || shareViewIsPresent(entry.shareView))
        return null;
      if (
        credentials.userId !== entry.remote.ownerUserId ||
        !relayUrlsMatch(credentials.relayUrl, entry.remote.serverUrl)
      )
        return null;
      return relayPressTransport(
        {
          baseUrl: normalizeServerUrl(credentials.relayUrl),
          token: credentials.token,
          fetch: relayShareFetch,
        },
        workspaceId,
        localInstallationId(),
      );
    },
    heldClaim: async (press) => {
      const executor = collectionAutomationsOf(workspaceId);
      if (!executor) throw new Error("This workspace was closed. Open it again.");
      return await executor.relayedClaim({
        automationId: press.automationId,
        collectionPath: press.collectionPath,
        definitionHash: press.definitionHash,
        pressId: press.hostPressId,
      });
    },
    inspect: async (inspectionIds, signal) => {
      const executor = collectionAutomationsOf(workspaceId);
      return executor
        ? executor.inspectRelayedBatch(inspectionIds, signal)
        : inspectionIds.map(() => ({ kind: "unchecked", reason: SHARED_BUTTON_UNCHECKED }));
    },
    press: async (input, watch) => {
      const executor = collectionAutomationsOf(workspaceId);
      if (!executor) throw new Error("This workspace was closed. Open it again.");
      return await executor.pressRelayed(input, (claimId) => watch(claimId));
    },
    notifyFailure: async (failure) => {
      await noticeStore().postNotice({ workspaceId, ...relayedPressFailureNotice(failure) });
    },
    onError: (context, error) =>
      console.warn(`[desktop] Relayed Button presses in ${workspaceId}: ${context}:`, error),
  });
}

async function hostButtonAuthority(workspaceId: string, id: string, inspection = false) {
  await warmCredentialCache();
  const credentials = cachedCredentials,
    entry = findWorkspace(workspaceId);
  if (
    !credentials?.relayUrl ||
    !entry?.remote ||
    shareViewIsPresent(entry.shareView) ||
    credentials.userId !== entry.remote.ownerUserId ||
    !relayUrlsMatch(credentials.relayUrl, entry.remote.serverUrl) ||
    !automationHosts.stillRuns(workspaceId) ||
    !entry.automationHost
  )
    throw new AutomationRunWait(SHARED_BUTTON_UNCHECKED, "roster");
  return automationPressRelay({
    baseUrl: normalizeServerUrl(credentials.relayUrl),
    token: credentials.token,
    fetch: relayShareFetch,
  }).authority(workspaceId, localInstallationId(), entry.automationHost.generation, id, inspection);
}

// An open workspace's Collection automations. Runs write through the same
// seam as every other collection write, with the capture the workspace
// already opened, and end at the run's own signal or the operation's.
function createCollectionAutomationsFor(
  binding: WorkspaceAuthorityBinding<RegistryEntry>,
  datasetHost: DatasetHostSlot,
): CollectionAutomations {
  const { workspaceId, canonicalRootPath: rootPath, attachmentId } = binding;
  const workspace = { workspaceId, rootPath, attachmentId };
  const recordWrites: CollectionAutomationsOptions["withRecordWrites"] = async (signal, work) => {
    const person = await localPerson();
    return await withPhysicalWorkspaceOperation(workspaceId, async (operation) => {
      if (operation.workspace.attachmentId !== attachmentId) {
        throw new Error("This workspace was closed. Open it again.");
      }
      const capture = activity.engineCaptureFor(workspaceId);
      if (!capture) throw new Error(captureRefusal("Automations"));
      return work(
        collectionRecordWrites(
          collectionEditContextWith(
            operation,
            capture,
            AbortSignal.any([signal, operation.signal]),
            person,
          ),
        ),
      );
    });
  };
  return new CollectionAutomations({
    withEngine: (work) => withEngineAdapter(workspace, work),
    // Each write names its author, so Undo writes as the person here the same way.
    withRecordWrites: recordWrites,
    withUndoWrites: recordWrites,
    readText: (path) => readWorkspaceTextIfPresent(rootPath, path),
    writeText: async (path, text, expectedContentHash, automationId) => {
      return withPhysicalWorkspaceOperation(workspaceId, async (operation) => {
        if (operation.workspace.attachmentId !== attachmentId)
          throw new Error("This workspace was closed. Open it again.");
        const capture = activity.engineCaptureFor(workspaceId);
        if (!capture || operation.workspace.shareView !== undefined)
          return writeWorkspaceText(rootPath, path, text, expectedContentHash);
        const current = await readWorkspaceTextIfPresent(rootPath, path);
        if (current?.contentHash === expectedContentHash && !current.truncated && current.notUtf8)
          throw new Error(documentWords.notUtf8);
        const result = await writeWorkspaceFilesAs(
          operation,
          [
            {
              path,
              contentBase64: Buffer.from(text).toString("base64"),
              expectedSha256: expectedContentHash,
            },
          ],
          { kind: "automation", automationId, depth: 1 },
          { capture },
        );
        if (result.ok) return { status: "written" as const };
        if (result.currentSha256 !== undefined) return { status: "conflict" as const };
        throw new Error(result.reason);
      });
    },
    pathExists: (path) =>
      lstat(join(rootPath, path)).then(
        () => true,
        () => false,
      ),
    // A watcher batch reaches the executor before the engine records it.
    recorded: async () => {
      await activity.engineCaptureFor(workspaceId)?.flush({ watcherOnly: true });
    },
    roster: () => shareRosters.forRun(workspaceId),
    cachedRoster: () => shareRosters.cached(workspaceId),
    evaluator: automationEvaluator.forWorkspace(workspaceId),
    store: createAutomationRunStore(localAutomationStoreFolder(workspace), () => {
      if (!workspaceAuthorities.isCurrentAttachment(workspaceId, attachmentId))
        throw new Error("This workspace was closed. Open it again.");
    }),
    onRunsChanged: () => notifyAutomationRunsChanged(workspaceId),
    onUsageSuccess: (invocation) => {
      recordDesktopUsageSuccess(invocation);
    },
    reportFailure: (report) =>
      sendFailureNotices(
        {
          notices: noticeStore(),
          computer: thisComputer(),
          throughShare: findWorkspace(workspaceId)?.shareView !== undefined,
          primaryUserId: localUserId(),
          lastChangedBy: (automationId) => automationLastChangedBy(workspaceId, automationId),
          onError: (context, error) =>
            console.warn(`[desktop] Collection automations in ${workspaceId}: ${context}:`, error),
        },
        workspaceId,
        report,
      ),
    withdrawFailure: (failure) =>
      noticeStore().withdraw(
        automationFailedNoticeId({ workspaceId, installId: localInstallationId(), failure }),
      ),
    onSwitchedOff: (switched) =>
      void sendSwitchedOffNotice(workspaceId, switched).catch((error: unknown) =>
        console.warn(
          `[desktop] Collection automations in ${workspaceId}: tell who changed "${switched.name}" last that it was switched off:`,
          error,
        ),
      ),
    onHoldsChanged: () => notifyAutomationHoldsChanged(workspaceId),
    onAutomationsChanged: () => notifyCollectionAutomationsChanged(workspaceId),
    chat: {
      hasMessage: (messageId) =>
        withWorkspaceAttachmentAsync(workspace, (lease) =>
          hasChatMessage(linkedChatStoreFor(lease), workspaceId, messageId),
        ),
      // A joined Group this computer may only read is marked, as a chat write refuses it (assertJoinedChannelWritable).
      directory: (roster, needs) =>
        withWorkspaceAttachmentAsync(workspace, (lease) =>
          readChatDirectory(linkedChatStoreFor(lease), workspaceId, roster, needs, (wireId) => {
            const joined = joinedSharedChannelForWireId(
              findWorkspace(workspaceId)?.sharedChannels,
              wireId,
            );
            return joined === null
              ? null
              : { readOnly: joined.access === "read-only", ended: joined.ended === true };
          }),
        ),
      // The same write path as every other chat write, as the automation.
      write: (signal, message) =>
        withWorkspaceAttachmentAsync(workspace, async (lease) => {
          const place = { workspaceId, store: linkedChatStoreFor(lease) };
          const common = {
            writer: { via: "automation" as const, ...message.automation },
            // chatWrites checks it just before the row.
            signal,
            body: message.body,
            messageId: message.messageId,
            idempotencyKey: message.effectId,
            resolveAttachments: async () => [],
          };
          if (message.target.kind === "agent")
            return wakeAutomationAgent(workspace, signal, message);
          return await chatWrites.startThread(place, {
            ...common,
            channelId: message.target.channelId,
            lane: message.target.lane,
            threadId: message.threadId,
          });
        }),
    },
    // A notice to this computer's own id for its person stays here, even
    // after a sign-in: the reach check allowed it as this computer's person.
    postNotice: ({ recipientUserId, ...notice }, signal) =>
      noticeStore().postNotice({
        workspaceId,
        ...notice,
        signal,
        ...(recipientUserId === localInstallationId() ? { onlyHere: true } : { recipientUserId }),
      }),
    // From the last host read, with no relay request: the host module calls
    // hostChanged when the answer may differ.
    groupHost: () => workspaceHosts.groupHost(workspaceId),
    groupRelayRecord: (generation, signal) =>
      automationGroupRelayRecord(workspaceId, generation, signal),
    reachRelayRecord: (generation, signal) =>
      automationReachRelayRecord(workspaceId, generation, signal),
    requestHost: (signal) => automationHosts.admit(workspaceId, signal),
    groupMessagesSkipped: (reason, atMs) =>
      noticeStore().postNotice(groupMessagesNotice({ workspaceId, reason, atMs })),
    readMessageBody: (messageId) =>
      withWorkspaceAttachmentAsync(
        workspace,
        async (lease) =>
          (await linkedChatStoreFor(lease).getMessage({ workspaceId, messageId })).body,
      ),
    onSchedulesChanged: () => {
      automationScheduler.wake();
      workspaceHosts.automationsChanged(workspaceId);
    },
    hostCanRun: () => hostCanRun(workspaceId),
    // The builder's Group pickers name this computer's Groups; direct messages are not Groups.
    groupList: () =>
      withWorkspaceAttachmentAsync(workspace, async (lease) =>
        (await linkedChatStoreFor(lease).listChannels({ workspaceId })).flatMap((channel) =>
          channel.kind === "channel" ? [{ name: channel.name, slug: channel.slug }] : [],
        ),
      ),
    personName: (userId) => (userId === localUserId() ? localUserDisplayName() : userId),
    localPersonId: localUserId,
    mayRetryPress: async (pressedBy) =>
      pressedBy === (await pressingPerson()) || (await localPersonOwns(workspaceId)),
    onPressSettled: (event) => {
      pressWindows.settled(workspaceId, event);
      withWorkspaceAttachment({ workspaceId }, (lease) => lease.state.relayedPresses)?.runSettled(
        event,
      );
    },
    onPressWaiting: (event) => {
      pressWindows.waiting(workspaceId, event);
    },
    // A relayed press's run holds off a handover until its writes stop.
    holdForHost: () => automationHosts.hold(workspaceId),
    resolveRelayedPress: (id) => hostButtonAuthority(workspaceId, id),
    resolveButtonInspection: (id) => hostButtonAuthority(workspaceId, id, true),
    onError: (context, error) =>
      console.warn(`[desktop] Collection automations in ${workspaceId}: ${context}:`, error),
    // A Collection on the server, read for a person who asked about it. The server runs it.
    serverDataset: (datasetId) =>
      withPhysicalWorkspaceOperation(workspaceId, async (operation) => {
        if (operation.workspace.attachmentId !== attachmentId)
          throw new Error("This workspace was closed. Open it again.");
        const server = await serverCollectionOf(operation.workspace, datasetId, operation.signal);
        if (server === null || "unfinished" in server) return server;
        return await readServerDataset(
          workspaceId,
          datasetId,
          server.data,
          server.automationHost,
        ).catch((error: unknown) => {
          // The server doesn't have it: the computer that keeps the workspace's other Collections does.
          if (error instanceof CollectionsRefusalError) return null;
          throw error;
        });
      }),
    withDatasetHost: async (work, open) => {
      // An open host serves the executor until disposal closes it, so a
      // closing executor can still hand its claims back. The executor opens
      // one only for what a person asked about; otherwise it waits for the
      // Collections list or a dataset action to open it.
      const opened = datasetHost.pending;
      if (opened) return await work((await stillHeld(datasetHost, opened)).automations);
      if (!open) return null;
      return await withPhysicalWorkspaceOperation(workspaceId, async (operation) => {
        if (operation.workspace.attachmentId !== attachmentId)
          throw new Error("This workspace was closed. Open it again.");
        // A workspace that never approved a dataset has no dataset store to open.
        if (!(await localDatasetStoreExists(rootPath))) return null;
        const host = await localDatasetHostFor(operation.workspace, operation.signal);
        return await work(host.automations);
      });
    },
    httpApprovals: workspaceHttpApprovalsFor(workspaceId),
    httpWebhook: workspaceHttpWebhookExecutorFor(workspaceId),
  });
}

// A new session lets automations that waited to post try again.
function resumeAutomationSessionWaits(): void {
  for (const workspaceId of workspaceAuthorities.workspaceIds())
    collectionAutomationsOf(workspaceId)?.sessionChanged();
}

const activeDatasetHosts = new Set<Promise<LocalDatasetHost>>();
const activeDatasetHostsByWorkspace = new Map<string, LocalDatasetHost>();
// Each workspace attachment's local dataset host, opened on first use and
// closed when the attachment's state is disposed, after its automation
// executor. Dataset IPC and the automation executor share it.
type DatasetHostSlot = { pending: Promise<LocalDatasetHost> | null };
async function closeLocalDatasetHost(slot: DatasetHostSlot): Promise<void> {
  const pending = slot.pending;
  slot.pending = null;
  if (!pending) return;
  try {
    const resolved = await pending;
    for (const [id, host] of activeDatasetHostsByWorkspace) {
      if (host === resolved) activeDatasetHostsByWorkspace.delete(id);
    }
    await resolved.close();
  } catch (error) {
    console.error("Collection shutdown failed", error);
  } finally {
    activeDatasetHosts.delete(pending);
  }
}
// Whether this installation keeps a workspace's Collections, read from the
// registry at each use.
function collectionsHolderCheck(workspaceId: string): CollectionsHolderCheck {
  return {
    here: thisComputer,
    required: () => collectionsHolderRequired(findWorkspace(workspaceId)),
  };
}
// Asks before keeping Collections another computer may have, in the window
// that asked. Cancel is the default.
async function confirmKeepCollections(
  window: BrowserWindow | null,
  question: KeepQuestion,
): Promise<boolean> {
  const { message, detail } = keepQuestionWords(question);
  const options = {
    type: "warning" as const,
    message,
    detail,
    buttons: [USE_THIS_COMPUTER, "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } = await showMessageBox(options, window);
  return response === 0;
}
// An open host serves new work only while this installation still keeps its
// store. One that no longer does closes, and the next use reads the record anew.
async function stillHeld(
  slot: DatasetHostSlot,
  pending: Promise<LocalDatasetHost>,
): Promise<LocalDatasetHost> {
  const host = await pending;
  try {
    host.held();
  } catch (error) {
    if (error instanceof CollectionsRefusalError && slot.pending === pending)
      void closeLocalDatasetHost(slot);
    throw error;
  }
  return host;
}
// A workspace's Collections on its server while it syncs or is paused,
// through this computer's session with it.
interface ServerCollectionsSession {
  credentials: CloudSessionCredentials;
  credentialGeneration: number;
  origin: string;
  /** The server's Collections, for work under `signal` while `assertCurrent` passes. */
  data(signal: AbortSignal, assertCurrent: () => void): RemoteDatasetData;
  /** The same, through this computer's kept copies, which read offline. */
  home(signal: AbortSignal, assertCurrent: () => void): OwnerDatasetData;
}
// The workspace does not start syncing, and its server and account stay as
// they are. Null for a workspace with no server, whose Collections the local
// store keeps, or refuses where another computer keeps them.
async function serverCollectionsFor(
  workspace: RegistryEntry & { attachmentId?: symbol },
  signal: AbortSignal,
): Promise<ServerCollectionsSession | null> {
  return collectionsServer(workspace) ? serverHomeFor(workspace, signal) : null;
}
// Who answers for a workspace's Collections, chosen as a Collection action
// chooses: the server, without opening a store, for a workspace that has
// one; otherwise the local store.
type CollectionsAuthority =
  | { kind: "server"; server: ServerCollectionsSession }
  | { kind: "local"; local: LocalDatasetHost };
async function collectionsAuthorityFor(
  workspace: RegistryEntry & { attachmentId?: symbol },
  signal: AbortSignal,
): Promise<CollectionsAuthority> {
  const server = await serverCollectionsFor(workspace, signal);
  return server
    ? { kind: "server", server }
    : { kind: "local", local: await localDatasetHostFor(workspace, signal) };
}
// The server a Collection moved to, which runs its automations, as this
// computer reaches it: with the session the server issued, at its own origin,
// following no redirect. Null for a Collection kept on this computer.
interface ServerCollection {
  data: RemoteDatasetData;
  /** The owner's automation host state, which says what the server runs. */
  automationHost(): Promise<{ status: number; body: unknown }>;
}
// A Collection's transfer record once its move finished, which the work a person starts in a Collection waits for.
// A background read passes `movedTransfer`, which never waits for an unfinished move or resumes a stopped one.
function finishedTransferOf(
  workspace: RegistryEntry,
  local: LocalDatasetHost,
  datasetId: string,
  signal: AbortSignal,
  read: typeof finishedTransfer = finishedTransfer,
) {
  return read({ local, datasetId, ...transferSession(workspace, signal) });
}
function collectionName(local: LocalDatasetHost, datasetId: string): string {
  try {
    return local.describe(datasetId, { includeArchived: true }).name;
  } catch {
    return datasetId;
  }
}
function transferSession(workspace: RegistryEntry, signal: AbortSignal) {
  return {
    workspaceId: workspace.workspaceId,
    server: () => sessionForMoved(workspace),
    currentCredentialGeneration: () => credentialCacheGeneration,
    relayStream: relayShareJsonWithCredentials,
    signal,
    holdAnnouncements: () =>
      collectionAutomationsOf(workspace.workspaceId)?.holdMoveAnnouncements(),
  };
}
// The automations panel, buttons and presses ask here. None of them waits for an unfinished move or resumes a stopped
// one: a Collection whose move hasn't finished answers `unfinished`, in the words of the move's own error.
async function serverCollectionOf(
  workspace: RegistryEntry & { attachmentId?: symbol },
  datasetId: string,
  signal: AbortSignal,
): Promise<ServerCollection | { unfinished: string } | null> {
  const authority = await collectionsAuthorityFor(workspace, signal);
  let credentials: CloudSessionCredentials, credentialGeneration: number, data: RemoteDatasetData;
  if (authority.kind === "server") {
    ({ credentials, credentialGeneration } = authority.server);
    data = authority.server.data(signal, () => signal.throwIfAborted());
  } else {
    const transfer = await finishedTransferOf(
      workspace,
      authority.local,
      datasetId,
      signal,
      movedTransfer,
    );
    if (transfer === null) {
      const moving = authority.local.transferStatus(datasetId);
      return moving?.state === "ready"
        ? {
            unfinished: new CollectionMoveUnfinishedError(new URL(moving.targetOrigin).host, {
              cause: null,
            }).message,
          }
        : null;
    }
    const moved = await movedCollectionOf(workspace, transfer.targetOrigin, signal, () =>
      signal.throwIfAborted(),
    );
    ({ credentials, credentialGeneration, data } = moved);
  }
  return {
    data,
    automationHost: () =>
      readAutomationHost(workspace.workspaceId, credentials, credentialGeneration, signal),
  };
}
// The Collection `workspace` moved to the server at `targetOrigin`.
function movedCollectionOf(
  workspace: RegistryEntry,
  targetOrigin: string,
  signal: AbortSignal,
  assertCurrent: () => void,
  session = sessionForMoved(workspace),
) {
  return movedCollectionRemote({
    workspaceId: workspace.workspaceId,
    targetOrigin,
    session,
    signal,
    assertCurrent,
    currentCredentialGeneration: () => credentialCacheGeneration,
    relayJson: relayShareJsonWithCredentials,
  });
}
async function readAutomationHost(
  workspaceId: string,
  credentials: CloudSessionCredentials,
  credentialGeneration: number,
  signal: AbortSignal,
) {
  const response = await relayShareResponseWithCredentials(
    credentials,
    `/sync/${encodeURIComponent(workspaceId)}/automation-host`,
    {
      method: "GET",
      signal: AbortSignal.any([signal, AbortSignal.timeout(AUTOMATION_HOST_REQUEST_TIMEOUT_MS)]),
    },
  );
  signal.throwIfAborted();
  relayShareResponses.throwIfEnded(response);
  if (credentialCacheGeneration !== credentialGeneration)
    throw new Error("Your server session changed. Try again.");
  return { status: response.status, body: await response.json().catch(() => undefined) };
}
// Runs `work` with the workspace as its open attachment sees it, for this
// computer's files in `.dohc/local`. Right after launch the engine's open may
// still be preparing that folder, so it waits once for an open already under way.
async function withCopyWorkspace<T>(
  workspace: { workspaceId: string; rootPath: string },
  signal: AbortSignal,
  work: (copyWorkspace: EngineWorkspace, lifetime: AbortSignal) => Promise<T>,
): Promise<T> {
  let copyWorkspace: EngineWorkspace | undefined;
  const attempt = () =>
    workspaceAuthorities.withOperation(workspace.workspaceId, async (operation) => {
      signal.throwIfAborted();
      operation.assertCurrent();
      const rootPath = workspaceRootForOperation(operation.workspace.rootPath, workspace.rootPath);
      copyWorkspace = { ...operation.workspace, rootPath };
      return work(copyWorkspace, operation.signal);
    });
  return attempt().catch(async (error: unknown) => {
    if (
      !(error instanceof LocalStateUnavailableError) ||
      error.refusal !== "not-opened" ||
      !copyWorkspace
    )
      throw error;
    await localStateOpened(copyWorkspace);
    return attempt();
  });
}
const datasetCopyRuntime = () => ({
  launch: createDesktopAppRuntimeLauncher(utilityProcess, false),
  entryPath: join(datasetRuntimePath(), "persistent-child.mjs"),
});
// The last Collections list this computer read from a syncing workspace's server, for `ownerKey`.
function savedCollectionsList(
  workspace: { workspaceId: string; rootPath: string },
  origin: string,
  ownerKey: string,
  signal: AbortSignal,
): SavedCollectionsList {
  const list = () =>
    withCopyWorkspace(workspace, signal, async (copyWorkspace) =>
      ownerDatasetCopies.savedList({ ...copyWorkspace, origin, ownerKey }),
    );
  return {
    read: async () => (await list()).read(),
    update: async (change) => (await list()).update(change),
  };
}
// Signed out, a syncing workspace's Collections as the account signed in
// here last kept them: read-only, from this computer, asking the server
// nothing. Null while someone is signed in, or when that account is not the
// workspace's owner, which shows what it shows signed in.
async function signedOutHome(
  workspace: RegistryEntry,
  signal: AbortSignal,
): Promise<OwnerDatasetData | null> {
  const remote = collectionsServer(workspace);
  if (!remote) return null;
  await warmCredentialCache();
  if (cachedCredentials) return null;
  const ownerKey = datasetCopyOwnerKey({ serverUrl: remote.serverUrl, userId: remote.ownerUserId });
  const origin = await ownerDatasetCopies.signedOutOrigin(ownerKey);
  if (origin === null) return null;
  const server = signedOutServer();
  return createServerHomeData({
    host: new URL(origin).host,
    list: server.list,
    saved: savedCollectionsList(workspace, origin, ownerKey, signal),
    copy: async (datasetId) => {
      const copy = await withCopyWorkspace(workspace, signal, (copyWorkspace, lifetime) =>
        ownerDatasetCopies.get({
          ...copyWorkspace,
          datasetId,
          origin,
          ownerKey,
          lifetime,
          signal,
          assertOwner: () => {
            if (cachedCredentials) throw new Error("Your server session changed. Try again.");
          },
          runtime: datasetCopyRuntime(),
        }),
      );
      return onServer(copy.data(server, server, signal), new URL(origin).host);
    },
  });
}
async function openSignedInCopy(
  workspace: RegistryEntry,
  datasetId: string,
  credentials: Awaited<ReturnType<typeof sessionForMoved>>["credentials"],
  signal: AbortSignal,
  options: { existing?: boolean } = {},
) {
  if (!credentials.relayUrl) return null;
  const origin = new URL(credentials.relayUrl).origin;
  const ownerKey = datasetCopyOwnerKey(credentials);
  return withCopyWorkspace(workspace, signal, (copyWorkspace, lifetime) =>
    ownerDatasetCopies.get({
      ...copyWorkspace,
      ...options,
      datasetId,
      origin,
      ownerKey,
      lifetime,
      signal,
      assertOwner: () => {
        if (!cachedCredentials || datasetCopyOwnerKey(cachedCredentials) !== ownerKey)
          throw new Error("Sign in as this Collection's owner.");
      },
      runtime: datasetCopyRuntime(),
      onChanged: (change) =>
        notifyCollectionCopyChanged(workspace.workspaceId, datasetId, change?.revision),
      anotherListens: () => anotherComputerListens(workspace.workspaceId),
    }),
  );
}
// What this computer's kept copy of a Collection on the workspace's server
// holds, without asking the server. Null when it keeps none.
async function keptServerCollection(
  workspace: RegistryEntry,
  datasetId: string,
  signal: AbortSignal,
) {
  await warmCredentialCache();
  if (!cachedCredentials) return "signed-out";
  // A workspace removed from dohc's list and opened again has no saved server.
  const session = await sessionForMoved(workspace).catch(() => null);
  if (!session) return "signed-out";
  try {
    const copy = await openSignedInCopy(workspace, datasetId, session.credentials, signal, {
      existing: true,
    });
    return copy && (await copy.kept(signal));
  } catch (error) {
    if (error instanceof NoCollectionCopyError) return null;
    throw error;
  }
}
// A Collection on a server as its owner uses it here: through this
// computer's kept copy, which reads offline. If `.dohc/local` isn't ready,
// the server holds the Collection, so it works online without the copy.
async function openOwnerCopy(
  workspace: { workspaceId: string; rootPath: string },
  remote: { credentials: CloudSessionCredentials; credentialGeneration: number },
  origin: string,
  datasetId: string,
  signal: AbortSignal,
  sourceSignal = signal,
) {
  const ownerKey = datasetCopyOwnerKey(remote.credentials);
  const copy = await withCopyWorkspace(workspace, signal, (copyWorkspace, lifetime) =>
    ownerDatasetCopies.get({
      ...copyWorkspace,
      datasetId,
      origin,
      ownerKey,
      lifetime,
      signal,
      assertOwner: () => {
        if (!cachedCredentials || datasetCopyOwnerKey(cachedCredentials) !== ownerKey)
          throw new Error("Sign in as this Collection's owner.");
      },
      runtime: datasetCopyRuntime(),
      onChanged: (change) =>
        notifyCollectionCopyChanged(workspace.workspaceId, datasetId, change?.revision),
      anotherListens: () => anotherComputerListens(workspace.workspaceId),
    }),
  ).catch((error: unknown) => {
    if (error instanceof LocalStateUnavailableError) return null;
    throw error;
  });
  if (copy === null) return null;
  const source = createRemoteDatasetReplicaSource({
    workspaceId: workspace.workspaceId,
    datasetId,
    origin,
    ...remote,
    signal: sourceSignal,
    currentCredentialGeneration: () => credentialCacheGeneration,
    assertCurrent: () => sourceSignal.throwIfAborted(),
    relayResponse: relayShareResponseWithCredentials,
    onCollectionFileMissing: (missing) => copy.setCollectionFileMissing(missing),
  });
  return { copy, source };
}
async function ownerCopyData(
  workspace: { workspaceId: string; rootPath: string },
  remote: { credentials: CloudSessionCredentials; credentialGeneration: number },
  origin: string,
  datasetId: string,
  data: OwnerDatasetData,
  signal: AbortSignal,
): Promise<OwnerDatasetData> {
  const opened = await openOwnerCopy(workspace, remote, origin, datasetId, signal);
  return onServer(
    opened ? opened.copy.data(data, opened.source, signal) : data,
    new URL(origin).host,
  );
}
// A syncing workspace's Collections, on its server, as this computer's
// signed-in owner uses them. Paused sync keeps them there.
async function serverHomeFor(
  workspace: RegistryEntry,
  signal: AbortSignal,
): Promise<ServerCollectionsSession> {
  const { credentials, credentialGeneration } = await reachingServer(() =>
    remoteForWorkspace(workspace, { allowPaused: true }),
  );
  signal.throwIfAborted();
  if (!credentials.relayUrl) throw new Error("Sign in to the server this workspace uses.");
  const origin = new URL(credentials.relayUrl).origin,
    session = { credentials, credentialGeneration };
  const data = (signal: AbortSignal, assertCurrent: () => void) =>
    createRemoteDatasetData({
      workspaceId: workspace.workspaceId,
      ...session,
      signal,
      currentCredentialGeneration: () => credentialCacheGeneration,
      assertCurrent,
      relayJson: (credentials, path, init) =>
        relayShareJsonWithCredentials(credentials, path, { ...init, redirect: "error" }),
    });
  return {
    ...session,
    origin,
    data,
    home: (signal, assertCurrent) => {
      const server = data(signal, assertCurrent);
      return createServerHomeData({
        host: new URL(origin).host,
        list: (page) => server.list(page),
        copy: (datasetId) =>
          reachingServer(async () => {
            await withWorkspaceAttachment(workspace, (lease) =>
              lease.state.collectionsSendUp.sent(datasetId, signal),
            );
            return ownerCopyData(workspace, session, origin, datasetId, server, signal);
          }),
        saved: savedCollectionsList(workspace, origin, datasetCopyOwnerKey(credentials), signal),
        changed: () => notifyCollectionCopyChanged(workspace.workspaceId),
      });
    },
  };
}
// The apps approved on this computer over a syncing workspace's Collections
// run on its server, as themselves, with the owner's session there.
function serverCollectionsTransport(workspaceId: string): ServerCollectionsTransport | null {
  const entry = findWorkspace(workspaceId);
  if (!entry || !collectionsServer(entry)) return null;
  const send = async (path: string, signal: AbortSignal | undefined, init: RequestInit) => {
    const { credentials, credentialGeneration } = await remoteForWorkspace(entry, {
      allowPaused: true,
    });
    if (!credentials.relayUrl) throw new Error("Sign in to the server this workspace uses.");
    const host = new URL(credentials.relayUrl).host;
    const value = await relayShareJsonWithCredentials<unknown>(credentials, path, {
      ...init,
      redirect: "error",
      ...(signal ? { signal } : {}),
    }).catch((error: unknown) => {
      if (error instanceof TypeError)
        throw new CollectionServerUnreachableError(
          `dohc could not reach ${host} for this Collection. Check your connection, then try again.`,
          { cause: error },
        );
      throw error;
    });
    if (credentialCacheGeneration !== credentialGeneration)
      throw new Error("Your server session changed. Try again.");
    return value;
  };
  return createServerCollectionsTransport(
    workspaceId,
    (path, body, signal, bytes) =>
      send(path, signal, {
        method: "POST",
        headers: bytes
          ? {
              "content-type": "application/octet-stream",
              "x-dohc-app-meta": encodeURIComponent(JSON.stringify(body)),
            }
          : { "content-type": "application/json" },
        body: bytes ? (bytes as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      }),
    (path, signal) => send(path, signal, { method: "GET" }),
  );
}
function ownerAppCopyFor(
  workspace: { workspaceId: string; rootPath: string },
  attachmentId: symbol,
  lifetime: AbortSignal,
): ServerOwnerDatasetCopy {
  const open = async (datasetId: string, signal: AbortSignal) => {
    const entry = findWorkspace(workspace.workspaceId);
    if (!entry || !collectionsServer(entry)) return null;
    const session = await remoteForWorkspace(entry, { allowPaused: true }).catch(() => null);
    if (!session?.credentials.relayUrl) return null;
    const sent = withWorkspaceAttachment(
      { workspaceId: workspace.workspaceId, attachmentId },
      (lease) => lease.state.collectionsSendUp.sent(datasetId, signal),
    );
    if (sent === undefined) return null;
    await sent;
    const origin = new URL(session.credentials.relayUrl).origin,
      bgSignal = AbortSignal.any([lifetime, ownerDeliveryCredentialLifetime.signal]);
    const opened = await openOwnerCopy(workspace, session, origin, datasetId, signal, bgSignal);
    if (!opened) return null;
    const data = createRemoteDatasetData({
      workspaceId: workspace.workspaceId,
      ...session,
      signal: bgSignal,
      currentCredentialGeneration: () => credentialCacheGeneration,
      assertCurrent: () => bgSignal.throwIfAborted(),
      relayJson: (credentials, path, init) =>
        relayShareJsonWithCredentials(credentials, path, { ...init, redirect: "error" }),
    });
    opened.copy.bindBackground(data, opened.source, bgSignal);
    return { copy: opened.copy, ownerUserId: session.credentials.userId };
  };
  return {
    async readIfReady(input) {
      const found = await open(input.datasetId, input.signal);
      return found ? found.copy.readIfReady({ ...input, ownerUserId: found.ownerUserId }) : null;
    },
    async isReady(input) {
      const found = await open(input.datasetId, input.signal);
      return found ? found.copy.isReady(input) : false;
    },
    async previewSeed(input) {
      const found = await open(input.datasetId, input.signal);
      return found ? found.copy.previewSeed(input) : null;
    },
    noteServerWrite(datasetId, revision) {
      void open(datasetId, lifetime)
        .then((found) => found?.copy.noteServerWrite(revision))
        .catch(() => undefined);
    },
  };
}
// Every Collection the server holds for the workspace, archived ones too.
async function serverDatasetIds(data: OwnerDatasetData): Promise<string[]> {
  const ids: string[] = [];
  for (let after: string | undefined; ;) {
    const page = await data.list({ after, includeArchived: true });
    ids.push(...page.datasets.map((dataset) => dataset.datasetId));
    if (page.nextCursor === null) return ids;
    after = page.nextCursor;
  }
}
let installedDatasetCompiler: ReturnType<typeof createInstalledDatasetCompiler> | undefined;
const datasetRuntimePath = () =>
  join(
    app.isPackaged ? process.resourcesPath : join(desktopPackageRootInDev(), "resources"),
    "app-backend-runtime",
  );
// Counts the finished days for the apps whose work summary is on. One run per workspace at a time;
// returns the run, or nothing for a workspace that has none.
const workSummaryRuns = new Map<string, Promise<void>>();
function finalizeWorkSummariesFor(workspaceId: string): Promise<void> | undefined {
  const workspace = findWorkspace(workspaceId);
  if (!workspace || workspace.shareView) return;
  if (workSummaryRuns.has(workspaceId)) return workSummaryRuns.get(workspaceId);
  const run = (async () => {
    if (!(await localDatasetStoreExists(workspace.rootPath))) return;
    const store = (await localDatasetHostFor(workspace, new AbortController().signal)).workSummary;
    if (store.pending().length === 0) return;
    const engine = async <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) => {
      const result = await withEngineAdapter(workspace, work);
      if (result === null) throw new Error("The workspace engine is not running.");
      return result;
    };
    const { requesters, unattributedCounts } = workspaceRequesters(workspace);
    await finalizeWorkSummary({
      store,
      readDay: async (startMs, endMs) =>
        (await engine((adapter) => adapter.readHistoryDayPages({ startMs, endMs }))).pages,
      collectionFolders: async () =>
        (await engine((adapter) => adapter.listCollections())).collections.map(
          (collection) => collection.path,
        ),
      me: { ids: new Set([localUserId(), ...requesters]), unattributedCounts },
      now: Date.now(),
    });
  })()
    .catch((error) => console.warn("[desktop] work summary:", error))
    .finally(() => workSummaryRuns.delete(workspaceId));
  workSummaryRuns.set(workspaceId, run);
  return run;
}
function finalizeOpenWorkSummaries() {
  for (const workspaceId of workspaceAuthorities.workspaceIds())
    void finalizeWorkSummariesFor(workspaceId);
}
app.on("browser-window-focus", finalizeOpenWorkSummaries);

const localDatasetRuntimes = () => ({
  runtime: {
    launch: createDesktopAppRuntimeLauncher(utilityProcess, true),
    entryPath: join(datasetRuntimePath(), "child.mjs"),
  },
  persistentRuntime: {
    launch: createDesktopAppRuntimeLauncher(utilityProcess, false),
    entryPath: join(datasetRuntimePath(), "persistent-child.mjs"),
  },
  compile: async (source: string, path: string, signal: AbortSignal) => {
    installedDatasetCompiler ??= createInstalledDatasetCompiler(resourcesBasePath());
    return (await installedDatasetCompiler)(source, path, signal);
  },
});
const localDatasetHostFor = async (
  workspace: { workspaceId: string; rootPath: string },
  signal: AbortSignal,
) =>
  workspaceAuthorities.withOperation(workspace.workspaceId, async (operation) => {
    signal.throwIfAborted();
    operation.assertCurrent();
    const workspaceRoot = workspaceRootForOperation(
      operation.workspace.rootPath,
      workspace.rootPath,
    );
    const slot = operation.state.datasetHost;
    let pending = slot.pending;
    if (!pending) {
      const attachment = {
          workspaceId: workspace.workspaceId,
          attachmentId: operation.workspace.attachmentId,
        },
        ownerCopy = ownerAppCopyFor(
          { workspaceId: workspace.workspaceId, rootPath: workspaceRoot },
          attachment.attachmentId,
          operation.signal,
        );
      pending = createLocalDatasetHost({
        workspaceId: workspace.workspaceId,
        workspaceRoot,
        attachmentId: attachment.attachmentId,
        datasetPath: (datasetId, signal) =>
          withEngineAdapter({ ...attachment, rootPath: workspaceRoot }, (adapter) =>
            datasetPathOf(adapter, workspace.workspaceId, datasetId, signal),
          ),
        localPersonId: localUserId,
        holder: collectionsHolderCheck(workspace.workspaceId),
        collectionsServer: () => serverCollectionsTransport(workspace.workspaceId),
        ownerCopy: () => {
          const entry = findWorkspace(workspace.workspaceId);
          return entry && collectionsServer(entry) ? ownerCopy : null;
        },
        // Made here as the workspace started syncing: the send that started then has already looked.
        keptAfterSyncStarted: () => {
          const entry = findWorkspace(workspace.workspaceId);
          if (entry) sendCollectionsUpFor({ ...entry, attachmentId: attachment.attachmentId });
        },
        trashItem: (path) => shell.trashItem(path),
        external: localAppExternalFor(workspace.workspaceId),
        ...localDatasetRuntimes(),
        // Only this attachment's run. A host left from an earlier attachment
        // refuses the invocation rather than write as the owner at depth 0.
        agentRun: () => {
          const run = withWorkspaceAttachment(attachment, (lease) =>
            workspaceActivity.agentRun(lease.state.activity),
          );
          if (run === undefined)
            throw new Error("This workspace is no longer available for this Collection operation.");
          return run;
        },
        // A commit that made failed claims, as a chain stop does, sends their notices now.
        onAutomationClaims: (failed) => {
          const automations = collectionAutomationsOf(workspace.workspaceId);
          automations?.notifyClaimed();
          if (failed) automations?.failuresChanged();
        },
        onDatasetsChanged: (change) => {
          collectionAutomationsOf(workspace.workspaceId)?.datasetsChanged(change);
          phoneAppSender?.datasetsChanged(workspace.workspaceId);
        },
        onAppsChanged: () => {
          windowEmit.localAppsChanged({ workspaceId: workspace.workspaceId });
          // An app waiting for this approval can now go to the owner's phone.
          phoneAppSender?.schedule(workspace.workspaceId);
        },
        onRecordsCommitted: (datasetId) =>
          notifyCollectionRecordsChanged(workspace.workspaceId, datasetId),
        collectionEngine: () => {
          const capture = activity.engineCaptureFor(workspace.workspaceId, workspaceRoot);
          if (!capture) throw new Error("The workspace engine is unavailable.");
          return localCollectionEngine({
            workspaceId: workspace.workspaceId,
            rootPath: workspaceRoot,
            capture,
            withAdapter: async (work) => {
              const result = await withEngineAdapter(
                { ...workspace, rootPath: workspaceRoot, attachmentId: attachment.attachmentId },
                async (adapter) => ({ value: await work(adapter) }),
              );
              if (result === null) throw new Error("The workspace engine is unavailable.");
              return result.value;
            },
          });
        },
        collectionAuthor: async (activated) => {
          const run = withWorkspaceAttachment(attachment, (lease) =>
            workspaceActivity.agentRun(lease.state.activity),
          );
          if (run === undefined)
            throw new Error("This workspace is no longer available for this Collection operation.");
          return localCollectionAuthor(run, activated, localPerson);
        },
      });
      slot.pending = pending;
      activeDatasetHosts.add(pending);
      const ownedPending = pending;
      // The executor indexes dataset automations once the host is open.
      void pending.then(
        (resolved) => {
          if (slot.pending === ownedPending) {
            activeDatasetHostsByWorkspace.set(workspace.workspaceId, resolved);
          }
          collectionAutomationsOf(workspace.workspaceId)?.datasetsChanged();
        },
        () => undefined,
      );
      void pending.catch(() => {
        if (slot.pending === ownedPending) slot.pending = null;
        activeDatasetHosts.delete(ownedPending);
      });
    }
    const host = await stillHeld(slot, pending);
    signal.throwIfAborted();
    operation.assertCurrent();
    return host;
  });
// Sends a received share's own posts to the owner at Comment or Edit, for the
// account that received it: a joined workspace's Group posts and file
// comments, a live path share's file comments. The engine and relay check each
// one's own level. A version share and anything else send nothing. A live path
// share at View sends nothing too: the engine sets its unsent comments aside,
// so Notices says they were not sent.
function shareViewChatPush(
  workspace: RegistryEntry & { attachmentId?: symbol },
  relay: { baseUrl: string; token: string },
): Promise<unknown> | null {
  const view = workspace.shareView;
  const pin = recordedShareSelector(view?.grantedSelector);
  const scope = shareViewWriteScopeOf(view, cachedCredentials);
  if (
    !view ||
    !view.shareId ||
    pin === null ||
    pin.versionId !== null ||
    scope === null ||
    (!shareViewTakesPosts(scope) && (scope.membership || scope.ended))
  )
    return null;
  return receivedRelayClient(workspace, relay).pushShareViewChat({
    shareId: view.shareId,
    grantedSelector: pin,
    reach: storedShareViewReach(view),
  });
}

// The engine's relay client for a received share's own store.
function receivedRelayClient(
  workspace: Pick<RegistryEntry, "workspaceId" | "rootPath"> & { attachmentId?: symbol },
  relay: { baseUrl: string; token: string },
) {
  return receivedShareEngine.relayFor({
    engineWorkspaceId: workspace.workspaceId,
    rootPath: workspace.rootPath,
    ...(workspace.attachmentId ? { attachmentId: workspace.attachmentId } : {}),
    relay,
  });
}

// A received canvas's Room as the relay states it now, with the engine client
// that pulls it and sends this view's posts to it.
function linkedRoomRelay(
  workspace: RegistryEntry & { attachmentId?: symbol },
  relay: { baseUrl: string; token: string },
): LinkedRoomRelay {
  const view = workspace.shareView;
  return {
    resolve: async (signal) =>
      view ? await roomOf(workspace.workspaceId, view, relay, undefined, signal) : null,
    client: receivedRelayClient(workspace, relay),
  };
}

// The Room linked to a received canvas, as the relay states it now.
function roomOf(
  workspaceId: string,
  shareView: NonNullable<RegistryEntry["shareView"]>,
  relay: { baseUrl: string; token: string },
  ask?: { signal?: AbortSignal },
  signal = ask?.signal,
): Promise<LinkedRoom | null> {
  return resolveLinkedRoom(
    { workspaceId, shareView, forPrivateAsk: !!ask },
    { ...relay, fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS) },
    signal,
  );
}

function linkedRoomChanged(workspaceId: string) {
  signalChatWrite(workspaceId);
  notifyRenderer({ workspaceId, chatChanged: true });
}

async function withReceivedRelay<Result>(
  workspaceId: string,
  work: (
    workspace: RegistryEntry & { attachmentId?: symbol },
    relay: { baseUrl: string; token: string },
  ) => Promise<Result> | null,
): Promise<Result | null> {
  await warmCredentialCache();
  return await workspaceAuthorities.withAuthority(workspaceId, async (lease) => {
    const workspace = canonicalWorkspaceFor(lease);
    const credentials = cachedCredentials;
    const view = workspace.shareView;
    if (!view || !joinedByAccount(view, credentials)) return null;
    return await work(workspace, { baseUrl: credentials.relayUrl, token: credentials.token });
  });
}

async function moveWidgetsInShare(
  workspaceId: string,
  moves: MoveWidgets,
  signal: AbortSignal,
): Promise<boolean> {
  await warmCredentialCache();
  return await workspaceAuthorities.withAuthority(workspaceId, async (lease) => {
    const view = canonicalWorkspaceFor(lease).shareView;
    const credentials = cachedCredentials;
    if (!view || view.ended || !joinedByAccount(view, credentials))
      throw new Error("Open the shared canvas with the account that received it.");
    return await moveReceivedWidgets(
      (path, init) => relayShareJsonWithCredentials(credentials, path, init),
      view.shareId,
      moves,
      signal,
    );
  });
}

const pushShareViewChat = (workspaceId: string): Promise<unknown> =>
  withReceivedRelay<unknown>(workspaceId, shareViewChatPush);

// A received canvas's Room pushes only when its person writes there or asks
// to send again: no Refresh or pull sends it.
const linkedRoomSync = createLinkedRoomSync({
  changed: linkedRoomChanged,
  reach: (workspaceId, push) =>
    withReceivedRelay(workspaceId, (workspace, relay) => push(linkedRoomRelay(workspace, relay))),
});

const readLinkedRoom = (workspaceId: string, signal?: AbortSignal) =>
  withReceivedRelay(workspaceId, (workspace, relay) =>
    linkedRoomSync.read(workspaceId, linkedRoomRelay(workspace, relay), signal),
  );

// A post checks the live Room. A private question also holds its canvas grant.
async function linkedRoomFor(
  workspaceId: string,
  ask?: { signal?: AbortSignal },
): Promise<LinkedRoom | null> {
  await warmCredentialCache();
  const view = findWorkspace(workspaceId)?.shareView;
  const credentials = cachedCredentials;
  if (!view || !joinedByAccount(view, credentials)) return null;
  return await roomOf(
    workspaceId,
    view,
    { baseUrl: credentials.relayUrl, token: credentials.token },
    ask,
  );
}

const chatWrites = createChatWrites({
  roomHome,
  listRoomShares: (workspaceId, signal) => shareRosters.forRoom(workspaceId, signal),
  readRoomAgents: async () => listAgents((await readCachedUserSettingsFile(stateDir())).settings),
  findWorkspace,
  warmCredentials: warmCredentialCache,
  currentCredentials: () => cachedCredentials,
  currentCredentialGeneration: () => credentialCacheGeneration,
  currentSessionKey: () => chatShareSessionKey(cachedCredentials),
  sessionChanging: () => ownerDatasetCopies.sessionChanging(),
  localUserDisplayName,
  agentDisplayName: async (agentId) => {
    const { settings } = await readCachedUserSettingsFile(stateDir());
    return listAgents(settings).find(({ id }) => id === agentId)?.name ?? "Agent";
  },
  agentIdsToWake: async (body, dmAgentId, answeredAgentIds) =>
    agentIdsToWake(
      (await readCachedUserSettingsFile(stateDir())).settings,
      body,
      dmAgentId,
      ...answeredAgentIds,
    ),
  localInstallationId,
  projectChatBookmarks: (workspaceId) => void projectPendingChatBookmarks(workspaceId),
  queueCloudSync: (workspaceId) => activity.queueCloudSync(workspaceId),
  syncSharedChannelsForChatTarget,
  pushShareViewChat,
  sendRoomPosts: linkedRoomSync.send,
  linkedRoomFor,
  roomPostQueued: (workspaceId, messageId, room) =>
    linkedRoomSync.queued(workspaceId, messageId, room),
  scanChatDispatch: (workspaceId) => chatDispatchService.scanWorkspace(workspaceId),
  betweenDispatchScans: (workspaceId, write) =>
    chatDispatchService.betweenScans(workspaceId, write),
  notifyRenderer: (workspaceId) => notifyRenderer({ workspaceId, chatChanged: true, paths: [] }),
  agentPosted: (workspaceId, threadId, messageId) => {
    // The run at work there already shows, and its own end says how it went.
    const run = withWorkspaceAttachment({ workspaceId }, (lease) =>
      workspaceActivity.agentRun(lease.state.activity),
    );
    const shows =
      run?.threadId === threadId && !recentAgentWork.hasEnded(workspaceId, run.agentRunId);
    if (!shows) recentAgentWork.posted(workspaceId, threadId, messageId);
  },
  currentPathOf: async (workspaceId, objectId) => {
    const workspace = findWorkspace(workspaceId);
    if (!workspace) return null;
    const [found] =
      (await withEngineAdapter(workspace, (adapter, assertCurrent) =>
        resolveEngineFileTargets(adapter, workspaceId, [{ objectId }], assertCurrent),
      )) ?? [];
    return found?.status === "found" ? found.path : null;
  },
});

type PhoneAppWorkspace = DesktopWorkspaceOperation["workspace"];
let phoneAppSender: ReturnType<typeof createPhoneAppSender<PhoneAppWorkspace>> | null = null;
let workspaceShareMoves:
  | ReturnType<typeof createWorkspaceShareMoves<DesktopWorkspaceOperation>>
  | undefined;
const recordShareMove: RecordShareMove = async (workspace, from, to) => {
  const entry = findWorkspace(workspace.workspaceId);
  if (!(entry?.remote || entry?.pausedRemote) || shareViewIsPresent(entry.shareView)) return;
  const holdsApp = async (folder: string) =>
    (
      await Promise.all(
        ["app.publish.json", "index.html"].map((name) =>
          lstat(join(workspace.rootPath, folder, name)).then(
            (stat) => stat.isFile(),
            () => false,
          ),
        ),
      )
    ).some(Boolean);
  const { listing, freshness } = shareRosters.observation(workspace.workspaceId);
  const linked =
    freshness === "fresh" &&
    listing &&
    listing.grants !== null &&
    !(await workspaceShareMoves?.pending(workspace))
      ? listing.links.flatMap(({ grant, ended }) =>
          !ended &&
          grant.status === "active" &&
          grant.selector.kind === undefined &&
          grant.selector.versionId === null
            ? grant.selector.paths.filter((path) => withinShareMove(path, from))
            : [],
        )
      : [from];
  for (const folder of new Set(linked))
    if (await holdsApp(folder)) return workspaceShareMoves?.record(workspace, from, to);
};
const shareCopyReader = createShareCopyReader<RegistryEntry>({
  remoteForWorkspace,
  currentCredentialGeneration: () => credentialCacheGeneration,
  relayJson: (credentials, path) => relayShareJsonWithCredentials(credentials, path),
});
// The Share dialog's Agents list and Disconnect, for the CLI and MCP.
const shareLinkAgentsForCli = createShareLinkAgentActions<RegistryEntry>({
  remoteForWorkspace,
  currentCredentialGeneration: () => credentialCacheGeneration,
  relayJson: relayShareJsonWithCredentials,
  relayShareErrorCopy,
});
// Share a canvas, and change or end a share, for agents through the CLI and MCP.
const canvasShares = createCanvasShareActions<RegistryEntry>({
  remoteForWorkspace,
  currentCredentialGeneration: () => credentialCacheGeneration,
  relayShareJsonWithCredentials,
  relayShareErrorCopy,
  pushRecorded: activity.pushRecorded,
  webhooksAShareWouldPause: incomingWebhookShareStops,
  sharesChanged: notifySharesChanged,
});
// A message's Delete, for the window and for agents through the CLI and MCP.
const deleteMessage = createMessageDeleteAction<RegistryEntry, CloudSessionCredentials>({
  remoteForWorkspace,
  currentCredentialGeneration: () => credentialCacheGeneration,
  relayResponse: (credentials, path, init) =>
    relayShareResponseWithCredentials(credentials, path, init),
  serverAnswered: () => activity.reconnectCloudSyncs("failing"),
});
// The desktop window and the CLI delete the account through this one client.
// Afterwards this computer forgets every session of the deleted account, even
// one another window signed in with while deletion ran, and keeps another
// account's. Local workspaces stay.
const serverAccountDeletion = createServerAccountDeletion({
  credentials: loadAndCacheCurrentCredentials,
  workspaces: listWorkspaces,
  disconnect: async (deleted) => {
    // Also while its session has run out: the windows still show that account's work.
    if (!windowAccount.is(datasetCopyOwnerKey(deleted))) {
      try {
        await cloudLogin().invalidateAccount(deleted);
      } finally {
        notifyCloudSessionChanged("ready");
      }
      return;
    }
    await runCloudLogoutTransition({
      clearCachedCredentials: signOutCachedCredentials,
      logout: () => cloudLogin().invalidateAccount(deleted),
      clearAccountCaches: () => settleDirectCache(),
      stopEngines: () => activity.stopEngines(),
      closeRelayTransportWorkspaces: () =>
        closeAllRelayTransportWorkspaces({ accountChanged: true }),
      notifyWorkspaceActivity: () => notifyRenderer(),
      notifyCloudSessionChanged: () => notifyCloudSessionChanged("ready"),
    });
  },
});

const documentProjection = createDocumentProjectionWorker();

// One rule for the app, the CLI and MCP: a live page catches up with the server before it moves.
const moveAcceptedEdits = createMoveAcceptedEditsGuard({
  liveDocuments: (workspaceId) => ownerLive.liveDocumentPaths(workspaceId),
  offline: (workspaceId) => activity.cloudSyncOffline(workspaceId),
  ownerCatchUp: (workspaceId, objectIds, signal) =>
    ownerLive.ownerCatchUp(workspaceId, objectIds, signal),
  relayCatchUp: (workspaceId, signal) => activity.catchUpCloudSync(workspaceId, signal),
});

// Settings › Agents shows an agent you run as listening while it holds a chat wait.
const agentWaits = createAgentWaits((agentIds) => windowEmit.agentsListening({ agentIds }));

const agentRunUndo = createAgentRunUndoActions<WebContents>({
  requireEngineCapture,
  assertWritable: (workspaceId) => assertWritableWorkspace({ workspaceId }),
  localPerson,
  localPersonId: localUserId,
  savedAgentName: (agentId) => cachedAgents.find(({ id }) => id === agentId)?.name,
  windowShows: (workspaceId, except) =>
    desktopWindows.workspaceWindows
      .allLive()
      .some(
        (window) =>
          window.webContents !== except &&
          windowShowsWorkspace(
            rendererWorkspaceSessions.current(window.webContents),
            workspaceId,
            workspaceAuthorities,
          ),
      ),
  isCleanWindowSession: (sender, attachmentId, path) =>
    engineYDocSessionIpc.isCleanWindowSession(sender, attachmentId, path),
  queueCloudSync: (workspaceId) => activity.queueCloudSync(workspaceId),
  notifyRenderer,
  refreshPendingShare: (workspaceId) => ownerPendingShare.refresh(workspaceId),
});
const workspaceVersions = createWorkspaceVersionActions({
  requireEngineCapture,
  // Created after the windows, so read when a version change runs.
  versionRound: (...round) => versionRounds.run(...round),
  notifyRenderer,
  refreshPendingShare: (workspaceId) => ownerPendingShare.refresh(workspaceId),
  queueCloudSync: (workspaceId) => activity.queueCloudSync(workspaceId),
  noticesChanged: notifyNoticesChanged,
});
const anyAgentRun = () =>
  privateAsks.active() ||
  workspaceAuthorities
    .workspaceIds()
    .some((workspaceId) =>
      withWorkspaceActivityState(workspaceId, (lease) =>
        workspaceActivity.hasAgentRun(lease.state.activity),
      ),
    );
const activeRuns = () =>
  workspaceAuthorities
    .workspaceIds()
    .map((workspaceId) =>
      withWorkspaceActivityState(
        workspaceId,
        (lease) => workspaceActivity.agentRunSlot(lease.state.activity)?.run,
      ),
    );
const anyRoomOrAutomationRun = () => activeRuns().some((run) => isRoomOrAutomationRun(run));
const anyRoomRun = () => activeRuns().some((run) => !!run?.room);
// Each declared read once, for the window and the socket alike. Chat's and the
// Inbox's window rows register with their own hosts in chatsIpc and inboxIpc.
const describeWorkReferences = createDescribeWorkReferencesHandler<
  DesktopWorkspaceOperation["workspace"],
  DesktopWorkspaceOperation
>({ withEngineAdapter });
async function receivedCanvasForAgent(
  operation: DesktopWorkspaceOperation,
  requested?: string[],
  onlyList?: string,
) {
  const { workspace, signal } = operation;
  const scope = (await receivedScopes(workspace)).find((entry) => !entry.pathPrefix);
  operation.assertCurrent();
  const credentials = requireCredentials(cachedCredentials);
  if (
    !scope ||
    !workspace.shareView ||
    !credentials.relayUrl ||
    !standaloneShareCollectionSource(workspace, receivedShareEngine)
  )
    throw new Error("Open the shared canvas with the account that received it.");
  const data = createNamedDatasetData({
    workspaceId: workspace.workspaceId,
    shareView: workspace.shareView,
    credentials,
    credentialGeneration: credentialCacheGeneration,
    signal,
    currentCredentialGeneration: () => credentialCacheGeneration,
    assertCurrent: scope.assertCurrent,
    relayJson: relayShareJsonWithCredentials,
  });
  const relay = { baseUrl: credentials.relayUrl, token: credentials.token, fetch: relayShareFetch };
  const result = await readReceivedCanvas(
    {
      rootPath: workspace.rootPath,
      scope,
      shareId: workspace.shareView.shareId,
      fetchInfo: (shareId) => fetchShareViewInfo({ relay, shareId, signal }),
      describe: (references) =>
        describeWorkReferences(
          { workspaceId: workspace.workspaceId, references },
          { operation, shareView: true },
        ),
      describeList: (id) => data.describe(id),
    },
    requested,
    onlyList,
  );
  return { ...result, data, assertCurrent: scope.assertCurrent };
}
const declaredReads: DeclaredReadHandlers<DesktopWorkspaceOperation, WebContents> = {
  chatLinks: (operation, input) => workspaceChatLinks(operation.workspace.workspaceId, input),
  chatFileMentions: (operation, input) =>
    workspaceChatFileMentions(operation.workspace.workspaceId, input),
  linksWork: async (operation, input, { door }) => {
    const agent = door === "agent";
    if (agent && shareViewIsPresent(operation.workspace.shareView))
      return { links: (await receivedCanvasForAgent(operation, input.references)).links };
    return describeWorkReferences(
      { workspaceId: operation.workspace.workspaceId, ...input },
      { operation, agent, shareView: shareViewIsPresent(operation.workspace.shareView) },
    );
  },
  linksConnections: (operation) => workspaceConnections.connections(operation.workspace),
  linksEdges: (operation, input) => workspaceLinks.edges(operation.workspace, input),
  linksIn: (operation, input) => workspaceLinks.incoming(operation.workspace, input),
  linksResolve: (operation, input) => workspaceLinks.resolve(operation.workspace, input),
  outsideChanges: async (operation) => {
    if (shareViewIsPresent(operation.workspace.shareView))
      throw new Error("Only the original workspace holds outside changes.");
    return await workspaceOutsideChanges(operation.workspace);
  },
  drawingRead: (operation, input) => workspaceDrawing(operation.workspace, input),
  planUndoAgentRun: (operation, input, door) => agentRunUndo.plan(operation, input, door),
  inboxList: (operation, input) => {
    const { workspace } = operation;
    return listInboxItems(workspace, input, {
      withAdapter: (work) => withEngineAdapter(workspace, work),
    });
  },
  workspaceSearch: (operation, input) => workspaceRetrieval.search(operation.workspace, input),
};
type CliOptions = Parameters<typeof createDesktopCliServer<DesktopWorkspaceOperation["state"]>>[0];
type ButtonsIpc = ReturnType<
  typeof registerAutomationButtonsIpc<WebContents, IpcMainInvokeEvent, DesktopWorkspaceOperation>
>;
// The agent door's actions. registerIpcHandlers builds them beside the
// window's, and the CLI starts with them.
type AgentDoors = Pick<ButtonsIpc, "pressNamed" | "inspectNamed"> &
  Required<
    Pick<CliOptions, "dataset" | "ownerAppPublication" | "ownerAppResponses" | "browser">
  > & {
    describeDataset(
      workspaceId: string,
      datasetId: string,
    ): ReturnType<typeof describeAutomationDataset>;
    ownerLiveDocuments: NonNullable<CliOptions["ownerLiveDocuments"]>;
    ownerLiveStopAgain: NonNullable<CliOptions["ownerLiveRecovery"]>["stopAgain"];
  };
const agentDoors = Promise.withResolvers<AgentDoors>();
async function receivedFilesForAgent(operation: DesktopWorkspaceOperation) {
  const { selector, grant, assertCurrent } = await receivedCanvasForAgent(operation, []);
  const { files } = await createShareViewFilesForOperation(operation).list(
    { kind: "standalone", workspaceId: operation.workspace.workspaceId },
    { projectedOnly: true },
  );
  assertCurrent();
  operation.assertCurrent();
  return {
    assertCurrent,
    access: grant.access,
    paths: files
      .map((file) => file.path)
      .filter((path) => visibleSharePath(selector, path) === path),
  };
}
const cliOptions = (doors: AgentDoors): CliOptions => ({
  appOpen: (workspaceId, widgetId) => appViews?.placementOpen(workspaceId, widgetId),
  receivedCanvas: async (operation) => (await receivedCanvasForAgent(operation)).canvas,
  moveReceivedWidgets: async (operation, moves) => {
    const { workspaceId } = operation.workspace;
    const moved = await moveWidgetsInShare(workspaceId, moves, operation.signal);
    if (moved) sendRendererActivity({ workspaceId, paths: [], pullShare: true });
    return moved;
  },
  receivedFiles: receivedFilesForAgent,
  saveReceivedFile: async (operation, file) => {
    const result = await saveReceivedText(
      operation.workspace,
      file,
      createShareViewFilesForOperation(operation),
      () => receivedFilesForAgent(operation),
    );
    if (result.ok)
      notifyRenderer({ workspaceId: operation.workspace.workspaceId, paths: [file.path] });
    return result;
  },
  canvasBuildCheck,
  accountReadOwner: async (workspace, store, threadId) => {
    await warmCredentialCache();
    return await accountReadReplicationOwner({
      workspace: findWorkspace(workspace.workspaceId) ?? workspace,
      credentials: cachedCredentials,
      store,
      threadId,
    });
  },
  notices: async (workspaceId) =>
    agentNotices((await noticeStore().list()).notices, workspaceSummaries(), workspaceId),
  ownerOnlyThreads,
  agentCommented: (comment) =>
    noticeStore().postNotice(
      agentCommentNotice({
        ...comment,
        syncing: findWorkspace(comment.workspaceId)?.remote !== undefined,
      }),
    ),
  anyAgentRun,
  anyRoomOrAutomationRun,
  anyPrivateQuestion: () => privateAsks.active(),
  anyRoomRun,
  privateAsk: privateAsks.caller,
  agentSetup: {
    readHost: (workspaceId) => scheduleHostState(workspaceId),
    useServer: (workspaceId, generation) =>
      scheduleHostState(workspaceId, {
        action: "choose",
        body: { installId: AUTOMATION_SERVER_INSTALL_ID, generation },
      }),
    listSecrets: async (workspaceId) =>
      projectWorkspaceSecretMetadata(await workspaceSecretsState(workspaceId)),
    listWebhooks: listIncomingWebhooksState,
    createWebhook: createIncomingWebhookState,
    updateWebhook: updateIncomingWebhookState,
    rotateWebhook: rotateIncomingWebhookState,
    deleteWebhook: async (workspaceId, webhookId) =>
      (await deleteIncomingWebhookState(workspaceId, webhookId)).deleted,
  },
  shareCopy: shareCopyReader,
  shareLinkAgents: shareLinkAgentsForCli,
  canvasShares,
  deleteMessage,
  beforeMove: moveAcceptedEdits.beforeMove,
  recordShareMove,
  updates: {
    check: () => updateActions.check(),
    download: () => updateActions.download(),
    install: () => updateActions.install(),
  },
  ownerLiveRecovery: {
    keptEdits: (workspaceId) => ownerLive.ownerLiveQuarantines(workspaceId),
    pendingShare: (workspaceId) => ownerPendingShare.paths(workspaceId),
    pendingShareWhileOpen,
    save: (workspace, path, incident) =>
      ownerLive.saveOwnerLiveRecoveryCopy(workspace, path, incident),
    retry: (workspace, objectId, incident) =>
      ownerLive.retryOwnerLiveQuarantine(workspace, objectId, incident),
    stopAgain: doors.ownerLiveStopAgain,
  },
  // Live documents' list, Stop and Resume, as the dialog runs them.
  ownerLiveDocuments: doors.ownerLiveDocuments,
  access: (workspaceId) =>
    accessCliQueries(accessOwner, (work) => withPhysicalWorkspaceOperation(workspaceId, work)),
  recordSuccess: (invocation) => usageStore?.recordSuccess(invocation),
  onToolInvoked: (event) => {
    telemetry.track({
      name: "tool_invoked",
      door: event.door,
      capability_id: event.capabilityId,
      outcome: event.outcome,
      duration_ms: event.durationMs,
    });
    telemetry.markActive();
  },
  serverAccount: serverAccountDeletion,
  endedCopies,
  privateCopies,
  dataset: doors.dataset,
  ownerAppPublication: doors.ownerAppPublication,
  ownerAppResponses: doors.ownerAppResponses,
  browser: doors.browser,
  // The executor calls the Automations panel's IPC makes. A CLI request
  // opened the workspace, and each call waits for its automations to load.
  automations: (workspace) => {
    const opened = async () => {
      const automations = collectionAutomationsOf(workspace.workspaceId);
      if (!automations) throw new Error("This workspace was closed. Open it again.");
      await automations.open();
      return automations;
    };
    return {
      list: (collectionPath) =>
        withPhysicalWorkspaceOperation(workspace.workspaceId, (operation) =>
          automationControlsFor(operation).list(collectionPath),
        ),
      switch: (collectionPath, input) =>
        withPhysicalWorkspaceOperation(workspace.workspaceId, (operation) =>
          automationControlsFor(operation).switch(collectionPath, input),
        ),
      automationIdAt: async (collectionPath, id) =>
        (await opened()).automationIdAt(collectionPath, id),
      runs: async (automationId, before) => (await opened()).runs(automationId, before),
      run: async (automationId, claimId) => (await opened()).run(automationId, claimId),
      serverRuns: (automationId, before) =>
        serverRuns.runs(workspace.workspaceId, automationId, before),
      serverRun: (automationId, claimId) =>
        serverRuns.get(workspace.workspaceId, automationId, claimId),
      apply: (change) => serverRuns.apply(workspace.workspaceId, change),
      retry: (input) =>
        retryAutomationRun(
          {
            notices: noticeStore(),
            installId: localInstallationId(),
            holds: async (run) =>
              (await (await opened()).run(run.automationId, run.claimId)) !== null,
            recovery: async (automationId) => (await opened()).switchedOffTarget(automationId),
            retry: async (run) => (await opened()).retry(run),
          },
          { workspaceId: workspace.workspaceId, ...input },
        ),
    };
  },
  // A press goes through the press path a window's press takes, under this
  // workspace's own operation. Internal dataset ids use the same authority
  // as renderer presses, and the executor opens before it is asked.
  buttons: (workspace) => ({
    inspect: async (input, by) => {
      return doors.inspectNamed(input, {
        by,
        withOperation: (work) =>
          withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
            if (!shareViewIsPresent(operation.workspace.shareView))
              await operation.state.collectionAutomations.open();
            return work(operation);
          }),
        describeDataset: (datasetId) => doors.describeDataset(workspace.workspaceId, datasetId),
        watch: () => undefined,
      });
    },
    press: async (input, by) => {
      let waiting: PressWaitReason | null = null;
      const result = await doors.pressNamed(
        { ...input, workspaceId: workspace.workspaceId },
        {
          by,
          withOperation: (work) =>
            withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
              // A shared view runs no automations here; its presses go to the relay.
              if (!shareViewIsPresent(operation.workspace.shareView))
                await operation.state.collectionAutomations.open();
              return await work(operation);
            }),
          describeDataset: (datasetId) => doors.describeDataset(workspace.workspaceId, datasetId),
          // No window hears how the run settles; the caller follows it in run history.
          watch: (_claimId, reason) => {
            waiting = reason;
          },
        },
      );
      return { result, waiting };
    },
  }),
  reads: declaredReads,
  agentRunUndo,
  inboxHostFor: (operation) => inboxHostForOperation(operation),
  heldChanges: workspaceHeldChanges,
  findWorkspace,
  agentYouRun: async (agentId) =>
    agentYouRun((await readCachedUserSettingsFile(stateDir())).settings, agentId),
  agentSecretHashes,
  agentWaiting: (agentId) => agentWaits.begin(agentId),
  listWorkspaces,
  openWorkspaceActivity,
  stopWorkspaceSync: async (operation, author) => {
    const { status: _status, ...result } = await stopWorkspaceSync(operation, author);
    return { ok: true as const, ...result };
  },
  activity,
  collectionsWaitingIfOpen: readCollectionsWaitingIfOpen,
  linkedChatStoreFor,
  currentDaemon: () => desktopEngine.daemon,
  agentDispatchStoreHandleFor,
  sharedViewOf,
  sharedViewHistory: (workspace) =>
    sharedViewHistory(
      receivedShareEngine.storeFor({
        engineWorkspaceId: workspace.workspaceId,
        rootPath: workspace.rootPath,
        attachmentId: workspace.attachmentId,
      }),
      workspace.workspaceId,
    ),
  shareProjection: ownedShareProjection,
  withPhysicalWorkspaceOperation,
  collectionEditContextFor,
  localPerson,
  withEngineAdapter,
  // The sessions are created below; the CLI server reaches them only per request.
  liveDocuments: {
    readDocument: (input) => engineYDocSessionIpc.readDocument(input),
    editDocument: (input) => engineYDocSessionIpc.editDocument(input),
    editLiveDocument: (input, apply) => engineYDocSessionIpc.editLiveDocument(input, apply),
    openSharedDocument: (workspaceId, path) =>
      engineYDocSessionIpc.openSharedDocument(workspaceId, path),
  },
  trashItem: (path) => shell.trashItem(path),
  markDeletedUnderPath: (attachmentId, path) =>
    engineYDocSessionIpc.fileMutationPort().markDeletedUnderPath(attachmentId, path),
  documentProjection,
  chatWrites,
  startCliServer,
  stateDir,
  localUserDisplayName,
  localPersonId: localUserId,
  notifyRenderer,
  workspaceVersions,
  syncSharedChannelsForChatTarget,
  chatDispatchService,
  rememberPendingCliRunMessageLink,
});

// New notes whose first file waits for their open editor to be left.
const notSentWhileOpen = createNotSentWhileOpen();
// The new notes a share shows that have no file on the server yet. The share
// roster is this computer's last listing, so a share made on another computer
// counts once the next listing sees it.
function pendingShareWhileOpen(workspaceId: string): string[] {
  const notSent = notSentWhileOpen.paths(workspaceId);
  if (notSent.length === 0) return [];
  const listing = shareRosters.observation(workspaceId).listing;
  return notSent.filter((path) => sharedByListing(listing, path));
}

// Shared notes whose files trail their text while edits wait for the server.
const ownerPendingShare = createOwnerPendingShare({
  read: (workspaceId) =>
    withPhysicalWorkspaceOperation(workspaceId, async (operation) => {
      if (sharedViewOf(workspaceId)) return [];
      const active =
        (
          await withEngineAdapter(operation.workspace, (adapter) =>
            adapter.getActiveVersion({ workspaceId }),
          )
        )?.id ?? "main";
      return requireEngineSessions().run(operation.workspace, async (session) => {
        const client = desktopEngine.daemon?.currentClient();
        if (!(client instanceof EngineClient))
          throw new Error("dohc could not read which notes wait for the server.");
        return listOwnerPendingSharePaths(client, session.workspace, active);
      });
    }),
  // A note newly waiting may need the server to host it, so a pass asks now.
  onChange: (workspaceId) => {
    notifyRenderer({ workspaceId });
    ownerLive.retryOwnerDelivery(workspaceId);
  },
});

const engineYDocSessionIpc = createEngineYDocSessionIpc({
  localPersonId: localUserId,
  onLiveEditsPaused: (workspaceId, path) => ownerLive.noteOwnerLiveEditsPaused(workspaceId, path),
  onAgentEditShown: (workspaceId, path) => windowEmit.agentEditShown({ workspaceId, path }),
  livePaused: (workspaceId, binding) => holdsRoom(ownerLive.ownerLivePauses(workspaceId), binding),
  onOwnerOpened: (workspaceId, path) => ownerLive.ownerOpenedLiveDocument(workspaceId, path),
  onOwnerEdit: (workspaceId) => ownerLive.ownerEditLanded(workspaceId),
  releaseIdleLiveHosting: createIdleLiveHostingRelease({
    synced: (workspaceId) => Boolean(findWorkspace(workspaceId)?.remote),
    objectIdFor: async ({ workspaceId, rootPath }, path) =>
      (await activity.engineCaptureFor(workspaceId, rootPath)?.fileObjectIdForPath(path)) ?? null,
    retire: async (workspaceId, objectId) =>
      relayShareJsonWithCredentials<unknown>(
        (await remoteForWorkspace(requireWorkspace(workspaceId))).credentials,
        `/sync/${encodeURIComponent(workspaceId)}/live-host`,
        { method: "DELETE", body: JSON.stringify({ objectId, idle: true }) },
      ),
    ownerPassed: (workspaceId, signal) => ownerLive.ownerPassed(workspaceId, signal),
    onError: (error) =>
      console.error("[desktop] the server kept hosting a note dohc must rebuild:", error),
  }),
  sessionFor: (sender) => rendererWorkspaceSessions.current(sender as WebContents),
  authorities: workspaceAuthorities,
  acquireWorkspace: (workspaceId) => {
    const lease = requireWorkspaceAuthority(workspaceId);
    return {
      workspace: canonicalWorkspaceFor(lease),
      assertCurrent: () => lease.assertCurrent(),
      release: () => lease.release(),
    };
  },
  captureFor: (workspace) => activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath),
  ensureCaptureFor: async (workspace) => {
    await openWorkspaceActivity(requireWorkspace(workspace.workspaceId));
  },
  isSharedView: (workspace) => sharedViewOf(workspace.workspaceId) !== null,
  ownerDraftState: (workspace, path) =>
    requireEngineSessions().run(workspace, async (session) => {
      const client = desktopEngine.daemon?.currentClient();
      if (!(client instanceof EngineClient))
        throw new Error("dohc could not read this note. Restart dohc and try again.");
      return readOwnerDraftState(
        client,
        session.workspace,
        path,
        async () =>
          (
            await withEngineAdapter(workspace, (adapter) =>
              adapter.getActiveVersion({ workspaceId: workspace.workspaceId }),
            )
          )?.id ?? "main",
      );
    }),
  onPendingShareMayChange: (workspaceId) => ownerPendingShare.refresh(workspaceId),
  sharedCaptureFor: async (workspace) => {
    await warmCredentialCache();
    const registered = findWorkspace(workspace.workspaceId),
      marker = registered?.shareView;
    const credentials = cachedCredentials;
    if (marker?.ended)
      throw new SharedDocumentWaitingError({
        state: "access-ended",
        message: "Your access to this share ended.",
      });
    if (!credentials?.relayUrl)
      throw new SharedDocumentWaitingError({
        state: "failed",
        message: "dohc could not connect. Check your connection.",
      });
    if (marker && !shareViewIdentityIsIntact(marker))
      throw new SharedDocumentWaitingError({ state: "failed", message: SHARE_VIEW_REOPEN_MESSAGE });
    // A shared page edits only as the account that received it.
    if (marker && shareViewWriterOf(marker, credentials) === "other")
      throw new SharedDocumentWaitingError(otherAccountOpen(credentials.email));
    if (marker && recordedShareSelector(marker.grantedSelector)?.wholeWorkspace === true)
      throw new SharedDocumentWaitingError({ state: "access-ended", message: MEMBERSHIP_ENDED });
    if (
      !marker ||
      !marker.relayUrl ||
      !relayUrlsMatch(marker.relayUrl, credentials.relayUrl) ||
      shareViewWriteLevel(
        shareViewWriteScopeOf(marker, credentials) ?? { access: null, ended: true },
        "somewhere",
      ) !== "edit" ||
      (marker.grantedSelector.versionId !== null && marker.grantedSelector.versionId !== "main")
    ) {
      throw new SharedDocumentWaitingError({
        state: "failed",
        message: "dohc could not open this page for editing. Check the share's Edit access.",
      });
    }
    const identity = (value: ShareViewIdentity | undefined) =>
      JSON.stringify({
        shareId: value?.shareId,
        recipientUserId: value?.recipientUserId,
        relayUrl: value?.relayUrl,
        selector: value?.grantedSelector,
        ended: value?.ended === true,
      });
    const pinned = identity(marker);
    return createNamedDesktopLiveCapture({
      shareId: marker.shareId,
      selector: marker.grantedSelector,
      accessEnded: () => findWorkspace(workspace.workspaceId)?.shareView?.ended === true,
      levelAt: (path) => {
        const scope = shareViewWriteScopeOf(
          findWorkspace(workspace.workspaceId)?.shareView,
          cachedCredentials,
        );
        return scope === null ? null : shareViewWriteLevel(scope, { path });
      },
      isOnline: () => net.isOnline(),
      recordDelivery: (path) =>
        requireEngineSessions()
          .run(workspace, async (binding) => {
            const statuses = await shareRecordStatuses(
              new WorkspaceDaemonRequester(binding.client),
              {
                workspaceId: workspace.workspaceId,
                shareId: marker.shareId,
                paths: [path],
                grantedSelector: engineGrantedSelector(marker.grantedSelector),
              },
              { workspace: binding.workspace },
            );
            return statuses[path] ?? null;
          })
          .catch(() => null),
      preserveDraft: async (draft) => {
        await preserveLiveDraft(
          join(stateDir(), "live-draft-recovery"),
          workspace.workspaceId,
          draft,
        );
      },
      credentials: {
        relayUrl: credentials.relayUrl,
        token: credentials.token,
        userId: credentials.userId,
        signal: ownerDeliveryCredentialLifetime.signal,
      },
      // The attachment, not the root's spelling: the registry keeps the root
      // as registered, and this workspace carries its canonical form.
      assertCurrent() {
        if (
          cachedCredentials?.token !== credentials.token ||
          cachedCredentials?.userId !== credentials.userId ||
          cachedCredentials?.relayUrl !== credentials.relayUrl ||
          !workspaceAuthorities.isCurrentAttachment(
            workspace.workspaceId,
            workspace.attachmentId,
          ) ||
          identity(findWorkspace(workspace.workspaceId)?.shareView) !== pinned
        ) {
          throw new Error("The shared file session changed.");
        }
      },
    });
  },
  resolveDocumentPath: (workspace, path, access) =>
    resolveWorkspaceDocument(workspace.rootPath, path, access),
  onError: (message, error) => {
    if (error === undefined) console.error(message);
    else console.error(message, error);
  },
});

// Close every live engine Y.Doc session (app quit) before the engine stores are
// stopped, so no session settles onto a closed store.
async function closeAllEngineYDocSessions(): Promise<void> {
  await backgroundLiveStart.stop();
  await engineYDocSessionIpc.shutdown();
}

function fallbackUpdateState(): PublicUpdateState {
  const currentVersion = app.getVersion();
  const state = publicUpdateState(initialUpdateState, {
    currentVersion,
    channel: resolveUpdateChannel(currentVersion),
  });
  return { ...state, canCheck: false, canInstall: false };
}

function parseUpdateStateForIpc(state: PublicUpdateState): UpdateStateEvent | null {
  const parsed = UpdateStateEvent.safeParse(state);
  return parsed.success ? parsed.data : null;
}

function currentUpdateState(): UpdateStateEvent {
  const fallback = fallbackUpdateState();
  return parseUpdateStateForIpc(autoUpdateController?.publicState() ?? fallback) ?? fallback;
}

// Auto-updates: packaged builds use electron-builder's baked app-update.yml
// feed by default; DOHC_UPDATE_URL is only an explicit mock/dev override.
// Failures are absorbed — updates must never take the app down. Starting
// twice returns the first start.
function startUpdates(): Promise<AutoUpdateController | null> {
  autoUpdateStartup ??= startAutoUpdates({
    isPackaged: app.isPackaged,
    currentVersion: app.getVersion(),
    // The IPC handler approves the quit before asking the controller, and
    // main keeps the staged restart, so a renderer reload cannot reset it.
    quit: () => app.quit(),
    onQuit: (handler) => app.on("quit", (_event, exitCode) => handler(exitCode)),
    restartApproved: () => exitRounds.approvedExit() === "update",
    stateDir: stateDir(),
    onState: (_state, state) => {
      const updateEvent = updateEventFromTransition(previousUpdateState, state);
      previousUpdateState = state;
      if (updateEvent) telemetry.track(updateEvent);
      broadcastUpdateState(state);
    },
    onInstallStarted: () => {
      telemetry.track({ name: "app_update_event", stage: "install_started" });
    },
  })
    .then((controller) => {
      autoUpdateController = controller;
      broadcastUpdateState(autoUpdateController?.publicState() ?? fallbackUpdateState());
      return controller;
    })
    .catch(() => null);
  return autoUpdateStartup;
}

function broadcastUpdateState(state: PublicUpdateState): void {
  const payload = parseUpdateStateForIpc(state);
  if (!payload) return;
  windowEmit.updateState(payload);
  if (payload.canInstall !== desktopWindows.applicationMenuCanInstallUpdate) {
    refreshApplicationMenu();
  }
}

const { refreshDispatchTray, refreshTrayIcon, dispatchKeepsRunning, noticeRunningInBackground } =
  createDesktopTray<
    ReturnType<typeof nativeImage.createFromPath>,
    ReturnType<typeof Menu.buildFromTemplate>
  >({
    app,
    process,
    Menu,
    nativeImage,
    nativeTheme,
    Tray,
    Notification,
    linuxTrayShown,
    hasWindow: () => BrowserWindow.getAllWindows().length !== 0,
    moduleDirectory: import.meta.dirname,
    readCachedUserSettingsFile,
    stateDir,
    chatDispatchService,
    showOrCreateMainWindow,
    runningSchedules: () => automationScheduler.runningSchedules(),
    get appLifecycle(): { isQuitting(): boolean } {
      return appLifecycle;
    },
  });

async function relayAccountSession() {
  await warmCredentialCache();
  const { credentials, generation } = credentialSessionCache.snapshot();
  if (!credentials?.relayUrl) return null;
  return {
    generation,
    credentials,
    relay: {
      baseUrl: credentials.relayUrl,
      token: credentials.token,
      fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
    },
    unauthorized: async () => {
      await handleRelayUnauthorized({
        requestCredentials: credentials,
        currentCredentials: cachedCredentials,
        clearCachedCredentials: endSessionForServer,
        ...cloudSessionChange(),
        invalidatePersistedSessionIf: invalidateSessionAndDirectCache,
      });
    },
  };
}
const showOnPhone = createShowOnPhone({
  session: relayAccountSession,
  onError: (message, error) => console.warn(message, error),
});
const backgroundLiveStart = createBackgroundLiveStart({
  eligible: (workspaceId) => {
    const credentials = cachedCredentials;
    const entry = findWorkspace(workspaceId);
    return (
      !appLifecycle.isQuitting() &&
      !!activity.engineCaptureFor(workspaceId) &&
      !!credentials?.relayUrl &&
      !!entry?.remote &&
      entry.joinBootstrapPending !== true &&
      !shareViewIsPresent(entry.shareView) &&
      credentials.userId === entry.remote.ownerUserId &&
      relayUrlsMatch(credentials.relayUrl, entry.remote.serverUrl)
    );
  },
  noteIdentity: async (workspaceId, path) => {
    const entry = findWorkspace(workspaceId);
    if (!entry) return null;
    const resolved = await withEngineAdapter(entry, (adapter) =>
      adapter.resolveFiles({ workspaceId, targets: [{ path }] }),
    );
    const file = resolved?.results[0];
    return resolved && resolved.versionId === "main" && file?.status === "found"
      ? { versionId: resolved.versionId, objectId: file.objectId }
      : null;
  },
  showsOnPhone: (workspaceId) => showOnPhone.shows(workspaceId),
  catchUp: async (workspaceId, signal) => {
    // While sync fails, a catch-up does nothing. The note is set aside at once
    // and waits for the next upload that gets through. One still waiting for
    // its catch-up would keep the others from that retry.
    if (activity.syncSnapshot(workspaceId)?.syncFailure) return false;
    await activity.catchUpCloudSync(workspaceId, signal);
    return !signal.aborted && !activity.cloudSyncOffline(workspaceId);
  },
  relayLiveNotes: (workspaceId, signal) => showOnPhone.liveNotes(workspaceId, signal),
  noteBytes: async (workspaceId, path) => {
    const rootPath = findWorkspace(workspaceId)?.rootPath;
    return rootPath ? await noteFileBytes(rootPath, path) : null;
  },
  isLossyNote: async (workspaceId, path) => {
    const rootPath = findWorkspace(workspaceId)?.rootPath;
    if (!rootPath) return true;
    const read = await readWorkspaceText(rootPath, path);
    if (read.truncated) return true;
    const digest = createHash("sha256").update(read.text).digest("hex");
    return await documentProjection.run({ kind: "lossy", markdown: read.text, digest });
  },
  writtenOnlyByThisAccount: async (workspaceId, objectId) => {
    const userId = cachedCredentials?.userId;
    const capture = activity.engineCaptureFor(workspaceId);
    if (!userId || !capture) return true;
    const { moments } = await capture.listMoments({ versionId: "main", objectId, limit: 1 });
    return !moments[0] || writtenOnlyBy(moments[0].authors, userId);
  },
  start: async (workspaceId, path) => {
    const result = await engineYDocSessionIpc.startLiveInBackground({ workspaceId, path });
    if (result === "seeded") activity.queueCloudPull(workspaceId);
  },
  onError: (message, error) => console.warn(message, error),
});

const ownerLive = createOwnerLiveDelivery({
  engine: createEngineOwnerOutbox({
    daemon: () => desktopEngine.daemon,
    sessions: () => desktopEngine.sessions,
  }),
  localPersonId: localUserId,
  ownerLiveReleases: createUnwrittenReleases(() => join(stateDir(), "owner-live-releases.json")),
  documentProjection,
  serverOwnerDelivery: createServerOwnerConnection({
    stateDir,
    workspaces: listWorkspaces,
    onRefusalsChanged: (workspaceId) => notifyRenderer({ workspaceId }),
    credentials: () =>
      cachedCredentials
        ? { value: cachedCredentials, signal: ownerDeliveryCredentialLifetime.signal }
        : null,
    fetch: (input, init) => relayShareFetch(input, init),
  }),
  notifyOwnerDeliveryChanged: (workspaceId) => {
    notifyRenderer({ workspaceId });
    ownerPendingShare.refresh(workspaceId);
  },
  notifyOwnerDraftsChanged: (workspaceId) => ownerPendingShare.refresh(workspaceId),
  ownerPendingPaths: (workspaceId) => ownerPendingShare.paths(workspaceId),
  ownerHasOpen: (workspaceId, path) => engineYDocSessionIpc.ownerHasOpen(workspaceId, path),
  leaveLiveEditing: (workspaceId, path, leave, late) =>
    engineYDocSessionIpc.leaveLiveEditing(workspaceId, path, leave, late),
  notifyOwnerLiveStopped: (workspaceId, objectId, path) => {
    sendRendererActivity({ workspaceId, liveDocumentStopped: objectId });
    void engineYDocSessionIpc
      .settleAfterLiveStop(workspaceId, path)
      .catch((error: unknown) =>
        console.error("[desktop] save after live editing ended failed:", error),
      );
  },
  ownerDeliveryCredentials: () =>
    cachedCredentials?.relayUrl
      ? {
          bearer: cachedCredentials.token,
          accountId: cachedCredentials.userId,
          relayUrl: cachedCredentials.relayUrl,
          signal: ownerDeliveryCredentialLifetime.signal,
        }
      : null,
  startOwnerLiveHistory: async (workspaceId, path) => {
    const result = await engineYDocSessionIpc.startLiveInBackground({ workspaceId, path });
    if (result === "seeded") activity.queueCloudPull(workspaceId);
  },
  findWorkspace,
  isQuitting: (): boolean => appLifecycle.isQuitting(),
  workspaceAuthorities,
  notifyRenderer,
});
const desktopEngine = createDesktopEngine({
  resourcesBasePath,
  onWorkspaceOpened: (workspaceId) => {
    const workspace = findWorkspace(workspaceId);
    // A window's reads that came before this open, such as its settings, read again.
    notifyRenderer({ workspaceId });
    agentThreads().watch(workspaceId);
    void threadWaits().resume();
    if (workspace)
      void withWorkspaceAttachment({ workspaceId }, (lease) =>
        recoverOutageTyping(canonicalWorkspaceFor(lease)),
      );
    if (workspace && activity.engineCaptureFor(workspaceId))
      withWorkspaceAttachment({ workspaceId }, (lease) => {
        reconcileLocalCollectionApps(canonicalWorkspaceFor(lease));
        sendCollectionsUpFor(canonicalWorkspaceFor(lease));
        automationHosts.open(workspaceId);
        void lease.state.collectionAutomations.workspaceOpened();
      });
    if (workspace)
      void withPhysicalWorkspaceOperation(workspaceId, async (operation) => {
        resumeLinkRewrites(operation.workspace, operation.signal);
      }).catch((error) => console.warn("[desktop] link rewrite recovery:", error));
    void noticeStore()
      .refreshRefusals(workspaceId)
      .catch((error) => {
        console.warn("[notices] could not refresh workspace sync refusals after open", error);
      });
    void finalizeWorkSummariesFor(workspaceId);
  },
  onRefusalsChanged: notifyNoticesChanged,
  onShareViewPullProgress: (progress) => windowEmit.sharedViewPullProgress(progress),
  ownerLive,
  existingOwnerFor: (binding) => engineYDocSessionIpc.existingOwner(binding),
  findWorkspace,
  app,
  dialog,
  process,
  createRustEngineDaemon,
  defaultEngineBinaryPath,
  isQuitting: (): boolean => appLifecycle.isQuitting(),
  recordEngineProblem: (error, stage) => recordCrash({ kind: "engine", error, stage }),
  workspaceAuthorities,
  notifyRenderer,
  collectionAutomations: {
    current: collectionAutomationsOf,
    mayOpen: (workspaceId) =>
      withWorkspaceAttachment(
        { workspaceId },
        ({ state }) =>
          state.activityClosing === null &&
          workspaceActivity.engineCaptureFor(state.activity) !== null,
      ) === true,
  },
  noteWriteDeferred: (workspaceId, path) =>
    activity.engineCaptureFor(workspaceId)?.noteWriteDeferred(path),
  noteOpenFileMoved: (workspaceId, path) => {
    try {
      withWorkspaceActivityState(workspaceId, (_lease, { rootPath, attachmentId }) =>
        whenFileGone(rootPath, path, () =>
          engineYDocSessionIpc.noteMovedOutside(attachmentId, path),
        ),
      );
    } catch {
      // The workspace closed; it has no pages open.
    }
  },
  backgroundLiveStart,
  launchMarks,
  desktopMarks,
  logLaunchMarksOnce,
  noteNoAtomicPlacement: (workspaceId) => {
    try {
      withWorkspaceActivityState(workspaceId, (lease) =>
        workspaceActivity.recordAtomicPlacementUnavailable(lease.state.activity),
      );
    } catch {
      // The workspace closed since the engine wrote; nothing to show.
    }
  },
});
const { requireEngineSessions, closeRelayTransportWorkspace, closeAllRelayTransportWorkspaces } =
  desktopEngine;

const receivedShareEngine = createReceivedShareEngineAccess({
  sessions: requireEngineSessions,
  createStores: createCaptureLiveStores,
  relayClient: () => {
    if (!desktopEngine.relayClient) {
      throw new Error("Rust engine relay client is unavailable.");
    }
    return desktopEngine.relayClient;
  },
});

function automationControlsFor(operation: DesktopWorkspaceOperation) {
  return createDesktopAutomationControls({
    operation,
    files: createShareViewFilesForOperation(operation),
    sessions: requireEngineSessions,
    canSwitch: async (target, collectionPath) => {
      await warmCredentialCache();
      operation.assertCurrent();
      const credentials = cachedCredentials;
      if (
        !credentials?.relayUrl ||
        (target.relayUrl && !relayUrlsMatch(target.relayUrl, credentials.relayUrl))
      ) {
        throw new Error("Sign in to the server that shared this Collection.");
      }
      const generation = credentialCacheGeneration;
      const canSwitch = await fetchShareAutomationSwitchable({
        relay: { baseUrl: credentials.relayUrl, token: credentials.token },
        shareId: target.shareId!,
        collectionPath,
      });
      operation.assertCurrent();
      if (generation !== credentialCacheGeneration)
        throw new Error("The shared file session changed.");
      return canSwitch;
    },
    edited: (target) => shareDirectWrites?.shareViewEdited(target.workspaceId),
  });
}

function engineWorkspaceForAuthority(lease: DesktopWorkspaceAuthorityLease): EngineWorkspace {
  return receivedShareEngine.workspaceForRegistered(canonicalWorkspaceFor(lease));
}

let shareViewFiles: ShareViewFiles;
function createShareMountCommandsFor(binding: WorkspaceAuthorityBinding<RegistryEntry>) {
  return createShareMountCommands({
    readMounts: (workspaceId) => storedShareMounts(findWorkspace(workspaceId) ?? {}),
    updateMounts: async (workspaceId, update) => {
      if (workspaceId !== binding.workspaceId) {
        throw new Error("Share mount write targeted a different workspace.");
      }
      await updateWorkspaceShareMounts(workspaceId, update);
    },
    loadCredentials: () => loadAndCacheCurrentCredentials(),
    currentCredentialGeneration: () => credentialCacheGeneration,
    fetchInfo: (relay, shareId) => fetchShareViewInfo({ relay, shareId }),
    listDirectory: (absolutePath) => readdir(absolutePath).catch(() => []),
    withWorkspaceOperation: (workspaceRoot, run) =>
      withExclusiveWorkspaceOperation(workspaceRoot, (_markWorkspaceChanged, lease) => run(lease)),
    files: () => shareViewFiles,
    projectionFor: shareViewFilesMountProjection,
    closeRelayWorkspace: (workspaceId) => closeRelayTransportWorkspace(workspaceId),
    workspaceSummary: (workspaceId) => workspaceSummaryFor(requireWorkspace(workspaceId)),
    refreshNativeWorkspaceSurfaces,
    notifyRenderer: (scope) =>
      withWorkspaceAttachment({ ...scope, attachmentId: binding.attachmentId }, () =>
        notifyRenderer(scope),
      ),
    logError: (message, error) => console.error(`[desktop] ${message}`, error),
    recheckRemovedShares,
    endedMountRemoved: () => receivedShareAcquisition.outdated(),
  });
}

const withExactMountOperation = createExactMountOperationRunner<
  DesktopWorkspaceOperation["workspace"],
  DesktopWorkspaceOperation
>({
  withOperation: withPhysicalWorkspaceOperation,
  engineReady: () => desktopEngine.startup,
});

const shareMountCommands: Pick<
  ReturnType<typeof createShareMountCommandsFor>,
  "mount" | "refresh" | "unmount"
> = {
  mount: (input) =>
    withExactMountOperation(input, (operation, current) =>
      operation.state.shareMountCommands.mount({ ...input, ...current }),
    ),
  refresh: (input) =>
    withExactMountOperation(input, (operation, current) =>
      operation.state.shareMountCommands.refresh(current),
    ),
  unmount: (input) =>
    withExactMountOperation(input, (operation, current) =>
      operation.state.shareMountCommands.unmount({ ...input, ...current }),
    ),
};

function createShareViewFilesForOperation(operation: DesktopWorkspaceOperation): ShareViewFiles {
  const assertCurrent = (): void => operation.assertCurrent();
  const currentWorkspace = () => {
    assertCurrent();
    return operation.workspace;
  };
  return createShareViewFiles({
    stateFor: (target) => {
      assertCurrent();
      if (
        target.workspaceId !== operation.workspace.workspaceId ||
        target.schedulingRootPath !== operation.workspace.rootPath
      ) {
        throw new Error("This workspace was closed. Open it again.");
      }
      return operation.state.shareViewFiles;
    },
    resolveTarget: (target) => {
      if (target.workspaceId !== operation.workspace.workspaceId) return null;
      return resolveRegisteredShareViewFilesTarget(currentWorkspace(), target);
    },
    openStore: (target) =>
      receivedShareEngine.storeFor({
        engineWorkspaceId: target.storeWorkspaceId,
        rootPath: target.rootPath,
        ...(target.attachmentId ? { attachmentId: target.attachmentId } : {}),
      }),
    signedInAccount: signedInAccountFrom(credentialSessionCache, warmCredentialCache),
    resolveRelay: async (target) => {
      await warmCredentialCache().catch(() => undefined);
      const credentials = cachedCredentials;
      if (target.kind === "standalone" && !target.recipientUserId) {
        throw new Error(SHARE_VIEW_REOPEN_MESSAGE);
      }
      if (!credentials?.relayUrl) {
        if (target.kind === "standalone") {
          throw new Error("Sign in to your server first.");
        }
        return null;
      }
      if (
        (target.relayUrl && !relayUrlsMatch(credentials.relayUrl, target.relayUrl)) ||
        (target.kind === "standalone" && target.recipientUserId !== credentials.userId) ||
        (target.kind === "mount" &&
          target.recipientEmail != null &&
          credentials.email != null &&
          credentials.email !== target.recipientEmail)
      ) {
        return null;
      }
      return { baseUrl: credentials.relayUrl, token: credentials.token };
    },
    pull: async (target, relay, input) => {
      const pulled = await receivedShareEngine
        .relayFor({
          engineWorkspaceId: target.storeWorkspaceId,
          rootPath: target.rootPath,
          ...(target.attachmentId ? { attachmentId: target.attachmentId } : {}),
          relay,
        })
        .pullShareView({
          shareId: target.shareId,
          grantedSelector: input.grantedSelector,
          // A joined workspace's stored reach. A page under another reach
          // applies nothing, and the refresh reads the reach again.
          reach: target.kind === "standalone" ? storedShareViewReach(target) : null,
          recordRefusals: input.recordRefusals,
          recordCollisions: input.recordCollisions,
          recordChangedPaths: input.recordChangedPaths,
          shareStands: input.shareStands,
        });
      // A waiting New group hears of chat the pull brought.
      if (pulled.applied > 0) {
        signalChatWrite(target.workspaceId);
        notifyRenderer({ workspaceId: target.workspaceId, chatChanged: true });
      }
      // Each pull of a joined workspace also sends any post a failed send
      // left in its store. A refusal or outage keeps the post queued and
      // never fails the pull.
      if (target.kind === "standalone") {
        const workspace = currentWorkspace();
        await shareViewChatPush(
          {
            ...workspace,
            workspaceId: target.storeWorkspaceId,
            rootPath: target.rootPath,
            ...(target.attachmentId ? { attachmentId: target.attachmentId } : {}),
          },
          relay,
        )?.catch((error: unknown) => console.error("[desktop] joined workspace chat push:", error));
      }
      return pulled;
    },
    recordRefusals: async (target, refusals) => {
      const recorder =
        target.kind === "standalone"
          ? createShareSkipRecorder<ShareViewIdentity>({
              update: async (change) => {
                const view = currentWorkspace().shareView;
                if (!view) return;
                await setWorkspaceShareView(target.workspaceId, change(view));
              },
            })
          : createShareSkipRecorder<ShareMountRecord>({
              update: (change) =>
                updateWorkspaceShareMounts(target.workspaceId, (mounts) => {
                  assertCurrent();
                  return updateShareMountRecords(mounts, target.shareId, change);
                }),
            });
      await recorder([...refusals]);
    },
    updateUnsavedPaths: async (target, paths) => {
      assertCurrent();
      const view = currentWorkspace().shareView;
      if (target.kind !== "standalone" || !view)
        throw new Error("This shared view is no longer registered.");
      await setWorkspaceShareView(target.workspaceId, { ...view, unsavedPaths: paths });
      notifyRenderer({ workspaceId: target.workspaceId, summaryChanged: true });
    },
    markEnded: async (target, unsavedPaths, unconfirmedChanges) => {
      assertCurrent();
      if (target.kind === "standalone") {
        const view = currentWorkspace().shareView;
        if (!view) throw new Error("This shared view is no longer registered.");
        await setWorkspaceShareView(target.workspaceId, {
          ...view,
          ended: true,
          ...(unsavedPaths !== undefined ? { unsavedPaths } : {}),
          ...(unconfirmedChanges !== undefined ? { unconfirmedChanges } : {}),
        });
        notifyRenderer({ workspaceId: target.workspaceId, summaryChanged: true });
        return;
      }
      await updateWorkspaceShareMounts(target.workspaceId, (mounts) => {
        assertCurrent();
        return updateShareMountRecords(mounts, target.shareId, (mount) => ({
          ...mount,
          ended: true,
        }));
      });
    },
    retireTarget: async (target) => {
      const retireTarget = workspaceSessionTargetForPhysicalWorkspace(
        target.storeWorkspaceId,
        operation.workspace,
      );
      await closeRelayTransportWorkspace(retireTarget).catch(() => undefined);
    },
    assertProjectionRoot: async (target) => {
      if (target.kind !== "mount") return;
      if (!target.mountLabel) {
        throw new Error("Share mount record has no label.");
      }
      await assertRealMountRoot(target.schedulingRootPath, target.mountLabel);
    },
    createMount: (owner, target) => {
      assertCurrent();
      return operation.state.shareMountCommands.filesLifecycle.createMount(owner, target);
    },
    removeMount: (owner, target) => {
      assertCurrent();
      return operation.state.shareMountCommands.filesLifecycle.removeMount(owner, target);
    },
  });
}

function withShareViewFilesOperation<Result>(
  target: ShareViewFilesTarget,
  work: (files: ShareViewFiles) => Promise<Result>,
): Promise<Result> {
  return withPhysicalWorkspaceOperation(target.workspaceId, (operation) =>
    work(createShareViewFilesForOperation(operation)),
  );
}

shareViewFiles = {
  linksEdges: (target, input) =>
    withShareViewFilesOperation(target, (files) => files.linksEdges(target, input)),
  linksIn: (target, input) =>
    withShareViewFilesOperation(target, (files) => files.linksIn(target, input)),
  linksResolve: (target, input) =>
    withShareViewFilesOperation(target, (files) => files.linksResolve(target, input)),
  narrow: (lease, target, assertCurrent, commit) =>
    withShareViewFilesOperation(target, (files) =>
      files.narrow(lease, target, assertCurrent, commit),
    ),
  end: (lease, target, assertCurrent) =>
    withShareViewFilesOperation(target, (files) => files.end(lease, target, assertCurrent)),
  mount: (lease, target) =>
    withShareViewFilesOperation(target, (files) => files.mount(lease, target)),
  change: (lease, target, change) =>
    withShareViewFilesOperation(target, (files) => files.change(lease, target, change)),
  read: (target, request) =>
    withShareViewFilesOperation(target, (files) => files.read(target, request)),
  lookup: (target, paths) =>
    withShareViewFilesOperation(target, (files) => files.lookup(target, paths)),
  list: (target, options) =>
    withShareViewFilesOperation(target, (files) => files.list(target, options)),
  projectionStatus: (target) =>
    withShareViewFilesOperation(target, (files) => files.projectionStatus(target)),
  reconcile: (lease, target, ...rest) =>
    withShareViewFilesOperation(target, (files) => files.reconcile(lease, target, ...rest)),
  unmount: (lease, target) =>
    withShareViewFilesOperation(target, (files) => files.unmount(lease, target)),
};
const workspaceFileMutations = createWorkspaceFileMutationOwner({
  historyFor: (workspace) => createOperationHistory((work) => withEngineAdapter(workspace, work)),
  assertTrustedSender,
  withRendererWorkspaceOperation: (event, workspaceId, work) =>
    withRendererWorkspaceOperation(
      event.sender,
      workspaceId,
      "File change stopped because this window changed workspaces.",
      async (operation) => {
        const workspace = operation.workspace;
        return await work({
          authorityId: workspace.attachmentId,
          workspace,
          signal: operation.signal,
          capture: activity.engineCaptureFor(workspaceId, workspace.rootPath),
          yDocSessions: engineYDocSessionIpc.fileMutationPort(),
          assertCurrent: () => operation.assertCurrent(),
        });
      },
    ),
  shareViewFiles,
  trashItem: (path) => shell.trashItem(path),
  localPerson,
  notifyRenderer: (workspaceId) => notifyRenderer({ workspaceId }),
  onPathSetChanged: (workspaceId) =>
    workspaceFileListings.invalidate({ workspaceId, pathSetChanged: true }),
  beforeMove: moveAcceptedEdits.beforeMove,
  recordShareMove,
  shareViewEdited: (workspaceId) => shareDirectWrites?.shareViewEdited(workspaceId),
  logError: (message, error) => console.error(message, error),
});
const editorDraftAsks = createEditorDraftAsks({
  windows: (workspaceId) =>
    BrowserWindow.getAllWindows()
      .filter((window) => !window.isDestroyed() && !window.webContents.isDestroyed())
      .map((window) => window.webContents)
      .filter(
        (contents) => rendererWorkspaceSessions.current(contents)?.workspaceId === workspaceId,
      )
      .map((contents) => contents.id),
  ask: (event) => windowEmit.editorDraftsAsked(event),
});
const describeFilesNow = createDescribeWorkReferencesHandler<
  DesktopRendererWorkspaceOperation["workspace"],
  { workspace: DesktopRendererWorkspaceOperation["workspace"]; signal: AbortSignal }
>({ withEngineAdapter });
const canvasFileMoves = createCanvasFileMoves<
  IpcMainInvokeEvent,
  DesktopRendererWorkspaceOperation["workspace"]
>({
  describe: async (workspace, references) => {
    const signal = AbortSignal.timeout(RELAY_FETCH_TIMEOUT_MS);
    const { workspaceId } = workspace;
    return (
      await describeFilesNow({ workspaceId, references }, { operation: { workspace, signal } })
    ).links;
  },
  openVersion: async (workspace) =>
    (
      await withEngineAdapter(workspace, (adapter) =>
        adapter.getActiveVersion({ workspaceId: workspace.workspaceId }),
      )
    )?.id ?? null,
  sharesNow: (workspaceId) => shareRosters.sharesNow(workspaceId),
  holdShares: shareChanges.hold,
  draftsSaved: editorDraftAsks.saved,
  movePath: workspaceFileMutations.movePath,
});
const ensureOwnedProjectionTargetCurrent = createOwnedProjectionRepairer(shareViewFiles);

const workspaceSearchOwner = new WorkspaceSearchOwner<
  RegistryEntry & { readonly attachmentId: symbol }
>({
  searchRegistry: createSearchRegistry({ rgPath }),
  prepareOwnedSearch: async (workspace) => await ownedWorkspaceReadsFor(workspace).prepareSearch(),
  engineCaptureFor: (workspaceId) => activity.engineCaptureFor(workspaceId),
  queryEngine: createWorkspaceSearchDaemonQuery(() => desktopEngine.sessions),
  logError: (message, error) => console.error(`[desktop] ${message}`, error),
});

const rendererWorkspaceRetirement = createDesktopRendererWorkspaceRetirement<WebContents>({
  engineYDoc: engineYDocSessionIpc,
  workspaceSearch: workspaceSearchOwner,
  presencePolls: {
    disposeSender: (senderId) => {
      presencePollRegistry.disposeSender(senderId);
      relayShareDiscussionActivityPolls.disposeSender(senderId);
    },
  },
  presenceMutations: presenceMutationOwner,
  onCleanupError: (owner, scope, error) => {
    console.warn(`[desktop] failed to retire ${owner} for sender ${scope.senderId}`, error);
  },
});

const rendererWorkspaceSessions: RendererWorkspaceSessionOwner<WebContents> =
  new RendererWorkspaceSessionOwner<WebContents>({
    retirement: {
      ...rendererWorkspaceRetirement,
      retireSender: (session) => {
        const closingApps = appViews?.closeOwner(session.sender.id) ?? Promise.resolve();
        browserViews?.closeOwner(session.sender.id);
        visualPreviewHost.revokeSender(session.senderId);
        shareDirectWriteDelivery.retireSender(session.sender);
        const retiring = rendererWorkspaceRetirement.retireSender(session);
        // The sender no longer shows its workspace.
        oldWindows.notify();
        return {
          ...retiring,
          requiredForAdmission: Promise.all([retiring.requiredForAdmission, closingApps]).then(
            () => {},
          ),
        };
      },
    },
    onCleanupError: (scope, error) => {
      console.warn("[desktop] renderer workspace retirement failed", scope, error);
    },
  });

const withRendererWorkspaceOperation = createRendererWorkspaceOperationRunner<
  WebContents,
  DesktopWorkspaceOperation["workspace"],
  DesktopWorkspaceAuthorityState,
  NonNullable<ReturnType<RendererWorkspaceSessionOwner<WebContents>["current"]>>
>({
  currentSession: (sender) => rendererWorkspaceSessions.current(sender),
  withPhysicalOperation: (workspaceId, work) => withPhysicalWorkspaceOperation(workspaceId, work),
});

const exactRendererWorkspaceReferences = createExactRendererWorkspaceReferenceOwner<
  WebContents,
  DesktopRendererWorkspaceOperation["workspace"],
  DesktopRendererWorkspaceOperation
>((sender, workspaceId, inactiveMessage, work) =>
  withRendererWorkspaceOperation(sender, workspaceId, inactiveMessage, work),
);

const ownedSiteCatalog = createOwnedSiteCatalog({
  reads: ownedWorkspaceReadsFor,
});

async function ensureOwnedProjectionCurrent(
  workspace: { workspaceId: string },
  relativePath: string,
): Promise<void> {
  await withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
    const routed = await createOwnedWorkspaceFileReader({
      workspace: operation.workspace,
      files: shareViewFiles,
    }).resolveShare(relativePath);
    if (routed === null) return;
    await ensureOwnedProjectionTargetCurrent({
      rootPath: operation.workspace.rootPath,
      target: routed.target,
      path: { resolved: routed.path, requested: relativePath },
    });
  });
}

async function ownedShareProjection(
  workspace: NonNullable<ReturnType<typeof findWorkspace>>,
): Promise<SyncStatusResult["shareProjection"]> {
  if (!shareViewIsPresent(workspace.shareView)) return undefined;
  const projection = await shareViewFiles.projectionStatus({
    kind: "standalone",
    workspaceId: workspace.workspaceId,
  });
  if (projection.state === "unavailable") return undefined;
  return projection.state === "current" ? { state: "current" } : projection;
}

async function syncStatusWithOwnedProjection(
  workspace: NonNullable<ReturnType<typeof findWorkspace>>,
  status: SyncStatusResult,
): Promise<SyncStatusResult> {
  const shareProjection = await ownedShareProjection(workspace);
  return shareProjection ? { ...status, shareProjection } : status;
}

// Main and the test runner share the OS monotonic clock, including across processes.
if (process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged) {
  app.prependOnceListener("will-quit", () => {
    if (process.env.DOHC_TEST_QUIT_TIMING === "1") {
      console.log(`DOHC_TEST_WILL_QUIT:${process.hrtime.bigint()}`);
    }
  });
}

// A packaged macOS dohc outside Applications asks once, as a sheet on the
// first window, whether to move there. A decline is remembered in this file.
const MOVE_DECLINED_FILE = "move-to-applications-declined";

function runningBundlePath(): string {
  return resolve(process.execPath, "..", "..", "..");
}

// The version of the dohc of this bundle's name in Applications: null when
// there is none, and "" when it cannot be read.
function installedDohcVersion(): Promise<string | null> {
  return installedAppVersion(join("/Applications", basename(runningBundlePath())), {
    lstat,
    readVersion: (installed) =>
      new Promise((done, fail) => {
        execFile(
          "/usr/bin/plutil",
          [
            "-extract",
            "CFBundleShortVersionString",
            "raw",
            "-o",
            "-",
            join(installed, "Contents", "Info.plist"),
          ],
          { encoding: "utf8", timeout: 2_000 },
          (error, stdout) => (error ? fail(error) : done(stdout)),
        );
      }),
  });
}

// Every move, the first and each Try again, reads the dohc in Applications
// right before it. Electron then quits dohc and opens the moved copy.
function moveDohcToApplications(): Promise<void> {
  return guardedMoveToApplications({
    runningVersion: app.getVersion(),
    installedVersion: installedDohcVersion,
    move: () => {
      try {
        app.moveToApplicationsFolder();
      } catch (error) {
        console.error("[desktop] move to Applications:", error);
        const said = error instanceof Error ? error.message.trim() : "";
        const sentence = said === "" || /[.!?]$/u.test(said) ? said : `${said}.`;
        throw new Error(
          [sentence, "Drag dohc into Applications in Finder to move it yourself."]
            .filter(Boolean)
            .join(" "),
          { cause: error },
        );
      }
    },
  });
}

function offerMoveToApplicationsOn(window: BrowserWindow | undefined): void {
  if (process.platform !== "darwin" || !app.isPackaged || !window) return;
  const declinedFile = () => join(stateDir(), MOVE_DECLINED_FILE);
  const offer = () =>
    void offerMoveToApplications({
      bundlePath: runningBundlePath(),
      runningVersion: app.getVersion(),
      isInApplicationsFolder: () => app.isInApplicationsFolder(),
      // Any entry there means declined; it is never followed.
      declined: () => lstatSync(declinedFile(), { throwIfNoEntry: false }) !== undefined,
      recordDecline: () => {
        try {
          writeFileSync(declinedFile(), "", { flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            console.warn("[desktop] could not remember the declined move to Applications:", error);
          }
        }
      },
      installedVersion: installedDohcVersion,
      showMessageBox: (options) => showMessageBox(options, window),
      move: moveDohcToApplications,
      // A toast and a Notices row in the window, with Try again.
      reportMoveFailure: (error) => {
        const target = window.isDestroyed() ? liveWorkspaceWindow() : window;
        if (target) openPathFailures.reportMove(error, target.webContents);
      },
    }).catch((error: unknown) => console.error("[desktop] move to Applications:", error));
  if (window.isVisible()) offer();
  else window.once("show", offer);
}

// Files from other people open as marked copies in this run's folder.
const markedCopies = systemMarkedCopies(stateDir());

watchGpuReport();
const appLifecycle = createAppLifecycle<BrowserWindow, WorkspaceSummary, DesktopUserSettingsResult>(
  {
    app,
    runtime: process,
    handoff: {
      slot: shareHandoffIntentSlot,
      pendingCodeChanged: () => shareHandoffRedemption.pendingCodeChanged(),
    },
    workLinks: {
      open: (link) =>
        workLinkActivations.open(link).catch((error: unknown) => {
          console.error("[desktop] could not open a work link:", error);
        }),
    },
    connectServer,
    windows: {
      create: () => {
        const window = trackWorkspaceWindow(
          createMainWindow({
            beforeRendererReload: prepareAfterRendererCrash,
            currentRendererDocumentId: (sender) =>
              rendererWorkspaceSessions.currentDocumentId(sender),
            prepareForRendererReload,
            afterRendererCrashLoop,
            preloadArguments,
          }),
        );
        if (listWorkspaces().length > 0)
          workspaceOpenTriggers.markStartupRestore(window.webContents);
        return window;
      },
      whenLoaded: (window) =>
        new Promise<boolean>((resolve) => {
          const contents = window.webContents;
          const settle = (loaded: boolean) => {
            contents.off("did-finish-load", onLoad);
            contents.off("did-fail-load", onFail);
            resolve(loaded);
          };
          const onLoad = () => settle(true);
          const onFail = (
            _event: unknown,
            errorCode: number,
            _description: string,
            _url: string,
            isMainFrame: boolean,
          ) => {
            // ERR_ABORTED (-3) is a load that another navigation replaced; that
            // one still finishes or fails on its own.
            if (isMainFrame && errorCode !== -3) settle(false);
          };
          contents.on("did-finish-load", onLoad);
          contents.on("did-fail-load", onFail);
        }),
      openFailureTarget: (window) =>
        captureOpenPathFailureTarget(window, {
          isLive: () => desktopWindows.showsNotices(window),
          currentSession: () => rendererWorkspaceSessions.current(window.webContents),
          admittedCount: () => rendererWorkspaceSessions.admittedCount(window.webContents),
        }),
      current: () => targetWindow(undefined),
      hasWorkspace: () => liveWorkspaceWindow() !== undefined,
      hasAny: () => BrowserWindow.getAllWindows().length !== 0,
      showOrCreate: showOrCreateMainWindow,
      activate: (window, workspace) => {
        void sendWorkspaceActivated(window, workspace, (target) =>
          noteWorkspaceActivationTrigger(target, workspace.workspaceId, "deep_link"),
        ).catch((error: unknown) => desktopWindows.reportActivationFailure(workspace, error));
      },
    },
    workspaces: {
      openPath: openWorkspacePath,
      recordOpenFailure: recordOpenPathFailure,
      reportOpenFailure: (path, error, window) =>
        openPathFailures.report(path, error, window.webContents),
      refreshNativeSurfaces: refreshNativeWorkspaceSurfaces,
    },
    bootstrap: {
      markReady: () => {
        launchMarks.appReady();
        desktopMarks.markOnce("app-ready");
        void removeEarlierMarkedCopies(markedCopies);
        // Start retention even when Off. Never wait for measurement on startup.
        usageLoad = setImmediate(() => {
          usageLoad = undefined;
          try {
            usageStore = createUsageStore({
              stateDir,
              appVersion: app.getVersion(),
              coverage: DESKTOP_USAGE_COVERAGE,
              onStop: usageRecordStopped,
            });
          } catch {
            usageStore = undefined;
            return;
          }
          void usageStore.load().catch(() => {});
        });
      },
      startEngine: () => desktopEngine.start(),
      loadSettings: () => readCachedUserSettingsFile(stateDir()),
      applySettings: ({ settings }) => {
        cachedPreferredName = settings.profile.preferredName;
        cachedAgents = listAgents(settings);
        recordLaunchAnalytics();
        desktopWindows.seedZoomLevel(settings.appearance.zoomLevel);
        applyThemeMode(settings.appearance.themeMode);
        session.defaultSession.setSpellCheckerEnabled(settings.editor.spellcheck);
      },
      registerHandlers: () => {
        nativeTheme.on("updated", () => {
          refreshTrayIcon();
          // The Mac Dock remains visible after the last renderer closes.
          if (process.platform === "darwin")
            rememberChromeTheme(nativeTheme.shouldUseDarkColors ? "dark" : "light");
        });
        // A backoff or a dead connection can outlast a sleep. On wake, every
        // sync checks its server now.
        powerMonitor.on("resume", () => activity.reconnectCloudSyncs("all"));
        powerMonitor.on("resume", finalizeOpenWorkSummaries);
        powerMonitor.on("unlock-screen", finalizeOpenWorkSummaries);
        void endedCopies
          .restoreInterrupted()
          .catch((error: unknown) =>
            console.warn("[desktop] Could not check interrupted moves of ended copies:", error),
          );
        for (const workspace of listWorkspaces()) {
          if (workspace.remote === undefined && workspace.shareView === undefined) continue;
          if (overlapsStateFolder(workspace.rootPath, stateDir())) continue;
          void recordSyncedIfNeeded(workspace).catch((error: unknown) =>
            console.warn(
              `[desktop] Could not record that workspace "${workspace.workspaceId}" synced:`,
              error,
            ),
          );
        }
        void watchRecordedSchedules().catch((error: unknown) =>
          console.warn("[desktop] Schedules: read the recorded schedules:", error),
        );
        resumeRunNow();
        void automationWakeConsumer.resume();
        // Reads the account without waiting for a window, so wakes start at login on an idle computer.
        chatWakes.start();
        void credentialSessionCache
          .warm(() => cloudLogin().credentials())
          .then(async (unreadable) => {
            await settleStartupAccountCaches({
              cleanupSiblingCaches: async () => {
                if (!cachedCredentials) await namedDatasetPages.credentialsChanged(null);
              },
              reconcileDirectCache: async () => {
                if (!unreadable && !ownerDatasetCopies.sessionChanging()) {
                  await settleDirectCache(cachedCredentials);
                }
              },
            });
          })
          .catch((error: unknown) => console.error("[desktop] chat wake sign-in:", error));
        app.on("browser-window-focus", () => {
          telemetry.markActive();
          resumeRunNow();
          void automationWakeConsumer.resume();
          chatWakes.resume();
        });
        powerMonitor.on("resume", () => {
          void automationWakeConsumer.resume();
          chatWakes.resume();
        });
        powerMonitor.on("suspend", () => automationScheduler.suspended());
        powerMonitor.on("resume", () => automationScheduler.resumed());
        powerMonitor.on("unlock-screen", () => automationScheduler.wake());
        if (process.platform === "win32") {
          app.on("browser-window-created", (_event, window) => {
            window.hookWindowMessage(WM_TIMECHANGE, () => automationScheduler.wake());
          });
        }
        agentDoors.resolve(registerIpcHandlers());
        // Serve workspace file bytes for dohc-file://<workspaceId>/<relpath>.
        // Registered before the window so its first image can already load.
        const workspaceFiles = createWorkspaceFileProtocol({
          findWorkspace,
          readOwnedWorkspaceAsset,
          isTrustedFrame,
        });
        protocol.handle(DOHC_FILE_SCHEME, workspaceFiles.handle);
        session.defaultSession.webRequest.onBeforeSendHeaders(
          { urls: [`${DOHC_FILE_SCHEME}://*/*`] },
          workspaceFiles.admit,
        );
        denyVisualPermissions(session.defaultSession, visualPreviewHost);
      },
      markFirstWindow: () => {
        launchMarks.firstWindow();
        desktopMarks.markOnce("first-window");
        offerMoveToApplicationsOn(liveWorkspaceWindow());
      },
      reportFailure: (error) => {
        console.error("[desktop] Desktop startup failed:", error);
        const box = startupFailureBox(error);
        dialog.showErrorBox(box.title, box.content);
      },
    },
    services: {
      startCli: async () =>
        createDesktopCliServer(cliOptions(await agentDoors.promise)).startDesktopCliServer(),
      reportCliFailure: (error) => console.error("[desktop] CLI server failed to start:", error),
      dispatch: {
        start: () =>
          void loginShellPathRead.then(() => {
            if (!appLifecycle.isQuitting()) chatDispatchService.start();
          }),
        stop: async () => {
          await Promise.all([privateAsks.cancelAll(true), chatDispatchService.stop()]);
        },
      },
      refreshTray: refreshDispatchTray,
      releaseIdleWorkspaces,
      noticeRunningInBackground,
      reportTrayFailure: (error) => console.error("[desktop] dispatch tray:", error),
      warmCredentials: warmCredentialCache,
      reconcileCloud: () => {
        activity.reconcileCloud();
      },
      startUpdates: () => {
        void startUpdates();
      },
      updateAfterStartupFailure: () => updateAfterFailure("startup"),
      updateAfterWindowLoadFailure: () => updateAfterFailure("window-load"),
    },
    launch: {
      finished: finishLaunch,
      settled: () => {
        desktopEngine.launchSettled();
        void linuxStableCliBinDir();
      },
    },
    beforeQuit: beforeQuitWithTypingRecovery,
    beforeQuitWithoutWindows: beforeQuitWithTypingRecovery,
    shutdown: {
      budgetMs: WILL_QUIT_BUDGET_MS,
      deadlineExitCode: resolveShutdownDeadlineExitCode({
        desktopTest: process.env.DOHC_DESKTOP_TEST,
        isPackaged: app.isPackaged,
      }),
      beginEngineShutdown: () => {
        automationScheduler.dispose();
        for (const workspaceId of workspaceAuthorities.workspaceIds()) {
          activity.engineCaptureFor(workspaceId)?.beginShutdown();
        }
        desktopEngine.sessions?.beginShutdown();
        desktopChatBookmarks.stop();
      },
      stopNoticeRefusals: () => noticeStore().stopWorkspaceRefusals(),
      stopAutomationWakes: async () => {
        cachedAgentThreads?.stop();
        cachedThreadWaits?.stop();
        await Promise.all([
          automationWakeConsumer.stop(),
          chatWakes.stop(),
          cloudSessionEnd.stop(),
          privateCopyReviews.close(),
        ]);
      },
      stopSearch: () => workspaceSearchOwner.dispose(),
      stopVisualPreviews: () => visualPreviewHost.stop(),
      removeMarkedCopies: () => removeMarkedCopies(markedCopies),
      settleYDocs: async () => {
        await settleYDocsAfterFileObservation(
          [
            flushTypingCheckpoints(),
            ...workspaceAuthorities
              .workspaceIds()
              .map((workspaceId) =>
                workspaceAuthorities.withAuthority(workspaceId, (lease) =>
                  workspaceActivity.drainObservations(lease.state.activity),
                ),
              ),
          ],
          closeAllEngineYDocSessions,
        );
      },
      stopAgentIntegration: () => agentIntegration.stopAll(),
      flushReports: async () => {
        autoUpdateController?.noteQuitInstallStarted();
        await telemetry.flush();
      },
      closeWorkspaces: async () => {
        await workspaceAuthorities.close();
        await Promise.allSettled(
          [...activeDatasetHosts].map(async (pending) => (await pending).close()),
        );
        activeDatasetHosts.clear();
        await ownerDatasetCopies.closeAll();
        await namedDatasetPages.close();
      },
      disposeDatabase: async () => {
        if (usageLoad) clearImmediate(usageLoad);
        await usageStore?.close().catch(() => {});
        await workspaceFilesWorker.dispose();
        await workspaceDatabaseWorker.dispose();
      },
      closeRelay: closeAllRelayTransportWorkspaces,
      stopEngine: async () => {
        await desktopEngine.daemon?.stop();
      },
      // The process exits right after this line, so it is written synchronously.
      reportQuit: (line) => {
        try {
          writeSync(1, `${line}\n`);
        } catch {
          /* No stdout to report to. */
        }
      },
    },
  },
);

const workspaceRootApproval = createWorkspaceRootApproval(effectiveHome);

// A file opened from outside dohc goes to its window once the renderer there
// shows the file's workspace.
const workspaceFileOpens = createWorkspaceFileOpens<WebContents, WorkspaceSummary>({
  shownWorkspaceId: (contents) => rendererWorkspaceSessions.current(contents)?.workspaceId,
  send: (contents, workspace, file) => {
    if (!contents.isDestroyed()) contents.send(CHANNELS.workspaceActivated, { ...workspace, file });
  },
});

// A work link's message goes to its window the same way, once the renderer
// there shows the message's workspace.
const workLinkOpens = createWorkspaceFileOpens<
  WebContents,
  WorkspaceSummary,
  WorkspaceActivatedMessage
>({
  shownWorkspaceId: (contents) => rendererWorkspaceSessions.current(contents)?.workspaceId,
  send: (contents, workspace, message) => {
    if (!contents.isDestroyed())
      contents.send(CHANNELS.workspaceActivated, { ...workspace, message });
  },
});

const workLinks = createWorkLinks<RegistryEntry>({
  workspaces: listWorkspaces,
  summaryOf: workspaceSummaryFor,
  resolveReference: (entry, reference) =>
    withEngineAdapter(entry, (adapter) =>
      adapter.resolveWorkReference({ workspaceId: entry.workspaceId, reference }),
    ),
});

// A work link the OS handed dohc opens its message in the workspace on this
// computer that holds it, the shown window's workspace first. dohc still
// opens for a link none holds, and shows nothing about it.
const workLinkActivations = createWorkLinkActivations<{
  window: BrowserWindow;
  workspace: WorkspaceSummary;
}>({
  resolve: (link) => {
    const shown = liveWorkspaceWindow();
    return workLinks.resolve(
      link,
      shown ? rendererWorkspaceSessions.current(shown.webContents)?.workspaceId : undefined,
    );
  },
  activate: async (place) => {
    const entry = findWorkspace(place.workspaceId);
    if (!entry) return null;
    const workspace = workspaceSummaryFor(entry);
    const window = await sendWorkspaceActivated(liveWorkspaceWindow(), workspace, (target) =>
      noteWorkspaceActivationTrigger(target, workspace.workspaceId, "deep_link"),
    );
    return { window, workspace };
  },
  deliver: ({ window, workspace }, place) => {
    workLinkOpens.request(window.webContents, workspace, {
      channelId: place.channelId,
      threadId: place.threadId,
      messageId: place.messageId,
    });
    refreshNativeWorkspaceSurfaces();
  },
  showDohc: async () => {
    await showOrCreateMainWindow();
  },
});

const oldWindows = createOldWindows<WebContents, BrowserWindow>({
  windows: () => desktopWindows.workspaceWindows.allLive(),
  sessionOf: (contents) => rendererWorkspaceSessions.current(contents),
  authorities: workspaceAuthorities,
  isQuitting: () => appLifecycle.isQuitting(),
  focus: focusShareHandoffWindow,
});

// Opens a file or folder the OS or a launch handed dohc: its workspace, and
// the file in a tab. A folder that is not yet a registered workspace becomes
// one only when the person agrees.
const openPathOpener = createOpenPathOpener<WorkspaceSummary, BrowserWindow>({
  workspaces: workspaceSummaries,
  home: effectiveHome,
  platform: process.platform,
  fs: {
    realPath: (path) => {
      try {
        return realpathSync.native(path);
      } catch {
        return null;
      }
    },
    kindOf: (path) => {
      const stats = statSync(path, { throwIfNoEntry: false });
      return stats?.isFile() ? "file" : stats?.isDirectory() ? "folder" : null;
    },
    hasManifest: (folder) => existsSync(join(folder, ".dohc", "manifest.json")),
    folderIdentity: (path) => folderIdentitySync(path),
    folderNames: (path) => folderNamesSync(path),
  },
  confirm: async (folder, window) => {
    await privateCopies.refuseOpening(folder.rootPath);
    const parent = window ?? liveWorkspaceWindow();
    const cloudSync = await detectCloudSyncFolder(folder.rootPath).catch(() => null);
    const confirmed = await confirmOpenPathWorkspace(
      {
        showMessageBox: (options) => showMessageBox(options, parent),
      },
      folder,
      cloudSync,
    );
    if (confirmed && cloudSync) await cloudSyncConfirmations.confirm(folder.rootPath);
    return confirmed;
  },
  register: async (rootPath) => {
    const created = await createWorkspaceFolder({
      rootPath,
      homeDir: effectiveHome(),
      stateDir: stateDir(),
      kind: "personal",
      computer: thisComputer(),
    });
    WorkspaceSummary.parse(created);
    // As Open folder does: a share forgotten in this folder opens as that share.
    return workspaceSummaryFor(
      await forgottenShareViews.reopen(created, registerPhysicalWorkspace),
    );
  },
  activate: async (workspace, file, window) => {
    const shown = await sendWorkspaceActivated(window, workspace, (target) =>
      noteWorkspaceActivationTrigger(target, workspace.workspaceId, "deep_link"),
    );
    if (file !== null) workspaceFileOpens.request(shown.webContents, workspace, file);
    refreshNativeWorkspaceSurfaces();
  },
});

// Null means nothing opened.
function openWorkspacePath(path: string, window?: BrowserWindow): Promise<WorkspaceSummary | null> {
  return openPathOpener(path, window);
}

function recordOpenPathFailure(path: string, error: unknown): void {
  console.error(`[desktop] could not open launch path ${path}:`, error);
}

// The window's renderer turns each failure into a toast and a Notices row.
const openPathFailures = createOpenPathFailures<WebContents>({
  workspaceIdOf: (contents) => rendererWorkspaceSessions.current(contents)?.workspaceId ?? null,
  notify: (contents) => contents.send(CHANNELS.workspacePathOpenFailed),
  moveAgain: moveDohcToApplications,
  reopen: async (path, contents) => {
    if (await openWorkspacePath(path, BrowserWindow.fromWebContents(contents) ?? undefined)) return;
    // The person chose Cancel, or nothing opens there now. Stat's own error
    // says why, such as ENOENT.
    const stats = statSync(path);
    if (!stats.isFile() && !stats.isDirectory())
      throw new Error("dohc can open only a file or a folder.");
  },
  record: recordOpenPathFailure,
});

// The navigation policy is constant for the process lifetime (env var and
// packaged bundle dir cannot change), so compute it once.
let cachedPolicy: ReturnType<typeof navigationPolicy> | null = null;
function policy() {
  if (!cachedPolicy) cachedPolicy = navigationPolicy();
  return cachedPolicy;
}

// IPC is an untrusted boundary: handlers only answer frames the navigation
// policy itself would allow (exact dev origin or the packaged bundle).
function isTrustedFrame(frameUrl: string): boolean {
  return decideNavigation(frameUrl, policy()).action === "allow";
}

const handledChannels = new Set<string>();

// Every invoke handler registers here. Electron sends a rejected handler's
// error to the renderer as one string, so this keeps its code in that string.
// A handler that answers finished its action, which a usage report may count.
// Registration ends in registerIpcHandlers, which checks handledChannels.
function handleIpc(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  handledChannels.add(channel);
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      const result: unknown = await listener(event, ...args);
      const counted = usageEventFor(channel, result, args[0], {
        workspaceKind: (workspaceId) => workspaceKindOf(findWorkspace(workspaceId)),
        workspaceOpenTrigger: (workspaceId) =>
          workspaceOpenTriggers.consume(event.sender, workspaceId),
      });
      if (counted) {
        if (counted.name === "workspace_added" && counted.method !== "mount_share") {
          workspaceOpenTriggers.clearStartupRestore(event.sender);
        }
        telemetry.track(counted);
        if (!(counted.name === "workspace_opened" && counted.trigger === "auto_restore")) {
          telemetry.markActive();
        }
      }
      return result;
    } catch (error) {
      await checkFolderAfterFailure(event.sender);
      throw ipcWireError(
        withPrivacyDenial(error),
        stoppedWorkspaceCall(channel, args[0], () => workspaceStoppedIn(event.sender)),
      );
    }
  });
}

// The workspace a window shows its stop for in place of its workbench:
// Forget left the window showing it, or its status stops it.
function workspaceStoppedIn(sender: WebContents): string | null {
  const old = oldWindows.read(sender);
  if (old) return old.workspaceId;
  const session = rendererWorkspaceSessions.current(sender);
  if (!session) return null;
  return statusStopsWorkspace(activity.getStatus(session.workspaceId)) ? session.workspaceId : null;
}

// A failed call may be the first sign of a folder dohc can't open. Checking
// first lets the window drop the failed read instead of filing it.
async function checkFolderAfterFailure(sender: WebContents): Promise<void> {
  const session = rendererWorkspaceSessions.current(sender);
  if (!session) return;
  await Promise.resolve()
    .then(() => activity.checkFolderNow(session.workspaceId))
    .catch(() => undefined);
}

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const frameUrl = event.senderFrame?.url ?? "";
  if (!isTrustedFrame(frameUrl)) {
    throw new Error(`Untrusted IPC sender: ${frameUrl}`);
  }
}

const operationBoundary: OperationBoundary<IpcMainInvokeEvent, DesktopRendererWorkspaceOperation> =
  {
    handle: handleIpc,
    assertTrustedSender,
    withActiveWorkspace: (event, workspaceId, inactiveMessage, work) =>
      withRendererWorkspaceOperation(event.sender, workspaceId, inactiveMessage, work),
  };

const senderWorkspaceAuthority = {
  requireTrustedSender(event: IpcMainInvokeEvent): WebContents {
    assertTrustedSender(event);
    return event.sender;
  },

  withActiveWorkspace<Result>(
    sender: WebContents,
    workspaceId: string,
    subject: string,
    work: (workspace: CreatedWorkspace) => Promise<Result>,
  ): Promise<Result> {
    return withRendererWorkspaceOperation(
      sender,
      workspaceId,
      `The ${subject} does not target the active workspace. Open the workspace and try again.`,
      (operation) => work(operation.workspace),
    );
  },
};

// Injectable clock/id seams (oracle/tests) for renderer-initiated database
// edits, whose nowMs becomes appliedAt (and createId the operationId) in the
// persisted JSONL operation log. Omitted ⇒ the real wall clock / randomUUID,
// identical to today's behavior.
// Exit rounds: every WORKSPACE window answers before a quit or an update
// install, never the manager or the PDF export's hidden preload-less window,
// which would answer nothing while the user sees the unresponsive dialog
// over drafts that were fully available. The state machine lives in
// quitGuard.ts so the busy-renderer promise is a tested fact: a silent ACK
// window opens a MAIN-side dialog that names the loss — it never proceeds by
// itself.
const exitRounds = createExitRounds<BrowserWindow>({
  participants: () => workspaceWindows.answering(),
  participantId: (window) => window.webContents.id,
  send: (window, message) => sendIfOpen(window, CHANNELS.exitRound, message),
  confirmProceed: async (kind: ExitKind) => {
    const verb = kind === "quit" ? "Quitting" : "Installing";
    const { response } = await showMessageBox({
      type: "warning",
      message: "dohc is not responding",
      detail: `${verb} now can lose unsaved text. Wait, or ${kind === "quit" ? "quit" : "install"} anyway.`,
      buttons: [kind === "quit" ? "Quit anyway" : "Install anyway", "Wait"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return response === 0;
  },
});

// Version rounds: before the CLI or MCP changes a workspace's versions, the
// workspace windows showing it save their open edits (versionRounds.ts).
const versionRounds = createVersionRounds<BrowserWindow>({
  windowsShowing: (workspaceId) =>
    desktopWindows.workspaceWindows
      .answering()
      .filter(
        (window) =>
          rendererWorkspaceSessions.current(window.webContents)?.workspaceId === workspaceId,
      ),
  windowId: (window) => window.webContents.id,
  isGone: (window) =>
    window.isDestroyed() || window.webContents.isDestroyed() || window.webContents.isCrashed(),
  send: (window, message) => sendIfOpen(window, CHANNELS.versionRound, message),
});

const quitGuard = createQuitGuard({
  ask: () => {
    const round = exitRounds.begin("quit");
    if (!round.created) return;
    void round.outcome.then((outcome) => {
      if (outcome === "proceed") quitGuard.resume();
      else if (outcome === "forced") quitGuard.force();
    });
  },
  quit: () => app.quit(),
  // The user chose "quit anyway" over a renderer that never answered. Destroy
  // the windows that dialog named first: a destroyed window runs no
  // beforeunload, so a renderer that wakes cannot veto the decision and open
  // a second warning. A window the dialog did not cover answered clear for
  // itself and unloads through its own guard, which can still stop the quit
  // over a draft it captured since. App.quit() then follows, so the
  // will-quit teardown — engine sessions, stores, WAL locks — runs exactly
  // as for any other quit.
  forceQuit: () => {
    for (const window of exitRounds.takeForcedParticipants()) {
      if (!window.isDestroyed()) window.destroy();
    }
    app.quit();
  },
});

const installUpdate = createUpdateInstall<BrowserWindow>({
  currentUpdateState,
  exitRounds,
  quitGuard,
  get autoUpdateController() {
    return autoUpdateController;
  },
});

const updateActions = createUpdateActions({
  currentUpdateState,
  installUpdate,
  get autoUpdateController() {
    return autoUpdateController;
  },
});

// A failing build checks the feed before it gives up, so a person on a bad
// release can still reach the release that fixes it.
const updateAfterFailure = createUpdateAfterFailure({
  controller: startUpdates,
  confirmDownload: (failure, version) =>
    confirmDownloadDialog({ showMessageBox }, failure, version),
  showDownloading: (failure, version, signal) =>
    showDownloadingDialog({ showMessageBox }, failure, version, signal),
  confirmRestart: (failure, version) => confirmRestartDialog({ showMessageBox }, failure, version),
  install: installUpdate,
});

function afterRendererCrashLoop(): void {
  void updateAfterFailure("window-crash");
}

// macOS draws dohc's menus, dialogs, and window background in the theme the
// user chose; "system" follows the OS.
function applyThemeMode(themeMode: ThemeMode): void {
  if (process.platform === "darwin") nativeTheme.themeSource = themeMode;
}

// The owner of the user settings file: every save, zoom step, reset, and
// edit made in the file goes through it and takes effect there.
const settingsIpc = createSettingsIpc<
  WebContents,
  IpcMainInvokeEvent,
  DesktopRendererWorkspaceOperation
>({
  stateDir,
  setCachedNames: (preferredName, agents) => {
    cachedPreferredName = preferredName;
    cachedAgents = agents;
  },
  applyZoomLevelToWindows,
  applyThemeMode,
  refreshDispatchTray,
  openDispatchWorkspaces,
  setSpellCheckerEnabled: (enabled) => session.defaultSession.setSpellCheckerEnabled(enabled),
  chatDispatchService,
  withRendererWorkspaceOperation,
  notifyRenderer,
  broadcastAgentColor,
  broadcastUserSettings: (settings) => {
    // Reports follow the switches before any window learns of them.
    telemetry.setPrivacy(privacyInEffect(settings));
    broadcastUserSettings(settings);
    void automationWakeConsumer.resume();
    chatWakes.resume();
    // The save comes first, so the pass that follows reads the saved agents.
    agentThreads().settingsChanged();
    // A removed agent's configs stop working, even if a new agent reuses its id.
    void agentSecrets
      .keepOnly(new Set(listAgents(settings.settings).map((agent) => agent.id)))
      .catch((error: unknown) => console.warn("dohc could not remove an agent's secrets", error));
    phoneAppSender?.settingChanged(settings.settings.apps.sendToPhones);
  },
  publishRunners: () => {
    void chatWakes.runnersChanged();
  },
  openPath: (path) => shell.openPath(path),
  knownWorkspaceIds: () => workspaceSummaries().map((workspace) => workspace.workspaceId),
});

async function currentDiagnostics(): Promise<string> {
  return diagnosticsText({
    facts: crashFacts(),
    available: telemetry.available,
    privacy: privacyInEffect(await readCachedUserSettingsFile(stateDir())),
    crashReport: crashReports.read().report?.text ?? null,
  });
}

function pauseStatus(pause: WorkspaceSyncPause) {
  return workspaceSyncPauseStatus(pause, localInstallationId());
}

const syncPauseReopen: SyncPauseReopen = {
  closeActivity: (workspaceId) =>
    activity.close(workspaceId, { notify: false, preserveAgentRun: true }),
  closeRelay: (workspace) => closeRelayTransportWorkspace(workspace),
  openActivity: (workspace) => activity.open(workspace),
  collectionsWaiting: (workspace) => activity.readCollectionsWaiting(workspace),
  notify: (workspaceId) => notifyRenderer({ workspaceId, chatChanged: true }),
};

const stopWorkspaceSync = createWorkspaceSyncStop({
  ...syncPauseReopen,
  person: async () => ({ kind: "person", personId: localInstallationId() }),
  pauseStatus,
  withOwnerHostPaused: (work) => desktopEngine.withOwnerHostPaused(work),
  prepare: (workspace) => activity.prepareSyncPause(workspace),
  resume: (workspace) => activity.enableCloud(workspace),
  pauseRemote: (workspaceId, pause) => {
    pauseWorkspaceRemote(workspaceId, pause);
    // A paused workspace takes no wakes here, so this computer's agents are withdrawn there.
    void chatWakes.runnersChanged();
  },
  status: (workspaceId) => activity.getStatus(workspaceId),
  cleanupFailed: (workspaceId, error) =>
    console.error("[desktop] sync pause cleanup:", workspaceId, error),
  reopenFailed: (workspace) => activity.recordSyncPauseReopenFailed(workspace.workspaceId),
});

async function requireEngineCapture(workspaceOrId: string | RegistryEntry, feature: EngineFeature) {
  const workspace =
    typeof workspaceOrId === "string" ? requireWorkspace(workspaceOrId) : workspaceOrId;
  // Idempotent: guarantees the watcher + capture are live before any
  // engine operation touches the chain.
  await openWorkspaceActivity(workspace);
  const capture = activity.engineCaptureFor(workspace.workspaceId);
  if (!capture) {
    throw new Error(captureRefusal(feature));
  }
  return { workspace, capture };
}

const chatScope = createChatScopeCapability({
  workspaceAuthorities,
  canonicalWorkspaceFor,
  requireEngineCapture,
  linkedChatStoreFor,
  openWorkspaceActivity,
  receivedShareEngine,
  resolveEngineFiles,
  readOwnedWorkspaceText,
});

const readRoomMessage = createLinkedRoomReader({
  resolve: (id, signal) => linkedRoomFor(id, { signal }),
  async pull(id, room, signal) {
    const pulled = await withReceivedRelay(id, async (workspace, relay) => {
      signal?.throwIfAborted();
      const view = workspace.shareView;
      if (
        view?.shareId !== room.fileShareId ||
        view.ended ||
        view.recipientUserId !== room.recipientUserId
      )
        return false;
      await pullLinkedRoom(linkedRoomRelay(workspace, relay).client, room, signal, () =>
        linkedRoomChanged(id),
      );
      return true;
    });
    if (!pulled) throw Error("Could not verify this Room.");
  },
  store: async (id) => (await chatScope.requireChatScope(id)).store,
});

const privateAsks = createPrivateAsks<DesktopRendererWorkspaceOperation>({
  draftAccount: () => chatShareSessionKey(cachedCredentials) ?? localUserId(),
  runner: {
    stateDir,
    appRoot: desktopPackageRootInDev,
    isPackaged: () => app.isPackaged,
    resourcesPath: () => process.resourcesPath,
    agentOwner: () => windowsProbeOwner(resourcesBasePath()),
  },
  agents: async () => listAgents((await readCachedUserSettingsFile(stateDir())).settings),
  paused: () => chatDispatchService.isPaused(),
  version: (profile) => toolVersion(profile.tool, profile.executable, resourcesBasePath()),
  report: () => console.error("[desktop] Could not clean up the private request."),
  async select(source, operation, signal) {
    const { workspaceId, canvasFolder } = source;
    await warmCredentialCache();
    operation.assertCurrent();
    const generation = credentialCacheGeneration;
    const credentials = cachedCredentials;
    const { workspace } = operation;
    const remote = workspace.remote ?? workspace.pausedRemote;
    const changed = () => new Error("The account or canvas access changed. Reopen the canvas.");
    if (remote && (!credentials || !workspaceRemoteMatchesCredentials(remote, credentials)))
      throw changed();
    const scope = await chatScope.requireChatScope(workspaceId);
    const received =
      scope.kind === "share"
        ? (await receivedScopes(workspace)).find((s) => !s.pathPrefix)
        : undefined;
    // receivedCanvasForAgent verifies the complete selector and live grant before any quote.
    if (scope.kind === "share" && received?.selector.paths[0] !== canvasFolder) throw changed();
    const identity = () =>
      JSON.stringify([
        generation,
        localUserId(),
        operation.workspace.remote,
        operation.workspace.pausedRemote,
        operation.workspace.shareRoster?.version,
        operation.workspace.shareView?.receivedIdentity,
      ]);
    const initial = identity();
    return privateAskEvidence(source, signal, {
      scope,
      identity: initial,
      access: received?.selector.access ?? "edit",
      readRoomMessage,
      describe: async (id) => (await agentDoors.promise).describeDataset(workspaceId, id),
      history:
        scope.kind === "workspace"
          ? scope.capture
          : sharedViewHistory(
              receivedShareEngine.storeFor({
                engineWorkspaceId: workspaceId,
                rootPath: workspace.rootPath,
                attachmentId: workspace.attachmentId,
              }),
              workspaceId,
            ),
      assertCurrent() {
        operation.assertCurrent();
        received?.assertCurrent();
        if (generation !== credentialCacheGeneration || initial !== identity()) throw changed();
      },
      layout: (path) =>
        withEngineAdapter(workspace, async (adapter) => {
          if ((await adapter.getActiveVersion({ workspaceId }))?.id !== "main") throw changed();
          return (
            (await adapter.readTextFile({ workspaceId, versionId: "main", path }))?.text ?? null
          );
        }),
      async links(references, signal) {
        if (received) {
          const result = await receivedCanvasForAgent({ ...operation, signal }, references);
          if (
            result.canvas.folder !== canvasFolder ||
            result.grant.grantId !== received.pin.grantId ||
            result.grant.generation !== received.pin.generation ||
            result.grant.access !== received.selector.access
          )
            throw changed();
          return { links: result.links, lists: result.lists };
        }
        return describeWorkReferences(
          { workspaceId, references },
          { operation, agent: "placement" },
        );
      },
    });
  },
});

const workspaceChatFileMentions = createChatFileMentionsReader({
  requireChatScope: chatScope.requireChatScope,
  syncWorkspaceSharedChannels,
  readWorkspace: findWorkspace,
  principalGeneration: () => credentialCacheGeneration,
});

const workspaceChatLinks = createChatLinksReader({
  requireChatScope: chatScope.requireChatScope,
  syncWorkspaceSharedChannels,
  readWorkspace: findWorkspace,
  principalGeneration: () => credentialCacheGeneration,
  currentAttachment: (id) => workspaceAuthorities.currentBinding(id).attachmentId,
  resolveEngineFiles,
  presentationRequest: async (scope, check) => {
    await warmCredentialCache();
    check();
    const agentColors = await agentColorsForPresentation(stateDir());
    check();
    return createActorPresentationRequest({
      agentColors,
      store: scope.store,
      readWorkspace: () => findWorkspace(scope.workspace.workspaceId),
      assertCurrent: check,
      installationId: localInstallationId(),
      credentials: cachedCredentials,
    });
  },
});

function registerIpcHandlers(): AgentDoors {
  registerWorkspaceFolderNameIpc(operationBoundary, workspaceRootApproval.usableRoot);
  registerOperations(operationBoundary, privateAskOperations, privateAsks.handlers);
  registerSystemMotionIpc(operationBoundary, () => systemPreferences.getAnimationSettings());
  registerSystemPrivacySettingsIpc(operationBoundary, process.platform, (url) =>
    shell.openExternal(url),
  );
  registerEndedCopyIpc(operationBoundary, endedCopies, (path) =>
    shell.showItemInFolder(resolve(path)),
  );
  registerServerAccountIpc(
    operationBoundary,
    serverAccountDeletion,
    () => readCloudAccountUsage(relayAccountSession),
    createAccountDevices(async () => {
      const session = await relayAccountSession();
      return session && { ...session, sessionKey: chatShareSessionKey(session.credentials) };
    }),
    async () => {
      const session = await relayAccountSession();
      if (!session) return [];
      try {
        const workspaces = listWorkspaces();
        const sessionKey = chatShareSessionKey(session.credentials)!;
        return await listCloudSyncedHomes({
          relay: session.relay,
          localWorkspaceIds: new Set(workspaces.map((workspace) => workspace.workspaceId)),
          pendingRoots: new Map(
            workspaces
              .filter(
                (entry) =>
                  pendingJoinFor(entry, sessionKey) &&
                  (!entry.remote ||
                    workspaceRemoteMatchesCredentials(entry.remote, session.credentials)),
              )
              .map((entry) => [entry.workspaceId, entry.rootPath]),
          ),
        });
      } catch (error) {
        if (error instanceof RelayUnauthorizedError) await session.unauthorized();
        throw error;
      }
    },
  );
  shareDirectWriteDelivery.register(operationBoundary);
  const shareCopyHandler = createShareCopyHandler<
    WebContents,
    RegistryEntry,
    DesktopRendererWorkspaceOperation
  >({
    currentSession: (sender) => rendererWorkspaceSessions.current(sender) ?? null,
    withRendererWorkspaceOperation,
    remoteForWorkspace,
    currentCredentialGeneration: () => credentialCacheGeneration,
    relayJson: (credentials, path) => relayShareJsonWithCredentials(credentials, path),
  });
  registerOperations(operationBoundary, linksOperations, windowReads("links", declaredReads));
  registerOperations(
    operationBoundary,
    retrievalOperations,
    windowReads("retrieval", declaredReads),
  );
  registerOperations(operationBoundary, drawingOperations, windowReads("drawing", declaredReads));
  registerOperations(operationBoundary, captureOperations, windowReads("capture", declaredReads));
  registerOperations(
    operationBoundary,
    agentRunHistoryOperations,
    windowReads("agentRunHistory", declaredReads),
  );
  registerOperations(operationBoundary, agentRunUndoOperations, {
    undoAgentRun: (input, { event, operation }) =>
      agentRunUndo.undo(operation, input, { door: "window", sender: event.sender }),
  });
  registerOperations(operationBoundary, heldChangeOperations, {
    readHeldChange: async ({ path }, { operation }) => ({
      change: await workspaceHeldChanges.change(operation.workspace, path),
    }),
  });
  registerOperations(operationBoundary, actionRequestOperations, {
    listActionRequests: async ({ workspaceId }) => ({
      requests: actionApprovals.list(workspaceId),
    }),
    settleActionRequest: (input) => actionApprovals.settle(input),
  });
  registerOperations(operationBoundary, privateCopyReviewOperations, {
    listPrivateCopyReviews: async ({ workspaceId }) => privateCopyReviews.list(workspaceId),
    readPrivateCopyReview: ({ workspaceId, reviewId }) =>
      privateCopyReviews.read(workspaceId, reviewId),
    readPrivateCopyReviewFile: ({ workspaceId, reviewId, file }) =>
      privateCopyReviews.readFile(workspaceId, reviewId, file),
    showPrivateCopyFolder: async ({ workspaceId, reviewId }) =>
      shell.showItemInFolder(privateCopyReviews.folder(workspaceId, reviewId)),
    settlePrivateCopyReview: (input) => privateCopyReviews.settle(input),
  });
  registerOperations(operationBoundary, shareCopyOperations, {
    getShareCopyDetails: (input, { event }) => shareCopyHandler(event.sender, input),
  });
  registerOperations(operationBoundary, messageDeleteOperations, {
    deleteMessage: ({ threadId, messageId }, { operation }) =>
      deleteMessage(operation, { threadId, messageId }),
  });
  registerOperations(operationBoundary, accessOperations, {
    getObjectAccess: (input, { operation }) => accessOwner.object(operation!, input),
    listSharingAccess: (input, { operation }) => accessOwner.sharing(operation!, input),
    requestAccessRefresh: (input, { operation }) =>
      accessOwner.refresh(operation!, { wait: input.wait }),
  });
  const windowIpc = createWindowIpc<WebContents, IpcMainInvokeEvent, IpcMainEvent>({
    registerHandler: handleIpc,
    registerEvent: (channel, handler) => ipcMain.on(channel, handler),
    assertTrustedSender,
    prepareForRendererReload,
    shell,
    BrowserWindow,
    rememberChromeTheme,
    titleBarOverlayOptions,
    exitRounds,
    versionRounds,
    quitGuard,
    isTrustedFrame,
    launchMarks,
    desktopMarks,
    logLaunchMarksOnce,
    app,
  });
  windowIpc.registerReload();

  const { usableRoot } = workspaceRootApproval;
  const confirmNewWorkspaceFolder = async (
    rootPath: string,
    event?: IpcMainInvokeEvent,
  ): Promise<boolean> => {
    await privateCopies.refuseOpening(rootPath);
    if (
      await matchesRegisteredWorkspaceRoot(
        rootPath,
        workspaceSummaries().map((entry) => entry.rootPath),
      )
    ) {
      return true;
    }
    if (await cloudSyncConfirmations.isConfirmed(rootPath)) return true;
    const cloudSync = await detectCloudSyncFolder(rootPath).catch(() => null);
    if (!cloudSync) return true;
    const parent =
      (event ? BrowserWindow.fromWebContents(event.sender) : null) ?? liveWorkspaceWindow();
    const confirmed = await confirmCloudSyncFolder(
      { showMessageBox: (options) => showMessageBox(options, parent) },
      cloudSync,
    );
    if (confirmed) await cloudSyncConfirmations.confirm(rootPath);
    return confirmed;
  };
  const islandExampleRoot = app.isPackaged
    ? join(process.resourcesPath, "examples", ISLAND_APP_ROOT)
    : join(desktopPackageRootInDev(), "..", "..", "examples", ISLAND_APP_ROOT);
  const islandChecks = {
    appCompilerRefusal: thisComputerAppCompilerRefusal,
    activeVersion: async ({ workspace }: DesktopRendererWorkspaceOperation) =>
      (
        await withEngineAdapter(workspace, (adapter) =>
          adapter.getActiveVersion({ workspaceId: workspace.workspaceId }),
        )
      )?.id ?? "main",
  };
  const islandUpdate = createIslandUpdate<DesktopRendererWorkspaceOperation>({
    exampleRoot: islandExampleRoot,
    approvedCollection: async ({ workspace, signal }, datasetId) => {
      try {
        const approved = (await localDatasetHostFor(workspace, signal)).approvedArtifacts(
          datasetId,
        );
        return approved.active ? approved.revision : null;
      } catch (error) {
        if (error instanceof JournalError && error.message === "This Collection is not set up yet.")
          return null;
        throw error;
      }
    },
    crateOpen: async ({ workspace, signal }, datasetId) =>
      (
        await (
          await localDatasetHostFor(workspace, signal)
        ).querySql({
          datasetId,
          sql: 'SELECT 1 FROM "crates" WHERE "since" IS NOT NULL AND "lines" IS NULL LIMIT 1',
          signal,
        })
      ).rows.length > 0,
    refusal: (operation) => workshopIslandUpdateRefusal(islandChecks, operation),
    write: async ({ workspace }, files) => {
      const author = await localPerson();
      const result = await withPhysicalWorkspaceOperation(
        workspace.workspaceId,
        async (operation) => {
          const capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
          if (!capture || operation.workspace.rootPath !== workspace.rootPath)
            throw new Error("This workspace was closed. Open it again.");
          return writeWorkspaceFilesAs(
            operation,
            files.map((file) => ({
              path: `${ISLAND_APP_ROOT}/${file.path}`,
              contentBase64: Buffer.from(file.bytes).toString("base64"),
              ...(file.before
                ? { expectedSha256: createHash("sha256").update(file.before).digest("hex") }
                : { createOnly: true }),
            })),
            author,
            { capture },
          );
        },
      );
      if (!result.ok) throw new Error(result.reason);
    },
  });
  registerWorkspaceRegistryIpcHandlers<IpcMainInvokeEvent>({
    registerHandler: handleIpc,
    assertTrustedSender,
    app,
    dialog,
    confirmPickedFolder: async (picked, event) => {
      if (
        await matchesRegisteredWorkspaceRoot(
          picked,
          workspaceSummaries().map((entry) => entry.rootPath),
        )
      ) {
        return true;
      }
      const cloudSync = await detectCloudSyncFolder(picked).catch(() => null);
      if (!cloudSync) return true;
      const parent = BrowserWindow.fromWebContents(event.sender) ?? liveWorkspaceWindow();
      const confirmed = await confirmCloudSyncFolder(
        { showMessageBox: (options) => showMessageBox(options, parent) },
        cloudSync,
      );
      if (confirmed) await cloudSyncConfirmations.confirm(picked);
      return confirmed;
    },
    confirmNewWorkspaceFolder,
    roots: workspaceRootApproval,
    effectiveHome,
    stateDir,
    workspaceSummaries,
    prioritizePreferredWorkspace: (workspaces, event) =>
      prioritizePreferredWorkspace(workspaces, event.sender),
    thisComputer,
    createWorkspaceFolder: createWorkspaceFolderWithFreshness,
    forgetWorkspace: (workspaceId) =>
      endedCopies.removeFromList(workspaceId, () => forgetWorkspace(workspaceId)),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    forgetAccessSaved: async (workspaceId) => {
      const view = findWorkspace(workspaceId)?.shareView;
      if (!view?.accessSaved) return;
      const { accessSaved: _opened, ...rest } = view;
      await setWorkspaceShareView(workspaceId, rest);
      notifyRenderer({ workspaceId, summaryChanged: true });
    },
    openWorkspaceWindow: (workspace) =>
      desktopWindows.openWorkspaceInWindow(workspace, (window) =>
        windowShowsWorkspace(
          rendererWorkspaceSessions.current(window.webContents),
          workspace.workspaceId,
          workspaceAuthorities,
        ),
      ),
    openWorkspaceManager: () => desktopWindows.showOrCreateManagerWindow(),
    closeWindowOf: (event) => BrowserWindow.fromWebContents(event.sender)?.close(),
    registerPhysicalWorkspace,
    forgottenShareViews,
    refreshNativeWorkspaceSurfaces,
    desktopMarks,
  });
  registerWorkspaceCopyIpc(operationBoundary, {
    findWorkspace,
    readSyncHistory,
    hasAgentRun: (workspaceId) => activity.hasAgentRun(workspaceId) === true,
    activeVersion: async (workspace) =>
      (
        await withEngineAdapter(workspace, (adapter) =>
          adapter.getActiveVersion({ workspaceId: workspace.workspaceId }),
        )
      )?.id ?? null,
    holdNotes: (workspace) => activity.holdNotesForCopy(workspace),
    resolveReference: (workspace, reference) =>
      withEngineAdapter(workspace, (adapter) =>
        adapter.resolveWorkReference({ workspaceId: workspace.workspaceId, reference }),
      ),
    collections: (workspace, signal) => ({
      notMoved: async () => {
        if (!(await localDatasetStoreExists(workspace.rootPath))) return new Set();
        const local = await localDatasetHostFor(workspace, signal);
        return new Set(
          local.keptDatasetIds().filter((id) => local.transferStatus(id)?.state !== "imported"),
        );
      },
      kept: (datasetId) => keptServerCollection(workspace, datasetId, signal),
    }),
    openCollectionStore: (workspace) =>
      createLocalDatasetHost({
        workspaceId: workspace.workspaceId,
        workspaceRoot: workspace.rootPath,
        attachmentId: workspace.attachmentId,
        localPersonId: localUserId,
        holder: collectionsHolderCheck(workspace.workspaceId),
        ...localDatasetRuntimes(),
      }),
    workspaceRoots: () => listWorkspaces().map((entry) => entry.rootPath),
    defaultRoot: () => defaultWorkspaceRoot(effectiveHome()),
    roots: workspaceRootApproval,
    confirmNewWorkspaceFolder,
    createFolder: (rootPath) =>
      createWorkspaceFolderWithFreshness({
        rootPath,
        homeDir: effectiveHome(),
        stateDir: stateDir(),
        computer: thisComputer(),
        kind: "personal",
        newFolderOnly: true,
      }),
    folderIdentity: joinFolderIdentity,
    engineSessions: () => desktopEngine.sessions,
    reserve: (workspace) => {
      const reservation = workspaceAuthorities.reserveBinding(workspace);
      return {
        register: () => {
          registerReservedPhysicalWorkspace(reservation, workspace);
          refreshNativeWorkspaceSurfaces();
        },
        release: () => workspaceAuthorities.releaseReservation(reservation, () => undefined),
      };
    },
  });

  const withWorkspaceVersionLock = async <T>(
    workspace: Pick<CreatedWorkspace, "workspaceId" | "rootPath">,
    work: (changes?: number) => Promise<T>,
  ): Promise<T> => {
    const capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
    return capture ? await capture.withVersionLock(work) : await work();
  };
  const withActiveVersionLock = <T>(
    workspace: CreatedWorkspace,
    work: (activeVersionId: string | null) => Promise<T>,
  ): Promise<T> =>
    atOneVersion(
      () =>
        withWorkspaceVersionLock(workspace, async (changes) => {
          const active = await withEngineAdapter(workspace, (adapter) =>
            adapter.getActiveVersion({ workspaceId: workspace.workspaceId }),
          );
          return { versionId: active?.id ?? null, changes };
        }),
      work,
    );

  const captureNow = (workspace: RegistryEntry) =>
    withEngineAdapter(workspace, async (adapter) => {
      await adapter.reconcileCapture();
      return await adapter.flushCapture();
    });
  const largeFiles = createLargeFiles<RegistryEntry, WebContents>({
    read: (workspace, signal) =>
      withEngineAdapter(workspace, (adapter) => adapter.largeFiles(), signal),
    track: (workspace, input, signal) =>
      withEngineAdapter(workspace, async (adapter) => {
        signal?.throwIfAborted();
        return await adapter.trackLargeFile(input);
      }),
    ask: async (sender) => {
      const { response } = await showMessageBox(
        {
          type: "warning",
          message: "Add files over 10 MB to this workspace?",
          detail:
            "They stay on this computer and don’t sync yet. Once you add one, older versions of dohc can’t open this workspace. This can’t be undone.",
          buttons: ["Add", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        },
        BrowserWindow.fromWebContents(sender),
      );
      return response === 0;
    },
  });
  const workspaceFilesIpc = createWorkspaceFilesIpc<
    WebContents,
    IpcMainInvokeEvent,
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation
  >({
    app,
    dialog,
    shell,
    markedCopies,
    withRendererWorkspaceOperation,
    exactRendererWorkspaceReferences,
    workspaceFileListings,
    waitingList: async ({ workspace, signal }, visible) => {
      await warmCredentialCache();
      const remote = collectionsServer(workspace);
      const generation = credentialCacheGeneration;
      if (
        remote &&
        cachedCredentials &&
        !workspaceRemoteMatchesCredentials(remote, cachedCredentials)
      )
        return;
      const owner = offlineWritesOwner(workspace);
      if (!owner) return;
      const key = datasetCopyOwnerKey(owner);
      const origin = cachedCredentials?.relayUrl
        ? new URL(cachedCredentials.relayUrl).origin
        : await ownerDatasetCopies.signedOutOrigin(key);
      if (!origin) return;
      const paths = await withEngineAdapter(workspace, (adapter) =>
        uniqueDatasetPaths(adapter, workspace.workspaceId, signal),
      );
      if (!paths) return;
      const show = (path: string) => !isSharedWithMePath(path) && visible(path);
      const list = await ownerDatasetCopies.firstWaitingList(workspace, key, origin, paths, show);
      if (generation === credentialCacheGeneration) return list;
    },
    canUseCachedFileListing: (workspace) =>
      canUseCachedFileListing(workspace.workspaceId, workspace.attachmentId),
    lookupOwnedWorkspaceFilesFor,
    workspaceFileMutations,
    listOwnedWorkspaceFilesFor,
    readOwnedWorkspaceTextFor,
    readOwnedWorkspaceAssetFor,
    assertWritableWorkspace,
    shareViewFiles,
    listWorkspaces,
    ensureOwnedProjectionCurrent,
    renderHtmlToPdf,
    notifyRenderer,
    withVersionLock: withActiveVersionLock,
    largeFiles,
    importAsPerson: async (workspace, copy, landed) => {
      const person = await localPerson();
      const capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
      return capture ? await capture.addFilesAs(person, copy, landed) : await copy();
    },
  });
  registerOperations(operationBoundary, workspaceFileOperations, workspaceFilesIpc);
  registerOperations(operationBoundary, canvasFileMoveOperations, {
    checkCanvasFileMoves: (input, { operation }) =>
      canvasFileMoves.check(operation!.workspace, input),
    moveCanvasFile: (input, { event }) => canvasFileMoves.move(event, input),
    stopCanvasFileMove: async ({ moveId }) => canvasFileMoves.stop(moveId),
    answerEditorDrafts: async (input, { event }) => editorDraftAsks.answer(event.sender.id, input),
  });

  const historyScopeIds = new WeakMap<object, string>();
  const workspaceEngineIpc = createWorkspaceEngineIpc<
    WebContents,
    IpcMainInvokeEvent,
    RegistryEntry,
    DesktopWorkspaceAuthorityState,
    DesktopRendererWorkspaceOperation
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    receivedShareEngine,
    withEngineAdapter,
    requireEngineCapture,
    readWorkspaceEnginePolicy,
    readSyncHistory,
    agentName: (agentId) => cachedAgents.find(({ id }) => id === agentId)?.name,
    localPersonId: localUserId,
    localPersonName: localUserDisplayName,
    localPerson,
    stateDir,
    localInstallationId,
    warmCredentialCache,
    currentCredentials: () => cachedCredentials,
    unclaimedDatasetFolders: async ({ workspace, signal }) => {
      const folders = await withEngineAdapter(workspace, (adapter) =>
        unclaimedDatasetFolders(adapter, workspace.workspaceId, signal, {
          listed: () =>
            workspaceFileListings.hasFile(
              workspace.workspaceId,
              workspace.attachmentId,
              isDatasetDescriptor,
            ),
          kept: async () => {
            const authority = await collectionsAuthorityFor(workspace, signal);
            if (authority.kind === "local") return authority.local.keptDatasetIds();
            return serverDatasetIds(authority.server.data(signal, () => signal.throwIfAborted()));
          },
        }),
      );
      return folders ?? [];
    },
    historyCollections: async (operation) => {
      const { workspace } = operation;
      const authority = await collectionsAuthorityFor(workspace, operation.signal);
      operation.assertCurrent();
      const generation = credentialCacheGeneration;
      let remoteReady: ReturnType<typeof remoteForWorkspace> | undefined;
      let scope = historyScopeIds.get(operation.state);
      if (!scope) {
        scope = randomUUID();
        historyScopeIds.set(operation.state, scope);
      }
      const remote = (dataFor: (signal: AbortSignal, current: () => void) => OwnerDatasetData) =>
        createHistoryCollectionRemote({
          expected: operation,
          generation,
          currentGeneration: () => credentialCacheGeneration,
          withOperation: (work) => withPhysicalWorkspaceOperation(workspace.workspaceId, work),
          dataFor,
        });
      if (authority.kind === "server") {
        const { server } = authority,
          assertCurrent = () => operation.assertCurrent();
        return {
          scope: JSON.stringify([scope, generation]),
          local: serverHistorySources(server.data(operation.signal, assertCurrent), assertCurrent),
          remote: remote((signal, current) => server.data(signal, current)),
        };
      }
      const { local } = authority;
      return {
        scope: JSON.stringify([scope, generation]),
        local: (positions, limit, sourceIds) => local.historyHeads({ positions, limit, sourceIds }),
        // History reads every Collection with a transfer record, and reads ahead in the background. A Collection
        // whose move hasn't finished reads this computer's history, which still keeps its records.
        remote: remote((signal, current) =>
          createBackgroundDatasetRouter(
            local,
            transferSession(workspace, signal),
            async (targetOrigin) =>
              (
                await movedCollectionOf(
                  workspace,
                  targetOrigin,
                  signal,
                  current,
                  (remoteReady ??= sessionForMoved(workspace)),
                )
              ).data,
            current,
          ),
        ),
      };
    },
    recordHistoryPersonName: (workspaceId, userId, sender) => {
      if (!workspaceHistoryPersonIsNamed(userId, findWorkspace(workspaceId), localUserId()))
        return null;
      return historyLabelsFor(sender).person(workspaceId, userId);
    },
    prepareRecordHistoryPeople: (workspaceId, userIds, sender) => {
      const workspace = findWorkspace(workspaceId);
      historyLabelsFor(sender).prepare(
        workspaceId,
        userIds
          .filter((userId) => workspaceHistoryPersonIsNamed(userId, workspace, localUserId()))
          .map((userId) => ({ userId })),
      );
    },
    namedAuthorLabels: (workspaceId, sender) => {
      const historyLabels = historyLabelsFor(sender);
      return {
        prepare: (authors) => {
          const named = authors.filter((author) => author.kind === "named");
          if (named.length === 0) return;
          historyLabels.prepare(workspaceId, named);
        },
        named: (author) => historyLabels.author(workspaceId, author),
      };
    },
    automationAuthor,
    notifyRenderer,
    recordHeldFiles: (workspace, files) =>
      withWorkspaceActivityState(workspace.workspaceId, (lease) => {
        const current = canonicalWorkspaceFor(lease);
        if (current.attachmentId !== workspace.attachmentId) return;
        workspaceActivity.recordHeldFiles(current, lease.state.activity, files);
      }),
    // A shared view keeps no runs: its automations run on the owner's computer.
    automationRunOnThisComputer: async (workspaceId, automationId, claimId) =>
      !sharedViewOf(workspaceId) &&
      ((await collectionAutomationsOf(workspaceId)?.hasRun(automationId, claimId)) ?? false),
    assertWritableWorkspace,
    syncStatusWithOwnedProjection,
    activity,
    retryOwnerLiveDelivery: (workspaceId) => ownerLive.retryOwnerDelivery(workspaceId),
    retryCloudSync: (workspaceId, reason) => activity.retryCloudSync(workspaceId, reason),
    retryFileObservation: (workspaceId) => activity.retryFileObservation(workspaceId),
    workspaceAuthorities,
    canonicalWorkspaceFor,
    requireEngineSessions,
    isOnline: () => net.isOnline(),
    closeDispatchRunActivity,
    probeEngineStoreRefusal,
    moveEngineStoreAside,
    openWorkspaceActivityUnderEngineStoreLock,
    engineYDocSessionIpc,
  });
  workspaceEngineIpc.registerCollections();

  registerOperations(
    operationBoundary,
    explorerMenuOperations,
    createExplorerMenuIpc<
      IpcMainInvokeEvent,
      DesktopRendererWorkspaceOperation["workspace"],
      DesktopRendererWorkspaceOperation
    >({
      sharedViewOf,
      ensureOwnedProjectionCurrent,
      shell,
      platform: process.platform,
    }),
  );

  registerWorkspaceHeadingsIpcHandlers<
    WebContents,
    IpcMainInvokeEvent,
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    readOwnedWorkspaceTextFor,
  });

  windowIpc.registerExternalUrl();

  registerOperations(
    operationBoundary,
    shareHandoffOperations,
    createShareHandoffIpcHandlers({
      shareHandoffRedemption,
      takesHandoff: (event: IpcMainInvokeEvent) =>
        takesShareHandoff(BrowserWindow.fromWebContents(event.sender)),
    }),
  );

  registerOperations(operationBoundary, connectServerOperations, {
    takeConnectServerRequest: (_input, { event }: { event: IpcMainInvokeEvent }) =>
      connectServer.take(BrowserWindow.fromWebContents(event.sender)),
  });

  registerCloudIpcHandlers<WebContents, IpcMainInvokeEvent, DesktopRendererWorkspaceOperation>({
    registerHandler: handleIpc,
    assertTrustedSender,
    cloudLogin,
    clearCachedCredentials,
    signOutCachedCredentials,
    endSession: (session) => void cloudSessionEnd.end(session),
    clearAccountCaches: () => settleDirectCache(),
    refreshCredentialCache,
    warmCredentialCache,
    currentCredentials: () => cachedCredentials,
    sessionChanging: () => ownerDatasetCopies.sessionChanging(),
    windowAccount: () => windowAccount.tell(),
    localInstallationId,
    loadAndCacheCurrentCredentials,
    closeAllRelayTransportWorkspaces,
    activity,
    currentWorkspaceId: (sender) => rendererWorkspaceSessions.current(sender)?.workspaceId ?? null,
    stopWorkspaceSync,
    syncPauseFor: (workspace) => syncPauseFor(workspace, localInstallationId()),
    reconcileCloud: () => activity.reconcileCloud(),
    notifyCloudSessionChanged,
    cloudSessionChange,
    notifyRenderer,
    findWorkspace,
    engineDaemonStartup: () => desktopEngine.startup,
    requireEngineSessions,
    currentEngineSessions: () => desktopEngine.sessions,
    withRendererWorkspaceOperation,
    receivedShareEngine,
    readWorkspaceSecretState,
    readWorkspaceDataKeyForEnrollment,
    assertWritableWorkspace,
    relayClientForWorkspace,
    enrollWorkspaceKeyEnvelope,
    installWorkspaceDataKey,
    async assertCanStartSync(workspace, signal, retry) {
      if (workspace.pausedRemote || !(await localDatasetStoreExists(workspace.rootPath))) return;
      await warmCredentialCache().catch(() => undefined);
      if (!workspace.remote && cachedCredentials?.relayUrl) {
        const local = await localDatasetHostFor(workspace, signal);
        const elsewhere = collectionOnAnotherServer(local, cachedCredentials.relayUrl);
        if (elsewhere)
          throw new Error(
            `dohc couldn't turn on sync because “${collectionName(local, elsewhere.datasetId)}” already started moving to ${elsewhere.host}. Sign in to ${elsewhere.host}, then turn on sync again.`,
          );
      }
      await drainLocalIntakesBeforeSync({
        workspace,
        credentials: cachedCredentials,
        credentialGeneration: credentialCacheGeneration,
        signal,
        deps: {
          currentCredentialGeneration: () => credentialCacheGeneration,
          // Each request carries its own idempotency key, so the server takes it once.
          relayJson: (session, path, init) =>
            retry.run(() => relayShareJsonWithCredentials(session, path, init)),
          findWorkspace,
          hostForWorkspace: localDatasetHostFor,
        },
      });
    },
    async sendCollectionsUp(workspace, credentials, retry) {
      if (!(await localDatasetStoreExists(workspace.rootPath))) return;
      const signal = new AbortController().signal;
      const credentialGeneration = credentialCacheGeneration;
      const local = await localDatasetHostFor(workspace, signal);
      const unsent = await sendCollectionsUp({
        local,
        ...transferSession(workspace, signal),
        // The workspace has no remote until its Collections are there.
        server: async () => ({ credentials, credentialGeneration }),
        retry,
      });
      for (const [datasetId, error] of unsent) {
        // A changed window or sign-in says more than the move it stopped.
        await retry.assertCurrent();
        throw collectionStopped(error, {
          server: signedInServerName(credentials),
          name: collectionName(local, datasetId),
          readOnly: local.transferStatus(datasetId)?.state === "ready",
        });
      }
    },
    sendCollectionsUpLater: (workspace) => {
      const entry = findWorkspace(workspace.workspaceId);
      if (entry) sendCollectionsUpFor(entry);
    },
    readSyncHistory,
    setWorkspaceRemote: async (workspaceId, remote) => {
      await setWorkspaceRemote(workspaceId, remote);
      shareRosters.sharesChanged(workspaceId);
      retryStopAndRestoreReleases?.();
      // A wake parked while this workspace didn't sync here can go on, and its agents can be declared.
      chatWakes.resume();
      void chatWakes.runnersChanged();
    },
    usableRoot,
    listWorkspaces,
    joinFolderIdentity,
    closeInterruptedJoin: (workspace) =>
      closeDispatchRunActivity(workspace, { notifyRenderer: false }),
    defaultJoinRoot: () => {
      const base = defaultWorkspaceRoot(effectiveHome());
      workspaceRootApproval.approveRoot(base);
      return base;
    },
    confirmAccountSwitch: async (credentials, event) => {
      const nextOwnerKey = datasetCopyOwnerKey(credentials);
      // Another change can arrive while the question is open, so ask again until the answer covers them all.
      let asked: Set<string> | null = null;
      for (;;) {
        // Read before and after the disk, so a save that ends or fails meanwhile still counts.
        const heard = unpersistedOfflineWrites.pendingKeysForOtherAccount(nextOwnerKey);
        const { keys, unreadable } =
          await ownerDatasetCopies.pendingOfflineWritesForOtherAccount(nextOwnerKey);
        const copies = await ownerDatasetCopies.copiesSignInRemoves(nextOwnerKey);
        for (const key of [
          ...heard,
          ...unpersistedOfflineWrites.pendingKeysForOtherAccount(nextOwnerKey),
        ])
          keys.add(key);
        const answered = asked;
        if (answered && [...keys].every((key) => answered.has(key))) return true;
        const warning = accountSwitchWarning({ ...copies, unsaved: keys.size, unreadable });
        if (!warning) return true;
        const { response } = await showMessageBox(
          {
            type: "warning",
            buttons: ["Cancel", warning.confirm],
            defaultId: 0,
            cancelId: 0,
            title: warning.title,
            message: warning.title,
            detail: warning.detail,
          },
          BrowserWindow.fromWebContents(event.sender),
        );
        if (response !== 1) return false;
        asked = keys;
      }
    },
    confirmNewWorkspaceFolder,
    readdir,
    mkdir,
    probeRelayWorkspace,
    fetchRelayKeyEnvelope,
    createJoinedWorkspace,
    bootstrapJoinedWorkspace,
    refreshNativeWorkspaceSurfaces,
    openWorkspaceActivity,
    completeWorkspaceJoinBootstrap,
    desktopMarks,
  });

  // The window's Stop and Resume, and an agent's Stop again, use these alike.
  const ownerLiveDocumentDependencies: OwnerLiveDocumentActionDependencies<
    DesktopWorkspaceOperation["workspace"]
  > = {
    person: () => ({ kind: "person", personId: localInstallationId() }),
    resumeOwnerLivePause: (workspace, path) => ownerLive.resumeOwnerLivePause(workspace, path),
    ownerLivePauses: (workspace) => ownerLive.ownerLivePauses(workspace.workspaceId),
    remoteForWorkspace,
    currentCredentialGeneration: () => credentialCacheGeneration,
    relayShareJsonWithCredentials,
    pushRecorded: activity.pushRecorded,
    keepOutsideChange: async (workspace, path) =>
      (await requireEngineCapture(workspace, "History")).capture.keepOutsideChange(path),
    ownerLiveStop: ownerLive.ownerLiveStop,
    liveDocument: async (workspace, target) => {
      const resolved = await withEngineAdapter(workspace, (adapter) =>
        adapter.resolveFiles({ workspaceId: workspace.workspaceId, targets: [target] }),
      );
      if (!resolved)
        throw new Error("dohc could not change live editing. Restart dohc and try again.");
      const [file] = resolved.results;
      return file?.status === "found"
        ? { mainVersionId: resolved.versionId, objectId: file.objectId, currentPath: file.path }
        : null;
    },
    withoutEditors: (workspace, path, change) =>
      engineYDocSessionIpc.withLiveEditingChange(workspace, path, change),
    ownerLiveQuarantines: (workspace) => ownerLive.ownerLiveQuarantines(workspace.workspaceId),
    unwrittenOwnerLiveReleases: (workspace) =>
      ownerLive.unwrittenOwnerLiveReleases(workspace.workspaceId),
    retryOwnerLiveRelease: (workspace, objectId) =>
      ownerLive.retryOwnerLiveRelease(workspace, objectId),
    noteBytes: (workspace, path) => noteFileBytes(workspace.rootPath, path),
    listOwnerLiveStops: ownerLive.listOwnerLiveStops,
    // Who stopped or resumed each document, in this computer's engine. The window and agents share this one record.
    liveChanges: (() => {
      const withClient = <Result>(
        workspace: DesktopWorkspaceOperation["workspace"],
        work: (
          client: EngineClient,
          request: { id: number; workspace: string; deadlineMs: number },
        ) => Promise<Result>,
      ) =>
        requireEngineSessions().run(workspace, async (session) => {
          const client = desktopEngine.daemon?.currentClient();
          if (!(client instanceof EngineClient))
            throw new Error(
              "dohc could not record who changed live editing. Restart dohc and try again.",
            );
          return work(client, { id: 0, workspace: session.workspace, deadlineMs: 30_000 });
        });
      return {
        begin: (workspace, input) =>
          withClient(workspace, (client, request) => client.ownerLiveChangeBegin(request, input)),
        finish: (workspace, input) =>
          withClient(workspace, (client, request) => client.ownerLiveChangeFinish(request, input)),
        list: (workspace, objectIds) =>
          withClient(workspace, (client, request) =>
            client.ownerLiveChangeList(request, objectIds),
          ),
      };
    })(),
  };
  const agentOwnerLiveDocuments = createOwnerLiveDocumentActions<
    DesktopWorkspaceOperation["workspace"],
    DesktopWorkspaceOperation
  >(ownerLiveDocumentDependencies);
  const agentLiveStopAgain: AgentDoors["ownerLiveStopAgain"] = async (operation, kept) => {
    const result = await agentOwnerLiveDocuments.stop(
      { workspaceId: operation.workspace.workspaceId, path: kept.path, again: kept },
      operation,
    );
    sendRendererActivity({
      workspaceId: operation.workspace.workspaceId,
      liveDocumentStopped: kept.objectId,
    });
    return result;
  };
  const agentLiveDocuments: AgentDoors["ownerLiveDocuments"] = {
    list: (operation, input) => agentOwnerLiveDocuments.list(input, operation),
    stop: (operation, input) =>
      stopNamedOwnerLiveDocument(
        agentOwnerLiveDocuments,
        { ...ownerLiveDocumentDependencies, sendRendererActivity },
        { workspaceId: operation.workspace.workspaceId, ...input },
        operation,
      ),
    resume: (operation, input) =>
      agentOwnerLiveDocuments.resume(
        { workspaceId: operation.workspace.workspaceId, ...input },
        operation,
      ),
  };
  const relayShareHandlers = createRelaySharesIpcHandlers<
    WebContents,
    IpcMainInvokeEvent,
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation
  >({
    ...ownerLiveDocumentDependencies,
    currentCredentials: () => cachedCredentials,
    warmCredentialCache,
    relayShareJson,
    relayShareErrorCopy,
    relayShareDiscussionActivityPolls,
    sendRendererActivity,
    retryOwnerLiveQuarantine: (workspace, objectId, incident) =>
      ownerLive.retryOwnerLiveQuarantine(workspace, objectId, incident),
    saveOwnerLiveRecoveryCopy: (workspace, path, incident) =>
      ownerLive.saveOwnerLiveRecoveryCopy(workspace, path, incident),
    listOwnerLiveRecoveryPackages: async (workspace) => ({
      packages: await (
        await import("./workspaces/ownerLiveRecoveryCopy")
      ).listKeptRecoveryPackages(workspace),
    }),
    sharesChanged: notifySharesChanged,
    receivedSharesChanged: (leftHere) =>
      leftHere ? receivedShareAcquisition.changedHere() : receivedShareAcquisition.outdated(),
    reconcileReceivedShares,
  });
  registerOperations(operationBoundary, relayShareOperations, relayShareHandlers);
  registerOperations(operationBoundary, liveNoteOperations, relayShareHandlers);

  let installedAppCompiler: ReturnType<typeof createInstalledAppCompiler> | undefined;
  const ownerPublicationDependencies = {
    waits: sharedAppWaits,
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    remoteForWorkspace,
    currentCredentialGeneration: () => credentialCacheGeneration,
    sharesChanged: shareRosters.sharesChanged,
    flushCapture: async (workspace) => {
      await openWorkspaceActivity(workspace);
      const capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
      if (!capture) throw new Error("dohc could not capture this app. Restart dohc and try again.");
      // Flush covers only edits the watcher has reported. Reconcile scans the
      // disk, so an edit saved just before Prepare is in the review.
      if (!(await withEngineAdapter(workspace, (adapter) => adapter.reconcileCapture()))) {
        throw new Error("dohc could not capture this app. Restart dohc and try again.");
      }
      await capture.flush();
      const result = await withEngineAdapter(workspace, (adapter) => adapter.flushCapture());
      if (!result) throw new Error("dohc could not capture this app. Restart dohc and try again.");
      return result;
    },
    withAdapter: withEngineAdapter,
    compile: async (request, signal) => {
      installedAppCompiler ??= createInstalledAppCompiler(resourcesBasePath());
      const compile = await installedAppCompiler;
      signal.throwIfAborted();
      return compile(
        request,
        {
          timeoutMs: 60_000,
          maxMemoryBytes: 1024 * 1024 * 1024,
          maxProcesses: 8,
          maxInputBytes: 192 * 1024 * 1024,
          maxOutputBytes: 48 * 1024 * 1024,
          maxErrorBytes: 64 * 1024,
        },
        signal,
      );
    },
    relayJson: relayShareJsonWithCredentials,
    relayJsonOrUnavailable: (credentials, path, init) =>
      relayShareJsonWithCredentials<unknown>(credentials, path, init, { retainUnavailable: true }),
    upload: async (credentials, workspaceId, sha256, bytes, signal) => {
      const result = await relayShareJsonWithCredentials<{
        workspaceId: string;
        sha256: string;
        byteLength: number;
      }>(credentials, `/sync/${encodeURIComponent(workspaceId)}/blobs/${sha256}`, {
        method: "PUT",
        signal,
        body: Uint8Array.from(bytes).buffer,
        headers: { "content-type": "application/octet-stream" },
      });
      if (
        result.workspaceId !== workspaceId ||
        result.sha256 !== sha256 ||
        result.byteLength !== bytes.byteLength
      )
        throw new Error("The uploaded app bundle does not match. Try publishing again.");
    },
  } satisfies Parameters<
    typeof registerOwnerAppPublicationIpc<
      WebContents,
      DesktopRendererWorkspaceOperation["workspace"],
      DesktopRendererWorkspaceOperation
    >
  >[0];
  const mainVersionLocks = new Map<string, WorkspaceEngineCapture>();
  const datasetDependencies = {
    hostForWorkspace: localDatasetHostFor,
    privateHome(workspace: DesktopRendererWorkspaceOperation["workspace"]): boolean {
      const entry = findWorkspace(workspace.workspaceId);
      return (
        !!entry &&
        entry.mode === "local-first" &&
        workspaceRootsMatch(entry.rootPath, workspace.rootPath) &&
        !entry.joinBootstrapPending &&
        !entry.joinedCopy &&
        writableLocalHome(workspace) &&
        writableLocalHome(entry) &&
        !localPublication.hasReview(workspace.workspaceId) &&
        desktopWindows.workspaceWindows
          .allLive()
          .filter(
            (w) =>
              rendererWorkspaceSessions.current(w.webContents)?.workspaceId ===
              workspace.workspaceId,
          ).length <= 1
      );
    },
    hasDrafts: (workspaceId: string) => setAsideDrafts().hasDrafts(workspaceId),
    numberMarks: () => numberMarks(app.getLocale()),
    collectionRulesChanged: notifyCollectionRulesChanged,
    collectionPlace: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      datasetId: string,
      signal: AbortSignal,
    ): Promise<DatasetPlace> => {
      const authority = await collectionsAuthorityFor(workspace, signal);
      if (authority.kind === "server")
        return {
          kind: "server",
          host: new URL(
            authority.server.credentials.relayUrl ?? authority.server.credentials.serverUrl,
          ).host,
        };
      return collectionPlace(
        await finishedTransferOf(workspace, authority.local, datasetId, signal),
      );
    },
    readShareLinkPublication: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      publicationId: string,
      signal: AbortSignal,
    ) => {
      if (!workspace.remote && !workspace.pausedRemote) return null;
      try {
        const remote = await remoteForWorkspace(workspace, { allowPaused: true });
        const result = await relayShareJsonWithCredentials(
          remote.credentials,
          `/sync/${encodeURIComponent(workspace.workspaceId)}/app-publications/${encodeURIComponent(publicationId)}`,
          { signal },
          { retainNotFound: true },
        );
        return result.kind === "success"
          ? parseShareLinkPublication(
              workspace.workspaceId,
              remote.credentials.userId,
              publicationId,
              result.body,
            )
          : null;
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    },
    automationName: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      automationId: string,
    ) =>
      (await collectionAutomationsOf(workspace.workspaceId)?.nameForHistory(automationId)) ?? null,
    currentCredentialGeneration: () => credentialCacheGeneration,
    writePersonalTypes: (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      description: import("@dohc/security-contract/dataset").DatasetDescription,
    ) => writePersonalTypes(personalAppFolder(stateDir(), workspace.workspaceId), description),
    namedDataForWorkspace: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      signal: AbortSignal,
    ) => {
      await warmCredentialCache();
      const credentials = await reachingServer(async () => requireCredentials(cachedCredentials)),
        credentialGeneration = credentialCacheGeneration;
      signal.throwIfAborted();
      const marker = workspace.shareView as {
        shareId?: unknown;
        grantedSelector?: unknown;
        ended?: unknown;
        role?: unknown;
      } | null;
      const cache = namedDatasetPages.scope({
        owner: datasetCopyOwnerKey(credentials),
        binding: [workspace.workspaceId, workspace.rootPath, marker?.shareId, credentials.relayUrl],
        localAuthority: savedPagesAuthority(marker),
        assertCurrent: () => {
          signal.throwIfAborted();
          if (credentialGeneration !== credentialCacheGeneration)
            throw Error("Your server session changed. Reopen this workspace.");
        },
      });
      try {
        return createNamedDatasetData({
          workspaceId: workspace.workspaceId,
          shareView: workspace.shareView,
          credentials,
          credentialGeneration,
          signal,
          currentCredentialGeneration: () => credentialCacheGeneration,
          assertCurrent: () => signal.throwIfAborted(),
          relayJson: relayShareJsonWithCredentials,
          offline: {
            relayResponse: (credentials, path, init) =>
              relayShareResponseWithCredentials(credentials, path, init, true),
            cache,
            onAccessChanged: () =>
              windowEmit.collectionCopyChanged({ workspaceId: workspace.workspaceId }),
          },
        });
      } catch (error) {
        await cache.clear();
        throw error;
      }
    },
    governanceForWorkspace: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      datasetId: string,
      signal: AbortSignal,
    ) => {
      const server = await serverCollectionOf(workspace, datasetId, signal);
      if (server && "unfinished" in server) throw new Error(server.unfinished);
      return server?.data ?? null;
    },
    dataForWorkspace: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      signal: AbortSignal,
      read: typeof finishedTransfer = finishedTransfer,
    ): Promise<OwnerDatasetData> => {
      const kept = await signedOutHome(workspace, signal);
      if (kept) return kept;
      // On a computer that doesn't keep the Collections, the server's, as every Collection action chooses.
      const authority = await collectionsAuthorityFor(workspace, signal);
      if (authority.kind === "server") {
        const { server } = authority,
          assertCurrent = () => signal.throwIfAborted();
        return server.home(signal, assertCurrent);
      }
      const { local } = authority;
      return createDatasetAuthorityRouter(local, {
        status: (datasetId) => {
          signal.throwIfAborted();
          return finishedTransferOf(workspace, local, datasetId, signal, read);
        },
        marker: (datasetId) => local.transferStatus(datasetId),
        remote: (targetOrigin, datasetId) =>
          reachingServer(async () => {
            const { data, ...remote } = await movedCollectionOf(
              workspace,
              targetOrigin,
              signal,
              () => signal.throwIfAborted(),
            );
            return ownerCopyData(workspace, remote, targetOrigin, datasetId, data, signal);
          }),
      });
    },
    signedInAccount,
    flushSourceCapture: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      signal: AbortSignal,
    ) => {
      await openWorkspaceActivity(workspace);
      const captured = await withEngineAdapter(workspace, async (adapter) => {
        return flushDatasetSourceCapture(adapter, signal);
      });
      if (!captured) throw new Error("The workspace engine is unavailable. Reopen the workspace.");
      return captured;
    },
    withAdapter: async <T extends {}>(
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      work: (adapter: import("@dohc/workspace-engine-client").VersionedLiveAdapter) => Promise<T>,
    ) => {
      const result = await withEngineAdapter(workspace, work);
      if (result === null)
        throw new Error("The workspace engine is unavailable. Reopen the workspace.");
      return result;
    },
    withMainVersionLock: async <T>(
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      work: () => Promise<T>,
    ) => {
      const { capture } = await requireEngineCapture(workspace.workspaceId, "Collections");
      return capture.withVersionLock(async () => {
        mainVersionLocks.set(workspace.workspaceId, capture);
        try {
          return await work();
        } finally {
          if (mainVersionLocks.get(workspace.workspaceId) === capture) {
            mainVersionLocks.delete(workspace.workspaceId);
          }
        }
      });
    },
    recorded: ({ workspace }: Pick<DesktopRendererWorkspaceOperation, "workspace">) =>
      withEngineAdapter(workspace, (adapter) => adapter.largeFiles()),
    createSources: async (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      files: Record<string, string>,
      signal: AbortSignal,
      progress?: SourceCreationProgress,
      asPerson = false,
    ) => {
      assertWritableWorkspace(workspace);
      const person = asPerson ? await localPerson() : null;
      await createDatasetSources(
        workspace.rootPath,
        files,
        signal,
        {
          // A Collection the person makes stays theirs while an agent runs.
          writeAs: async (write) => {
            const capture =
              person && activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
            return capture
              ? await capture.addFilesAs(person, write, (paths) => paths)
              : await write();
          },
          register: async () => {
            const locked = mainVersionLocks.get(workspace.workspaceId);
            if (locked) {
              if (activity.engineCaptureFor(workspace.workspaceId) !== locked) {
                throw new Error(captureRefusal("Collections"));
              }
              return;
            }
            await openWorkspaceActivity(workspace);
          },
          capture: async () => {
            const captured = await withEngineAdapter(workspace, async (adapter) => {
              await flushDatasetSourceCapture(adapter, signal, Object.keys(files));
              return true;
            });
            if (!captured)
              throw new Error("The workspace engine is unavailable. Reopen the workspace.");
          },
          verify: async () => {
            const verified = await withEngineAdapter(workspace, async (adapter) => {
              const metadata = await adapter.captureSourceMetadata({
                workspaceId: workspace.workspaceId,
                versionId: "main",
                paths: Object.keys(files),
                bounds: { maxInputFiles: 64, maxInputBytes: 2 * 1024 * 1024 },
                signal,
              });
              if (
                metadata.files.length !== Object.keys(files).length ||
                metadata.files.some(
                  (file) =>
                    !Object.hasOwn(files, file.path) ||
                    file.sha256 !== createHash("sha256").update(files[file.path]!).digest("hex"),
                )
              ) {
                throw new Error(
                  "Saved source differs from this request. Keep it and choose another folder.",
                );
              }
              return true;
            });
            if (!verified)
              throw new Error("The workspace engine is unavailable. Reopen the workspace.");
          },
        },
        progress,
      ).finally(() => notifyRenderer({ workspaceId: workspace.workspaceId }));
    },
  };
  const exportDatasetArchive = async (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    datasetId: string,
    path: string,
    overwrite: boolean | undefined,
    signal: AbortSignal,
    authorize: () => void,
  ) => {
    const fromServer = async (
      origin: string,
      remote: { credentials: CloudSessionCredentials; credentialGeneration: number },
    ) => {
      const archive = await openRemoteDatasetRecoveryExport({
        workspaceId: workspace.workspaceId,
        datasetId,
        origin,
        ...remote,
        currentCredentialGeneration: () => credentialCacheGeneration,
        signal,
        assertCurrent: authorize,
        maxBytes: 1024 * 1024 * 1024 + 2 * 1024 * 1024,
        relayResponse: relayShareResponseWithCredentials,
      });
      try {
        return (
          await writeDatasetRecoveryExport({
            path,
            overwrite,
            stream: archive.stream,
            maxBytes: archive.maxBytes,
            signal,
            authorize,
            workspaceRoots: listWorkspaces().map((entry) => entry.rootPath),
          })
        ).savedPath;
      } finally {
        await archive.dispose();
      }
    };
    const authority = await collectionsAuthorityFor(workspace, signal);
    if (authority.kind === "server") {
      const { server } = authority;
      // The server describes only a Collection whose move finished, as the computer that keeps them exports only those.
      await server.data(signal, authorize).describe(datasetId, { includeArchived: true });
      return fromServer(server.origin, {
        credentials: server.credentials,
        credentialGeneration: server.credentialGeneration,
      });
    }
    const { local } = authority;
    const transfer = await finishedTransferOf(workspace, local, datasetId, signal);
    if (transfer) return fromServer(transfer.targetOrigin, await sessionForMoved(workspace));
    const archive = await local.prepareExport(datasetId, { signal });
    try {
      return (
        await writeDatasetRecoveryExport({
          path,
          overwrite,
          stream: archive.stream(),
          maxBytes: archive.maxBytes,
          signal,
          authorize,
          workspaceRoots: listWorkspaces().map((entry) => entry.rootPath),
        })
      ).savedPath;
    } finally {
      await archive.dispose();
    }
  };
  const datasetHandler = createDatasetHandler<
    WebContents,
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation
  >({
    ...datasetDependencies,
    // A person's new Collection waits instead, until they leave the workspace.
    recorded: ({ workspace, signal, session }) =>
      withEngineAdapter(
        workspace,
        (adapter) => adapter.largeFiles(),
        AbortSignal.any([signal, session.signal]),
      ),
    createSources: (workspace, files, signal, progress) =>
      datasetDependencies.createSources(workspace, files, signal, progress, true),
    historyPeople: (sender, { workspaceId }) => {
      const labels = historyLabelsFor(sender);
      return {
        ownerId: findWorkspace(workspaceId)?.remote?.ownerUserId ?? localUserId(),
        prepare: (userIds) =>
          labels.prepare(
            workspaceId,
            userIds.map((userId) => ({ userId })),
          ),
        person: (userId) => labels.person(workspaceId, userId),
        agent: (agentId) =>
          agentId === "dohc-mcp"
            ? "Agent"
            : (cachedAgents.find(({ id }) => id === agentId)?.name ?? "Agent"),
      };
    },
    chooseRecoveryFile: async (_workspace, signal) => {
      const chosen = await dialog.showOpenDialog({
        title: "Restore Collection recovery",
        properties: ["openFile"],
        filters: [{ name: "Collection recovery", extensions: ["dohc-recovery"] }],
      });
      signal.throwIfAborted();
      return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
    },
    exportArchive: async (workspace, input, signal, authorize) => {
      if (input.savePath !== undefined || input.overwrite !== undefined)
        throw new Error("Choose the recovery export location in the save dialog.");
      const chosen = await dialog.showSaveDialog({
        title: "Export Collection recovery",
        defaultPath: `collection-${input.datasetId.slice(0, 8)}.dohc-recovery`,
        filters: [{ name: "Collection recovery", extensions: ["dohc-recovery"] }],
      });
      signal.throwIfAborted();
      authorize();
      if (chosen.canceled || !chosen.filePath) return null;
      return exportDatasetArchive(
        workspace,
        input.datasetId,
        chosen.filePath,
        true,
        signal,
        authorize,
      );
    },
    withWorkspaceOperation: (sender, workspaceId, work) =>
      withRendererWorkspaceOperation(
        sender,
        workspaceId,
        "Collection changes stopped because this window changed workspaces.",
        work,
      ),
  });
  handleIpc(CHANNELS.createCollectionRecord, async (event, raw: unknown) => {
    assertTrustedSender(event);
    const input = CreateCollectionRecordPayload.parse(raw);
    return withRendererWorkspaceOperation(
      event.sender,
      input.workspaceId,
      "Record creation stopped because this window changed workspaces.",
      async (operation) => {
        const shared = await createShareViewRecord(operation, input);
        if (shared) return shared;
        return createRecordByHand(input, {
          author: createLocalChangeAuthor(localUserDisplayName()),
          localPerson,
          withWorkspaceOperation: (work) => work(operation),
          editContext: (operation: DesktopWorkspaceOperation, person) =>
            collectionEditContextFor(operation, person),
        });
      },
    );
  });
  // The account whose changes to a list are kept here: the home's own, or the signed-in one for a list that moved
  // to its server before the home had one.
  const offlineWritesOwner = (workspace: RegistryEntry) => {
    const remote = collectionsServer(workspace);
    if (remote) return { serverUrl: remote.serverUrl, userId: remote.ownerUserId };
    return cachedCredentials;
  };
  // The kept copy that holds a list's saved changes, found as opening the list finds it. Signed in, `source` asks its server.
  const openCopyForOfflineWrites = async (
    workspace: RegistryEntry,
    datasetId: string,
    signal: AbortSignal,
  ) => {
    await warmCredentialCache();
    const remote = collectionsServer(workspace);
    if (cachedCredentials) {
      if (!remote) {
        const local = await localDatasetHostFor(workspace, signal);
        const moved = await finishedTransferOf(workspace, local, datasetId, signal, movedTransfer);
        if (!moved) return null;
        const session = await sessionForMoved(workspace);
        const { relayUrl } = session.credentials;
        if (!relayUrl || new URL(relayUrl).origin !== moved.targetOrigin) return null;
        const opened = await openOwnerCopy(
          workspace,
          session,
          moved.targetOrigin,
          datasetId,
          signal,
        );
        return opened && { ...opened, signedOut: false, ownerKey: null };
      }
      const session = await remoteForWorkspace(workspace, { allowPaused: true }).catch(() => null);
      if (!session?.credentials.relayUrl) return null;
      const origin = new URL(session.credentials.relayUrl).origin;
      const opened = await openOwnerCopy(workspace, session, origin, datasetId, signal);
      return opened && { ...opened, signedOut: false, ownerKey: null };
    }
    if (!remote) return null;
    const ownerKey = datasetCopyOwnerKey({
      serverUrl: remote.serverUrl,
      userId: remote.ownerUserId,
    });
    const origin = await ownerDatasetCopies.signedOutOrigin(ownerKey);
    if (origin === null) return null;
    return withCopyWorkspace(workspace, signal, (copyWorkspace, lifetime) =>
      ownerDatasetCopies.get({
        ...copyWorkspace,
        datasetId,
        origin,
        ownerKey,
        lifetime,
        signal,
        assertOwner: () => {
          if (cachedCredentials) throw new Error("Your server session changed. Try again.");
        },
        runtime: datasetCopyRuntime(),
      }),
    )
      .then((copy) => ({ copy, source: null, signedOut: true, ownerKey }))
      .catch(() => null);
  };
  registerOperations(operationBoundary, datasetOperations, {
    dataset: (request, { event }) => datasetHandler(event.sender, request),
    keepCollectionsHere: async (_input, { event, operation }) => {
      const { workspace } = operation;
      const holder = collectionsHolderCheck(workspace.workspaceId);
      if (collectionsServer(workspace))
        throw new Error("This workspace's Collections are on its server.");
      if (!holder.required())
        throw new Error("A received share's Collections stay with the person who shared it.");
      const kept = await keepCollectionsHere(
        workspace.rootPath,
        workspace.workspaceId,
        holder.here(),
        {
          adoptStore: (storeId) =>
            adoptLocalDatasetStore(workspace.rootPath, workspace.workspaceId, storeId),
          storeIdHere: () => localDatasetStoreId(workspace.rootPath),
          madeBy: () => workspaceMadeBy(workspace.rootPath),
          confirm: (question) =>
            confirmKeepCollections(BrowserWindow.fromWebContents(event.sender), question),
        },
      );
      operation.assertCurrent();
      if (kept) {
        await appViews?.closeTemporary(workspace.workspaceId);
        windowEmit.localAppsChanged({ workspaceId: workspace.workspaceId });
        notifyRenderer({ workspaceId: workspace.workspaceId });
      }
      return { kept };
    },
    readOfflineCollectionWrites: async (
      { datasetId, tableId, account, verifyKeys },
      { operation },
    ) => {
      const { workspace, signal } = operation;
      const opened = await openCopyForOfflineWrites(workspace, datasetId, signal);
      operation.assertCurrent();
      // Signed out, the page's account may be the one whose session ran out. It sees the copy, as nobody does.
      if (signedInAccount() !== (opened?.signedOut ? null : account))
        throw new Error("Your server session changed. Try again.");
      const none = { writes: [], serverOnline: false, otherEpoch: [], gone: [] };
      if (!opened) {
        // Not "nothing is saved": the changes may be there, and saying so would lose them.
        if (!verifyKeys) throw new Error(LIST_CHANGES_CLOSED);
        return none;
      }
      // The question is about the server alone, so it never waits for the disk.
      if (verifyKeys)
        return opened.source
          ? {
              ...none,
              ...(await opened.copy.verifyOfflineWrites(verifyKeys, opened.source, signal)),
            }
          : none;
      const copyToken = opened.signedOut ? windowAccount.copyToken() : null;
      return {
        ...none,
        writes: await opened.copy.readOfflineWrites(tableId, signal),
        ...(copyToken && opened.ownerKey ? { copyToken, copyOf: opened.ownerKey } : {}),
      };
    },
    letGoOfListChanges: ({ keys }) => letGoOf(keys),
    saveOfflineCollectionWrites: async (
      { datasetId, tableId, account, copyToken, change },
      { event, operation },
    ) => {
      const { workspace, signal } = operation;
      const owner = offlineWritesOwner(workspace);
      const save = {
        account,
        copyToken,
        removes: change.put.length === 0,
        owner: owner && datasetCopyOwnerKey(owner),
      };
      // Before this counts a change, and again once the copy is open.
      const assertTheirs = () => {
        if (!windowAccount.takesSave(save, signedInAccount()))
          throw new Error("These changes were made in another account.");
      };
      assertTheirs();
      const arrival = listChangeArrived();
      const senderId = event.sender.id;
      // Counted before anything can wait, so an account switch never misses a change dohc has heard of.
      if (owner) {
        if (!watchedOfflineWriteSenders.has(senderId)) {
          watchedOfflineWriteSenders.add(senderId);
          event.sender.once("destroyed", () => {
            watchedOfflineWriteSenders.delete(senderId);
            unpersistedOfflineWrites.clearSender(senderId);
          });
        }
        unpersistedOfflineWrites.note(
          senderId,
          datasetCopyOwnerKey(owner),
          change.put.map(({ key }) => key),
        );
      }
      const opened = await openCopyForOfflineWrites(workspace, datasetId, signal);
      operation.assertCurrent();
      if (!opened) throw new Error(LIST_CHANGES_CLOSED);
      assertTheirs();
      const saved = await opened.copy.saveOfflineWrites(tableId, change, {
        removeOnly: opened.signedOut,
        arrival,
      });
      const notKept = new Set(saved.notKept.map(({ key }) => key));
      unpersistedOfflineWrites.settled(senderId, [
        ...change.remove,
        ...change.put.map(({ key }) => key).filter((key) => !notKept.has(key)),
      ]);
      return saved;
    },
  });
  const cliDataset = createDatasetHandler<
    AgentCaller,
    DesktopRendererWorkspaceOperation["workspace"],
    WorkspaceAuthorityOperation<RegistryEntry, DesktopWorkspaceAuthorityState>
  >({
    ...datasetDependencies,
    receivedListData: async (operation, request) => {
      const { lists, data } = await receivedCanvasForAgent(operation, undefined, request.datasetId);
      const list = lists.get(request.datasetId);
      if (
        !list ||
        (request.action === "invoke" &&
          !list.operations.some((op) => op.operationId === request.operationId))
      )
        throw new Error(
          "This list or operation isn't available on the shared canvas. Check your access.",
        );
      // Use the same live session as the canvas check, without the window's offline cache.
      return {
        ...data,
        describe: async () => list,
        async invoke(input) {
          const result = await data.invoke(input);
          if (list.operations.some((op) => op.operationId === input.operationId && !op.readOnly))
            notifyCollectionRecordsChanged(operation.workspace.workspaceId, list.datasetId);
          return result;
        },
      };
    },
    withWorkspaceOperation: inAdmittedOperation,
    callerKey: (caller) => caller.key,
    approvals: {
      ...actionApprovals,
      ask: (held) =>
        actionApprovals.ask({
          ...held,
          askedBy:
            held.agent &&
            (cachedAgents.find(({ id }) => id === held.agent?.agentId)?.name ?? "An agent"),
          run: () => runApproved(held),
        }),
    },
    exportArchive: async (workspace, input, signal, authorize) => {
      if (!input.savePath) throw new Error("Choose an absolute recovery export path.");
      return exportDatasetArchive(
        workspace,
        input.datasetId,
        input.savePath,
        input.overwrite,
        signal,
        authorize,
      );
    },
  });
  async function runApproved(held: HeldDatasetCall): Promise<AppOperationRefusal | null> {
    const { workspaceId } = held.request;
    const answer = await withPhysicalWorkspaceOperation(workspaceId, (operation) =>
      cliDataset({ key: workspaceId, operation }, held.request, held.agent, held.rulesSha256),
    );
    return answer.kind === "refused" ? answer : null;
  }
  const agentDataset: AgentDoors["dataset"] = (operation, input, agent) =>
    runDesktopDataset(input, (request) =>
      cliDataset({ key: operation.workspace.workspaceId, operation }, request, agent),
    );
  // Buttons read a Collection whose move hasn't finished from this computer, so reading them never resumes a stopped move.
  const buttonDatasetDependencies = {
    namedDataForWorkspace: datasetDependencies.namedDataForWorkspace,
    dataForWorkspace: (
      workspace: DesktopRendererWorkspaceOperation["workspace"],
      signal: AbortSignal,
    ) => datasetDependencies.dataForWorkspace(workspace, signal, movedTransfer),
  };
  const agentDescribeDataset: AgentDoors["describeDataset"] = (workspaceId, datasetId) =>
    withPhysicalWorkspaceOperation(workspaceId, (operation) =>
      describeAutomationDataset(operation, datasetId, buttonDatasetDependencies),
    );
  const localDatasetLaunches = new WeakMap<LocalDatasetHost, Promise<LocalAppLaunchHost>>();
  const localAppLauncher = async (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    signal: AbortSignal,
  ) =>
    workspaceAuthorities.withOperation(workspace.workspaceId, async (operation) => {
      signal.throwIfAborted();
      operation.assertCurrent();
      const host = await localDatasetHostFor(workspace, signal);
      let pending = localDatasetLaunches.get(host);
      if (!pending) {
        pending = createLocalAppLaunchHost({
          backend: host.apps,
          lifetime: operation.signal,
          // An app's read counts the days finished since, so a window left open across
          // midnight, with no focus change or wake, still hears of the day's work.
          countWorkSummary: () => finalizeWorkSummariesFor(workspace.workspaceId),
        });
        localDatasetLaunches.set(host, pending);
        void pending.catch(() => localDatasetLaunches.delete(host));
      }
      const launcher = await pending;
      signal.throwIfAborted();
      operation.assertCurrent();
      return launcher;
    });
  const dryRunRuntime = () => ({
    compileDataset: async (source: string, path: string, compileSignal: AbortSignal) => {
      installedDatasetCompiler ??= createInstalledDatasetCompiler(resourcesBasePath());
      return (await installedDatasetCompiler)(source, path, compileSignal);
    },
    datasetRuntime: {
      launch: createDesktopAppRuntimeLauncher(utilityProcess, true),
      entryPath: join(datasetRuntimePath(), "child.mjs"),
    },
  });
  const frontendVerification = () => ({
    ...dryRunRuntime(),
    runBrowser: runAppFrontendBrowserVerification,
  });
  // On this computer or the workspace's server, whichever keeps the Collections.
  const listRulesOf = async (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    signal: AbortSignal,
  ) => {
    const data = await datasetDependencies.dataForWorkspace(workspace, signal);
    return {
      current: async (datasetId: string) => data.approvedArtifacts(datasetId),
      saved: async (datasetId: string, revisionSha256: string) => {
        if (!data.historyRevision) throw new Error("Collection history is unavailable.");
        return data.historyRevision({ datasetId, revisionSha256 });
      },
    };
  };
  const waits = (workspaceId: string, appRoot: string, asks: AppWaits | null) =>
    noticeStore()
      .setAppWaits(workspaceId, appRoot, asks)
      // An open access card shows what the app asks for now.
      .then((changed) => void (changed && asks && windowEmit.localAppsChanged({ workspaceId })))
      .catch((error) => console.warn("[desktop] app waits notice:", error));
  const localPublication = createLocalOwnerAppPublicationHandler<
    DesktopRendererWorkspaceOperation["workspace"],
    {
      workspace: DesktopRendererWorkspaceOperation["workspace"];
      signal: AbortSignal;
      scope?: string;
      assertCurrent(): void;
    }
  >({
    ...ownerPublicationDependencies,
    waits,
    islandUpdate,
    datasetForWorkspace: localDatasetHostFor,
    approvedArtifacts: async (workspace, datasetId, signal) =>
      (await datasetDependencies.dataForWorkspace(workspace, signal)).approvedArtifacts(datasetId),
    listRules: listRulesOf,
    migrationAuthority: async (workspace, signal) => {
      const data = await datasetDependencies.dataForWorkspace(workspace, signal);
      return {
        approvedArtifacts: (datasetId) => Promise.resolve(data.approvedArtifacts(datasetId)),
        prepareMigrationCandidate: (input) => {
          if (!data.prepareMigrationCandidate)
            throw new Error("Collection rule changes are unavailable on this host.");
          return data.prepareMigrationCandidate(input);
        },
        approveMigrationCandidate: async (input) => {
          if (!data.approveMigrationCandidate)
            throw new Error("Collection rule changes are unavailable on this host.");
          const approved = await data.approveMigrationCandidate(input);
          notifyCollectionRulesChanged(workspace.workspaceId, input.datasetId);
          return approved;
        },
        discardMigrationCandidate: (input) => {
          if (!data.discardMigrationCandidate)
            throw new Error("Collection rule changes are unavailable on this host.");
          return data.discardMigrationCandidate(input);
        },
      };
    },
    launchLocalDataset: async (workspace, publicationId, signal) =>
      (await localAppLauncher(workspace, signal)).launch(publicationId, signal),
    verifyFrontend: async (workspace, input, operation) =>
      verifyLocalAppFrontend(input, {
        workspaceId: workspace.workspaceId,
        workspaceRoot: workspace.rootPath,
        signal: operation.signal,
        assertCurrent: () => operation.assertCurrent(),
        flushCapture: () => ownerPublicationDependencies.flushCapture(workspace),
        withAdapter: (work) => ownerPublicationDependencies.withAdapter(workspace, work),
        compile: ownerPublicationDependencies.compile,
        ...frontendVerification(),
        approvedArtifacts: async (datasetId) =>
          (
            await datasetDependencies.dataForWorkspace(workspace, operation.signal)
          ).approvedArtifacts(datasetId),
        verificationPublication: async (publicationId) =>
          (await localDatasetHostFor(workspace, operation.signal)).apps.verificationPublication(
            publicationId,
          ),
      }),
  });
  const personalHosts = new WeakMap<
    AbortSignal,
    Promise<{ apps: ReturnType<typeof createPersonalApps>; launcher: LocalAppLaunchHost }>
  >();
  const personalAppsFor = (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    signal: AbortSignal,
  ) =>
    workspaceAuthorities.withOperation(workspace.workspaceId, async (operation) => {
      signal.throwIfAborted();
      operation.assertCurrent();
      let pending = personalHosts.get(operation.signal);
      if (!pending) {
        const bound = operation.workspace;
        const current = () => ({
          ...bound,
          shareView: findWorkspace(bound.workspaceId)?.shareView,
        });
        pending = (async () => {
          const folder = personalAppFolder(stateDir(), workspace.workspaceId);
          await mkdir(folder, { recursive: true });
          const apps = createPersonalApps({
            workspaceId: workspace.workspaceId,
            databasePath: `${folder}.approvals.sqlite`,
            lifetime: operation.signal,
            onChanged: () => windowEmit.localAppsChanged({ workspaceId: workspace.workspaceId }),
            data: (dataSignal) => datasetDependencies.namedDataForWorkspace(current(), dataSignal),
            edits: async (datasetId, editSignal) => {
              const signal = AbortSignal.any([editSignal ?? operation.signal, operation.signal]);
              return personalAppEdits(current().shareView, async () => {
                const data = await datasetDependencies.namedDataForWorkspace(current(), signal);
                const description = await data.describe(datasetId);
                const [address] =
                  (await withEngineAdapter(bound, (adapter) =>
                    addressDatasets(adapter, bound.workspaceId, [description], signal),
                  )) ?? [];
                return address?.datasetPath ?? undefined;
              });
            },
          });
          operation.signal.addEventListener("abort", () => void apps.close(), { once: true });
          const launcher = await createLocalAppLaunchHost({
            backend: apps.backend,
            lifetime: operation.signal,
          });
          return { apps, launcher };
        })();
        personalHosts.set(operation.signal, pending);
        void pending.catch(() => personalHosts.delete(operation.signal));
      }
      const host = await pending;
      signal.throwIfAborted();
      operation.assertCurrent();
      return host;
    });
  const personalPublication = createPersonalAppPublication<
    DesktopRendererWorkspaceOperation["workspace"],
    {
      workspace: DesktopRendererWorkspaceOperation["workspace"];
      signal: AbortSignal;
      scope?: string;
      assertCurrent(): void;
    }
  >({
    stateDir,
    receivedByAnotherAccount: async (workspace) => {
      await warmCredentialCache();
      return sharedViewOf(workspace.workspaceId)?.writer === "other";
    },
    waits,
    hostFor: personalAppsFor,
    data: datasetDependencies.namedDataForWorkspace,
    withAdapter: ownerPublicationDependencies.withAdapter,
    compile: ownerPublicationDependencies.compile,
    verify: frontendVerification,
    async openFolder(path) {
      const failure = await shell.openPath(path);
      if (failure) throw new Error(`dohc could not open your Personal app folder: ${failure}`);
    },
    propose: (operation, input) => {
      if (!shareDirectWrites) throw new Error("dohc is still starting. Try again.");
      return shareDirectWrites.proposeFiles(operation, input);
    },
  });
  const sharedVerifyFrontend = createSharedAppVerifier({
    withAdapter: ownerPublicationDependencies.withAdapter,
    compile: ownerPublicationDependencies.compile,
    verify: frontendVerification,
    settle: async (workspace) => {
      const settled = await withStaleSensitiveWorkspaceOperation(workspace.rootPath, (lease) =>
        shareViewFiles.reconcile(
          lease,
          { kind: "standalone", workspaceId: workspace.workspaceId },
          "settle",
        ),
      );
      if (settled.kind !== "settle")
        throw new Error("Shared file settlement returned an invalid result.");
      return { deferredWrites: settled.unjournalablePaths.map((entry) => entry.path) };
    },
  });
  // Only in the owner's own personal workspace where no one else can or could edit the paths a build reads, so no one else's change runs unreviewed with the owner's access.
  const liveReloadAllowed = async (
    workspaceId: string,
    paths: readonly string[],
  ): Promise<boolean> => {
    try {
      const initial = findWorkspace(workspaceId);
      if (!initial) return false;
      const joined = await joinedThroughServer(initial.rootPath);
      if (initial.remote || initial.pausedRemote) {
        await warmCredentialCache().catch(() => undefined);
      }
      const roster = initial.remote
        ? await syncedLiveReloadRoster(workspaceId, shareRosters, rosterContext)
        : await shareRosters.forRun(workspaceId);
      const latest = findWorkspace(workspaceId);
      if (!roster || !latest || latest.rootPath !== initial.rootPath) return false;
      const { listing, freshness } = shareRosters.observation(workspaceId);
      return isSoloPersonalLiveReloadAllowed({
        entry: latest,
        joinedThroughServer: joined,
        credentials: cachedCredentials,
        normalizeServerUrl,
        roster,
        rosterListing: listing,
        rosterFreshness: freshness,
        paths,
      });
    } catch {
      return false;
    }
  };
  const automaticSourceAllowed = async (workspaceId: string) => {
    const entry = findWorkspace(workspaceId);
    if (!entry || entry.pausedRemote) return false;
    const capture = activity.engineCaptureFor(workspaceId, entry.rootPath);
    return !!capture && (await capture.listVersions()).activeVersionId === "main";
  };
  const captureLive = (
    operation: Pick<DesktopRendererWorkspaceOperation, "workspace" | "signal" | "assertCurrent">,
    publicationId: string,
    input: Parameters<typeof captureLiveBuild>[0],
  ) => {
    const { workspace, signal } = operation;
    const { workspaceId } = workspace;
    return captureLiveBuild(input, {
      workspaceId,
      workspaceRoot: workspace.rootPath,
      signal,
      assertCurrent: () => operation.assertCurrent(),
      approvedApp: async () => {
        const { apps } = await localDatasetHostFor(workspace, signal);
        return {
          candidate: apps.verificationPublication(publicationId).candidate,
          history: () => apps.history(input.appRoot, "main"),
        };
      },
      flushCapture: () => ownerPublicationDependencies.flushCapture(workspace),
      withAdapter: (work) => withEngineAdapter(workspace, work),
      compile: ownerPublicationDependencies.compile,
      datasetRevision: async ({ datasetId }) => {
        const data = await datasetDependencies.dataForWorkspace(workspace, signal);
        const found = await data.approvedArtifacts(datasetId);
        if (!found.active) throw new Error("This Collection is unavailable on this device.");
        return found.revision;
      },
      syncedOrPaused: () => {
        const entry = findWorkspace(workspaceId);
        return entry ? Boolean(entry.remote || entry.pausedRemote) : null;
      },
      soloAllowed: (paths) => liveReloadAllowed(workspaceId, paths),
      onMain: () => automaticSourceAllowed(workspaceId),
    });
  };
  const appNetwork =
    process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged
      ? appNetworkTestSeam(process.env.DOHC_TEST_APP_NETWORK)
      : undefined;
  appViews = registerAppViews<DesktopRendererWorkspaceOperation["workspace"]>({
    ...(appNetwork ? { network: appNetwork } : {}),
    receivedApp: async (operation, reference) => {
      await warmCredentialCache();
      operation.assertCurrent();
      const credentials = requireCredentials(cachedCredentials);
      const generation = credentialCacheGeneration;
      const workspaceId = operation.workspace.workspaceId;
      return receivedCanvasApp({
        reference,
        credentials,
        signal: operation.signal,
        currentView: () =>
          generation === credentialCacheGeneration
            ? findWorkspace(workspaceId)?.shareView
            : undefined,
        send: (path, init) => relayShareResponseWithCredentials(credentials, path, init),
      });
    },
    temporaryApp: async (operation, appRoot) => {
      const { workspace, signal } = operation;
      const { workspaceId, rootPath } = workspace;
      const eligible = async () => {
        const entry = findWorkspace(workspaceId);
        if (
          !entry ||
          entry.mode !== "local-first" ||
          !writableLocalHome(entry) ||
          !collectionsHolderRequired(entry) ||
          !writableLocalHome(workspace) ||
          signal.aborted
        )
          return false;
        const active = await withEngineAdapter(workspace, (adapter) =>
          adapter.getActiveVersion({ workspaceId }),
        );
        return active?.id === "main" && (await canOpenWithoutStore(rootPath, workspaceId));
      };
      if (!(await eligible())) return null;
      operation.assertCurrent();
      const { deferredWrites } = await ownerPublicationDependencies.flushCapture(workspace);
      operation.assertCurrent();
      const manifest = new Error("Check App access.");
      const prepared = await withEngineAdapter(workspace, (adapter) =>
        prepareLocalAppPublication(
          { workspaceId, appRoot, versionId: "main" },
          {
            adapter,
            signal,
            assertCurrent: () => operation.assertCurrent(),
            deferredWrites,
            compile: ownerPublicationDependencies.compile,
            onManifest() {
              throw manifest;
            },
          },
        ),
      ).catch((error: unknown) => {
        operation.assertCurrent();
        if (error === manifest) return null;
        const scrub = createDiagnosticScrubber(rootPath);
        throw new AppInspectionError(
          scrub(readError(error).words ?? "") || "Couldn’t check this app.",
        );
      });
      operation.assertCurrent();
      if (!prepared || !standaloneApp(appRoot, prepared)) return null;
      return {
        digest: candidateDigest(prepared.candidate),
        async launch(actions) {
          const dry = await createDryRunAppHost({
            ...dryRunRuntime(),
            candidate: prepared.candidate,
            files: prepared.files,
            resolvedDatasets: new Map(),
            signal,
            assertCurrent: () => operation.assertCurrent(),
            async checkBrowserPublication(_id, _revision, checkSignal) {
              const allowed = await eligible().catch(() => false);
              if (!allowed || signal.aborted || checkSignal.aborted)
                throw new Error("This home changed. Open the app again.");
            },
          });
          try {
            const session = await dry.host.launchSession(dry.publicationId, signal, {
              keepAlive: true,
              ...actions,
            });
            return {
              ...session,
              async stop() {
                try {
                  await session.stop();
                } finally {
                  await dry.close();
                }
              },
            };
          } catch (error) {
            await dry.close();
            throw error;
          }
        },
      };
    },
    activePublication: async (operation, appRoot, versionId) => {
      const listed = await localPublication(
        {
          action: "listLocal",
          workspaceId: operation.workspace.workspaceId,
          appRoot,
          ...(versionId === undefined ? {} : { versionId }),
        },
        "app-view",
        operation,
      );
      operation.assertCurrent();
      const active =
        listed?.kind === "localListed"
          ? listed.publications.find((publication) => publication.active)
          : undefined;
      return active
        ? {
            publicationId: active.publicationId,
            versionId: active.versionId,
            autoUpdate:
              canAutoUpdateApp(active) &&
              !localPublication.isDirect(
                operation.signal,
                active.publicationId,
                active.authorityRevision,
              ) &&
              (await automaticSourceAllowed(operation.workspace.workspaceId).catch(() => false)),
            agent: active.agent === true,
            signIn:
              active.signIn === true &&
              ("datasetCapability" in active || "datasetCapabilities" in active),
          }
        : null;
    },
    askAgent: async (workspace, { appRoot, text, agentId }) =>
      askAgentFromApp(
        (await readCachedUserSettingsFile(stateDir())).settings,
        text,
        (agent, body) =>
          withWorkspaceAttachmentAsync(workspace, async (lease) => {
            const place = { workspaceId: workspace.workspaceId, store: linkedChatStoreFor(lease) };
            const channel = await place.store.ensureAgentChannel({
              workspaceId: workspace.workspaceId,
              agentId: agent.id,
              name: agent.name,
            });
            await chatWrites.startThread(place, {
              writer: { via: "app", name: basename(appRoot), agentId: agent.id },
              channelId: channel.id,
              body,
              resolveAttachments: async () => [],
            });
            return channel.id;
          }),
        agentId,
      ),
    appFile: (workspace, appRoot, path) => appFileInside(workspace.rootPath, appRoot, path),
    launch: async (operation, publicationId, actions) =>
      (await localAppLauncher(operation.workspace, operation.signal)).launchSession(
        publicationId,
        operation.signal,
        { keepAlive: true, ...actions },
      ),
    liveReloadAllowed: (workspace, appRoot) => liveReloadAllowed(workspace.workspaceId, [appRoot]),
    liveBaseline: ({ workspaceId, appRoot, publicationId }) =>
      workspaceAuthorities.withOperation(workspaceId, async (operation) => {
        const currentEntry = findWorkspace(workspaceId);
        if (!currentEntry) throw new Error(LIVE_RELOAD_UNAVAILABLE);
        if (!currentEntry.remote && !currentEntry.pausedRemote) return { kind: "build" as const };
        const inputs = new Set<string>();
        const result = await captureLive(operation, publicationId, {
          appRoot,
          after: undefined,
          baselineRemoteChanges: undefined,
          onSelected: (paths) => paths.forEach((path) => inputs.add(path)),
        });
        if (result.kind === "needs-review") {
          return {
            kind: "needs-review" as const,
            ...(result.latch ? { latch: true } : {}),
            inputs: [...inputs],
          };
        }
        if (result.kind === "unchanged") {
          return {
            kind: "ready" as const,
            remoteChanges: result.remoteChanges,
            inputs: [...inputs],
          };
        }
        return { kind: "build" as const };
      }),
    releaseVisitorPreview: (workspaceId, sessionId) => {
      withWorkspaceAttachment({ workspaceId }, (lease) => {
        void lease.state.datasetHost.pending?.then(
          (host) => host.apps.releaseVisitorPreview(sessionId),
          () => {},
        );
      });
    },
    liveLaunch: ({
      workspaceId,
      appRoot,
      publicationId,
      actions,
      build,
      automatic,
      after,
      baselineRemoteChanges,
      previousInputs,
      onSelected,
    }) =>
      workspaceAuthorities.withOperation(workspaceId, async (operation) => {
        const { workspace, signal } = operation;
        // Only a build runs unreviewed source. Going back to the approved app works even once the workspace syncs.
        if (build && !(await liveReloadAllowed(workspaceId, [appRoot])))
          throw new Error(LIVE_RELOAD_UNAVAILABLE);
        let built:
          | { files: LocalAppPrepared["files"]; sourceRevision: string; remoteChanges?: number }
          | undefined;
        if (build) {
          const captured = await captureLive(operation, publicationId, {
            appRoot,
            automatic,
            after,
            baselineRemoteChanges,
            previousInputs,
            onSelected,
          });
          if (captured.kind !== "built") return captured;
          built = {
            files: captured.files,
            sourceRevision: captured.sourceRevision,
            remoteChanges: captured.remoteChanges,
          };
        }
        const launch = await (
          await localAppLauncher(workspace, signal)
        ).launchSession(publicationId, signal, {
          keepAlive: true,
          ...actions,
          ...(built && { files: built.files }),
        });
        return {
          kind: "launched" as const,
          launch,
          sourceRevision: built?.sourceRevision,
          ...(built?.remoteChanges !== undefined ? { remoteChanges: built.remoteChanges } : {}),
        };
      }),
  });
  const publishIntake = createIntakePublication({
    ...ownerPublicationDependencies,
    credentials: async () => {
      await warmCredentialCache();
      return cachedCredentials;
    },
    findWorkspace,
    storeExists: localDatasetStoreExists,
    hostForWorkspace: localDatasetHostFor,
  });
  registerOperations(operationBoundary, appViewOperations, {
    publishIntake: (input, { operation, event }) =>
      publishIntake(input, operation, event.sender.id),
    appView: appViews.appView,
    setAppWorkSummary: async ({ appRoot, on }, { operation }) =>
      (await localDatasetHostFor(operation.workspace, operation.signal)).apps.setWorkSummary(
        appRoot,
        on,
      ),
  });
  browserViews = registerBrowserViews(appNetwork ? { network: appNetwork } : {});
  registerOperations(operationBoundary, browserViewOperations, {
    browserView: browserViews.browserView,
  });
  // Agents reach canvas browsers only through a workspace window, and never a dohc server.
  const browserAutomation = createBrowserAutomation({
    views: browserViews.automation,
    findWorkspaceWindow: (workspaceId) =>
      desktopWindows.workspaceWindows
        .answering()
        .find(
          (window) =>
            sharedViewOf(workspaceId) === null &&
            rendererWorkspaceSessions.current(window.webContents)?.workspaceId === workspaceId,
        )?.webContents,
    blockedOrigins: () =>
      collectBlockedDohcOrigins({
        credentials: browserBlockedCredentials,
        workspaces: listWorkspaces(),
      }),
  });
  // Test builds also reach the driver directly, past the Room checks the CLI and MCP make.
  if (process.env.DOHC_DESKTOP_TEST === "1" && !app.isPackaged)
    Object.assign(globalThis, { dohcBrowserAutomation: browserAutomation });
  registerOperations(
    operationBoundary,
    visualPreviewOperations,
    createVisualPreviewHandlers({ host: visualPreviewHost, readText: readOwnedWorkspaceTextFor }),
  );
  registerOperations(operationBoundary, appPreviewOperations, {
    appPreview: async (input, { event, operation }) => {
      const caller = String(event.sender.id);
      const { owner, signal: lifetime } = previewOwner(caller, operation, input.previewId);
      if (input.action === "close") {
        await closeAppPreview(owner);
        return { kind: "closed" as const };
      }
      if (shareViewIsPresent(operation.workspace.shareView))
        throw new Error("Only the original workspace can preview this app.");
      const workspace = operation.workspace;
      const peeked =
        input.action === "openLocal"
          ? localPublication.peek(
              input.approvalId,
              caller,
              `${operation.session.generation}`,
              input.candidateDigest,
              operation.signal,
            )
          : undefined;
      const preview =
        peeked && peeked.candidate.versionId !== "main" ? "Read-only preview" : "Preview";
      const exampleData = input.exampleData === true;
      let notes: string[] = [];
      const opened = openAppPreview({
        owner,
        title: `${input.title ?? "App"} · ${preview} (temporary data, not saved)`,
        signal: lifetime,
        start: async (signal) => {
          const deps = {
            workspaceId: workspace.workspaceId,
            signal,
            assertCurrent: () => operation.assertCurrent(),
            withAdapter: <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) =>
              ownerPublicationDependencies.withAdapter(workspace, work),
            ...dryRunRuntime(),
            // Read where the automations panel reads: never wait for, resume or retry a Collection's move or send.
            approvedArtifacts: async (datasetId: string) => {
              const server = await serverCollectionOf(workspace, datasetId, signal);
              if (server && "unfinished" in server) throw new Error(server.unfinished);
              return (
                server?.data ?? (await localDatasetHostFor(workspace, signal))
              ).approvedArtifacts(datasetId);
            },
          };
          const rootPath = workspace.rootPath;
          if (input.action === "openStaged" && !rootPath)
            throw new Error("Staged app reviews are unavailable for this workspace.");
          const data =
            input.action === "openStaged"
              ? await previewStagedApp({ ...deps, ...input, workspaceRoot: rootPath! })
              : {
                  candidate: peeked!.candidate,
                  files: peeked!.files,
                  ...(await resolveDryRunData(peeked!.candidate, deps)),
                };
          const dryRun = await createDryRunAppHost({ ...deps, ...data, exampleData });
          const scrub = createDiagnosticScrubber(rootPath ?? []);
          const allNotes = dryRun.seedDiagnostics.flatMap(
            ({ detail }) => scrub(detail ?? "") || [],
          );
          notes =
            allNotes.length > 50
              ? [
                  ...allNotes.slice(0, 49),
                  `${allNotes.length - 49} more example-data notes omitted.`,
                ]
              : allNotes;
          // Closing the host ends its session.
          const url = await dryRun.host
            .launch(dryRun.publicationId, signal)
            .catch(async (error) => {
              await dryRun.close();
              throw error;
            });
          return { url, stop: dryRun.close };
        },
      });
      const kind = await opened;
      return kind === "opened" && notes.length ? { kind, notes } : { kind };
    },
  });
  const resolveDatasetArtifacts = async (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    binding: import("@dohc/security-contract/dataset").AppDatasetRevisionLookup,
    signal: AbortSignal,
  ) =>
    resolveRemoteDatasetArtifacts(
      await datasetDependencies.dataForWorkspace(workspace, signal),
      binding,
    );
  const resolveDatasetRevision = async (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    binding: import("@dohc/security-contract/dataset").AppDatasetBinding,
    signal: AbortSignal,
  ) => (await resolveDatasetArtifacts(workspace, binding, signal)).revision;
  registerOwnerAppPublicationIpc<
    WebContents,
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation
  >({
    ...ownerPublicationDependencies,
    localPublication,
    personalPublication,
    sharedVerifyFrontend,
    resolveDatasetRevision,
    resolveDatasetArtifacts,
  });
  const cliOwnerPublication = createOwnerAppPublicationHandler<
    AgentCaller,
    DesktopRendererWorkspaceOperation["workspace"],
    WorkspaceAuthorityOperation<RegistryEntry, DesktopWorkspaceAuthorityState>
  >({
    ...ownerPublicationDependencies,
    localPublication,
    personalPublication,
    sharedVerifyFrontend,
    resolveDatasetRevision,
    resolveDatasetArtifacts,
    keptRules: (workspace, held, next, signal) =>
      checkKeptRules(held, next, () => listRulesOf(workspace, signal)),
    callerKey: (caller) => localOwnerCliCaller(caller.key),
    inRoom: (caller) => caller.room === true,
    withWorkspaceOperation: inAdmittedOperation,
  });
  const agentAppPublication: AgentDoors["ownerAppPublication"] = async (
    operation,
    input,
    agent,
    room,
  ) => {
    if (!room || "room" in room)
      return cliOwnerPublication(
        { key: operation.workspace.workspaceId, operation, ...(room ? { room: true } : {}) },
        input,
        agent,
      );
    const result = await localPublication(
      input,
      "room:" + room.runId,
      operation,
      agent,
      false,
      room,
    );
    if (!result) throw new Error("Prepare the app in this Room run before opening it.");
    return result;
  };
  workspaceShareMoves = createWorkspaceShareMoves<DesktopWorkspaceOperation>(
    withPhysicalWorkspaceOperation,
    async (operation, move) => {
      const { workspace } = operation;
      const changed = await cliOwnerPublication.follow(
        { key: `share-move:${workspace.workspaceId}`, operation },
        workspace.workspaceId,
        move,
        {
          assertCurrent: operation.assertCurrent,
          sync: async () => {
            const { deferredWrites } = await ownerPublicationDependencies.flushCapture(workspace);
            if (
              deferredWrites.some((path) =>
                [move.from, ...(move.via ?? []), move.to].some((root) =>
                  withinShareMove(path, root),
                ),
              )
            )
              throw new Error("The moved files are waiting to be saved.");
            operation.assertCurrent();
            await activity.drainRecorded(workspace.workspaceId);
          },
          refresh: async (links, credentials, signal) => {
            if (!links.length) return;
            shareRosters.sharesChanged(workspace.workspaceId);
            invalidateHistoryLabels(workspace.workspaceId);
            windowEmit.localAppsChanged({ workspaceId: workspace.workspaceId });
            await refreshOwnerShareLabels({
              workspaceId: workspace.workspaceId,
              list: async () => ({
                granted: links.map((link) => ({ ...link, workspaceId: workspace.workspaceId })),
              }),
              labels: (selector) =>
                labelsForOwnerShare(workspace, credentials, selector, { refresh: true }),
              update: (shareId, labels) =>
                relayShareJsonWithCredentials(
                  credentials,
                  `/sync/shares/${encodeURIComponent(shareId)}`,
                  { method: "PUT", body: JSON.stringify(labels), signal },
                ),
              changed: () => shareRosters.sharesChanged(workspace.workspaceId),
            });
          },
        },
      );
      if (changed) windowEmit.localAppsChanged({ workspaceId: workspace.workspaceId });
    },
    async ({ workspaceId }, failure) => {
      if (failure) console.warn("[desktop] shared app move:", failure.error);
      await noticeStore()
        .setShareMoveFailure(workspaceId, failure !== null)
        .catch((error) => {
          console.warn("[desktop] shared app move notice:", error);
        });
    },
    (workspaceId) => activity.queueCloudPull(workspaceId),
  );
  const sendsToPhones = async () =>
    (await readCachedUserSettingsFile(stateDir())).settings.apps.sendToPhones;
  const atServerHead = (workspaceId: string) =>
    atSyncedHead(activity.syncSnapshot(workspaceId), activity.getStatus(workspaceId));
  phoneAppSender = createPhoneAppSender<PhoneAppWorkspace>({
    ...ownerPublicationDependencies,
    resolveDatasetRevision,
    installId: localInstallationId(),
    open: async (workspaceId, work, clearing) => {
      await warmCredentialCache();
      const entry = findWorkspace(workspaceId);
      const credentials = cachedCredentials;
      if (
        (!clearing && !(await sendsToPhones())) ||
        !entry?.remote ||
        shareViewIsPresent(entry.shareView) ||
        !credentials ||
        !workspaceRemoteMatchesCredentials(entry.remote, credentials)
      )
        return;
      await workspaceAuthorities.withOperation(workspaceId, (operation) =>
        work(operation.workspace, operation.signal, credentials),
      );
    },
    approval: (workspace, appRoot) => readLocalAppApproval(workspace.rootPath, appRoot),
    soleAuthor: (workspace, { appRoot, sourcePaths }) =>
      liveReloadAllowed(workspace.workspaceId, [appRoot, ...sourcePaths]),
    keptRules: (workspace, held, next, signal) =>
      checkKeptRules(held, next, () => listRulesOf(workspace, signal)),
    admitted: async (workspace, credentials) => {
      if (credentials !== cachedCredentials || !(await sendsToPhones())) return false;
      const active = await withEngineAdapter(workspace, (adapter) =>
        adapter.getActiveVersion({ workspaceId: workspace.workspaceId }),
      );
      return (active?.id ?? "main") === "main";
    },
    sync: async (workspace) => {
      await ownerPublicationDependencies.flushCapture(workspace);
      const drained = await activity.pushRecorded(workspace.workspaceId).then(
        () => true,
        () => false,
      );
      return drained && atServerHead(workspace.workspaceId);
    },
    synced: (workspace) => atServerHead(workspace.workspaceId),
    changed: (workspaceId) => notifyRenderer({ workspaceId }),
  });
  void sendsToPhones().then((enabled) => phoneAppSender?.settingChanged(enabled));
  registerOperations(operationBoundary, phoneAppOperations, {
    retryPhoneApp: ({ workspaceId, appRoot }) => void phoneAppSender?.retry(workspaceId, appRoot),
  });
  const undoAcceptedResponse = async (
    workspace: DesktopRendererWorkspaceOperation["workspace"],
    input: AppResponseUndoSelection,
    author?: MomentWriteAuthor,
  ) => {
    await openWorkspaceActivity(workspace);
    const capture = activity.engineCaptureFor(workspace.workspaceId, workspace.rootPath);
    if (!capture) throw new Error("dohc could not open app responses. Restart dohc and try again.");
    return capture.undoAcceptedAppResponse(input, author);
  };
  const ownerResponseDependencies = {
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    remoteForWorkspace,
    currentCredentialGeneration: () => credentialCacheGeneration,
    relayJson: relayShareJsonWithCredentials,
    undoAcceptedResponse: (workspace, input) => undoAcceptedResponse(workspace, input),
  } satisfies Parameters<
    typeof registerOwnerAppResponsesIpc<
      WebContents,
      DesktopRendererWorkspaceOperation["workspace"],
      DesktopRendererWorkspaceOperation
    >
  >[0];
  registerOwnerAppResponsesIpc(ownerResponseDependencies);
  const cliOwnerResponses = createOwnerAppResponsesHandler<
    AgentCaller,
    DesktopRendererWorkspaceOperation["workspace"],
    WorkspaceAuthorityOperation<RegistryEntry, DesktopWorkspaceAuthorityState>
  >({
    ...ownerResponseDependencies,
    withWorkspaceOperation: inAdmittedOperation,
    // The socket names the agent a removal is, with its run and depth.
    undoAcceptedResponse,
  });
  const agentAppResponses: AgentDoors["ownerAppResponses"] = (operation, input, author) =>
    cliOwnerResponses({ key: operation.workspace.workspaceId, operation }, input, author);
  const { handlers: sharedChannelHandlers } = createSharedChannelsIpc<
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation
  >({
    requireEngineCapture,
    assertWritableWorkspace,
    linkedChatStoreFor,
    remoteForWorkspace,
    currentCredentialGeneration: () => credentialCacheGeneration,
    currentCredentials: () => cachedCredentials,
    warmCredentialCache,
    relayShareJsonWithCredentials,
    listWorkspaces,
    updateWorkspaceSharedChannels,
    relayClientForWorkspace,
    projectPendingChatBookmarksAfterPull: projectPendingChatBookmarks,
    normalizeServerUrl,
    acknowledgeWorkspaceShareSkips,
    notifyRenderer,
    unmountShareFolder: ({ workspace, shareId, assertCurrent }) =>
      shareMountCommands.unmount({ workspace, shareId, assertCurrent }),
    mountShareFolder: ({ workspace, shareId, relayUrl, labelHint, assertCurrent }) =>
      shareMountCommands.mount({
        workspace,
        shareCode: buildShareCode({ shareId, relayUrl }),
        ...(labelHint.length > 0 ? { labelHint } : {}),
        assertCurrent,
      }),
    sharesChanged: notifySharesChanged,
    reconcileReceivedShares,
  });
  registerOperations(operationBoundary, sharedChannelOperations, sharedChannelHandlers);

  const agentRunsIpc = createAgentRunsIpc<
    WebContents,
    IpcMainInvokeEvent,
    RegistryEntry,
    DesktopRendererWorkspaceOperation
  >({
    detectAgentTools: async (workspaceRoot: string, signal: AbortSignal) => {
      await loginShellPathRead;
      return detectAgentTools(workspaceRoot, signal, resourcesBasePath());
    },
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    requireEngineCapture,
    linkedChatStoreFor,
    agentDispatchStoreHandleFor,
    assertAgentRunnableWorkspace,
    assertChatRunnerIdle,
    startAgentRunWithWorkspaceActivity,
    agentYouRun: async (agentId) =>
      agentYouRun((await readCachedUserSettingsFile(stateDir())).settings, agentId),
    agentIntegration,
    mcpShareAccessOf,
    mcpConfigFor,
    senderWorkspaceAuthority,
    chatDispatchService,
    assertWritableWorkspace,
    openWorkspaceActivity,
  });
  registerCollectionAutomationsIpc<
    WebContents,
    IpcMainInvokeEvent,
    DesktopRendererWorkspaceOperation
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    sharedViewOf,
    controls: automationControlsFor,
    readText: readWorkspaceTextIfPresent,
    createFile: (event, payload) => workspaceFileMutations.createFile(event, payload),
    writeText: (event, payload) => workspaceFileMutations.writeText(event, payload),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    deletePath: (event, payload) => workspaceFileMutations.deletePath(event, payload),
    watchPress: (workspaceId, claimId, sender) =>
      pressWindows.watch(workspaceId, claimId, sender, null),
    serverRuns,
    relayUnreachable,
    pushRecorded: (workspaceId) =>
      pushRecordedFirst(() => activity.pushRecorded(workspaceId), "a share's checks"),
    rosterForShare: (workspaceId) => shareRosters.forShare(workspaceId),
    incomingWebhookShareStops,
  });

  const buttonsIpc = registerAutomationButtonsIpc<
    WebContents,
    IpcMainInvokeEvent,
    DesktopWorkspaceOperation
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    readText: readWorkspaceTextIfPresent,
    // A file is a record of the nearest Collection folder above it, when
    // its frontmatter id names a record the engine indexed at this path.
    recordAt: async (operation, path) => {
      const found = await withEngineAdapter(operation.workspace, async (engine) => {
        const collections = (await engine.listCollections()).collections
          .map((collection) => collection.path)
          .filter((collection) => path.startsWith(`${collection}/`))
          .sort((left, right) => right.length - left.length);
        const collectionPath = collections[0];
        if (collectionPath === undefined) return null;
        const read = await readWorkspaceTextIfPresent(operation.workspace.rootPath, path);
        const recordId =
          read && !read.truncated
            ? parseCollectionRecordFields(read.text)?.[RECORD_ID_FRONTMATTER_KEY]
            : undefined;
        if (typeof recordId !== "string") return null;
        try {
          const { record } = await engine.getCollectionRecord({
            collectionPath,
            recordId,
            historyLimit: 1,
          });
          return record.path === path ? { collectionPath, record } : null;
        } catch (error) {
          // Not indexed yet, or no longer in this Collection.
          if (error instanceof Error && error.message === RECORD_NOT_FOUND) return null;
          throw error;
        }
      });
      return found ?? null;
    },
    buttonFields: async (operation, collectionPath) => {
      const details = await withEngineAdapter(operation.workspace, (engine) =>
        engine.getCollection({ collectionPath }),
      );
      if (details === null) throw new Error("The workspace engine is not running.");
      return details.schema.fields.flatMap((field) =>
        field.type === "button" ? [field.name] : [],
      );
    },
    describeDataset: (sender, workspaceId, datasetId) =>
      withRendererWorkspaceOperation(
        sender,
        workspaceId,
        "Collection changes stopped because this window changed workspaces.",
        (operation) => describeAutomationDataset(operation, datasetId, buttonDatasetDependencies),
      ),
    pressedBy: pressingPerson,
    inspectionAccount: async () => {
      await credentialSessionCache.warm(() => cloudLogin().credentials());
      return chatShareSessionKey(cachedCredentials);
    },
    joinedByAnotherAccount: (workspaceId) => sharedViewOf(workspaceId)?.writer === "other",
    // A shared view's press goes to the relay it came from, for this
    // person's own grant; the relay checks the grant again.
    relayPress: async (operation, input) => {
      await warmCredentialCache();
      operation.assertCurrent();
      const marker = operation.workspace.shareView;
      // The account can have changed since the button was checked.
      const credentials = receivedShareSignIn(
        isRecordValue(marker) ? marker : {},
        cachedCredentials,
      );
      const generation = credentialCacheGeneration;
      const session =
        "session" in operation
          ? (operation as DesktopRendererWorkspaceOperation).session
          : undefined;
      const retirement = workspaceAuthorities.attachmentRetirementSignal(
        operation.workspace.workspaceId,
        operation.workspace.attachmentId,
      );
      const shareId =
        isRecordValue(marker) && typeof marker.shareId === "string" ? marker.shareId : null;
      if (shareId === null)
        throw new Error("This shared view has lost its share. Open it again with its share code.");
      await automationPressRelay({
        baseUrl: normalizeServerUrl(credentials.relayUrl),
        token: credentials.token,
        fetch: relayShareFetch,
      }).press(shareId, input, {
        isCurrent: () =>
          (session?.isCurrent() ?? true) &&
          !retirement.aborted &&
          credentialCacheGeneration === generation,
        sync: (isCurrent) => noticeStore().sync(isCurrent),
      });
    },
    relayInspect: async (operation, input) => {
      const marker = operation.workspace.shareView;
      await warmCredentialCache();
      const credentials = cachedCredentials;
      const shareId =
        isRecordValue(marker) && typeof marker.shareId === "string" ? marker.shareId : null;
      if (
        !credentials?.relayUrl ||
        !isRecordValue(marker) ||
        shareId === null ||
        shareViewWriterOf(marker, credentials) === "other"
      ) {
        return input.map(() => ({ kind: "unchecked", reason: SHARED_BUTTON_UNCHECKED }));
      }
      return automationPressRelay({
        baseUrl: normalizeServerUrl(credentials.relayUrl),
        token: credentials.token,
        fetch: relayShareFetch,
      }).inspect(shareId, input);
    },
    // A press of a Collection whose move hasn't finished goes to this computer's executor, which refuses it with the button's reason.
    serverCollection: async (operation, datasetId) => {
      const server = await serverCollectionOf(operation.workspace, datasetId, operation.signal);
      return server !== null && "unfinished" in server ? null : server;
    },
    inspectionChanged: (workspaceId, attachmentId) => {
      withWorkspaceAttachment({ workspaceId }, (lease) => {
        if (lease.binding.attachmentId === attachmentId)
          notifyCollectionAutomationsChanged(workspaceId);
      });
    },
    pressWindows,
  });
  clearButtonInspections = buttonsIpc.clearInspections;

  registerOperations(operationBoundary, setAsideDraftOperations, {
    listSetAsideDrafts: () => setAsideDrafts().list(),
    writeSetAsideDraft: ({ key, raw, ifCurrent }) => setAsideDrafts().write(key, raw, ifCurrent),
    removeSetAsideDraft: ({ key, ifCurrent }) => setAsideDrafts().remove(key, ifCurrent),
    moveSetAsideDrafts: ({ workspaceId, changes }) => setAsideDrafts().move(workspaceId, changes),
  });

  registerOperations(operationBoundary, liveDraftRecoveryOperations, {
    typingRecovery: async (input, { operation }) => {
      operation.assertCurrent();
      let result: TypingCopyResult | undefined;
      if (input.action === "dismiss") {
        dismissedTypingCheckpoints.add(`${operation.workspace.workspaceId}:${input.checkpointId}`);
      } else if (input.action === "copy" || input.action === "discard") {
        result = await actOnTypingCopy({
          directory: join(stateDir(), "live-draft-recovery"),
          workspaceId: operation.workspace.workspaceId,
          checkpointId: input.checkpointId,
          action: input.action,
          assertCurrent: () => operation.assertCurrent(),
          copyText: (text) => clipboard.writeText(text),
          recovered: () =>
            importedTypingCheckpoints.get(
              `${operation.workspace.workspaceId}:${input.checkpointId}`,
            ),
        });
        if (result.outcome !== "copied")
          typingRecoveryFailures
            .get(operation.workspace.workspaceId)
            ?.delete("import:" + input.checkpointId);
        notifyRenderer({ workspaceId: operation.workspace.workspaceId });
      } else if (input.action !== "read")
        await flushTypingCheckpoints(operation.workspace.workspaceId);
      if (input.action === "retry") await recoverOutageTyping(operation.workspace);
      operation.assertCurrent();
      return {
        failures: [
          ...(typingRecoveryFailures.get(operation.workspace.workspaceId)?.values() ?? []),
        ].filter(
          (failure) =>
            !failure.checkpointId ||
            !dismissedTypingCheckpoints.has(
              `${operation.workspace.workspaceId}:${failure.checkpointId}`,
            ),
        ),
        ...result,
      };
    },
    listLiveDraftRecovery: (input, { operation }) => {
      operation.assertCurrent();
      return listLiveDraftRecovery(join(stateDir(), "live-draft-recovery"), input.workspaceId);
    },
    discardLiveDraftRecovery: async (input, { event, operation }) => {
      operation.assertCurrent();
      if (
        desktopWindows.workspaceWindows
          .allLive()
          .some(
            (window) =>
              window.webContents !== event.sender &&
              windowShowsWorkspace(
                rendererWorkspaceSessions.current(window.webContents),
                input.workspaceId,
                workspaceAuthorities,
              ),
          )
      )
        throw new Error(
          "Close the other window for this workspace, then dismiss this draft again.",
        );
      return removeLiveDraftCopies(
        join(stateDir(), "live-draft-recovery"),
        operation.workspace.workspaceId,
        input.objectId,
        input.snapshotSha256,
        Math.min(input.discardedAtMs, Date.now()),
        input.path,
        input.recordId,
      );
    },
  });

  retryStopAndRestoreReleases = registerStopAndRestoreIpc<
    WebContents,
    IpcMainInvokeEvent,
    DesktopRendererWorkspaceOperation["workspace"],
    DesktopRendererWorkspaceOperation,
    CloudSessionCredentials
  >({
    hasOtherWorkspaceWindow: (sender, workspaceId) =>
      desktopWindows.workspaceWindows
        .allLive()
        .some(
          (window) =>
            window.webContents !== sender &&
            windowShowsWorkspace(
              rendererWorkspaceSessions.current(window.webContents),
              workspaceId,
              workspaceAuthorities,
            ),
        ),
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    remoteForWorkspace,
    currentCredentialGeneration: () => credentialCacheGeneration,
    relayJson: (credentials, path, init) => relayShareJsonWithCredentials(credentials, path, init),
    endLink: async (credentials, path, init) =>
      (
        await relayShareJsonWithCredentials<unknown>(credentials, path, init, {
          retainDependentSetConflict: true,
        })
      ).kind === "success"
        ? "ended"
        : "dependents-changed",
    sharesChanged: notifySharesChanged,
    requireEngineCapture: (workspaceId) => requireEngineCapture(workspaceId, "History"),
    localPerson,
    stopLiveEditing: async (operation, path, objectId) => {
      const release = watchReleaseOutsideFile(ownerLiveDocumentDependencies.ownerLiveStop);
      const actions = createOwnerLiveDocumentActions<
        DesktopRendererWorkspaceOperation["workspace"],
        DesktopRendererWorkspaceOperation
      >({
        ...ownerLiveDocumentDependencies,
        ownerLiveStop: release.ownerLiveStop,
      });
      const workspaceId = operation.workspace.workspaceId;
      const document = await ownerLiveDocumentDependencies.liveDocument(operation.workspace, {
        path,
      });
      operation.assertCurrent();
      // Only the page Stop and restore found at this path.
      if (document?.objectId !== objectId)
        throw new Error(`"${path}" changed. Check where it stands now, then try again.`);
      const result = release.answer(await actions.stop({ workspaceId, path, objectId }, operation));
      sendRendererActivity({ workspaceId, liveDocumentStopped: objectId });
      return result;
    },
    queuePull: (workspaceId) => activity.queueCloudPull(workspaceId),
    syncNow: (workspaceId) => activity.syncNow(workspaceId),
    deletePath: (event, payload) => workspaceFileMutations.deletePath(event, payload),
    notifyRenderer,
    assertOriginalWorkspace: (workspace) => {
      if (shareViewIsPresent(workspace.shareView))
        throw new Error("Only the original workspace has shares to stop.");
    },
    serverRuns,
    currentAutomations: collectionAutomationsOf,
    canReleaseRuns: (workspaceId) =>
      findWorkspace(workspaceId)?.remote !== undefined && !!cachedCredentials?.relayUrl,
  }).retryServerReleases;

  const shareProposalsIpc = createShareProposalsIpc<DesktopRendererWorkspaceOperation>({
    warmCredentialCache,
    withWorkspaceAuthority: (workspaceId, work) =>
      workspaceAuthorities.withAuthority(workspaceId, (lease) =>
        work({
          get workspace() {
            return canonicalWorkspaceFor(lease);
          },
          assertCurrent: () => lease.assertCurrent(),
        }),
      ),
    reportDirectWrites: shareDirectWriteDelivery.report,
    automationDefinitionsChanged: (workspaceId) => {
      notifyCollectionAutomationsChanged(workspaceId);
      notifyRenderer({ workspaceId });
    },
    currentCredentials: () => cachedCredentials,
    currentCredentialGeneration: () => credentialCacheGeneration,
    normalizeServerUrl,
    isRecordValue,
    readOwnedWorkspaceTextFor,
    activity,
    listShareProposals,
    readShareProposal,
    readShareProposalOp,
    settleShareProposal,
    listMyShareProposals,
    withdrawShareProposal,
    sendShareProposal,
    collectionName: async (operation, datasetId) => {
      const data = await datasetDependencies.dataForWorkspace(
        operation.workspace,
        operation.signal,
      );
      try {
        const { active, revision } = await data.approvedArtifacts(datasetId);
        return active ? revision.definition.name : null;
      } catch (error) {
        if (collectionNotSetUp(error)) return null;
        throw error;
      }
    },
    withStaleSensitiveWorkspaceOperation,
    shareViewFiles,
    receivedShareEngine,
  });
  shareDirectWrites = shareProposalsIpc;
  registerOperations(operationBoundary, shareProposalOperations, shareProposalsIpc.handlers);

  // A joined copy the engine closed for its access: main holds its sessions,
  // asks the engine to rebuild it with no workspace open, and reopens it.
  const shareViewRebuildEngine = async (
    method: string,
    params: Record<string, JsonValue>,
  ): Promise<JsonValue> => {
    await desktopEngine.startup;
    const client = desktopEngine.daemon?.currentClient();
    if (!(client instanceof EngineClient)) throw new Error("the engine is not running");
    return (await client.sendRequest({ id: 0, method, params })).result;
  };
  const shareViewRebuildRelay = (workspaceId: string) => {
    const view = requireWorkspace(workspaceId).shareView,
      credentials = cachedCredentials;
    if (
      !view ||
      !credentials?.relayUrl ||
      credentials.userId !== view.recipientUserId ||
      (view.relayUrl && !relayUrlsMatch(credentials.relayUrl, view.relayUrl))
    ) {
      throw new Error("sign in to the account that joined this workspace");
    }
    return { view, relay: { baseUrl: credentials.relayUrl, token: credentials.token } };
  };
  const shareViewRebuilds = createShareViewRebuilds<ListedReach>({
    hold: async (workspaceId) => {
      const reopen = activity.listOpenWorkspaceIds().includes(workspaceId);
      await holdShareViewCopy(workspaceId, {
        sessions: requireEngineSessions(),
        closeActivity: (ignoreFailure) =>
          closeDispatchRunActivity(requireWorkspace(workspaceId), {
            notifyRenderer: false,
            ignoreFailure,
          }),
        // Each joined live page keeps its unsent edits as a draft before it
        // closes, and the rebuild saves those drafts. A copy with no window
        // attached has no pages open.
        closeLivePages: async () => {
          let attachment: symbol | undefined;
          try {
            attachment = workspaceAuthorities.currentBinding(workspaceId).attachmentId;
          } catch {
            /* Not attached. */
          }
          if (attachment)
            await closeLivePages(() => engineYDocSessionIpc.retireAuthority(attachment));
        },
      });
      return { reopen };
    },
    release: async (workspaceId, reopen) => {
      requireEngineSessions().releaseRebuildHold(workspaceId);
      if (reopen) await openWorkspaceActivity(requireWorkspace(workspaceId));
    },
    readReach: async (workspaceId) => {
      await warmCredentialCache();
      const { view, relay } = shareViewRebuildRelay(workspaceId);
      return fetchShareViewReach({ relay, shareId: view.shareId });
    },
    rebuild: async (workspaceId, rebuildId, reach) => {
      const { view, relay } = shareViewRebuildRelay(workspaceId);
      const selector = recordedShareSelector(view.grantedSelector);
      if (selector?.wholeWorkspace !== true) throw new Error("this workspace's record is damaged");
      // The rebuild saves each draft a live page kept in the recovery folder.
      const liveDrafts = (
        await listLiveDraftRecovery(join(stateDir(), "live-draft-recovery"), workspaceId)
      ).map(({ recordId, path, text }) => ({ recordId, path, text }));
      return parseShareViewRebuildAnswer(
        await shareViewRebuildEngine("share.view.rebuild", {
          rootDir: requireWorkspace(workspaceId).rootPath,
          workspaceId,
          rebuildId,
          shareId: view.shareId,
          grantedSelector: engineGrantedSelector(selector, reach) as unknown as JsonValue,
          relay: relayOpenConfiguration(relay) as JsonValue,
          liveDrafts,
        }),
        reach,
      );
    },
    finish: (workspaceId, rebuildId, savedDrafts) =>
      finishRebuildDrafts(join(stateDir(), "live-draft-recovery"), workspaceId, async () => {
        await shareViewRebuildEngine("share.view.rebuildFinish", {
          rootDir: requireWorkspace(workspaceId).rootPath,
          rebuildId,
        });
        return savedDrafts;
      }),
    // Stores the reach the copy was built under, and the folder that holds
    // what it saved for its notice, in the same write that opens the copy.
    install: async (workspaceId, rebuildId, result) => {
      const view = findWorkspace(workspaceId)?.shareView;
      if (view?.rebuild?.rebuildId !== rebuildId) return;
      const { rebuild: _rebuilt, ...rest } = view;
      const next = {
        ...rest,
        ...(result
          ? { reach: result.reach, ...(result.recovered ? { accessSaved: result.recovered } : {}) }
          : {}),
      };
      // The refresh after the rebuild records the identity and clears the mark.
      if (membershipWaitsToSend(rest, next)) next.editingNotReady = true;
      await setWorkspaceShareView(workspaceId, next);
    },
    notice: (workspaceId, notice) => {
      const view = findWorkspace(workspaceId)?.shareView;
      if (!view?.rebuild) return;
      const stopped = shareViewRebuildStop(notice);
      if (!stopped && !view.rebuild.stopped) return;
      void setWorkspaceShareView(workspaceId, {
        ...view,
        rebuild: { rebuildId: view.rebuild.rebuildId, ...(stopped ? { stopped } : {}) },
      })
        .then(() => notifyRenderer({ workspaceId, summaryChanged: true }))
        .catch((error: unknown) => console.error("[desktop] joined copy rebuild state:", error));
    },
    classify: classifyShareViewRebuildError,
    sleep: (ms) =>
      new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }),
  });

  const sharedViews = registerSharedViewsIpcHandlers<
    WebContents,
    IpcMainInvokeEvent,
    DesktopRendererWorkspaceOperation,
    DesktopWorkspaceAuthorityLease
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    loadAndCacheCurrentCredentials,
    warmCredentialCache,
    currentCredentials: () => cachedCredentials,
    currentCredentialGeneration: () => credentialCacheGeneration,
    currentRendererSession: (sender) => rendererWorkspaceSessions.current(sender),
    onSenderClosed: (sender, close) => {
      sender.once("destroyed", close);
      return () => {
        sender.removeListener("destroyed", close);
      };
    },
    engineDaemonStartup: () => desktopEngine.startup,
    fetchShareViewInfo,
    fetchShareViewAccess,
    readLinkedRoom,
    followLinkedRoom: (workspaceId, wait, signal) =>
      linkedRoomSync.follow(workspaceId, wait, (end) => readLinkedRoom(workspaceId, end), signal),
    currentCredentialLifetime: () => ownerDeliveryCredentialLifetime.signal,
    sendLinkedRoomPosts: linkedRoomSync.send,
    moveReceivedWidgets: moveWidgetsInShare,
    fetchShareViewReach,
    probeShareViewLog,
    usableRoot,
    confirmNewWorkspaceFolder,
    readdir,
    mkdir,
    createJoinedWorkspace,
    setWorkspaceShareView,
    refreshNativeWorkspaceSurfaces,
    workspaceAuthorities,
    canonicalWorkspaceFor,
    withStaleSensitiveWorkspaceOperation,
    shareViewFiles,
    receivedShareEngine,
    openWorkspaceActivity,
    requireWorkspace,
    listWorkspaces,
    notifyRenderer,
    syncNotices: (isCurrent) => noticeStore().sync(isCurrent),
    recordShareViewStoreRefusal: activity.recordShareViewStoreRefusal,
    recheckRemovedShares,
    showsLive: (attachmentId, path) => engineYDocSessionIpc.showsLive(attachmentId, path),
    rebuildShareView: (workspaceId, rebuildId) => shareViewRebuilds.run(workspaceId, rebuildId),
    readShareViewRebuild: async (workspaceId) => {
      const status = await shareViewRebuildEngine("share.view.rebuildStatus", {
        rootDir: requireWorkspace(workspaceId).rootPath,
      });
      const { rebuildId, phase } = (status ?? {}) as { rebuildId?: unknown; phase?: unknown };
      return typeof rebuildId === "string" && typeof phase === "string"
        ? { rebuildId, phase }
        : null;
    },
    // A retried finish has lost the rebuild's answer, so it takes the saved
    // drafts to delete from the engine's.
    finishShareViewRebuild: (workspaceId, rebuildId) =>
      finishRebuildDrafts(join(stateDir(), "live-draft-recovery"), workspaceId, async () => {
        const finished = await shareViewRebuildEngine("share.view.rebuildFinish", {
          rootDir: requireWorkspace(workspaceId).rootPath,
          rebuildId,
        });
        return isRecordValue(finished) && Array.isArray(finished.savedDrafts)
          ? finished.savedDrafts
          : [];
      }),
  });
  // Rebuilds a restart stopped, and any whose id never reached the record.
  void desktopEngine.startup
    .then(() => sharedViews.resumeRebuilds())
    .catch((error: unknown) => console.error("[desktop] joined copy rebuild resume:", error));

  // ---- Share mounts ----
  // The receive side materialized inside a host workspace: the share's
  // filtered files arrive under shared-with-me/<label>/ as ordinary
  // read-only files (agent-readable through normal tools). The mount's pull
  // state lives in its own nested .dohc (invisible to the host tree), and
  // the host's capture/search/relay-push already exclude shared-with-me via
  // the effective-policy floor — mounted content cannot leak into the
  // host's history or its synced copy.

  registerOperations(
    operationBoundary,
    shareMountOperations,
    createShareMountIpcHandlers({
      assertWritableWorkspace,
      commands: shareMountCommands,
    }),
  );

  registerDesktopDatabaseIpcHandlers<
    WebContents,
    IpcMainInvokeEvent,
    DesktopWorkspaceOperation["workspace"]
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withRendererWorkspaceOperation,
    assertWritableWorkspace,
    shareViewFiles,
    workerDatabaseReader,
    editWorkspaceDatabaseInWorker,
    deleteDatabaseImport: async (operation, path, markChanged, admit) =>
      deleteWorkspacePathByHand(
        { workspace: operation.workspace, assertCurrent: () => operation.signal.throwIfAborted() },
        path,
        await localPerson(),
        {
          capture: activity.engineCaptureFor(
            operation.workspace.workspaceId,
            operation.workspace.rootPath,
          ),
          requestId: randomUUID(),
          trashItem: (path) => shell.trashItem(path),
          markChanged,
          admit,
          markDeleted: (path) =>
            engineYDocSessionIpc
              .fileMutationPort()
              .markDeletedUnderPath(operation.workspace.attachmentId, path),
          // Undo of an import this session made, unchanged since: removing it
          // leaves every version as it was before the import.
          confirmNotVersioned: true,
        },
      ),
  });

  const siteIpcHandlers = createSitesIpcHandlers({
    authority: senderWorkspaceAuthority,
    catalog: ownedSiteCatalog,
    withVersionLock: withActiveVersionLock,
  });
  handleIpc(CHANNELS.listSites, siteIpcHandlers.listSites);
  handleIpc(CHANNELS.getSitePackage, siteIpcHandlers.getSitePackage);

  registerOperations(operationBoundary, oldWindowOperations, {
    readOldWindowState: (_input, { event }) => oldWindows.read(event.sender),
    goToWorkspaceWindow: (_input, { event }) => oldWindows.goTo(event.sender),
  });

  const indexingImports = new Map<string, ReturnType<typeof captureNow>>();
  registerOperations(operationBoundary, workLinkOperations, {
    makeMessageLink: async ({ workspaceId, messageId }, { operation }) => {
      const entry = findWorkspace(workspaceId);
      if (!entry) return null;
      const url = await workLinks.messageLink(entry, () =>
        withEngineAdapter(
          operation.workspace,
          async (adapter) =>
            (
              await adapter.makeWorkReference({
                workspaceId,
                target: { kind: "message", messageId },
                signal: operation.signal,
              })
            ).reference,
        ),
      );
      return url === null ? null : { url };
    },
    resolveWorkLink: async ({ workspaceId, url }) => {
      const link = parseWorkLinkUrl(url);
      return link ? await workLinks.resolve(link, workspaceId) : null;
    },
    listLargeFiles: async (_input, { operation }) => {
      if (shareViewIsPresent(operation.workspace.shareView)) return { paths: [] };
      const found = await withEngineAdapter(operation.workspace, (adapter) => adapter.largeFiles());
      return { paths: found?.paths ?? [] };
    },
    makeWorkReference: async ({ workspaceId, target }, { event, operation }) => {
      if (shareViewIsPresent(operation.workspace.shareView))
        throw new Error("Make links in the owning workspace.");
      // Leaving the workspace in this window stops it, even while another window keeps it open.
      const signal = AbortSignal.any([operation.signal, operation.session.signal]);
      const make = () =>
        makeFolderReference(target, {
          make: async (input) => {
            const result = await withEngineAdapter(
              operation.workspace,
              (adapter) => adapter.makeWorkReference({ workspaceId, target: input, signal }),
              signal,
            );
            if (!result) throw new Error("The workspace engine is not running.");
            return result.reference;
          },
          describe: async (datasetPath, expectedDatasetId) => {
            const result = await agentDataset(
              operation,
              { action: "describe", workspaceId, datasetPath, expectedDatasetId },
              null,
            );
            return result.kind === "description" ? result.dataset : null;
          },
        });
      // No scan takes in a file too large to sync, so placing it does.
      if (target.kind === "file") {
        const { path } = target;
        const bytes = await noteFileBytes(operation.workspace.rootPath, path);
        if (bytes !== null)
          await largeFiles.keep(operation.workspace, { path, bytes }, event.sender, signal);
        signal.throwIfAborted();
      }
      // One capture scan serves every item of a drop.
      const made = await makeAfterCapture(target, make, async () => {
        const { workspace } = operation;
        let indexing = indexingImports.get(workspace.rootPath);
        if (!indexing) {
          indexing = captureNow(workspace).finally(() =>
            indexingImports.delete(workspace.rootPath),
          );
          indexingImports.set(workspace.rootPath, indexing);
        }
        const captured = await indexing;
        signal.throwIfAborted();
        return captured;
      });
      if (!made) throw new Error("This item could not be found. Reopen it and try again.");
      return made.reference;
    },
  });

  registerOpenWorkspaceIpcHandler<
    WebContents,
    IpcMainInvokeEvent,
    DesktopWorkspaceOperation["workspace"],
    DesktopWorkspaceOperation
  >({
    registerHandler: handleIpc,
    assertTrustedSender,
    withPhysicalWorkspaceOperation,
    rendererWorkspaceSessions,
    setPreferredWorkspaceId: (workspaceId, sender) => {
      desktopWindows.setPreferredWorkspaceId(workspaceId, sender);
    },
    markWorkspaceOpened,
    workspaceShown: (workspaceId, sender) => {
      workspaceFileOpens.shown(sender, workspaceId);
      workLinkOpens.shown(sender, workspaceId);
      oldWindows.notify();
      refreshApplicationMenuOffers();
    },
    syncStatusWithOwnedProjection,
    openWorkspaceActivity: async (operation) => {
      // A root macOS refuses would open with every file and engine call failing.
      await assertRootNotPrivacyDenied(operation.workspace.rootPath);
      return openWorkspaceActivityForOperation(operation, {}, ensureWorkspaceActivityOpen);
    },
  });

  // Named versions. Every handler resolves the workspace through
  // requireWorkspace (renderer identity is never trusted) and is gated on the
  // engine capture being attached.

  registerOperations(
    operationBoundary,
    workspaceVersionOperations,
    workspaceVersionHandlers({
      requireEngineCapture,
      activity,
      // A change here can change which notes wait for the server.
      notifyRenderer: (target) => {
        notifyRenderer(target);
        ownerPendingShare.refresh(target.workspaceId);
      },
      localPerson,
      neverShared: async (workspaceId) => {
        const workspace = requireWorkspace(workspaceId);
        return provedNeverShared(workspace, () =>
          withEngineAdapter(workspace, (adapter) => adapter.remoteChangesApplied()).catch(
            () => null,
          ),
        );
      },
      authorNames: (workspaceId, event: IpcMainInvokeEvent) =>
        workspaceEngineIpc.authorNames(workspaceId, event.sender, () => []),
      onRefusalsChanged: notifyNoticesChanged,
      windowOf: ({ sender }: IpcMainInvokeEvent) => sender.id,
      versions: workspaceVersions,
    }),
    rendererUsage.version,
  );
  registerOperations(
    operationBoundary,
    protectedCopyOperations,
    protectedCopyHandlers({
      requireEngineCapture,
      activity,
      notifyRenderer: (target) => {
        notifyRenderer(target);
        ownerPendingShare.refresh(target.workspaceId);
      },
    }),
  );
  const inboxHandlers = createInboxIpcHandlers({
    localPerson,
    hostFor: inboxHostForOperation,
  });
  registerOperations(operationBoundary, inboxReadOperations, inboxHandlers.reads);
  registerOperations(operationBoundary, inboxWriteOperations, inboxHandlers.writes);

  workspaceEngineIpc.registerHistory();

  registerChatsIpcHandlers<WebContents, IpcMainInvokeEvent, DesktopRendererWorkspaceOperation>({
    registerHandler: handleIpc,
    assertTrustedSender,
    chatScope,
    requireEngineCapture,
    linkedChatStoreFor,
    chatWrites,
    stateDir,
    assertWritableWorkspace,
    warmCredentialCache,
    localUserId,
    localInstallationId,
    currentCredentials: () => cachedCredentials,
    chatRelayIdentityFor,
    readWorkspace: findWorkspace,
    roomHome,
    roomPostDelivery: (workspaceId, messageId) => linkedRoomSync.delivery(workspaceId, messageId),
    roomDeliveryChanges: (workspaceId) => linkedRoomSync.deliveryChanges(workspaceId),
    ownerOnlyThreads,
    currentCredentialGeneration: () => credentialCacheGeneration,
    syncWorkspaceSharedChannels,
    syncSharedChannelsForChatTarget,
    chatLinks: workspaceChatLinks,
    syncRendererWorkspaceSharedChannels,
    withRendererWorkspaceOperation,
    resolveEngineFiles,
    activity,
    desktopChatBookmarks,
    notifyRenderer,
    automationCollectionOf: (workspaceId) => {
      const executor = collectionAutomationsOf(workspaceId);
      return (automationId) => executor?.locate(automationId)?.collectionPath ?? null;
    },
    ensureGroupFolder: async (workspace, folderPath) => {
      await createFolder(workspace.rootPath, folderPath);
    },
    rememberRunModel: runModels.remember,
    liveRunForWorkspace: (workspaceId) =>
      withWorkspaceAttachment({ workspaceId }, (lease) => {
        const run = workspaceActivity.agentRun(lease.state.activity);
        return run?.threadId &&
          run.dispatch !== "self-test" &&
          !recentAgentWork.hasEnded(workspaceId, run.agentRunId)
          ? { runId: run.agentRunId, threadId: run.threadId }
          : null;
      }) ?? null,
    recentAgentWork: recentAgentWork.list,
    forwardedThreadIds: (workspaceId) =>
      agentThreads()
        .lines(workspaceId)
        .filter(({ state, uncheckedSinceMs }) => state === "working" && !uncheckedSinceMs)
        .map(({ chatThreadId }) => chatThreadId),
    waitingThreadIds: (workspaceId) =>
      agentThreads()
        .lines(workspaceId)
        .filter(({ threadWaiting, uncheckedSinceMs }) => threadWaiting && !uncheckedSinceMs)
        .map(({ chatThreadId }) => chatThreadId),
    subscribeChatWrites,
  });

  agentRunsIpc.registerChatRunRecords();

  registerPresenceIpcHandlers<IpcMainInvokeEvent>({
    registerHandler: handleIpc,
    assertTrustedSender,
    rendererWorkspaceSessions,
  });

  workspaceEngineIpc.registerStatusAndRepair();

  agentRunsIpc.registerAgentRuns();

  registerOperations(operationBoundary, settingsOperations, settingsIpc);
  // The settings file applies when saved. The watch lasts as long as main.
  settingsIpc.watchUserSettingsFile();

  windowIpc.registerWindowControls();

  registerOperations(operationBoundary, collectionCopiesLeftOperations, {
    readCollectionCopiesLeft: () => ownerDatasetCopies.leftover(),
    removeCollectionCopiesLeft: async () => {
      await ownerDatasetCopies
        .removeLeftover()
        .catch((error) => console.error("Collection copy cleanup failed", error));
      return ownerDatasetCopies.leftover();
    },
  });

  registerOperations(
    operationBoundary,
    crashReportOperations,
    {
      readCrashReport: () => crashReports.read(),
      dismissCrashReport: async ({ through }) => {
        crashReports.dismiss(through);
        await crashReportPreview.remove();
      },
      markCrashReportRead: ({ through }) => {
        crashReports.markRead(through);
      },
      // The renderer only opens the dialog. The answer comes from the person.
      sendCrashReport: async (_input, { event }) => ({
        sent: await crashReports.send(async (request) => {
          try {
            return await confirmCrashReportSend(
              {
                showMessageBox: (options) =>
                  showMessageBox(options, BrowserWindow.fromWebContents(event.sender)),
                openText: async (text) => await crashReportPreview.show(text),
              },
              request,
            );
          } finally {
            // The preview goes when the dialog ends, whatever the answer.
            await crashReportPreview.remove();
          }
        }),
      }),
    },
    rendererUsage.crash,
  );

  registerOperations(operationBoundary, reportingOperations, {
    readDiagnostics: async () => ({
      text: await currentDiagnostics(),
      available: telemetry.available,
    }),
    // Main asks where, and writes the text it builds itself.
    saveDiagnostics: async (_input, { event }) => ({
      saved: await saveDiagnostics(
        {
          showSaveDialog: async (options) => {
            const window = BrowserWindow.fromWebContents(event.sender);
            return window
              ? await dialog.showSaveDialog(window, options)
              : await dialog.showSaveDialog(options);
          },
          writeFile: (path, text) => writeFile(path, text, "utf8"),
          defaultPath: join(app.getPath("documents"), "dohc-diagnostics.txt"),
        },
        await currentDiagnostics(),
      ),
    }),
    // The settings file decides, not the window, and is read here so a
    // window that asks early still gets the saved switches.
    readReportsNotice: async () => telemetry.noticeDue(await readPrivacy()),
    acknowledgeReportsNotice: (shown) => telemetry.acknowledgeNotice(shown),
    reportRendererError: ({ origin, error }) => {
      telemetry.reportError({ kind: "renderer", origin, error });
    },
  });

  registerOperations(
    operationBoundary,
    usageRecordOperations,
    usageRecordHandlers({
      store: () => usageStore,
      file: () => join(stateDir(), USAGE_SNAPSHOT_NAME),
      coverage: DESKTOP_USAGE_COVERAGE,
    }),
  );

  registerOperations(
    operationBoundary,
    workspaceSearchOperations,
    workspaceSearchHandlers<IpcMainInvokeEvent, RegistryEntry & { readonly attachmentId: symbol }>({
      withWorkspaceOperation: (event, workspaceId, work) =>
        withRendererWorkspaceOperation(
          event.sender,
          workspaceId,
          "Search stopped because this window changed workspaces. Search the open workspace instead.",
          async (operation) => {
            await openWorkspaceActivityForOperation(operation, {}, ensureWorkspaceActivityOpen);
            operation.assertCurrent();
            return work({
              workspace: operation.workspace,
              attachmentId: operation.workspace.attachmentId,
              signal: operation.signal,
              isCurrent: operation.isCurrent,
            });
          },
        ),
      authorizeCancel: (event) => rendererWorkspaceSessions.current(event.sender) !== undefined,
      owner: workspaceSearchOwner,
      onActivityError: (error) => {
        console.error("[desktop] workspace search activity:", error);
      },
    }),
  );

  registerOperations(
    operationBoundary,
    scheduleHostOperations,
    scheduleHostHandlers<WebContents, IpcMainInvokeEvent>({
      currentRendererSession: (sender) => rendererWorkspaceSessions.current(sender),
      scheduleHostState,
    }),
  );

  registerOperations(
    operationBoundary,
    workspaceSecretsOperations,
    workspaceSecretsHandlers<WebContents, IpcMainInvokeEvent>({
      currentRendererSession: (sender) => rendererWorkspaceSessions.current(sender),
      listWorkspaceSecrets: (workspaceId) => workspaceSecretsState(workspaceId),
      setWorkspaceSecret: (workspaceId, secret) =>
        changeWorkspaceSecrets(workspaceId, { kind: "set", secret }),
      deleteWorkspaceSecret: (workspaceId, name) =>
        changeWorkspaceSecrets(workspaceId, { kind: "delete", name }),
      clearLocalWorkspaceSecrets: (workspaceId) =>
        changeWorkspaceSecrets(workspaceId, { kind: "clear-local" }),
      copyLocalWorkspaceSecretsToServer: (workspaceId, input) =>
        copyLocalWorkspaceSecretsToServer(workspaceId, input),
    }),
  );

  registerOperations(
    operationBoundary,
    incomingWebhooksOperations,
    incomingWebhooksHandlers<WebContents, IpcMainInvokeEvent>({
      currentRendererSession: (sender) => rendererWorkspaceSessions.current(sender),
      listIncomingWebhooks: (workspaceId) => listIncomingWebhooksState(workspaceId),
      createIncomingWebhook: (workspaceId, input) => createIncomingWebhookState(workspaceId, input),
      updateIncomingWebhook: (workspaceId, input) => updateIncomingWebhookState(workspaceId, input),
      rotateIncomingWebhook: (workspaceId, webhookId) =>
        rotateIncomingWebhookState(workspaceId, webhookId),
      deleteIncomingWebhook: async (workspaceId, webhookId) =>
        (await deleteIncomingWebhookState(workspaceId, webhookId)).state,
    }),
  );

  registerOperations(operationBoundary, chatDispatchNoticeOperations, {
    registerChatDispatchNotices: (input) => chatDispatchNotices.register(input.workspaceId),
    dismissChatDispatchNotice: (input) => chatDispatchNotices.dismiss(input.workspaceId, input.id),
    retryChatWakes: ({ workspaceId }) => {
      chatWakes.retry();
      cachedAgentThreads?.retry(workspaceId);
    },
  });

  // One wait for the person's answer in T3 Code at a time.
  let allowingT3Code: AbortController | null = null;
  const agentThreadChanges = createAgentThreadChanges({
    agents: async () => listAgents((await readCachedUserSettingsFile(stateDir())).settings),
    changeAgent: settingsIpc.changeAgent,
    threads: {
      setAside: (workspaceId, agent) => agentThreads().setAside(workspaceId, agent),
      tellOfWorkspace: (workspaceId, agent) => agentThreads().tellOfWorkspace(workspaceId, agent),
      change: (workspaceId, agent) => agentThreads().change(workspaceId, agent),
    },
  });
  const t3CodeConnectionState = async () => ({
    available: !!(await readT3CodeAddress(join(homedir(), ".t3")).catch(() => null)),
    canKeep: t3Code().canKeep(),
    signedInUntilMs: await t3Code().signedInUntil(),
    access: await t3Code().access(),
    canAllowHere: t3Code().canAllowHere(),
  });
  // The thread of an agent that serves the workspace a window has open. A
  // window names the agent, and never the thread.
  const agentThreadFor = async (workspaceId: string, agentId: string): Promise<string> => {
    const { settings } = await readCachedUserSettingsFile(stateDir());
    const agent = forwardingAgents(settings, workspaceId).find(({ id }) => id === agentId);
    if (!agent) throw new Error("This agent has no thread for this workspace.");
    return agent.thread.id;
  };
  // An agent with a thread that serves the workspace a window has open,
  // whether it is on or off, for the agent's own page in Settings.
  const agentWithThreadFor = async (workspaceId: string, agentId: string) => {
    const { settings } = await readCachedUserSettingsFile(stateDir());
    const agent = listAgents(settings).find(({ id }) => id === agentId);
    if (!agent?.thread || !agent.workspaces?.includes(workspaceId))
      throw new Error("This agent has no thread for this workspace.");
    return { ...agent, thread: agent.thread };
  };
  registerOperations(operationBoundary, agentThreadOperations, {
    ...canvasThreads().handlers,
    readAgentThreadLines: ({ workspaceId }) => agentThreadLinesOf(workspaceId),
    readWaitingAgentQuestions: ({ workspaceId }) => threadWaits().read(workspaceId),
    // An agent that is off still has its thread, and its page opens it.
    openAgentThread: async ({ workspaceId, agentId }) => {
      const agent = await agentWithThreadFor(workspaceId, agentId);
      await shell.openExternal(await t3Code().threadLink(agent.thread.id));
    },
    readAgentThreadQuestion: async ({ workspaceId, agentId, requestId }) =>
      t3Code().question(await agentThreadFor(workspaceId, agentId), requestId),
    answerAgentThreadQuestion: async ({ workspaceId, agentId, requestId, answers }) => {
      const status = await t3Code().answer(
        await agentThreadFor(workspaceId, agentId),
        requestId,
        answers,
      );
      // The thread goes on, or someone answered first: the line is looked at again now.
      agentThreads().look(workspaceId);
      threadWaits().answered(requestId, status);
      return { status };
    },
    readT3CodeConnection: t3CodeConnectionState,
    allowDohcInT3Code: async ({ access }) => {
      allowingT3Code?.abort();
      const allowing = (allowingT3Code = new AbortController());
      try {
        await t3Code().signIn({
          open: (url) => shell.openExternal(url),
          signal: allowing.signal,
          access,
        });
      } catch (error) {
        // The window offers T3 Code's page after this failure, and after no other.
        if (error instanceof T3CodeError && error.problem === T3_CODE_CANNOT_ALLOW_HERE)
          Reflect.set(error, "wireCode", T3_CODE_CANNOT_ALLOW_HERE);
        throw error;
      } finally {
        if (allowingT3Code === allowing) allowingT3Code = null;
      }
      void threadWaits().look();
      return t3CodeConnectionState();
    },
    cancelAllowDohcInT3Code: () => {
      allowingT3Code?.abort();
    },
    listT3CodeProjects: async () => ({ projects: await t3Code().projects() }),
    listT3CodeModels: async () => ({ providers: await t3Code().models() }),
    listT3CodeThreads: async (input) => {
      const page = await t3Code().threads(input);
      return {
        threads: page.threads.map(({ id, title, status, updatedAt }) => ({
          id,
          title,
          status,
          updatedAt,
        })),
        nextCursor: page.nextCursor,
      };
    },
    startT3CodeThread: async (input) => ({ threadId: (await t3Code().startThread(input)).id }),
    readAgentThread: async ({ workspaceId, agentId }) => {
      const agent = await agentWithThreadFor(workspaceId, agentId);
      const threadId = agent.thread.id;
      try {
        const { title, closed } = await t3Code().thread(threadId);
        return { threadId, title, closed };
      } catch (error) {
        // Said with the thread it is about, which a thrown error could not be.
        if (error instanceof T3CodeError) return { threadId, problem: error.message };
        throw error;
      }
    },
    // Each change is refused once the window shows another workspace, so the
    // answer the window gets then, that nothing changed, is true.
    changeAgentThread: ({ workspaceId, agentId, threadId }, { operation }) =>
      agentThreadChanges.changeThread({
        workspaceId,
        agentId,
        threadId,
        assertCurrent: operation.assertCurrent,
      }),
    setAgentThreadWorkspace: ({ workspaceId, agentId, on }, { operation }) =>
      agentThreadChanges.setWorkspace({
        workspaceId,
        agentId,
        on,
        assertCurrent: operation.assertCurrent,
      }),
    readyAgentThread: async ({ workspaceId, agentId, name, threadId }) => {
      const { agents } = (await readCachedUserSettingsFile(stateDir())).settings;
      // A new agent only: this marks the agent's unread messages read.
      if (agents[agentId]) throw new Error("An agent already has this ID. Add the agent again.");
      // One thread is one agent. A second agent on it would put another
      // workspace's messages in the same thread with no warning (ADR 0016).
      const connected = Object.values(agents).find((agent) => agent.thread?.id === threadId);
      if (connected) throw new Error(`${connected.name} is already connected to this thread.`);
      await agentThreads().connect(workspaceId, {
        id: agentId,
        name,
        thread: { tool: "t3-code", id: threadId },
      });
    },
    listAgentToolThreads: async ({ workspaceId, tool, titleContains }, { operation }) =>
      agentToolDriver(tool).listThreads(operation.workspace.rootPath, toolThreadStores, {
        ...(titleContains ? { titleContains } : {}),
        held: new Set(
          (
            await agentMemory.holders(
              workspaceId,
              await threadKeepers(operation.workspace.rootPath),
            )
          ).keys(),
        ),
      }),
    readAgentToolThread: async ({ workspaceId, agentId }, { operation }) => {
      const rootPath = operation.workspace.rootPath;
      const { profile, memoryId } = await toolThreadAgent(agentId, rootPath);
      const held = await agentMemory.held(workspaceId, agentId, memoryId);
      if (!held?.started) return { threadId: null };
      const found = await agentToolDriver(profile.tool).findThread(
        rootPath,
        held.sessionId,
        toolThreadStores,
        false,
      );
      if (found) return { threadId: found.id, title: found.title };
      // A first run is starting the thread. Codex names it only when the run ends.
      if (held.running) return { threadId: null };
      return {
        threadId: held.sessionId,
        problem: `${profileTool(profile.tool).name} no longer has this conversation. The next message starts a new one.`,
      };
    },
    chooseAgentToolThread: async (
      { workspaceId, agentId, tool, memory, threadId },
      { operation },
    ) => {
      const rootPath = operation.workspace.rootPath;
      const saved = (await readCachedUserSettingsFile(stateDir())).settings.agents[agentId];
      const { profile, memoryId } = saved
        ? await toolThreadAgent(agentId, rootPath)
        : { profile: { tool }, memoryId: agentMemoryId(memory, { tool }, rootPath) };
      if (profile.tool !== tool) throw new Error("This agent no longer runs with this tool.");
      if (
        threadId !== null &&
        !(await agentToolDriver(tool).findThread(rootPath, threadId, toolThreadStores, true))
      )
        throw new Error(
          `${profileTool(tool).name} has no such conversation in this workspace's folder.`,
        );
      await agentMemory.choose({
        workspaceId,
        agentId,
        memoryId,
        sessionId: threadId,
        agents: await threadKeepers(rootPath),
        beforeWrite: () => operation.assertCurrent(),
      });
    },
  });

  registerOperations(operationBoundary, chatDispatchPauseOperations, {
    readChatDispatchPaused: () => ({ paused: chatDispatchService.isPaused() }),
    setChatDispatchPaused: ({ paused }) => {
      chatDispatchService.setPaused(paused);
      if (!paused) chatWakes.resume();
    },
  });

  registerOperations(operationBoundary, agentsListeningOperations, {
    readAgentsListening: () => ({ agentIds: agentWaits.listening() }),
  });

  registerOperations(operationBoundary, agentSecretOperations, {
    issueAgentSecret: async ({ agentId }) => {
      const agent = agentYouRun((await readCachedUserSettingsFile(stateDir())).settings, agentId);
      if (!agent || agent.thread)
        throw new Error(
          "dohc could not make a secret because this agent isn't one you connect with MCP.",
        );
      return { secret: await agentSecrets.issue(agentId) };
    },
    readAgentSecrets: async () => {
      const { settings } = await readCachedUserSettingsFile(stateDir());
      const agents = listAgents(settings).filter((agent) => !agent.launch && !agent.thread);
      const proven = await Promise.all(
        agents.map(async (agent) =>
          (await agentSecrets.hashes(agent)).length > 0 ? agent.id : null,
        ),
      );
      return { agentIds: proven.filter((id) => id !== null) };
    },
  });

  registerOperations(operationBoundary, personalAgentsOperations, {
    readPersonalAgents: ({ refresh }) => personalAgentRoster.read(refresh),
    changePersonalAgent: ({ accountKey, agentId, change, what }) =>
      personalAgentRoster.change(accountKey, agentId, change, what),
  });

  registerOperations(
    operationBoundary,
    noticeOperations,
    {
      listKeptTyping: () =>
        listKeptTyping(
          join(stateDir(), "live-draft-recovery"),
          (workspaceId) => findWorkspace(workspaceId) !== null,
        ),
      dismissKeptTyping: async (input) => {
        // Joined again, the workspace recovers its typing itself.
        if (findWorkspace(input.workspaceId))
          throw new Error("This workspace is in your list again. Its typing comes back there.");
        await removeKeptTyping(
          join(stateDir(), "live-draft-recovery"),
          input.workspaceId,
          input.recordId,
        );
        notifyNoticesChanged();
      },
      listNotices: () => noticeStore().list(),
      markNotices: (input) => noticeStore().mark(input.notices, input.mark, input.account),
      runSkippedScheduleNow: async (input) => ({
        note: await runSkippedScheduleNow(input.notice, input.account),
      }),
      retryAutomationNotice: (input) =>
        retryFromFailureNotice({ notices: noticeStore(), retry: retryAutomationFromNotice }, input),
      retryShareMove: async (input) => workspaceShareMoves?.retry(input),
      takeWorkspacePathOpenFailures: (_input, { event }) => openPathFailures.take(event.sender),
      retryWorkspacePathOpen: (input, { event }) =>
        openPathFailures.retry(input.attemptId, event.sender),
    },
    rendererUsage.notice,
  );

  workspaceEngineIpc.registerYDoc();

  registerUpdatesIpcHandlers({
    registerHandler: handleIpc,
    boundary: operationBoundary,
    assertTrustedSender,
    currentUpdateState,
    actions: updateActions,
  });

  windowIpc.registerQuitAndMarks();
  assertRegistrationComplete(handledChannels);

  desktopChatBookmarks.start();
  return {
    dataset: agentDataset,
    describeDataset: agentDescribeDataset,
    pressNamed: buttonsIpc.pressNamed,
    inspectNamed: buttonsIpc.inspectNamed,
    ownerAppPublication: agentAppPublication,
    ownerAppResponses: agentAppResponses,
    browser: () => browserAutomation,
    ownerLiveDocuments: agentLiveDocuments,
    ownerLiveStopAgain: agentLiveStopAgain,
  };
}

// These identities must be set before ready so Windows taskbar grouping and
// Linux X11/Wayland launcher association use the package identities.
if (process.platform === "win32") app.setAppUserModelId(windowsAppUserModelId(process.argv));
if (process.platform === "linux") app.setDesktopName("dohc.desktop");

void appLifecycle.start();
// start() takes the lock first. A second instance quits without running the profile.
const fromTerminal = process.platform === "linux" && hasControllingTerminal();
if (
  app.isPackaged &&
  needsLoginShellPath(process.platform, fromTerminal) &&
  app.hasSingleInstanceLock()
) {
  loginShellPathRead = adoptLoginShellPath(process.env);
}
