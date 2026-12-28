import type { OwnerAppResponsesRequest, OwnerAppResponsesResult } from "@dohc/cli/app-responses";
import type { UpdateStateEvent } from "@dohc/workspace-contracts/desktop-update";
import type { AgentToolsResult } from "../agents/agentToolCatalog";
import type {
  CloudEnableSyncPayload,
  CloudJoinWorkspacePayload,
  CloudJoinWorkspaceResult,
  CloudLoginPollPayload,
  CloudLoginPollResult,
  CloudLoginStartPayload,
  CloudLoginStartResult,
  CloudStatusPayload,
  CloudStatusResult,
  OpenExternalUrlPayload,
} from "./contracts/accounts";
import type { WorkspaceActivityEvent } from "./contracts/activity";
import type {
  AgentRunPayload,
  AgentRunStatusResult,
  ChatDispatchStateForThreadPayload,
  ChatDispatchStateForThreadResult,
  EndAgentRunPayload,
  McpConfigResult,
  ResumeThreadDispatchPayload,
  RunnerSelfTestPayload,
  RunnerSelfTestResult,
  StartAgentRunPayload,
  StartAgentRunResult,
  StopAgentRunPayload,
} from "./contracts/agentRuns";
import type { AppViewEvent, BrowserViewEvent } from "./contracts/appViews";
import type {
  AutomationRunSettledEvent,
  AutomationRunWaitingEvent,
  AutomationShareImpactPayload,
  AutomationShareImpactResult,
  CheckCollectionAutomationPayload,
  CheckCollectionAutomationResult,
  ConfirmCollectionAutomationStepPayload,
  ConfirmCollectionAutomationStepResult,
  DismissAutomationStopsPayload,
  FindDatasetCollectionPayload,
  FindDatasetCollectionResult,
  GetCollectionAutomationRunPayload,
  GetCollectionAutomationRunResult,
  ListAutomationButtonsPayload,
  ListAutomationButtonsResult,
  ListAutomationGroupsPayload,
  ListAutomationGroupsResult,
  ListAutomationHoldsPayload,
  ListAutomationHoldsResult,
  ListAutomationPeoplePayload,
  ListAutomationPeopleResult,
  ListAutomationTargetsPayload,
  ListAutomationTargetsResult,
  ListCollectionAutomationRunsPayload,
  ListCollectionAutomationRunsResult,
  ListCollectionAutomationsPayload,
  ListCollectionAutomationsResult,
  ListCollectionFieldMarksPayload,
  ListCollectionFieldMarksResult,
  ListRecordButtonsPayload,
  ListRecordButtonsResult,
  ListServerAutomationHoldsResult,
  ListServerAutomationRunsPayload,
  ListServerAutomationRunsResult,
  PressAutomationButtonPayload,
  PressAutomationButtonResult,
  ResetAutomationHoldsResult,
  RetryCollectionAutomationPayload,
  RetryCollectionAutomationResult,
  StopAndRestorePayload,
  StopAndRestoreResult,
  SwitchCollectionAutomationPayload,
  SwitchCollectionAutomationResult,
  UndoCollectionAutomationRunPayload,
  UndoCollectionAutomationRunResult,
  UndoStopAndRestorePayload,
  UndoStopAndRestoreResult,
  WriteCollectionAutomationsPayload,
  WriteCollectionAutomationsResult,
} from "./contracts/automations";
import type {
  RebuildEngineStorePayload,
  RebuildEngineStoreResult,
  SyncStatusResult,
} from "./contracts/capture";
import type {
  ChatRunRecordsForThreadPayload,
  ChatRunRecordsForThreadResult,
} from "./contracts/chat";
import type {
  CreateCollectionRecordPayload,
  GetCollectionPayload,
  GetCollectionResult,
  ListCollectionsPayload,
  ListCollectionsResult,
  QueryCollectionRecordsPayload,
  QueryCollectionRecordsResult,
} from "./contracts/collections";
import type {
  ApplyDatabaseEditPayload,
  DatabaseEditResult,
  DatabasePageResult,
  DatabaseSnapshotResult,
  ReadWorkspaceDatabasePagePayload,
  ReadWorkspaceDatabasePayload,
} from "./contracts/databases";
import type { SetAsideDraftChange } from "./contracts/drafts";
import type { windowEvents } from "./contracts/events";
import type { WorkspaceIdPayload } from "./contracts/fields";
import type { ListWorkspaceHeadingsPayload, ListWorkspaceHeadingsResult } from "./contracts/files";
import type {
  AgentColorChangedEvent,
  ListEngineMomentsPayload,
  ListEngineMomentsResponse,
  ReadEngineMomentPayload,
  ReadEngineMomentResult,
  RestoreEngineMomentFilePayload,
  RestoreEngineMomentFileResult,
} from "./contracts/history";
import type {
  AcknowledgeEngineYDocLineageReplacementPayload,
  AcknowledgeEngineYDocLineageReplacementResult,
  ApplyEngineYDocUpdatePayload,
  ApplyEngineYDocUpdateResult,
  CloseEngineYDocSessionPayload,
  EngineYDocLineageReplacementEvent,
  EngineYDocOwnerHandoff,
  EngineYDocRemoteUpdateEvent,
  EngineYDocSaveStateEvent,
  OpenEngineYDocSessionPayload,
  OpenEngineYDocSessionResult,
  ReadEngineYDocArtifactAssetPayload,
  ReadEngineYDocArtifactAssetResult,
} from "./contracts/liveEditing";
import type {
  PresenceCancelPayload,
  PresencePollPayload,
  PresencePublishPayload,
  PresenceResult,
} from "./contracts/presence";
import type { SearchResultsEvent } from "./contracts/search";
import type {
  DesktopUserSettingsResult,
  ExitRoundAnswerPayload,
  ExitRoundMessage,
  JoinVersionRoundsPayload,
  MenuCommand,
  SetTitlebarThemePayload,
  VersionRoundAnswerPayload,
  VersionRoundMessage,
  WindowFocusedEvent,
  WindowFullScreenEvent,
} from "./contracts/settings";
import type {
  ShareDirectWriteAnswerDelivery,
  ShareDirectWritesPushedEvent,
} from "./contracts/shareChanges";
import type {
  ListSitesPayload,
  ListSitesResult,
  SitePackagePayload,
  SitePackageResult,
} from "./contracts/sites";
import type {
  AttachWorkspaceFolderPayload,
  CreateLocalWorkspacePayload,
  DefaultShareRootPayload,
  PickWorkspaceRootResult,
  RetryCloudSyncPayload,
  RevealWorkspaceFolderPayload,
  WorkspaceActivatedMessage,
  WorkspaceRegistryResult,
  WorkspaceSummary,
} from "./contracts/workspaces";
import type { ShareHandoffStatus } from "./contracts/shareHandoff";
import type { OperationTablesBridge } from "./operationTables";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "./ownerAppPublicationContract";
import type { WindowEventBridge } from "./windowEventTable";

// Typed contract for everything the preload bridge exposes. Main-process
// handlers validate payloads on arrival and results before returning them.
// The renderer never sees raw Electron APIs.
// Keep schemas in the feature modules below. They import one another directly,
// never through this entry point, so one feature can load on its own.
export type { ShareCopyInput, ShareCopyResult } from "@dohc/workspace-contracts/share-copy";
export { ScheduleHostResult, type ScheduleHostComputer } from "@dohc/workspace-contracts/relay";
export {
  DisconnectRelayShareLinkAgentResult,
  ListRelayShareLinkAgentsResult,
  RelayShareLinkAgent,
} from "@dohc/workspace-contracts/share-link-agents";
export type { EngineStoreRefusal } from "@dohc/workspace-engine-client";
export {
  UpdateActionResult,
  UpdateCheckResult,
  UpdateStateEvent,
} from "@dohc/workspace-contracts/desktop-update";
export * from "./contracts/accounts";
export * from "./contracts/activity";
export * from "./contracts/agentRuns";
export * from "./contracts/agentThreads";
export * from "./contracts/agents";
export * from "./contracts/appViews";
export * from "./contracts/automations";
export * from "./contracts/capture";
export * from "./contracts/chat";
export * from "./contracts/collections";
export * from "./contracts/databases";
export * from "./contracts/device";
export * from "./contracts/diagnostics";
export * from "./contracts/drafts";
export * from "./contracts/events";
export {
  WORKSPACE_ID,
  ENGINE_TEXT_MAX_CHARS,
  type ShareAccess,
  WorkspaceIdPayload,
  type RetainedCopiesSummary,
  ActorPresentation,
  WorkspacePolicyPath,
  PERSONAL_AGENT_ID,
  EMAIL_STRING,
} from "./contracts/fields";
export * from "./contracts/files";
export * from "./contracts/history";
export * from "./contracts/links";
export * from "./contracts/liveEditing";
export * from "./contracts/liveRecovery";
export * from "./contracts/notices";
export * from "./contracts/presence";
export * from "./contracts/schedules";
export * from "./contracts/search";
export * from "./contracts/settings";
export * from "./contracts/shareChanges";
export * from "./contracts/shareDiscussions";
export * from "./contracts/sharedViews";
export * from "./contracts/shareHandoff";
export * from "./contracts/shares";
export * from "./contracts/sites";
export * from "./contracts/versions";
// The sync engine refers here for the ShareSkippedOpsSummary limits in workspaces.ts.
export * from "./contracts/workspaces";

export interface DohcDesktopBridge
  extends WindowEventBridge<typeof windowEvents>, OperationTablesBridge {
  publishOwnerApp(payload: OwnerAppPublicationRequest): Promise<OwnerAppPublicationResult>;
  onAppViewEvent(listener: (event: AppViewEvent) => void): () => void;
  onBrowserViewEvent(listener: (event: BrowserViewEvent) => void): () => void;
  ownerAppResponses(payload: OwnerAppResponsesRequest): Promise<OwnerAppResponsesResult>;
  // Constant, not a call: the titlebar lays out around macOS traffic lights
  // on darwin vs the window-controls overlay everywhere else.
  platform: NodeJS.Platform;
  // Constant: which surface this window renders. "manager" is the workspace
  // manager window; "workspace" is an ordinary window. Read from the load
  // URL by the preload, never from the renderer.
  windowRole: "workspace" | "manager";
  // Constant: whether this packaged build is an alpha (0.x), read by main
  // from the app version. The titlebar marks alpha builds beside the mark.
  isAlpha: boolean;
  // Constant: main's read of this computer when the window opened. "lite"
  // holds looping motion and costly paint effects still; it drops no content.
  renderTier: "full" | "lite";
  // Constant: how many shown apps this window keeps loaded, at most
  // APP_VIEWS_PER_WINDOW. Fewer on a computer with little memory.
  keptAppViews: number;
  // Constant: the e2e switch that lets sign-in use a plain http server on
  // this machine. The address field checks with it; main decides again.
  insecureLoopbackServersForTests: boolean;
  reloadRenderer(): Promise<void>;
  pickWorkspaceRoot(): Promise<PickWorkspaceRootResult>;
  getWorkspaceRegistry(): Promise<WorkspaceRegistryResult>;
  getDefaultWorkspaceRoot(): Promise<string>;
  getDefaultShareRoot(payload: DefaultShareRootPayload): Promise<string>;
  createLocalWorkspace(payload: CreateLocalWorkspacePayload): Promise<WorkspaceSummary>;
  attachWorkspaceFolder(payload: AttachWorkspaceFolderPayload): Promise<WorkspaceSummary>;
  forgetWorkspace(payload: WorkspaceIdPayload): Promise<void>;
  revealWorkspaceFolder(payload: RevealWorkspaceFolderPayload): Promise<void>;
  // Opens (or focuses) a window for the workspace and leaves this window as
  // it is. The manager window closes itself after.
  openWorkspaceWindow(payload: WorkspaceIdPayload): Promise<void>;
  openWorkspaceManager(): Promise<void>;
  closeThisWindow(): Promise<void>;
  createCollectionRecord(payload: CreateCollectionRecordPayload): Promise<
    | {
        path: string;
        recordId: string;
        kept?: Record<string, unknown>;
        delivery?: "pending" | "accepted" | "refused";
        reason?: string;
      }
    | (import("@dohc/cli/creation").CreationPartial & { retryName?: string })
  >;
  // OS drag-in: maps dropped File objects to absolute paths via
  // webUtils.getPathForFile in the PRELOAD (sandboxed renderers have no
  // File.path since Electron 32). The paths feed importWorkspaceFiles'
  // droppedPaths — see the trust-delta note on that payload.
  getDroppedFilePaths(files: File[]): string[];
  listWorkspaceHeadings(
    payload: ListWorkspaceHeadingsPayload,
  ): Promise<ListWorkspaceHeadingsResult>;
  // Collections: the engine's collection index, read-only.
  // Writes ride the live document's frontmatter map, not a bridge method.
  listCollections(payload: ListCollectionsPayload): Promise<ListCollectionsResult>;
  getCollection(payload: GetCollectionPayload): Promise<GetCollectionResult>;
  queryCollectionRecords(
    payload: QueryCollectionRecordsPayload,
  ): Promise<QueryCollectionRecordsResult>;
  readWorkspaceDatabase(payload: ReadWorkspaceDatabasePayload): Promise<DatabaseSnapshotResult>;
  readWorkspaceDatabasePage(payload: ReadWorkspaceDatabasePagePayload): Promise<DatabasePageResult>;
  applyDatabaseEdit(payload: ApplyDatabaseEditPayload): Promise<DatabaseEditResult>;
  listSites(payload: ListSitesPayload): Promise<ListSitesResult>;
  getSitePackage(payload: SitePackagePayload): Promise<SitePackageResult>;
  openExternalUrl(payload: OpenExternalUrlPayload): Promise<void>;
  cloudLoginStart(payload: CloudLoginStartPayload): Promise<CloudLoginStartResult>;
  cloudLoginPoll(payload?: CloudLoginPollPayload): Promise<CloudLoginPollResult>;
  cloudStatus(payload?: CloudStatusPayload): Promise<CloudStatusResult>;
  cloudLogout(): Promise<void>;
  onShareHandoffStatus(listener: (status: ShareHandoffStatus) => void): () => void;
  onConnectServerRequest(listener: () => void): () => void;
  cloudEnableSync(payload: CloudEnableSyncPayload): Promise<SyncStatusResult>;
  cloudJoinWorkspace(payload: CloudJoinWorkspacePayload): Promise<CloudJoinWorkspaceResult>;
  // Collection automations, for the ⚡ panel.
  listCollectionAutomations(
    payload: ListCollectionAutomationsPayload,
  ): Promise<ListCollectionAutomationsResult>;
  switchCollectionAutomation(
    payload: SwitchCollectionAutomationPayload,
  ): Promise<SwitchCollectionAutomationResult>;
  listCollectionAutomationRuns(
    payload: ListCollectionAutomationRunsPayload,
  ): Promise<ListCollectionAutomationRunsResult>;
  getCollectionAutomationRun(
    payload: GetCollectionAutomationRunPayload,
  ): Promise<GetCollectionAutomationRunResult>;
  listServerAutomationRuns(
    payload: ListServerAutomationRunsPayload,
  ): Promise<ListServerAutomationRunsResult>;
  retryCollectionAutomation(
    payload: RetryCollectionAutomationPayload,
  ): Promise<RetryCollectionAutomationResult>;
  undoCollectionAutomationRun(
    payload: UndoCollectionAutomationRunPayload,
  ): Promise<UndoCollectionAutomationRunResult>;
  listAutomationTargets(
    payload: ListAutomationTargetsPayload,
  ): Promise<ListAutomationTargetsResult>;
  listAutomationGroups(payload: ListAutomationGroupsPayload): Promise<ListAutomationGroupsResult>;
  listAutomationPeople(payload: ListAutomationPeoplePayload): Promise<ListAutomationPeopleResult>;
  checkCollectionAutomation(
    payload: CheckCollectionAutomationPayload,
  ): Promise<CheckCollectionAutomationResult>;
  stopAndRestore(payload: StopAndRestorePayload): Promise<StopAndRestoreResult>;
  undoStopAndRestore(payload: UndoStopAndRestorePayload): Promise<UndoStopAndRestoreResult>;
  confirmCollectionAutomationStep(
    payload: ConfirmCollectionAutomationStepPayload,
  ): Promise<ConfirmCollectionAutomationStepResult>;
  listAutomationHolds(payload: ListAutomationHoldsPayload): Promise<ListAutomationHoldsResult>;
  listServerAutomationHolds(payload: WorkspaceIdPayload): Promise<ListServerAutomationHoldsResult>;
  resetAutomationHolds(payload: WorkspaceIdPayload): Promise<ResetAutomationHoldsResult>;
  revealAutomationHolds(payload: WorkspaceIdPayload): Promise<void>;
  dismissAutomationStops(payload: DismissAutomationStopsPayload): Promise<void>;
  automationShareImpact(
    payload: AutomationShareImpactPayload,
  ): Promise<AutomationShareImpactResult>;
  listCollectionFieldMarks(
    payload: ListCollectionFieldMarksPayload,
  ): Promise<ListCollectionFieldMarksResult>;
  findDatasetCollection(
    payload: FindDatasetCollectionPayload,
  ): Promise<FindDatasetCollectionResult>;
  writeCollectionAutomations(
    payload: WriteCollectionAutomationsPayload,
  ): Promise<WriteCollectionAutomationsResult>;
  listAutomationButtons(
    payload: ListAutomationButtonsPayload,
  ): Promise<ListAutomationButtonsResult>;
  listRecordButtons(payload: ListRecordButtonsPayload): Promise<ListRecordButtonsResult>;
  pressAutomationButton(
    payload: PressAutomationButtonPayload,
  ): Promise<PressAutomationButtonResult>;
  onShareDirectWritesPushed(
    listener: (
      event: ShareDirectWritesPushedEvent,
      delivery: ShareDirectWriteAnswerDelivery,
    ) => void,
    workspaceId: string,
  ): () => void;
  openWorkspace(payload: WorkspaceIdPayload): Promise<SyncStatusResult>;
  // Engine history + linked Chats. Gated in main on the workspace's engine
  // capture.
  listEngineMoments(payload: ListEngineMomentsPayload): Promise<ListEngineMomentsResponse>;
  readEngineMoment(payload: ReadEngineMomentPayload): Promise<ReadEngineMomentResult>;
  restoreEngineMomentFile(
    payload: RestoreEngineMomentFilePayload,
  ): Promise<RestoreEngineMomentFileResult>;
  chatRunRecordsForThread(
    payload: ChatRunRecordsForThreadPayload,
  ): Promise<ChatRunRecordsForThreadResult>;
  // Ephemeral presence: IPC-proxied so the relay bearer token stays in
  // main. publish (or leave) a presence state and long-poll for peer changes;
  // presenceCancel aborts an in-flight poll on unmount / workspace switch.
  presencePublish(payload: PresencePublishPayload): Promise<PresenceResult>;
  presencePoll(payload: PresencePollPayload): Promise<PresenceResult>;
  presenceCancel(payload: PresenceCancelPayload): Promise<void>;
  getSyncStatus(payload: WorkspaceIdPayload): Promise<SyncStatusResult>;
  retryOwnerLiveDelivery(payload: WorkspaceIdPayload): Promise<void>;
  retryFileRecovery(payload: WorkspaceIdPayload): Promise<void>;
  // Runs a cloud sync pass now and answers with the status after it.
  retryCloudSync(payload: RetryCloudSyncPayload): Promise<SyncStatusResult>;
  rebuildEngineStore(payload: RebuildEngineStorePayload): Promise<RebuildEngineStoreResult>;
  startAgentRun(payload: StartAgentRunPayload): Promise<StartAgentRunResult>;
  endAgentRun(payload: EndAgentRunPayload): Promise<void>;
  getAgentRunStatus(payload: AgentRunPayload): Promise<AgentRunStatusResult>;
  getMcpConfig(payload: AgentRunPayload): Promise<McpConfigResult>;
  stopAgentRun(payload: StopAgentRunPayload): Promise<void>;
  resumeThreadDispatch(payload: ResumeThreadDispatchPayload): Promise<void>;
  chatDispatchStateForThread(
    payload: ChatDispatchStateForThreadPayload,
  ): Promise<ChatDispatchStateForThreadResult>;
  runnerSelfTest(payload: RunnerSelfTestPayload): Promise<RunnerSelfTestResult>;
  detectAgentTools(payload: AgentRunPayload): Promise<AgentToolsResult>;
  setTitlebarTheme(payload: SetTitlebarThemePayload): Promise<void>;
  onWindowFullScreen(listener: (event: WindowFullScreenEvent) => void): () => void;
  onWindowFocused(listener: (event: WindowFocusedEvent) => void): () => void;
  onAgentColorChanged(listener: (event: AgentColorChangedEvent) => void): () => void;
  onUserSettingsChanged(listener: (result: DesktopUserSettingsResult) => void): () => void;
  // Cached History names changed. Subscribers re-read with workspace/request guards.
  onHistoryNamesChanged(listener: (event: WorkspaceIdPayload) => void): () => void;
  // Live push: main signals the renderer when the active workspace's files
  // or history changed (settled filesystem batch recorded). Main filters by
  // each window's active workspace, so a window only hears about its own
  // workspace plus global events. The payload is additive context — a
  // subscriber may ignore it. Returns an unsubscribe function.
  onWorkspaceActivity(listener: (event: WorkspaceActivityEvent) => void): () => void;
  onSetAsideDraftChanged(listener: (change: SetAsideDraftChange) => void): () => void;
  // A press this window made settled, or waits. Each event names its
  // workspace; a window on another workspace drops it.
  onAutomationRunSettled(listener: (event: AutomationRunSettledEvent) => void): () => void;
  onAutomationRunWaiting(listener: (event: AutomationRunWaitingEvent) => void): () => void;
  // Application-menu clicks, validated against MenuCommand in the preload
  // before they reach renderer code. Returns an unsubscribe function.
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
  // Native Open Recent / OS "Open with dohc" activation. Main sends a full
  // workspace summary, with the file or the work link's message to open once
  // this window shows that workspace. The preload strips and validates them.
  onWorkspaceActivated(
    listener: (
      workspace: WorkspaceSummary,
      file?: string,
      message?: WorkspaceActivatedMessage,
    ) => void,
  ): () => void;
  // A folder failure is waiting: take it with takeWorkspacePathOpenFailures.
  onWorkspacePathOpenFailed(listener: () => void): () => void;
  // This window's old window state may have changed: read it with readOldWindowState.
  onOldWindowStateChanged(listener: () => void): () => void;
  getUpdateState(): Promise<UpdateStateEvent>;
  // Exit rounds: before a quit proceeds or an update installs, main asks
  // every workspace window whether set-aside drafts would be lost.
  // electron-updater's quitAndInstall is one-shot, so the decision comes
  // before any destructive call. Each window answers clear, hold (its
  // dialog owns the decision), or cancel (the user went back) with the
  // round id it was asked under.
  onExitRound(listener: (message: ExitRoundMessage) => void): () => void;
  answerExitRound(payload: ExitRoundAnswerPayload): Promise<void>;
  // Version rounds: before the CLI or MCP changes this workspace's versions,
  // main asks the window to save its open edits, then says what changed.
  onVersionRound(listener: (message: VersionRoundMessage) => void): () => void;
  answerVersionRound(payload: VersionRoundAnswerPayload): Promise<void>;
  // Main asks only the windows that joined: the ones whose canvas can answer.
  joinVersionRounds(payload: JoinVersionRoundsPayload): Promise<void>;
  // A late draft vetoes an approved exit's unload; the renderer tells main
  // the approval is off, and resumes the quit once the user confirms.
  holdQuit(): Promise<void>;
  resumeQuit(): Promise<void>;
  // Streamed result batches, validated batch-by-batch in the preload. Returns
  // an unsubscribe function. The searchId round-trips so the renderer drops
  // batches that belong to a superseded search.
  onSearchResults(listener: (batch: SearchResultsEvent) => void): () => void;
  // Engine Y.Doc editor binding. The renderer mints a sessionId and
  // opens a live engine Y.Doc session for a supported live file; main constructs the
  // node-only session through the workspace's engine capture (reusing its
  // store). available:false => not engine-backed
  // (shared view, secret path, missing file, or already live) — the
  // caller falls back to the plain local autosave editor. On success
  // initialUpdate seeds the renderer's mirror doc.
  openEngineYDocSession(
    payload: OpenEngineYDocSessionPayload,
  ): Promise<OpenEngineYDocSessionResult>;
  readEngineYDocArtifactAsset(
    payload: ReadEngineYDocArtifactAssetPayload,
  ): Promise<ReadEngineYDocArtifactAssetResult>;
  // Ship a local editor CRDT update to main (journaled via recordUpdate +
  // debounced settle). A refusal is explicit so the renderer can preserve the
  // mirror instead of treating a dropped update as durable.
  applyEngineYDocUpdate(
    payload: ApplyEngineYDocUpdatePayload,
  ): Promise<ApplyEngineYDocUpdateResult>;
  // Completes the replacement handoff only after the renderer detached the
  // losing mirror and durably preserved any edit that did not reach main.
  acknowledgeEngineYDocLineageReplacement(
    payload: AcknowledgeEngineYDocLineageReplacementPayload,
  ): Promise<AcknowledgeEngineYDocLineageReplacementResult>;
  prepareEngineYDocOwnerHandoff(payload: EngineYDocOwnerHandoff): Promise<void>;
  onEngineYDocOwnerHandoff(listener: (event: EngineYDocOwnerHandoff) => void): () => void;
  // Settle + close the session in main (releases the single-canonical
  // reservation so the same object can reopen on a version/file switch).
  closeEngineYDocSession(payload: CloseEngineYDocSessionPayload): Promise<void>;
  // Remote CRDT deltas main forwards (a co-editor's edit routed through the
  // engine), validated in the preload. The sessionId round-trips so the
  // renderer applies only deltas for the
  // session currently bound. Returns an unsubscribe function.
  onEngineYDocRemoteUpdate(listener: (event: EngineYDocRemoteUpdateEvent) => void): () => void;
  onEngineYDocLineageReplacement(
    listener: (event: EngineYDocLineageReplacementEvent) => void,
  ): () => void;
  // The document's real save state, pushed on every settle outcome. The editor
  // must never claim "Saved" from anything else: a settle can fail while the
  // renderer's own timer says the doc is safe.
  onEngineYDocSaveState(listener: (event: EngineYDocSaveStateEvent) => void): () => void;
}
