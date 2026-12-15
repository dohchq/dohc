import {
  activityAffectsFiles,
  ISLAND_APP_ROOT,
  ENGINE_STORE_BACKUP_DIR,
  engineStoreRefusalRecovery,
  engineStoreRefusalSentence,
} from "../ipc/bridgeConstants";
import type { GraphNode } from "./workbench/graphData";
import { useIslandUpdate } from "./IslandUpdate";
import { PendingSendNotices } from "./workbench/pendingSends";
import { useTypingRecoveryNotices } from "./shell/useTypingRecoveryNotices";
import { useCommandNotices } from "./shell/commandNotices";
import { useProtectedCopyNotices } from "./shell/useProtectedCopyNotices";
import { useOutsideChangeNotices } from "./shell/useOutsideChangeNotices";
import { pathAllows, type ShareWindow } from "./shell/pathAllows";
import { isRefusalNoticeKind } from "../notices/refusalNoticeKind";
import { useFolderAppOffers } from "./offers/useFolderAppOffers";
import {
  keepEngineDocHistories,
  stopKeepingEngineDocs,
  withClosedEngineDocSession,
} from "./collab/engineDocLease";
import { forwardEditHistory } from "./editHistory";
import { CreationPartialError, creationPartialNotice } from "@dohc/cli/creation";
import { shareSenderLabel } from "@dohc/security-contract/share-labels";
import { AgentSettingsProvider } from "./workbench/AgentBadge";
import { AgentThreadLinesProvider } from "./workbench/AgentThreadLines";
import { AgentColorContext, saveAgentColor } from "./workbench/AgentColorPicker";
import { EngineMomentDiffPage } from "./workbench/EngineMomentDiffPage";
import { StopAndRestoreDialog, useStopAndRestore } from "./StopAndRestoreDialog";
import { useRecordHistory } from "./collections/useRecordHistory";
import { requestTransactionalRecordFocus } from "./collections/transactionalRecordFocus";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import { tableViewsPath } from "./collectionTableViews";
import {
  SHORTCUTS,
  matchesShortcut,
  matchShellShortcut,
  matchShellShortcutChord,
  shortcutText,
  type ShortcutId,
} from "../shortcuts/shortcutRegistry";
import { hasBlockingModal } from "./modalFocus";
import { PendingState } from "./ui/PendingState";
import { requestGuardedReload } from "./RecoveryCloseGuard";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { newApp, planNewApp } from "@dohc/workspace-core/app-source";
import { ArrowLeft, ChevronRight, Eye, RefreshCw, Send, X } from "lucide-react";
import {
  Fragment,
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import type {
  CaptureFileHold,
  ResolveAutomationControlsResult,
  CurrentWorkTarget,
  ChatFileMentionRecord,
  DesktopUserSettingsResult,
  EngineStoreRefusal,
  ImportWorkspaceFilesResult,
  MyShareChangeRow,
  RebuildEngineStoreResult,
  RelayShareReceivedRow,
  ShareHandoffStatus,
  ShareProposalRow,
  SyncStatusResult,
  WorkbenchMenuCommand,
  WorkspaceFileEntry,
  WorkspaceActivityEvent,
  WorkspaceSummary,
  WorkspacePolicyFile,
  GetWorkspaceUiStateResult,
} from "../ipc/bridgeContract";
import {
  activityPathsAffectWorkspaceListing,
  isWorkspaceVisibilityPolicyPath,
  SHARE_EDITING_NOT_READY_MESSAGE,
  saveOnlyLiveDocuments,
} from "../ipc/bridgeContract";
import {
  DROP_IMPORT_LIMITS,
  DROP_IMPORT_REFUSALS,
  EDIT_HISTORY_EVENTS,
  isEditorMenuCommand,
} from "../ipc/channels";
import {
  isHistoryCatchingUp,
  isLiveEditingRefusal,
  isLiveFolderRefusal,
  isPathTaken,
  isPrivacyDenied,
  isRestorePolicyRefusal,
  isLivePageOwnedRefusal,
  isSharedLiveFileRefusal,
  isStoppedWorkspaceRead,
  liveEditingStoppedPaths,
  livePageBody,
  livePagesBody,
  livePagesTitle,
  livePageTitle,
  readError,
  refusalCode,
  SHARED_LIVE_RESTORE_BODY,
  sharedLiveRestoreTitle,
  shouldRecheckShareAccess,
  withErrorWords,
  WORKSPACE_NOT_SYNCED,
} from "../ipc/errorWords";
import type { GroupRuleLevel } from "@dohc/security-contract/workspace-members";
import { SyncedDeletionRevivalError } from "../workspaces/syncedDeletionRefusal";
import { hasUnacknowledgedShareSkips, shareSkipNoticeLines } from "./shareSkipNotice";
import { useDirectListRecovery, useDirectUnread } from "./workbench/directConversations";
import { archivedChatsFor, hiddenChatsFor } from "../settings/archivedChats";
import { countActiveChatUnreads, orderAgentChats } from "./workbench/agentChat";
import { othersInWorkspace } from "./workbench/GroupSettingsDialog";
import { NewGroupDialog, type GroupType, type NewGroupAccess } from "./workbench/NewGroupDialog";
import { ChatUnreadWatcher, NO_CHAT_UNREAD } from "./shell/chatUnread";
import { useChatEditorTabs } from "./shell/useChatEditorTabs";
import {
  LazyChatsView,
  LazyCollectionPage,
  LazyGraphView,
  LazyRecordHistoryDialog,
  LazyRelayShareDialog,
  LazySharingView,
  LazySitePreviewPage,
  LazyTransactionalCollection,
} from "./shell/lazyViews";
import type { AppOpenCollection, AppViewNotices } from "./AppView";
import { IslandArrival } from "./IslandArrival";
import { ShellAboutRail, type AboutSearchHit, type SidePaneChat } from "./shell/ShellAboutRail";
import { FileCommentsReader } from "./workbench/FileCommentsReader";
import { onFileCommentRequest } from "./workbench/fileComments";
import { ShellSidePanel } from "./shell/ShellSidePanel";
import {
  clearAccountScopedSidebarCache,
  emptySidebarPanelCache,
  type ChatsSidebarSnapshot,
  type SidebarPanelCache,
} from "./shell/sidebarCache";
import { clearChatViewCache, emptyChatViewCache } from "./workbench/chatViewCache";
import { clearWorkspaceChatsCache } from "./workbench/workspaceChatsCache";
import { ShellTitlebar } from "./shell/ShellTitlebar";
import { useWorkspaceTrust } from "./useWorkspaceTrust";
import { RestrictedAgentsBand, TRUST_READ_FAILED_MESSAGE } from "./RestrictedMode";
import { chatMentionOpenTarget, graphChatOpenTarget } from "./shell/chatOpenTarget";
import {
  chatsOffCopy,
  fileObservationFailureCopy,
  historyOffPlaceholderCopy,
  versionCompareOffCopy,
} from "./shell/capabilityOffCopy";
import { useAgentSetup } from "./shell/useAgentSetup";
import { useAgentRunState } from "./shell/agentRunState";
import {
  agentMentionCandidates,
  DEFAULT_USER_SETTINGS,
  listAgents,
  personalAgentMentionCandidates,
  type DesktopUserSettings,
} from "../settings/userSettings";
import { useCrashReport } from "./shell/useCrashReport";
import { useAutomationHolds } from "./shell/useAutomationHolds";
import { CollectionFieldMarksProvider } from "./collections/collectionFieldMarks";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession, WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { CollectionConnectionsDialog } from "./CollectionConnectionsDialog";
import { MessageDeleteRole } from "./workbench/messageDelete";
import {
  LiveRecoveryPackageNotices,
  type LiveRecoveryPackage,
} from "./shell/LiveRecoveryPackageNotices";
import { useCloudPresence } from "./shell/useCloudPresence";
import type { AccountDeletion } from "./shell/useAccountDeletion";
import type { ConnectionErrorReport } from "./shell/connectionNotices";
import { reportInstallationFailure, useInstallationNotices } from "./shell/installationNotices";
import type { CloudSettings } from "./settings/CloudSyncSettings";
import { useCollectionFolders } from "./shell/useCollectionFolders";
import {
  shareNoticePaths,
  shareUnjournalableNotice,
  type UnjournalableSharePath,
} from "./shareUnjournalableNotice";
import { useShareMounts } from "./shell/useShareMounts";
import { useEditorRegistry } from "./shell/useEditorRegistry";
import { useSettingsFileNotices } from "./shell/useSettingsFileNotices";
import { useScheduleHostNotice } from "./shell/useScheduleHostNotice";
import { useCollectionCopiesLeftNotice } from "./shell/useCollectionCopiesLeftNotice";
import { useKeptCopyNotices } from "./shell/useKeptCopyNotices";
import { useCaptureRecoveryNotices } from "./shell/useCaptureRecoveryNotices";
import { useMergeRemovalNotices } from "./shell/useMergeRemovalNotices";
import { useVersionMergeNotices } from "./shell/useVersionMergeNotices";
import { useCaptureHoldNotices } from "./shell/useCaptureHoldNotices";
import { usePhoneAppNotices } from "./shell/usePhoneAppNotices";
import {
  OTHER_ACCOUNT_NOTICE,
  ShellErrorReporter,
  ShellNoticeClear,
  useShellError,
  type OtherAccountNotice,
} from "./shell/useShellError";
import { useAccessSavedNotice } from "./shell/accessSavedNotice";
import { useDocumentSaveNotices } from "./shell/useDocumentSaveNotices";
import { useReportsNotice } from "./shell/useReportsNotice";
import { useDisconnectedLinkAgents, useShareRemovalNotices } from "./shell/useShareRemovalNotices";
import { useChatDispatchNotices } from "./shell/useChatDispatchNotices";
import { useWorkspacePathOpenFailures } from "./shell/workspacePathOpenFailures";
import { useUsageRecordStops } from "./shell/usageRecordStops";
import { useSyncFailureNotice } from "./shell/useSyncFailureNotice";
import { useCollectionsWaitingNotice } from "./shell/useCollectionsWaitingNotice";
import { useStatusNotices } from "./shell/useStatusNotices";
import { useRetainedCopiesNotice } from "./shell/useRetainedCopiesNotice";
import { useSavedTabsReread } from "./shell/useSavedTabsReread";
import { leaveAppPage, routeAppTab } from "./shell/appTabOrder";
import { evictKeptAppTabs } from "./shell/keptAppTabs";
import {
  fitImportMessage,
  importedPathDetails,
  importStopSentence,
  namedPaths,
} from "./shell/importStop";
import { importSkipLines } from "./shell/importSkips";
import { errorDetails, shellNoticeFields, type ErrorDetailField } from "./shell/copyDetails";
import { shareCaptureNoticeState } from "../workspaces/shareCaptureNotice";
import { workspaceCreateOffers, type ShareViewWriter } from "../workspaces/shareWriteGate";
import { CopyButton } from "./ui/CopyButton";
import {
  TitlebarUpdateButton,
  UpdateStepLabel,
  updateStatusLine,
  useDesktopUpdate,
  useUpdateFailureNotices,
} from "./UpdateButton";
import { useTabTitles } from "./shell/useTabTitles";
import { useWorkspaceListing } from "./shell/useWorkspaceListing";
import { useShareAfterSetup } from "./shell/useShareAfterSetup";
import { readNewestMomentOrder, useHistoryPage } from "./shell/useHistoryPage";
import type { RefreshSharedViewPayload, SearchResultsEventEntry } from "../ipc/bridgeContract";
import {
  fileOpenStartMark,
  rendererMarks,
  type SwitchCompletionPhase,
  type SwitchPhaseDetails,
} from "../performance/rendererMarks";
import { bridge } from "./bridge";
import { useAsyncResponseEffect } from "./useAsyncResponseEffect";
import { useSnapshotLane } from "./snapshotLane";
import { CloudLogin } from "./CloudLogin";
import { ErrorBoundary } from "./ErrorBoundary";
import { ExternalLinkConfirm } from "./ExternalLinkConfirm";
import { installWorkLinkOpener } from "./workLinkOpener";
import { useRequestSequence } from "./useRequestSequence";
import { knownPersonalAgents, usePersonalAgents } from "./usePersonalAgents";
import { personalAgentName, setPersonalAgents } from "./workbench/chosenColors";
import { MessageLinks, useMessageLinkMaker } from "./workbench/messageLinks";
import {
  type CanvasQuestion,
  WorkReferences,
  useWorkReferenceLinks,
} from "./workbench/workReferences";
import { CommandPalette, renderCommandIcon, type Command } from "./CommandPalette";
import {
  isCommandAvailable,
  paletteCommandRows,
  pinnedAppCommandId,
  type CommandContext,
  type CommandHandlers,
  type CommandId,
} from "./commands/commandRows";
import { QuickOpenPalette } from "./QuickOpenPalette";
import { FileInspector } from "./FileInspector";
import { fileDisplayName, fileKindForPath, HTML_FILE_KIND } from "@dohc/workspace-contracts/kinds";
import type { HeadingTarget, ScrollTarget } from "./MarkdownView";
import { preloadMarkdownEditor } from "./editor/LazyMarkdownEditor";
import {
  preloadAboutPanels,
  preloadRowView,
  preloadShareDialog,
  preloadSharingView,
  preloadViewForPath,
  preloadViewForTab,
  scheduleIdleViewPreloads,
} from "./viewPreloads";
import { sendToFocusedEditor } from "./editor/editorMenuCommands";
import { NewFileDialog } from "./NewFileDialog";
import { PersonalAppsDialog } from "./PersonalAppsDialog";
import { WorkspaceAppsDialog } from "./WorkspaceAppsDialog";
import { NewPage, type NewPageFile } from "./NewPage";
import { displayFrontmatterValue, parseFrontmatter } from "./markdown/frontmatter";
import {
  onPendingEditorDraftSettled,
  pendingEditorDraftPaths,
  registerPendingEditorDraft,
} from "./pendingEditorDrafts";
import { nextPagePath, pageFileStem } from "./workbench/new-file-name";
import type {
  CollectionRecordFocus,
  CollectionRecordReturn,
  NewRecordOptions,
  OpenRelatedRecordRequest,
} from "./CollectionPage";
import { NewCollectionDialog } from "./collections/NewCollectionDialog";
import { NewAppDialog } from "./NewAppDialog";
import { QuickCaptureDialog, type QuickCaptureOutcome } from "./QuickCaptureDialog";
import { INBOX_COLLECTION_PATH } from "@dohc/workspace-contracts/inbox";
import { type ShareViewRefresh, useShareDirectWrites } from "./shell/useShareDirectWrites";
import { useSharedViewAccess } from "./shell/useSharedViewAccess";
import { disposeAutomationButtons } from "./collections/useAutomationButtons";
import { ConnectedCollectionRecoveryRestore } from "./ConnectedCollectionRecoveryRestore";
import {
  abandonPendingCollectionFieldWrites,
  advanceCollectionWriteLineage,
  COLLECTION_WRITE_STALL_MS,
  collectionWriteFailures,
  remapCollectionFieldWritePaths,
  settleCollectionFieldWrites,
  setCollectionFieldWriteAccess,
  useCollectionWritesBlockingAdmission,
  useCollectionWriteLineage,
} from "./collections/recordFieldWrites";
import {
  advanceReopenKey,
  documentKey,
  observeLiveSessions,
  useReopenKey,
  watchLiveSessions,
} from "./documentVersionKey";
import { contentRevision, type RefreshCauses } from "./refreshCauses";
import { queueHoldsNote } from "./liveQueueState";
import {
  LiveDocumentsDialog,
  type LiveDocumentStopAgain,
  type LiveDocumentStopResult,
  type LiveDocumentStopRunning,
  type LiveStopWaitingNotice,
} from "./LiveDocumentsDialog";
import {
  readLiveStopRefusal,
  liveStopMessage,
  liveStopOffersResume,
  liveStopAction,
  liveStopRefusalForRow,
  isLiveStopWaiting,
  LIVE_STOP_WAITING,
  type LiveStopRefusal,
} from "../ipc/liveEditingStop";
import { OpenSharedView, shareLevel, type MountedShare } from "./OpenSharedView";
import { addedShareNotice, editCopyAt, useOpenShareToEdit } from "./shell/shareCopyEdit";
import { levelChangedWords, levelMark, youCan } from "./workbench/membershipWords";
import { shareSenderParts } from "./ShareSender";
import { dialogPanel, Overlay } from "./Overlay";
import { ShareHandoffSurface, type HandoffChatsOutcome } from "./ShareHandoffSurface";
import { DEFAULT_SETTINGS_SECTION, type SettingsSectionId } from "./settings/settingsRegistry";
import type { AgentsOpen } from "./settings/AgentList";
import { LazyDesktopSettings } from "./settings/LazyDesktopSettings";
import { titleBarNamesServer } from "./workbench/WorkspaceSyncStatus";
import { workspaceName } from "./Titlebar";
import { membershipRefreshFailure, otherAccountWords } from "./shell/membershipRefreshWords";
import { joinedByAnother } from "../ipc/joinedAccountWords";
import { REMOVE_FAILED, RemoveFromListDialog } from "./RemoveFromListDialog";
import { removalFacts } from "./workspaceRemoval";
import { PathLine } from "./ui/PathLine";
import { displayPath, openExistingFolder } from "./NewWorkspaceCard";
import { toggleTheme } from "./theme";
import { IconButton, PrimaryButton, SecondaryButton } from "./ui/controls";
import { EditorTabs } from "./workbench/EditorTabs";
import { EditorGroupFrame, OwnActionsRow } from "./workbench/tabRowActions";
import { EditorGroupLayout } from "./workbench/EditorGroupLayout";
import { CanvasBar, CanvasChat, type AgentSwitcher } from "./workbench/CanvasBar";
import {
  EmptyEditorGroup,
  type HomeApp,
  type HomeAttention,
  type HomeCollection,
} from "./workbench/EmptyEditorGroup";
import { useHomeChanges, type HomeHistoryFailure } from "./workbench/useHomeChanges";
import { ActivityBar } from "./workbench/ActivityBar";
import { VIEW_IDENTITY } from "./workbench/viewIdentity";
import { Explorer, type LivePageRefused } from "./workbench/Explorer";
import { ExplorerChatsSection, workspaceChatRows } from "./workbench/ExplorerChatsSection";
import { createPathMarks, PendingShareMarks } from "./workbench/pendingShareMarks";
import { createNotVersionedMarks, NotVersionedMarks } from "./workbench/notVersionedMarks";
import { useApps, type ExplorerApps } from "./workbench/AppsSection";
import {
  deleteRefusalIdentity,
  listedMoveEnds,
  moveFailureIdentity,
  projectTreePath,
  sourcePath,
  type PendingTreeChange,
  type PendingTreeMove,
} from "./workbench/file-tree-optimistic";
import {
  captureOrphanedDraft,
  loadLiveDraftRecovery,
  noteWorkspaceLabel,
  remapOrphanedDraftPaths,
  useOrphanedDraftPaths,
} from "./orphanedDrafts";
import { focusSurface, useFocusReturn, useFocusSurface } from "./ui/focusReturn";
import { resumeKeyboardMark } from "./keyboardNavigation";
import { PreloadableFallback, preloadableLazy } from "./preloadableLazy";
import { countInput, inputCount } from "./ui/inputCount";
import { CUSTOMIZE_TARGETS, CustomizeContext, type CustomizePart } from "./settings/customize";
import { NoticeCenter, type WorkspaceErrorNotice } from "./workbench/NoticeCenter";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { createActivityCoalescer } from "./workspaceActivityCoalescer";
import {
  lastOpenedOwnWorkspace,
  useSentNoticeProps,
  type NoticeShare,
} from "./shell/useSentNoticeProps";
import { useKeptTyping } from "./shell/useKeptTyping";
import { useShellDialogs } from "./shell/useShellDialogs";
import {
  AUTOMATION_NOT_HERE_NOTE,
  CHAT_NOT_FOUND_NOTE,
  FILE_NOT_FOUND_NOTE,
  targetLookupFailedNote,
  WORK_LINK_LOOKUP_FAILED_NOTE,
  workLinkTarget,
  type NoticeTarget,
} from "../notices/noticeTarget";
import { findNoticeChannel, findNoticeChat } from "./shell/findNoticeChat";
import type { AutomationFocus } from "./collections/AutomationsPanel";
import { serverHoldNoticesKey } from "../notices/sentNoticePlace";
import type { SentNotices } from "./shell/useSentNotices";
import { useVersionRounds } from "./shell/useVersionRounds";
import { useWorkspaceSearch } from "./workbench/useWorkspaceSearch";
import {
  EngineHistoryView,
  fileMomentSteps,
  HistoryPaused,
  HistoryUpdating,
  isHistoryPaused,
  type HistoryCollections,
} from "./workbench/EngineHistory";
import { HistoryHiddenState, historyHiddenWords } from "./workbench/HistoryPolicyStates";
import { AgentRunUndoDialog } from "./workbench/AgentRunUndoDialog";
import { retainedCollectionFieldWritePaths } from "./collections/recordFieldWrites";
import { retainedOrphanedDraftPaths } from "./orphanedDrafts";
import {
  ConflictReviewDialog,
  VersionComparePage,
  VersionMenu,
  isVersionMergeIdentity,
  useWorkspaceVersions,
} from "./workbench/WorkspaceVersions";
import { VersionsPage } from "./workbench/VersionsPage";
import { WhatsNewPage } from "./workbench/WhatsNewPage";
import { openUnseenWhatsNewOnce } from "./whatsNew";
import { ProposalReviewDialog, proposerName } from "./workbench/ProposalReviewDialog";
// Type-only: erased at compile time, so the ChatsView chunk stays lazy.
import type {
  ChatErrorNotice,
  ChatsInvitation,
  ChatsNav,
  JoinedGroupLevels,
} from "./workbench/ChatsView";
import {
  INVITATION_WAIT_MS,
  invitationOutcome,
  type InvitationLists,
} from "./workbench/invitationOutcome";
import {
  parseTab,
  tabFilePath,
  TAB_KINDS,
  activeGroup,
  activeTabPath,
  activateTab,
  adjacentTabPath,
  allTabs,
  closeTab,
  closeEditorGroup,
  createEditorGroupRight,
  focusEditorGroup,
  versionCompareTabPath,
  openMomentDiff,
  collectionTabPath,
  transactionalCollectionTabPath,
  defaultWorkbenchState,
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
  HOME_TAB_PATH,
  VERSIONS_TAB_PATH,
  WHATS_NEW_TAB_PATH,
  MAX_OPEN_TABS,
  mergeSavedTabs,
  moveTab,
  moveTabToGroup,
  openTab,
  openTabBeside,
  openTabOnce,
  openTabToRight,
  chatTabPath,
  resizeEditorGroups,
  reorderEditorGroup,
  moveTabToNewGroup,
  newPageTabPath,
  replaceTab,
  parseUiState,
  recordClosedTabs,
  recordRecentFile,
  remapClosedTabs,
  remapWorkbenchPaths,
  reopenClosedTabs,
  serializeUiState,
  siteTabPath,
  setCollectionActiveView,
  setCollectionOpenRecord,
  setRecordPanelWidth,
  setDirectTabName,
  setFolderExpanded,
  ABOUT_MIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  effectivePanelWidth,
  setView,
  showView,
  fitWorkbenchSidebars,
  toggleAbout,
  toggleFolderExpanded,
  togglePinned,
  toggleSidebar,
  type ClosedTabs,
  type WorkbenchState,
  type WorkbenchTab,
} from "./workbench/workbenchState";
import {
  appRootFromPin,
  partitionCollectionsByApp,
  type HomeRowModel,
} from "./workbench/explorerHomeModel";
import type { AboutNotices } from "./workbench/About";
import {
  AppReviewCollectionContext,
  appLinkUrl,
  type AppReviewCollectionTarget,
  type AppReviewHost,
  type AppReviewOpenRequest,
} from "./appReviewCollectionContext";
import type { AccessContext } from "./workbench/accessReason";
import type { SharingFocus } from "./workbench/SharingView";
import { usePinnedApps } from "./workbench/pinnedApps";
import { pinnedAppsFor } from "../settings/pinnedApps";
import { ipcErrorMessage } from "./ipcError";
import { livePauseMessage } from "./livePauseMessage";

// A lower level is a change of state, not a success.
const LEVEL_RANK = { view: 0, comment: 1, edit: 2 } as const;
// One warning for a lowered member level: a newer one replaces it, and an
// ended membership takes it back, since the band then says what is left.
const LOWERED_LEVEL_NOTICE = "member-level-lowered";

// A share capture lists the files it kept out. Their paths are for the person
// to use elsewhere, so they copy as a named list, not a report.
function shareCaptureCopy(
  paths: readonly string[],
): Pick<WorkspaceErrorNotice, "filePaths" | "copy"> {
  return {
    filePaths: paths,
    ...(paths.length ? { copy: { label: "Copy file paths", text: paths.join("\n") } } : {}),
  };
}

// One Notices row per bookmark page an archive refused.
function archiveRefusalIdentity(workspaceId: string, path: string): string {
  return `chat-archive-refused:${workspaceId}:${path}`;
}

type FailedMove = { move: PendingTreeMove; destinationTaken: boolean };

const isTreeMove = (change: PendingTreeChange): change is PendingTreeMove =>
  change.kind === "file" || change.kind === "folder";

// One Explorer notice for several failed moves or deletes, named by each
// change's ends, as moveFailureIdentity names one move.
function batchFailureIdentity(workspaceId: string, changes: readonly PendingTreeChange[]): string {
  const ends = changes.map((change) =>
    JSON.stringify(isTreeMove(change) ? [change.fromPath, change.toPath] : [sourcePath(change)]),
  );
  return `batch:${JSON.stringify([workspaceId, ends.sort()])}`;
}

// What a listing says of a failed move: made, or its destination taken.
function failedMoveNow(
  failed: FailedMove,
  files: Parameters<typeof listedMoveEnds>[1],
  folders: Parameters<typeof listedMoveEnds>[2],
) {
  const ends = listedMoveEnds(failed.move, files, folders);
  return {
    made: ends.to && !ends.from && !failed.destinationTaken,
    taken: ends.to && (ends.from || failed.destinationTaken),
  };
}

function failedMovesChanged(
  notices: Iterable<readonly FailedMove[]>,
  files: Parameters<typeof listedMoveEnds>[1],
  folders: Parameters<typeof listedMoveEnds>[2],
) {
  for (const failed of notices) {
    for (const one of failed) {
      const now = failedMoveNow(one, files, folders);
      if (now.made || now.taken !== one.destinationTaken) return true;
    }
  }
  return false;
}

function groupsMountingNewDocument(current: WorkbenchState, next: WorkbenchState): string[] {
  return next.editorGroups.flatMap((after) => {
    const before = current.editorGroups.find((group) => group.id === after.id);
    return after.activeTab !== before?.activeTab &&
      after.activeTab !== null &&
      !TAB_KINDS[parseTab(after.activeTab).kind].virtual
      ? [after.id]
      : [];
  });
}

export function pendingHeadingTargetForOpen(
  path: string,
  target?: HeadingTarget,
): { path: string; target: HeadingTarget } | null {
  return target ? { path, target } : null;
}

export type Workspace = WorkspaceSummary;
const EMPTY_SHARE_MOUNTS: NonNullable<Workspace["shareMounts"]> = [];
// While the workspace's folder is missing, its cover says what happened, so
// Notices shows nothing that the missing folder caused.
const NO_NOTICES: readonly never[] = [];

const LazyOwnerAppReviewDialog = preloadableLazy(() =>
  import("./OwnerAppPublication").then((mod) => mod.OwnerAppReviewDialog),
);

type AppReviewSession = AppReviewOpenRequest & {
  instance: number;
  surface: "tab" | "panel";
  forMembers: boolean;
};

type PausedAppReview = AppReviewSession & {
  datasetPath: string;
  groupId: string;
  focusSeq: number;
};

type CollectionBackTrailEntry = {
  recordId: string;
  trail: readonly CollectionRecordReturn[];
};

export function pruneCollectionBackTrails(
  trails: Record<string, CollectionBackTrailEntry>,
  editorGroups: WorkbenchState["editorGroups"],
): Record<string, CollectionBackTrailEntry> {
  const keys = Object.keys(trails);
  if (keys.length === 0) return trails;
  const liveKeys = new Set<string>();
  for (const group of editorGroups) {
    for (const tab of group.tabs) {
      const parsed = parseTab(tab.path);
      if (parsed?.kind === "collection" && parsed.collectionPath !== null) {
        liveKeys.add(`${group.id}\0${parsed.collectionPath}`);
      }
    }
  }
  let changed = false;
  const next: Record<string, CollectionBackTrailEntry> = {};
  for (const key of keys) {
    if (liveKeys.has(key)) next[key] = trails[key]!;
    else changed = true;
  }
  return changed ? next : trails;
}
const MARKDOWN_PRELOAD_IDLE_DELAY_MS = 150;

// How often an open workspace re-reads the share state only the relay knows:
// a recipient's mounts, and a granter's waiting changes. Slow on purpose —
// neither is urgent, and both cost a relay round trip per workspace.
const SHARE_RELAY_POLL_MS = 5 * 60 * 1000;

// The Notices row of a shared view whose refresh can't read its collision record.
const SHARE_COLLISION_RECORD_ROW = "share-collision-record";
// One row for the Collections list read, which a later failure replaces.
const COLLECTIONS_READ = "collections-read";
type ShareViewRefreshTrigger = NonNullable<RefreshSharedViewPayload["trigger"]>;
const SHARE_EDITING_NOT_READY_ROW = "share-editing-not-ready";

// What a refresh that set a shared view's collision record aside tells the
// person, whether the refresh then completed or failed.
function collisionRecordSetAsideMessage(): string {
  return "dohc could not read its list of your files that share a path with a shared file. Your files stay separate.";
}

const COMMANDS_RUN_UNDER_COVER: ReadonlySet<CommandId> = new Set([
  "settings",
  "settings-appearance",
  "settings-agents",
  "open-workspace",
  "quick-open",
  "connect-cloud",
  "check-updates",
  "download-update",
  "install-update",
  "toggle-theme",
  "zoom-in",
  "zoom-out",
  "zoom-reset",
]);
const COMMANDS_DROPPED_UNDER_COVER: ReadonlySet<CommandId> = new Set([
  "open-home",
  "close-tab",
  "reopen-closed-tab",
  "next-tab",
  "previous-tab",
  "new-editor-group-right",
  "toggle-markdown-source",
  "share-file",
  "toggle-sidebar",
  "toggle-about",
]);

export const WORKBENCH_PERSIST_DELAY_MS = 500;
// How long after admission the opening cover says it waits for the saved tabs.
export const COVER_WAIT_LINES_MS = 5_000;
// Once the workbench shows, the island's tab takes Play's picture over, or the picture goes after this long.
export const ARRIVAL_HANDOVER_MS = 1_000;
// Where a new workspace's island tab body will start in the cover, below the tab strip and the app toolbar. It starts
// past the sidebar, which a narrow window shrinks.
const ISLAND_TAB_TOP = 36 + 36;

function scheduleMarkdownEditorPreload(): () => void {
  let idleHandle: number | null = null;
  let fired = false;
  const timerHandle = globalThis.setTimeout(() => {
    fired = true;
    if (typeof globalThis.requestIdleCallback === "function") {
      idleHandle = globalThis.requestIdleCallback(preloadMarkdownEditor, {
        timeout: 1_000,
      });
      return;
    }
    preloadMarkdownEditor();
  }, MARKDOWN_PRELOAD_IDLE_DELAY_MS);

  return () => {
    if (!fired) globalThis.clearTimeout(timerHandle);
    if (idleHandle !== null && typeof globalThis.cancelIdleCallback === "function") {
      globalThis.cancelIdleCallback(idleHandle);
    }
  };
}

function ancestorDirs(path: string): string[] {
  const segments = path.split("/");
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join("/"));
}

function uniqueNewPath(
  files: WorkspaceFileEntry[],
  folders: string[],
  stem: string,
  extension = "",
): string {
  const occupied = new Set(
    [...files.map((file) => file.path), ...folders].map((path) => path.toLowerCase()),
  );
  const base = `${stem}${extension}`;
  if (!occupied.has(base.toLowerCase())) return base;
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${stem} ${index}${extension}`;
    if (!occupied.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem} ${Date.now()}${extension}`;
}

// A new page someone gave a title, an icon or a body. One that has none, or
// only blank space in its body, leaves nothing behind.
function typedNewPage(page: { draft: string; body: string }): boolean {
  const { meta } = parseFrontmatter(page.draft);
  return (
    displayFrontmatterValue(meta.title) !== "" ||
    displayFrontmatterValue(meta.icon) !== "" ||
    page.body.trim() !== ""
  );
}

// A new page's text as its file would hold it: the title and icon, then the
// body as it was typed.
function newPageText(page: { draft: string; body: string }): string {
  if (page.body === "") return page.draft;
  return page.draft === ""
    ? `${page.body}\n`
    : `${page.draft.replace(/\n+$/, "")}\n\n${page.body}\n`;
}

type EditorFocus = {
  groupId: string;
  tab: WorkbenchTab | null;
};

function editorFocus(state: WorkbenchState): EditorFocus {
  const group = activeGroup(state);
  return {
    groupId: group.id,
    tab: group.tabs.find((tab) => tab.path === group.activeTab) ?? null,
  };
}

function hasEditorFocus(state: WorkbenchState, focus: EditorFocus): boolean {
  const current = editorFocus(state);
  return current.groupId === focus.groupId && current.tab === focus.tab;
}

// A group's app slot, and the kept app's page that lies over it. A group's
// place in the layout names both, so a reorder moves the page with it.
const appSlotAnchor = (groupIndex: number) => `--editor-group-app-${groupIndex}`;
const appPageId = (groupIndex: number) => `editor-group-app-${groupIndex}`;
function appPlacement(groupIndex: number): CSSProperties {
  return {
    positionAnchor: appSlotAnchor(groupIndex),
    top: "anchor(top)",
    right: "anchor(right)",
    bottom: "anchor(bottom)",
    left: "anchor(left)",
  };
}

function InvalidSitePathFallback({
  activeTab,
  onClose,
}: {
  activeTab: string | null;
  onClose: () => void;
}) {
  useEffect(() => {
    console.error("[desktop] invalid site tab path", {
      activeTab,
      detail: "active tab matched site tab format but groupSiteRoot parsed to null",
    });
    onClose();
  }, [activeTab, onClose]);

  return null;
}

// What the workspace's chats and Collections read once per workspace visit.
function WorkspaceReads(props: {
  workspaceId: string;
  deleteRoleKey: string;
  admitted: boolean;
  shareAccessCurrent: EventTarget;
  children: ReactNode;
}) {
  return (
    <CollectionFieldMarksProvider workspaceId={props.workspaceId}>
      <MessageDeleteRole
        workspaceId={props.workspaceId}
        refreshKey={props.deleteRoleKey}
        admitted={props.admitted}
        shareAccessCurrent={props.shareAccessCurrent}
      >
        {props.children}
      </MessageDeleteRole>
    </CollectionFieldMarksProvider>
  );
}

// The sync states in which the workspace last reached its server.
const REACHED_STATES: ReadonlySet<SyncStatusResult["state"]> = new Set([
  "synced",
  "syncing",
  "local-changes",
  "conflict",
]);

/**
 * A record's body in a Collection tab's record panel. While it is on the page, the shell knows which record's
 * file that tab's group edits. The body keeps its actions in a row of its own.
 */
function RecordBody(props: {
  bodies: { current: Map<string, { tab: WorkbenchTab; path: string }> };
  groupId: string;
  tab: WorkbenchTab;
  path: string;
  children: ReactNode;
}) {
  const { bodies, groupId, tab, path } = props;
  useEffect(() => {
    const body = { tab, path };
    bodies.current.set(groupId, body);
    return () => {
      if (bodies.current.get(groupId) === body) bodies.current.delete(groupId);
    };
  }, [bodies, groupId, tab, path]);
  return <OwnActionsRow>{props.children}</OwnActionsRow>;
}

// Lists the drafts main keeps for the workspace again. A failed read files a
// notice whose Try again reads again.
function recoverLiveDrafts(
  workspaceId: string,
  isCurrent: () => boolean,
  report: (message: string, error: unknown, retry: () => void) => void,
): void {
  const recover = (): void => {
    void loadLiveDraftRecovery(workspaceId, isCurrent).catch((error: unknown) => {
      if (isCurrent()) report("dohc could not read set-aside edits.", error, recover);
    });
  };
  recover();
}

// One mount per workspace visit: file list, selection, dialogs and late answers
// are workspace-local and must never leak from workspace A into workspace B.
export function DesktopWorkspaceShell(props: Parameters<typeof WorkspaceShell>[0]) {
  return (
    <WorkspaceSessionProvider
      key={props.workspace.workspaceId}
      workspaceId={props.workspace.workspaceId}
    >
      <WorkspaceShell {...props} />
    </WorkspaceSessionProvider>
  );
}

function preloadActiveFileViews(state: WorkbenchState): void {
  if (state.sidebarVisible && state.activeView === "sharing") preloadSharingView();
  if (state.aboutVisible) preloadAboutPanels();
  for (const group of state.editorGroups) {
    if (group.activeTab !== null) preloadViewForTab(group.activeTab);
  }
}

function WorkspaceShell(props: {
  workspace: Workspace;
  workspaces: Workspace[];
  userSettings: DesktopUserSettingsResult | null;
  refreshWorkspaceRegistry: () => Promise<Workspace[]>;
  // A notice's Open passes what to open once the workspace is ready.
  onSwitchWorkspace: (workspace: Workspace, open?: NoticeTarget) => void;
  // May reject: the shell shows why, with a retry.
  onManageWorkspaces?: () => void | Promise<void>;
  handoffStatus?: ShareHandoffStatus;
  onDismissShareHandoff?: () => void;
  onShareHandoffOpened?: () => void;
  connectServerUrl?: string | null;
  onConnectServerShown?: () => void;
  // Notices sent to this person, owned above the shell.
  sentNotices?: SentNotices;
  // The account deletion review, owned above the shell.
  accountDeletion: AccountDeletion;
  openOnReady?: NoticeTarget;
  // Create and play made this workspace: the cover shows the island until its tab does.
  arrival?: boolean;
  // Forget left this window showing this workspace, so it can no longer
  // edit it. OpenElsewhere: another window shows it now.
  oldWindow?: { readonly openElsewhere: boolean } | null;
}) {
  const workspaceSession = useWorkspaceSession();
  const workspaceShareMounts = props.workspace.shareMounts ?? EMPTY_SHARE_MOUNTS;
  const {
    files,
    folders,
    fileIndex,
    filesRevalidated,
    listingsSettled,
    fileListingCommit,
    invalidateVisibility,
    refreshFiles,
    hasCommittedListing,
    newestFilesRequest,
    prepareRestoredTabPruning,
    visibility: listingVisibility,
  } = useWorkspaceListing(props.workspace.workspaceId);
  // Main's single answer to "does anything record here": when the
  // open-time decision produced no recorder (a shared view or a failed
  // capture build), every engine-history call can only error.
  const statusSaysNoRecorder = (status: SyncStatusResult | null) =>
    Boolean(
      status?.historyShareView || status?.historyRecordingUnavailable || status?.engineStoreRefused,
    );
  // Whether main's capture decision for this workspace has landed. The
  // surfaces that call on mount need it, and no reading of the status can
  // supply it:
  //
  // - `statusSaysNoRecorder(null)` is false, so a missing status reads as a
  //   recorder (the first fix attempt).
  // - Main registers the workspace's activity entry before it awaits the
  //   capture build, with the recorder fields at their "nothing is wrong"
  //   defaults (`workspaceActivity.ts`). So a present status reads as a
  //   recorder too, while the build is still running.
  //
  // Both are the same mistake: a default read as an answer. `openWorkspace`
  // resolving is the answer, and it is the only one available here — main
  // awaits the capture build before it returns, and `getSyncStatus` does not
  // await anything at all (its handler reads the entry as it stands).
  const [captureDecidedFor, setCaptureDecidedForState] = useState<string | null>(null);
  // Mirror of the same fact, for the callbacks that must consult it without
  // recreating `refreshHistory`. The workspace-open effect is owned by the
  // renderer selection alone, so a settings-driven callback change cannot
  // open the workspace again.
  const captureDecidedRef = useRef<string | null>(null);
  const setCaptureDecidedFor = useCallback((decidedFor: string) => {
    captureDecidedRef.current = decidedFor;
    setCaptureDecidedForState(decidedFor);
  }, []);
  // The folder a Member app was just promoted into: its app page opens Review app for Workspace members.
  const [promotedApp, setPromotedApp] = useState<string | null>(null);
  // Play or Add's island: its tab opens, waits while dohc approves it, then runs or opens Review app.
  const [seededApp, setSeededApp] = useState<{
    root: string;
    open: boolean;
    review: boolean;
    approving: boolean;
  } | null>(null);
  const [arrival, setArrival] = useState(props.arrival === true);
  const arrivalShown = useCallback(() => setArrival(false), []);
  // Set during render once the stop state is known, below.
  const workspaceStoppedRef = useRef(false);
  const {
    shown: dialog,
    set: setDialog,
    stop: stopDialogs,
    settingsScrim,
  } = useShellDialogs(workspaceStoppedRef);
  const cloudOpen = dialog.cloud !== undefined;
  const cloudRenew = dialog.cloud?.renew ?? false;
  const settingsSection = dialog.settings?.section ?? null;
  const shareTarget = dialog.share ?? null;
  const openShare = dialog.openShare ?? null;
  // Counts each Sign in again. Keyed on it, a renewal dialog already open
  // starts over, as a newly opened one would, though nothing else changed.
  const [cloudRenewal, setCloudRenewal] = useState(0);
  const isShareView = props.workspace.shareView !== undefined;
  // The list's Stop until it answers, so the list shows it again after a reopen.
  const liveStopRunning = useRef<LiveDocumentStopRunning | null>(null);
  const [liveStopsFinished, setLiveStopsFinished] = useState(0);
  // A shared view has no live-document list.
  const openLiveDocuments = useCallback(
    (reveal: string | null = null) => {
      if (!isShareView) setDialog("liveDocuments", { reveal });
    },
    [isShareView, setDialog],
  );
  const [openAppReview, setOpenAppReview] = useState<AppReviewSession | null>(null);
  const openAppReviewRef = useRef(openAppReview);
  openAppReviewRef.current = openAppReview;
  const [pausedAppReview, setPausedAppReview] = useState<PausedAppReview | null>(null);
  const pausedAppReviewRef = useRef(pausedAppReview);
  pausedAppReviewRef.current = pausedAppReview;
  const appReviewInstanceRef = useRef(0);
  const appReviewReturnFocusSeqRef = useRef(0);
  const handledAppReviewReturnFocusSeqRef = useRef(0);
  const appReviewReturnButtonRef = useRef<HTMLButtonElement | null>(null);
  const [localAppApprovals, setLocalAppApprovals] = useState<Readonly<Record<string, number>>>({});
  const [appShareUrls, setAppShareUrls] = useState<Readonly<Record<string, string | null>>>({});
  const [failedAppShareKeys, setFailedAppShareKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [appShareRetryNonce, setAppShareRetryNonce] = useState(0);
  const setOpenShare = useCallback(
    (share: NoticeShare | "blank" | null) => setDialog("openShare", share),
    [setDialog],
  );
  const openSharePath =
    openShare && openShare !== "blank" ? (openShare.path ?? undefined) : undefined;
  const handoffStatus = props.handoffStatus ?? { status: "idle" as const };
  useEffect(() => {
    if (handoffStatus.status !== "idle") setOpenShare(null);
  }, [handoffStatus.status, setOpenShare]);
  // Sharing's Open: a copy already on this computer opens where it is;
  // otherwise the Open surface asks for a folder.
  const openReceivedShare = useCallback(
    (share: RelayShareReceivedRow) => {
      const copy = props.workspaces.find(
        (candidate) => candidate.shareView?.shareId === share.shareId,
      );
      if (copy) {
        props.onSwitchWorkspace(copy);
        return;
      }
      setOpenShare({
        resolvedShare: { shareId: share.shareId, shareCode: share.shareCode, share },
        level: shareLevel(share),
        path: null,
      });
    },
    [props.workspaces, props.onSwitchWorkspace, setOpenShare],
  );
  // Inline folder creates routed INTO the explorer (palette/menu).
  const [newFolderRequest, setNewFolderRequest] = useState<number | null>(null);
  const [collectionRecordFocus, setCollectionRecordFocus] = useState<
    (CollectionRecordFocus & { groupId: string; collectionPath: string }) | null
  >(null);
  const [collectionBackTrails, setCollectionBackTrails] = useState<
    Record<string, CollectionBackTrailEntry>
  >({});
  const [wb, setWbState] = useState<WorkbenchState>(defaultWorkbenchState);
  // wbRef holds the newest workbench, set with each write rather than after
  // commit. Handlers read it to choose what to act on, and a keydown can
  // arrive between a commit and React's passive effects.
  const wbRef = useRef(wb);
  const writeWb = useCallback((next: WorkbenchState) => {
    wbRef.current = next;
    setWbState(next);
    setCollectionBackTrails((current) => pruneCollectionBackTrails(current, next.editorGroups));
    setCollectionRecordFocus((current) => {
      if (!current) return current;
      const path = collectionTabPath(current.collectionPath);
      return next.editorGroups.some(
        (group) => group.id === current.groupId && group.tabs.some((tab) => tab.path === path),
      )
        ? current
        : null;
    });
  }, []);

  const workspaceId = props.workspace.workspaceId;
  const focusRoot = useRef<HTMLDivElement>(null);
  useFocusReturn(true, focusRoot, () =>
    document.querySelector<HTMLElement>('[data-focus-surface="workspace"]'),
  );
  useFocusSurface(focusRoot, () => null);
  const openTabs = useMemo(() => allTabs(wb), [wb.editorGroups]);
  const {
    callbacksForEditor,
    dirtyPaths,
    unsettledPaths,
    failedPaths,
    onTabSettled,
    hasDrafts,
    flushStableDrafts,
    undoForEditor,
    toggleSource,
    beginLineageOperation,
    beginDraftOperation,
  } = useEditorRegistry(workspaceId, openTabs);
  const flushActiveDraft = useCallback(() => flushStableDrafts(), [flushStableDrafts]);
  // The record whose body each group's Collection tab draws in its record panel. That body's
  // editor is registered under the Collection's tab, so an open of the record's own file in
  // another group finds it here, and saves its text first as it does a file tab's.
  const recordBodies = useRef(new Map<string, { tab: WorkbenchTab; path: string }>());
  const collectionLineage = useCollectionWriteLineage(workspaceId);

  // `openWorkspace` installs main's exact renderer session before it waits
  // for watcher readiness. Its response is the renderer's existing proof that
  // both happened; there is no separate admission IPC. Exact-session bootstrap
  // reads wait for that proof before they reach main. The shell mounts once
  // per workspace visit (DesktopWorkspaceShell keys it), so the proof and
  // `superseded` belong to this visit: an answer that lands after the shell
  // unmounts checks `superseded` and repaints nothing.
  const switchTimelineToken = useRef<ReturnType<typeof rendererMarks.startSwitch> | null>(null);
  // Passive effects run after the new keyed shell commits. Starting here
  // excludes abandoned renders while still preceding every async readiness
  // effect declared below.
  useEffect(() => {
    switchTimelineToken.current = rendererMarks.startSwitch();
  }, []);
  const markCurrentSwitchPhase = useCallback(
    (phase: SwitchCompletionPhase, details?: SwitchPhaseDetails) => {
      const token = switchTimelineToken.current;
      return token !== null && rendererMarks.markSwitchPhase(token, phase, details);
    },
    [],
  );
  const [workspaceAdmission] = useState(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    return { promise, resolve, superseded: false };
  });
  useEffect(
    () => () => {
      workspaceAdmission.superseded = true;
      workspaceAdmission.resolve();
    },
    [workspaceAdmission],
  );
  const [workspaceIsReady, setWorkspaceIsReady] = useState(false);
  const { agentSetup } = useAgentSetup(
    workspaceId,
    props.userSettings,
    settingsSection,
    workspaceIsReady,
  );

  const [workspaceOpenFailure, setWorkspaceOpenFailure] = useState<{
    message: string;
    // The error as it arrived, for Copy details.
    cause?: string;
    // The folder can never be a workspace, so Remove from list replaces Try
    // again.
    notAWorkspace?: true;
    // Admission stopped on pending writes or retained failures from another
    // workspace. Resolving the last blocker retries the open without a click.
    blockedOnCollectionWrites?: boolean;
  } | null>(null);
  const [workspaceOpenAttempt, setWorkspaceOpenAttempt] = useState(0);
  const retryWorkspaceOpen = () => {
    setWorkspaceOpenFailure(null);
    setWorkspaceOpenAttempt((attempt) => attempt + 1);
  };
  // Admission must wait for ANOTHER workspace's accepted writes: they still
  // need that workspace's renderer session, which `openWorkspace` revokes.
  // This workspace's own failures never block its admission.
  const admissionBlockedOnWrites = useCollectionWritesBlockingAdmission(workspaceId);
  useEffect(() => {
    if (!workspaceOpenFailure?.blockedOnCollectionWrites) return;
    if (admissionBlockedOnWrites) return;
    // Pending saves, schema mutations, and retained failures have all cleared.
    setWorkspaceOpenFailure(null);
    setWorkspaceOpenAttempt((attempt) => attempt + 1);
  }, [admissionBlockedOnWrites, workspaceOpenFailure]);
  // Set-aside recovery markers: every path holding a draft marks its
  // tab and Open Editors row — inactive tabs included, because the store is
  // knowable for all of them. Deliberately not part of
  // activeTabDirty, which drives save-first machinery that cannot save these.
  // The store outlives tabs and version switches, so no
  // save-first prompt is owed.
  const recoveryPaths = useOrphanedDraftPaths(workspaceId);
  // The global recovery list (the close dialog, above this shell) labels
  // rows with the name the UI shows here, because the raw id is a UUID.
  useEffect(() => {
    noteWorkspaceLabel(workspaceId, workspaceName(props.workspace));
  }, [workspaceId, props.workspace]);
  const refreshShareViewRef = useRef<
    (trigger?: ShareViewRefreshTrigger) => Promise<ShareViewRefresh>
  >(async () => "current");
  // Set below once the account and the share view are known.
  const otherAccountNotice = useRef<OtherAccountNotice | null>(null);
  const readOtherAccountNotice = useCallback(() => otherAccountNotice.current, []);
  const retryRefusedSharedView = useCallback(() => {
    void refreshShareViewRef.current();
  }, []);
  const {
    shellErrors,
    hideShellError,
    reportShellError,
    reportButtonError,
    reportShellFailure,
    reportOpenFolderFailure,
    reportShareCapture,
    clearKind,
    reportLaneFailure,
    reportSearchError,
    clearSearchError,
    reportSyncFailure,
    showSyncRefusals,
    clearSyncFailure,
    reportAppNotice,
    reportCollectionsWaiting,
    clearCollectionsWaiting,
    reportImportSkips,
    showRetainedCopies,
    showSavedTabsNotice,
    reportRecoveryUnavailable,
    reportSecretKeyUnavailable,
    reportProtectedFiles,
    showHistoryPaused,
    showTabLimitError,
    clearTabLimitError,
    showSettingsFileNotice,
    showSuccessNotice,
    showWarningNotice,
    showScheduleHostNotice,
    showReportsNotice,
    showKeptCopies,
    showKeptCopySaved,
    showOutsideCopies,
    showCaptureRecoveries,
    showMergeRemovals,
    showCaptureHolds,
    showDirectWriteNotice,
    dismissShellError,
    retryShellError,
    setShellRetryBusy,
    runShellErrorAction,
    clearIdentity,
    noticeOwner,
    privacySettingsAction,
    keepCollectionsHere,
    reportOtherAccount,
  } = useShellError(
    workspaceId,
    props.workspace.shareView ? retryRefusedSharedView : undefined,
    readOtherAccountNotice,
  );
  const shellErrorsRef = useRef(shellErrors);
  shellErrorsRef.current = shellErrors;
  // A document's "Stopping live editing" row, while it stands, already says its Stop waits and keeps its actions.
  const stoppingRowStands = (id: string, objectId: string) =>
    shellErrorsRef.current.some(
      (error) =>
        error.identity === `owner-live-quarantine:${id}:${objectId}` &&
        error.title?.startsWith("Stopping live editing"),
    );
  const stopAndRestore = useStopAndRestore(workspaceId, {
    ready: workspaceIsReady && !props.workspace.shareView,
    onError: (fallback, error, retry, identity) =>
      reportShellError(fallback, error, retry, undefined, identity),
  });
  useScheduleHostNotice({
    workspaceId,
    ready: workspaceIsReady,
    show: showScheduleHostNotice,
    report: reportShellFailure,
  });
  const reportCollectionCopiesLeft = useCallback(
    (notice: { message: string; toast: boolean; retry: () => void }) =>
      reportShellFailure({
        message: notice.message,
        retry: notice.retry,
        quiet: !notice.toast,
        kind: "collection-copies-left",
      }),
    [reportShellFailure],
  );
  const clearCollectionCopiesLeft = useCallback(
    () => clearKind("collection-copies-left"),
    [clearKind],
  );
  const collectionCopiesLeftNotice = useCollectionCopiesLeftNotice({
    report: reportCollectionCopiesLeft,
    clear: clearCollectionCopiesLeft,
  });
  useWorkspacePathOpenFailures(workspaceId, reportShellFailure);
  useAccessSavedNotice(workspaceId, props.workspace.shareView?.accessSaved, reportShellFailure);
  // The updater's state, for the title bar, the stopped workspace, the
  // palette, and the menus.
  const desktopUpdate = useDesktopUpdate(reportShellFailure);
  const clearUpdateFailure = useCallback(() => clearKind("update"), [clearKind]);
  useUpdateFailureNotices(
    desktopUpdate,
    workspaceId,
    reportShellFailure,
    clearUpdateFailure,
    showSuccessNotice,
  );
  const runDesktopUpdate = desktopUpdate.run;
  // The row or lane Settings search opened the Sharing view on.
  const [sharingFocus, setSharingFocus] = useState<SharingFocus | null>(null);
  const aboutFocusNonce = useRef(0);
  const [aboutFocusSection, setAboutFocusSection] = useState<{
    id: "access" | "chats";
    nonce: number;
    path: string;
    workspaceId: string;
  } | null>(null);
  const [sidePaneChatState, setSidePaneChatState] = useState<{
    workspaceId: string;
    path: string;
    openNonce: number;
  } | null>(null);
  const fileCommentNonce = useRef(0);
  const [fileCommentRequestNonce, setFileCommentRequestNonce] = useState(0);
  const clearFileCommentRequest = useCallback(() => setFileCommentRequestNonce(0), []);
  const clearSharingFocus = useCallback(() => setSharingFocus(null), []);
  // Keeps the row to scroll to, and drops the open the view has taken.
  const takeSharingOpen = useCallback(
    () =>
      setSharingFocus((focus) =>
        focus?.open ? { lane: focus.lane, shareId: focus.shareId } : focus,
      ),
    [],
  );
  // Share removals from Chats, Sharing and the share dialog: one
  // notice with Undo, held here so it outlives the surface that removed the
  // access. Each removal and Undo counts, so an open Sharing view reads again.
  const [sharesRevision, sharesChanged] = useReducer((revision: number) => revision + 1, 0);
  const [disconnectedLinkAgents, linkAgentDisconnected] = useDisconnectedLinkAgents();
  const shareRemovals = useShareRemovalNotices({
    workspaceId,
    showSuccessNotice,
    reportShellFailure,
    clearIdentity,
    onSharesChanged: sharesChanged,
    onAgentDisconnected: linkAgentDisconnected,
  });
  // For surfaces that report a failure as one sentence, with the error that
  // caused it when they have one. One stable identity: ChatsView keys its
  // polls and subscriptions off onError, so a fresh arrow per shell render
  // tore them down and re-armed them every render.
  const reportFailureMessage = useCallback(
    (message: string, cause?: unknown, retry?: () => void, identity?: string) =>
      reportShellFailure({
        message,
        cause,
        ...(retry ? { retry } : {}),
        ...(identity !== undefined ? { identity } : {}),
      }),
    [reportShellFailure],
  );
  // A failed move's row goes once the move happens, by any route. A move made
  // through the CLI or MCP reaches the shell only as workspace activity and
  // the listing that follows. But a listing can come from a walk main made
  // while it was still undoing a refused move. So a listing only raises the
  // question: when one shows a failed move's ends changed, the shell asks for
  // a full listing, which main walks anew, and only that answer decides. One
  // question is out at a time. If a listing lands while it is out, the newest
  // listing is checked against the answer after, and a change there asks again.
  // A destination listed beside the source was taken, and counts only after
  // an answer shows it gone, since a deleted source would look the same.
  // Each notice's failed moves, by its identity: one move, or a batch's
  // moves, whose notice goes once any of them is made.
  const listing = useRef({ files, folders });
  listing.current = { files, folders };
  const failedMoves = useRef(new Map<string, FailedMove[]>());
  // Each Explorer notice for several failed changes, by its identity, with
  // the paths those changes start from. The shell keeps them with Notices,
  // which outlive a hidden sidebar.
  const refusedBatchesRef = useRef(new Map<string, ReadonlySet<string>>());
  const clearFailedMove = useCallback(
    (identity: string) => {
      failedMoves.current.delete(identity);
      refusedBatchesRef.current.delete(identity);
      clearIdentity(identity);
    },
    [clearIdentity],
  );
  const confirming = useRef<"idle" | "asking" | "again">("idle");
  const confirmFailedMoves = useCallback(async () => {
    // A listing that lands during the await can set the ref, so a call reads it.
    const askedAgain = () => confirming.current === "again";
    do {
      confirming.current = "asking";
      const asked = new Map(failedMoves.current);
      // A failed listing keeps the rows, and the next activity asks again.
      const answer = await refreshFiles().catch(() => null);
      if (!answer) continue;
      for (const [identity, failed] of asked) {
        if (failedMoves.current.get(identity) !== failed) continue;
        const now = failed.map((one) => failedMoveNow(one, answer.files, answer.folders ?? []));
        if (now.some((one) => one.made)) clearFailedMove(identity);
        else
          failed.forEach((one, index) => {
            one.destinationTaken = now[index]!.taken;
          });
      }
    } while (
      askedAgain() &&
      failedMovesChanged(
        failedMoves.current.values(),
        listing.current.files,
        listing.current.folders,
      )
    );
    confirming.current = "idle";
  }, [refreshFiles, clearFailedMove]);
  useEffect(() => {
    if (!fileListingCommit) return;
    if (confirming.current !== "idle") confirming.current = "again";
    else if (failedMovesChanged(failedMoves.current.values(), files, folders))
      void confirmFailedMoves();
  }, [fileListingCommit, files, folders, confirmFailedMoves]);
  // Explorer's failures. A move refused for live editing opens Live
  // documents, at the page's row for a page, whose words name the action that
  // ran. A refused Undo keeps the Explorer's words.
  const reportExplorerError = useCallback(
    (
      message: string,
      cause?: unknown,
      retry?: () => void,
      change?: PendingTreeChange | PendingTreeChange[],
      livePage?: LivePageRefused,
    ) => {
      const batch = Array.isArray(change) ? change : undefined;
      const one = Array.isArray(change) ? undefined : change;
      const move = one && isTreeMove(one) ? one : undefined;
      const deleted =
        one && (one.kind === "delete-file" || one.kind === "delete-folder") ? one : undefined;
      const identity = batch
        ? batchFailureIdentity(workspaceId, batch)
        : move
          ? moveFailureIdentity(workspaceId, move)
          : deleted && isLiveEditingRefusal(cause)
            ? deleteRefusalIdentity(workspaceId, deleted.path)
            : undefined;
      // A notice for several changes goes once one of them happens.
      if (batch && identity !== undefined)
        refusedBatchesRef.current.set(identity, new Set(batch.map(sourcePath)));
      // A Try again keeps what the first failure knew of each destination.
      const moves = batch ? batch.filter(isTreeMove) : move ? [move] : [];
      if (identity !== undefined && moves.length > 0) {
        const before = failedMoves.current.get(identity) ?? [];
        failedMoves.current.set(
          identity,
          moves.map((each) => {
            const ends = listedMoveEnds(each, listing.current.files, listing.current.folders);
            const known = before.find(
              (failed) =>
                failed.move.fromPath === each.fromPath && failed.move.toPath === each.toPath,
            );
            return {
              move: each,
              destinationTaken: known?.destinationTaken === true || (ends.from && ends.to),
            };
          }),
        );
      }
      if (!livePage && !isLiveFolderRefusal(cause))
        return reportFailureMessage(message, cause, retry, identity);
      const reveal = livePage && "path" in livePage ? livePage.path : null;
      reportShellFailure({
        cause,
        ...(retry ? { retry } : {}),
        ...(identity !== undefined ? { identity } : {}),
        ...(!livePage || livePage.action === "undo"
          ? { message }
          : "path" in livePage
            ? {
                title: livePageTitle(livePage.path, livePage.action),
                message: livePageBody(livePage.action),
              }
            : {
                title: livePagesTitle(livePage.paths, livePage.action),
                message: livePagesBody(livePage.action),
                details: livePage.paths.map((path) => ["File", path, path.length] as const),
              }),
        action: {
          label: "Open Live documents",
          run: () => {
            openLiveDocuments(reveal);
          },
        },
        target: { to: "live-documents", ...(reveal === null ? {} : { reveal }) },
      });
    },
    [reportFailureMessage, reportShellFailure, openLiveDocuments],
  );
  // Chats' failures. An archive refused for live editing opens Live documents
  // at the page's row, and the page's archive takes the refusal back. Other
  // failures can name their own notice and offer an action in place of Try again.
  const reportChatsError = useCallback(
    (
      message: string,
      cause?: unknown,
      retry?: () => void,
      refusedPage?: string,
      notice?: ChatErrorNotice,
    ) => {
      if (!isLivePageOwnedRefusal(cause))
        return reportShellFailure({ message, cause, ...(retry ? { retry } : {}), ...notice });
      const id = workspaceId,
        { title, words } = readError(cause);
      reportShellFailure({
        cause,
        ...(retry ? { retry } : {}),
        ...(title ? { title } : {}),
        message: words ?? message,
        ...(refusedPage !== undefined ? { identity: archiveRefusalIdentity(id, refusedPage) } : {}),
        action: {
          label: "Open Live documents",
          run: () => {
            openLiveDocuments(refusedPage ?? null);
          },
        },
        target: {
          to: "live-documents",
          ...(refusedPage === undefined ? {} : { reveal: refusedPage }),
        },
      });
    },
    [reportShellFailure, openLiveDocuments, workspaceId],
  );
  const onChatBookmarkArchived = useCallback(
    (path: string) => clearIdentity(archiveRefusalIdentity(workspaceId, path)),
    [clearIdentity, workspaceId],
  );
  // The workspace's Button runs report through this shell's toasts, so they go with it.
  useEffect(() => () => disposeAutomationButtons(workspaceId), [workspaceId]);
  const onWorkspaceSettingsRead = useSettingsFileNotices({
    workspaceId,
    workspaceIsReady,
    userSettings: props.userSettings,
    show: showSettingsFileNotice,
    reportError: reportFailureMessage,
  });

  // The live-document dialog's own reads and actions, straight through to
  // main. The dialog passes the workspace it asked for, so a response can
  // never be attributed to another one.
  const loadLiveDocuments = useCallback(
    (id: string, retiredAfter?: string) =>
      bridge().listOwnerLiveDocuments({
        workspaceId: id,
        ...(retiredAfter === undefined ? {} : { retiredAfter }),
      }),
    [],
  );
  const readLiveStopRefusalForRow = useCallback(
    async (id: string, objectId: string, refusal: LiveStopRefusal) => {
      if (refusal.code !== "edits-pending") return { refusal };
      try {
        const page = await loadLiveDocuments(id);
        const row = page.documents.find((row) => !row.saveOnly && row.objectId === objectId);
        return { refusal: liveStopRefusalForRow(refusal, row), path: row?.path };
      } catch {
        return { refusal };
      }
    },
    [loadLiveDocuments],
  );
  // A Stop names the row's document. A Try again closes that document's
  // editors wherever they opened it, and no other document's at its old path.
  // The document's waiting row stays until a Stop succeeds: one that waits
  // again replaces it, even when no dialog is left to report the wait.
  const stopLiveDocument = useCallback(
    async (id: string, path: string, objectId: string, again?: LiveDocumentStopAgain) => {
      const current = () => !workspaceAdmission.superseded;
      if (current()) clearIdentity(`live-stop-edits-pending:${objectId}`);
      let result: LiveDocumentStopResult = { keptEdits: "none" };
      await withClosedEngineDocSession(
        id,
        again ? { objectId: again.objectId } : { path },
        async () => {
          result = await bridge().stopOwnerLiveDocument({
            workspaceId: id,
            path,
            objectId,
            ...(again ? { again } : {}),
          });
        },
      );
      if (current()) clearIdentity(`live-stop-waiting:${id}:${objectId}`);
      return result;
    },
    [clearIdentity, workspaceAdmission],
  );
  // Refused edits a Stop wrote into the file. Edits it kept stay in their
  // own notice, which the sync status carries.
  const liveDocumentStopped = useCallback(
    (path: string, keptEdits: "recovered" | "kept") => {
      if (keptEdits === "recovered")
        showSuccessNotice(
          `Live editing stopped for ${path}. dohc wrote your kept edits into the file.`,
        );
    },
    [showSuccessNotice],
  );
  const resumeLiveDocument = useCallback(
    (id: string, path: string) => bridge().resumeOwnerLiveDocument({ workspaceId: id, path }),
    [],
  );
  const reportPendingLiveStop = useCallback(
    (id: string, path: string, objectId: string, refusal: LiveStopRefusal, listPath = path) => {
      const current = () => !workspaceAdmission.superseded;
      const identity = `live-stop-edits-pending:${objectId}`;
      const report = () => {
        if (!current()) return;
        // The Stop answered, so it no longer waits.
        clearIdentity(`live-stop-waiting:${id}:${objectId}`);
        const needsResume = liveStopOffersResume(refusal);
        const withheld =
          refusal.code === "edits-pending" && refusal.pending === "conflict-parent-withheld";
        reportShellFailure({
          identity,
          ...(!withheld ? { title: `Live editing did not stop for ${path}` } : {}),
          message: withheld
            ? `Live editing did not stop for ${path}.`
            : liveStopMessage(refusal).replace(/^Live editing (?:didn't|did not) stop\.\s*/u, ""),
          ...(refusal.sessionHost ? { details: [["Server", refusal.sessionHost]] } : {}),
          ...(withheld
            ? {
                action: {
                  label: "Open Live documents",
                  run: () => {
                    if (current()) openLiveDocuments(listPath);
                  },
                },
                target: { to: "live-documents", reveal: listPath } as const,
              }
            : needsResume
              ? { action: { label: "Resume live editing", run: resume } }
              : liveStopAction(refusal) === "retry"
                ? { retry }
                : {}),
        });
      };
      const resume = () => {
        if (!current()) return;
        void resumeLiveDocument(id, listPath)
          .then(() => {
            if (!current()) return;
            clearIdentity(identity);
          })
          .catch((error) => {
            if (current())
              reportShellError(
                `dohc could not resume live editing for ${path}.`,
                error,
                resume,
                undefined,
                identity,
              );
          });
      };
      const retry = () => {
        if (!current()) return;
        void stopLiveDocument(id, path, objectId)
          .then((result) => {
            if (current() && result.keptEdits === "recovered")
              liveDocumentStopped(path, "recovered");
          })
          .catch((error) => {
            if (!current()) return;
            const next = readLiveStopRefusal(error);
            if (next) {
              refusal = next;
              report();
              // Try again took the row, so a Stop that waits says so as Live documents does.
            } else if (isLiveStopWaiting(error)) {
              if (!stoppingRowStands(id, objectId))
                reportShellFailure({
                  identity: `live-stop-waiting:${id}:${objectId}`,
                  title: `Stopping live editing for ${path}`,
                  message: LIVE_STOP_WAITING,
                  retry,
                });
            } else
              reportShellError(
                `dohc could not stop live editing for ${path}.`,
                error,
                retry,
                undefined,
                identity,
              );
          });
      };
      report();
    },
    [
      workspaceAdmission,
      stopLiveDocument,
      resumeLiveDocument,
      reportShellFailure,
      reportShellError,
      clearIdentity,
      liveDocumentStopped,
      openLiveDocuments,
    ],
  );
  // The dialog maps refusal codes to app-owned copy and filters diagnostics.
  const loadLiveRefusals = useCallback(async (id: string, after?: string) => {
    const page = await bridge().listOwnerLiveRefusals({
      workspaceId: id,
      ...(after === undefined ? {} : { after }),
    });
    return {
      refusals: page.refusals,
      nextCursor: page.nextCursor,
    };
  }, []);
  const retryLiveShare = useCallback(
    (id: string, shareId: string) => bridge().retryOwnerLiveShare({ workspaceId: id, shareId }),
    [],
  );
  // A refused read or action becomes the shell's own notice, which outlives
  // the dialog. Its Try again runs the dialog's retry while the dialog is
  // open, and reopens the dialog once it is not. A waiting Stop's notice is one per document,
  // apart from that document's recovery row.
  const reportLiveDocumentsError = useCallback(
    (message: string, error: unknown, retry: () => boolean, waiting?: LiveStopWaitingNotice) => {
      const again = () => {
        if (retry()) return;
        openLiveDocuments();
      };
      if (waiting) {
        if (stoppingRowStands(workspaceId, waiting.objectId)) return;
        // Copy details keeps what the error said. A plain relay error has words and no cause.
        const { cause, words } = readError(error);
        const said = cause ?? words;
        reportShellFailure({
          title: waiting.title,
          message,
          retry: again,
          details: said ? [["Cause", said] as const] : [],
          identity: `live-stop-waiting:${workspaceId}:${waiting.objectId}`,
        });
      } else reportShellError(message, error, again);
    },
    [reportShellError, reportShellFailure, openLiveDocuments, workspaceId],
  );
  // Save recovery copy, from a notice or the Live documents dialog, of the
  // kept edits the row's incident names. Set once the shell can open the copy it wrote.
  const saveLiveRecoveryCopyRef = useRef<
    (id: string, path: string, incident?: string) => Promise<void>
  >(async () => undefined);
  const saveLiveRecoveryCopyFromDialog = useCallback(
    (id: string, path: string, incident?: string) =>
      saveLiveRecoveryCopyRef.current(id, path, incident),
    [],
  );
  const readKeptEdits = useCallback(
    (id: string, objectId: string, incident: string) =>
      bridge().retryOwnerLiveQuarantine({ workspaceId: id, objectId, incident }),
    [],
  );

  const reportCloudStatusUnavailable = useCallback(
    (retry: () => void) => {
      const message = "dohc could not check this workspace's server connection.";
      reportShellError(message, new Error(message), retry);
    },
    [reportShellError],
  );
  const {
    chatCollaboration,
    refreshCloudStatus,
    readCloudStatusAgainIfBusy,
    workspaceSynced,
    cloudStatus,
    cloudStatusUnreadable,
  } = useCloudPresence(workspaceId, reportCloudStatusUnavailable, workspaceIsReady);
  // A hidden tab keeps its page's undo history only in a workspace on this
  // computer alone. Sync turned on here shows in the cloud status first.
  const localOnly =
    props.workspace.kind === "personal" &&
    props.workspace.mode === "local-first" &&
    props.workspace.sync === undefined &&
    !props.workspace.shareView &&
    !workspaceSynced;
  const pageKeys = (paths: readonly (string | null)[]) =>
    JSON.stringify(
      paths
        .map((path) => (path === null ? null : parseTab(path)))
        .filter((tab) => tab?.kind === "file")
        .map((tab) => documentKey(workspaceId, tab!.path)),
    );
  const openPageKeys = localOnly ? pageKeys(allTabs(wb).map((tab) => tab.path)) : "[]";
  const shownPageKeys = pageKeys(wb.editorGroups.map((group) => group.activeTab));
  useEffect(() => {
    keepEngineDocHistories(
      new Set(JSON.parse(openPageKeys) as string[]),
      new Set(JSON.parse(shownPageKeys) as string[]),
    );
  }, [openPageKeys, shownPageKeys]);
  useEffect(() => () => keepEngineDocHistories(new Set(), new Set()), []);
  // Sharing can start: signed in, and this workspace syncs with that account.
  const shareReady =
    !isShareView &&
    cloudStatus?.connected === true &&
    cloudStatus.workspaceSynced === true &&
    cloudStatus.workspaceSyncConnected === true;
  const {
    open: openShareDialog,
    startSetup: startShareSetup,
    cancel: cancelPendingShare,
    settle: settlePendingShare,
  } = useShareAfterSetup({
    workspaceId,
    session: workspaceSession,
    stopped: workspaceStoppedRef,
    ready: shareReady,
    setupOpen: cloudOpen || settingsSection === "cloud",
    shareView: isShareView,
    setDialog,
    refreshFiles,
    reportShellError,
    showWarningNotice,
  });

  const showSettings = useCallback(
    (section: SettingsSectionId, focus: CustomizePart | null, agent: AgentsOpen | null = null) => {
      if (section !== "cloud") cancelPendingShare();
      setDialog("settings", { section, focus, agent });
    },
    [cancelPendingShare, setDialog],
  );
  const openSettings = useCallback(
    (section: SettingsSectionId = DEFAULT_SETTINGS_SECTION) => showSettings(section, null),
    [showSettings],
  );
  const customize = useCallback(
    (part: CustomizePart) => showSettings(CUSTOMIZE_TARGETS[part].section, part),
    [showSettings],
  );
  const openAgentSettings = useCallback(
    (agentId?: string) => showSettings("agents", null, agentId ? { agentId } : null),
    [showSettings],
  );
  const openAddAgent = useCallback(
    () => showSettings("agents", null, { add: true }),
    [showSettings],
  );
  const {
    start: startAccountDeletion,
    reviewing: reviewingAccountDeletion,
    attach: attachAccountDeletion,
  } = props.accountDeletion;
  // Closing Settings reads the status again, as the old Cloud dialog did on
  // close. The page's own refresh after an enable covers only its own
  // change: another window's Try again can make main adopt this account's
  // saved session without announcing a session change, so this workspace's
  // paused status would otherwise outlive the cause.
  const settingsOpen = settingsSection !== null;
  const closeSettings = useCallback(() => {
    const statusPromise = settingsOpen ? refreshCloudStatus() : Promise.resolve(null);
    setDialog("settings", null);
    if (!cloudOpen) settlePendingShare(statusPromise);
  }, [cloudOpen, refreshCloudStatus, setDialog, settingsOpen, settlePendingShare]);
  const closeCloud = useCallback(() => {
    setDialog("cloud", null);
    // A sign-in/out inside the dialog changes the relay session —
    // refresh so Chats presence lights up (or goes dormant) at once.
    const statusPromise = refreshCloudStatus();
    if (settingsSection !== "cloud") settlePendingShare(statusPromise);
  }, [refreshCloudStatus, setDialog, settingsSection, settlePendingShare]);
  // The Cloud dialog, left as it is when already open.
  const showCloud = useCallback(
    () => setDialog("cloud", (current) => current ?? { serverUrl: "", renew: false }),
    [setDialog],
  );
  // Connect server, wherever it is asked for. The account and the sync switch
  // are settings, so only a person known to be signed out gets the Cloud
  // dialog. A status still loading, or unreadable, opens Settings, which says
  // which it is.
  const cloudSignedOut = cloudStatus?.connected === false;
  const openCloud = useCallback(() => {
    if (cloudSignedOut) showCloud();
    else openSettings("cloud");
  }, [cloudSignedOut, openSettings, showCloud]);
  // A failure from the Cloud dialog or the Sync and sharing page. The notice
  // outlives both, so its Try again reopens the dialog with the address that
  // failed, or whichever of the two now applies, once the source has closed.
  // An open deletion review holds the account until it ends, so a Try again
  // then runs nothing and keeps its row: no sign-in, Disconnect, or new
  // review starts under it.
  const reportConnectionError = useCallback(
    (error: ConnectionErrorReport) => {
      reportShellFailure({
        message: error.message,
        cause: error.cause,
        retry: () => {
          if (reviewingAccountDeletion()) return false;
          if (error.retry?.()) return;
          const serverUrl = error.serverUrl;
          if (serverUrl === null) return openCloud();
          setDialog("cloud", (current) => ({ serverUrl, renew: current?.renew ?? false }));
        },
      });
    },
    [reviewingAccountDeletion, openCloud, reportShellFailure, setDialog],
  );
  const { connectServerUrl, onConnectServerShown } = props;
  const openingShare =
    openShare !== null || shareTarget !== null || handoffStatus.status !== "idle";
  useEffect(() => {
    if (!connectServerUrl || openingShare) return;
    onConnectServerShown?.();
    if (cloudOpen || reviewingAccountDeletion()) return;
    setDialog("cloud", { serverUrl: connectServerUrl, renew: false });
  }, [
    connectServerUrl,
    onConnectServerShown,
    cloudOpen,
    reviewingAccountDeletion,
    openingShare,
    setDialog,
  ]);
  // After useShellError's, so this shell attaches with its notices started:
  // an answer to a delete sent from the previous workspace's shell reports here.
  useEffect(
    () =>
      attachAccountDeletion({
        cloudStatus,
        report: reportConnectionError,
        showSuccess: showSuccessNotice,
        showWarning: showWarningNotice,
        onEnded: refreshCloudStatus,
      }),
    [
      attachAccountDeletion,
      cloudStatus,
      refreshCloudStatus,
      reportConnectionError,
      showSuccessNotice,
      showWarningNotice,
    ],
  );
  // Unguarded by workspace: an installation-wide failure is news here.
  useInstallationNotices(reportConnectionError);
  const hasReceivedShares = workspaceShareMounts.length > 0;
  const cloudSettings = useMemo<CloudSettings>(() => {
    return {
      status: cloudStatus,
      unreadable: cloudStatusUnreadable,
      onChanged: () => {
        void refreshCloudStatus();
      },
      // Settings stays open under the dialog, so closing it returns there.
      onConnect: showCloud,
      // An enable or a pause. The page holds the switch, signed in or out,
      // so a retry it can no longer run opens the page again.
      onError: (error) => {
        reportShellFailure({
          message: error.message,
          cause: error.cause,
          retry: () => {
            if (reviewingAccountDeletion()) return false;
            if (!error.retry?.()) openSettings("cloud");
          },
        });
      },
      onAccountError: reportInstallationFailure,
      hasReceivedShares,
      onDeleteAccount: startAccountDeletion,
    };
  }, [
    startAccountDeletion,
    reviewingAccountDeletion,
    cloudStatus,
    cloudStatusUnreadable,
    hasReceivedShares,
    openSettings,
    refreshCloudStatus,
    reportShellFailure,
    showCloud,
    workspaceId,
  ]);
  // Notices' Try again while dohc can't confirm the workspace's account: the
  // enable that Settings' Try again runs. A failure it can't fix here, such as
  // a passphrase, retries from Settings.
  const confirmSyncAccount = useCallback(() => {
    const keepAgain = stopKeepingEngineDocs(workspaceId);
    void bridge()
      .cloudEnableSync({ workspaceId })
      .then(
        () => {
          void refreshCloudStatus();
        },
        (cause: unknown) => {
          keepAgain();
          reportShellFailure({
            message: ipcErrorMessage(cause, "dohc could not enable sync for this workspace."),
            cause,
            retry: () => {
              if (reviewingAccountDeletion()) return false;
              openSettings("cloud");
            },
          });
        },
      );
  }, [openSettings, refreshCloudStatus, reportShellFailure, reviewingAccountDeletion, workspaceId]);
  // About's section reads report through this shell's notices, one row per
  // section and file. A repeat keeps an existing row's toast state only for
  // an unchanged message. A changed message, or a missing row, toasts again.
  const aboutNotices = useMemo<AboutNotices>(
    () => ({
      report: (failure) => reportShellFailure({ ...failure, repeat: true }),
      clear: clearIdentity,
    }),
    [clearIdentity, reportShellFailure],
  );
  // What can explain an Access answer that covers nothing. About derives the
  // cause for each file from these facts (accessReasonFor).
  const cloudConnected = cloudStatus?.connected;
  const cloudWorkspaceSynced = cloudStatus?.workspaceSynced === true;
  const cloudWorkspaceSyncConnected = cloudStatus?.workspaceSyncConnected === true;
  const cloudServerUrl = cloudStatus?.workspaceServerUrl ?? null;
  // One Share dialog for every surface: the explorer row's "Share…", the
  // inspector header's share control, and About's Access.
  const onSharePath = useCallback(
    (path: string) => {
      openShareDialog({ kind: "paths", paths: [path] });
    },
    [openShareDialog],
  );
  const sharing = shareTarget !== null;
  const [reconnects, reconnected] = useReducer((count: number) => count + 1, 0);
  // The name you chose in Settings, or else your account's email.
  const ownName =
    props.userSettings?.settings.profile.preferredName || cloudStatus?.email || undefined;
  const accessContext = useMemo<AccessContext>(
    () => ({
      facts: {
        cloud:
          cloudConnected !== undefined
            ? {
                connected: cloudConnected,
                workspaceSynced: cloudWorkspaceSynced,
                workspaceSyncConnected: cloudWorkspaceSyncConnected,
              }
            : cloudStatusUnreadable
              ? "unreadable"
              : "checking",
        shareView: isShareView,
      },
      server: cloudServerUrl,
      openSyncSettings: () => openSettings("cloud"),
      connect: openCloud,
      share: onSharePath,
      sharing,
      reconnects,
      ...(ownName ? { ownName } : {}),
    }),
    [
      cloudConnected,
      cloudServerUrl,
      cloudStatusUnreadable,
      cloudWorkspaceSyncConnected,
      cloudWorkspaceSynced,
      isShareView,
      onSharePath,
      openCloud,
      openSettings,
      ownName,
      reconnects,
      sharing,
    ],
  );
  // @-mention roster + agent notifications (Agent Notifications & Mentions).
  // The renderer has no identity source yet, so the user shows as "You" —
  // the same fallback main uses for local authorship.
  const LOCAL_USER_LABEL = "You";
  // Each agent that is on, and each agent you run, by name: @ and its
  // name's handle reaches it.
  const userSettings = props.userSettings;
  // Your personal agents, as main caches them. Their names and colors paint
  // their posts, and each one that can reach this workspace joins the @ roster.
  const { state: personalAgents } = usePersonalAgents(workspaceId, false);
  // A workspace switch reads the cache again; the names it showed stay until then.
  useEffect(() => {
    if (personalAgents.status !== "loading") setPersonalAgents(knownPersonalAgents(personalAgents));
  }, [personalAgents]);
  const mentionCandidates = useMemo<MentionCandidate[]>(
    () => [
      ...agentMentionCandidates(userSettings ? listAgents(userSettings.settings) : []),
      ...personalAgentMentionCandidates(knownPersonalAgents(personalAgents) ?? [], workspaceId),
      { id: "user:you", kind: "user", handle: "you", label: LOCAL_USER_LABEL, description: "you" },
    ],
    [personalAgents, userSettings, workspaceId],
  );
  useEffect(() => {
    return scheduleMarkdownEditorPreload();
  }, [workspaceId]);
  const { markdownWikilinkFiles, conflictSummaries, hasMarkdownPath, graphRefreshKey } = fileIndex;

  const focusedTabPath = activeTabPath(wb);
  const [expanded, setExpanded] = useState<{ groupId: string; path: string } | null>(null);
  const canvas = wb.editorGroups.length > 1;
  const expandedId =
    canvas && expanded?.groupId === wb.activeEditorGroup && expanded.path === focusedTabPath
      ? expanded.groupId
      : null;
  // A navigation to a different object always leaves focus mode.
  if (expanded && !expandedId) setExpanded(null);
  useEffect(() => {
    if (!expandedId) return;
    const leave = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !document.querySelector('[role="dialog"],[role="menu"],dialog[open]')
      )
        setExpanded(null);
    };
    window.addEventListener("keydown", leave);
    return () => window.removeEventListener("keydown", leave);
  }, [expandedId]);
  const {
    tabLabels: knownTabLabels,
    rememberMomentDiffPath,
    resolveMomentDiffPath,
    resolveAppTitle,
    resolveCollectionTitle,
  } = useTabTitles(workspaceId);
  const knownTabLabelsRef = useRef(knownTabLabels);
  knownTabLabelsRef.current = knownTabLabels;
  // App tabs that have shown, in the order they first showed. Each app's page
  // stays mounted under the editor area while its tab is open, and lies over
  // the group that holds the tab. Switching or moving tabs changes only its
  // placement, because Electron reloads a <webview> whose element moves.
  const keptAppTabs = useRef<string[]>([]);
  const keptAppOrder = useRef<string[]>([]);
  const closedTabs = useRef<ClosedTabs[]>([]);
  const restoringTabs = useRef<ClosedTabs | null>(null);
  const [, refreshClosedTabs] = useReducer((revision: number) => revision + 1, 0);
  const openTabPaths = new Set(
    wb.editorGroups.flatMap((group) => group.tabs.map((tab) => tab.path)),
  );
  const lastClosed = closedTabs.current.at(-1);
  const restorable =
    lastClosed?.widgetSize && !lastClosed.tabs.some((tab) => openTabPaths.has(tab.path))
      ? lastClosed
      : null;
  // Keep only the immediately undoable widget warm, within the normal app limit.
  const tuckedApp = restorable?.tabs.find((tab) => tab.shown && parseTab(tab.path).kind === "site");
  if (tuckedApp) openTabPaths.add(tuckedApp.path);
  keptAppTabs.current = keptAppTabs.current.filter((path) => openTabPaths.has(path));
  keptAppOrder.current = keptAppOrder.current.filter((path) => openTabPaths.has(path));
  const visibleAppPaths = new Set<string>();
  for (const group of wb.editorGroups) {
    const shown = parseTab(group.activeTab);
    if (shown?.kind === "site" && shown.siteRoot !== null) {
      visibleAppPaths.add(shown.path);
      if (!keptAppTabs.current.includes(shown.path)) {
        keptAppTabs.current.push(shown.path);
      }
      keptAppOrder.current = [...keptAppOrder.current.filter((p) => p !== shown.path), shown.path];
    }
  }
  // A computer with little memory keeps fewer apps loaded.
  const keptAfterEviction = evictKeptAppTabs(
    keptAppTabs.current,
    keptAppOrder.current,
    visibleAppPaths,
    bridge().keptAppViews,
  );
  keptAppTabs.current = keptAfterEviction.kept;
  keptAppOrder.current = keptAfterEviction.order;
  const keptApps = keptAppTabs.current.flatMap((path) => {
    const app = parseTab(path);
    const groupIndex = wb.editorGroups.findIndex((group) =>
      group.tabs.some((tab) => tab.path === path),
    );
    const group = wb.editorGroups[groupIndex];
    if (app.kind !== "site" || app.siteRoot === null) return [];
    const groupId = group?.id ?? (tuckedApp?.path === path ? tuckedApp.groupId : undefined);
    if (!groupId) return [];
    return [
      {
        path,
        siteRoot: app.siteRoot,
        groupId,
        groupIndex,
        shown: group?.activeTab === path && (!expandedId || expandedId === group.id),
      },
    ];
  });
  useEffect(() => {
    window.addEventListener("keydown", routeAppTab);
    return () => window.removeEventListener("keydown", routeAppTab);
  }, []);
  const anyTabDirty = dirtyPaths.size > 0;
  const focusedTab = parseTab(focusedTabPath);
  const activeDocumentPath = TAB_KINDS[focusedTab?.kind ?? "removed"].virtual
    ? null
    : focusedTabPath;
  // The change open in the focused group, which the timeline marks.
  const openMomentId = focusedTab?.kind === "momentDiff" ? focusedTab.momentId : null;
  // Whether some tab holds what About covers, so its empty state says to
  // switch to that tab instead of to open one: any file, or a conversation
  // other than the focused one. A shared view has no conversations.
  const sharedView = props.workspace.shareView != null;
  const aboutTabOpen = useMemo(
    () =>
      wb.editorGroups.some((group) =>
        group.tabs.some((tab) => {
          const parsed = parseTab(tab.path);
          if (!TAB_KINDS[parsed.kind].virtual) return true;
          return (
            !sharedView &&
            tab.path !== focusedTabPath &&
            parsed.kind === "chat" &&
            parsed.target.kind === "channel"
          );
        }),
      ),
    [focusedTabPath, sharedView, wb.editorGroups],
  );

  // A clicked search result: open the file and land at the line. The target
  // is consumed (cleared) by the inspector once a mounted view applied it.
  const [searchScrollTarget, setSearchScrollTarget] = useState<
    (ScrollTarget & { groupId: string }) | null
  >(null);
  const [headingTarget, setHeadingTarget] = useState<{
    groupId: string;
    path: string;
    target: HeadingTarget;
  } | null>(null);
  const [iconRequest, setIconRequest] = useState<{
    workspaceId: string;
    groupId: string;
    path: string;
    nonce: number;
  } | null>(null);
  const fileOpenRequests = useRef({
    workspaceId,
    sequenceByGroup: new Map<string, number>(),
  });
  if (fileOpenRequests.current.workspaceId !== workspaceId) {
    fileOpenRequests.current = {
      workspaceId,
      sequenceByGroup: new Map<string, number>(),
    };
  }
  const invalidateDeferredFileOpen = useCallback((groupId: string) => {
    const requests = fileOpenRequests.current;
    const sequence = (requests.sequenceByGroup.get(groupId) ?? 0) + 1;
    requests.sequenceByGroup.set(groupId, sequence);
    setHeadingTarget((current) => (current?.groupId === groupId ? null : current));
    setSearchScrollTarget((current) => (current?.groupId === groupId ? null : current));
    setIconRequest((current) => (current?.groupId === groupId ? null : current));
    return sequence;
  }, []);
  const invalidateDeferredFileOpenForGroupChange = useCallback(
    (previousGroupId: string, nextGroupId: string) => {
      invalidateDeferredFileOpen(previousGroupId);
      if (nextGroupId !== previousGroupId) {
        invalidateDeferredFileOpen(nextGroupId);
      }
    },
    [invalidateDeferredFileOpen],
  );
  const invalidateDeferredFileOpensForTabTransition = useCallback(
    (
      previous: WorkbenchState,
      next: WorkbenchState,
      requestSequencesAtIssue: ReadonlyMap<string, number>,
    ) => {
      const previousGroups = new Map(
        previous.editorGroups.map((group) => [group.id, group] as const),
      );
      const nextGroups = new Map(next.editorGroups.map((group) => [group.id, group] as const));
      for (const groupId of new Set([...previousGroups.keys(), ...nextGroups.keys()])) {
        const activeDocumentChanged =
          (previousGroups.get(groupId)?.activeTab ?? null) !==
          (nextGroups.get(groupId)?.activeTab ?? null);
        const requestSequenceIsFresh =
          fileOpenRequests.current.sequenceByGroup.get(groupId) ===
          requestSequencesAtIssue.get(groupId);
        if (
          requestSequenceIsFresh &&
          (activeDocumentChanged || groupId === previous.activeEditorGroup)
        ) {
          invalidateDeferredFileOpen(groupId);
        }
      }
    },
    [invalidateDeferredFileOpen],
  );
  const scrollNonce = useRef(0);
  const consumeSearchScrollTarget = useCallback((nonce: number) => {
    setSearchScrollTarget((current) => (current?.nonce === nonce ? null : current));
  }, []);
  const consumeIconRequest = useCallback((nonce: number) => {
    setIconRequest((current) => (current?.nonce === nonce ? null : current));
  }, []);

  // Restore per-workspace workbench state from .dohc/local/ui-state.json. The shell
  // renders at once under the opening cover (launch budgets key off shell
  // visibility); the cover lifts in the commit that applies the stored state,
  // or the defaults when there is none or the read fails. The stored state
  // replaces whatever changed under the cover, and file opens wait for it, so
  // nothing done under the cover loses the saved tabs. Writes start once the
  // read answers. A failed read can't say what is saved, so after one, writes
  // wait for a later read to apply the saved tabs, and a default-state write
  // can never clobber the stored one.
  const uiStateLoaded = useRef(false);
  // The first restored view showed, so the workspace finished opening.
  const [openingSettled, setOpeningSettled] = useState(false);
  const restoredActiveFileSurface = useRef<{ groupId: string; path: string } | null>(null);
  const [restoredSurfaceCommit, setRestoredSurfaceCommit] = useState<{
    waitsForFile: boolean;
  } | null>(null);
  // Lift the opening cover in the same commit as the saved layout or defaults.
  // Admission and the saved-layout read never wait on this state.
  const workbenchRestored = restoredSurfaceCommit !== null;
  const workbenchRestoredRef = useRef(false);
  const heldFileOpens = useRef<[string, HeadingTarget?, Omit<ScrollTarget, "path">?][]>([]);
  const heldCommands = useRef<CommandId[]>([]);
  const openingCoverShown = useRef(true);
  // The tab paths the stored state restored — the only ones a file listing is
  // allowed to close. Empty until the load applies, and empty forever when
  // nothing was stored. STATE, not a ref: the reconciliation below reads it,
  // and the listing can win the race against this load, so it has to re-run
  // when the restore lands.
  const [restoredTabPaths, setRestoredTabPaths] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const workbenchWidthRef = useRef(0);
  const [workbenchWidth, setWorkbenchWidth] = useState(0);

  // The one mutation seam for workbench state: every user-driven transition
  // routes through here. Loading stored state and restored-tab pruning are
  // the only other writers.
  const mutateWb = useCallback(
    (updater: (state: WorkbenchState) => WorkbenchState) => {
      const current = wbRef.current;
      const next = fitWorkbenchSidebars(current, updater(current), workbenchWidthRef.current);
      if (next === current) return;
      writeWb(next);
    },
    [writeWb],
  );

  useEffect(() => {
    const element = workbenchRef.current;
    if (!element) return;
    const syncWidth = (width: number) => {
      // Leave room for the canvas and About gutters.
      const rounded = Math.max(0, Math.round(width) - 16);
      workbenchWidthRef.current = rounded;
      setWorkbenchWidth((currentWidth) => (currentWidth === rounded ? currentWidth : rounded));
      const current = wbRef.current;
      const fitted = fitWorkbenchSidebars(current, current, rounded);
      if (fitted !== current) writeWb(fitted);
    };
    syncWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? element.getBoundingClientRect().width;
      syncWidth(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [writeWb]);

  const showWorkspaceRailViews = !(
    props.workspace.shareView && !props.workspace.shareView.membership
  );
  const activeRailView =
    !showWorkspaceRailViews && (wb.activeView === "chats" || wb.activeView === "sharing")
      ? "explorer"
      : wb.activeView;
  const shownSidebarWidth = effectivePanelWidth(wb.sidebarWidth, workbenchWidth, SIDEBAR_MIN_WIDTH);
  const coverStyle = { left: wb.sidebarVisible ? shownSidebarWidth : 48 };
  const shownAboutWidth = effectivePanelWidth(
    wb.aboutWidth,
    wb.sidebarVisible ? workbenchWidth : workbenchWidth - 48,
    ABOUT_MIN_WIDTH,
  );
  const shownWb = useMemo(
    () =>
      shownSidebarWidth !== wb.sidebarWidth ||
      shownAboutWidth !== wb.aboutWidth ||
      activeRailView !== wb.activeView
        ? {
            ...wb,
            activeView: activeRailView,
            sidebarWidth: shownSidebarWidth,
            aboutWidth: shownAboutWidth,
          }
        : wb,
    [activeRailView, shownAboutWidth, shownSidebarWidth, wb],
  );
  const pinnedRoots = useMemo(
    () => pinnedAppsFor(props.userSettings?.settings, workspaceId),
    [props.userSettings, workspaceId],
  );
  const toggleSidePanel = useCallback(() => {
    if (expandedId) {
      setExpanded(null);
      mutateWb((state) => ({ ...state, sidebarVisible: true }));
    } else mutateWb(toggleSidebar);
  }, [expandedId, mutateWb]);

  // A pin is a personal setting. Main applies each pin to the file as it is
  // now, so two quick pins both land; the root hears the save through the
  // settings broadcast, and the sidebar follows.
  const setAppPinned = useCallback(
    async (appRoot: string, pinned: boolean): Promise<void> => {
      try {
        await bridge().setAppPinned({ workspaceId, appRoot, pinned });
      } catch (error) {
        reportShellError(
          pinned ? "dohc could not pin this app." : "dohc could not unpin this app.",
          new Error(ipcErrorMessage(error)),
          () => void setAppPinned(appRoot, pinned),
        );
      }
    },
    [reportShellError, workspaceId],
  );
  const setAgentColor = useMemo(
    () => saveAgentColor(bridge(), workspaceId, reportShellError),
    [reportShellError, workspaceId],
  );

  // After the saved tabs return, What's new opens over them once per release,
  // reusing a restored What's new tab in any group. At the tab limit, a new
  // tab would close one of the person's tabs, so it waits for a launch with
  // room.
  const openUnseenWhatsNew = async () => {
    const canOpen = () => {
      const tabs = allTabs(wbRef.current);
      return tabs.length < MAX_OPEN_TABS || tabs.some((tab) => tab.path === WHATS_NEW_TAB_PATH);
    };
    const open = () => openVirtualTab(WHATS_NEW_TAB_PATH, false, openTabOnce);
    if (!(await openUnseenWhatsNewOnce(canOpen, open))) return;
    // A restored file it covers no longer holds back the restored-surface
    // phase. A file in another group still shows and reports itself.
    const surface = restoredActiveFileSurface.current;
    if (
      surface !== null &&
      surface.groupId === activeGroup(wbRef.current).id &&
      activeTabPath(wbRef.current) === WHATS_NEW_TAB_PATH &&
      markCurrentSwitchPhase("restored-active-surface-ready")
    ) {
      restoredActiveFileSurface.current = null;
      setOpeningSettled(true);
    }
  };

  // A failed read is read again once the workspace opens (useSavedTabsReread).
  const layoutReadStartedAt = useRef(0);
  const [layoutReadFailure, setLayoutReadFailure] = useState<{
    admission: typeof workspaceAdmission;
    startedAt: number;
  } | null>(null);
  useAsyncResponseEffect(
    async () => {
      await workspaceAdmission.promise;
      if (workspaceAdmission.superseded) {
        throw new DOMException("The workspace selection changed.", "AbortError");
      }
      layoutReadStartedAt.current = Date.now();
      return bridge().getWorkspaceUiState({ workspaceId });
    },
    {
      onSuccess: (stored) => {
        let restoredFileSurface: typeof restoredActiveFileSurface.current = null;
        if (stored) {
          const parsed = parseUiState(stored);
          const restoredGroup = activeGroup(parsed);
          preloadActiveFileViews(parsed);
          if (
            restoredGroup.activeTab !== null &&
            !TAB_KINDS[parseTab(restoredGroup.activeTab).kind].virtual
          ) {
            restoredFileSurface = {
              groupId: restoredGroup.id,
              path: restoredGroup.activeTab,
            };
          }
          // Order matters: writeWb (which sets wbRef), THEN enable flushes — a
          // beforeunload between "loaded" and the restored state's commit
          // must flush the restored state, never the stale default.
          writeWb(fitWorkbenchSidebars(parsed, parsed, workbenchWidthRef.current));
          setRestoredTabPaths(new Set(allTabs(parsed).map((tab) => tab.path)));
        }
        restoredActiveFileSurface.current = restoredFileSurface;
        setRestoredSurfaceCommit({ waitsForFile: restoredFileSurface !== null });
        uiStateLoaded.current = true;
        void openUnseenWhatsNew();
      },
      onError: (error) => {
        restoredActiveFileSurface.current = null;
        setRestoredSurfaceCommit({ waitsForFile: false });
        // The window's stop message says why. Nothing reads the tabs again
        // until the workspace opens again, so nothing waits for them either.
        if (isStoppedWorkspaceRead(error)) return;
        setLayoutReadFailure({
          admission: workspaceAdmission,
          startedAt: layoutReadStartedAt.current,
        });
      },
    },
    [workspaceAdmission, workspaceId],
  );
  // The saved layout replaces the defaults, and tabs opened since stay open
  // beside the saved ones, the one in view still in view. A file open in both
  // keeps its saved place, and an app open now stays in its group so it
  // doesn't reload. Past the tab limit, saved tabs make room. Saving starts,
  // with what's shown when nothing was saved.
  const applySavedLayout = useCallback(
    (stored: GetWorkspaceUiStateResult) => {
      const shown = wbRef.current;
      if (stored) {
        const saved = parseUiState(stored);
        const merged = mergeSavedTabs(saved, shown);
        preloadActiveFileViews(merged);
        writeWb(fitWorkbenchSidebars(merged, merged, workbenchWidthRef.current));
        setRestoredTabPaths(new Set(allTabs(saved).map((tab) => tab.path)));
      } else {
        writeWb({ ...shown });
      }
      uiStateLoaded.current = true;
      void openUnseenWhatsNew();
    },
    [writeWb],
  );
  useSavedTabsReread({
    workspaceId,
    failed: layoutReadFailure?.admission === workspaceAdmission ? layoutReadFailure : null,
    tabsOpen: () => allTabs(wbRef.current).length > 0,
    apply: applySavedLayout,
    show: showSavedTabsNotice,
  });
  // The cover's lines for a saved layout that is slow to load.
  const [coverWaitedFor, setCoverWaitedFor] = useState<typeof workspaceAdmission | null>(null);
  useEffect(() => {
    if (!workspaceIsReady || workbenchRestored) return;
    const timer = setTimeout(() => setCoverWaitedFor(workspaceAdmission), COVER_WAIT_LINES_MS);
    return () => clearTimeout(timer);
  }, [workspaceAdmission, workspaceIsReady, workbenchRestored]);
  const coverWaits = workspaceIsReady && coverWaitedFor === workspaceAdmission;
  useEffect(() => {
    if (!arrival || !workbenchRestored) return;
    const timer = setTimeout(arrivalShown, ARRIVAL_HANDOVER_MS);
    return () => clearTimeout(timer);
  }, [arrival, arrivalShown, workbenchRestored]);
  useEffect(() => {
    if (restoredSurfaceCommit === null || restoredSurfaceCommit.waitsForFile) return;
    markCurrentSwitchPhase("restored-active-surface-ready");
    setOpeningSettled(true);
  }, [markCurrentSwitchPhase, restoredSurfaceCommit]);
  const onRestoredFileSurfaceReady = useCallback(
    (path: string, groupId: string) => {
      const target = restoredActiveFileSurface.current;
      if (target === null || target.groupId !== groupId || target.path !== path) return;
      setOpeningSettled(true);
      if (markCurrentSwitchPhase("restored-active-surface-ready")) {
        restoredActiveFileSurface.current = null;
      }
    },
    [markCurrentSwitchPhase],
  );
  // A restored file that another tab replaced before it showed never reports ready.
  useEffect(() => {
    const target = restoredActiveFileSurface.current;
    if (openingSettled || target === null) return;
    const group = wb.editorGroups.find((candidate) => candidate.id === target.groupId);
    if (group?.activeTab !== target.path) setOpeningSettled(true);
  }, [openingSettled, wb]);

  // While the folder is missing, a listing finds none of its files and closes
  // the restored tabs. Nothing is saved until Try again reloads, so the tabs
  // saved before the folder went come back with it.
  const folderMissingRef = useRef(false);
  // Debounced persist (500ms): tabs, view, panel visibility/width, rail.
  useEffect(() => {
    if (!uiStateLoaded.current) return;
    const timer = setTimeout(() => {
      if (folderMissingRef.current) return;
      void bridge()
        .setWorkspaceUiState({ workspaceId, state: serializeUiState(wb) })
        .catch(() => undefined);
    }, WORKBENCH_PERSIST_DELAY_MS);
    return () => clearTimeout(timer);
  }, [wb, workspaceId]);

  // Durability at the edges: the debounce above silently drops changes made
  // within 500ms of quitting or switching workspaces — flush the latest state
  // fire-and-forget on beforeunload and on unmount (workspace switch remounts
  // the shell via key={workspaceId}). Gated on the read having answered so a
  // default snapshot can never clobber stored state.
  useEffect(() => {
    const flush = () => {
      if (!uiStateLoaded.current || folderMissingRef.current) return;
      void bridge()
        .setWorkspaceUiState({ workspaceId, state: serializeUiState(wbRef.current) })
        .catch(() => undefined);
    };
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, [workspaceId]);

  // The close warning for set-aside drafts lives above the error boundary
  // (RecoveryCloseGuard in main.tsx) — a guard here would
  // unmount with a crashed shell and the crash screen's reload would destroy
  // the drafts unannounced.

  // Keep a restored tab only while the workspace still lists its file. A
  // rollback, an external delete, or a share pull changes the tree without an
  // explorer op, so nothing remaps the stored tabs and Open Editors keeps a
  // dead path across restarts.
  //
  // Every listing is checked, not just the first. A shared workspace lists
  // twice on open — once at mount, once after refreshShareView pulls the
  // changed paths — and consuming whichever landed first would either miss a
  // remote delete or judge the tabs against a pre-pull snapshot. Only the
  // restored paths are eligible (see pruneMissingRestoredTabs), so a listing
  // that raced a create can never close a tab opened this session.
  //
  // Both inputs are dependencies because either can arrive first: a listing
  // that beats the ui-state load finds nothing restored yet, and the restore
  // is what has to re-run the check.
  const pruneRestoredTabs = useRef(() => {});
  pruneRestoredTabs.current = () => {
    const prune = prepareRestoredTabPruning(restoredTabPaths, unsettledPaths());
    if (prune === null) return;
    const current = wbRef.current;
    const next = prune(current);
    if (next === current) return;
    const groupsOpeningFiles = groupsMountingNewDocument(current, next);
    // Activating a neighbour remounts the keyed inspector — that is an open
    // (closeFileTab idiom). Without the mark, the inspector's mount measure
    // brackets whatever stale mark came before it.
    for (const groupId of groupsOpeningFiles) {
      rendererMarks.mark(fileOpenStartMark(groupId));
    }
    writeWb(next);
  };
  useEffect(() => onTabSettled(() => pruneRestoredTabs.current()), [onTabSettled]);
  useEffect(
    () => pruneRestoredTabs.current(),
    [
      prepareRestoredTabPruning,
      listingsSettled,
      restoredTabPaths,
      unsettledPaths,
      wb.activeEditorGroup,
      focusedTabPath,
    ],
  );

  const search = useWorkspaceSearch(workspaceId, reportSearchError, clearSearchError);

  // The result keeps the move outcome visible even when reopening fails.
  const [engineRebuild, setEngineRebuild] = useState<
    | { phase: "confirm"; refusal: EngineStoreRefusal }
    | { phase: "moving"; refusal: EngineStoreRefusal }
    | { phase: "complete"; result: RebuildEngineStoreResult }
    | null
  >(null);
  // Moves after an engine version operation or a main-process live-session
  // retirement so mounted editors release their old session before reopening.
  // A Collection cell write reads the same key, so it moves in the same render.
  const versionEpoch = useReopenKey(workspaceId);
  // For a lookup that must not act on a version a later switch replaced.
  const versionEpochRef = useRef(versionEpoch);
  versionEpochRef.current = versionEpoch;
  const engineRebuildReturnFocusRef = useRef<HTMLElement | null>(null);
  const engineRebuildOpen = engineRebuild !== null;
  useEffect(() => {
    if (engineRebuildOpen) return;
    engineRebuildReturnFocusRef.current?.focus();
    engineRebuildReturnFocusRef.current = null;
  }, [engineRebuildOpen]);
  // Workspace-scoped guard (AGENTS.md): a slow response for workspace A must
  // never repaint workspace B. Switching workspaces closes the dialog and
  // invalidates any in-flight move's answer.
  const engineRebuildToken = useRef(0);
  const engineRebuildWorkspaceIdRef = useRef(workspaceId);
  if (engineRebuildWorkspaceIdRef.current !== workspaceId) {
    engineRebuildWorkspaceIdRef.current = workspaceId;
    engineRebuildToken.current += 1;
    if (engineRebuild !== null) setEngineRebuild(null);
  }
  const confirmEngineRebuild = useCallback(
    async (refusal: EngineStoreRefusal) => {
      const token = engineRebuildToken.current;
      setEngineRebuild({ phase: "moving", refusal });
      try {
        const result = await bridge().rebuildEngineStore({ workspaceId });
        if (engineRebuildToken.current !== token) return;
        setEngineRebuild({ phase: "complete", result });
      } catch (error) {
        if (engineRebuildToken.current !== token) return;
        setEngineRebuild(null);
        reportShellError("dohc could not move this workspace's data store.", error);
      }
    },
    [workspaceId, reportShellError],
  );

  const { onManageWorkspaces } = props;
  const manageWorkspaces = useCallback(() => {
    void Promise.resolve()
      .then(() => onManageWorkspaces?.())
      .catch((error: unknown) =>
        reportShellError("dohc could not open the workspace manager.", error, manageWorkspaces),
      );
  }, [onManageWorkspaces, reportShellError]);

  // A shared view has no recorder: the share's open installs no capture, so
  // it records nothing and restores nothing. Capability identity comes from
  // main's registry summary. This gates the versions surface and collections,
  // and restore, from the same fact.
  const shareView = props.workspace.shareView ?? null;
  const shareViewRef = useRef(shareView);
  shareViewRef.current = shareView;
  const [needsReopenFor, setNeedsReopenFor] = useState<NonNullable<Workspace["shareView"]> | null>(
    null,
  );
  const shareViewDamaged = !!shareView?.damaged || (!!shareView && needsReopenFor === shareView);
  // A registry update replaces this snapshot, including when access returns.
  const [endedFor, setEndedFor] = useState<NonNullable<Workspace["shareView"]> | null>(null);
  const shareViewEnded = !!shareView && (shareView.ended || endedFor === shareView);
  useEffect(() => {
    if (shareViewEnded) clearIdentity(LOWERED_LEVEL_NOTICE);
  }, [shareViewEnded, clearIdentity]);
  // A workspace this account joined. Inside, it looks like an owned one: no
  // share banner while it lasts, and its level said once, in the workspace menu.
  const membershipView = shareView?.membership === true;
  const shareEndedRefusal = membershipView
    ? "Your membership ended."
    : "Your access to this share ended.";
  const [accessFor, setAccessFor] = useState<{
    view: NonNullable<Workspace["shareView"]>;
    access: "view" | "comment" | "edit";
  } | null>(null);
  const shareAccess = accessFor?.view === shareView ? accessFor.access : shareView?.access;
  // A membership's role, as the relay last named it. It is keyed by share, so
  // a registry refresh after a level change keeps it.
  // The view keeps the role the relay last named, and the access check
  // refreshes it. The relay decides every admin action.
  const membershipRole = shareView?.membership ? shareView.role : undefined;
  // What the pinned level allows. Main's Collection sends follow it alone.
  const shareLevelWritable = !shareViewDamaged && !shareViewEnded && shareAccess === "edit";
  const shareEditingNotReady =
    !!shareView?.editingNotReady && !shareViewDamaged && !shareViewEnded && !shareLevelWritable;
  const reportShareEditingNotReady = useCallback(
    (unasked = false) =>
      reportShellFailure({
        message: SHARE_EDITING_NOT_READY_MESSAGE,
        retry: retryRefusedSharedView,
        kind: "share-editing-not-ready",
        identity: SHARE_EDITING_NOT_READY_ROW,
        noDismiss: true,
        ...(unasked ? { repeat: true } : {}),
      }),
    [reportShellFailure, retryRefusedSharedView],
  );
  useEffect(() => {
    if (shareEditingNotReady) reportShareEditingNotReady(true);
    else clearIdentity(SHARE_EDITING_NOT_READY_ROW);
  }, [
    workspaceId,
    shareEditingNotReady,
    shareLevelWritable,
    shareViewEnded,
    reportShareEditingNotReady,
    clearIdentity,
  ]);
  const shareViewEndedRef = useRef(shareViewEnded);
  shareViewEndedRef.current = shareViewEnded;
  // When another account than the one that joined is signed in, Members says
  // so once. Collections need the joined account, so they add no toast or row.
  const otherAccount = cloudStatus?.joinedBySignedInAccount === false;
  const otherAccountRef = useRef(otherAccount);
  otherAccountRef.current = otherAccount;
  // One toast and Notices row says so, with Switch account. Failures with the
  // same cause file that row instead of their own.
  const otherAccountApplies =
    membershipView && !shareViewEnded && cloudStatus?.connected === true && otherAccount;
  // Who is signed in, for the write gate's create offers, as main reads it.
  const shareViewWriter: ShareViewWriter | undefined =
    membershipView && !shareViewEnded
      ? otherAccountApplies
        ? "other"
        : cloudStatus?.connected === true
          ? "joined"
          : "signed-out"
      : undefined;
  // The level belongs to the account that joined, so while another is signed
  // in every editor and create is read-only, as main refuses the write.
  const shareViewWritable = shareLevelWritable && !otherAccountApplies;
  // What each path allows is pathAllows(shareWindow, path), for every control that asks.
  const shareWindow: ShareWindow = { shareView: isShareView, shareViewWritable };
  // About's Access follows a level change at once, as the composer does, and says when the membership ended.
  // While another account is signed in, it says so in the band's words instead of reading Members.
  const openSharing = useCallback(
    (target: SharingFocus) => {
      if (!showWorkspaceRailViews) return;
      setSharingFocus(target);
      mutateWb((state) => showView(state, "sharing"));
    },
    [mutateWb, showWorkspaceRailViews],
  );
  const otherAccountEmail = otherAccountApplies ? (cloudStatus?.email ?? null) : undefined;
  const aboutAccessContext = useMemo<AccessContext>(() => {
    const base: AccessContext = isShareView ? accessContext : { ...accessContext, openSharing };
    return membershipView && shareAccess
      ? {
          ...base,
          membershipLevel: shareAccess,
          membershipEnded: shareViewEnded,
          ...(otherAccountEmail !== undefined
            ? { otherAccount: { email: otherAccountEmail } }
            : {}),
        }
      : base;
  }, [
    accessContext,
    isShareView,
    membershipView,
    openSharing,
    otherAccountEmail,
    shareAccess,
    shareViewEnded,
  ]);
  // What Review app's Share links needs to say the workspace's server is signed out, as Share does.
  const appAccess = useMemo(
    () => ({ context: aboutAccessContext, server: cloudServerUrl }),
    [aboutAccessContext, cloudServerUrl],
  );

  otherAccountNotice.current = otherAccountApplies
    ? {
        ...otherAccountWords(workspaceName(props.workspace), cloudStatus?.email ?? null),
        switchAccount: () => openSettings("cloud"),
      }
    : null;
  const otherAccountMessage = otherAccountNotice.current?.message;
  useEffect(() => {
    if (otherAccountMessage) reportOtherAccount();
    else clearIdentity(OTHER_ACCOUNT_NOTICE);
  }, [clearIdentity, otherAccountMessage, reportOtherAccount]);
  // A joined workspace's refresh failure names the workspace, and another
  // account's gets Switch account. A share keeps its own words.
  const refreshFailureFacts = useRef({
    membership: membershipView,
    name: workspaceName(props.workspace),
    email: cloudStatus?.email ?? null,
  });
  refreshFailureFacts.current = {
    membership: membershipView,
    name: workspaceName(props.workspace),
    email: cloudStatus?.email ?? null,
  };
  const reportShareRefreshFailure = useCallback(
    (error: unknown, retry: (() => void) | null, shareFallback: () => void) => {
      const facts = refreshFailureFacts.current;
      if (!facts.membership) return shareFallback();
      const words = membershipRefreshFailure({
        workspaceName: facts.name,
        signedInEmail: facts.email,
        error,
      });
      if ("fallback" in words) return reportShellError(words.fallback, error, retry);
      if (reportOtherAccount()) return;
      reportShellFailure({
        title: words.title,
        message: words.message,
        cause: error,
        retry,
        identity: OTHER_ACCOUNT_NOTICE,
        action: { label: "Switch account", run: () => openSettings("cloud") },
      });
    },
    [openSettings, reportOtherAccount, reportShellError, reportShellFailure],
  );
  const reportShareRefreshFailureRef = useRef(reportShareRefreshFailure);
  reportShareRefreshFailureRef.current = reportShareRefreshFailure;
  useEffect(() => {
    if (otherAccount) clearIdentity(COLLECTIONS_READ);
  }, [clearIdentity, otherAccount]);
  const reportCollectionsRead = useCallback(
    (error: unknown, retry: (() => void) | null = null) => {
      if (!otherAccountRef.current)
        reportShellError(
          "dohc could not read Collections.",
          error,
          retry,
          undefined,
          COLLECTIONS_READ,
        );
    },
    [reportShellError],
  );
  const shareViewWritableRef = useRef(shareViewWritable);
  shareViewWritableRef.current = shareViewWritable;
  const shareHadEditRef = useRef(shareView?.access === "edit");
  if (shareLevelWritable) shareHadEditRef.current = true;
  const shareReopenMessage =
    "This share must be reopened. In Manage workspaces, choose Remove from list on its row, then open the share code again. Its folder stays.";
  const shareWriteRefusal = shareViewEnded
    ? shareEndedRefusal
    : otherAccountApplies && shareLevelWritable
      ? joinedByAnother(cloudStatus?.email ?? null)
      : shareViewDamaged
        ? !shareView?.recipientUserId || needsReopenFor === shareView
          ? shareReopenMessage
          : "dohc cannot read what this share grants. Open the share again to restore it."
        : shareEditingNotReady
          ? SHARE_EDITING_NOT_READY_MESSAGE
          : shareHadEditRef.current
            ? "Your access to this share changed. Ask for Edit access, then return to this window."
            : "This share does not have Edit access.";
  const shareWriteRefusalRef = useRef(shareWriteRefusal);
  shareWriteRefusalRef.current = shareWriteRefusal;
  useEffect(() => {
    setCollectionFieldWriteAccess(
      workspaceId,
      shareView && !shareViewWritable ? shareWriteRefusal : null,
    );
  }, [workspaceId, !!shareView, shareViewWritable, shareWriteRefusal]);
  // History reads are separate. A shared view reads the history its share
  // imported, list and detail only, from its own store.
  const historyReadable = (status: SyncStatusResult | null) =>
    shareView ? !status?.engineStoreRefused : !statusSaysNoRecorder(status);
  const shareViewReadsCollections = !!shareView && !shareViewDamaged;
  const readsCollectionsRef = useRef(false);
  readsCollectionsRef.current = !shareView || shareViewReadsCollections;
  // Owner live documents require this workspace's server connection.
  const liveDocumentsAvailable = !shareView && workspaceSynced;
  const {
    collectionFolders,
    refreshCollections,
    adoptCollectionFolder,
    datasets,
    refreshDatasets,
    nextDataset,
    loadMoreDatasets,
    includeArchived,
    setIncludeArchived,
    collectionsRefusal,
    collectionsListed,
    collectionsUnknown,
  } = useCollectionFolders(
    workspaceId,
    workspaceIsReady,
    !!shareView,
    shareViewReadsCollections,
    shareViewEnded,
    () => {
      clearIdentity(COLLECTIONS_READ);
    },
  );
  const folderApps = useFolderAppOffers({
    workspaceId,
    enabled: workspaceIsReady && !shareViewEnded,
    expandedFolders: wb.expandedFolders,
    activePath:
      wb.editorGroups.find((group) => group.id === wb.activeEditorGroup)?.activeTab ?? null,
    onError: (folder, error, retry, quiet) =>
      reportShellFailure({
        message: `dohc could not read the folder ${folder}.`,
        cause: error,
        retry,
        identity: `folder-app:${folder}`,
        quiet,
      }),
  });
  const workspaceApps = useApps(
    workspaceId,
    listingsSettled,
    aboutNotices,
    workspaceIsReady && !shareViewEnded,
  );
  // Every app folder: the listed apps, and any read before the list arrives.
  const appFolders = useMemo(() => {
    const folders = new Set(folderApps.keys());
    const listed = workspaceApps.state;
    if (listed.status === "ready" && listed.workspaceId === workspaceId)
      for (const app of listed.apps) folders.add(app.root);
    return folders;
  }, [folderApps, workspaceApps.state, workspaceId]);
  // A file under an app's folder, or anywhere under an app at the workspace root.
  const inAppFolder = useCallback(
    (path: string) =>
      [...appFolders].some((root) => root === "." || root === "" || path.startsWith(`${root}/`)),
    [appFolders],
  );
  const listedAppsByRoot = useMemo(() => {
    const listed = workspaceApps.state;
    if (listed.status !== "ready" || listed.workspaceId !== workspaceId) return null;
    return new Map(listed.apps.map((app) => [app.root, app]));
  }, [workspaceApps.state, workspaceId]);
  const islandUpdate = useIslandUpdate(
    workspaceSession,
    workspaceId,
    workspaceIsReady && !isShareView && !!listedAppsByRoot?.has(ISLAND_APP_ROOT),
  );
  const folderIcons = useMemo(() => {
    const icons = new Map<string, string>();
    if (listedAppsByRoot)
      for (const app of listedAppsByRoot.values()) if (app.icon) icons.set(app.root, app.icon);
    return icons;
  }, [listedAppsByRoot]);
  const appTitles = useMemo(() => {
    const titles = new Map<string, string>();
    if (listedAppsByRoot)
      for (const app of listedAppsByRoot.values()) titles.set(app.root, app.title);
    return titles;
  }, [listedAppsByRoot]);
  const pinnedApps = usePinnedApps(workspaceId, pinnedRoots, appTitles);
  const sidePanelTitle =
    shownWb.activeView === "explorer" ? "Workspace" : VIEW_IDENTITY[shownWb.activeView].label;
  // The app folder of each entry file, so a file view shows Run.
  const appEntries = useMemo(() => {
    const entries = new Map<string, string>();
    for (const app of folderApps.values())
      if (app.run?.entryPath) entries.set(app.run.entryPath, app.run.path);
    return entries;
  }, [folderApps]);
  useEffect(() => {
    if (!workspaceIsReady || shareViewEnded) return;
    const refresh = () => {
      if (workspaceAdmission.superseded || shareViewEndedRef.current) return;
      void refreshDatasets().catch((error) => {
        if (!workspaceAdmission.superseded && !shareViewEndedRef.current)
          reportCollectionsRead(error, refresh);
      });
    };
    refresh();
  }, [
    workspaceIsReady,
    workspaceAdmission,
    shareViewEnded,
    refreshDatasets,
    reportCollectionsRead,
  ]);
  // This computer's saved Collections list came up to date from the server.
  useEffect(() => {
    if (!workspaceIsReady || shareViewEnded) return;
    return bridge().onCollectionCopyChanged((event) => {
      if (event.workspaceId !== workspaceId || event.datasetId !== undefined) return;
      if (workspaceAdmission.superseded || shareViewEndedRef.current) return;
      void refreshDatasets().catch(() => undefined);
    });
  }, [workspaceIsReady, workspaceId, workspaceAdmission, shareViewEnded, refreshDatasets]);
  // Reads the Collections list again, as Try again beside a list that could not be read.
  const retryCollectionsList = useCallback(() => {
    void refreshDatasets().catch((error) => {
      if (!workspaceAdmission.superseded) reportCollectionsRead(error);
    });
  }, [refreshDatasets, reportCollectionsRead, workspaceAdmission]);
  // Keeps Collections no computer keeps yet on this one, then reads the list, and runs `then`, such as a tab's own read.
  const keepCollectionsWithList = useCallback(
    (then?: () => void) => {
      keepCollectionsHere(() => {
        retryCollectionsList();
        then?.();
      });
    },
    [keepCollectionsHere, retryCollectionsList],
  );
  // One issue counter for every engine read the shell orders: the history
  // page, the status lanes, the workspace open, the agent observation, and
  // the version callbacks. Bumped on unmount, so a slow response for one
  // workspace can never repaint another.
  const engineHistoryToken = useRef(0);
  const markHistoryReady = useCallback(
    () => markCurrentSwitchPhase("history-ready"),
    [markCurrentSwitchPhase],
  );
  // The history page owns its admission rules: version staleness, a
  // pagination that may hold a refresh, and the updating retry ladder. The
  // shell issues its tokens and reports its failures.
  const [historyScope, setHistoryScope] = useState<{
    workspaceId: string;
    pathPrefix: string;
    label?: string;
  } | null>(null);
  const activeHistoryScope =
    historyScope !== null && historyScope.workspaceId === workspaceId
      ? {
          pathPrefix: historyScope.pathPrefix,
          ...(historyScope.label ? { label: historyScope.label } : {}),
        }
      : null;
  const activeHistoryPathPrefix = activeHistoryScope?.pathPrefix ?? null;
  const {
    page: engineHistory,
    loadingMore: engineHistoryLoadingMore,
    readState: engineHistoryReadState,
    policyError: engineHistoryPolicyError,
    refresh: refreshHistoryPage,
    supersede: supersedeHistoryPage,
    loadMore: loadMoreEngineHistory,
    observeVersion: observeEngineVersion,
  } = useHistoryPage(
    engineHistoryToken,
    workspaceId,
    markHistoryReady,
    !!shareView,
    activeHistoryPathPrefix,
  );
  // Each loaded change's older and newer change to the same file, for the
  // diff page's steps. One pass per History answer.
  const momentSteps = useMemo(() => fileMomentSteps(engineHistory?.entries ?? []), [engineHistory]);
  // The sync snapshot rides the refresh response but is not the timeline: no
  // pagination competes for it, so it applies as soon as it arrives, in its
  // own lane with its own watermark.
  //
  // Each lane owns its state, so a write that names no request cannot be
  // written at all. The history page is not one of these: it carries
  // its own admission rules, so it is judged where those rules live.
  const [syncStatus, syncStatusLane] = useSnapshotLane<SyncStatusResult | null>(
    engineHistoryToken,
    null,
  );
  const syncStatusRef = useRef(syncStatus);
  syncStatusRef.current = syncStatus;
  const lastFetchedHistoryScope = useRef<string | null>(activeHistoryPathPrefix);
  useEffect(() => {
    lastFetchedHistoryScope.current = null;
  }, [workspaceId]);
  useEffect(() => {
    if (lastFetchedHistoryScope.current === activeHistoryPathPrefix) return;
    lastFetchedHistoryScope.current = activeHistoryPathPrefix;
    if (!historyReadable(syncStatusRef.current)) return;
    void refreshHistoryPage(++engineHistoryToken.current).catch((error) =>
      reportShellError("dohc could not refresh History.", error),
    );
  }, [activeHistoryPathPrefix, refreshHistoryPage, reportShellError]);
  // Delete reads the role again when the workspace reaches its server again,
  // or the relay names a new membership role. Before the first status, the
  // server counts as reached, so an opening online reads once.
  const serverReached =
    syncStatus === null || (!syncStatus.syncFailure && REACHED_STATES.has(syncStatus.state));
  const deleteRoleKey = `${serverReached} ${membershipRole ?? ""}`;
  // A pass that works after a failure is a reconnect; a sync that stopped has not passed.
  const outage = useRef<number | null>(null);
  useEffect(() => {
    const syncedAtMs = syncStatus?.lastSyncedAtMs ?? null;
    if (captureDecidedFor !== workspaceId || !syncStatus) outage.current = null;
    else if (syncStatus.syncFailure) outage.current ??= syncedAtMs ?? 0;
    else if (outage.current !== null && syncedAtMs !== null && syncedAtMs !== outage.current) {
      outage.current = null;
      reconnected();
    }
  }, [captureDecidedFor, syncStatus, workspaceId]);
  // A shared view reaches its server through the share's access check, so its
  // sync status can read "synced" while Delete's role read failed. Each
  // current answer lets a failed read try again.
  const [shareAccessCurrent] = useState(() => new EventTarget());
  // Closed shared notes whose edits wait for the server. Rows read the marks
  // themselves, so a change leaves the Explorer and every other row alone; an
  // open note's editor shows its own state.
  const [pendingShareMarks] = useState(createPathMarks);
  const [notVersionedMarks] = useState(createNotVersionedMarks);
  const pendingShare = syncStatus?.ownerPendingShare;
  useEffect(() => {
    pendingShareMarks.set(
      pendingShare ?? [],
      openTabs.map((tab) => tab.path),
    );
  }, [pendingShareMarks, pendingShare, openTabs]);
  // Notes whose live editing is paused: their queue is full, or the server
  // refused it and still holds it. Edits to them can't reach the server, so
  // their editors stay read-only rather than set each keystroke aside. Main
  // lists them until Try again delivers, the queue drains or a Stop releases
  // the note. A row kept after a restore, or in an earlier copy of the
  // workspace, holds no current queue; Live documents labels rows by the same
  // rule. Rebuilt only when a status read changes the lists, so a render looks
  // a path up once.
  const livePausedPaths = syncStatus?.ownerLivePausedPaths;
  const liveQuarantines = syncStatus?.ownerLiveQuarantines;
  const liveEditingPaused = useMemo(
    () =>
      new Map<string, "refused" | "full">([
        ...(livePausedPaths ?? []).map((path) => [path, "full"] as const),
        ...(liveQuarantines ?? [])
          .filter(queueHoldsNote)
          .map((row) => [row.path, "refused"] as const),
      ]),
    [livePausedPaths, liveQuarantines],
  );
  // New notes a share shows that have no file on the server yet. Their editors
  // say pending share until main lists them no more.
  const pendingShareList = syncStatus?.pendingShareWhileOpen;
  const pendingShareWhileOpen = useMemo(() => new Set(pendingShareList), [pendingShareList]);
  // A refused note's chip opens Live documents at its row.
  const openLiveDocumentsAt = useCallback(
    (path: string) => openLiveDocuments(path),
    [openLiveDocuments],
  );
  // Sign in again, from Notices or Settings: the Cloud dialog starts the same
  // sign-in as Connect server at the session's server, with no Disconnect.
  // The new session rebuilds the engine, so sync resumes with nothing else
  // asked for, and a saved pause stays.
  const signInAgain = useCallback(() => {
    setDialog("cloud", { serverUrl: "", renew: true });
    setCloudRenewal((renewal) => renewal + 1);
  }, [setDialog]);
  // A renewal's failure, whatever step failed. Once its dialog has closed,
  // Try again signs in again from the start: the expired session is still
  // saved, and a plain dialog would hand it to Settings and start nothing.
  const reportRenewalError = useCallback(
    (error: ConnectionErrorReport) => {
      reportShellFailure({
        message: error.message,
        cause: error.cause,
        retry: () => {
          if (reviewingAccountDeletion()) return false;
          if (error.retry?.()) return;
          signInAgain();
        },
      });
    },
    [reviewingAccountDeletion, reportShellFailure, signInAgain],
  );
  // Only the sync status knows the server stopped accepting the sign-in: the
  // saved session still matches the workspace. A conflict can take the title
  // bar meanwhile, and the switch still mustn't read on.
  const signInExpired = syncStatus?.signInExpired === true;
  const settingsCloud = useMemo<CloudSettings>(
    () => ({ ...cloudSettings, signInExpired, onSignInAgain: signInAgain }),
    [cloudSettings, signInAgain, signInExpired],
  );
  const shownStopFailures = useRef(new Map<string, string>());
  useEffect(() => {
    if (captureDecidedFor !== workspaceId || syncStatus === null) return;
    const failures = syncStatus.ownerLiveStopFailures ?? [];
    const identities = new Set(
      failures.map((failure) => `owner-stop:${workspaceId}:${failure.path}`),
    );
    for (const identity of shownStopFailures.current.keys()) {
      if (identity.startsWith(`owner-stop:${workspaceId}:`) && !identities.has(identity)) {
        shownStopFailures.current.delete(identity);
        clearIdentity(identity);
      }
    }
    for (const failure of failures) {
      const identity = `owner-stop:${workspaceId}:${failure.path}`;
      if (shownStopFailures.current.get(identity) === failure.detail) continue;
      shownStopFailures.current.set(identity, failure.detail);
      const retry = () => {
        void withClosedEngineDocSession(workspaceId, { path: failure.path }, async () => {
          await bridge().stopOwnerLiveDocument({
            workspaceId,
            path: failure.path,
            objectId: failure.objectId,
          });
        }).catch(async (error) => {
          if (workspaceAdmission.superseded) return;
          const refusal = readLiveStopRefusal(error);
          if (refusal) {
            const answer = await readLiveStopRefusalForRow(workspaceId, failure.objectId, refusal);
            if (workspaceAdmission.superseded) return;
            clearIdentity(identity);
            reportPendingLiveStop(
              workspaceId,
              failure.path,
              failure.objectId,
              answer.refusal,
              answer.path,
            );
          } else
            reportShellError(
              "dohc could not stop live editing.",
              error,
              retry,
              undefined,
              identity,
            );
        });
      };
      reportShellFailure({
        message: `dohc could not stop live editing for "${failure.path}".`,
        details: [["Reason", failure.detail]],
        retry,
        identity,
      });
    }
  }, [
    captureDecidedFor,
    syncStatus,
    workspaceId,
    workspaceAdmission,
    reportShellError,
    reportShellFailure,
    clearIdentity,
    reportPendingLiveStop,
    readLiveStopRefusalForRow,
  ]);
  // One notice per document whose edits the server refused, once per
  // incident and recovery step: a refusal after a Try again is a new
  // incident. Dismissing the row hides it and leaves the edits kept. While a
  // Try again or a Stop waits, the row stays quiet. Save recovery copy is on
  // every row, including one whose Stop took the edits but could not write them.
  const runningQuarantineStops = useRef(new Set<string>());
  const shownQuarantines = useRef({ workspaceId, shown: new Map<string, string>() });
  useEffect(() => {
    if (captureDecidedFor !== workspaceId || syncStatus === null) return;
    if (shownQuarantines.current.workspaceId !== workspaceId)
      shownQuarantines.current = { workspaceId, shown: new Map() };
    const shown = shownQuarantines.current.shown;
    // An earlier Stop's edits keep their own row beside the document's current queue.
    const identityOf = (row: {
      objectId: string;
      recovery: string;
      incident: string;
      saveOnly?: true;
    }) =>
      `owner-live-quarantine:${workspaceId}:${row.objectId}${row.saveOnly ? `:${row.incident}` : row.recovery === "not-written" || row.recovery === "cannot-write" ? ":release" : ""}`;
    const rows = syncStatus.ownerLiveQuarantines ?? [];
    const listed = new Set(rows.map(identityOf));
    for (const identity of [...shown.keys()]) {
      if (!listed.has(identity)) {
        shown.delete(identity);
        clearIdentity(identity);
      }
    }
    for (const row of rows) {
      const identity = identityOf(row),
        incident = `${row.recovery}${row.earlier ? " earlier" : ""}\n${row.incident}`;
      if (!runningQuarantineStops.current.has(identity)) setShellRetryBusy(identity, false);
      if (shown.get(identity) === incident) continue;
      shown.set(identity, incident);
      const onServer = row.storedOn === "server";
      const details: ReadonlyArray<ErrorDetailField> = [
        ["File", row.path, row.path.length],
        ["Kept on", onServer ? "The server" : "This computer"],
        ["Reason", row.reason],
        ["Incident", row.incident],
      ];
      const open = {
        label: "Open Live documents",
        run: () => openLiveDocuments(row.path),
      };
      const target = { to: "live-documents", reveal: row.path } as const;
      // The engine refused to read the queue: Try again reads it again. Save needs what it could not read.
      if (row.recovery === "unreadable") {
        const read = () => {
          bridge()
            .retryOwnerLiveQuarantine({
              workspaceId,
              objectId: row.objectId,
              incident: row.incident,
            })
            .catch((error: unknown) => {
              if (workspaceAdmission.superseded) return;
              reportShellError(
                `dohc could not read the edits it kept for ${row.path}.`,
                error,
                read,
                undefined,
                identity,
              );
            });
        };
        reportShellFailure({
          title: `Live editing paused for ${row.path}`,
          message: "dohc kept edits on this computer but could not read them.",
          details,
          retry: read,
          action: open,
          target,
          identity,
        });
        continue;
      }
      const save = {
        label: "Save recovery copy",
        run: () => {
          void saveLiveRecoveryCopyRef.current(workspaceId, row.path, row.incident);
        },
        additional: [open],
      };
      if (row.saveOnly) {
        reportShellFailure({
          title: `Edits not written to ${row.path}`,
          message:
            row.reason === "retired"
              ? "dohc kept your unsent edits because their live editing session ended. Save a recovery copy to get them back."
              : "dohc kept your unsent edits, but could not write them to your file. Save a recovery copy to get them back.",
          details,
          action: save,
          target,
          identity,
        });
        continue;
      }
      // A Stop runs again for this row's document: it finishes a waiting Stop, or writes the file a finished one could not.
      // Its editors close wherever the document is now, since a record keeps the path it had.
      const again =
        row.recovery === "not-written" || row.recovery === "stopping"
          ? { objectId: row.objectId, recovery: row.recovery }
          : undefined;
      const stopAgain = (): false => {
        if (
          workspaceAdmission.superseded ||
          runningQuarantineStops.current.has(identity) ||
          !setShellRetryBusy(identity, true)
        )
          return false;
        runningQuarantineStops.current.add(identity);
        let result: LiveDocumentStopResult = { keptEdits: "none" };
        void withClosedEngineDocSession(
          workspaceId,
          again ? { objectId: again.objectId } : { path: row.path },
          async () => {
            result = await bridge().stopOwnerLiveDocument({
              workspaceId,
              path: row.path,
              ...(again ? { again } : {}),
            });
          },
        )
          .then(
            () => {
              if (workspaceAdmission.superseded) return;
              clearIdentity(`live-stop-edits-pending:${row.objectId}`);
              if (result.keptEdits === "recovered") liveDocumentStopped(row.path, "recovered");
            },
            async (error: unknown) => {
              if (workspaceAdmission.superseded) return;
              const refusal = readLiveStopRefusal(error);
              if (refusal) {
                const answer = await readLiveStopRefusalForRow(workspaceId, row.objectId, refusal);
                if (workspaceAdmission.superseded) return;
                reportPendingLiveStop(
                  workspaceId,
                  row.path,
                  row.objectId,
                  answer.refusal,
                  answer.path,
                );
              } else if (!isLiveStopWaiting(error)) {
                // A Stop that still waits leaves the row, which says so and keeps Save recovery copy.
                reportShellError(
                  `dohc could not stop live editing for ${row.path}.`,
                  error,
                  stopAgain,
                  undefined,
                  identity,
                );
              }
            },
          )
          .finally(() => {
            runningQuarantineStops.current.delete(identity);
            if (!workspaceAdmission.superseded) setShellRetryBusy(identity, false);
          });
        // The snapshot keeps the recovery row until the engine releases these edits.
        return false;
      };
      // An earlier Stop's edits: the document may be live again, so the row names only the edits.
      if (row.recovery === "not-written") {
        reportShellFailure({
          title: `Edits not written to ${row.path}`,
          message:
            "When live editing stopped, dohc kept your unsent edits but could not write them to your file. Save a recovery copy to get them back.",
          details,
          retry: stopAgain,
          action: save,
          target,
          identity,
        });
        continue;
      }
      if (row.recovery === "cannot-write") {
        reportShellFailure({
          title: `Edits not written to ${row.path}`,
          message:
            "When live editing stopped, dohc kept your unsent edits but could not finish writing them to your file. Save a recovery copy to get them back.",
          details,
          action: save,
          target,
          identity,
        });
        continue;
      }
      if (row.recovery === "stopping") {
        // It says the Stop waits, so the dialog's notice of that wait goes.
        clearIdentity(`live-stop-waiting:${workspaceId}:${row.objectId}`);
        reportShellFailure({
          title: `Stopping live editing for ${row.path}`,
          tone: "warning",
          quiet: true,
          message:
            "dohc is waiting for the server to stop live editing. Your unsent edits stay on this computer.",
          details,
          retry: stopAgain,
          action: save,
          target,
          identity,
        });
        continue;
      }
      if (row.recovery === "retrying") {
        reportShellFailure({
          title: `Trying again for ${row.path}`,
          tone: "warning",
          quiet: true,
          message: "dohc is sending your kept edits to the server once more.",
          details,
          action: save,
          target,
          identity,
        });
        continue;
      }
      // Try again cannot reach an earlier copy of the workspace, so the row offers only Save.
      if (row.earlier && row.recovery === "paused") {
        reportShellFailure({
          title: `Live editing paused for ${row.path}`,
          message:
            "The server could not accept your edits. It kept them in an earlier copy of this workspace. Save a recovery copy to get them back.",
          details,
          action: save,
          target,
          identity,
        });
        continue;
      }
      const retry = () => {
        bridge()
          .retryOwnerLiveQuarantine({ workspaceId, objectId: row.objectId, incident: row.incident })
          .catch((error: unknown) => {
            // A slow answer for a workspace this window left repaints nothing.
            if (workspaceAdmission.superseded) return;
            reportShellError(
              `dohc could not retry sending your edits to ${row.path}.`,
              error,
              retry,
              undefined,
              identity,
            );
          });
      };
      // The server keeps them, and the owner saved a recovery copy, maybe on another computer: the row stays quiet.
      // Try again still cannot reach an earlier copy of the workspace.
      if (row.recovery === "copied") {
        reportShellFailure({
          title: `Live editing paused for ${row.path}`,
          tone: "warning",
          quiet: true,
          message:
            "The server could not accept your edits. A recovery copy is saved, so the server can now release them.",
          details,
          ...(row.earlier ? {} : { retry }),
          action: save,
          target,
          identity,
        });
        continue;
      }
      if (row.reason === "capacity-refused") {
        reportShellFailure({
          title: `${row.path} cannot take these edits`,
          message: `The file is full, or your edit is too large for it. dohc kept your edits ${onServer ? "on the server" : "on this computer"}. Save a recovery copy, then continue in a new file copied from this one.`,
          details,
          action: save,
          target,
          identity,
        });
        continue;
      }
      reportShellFailure({
        title: `Live editing paused for ${row.path}`,
        message: `The server could not accept your edits. dohc kept them ${onServer ? "on the server" : "on this computer"}. Save a recovery copy to get them back.`,
        details,
        retry,
        action: save,
        target,
        identity,
      });
    }
  }, [
    captureDecidedFor,
    syncStatus,
    workspaceId,
    workspaceAdmission,
    reportShellError,
    reportShellFailure,
    clearIdentity,
    openLiveDocuments,
    liveDocumentStopped,
    reportPendingLiveStop,
    readLiveStopRefusalForRow,
    setShellRetryBusy,
  ]);
  const shareRefreshFlight = useRef<{
    admission: typeof workspaceAdmission;
    promise: Promise<ShareViewRefresh>;
    trigger: ShareViewRefreshTrigger;
    followUp?: Promise<ShareViewRefresh>;
  } | null>(null);
  const [shareEditVerifiedEpoch, setShareEditVerifiedEpoch] = useState(0);
  const pendingLiveReadOnlyCheckRef = useRef<string | null>(null);
  const checkShareAccess = useSharedViewAccess({
    workspaceId,
    enabled: workspaceIsReady && !!shareView && !shareViewDamaged && !shareViewEnded,
    admission: workspaceAdmission,
    relayFailed:
      captureDecidedFor !== workspaceId || syncStatus === null
        ? undefined
        : !!syncStatus.syncFailure,
    // An open membership keeps one held pull at the relay in place of the poll.
    pull: async (pressBurst) => {
      const pulled = await refreshShareViewRef.current(
        pressBurst ? "press-burst" : shareView?.membership ? "held" : "background",
      );
      if (pulled !== "level-changed" && pendingLiveReadOnlyCheckRef.current === workspaceId) {
        void checkShareAccessRef.current().then((checked) => {
          if (checked.relayStatesMore && !workspaceAdmission.superseded)
            void refreshShareViewRef.current("manual");
        });
      }
      return pulled === "held" || pulled === "level-changed" ? pulled : "other";
    },
    followStatedLevel: () => refreshShareViewRef.current("manual"),
    onPersistentFailure: (error) => {
      const retry = () => {
        if (!workspaceAdmission.superseded) void refreshShareViewRef.current();
      };
      reportShareRefreshFailure(error, retry, () =>
        reportShellError("dohc could not refresh the shared view.", error, retry),
      );
    },
    onVerified: (result) => {
      if (!shareView) return;
      if (pendingLiveReadOnlyCheckRef.current === workspaceId)
        pendingLiveReadOnlyCheckRef.current = null;
      if (result.status === "current") {
        shareAccessCurrent.dispatchEvent(new Event("current"));
        if (result.access === "edit") setShareEditVerifiedEpoch((epoch) => epoch + 1);
      }
      if (
        result.status === "ended" ||
        result.status === "needs-reopen" ||
        (result.access && result.access !== "edit")
      ) {
        const message =
          result.status === "ended"
            ? shareEndedRefusal
            : result.status === "needs-reopen"
              ? shareReopenMessage
              : shareEditingNotReady && result.relayStatesMore
                ? SHARE_EDITING_NOT_READY_MESSAGE
                : shareHadEditRef.current
                  ? "Your access to this share changed. Ask for Edit access, then return to this window."
                  : "This share does not have Edit access.";
        shareViewEndedRef.current = result.status === "ended";
        shareViewWritableRef.current = false;
        shareWriteRefusalRef.current = message;
        setCollectionFieldWriteAccess(workspaceId, message);
      }
      if (result.status === "needs-reopen") setNeedsReopenFor(shareView);
      else if (result.status === "ended") setEndedFor(shareView);
      else if (result.access && result.access !== shareAccess)
        setAccessFor({ view: shareView, access: result.access });
      if (shareView.membership && result.levelChanged && result.access) {
        const words = levelChangedWords(result.access, result.levelChangedBy);
        if (shareAccess && LEVEL_RANK[result.access] < LEVEL_RANK[shareAccess])
          showWarningNotice(words, { change: true, identity: LOWERED_LEVEL_NOTICE });
        else showSuccessNotice(words);
      }
      if (result.status === "ended" || (result.access && result.access !== shareAccess)) {
        void props.refreshWorkspaceRegistry().catch(() => undefined);
      }
    },
  });
  const checkShareAccessRef = useRef(checkShareAccess);
  checkShareAccessRef.current = checkShareAccess;
  useEffect(() => {
    if (shareView)
      reportShareCapture(
        shareView.shareId ?? "damaged",
        shareView.unsavedPaths,
        shareView.unconfirmedChanges,
        shareView.ended === true,
      );
  }, [
    shareView?.shareId,
    shareView?.unsavedPaths,
    shareView?.unconfirmedChanges,
    shareView?.ended,
    reportShareCapture,
  ]);
  const liveSessionsGenerationRef = useRef<{
    workspaceId: string;
    generation: number | null;
  }>({ workspaceId, generation: null });
  if (liveSessionsGenerationRef.current.workspaceId !== workspaceId) {
    liveSessionsGenerationRef.current = { workspaceId, generation: null };
  }
  useEffect(() => watchLiveSessions(workspaceId), [workspaceId]);
  useEffect(() => {
    if (captureDecidedFor !== workspaceId || syncStatus === null) return;
    const next = syncStatus.liveSessionsGeneration;
    const previous = liveSessionsGenerationRef.current.generation;
    liveSessionsGenerationRef.current.generation = next;
    if (previous !== next) observeLiveSessions(workspaceId, next, previous !== null);
  }, [captureDecidedFor, syncStatus, workspaceId]);
  const agentRunState = useAgentRunState(workspaceId, workspaceIsReady, (error, retry) =>
    reportLaneFailure("dohc could not refresh agent runs.", error, retry),
  );
  const activeAgentRun = useMemo(() => {
    if (!agentRunState.active) return null;
    const run = agentRunState.run;
    if (!run) return {};
    const personalName =
      personalAgents.status === "loading"
        ? personalAgentName(run.agentId)
        : (knownPersonalAgents(personalAgents)?.find((agent) => agent.agentId === run.agentId)
            ?.name ?? null);
    const agentName =
      props.userSettings?.settings.agents[run.agentId]?.name ?? personalName ?? null;
    return {
      agentId: run.agentId,
      agentName,
      agentRunId: run.agentRunId,
      ...(run.threadId ? { threadId: run.threadId } : {}),
    };
  }, [agentRunState, personalAgents, props.userSettings?.settings.agents]);
  // Restricted Mode in the title bar. A shared view never runs app code, so it
  // shows none.
  const workspaceTrust = useWorkspaceTrust(
    workspaceId,
    workspaceIsReady && !shareView,
    (error, retry) => reportShellError(TRUST_READ_FAILED_MESSAGE, error, retry),
  );
  const { requestTrust: requestWorkspaceTrust } = workspaceTrust;
  const trustWorkspace = useCallback(
    async (automatic?: true) => {
      try {
        await requestWorkspaceTrust(automatic);
      } catch (error) {
        reportShellError(
          "dohc could not trust this workspace.",
          error,
          () => void trustWorkspace(),
        );
      }
    },
    [reportShellError, requestWorkspaceTrust],
  );
  // A send that asks an agent Restricted Mode holds opens main's dialog, only
  // for the workspace this shell still shows.
  const trustForHeldAgent = useCallback(
    (forWorkspaceId: string) => {
      if (forWorkspaceId === workspaceId) void trustWorkspace(true);
    },
    [trustWorkspace, workspaceId],
  );
  // The engine's newest file moment, whatever the History page holds: 50
  // newer Collection changes, or a moment that arrived with an old date,
  // can keep a changed file off the first page.
  const [latestMomentOrder, latestMomentLane] = useSnapshotLane(engineHistoryToken, -1);
  // The refresh whose read of that moment may still retry.
  const latestMomentRequest = useRef(0);
  // A file's chat waiting in About, named for the tab it belongs to. It ends
  // when focus leaves that tab, whether or not About is open to show it.
  const [searchChatTarget, setSearchChatTarget] = useState<AboutSearchHit | null>(null);

  const onSearchHitRead = useCallback(() => {
    setSearchChatTarget((target) =>
      target === null || target.read ? target : { ...target, read: true },
    );
  }, []);
  // About's file panel stopped showing the hit it read: Back, a switch, or
  // About closing. A newer hit it has not read stays.
  const onSearchHitClosed = useCallback(() => {
    setSearchChatTarget((target) => (target?.read ? null : target));
  }, []);
  const reportSettingsFailure = useCallback(
    (
      message: string,
      cause?: unknown,
      retry?: () => Promise<void>,
      details?: ReadonlyArray<ErrorDetailField>,
      identity?: string,
    ) => {
      if (workspaceAdmission.superseded) return;
      reportShellFailure({
        message,
        cause,
        ...(details ? { details } : {}),
        ...(identity !== undefined ? { identity } : {}),
        retry: retry
          ? () => {
              if (workspaceAdmission.superseded) return;
              void retry();
            }
          : null,
      });
    },
    [workspaceAdmission, workspaceId, reportShellFailure],
  );
  // History's rules files open in the person's editor, as the settings file
  // does, and a failure to open one is reported the same way.
  const openHistoryRulesFile = useCallback(
    (file: WorkspacePolicyFile) => {
      void bridge()
        .openWorkspacePolicyFile({ workspaceId, file })
        .catch((error: unknown) =>
          reportSettingsFailure(ipcErrorMessage(error, `dohc could not open ${file}.`)),
        );
    },
    [reportSettingsFailure, workspaceId],
  );
  const showSettingsNotice = useCallback(
    (message: string, undo?: () => void) => {
      if (workspaceAdmission.superseded) return;
      return showSuccessNotice(message, undo);
    },
    [workspaceAdmission, workspaceId, showSuccessNotice],
  );
  useUsageRecordStops(reportSettingsFailure);

  const refreshHistory = useCallback(async () => {
    // Nothing to refresh before main's capture decision lands. Any
    // workspace's activity event calls this, so "the open effect has
    // resolved" does not bound it — and in that window both answers below are
    // wrong. The engine branch would ask for moments main is about to refuse,
    // because a status that has not been decided reads as a recorder; the
    // other branch would commit that undecided status over the decided one
    // the open effect is about to publish. The open effect commits the
    // decision and the status it decided together, so nothing is lost by
    // waiting for it.
    if (captureDecidedRef.current !== workspaceId) return;
    // The engine fetch runs only when main's status agrees a recorder exists:
    // after a failed capture build the renderer's own read still
    // says engine-on, and every History read would error.
    const token = ++engineHistoryToken.current;
    if (historyReadable(syncStatusLane.latest())) {
      // Three reads ride one refresh, and they answer three different
      // questions. One batch made every answer hostage to the worst of them:
      // a sibling's failure discarded a history page the engine had already
      // served, and the timeline then said it could not load. An
      // aggregate await is hostage to the slowest of them the same way — a
      // sibling that never settles would hold a failed history read in
      // "Loading history..." forever, with no failure and no Try again.
      // So the reads are issued together and handled apart: each lane
      // commits its own answer when that answer arrives. The page read goes
      // out first, and only its own failure is this refresh's failure.
      //
      // The snapshots need no ordering against the page: nothing can block
      // them. Each is handed whole to the lane rule, which judges both ways it
      // can settle.
      const pageRead = refreshHistoryPage(token);
      // Asking again IS this refresh: it re-reads all three, so the lane that
      // failed is read again. Same control the History surface offers for its
      // own read, and the same one the caller runs on any activity.
      const askAgain = () => {
        void refreshHistory().catch((error) =>
          reportShellError("dohc could not refresh History.", error),
        );
      };
      // Whether an open file changed, read apart from the page, which can
      // succeed while this fails. A shared view re-reads no open file.
      latestMomentRequest.current = token;
      if (!shareView)
        latestMomentLane.settle(
          token,
          readNewestMomentOrder(
            workspaceId,
            () => latestMomentRequest.current === token && !workspaceAdmission.superseded,
          ),
          (order) => order ?? latestMomentLane.latest(),
          (error) =>
            reportLaneFailure("dohc could not check whether open files changed.", error, askAgain),
        );
      syncStatusLane.settle(
        token,
        bridge().getSyncStatus({ workspaceId }),
        (status) => status,
        (error) => reportLaneFailure("dohc could not refresh sync status.", error, askAgain),
      );
      return pageRead;
    }
    // No history source exists: only status refreshes. It rides the same
    // issue order as the engine branch's reads: a second refresh also writes
    // this lane, and an untimed write ranked by arrival undid a newer status.
    // The page reads this refresh supersedes still learn of it, so their
    // failures stay quiet and their retries stop.
    supersedeHistoryPage(token);
    const statusRead = bridge().getSyncStatus({ workspaceId });
    const askAgain = () => {
      void refreshHistory().catch((error) =>
        reportShellError("dohc could not refresh History.", error),
      );
    };
    syncStatusLane.settle(
      token,
      statusRead,
      (status) => status,
      (error) => reportLaneFailure("dohc could not refresh sync status.", error, askAgain),
    );
    await statusRead.then(
      () => markHistoryReady(),
      () => undefined,
    );
  }, [
    latestMomentLane,
    !!shareView,
    markHistoryReady,
    refreshHistoryPage,
    reportLaneFailure,
    reportShellError,
    supersedeHistoryPage,
    syncStatusLane,
    workspaceAdmission,
    workspaceId,
  ]);

  // `captureDecided` is whether main's capture decision for this workspace
  // has landed. `captureAvailable` is whether main's capture serves this
  // workspace.
  //
  // A shared view installs no capture, so `captureAvailable` is false there.
  // About is the exception: main answers chat from the share scope instead
  // of a capture, so About opens everywhere. The Chats view does not: the
  // per-file surface answers for a file the share already served, and a
  // workspace-wide listing would be a superset to filter.
  //
  // Outside a shared view, main's status is the single answer to "does
  // anything record here": after a failed capture build every version, chat
  // and moment call is refused. It can only answer once main has decided,
  // which is what `captureDecided` carries. A status that has not been
  // decided sits at its "nothing is wrong" defaults, so do not read those
  // as an answer.
  //
  // `captureAvailable` is the capture capability. Everything that calls
  // through `requireEngineCapture` reads this one value (the version
  // selector, the shell's version fetch, the persisted compare and
  // moment-diff tabs, the Chats view, About and tab, the graph's chat
  // mentions and the linked-mentions panel), so the fact is decided once. A
  // surface that re-derives it drifts.
  const captureDecided = captureDecidedFor === workspaceId;
  const captureAvailable = !shareView && captureDecided && !statusSaysNoRecorder(syncStatus);
  // A joined workspace lists its Groups from the view's own store, which
  // needs no capture. Members post in them at Comment and Edit.
  const chatsAvailable = captureAvailable || (membershipView && captureDecided);
  // Why a member cannot post in Groups or comment on files. Main refuses the
  // same writes. While another account is signed in, the level belongs to the
  // account that joined.
  const membershipPostingClosed = shareViewEnded
    ? shareEndedRefusal
    : otherAccountApplies
      ? "Only the account that joined posts here."
      : shareAccess === "view"
        ? "Only people who can comment post here."
        : undefined;
  // Groups follow their own levels: a View member may post in a Group whose
  // rule is Can post, and a Comment member reads one at View only. Before the
  // relay lists a reach, every Group takes the member level.
  const groupsPostingClosed = shareViewEnded
    ? shareEndedRefusal
    : otherAccountApplies
      ? "Only the account that joined posts here."
      : undefined;
  const storedGroupLevels = membershipView ? shareView?.groupLevels : undefined;
  const joinedGroupLevels = useMemo<JoinedGroupLevels>(
    () => ({
      groupDefault: storedGroupLevels?.groupDefault ?? shareAccess ?? "view",
      groups: new Map(
        (storedGroupLevels?.groups ?? []).map((group) => [group.channelWireId, group.level]),
      ),
    }),
    [storedGroupLevels, shareAccess],
  );
  const chatsJoinedWorkspace = useMemo(
    () =>
      membershipView
        ? {
            joinedWorkspace: {
              ...(groupsPostingClosed ? { postingClosed: groupsPostingClosed } : {}),
              groupLevels: joinedGroupLevels,
              createsGroups: !shareViewEnded && membershipRole === "admin",
              ...(shareViewEnded ? { ended: true } : {}),
            },
          }
        : {},
    [membershipView, groupsPostingClosed, joinedGroupLevels, shareViewEnded, membershipRole],
  );
  // A path share reads its files' comments and adds none. A damaged
  // membership has no level to read, so it adds none either. After a
  // membership ends, the band above says so, and Comments says only what
  // it means here.
  const fileCommentsClosed = !shareView
    ? undefined
    : !membershipView
      ? "Chats are read-only in this shared view."
      : shareViewEnded
        ? "Comments are read-only."
        : shareViewDamaged
          ? shareWriteRefusal
          : membershipPostingClosed;
  useEffect(() => {
    if (!workspaceIsReady) return;
    void refreshHistory().catch((error) =>
      reportShellError("dohc could not refresh History.", error),
    );
  }, [refreshHistory, reportShellError, workspaceIsReady]);
  const [noticeOpenRequest, setNoticeOpenRequest] = useState(0);
  const onVersionWorkspaceStateChanged = useCallback(
    (activeVersionId?: string, lineageChanged = true) => {
      if (lineageChanged) {
        advanceCollectionWriteLineage(workspaceId);
      }
      advanceReopenKey(workspaceId);
      // A version switch changes which timeline is true, and the boundary is
      // only worth anything before the answers it has to judge arrive.
      // Rejecting everything in flight by token is too blunt: main notifies
      // the renderer before the switch invoke resolves, so a valid
      // new-version refresh can be issued before this runs, and rejecting it
      // would leave the panel on the old version whenever the refresh below
      // failed. A version this callback has to await is not a boundary
      // either: an old answer landing first reads a guard that knows nothing,
      // commits, and the late lookup cannot retract it.
      //
      // So the operation says which version it left the workspace on. Every
      // caller that moved the workspace knows: a switch names its target, a
      // create names the version it forked into, and going back to Main names
      // Main. Nobody has to ask, and there is no window.
      //
      // Nothing is discarded here. This callback also runs for merges and
      // conflict resolutions that never changed the version at all, so a
      // refresh held behind a pagination is judged when that pagination
      // settles, not thrown away on the chance that a switch happened.
      const versionToken = ++engineHistoryToken.current;
      if (activeVersionId !== undefined) {
        // The page on screen belongs to the version the user just left, and
        // the refresh below is the only thing that would replace it. If that
        // refresh failed, the timeline would name a version nobody is on, so
        // the observation retracts the page. A merge or a conflict resolution
        // names the version the page already describes, so nothing is dropped
        // for them.
        observeEngineVersion(versionToken, activeVersionId);
      } else if (
        // The capture gate again, off the mirrors for the same reason
        // refreshHistory uses them: this callback also runs from the
        // conflict review dialog, which the notice center opens with no
        // version surface on screen. Not asking leaves the previous statement
        // standing — what the catch below already does. Same clauses as
        // `captureAvailable`, so the fetch cannot outlive the render gate.
        !shareView &&
        captureDecidedRef.current === workspaceId &&
        !statusSaysNoRecorder(syncStatusLane.latest())
      ) {
        // Nobody could name it: the operation changed no version, or it failed
        // and left an unknown one active. Ask. This read is the only remaining
        // asynchronous boundary, and a failure leaves the previous statement
        // standing — which is not permanent blindness, because history answers
        // carry the active version too and the next refresh to succeed was
        // issued later.
        void bridge()
          .listWorkspaceVersions({ workspaceId })
          .then(({ activeVersionId: active }) => {
            // A boundary that arrives after the answers it must judge is not
            // a boundary: while this lookup was in flight, an answer
            // issued before it could commit against a guard that still named
            // the version the user left. So the committed page faces the
            // same staleness question every arriving answer faces, now that
            // the statement it was missing exists. This lookup settled long
            // after the refresh below ran, so a drop here owes its own
            // re-fetch — the named branch's refresh is already in flight and
            // owes nothing.
            if (observeEngineVersion(versionToken, active)) {
              void refreshHistory().catch((error) =>
                reportShellError("dohc could not refresh History.", error),
              );
            }
          })
          .catch(() => undefined);
      }
      void refreshFiles().catch((error) =>
        reportShellError("dohc could not refresh workspace files.", error),
      );
      void refreshHistory().catch((error) =>
        reportShellError("dohc could not refresh History.", error),
      );
    },
    [
      !!shareView,
      observeEngineVersion,
      refreshFiles,
      refreshHistory,
      reportShellError,
      workspaceId,
    ],
  );
  useVersionRounds(workspaceId, beginLineageOperation, onVersionWorkspaceStateChanged);
  // The Explorer selects these paths once their rows render. The newest
  // request wins, so a slow import cannot take the selection back.
  const [explorerReveal, setExplorerReveal] = useState<{
    workspaceId: string;
    paths: readonly string[];
  } | null>(null);
  const clearExplorerReveal = useCallback(() => setExplorerReveal(null), []);
  const revealRequest = useRef(0);
  // Set once refreshShareView exists below; a failed import's Try again
  // calls it.
  // One import seam for the dialog flow and the OS drag-in flow (the latter
  // passes the preload-resolved absolute paths; see the trust-delta note on
  // ImportWorkspaceFilesPayload). targetDir aims the import at a folder ("" /
  // absent = root) — the drop target, or the folder whose context menu ran
  // "Import Files…". Every import shows what landed, where, and how many
  // sources were skipped — never a silent shrink.
  // Where the import began. An Explorer import selects what landed in the
  // Explorer. The palette and the start surface may show no Explorer, so a
  // notice says what landed.
  const handleInboxCaptureOutcome = useCallback(
    (outcome: QuickCaptureOutcome) => {
      if (outcome.items.length > 0) {
        void (async () => {
          if (outcome.createdInbox) await refreshCollections();
          else void refreshCollections();
          await refreshFiles();
        })().catch((error) => {
          reportShellError("dohc could not refresh workspace files.", error);
        });
      }
      const secretSkips = outcome.skippedSources.filter((entry) => entry.reason === "secret-file");
      if (secretSkips.length > 0) {
        const names = secretSkips.map((entry) => entry.name).join(", ");
        reportShellFailure({
          message: `Skipped ${names}. Secret files cannot be captured into Inbox.`,
          kind: "import-files",
        });
      } else if (outcome.skipped > 0 && outcome.items.length === 0) {
        reportShellFailure({
          message:
            outcome.skipped === 1
              ? "Skipped 1 file that could not be captured into Inbox."
              : `Skipped ${outcome.skipped} files that could not be captured into Inbox.`,
          kind: "import-files",
        });
      }
      if (outcome.items.length === 0) return;

      const createdPaths = [
        ...outcome.items.map((item) => item.path),
        ...outcome.items.flatMap((item) => item.attachments),
      ];
      const label =
        outcome.items.length === 1
          ? `Captured "${outcome.items[0]!.title}" to Inbox`
          : `Captured ${outcome.items.length} items to Inbox`;
      const skipNote = outcome.skipped > 0 ? ` (${outcome.skipped} skipped)` : "";
      showSuccessNotice(`${label}${skipNote}`, () => {
        void (async () => {
          for (const relativePath of createdPaths) {
            await bridge().deleteWorkspacePath({ workspaceId, relativePath });
          }
          void refreshCollections();
          void refreshFiles().catch(() => undefined);
        })().catch((error) => {
          reportShellError("dohc could not undo the Inbox capture.", error);
        });
      });
    },
    [
      refreshCollections,
      refreshFiles,
      reportShellError,
      reportShellFailure,
      showSuccessNotice,
      workspaceId,
    ],
  );

  const captureDroppedToInbox = useCallback(
    async (droppedPaths: string[]) => {
      if (droppedPaths.length === 0) return;
      if (droppedPaths.length > DROP_IMPORT_LIMITS.items) {
        reportShellFailure({
          message: `dohc could not capture files. ${DROP_IMPORT_REFUSALS.items}`,
          kind: "import-files",
        });
        return;
      }
      try {
        const outcome = await bridge().inboxCaptureFiles({ workspaceId, droppedPaths });
        handleInboxCaptureOutcome(outcome);
      } catch (error) {
        reportShellError("dohc could not capture files to Inbox.", error);
      }
    },
    [handleInboxCaptureOutcome, reportShellError, reportShellFailure, workspaceId],
  );

  const importFiles = useCallback(
    async (
      from: "explorer" | "palette" | "start-surface",
      droppedPaths?: string[],
      targetDir?: string,
    ) => {
      if (
        !shareView &&
        targetDir === INBOX_COLLECTION_PATH &&
        droppedPaths &&
        droppedPaths.length > 0
      ) {
        await captureDroppedToInbox(droppedPaths);
        return;
      }
      const reveal = from === "explorer" ? ++revealRequest.current : 0;
      // Try again on a failed import refreshes the shared view first, since
      // some files may have landed, then asks for files for the same folder.
      // Try again already removed the row, so a refresh that leaves the view
      // stale (damaged, failed, or overtaken by another refresh) says why
      // nothing opened.
      const retry = () => {
        void refreshShareViewRef.current().then((refresh) => {
          if (refresh === "current") {
            void importFiles(from, undefined, targetDir);
            return;
          }
          reportShellFailure({
            message:
              "dohc did not start the import. Refresh the shared view before you import the files that are still missing.",
            kind: "import-files",
          });
        });
      };
      // The contract refuses more dropped items, so say why before asking.
      if (droppedPaths && droppedPaths.length > DROP_IMPORT_LIMITS.items) {
        reportShellFailure({
          message: `dohc could not import files. ${DROP_IMPORT_REFUSALS.items}`,
          kind: "import-files",
        });
        return;
      }
      let outcome: ImportWorkspaceFilesResult;
      try {
        outcome = await bridge().importWorkspaceFiles({
          workspaceId,
          ...(droppedPaths ? { droppedPaths } : {}),
          ...(targetDir ? { targetDir } : {}),
        });
      } catch (error) {
        reportShellError("dohc could not import files.", error, retry, "import-files");
        return;
      }
      const count = outcome.imported.length;
      const folders = outcome.folders ?? [];
      const skippedSuffix = outcome.skipped > 0 ? ` (${outcome.skipped} skipped)` : "";
      // A stopped import's notice is about the stop, and Copy names the skips.
      const skipDetails = importSkipLines(outcome.skipped, outcome.skippedSources ?? []).details;
      // The first copy failed, so nothing landed.
      if (outcome.stop && !outcome.interrupted) {
        reportShellFailure({
          message: fitImportMessage(
            `dohc could not import files${skippedSuffix}. `,
            importStopSentence(outcome.stop),
            "",
          ),
          details: [
            ...(outcome.stop.detail ? [["Cause", outcome.stop.detail] as const] : []),
            ...skipDetails,
          ],
          retry,
          kind: "import-files",
        });
        return;
      }
      if (outcome.interrupted) {
        // Importing the same files again would land second copies under
        // collision names, so name what already landed. Folders that landed
        // with no file in them would take a second name too.
        const stopSentence = outcome.stop ? ` ${importStopSentence(outcome.stop)}` : "";
        reportShellFailure({
          message:
            count > 0
              ? fitImportMessage(
                  `Imported ${namedPaths(outcome.imported)} before the import stopped.`,
                  stopSentence,
                  " Import only the files that are still missing.",
                )
              : folders.length > 0
                ? fitImportMessage(
                    `Created ${folders.length} ${folders.length === 1 ? "folder" : "folders"} before the import stopped.`,
                    stopSentence,
                    " Delete the empty folders before you import again.",
                  )
                : "The import stopped before dohc could confirm any files. Refresh the shared view before you try again.",
          // The message names at most two files; the report names them all.
          details: [
            ...(outcome.stop?.detail ? [["Cause", outcome.stop.detail] as const] : []),
            ...importedPathDetails(outcome.imported),
            ...skipDetails,
          ],
          retry,
          kind: "import-files",
        });
        try {
          await refreshFiles();
        } catch (error) {
          reportShellError("The import stopped, and dohc could not refresh the file list.", error);
        }
        return;
      }
      const skipped = outcome.skipped;
      if (count === 0 && folders.length === 0 && skipped === 0) return; // cancelled dialog
      // Each skip names its file and why. The same sources would be skipped
      // again, so there is nothing to try again.
      const reportSkips = (title: string) =>
        reportImportSkips({ title, ...importSkipLines(skipped, outcome.skippedSources ?? []) });
      const notImported = `${skipped} ${skipped === 1 ? "file was not" : "files were not"} imported`;
      if (count === 0 && folders.length === 0) {
        reportSkips(notImported);
        return;
      }
      // The Explorer shows what landed, so its message is only the skip.
      if (from === "explorer") {
        if (skipped > 0) reportSkips(notImported);
        else clearKind("import-files");
      } else {
        // The palette's dialog picks files, never folders.
        const landed = `Imported ${count} ${count === 1 ? "file" : "files"}${targetDir ? ` into ${targetDir}` : ""}.`;
        if (skipped > 0)
          reportSkips(`${landed} ${skipped} ${skipped === 1 ? "was not" : "were not"} imported.`);
        else showSuccessNotice(landed, undefined, "import-files");
      }
      try {
        await refreshFiles();
      } catch (error) {
        reportShellError("Files imported, but dohc could not refresh the file list.", error);
        return;
      }
      if (from !== "explorer" || revealRequest.current !== reveal) return;
      // The target folder opens, and what landed in it is selected: each new
      // file, and each new folder that holds the rest.
      mutateWb((state) =>
        (targetDir ? [...ancestorDirs(targetDir), targetDir] : []).reduce<WorkbenchState>(
          (acc, dir) => setFolderExpanded(acc, dir, true),
          state,
        ),
      );
      const prefix = targetDir ? `${targetDir}/` : "";
      const items = [
        ...new Set([
          ...folders,
          ...outcome.imported.map((path) => prefix + path.slice(prefix.length).split("/")[0]),
        ]),
      ];
      if (items.length > 0) setExplorerReveal({ workspaceId, paths: items });
    },
    [
      workspaceId,
      refreshFiles,
      reportShellError,
      reportShellFailure,
      reportImportSkips,
      showSuccessNotice,
      clearKind,
      mutateWb,
    ],
  );
  const importFromExplorer = useCallback(
    (droppedPaths?: string[], targetDir?: string) =>
      void importFiles("explorer", droppedPaths, targetDir),
    [importFiles],
  );

  // The one way a file opens (tree click, quick-open, tab activation): marks
  // file-open-start — file views measure open latency from here — then opens
  // or re-activates the tab. The inspector mounts keyed by the active tab, so
  // every activation is a fresh read + measure. Mark only when the open
  // actually changes something (activeTab moves or a tab is added): a no-op
  // click on the already-active row/tab/overflow item triggers no remount, so
  // marking would leave a stale file-open-start that corrupts the next
  // measure. The transition is computed from wbRef, and the mark fires once,
  // outside the updater.
  const openFile = useCallback(
    (path: string, target?: HeadingTarget, scrollTarget?: Omit<ScrollTarget, "path">) => {
      if (!workbenchRestoredRef.current) {
        heldFileOpens.current.push([path, target, scrollTarget]);
        return;
      }
      const targetGroupId = wbRef.current.activeEditorGroup;
      const requestSequence = invalidateDeferredFileOpen(targetGroupId);
      const isCurrentRequest = () =>
        fileOpenRequests.current.workspaceId === workspaceId &&
        fileOpenRequests.current.sequenceByGroup.get(targetGroupId) === requestSequence;
      // Heading jumps are one open command, never durable tab state. Every
      // ordinary explorer/tab open therefore clears a prior jump before the
      // file can become active again.
      const pendingHeading = pendingHeadingTargetForOpen(path, target);
      setHeadingTarget(pendingHeading ? { ...pendingHeading, groupId: targetGroupId } : null);
      setSearchScrollTarget(
        scrollTarget ? { ...scrollTarget, path, groupId: targetGroupId } : null,
      );
      preloadViewForPath(path);
      const commitOpen = () => {
        if (!isCurrentRequest()) return;
        const current = wbRef.current;
        if (!current.editorGroups.some((group) => group.id === targetGroupId)) return;
        const next = openTab(current, path, targetGroupId);
        const targetAlreadyOwnsPath = current.editorGroups
          .find((group) => group.id === targetGroupId)
          ?.tabs.some((tab) => tab.path === path);
        if (
          next === current &&
          !targetAlreadyOwnsPath &&
          allTabs(current).length >= MAX_OPEN_TABS
        ) {
          showTabLimitError(allTabs(current).length, "open this file");
          return;
        }
        if (next !== current) {
          rendererMarks.mark(fileOpenStartMark(targetGroupId));
        }
        clearTabLimitError();
        // Every open also records recency (quick-open ranking, Phase E5.0).
        mutateWb(() => recordRecentFile(next, path));
      };

      const targetGroup = wbRef.current.editorGroups.find((group) => group.id === targetGroupId);
      const targetAlreadyOwnsPath = targetGroup?.tabs.some((tab) => tab.path === path);
      // Another group's editor of this file: the file's tab there, or a record's body.
      const editsElsewhere = (groupId: string, tab: WorkbenchTab) => {
        if (groupId === targetGroupId) return false;
        const body = recordBodies.current.get(groupId);
        return tab.path === path || (body?.tab === tab && body.path === path);
      };
      const needsFlush = !targetAlreadyOwnsPath && hasDrafts(editsElsewhere);
      if (!needsFlush) {
        commitOpen();
        return;
      }
      void flushStableDrafts(editsElsewhere)
        .then(commitOpen)
        .catch((error) => {
          if (!isCurrentRequest()) return;
          reportShellError(
            "dohc could not save this file, so it did not open in this editor group.",
            error,
          );
        });
    },
    [
      flushStableDrafts,
      hasDrafts,
      clearTabLimitError,
      invalidateDeferredFileOpen,
      mutateWb,
      reportShellError,
      showTabLimitError,
      workspaceId,
    ],
  );
  const openFileToSetIcon = useCallback(
    (path: string) => {
      openFile(path);
      setIconRequest({
        workspaceId,
        groupId: wbRef.current.activeEditorGroup,
        path,
        nonce: Date.now(),
      });
    },
    [openFile, workspaceId],
  );
  // Set here, not in render, so a file open that lands before this runs still
  // waits behind the held ones.
  useEffect(() => {
    workbenchRestoredRef.current = workbenchRestored;
    if (!workbenchRestored) return;
    for (const held of heldFileOpens.current.splice(0)) openFile(...held);
  }, [openFile, workbenchRestored]);
  // Main writes the copy next to the file and keeps the queue; a slow answer
  // for a workspace this window left paints nothing. One save per file runs
  // at a time, and asking again while it runs waits for it.
  const recoverySaves = useRef(new Map<string, Promise<void>>());
  const showRecoveryPackage = useCallback(
    (kept: LiveRecoveryPackage) =>
      showWarningNotice(
        `${kept.path === null ? "Kept edits" : `Kept edits for ${kept.path}`} have no readable copy. They are saved on this computer, in the file below.`,
        { paths: [kept.packagePath], identity: `live-recovery-package:${kept.packagePath}` },
      ),
    [showWarningNotice],
  );
  const failRecoveryPackages = useCallback(
    (error: unknown, retry: () => void) =>
      reportShellError("dohc could not check for saved recovery packages.", error, retry),
    [reportShellError],
  );
  useEffect(() => {
    saveLiveRecoveryCopyRef.current = (id, path, incident) => {
      const key = `${id}\n${path}\n${incident ?? ""}`,
        running = recoverySaves.current.get(key);
      if (running) return running;
      const saving = bridge()
        .saveOwnerLiveRecoveryCopy({
          workspaceId: id,
          path,
          ...(incident === undefined ? {} : { incident }),
        })
        .then(
          (saved) => {
            const kept =
              saved.keptEdits === "copied"
                ? " The server can now release your kept edits."
                : saved.keptEdits === "kept"
                  ? ` Your kept edits stay ${saved.storedOn === "server" ? "on the server" : "on this computer"}.`
                  : "";
            const copy = saved.copyPath;
            if (copy === null) {
              // The package is in .dohc/local, which dohc does not open as a
              // file, so the row stays to say where it is and copy its path.
              // Unless dohc still keeps the edits, the package is their only
              // record, so it is not called a copy.
              const them = saved.keptEdits === "kept" ? "A copy of them is" : "They are";
              showWarningNotice(
                `dohc could not make a readable copy of your kept edits for ${path}. ${them} saved on this computer, in the file below.${kept}`,
                { paths: [saved.packagePath] },
              );
              return;
            }
            const slash = copy.lastIndexOf("/");
            const folder = slash < 0 ? "the workspace folder" : copy.slice(0, slash);
            const listed =
              saved.notInNote === 0
                ? ""
                : saved.notInNote === 1
                  ? " 1 edit did not fit in the note and is listed at the end."
                  : ` ${saved.notInNote} edits did not fit in the note and are listed at the end.`;
            showSuccessNotice(
              `Saved a recovery copy of ${path} in ${folder}.${listed}${kept}`,
              undefined,
              undefined,
              {
                label: "Open",
                run: () => {
                  openFile(copy);
                },
              },
              { to: "file", path: copy },
            );
          },
          (error: unknown) => {
            reportShellError(`dohc could not save a recovery copy of ${path}.`, error, () => {
              void saveLiveRecoveryCopyRef.current(id, path, incident);
            });
          },
        )
        .finally(() => recoverySaves.current.delete(key));
      recoverySaves.current.set(key, saving);
      return saving;
    };
  }, [openFile, showSuccessNotice, showWarningNotice, reportShellError]);
  // A note the server paused for good. Its copy is written next to it, and
  // Resume starts it again from its last save.
  const shownLivePauses = useRef({ workspaceId, shown: new Set<string>() });
  useEffect(() => {
    if (captureDecidedFor !== workspaceId || syncStatus === null) return;
    if (shownLivePauses.current.workspaceId !== workspaceId)
      shownLivePauses.current = { workspaceId, shown: new Set() };
    const shown = shownLivePauses.current.shown;
    const rows = syncStatus.ownerLivePauses ?? [];
    const identityOf = (pauseId: string) => `owner-live-pause:${workspaceId}:${pauseId}`;
    const listed = new Set(rows.map((row) => identityOf(row.pauseId)));
    for (const identity of [...shown]) {
      if (listed.has(identity)) continue;
      shown.delete(identity);
      clearIdentity(identity);
    }
    for (const row of rows) {
      const identity = identityOf(row.pauseId);
      if (shown.has(identity)) continue;
      shown.add(identity);
      const { copyPath } = row;
      reportShellFailure({
        identity,
        title: `Live editing paused for ${row.path}`,
        tone: "warning",
        message: livePauseMessage(row),
        action: {
          // A note whose file is gone from its path has nothing there to resume: Done ends the pause.
          label: row.cause === "ended" ? "Done" : "Resume",
          run: () => {
            void resumeLiveDocument(workspaceId, row.path).then(
              () => {
                if (row.cause !== "ended") showSuccessNotice("Live editing resumed.");
              },
              (error: unknown) => {
                reportShellError(`dohc could not resume live editing of ${row.path}.`, error);
              },
            );
          },
          additional: copyPath
            ? [
                {
                  label: "Open copy",
                  run: () => {
                    openFile(copyPath);
                  },
                },
              ]
            : [],
        },
        ...(copyPath ? { target: { to: "file" as const, path: copyPath } } : {}),
      });
    }
  }, [
    captureDecidedFor,
    syncStatus,
    workspaceId,
    clearIdentity,
    reportShellFailure,
    reportShellError,
    resumeLiveDocument,
    showSuccessNotice,
    openFile,
  ]);
  // A held file can't go live again, so Live documents offers a copy beside
  // it. Opening the copy starts its live editing.
  const liveCopies = useRef(new Map<string, Promise<void>>());
  const makeLiveCopy = useCallback(
    (id: string, path: string): Promise<void> => {
      // A row and its notice's Try again share one copy, so a second press makes no second file.
      const key = `${id}\n${path}`;
      const running = liveCopies.current.get(key);
      if (running) return running;
      const retry = () => void makeLiveCopy(id, path);
      const copying = bridge()
        .duplicateWorkspaceFile({ workspaceId: id, relativePath: path })
        .then(
          (copy) => {
            // History has the copy but its file isn't written yet; Duplicate again finishes it.
            if (!copy.materialized) {
              reportShellError(
                `dohc could not finish the copy of ${path}.`,
                new Error(`The copy ${copy.path} is in History but not yet in this folder.`),
                retry,
              );
              return;
            }
            // Live documents may sit over Settings; both close so the copy shows.
            setDialog("liveDocuments", null);
            cancelPendingShare();
            closeSettings();
            openFile(copy.path);
          },
          (error: unknown) => {
            reportShellError(`dohc could not make a copy of ${path}.`, error, retry);
          },
        )
        .finally(() => liveCopies.current.delete(key));
      liveCopies.current.set(key, copying);
      return copying;
    },
    [setDialog, cancelPendingShare, closeSettings, openFile, reportShellError],
  );
  const reportKeptCopyFailure = useCallback(
    (message: string, retry: () => void) => reportShellFailure({ message, retry }),
    [reportShellFailure],
  );
  const refreshKeptCopies = useKeptCopyNotices({
    workspaceId,
    workspaceIsReady: workspaceIsReady && !shareView,
    show: showKeptCopies,
    showSaved: showKeptCopySaved,
    reportShellError,
    reportFailure: reportKeptCopyFailure,
    openFile,
  });
  const openPathWithHeading = useCallback(
    (path: string, target?: string | HeadingTarget) => {
      openFile(
        path,
        typeof target === "string" ? { anchor: target, nonce: ++scrollNonce.current } : target,
      );
    },
    [openFile],
  );
  const failedSaves = useDocumentSaveNotices({
    workspaceId,
    report: reportShellFailure,
    clear: clearIdentity,
    open: openPathWithHeading,
  });
  // A document too large for live editing. The folder holds only the active
  // version's files, so it opens only when the refusal names that version;
  // otherwise the notice names the version to switch to. The path comes from
  // the newest status once the lookup answers, so a rename still lands on it
  // and a refusal that has cleared opens nothing. A newer open, a version
  // change, or another workspace drops the answer.
  const openSharingDeclined = useCallback(
    (versionId: string, objectId: string) => {
      const declinedNow = () =>
        syncStatusLane
          .latest()
          ?.sharingDeclined?.find(
            (entry) => entry.versionId === versionId && entry.objectId === objectId,
          );
      const open = (): void => {
        if (!declinedNow()) return;
        const targetGroupId = wbRef.current.activeEditorGroup;
        const requestSequence = invalidateDeferredFileOpen(targetGroupId);
        const epoch = versionEpochRef.current;
        const isCurrentRequest = () =>
          fileOpenRequests.current.workspaceId === workspaceId &&
          fileOpenRequests.current.sequenceByGroup.get(targetGroupId) === requestSequence &&
          versionEpochRef.current === epoch;
        void bridge()
          .listWorkspaceVersions({ workspaceId })
          .then(({ versions, activeVersionId }) => {
            if (!isCurrentRequest()) return;
            const declined = declinedNow();
            if (!declined) return;
            if (declined.versionId === activeVersionId) {
              openFile(declined.path);
              return;
            }
            const version = versions.find(({ id }) => id === declined.versionId);
            reportShellFailure({
              message: version
                ? `The file "${declined.path}" is in the version "${version.name}". Switch to that version to open it.`
                : `The file "${declined.path}" is not in the open version.`,
              details: [
                ["File", declined.path],
                ["Version id", declined.versionId],
                ["Active version id", activeVersionId],
              ],
            });
          })
          .catch((error: unknown) => {
            if (!isCurrentRequest()) return;
            reportShellFailure({
              message: "dohc could not open this file.",
              cause: error,
              retry: open,
            });
          });
      };
      open();
    },
    [invalidateDeferredFileOpen, openFile, reportShellFailure, syncStatusLane, workspaceId],
  );
  // Opens an app of this workspace in its tab, as Apps does.
  const openAppTab = useCallback(
    (siteRoot: string) => openPathWithHeading(siteTabPath(siteRoot)),
    [openPathWithHeading],
  );
  const approveSeeded = useCallback(async () => {
    if (workspaceAdmission.superseded) return;
    const approved = await bridge()
      .approveWorkshopIsland({ workspaceId })
      .catch(() => false);
    if (workspaceAdmission.superseded) return;
    retryCollectionsList(); // An approval refused partway may still have made the Collection.
    setSeededApp((seeded) => seeded && { ...seeded, approving: false, review: !approved });
  }, [retryCollectionsList, workspaceAdmission, workspaceId]);
  useEffect(() => {
    if (!workbenchRestored || !seededApp?.open) return;
    openAppTab(seededApp.root);
    // Runs once per Play or Add: `open` is false before this effect can run again.
    setSeededApp({ ...seededApp, open: false });
    if (seededApp.approving) void approveSeeded();
  }, [approveSeeded, openAppTab, seededApp, workbenchRestored]);
  // An app's notices: one row per tab and kind, which a later success takes back.
  const appNotices = useMemo<AppViewNotices>(
    () => ({
      report: reportShellFailure,
      clear: clearIdentity,
      appNotice: ({ appRoot, message, detail }) =>
        reportAppNotice({
          identity: `app-notice:${appRoot}`,
          title: `${knownTabLabelsRef.current.get(siteTabPath(appRoot)) ?? (appRoot.split("/").pop() || appRoot)} reported a problem`,
          message,
          ...(detail ? { detail } : {}),
          retry: () => openAppTab(appRoot),
        }),
    }),
    [clearIdentity, reportShellFailure, reportAppNotice, openAppTab],
  );
  const openVirtualTab = useCallback(
    (
      path: string,
      recent = false,
      open: typeof openTab = openTab,
      groupId?: string,
      after?: (next: WorkbenchState) => WorkbenchState,
    ): boolean => {
      const targetGroupId = groupId ?? wbRef.current.activeEditorGroup;
      invalidateDeferredFileOpen(targetGroupId);
      const current = wbRef.current;
      const next = open(current, path, targetGroupId);
      const targetAlreadyOwnsPath = current.editorGroups
        .find((group) => group.id === targetGroupId)
        ?.tabs.some((tab) => tab.path === path);
      if (next === current && !targetAlreadyOwnsPath && allTabs(current).length >= MAX_OPEN_TABS) {
        showTabLimitError(allTabs(current).length, "open another tab");
        return false;
      }
      if (parseTab(path).kind === "chat") {
        setSidePaneChatState((currentSidePane) =>
          currentSidePane?.path === path ? null : currentSidePane,
        );
      }
      clearTabLimitError();
      preloadViewForTab(path);
      const recorded = recent ? recordRecentFile(next, path) : next;
      mutateWb(() => (after ? after(recorded) : recorded));
      return true;
    },
    [clearTabLimitError, invalidateDeferredFileOpen, mutateWb, showTabLimitError],
  );
  const openVersionCompareTab = useCallback(
    (versionId: string) => {
      openVirtualTab(versionCompareTabPath(versionId));
    },
    [openVirtualTab],
  );
  // A collection folder opens as its views: one tab per collection,
  // keyed by the folder path, through the same virtual-tab path as every
  // other dohc surface — MAX_OPEN_TABS refusal included.
  const openCollectionTab = useCallback(
    (path: string): boolean => openVirtualTab(collectionTabPath(path), true),
    [openVirtualTab],
  );
  const makeAppReviewHost = useCallback(
    (surface: "tab" | "panel"): AppReviewHost => {
      const sameSlot = (
        candidate: AppReviewSession | null,
        request: AppReviewOpenRequest,
      ): candidate is AppReviewSession =>
        Boolean(
          candidate &&
          candidate.workspaceId === request.workspaceId &&
          candidate.versionId === request.versionId &&
          candidate.appRoot === request.appRoot &&
          candidate.surface === surface,
        );
      return {
        openReview: (request) => {
          void LazyOwnerAppReviewDialog.preload();
          const promote = request.forMembers ?? false;
          const currentOpen = openAppReviewRef.current;
          if (sameSlot(currentOpen, request) && (!promote || currentOpen.forMembers)) {
            const updated: AppReviewSession = {
              ...currentOpen,
              title: request.title,
              localApproval: request.localApproval,
            };
            openAppReviewRef.current = updated;
            setOpenAppReview(updated);
            return;
          }
          const currentPaused = pausedAppReviewRef.current;
          if (sameSlot(currentPaused, request)) {
            pausedAppReviewRef.current = null;
            setPausedAppReview(null);
            if (!promote || currentPaused.forMembers) {
              const resumed: AppReviewSession = {
                workspaceId: currentPaused.workspaceId,
                appRoot: currentPaused.appRoot,
                versionId: currentPaused.versionId,
                title: request.title,
                localApproval: request.localApproval,
                instance: currentPaused.instance,
                formSource: request.formSource ?? currentPaused.formSource,
                surface: currentPaused.surface,
                forMembers: currentPaused.forMembers,
              };
              openAppReviewRef.current = resumed;
              setOpenAppReview(resumed);
              return;
            }
          }
          appReviewInstanceRef.current += 1;
          const created: AppReviewSession = {
            ...request,
            instance: appReviewInstanceRef.current,
            surface,
            forMembers: promote,
          };
          openAppReviewRef.current = created;
          setOpenAppReview(created);
        },
        closeReview: (appRoot, versionId) => {
          const currentOpen = openAppReviewRef.current;
          if (
            currentOpen &&
            currentOpen.appRoot === appRoot &&
            currentOpen.versionId === versionId &&
            currentOpen.surface === surface
          ) {
            openAppReviewRef.current = null;
            setOpenAppReview(null);
          }
        },
        isReviewOpen: (appRoot, versionId) =>
          Boolean(
            openAppReview &&
            openAppReview.workspaceId === workspaceId &&
            openAppReview.appRoot === appRoot &&
            openAppReview.versionId === versionId &&
            openAppReview.surface === surface,
          ),
        localApprovals: (appRoot, versionId) =>
          localAppApprovals[`${surface}\0${versionId}\0${appRoot}`] ?? 0,
      };
    },
    [localAppApprovals, openAppReview, workspaceId],
  );
  const appReviewCollectionHost = useMemo(() => makeAppReviewHost("tab"), [makeAppReviewHost]);
  const pauseAppReviewForCollection = useCallback(
    (review: AppReviewSession, target: AppReviewCollectionTarget) => {
      if (
        !openVirtualTab(transactionalCollectionTabPath(target.datasetPath, target.tableId), true)
      ) {
        return;
      }
      const groupId = wbRef.current.activeEditorGroup;
      appReviewReturnFocusSeqRef.current += 1;
      const focusSeq = appReviewReturnFocusSeqRef.current;
      if (openAppReviewRef.current?.instance === review.instance) {
        openAppReviewRef.current = null;
        setOpenAppReview(null);
      }
      const paused: PausedAppReview = {
        ...review,
        datasetPath: target.datasetPath,
        groupId,
        focusSeq,
      };
      pausedAppReviewRef.current = paused;
      setPausedAppReview(paused);
    },
    [openVirtualTab],
  );
  const closeAppReviewSession = useCallback((instance: number) => {
    if (openAppReviewRef.current?.instance === instance) {
      openAppReviewRef.current = null;
      setOpenAppReview(null);
    }
    if (pausedAppReviewRef.current?.instance === instance) {
      pausedAppReviewRef.current = null;
      setPausedAppReview(null);
    }
  }, []);
  // Open automation, from a notice: the automation's Collection opens with
  // the ⚡ panel on its runs, at the run it names, or on its switch when it
  // was switched off. The page takes the ask once and clears it; the
  // counter keeps rising after a clear, so each ask is new to the panel.
  // A dataset's automation opens in the Data Collection tab that lists it.
  const [automationFocus, setAutomationFocus] = useState<
    | (AutomationFocus & {
        collectionPath: string;
        dataset?: { datasetPath: string; tableId: string } | null;
      })
    | null
  >(null);
  const automationFocusSeq = useRef(0);
  // Each Open rises: only the latest one, still wanted in this workspace,
  // moves the window once main answers.
  const automationOpens = useRef(0);
  // Main finds the Collection by its id, so a Collection that moved still
  // opens. Resolves to a sentence for the notice's row when it cannot open.
  const openAutomation = useCallback(
    // `name` is how the asker already names the automation, for the panel's title before its file is read.
    async (
      automationId: string,
      run: string | null,
      name: string | null = null,
      controls = false,
      signal?: AbortSignal,
    ): Promise<string | null> => {
      const owner = workspaceId;
      const request = ++automationOpens.current;
      const found = await bridge().findAutomationCollection({ workspaceId: owner, automationId });
      if (automationOpens.current !== request || signal?.aborted) return null;
      if (found.status !== "found") return AUTOMATION_NOT_HERE_NOTE;
      if (found.dataset === null) openCollectionTab(found.collectionPath);
      else
        openVirtualTab(
          transactionalCollectionTabPath(found.dataset.datasetPath, found.dataset.tableId),
          true,
        );
      automationFocusSeq.current += 1;
      setAutomationFocus({
        collectionPath: found.collectionPath,
        dataset: found.dataset,
        automationId,
        run,
        controls,
        name,
        seq: automationFocusSeq.current,
      });
      return null;
    },
    [openCollectionTab, openVirtualTab, workspaceId],
  );
  // Through a share, main finds the automation in the automations.yaml there.
  // Where this window does not show that Collection, the file opens instead.
  const collectionFoldersRef = useRef(collectionFolders);
  collectionFoldersRef.current = collectionFolders;
  const openAutomationControls = useCallback(
    async (
      automationId: string,
      { sharedFile, signal }: { sharedFile?: string | undefined; signal?: AbortSignal } = {},
    ): Promise<string | null> => {
      if (sharedFile === undefined) return openAutomation(automationId, null, null, true, signal);
      const owner = workspaceId;
      const request = ++automationOpens.current;
      // A lookup that fails still leaves the file, which holds the switch.
      const found = await bridge()
        .resolveAutomationControls({ workspaceId: owner, path: sharedFile, automationId })
        .catch((): ResolveAutomationControlsResult => ({ status: "missing" }));
      if (automationOpens.current !== request || signal?.aborted) return null;
      const shown =
        found.status === "found" &&
        (shareView ? shareViewWritable : collectionFoldersRef.current.has(found.collectionPath));
      if (!shown) {
        openFile(sharedFile);
        return null;
      }
      openCollectionTab(found.collectionPath);
      automationFocusSeq.current += 1;
      setAutomationFocus({
        collectionPath: found.collectionPath,
        automationId: found.automation,
        run: null,
        controls: true,
        name: null,
        seq: automationFocusSeq.current,
      });
      return null;
    },
    [!!shareView, openAutomation, openCollectionTab, openFile, shareViewWritable, workspaceId],
  );
  // Full Chats opens in tab://chats.
  const openChatsNavigator = useCallback(() => {
    openVirtualTab(CHATS_TAB_PATH, false, openTabOnce);
  }, [openVirtualTab]);
  // A notice's Open shows Chats at the invitation it names.
  const [revealedInvitation, setRevealedInvitation] = useState<ChatsInvitation | null>(null);
  const openChatsInvitation = useCallback(
    (invitation: ChatsInvitation) => {
      setRevealedInvitation(invitation);
      openChatsNavigator();
    },
    [openChatsNavigator],
  );
  const clearRevealedInvitation = useCallback(() => setRevealedInvitation(null), []);
  // Read once: the shell remounts for each workspace. It opens once the saved
  // layout applies, so the layout cannot replace it.
  const openOnReady = useRef(props.openOnReady);
  const [pendingOpen, setPendingOpen] = useState<NoticeTarget | null>(null);
  useEffect(() => {
    const open = openOnReady.current;
    if (!workbenchRestored || open === undefined) return;
    openOnReady.current = undefined;
    setPendingOpen(open);
  }, [workbenchRestored]);
  // Files and work links the OS opened with dohc. Main sends each once this
  // window has opened this workspace. Files open in order when the workspace
  // is ready; a link's message opens once the saved layout applies.
  const [openedFromOs, setOpenedFromOs] = useState<readonly string[]>([]);
  const [openedFromLink, setOpenedFromLink] = useState<NoticeTarget | null>(null);
  useEffect(
    () =>
      bridge().onWorkspaceActivated((next, file, message, seeded) => {
        if (next.workspaceId !== workspaceId) return;
        if (seeded !== undefined)
          setSeededApp({ root: seeded, open: true, review: false, approving: true });
        if (file !== undefined) setOpenedFromOs((files) => [...files, file]);
        if (message !== undefined) setOpenedFromLink(workLinkTarget(message));
      }),
    [workspaceId],
  );
  useEffect(() => {
    if (!workbenchRestored || openedFromLink === null) return;
    setOpenedFromLink(null);
    setPendingOpen(openedFromLink);
  }, [openedFromLink, workbenchRestored]);
  // A link to a Group or a message request opens Chats at it, here or, from a
  // shared view, in the workspace of this person's own they opened last.
  // Here it waits for the saved layout, as a work link does, so the layout
  // cannot replace Chats.
  const ownWorkspaceForChats = shareView
    ? lastOpenedOwnWorkspace(props.workspaces)
    : props.workspace;
  // The handoff ends only when Chats shows the invitation, so a window that
  // closes before then, or a workspace that fails to open, leaves it for the
  // next. From a shared view it stays while the other workspace opens and
  // shows it. `opened` is this handoff's own end, so a late report cannot end
  // a newer link's.
  const handoffInChats = useRef<{ shareId: string; opened: (() => void) | undefined } | null>(null);
  // Each open or Try again is an attempt: what Chats has reported for the
  // handoff's invitation since, and whether the wait ran out.
  const [handoffChats, setHandoffChats] = useState<{
    shareId: string;
    attempt: number;
    rowMounted: boolean;
    lists: InvitationLists | null;
    late: boolean;
  } | null>(null);
  const handoffAttempts = useRef(0);
  const startHandoffAttempt = (shareId: string) =>
    setHandoffChats({
      shareId,
      attempt: ++handoffAttempts.current,
      rowMounted: false,
      lists: null,
      late: false,
    });
  const openHandoffInChats = (invitation: ChatsInvitation) => {
    if (ownWorkspaceForChats === null) return;
    if (ownWorkspaceForChats.workspaceId !== workspaceId) {
      props.onSwitchWorkspace(ownWorkspaceForChats);
      return;
    }
    handoffInChats.current = { shareId: invitation.shareId, opened: props.onShareHandoffOpened };
    startHandoffAttempt(invitation.shareId);
    setOpenedFromLink({ to: "chats-invitation", ...invitation });
  };
  // Chats reports the newest reveal's lists, and a notice's Open can point
  // that at another invitation, so only this handoff's invitation counts.
  // Chats withdraws them once it stops keeping them current (a newer reveal,
  // or leaving Chats). A row for it counts whichever reveal is newest.
  const handleInvitationProgress = useCallback((shareId: string, lists: InvitationLists | null) => {
    if (handoffInChats.current?.shareId !== shareId) return;
    setHandoffChats((current) => (current?.shareId === shareId ? { ...current, lists } : current));
  }, []);
  const handleShareRowMounted = useCallback((shareId: string) => {
    if (handoffInChats.current?.shareId !== shareId) return;
    setHandoffChats((current) =>
      current?.shareId === shareId && !current.rowMounted
        ? { ...current, rowMounted: true }
        : current,
    );
  }, []);
  const handoffAttempt = handoffChats?.attempt;
  useEffect(() => {
    if (handoffAttempt === undefined) return;
    const timer = setTimeout(() => {
      setHandoffChats((current) =>
        current?.attempt === handoffAttempt ? { ...current, late: true } : current,
      );
    }, INVITATION_WAIT_MS);
    return () => clearTimeout(timer);
  }, [handoffAttempt]);
  // With chats off, the panel shows why instead of the list, so nothing in
  // Chats can answer and the card says the same at once.
  const handoffOutcome =
    handoffChats === null
      ? null
      : invitationOutcome({
          progress: {
            rowMounted: handoffChats.rowMounted,
            shares: handoffChats.lists?.shares ?? "waiting",
          },
          chatsOn: !(captureDecided && !captureAvailable),
          waitedTooLong: handoffChats.late,
        });
  useEffect(() => {
    if (handoffOutcome !== "shown") return;
    const handoff = handoffInChats.current;
    handoffInChats.current = null;
    setHandoffChats(null);
    handoff?.opened?.();
  }, [handoffOutcome]);
  // Back, Escape and Cancel: the person ends it. With no attempt left, Chats'
  // later reports change nothing.
  const leaveHandoff = () => {
    setHandoffChats(null);
    props.onDismissShareHandoff?.();
  };
  // Try again reads Chats' lists once more, as a new reveal.
  const retryHandoffInChats = () => {
    const handoff = handoffInChats.current;
    if (handoff === null) return;
    startHandoffAttempt(handoff.shareId);
    openChatsInvitation({ shareId: handoff.shareId, inputs: inputCount() });
  };
  const handoffChatsCard: HandoffChatsOutcome | undefined =
    handoffChats === null ||
    handoffOutcome === null ||
    handoffOutcome === "pending" ||
    handoffOutcome === "shown"
      ? undefined
      : handoffOutcome === "off"
        ? { shareId: handoffChats.shareId, outcome: "off", copy: chatsOffCopy(syncStatus) }
        : { shareId: handoffChats.shareId, outcome: handoffOutcome };
  const makeMessageLink = useMessageLinkMaker(props.workspace);
  // A work link in a chat message opens what it names here, as a notice's
  // Open does.
  const openWorkReference = useCallback(
    (target: WorkReferenceOpen) => {
      if (target.to === "app") return openAppTab(target.path);
      if (target.to === "data")
        return openVirtualTab(
          transactionalCollectionTabPath(target.datasetPath, target.tableId),
          true,
        );
      setPendingOpen(
        target.to === "chat"
          ? {
              to: "chat",
              thread: target.thread,
              ...(target.channel ? { channel: target.channel } : {}),
              ...(target.message ? { message: target.message } : {}),
            }
          : target,
      );
    },
    [openAppTab, openVirtualTab],
  );
  const workReferenceLinks = useWorkReferenceLinks(
    workspaceId,
    {
      open: openWorkReference,
      failed: (error, retry) => reportShellError(WORK_LINK_LOOKUP_FAILED_NOTE, error, retry),
      isCollectionFolder: (folder) => collectionFoldersRef.current.has(folder),
    },
    versionEpoch,
  );
  // A work link clicked in a chat or a document opens its message here, or
  // in the workspace on this computer that holds it. A link none holds, or
  // one main could not look up, goes to the browser. Only the newest link
  // opens, and an answer after this shell has gone opens nothing.
  const workLinkPlaces = useRef({
    workspaces: props.workspaces,
    onSwitchWorkspace: props.onSwitchWorkspace,
  });
  workLinkPlaces.current = {
    workspaces: props.workspaces,
    onSwitchWorkspace: props.onSwitchWorkspace,
  };
  const workLinkLookups = useRequestSequence([workspaceId]);
  useEffect(() => {
    const owner = workspaceId;
    return installWorkLinkOpener(async (url) => {
      const lookup = workLinkLookups.next();
      // Undefined when main could not look the link up.
      const place = await bridge()
        .resolveWorkLink({ workspaceId: owner, url })
        .catch(() => undefined);
      if (!workLinkLookups.isCurrent(lookup)) return true;
      if (!place) return false;
      const target = workLinkTarget(place);
      if (place.workspaceId === owner) {
        setPendingOpen(target);
        return true;
      }
      const { workspaces, onSwitchWorkspace } = workLinkPlaces.current;
      const next = workspaces.find((candidate) => candidate.workspaceId === place.workspaceId);
      if (!next) return false;
      onSwitchWorkspace(next, target);
      return true;
    });
  }, [workLinkLookups, workspaceId]);
  useEffect(() => {
    if (!workspaceIsReady || openedFromOs.length === 0) return;
    setOpenedFromOs([]);
    for (const path of openedFromOs) openFile(path);
  }, [openFile, openedFromOs, workspaceIsReady]);
  const clearAutomationFocus = useCallback(() => setAutomationFocus(null), []);
  const collectionRecordFocusSeq = useRef(0);
  useEffect(() => {
    setCollectionRecordFocus(null);
    setCollectionBackTrails({});
  }, [workspaceId, versionEpoch]);
  const setCollectionBackTrail = useCallback(
    (
      groupId: string,
      collectionPath: string,
      recordId: string | null,
      trail: readonly CollectionRecordReturn[],
    ) => {
      const key = `${groupId}\0${collectionPath}`;
      setCollectionBackTrails((current) => {
        if (trail.length === 0 || recordId === null) {
          if (!(key in current)) return current;
          const { [key]: _removed, ...rest } = current;
          return rest;
        }
        return { ...current, [key]: { recordId, trail } };
      });
    },
    [],
  );
  const openRelatedRecord = useCallback(
    (groupId: string, request: OpenRelatedRecordRequest): boolean => {
      if (!collectionFoldersRef.current.has(request.collectionPath)) {
        reportShellError(
          "That Collection is not available in this workspace.",
          new Error("Collection unavailable"),
          null,
        );
        return false;
      }
      const path = collectionTabPath(request.collectionPath);
      if (
        !openVirtualTab(path, true, openTab, groupId, (next) =>
          setCollectionOpenRecord(next, path, request.recordId),
        )
      ) {
        return false;
      }
      setCollectionBackTrail(
        groupId,
        request.collectionPath,
        request.recordId,
        request.returnTrail ?? [],
      );
      collectionRecordFocusSeq.current += 1;
      setCollectionRecordFocus({
        groupId,
        collectionPath: request.collectionPath,
        recordId: request.recordId,
        seq: collectionRecordFocusSeq.current,
        ...(request.returnTrail && request.returnTrail.length > 0
          ? { returnTrail: request.returnTrail }
          : {}),
      });
      return true;
    },
    [openVirtualTab, reportShellError, setCollectionBackTrail],
  );
  const clearCollectionRecordFocus = useCallback((seq: number) => {
    setCollectionRecordFocus((current) => (current?.seq === seq ? null : current));
  }, []);
  const recordHistory = useRecordHistory(workspaceId, {
    reportShellError,
    clearKind,
    openAutomationRun: openAutomation,
  });
  // A Collection page's errors and notices. One that answers after this
  // window left the workspace lands in an unmounted shell and shows nowhere.
  const collectionReports = useMemo(
    () => ({
      onError: (
        fallback: string,
        error: unknown,
        retry?: (() => void) | null,
        identity?: string,
        quiet?: boolean,
        onDismiss?: () => void,
      ) => {
        reportShellError(fallback, error, retry ?? null, undefined, identity, quiet, onDismiss);
      },
      onSettled: (identity: string) => {
        clearIdentity(identity);
      },
      onNotice: (message: string, undo?: () => void) => {
        showSuccessNotice(message, undo);
      },
    }),
    [reportShellError, clearIdentity, showSuccessNotice],
  );
  // A Collection's changes report here once their page has closed. A layout
  // effect, so that on a switch the shell closes before its pages do, and
  // nothing is sent as they close.
  const collectionReportsRef = useRef(collectionReports);
  collectionReportsRef.current = collectionReports;
  useLayoutEffect(
    () =>
      openCollectionChangeShell(workspaceId, {
        onError: (...report) => collectionReportsRef.current.onError(...report),
        onSettled: (identity) => collectionReportsRef.current.onSettled(identity),
        onNotice: (message) => collectionReportsRef.current.onNotice(message),
      }),
    [workspaceId],
  );
  // The changes send only once main has admitted this workspace's session.
  // Until then main holds the session of the workspace the window showed
  // before, and refuses them. Each table whose changes need the person files
  // its row then, and the admission ends as the shell does.
  useLayoutEffect(
    () => (workspaceIsReady ? admitCollectionChanges(workspaceId) : undefined),
    [workspaceId, workspaceIsReady],
  );
  const documentReports = useMemo(
    () => ({
      onError: (message: string, error: unknown, retry: (() => void) | null, identity?: string) => {
        reportButtonError(message, error, retry, identity);
      },
      onNotice: (message: string, undo?: () => void) => showSuccessNotice(message, undo),
    }),
    [reportButtonError, showSuccessNotice],
  );
  // The Explorer's notices and failures, held to the shell rather than to the
  // Explorer, which the side panel unmounts while the workspace stays open.
  const explorerReports = useMemo(
    () => ({
      onError: (
        message: string,
        cause?: unknown,
        retry?: () => void,
        change?: PendingTreeChange | PendingTreeChange[],
        livePage?: LivePageRefused,
      ) => {
        reportExplorerError(message, cause, retry, change, livePage);
      },
      // Returns the notice's dismiss, so ⌘Z in Files can take the notice's Undo away.
      onNotice: (message: string, undo?: () => void) => showSuccessNotice(message, undo),
    }),
    [reportExplorerError, showSuccessNotice],
  );
  const chatsNavigatorNotice = useCallback(
    (message: string, undo?: () => void) => {
      showSuccessNotice(message, undo);
    },
    [showSuccessNotice],
  );
  const openDataCollection = useCallback(
    (datasetPath: string, tableId: string) => {
      openVirtualTab(transactionalCollectionTabPath(datasetPath, tableId), true, openTabOnce);
    },
    [openVirtualTab],
  );
  // A History timeline row, or an app, opens a Collection on its History.
  // The ask names the tab instance just opened, in the row's focused group or
  // beside the app: the same Collection in another group is another instance,
  // and a closed instance never returns. It names the Collection, so History
  // never opens on another one that took its path, and says whether History
  // takes focus. Its page takes the ask once and clears it.
  const [collectionHistoryTab, setCollectionHistoryTab] = useState<{
    tab: WorkbenchTab;
    datasetId: string;
    focus: boolean;
  } | null>(null);
  const askCollectionHistory = useCallback(
    (groupId: string, path: string, datasetId: string, focus: boolean) => {
      const group = wbRef.current.editorGroups.find((candidate) => candidate.id === groupId);
      const tab = group?.tabs.find((candidate) => candidate.path === path);
      setCollectionHistoryTab(tab ? { tab, datasetId, focus } : null);
    },
    [],
  );
  const openCollectionHistory = useCallback(
    (datasetPath: string, tableId: string, datasetId: string) => {
      const path = transactionalCollectionTabPath(datasetPath, tableId);
      openVirtualTab(path);
      askCollectionHistory(wbRef.current.activeEditorGroup, path, datasetId, true);
    },
    [askCollectionHistory, openVirtualTab],
  );
  const clearCollectionHistory = useCallback(() => setCollectionHistoryTab(null), []);
  const [formTab, setFormTab] = useState<{ tab: WorkbenchTab; datasetId: string } | null>(null);
  const startForm = (datasetPath: string, tableId: string, datasetId: string) => {
    setDialog("newApp", null);
    const path = transactionalCollectionTabPath(datasetPath, tableId);
    if (!openVirtualTab(path, true)) return;
    const current = wbRef.current;
    const group = current.editorGroups.find((entry) => entry.id === current.activeEditorGroup);
    const tab = group?.tabs.find((entry) => entry.path === path);
    if (tab) setFormTab({ tab, datasetId });
  };
  const onMoreDataCollections = useCallback(() => {
    void loadMoreDatasets().catch((error) => reportCollectionsRead(error));
  }, [loadMoreDatasets, reportCollectionsRead]);
  const onRestoreCollection = useCallback(() => {
    setDialog("collectionRecovery", true);
  }, [setDialog]);
  const onShowConnections = useCallback(() => {
    setDialog("collectionConnections", true);
  }, [setDialog]);
  const openGraphTab = useCallback(() => {
    openVirtualTab(GRAPH_TAB_PATH, false, openTabOnce);
  }, [openVirtualTab]);
  const openHistoryView = useCallback(() => {
    setHistoryScope(null);
    mutateWb((state) => showView(state, "history"));
  }, [mutateWb]);
  const openFolderHistory = useCallback(
    (pathPrefix: string | null, label?: string) => {
      const normalized = pathPrefix && pathPrefix !== "." ? pathPrefix.replace(/\/+$/u, "") : null;
      setHistoryScope(
        normalized
          ? {
              workspaceId,
              pathPrefix: normalized,
              ...(label ? { label } : {}),
            }
          : null,
      );
      mutateWb((state) => showView(state, "history"));
    },
    [mutateWb, workspaceId],
  );
  const clearHistoryScope = useCallback(() => setHistoryScope(null), []);
  const onExplorerOpenFolderHistory = useCallback(
    (folderPath: string) => openFolderHistory(folderPath, appTitles.get(folderPath)),
    [openFolderHistory, appTitles],
  );
  const openHomeTab = useCallback(
    (groupId?: string) => {
      openVirtualTab(HOME_TAB_PATH, false, openTab, groupId);
    },
    [openVirtualTab],
  );
  const openSharingView = useCallback(() => {
    if (!showWorkspaceRailViews) return;
    mutateWb((state) => showView(state, "sharing"));
  }, [mutateWb, showWorkspaceRailViews]);
  const openAboutSection = useCallback(
    (id: "access" | "chats", path: string, groupId?: string) => {
      mutateWb((state) => {
        const owner =
          (groupId ? state.editorGroups.find((g) => g.id === groupId) : undefined) ??
          state.editorGroups.find((g) => g.activeTab === path) ??
          state.editorGroups.find((g) => g.tabs.some((t) => t.path === path));
        let next = state.aboutVisible ? state : { ...state, aboutVisible: true };
        if (owner) {
          next = activateTab(next, owner.id, path);
        }
        return next;
      });
      setAboutFocusSection({ id, nonce: ++aboutFocusNonce.current, path, workspaceId });
    },
    [mutateWb, workspaceId],
  );
  const clearAboutFocusSection = useCallback(() => setAboutFocusSection(null), []);
  const closeAboutRail = useCallback(() => {
    mutateWb((state) => (state.aboutVisible ? { ...state, aboutVisible: false } : state));
  }, [mutateWb]);
  const activeSidePaneChat =
    sidePaneChatState !== null &&
    sidePaneChatState.workspaceId === workspaceId &&
    !(shareView && !membershipView)
      ? sidePaneChatState
      : null;
  const sidePaneChatPath = activeSidePaneChat?.path ?? null;
  const closeSidePaneChat = useCallback(() => {
    setSidePaneChatState(null);
  }, []);
  // Opening it again goes to the open tab, in any group.
  const openVersionsTab = useCallback(() => {
    openVirtualTab(VERSIONS_TAB_PATH, false, openTabOnce);
  }, [openVirtualTab]);
  const chatPaths = useMemo(
    () =>
      allTabs(wb)
        .map((tab) => tab.path)
        .filter((path) => parseTab(path).kind === "chat"),
    [wb.editorGroups],
  );
  useEffect(() => {
    if (sidePaneChatState !== null && chatPaths.includes(sidePaneChatState.path)) {
      setSidePaneChatState(null);
    }
  }, [chatPaths, sidePaneChatState]);
  const settingsAgents = useMemo(
    () => (props.userSettings ? listAgents(props.userSettings.settings) : []),
    [props.userSettings],
  );
  // The navigator's unread badges come from one fetch at its mount, and the
  // editor is what performs the reads — without this the panel keeps showing
  // counts the user already cleared until something remounts it.
  const [chatsReadRevision, setChatsReadRevision] = useState(0);
  const [chatsThreadRevision, setChatsThreadRevision] = useState(0);
  // Each Chats reads the Group rules for its marks. A change in one counts here.
  const [chatsGroupAccessRevision, onChatsGroupAccessChanged] = useReducer(
    (revision: number) => revision + 1,
    0,
  );
  const saveDirectName = useCallback(
    (conversationId: string, account: string, name: string) => {
      mutateWb((state) => setDirectTabName(state, conversationId, account, name));
    },
    [mutateWb],
  );
  const [chatUnread, setChatUnread] = useState({ workspaceId, chats: NO_CHAT_UNREAD });
  const chatUnreadTriggerRef = useRef<() => void>(() => undefined);
  const [canvasChatPicker, setCanvasChatPicker] = useState(false);
  const focusAgentDraft = useRef<string | null>(null);
  const [switchBlocks, setSwitchBlocks] = useState(() => new Map<string, string>());
  const blockAgentSwitch = useCallback((path: string, reason: string | null) => {
    setSwitchBlocks((prev) => {
      const next = new Map(prev);
      if (reason) next.set(path, reason);
      else next.delete(path);
      return next;
    });
  }, []);
  const workspaceChatUnread =
    workspaceIsReady && chatUnread.workspaceId === workspaceId ? chatUnread.chats : NO_CHAT_UNREAD;
  const chatEditors = useChatEditorTabs({
    workspaceId,
    onOpen: openVirtualTab,
    onGone: (path) =>
      closeTabsAfterFlush(
        wbRef.current.editorGroups.flatMap((group) =>
          group.tabs.filter((tab) => tab.path === path).map((tab) => ({ groupId: group.id, tab })),
        ),
      ),
    paths: chatPaths,
    sidePanePath: sidePaneChatPath,
    onSidePaneGone: (path) =>
      setSidePaneChatState((current) =>
        current?.workspaceId === workspaceId && current.path === path ? null : current,
      ),
    activePaths: [
      ...wb.editorGroups.flatMap((group) => (group.activeTab ? [group.activeTab] : [])),
      ...(wb.aboutVisible && sidePaneChatPath ? [sidePaneChatPath] : []),
    ],
    enabled: chatsAvailable,
    agents: settingsAgents,
    channelUnread: workspaceChatUnread,
    directNames: wb.directNames,
    onDirectName: saveDirectName,
    accountKey: cloudStatus === null ? undefined : (cloudStatus.sessionKey ?? null),
  });
  const selectedChat = chatEditors.selectedPath;
  const aboutPath =
    focusedTabPath === CHATS_TAB_PATH && selectedChat ? selectedChat : focusedTabPath;
  const focusedTabRef = useRef(aboutPath);
  focusedTabRef.current = aboutPath;
  useEffect(() => {
    setSearchChatTarget((target) => (target === null || target.tab === aboutPath ? target : null));
  }, [aboutPath]);
  const fileEntries = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);
  const dataCollections = useMemo(
    () =>
      datasets.flatMap((dataset) =>
        dataset.tables.map((table) => ({
          datasetId: dataset.datasetId,
          datasetPath: dataset.datasetPath,
          datasetAddressStatus: dataset.datasetAddressStatus,
          datasetPaths: dataset.datasetPaths,
          tableId: table.tableId,
          name: table.name,
          icon: fileEntries.get(tableViewsPath(dataset.datasetId, table.tableId))?.icon,
          archived: dataset.archived,
        })),
      ),
    [datasets, fileEntries],
  );
  // The Collections History can name, with their operations' labels, each
  // opening its History on its first table.
  const historyCollections = useMemo<HistoryCollections>(
    () =>
      new Map(
        datasets.map((dataset) => {
          const path = dataset.datasetPath,
            table = dataset.tables[0];
          return [
            dataset.datasetId,
            {
              name: dataset.name,
              operationLabels: new Map(
                dataset.operations.map((operation) => [operation.name, operation.label]),
              ),
              ...(path !== null && table
                ? {
                    openHistory: () =>
                      openCollectionHistory(path, table.tableId, dataset.datasetId),
                  }
                : {}),
            },
          ];
        }),
      ),
    [datasets, openCollectionHistory],
  );
  // A new page's tab says its title as it is typed (New pages, below).
  const [newPageTitles, setNewPageTitles] = useState<ReadonlyMap<string, string>>(() => new Map());
  const tabLabels = useMemo(
    () =>
      new Map([
        ...knownTabLabels,
        ...[...appTitles].map(([root, title]) => [siteTabPath(root), title] as const),
        ...chatEditors.titles,
        ...newPageTitles,
        ...dataCollections.flatMap((table) =>
          table.datasetPath === null
            ? []
            : [
                [
                  transactionalCollectionTabPath(table.datasetPath, table.tableId),
                  table.name,
                ] as const,
              ],
        ),
      ]),
    [knownTabLabels, appTitles, chatEditors.titles, newPageTitles, dataCollections],
  );
  const tabIcons = useMemo(() => {
    const icons = new Map<string, string>();
    for (const [root, icon] of folderIcons) icons.set(siteTabPath(root), icon);
    for (const folder of collectionFolders) {
      const icon = fileEntries.get(`${folder}/collection.yaml`)?.icon;
      if (icon) icons.set(collectionTabPath(folder), icon);
    }
    for (const table of dataCollections) {
      if (table.datasetPath !== null && table.icon) {
        icons.set(transactionalCollectionTabPath(table.datasetPath, table.tableId), table.icon);
      }
    }
    return icons;
  }, [folderIcons, collectionFolders, fileEntries, dataCollections]);
  const onChatsThreadRead = useCallback(() => {
    setChatsReadRevision((current) => current + 1);
    chatUnreadTriggerRef.current();
  }, []);
  const onChatsThreadStarted = useCallback(() => {
    setChatsThreadRevision((current) => current + 1);
  }, []);
  const openChatsNavInTab = chatEditors.open;
  function addWidget(path: string, besideApp?: string) {
    const id = crypto.randomUUID();
    openVirtualTab(path, false, (state, target) => {
      const shown = state.editorGroups.find((group) => group.activeTab === target);
      if (shown) return focusEditorGroup(state, shown.id);
      if (!besideApp && (!activeTabPath(state) || activeTabPath(state) === HOME_TAB_PATH))
        return openTabOnce(state, target);
      const existing =
        target !== HOME_TAB_PATH &&
        state.editorGroups.find((group) => group.tabs.some((tab) => tab.path === target));
      const last = state.editorGroups.at(-1)!;
      const next = existing
        ? moveTabToNewGroup(state, existing.id, target, id)
        : openTabBeside(state, target, id, last.id);
      if (next === state || next.editorGroups.length !== state.editorGroups.length + 1) return next;
      // Give the new widget an equal share while preserving existing proportions.
      const size = 1 / next.editorGroups.length;
      const source = besideApp
        ? state.editorGroups.findIndex((g) => g.activeTab === besideApp)
        : -1;
      const placed = source >= 0 ? reorderEditorGroup(next, id, source + 1) : next;
      return {
        ...placed,
        sidebarVisible: state.editorGroups.length > 1 && state.sidebarVisible,
        editorGroups: placed.editorGroups.map((group) => ({
          ...group,
          size:
            group.id === id
              ? size
              : state.editorGroups.find((g) => g.id === group.id)!.size * (1 - size),
        })),
      };
    });
  }
  const openChatsNavInSidePane = useCallback(
    (nav: ChatsNav) => {
      const path = chatEditors.prepare(nav);
      if (path === CHATS_TAB_PATH) {
        openChatsNavInTab(nav);
        return;
      }
      setSearchChatTarget(null);
      setAboutFocusSection(null);
      setFileCommentRequestNonce(0);
      setSidePaneChatState((current) => ({
        workspaceId,
        path,
        openNonce: (current?.openNonce ?? 0) + 1,
      }));
      mutateWb((state) => {
        let next = state.aboutVisible ? state : { ...state, aboutVisible: true };
        for (const group of next.editorGroups) {
          if (group.tabs.some((tab) => tab.path === path)) {
            next = closeTab(next, group.id, path);
          }
        }
        return next;
      });
    },
    [chatEditors, mutateWb, openChatsNavInTab, workspaceId],
  );
  const chatsOpenIn =
    props.userSettings?.settings.chats.openIn ?? DEFAULT_USER_SETTINGS.chats.openIn;
  const openChatsNavFromSidebar =
    chatsOpenIn === "side-pane" ? openChatsNavInSidePane : openChatsNavInTab;
  const openSidePaneChatInTab = useCallback(() => {
    if (!activeSidePaneChat) return;
    const entryNav = chatEditors.get(activeSidePaneChat.path).nav;
    if (entryNav) {
      openChatsNavInTab(entryNav);
    } else {
      openVirtualTab(activeSidePaneChat.path);
    }
  }, [activeSidePaneChat, chatEditors, openChatsNavInTab, openVirtualTab]);
  useChatDispatchNotices(
    workspaceId,
    workspaceIsReady,
    reportShellFailure,
    clearKind,
    clearIdentity,
    () => void trustWorkspace(),
    (nav) => {
      openChatsNavInTab(nav);
    },
  );
  const customizeContext = useMemo(() => ({ customize }), [customize]);
  const openChatsTab = useCallback(() => {
    openChatsNavInTab({ level: "feed" });
  }, [openChatsNavInTab]);
  useEffect(
    () =>
      onFileCommentRequest((requestWorkspaceId) => {
        if (requestWorkspaceId !== workspaceId) return;
        setFileCommentRequestNonce(++fileCommentNonce.current);
        mutateWb((state) => (state.aboutVisible ? state : { ...state, aboutVisible: true }));
      }),
    [mutateWb, workspaceId],
  );
  // The one way a file's chat thread lands in About (search hits, file
  // mentions without channel metadata, and the Chats view "Files" grouping
  // all route here): hand the known thread to About's consume-once seam and
  // force the rail visible.
  // The hit belongs to the focused tab, or to the file tab the caller is
  // opening for it.
  const openChatThreadInPanel = useCallback(
    (
      thread: { id: string; title: string; createdAtMs: number; updatedAtMs: number },
      focusMessageId?: string,
      tab: string | null = focusedTabRef.current,
    ) => {
      setSearchChatTarget({
        thread: {
          id: thread.id,
          title: thread.title,
          createdAtMs: thread.createdAtMs,
          updatedAtMs: thread.updatedAtMs,
        },
        ...(focusMessageId ? { focusMessageId } : {}),
        tab,
        read: false,
      });
      mutateWb((state) => ({ ...state, aboutVisible: true }));
    },
    [mutateWb],
  );
  const openChatMention = useCallback(
    (mention: ChatFileMentionRecord) => {
      const target = chatMentionOpenTarget(mention);
      if (target.surface === "file") {
        openChatThreadInPanel(target.thread, target.focusMessageId);
        return;
      }
      if (target.surface === "overview") {
        openChatsTab();
        return;
      }
      openChatsNavInTab(target.nav);
    },
    [openChatThreadInPanel, openChatsNavInTab, openChatsTab],
  );
  const openGraphChatThread = useCallback(
    (node: GraphNode, openIn?: "tab" | "default") => {
      const target = graphChatOpenTarget(node);
      if (target.surface === "file") {
        if (openIn === "tab") {
          setPendingOpen({ to: "chat", thread: target.thread.id });
          return;
        }
        openChatThreadInPanel(target.thread);
        return;
      }
      if (target.surface === "overview") {
        openChatsTab();
        return;
      }
      openChatsNavInTab(target.nav);
    },
    [openChatThreadInPanel, openChatsNavInTab, openChatsTab],
  );
  // Engine history diff: one diff tab per group, pointed at each moment.
  const openMomentDiffTab = useCallback(
    (momentId: string, filePath: string) => {
      const targetGroupId = wbRef.current.activeEditorGroup;
      const requestSequence = invalidateDeferredFileOpen(targetGroupId);
      const isCurrentRequest = () =>
        fileOpenRequests.current.workspaceId === workspaceId &&
        fileOpenRequests.current.sequenceByGroup.get(targetGroupId) === requestSequence;
      void flushActiveDraft()
        .then(() => {
          if (!isCurrentRequest()) return;
          const current = wbRef.current;
          if (!current.editorGroups.some((group) => group.id === targetGroupId)) {
            return;
          }
          rememberMomentDiffPath(momentId, filePath);
          mutateWb((state) => openMomentDiff(state, momentId, targetGroupId));
        })
        .catch((error) => {
          if (!isCurrentRequest()) return;
          reportShellError("dohc could not save the active draft before opening History.", error);
        });
    },
    [
      flushActiveDraft,
      invalidateDeferredFileOpen,
      mutateWb,
      rememberMomentDiffPath,
      reportShellError,
      workspaceId,
    ],
  );
  const refreshAfterHistoryRestore = useCallback(() => {
    advanceCollectionWriteLineage(workspaceId);
    void refreshFiles().catch((error) =>
      reportShellError("dohc could not refresh workspace files.", error),
    );
    void refreshHistory().catch((error) =>
      reportShellError("dohc could not refresh History.", error),
    );
  }, [refreshFiles, refreshHistory, reportShellError, workspaceId]);
  const openConflictReview = useCallback(() => setDialog("conflictReview", true), [setDialog]);
  const versionMerges = useVersionMergeNotices({
    workspaceId,
    captureOn: captureAvailable,
    reportShellFailure,
    clearIdentity,
    openHistory: openHistoryView,
    openConflictReview,
  });
  const { settle: settleVersionMerges } = versionMerges;
  const closeConflictReview = useCallback(() => {
    setDialog("conflictReview", null);
    settleVersionMerges();
  }, [setDialog, settleVersionMerges]);
  // Open History shows the timeline beside the recovery change.
  const openCaptureRecovery = useCallback(
    (momentId: string, path: string) => {
      openHistoryView();
      openMomentDiffTab(momentId, path);
    },
    [openHistoryView, openMomentDiffTab],
  );
  const captureRecoveries = useCaptureRecoveryNotices({
    workspaceId,
    workspaceIsReady: workspaceIsReady && !shareView,
    show: showCaptureRecoveries,
    reportShellError,
    openRecovery: openCaptureRecovery,
  });
  const mergeRemovals = useMergeRemovalNotices({
    workspaceId,
    workspaceIsReady: workspaceIsReady && !shareView,
    show: showMergeRemovals,
    reportShellError,
  });
  const [heldEvent, setHeldEvent] = useState<{
    admission: typeof workspaceAdmission;
    files: CaptureFileHold[];
  } | null>(null);
  const heldFiles =
    heldEvent?.admission === workspaceAdmission ? heldEvent.files : syncStatus?.heldFiles;
  const retryHeldCapture = useCaptureHoldNotices({
    workspaceId,
    heldFiles,
    show: showCaptureHolds,
    reportShellError,
    reportShellFailure,
  });
  usePhoneAppNotices({
    workspaceId,
    apps: syncStatus ? syncStatus.appsNotSent : null,
    report: reportShellFailure,
    clear: clearIdentity,
  });
  useEffect(() => {
    return bridge().onCaptureHolds((event) => {
      if (event.workspaceId !== workspaceId || workspaceAdmission.superseded) return;
      setHeldEvent((current) =>
        workspaceAdmission.superseded
          ? current
          : { admission: workspaceAdmission, files: event.heldFiles },
      );
    });
  }, [workspaceId, workspaceAdmission]);
  // Restore resolves this change's notice, including a Copy fallback that
  // the engine no longer lists.
  const onHistoryRestored = useCallback(
    (momentId?: string) => {
      if (momentId) captureRecoveries.restored(momentId);
      refreshAfterHistoryRestore();
      void captureRecoveries.refresh();
    },
    [captureRecoveries, refreshAfterHistoryRestore],
  );
  // One row per file in Notices: a newer failure for the file replaces it. A
  // shared live file's refusal goes to its kept typing's row instead, which
  // then says to replace the file's text with the kept version. Any other
  // shared live file's refusal says where its text is, with no Try again,
  // since asking again gets the same answer. That refusal, and one by
  // History's rules, takes the sentence as its title and what to do as its
  // body, so the clamp never hides what to do.
  const reportRestoreError = useCallback(
    (fallback: string, error: unknown, retry: () => void, identity: string, path: string) => {
      if (captureRecoveries.restoreRefused(path, error)) return;
      // This computer owns the page live: Stop in Live documents, then Try again.
      if (isLivePageOwnedRefusal(error)) {
        reportShellFailure({
          title: livePageTitle(path, "restore"),
          message: livePageBody("restore"),
          cause: error,
          retry,
          identity,
          action: {
            label: "Open Live documents",
            run: () => {
              openLiveDocuments(path);
            },
          },
          target: { to: "live-documents", reveal: path },
        });
        return;
      }
      if (isSharedLiveFileRefusal(error)) {
        reportShellFailure({
          title: sharedLiveRestoreTitle(path),
          message: SHARED_LIVE_RESTORE_BODY,
          identity,
        });
        return;
      }
      if (readError(error).refusal === "synced-deletion")
        error = new SyncedDeletionRevivalError(path, { cause: error }, true);
      const { words } = readError(error);
      if (words && isRestorePolicyRefusal(error)) {
        reportShellFailure({
          title: fallback.replace(/\.$/u, ""),
          message: words,
          cause: error,
          retry,
          identity,
        });
      } else reportShellError(fallback, error, retry, undefined, identity);
    },
    [captureRecoveries, reportShellError, reportShellFailure, openLiveDocuments],
  );
  // Try again on a failed restore opens the change's tab, and that page
  // restores again once a fresh read allows it, with its Undo restore after.
  const [restoreRequest, setRestoreRequest] = useState<{
    workspaceId: string;
    momentId: string;
  } | null>(null);
  const reopenRestore = useCallback(
    (momentId: string, path: string) => {
      setRestoreRequest({ workspaceId, momentId });
      openMomentDiffTab(momentId, path);
    },
    [openMomentDiffTab, workspaceId],
  );
  const takeRestoreRequest = useCallback(() => setRestoreRequest(null), []);
  const activateEditorTab = useCallback(
    (groupId: string, path: string) => {
      const current = wbRef.current;
      const group = current.editorGroups.find((candidate) => candidate.id === groupId);
      if (!group?.tabs.some((tab) => tab.path === path)) return;
      invalidateDeferredFileOpenForGroupChange(current.activeEditorGroup, groupId);
      if (TAB_KINDS[parseTab(path).kind].virtual) {
        preloadViewForTab(path);
        mutateWb((state) => activateTab(state, groupId, path));
        return;
      }
      setHeadingTarget(null);
      preloadViewForPath(path);
      if (group.activeTab !== path) {
        rendererMarks.mark(fileOpenStartMark(groupId));
      }
      mutateWb((state) => recordRecentFile(activateTab(state, groupId, path), path));
    },
    [invalidateDeferredFileOpenForGroupChange, mutateWb],
  );
  // The last press on an app's tab, which puts focus in that app.
  const [appTabPress, setAppTabPress] = useState({ groupId: "", path: "", count: 0 });
  const pressEditorTab = useCallback((groupId: string, path: string) => {
    if (parseTab(path).kind === "site")
      setAppTabPress(({ count }) => ({ groupId, path, count: count + 1 }));
  }, []);
  const focusWorkbenchEditorGroup = useCallback(
    (groupId: string) => {
      const current = wbRef.current;
      if (
        current.activeEditorGroup === groupId ||
        !current.editorGroups.some((group) => group.id === groupId)
      ) {
        return;
      }
      invalidateDeferredFileOpenForGroupChange(current.activeEditorGroup, groupId);
      mutateWb((state) => focusEditorGroup(state, groupId));
    },
    [invalidateDeferredFileOpenForGroupChange, mutateWb],
  );
  const expandWidget = useCallback(
    (groupId: string) => {
      const path = wbRef.current.editorGroups.find((group) => group.id === groupId)?.activeTab;
      if (!path) return;
      focusWorkbenchEditorGroup(groupId);
      setExpanded({ groupId, path });
    },
    [focusWorkbenchEditorGroup],
  );

  // Chats view "Files" grouping cross-link: a file-linked Chat opens where
  // it lives — the file (when it still resolves) plus the panel on the
  // thread.
  const openFileChatInPanel = useCallback(
    (
      thread: {
        id: string;
        title: string;
        createdAtMs: number;
        updatedAtMs: number;
        path: string | null;
      },
      focusMessageId?: string,
    ) => {
      openChatThreadInPanel(thread, focusMessageId, thread.path ?? undefined);
      if (thread.path) openFile(thread.path);
    },
    [openChatThreadInPanel, openFile],
  );

  // Open a file and land at a line: a search result, or a link in About.
  const openPathAtLine = useCallback(
    (path: string, line: number) => {
      openFile(path, undefined, {
        line,
        nonce: ++scrollNonce.current,
      });
    },
    [openFile],
  );

  // Search-result click: open + land at the line (source mode this phase);
  // chat results open in About instead.
  const openSearchResult = useCallback(
    (
      path: string,
      line: number,
      _column: number,
      entry?: SearchResultsEventEntry,
      openIn?: "tab" | "default",
    ) => {
      if (entry?.surface === "chat" && entry.threadId) {
        if (openIn === "tab") {
          setPendingOpen({ to: "chat", thread: entry.threadId });
          return;
        }
        const now = Date.now();
        openChatThreadInPanel({
          id: entry.threadId,
          title: entry.title ?? entry.threadId,
          createdAtMs: now,
          updatedAtMs: now,
        });
        return;
      }
      openPathAtLine(path, line);
    },
    [openChatThreadInPanel, openPathAtLine],
  );

  // New pages. A page's title and icon wait here, as frontmatter, until the
  // person leaves the title. Its tab then becomes its file's, and the file
  // keeps the page's host while that tab is open, so the editor that opens
  // under it takes the keystrokes the page held (NewPage).
  const newPageDrafts = useRef(
    new Map<string, { draft: string; body: string; writing: Promise<string | null> | null }>(),
  );
  const [bornPages, setBornPages] = useState<
    ReadonlyMap<string, { id: string; handedOff: boolean }>
  >(() => new Map());
  // A created page's title, icon and body wait here, by its file, until its
  // editor takes them, with the text its file or recovery already holds. A
  // page that unmounts first gets them back when it mounts again.
  const bornDrafts = useRef(new Map<string, { draft: string; body: string; held: string }>());
  // Text no editor has taken goes to recovery, where its file shows it,
  // unless the file or recovery already holds it. The page stays, so what is
  // typed after goes the same way.
  const keepBornDraft = useCallback(
    (path: string) => {
      const born = bornDrafts.current.get(path);
      if (!born) return;
      const text = newPageText(born);
      if (text === born.held) return;
      captureOrphanedDraft(workspaceId, path, text);
      born.held = text;
    },
    [workspaceId],
  );
  const retireBornDraft = useCallback(
    (path: string) => {
      keepBornDraft(path);
      bornDrafts.current.delete(path);
    },
    [keepBornDraft],
  );
  const openNewPage = useCallback(
    (folder: string) => {
      const path = newPageTabPath(crypto.randomUUID(), folder);
      newPageDrafts.current.set(path, { draft: "", body: "", writing: null });
      openVirtualTab(path);
    },
    [openVirtualTab],
  );
  // The tab follows the title without holding up the keystroke.
  const newPageDraftChanged = useCallback((tabPath: string, draft: string) => {
    const pending = newPageDrafts.current.get(tabPath);
    if (pending) pending.draft = draft;
    const title = displayFrontmatterValue(parseFrontmatter(draft).meta.title);
    startTransition(() =>
      setNewPageTitles((titles) =>
        (titles.get(tabPath) ?? "") === title ? titles : new Map(titles).set(tabPath, title),
      ),
    );
  }, []);
  // A closed page's draft, title and host go with its tab, and a created
  // page's tab is its file's.
  useEffect(() => {
    const open = new Set(allTabs(wb).map((tab) => tab.path));
    for (const [path, page] of newPageDrafts.current) {
      if (!open.has(path) && !page.writing) newPageDrafts.current.delete(path);
    }
    for (const path of [...bornDrafts.current.keys()]) {
      if (!open.has(path)) retireBornDraft(path);
    }
    const keepOpen = <T,>(pages: ReadonlyMap<string, T>) =>
      [...pages.keys()].every((path) => open.has(path))
        ? pages
        : new Map([...pages].filter(([path]) => open.has(path)));
    setBornPages(keepOpen);
    setNewPageTitles(keepOpen);
  }, [retireBornDraft, wb]);
  // Writes a new page's file, named from its title, and gives its path, or
  // null if it was not written. An opened file starts empty, so its live
  // session opens at once, and its editor takes the title and body from the
  // page; a closed one starts with the title, icon and body. A name another
  // file took first moves on to the next number.
  const writeNewPage = useCallback(
    (tabPath: string, open: boolean): Promise<string | null> => {
      const page = parseTab(tabPath);
      const pending = newPageDrafts.current.get(tabPath);
      if (page.kind !== "newPage" || !pending) return Promise.resolve(null);
      if (pending.writing) return pending.writing;
      const title = displayFrontmatterValue(parseFrontmatter(pending.draft).meta.title);
      const stem = pageFileStem(title, bridge().platform);
      const occupied = new Set(
        [...files.map((file) => file.path), ...folders].map((path) => path.toLowerCase()),
      );
      const initialText = open ? "" : newPageText(pending);
      const create = async (): Promise<string> => {
        for (;;) {
          const relativePath = nextPagePath(page.folder, stem, occupied, bridge().platform);
          try {
            return (
              await bridge().createWorkspaceFile({
                workspaceId,
                relativePath,
                initialText,
                exclusive: true,
              })
            ).path;
          } catch (error) {
            if (!isPathTaken(error)) throw error;
            occupied.add(relativePath.toLowerCase());
          }
        }
      };
      pending.writing = create().then(
        (path) => {
          newPageDrafts.current.delete(tabPath);
          if (open) {
            bornDrafts.current.set(path, {
              draft: pending.draft,
              body: pending.body,
              held: initialText,
            });
            setBornPages((pages) => new Map(pages).set(path, { id: page.id, handedOff: false }));
            mutateWb((state) =>
              replaceTab(
                ancestorDirs(path).reduce((next, dir) => setFolderExpanded(next, dir, true), state),
                tabPath,
                path,
              ),
            );
          }
          void refreshFiles();
          return path;
        },
        (error: unknown) => {
          pending.writing = null;
          reportShellError(
            "dohc could not create the page.",
            error,
            () => void writeNewPage(tabPath, open),
          );
          return null;
        },
      );
      return pending.writing;
    },
    [files, folders, mutateWb, refreshFiles, reportShellError, workspaceId],
  );
  const pageHandedOff = useCallback(
    (path: string, taken: boolean) => {
      if (taken) bornDrafts.current.delete(path);
      else retireBornDraft(path);
      setBornPages((pages) => {
        const page = pages.get(path);
        return page && !page.handedOff
          ? new Map(pages).set(path, { ...page, handedOff: true })
          : pages;
      });
    },
    [retireBornDraft],
  );
  // A typed page not yet created is written when the app quits, the window
  // closes or the workspace switches, as closing its tab writes it, and its
  // tab becomes its file's in case the quit stops. A page that cannot be
  // written stops the quit, and its error says why. What a created page
  // holds that its editor has not taken goes to recovery, and the page stays
  // in case the quit stops.
  const keepBornDrafts = useRef<() => void>(() => undefined);
  keepBornDrafts.current = () => {
    for (const path of bornDrafts.current.keys()) keepBornDraft(path);
  };
  const writeTypedPages = useRef<() => Promise<void>>(async () => undefined);
  writeTypedPages.current = async () => {
    const pages = [...newPageDrafts.current]
      .filter(([, page]) => typedNewPage(page))
      .map(([path]) => path);
    const written = await Promise.all(pages.map((path) => writeNewPage(path, false)));
    mutateWb((state) =>
      pages.reduce((next, tabPath, index) => {
        const path = written[index];
        return path ? replaceTab(next, tabPath, path) : next;
      }, state),
    );
    keepBornDrafts.current();
    if (written.includes(null)) throw new Error("dohc could not create the page.");
  };
  useEffect(
    () =>
      registerPendingEditorDraft(
        () =>
          [...newPageDrafts.current.values()].some(typedNewPage) ||
          [...bornDrafts.current.values()].some((page) => newPageText(page) !== page.held),
        () => writeTypedPages.current(),
        () => keepBornDrafts.current(),
      ),
    [],
  );

  // Stable handlers (Tab/FileRow memo contract: a fresh closure here would
  // re-render the whole strip on every shell render, incl. each 800ms dirty
  // flip while typing). Capture the requested tab objects and their owners
  // before the flush: a reopened tab or a tab moved later must stay.
  const failedPathsRef = useRef(failedPaths);
  failedPathsRef.current = failedPaths;
  // A close the person asked for (Reopen closed tab remembers those) of a
  // tab whose last save failed waits for their answer.
  const unsavedClose = dialog.unsavedClose ?? null;
  const closeTabsAfterFlush = useCallback(
    (
      targets: ReadonlyArray<{ groupId: string; tab: WorkbenchTab }>,
      remember = false,
      unsavedConfirmed = false,
    ) => {
      const requested = new Map(targets.map(({ groupId, tab }) => [tab, groupId] as const));
      if (requested.size === 0) return;
      if (remember && !unsavedConfirmed) {
        const paths = [
          ...new Set(
            targets.map(({ tab }) => tab.path).filter((path) => failedPathsRef.current().has(path)),
          ),
        ];
        if (paths.length > 0) {
          setDialog("unsavedClose", { targets, paths });
          return;
        }
      }
      const writtenPaths = new Map<WorkbenchTab, string>();

      const closeRequestedTabs = (state: WorkbenchState): WorkbenchState => {
        let next = state;
        for (const group of state.editorGroups) {
          for (const tab of group.tabs) {
            if (requested.get(tab) !== group.id) continue;
            next = closeTab(next, group.id, tab.path);
            const liveGroup = next.editorGroups.find((candidate) => candidate.id === group.id);
            if (liveGroup?.tabs.length === 0 && next.editorGroups.length > 1) {
              next = closeEditorGroup(next, group.id);
            }
          }
        }
        return next;
      };
      const commitClose = () => {
        const current = wbRef.current;
        const next = closeRequestedTabs(current);
        for (const group of current.editorGroups) {
          const nextGroup = next.editorGroups.find((candidate) => candidate.id === group.id);
          if (nextGroup?.activeTab !== group.activeTab) {
            invalidateDeferredFileOpen(group.id);
          }
        }
        for (const groupId of groupsMountingNewDocument(current, next)) {
          rendererMarks.mark(fileOpenStartMark(groupId));
        }
        const closed = remember && recordClosedTabs(current, requested, writtenPaths);
        if (closed) closedTabs.current.push(closed);
        mutateWb(closeRequestedTabs);
      };
      const closeAfterFlush = () => {
        const needsFlush = hasDrafts((groupId, tab) => requested.get(tab) === groupId);
        if (!needsFlush) {
          commitClose();
          return;
        }

        // The active tab can change while a flush waits. If the new active tab
        // object was also in the original close request, flush its own mounted
        // editor before closing it. A reopened tab has a new object identity.
        void flushStableDrafts((groupId, tab) => requested.get(tab) === groupId)
          .then(commitClose)
          .catch((error) => {
            // The person chose to close without saving; the failed save keeps its notice.
            if (unsavedConfirmed) commitClose();
            else reportShellError("dohc could not save the draft, so the tab stays open.", error);
          });
      };
      // A typed new page is written as it closes, and stays open if it
      // cannot be. An untouched one leaves nothing. A page whose file was
      // already being created for its editor has become that file's tab,
      // which closes in its place.
      const typedPages = [...requested.keys()].filter((tab) => {
        const page = newPageDrafts.current.get(tab.path);
        return page !== undefined && typedNewPage(page);
      });
      if (typedPages.length === 0) {
        closeAfterFlush();
        return;
      }
      void Promise.all(typedPages.map((tab) => writeNewPage(tab.path, false))).then((written) => {
        typedPages.forEach((tab, index) => {
          const groupId = requested.get(tab)!;
          const tabs =
            wbRef.current.editorGroups.find((candidate) => candidate.id === groupId)?.tabs ?? [];
          const path = written[index];
          if (path) writtenPaths.set(tab, path);
          if (path && tabs.includes(tab)) return;
          requested.delete(tab);
          const fileTab = path ? tabs.find((candidate) => candidate.path === path) : undefined;
          if (fileTab) requested.set(fileTab, groupId);
        });
        if (requested.size > 0) closeAfterFlush();
      });
    },
    [
      flushStableDrafts,
      hasDrafts,
      invalidateDeferredFileOpen,
      mutateWb,
      reportShellError,
      setDialog,
      writeNewPage,
    ],
  );

  const reopenClosedTab = useCallback(() => {
    // The last entry keeps its app mounted until the file check and restore commit together.
    const closed = closedTabs.current.at(-1);
    if (!closed || restoringTabs.current === closed) return;
    const reopen = (present: ReadonlySet<string> | null, reread: boolean) => {
      if (restoringTabs.current === closed) restoringTabs.current = null;
      if (closedTabs.current.at(-1) !== closed) return;
      const tabs = closed.tabs.filter(
        ({ path }) => !present || parseTab(path).kind !== "file" || present.has(path),
      );
      if (reread && tabs.length < closed.tabs.length) {
        restoringTabs.current = closed;
        return void refreshFiles().then(
          (fresh) => reopen(new Set(fresh.files.map((file) => file.path)), false),
          () => reopen(null, false),
        );
      }
      closedTabs.current.pop();
      refreshClosedTabs();
      if (tabs.length === 0) return reopenClosedTab();
      const reopened = reopenClosedTabs(wbRef.current, { ...closed, tabs });
      if (!reopened) {
        closedTabs.current.push(closed);
        return showTabLimitError(allTabs(wbRef.current).length, "open another tab");
      }
      clearTabLimitError();
      mutateWb(() => reopened.state);
      if (reopened.shown) activateEditorTab(reopened.shown.groupId, reopened.shown.path);
    };
    reopen(hasCommittedListing() ? presentPathsRef.current : null, true);
  }, [
    activateEditorTab,
    clearTabLimitError,
    hasCommittedListing,
    mutateWb,
    refreshFiles,
    showTabLimitError,
  ]);

  const closeFileTab = useCallback(
    (groupId: string, path: string) => {
      const group = wbRef.current.editorGroups.find((candidate) => candidate.id === groupId);
      const tab = group?.tabs.find((candidate) => candidate.path === path);
      if (tab) closeTabsAfterFlush([{ groupId, tab }], true);
    },
    [closeTabsAfterFlush],
  );

  // Every tab showing a file, in every group, as an import's Undo closes them.
  const closePathTabs = useCallback(
    (path: string) => {
      closeTabsAfterFlush(
        wbRef.current.editorGroups.flatMap((group) =>
          group.tabs.filter((tab) => tab.path === path).map((tab) => ({ groupId: group.id, tab })),
        ),
      );
    },
    [closeTabsAfterFlush],
  );

  const commitAfterTabFlush = useCallback(
    (groupId: string, tab: WorkbenchTab, failureMessage: string, commit: () => void) => {
      if (
        !hasDrafts(
          (candidateGroupId, candidateTab) => candidateGroupId === groupId && candidateTab === tab,
        )
      ) {
        commit();
        return;
      }
      void flushStableDrafts(
        (candidateGroupId, candidateTab) => candidateGroupId === groupId && candidateTab === tab,
      )
        .then(commit)
        .catch((error) => reportShellError(failureMessage, error));
    },
    [flushStableDrafts, hasDrafts, reportShellError],
  );

  const closeThisWindow = useCallback(() => {
    void bridge()
      .closeThisWindow()
      .catch((error) => reportShellError("dohc could not close this window.", error));
  }, [reportShellError]);
  const goToWorkspaceWindow = useCallback(() => {
    const go = () => {
      void bridge()
        .goToWorkspaceWindow({})
        .catch((error) => reportShellError("dohc could not go to that window.", error, go));
    };
    go();
  }, [reportShellError]);

  const closeActiveTab = useCallback(() => {
    const current = wbRef.current;
    const group = activeGroup(current);
    const tab = group.tabs.find((candidate) => candidate.path === group.activeTab);
    if (tab) {
      closeTabsAfterFlush([{ groupId: group.id, tab }], true);
    } else if (current.editorGroups.length > 1) {
      mutateWb((state) => closeEditorGroup(state, group.id));
    } else if (group.tabs.length === 0 && bridge().platform === "darwin") {
      // With nothing left to close, macOS closes the window.
      closeThisWindow();
    }
  }, [closeTabsAfterFlush, mutateWb, closeThisWindow]);

  // ⌃Tab and its alternates cycle through the focused group's tabs.
  const showAdjacentTab = useCallback(
    (step: 1 | -1) => {
      const group = activeGroup(wbRef.current);
      const path = adjacentTabPath(group, step);
      if (path !== null) activateEditorTab(group.id, path);
    },
    [activateEditorTab],
  );

  const closeAllTabs = useCallback(() => {
    closeTabsAfterFlush(
      wbRef.current.editorGroups.flatMap((group) =>
        group.tabs.map((tab) => ({ groupId: group.id, tab })),
      ),
      true,
    );
  }, [closeTabsAfterFlush]);

  const closeOtherTabs = useCallback(
    (groupId: string, path: string) => {
      const current = wbRef.current;
      const group = current.editorGroups.find((candidate) => candidate.id === groupId);
      if (!group?.tabs.some((tab) => tab.path === path)) return;
      closeTabsAfterFlush(
        group.tabs.filter((tab) => tab.path !== path).map((tab) => ({ groupId, tab })),
        true,
      );
    },
    [closeTabsAfterFlush],
  );

  const moveFileTab = useCallback(
    (groupId: string, path: string, toIndex: number) => {
      mutateWb((state) =>
        moveTab(
          state,
          groupId,
          state.editorGroups
            .find((group) => group.id === groupId)
            ?.tabs.findIndex((tab) => tab.path === path) ?? -1,
          toIndex,
        ),
      );
    },
    [mutateWb],
  );

  const moveFileTabToGroup = useCallback(
    (sourceGroupId: string, targetGroupId: string, path: string, toIndex: number) => {
      if (sourceGroupId === targetGroupId) return;
      const sourceGroup = wbRef.current.editorGroups.find((group) => group.id === sourceGroupId);
      const tab = sourceGroup?.tabs.find((candidate) => candidate.path === path);
      if (!tab) return;
      const focus = editorFocus(wbRef.current);
      const requestSequencesAtIssue = new Map(fileOpenRequests.current.sequenceByGroup);

      const commitMove = () => {
        const current = wbRef.current;
        const live = current.editorGroups
          .find((group) => group.id === sourceGroupId)
          ?.tabs.find((candidate) => candidate.path === path);
        if (live !== tab || !current.editorGroups.some((group) => group.id === targetGroupId)) {
          return;
        }
        const moveState = (state: WorkbenchState) =>
          moveTabToGroup(
            state,
            sourceGroupId,
            targetGroupId,
            path,
            toIndex,
            hasEditorFocus(state, focus) ? "target" : "preserve",
          );
        const next = moveState(current);
        if (next === current) return;
        invalidateDeferredFileOpensForTabTransition(current, next, requestSequencesAtIssue);
        for (const groupId of groupsMountingNewDocument(current, next)) {
          const nextActiveTab = next.editorGroups.find((group) => group.id === groupId)?.activeTab;
          if (nextActiveTab === undefined || nextActiveTab === null) continue;
          const viewKind = fileKindForPath(nextActiveTab).displayKind;
          if (viewKind === "markdown" || viewKind === "database") {
            rendererMarks.mark(fileOpenStartMark(groupId));
          }
        }
        mutateWb(moveState);
      };

      commitAfterTabFlush(
        sourceGroupId,
        tab,
        "dohc could not save this file. The tab stayed in its current editor group.",
        commitMove,
      );
    },
    [commitAfterTabFlush, invalidateDeferredFileOpensForTabTransition, mutateWb],
  );

  const showPathInExplorer = useCallback(
    (path: string, expandPath = false) => {
      mutateWb((state) =>
        [...ancestorDirs(path), ...(expandPath ? [path] : [])].reduce<WorkbenchState>(
          (acc, dir) => setFolderExpanded(acc, dir, true),
          { ...state, activeView: "explorer", sidebarVisible: true },
        ),
      );
      revealRequest.current += 1;
      setExplorerReveal({ workspaceId, paths: [path] });
    },
    [mutateWb, workspaceId],
  );
  const showFolderInExplorer = useCallback(
    (path: string) => showPathInExplorer(path, true),
    [showPathInExplorer],
  );

  // Successful explorer moves/deletes re-project every path-keyed slice
  // (tabs, activeTab, pins, expansion) before the watcher refresh lands, so
  // a rename never leaves a dead tab pointing at the old path. If the remap
  // changes which inspector is mounted, that is an open — re-mark
  // file-open-start (closeFileTab idiom) so the next measure stays honest.
  const onExplorerPathsChanged = useCallback(
    (changes: PendingTreeChange[]) => {
      // A move that succeeds from the tree takes back every notice that names
      // a failed move of the same path, whatever its destination, since its
      // Try again would now fail.
      for (const change of changes) {
        if (isTreeMove(change)) {
          for (const [identity, failed] of failedMoves.current) {
            if (failed.some((one) => one.move.fromPath === change.fromPath))
              clearFailedMove(identity);
          }
        }
        if (change.kind === "delete-file" || change.kind === "delete-folder")
          clearIdentity(deleteRefusalIdentity(workspaceId, change.path));
      }
      // A notice naming several refused paths goes once one of them changes.
      for (const [batch, paths] of refusedBatchesRef.current) {
        if (!changes.some((change) => paths.has(sourcePath(change)))) continue;
        refusedBatchesRef.current.delete(batch);
        clearIdentity(batch);
      }
      // Set-aside drafts key by path, so recovery follows the same projection
      // as tabs and pins — a rename must not strand the
      // notice on the old path while the tab remaps to the new one.
      remapOrphanedDraftPaths(workspaceId, changes);
      // Collection writes key their record and collection by path too. This
      // runs while the operation still holds the cell-edit pause, so a
      // retained write's retry targets the record where the move put it. A
      // deleted path keeps the write at its original path, where the retry
      // fails and the value stays retained for the user to discard.
      remapCollectionFieldWritePaths(workspaceId, (path) => projectTreePath(path, changes));
      const current = wbRef.current;
      const next = remapWorkbenchPaths(current, (path) => projectTreePath(path, changes));
      for (const groupId of groupsMountingNewDocument(current, next)) {
        rendererMarks.mark(fileOpenStartMark(groupId));
      }
      mutateWb((state) => remapWorkbenchPaths(state, (path) => projectTreePath(path, changes)));
      closedTabs.current = remapClosedTabs(closedTabs.current, (path) =>
        projectTreePath(path, changes),
      );
      refreshClosedTabs();
    },
    [clearFailedMove, clearIdentity, mutateWb, workspaceId],
  );

  const {
    shareMounts,
    mountCount,
    mountContentEpoch,
    reloadShareMounts,
    refreshShareMounts,
    unmountShare,
    onMountsChanged,
  } = useShareMounts(
    workspaceId,
    workspaceShareMounts,
    props.refreshWorkspaceRegistry,
    onExplorerPathsChanged,
    refreshFiles,
    reportShellError,
    showSuccessNotice,
    reportShellFailure,
    clearIdentity,
    clearKind,
  );

  // Reveal-then-create: the inline editbox lives in the explorer's Files
  // tree, so make it visible first (never setView — re-selecting the active
  // view toggles the panel).
  const requestExplorerFolder = useCallback(() => {
    mutateWb((state) => ({ ...state, activeView: "explorer", sidebarVisible: true }));
    setNewFolderRequest((current) => (current ?? 0) + 1);
  }, [mutateWb]);

  const setExplorerFolderExpanded = useCallback(
    (path: string, expanded: boolean) =>
      mutateWb((state) => setFolderExpanded(state, path, expanded)),
    [mutateWb],
  );
  const toggleExplorerFolder = useCallback(
    (path: string) => mutateWb((state) => toggleFolderExpanded(state, path)),
    [mutateWb],
  );
  // Unpinning from Pinned clears both the settings app-pin list and workspace ui-state.
  const unpinFromSidebar = useCallback(
    (pin: string) => {
      const root = appRootFromPin(pin, (path) => appFolders.has(path));
      if (root !== null) {
        if (pinnedRoots.includes(root)) void setAppPinned(root, false);
        mutateWb((state) => {
          let next = state;
          for (const candidate of [pin, root, siteTabPath(root)]) {
            if (next.pinned.includes(candidate)) next = togglePinned(next, candidate);
          }
          return next;
        });
        return;
      }
      mutateWb((state) => (state.pinned.includes(pin) ? togglePinned(state, pin) : state));
    },
    [appFolders, mutateWb, pinnedRoots, setAppPinned],
  );
  // An app folder's pin is its sidebar pin, kept in the settings file.
  // If a previously pinned folder became an app (still in wb.pinned under its
  // root or siteTabPath), unpinning clears both stores cleanly.
  const toggleExplorerPin = useCallback(
    (path: string) => {
      if (appFolders.has(path)) {
        const sitePath = siteTabPath(path);
        const alreadyPinned =
          pinnedRoots.includes(path) ||
          wbRef.current.pinned.includes(path) ||
          wbRef.current.pinned.includes(sitePath);
        if (alreadyPinned) unpinFromSidebar(path);
        else void setAppPinned(path, true);
        return;
      }
      mutateWb((state) => togglePinned(state, path));
    },
    [appFolders, mutateWb, pinnedRoots, setAppPinned, unpinFromSidebar],
  );
  const openPathBeside = useCallback(
    (tabPath: string, explicitSourceGroupId?: string) => {
      const current = wbRef.current;
      const sourceGroupId = explicitSourceGroupId ?? current.activeEditorGroup;
      const sourceIndex = current.editorGroups.findIndex((group) => group.id === sourceGroupId);
      if (sourceIndex === -1) return;
      const focus = editorFocus(current);
      const newGroupId = crypto.randomUUID();
      const targetGroup = current.editorGroups[sourceIndex + 1];
      const targetGroupId = targetGroup?.id ?? newGroupId;
      const requestSequencesAtIssue = new Map(fileOpenRequests.current.sequenceByGroup);
      const parsed = parseTab(tabPath);
      const isCurrent = () => !workspaceStoppedRef.current;
      const commitOpenBeside = () => {
        if (!isCurrent()) return;
        const live = wbRef.current;
        const planBeside = (state: WorkbenchState) => {
          const opened = openTabBeside(
            state,
            tabPath,
            newGroupId,
            sourceGroupId,
            hasEditorFocus(state, focus) ? "target" : "preserve",
          );
          if (opened === state) return state;
          return TAB_KINDS[parsed.kind].virtual ? opened : recordRecentFile(opened, tabPath);
        };
        const next = planBeside(live);
        if (next === live) {
          const openTabCount = allTabs(live).length;
          if (openTabCount >= MAX_OPEN_TABS) {
            showTabLimitError(openTabCount, "open another tab");
          }
          return;
        }
        if (parsed.kind === "chat") {
          setSidePaneChatState((currentSidePane) =>
            currentSidePane?.path === tabPath ? null : currentSidePane,
          );
        }
        invalidateDeferredFileOpensForTabTransition(live, next, requestSequencesAtIssue);
        clearTabLimitError();
        preloadViewForTab(tabPath);
        mutateWb(planBeside);
      };
      // Reuse the normal file-open flush predicate so dirty editors in any
      // other group (including Collection record bodies registered under a
      // Collection tab) flush before a second editor opens beside.
      const targetAlreadyOwnsPath = targetGroup?.tabs.some((tab) => tab.path === tabPath) ?? false;
      const editsElsewhere = (groupId: string, tab: WorkbenchTab) => {
        if (groupId === targetGroupId) return false;
        const body = recordBodies.current.get(groupId);
        return tab.path === tabPath || (body?.tab === tab && body.path === tabPath);
      };
      const needsFlush = !targetAlreadyOwnsPath && hasDrafts(editsElsewhere);
      if (!needsFlush) {
        commitOpenBeside();
        return;
      }
      void flushStableDrafts(editsElsewhere)
        .then(commitOpenBeside)
        .catch((error) => {
          if (!isCurrent()) return;
          reportShellError("dohc could not save this file, so dohc did not open it beside.", error);
        });
    },
    [
      clearTabLimitError,
      flushStableDrafts,
      hasDrafts,
      invalidateDeferredFileOpensForTabTransition,
      mutateWb,
      reportShellError,
      showTabLimitError,
    ],
  );
  const collapseExplorerFolders = useCallback(() => {
    mutateWb((state) =>
      state.expandedFolders.length === 0 ? state : { ...state, expandedFolders: [] },
    );
  }, [mutateWb]);

  // Human and agent creation share the same record identity and recovery path.
  // The names new records hold that the listing does not show yet: one being made, and one whose file exists
  // (made, or made in part) until a listing has it. A later record named alike then takes the next free name.
  const pendingRecordPaths = useRef(new Set<string>());
  useEffect(() => {
    const listed = new Set(files.map((file) => file.path.toLowerCase()));
    for (const path of pendingRecordPaths.current)
      if (listed.has(path.toLowerCase())) pendingRecordPaths.current.delete(path);
  }, [files]);
  // Whether this shell is still the window's. A creation that answers after it closed paints nothing here.
  const shellOpen = useRef(true);
  useLayoutEffect(() => {
    shellOpen.current = true;
    return () => {
      shellOpen.current = false;
    };
  }, []);
  const createCollectionRecord = useCallback(
    async (
      collectionPath: string,
      created?: (record: { path: string; recordId: string }) => void,
      options: NewRecordOptions = {},
    ) => {
      // The file takes its name from the record's name, as a new page's does from its title. A record with none is Untitled.
      const occupied = new Set(
        [...files.map((file) => file.path), ...folders, ...pendingRecordPaths.current].map((path) =>
          path.toLowerCase(),
        ),
      );
      const stem =
        options.title === undefined ? "Untitled" : pageFileStem(options.title, bridge().platform);
      const reservedPath = nextPagePath(collectionPath, stem, occupied, bridge().platform);
      const name = reservedPath.slice(collectionPath.length + 1, -3);
      pendingRecordPaths.current.add(reservedPath);
      // A name no file took is free again once the creation ends. One a file took stays held until a listing shows the file.
      let made = false;
      // The window shows another workspace by now: this shell closed. It paints nothing more.
      const moved = () => !shellOpen.current;
      /**
       * One attempt on one record. With `recordId` it finishes a record that exists in part, and every way it
       * can end without finishing is still that record's: reported as part way, with this same resume as its one
       * retry. A record that exists in part is never the start of another creation.
       */
      const execute = async (recordId?: string): Promise<void> => {
        const resume = recordId === undefined ? null : () => void execute(recordId);
        // The page that asked reports a failure with what was typed for the record. Otherwise the shell reports it. A
        // shell the window no longer shows can run no retry.
        const shownInPage = (
          reason: string,
          retry: (() => void) | null = resume,
          partial = recordId !== undefined,
        ) =>
          options.onFailure?.({
            reason,
            retry: moved() ? null : retry,
            partial,
            ...(recordId === undefined ? {} : { recordId }),
          }) ?? false;
        // A record that exists in part is said to exist in every failure of its resume, so nobody takes it for one
        // that was never made and makes it again beside its file.
        const could =
          recordId === undefined
            ? "dohc could not create this record."
            : "dohc created the record file but could not finish the record.";
        // Main takes no creation for a workspace the window no longer shows. The page keeps what was typed.
        if (moved()) {
          shownInPage(
            recordId === undefined
              ? "This window changed workspaces before dohc created the record."
              : `${could} This window changed workspaces first.`,
          );
          return;
        }
        if (shareView && !shareViewWritableRef.current) {
          const message = shareWriteRefusalRef.current;
          if (!shownInPage(message)) reportShellError(message, new Error(message), resume);
          return;
        }
        let result: Awaited<ReturnType<ReturnType<typeof bridge>["createCollectionRecord"]>>;
        try {
          result = await bridge().createCollectionRecord({
            workspaceId,
            collectionPath,
            name,
            recordId,
          });
        } catch (error) {
          // Only an error from the creation itself is a creation that failed.
          const words = withErrorWords(could, error);
          // A check of the share's access that fails leaves the creation's own error to say why.
          try {
            if (!moved() && shareView && shouldRecheckShareAccess(error)) await checkShareAccess();
          } catch {
            /* Reported below. */
          }
          if (moved()) {
            shownInPage(words);
            return;
          }
          if (shareView && !shareViewWritableRef.current) {
            const message = shareWriteRefusalRef.current;
            if (!shownInPage(message)) reportShellError(message, new Error(message), resume);
          } else if (!shownInPage(words))
            reportShellError("dohc could not create a record.", error, resume);
          return;
        }
        if ("kind" in result) {
          const partial = result;
          for (const path of partial.created) pendingRecordPaths.current.add(path);
          made ||= partial.created.length > 0;
          const next =
            partial.retry.mode === "resume" ? () => void execute(partial.retry.recordId) : null;
          // The file exists and the record is not finished. Files with no way to finish them stay in the notice too, whose details name them.
          const shown = shownInPage(creationPartialNotice(partial), next, true);
          if (!moved() && (!shown || next === null))
            reportShellError(
              "dohc could not finish this record.",
              new CreationPartialError(partial),
              next,
            );
          return;
        }
        // The record's file exists from here, whatever the relay says of it.
        pendingRecordPaths.current.add(result.path);
        made = true;
        if (result.delivery === "refused") {
          // The relay refused the record. The listing and the share's access are read for what the refusal says,
          // and whatever they answer, and whichever workspace the window shows by then, the refusal reaches the
          // page that asked: it holds what was typed.
          if (!moved())
            try {
              await refreshFiles();
            } catch (error) {
              if (!moved()) reportShellError("dohc could not refresh workspace files.", error);
            }
          if (!moved() && shareView)
            try {
              await checkShareAccess();
            } catch {
              /* The refusal says why. */
            }
          const restricted = !moved() && shareView && !shareViewWritableRef.current;
          const reason = restricted
            ? shareWriteRefusalRef.current
            : (result.reason ?? "The server did not accept this record.");
          const shown = shownInPage(reason);
          if (moved()) return;
          if (!shown)
            reportShellError(
              reason,
              new Error(reason),
              restricted
                ? null
                : (resume ?? (() => void createCollectionRecord(collectionPath, created, options))),
            );
          if (options.open !== false) openFile(result.path);
          return;
        }
        // The record exists. What was typed for it is written whatever happens next, as an edit made just before a
        // switch is: the field writes are kept by workspace above the shell.
        created?.(result);
        if (moved()) return;
        // A listing that does not refresh is its own failure, and does not undo the creation.
        try {
          await refreshFiles();
        } catch (error) {
          if (!moved()) reportShellError("dohc could not refresh workspace files.", error);
        }
        if (moved()) return;
        if (options.open !== false) openFile(result.path);
      };
      try {
        await execute();
      } finally {
        if (!made) pendingRecordPaths.current.delete(reservedPath);
      }
    },
    [files, folders, openFile, refreshFiles, reportShellError, workspaceId, !!shareView],
  );
  const createUntitledDrawing = useCallback(async () => {
    try {
      const result = await bridge().createWorkspaceFile({
        workspaceId,
        relativePath: uniqueNewPath(files, folders, "Untitled", ".excalidraw"),
        // The engine's absent-head contract admits a new path only while its
        // artifact is empty. The scene session initializes its own Y.Doc;
        // DrawingView supplies portable JSON when the engine is unavailable.
        initialText: "",
      });
      await refreshFiles();
      openFile(result.path);
    } catch (error) {
      reportShellError("dohc could not create a sketch.", error);
    }
  }, [files, folders, openFile, refreshFiles, reportShellError, workspaceId]);
  const openNewApp = useCallback(() => setDialog("newApp", "choose"), [setDialog]);
  const creatingApp = useRef(false);
  const createBlankApp = useCallback(async () => {
    if (creatingApp.current) return;
    creatingApp.current = true;
    try {
      const { root, title } = newApp([...files.map((file) => file.path), ...folders]);
      const { path: appRoot } = await bridge().createWorkspaceFolder({
        workspaceId,
        relativePath: root,
        exclusive: true,
      });
      const plan = planNewApp({ appRoot, title, folder: { entryCount: 0 } });
      if (!plan.ok) throw new Error(plan.reason);
      for (const file of plan.files) {
        await bridge().createWorkspaceFile({
          workspaceId,
          relativePath: file.path,
          initialText: file.content,
          exclusive: true,
        });
      }
      await refreshFiles();
      openAppTab(plan.appRoot);
    } catch (error) {
      reportShellError("dohc could not create an app.", error);
    } finally {
      creatingApp.current = false;
    }
  }, [files, folders, openAppTab, refreshFiles, reportShellError, workspaceId]);
  // Stable identities for the memoized explorer and inspector. Inline
  // arrows here would hand every shell render a fresh prop set, which
  // re-renders every TreeRow and re-runs FileInspector for renders that
  // change nothing they show.
  const onExplorerRefreshShareMounts = useCallback(() => {
    void refreshShareMounts(true);
  }, [refreshShareMounts]);
  const onExplorerRefresh = useCallback(() => {
    void refreshFiles().catch((error) =>
      reportShellError("dohc could not refresh workspace files.", error),
    );
    return newestFilesRequest();
  }, [refreshFiles, newestFilesRequest, reportShellError]);

  const moveTabIntoNewGroup = useCallback(
    (groupId: string = wbRef.current.activeEditorGroup, path?: string) => {
      const current = wbRef.current;
      const group = current.editorGroups.find((candidate) => candidate.id === groupId);
      const tabPath = path ?? group?.activeTab;
      if (!group || !tabPath) return;
      const tab = group.tabs.find((candidate) => candidate.path === tabPath);
      if (!tab) return;
      const focus = editorFocus(current);
      const requestSequencesAtIssue = new Map(fileOpenRequests.current.sequenceByGroup);
      // Mint outside moveState: commitMove calls it to plan the move and again
      // through mutateWb, so minting inside would produce two IDs for one command.
      const newGroupId = crypto.randomUUID();
      const commitMove = () => {
        const current = wbRef.current;
        const live = current.editorGroups
          .find((candidate) => candidate.id === groupId)
          ?.tabs.find((candidate) => candidate.path === tabPath);
        if (live !== tab) return;
        const moveState = (state: WorkbenchState) =>
          moveTabToNewGroup(
            state,
            groupId,
            tabPath,
            newGroupId,
            hasEditorFocus(state, focus) ? "target" : "preserve",
          );
        const next = moveState(current);
        if (next === current) return;
        invalidateDeferredFileOpensForTabTransition(current, next, requestSequencesAtIssue);
        for (const mountingGroupId of groupsMountingNewDocument(current, next)) {
          const nextActiveTab = next.editorGroups.find(
            (candidate) => candidate.id === mountingGroupId,
          )?.activeTab;
          if (nextActiveTab === undefined || nextActiveTab === null) continue;
          const viewKind = fileKindForPath(nextActiveTab).displayKind;
          if (viewKind === "markdown" || viewKind === "database") {
            rendererMarks.mark(fileOpenStartMark(mountingGroupId));
          }
        }
        mutateWb(moveState);
      };
      commitAfterTabFlush(
        groupId,
        tab,
        "dohc could not save the draft, so the tab stays in this group.",
        commitMove,
      );
    },
    [commitAfterTabFlush, invalidateDeferredFileOpensForTabTransition, mutateWb],
  );

  const openEditorGroupRight = useCallback(
    (groupId: string = wbRef.current.activeEditorGroup) => {
      const group = wbRef.current.editorGroups.find((candidate) => candidate.id === groupId);
      const tab = group?.tabs.find((candidate) => candidate.path === group.activeTab);
      if (!group || !tab) return;
      if (TAB_KINDS[parseTab(tab.path).kind].singleton) {
        moveTabIntoNewGroup(groupId, tab.path);
        return;
      }
      const focus = editorFocus(wbRef.current);
      const newGroupId = crypto.randomUUID();
      const requestSequencesAtIssue = new Map(fileOpenRequests.current.sequenceByGroup);
      const commitSplit = () => {
        const current = wbRef.current;
        const liveGroup = current.editorGroups.find((candidate) => candidate.id === groupId);
        const liveTab = liveGroup?.tabs.find((candidate) => candidate.path === liveGroup.activeTab);
        if (liveTab !== tab) return;
        const splitState = (state: WorkbenchState) =>
          createEditorGroupRight(
            state,
            groupId,
            newGroupId,
            hasEditorFocus(state, focus) ? "target" : "preserve",
          );
        const next = splitState(current);
        if (next === current) {
          const openTabCount = allTabs(current).length;
          if (openTabCount >= MAX_OPEN_TABS) {
            showTabLimitError(openTabCount, "create an editor group");
          }
          return;
        }
        invalidateDeferredFileOpensForTabTransition(current, next, requestSequencesAtIssue);
        const viewKind = fileKindForPath(tab.path).displayKind;
        if (viewKind === "markdown" || viewKind === "database") {
          rendererMarks.mark(fileOpenStartMark(newGroupId));
        }
        clearTabLimitError();
        mutateWb(splitState);
      };
      commitAfterTabFlush(
        groupId,
        tab,
        "dohc could not save this file, so dohc did not create a new editor group.",
        commitSplit,
      );
    },
    [
      clearTabLimitError,
      commitAfterTabFlush,
      invalidateDeferredFileOpensForTabTransition,
      moveTabIntoNewGroup,
      mutateWb,
      showTabLimitError,
    ],
  );

  const closeGroupAfterFlush = useCallback(
    (groupId: string) => {
      if (wbRef.current.editorGroups.length === 1) return;
      const group = wbRef.current.editorGroups.find((candidate) => candidate.id === groupId);
      if (!group) return;
      if (group.tabs.length === 0) {
        mutateWb((state) => closeEditorGroup(state, groupId));
        return;
      }
      closeTabsAfterFlush(
        group.tabs.map((tab) => ({ groupId, tab })),
        true,
      );
    },
    [closeTabsAfterFlush, mutateWb],
  );

  const runWorkbenchMenuCommand = useCallback(
    (command: WorkbenchMenuCommand, path?: string, groupId?: string) => {
      const targetGroupId = groupId ?? wbRef.current.activeEditorGroup;
      const shown = path ? tabFilePath(parseTab(path)) : null;
      if (command === "close-tab" && path) {
        closeFileTab(targetGroupId, path);
      } else if (command === "close-other-tabs" && path) {
        closeOtherTabs(targetGroupId, path);
      } else if (command === "move-tab-to-new-group") {
        moveTabIntoNewGroup(targetGroupId, path);
      } else if (command === "close-editor-group") {
        closeGroupAfterFlush(targetGroupId);
      } else if (command === "copy-path" && shown) {
        void navigator.clipboard?.writeText(shown);
      } else if (command === "show-in-explorer" && shown) {
        showPathInExplorer(shown, shown !== path);
      } else if (command === "open-history") {
        openHistoryView();
      } else if (command === "connect-cloud") {
        openCloud();
      } else if (command === "settings") {
        openSettings();
      } else if (command === "check-updates") {
        void runDesktopUpdate("check");
      } else if (command === "install-update") {
        void runDesktopUpdate("install");
      } else if (command === "toggle-theme") {
        toggleTheme();
      }
    },
    [
      closeGroupAfterFlush,
      closeFileTab,
      closeOtherTabs,
      runDesktopUpdate,
      openCloud,
      openHistoryView,
      openSettings,
      moveTabIntoNewGroup,
      showPathInExplorer,
    ],
  );

  const showWorkbenchMenu = useCallback(
    async (context: "tab" | "status", path?: string, groupId?: string) => {
      // Main offers Copy path and Show in Files only for a tab that shows a file or folder.
      const shown = path ? tabFilePath(parseTab(path)) : null;
      try {
        const command = await bridge().showWorkbenchMenu({
          workspaceId,
          context,
          ...(shown ? { path: shown } : {}),
          ...(groupId ? { groupId } : {}),
          ...(context === "tab"
            ? { canCloseEditorGroup: wbRef.current.editorGroups.length > 1 }
            : {}),
        });
        if (command) runWorkbenchMenuCommand(command, path, groupId);
      } catch (error) {
        reportShellError("dohc could not open the menu.", error);
      }
    },
    [reportShellError, runWorkbenchMenuCommand, workspaceId],
  );

  const showTabContextMenu = useCallback(
    (groupId: string, path: string) => {
      void showWorkbenchMenu("tab", path, groupId);
    },
    [showWorkbenchMenu],
  );

  // Performance marks (post-commit, so the rendered surface is included):
  // file tree populated, and shell interactive once status/history landed.
  // These live in the workbench ROOT — a view may unmount, this must not.
  useEffect(() => {
    if (files.length > 0) rendererMarks.markOnce("file-tree-loaded");
  }, [files]);
  useEffect(() => {
    if (fileListingCommit === null) return;
    markCurrentSwitchPhase("files-painted", {
      listingSource: fileListingCommit.listingSource,
    });
  }, [fileListingCommit, markCurrentSwitchPhase]);
  useEffect(() => {
    if (!filesRevalidated) return;
    markCurrentSwitchPhase("files-revalidated");
  }, [filesRevalidated, markCurrentSwitchPhase]);
  useEffect(() => {
    if (!hasMarkdownPath) return;
    return scheduleMarkdownEditorPreload();
  }, [files, hasMarkdownPath]);
  useEffect(() => {
    if (!syncStatus) return;
    rendererMarks.markOnce("workspace-shell-interactive");
  }, [syncStatus]);

  // Open the workspace for this renderer selection. Main admits the exact
  // session before watcher readiness, then returns the capture decision and
  // status once the workspace is ready. A failed attempt runs again only when
  // the user asks the error banner to retry it.
  useEffect(() => {
    let cancelled = false;
    // The open carries a status, so it takes its place in the same issue order
    // as every other read of that lane.
    const token = ++engineHistoryToken.current;
    void (async () => {
      // Admission revokes the PREVIOUS workspace's renderer session, and a
      // queued collection cell write still needs it to open its record
      // (engineYDocSessionIpc rejects opens for a non-current workspace).
      // Those accepted writes land first; this workspace's own writes are
      // untouched by its admission and do not hold it up.
      const settled = await settleCollectionFieldWrites(workspaceId, {
        stallMs: COLLECTION_WRITE_STALL_MS,
      });
      if (cancelled) return;
      if (settled.stalled) {
        // Unapplied input from other workspaces becomes retained failures.
        // Applied writes remain owned until the engine confirms their save.
        abandonPendingCollectionFieldWrites(
          "dohc could not finish saving this change. Try again, or discard the unsaved change.",
          workspaceId,
        );
      }
      if (settled.stalled || settled.failed > 0) {
        // Admission would strand these writes' retries. The failure surface
        // shows blocked instead of a spinner, and resolving the failures
        // (or Try again) reruns this effect.
        const retainedFailures = collectionWriteFailures().filter(
          (failure) => failure.workspaceId !== workspaceId,
        ).length;
        setWorkspaceOpenFailure({
          message:
            retainedFailures === 0
              ? "dohc has not confirmed this save yet. Keep dohc open until saving finishes."
              : retainedFailures === 1
                ? "A Collection change in another workspace has not saved. Try again or discard it to continue."
                : "Collection changes in another workspace have not saved. Try again or discard them to continue.",
          blockedOnCollectionWrites: true,
        });
        return;
      }
      let status: SyncStatusResult;
      try {
        status = await bridge().openWorkspace({ workspaceId });
      } catch (error) {
        if (!cancelled) {
          const { words, cause, refusal } = readError(error);
          setWorkspaceOpenFailure({
            message: words ?? "dohc could not open this workspace.",
            ...(cause ? { cause } : {}),
            ...(refusal === "not-a-workspace" ? { notAWorkspace: true } : {}),
          });
        }
        return;
      }
      if (cancelled) return;
      markCurrentSwitchPhase("session-admitted");
      // Main answers after the safe startup boundary: either a complete
      // baseline or a proven large fresh import. This is the moment the
      // decision exists, and the status committed beside it is the first one
      // that describes that decided workspace. The two commit
      // together, so "decided" never runs ahead of what it decided.
      // The lane may refuse this status, and the decision still stands: what
      // outranks it is a newer status, which describes a workspace at least
      // as decided as this one.
      syncStatusLane.commit(token, status);
      setCaptureDecidedFor(workspaceId);
      workspaceAdmission.resolve();
      setWorkspaceIsReady(true);
      setWorkspaceOpenFailure(null);

      const refreshInitialFiles = async () => {
        const paintedCachedListing = (await refreshFiles({ allowCached: true })).cached === true;
        if (cancelled || !paintedCachedListing) return;
        await refreshFiles();
        // Home sorts this walk's dataset.json files by Collection folders read from the cached listing.
        if (!cancelled && readsCollectionsRef.current) void refreshCollections();
      };
      const reportInitialFilesFailure = (error: unknown) => {
        if (!cancelled) {
          reportShellError("dohc could not refresh workspace files.", error, () => {
            void refreshInitialFiles().catch(reportInitialFilesFailure);
          });
        }
      };
      void refreshInitialFiles().catch(reportInitialFilesFailure);
      recoverLiveDrafts(
        workspaceId,
        () => !cancelled && !workspaceAdmission.superseded,
        reportShellError,
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [
    workspaceId,
    workspaceOpenAttempt,
    markCurrentSwitchPhase,
    refreshFiles,
    refreshCollections,
    reportShellError,
    setCaptureDecidedFor,
    syncStatusLane,
    workspaceAdmission,
  ]);

  // Main also sets drafts aside while the workspace is open, such as the text
  // of a file deleted outside dohc, and removes them once a save writes it.
  useEffect(() => {
    let current = true;
    const unsubscribe = bridge().onLiveDraftRecoveryChanged((event) => {
      if (event.workspaceId === workspaceId) {
        recoverLiveDrafts(
          workspaceId,
          () => current && !workspaceAdmission.superseded,
          reportShellError,
        );
      }
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [workspaceId, workspaceAdmission, reportShellError]);

  // Once open has established watcher readiness, refresh everything whenever
  // a settled batch is recorded. The timeline and status stay live without
  // polling. Callback identity changes may replace this subscription, but can
  // never reopen the workspace.
  useEffect(() => {
    if (!workspaceIsReady) return;
    // Trailing-edge coalescing: main emits one activity event per settled
    // batch, and without it a burst (an import, an agent writing many files)
    // would issue a listing and four history reads per event. One refresh
    // after the burst quiets answers them all. refreshFiles's committed-
    // request watermark and refreshHistory's tokened lanes are latest-wins,
    // so the coalesced (newest) refresh can never lose to a dropped one.
    // A pending timer cleared by this effect's cleanup is not a lost refresh
    // either: every re-run's body above refreshes both surfaces itself.
    // Path detail scopes only the file listing. A complete listing also feeds
    // empty folders, icons, wikilinks, and graph keys, so a named visible path
    // still asks main for one complete result. Main can coalesce that walk
    // across windows after it invalidates the workspace's cached listing.
    // Paths hidden by the lister cannot change any of those structures, so an
    // all-hidden window skips the file IPC once a listing has committed.
    // History always refreshes: capture outcomes and deletes/retirements are
    // not distinguishable from path strings alone.
    //
    // The collections list rides the same cadence: one cheap index read per
    // quieted burst, latest-wins inside refreshCollections.
    let filesRefreshMode: "skip" | "cached" | "full" = "skip";
    // A chat-only burst, such as an agent's CLI posts, re-reads only the cloud status.
    let burstAffectsFiles = false;
    const coalescer = createActivityCoalescer(() => {
      const mode = filesRefreshMode;
      const affectsFiles = burstAffectsFiles;
      filesRefreshMode = "skip";
      burstAffectsFiles = false;
      readCloudStatusAgainIfBusy();
      if (!affectsFiles) return;
      if (mode !== "skip" || !hasCommittedListing()) {
        const refresh = (options: { allowCached?: true }) =>
          void refreshFiles(options).catch((error) => {
            if (!workspaceAdmission.superseded)
              reportShellError("dohc could not refresh workspace files.", error, () => refresh({}));
          });
        refresh(mode === "full" ? {} : { allowCached: true });
      }
      void refreshHistory().catch((error) => {
        if (!workspaceAdmission.superseded)
          reportShellError("dohc could not refresh History.", error);
      });
      if (!shareView || shareViewReadsCollections) void refreshCollections();
      if (!shareView) {
        void refreshDatasets().catch((error) => {
          if (!workspaceAdmission.superseded) reportCollectionsRead(error);
        });
        void refreshKeptCopies();
        // Capture records kept typing in the batch that took the outside text.
        void captureRecoveries.refresh();
        // A merge records text a change from elsewhere removed unseen.
        void mergeRemovals.refresh();
      }
    });
    const unsubscribe = bridge().onWorkspaceActivity((event: WorkspaceActivityEvent) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      if (!event.workspaceId || event.chatChanged) chatUnreadTriggerRef.current();
      if (
        event.liveDocumentStopped &&
        event.workspaceId === workspaceId &&
        !workspaceAdmission.superseded
      ) {
        clearIdentity(`live-stop-edits-pending:${event.liveDocumentStopped}`);
        clearIdentity(`live-stop-waiting:${workspaceId}:${event.liveDocumentStopped}`);
        setLiveStopsFinished((count) => count + 1);
      }
      if (!activityAffectsFiles(event)) {
        coalescer.schedule();
        return;
      }
      burstAffectsFiles = true;
      const paths = event.workspaceId === workspaceId ? event.paths : undefined;
      invalidateVersionMarks(paths);
      if (
        event.workspaceId === workspaceId &&
        (!paths?.length ||
          paths.some((path) => isWorkspaceVisibilityPolicyPath(path, bridge().platform)))
      )
        invalidateVisibility();
      if (
        event.workspaceId === workspaceId &&
        event.pathSetChanged === false &&
        (!paths?.length || activityPathsAffectWorkspaceListing(paths, bridge().platform))
      ) {
        if (filesRefreshMode !== "full") filesRefreshMode = "cached";
      } else if (!paths?.length) {
        filesRefreshMode = "full";
      } else if (
        filesRefreshMode !== "full" &&
        activityPathsAffectWorkspaceListing(paths, bridge().platform)
      ) {
        filesRefreshMode = "cached";
      }
      coalescer.schedule();
    });
    return () => {
      coalescer.cancel();
      unsubscribe();
    };
  }, [
    workspaceId,
    workspaceIsReady,
    workspaceAdmission,
    refreshFiles,
    refreshHistory,
    reportShellError,
    !!shareView,
    shareViewReadsCollections,
    refreshCollections,
    refreshDatasets,
    reportCollectionsRead,
    refreshKeptCopies,
    captureRecoveries,
    mergeRemovals,
    hasCommittedListing,
    invalidateVisibility,
    readCloudStatusAgainIfBusy,
    clearIdentity,
  ]);

  const openWorkspaceFolder = useCallback(
    async function openWorkspaceFolder() {
      const attached = await openExistingFolder((error, folder) =>
        reportOpenFolderFailure(error, folder, () => void openWorkspaceFolder()),
      );
      if (attached) props.onSwitchWorkspace(attached);
    },
    [props.onSwitchWorkspace, reportOpenFolderFailure],
  );

  // Remove from list for a folder that can never be a workspace: the step
  // its row in Manage workspaces takes, asking first when the row holds more
  // than its place. The folder stays. The list main answers with opens the
  // next workspace, or the empty startup screen.
  const [failedRemoval, setFailedRemoval] = useState<{
    busy: boolean;
    error: string | null;
  } | null>(null);
  const removingFailed = useRef(false);
  async function removeFailedWorkspace(asked: boolean) {
    if (removingFailed.current) return;
    removingFailed.current = true;
    if (asked) setFailedRemoval({ busy: true, error: null });
    try {
      await bridge().forgetWorkspace({ workspaceId });
    } catch (error) {
      removingFailed.current = false;
      if (asked) setFailedRemoval({ busy: false, error: ipcErrorMessage(error, REMOVE_FAILED) });
      else reportShellError(REMOVE_FAILED, error, requestFailedRemoval);
      return;
    }
    await refreshAfterFailedRemoval();
    // A list that could not be read leaves this screen up, and its toast
    // reads the list again.
    removingFailed.current = false;
    setFailedRemoval(null);
  }
  // The removal already worked, so trying again only reads the list.
  async function refreshAfterFailedRemoval() {
    try {
      await props.refreshWorkspaceRegistry();
    } catch (error) {
      reportShellError(
        "dohc could not refresh the workspace list.",
        error,
        () => void refreshAfterFailedRemoval(),
      );
    }
  }
  function requestFailedRemoval() {
    if (removalFacts(props.workspace).length > 0) setFailedRemoval({ busy: false, error: null });
    else void removeFailedWorkspace(false);
  }

  // The file Share… shares: the active editor's, wherever it draws Share file.
  const activeSharePath =
    activeDocumentPath && pathAllows(shareWindow, activeDocumentPath).shareable
      ? activeDocumentPath
      : null;
  // The command registry: the palette renders it and the application menu
  // routes through it (onMenuCommand below) — one definition per action.
  const commandContext = useMemo<CommandContext>(
    () => ({
      // A damaged marker's grant cannot be read, so it names no level.
      // These are the renderer's latest access facts, so until the registry the
      // Explorer menu reads catches up, the two menus can differ either way.
      shareView: isShareView
        ? {
            access: shareViewDamaged ? null : (shareAccess ?? null),
            ended: shareViewEnded,
            membership: membershipView,
            ...(shareViewWriter ? { writer: shareViewWriter } : {}),
          }
        : null,
      ...(membershipRole ? { memberRole: membershipRole } : {}),
      // An HTML file is code with a Preview, so its source toggles too.
      activeDocumentKind: !activeDocumentPath
        ? null
        : fileKindForPath(activeDocumentPath) === HTML_FILE_KIND
          ? "html"
          : fileKindForPath(activeDocumentPath).displayKind,
      activeDocumentShareable: activeSharePath !== null,
      pinnedApps,
      updateStatus: desktopUpdate.state?.status ?? null,
    }),
    [
      isShareView,
      shareViewDamaged,
      shareAccess,
      shareViewEnded,
      membershipView,
      membershipRole,
      shareViewWriter,
      activeDocumentPath,
      activeSharePath,
      pinnedApps,
      desktopUpdate.state?.status,
    ],
  );
  const { stepZoom, exportWorkspace } = useCommandNotices(
    workspaceId,
    props.userSettings?.settings.appearance.zoomLevel,
    { reportShellError, reportShellFailure, setShellRetryBusy, showSuccessNotice, clearIdentity },
  );
  const commandHandlers = useMemo<CommandHandlers>(
    () => ({
      "new-file": () => openNewPage(""),
      "new-file-at-path": () => setDialog("newFile", true),
      "personal-apps": () => setDialog("personalApps", true),
      "workspace-apps": () => setDialog("workspaceApps", true),
      "new-drawing": () => void createUntitledDrawing(),
      "new-folder": requestExplorerFolder,
      "new-collection": () => setDialog("newCollection", ""),
      "new-app": openNewApp,
      "quick-capture": () => setDialog("quickCapture", true),
      "quick-open": () => setDialog("quickOpen", true),
      "open-workspace": () => void openWorkspaceFolder(),
      "import-files": () => void importFiles("palette"),
      "export-workspace": () => void exportWorkspace(),
      "toggle-sidebar": toggleSidePanel,
      "close-tab": closeActiveTab,
      "close-all-tabs": closeAllTabs,
      "reopen-closed-tab": reopenClosedTab,
      "next-tab": () => showAdjacentTab(1),
      "previous-tab": () => showAdjacentTab(-1),
      "new-editor-group-right": () => openEditorGroupRight(),
      // A click in a visual frame never reaches its group, so focus inside
      // one names the group it toggles and activates it for subsequent keys.
      "toggle-markdown-source": () => {
        const focusedGroup =
          document.activeElement?.closest<HTMLElement>("[data-editor-group-id]")?.dataset
            .editorGroupId;
        const targetGroup = focusedGroup ?? wbRef.current.activeEditorGroup;
        if (focusedGroup && focusedGroup !== wbRef.current.activeEditorGroup)
          focusWorkbenchEditorGroup(focusedGroup);
        toggleSource(targetGroup);
      },
      "share-file": () => {
        if (activeSharePath) onSharePath(activeSharePath);
      },
      "toggle-about": () => mutateWb(toggleAbout),
      // Unlike the rail button, the command takes focus to the tree.
      "show-explorer": () => {
        flushSync(() => mutateWb((state) => showView(state, "explorer")));
        document.querySelector<HTMLElement>('[role="tree"] [tabindex="0"]')?.focus();
      },
      "show-chats": openChatsTab,
      "show-search": () => {
        if (wbRef.current.sidebarVisible && wbRef.current.activeView === "search") {
          const input = document.querySelector<HTMLInputElement>('[data-testid="search-input"]');
          input?.focus();
          input?.select();
          return;
        }
        mutateWb((state) => showView(state, "search"));
      },
      "show-graph": openGraphTab,
      "show-history": openHistoryView,
      "show-sharing": openSharingView,
      "open-home": openHomeTab,
      "open-versions": openVersionsTab,
      "connect-cloud": openCloud,
      settings: () => openSettings(),
      "settings-appearance": () => openSettings("appearance"),
      "settings-agents": () => openSettings("agents"),
      "check-updates": () => void runDesktopUpdate("check"),
      "download-update": () => void runDesktopUpdate("download"),
      "install-update": () => void runDesktopUpdate("install"),
      "whats-new": () => openVirtualTab(WHATS_NEW_TAB_PATH),
      "toggle-theme": toggleTheme,
      "zoom-in": () => void stepZoom("in"),
      "zoom-out": () => void stepZoom("out"),
      "zoom-reset": () => void stepZoom("reset"),
      ...Object.fromEntries(
        pinnedApps.map(
          (app) => [pinnedAppCommandId(app.root), () => openAppTab(app.root)] as const,
        ),
      ),
    }),
    [
      commandContext,
      activeSharePath,
      onSharePath,
      toggleSidePanel,
      createUntitledDrawing,
      openNewApp,
      openWorkspaceFolder,
      closeActiveTab,
      closeAllTabs,
      reopenClosedTab,
      showAdjacentTab,
      importFiles,
      mutateWb,
      openNewPage,
      requestExplorerFolder,
      runDesktopUpdate,
      openCloud,
      openEditorGroupRight,
      openSettings,
      openChatsTab,
      openGraphTab,
      openHistoryView,
      openSharingView,
      openHomeTab,
      openVersionsTab,
      openAppTab,
      exportWorkspace,
      stepZoom,
      focusWorkbenchEditorGroup,
      toggleSource,
    ],
  );
  const [recentCommands, setRecentCommands] = useState<readonly CommandId[]>([]);
  const runCommand = useCallback(
    (id: CommandId, fromPalette = false) => {
      if (!openingCoverShown.current || COMMANDS_RUN_UNDER_COVER.has(id)) {
        commandHandlers[id]();
        if (fromPalette)
          setRecentCommands((recent) =>
            [id, ...recent.filter((other) => other !== id)].slice(0, 5),
          );
      } else if (!COMMANDS_DROPPED_UNDER_COVER.has(id)) heldCommands.current.push(id);
    },
    [commandHandlers],
  );
  const commands = useMemo<Command[]>(() => {
    const platform = bridge().platform;
    return paletteCommandRows(commandContext).map((row) => ({
      id: row.id,
      label: row.label,
      group: row.group,
      keywords: row.keywords,
      icon: renderCommandIcon(row.icon),
      shortcut: Object.hasOwn(SHORTCUTS, row.id)
        ? shortcutText(row.id as ShortcutId, platform)
        : undefined,
      run: () => runCommand(row.id, true),
    }));
  }, [commandContext, runCommand]);
  // The start surface's tiles: each kind's existing create action, where the
  // workspace allows it.
  const createsApps = isCommandAvailable("new-app", commandContext);
  const startActions = useMemo(
    () => ({
      ...(createsApps ? { app: commandHandlers["new-app"] } : {}),
      ...(isCommandAvailable("new-file", commandContext)
        ? { markdown: commandHandlers["new-file"] }
        : {}),
      ...(isCommandAvailable("new-collection", commandContext)
        ? { collection: commandHandlers["new-collection"] }
        : {}),
      ...(isCommandAvailable("new-drawing", commandContext)
        ? { drawing: createUntitledDrawing }
        : {}),
    }),
    [commandContext, commandHandlers, createUntitledDrawing, createsApps],
  );
  const { value: islandOffered } = useWorkspaceQuery(workspaceSession, {
    key: `workshop-island:${workspaceIsReady}:${isShareView}:${sharesRevision}`,
    manual: !workspaceIsReady || isShareView,
    load: () => bridge().workshopIslandOffered({ workspaceId }),
  });
  const addIsland = useCallback(
    async function addIsland() {
      if (workspaceAdmission.superseded || workspaceStoppedRef.current) return;
      try {
        await bridge().addWorkshopIsland({ workspaceId });
        if (!workspaceAdmission.superseded)
          setSeededApp({ root: ISLAND_APP_ROOT, open: true, review: false, approving: true });
      } catch (error) {
        if (!workspaceAdmission.superseded)
          reportShellError("dohc could not add Workshop Island.", error, () => void addIsland());
      }
    },
    [reportShellError, workspaceAdmission, workspaceId],
  );
  // The sidebar reads the list, not the lookup, so a refresh's pending
  // lookup does not render the Explorer.
  const { state: appsState, retry: retryApps } = workspaceApps;
  const explorerApps = useMemo<ExplorerApps>(
    () => ({
      state: appsState,
      retry: retryApps,
      pinnedApps: pinnedRoots,
      pinnedAppDetails: pinnedApps,
      onSetPinned: setAppPinned,
      onNewApp: createsApps ? openNewApp : undefined,
      onAddWorkshopIsland: islandOffered ? addIsland : undefined,
      islandUpdate: !!islandUpdate,
    }),
    [
      addIsland,
      islandUpdate,
      openNewApp,
      createsApps,
      islandOffered,
      pinnedApps,
      pinnedRoots,
      setAppPinned,
      appsState,
      retryApps,
    ],
  );
  const resolveDroppedPaths = useCallback(
    (dropped: File[]) => bridge().getDroppedFilePaths(dropped),
    [],
  );
  // Files dropped on the start surface land at the workspace root.
  const importDroppedFiles = useCallback(
    (dropped: File[]) => {
      const paths = resolveDroppedPaths(dropped);
      if (paths.length > 0) void importFiles("start-surface", paths);
    },
    [importFiles, resolveDroppedPaths],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // A stopped workspace answers no workspace shortcut.
      if (workspaceStoppedRef.current) return;
      const platform = bridge().platform;
      // A page's view takes its own Ctrl+/. An HTML file's takes it while
      // focus is in that view; from anywhere else it arrives here.
      if (
        commandContext.activeDocumentKind === "html" &&
        !event.repeat &&
        !event.isComposing &&
        !event.defaultPrevented &&
        matchesShortcut(event, "toggle-markdown-source", platform)
      ) {
        if (hasBlockingModal()) return;
        event.preventDefault();
        runCommand("toggle-markdown-source");
        return;
      }
      // Ctrl+F that no view took: the active page's find, even from its title
      // or the tab strip, else the view's own search field, else Search.
      if (
        !event.repeat &&
        !event.isComposing &&
        !event.defaultPrevented &&
        matchesShortcut(event, "editor-find", platform)
      ) {
        if (hasBlockingModal()) return;
        event.preventDefault();
        const group = document.querySelector(
          `[data-editor-group-id="${CSS.escape(wbRef.current.activeEditorGroup)}"]`,
        );
        const page =
          commandContext.activeDocumentKind === "markdown"
            ? group?.querySelector(".dohc-tiptap-editor")
            : null;
        const field = group?.querySelector<HTMLInputElement>('[role="search"] input:enabled');
        if (page) sendToFocusedEditor("editor-find", page);
        else if (field) {
          field.focus();
          field.select();
        } else runCommand("show-search");
        return;
      }
      // ⌘Z or ⇧⌘Z that no view took, with focus on a group's tabs or the
      // group itself: the page the group shows.
      if (!event.isComposing && !event.defaultPrevented) {
        const command = matchesShortcut(event, "editor-undo", platform)
          ? "undo"
          : matchesShortcut(event, "editor-redo", platform)
            ? "redo"
            : null;
        if (command && !hasBlockingModal() && forwardEditHistory(command, event.target)) {
          event.preventDefault();
          return;
        }
      }
      // Typing matches no chord, so a keystroke never pays for the page-wide
      // modal query, which grows with a long note's elements.
      const chord = matchShellShortcutChord(event, platform);
      if (!chord) return;
      const blockingModal = hasBlockingModal();
      const command = blockingModal ? chord : matchShellShortcut(event, platform);
      if (!command) return;
      // A modal owns the keyboard while it is visible. Native/main-owned
      // shortcuts such as Close Window and zoom never reach this listener,
      // so they continue to work over a modal.
      if (blockingModal) {
        // Consume the chord before macOS can route it through the menu.
        // Text inputs keep native undo.
        if (command !== "history-restore-undo" && platform === "darwin") event.preventDefault();
        return;
      }
      if (command === "settings") {
        event.preventDefault();
        openSettings();
        return;
      }
      if (command === "history-restore-undo") {
        const activeUndo = undoForEditor(wbRef.current.activeEditorGroup);
        if (activeUndo?.acceptsEvent(event)) {
          event.preventDefault();
          void activeUndo
            .run()
            .catch((error) =>
              reportShellError("dohc could not undo the last History restore.", error),
            );
        }
        return;
      }
      // Editors see the key first. preventDefault keeps the macOS native
      // fallback from dispatching the same command a second time.
      event.preventDefault();
      if (command === "command-palette") setDialog("palette", (open) => (open ? null : true));
      else if (command === "quick-open") setDialog("quickOpen", (open) => (open ? null : true));
      else if (isCommandAvailable(command, commandContext)) runCommand(command);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setDialog, commandContext, runCommand, openSettings, reportShellError, undoForEditor]);

  // Edit > Undo or Redo that no surface took, with focus on a group's tabs or
  // the group itself, goes to the page the group shows. Else Undo undoes a
  // History restore, as ⌘Z does.
  useEffect(() => {
    const onRedo = (event: Event) => {
      if (event.defaultPrevented || workspaceStoppedRef.current || hasBlockingModal()) return;
      if (forwardEditHistory("redo", event.target)) event.preventDefault();
    };
    const onUndo = (event: Event) => {
      if (event.defaultPrevented || workspaceStoppedRef.current || hasBlockingModal()) return;
      if (forwardEditHistory("undo", event.target)) {
        event.preventDefault();
        return;
      }
      const activeUndo = undoForEditor(wbRef.current.activeEditorGroup);
      if (!activeUndo?.acceptsEvent(event)) return;
      event.preventDefault();
      void activeUndo
        .run()
        .catch((error) => reportShellError("dohc could not undo the last History restore.", error));
    };
    window.addEventListener(EDIT_HISTORY_EVENTS.undo, onUndo);
    window.addEventListener(EDIT_HISTORY_EVENTS.redo, onRedo);
    return () => {
      window.removeEventListener(EDIT_HISTORY_EVENTS.undo, onUndo);
      window.removeEventListener(EDIT_HISTORY_EVENTS.redo, onRedo);
    };
  }, [reportShellError, undoForEditor]);

  useEffect(() => {
    return bridge().onMenuCommand((command) => {
      countInput();
      // A stopped workspace answers only the menu commands that need no
      // workspace, as a window without the workspace shell does. On macOS a
      // shortcut the keydown listener leaves alone arrives here.
      if (
        workspaceStoppedRef.current &&
        command !== "check-updates" &&
        command !== "install-update" &&
        command !== "toggle-theme"
      )
        return;
      // App-menu commands originate outside the modal; only keydown is guarded.
      if (isEditorMenuCommand(command)) sendToFocusedEditor(command);
      // Main forwards Show or hide source from a focused visual frame, whose
      // group may not be the active one; a modal over it takes the key.
      else if (command === "toggle-markdown-source") {
        if (!hasBlockingModal()) runCommand(command);
      } else if (command === "command-palette") setDialog("palette", true);
      else if (isCommandAvailable(command, commandContext)) runCommand(command);
    });
  }, [setDialog, commandContext, runCommand]);

  // Received workspaces refresh on open and on demand; ended copies stay local.
  // The relay-derived generic chat fact selects the Comment banner's next
  // step. It does not grant a desktop write: every received share's Chats are
  // read-only because the store cannot prove per-row delivery.
  const shareViewHasIndependentChat =
    !shareViewDamaged &&
    !shareViewEnded &&
    shareAccess === "comment" &&
    shareView?.genericChatWritable === true;
  const shareGranterName = shareSenderLabel(shareView?.sharerName, shareView?.granterEmail);
  // The sender as Sharing's row names them: their name alone when they have one.
  const shareSenderNames = shareSenderParts(shareView?.sharerName, shareView?.granterEmail);
  const shareSenderShort = shareSenderNames.displayName ?? shareSenderNames.full;
  const shareBannerText = !shareView
    ? ""
    : shareViewEnded
      ? membershipView
        ? "Your membership ended. This copy stays on this computer, and your direct messages stay open. Ask the owner to invite you again to keep working in it."
        : `This share was ended${shareView.granterEmail ? ` by ${shareView.granterEmail}` : ""}. Your copy stays readable but will not update anymore.`
      : shareViewDamaged
        ? !shareView.recipientUserId || needsReopenFor === shareView
          ? "This share must be reopened. In Manage workspaces, choose Remove from list on its row, then open the share code again. Its folder stays."
          : "dohc cannot read what this share grants. Open the share again to restore it."
        : membershipView
          ? ""
          : shareViewWritable
            ? `Shared view from ${shareGranterName}. Pages save as you type. Other files need Send changes.`
            : shareViewHasIndependentChat
              ? `Shared view from ${shareGranterName}. Files and Chats are read-only here. Ask ${shareGranterName} where to continue the conversation.`
              : shareAccess === "comment"
                ? `Shared view from ${shareGranterName}. Files are read-only here. Continue commenting in the browser where you opened the link.`
                : `Shared view from ${shareGranterName}, read-only. Ask ${shareView.granterEmail ?? "the owner"} for changes.`;
  const [shareRefreshing, setShareRefreshing] = useState(false);
  const [shareContentEpoch, setShareContentEpoch] = useState(0);
  const [shareExclusions, setShareExclusions] = useState<{
    workspaceId: string;
    paths: UnjournalableSharePath[];
  } | null>(null);
  const shareExcludedPaths =
    shareExclusions?.workspaceId === workspaceId ? shareExclusions.paths : [];
  const shareRefreshToken = useRef(0);
  // Ops this share's pulls skipped, read from the RECORD, not from the last
  // refresh. The skip is durable — the cursor committed past those ops — so a
  // later quiet refresh must not clear the warning while the content is still
  // missing, and a restart must not either.
  //
  // The record is re-read after every refresh rather than taken from the boot
  // snapshot in props: the recorder writes during the pull, so a refusal that
  // happens while this shell is mounted would otherwise wait for a remount.
  // Latest-wins token, the same guard reloadShareMounts uses.
  const bootSkipped = props.workspace.shareView?.skippedOps ?? null;
  const [shareSkipped, setShareSkipped] = useState(
    hasUnacknowledgedShareSkips(bootSkipped) ? bootSkipped : null,
  );
  const shareSkippedToken = useRef(0);
  const reloadShareSkipped = useCallback(async () => {
    if (workspaceAdmission.superseded) return;
    const token = ++shareSkippedToken.current;
    const workspaces = await props.refreshWorkspaceRegistry();
    if (workspaceAdmission.superseded || token !== shareSkippedToken.current) return;
    const entry = workspaces.find((candidate) => candidate.workspaceId === workspaceId);
    const skipped = entry?.shareView?.skippedOps ?? null;
    // Only what the user has not seen. Acknowledging hides the warning
    // without deleting the record, so this reads the marker rather than the
    // record's presence.
    setShareSkipped(hasUnacknowledgedShareSkips(skipped) ? skipped : null);
  }, [props.refreshWorkspaceRegistry, workspaceId, workspaceAdmission]);
  const {
    automationHolds,
    automationHoldsUnreadable,
    allowAutomationHold,
    resetAutomationHolds,
    revealAutomationHolds,
    automationStops,
    dismissAutomationStops,
  } = useAutomationHolds(
    workspaceId,
    workspaceIsReady,
    reportShellError,
    serverHoldNoticesKey(props.sentNotices?.notices, workspaceId),
  );
  const crashReportNotice = useCrashReport({
    reportError: reportShellError,
    showSuccess: showSuccessNotice,
  });
  // The person learns about reports before any leaves. The notice is about
  // this computer, not the workspace, so any open window shows it.
  const reportsNoticeRow = shellErrors.find((error) => error.kind === "reports");
  const reportsNoticeShown = useReportsNotice({
    workspaceId,
    privacy: props.userSettings?.settings.privacy ?? null,
    notice: reportsNoticeRow?.reports
      ? { id: reportsNoticeRow.id, reports: reportsNoticeRow.reports }
      : null,
    show: (reports) => showReportsNotice(reports, () => openSettings("privacy")),
  });

  const refreshShareView = useCallback(
    (trigger: ShareViewRefreshTrigger = "manual"): Promise<ShareViewRefresh> => {
      // A held pull waits at the relay for up to 25 s, so it runs beside other
      // refreshes instead of making them wait. The access hook runs one at a time.
      const held = trigger === "held";
      const active = held ? null : shareRefreshFlight.current;
      if (active?.admission === workspaceAdmission) {
        if (trigger !== active.trigger) {
          active.followUp ??= active.promise
            .catch(() => "stale" as const)
            .then(() =>
              workspaceAdmission.superseded ? "stale" : refreshShareViewRef.current(trigger),
            );
          return active.followUp;
        }
        return active.promise;
      }
      const refresh = async (): Promise<ShareViewRefresh> => {
        const background = trigger !== "manual";
        if (!shareView) return "current";
        if (!workspaceIsReady || workspaceAdmission.superseded || shareViewDamaged) return "stale";
        if (shareViewEnded) return "ended";
        const token = held ? null : ++shareRefreshToken.current;
        const isCurrent = () =>
          !workspaceAdmission.superseded && (token === null || token === shareRefreshToken.current);
        let readShareRecords = !background;
        let probeFailure = false;
        const retry = () => {
          if (!workspaceAdmission.superseded) void refreshShareViewRef.current();
        };
        if (!background) setShareRefreshing(true);
        const repaintAfterChange = async () => {
          await refreshFiles();
          if (!isCurrent()) return;
          setShareContentEpoch((epoch) => epoch + 1);
        };
        const bestEffortRepaint = async () => {
          try {
            await repaintAfterChange();
          } catch (repaintError) {
            console.error("[desktop] repaint after shared-view refresh failed:", repaintError);
          }
        };
        try {
          const outcome = await bridge().refreshSharedView({ workspaceId, trigger });
          if (!isCurrent()) return "stale";
          readShareRecords = !outcome.probed;
          if ((!background && !outcome.ok) || (outcome.ok && outcome.refusedOps > 0))
            void checkShareAccess();
          if (!outcome.ok) {
            probeFailure = outcome.probed === true;
            if (outcome.changedPaths > 0) await bestEffortRepaint();
            if (!isCurrent()) return "stale";
            if (outcome.collisionRecordQuarantined) {
              reportShellFailure({ message: collisionRecordSetAsideMessage(), tone: "warning" });
            }
            if (outcome.errorKind === "collision-record") {
              // The record keeps the person's own files apart while dohc can't
              // read it, so its row has no ×. The next refresh that completes
              // ends it. A background refusal toasts only when the row is new.
              reportShellFailure({
                message: outcome.errorMessage,
                ...(outcome.errorCause
                  ? { details: [["Cause", outcome.errorCause] as const] }
                  : {}),
                retry: retryRefusedSharedView,
                noDismiss: true,
                kind: "share-collision-record",
                identity: SHARE_COLLISION_RECORD_ROW,
                repeat: background,
              });
              return "stale";
            }
            if (outcome.editingNotReady) {
              if (
                shareViewRef.current?.editingNotReady &&
                !shareViewEndedRef.current &&
                !shareViewWritableRef.current
              )
                reportShareEditingNotReady(background);
              return "stale";
            }
            if (background)
              throw Object.assign(new Error(outcome.errorMessage), {
                errorKind: outcome.errorKind,
              });
            reportShareRefreshFailureRef.current(
              Object.assign(new Error(outcome.errorMessage), { errorKind: outcome.errorKind }),
              retry,
              () =>
                reportShellError(
                  "dohc could not refresh the shared view.",
                  new Error(`dohc could not refresh the shared view. ${outcome.errorMessage}`),
                  retry,
                ),
            );
            return "stale";
          }
          if (outcome.probed)
            return outcome.levelChanged ? "level-changed" : outcome.held ? "held" : "current";
          clearIdentity(SHARE_COLLISION_RECORD_ROW);
          if (!shareViewRef.current?.editingNotReady) clearIdentity(SHARE_EDITING_NOT_READY_ROW);
          if (outcome.collisionRecordQuarantined) {
            reportShellFailure({ message: collisionRecordSetAsideMessage(), tone: "warning" });
          }
          if (outcome.status === "ended") {
            shareViewEndedRef.current = true;
            shareViewWritableRef.current = false;
            shareWriteRefusalRef.current = shareEndedRefusal;
            setCollectionFieldWriteAccess(workspaceId, shareWriteRefusalRef.current);
            setShareExclusions({ workspaceId, paths: [] });
            setEndedFor(shareViewRef.current);
          } else {
            setShareExclusions({ workspaceId, paths: outcome.unjournalablePaths });
          }
          // A live session already shows what the pull wrote, and reopening it
          // drops what the person types while it reconnects.
          if (outcome.shownLive) await refreshFiles();
          else if (outcome.changedPaths > 0) await repaintAfterChange();
          if (!isCurrent()) return "stale";
          return outcome.status === "ended"
            ? "ended"
            : outcome.held
              ? "held"
              : background && outcome.changedPaths > 0
                ? "changed"
                : "current";
        } catch (error) {
          if (!isCurrent()) return "stale";
          if (background) {
            readShareRecords = false;
            if (probeFailure) throw error;
          }
          if (!background) void checkShareAccess();
          // A store only a newer dohc opens stops the whole workspace, and the
          // stop state already says so. A toast would repeat it.
          const status = await bridge()
            .getSyncStatus({ workspaceId })
            .catch(() => null);
          if (!isCurrent()) return "stale";
          if (
            status?.engineStoreRefused != null &&
            engineStoreRefusalRecovery(status.engineStoreRefused) === "update"
          ) {
            return "stale";
          }
          if (background) throw error;
          reportShareRefreshFailureRef.current(error, retry, () =>
            reportShellError("dohc could not refresh the shared view.", error, retry),
          );
          return "stale";
        } finally {
          // After the listing and after a FAILURE, deliberately. Refusals are
          // recorded page by page before each cursor commit, so a refresh that
          // died on a later page still left durable evidence behind — reading it
          // only on the success path would keep that invisible until a lucky
          // refresh or a remount. Start this after the listing, but do not let a
          // slow registry read keep the Refresh control disabled.
          if (isCurrent()) {
            if (!background) {
              setShareRefreshing(false);
            }
            if (readShareRecords) void reloadShareSkipped().catch(() => undefined);
          }
        }
      };
      if (held) return refresh();
      const promise = refresh().finally(() => {
        if (shareRefreshFlight.current?.promise === promise) shareRefreshFlight.current = null;
      });
      shareRefreshFlight.current = { admission: workspaceAdmission, promise, trigger };
      return promise;
    },
    [
      shareView,
      shareViewEnded,
      shareViewDamaged,
      workspaceId,
      workspaceIsReady,
      workspaceAdmission,
      reloadShareSkipped,
    ],
  );
  refreshShareViewRef.current = refreshShareView;
  const refreshAfterLiveReadOnly = useCallback(() => {
    pendingLiveReadOnlyCheckRef.current = workspaceId;
    void refreshShareViewRef.current().then(async (pulled) => {
      if (pulled === "ended") {
        if (pendingLiveReadOnlyCheckRef.current === workspaceId)
          pendingLiveReadOnlyCheckRef.current = null;
        return;
      }
      if (pulled !== "current" && pulled !== "changed") return;
      const checked = await checkShareAccessRef.current();
      if (checked.relayStatesMore) void refreshShareViewRef.current("manual");
    });
  }, [workspaceId]);

  // ---- The recipient's own submitted changes ----
  // A submission exists only from Send changes: there is no draft at the
  // relay, so this reads what was sent, never what is unsent.
  const [myShareChange, setMyShareChange] = useState<MyShareChangeRow | null>(null);
  const [shareChangesSubmitting, setShareChangesSubmitting] = useState(false);
  // Set by a submit that found nothing to send. Cleared by the next submit,
  // so the line never outlives the click it answers.
  const [shareChangesEmpty, setShareChangesEmpty] = useState(false);
  // What the last submit left behind: files an edit put outside the shared
  // paths, and whether the bound held changes back for the next submit. Null
  // when the last submit took everything, which is the ordinary case.
  const [shareChangesSkipped, setShareChangesSkipped] = useState<{
    outsideShare: number;
    morePending: boolean;
  } | null>(null);
  // Latest-wins token, the same guard reloadShareSkipped uses: an answer for
  // one workspace must never repaint another.
  const myShareChangeToken = useRef(0);
  // Returns the token IT took. A caller that reloads mid-flight has to know
  // that number: this read advances the shared counter, so a caller still
  // comparing the token it started with would find it stale and skip its own
  // cleanup for ever.
  const reloadMyShareChanges = useCallback(async (): Promise<number> => {
    const token = ++myShareChangeToken.current;
    const result = await bridge().listMyShareChanges({ workspaceId });
    if (token !== myShareChangeToken.current) return token;
    // The newest submission is the one the surface speaks for; older ones are
    // settled history the granter's side already accounts for.
    setMyShareChange(
      result.proposals.reduce<MyShareChangeRow | null>(
        (newest, candidate) =>
          newest !== null && newest.createdAtMs >= candidate.createdAtMs ? newest : candidate,
        null,
      ),
    );
    return token;
  }, [workspaceId]);
  useEffect(() => {
    setMyShareChange(null);
    setShareChangesEmpty(false);
    setShareChangesSkipped(null);
    // Read for any share view, not only one that can still send: changes
    // already sent stay withdrawable after a downgrade, and a surface that
    // stopped reading them would hide the only way back.
    // Main refuses the read until it has opened the view in this window.
    if (!shareView || !workspaceIsReady) return;
    void reloadMyShareChanges().catch(() => undefined);
  }, [!!shareView, workspaceIsReady, reloadMyShareChanges]);
  // Read at call time: a direct-write notice keeps the callback it was shown
  // with, and one shown before readiness must still send after it.
  const workspaceIsReadyRef = useRef(workspaceIsReady);
  workspaceIsReadyRef.current = workspaceIsReady;
  const sendShareChanges = useCallback(async () => {
    if (workspaceAdmission.superseded) return;
    if (!shareViewWritableRef.current) {
      const message = shareWriteRefusalRef.current;
      reportShellError(message, new Error(message));
      return;
    }
    // Readiness takes a fresh list token, so a submit started before it could
    // never clear its own Sending state.
    if (!workspaceIsReadyRef.current) return;
    const token = myShareChangeToken.current;
    // The newest token this call owns. The reload below takes a fresh one, and
    // the cleanup has to compare against that — comparing against the token
    // this call started with finds it stale every time and leaves the control
    // reading "Sending…" for ever.
    let owned = token;
    setShareChangesSubmitting(true);
    const bestEffortRepaint = async () => {
      try {
        await refreshFiles();
        if (workspaceAdmission.superseded || token !== myShareChangeToken.current) return;
        advanceReopenKey(workspaceId);
      } catch (repaintError) {
        console.error("[desktop] repaint after send changes failed:", repaintError);
      }
    };
    try {
      const result = await bridge().submitShareChanges({ workspaceId });
      if (workspaceAdmission.superseded || token !== myShareChangeToken.current) return;
      if (!result.ok) {
        if (result.capturedLocalChanges > 0) await bestEffortRepaint();
        if (workspaceAdmission.superseded || token !== myShareChangeToken.current) return;
        reportShellError("dohc could not send your changes.", new Error(result.errorMessage));
        return;
      }
      if (result.capturedLocalChanges > 0) await bestEffortRepaint();
      if (workspaceAdmission.superseded || token !== myShareChangeToken.current) return;
      setShareChangesEmpty(result.submitted === 0);
      setShareChangesSkipped(
        result.skippedOutsideShare > 0 || result.morePending
          ? {
              outsideShare: result.skippedOutsideShare,
              morePending: result.morePending,
            }
          : null,
      );
      if (!workspaceAdmission.superseded) void checkShareAccess.pull();
      owned = await reloadMyShareChanges();
    } catch (error) {
      if (workspaceAdmission.superseded) return;
      void checkShareAccess();
      reportShellError("dohc could not send your changes.", error);
    } finally {
      if (!workspaceAdmission.superseded && owned === myShareChangeToken.current)
        setShareChangesSubmitting(false);
    }
  }, [workspaceId, workspaceAdmission, reloadMyShareChanges]);
  useShareDirectWrites({
    workspaceId,
    sharedView: !!shareView,
    membership: membershipView,
    workspaceName: workspaceName(props.workspace),
    enabled: shareLevelWritable,
    otherAccount,
    ready: workspaceIsReady,
    ownerName: shareGranterName,
    refreshShareView,
    checkShareAccess: async () => {
      if (shareViewEnded) return "ended";
      if (shareAccess && shareAccess !== "edit") return "changed";
      const result = await checkShareAccess();
      return result.status === "unverified" || result.status === "needs-reopen"
        ? "stale"
        : result.status === "current" && result.access !== "edit"
          ? "changed"
          : result.status;
    },
    sendShareChanges,
    showNotice: showDirectWriteNotice,
  });
  const withdrawShareChanges = useCallback(
    async (proposalId: string) => {
      const token = myShareChangeToken.current;
      let owned = token;
      setShareChangesSubmitting(true);
      try {
        await bridge().withdrawShareChanges({ workspaceId, proposalId });
        if (token !== myShareChangeToken.current) return;
        // Taking the changes back retires what the last submit reported about
        // them. Leaving those lines up would describe a submission that is no
        // longer out there.
        setShareChangesEmpty(false);
        setShareChangesSkipped(null);
        owned = await reloadMyShareChanges();
      } catch (error) {
        reportShellError("dohc could not take your changes back.", error);
      } finally {
        if (owned === myShareChangeToken.current) setShareChangesSubmitting(false);
      }
    },
    [workspaceId, reloadMyShareChanges],
  );

  // ---- The granter's side of the same lane ----
  // Changes recipients sent to this workspace. One notice per submission, and
  // the review dialog each notice opens.
  const [shareProposals, setShareProposals] = useState<readonly ShareProposalRow[]>([]);
  const setReviewProposalId = useCallback(
    (proposalId: string | null) => setDialog("proposalReview", proposalId),
    [setDialog],
  );
  const shareProposalsToken = useRef(0);
  const reloadShareProposals = useCallback(async () => {
    const token = ++shareProposalsToken.current;
    const result = await bridge().listShareProposals({ workspaceId });
    if (token !== shareProposalsToken.current) return;
    setShareProposals(result.proposals);
  }, [workspaceId]);

  // Relay-side share state follows its shares while the workspace is open:
  // one pull on open, then a slow poll. Manual refresh stays available in the
  // explorer context menu.
  //
  // Both sides of a share ride this one cadence. A recipient's mounts change
  // when the granter changes them, and a granter's waiting changes arrive at
  // the relay — and neither reaches this machine as workspace activity,
  // because a proposal is deliberately not in anyone's log. A
  // timer of its own would poll the same relay twice on two schedules.
  //
  // A share view holds someone else's files, so it is never the granter who
  // decides about them.
  const pollsShareMounts = mountCount > 0;
  const pollsShareProposals = !shareView;
  useEffect(() => {
    if (!workspaceIsReady || (!pollsShareMounts && !pollsShareProposals)) return;
    const pull = () => {
      if (pollsShareMounts) void refreshShareMounts();
      if (pollsShareProposals) void reloadShareProposals().catch(() => undefined);
    };
    pull();
    const timer = setInterval(pull, SHARE_RELAY_POLL_MS);
    return () => clearInterval(timer);
  }, [
    pollsShareMounts,
    pollsShareProposals,
    refreshShareMounts,
    reloadShareProposals,
    workspaceIsReady,
  ]);
  // Where a Notices row goes: the one place a target becomes navigation.
  // A lookup that answers after this window left the workspace, or after
  // `signal` aborted, opens nothing. Resolves to a sentence for the row
  // when what it names is gone; a failed lookup throws.
  const presentPathsRef = useRef(fileIndex.presentPaths);
  presentPathsRef.current = fileIndex.presentPaths;
  const openNoticeTarget = useCallback(
    async (target: NoticeTarget, signal: AbortSignal): Promise<string | null> => {
      const owner = workspaceId;
      switch (target.to) {
        case "file": {
          // Only a listing can say a file is gone, and one read before the
          // file arrived would say so wrongly, so a miss reads it again.
          if (hasCommittedListing() && !presentPathsRef.current.has(target.path)) {
            const fresh = await refreshFiles().catch(() => null);
            if (signal.aborted) return null;
            if (fresh && !fresh.files.some((file) => file.path === target.path))
              return FILE_NOT_FOUND_NOTE;
          }
          openFile(target.path);
          return null;
        }
        case "folder":
          showPathInExplorer(target.path, true);
          return null;
        case "chat": {
          const place = await findNoticeChat(owner, target);
          if (signal.aborted) return null;
          if (place === null) return CHAT_NOT_FOUND_NOTE;
          if (place.open === "file") openFileChatInPanel(place.thread, place.focusMessageId);
          else openChatsNavInTab(place.nav);
          return null;
        }
        case "chat-channel": {
          const place = await findNoticeChannel(owner, target.channel);
          if (signal.aborted) return null;
          if (place === null) return CHAT_NOT_FOUND_NOTE;
          if (place.open === "chats") openChatsNavInTab(place.nav);
          return null;
        }
        case "collection":
          openCollectionTab(target.path);
          return null;
        case "chats-invitation":
          openChatsInvitation({ shareId: target.shareId, inputs: target.inputs });
          return null;
        case "direct":
          openChatsNavInTab({ level: "direct", conversationId: target.conversationId });
          return null;
        case "automation":
          return openAutomation(target.automation, target.run ?? null, null, false, signal);
        case "automation-controls":
          return openAutomationControls(target.automation, {
            sharedFile: target.sharedFile,
            signal,
          });
        case "share-changes":
          setReviewProposalId(target.proposalId);
          return null;
        case "sharing-declined":
          openSharingDeclined(target.versionId, target.objectId);
          return null;
        case "history":
          openHistoryView();
          return null;
        case "history-change":
          openCaptureRecovery(target.moment, target.path);
          return null;
        case "live-documents":
          openLiveDocuments(target.reveal ?? null);
          return null;
        case "conflicts":
          setDialog("conflictReview", true);
          return null;
        case "sync-settings":
          openSettings("cloud");
          return null;
        case "server-connection":
          openCloud();
          return null;
        case "privacy-settings":
          privacySettingsAction.run();
          return null;
        case "agents-settings":
          openAgentSettings(target.agent);
          return null;
      }
    },
    [
      setDialog,
      hasCommittedListing,
      refreshFiles,
      openAgentSettings,
      openAutomation,
      openAutomationControls,
      openCaptureRecovery,
      openChatsInvitation,
      openChatsNavInTab,
      openCloud,
      openCollectionTab,
      openFile,
      openFileChatInPanel,
      openHistoryView,
      openLiveDocuments,
      openSettings,
      openSharingDeclined,
      privacySettingsAction,
      showPathInExplorer,
      workspaceId,
    ],
  );
  // A row's open whose lookup failed says so with Try again, which opens
  // again; a sentence for the row comes back as a notice of its own.
  const openNoticeRowTarget = useCallback(
    (target: NoticeTarget, signal: AbortSignal): Promise<string | null> =>
      openNoticeTarget(target, signal).catch((error: unknown) => {
        const retry = () => {
          void openNoticeRowTarget(target, new AbortController().signal).then((note) => {
            if (note !== null) reportShellError(note, new Error(note), null);
          });
        };
        if (!signal.aborted) reportShellError(targetLookupFailedNote(target), error, retry);
        return null;
      }),
    [openNoticeTarget, reportShellError],
  );
  // What a notice's Open asked of this workspace when it switched here, once
  // the saved layout applied, so the layout cannot replace it. A newer open
  // cancels an older one still looking up its target.
  const pendingOpenLookup = useRef<AbortController | null>(null);
  useEffect(() => {
    if (pendingOpen === null) return;
    setPendingOpen(null);
    pendingOpenLookup.current?.abort();
    const lookup = new AbortController();
    pendingOpenLookup.current = lookup;
    void openNoticeRowTarget(pendingOpen, lookup.signal).then((note) => {
      if (note !== null) reportShellError(note, new Error(note), null);
    });
  }, [openNoticeRowTarget, pendingOpen, reportShellError]);
  const keptTyping = useKeptTyping({ reportFailure: reportShellFailure, clearIdentity });
  const { retryDialog: sentNoticeRetryDialog, ...sentNoticeProps } = useSentNoticeProps({
    sentNotices: props.sentNotices,
    workspaceId,
    workspaces: props.workspaces,
    openTarget: openNoticeTarget,
    onSwitchWorkspace: props.onSwitchWorkspace,
    onOpenShare: setOpenShare,
    reportShellError,
    clearShellError: clearIdentity,
    reportShellFailure,
    keptTyping,
  });
  const shareChangeNotices = useMemo(
    () =>
      shareProposals.map((proposal) => ({
        proposalId: proposal.proposalId,
        sender: proposerName(proposal),
      })),
    [shareProposals],
  );

  // One history timeline element, rendered by the side panel's History view
  // and the history tab. The engine page state is root-owned (never a
  // second subscription). A workspace with no history source gets a
  // placeholder instead of an empty list, and what that placeholder claims
  // comes from main's status or, for a shared view, the registry capability
  // and the share's live state. It never comes from the renderer's own
  // capability read.
  const historyOffCopy = historyOffPlaceholderCopy(syncStatus);
  // History stopped recording, so the panel says so in place of taking in changes.
  const historyPaused = isHistoryPaused(syncStatus);
  const historyPausedRef = useRef(historyPaused);
  historyPausedRef.current = historyPaused;
  const agentRunUndoTarget = dialog.agentRunUndo ?? null;
  const canUndoAgentRun =
    !shareView && !historyPaused && !props.oldWindow && !syncStatus?.engineStoreRefused;
  const openAgentRunUndo = useCallback(
    (agentRunId: string, agentName: string | null) => {
      if (workspaceAdmission.superseded) return;
      setDialog("agentRunUndo", { agentRunId, kind: "agent-run", agentName });
    },
    [setDialog, workspaceAdmission],
  );
  const openRestoreBatchUndo = useCallback(
    (correlationId: string) => {
      if (workspaceAdmission.superseded) return;
      setDialog("agentRunUndo", {
        agentRunId: correlationId,
        kind: "restore-batch",
        agentName: null,
      });
    },
    [setDialog, workspaceAdmission],
  );
  const [agentRunUndoSettles, setAgentRunUndoSettles] = useState(0);
  useEffect(() => {
    if (!agentRunUndoTarget) return;
    const onSettled = () => setAgentRunUndoSettles((settles) => settles + 1);
    const stopTab = onTabSettled(onSettled);
    const stopPending = onPendingEditorDraftSettled(onSettled);
    return () => {
      stopTab();
      stopPending();
    };
  }, [agentRunUndoTarget, onTabSettled]);
  const agentRunUndoReviewPaths = useMemo(() => {
    if (!agentRunUndoTarget) return [];
    const dirtyFilePaths = [...unsettledPaths()].filter(
      (path) => !TAB_KINDS[parseTab(path)?.kind ?? "removed"].virtual,
    );
    return [
      ...new Set([
        ...dirtyFilePaths,
        ...pendingEditorDraftPaths(workspaceId),
        ...retainedCollectionFieldWritePaths(workspaceId),
        ...retainedOrphanedDraftPaths(workspaceId),
      ]),
    ];
  }, [agentRunUndoTarget, agentRunUndoSettles, unsettledPaths, workspaceId]);
  // The rail needs no capture-decision clause of its own, unlike the surfaces
  // that call on mount. Only `refreshHistory` and the open effect
  // commit a status, and both now answer after the decision, so a null status
  // is exactly the undecided window — and it lands in the branch below with
  // no page to show, which is already a load state. Adding the clause here
  // would render the same thing from a second place.
  const historyTimeline = historyReadable(syncStatus) ? (
    // The timeline renders only when a read ANSWERED. Flattening a
    // null page into an empty list told the user a workspace with real
    // history had no changes, whenever a read was in flight or had failed.
    engineHistory ? (
      <EngineHistoryView
        entries={engineHistory.entries}
        hasMore={engineHistory.nextCursor != null}
        loadingMore={engineHistoryLoadingMore}
        onLoadMore={() =>
          void loadMoreEngineHistory().catch((error) =>
            reportShellError("dohc could not load earlier History.", error),
          )
        }
        onOpenMoment={openMomentDiffTab}
        openMomentId={openMomentId}
        unavailableSources={engineHistory.unavailableSources}
        omittedSources={engineHistory.omittedSources}
        collections={historyCollections}
        onRetry={() =>
          void refreshHistory().catch((error) =>
            reportShellError("dohc could not refresh History.", error),
          )
        }
        onUndoAgentRun={canUndoAgentRun ? openAgentRunUndo : undefined}
        onUndoRestoreBatch={canUndoAgentRun ? openRestoreBatchUndo : undefined}
        paused={historyPaused}
        scope={activeHistoryScope}
        onClearScope={clearHistoryScope}
      />
    ) : engineHistoryReadState === "failed" && engineHistoryPolicyError ? (
      <HistoryHiddenState
        testId="history-policy-hidden"
        result={engineHistoryPolicyError}
        onOpenFile={openHistoryRulesFile}
        onRetry={() =>
          void refreshHistory().catch((error) =>
            reportShellError("dohc could not refresh History.", error),
          )
        }
      />
    ) : engineHistoryReadState === "updating" ? (
      // The next capture's activity reads again, so the line asks nothing.
      // It sits where the first row will, so the rows arrive under it.
      <div className="shrink-0 px-3">
        {historyPaused ? (
          <HistoryPaused testId="history-paused" className="h-7" />
        ) : (
          <HistoryUpdating testId="history-updating" className="h-7" />
        )}
      </div>
    ) : engineHistoryReadState === "failed" ? (
      // The same state its two siblings render — ChatsView and LinkedChats
      // both say a panel could not load beside a Try again — so it takes
      // their look, not the empty-state recipe next door. One line, and a
      // Next that works on this surface: the read this panel runs itself.
      <div
        data-testid="history-load-failed"
        className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center"
      >
        <span className="text-xs text-danger">dohc could not load this workspace's History.</span>
        <button
          type="button"
          onClick={() =>
            void refreshHistory().catch((error) =>
              reportShellError("dohc could not refresh History.", error),
            )
          }
          className="h-7 cursor-pointer rounded-md border border-line px-2 text-[12px] text-muted hover:bg-hover hover:text-ink"
        >
          Try again
        </button>
      </div>
    ) : null
  ) : (
    // One line, per the empty-state recipe (copy.md): what is missing plus
    // the next step this surface really has, chosen by the established cause.
    <div
      data-testid="history-off-placeholder"
      className="flex flex-1 items-center justify-center px-4 text-center"
    >
      <span className="text-sm text-muted">{historyOffCopy}</span>
    </div>
  );
  // Open-file refresh: history growth re-reads the active file. The floor
  // keeps the counter monotonic within the session even when the timeline is
  // dropped and re-fetched — a cache-buster that revisits a value can
  // suppress a needed re-read. A shared view has no history growth to
  // react to. (Max-tracking a ref during render is idempotent, so a
  // repeated render commits the same value.)
  const historyRefreshFloor = useRef(0);
  historyRefreshFloor.current = Math.max(historyRefreshFloor.current, latestMomentOrder + 1);
  const historyRefreshCounter = shareView ? 0 : historyRefreshFloor.current;
  // One identity per set of counts, so an open file's memo bails until one moves.
  const refreshCauses = useMemo(
    (): RefreshCauses => ({
      history: historyRefreshCounter,
      version: versionEpoch,
      mount: mountContentEpoch,
      share: shareContentEpoch,
      shareEditVerified: shareEditVerifiedEpoch,
    }),
    [
      historyRefreshCounter,
      versionEpoch,
      mountContentEpoch,
      shareContentEpoch,
      shareEditVerifiedEpoch,
    ],
  );
  // The Versions page also re-reads on a protected file's change, which
  // doesn't move the moment order the counter follows.
  const newestHistoryFile = engineHistory?.entries.find((entry) => entry.kind === "file");
  const versionsHistoryKey = `${historyRefreshCounter}\n${newestHistoryFile?.kind === "file" ? newestHistoryFile.moment.id : ""}`;
  const [appsRevision, appsChanged] = useReducer((revision: number) => revision + 1, 0);
  useEffect(
    () =>
      bridge().onLocalAppsChanged((event) => {
        if (event.workspaceId === workspaceId) appsChanged();
      }),
    [workspaceId],
  );
  const graphKey = shareView
    ? `${graphRefreshKey}\0${shareView.ended === true}\0${shareContentEpoch}`
    : `${graphRefreshKey}\0${latestMomentOrder}\0${appsRevision}`;

  const joinedWorkspaceOffers = commandContext.shareView
    ? workspaceCreateOffers(commandContext.shareView, membershipRole)
    : null;
  const joinedWorkspaceCreates = useMemo(
    () => ({
      pages: joinedWorkspaceOffers?.write ?? false,
      folders: joinedWorkspaceOffers?.folder ?? false,
    }),
    [joinedWorkspaceOffers?.write, joinedWorkspaceOffers?.folder],
  );
  const openHomeTarget = useCallback(
    (path: string) => {
      const parsed = parseTab(path);
      if (parsed.kind === "site" && parsed.siteRoot) openAppTab(parsed.siteRoot);
      else if (parsed.kind === "collection" || parsed.kind === "transactionalCollection")
        openVirtualTab(path, true);
      else openFile(path);
    },
    [openAppTab, openFile, openVirtualTab],
  );
  const homeAppsLookup = useMemo(
    () => (listedAppsByRoot ? [...listedAppsByRoot.values()] : []),
    [listedAppsByRoot],
  );
  const renderHomeCanvas = () => {
    const { byApp, standalone } = partitionCollectionsByApp(
      dataCollections.filter((c) => !c.archived && c.datasetPath !== null),
      collectionFolders,
      homeAppsLookup,
      { includeShareApps: Boolean(shareView), collectionIcons: folderIcons },
    );
    const collections = (rows: readonly HomeRowModel[] = []): HomeCollection[] =>
      rows.flatMap((row) =>
        row.open === null
          ? []
          : [
              {
                tabPath: row.open,
                name: row.label,
                icon: row.glyph?.glyph === "collection" ? row.glyph.icon : undefined,
              },
            ],
      );
    const homeApps: HomeApp[] = homeAppsLookup.map((app) => ({
      root: app.root,
      name: app.title,
      icon: app.icon,
      summary: app.summary,
      tabPath: siteTabPath(app.root),
      collections: collections(byApp.get(app.root)),
    }));
    const workspaceHeldFiles = heldFiles?.filter((file) => file.workspaceId === workspaceId) ?? [];
    const homeAttention: HomeAttention = {
      proposalCount: shareProposals.length,
      onReviewProposal: shareProposals[0]
        ? () => setReviewProposalId(shareProposals[0].proposalId)
        : undefined,
      conflictCount: syncStatus?.state === "conflict" ? (syncStatus.conflictCount ?? 0) : 0,
      onReviewConflicts: () => setDialog("conflictReview", true),
      heldCount: workspaceHeldFiles.length,
      onReviewHeld: workspaceHeldFiles[0] ? () => openFile(workspaceHeldFiles[0].path) : undefined,
    };
    const homeShareBanner = shareView
      ? {
          granter: shareSenderShort,
          accessLabel:
            shareAccess === "edit"
              ? "Can edit"
              : shareAccess === "comment"
                ? "Can comment"
                : "Can view",
          ended: shareViewEnded,
          damaged: shareViewDamaged,
        }
      : null;
    return (
      <EmptyEditorGroup
        platform={bridge().platform}
        create={startActions}
        onForm={createsApps && !shareView ? () => setDialog("newApp", "form") : undefined}
        onPair={
          !shareView && !workspaceStopped
            ? (app, records) => {
                if (openVirtualTab(app, false, openTabOnce)) addWidget(records, app);
              }
            : undefined
        }
        recent={wb.recentFiles}
        files={fileListingCommit ? files : null}
        onOpen={openHomeTarget}
        onQuickOpen={workspaceStopped ? undefined : commandHandlers["quick-open"]}
        workspaceName={workspaceName(props.workspace)}
        onShare={shareView ? undefined : () => openSharing({ lane: "granted", shareId: null })}
        needsAttention={homeAttention}
        changesSinceLastSeen={changesSinceLastSeen}
        apps={homeApps}
        collections={collections(standalone)}
        shareBanner={homeShareBanner}
        onConnectAgent={commandHandlers["settings-agents"]}
        onDropFiles={
          isCommandAvailable("import-files", commandContext) ? importDroppedFiles : undefined
        }
        onImportFiles={
          isCommandAvailable("import-files", commandContext)
            ? () => void importFiles("start-surface")
            : undefined
        }
      />
    );
  };
  const explorerView = (
    <PendingShareMarks.Provider value={pendingShareMarks}>
      <NotVersionedMarks.Provider value={notVersionedMarks}>
        <Explorer
          workspaceId={workspaceId}
          onRowPointed={preloadRowView}
          onShareIntent={preloadShareDialog}
          onOpenBeside={openPathBeside}
          onUnpin={unpinFromSidebar}
          listed={fileListingCommit !== null}
          files={files}
          folders={folders}
          listingRequest={fileListingCommit?.request ?? 0}
          editorGroups={wb.editorGroups}
          activeEditorGroup={wb.activeEditorGroup}
          tabLabels={tabLabels}
          expandedFolders={wb.expandedFolders}
          pinned={wb.pinned}
          newFolderRequest={newFolderRequest}
          onNewPage={openNewPage}
          bornPages={bornPages}
          revealPaths={explorerReveal?.workspaceId === workspaceId ? explorerReveal.paths : null}
          onRevealed={clearExplorerReveal}
          onOpenFile={openFile}
          onSetPageIcon={openFileToSetIcon}
          onActivateTab={activateEditorTab}
          onCollapseFolders={collapseExplorerFolders}
          onSetFolderExpanded={setExplorerFolderExpanded}
          onToggleFolder={toggleExplorerFolder}
          onTogglePin={toggleExplorerPin}
          collectionFolders={collectionFolders}
          appFolders={appFolders}
          folderIcons={folderIcons}
          onOpenCollection={openCollectionTab}
          apps={explorerApps}
          dataCollections={dataCollections}
          includeArchivedCollections={includeArchived}
          collectionsUnknown={collectionsUnknown}
          onIncludeArchivedCollections={
            shareView || !collectionsListed ? undefined : setIncludeArchived
          }
          onOpenDataCollection={openDataCollection}
          onMoreDataCollections={nextDataset ? onMoreDataCollections : undefined}
          onRestoreCollection={
            !shareView &&
            props.workspace.mode !== "cloud-only" &&
            workspaceIsReady &&
            collectionsListed
              ? onRestoreCollection
              : undefined
          }
          onShowConnections={
            workspaceIsReady &&
            collectionsListed &&
            (datasets.length > 0 || collectionFolders.size > 0)
              ? onShowConnections
              : undefined
          }
          collectionsRefusal={collectionsRefusal}
          onKeepCollections={keepCollectionsWithList}
          onRetryCollections={retryCollectionsList}
          onBeginChanges={beginDraftOperation}
          onPathsChanged={onExplorerPathsChanged}
          onImportFiles={importFromExplorer}
          shareView={shareView}
          {...(membershipView ? { creates: joinedWorkspaceCreates } : {})}
          // Rename, delete, move and import, by the same rule as main's menu.
          {...(joinedWorkspaceOffers ? { changes: joinedWorkspaceOffers.write } : {})}
          onRefreshShareMounts={onExplorerRefreshShareMounts}
          onUnmountShare={unmountShare}
          onShare={onSharePath}
          onOpenFolderHistory={onExplorerOpenFolderHistory}
          onRefresh={onExplorerRefresh}
          onError={explorerReports.onError}
          onNotice={explorerReports.onNotice}
          onNewCollection={(folder) => setDialog("newCollection", folder)}
        />
      </NotVersionedMarks.Provider>
    </PendingShareMarks.Provider>
  );

  // The editor is the one live conversation surface. It owns presence,
  // drafts, and navigation state.
  // The add-agent form writes the same settings file the dialog does. The
  // root hears the write through the settings-changed broadcast and the
  // agent setup summary follows.
  const saveUserSettingsFromChats = useCallback(
    async (settings: DesktopUserSettings, base: DesktopUserSettings) => {
      await bridge().setUserSettings({ settings, base });
    },
    [],
  );
  // One outage, one notice: while the title bar says the server is unreachable,
  // direct messages file none of their own.
  const chatsServerNamed = titleBarNamesServer(syncStatus, failedSaves);
  const chatsViewProps = useMemo(
    () => ({
      workspaceId,
      savedDirectName: chatEditors.savedDirectName,
      serverNamed: chatsServerNamed,
      onOpenNavigator: openChatsNavigator,
      onThreadRead: onChatsThreadRead,
      onThreadStarted: onChatsThreadStarted,
      onGroupAccessChanged: onChatsGroupAccessChanged,
      groupAccessRevision: chatsGroupAccessRevision,
      onOpenFileChat: openFileChatInPanel,
      onOpenPath: openPathWithHeading,
      onShowFolder: showFolderInExplorer,
      onError: reportChatsError,
      onClearError: clearIdentity,
      onNotice: chatsNavigatorNotice,
      onBookmarkArchived: onChatBookmarkArchived,
      shareRemovals,
      mentionCandidates,
      workspaceFiles: files,
      shareMounts: workspaceShareMounts,
      collaboration: chatCollaboration,
      agentSetup,
      onSetupAgent: openAgentSettings,
      onAddAgent: openAddAgent,
      onOpenSettings: openSettings,
      userSettings: props.userSettings?.settings ?? null,
      onSaveUserSettings: saveUserSettingsFromChats,
      workspacePath: props.workspace.rootPath,
      onAgentWaitsForTrust: trustForHeldAgent,
      ...chatsJoinedWorkspace,
    }),
    [
      workspaceId,
      chatEditors.savedDirectName,
      chatsServerNamed,
      openChatsNavigator,
      onChatsThreadRead,
      onChatsThreadStarted,
      onChatsGroupAccessChanged,
      chatsGroupAccessRevision,
      openFileChatInPanel,
      openPathWithHeading,
      showFolderInExplorer,
      reportChatsError,
      clearIdentity,
      chatsNavigatorNotice,
      onChatBookmarkArchived,
      shareRemovals,
      mentionCandidates,
      files,
      workspaceShareMounts,
      chatCollaboration,
      agentSetup,
      openAgentSettings,
      openAddAgent,
      openSettings,
      props.userSettings?.settings,
      saveUserSettingsFromChats,
      props.workspace.rootPath,
      trustForHeldAgent,
      chatsJoinedWorkspace,
    ],
  );
  const sidebarCacheRef = useRef<{ workspaceId: string; cache: SidebarPanelCache }>({
    workspaceId,
    cache: emptySidebarPanelCache(),
  });
  if (sidebarCacheRef.current.workspaceId !== workspaceId) {
    sidebarCacheRef.current = { workspaceId, cache: emptySidebarPanelCache() };
  }
  const sidebarCache = sidebarCacheRef.current.cache;
  const chatViewCacheRef = useRef(emptyChatViewCache(workspaceId));
  if (chatViewCacheRef.current.workspaceId !== workspaceId) {
    chatViewCacheRef.current = emptyChatViewCache(workspaceId);
  }
  const cloudSessionRef = useRef<{ key: string | null | undefined; epoch: number }>({
    key: undefined,
    epoch: 0,
  });
  const sidebarAccountKey = cloudStatus === null ? undefined : (cloudStatus.sessionKey ?? null);
  if (cloudSessionRef.current.key === undefined && sidebarAccountKey !== undefined) {
    cloudSessionRef.current.key = sidebarAccountKey;
  }
  const [cloudSession, setCloudSession] = useState<{
    epoch: number;
    changing: boolean;
    readyCount: number;
  }>({ epoch: 0, changing: false, readyCount: 0 });
  useEffect(
    () =>
      bridge().onCloudSessionChanged(({ sessionKey, phase }) => {
        if (cloudSessionRef.current.key !== sessionKey) {
          cloudSessionRef.current = {
            key: sessionKey,
            epoch: cloudSessionRef.current.epoch + 1,
          };
          clearAccountScopedSidebarCache(sidebarCacheRef.current.cache);
          clearChatViewCache(chatViewCacheRef.current);
          clearWorkspaceChatsCache();
        }
        chatViewCacheRef.current.home = null;
        const epoch = cloudSessionRef.current.epoch;
        setCloudSession((current) => ({
          epoch,
          changing: phase === "changing",
          readyCount: phase === "ready" ? current.readyCount + 1 : current.readyCount,
        }));
      }),
    [],
  );
  const homeVisible = useMemo(
    () =>
      wb.editorGroups.some(
        (group) => group.activeTab === null || group.activeTab === HOME_TAB_PATH,
      ),
    [wb.editorGroups],
  );
  const homeHistoryErrorIdentity = `home-changes-history:${workspaceId}`;
  const reportHomeHistoryError = useCallback(
    (failure: HomeHistoryFailure) => {
      if (failure.kind === "error") {
        reportShellError(
          "dohc could not load changes since you last looked.",
          failure.error,
          failure.retry,
          undefined,
          homeHistoryErrorIdentity,
        );
        return;
      }
      const file = failure.result.unreadable.find(
        (path): path is WorkspacePolicyFile => path !== ".dohc",
      );
      reportShellFailure({
        message: historyHiddenWords(failure.result.unreadable),
        details: failure.result.policyErrors.map((error) => ["Cause", error] as const),
        retry: failure.retry,
        ...(file
          ? {
              action: {
                label: `Open ${file.slice(".dohc/".length)}`,
                run: () => openHistoryRulesFile(file),
              },
            }
          : {}),
        identity: homeHistoryErrorIdentity,
        repeat: true,
      });
    },
    [homeHistoryErrorIdentity, openHistoryRulesFile, reportShellError, reportShellFailure],
  );
  const clearHomeHistoryError = useCallback(() => {
    clearIdentity(homeHistoryErrorIdentity);
  }, [clearIdentity, homeHistoryErrorIdentity]);
  const changesSinceLastSeen = useHomeChanges({
    session: workspaceSession,
    workspaceId,
    cloudSession,
    reconnects,
    historyEnabled: captureDecidedFor === workspaceId && historyReadable(syncStatus),
    historyRefreshCounter: refreshCauses.history + refreshCauses.share,
    versionEpoch: refreshCauses.version,
    receivedShare: Boolean(shareView),
    homeVisible,
    focusedTabPath,
    apps: homeAppsLookup,
    collectionFolders,
    folderIcons,
    dataCollections,
    files: fileListingCommit ? files : null,
    onOpenTab: openHomeTarget,
    onOpenMomentDiff: openMomentDiffTab,
    onOpenHistory: openHistoryView,
    onHistoryError: reportHomeHistoryError,
    onHistoryErrorCleared: clearHomeHistoryError,
  });
  const saveChatsSidebarSnapshot = useCallback((snapshot: ChatsSidebarSnapshot) => {
    if (snapshot.workspaceId === sidebarCacheRef.current.workspaceId) {
      sidebarCacheRef.current.cache.chats = snapshot;
    }
  }, []);
  const saveSharingSidebarSnapshot = useCallback(
    (
      snapshotWorkspaceId: string,
      snapshotSessionEpoch: number,
      lane: "granted" | "received",
      connection: string,
      revision: number,
      view: NonNullable<SidebarPanelCache["sharing"]>["granted"],
    ) => {
      if (
        snapshotWorkspaceId !== sidebarCacheRef.current.workspaceId ||
        snapshotSessionEpoch !== cloudSessionRef.current.epoch
      ) {
        return;
      }
      const current = sidebarCacheRef.current.cache.sharing;
      const base =
        current &&
        current.workspaceId === snapshotWorkspaceId &&
        current.cloudSessionEpoch === snapshotSessionEpoch &&
        current.connection === connection &&
        current.sharesRevision === revision
          ? current
          : {
              workspaceId: snapshotWorkspaceId,
              cloudSessionEpoch: snapshotSessionEpoch,
              connection,
              sharesRevision: revision,
              granted: null,
              received: null,
            };
      sidebarCacheRef.current.cache.sharing = { ...base, [lane]: view };
    },
    [],
  );

  // Chats shows that Restricted Mode holds this workspace's agent back.
  const agentsRestricted =
    workspaceTrust.trusted === false &&
    agentSetup?.workspaceId === workspaceId &&
    agentSetup.runnerConfigured &&
    agentSetup.runnerEnabled;

  // `openPath` is the file a notice named, inside the share.
  const openShareToEdit = useOpenShareToEdit({
    workspaceId,
    onOpenShare: setOpenShare,
    reportError: reportButtonError,
  });
  function openToEditOffer(path: string, tabPath: string | null): { onOpenToEdit?: () => void } {
    const copy = editCopyAt(path, shareMounts, cloudStatus?.connected === true);
    const tabOpen = () => allTabs(wbRef.current).some((tab) => tab.path === tabPath);
    return copy ? { onOpenToEdit: () => void openShareToEdit(copy, tabOpen) } : {};
  }
  function handleMountedShare(mounted: MountedShare, openPath?: string) {
    const { label } = mounted;
    if (!mounted.left) setOpenShare(null);
    void reloadShareMounts();
    void refreshFiles()
      .catch(() => undefined)
      .then(() => {
        if (openPath && !mounted.left && (mounted.alreadyAdded || mounted.files > 0))
          openFile(`shared-with-me/${label}/${openPath}`);
      });
    setExplorerFolderExpanded("shared-with-me", true);
    setExplorerFolderExpanded(`shared-with-me/${label}`, true);
    const notice = addedShareNotice(
      mounted,
      () => void openShareToEdit({ shareId: mounted.shareId, path: openPath ?? null }),
    );
    showSuccessNotice(notice.message, undefined, undefined, notice.action);
  }

  const storeUpdateState = desktopUpdate.state;
  const appVersion = storeUpdateState?.currentVersion
    ? storeUpdateState.channel
      ? `${storeUpdateState.currentVersion} (${storeUpdateState.channel})`
      : storeUpdateState.currentVersion
    : null;
  // Facts a person can paste into a report. The version comes from the
  // updater's state; a bridge without it leaves the line out. A shared view
  // goes by what it shares, so its share id rides beside the name. Time is
  // when the problem happened, so an open report keeps one text.
  const reportFacts = useCallback(
    (atMs: number): ReadonlyArray<readonly [string, string | null | undefined]> => [
      ["Workspace", workspaceName(props.workspace)],
      ["Share id", props.workspace.shareView?.shareId],
      ["Folder", props.workspace.rootPath],
      ["dohc", appVersion],
      ["Platform", bridge().platform],
      ["Time", new Date(atMs).toISOString()],
    ],
    [appVersion, props.workspace],
  );
  // A store this build could not migrate, or one a newer build migrated, is
  // intact. Nothing in this workspace can run against it, so the workspace
  // stops here until a build that opens it. Other workspaces keep their own
  // stores.
  const storeUpdateRefusal =
    syncStatus?.engineStoreRefused != null &&
    engineStoreRefusalRecovery(syncStatus.engineStoreRefused) === "update"
      ? syncStatus.engineStoreRefused
      : null;
  const oldWindow = props.oldWindow ?? null;
  // Nothing can save while the workspace's folder is deleted, moved, or renamed.
  // Once gone, it stays missing here until Try again reloads the window: this
  // window's listing and tabs still reflect the folder being gone.
  const [folderWentMissing, setFolderWentMissing] = useState(false);
  if (syncStatus?.workspaceFolderMissing === true && !folderWentMissing) setFolderWentMissing(true);
  const folderMissing = folderWentMissing || syncStatus?.workspaceFolderMissing === true;
  folderMissingRef.current = folderMissing;
  // The workspace also stops in a window Forget left showing it.
  const workspaceStopped = storeUpdateRefusal !== null || oldWindow !== null || folderMissing;
  const [chatRunRevision, bumpChatRunRevision] = useReducer((n: number) => n + 1, 0);
  const activeRunKey = agentRunState.active ? (agentRunState.run?.agentRunId ?? "active") : "idle";
  const prevRunKeyRef = useRef(activeRunKey);
  useEffect(() => {
    if (prevRunKeyRef.current === activeRunKey) return;
    prevRunKeyRef.current = activeRunKey;
    bumpChatRunRevision();
  }, [activeRunKey]);
  const watchChatUnread =
    workspaceIsReady &&
    chatsAvailable &&
    !workspaceStopped &&
    (!(membershipView && shareViewEnded) || chatEditors.hasHidden);
  const personalRoster = useMemo(() => knownPersonalAgents(personalAgents), [personalAgents]);
  const directUnread = useDirectUnread(
    workspaceIsReady && chatsAvailable && !workspaceStopped && !(shareView && !membershipView),
  );
  useDirectListRecovery(shellErrors, clearIdentity);
  const chatRailUnread = useMemo(() => {
    if (!watchChatUnread || workspaceChatUnread.length === 0) {
      return { count: directUnread, activity: false };
    }
    const archivedIds = new Set([
      ...archivedChatsFor(props.userSettings?.settings, workspaceId),
      ...hiddenChatsFor(props.userSettings?.settings, workspaceId),
    ]);
    const counts = countActiveChatUnreads(workspaceChatUnread, {
      archivedIds,
      inJoinedWorkspace: membershipView,
      joinedEnded: shareViewEnded,
      hasSettings: props.userSettings != null,
      settingsAgents,
      personalRosterHolds: (id) => personalRoster?.some((a) => a.agentId === id) ?? null,
    });
    return { count: directUnread + counts.addressed, activity: counts.activity };
  }, [
    directUnread,
    membershipView,
    personalRoster,
    props.userSettings,
    settingsAgents,
    shareViewEnded,
    watchChatUnread,
    workspaceChatUnread,
    workspaceId,
  ]);
  const canCreateSidebarGroup = !membershipView || (!shareViewEnded && membershipRole === "admin");
  const loadSidebarNewGroupAccess = useCallback(async (): Promise<NewGroupAccess> => {
    try {
      const result = await bridge().workspaceMembers({ workspaceId, request: { action: "list" } });
      if (result.status !== "ready" || result.view.groupRules === null) return null;
      return othersInWorkspace(result.view) ? { memberLevel: result.view.memberLevel } : null;
    } catch (cause) {
      return refusalCode(cause) === WORKSPACE_NOT_SYNCED ? null : "offline";
    }
  }, [workspaceId]);
  const createSidebarGroup = useCallback(
    async (input: {
      name: string;
      type: GroupType;
      purpose: string;
      level?: GroupRuleLevel;
    }): Promise<string | null> => {
      try {
        const result = await bridge().createChatChannel({
          workspaceId,
          name: input.name,
          type: input.type,
          ...(input.purpose ? { purpose: input.purpose } : {}),
          ...(input.level ? { level: input.level } : {}),
        });
        if (input.level) onChatsGroupAccessChanged();
        setDialog("newGroup", null);
        openChatsNavFromSidebar({ level: "channel", channel: result.channel });
        return null;
      } catch (cause) {
        return ipcErrorMessage(cause, "dohc could not create this Group.");
      }
    },
    [setDialog, onChatsGroupAccessChanged, openChatsNavFromSidebar, workspaceId],
  );
  const explorerChatsEnabled =
    openingSettled &&
    workspaceIsReady &&
    chatsAvailable &&
    !workspaceStopped &&
    !(shareView && !membershipView);

  const canvasRows = () =>
    workspaceChatRows({
      workspaceId,
      chats: workspaceChatUnread,
      userSettings: props.userSettings?.settings,
      agentFilter: chatAgentFilter,
    });
  const agentWidgetPath = canvas
    ? wb.editorGroups.find(
        (group) => group.activeTab && chatEditors.glyphs.get(group.activeTab) === "agent",
      )?.activeTab
    : undefined;
  function showAgent(path: string, from: string | null | undefined) {
    const current = wbRef.current;
    const slot = current.editorGroups.find((group) => group.activeTab === from);
    if (!from || !slot) return addWidget(path);
    if (switchBlocks.has(from) || (from === path && current.activeEditorGroup === slot.id)) return;
    const owner = current.editorGroups.find((group) => group.tabs.some((tab) => tab.path === path));
    const destination = owner ?? slot;
    focusAgentDraft.current = path;
    invalidateDeferredFileOpenForGroupChange(current.activeEditorGroup, destination.id);
    // A conversation can already be open in another group. Focus its owner
    // instead of mounting a second copy that could overwrite the same draft.
    openVirtualTab(
      path,
      false,
      (state) => activateTab(owner ? state : replaceTab(state, from, path), destination.id, path),
      destination.id,
    );
    if (expandedId) setExpanded({ groupId: destination.id, path });
  }
  function agentSwitcher(path: string): AgentSwitcher {
    return {
      path,
      focusDraft: focusAgentDraft,
      refresh: () => chatUnreadTriggerRef.current(),
      connect: openAddAgent,
      block: blockAgentSwitch,
      choices: () =>
        orderAgentChats(
          canvasRows().flatMap(({ nav, running, unread }) =>
            nav.level === "channel" ? [{ ...nav.channel, running, unread }] : [],
          ),
          settingsAgents,
        ).map((channel) => ({
          path: chatTabPath({ kind: "channel", id: channel.id }),
          name: channel.name,
          agent: settingsAgents.find((a) => a.id === channel.agentId),
          running: channel.running,
          unread: channel.unread,
          select: () => showAgent(chatEditors.prepare({ level: "channel", channel }), path),
        })),
    };
  }
  function renderChat(path: string, close: () => void, inDirectory = false): ReactNode {
    const entry = chatEditors.get(path);
    const directory = path === CHATS_TAB_PATH;
    return (
      <LazyChatsView
        key={workspaceId + ":" + path + ":" + entry.generation + ":" + entry.revision}
        {...chatsViewProps}
        currentTabReference={canvasReference}
        canvas={canvas}
        agentSwitcher={
          canvas && !shareView && !inDirectory && !directory && explorerChatsEnabled
            ? agentSwitcher(path)
            : undefined
        }
        compactChat={
          canvas &&
          !expandedId &&
          !inDirectory &&
          wb.editorGroups.some((group) => group.activeTab === path && group.tabs.length === 1)
        }
        trustRequired={workspaceTrust.trusted === false}
        viewCache={chatViewCacheRef.current}
        cachedOverview={sidebarCache.chats}
        onOverviewSnapshot={saveChatsSidebarSnapshot}
        {...(directory
          ? {
              selectedNav: selectedChat ? chatEditors.get(selectedChat).nav : undefined,
              conversation: selectedChat
                ? renderChat(selectedChat, () => chatEditors.showPosts(selectedChat), true)
                : null,
              suspendPolling: Boolean(selectedChat),
              onShowPosts: chatEditors.showPosts,
              readRevision: chatsReadRevision,
              threadRevision: chatsThreadRevision,
              onInvitationProgress: handleInvitationProgress,
              onShareRowMounted: handleShareRowMounted,
              ...(revealedInvitation !== null
                ? {
                    revealInvitation: revealedInvitation,
                    onInvitationRevealed: clearRevealedInvitation,
                  }
                : {}),
            }
          : {})}
        onNavChange={entry.onNavChange}
        onNavCommand={entry.onNavCommand}
        onDraftsChange={entry.onDraftsChange}
        initialNav={entry.nav}
        initialDrafts={entry.drafts}
        editorTabPath={path}
        onOpenInTab={directory || inDirectory ? chatEditors.openInChats : openChatsNavInTab}
        onCloseTab={close}
        variant="page"
      />
    );
  }
  const chatAgentFilter = useMemo(
    () => ({
      inJoinedWorkspace: membershipView,
      joinedEnded: shareViewEnded,
      hasSettings: props.userSettings != null,
      settingsAgents,
      personalRosterHolds: (id: string) => personalRoster?.some((a) => a.agentId === id) ?? null,
    }),
    [membershipView, shareViewEnded, props.userSettings, settingsAgents, personalRoster],
  );
  const chatsPanelView = useMemo(
    () => (
      <ExplorerChatsSection
        workspaceId={workspaceId}
        chatsEnabled={explorerChatsEnabled}
        unavailableCopy={captureDecided && !chatsAvailable ? chatsOffCopy(syncStatus) : undefined}
        chats={workspaceChatUnread}
        userSettings={props.userSettings?.settings}
        agentFilter={chatAgentFilter}
        activeChatPath={aboutPath}
        activeSidePanePath={wb.aboutVisible ? sidePaneChatPath : null}
        onOpenChat={openChatsNavFromSidebar}
        onOpenInTab={openChatsNavInTab}
        onOpenBeside={openChatsNavInSidePane}
        onOpenAllChats={openChatsTab}
        {...(canCreateSidebarGroup ? { onNewGroup: () => setDialog("newGroup", true) } : {})}
        {...(!membershipView ? { onAddAgent: openAddAgent } : {})}
        onError={reportChatsError}
        onNotice={chatsNavigatorNotice}
      />
    ),
    [
      reportChatsError,
      chatsNavigatorNotice,
      setDialog,
      explorerChatsEnabled,
      captureDecided,
      chatsAvailable,
      syncStatus,
      workspaceId,
      workspaceChatUnread,
      props.userSettings,
      membershipView,
      chatAgentFilter,
      aboutPath,
      wb.aboutVisible,
      sidePaneChatPath,
      openChatsNavFromSidebar,
      openChatsNavInTab,
      openChatsNavInSidePane,
      openChatsTab,
      canCreateSidebarGroup,
      openAddAgent,
    ],
  );
  const graphActive = parseTab(focusedTabPath)?.kind === "graph";
  const openGraphBeside = useCallback(() => openPathBeside(GRAPH_TAB_PATH), [openPathBeside]);
  const preloadGraph = useCallback(() => preloadViewForTab(GRAPH_TAB_PATH), []);
  type DataTarget = Extract<CurrentWorkTarget, { kind: "data" }>;
  const [currentData, setCurrentData] = useState<DataTarget | null>(null);
  const [canvasData, setCanvasData] = useState<{
    target: DataTarget;
    version?: number;
    preview?: string;
    labels?: ReadonlyMap<string, string>;
  } | null>(null);
  const reportCanvasData = useCallback(
    (
      target: DataTarget | null,
      version?: number,
      preview?: string,
      labels?: ReadonlyMap<string, string>,
    ) => {
      setCanvasData(target ? { target, version, preview, labels } : null);
    },
    [],
  );
  // A link is offered only when its source is unambiguous. A selected row still has
  // to be loaded and verified by the Collection before its target can be used.
  const dataWidgets =
    canvas &&
    !shareView &&
    wb.editorGroups.some((group) => parseTab(group.activeTab)?.kind === "chat")
      ? wb.editorGroups.filter(
          (group) => parseTab(group.activeTab)?.kind === "transactionalCollection",
        )
      : [];
  const source = dataWidgets.length === 1 ? dataWidgets[0] : null;
  const [composer, register] = useState<CanvasQuestion | null>(null);
  const questions = useMemo(
    () => ({ composer, register, labels: canvasData?.labels }),
    [composer, canvasData?.labels],
  );
  const oneChat =
    source && wb.editorGroups.filter((g) => parseTab(g.activeTab)?.kind === "chat").length === 1;
  const canvasReference = useMemo(() => {
    if (!source?.activeTab || !canvasData) return null;
    const { target, version } = canvasData;
    if (
      isSharedWithMePath(target.datasetPath) ||
      transactionalCollectionTabPath(target.datasetPath, target.tableId) !== source.activeTab
    )
      return null;
    const name = tabLabels.get(source.activeTab) ?? "Collection";
    return {
      target,
      label: target.recordId !== undefined ? `Record in ${name}` : `Collection · ${name}`,
      preview: canvasData.preview,
      epoch: versionEpoch,
      version,
    };
  }, [source?.activeTab, canvasData, tabLabels, versionEpoch]);
  const currentTabReference = useMemo(() => {
    if (activeDocumentPath) {
      const label = tabLabels.get(activeDocumentPath) ?? fileDisplayName(activeDocumentPath);
      return { path: activeDocumentPath, label };
    }
    if (shareView || !focusedTabPath) return null;
    const tab = parseTab(focusedTabPath);
    if (tab.kind === "site" && tab.siteRoot && !isSharedWithMePath(tab.siteRoot)) {
      const name = tabLabels.get(focusedTabPath) ?? fileDisplayName(tab.siteRoot);
      return {
        label: `App · ${name}`,
        target: { kind: "app" as const, path: tab.siteRoot },
        epoch: versionEpoch,
      };
    }
    if (
      tab.kind === "transactionalCollection" &&
      currentData &&
      currentData.datasetPath === tab.datasetPath &&
      currentData.tableId === tab.tableId &&
      !isSharedWithMePath(tab.datasetPath)
    ) {
      const name =
        tabLabels.get(focusedTabPath) ?? tab.datasetPath.split("/").at(-2) ?? "Collection";
      return {
        label: currentData.recordId !== undefined ? `Record in ${name}` : `Collection · ${name}`,
        target: currentData,
        epoch: versionEpoch,
      };
    }
    return null;
  }, [activeDocumentPath, focusedTabPath, tabLabels, currentData, shareView, versionEpoch]);
  const sidePaneChatTab = activeSidePaneChat ? parseTab(activeSidePaneChat.path) : null;
  const sidePaneChatCanMount =
    activeSidePaneChat !== null &&
    sidePaneChatTab?.kind === "chat" &&
    !chatPaths.includes(activeSidePaneChat.path) &&
    (chatsAvailable ||
      sidePaneChatTab.target.kind === "dm" ||
      sidePaneChatTab.target.kind === "new");
  const sidePaneChatEntry =
    activeSidePaneChat && sidePaneChatCanMount ? chatEditors.get(activeSidePaneChat.path) : null;
  const sidePaneChatTitle = activeSidePaneChat
    ? (chatEditors.titles.get(activeSidePaneChat.path) ?? "Conversation")
    : "Conversation";
  const sidePaneChat: SidePaneChat | null = useMemo(
    () =>
      activeSidePaneChat && sidePaneChatCanMount && sidePaneChatEntry
        ? {
            path: activeSidePaneChat.path,
            title: sidePaneChatTitle,
            openNonce: activeSidePaneChat.openNonce,
            onOpenInTab: openSidePaneChatInTab,
            onClose: closeSidePaneChat,
            renderContent: () => (
              <div className="flex min-h-0 flex-1 flex-col">
                {agentsRestricted ? (
                  <RestrictedAgentsBand
                    asking={workspaceTrust.asking}
                    onTrust={() => void trustWorkspace()}
                  />
                ) : null}
                <PreloadableFallback
                  fallback={<PendingState layout="panel" label="Loading Chats…" />}
                >
                  <LazyChatsView
                    key={`${workspaceId}:${activeSidePaneChat.path}:${sidePaneChatEntry.generation}:${sidePaneChatEntry.revision}`}
                    {...chatsViewProps}
                    cachedOverview={sidebarCache.chats}
                    onOverviewSnapshot={saveChatsSidebarSnapshot}
                    viewCache={chatViewCacheRef.current}
                    onNavChange={sidePaneChatEntry.onNavChange}
                    onNavCommand={sidePaneChatEntry.onNavCommand}
                    onDraftsChange={sidePaneChatEntry.onDraftsChange}
                    initialNav={sidePaneChatEntry.nav}
                    initialDrafts={sidePaneChatEntry.drafts}
                    editorTabPath={activeSidePaneChat.path}
                    onCloseTab={closeSidePaneChat}
                    currentTabReference={currentTabReference}
                    variant="panel"
                    sidePane
                  />
                </PreloadableFallback>
              </div>
            ),
          }
        : null,
    [
      activeSidePaneChat,
      sidePaneChatCanMount,
      sidePaneChatEntry,
      sidePaneChatEntry?.generation,
      sidePaneChatEntry?.revision,
      sidePaneChatEntry?.nav,
      sidePaneChatEntry?.drafts,
      sidePaneChatTitle,
      openSidePaneChatInTab,
      closeSidePaneChat,
      currentTabReference,
      agentsRestricted,
      workspaceTrust.asking,
      trustWorkspace,
      workspaceId,
      chatsViewProps,
      sidebarCache.chats,
      saveChatsSidebarSnapshot,
    ],
  );
  const aboutTab = parseTab(aboutPath);
  const focusedIsConversation =
    !shareView &&
    aboutTab?.kind === "chat" &&
    (aboutTab.target.kind === "channel" || aboutTab.target.kind === "dm");
  const chatBesideData = wb.aboutVisible && sidePaneChat !== null && !shareView;
  const aboutHasSubject =
    sidePaneChat !== null ||
    activeDocumentPath !== null ||
    focusedIsConversation ||
    (searchChatTarget !== null && searchChatTarget.tab === aboutPath);
  const rightmostTabPath = wb.editorGroups[wb.editorGroups.length - 1]?.activeTab ?? null;
  const rightmostTabKind = parseTab(rightmostTabPath)?.kind;
  const rightmostCollectionHasOpenRecord =
    rightmostTabPath !== null &&
    (rightmostTabKind === "collection" || rightmostTabKind === "transactionalCollection") &&
    wb.openRecords[rightmostTabPath] != null;
  const showAboutRail = wb.aboutVisible && (aboutHasSubject || !rightmostCollectionHasOpenRecord);
  const floatingCanvas =
    canvas && !shareView && !expandedId && !wb.sidebarVisible && !showAboutRail;
  const sharingViewProps = {
    workspaceId,
    cloudSession,
    cachedSharing: sidebarCache.sharing,
    onSharingSnapshot: saveSharingSidebarSnapshot,
    shareView: isShareView,
    context: aboutAccessContext,
    notices: aboutNotices,
    conflictCount: syncStatus?.state === "conflict" ? (syncStatus.conflictCount ?? 0) : null,
    onReviewConflicts: () => setDialog("conflictReview", true),
    proposals: shareProposals,
    onReviewChanges: setReviewProposalId,
    mounts: shareMounts,
    onMountsChanged,
    onUnmount: unmountShare,
    shareRemovals,
    sharesRevision,
    reportError: reportButtonError,
    focus: sharingFocus,
    onFocused: clearSharingFocus,
    onOpenMembership: openReceivedShare,
    onOpenTaken: takeSharingOpen,
    onShowSharing: openSharing,
    notSentWhileOpen: syncStatus?.notSentWhileOpen ?? [],
    onShare: openShareDialog,
    onOpenShare: ({
      shareId,
      shareCode,
      liveEditing,
      share,
    }: {
      shareId: string;
      shareCode: string;
      liveEditing: boolean;
      share: RelayShareReceivedRow;
    }) =>
      setOpenShare({
        resolvedShare: { shareId, shareCode, share },
        level: liveEditing ? "edit" : null,
        path: null,
      }),
  };
  // Code for views nobody opened yet loads only once the first restored view
  // shows, so it does not compete with opening the workspace.
  useEffect(() => {
    if (syncStatus && workbenchRestored && openingSettled && !workspaceStopped)
      scheduleIdleViewPreloads();
  }, [syncStatus, workbenchRestored, openingSettled, workspaceStopped]);
  // The rows filed before the stop began. Their Try again would ask the
  // stopped workspace again, which cannot succeed. Main marks a call that
  // fails on it later, so a row filed during the stop keeps its own.
  const filedBeforeStopRef = useRef<ReadonlySet<string> | null>(null);
  filedBeforeStopRef.current = workspaceStopped
    ? (filedBeforeStopRef.current ?? new Set(shellErrors.map((error) => error.id)))
    : null;
  const filedBeforeStop = filedBeforeStopRef.current;
  const workspaceErrors = useMemo(
    () =>
      shellErrors.map((error) => ({
        id: error.id,
        ...(error.tone ? { tone: error.tone } : {}),
        ...(error.stays ? { stays: true } : {}),
        message: error.message,
        ...(error.title ? { title: error.title } : {}),
        ...(error.lastLine ? { lastLine: error.lastLine } : {}),
        ...(error.paths ? { paths: error.paths } : {}),
        ...(error.rows ? { rows: error.rows } : {}),
        ...(error.lead ? { lead: error.lead } : {}),
        ...(error.command ? { command: error.command } : {}),
        ...(error.change
          ? {}
          : error.kind === "share-capture"
            ? shareCaptureCopy(error.details?.map((detail) => String(detail[1])) ?? [])
            : {
                copy: {
                  report: errorDetails([...shellNoticeFields(error), ...reportFacts(error.atMs)]),
                },
              }),
        atMs: error.atMs,
        canRetry: error.retry !== null && !filedBeforeStop?.has(error.id),
        retryBusy: error.retryBusy,
        ...(versionMerges.retryBlocked && isVersionMergeIdentity(error.identity)
          ? { retryBlocked: versionMerges.retryBlocked }
          : {}),
        ...(error.action ? { actionLabel: error.action.label } : {}),
        ...(error.action?.afterRetry ? { actionAfterRetry: true } : {}),
        ...(error.action?.additional
          ? { additionalActionLabels: error.action.additional.map((action) => action.label) }
          : {}),
        ...(error.action?.busy !== undefined ? { actionBusy: error.action.busy } : {}),
        ...(error.action?.stays ? { actionStays: true } : {}),
        ...(error.retryStays ? { retryStays: true } : {}),
        seen: error.seen,
        ...(error.read ? { read: true } : {}),
        ...(error.noDismiss ? { noDismiss: true } : {}),
        ...(error.target ? { target: error.target } : {}),
      })),
    [shellErrors, reportFacts, versionMerges.retryBlocked, filedBeforeStop],
  );
  // What Copy details copies, shown on request so a person can read what
  // they are about to paste. One string for both, so they never differ.
  const [storeDetailsOpen, setStoreDetailsOpen] = useState(false);
  useEffect(() => {
    setAppShareUrls({});
    setFailedAppShareKeys(new Set());
  }, [sharesRevision, appsRevision, cloudSession.epoch]);
  // A stopped workspace or a failed open shows in place of the opening cover.
  const openingCover =
    !workbenchRestored && !workspaceStopped && (workspaceIsReady || !workspaceOpenFailure);
  workspaceStoppedRef.current = workspaceStopped;
  useEffect(() => {
    openingCoverShown.current = openingCover;
    if (openingCover) return;
    const held = heldCommands.current.splice(0);
    if (!workbenchRestored || workspaceStopped || !uiStateLoaded.current) return;
    for (const id of held) if (isCommandAvailable(id, commandContext)) commandHandlers[id]();
  }, [commandContext, commandHandlers, openingCover, workbenchRestored, workspaceStopped]);
  const storeDetailFields = useMemo(
    (): ReadonlyArray<readonly [string, string | null | undefined]> => [
      ["Problem", storeUpdateRefusal && engineStoreRefusalSentence(storeUpdateRefusal)],
      ["Code", storeUpdateRefusal],
      ["Engine", syncStatus?.engineStoreRefusedDetail],
      ["Workspace id", props.workspace.workspaceId],
      ["Data store", `${props.workspace.rootPath}/.dohc/engine`],
      ...reportFacts(Date.now()),
    ],
    [storeUpdateRefusal, syncStatus?.engineStoreRefusedDetail, props.workspace, reportFacts],
  );
  const storeDetailsText = useMemo(() => errorDetails(storeDetailFields), [storeDetailFields]);
  // Dialogs float above the stop state and could still write to the
  // stopped workspace. A stop closes them; a running workspace is unchanged.
  // useShellDialogs keeps Settings and Cloud sign-in, which belong to the
  // account. The engine rebuild is the refused store's way out, and Stop and
  // restore reports access it already ended, so those stay too. A share
  // handoff and Open a share stay, but can't add the share to the stopped
  // workspace. Hooks' own dialogs hide while stopped, where they render.
  const closeRecordHistory = recordHistory.close;
  useEffect(() => {
    if (!workspaceStopped) return;
    stopDialogs();
    cancelPendingShare();
    openAppReviewRef.current = null;
    pausedAppReviewRef.current = null;
    setOpenAppReview(null);
    setPausedAppReview(null);
    closeRecordHistory();
  }, [cancelPendingShare, closeRecordHistory, stopDialogs, workspaceStopped]);
  // The live-delivery retry is main's own command, not a repaint: nothing
  // here decides that delivery recovered. Main reports that by pushing a new
  // status, so an accepted command needs no follow-up read. A refusal becomes
  // a notice offering the same command again.
  const retryLiveDeliveryRef = useRef<() => void>(() => undefined);
  const retryLiveDelivery = useCallback(() => {
    void bridge()
      .retryOwnerLiveDelivery({ workspaceId })
      .catch((error: unknown) => {
        reportShellError("dohc could not retry live editing for this workspace.", error, () => {
          retryLiveDeliveryRef.current();
        });
      });
  }, [reportShellError, workspaceId]);
  retryLiveDeliveryRef.current = retryLiveDelivery;
  const retryCloudSyncCommand = useCallback(
    (askedFor: string, reason: "person" | "reconnect") =>
      bridge().retryCloudSync({ workspaceId: askedFor, reason }),
    [],
  );
  const syncFailureNotice = useSyncFailureNotice({
    workspaceId,
    failure: syncStatus === null ? undefined : (syncStatus.syncFailure ?? null),
    retryCloudSync: retryCloudSyncCommand,
    report: reportSyncFailure,
    clear: clearSyncFailure,
  });
  const openSyncSettings = useCallback(() => openSettings("cloud"), [openSettings]);
  const statusNotices = useStatusNotices({
    workspaceId,
    status: syncStatus,
    failedSaves,
    conflictSummaries,
    steps: {
      openConflicts: () => setDialog("conflictReview", true),
      refreshShareView: () => void refreshShareView(),
      // Rebuild runs from Notices, which hands focus back to its toggle first.
      rebuildEngineStore: () => {
        const refusal = syncStatus?.engineStoreRefused;
        if (!refusal || engineStoreRefusalRecovery(refusal) !== "rebuild") return;
        engineRebuildReturnFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setEngineRebuild({ phase: "confirm", refusal });
      },
      retryLiveDelivery,
      openSharingDeclined,
      connectServer: cloudSettings.onConnect,
      signInAgain,
      confirmSyncAccount,
      openSyncSettings,
      ...(shareView ? {} : { openLiveDocuments: () => openLiveDocuments() }),
    },
  });
  const collectionsWaitingNotice = useCollectionsWaitingNotice({
    workspaceId,
    waiting: syncStatus === null ? undefined : (syncStatus.collectionsWaitingForSync ?? null),
    paused: Boolean(syncStatus?.syncPause),
    retryCloudSync: retryCloudSyncCommand,
    openSyncSettings,
    report: reportCollectionsWaiting,
    reportFailure: reportShellError,
    reportPaused: showSuccessNotice,
    onPaused: refreshCloudStatus,
    clear: clearCollectionsWaiting,
  });
  const filedObservationFailure = useRef<SyncStatusResult["fileObservationFailure"]>(undefined);
  const observationFailure = syncStatus?.fileObservationFailure;
  const retryFileObservationRef = useRef<() => void>(() => {});
  const retryFileObservation = useCallback(() => {
    void bridge()
      .retryFileObservation({ workspaceId })
      .then(
        (status) => {
          if (workspaceAdmission.superseded) return;
          if (status.fileObservationFailure) {
            reportShellFailure({
              message: fileObservationFailureCopy(status.fileObservationFailure),
              identity: "file-observation",
              retry: () => retryFileObservationRef.current(),
            });
          } else {
            clearIdentity("file-observation");
          }
        },
        (error) => {
          if (workspaceAdmission.superseded) return;
          reportShellFailure({
            message: fileObservationFailureCopy(observationFailure ?? "read-failed"),
            cause: error,
            identity: "file-observation",
            retry: () => retryFileObservationRef.current(),
          });
        },
      );
  }, [workspaceAdmission, workspaceId, observationFailure, reportShellFailure, clearIdentity]);
  retryFileObservationRef.current = retryFileObservation;
  useEffect(() => {
    if (syncStatus === null) return;
    if (filedObservationFailure.current === observationFailure) return;
    filedObservationFailure.current = observationFailure;
    if (observationFailure) {
      reportShellFailure({
        message: fileObservationFailureCopy(observationFailure),
        identity: "file-observation",
        retry: () => retryFileObservationRef.current(),
      });
    } else {
      clearIdentity("file-observation");
    }
  }, [syncStatus, observationFailure, reportShellFailure, clearIdentity]);
  // Reading a refusal's row stores its read mark. Closing its toast alone
  // doesn't, so an unread one toasts again the next time dohc starts. A mark
  // main refuses leaves the row unread, and Try again sends the same read.
  const readWorkspaceError = useCallback(
    (id: string) => {
      const sent = props.sentNotices;
      const refusal = sent?.notices.find(
        (notice) => notice.noticeId === id && isRefusalNoticeKind(notice.kind),
      );
      if (!sent || !refusal) return undefined;
      const identity = `notice-read:${id}`;
      const attempt = (): Promise<boolean> =>
        sent.read([refusal]).then(
          () => {
            clearIdentity(identity);
            return true;
          },
          (error) => {
            reportShellError(
              "dohc could not mark this Notice read.",
              error,
              () => void attempt(),
              undefined,
              identity,
            );
            return false;
          },
        );
      return attempt();
    },
    [props.sentNotices, reportShellError, clearIdentity],
  );
  useEffect(() => {
    showSyncRefusals(
      (props.sentNotices?.notices ?? []).filter(
        (notice) => isRefusalNoticeKind(notice.kind) && notice.workspaceId === workspaceId,
      ),
      syncFailureNotice.retry,
      openFile,
      openHistoryView,
      readWorkspaceError,
    );
  }, [
    props.sentNotices?.notices,
    workspaceId,
    showSyncRefusals,
    syncFailureNotice.retry,
    openFile,
    openHistoryView,
    readWorkspaceError,
  ]);
  // Where the workspace lives: each warning stays until it is dismissed, so
  // a status that no longer names it changes nothing. A cloud folder the
  // person confirmed when they picked it was told then.
  useEffect(() => {
    const cloud = syncStatus?.cloudSyncFolder;
    noticeOwner.declare(
      "drive-no-atomic-placement",
      syncStatus?.atomicPlacementUnavailable ? true : undefined,
    );
    noticeOwner.declare(
      "network-share",
      syncStatus?.onNetworkShare ? { platform: bridge().platform } : undefined,
    );
    noticeOwner.declare(
      "cloud-sync-folder",
      cloud && !cloud.acknowledged ? { service: cloud.service } : undefined,
    );
  }, [noticeOwner, syncStatus]);
  const revealRecoveryWorkspace = useCallback(() => {
    const askedFor = workspaceId;
    void bridge()
      .revealWorkspaceFolder({ workspaceId: askedFor, recoveryCopies: true })
      .catch((error) => {
        reportShellError("dohc could not show the recovery folder.", error);
      });
  }, [workspaceId, reportShellError]);
  const retryFileRecovery = useCallback(() => {
    const askedFor = workspaceId;
    void bridge()
      .retryFileRecovery({ workspaceId: askedFor })
      .then(() => {
        reportRecoveryUnavailable(false, () => undefined, revealRecoveryWorkspace);
      })
      .catch((error) => {
        reportShellError(
          "dohc could not retry file recovery.",
          error,
          retryFileRecovery,
          "file-recovery-unavailable",
        );
      });
  }, [workspaceId, reportRecoveryUnavailable, revealRecoveryWorkspace, reportShellError]);
  useEffect(() => {
    if (syncStatus?.recoveryUnavailable === undefined) return;
    reportRecoveryUnavailable(
      syncStatus.recoveryUnavailable,
      retryFileRecovery,
      revealRecoveryWorkspace,
    );
  }, [
    syncStatus?.recoveryUnavailable,
    reportRecoveryUnavailable,
    retryFileRecovery,
    revealRecoveryWorkspace,
  ]);
  const secretKeyUnavailable = syncStatus?.secretKeyUnavailable ?? null;
  const secretKeyUnavailableRef = useRef(secretKeyUnavailable);
  secretKeyUnavailableRef.current = secretKeyUnavailable;
  // Try again removes the row, so a retry that fails files it again.
  const retrySecretKey = useCallback(() => {
    const askedFor = workspaceId;
    void bridge()
      .retrySecretKey({ workspaceId: askedFor })
      .then(
        () => {
          reportSecretKeyUnavailable(null, retrySecretKey);
        },
        () => {
          // A healthy status that arrived first already cleared the row.
          const reason = secretKeyUnavailableRef.current;
          if (reason === null) return;
          reportSecretKeyUnavailable(reason, retrySecretKey);
        },
      );
  }, [workspaceId, reportSecretKeyUnavailable]);
  useEffect(() => {
    reportSecretKeyUnavailable(secretKeyUnavailable, retrySecretKey);
  }, [secretKeyUnavailable, reportSecretKeyUnavailable, retrySecretKey]);
  const protectedFiles = syncStatus?.protectedFiles ?? null;
  useEffect(() => {
    reportProtectedFiles(protectedFiles, openSyncSettings);
  }, [protectedFiles, reportProtectedFiles, openSyncSettings]);
  useEffect(() => {
    if (protectedFiles) void refreshCloudStatus();
  }, [protectedFiles, refreshCloudStatus]);
  // History stopped recording. Try again keeps its row, busy, until the
  // restart answers: one that runs again clears the row, and a failure shows
  // it again with its toast.
  const retryHistoryCapture = useCallback((): false => {
    const askedFor = workspaceId;
    if (!setShellRetryBusy(`history-capture:${askedFor}`, true)) return false;
    void bridge()
      .retryHistoryCapture({ workspaceId: askedFor })
      .then(
        () => {
          showHistoryPaused(null);
        },
        (error: unknown) => {
          // A healthy status that arrived first already cleared the row.
          if (!historyPausedRef.current) return;
          const { cause } = readError(error);
          const paths = liveEditingStoppedPaths(error);
          showHistoryPaused({
            retry: retryHistoryCapture,
            openHistory: openHistoryView,
            toast: true,
            stillPaused: isHistoryCatchingUp(error) ? "catching-up" : { paths },
            ...(paths.length
              ? { reasons: paths.map((path) => ["File", path, path.length] as const) }
              : {}),
            ...(cause ? { cause } : {}),
          });
        },
      );
    return false;
  }, [workspaceId, setShellRetryBusy, showHistoryPaused, openHistoryView]);
  useEffect(() => {
    showHistoryPaused(
      historyPaused ? { retry: retryHistoryCapture, openHistory: openHistoryView } : null,
    );
  }, [historyPaused, showHistoryPaused, retryHistoryCapture, openHistoryView]);
  const typingRecoveryConfirmation = useTypingRecoveryNotices({
    workspaceId,
    ready: workspaceIsReady,
    openHistory: openHistoryView,
    importedRecovery: captureRecoveries.imported,
    reportShellFailure,
    showSuccessNotice,
    showWarningNotice,
    clearKind,
    clearIdentity,
  });
  useEffect(() => {
    if (syncStatus?.outsideWriteCopies === undefined) return;
    showOutsideCopies(syncStatus.outsideWriteCopies, openFile);
  }, [syncStatus?.outsideWriteCopies, showOutsideCopies, openFile]);
  const shownCopyReadError = useRef<string | null>(null);
  useEffect(() => {
    if (syncStatus?.outsideWriteCopyReadError === undefined) return;
    const error = syncStatus.outsideWriteCopyReadError;
    if (error === shownCopyReadError.current) return;
    shownCopyReadError.current = error;
    const identity = "outside-copy-records";
    if (error === null) {
      clearIdentity(identity);
      return;
    }
    reportShellFailure({
      identity,
      kind: "outside-copy-read",
      title: "dohc could not list every kept copy",
      message:
        "To find a copy that is not listed, look beside its file for (kept copy) in the name.",
      details: [["Cause", error]],
      retry: () => void refreshKeptCopies(),
    });
  }, [syncStatus?.outsideWriteCopyReadError, reportShellFailure, clearIdentity, refreshKeptCopies]);
  const retryProtectedCopyRead = useCallback(() => void refreshKeptCopies(), [refreshKeptCopies]);
  const protectedCopyConfirmation = useProtectedCopyNotices({
    workspaceId,
    copies: syncStatus?.protectedCopies,
    readError: syncStatus?.protectedCopyReadError,
    retryRead: retryProtectedCopyRead,
    reportShellFailure,
    showSuccessNotice,
    clearIdentity,
  });
  useOutsideChangeNotices({
    workspaceId,
    changes: syncStatus?.outsideChanges,
    reportShellFailure,
    clearIdentity,
  });
  useEffect(() => {
    const paths = syncStatus?.keptFiles?.filter(([path]) => !path);
    noticeOwner.declare(
      "kept-files",
      paths && (paths.length > 0 ? { paths, openFolder: revealRecoveryWorkspace } : null),
    );
  }, [noticeOwner, syncStatus, revealRecoveryWorkspace]);
  const retainedCopiesDialog = useRetainedCopiesNotice({
    workspaceId,
    workspaceName: workspaceName(props.workspace),
    summary: syncStatus?.retainedCopies,
    show: showRetainedCopies,
    showDone: showSuccessNotice,
    report: reportShellFailure,
    reportError: reportShellError,
  });
  // Keep each notice kind's dismissal state across remounts.
  const dismissWorkspaceError = useCallback(
    (id: string) => {
      const notice = shellErrors.find((error) => error.id === id);
      const kind = notice?.kind;
      if (
        notice?.identity?.startsWith("stop-and-restore:") &&
        !notice.identity.startsWith("stop-and-restore:recovery:")
      ) {
        void stopAndRestore
          .dismiss(notice.identity)
          .then((dismissed) => {
            if (dismissed) dismissShellError(id);
          })
          .catch((error) => {
            reportShellError("dohc could not dismiss this Notice.", error, () =>
              dismissWorkspaceError(id),
            );
          });
        return;
      }
      if (kind === "cloud-sync") syncFailureNotice.noteDismissed();
      if (kind === "collections-waiting") collectionsWaitingNotice.noteDismissed();
      if (kind === "collection-copies-left") collectionCopiesLeftNotice.noteDismissed();
      if (kind === "share-capture" && shareView?.shareId) {
        const askedFor = workspaceId;
        const state = shareCaptureNoticeState(
          shareView.unsavedPaths,
          shareView.unconfirmedChanges,
          shareView.ended === true,
        );
        void bridge()
          .dismissShareCaptureNotice({
            workspaceId: askedFor,
            shareId: shareView.shareId,
            key: state.key,
          })
          .then(() => {
            dismissShellError(id);
          })
          .catch((error) => {
            reportShellError(
              "dohc could not dismiss this Notice. Try dismissing it again in Notices.",
              error,
            );
          });
        return;
      }
      const refusal = props.sentNotices?.notices.find(
        (notice) => notice.noticeId === id && isRefusalNoticeKind(notice.kind),
      );
      if (refusal) {
        void props.sentNotices!.dismiss([refusal]).catch((error) => {
          reportShellError("dohc could not dismiss this Notice.", error);
        });
      } else dismissShellError(id);
    },
    [
      dismissShellError,
      collectionCopiesLeftNotice,
      shellErrors,
      shareView,
      syncFailureNotice,
      collectionsWaitingNotice,
      props.sentNotices,
      workspaceId,
      reportShellError,
      stopAndRestore,
    ],
  );
  // One owner for switch, create and merge, so the titlebar menu and the
  // Versions page run the same operation and show the same state.
  const workspaceVersions = useWorkspaceVersions({
    workspaceId,
    enabled: captureAvailable,
    activeTabDirty: anyTabDirty,
    beginLineageOperation,
    onWorkspaceStateChanged: onVersionWorkspaceStateChanged,
    onError: reportFailureMessage,
    clearError: versionMerges.clear,
    onMergeNotice: versionMerges.report,
    onMergeOpenChange: versionMerges.onMergeOpenChange,
    onOpenHistory: openHistoryView,
    onConflictError: reportShellError,
    // versionEpoch bumps whenever version state changed outside these
    // controls, so they re-read instead of going stale.
    refreshKey: versionEpoch,
  });
  // A stop closes the version dialogs too, so a hidden merge holds back no
  // notice's Try again.
  const closeVersionDialogs = workspaceVersions.closeDialogs;
  useEffect(() => {
    if (workspaceStopped) closeVersionDialogs();
  }, [closeVersionDialogs, workspaceStopped]);
  // In a version other than Main, the files it does not track have one copy
  // for every version. The Explorer marks them and asks before changing one.
  const activeVersionId = workspaceVersions.onMain ? null : (workspaceVersions.active?.id ?? null);
  const activeVersionName = activeVersionId ? (workspaceVersions.active?.name ?? null) : null;
  const versionPending =
    !shareView &&
    (!captureDecided ||
      (captureAvailable &&
        (workspaceVersions.snapshot === null ||
          workspaceVersions.active === null ||
          workspaceVersions.busy === "switch")));
  const versionPreview = useMemo(
    () =>
      activeVersionId && activeVersionName
        ? { id: activeVersionId, name: activeVersionName }
        : null,
    [activeVersionId, activeVersionName],
  );
  const currentVersionId = versionPreview?.id ?? "main";
  // Resolve the share link URL for every visible workspace-owned app (including unfocused split panes).
  const nextUncachedAppRoot =
    !workspaceStopped && shareReady && !versionPending
      ? (keptApps.find((entry) => {
          if (!entry.shown || !pathAllows(shareWindow, entry.siteRoot).shareable) return false;
          const key = `${workspaceId}\0${currentVersionId}\0${entry.siteRoot}`;
          return !(key in appShareUrls) && !failedAppShareKeys.has(key);
        })?.siteRoot ?? null)
      : null;
  const nextUncachedAppShareKey = nextUncachedAppRoot
    ? `${workspaceId}\0${currentVersionId}\0${nextUncachedAppRoot}`
    : null;
  const appShareEpoch = `${sharesRevision}:${appsRevision}:${cloudSession.epoch}:${appShareRetryNonce}`;
  const activeAppShareUrlQuery = useWorkspaceQuery<string | null | undefined>(workspaceSession, {
    key:
      nextUncachedAppShareKey !== null
        ? `app-share-url:${nextUncachedAppShareKey}:${appShareEpoch}`
        : `${workspaceId}:app-share-url:idle`,
    manual: nextUncachedAppShareKey === null,
    load: async (signal) => {
      if (!nextUncachedAppRoot) return undefined;
      const api = bridge();
      if (
        typeof api.publishOwnerApp !== "function" ||
        typeof api.listRelayShareLinks !== "function"
      ) {
        return undefined;
      }
      const publications: { shareId: string; grantId: string; publicationId: string }[] = [];
      const seenPub = new Set<string>();
      let cursor: string | undefined;
      do {
        if (signal.aborted) return undefined;
        const page = await api.publishOwnerApp({
          action: "list",
          workspaceId,
          appRoot: nextUncachedAppRoot,
          ...(cursor ? { cursor } : {}),
        });
        if (page.kind !== "listed") return undefined;
        for (const row of page.publications) {
          if (
            !row.manifestUnavailable &&
            row.appRoot === nextUncachedAppRoot &&
            !row.successorPublicationId &&
            row.active &&
            row.linkCurrent &&
            !row.operatorTakedown &&
            row.audience !== "workspace" &&
            row.grantId !== null
          ) {
            publications.push({
              shareId: row.shareId,
              grantId: row.grantId,
              publicationId: row.publicationId,
            });
          }
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor && seenPub.has(cursor)) break;
        if (cursor) seenPub.add(cursor);
      } while (cursor);
      if (publications.length === 0) return null;
      const seenLinks = new Set<string>();
      let linkCursor: string | undefined;
      do {
        if (signal.aborted) return undefined;
        const page = await api.listRelayShareLinks({
          workspaceId,
          ...(linkCursor ? { cursor: linkCursor } : {}),
        });
        for (const pub of publications) {
          const match = page.links.find(
            (link) =>
              link.status === "active" &&
              link.revokedAtMs === null &&
              !link.damaged &&
              link.selector !== null &&
              (link.selector.versionId ?? "main") === currentVersionId &&
              link.shareId === pub.shareId &&
              link.grantId === pub.grantId,
          );
          const url = appLinkUrl(match?.url, pub.publicationId);
          if (url) return url;
        }
        linkCursor = page.nextCursor ?? undefined;
        if (linkCursor && seenLinks.has(linkCursor)) break;
        if (linkCursor) seenLinks.add(linkCursor);
      } while (linkCursor);
      return null;
    },
  });
  useEffect(() => {
    if (!nextUncachedAppShareKey || activeAppShareUrlQuery.pending) return;
    const identity = `app-share-url:${nextUncachedAppShareKey}`;
    if (activeAppShareUrlQuery.error !== null) {
      const failedKey = nextUncachedAppShareKey;
      setFailedAppShareKeys((current) => {
        if (current.has(failedKey)) return current;
        const next = new Set(current);
        next.add(failedKey);
        return next;
      });
      reportShellFailure({
        message: "dohc could not check this app's share link.",
        cause: activeAppShareUrlQuery.error,
        identity,
        retry: () => {
          setFailedAppShareKeys((current) => {
            if (!current.has(failedKey)) return current;
            const next = new Set(current);
            next.delete(failedKey);
            return next;
          });
          setAppShareRetryNonce((count) => count + 1);
        },
      });
      return;
    }
    if (activeAppShareUrlQuery.value === undefined) return;
    const resolved = activeAppShareUrlQuery.value;
    clearIdentity(identity);
    setAppShareUrls((current) =>
      nextUncachedAppShareKey in current
        ? current
        : { ...current, [nextUncachedAppShareKey]: resolved },
    );
  }, [
    activeAppShareUrlQuery.error,
    activeAppShareUrlQuery.pending,
    activeAppShareUrlQuery.value,
    clearIdentity,
    nextUncachedAppShareKey,
    reportShellFailure,
  ]);
  // What an app opens on its press goes in the group to its right. True when the tab shows there.
  const openBesideApp = (groupId: string, appPath: string, path: string): boolean => {
    if (
      !workspaceIsReady ||
      workspaceStopped ||
      shareView ||
      versionPending ||
      currentVersionId !== "main"
    )
      return false;
    const current = wbRef.current;
    const sourceIndex = current.editorGroups.findIndex((group) => group.id === groupId);
    // A press in the app leaves the focused group as it was, so only main's check that the app has focus counts.
    if (current.editorGroups[sourceIndex]?.activeTab !== appPath) return false;
    const right = current.editorGroups[sourceIndex + 1];
    const next = openTabToRight(current, groupId, path, crypto.randomUUID());
    if (next === current) return right?.activeTab === path;
    if (right) invalidateDeferredFileOpen(right.id);
    preloadViewForTab(path);
    mutateWb(() => next);
    // A chat shows in one place, so it leaves the side pane.
    if (parseTab(path).kind === "chat")
      setSidePaneChatState((pane) => (pane?.path === path ? null : pane));
    return true;
  };
  const openAppCollection = (groupId: string, appPath: string, target: AppOpenCollection) => {
    const { datasetPath, datasetId, tableId, history, recordKey } = target;
    const path = transactionalCollectionTabPath(datasetPath, tableId);
    if (pathAllows(shareWindow, datasetPath).mounted || !openBesideApp(groupId, appPath, path))
      return;
    // A table already shown beside the app still opens History when asked.
    const groups = wbRef.current.editorGroups;
    const rightId = groups[groups.findIndex((group) => group.id === groupId) + 1]?.id;
    if (history && rightId) askCollectionHistory(rightId, path, datasetId, false);
    if (recordKey && rightId)
      requestTransactionalRecordFocus({
        workspaceId,
        datasetPath,
        expectedDatasetId: datasetId,
        tableId,
        lookup: { kind: "key", recordKey },
        targetGroupId: rightId,
        edit: true,
      });
  };
  const isAppReviewValid = (review: AppReviewSession | null, isPaused: boolean): boolean =>
    Boolean(
      review &&
      review.workspaceId === workspaceId &&
      review.versionId === currentVersionId &&
      !versionPending &&
      !shareView &&
      !workspaceStopped &&
      review.surface === "tab" &&
      allTabs(wb).some((entry) => entry.path === siteTabPath(review.appRoot)) &&
      (isPaused ||
        wb.editorGroups.some((group) => group.activeTab === siteTabPath(review.appRoot))),
    );
  const validOpenAppReview = isAppReviewValid(openAppReview, false) ? openAppReview : null;
  const validPausedAppReview = isAppReviewValid(pausedAppReview, true) ? pausedAppReview : null;
  useEffect(() => {
    if (openAppReview && !validOpenAppReview) {
      openAppReviewRef.current = null;
      setOpenAppReview(null);
    }
    if (pausedAppReview && !validPausedAppReview) {
      pausedAppReviewRef.current = null;
      setPausedAppReview(null);
    }
  }, [openAppReview, pausedAppReview, validOpenAppReview, validPausedAppReview]);
  useLayoutEffect(() => {
    if (!validPausedAppReview) return;
    if (handledAppReviewReturnFocusSeqRef.current === validPausedAppReview.focusSeq) return;
    const button = appReviewReturnButtonRef.current;
    if (!button) return;
    handledAppReviewReturnFocusSeqRef.current = validPausedAppReview.focusSeq;
    focusSurface(button);
    resumeKeyboardMark();
  }, [validPausedAppReview, wb.editorGroups]);
  const reopenAppReview = useCallback(
    (review: AppReviewSession) => {
      if (workspaceStoppedRef.current || isShareView) {
        return;
      }
      const path = siteTabPath(review.appRoot);
      if (!allTabs(wbRef.current).some((entry) => entry.path === path)) return;
      openVirtualTab(path, false, openTabOnce);
      const session: AppReviewSession = {
        workspaceId: review.workspaceId,
        appRoot: review.appRoot,
        versionId: review.versionId,
        title: review.title,
        localApproval: review.localApproval,
        instance: review.instance,
        formSource: review.formSource,
        surface: review.surface,
        forMembers: review.forMembers,
      };
      if (pausedAppReviewRef.current?.instance === review.instance) {
        pausedAppReviewRef.current = null;
        setPausedAppReview(null);
        openAppReviewRef.current = session;
        setOpenAppReview(session);
        return;
      }
      if (openAppReviewRef.current?.instance === review.instance) {
        return;
      }
      const currentPaused = pausedAppReviewRef.current;
      if (
        currentPaused &&
        currentPaused.workspaceId === review.workspaceId &&
        currentPaused.versionId === review.versionId &&
        currentPaused.appRoot === review.appRoot &&
        currentPaused.surface === review.surface
      ) {
        pausedAppReviewRef.current = null;
        setPausedAppReview(null);
      }
      appReviewInstanceRef.current += 1;
      const reopened: AppReviewSession = { ...session, instance: appReviewInstanceRef.current };
      openAppReviewRef.current = reopened;
      setOpenAppReview(reopened);
    },
    [isShareView, openVirtualTab],
  );
  const mountedAppReviews = [
    ...(validOpenAppReview ? [{ review: validOpenAppReview, visible: true }] : []),
    ...(validPausedAppReview && validPausedAppReview.instance !== validOpenAppReview?.instance
      ? [{ review: validPausedAppReview, visible: false }]
      : []),
  ].sort((a, b) => a.review.instance - b.review.instance);
  const markedVersionId = captureAvailable ? activeVersionId : null;
  const {
    value: unversioned,
    pending: checkingMarks,
    error: marksError,
    retry: refreshUnversioned,
  } = useWorkspaceQuery(workspaceSession, {
    key: markedVersionId ?? "",
    manual: true,
    load: () => bridge().listNotVersionedFiles({ workspaceId }),
  });
  useLayoutEffect(() => {
    notVersionedMarks.set(unversioned?.paths ?? []);
  }, [notVersionedMarks, unversioned]);
  const checkedListing = useRef<typeof files | null>(null);
  useEffect(() => {
    checkedListing.current = null;
  }, [refreshUnversioned]);
  // Recording can catch up without a rename. An update during the disk walk
  // needs one more check, since we don't yet know which paths it will mark.
  const invalidateVersionMarks = useEffectEvent((paths: readonly string[] | undefined) => {
    const marked = unversioned?.paths;
    const touchesMark = marked?.length && (!paths?.length || paths.some(notVersionedMarks.has));
    if (checkingMarks || marksError || !marked || touchesMark) {
      checkedListing.current = null;
    }
  });
  useEffect(() => {
    if (markedVersionId === null || checkingMarks || checkedListing.current === files) return;
    const timer = window.setTimeout(() => {
      checkedListing.current = files;
      void refreshUnversioned();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [markedVersionId, files, listingsSettled, checkingMarks, refreshUnversioned]);
  const shareVersion = shareView
    ? undefined
    : (version: { id: string; name: string }) =>
        openShareDialog({ kind: "version", versionId: version.id, versionName: version.name });
  // Keep this JSX in its own function to bound the React linter's memory use.
  const renderShell = () => (
    <>
      {workspaceIsReady && !shareView ? (
        <LiveRecoveryPackageNotices
          workspaceId={workspaceId}
          show={showRecoveryPackage}
          fail={failRecoveryPackages}
        />
      ) : null}
      <AgentSettingsProvider settings={props.userSettings?.settings ?? null}>
        <AgentColorContext.Provider value={setAgentColor}>
          <CustomizeContext.Provider value={customizeContext}>
            <WorkspaceReads
              workspaceId={workspaceId}
              deleteRoleKey={deleteRoleKey}
              admitted={workspaceIsReady}
              shareAccessCurrent={shareAccessCurrent}
            >
              <ShellErrorReporter.Provider value={reportShellFailure}>
                <MessageLinks.Provider value={makeMessageLink}>
                  <WorkReferences.Provider value={workReferenceLinks}>
                    <ShellNoticeClear.Provider value={clearIdentity}>
                      <div
                        data-testid="workspace-shell"
                        data-board={
                          (!shareView &&
                            !expandedId &&
                            (canvas || !focusedTabPath || focusedTabPath === HOME_TAB_PATH)) ||
                          undefined
                        }
                        data-tools={wb.sidebarVisible || undefined}
                        data-glass={floatingCanvas || undefined}
                        ref={focusRoot}
                        tabIndex={-1}
                        data-focus-surface="workspace"
                        // Open waits for the engine's observation baseline. The shell mounts
                        // earlier, so external writers wait for this attribute before editing.
                        data-ready={workspaceIsReady ? "true" : "false"}
                        className="app-chrome relative flex h-screen flex-col bg-bg text-ink"
                      >
                        <PendingSendNotices onAgentWaitsForTrust={trustForHeldAgent} />
                        <ShellTitlebar
                          update={<TitlebarUpdateButton update={desktopUpdate} />}
                          workspace={props.workspace}
                          workspaces={props.workspaces}
                          onSwitchWorkspace={props.onSwitchWorkspace}
                          onManageWorkspaces={props.onManageWorkspaces}
                          manageWorkspaces={manageWorkspaces}
                          setOpenShare={setOpenShare}
                          level={
                            membershipView && !shareViewEnded && !shareViewDamaged && shareAccess
                              ? youCan(shareAccess)
                              : undefined
                          }
                          // A stopped workspace opens neither dialog, so their controls hide.
                          onQuickOpen={
                            workspaceStopped ? undefined : () => setDialog("quickOpen", true)
                          }
                          syncStatus={syncStatus}
                          failedSaves={failedSaves}
                          otherAccount={otherAccountApplies}
                          ended={shareViewEnded}
                          onOpenConflicts={
                            workspaceStopped ? undefined : () => setDialog("conflictReview", true)
                          }
                          onOpenSyncSettings={openSyncSettings}
                          onConnectServer={cloudSettings.onConnect}
                          onSignInAgain={signInAgain}
                          onOpenNotices={() => setNoticeOpenRequest((n) => n + 1)}
                          showWorkbenchMenu={showWorkbenchMenu}
                          restrictedMode={
                            workspaceTrust.trusted === false
                              ? {
                                  asking: workspaceTrust.asking,
                                  onTrust: () => void trustWorkspace(),
                                }
                              : undefined
                          }
                          wb={expandedId ? { ...wb, sidebarVisible: false } : wb}
                          toggleSidePanel={toggleSidePanel}
                          mutateWb={mutateWb}
                          version={
                            captureAvailable ? (
                              <VersionMenu
                                versions={workspaceVersions}
                                // Out of the workbench, so it waits for the workspace the way
                                // the inert workbench does.
                                disabled={!workspaceIsReady || workspaceStopped}
                                onOpenCompare={openVersionCompareTab}
                                onOpenAllVersions={openVersionsTab}
                                {...(shareVersion ? { onShareVersion: shareVersion } : {})}
                              />
                            ) : undefined
                          }
                        />
                        {shareView &&
                        (!membershipView ||
                          shareBannerText ||
                          shareExcludedPaths.length > 0 ||
                          shareSkipped) ? (
                          <div
                            data-testid="shared-view-banner"
                            data-ended={shareViewEnded || undefined}
                            className={`flex min-h-8 items-center gap-2 border-b border-line px-3 text-[12px] ${
                              shareViewEnded ? "bg-warning/10 text-warning" : "bg-panel text-muted"
                            }`}
                          >
                            {membershipView ? null : (
                              <>
                                <Eye size={12} aria-hidden className="shrink-0" />
                                {shareView.subjectName && (
                                  <span className="max-w-64 truncate font-medium">
                                    {shareView.subjectName}
                                  </span>
                                )}
                                {shareView.granterEmail && (
                                  <span className="shrink-0 font-mono text-[11px]">
                                    {shareView.granterEmail}
                                  </span>
                                )}{" "}
                              </>
                            )}
                            <span className="min-w-0 flex-1 truncate" title={shareBannerText}>
                              {shareBannerText}
                            </span>
                            {shareExcludedPaths.length > 0 ? (
                              <span
                                data-testid="shared-view-excluded"
                                title={shareNoticePaths(shareExcludedPaths).join("\n")}
                                className="flex min-w-0 max-w-[280px] shrink items-center gap-1.5 truncate rounded bg-warning/10 px-1.5 py-0.5 text-[12px] text-warning"
                              >
                                {shareUnjournalableNotice(shareExcludedPaths)}
                              </span>
                            ) : null}
                            {shareSkipped
                              ? shareSkipNoticeLines(shareSkipped, shareView.granterEmail).map(
                                  (line) => (
                                    <span
                                      key={line.kind}
                                      data-testid="shared-view-refused"
                                      data-kind={line.kind}
                                      title={line.detail}
                                      className="flex shrink-0 items-center gap-1.5 rounded bg-warning/10 px-1.5 py-0.5 text-[12px] text-warning"
                                    >
                                      {line.text}
                                      <button
                                        type="button"
                                        data-testid="shared-view-refused-dismiss"
                                        onClick={() => {
                                          const shown = shareSkipped;
                                          setShareSkipped(null);
                                          void bridge()
                                            .dismissShareSkips({
                                              workspaceId,
                                              // The generation on screen. A refusal recorded
                                              // since this render is not acknowledged by this
                                              // click.
                                              generation: shown.generation,
                                            })
                                            // Re-read either way: a stale acknowledgement
                                            // clears nothing, and the newer warning must come
                                            // back.
                                            .then(async () => await reloadShareSkipped())
                                            .catch((error: unknown) => {
                                              setShareSkipped(shown);
                                              reportShellError(
                                                "dohc could not dismiss that Notice.",
                                                error,
                                              );
                                            });
                                        }}
                                        className="shrink-0 rounded border border-warning/40 px-1 text-[12px] text-warning hover:bg-warning/20"
                                      >
                                        Dismiss
                                      </button>
                                    </span>
                                  ),
                                )
                              : null}
                            {/* Changes already sent, and the way to take them back.
              Deliberately not behind the level: a granter can narrow the
              share while changes wait, and a reverse path a downgrade
              removes is not a reverse path. It would strand work in front of
              someone who may never answer it. The relay agrees; withdraw asks
              for membership, not for edit. */}
                            <>
                              {myShareChange && myShareChange.state !== "withdrawn" ? (
                                <span
                                  data-testid="share-changes-state"
                                  data-state={myShareChange.state}
                                  className="flex min-w-0 items-center gap-1.5 text-[12px]"
                                >
                                  <span className="min-w-0 truncate">
                                    {myShareChange.state === "open"
                                      ? `Sent to ${shareGranterName} for review.`
                                      : myShareChange.state === "accepted"
                                        ? `Accepted by ${shareGranterName}.`
                                        : // Declined owes a Next, and this one works right
                                          // here: the editor and the send control both stay.
                                          `Declined by ${shareGranterName}. Your copy still has your changes. Edit again and send new changes.`}
                                  </span>
                                  {myShareChange.state === "open" ? (
                                    <>
                                      <span
                                        data-testid="share-changes-count"
                                        className="shrink-0 rounded-full border border-line bg-panel-2 px-2 py-0.5 text-[12px] text-muted"
                                      >
                                        {myShareChange.files === 1
                                          ? "1 file"
                                          : `${myShareChange.files} files`}
                                      </span>
                                      {/* Submitting is reversible, so the reverse path is
                          visible for as long as it exists. */}
                                      <SecondaryButton
                                        size="row"
                                        data-testid="share-changes-withdraw"
                                        disabled={shareChangesSubmitting}
                                        onClick={() =>
                                          void withdrawShareChanges(myShareChange.proposalId)
                                        }
                                        className="shrink-0"
                                      >
                                        Withdraw
                                      </SecondaryButton>
                                    </>
                                  ) : null}
                                </span>
                              ) : null}
                            </>
                            {/* Sending. Edit level only, and only while the share is live: an
              ended or damaged grant carries no way to send, so offering one
              would be an affordance the grant does not have. */}
                            {shareViewWritable && !membershipView ? (
                              <>
                                {shareChangesEmpty ? (
                                  <span
                                    data-testid="share-changes-empty"
                                    className="min-w-0 truncate text-[12px]"
                                  >
                                    You have no changes to send yet.
                                  </span>
                                ) : null}
                                {/* What the submit did not take. Both are things the recipient
                  would otherwise discover by their work simply not arriving. */}
                                {shareChangesSkipped !== null ? (
                                  <span
                                    data-testid="share-changes-skipped"
                                    data-skipped={shareChangesSkipped.outsideShare || undefined}
                                    data-more-pending={shareChangesSkipped.morePending || undefined}
                                    className="min-w-0 truncate text-[12px] text-warning"
                                  >
                                    {/* Both facts, when both are true. An either/or line drops
                      "more pending" exactly when a submit was largest — the
                      case the count exists to report. */}
                                    {[
                                      shareChangesSkipped.outsideShare === 0
                                        ? null
                                        : shareChangesSkipped.outsideShare === 1
                                          ? "1 file was not sent because it is outside this share."
                                          : `${shareChangesSkipped.outsideShare} files were not sent because they are outside this share.`,
                                      shareChangesSkipped.morePending
                                        ? "More changes are waiting. Send again to send the rest."
                                        : null,
                                    ]
                                      .filter((line) => line !== null)
                                      .join(" ")}
                                  </span>
                                ) : null}
                                <SecondaryButton
                                  size="row"
                                  data-testid="share-changes-send"
                                  disabled={shareChangesSubmitting || !workspaceIsReady}
                                  onClick={() => void sendShareChanges()}
                                  className="shrink-0"
                                >
                                  <Send size={12} aria-hidden />
                                  {shareChangesSubmitting ? "Sending…" : "Send changes"}
                                </SecondaryButton>
                              </>
                            ) : null}
                            {!shareViewEnded && !shareViewDamaged && !membershipView ? (
                              <SecondaryButton
                                size="row"
                                data-testid="shared-view-refresh"
                                disabled={shareRefreshing || !workspaceIsReady}
                                onClick={() => void refreshShareView()}
                                className="shrink-0"
                              >
                                <RefreshCw
                                  size={12}
                                  aria-hidden
                                  className={shareRefreshing ? "animate-spin" : undefined}
                                />
                                {shareRefreshing ? "Refreshing…" : "Refresh"}
                              </SecondaryButton>
                            ) : null}
                          </div>
                        ) : null}
                        <div className="flex min-h-0 flex-1 bg-panel" ref={workbenchRef}>
                          <ChatUnreadWatcher
                            workspaceId={workspaceId}
                            enabled={watchChatUnread}
                            localSidebarOpen={
                              explorerChatsEnabled &&
                              !shareView &&
                              (canvasChatPicker ||
                                (wb.sidebarVisible && activeRailView === "chats"))
                            }
                            onError={reportChatsError}
                            triggerRef={chatUnreadTriggerRef}
                            onUnread={setChatUnread}
                            runRevision={chatRunRevision}
                          />
                          <ActivityBar
                            chatsActive={focusedTabPath === CHATS_TAB_PATH}
                            onOpenChats={() => {
                              if (wb.sidebarVisible && activeRailView === "chats")
                                mutateWb((state) => showView(state, "explorer"));
                              openChatsTab();
                            }}
                            activeView={shownWb.activeView}
                            sidebarVisible={wb.sidebarVisible && !expandedId}
                            graphActive={graphActive}
                            showChats={showWorkspaceRailViews}
                            showSharing={showWorkspaceRailViews}
                            hasConflict={syncStatus?.state === "conflict"}
                            chatsUnreadCount={chatRailUnread.count}
                            chatsActivity={chatRailUnread.activity}
                            onSelectView={(view) => {
                              if (view === "history") setHistoryScope(null);
                              if (expandedId) {
                                setExpanded(null);
                                mutateWb((state) => showView(state, view));
                                return;
                              }
                              if (
                                view === "chats" &&
                                wb.sidebarVisible &&
                                activeRailView === "chats"
                              ) {
                                mutateWb((state) => showView(state, "explorer"));
                                return;
                              }
                              mutateWb((state) =>
                                setView(
                                  !showWorkspaceRailViews &&
                                    (state.activeView === "chats" || state.activeView === "sharing")
                                    ? { ...state, activeView: "explorer" }
                                    : state,
                                  view,
                                ),
                              );
                            }}
                            onViewPointed={(view) => {
                              if (view === "sharing") preloadSharingView();
                            }}
                            onOpenGraph={openGraphTab}
                            onOpenGraphBeside={openGraphBeside}
                            onGraphPointed={preloadGraph}
                            onOpenSettings={() => openSettings()}
                            viewsDisabled={!workbenchRestored || workspaceStopped}
                            notices={
                              <NoticeCenter
                                host={floatingCanvas ? "corner" : "rail"}
                                agentRunning={agentRunState.active}
                                workspaceId={workspaceId}
                                openRequest={noticeOpenRequest}
                                activeAgentRun={activeAgentRun}
                                onOpenHistory={openHistoryView}
                                statusNotices={folderMissing ? NO_NOTICES : statusNotices}
                                keptTyping={keptTyping.keptTyping}
                                onDismissKeptTyping={keptTyping.dismiss}
                                shareChangeNotices={shareChangeNotices}
                                onReviewShareChanges={setReviewProposalId}
                                workspaceErrors={folderMissing ? NO_NOTICES : workspaceErrors}
                                onRetryWorkspaceError={retryShellError}
                                onWorkspaceErrorAction={runShellErrorAction}
                                onHideWorkspaceError={hideShellError}
                                onReadWorkspaceError={readWorkspaceError}
                                onDismissWorkspaceError={dismissWorkspaceError}
                                onWorkspaceErrorShown={reportsNoticeShown}
                                onOpenTarget={openNoticeRowTarget}
                                {...crashReportNotice}
                                automationHolds={automationHolds}
                                onAllowAutomationHold={allowAutomationHold}
                                automationHoldsUnreadable={automationHoldsUnreadable}
                                onResetAutomationHolds={resetAutomationHolds}
                                onRevealAutomationHolds={revealAutomationHolds}
                                {...sentNoticeProps}
                                automationStops={automationStops}
                                onDismissAutomationStops={dismissAutomationStops}
                              />
                            }
                          >
                            {wb.sidebarVisible && !expandedId ? (
                              <ShellSidePanel
                                wb={shownWb}
                                mutateWb={mutateWb}
                                sidePanelTitle={sidePanelTitle}
                                explorerView={explorerView}
                                chatsView={chatsPanelView}
                                historyView={historyTimeline}
                                sharingView={
                                  <PreloadableFallback
                                    fallback={
                                      <PendingState layout="panel" label="Loading Sharing…" />
                                    }
                                  >
                                    <LazySharingView {...sharingViewProps} />
                                  </PreloadableFallback>
                                }
                                search={search}
                                openSearchResult={openSearchResult}
                                files={files}
                                listingVisibility={listingVisibility}
                                openPathWithHeading={openPathWithHeading}
                              />
                            ) : null}
                          </ActivityBar>
                          <div
                            data-testid="workspace-workbench"
                            inert={!workbenchRestored || workspaceStopped ? true : undefined}
                            className="flex min-w-0 flex-1"
                          >
                            {/* Editor area: independently active editor groups. Each group can
            host any tab surface, and its tab row carries the open
            document's actions. */}
                            <main
                              className={`relative mb-2 mr-2 flex min-w-0 flex-1 flex-col overflow-y-hidden rounded-xl bg-bg shadow-[0_0_0_1px_var(--dohc-line)] ${canvas && !expandedId ? "overflow-x-auto" : "overflow-x-hidden"}`}
                              data-desk={
                                canvas && !expandedId
                                  ? "canvas"
                                  : !shareView &&
                                      !canvas &&
                                      (!focusedTabPath || focusedTabPath === HOME_TAB_PATH)
                                    ? "start"
                                    : undefined
                              }
                            >
                              {(canvas || restorable || !shareView) && (
                                <CanvasBar
                                  groups={wb.editorGroups}
                                  labels={tabLabels}
                                  active={wb.activeEditorGroup}
                                  expanded={!!expandedId}
                                  onAdd={
                                    !shareView &&
                                    !workspaceStopped &&
                                    focusedTabPath &&
                                    focusedTabPath !== HOME_TAB_PATH
                                      ? () => addWidget(HOME_TAB_PATH)
                                      : undefined
                                  }
                                  onRestore={restorable ? reopenClosedTab : undefined}
                                  onDismiss={
                                    tuckedApp && keptAppTabs.current.includes(tuckedApp.path)
                                      ? () => {
                                          closedTabs.current.pop();
                                          refreshClosedTabs();
                                        }
                                      : undefined
                                  }
                                  onReturn={() => setExpanded(null)}
                                  onFocus={focusWorkbenchEditorGroup}
                                  onMove={(id, index) => {
                                    const current = wbRef.current;
                                    const next = reorderEditorGroup(current, id, index);
                                    if (next.activeEditorGroup !== current.activeEditorGroup)
                                      invalidateDeferredFileOpenForGroupChange(
                                        current.activeEditorGroup,
                                        next.activeEditorGroup,
                                      );
                                    mutateWb(() => next);
                                  }}
                                >
                                  {chatsAvailable && !shareView && (
                                    <CanvasChat
                                      key={workspaceId}
                                      workspaceId={workspaceId}
                                      open={canvasChatPicker}
                                      onOpenChange={(open) => {
                                        setCanvasChatPicker(open);
                                        if (open) chatUnreadTriggerRef.current();
                                      }}
                                      active={activeAgentRun}
                                      onError={reportChatsError}
                                      items={() => [
                                        ...canvasRows().map(({ title, nav }) => {
                                          const agent =
                                            nav.level === "channel" && nav.channel.kind === "agent";
                                          const blocked =
                                            agent && agentWidgetPath
                                              ? switchBlocks.get(agentWidgetPath)
                                              : undefined;
                                          return {
                                            id:
                                              nav.level === "channel"
                                                ? nav.channel.id
                                                : nav.conversationId,
                                            label: title,
                                            description:
                                              blocked ??
                                              (agent
                                                ? agentWidgetPath ===
                                                  chatTabPath({
                                                    kind: "channel",
                                                    id: nav.channel.id,
                                                  })
                                                  ? "On canvas"
                                                  : "Agent chat"
                                                : undefined),
                                            disabled: !!blocked,
                                            onSelect: () =>
                                              agent
                                                ? showAgent(
                                                    chatEditors.prepare(nav),
                                                    agentWidgetPath,
                                                  )
                                                : addWidget(chatEditors.prepare(nav)),
                                          };
                                        }),
                                        {
                                          id: "all",
                                          label: "All chats",
                                          onSelect: () =>
                                            addWidget(chatEditors.prepare({ level: "feed" })),
                                        },
                                        {
                                          id: "add",
                                          label: "Connect an agent…",
                                          onSelect: () => openAddAgent(),
                                        },
                                      ]}
                                    />
                                  )}
                                </CanvasBar>
                              )}
                              <EditorGroupLayout
                                questions={
                                  oneChat && !expandedId && !chatBesideData ? questions : null
                                }
                                expandedGroupId={expandedId}
                                groups={wb.editorGroups.map((editorGroup, groupIndex) => {
                                  const isRightmostGroup =
                                    groupIndex === wb.editorGroups.length - 1;
                                  const tabPath = editorGroup.activeTab;
                                  const tab = editorGroup.tabs.find(
                                    (candidate) => candidate.path === tabPath,
                                  );
                                  const editorCallbacks = tab
                                    ? callbacksForEditor(editorGroup.id, tab)
                                    : null;
                                  const groupTab = parseTab(tabPath);
                                  const groupSiteRoot =
                                    groupTab?.kind === "site" ? groupTab.siteRoot : null;
                                  const groupCollectionPath =
                                    groupTab?.kind === "collection"
                                      ? groupTab.collectionPath
                                      : null;
                                  const groupCollectionAllows =
                                    groupCollectionPath === null
                                      ? null
                                      : pathAllows(shareWindow, groupCollectionPath);
                                  const groupScrollTarget =
                                    searchScrollTarget?.groupId === editorGroup.id &&
                                    searchScrollTarget.path === tabPath
                                      ? searchScrollTarget
                                      : undefined;
                                  // One file's view with the shell's wiring: in the group's file tab, or, for
                                  // `recordBody`, as the page body of the record a Collection tab shows in its
                                  // panel. The body registers its save state and draft flush under the Collection
                                  // tab, which mounts no editor of its own, so closing that tab, an Explorer
                                  // operation and a version switch wait for its text as they do for a file tab's.
                                  const fileInspector = (
                                    path: string,
                                    callbacks: NonNullable<typeof editorCallbacks>,
                                    onEditorReady?: Parameters<NewPageFile>[0],
                                    recordBody = false,
                                  ) => (
                                    <FileInspector
                                      key={path}
                                      onEditorReady={onEditorReady}
                                      workspaceId={workspaceId}
                                      path={path}
                                      fileOpenStartMark={fileOpenStartMark(editorGroup.id)}
                                      refreshCauses={refreshCauses}
                                      versionId={activeVersionId}
                                      onOpenPath={openPathWithHeading}
                                      drawingCollaboration={chatCollaboration}
                                      // A search or heading jump opens the file's tab, never a record's body.
                                      scrollTarget={recordBody ? undefined : groupScrollTarget}
                                      headingTarget={
                                        !recordBody &&
                                        headingTarget?.groupId === editorGroup.id &&
                                        headingTarget.path === path
                                          ? headingTarget.target
                                          : undefined
                                      }
                                      onScrollConsumed={consumeSearchScrollTarget}
                                      iconRequest={
                                        !recordBody &&
                                        iconRequest?.workspaceId === workspaceId &&
                                        iconRequest.groupId === editorGroup.id &&
                                        iconRequest.path === path
                                          ? iconRequest.nonce
                                          : undefined
                                      }
                                      onIconRequestConsumed={consumeIconRequest}
                                      onSaveStateChange={callbacks.onSaveStateChange}
                                      // A document in an Edit share view that turns read-only may
                                      // mean the owner ended access. The refresh asks the relay, and
                                      // only the relay says so.
                                      onLiveReadOnly={
                                        shareViewWritable ? refreshAfterLiveReadOnly : undefined
                                      }
                                      surfaceKey={recordBody ? undefined : editorGroup.id}
                                      onSurfaceReady={
                                        recordBody ? undefined : onRestoredFileSurfaceReady
                                      }
                                      registerDraftFlush={callbacks.registerDraftFlush}
                                      registerSourceToggle={callbacks.registerSourceToggle}
                                      // A record's body takes focus only when a person puts it there.
                                      autoFocus={
                                        !recordBody && wb.activeEditorGroup === editorGroup.id
                                      }
                                      knownMarkdownFiles={markdownWikilinkFiles}
                                      appFolder={appEntries.get(path) ?? null}
                                      inAppFolder={inAppFolder(path)}
                                      appLookup={workspaceApps.lookup}
                                      onRunApp={openAppTab}
                                      onButtonError={documentReports.onError}
                                      onButtonNotice={documentReports.onNotice}
                                      onSwitchAccount={openSyncSettings}
                                      onClosePath={closePathTabs}
                                      onOpenRecordHistory={recordHistory.open}
                                      accessEnded={shareViewEnded}
                                      captureHeld={
                                        heldFiles?.some(
                                          (file) =>
                                            file.workspaceId === workspaceId && file.path === path,
                                        ) ?? false
                                      }
                                      onRetryHeldCapture={retryHeldCapture}
                                      allows={pathAllows(shareWindow, path)}
                                      // The lists name this workspace's own notes, never a received share's.
                                      levelMark={
                                        membershipView
                                          ? levelMark(
                                              shareAccess,
                                              shareViewEnded,
                                              shareSenderShort,
                                              otherAccountApplies,
                                            )
                                          : null
                                      }
                                      liveEditingPaused={liveEditingPaused.get(path)}
                                      pendingShare={pendingShareWhileOpen.has(path)}
                                      onOpenLiveDocuments={openLiveDocumentsAt}
                                      {...openToEditOffer(path, tabPath)}
                                      onSharePath={onSharePath}
                                      recordBody={recordBody}
                                      groupId={editorGroup.id}
                                      isActiveDocument={
                                        !recordBody &&
                                        activeDocumentPath === path &&
                                        wb.activeEditorGroup === editorGroup.id
                                      }
                                      sharing={aboutAccessContext.sharing === true}
                                      sharesRevision={sharesRevision}
                                      provenanceNotices={aboutNotices}
                                      onOpenMomentDiff={recordBody ? undefined : openMomentDiffTab}
                                      onOpenAboutSection={recordBody ? undefined : openAboutSection}
                                      onUndoAgentRun={
                                        !recordBody && canUndoAgentRun
                                          ? openAgentRunUndo
                                          : undefined
                                      }
                                      onUndoRestoreBatch={
                                        !recordBody && canUndoAgentRun
                                          ? openRestoreBatchUndo
                                          : undefined
                                      }
                                      online={
                                        syncStatus?.state !== "sync-failed" &&
                                        syncStatus?.state !== "not-connected"
                                      }
                                      signedIn={cloudStatus?.connected === true}
                                      historyEnabled={
                                        !recordBody &&
                                        captureDecided &&
                                        historyReadable(syncStatus) &&
                                        !historyPaused
                                      }
                                      accessEnabled={
                                        !recordBody &&
                                        !versionPending &&
                                        (pathAllows(shareWindow, path).received ||
                                          (captureAvailable &&
                                            (cloudStatus !== null
                                              ? cloudStatus.workspaceSynced === true ||
                                                cloudStatus.syncPause != null
                                              : cloudStatusUnreadable)))
                                      }
                                    />
                                  );
                                  return {
                                    id: editorGroup.id,
                                    size: editorGroup.size,
                                    kind: groupTab?.kind ?? "home",
                                    content: (
                                      <EditorGroupFrame
                                        onShareIntent={preloadShareDialog}
                                        tabs={(actionsRef) => (
                                          <EditorTabs
                                            actionsRef={actionsRef}
                                            groupId={editorGroup.id}
                                            tabs={editorGroup.tabs}
                                            activeTab={tabPath}
                                            activeTabDirty={!!tabPath && dirtyPaths.has(tabPath)}
                                            tabLabels={tabLabels}
                                            tabGlyphs={chatEditors.glyphs}
                                            tabIcons={tabIcons}
                                            tabUnread={
                                              workspaceStopped || (membershipView && shareViewEnded)
                                                ? undefined
                                                : chatEditors.unread
                                            }
                                            files={fileEntries}
                                            recoveryPaths={recoveryPaths}
                                            groupNumber={groupIndex + 1}
                                            onActivate={activateEditorTab}
                                            onPress={pressEditorTab}
                                            onExpand={
                                              canvas && !expandedId ? expandWidget : undefined
                                            }
                                            onClose={closeFileTab}
                                            onContextMenu={showTabContextMenu}
                                            onMove={moveFileTab}
                                            onMoveToGroup={moveFileTabToGroup}
                                            onCreateGroupRight={openEditorGroupRight}
                                            onNewTab={openHomeTab}
                                            {...(wb.editorGroups.length > 1
                                              ? { onCloseGroup: closeGroupAfterFlush }
                                              : {})}
                                            {...(tabPath &&
                                            !TAB_KINDS[groupTab?.kind ?? "removed"].virtual &&
                                            pathAllows(shareWindow, tabPath).shareable
                                              ? { onShare: onSharePath }
                                              : {})}
                                          />
                                        )}
                                      >
                                        <div className="flex min-h-0 flex-1 flex-col">
                                          {/* The editor island: a document/tab view that throws (hostile
                markdown tripping the WYSIWYG parse, a failed editor chunk, a
                view bug) contains to this pane — tabs, explorer, and rail
                stay alive, and switching or closing the tab recovers. */}
                                          <ErrorBoundary
                                            scope="editor"
                                            resetKeys={[tabPath, workspaceId, versionEpoch]}
                                          >
                                            {(() => {
                                              switch (groupTab?.kind) {
                                                case "home":
                                                  return renderHomeCanvas();
                                                case "graph":
                                                  return (
                                                    <PreloadableFallback
                                                      fallback={
                                                        <PendingState
                                                          layout="panel"
                                                          label="Loading Graph…"
                                                        />
                                                      }
                                                    >
                                                      <LazyGraphView
                                                        workspaceId={workspaceId}
                                                        activePath={activeDocumentPath}
                                                        refreshKey={graphKey}
                                                        onOpenPath={openPathWithHeading}
                                                        onOpenChatThread={openGraphChatThread}
                                                        chatMentionsAvailable={captureAvailable}
                                                        variant="page"
                                                        onError={reportShellError}
                                                      />
                                                    </PreloadableFallback>
                                                  );
                                                case "history":
                                                  return (
                                                    <div
                                                      data-testid="history-page"
                                                      className="flex min-h-0 flex-1 flex-col bg-bg"
                                                    >
                                                      {historyTimeline}
                                                    </div>
                                                  );
                                                case "momentDiff":
                                                  return (
                                                    // A persisted moment-diff tab reads the capture capability,
                                                    // like every other surface main's capture serves. Gating it on
                                                    // the share fact alone left the failed-build cause open: the
                                                    // page still mounted, called readEngineMoment and fell into its
                                                    // own error state.
                                                    // A shared view opens a moment its share imported, read-only.
                                                    !(shareView
                                                      ? captureDecided &&
                                                        historyReadable(syncStatus)
                                                      : captureAvailable) ? (
                                                      !captureDecided ? (
                                                        // Main has not decided yet. The tab must not mount the page
                                                        // and must not state a capability either: neither read the
                                                        // shell has done proves anything about what main recorded,
                                                        // so this window gets a load state, not a claim.
                                                        <PendingState
                                                          layout="panel"
                                                          label="Loading History…"
                                                        />
                                                      ) : (
                                                        // Main decided, and the answer was no recorder — or the
                                                        // renderer's own read failed, which asserts nothing. The
                                                        // History placeholder's line, chosen by the cause main
                                                        // established: this tab is a history surface, and one cause
                                                        // deserves one sentence wherever it is stated.
                                                        <div
                                                          data-testid="moment-diff-off"
                                                          className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                        >
                                                          {historyOffCopy}
                                                        </div>
                                                      )
                                                    ) : (
                                                      <EngineMomentDiffPage
                                                        workspaceId={workspaceId}
                                                        tabPath={tabPath ?? ""}
                                                        readOnly={!!shareView}
                                                        onBeforeRestore={beginLineageOperation}
                                                        onOpenFile={openFile}
                                                        onOpenRulesFile={openHistoryRulesFile}
                                                        onPathResolved={resolveMomentDiffPath}
                                                        registerActiveUndo={
                                                          editorCallbacks?.registerActiveUndo ??
                                                          (() => undefined)
                                                        }
                                                        onRestored={onHistoryRestored}
                                                        onClosePath={closePathTabs}
                                                        onStopAndRestore={stopAndRestore.open}
                                                        onError={reportRestoreError}
                                                        onSettled={clearIdentity}
                                                        historyAnswer={
                                                          engineHistory ?? engineHistoryPolicyError
                                                        }
                                                        onReopenRestore={reopenRestore}
                                                        restoreRequested={
                                                          restoreRequest?.workspaceId ===
                                                            workspaceId &&
                                                          restoreRequest.momentId ===
                                                            groupTab.momentId
                                                        }
                                                        onRestoreRequestTaken={takeRestoreRequest}
                                                        steps={
                                                          groupTab.momentId === null
                                                            ? undefined
                                                            : momentSteps.get(groupTab.momentId)
                                                        }
                                                        onOpenMoment={openMomentDiffTab}
                                                        onUndoAgentRun={
                                                          canUndoAgentRun
                                                            ? openAgentRunUndo
                                                            : undefined
                                                        }
                                                        onUndoRestoreBatch={
                                                          canUndoAgentRun
                                                            ? openRestoreBatchUndo
                                                            : undefined
                                                        }
                                                        isPathReadOnly={(momentPath) =>
                                                          !pathAllows(shareWindow, momentPath)
                                                            .undoable
                                                        }
                                                      />
                                                    )
                                                  );
                                                case "versionCompare":
                                                  return (
                                                    // A persisted compare tab reads the version capability, like
                                                    // every other version entry point. The share fact alone is not
                                                    // enough: on a workspace whose capture build failed the page
                                                    // would still mount, call listWorkspaceVersions and
                                                    // compareWorkspaceVersions, and say "Could not compare with
                                                    // Main."
                                                    !captureAvailable ? (
                                                      shareView ? (
                                                        // A persisted compare tab on a shared view. The page
                                                        // asks main for the versions, and a shared view has none.
                                                        // The tab stays closeable and states the capability.
                                                        <div
                                                          data-testid="version-compare-share-view"
                                                          className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                        >
                                                          A shared view has no versions to compare.
                                                          Close this tab to go back to the shared
                                                          files.
                                                        </div>
                                                      ) : !captureDecided ? (
                                                        // Main has not decided yet. The tab must not mount the page
                                                        // and must not state a capability either: neither read the
                                                        // shell has done proves anything about what main recorded,
                                                        // so this window gets a load state, not a claim.
                                                        <PendingState
                                                          layout="panel"
                                                          label="Loading versions…"
                                                        />
                                                      ) : (
                                                        // Main decided, and the answer was no recorder — or the
                                                        // renderer's own read failed, which asserts nothing. One
                                                        // line, chosen by the cause main established, and never an
                                                        // assertion about what is on disk.
                                                        <div
                                                          data-testid="version-compare-off"
                                                          className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                        >
                                                          {versionCompareOffCopy(syncStatus)}
                                                        </div>
                                                      )
                                                    ) : (
                                                      <VersionComparePage
                                                        // Remount per version and per state change so the diff
                                                        // always reflects the latest disk/engine state.
                                                        key={`${tabPath}:${versionEpoch}`}
                                                        workspaceId={workspaceId}
                                                        versionId={groupTab.versionId ?? "main"}
                                                        versions={workspaceVersions}
                                                        disabled={
                                                          !workspaceIsReady || workspaceStopped
                                                        }
                                                      />
                                                    )
                                                  );
                                                case "whatsNew":
                                                  return <WhatsNewPage appVersion={appVersion} />;
                                                case "versions":
                                                  return !captureAvailable ? (
                                                    shareView ? (
                                                      <div
                                                        data-testid="versions-share-view"
                                                        className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                      >
                                                        A shared view has no versions. Close this
                                                        tab to go back to the shared files.
                                                      </div>
                                                    ) : !captureDecided ? (
                                                      <PendingState
                                                        layout="panel"
                                                        label="Loading versions…"
                                                      />
                                                    ) : (
                                                      <div
                                                        data-testid="versions-off"
                                                        className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                      >
                                                        {versionCompareOffCopy(syncStatus)}
                                                      </div>
                                                    )
                                                  ) : (
                                                    <VersionsPage
                                                      workspaceId={workspaceId}
                                                      versions={workspaceVersions}
                                                      disabled={
                                                        !workspaceIsReady || workspaceStopped
                                                      }
                                                      historyKey={versionsHistoryKey}
                                                      versionKey={versionEpoch}
                                                      onOpenCompare={openVersionCompareTab}
                                                      onReviewConflicts={() =>
                                                        setDialog("conflictReview", true)
                                                      }
                                                      notices={noticeOwner}
                                                    />
                                                  );
                                                case "chat":
                                                  return (
                                                    <>
                                                      {/* Direct messages belong to the signed-in account and live on
                                                      its server, so they open wherever the workspace's own chats
                                                      cannot: no recording, a shared view. */}
                                                      {chatsAvailable ||
                                                      groupTab.target.kind === "dm" ||
                                                      groupTab.target.kind === "new" ? (
                                                        <div className="flex min-h-0 flex-1 flex-col">
                                                          {agentsRestricted ? (
                                                            <RestrictedAgentsBand
                                                              compact={
                                                                canvas &&
                                                                chatEditors.glyphs.get(
                                                                  groupTab.path,
                                                                ) === "agent"
                                                              }
                                                              asking={workspaceTrust.asking}
                                                              onTrust={() => void trustWorkspace()}
                                                            />
                                                          ) : null}
                                                          <PreloadableFallback
                                                            fallback={
                                                              <PendingState
                                                                layout="panel"
                                                                label="Loading Chats…"
                                                              />
                                                            }
                                                          >
                                                            {renderChat(groupTab.path, () => {
                                                              if (tab)
                                                                closeTabsAfterFlush([
                                                                  {
                                                                    groupId: editorGroup.id,
                                                                    tab,
                                                                  },
                                                                ]);
                                                            })}
                                                          </PreloadableFallback>
                                                        </div>
                                                      ) : shareView ? (
                                                        // A persisted Chats tab on a shared view. A share never
                                                        // touches the Settings flag, so the copy must not blame it.
                                                        // A shared view has chat per file, and this tab is the
                                                        // workspace-wide listing it does not get, so the copy states
                                                        // the capability the reader does have and points at the
                                                        // surface that answers.
                                                        <div
                                                          data-testid="chats-page-share-view"
                                                          className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                        >
                                                          A shared view lists no chats. Open a
                                                          shared file to chat about it.
                                                        </div>
                                                      ) : !captureDecided ? (
                                                        // Main has not decided yet — a load state, not a claim.
                                                        <PendingState
                                                          layout="panel"
                                                          label="Loading Chats…"
                                                        />
                                                      ) : (
                                                        // Main decided, and the answer was no capture: the engine flag
                                                        // is off, the settings file is unreadable, or the capture
                                                        // build failed. The copy must not blame the flag for all
                                                        // three.
                                                        <div
                                                          data-testid="chats-page-off"
                                                          className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
                                                        >
                                                          {chatsOffCopy(syncStatus)}
                                                        </div>
                                                      )}
                                                    </>
                                                  );
                                                case "site":
                                                  return groupSiteRoot ? null : (
                                                    <InvalidSitePathFallback
                                                      activeTab={tabPath}
                                                      onClose={() => {
                                                        if (tabPath)
                                                          closeFileTab(editorGroup.id, tabPath);
                                                      }}
                                                    />
                                                  );
                                                case "transactionalCollection":
                                                  return (
                                                    <div className="flex min-h-0 flex-1 flex-col">
                                                      {validPausedAppReview &&
                                                      validPausedAppReview.datasetPath ===
                                                        groupTab.datasetPath ? (
                                                        <div
                                                          data-testid="app-review-return-bar"
                                                          className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line bg-panel px-3 text-[12px] text-muted"
                                                        >
                                                          <span className="flex min-w-0 items-center gap-2">
                                                            <ArrowLeft
                                                              size={13}
                                                              aria-hidden
                                                              className="shrink-0"
                                                            />
                                                            <span className="truncate">
                                                              Reviewing {validPausedAppReview.title}
                                                            </span>
                                                          </span>
                                                          <SecondaryButton
                                                            ref={
                                                              editorGroup.id ===
                                                              validPausedAppReview.groupId
                                                                ? appReviewReturnButtonRef
                                                                : undefined
                                                            }
                                                            size="compact"
                                                            data-testid="app-review-return-button"
                                                            onClick={() => {
                                                              reopenAppReview(validPausedAppReview);
                                                            }}
                                                          >
                                                            Back to Review app
                                                          </SecondaryButton>
                                                        </div>
                                                      ) : null}
                                                      <PreloadableFallback
                                                        fallback={
                                                          <PendingState
                                                            layout="panel"
                                                            label="Loading Collection…"
                                                          />
                                                        }
                                                      >
                                                        <LazyTransactionalCollection
                                                          key={`${workspaceId}:${tabPath}`}
                                                          workspaceId={workspaceId}
                                                          datasetPath={groupTab.datasetPath}
                                                          tableId={groupTab.tableId}
                                                          onCurrentData={
                                                            chatBesideData &&
                                                            tabPath === focusedTabPath &&
                                                            editorGroup.id === wb.activeEditorGroup
                                                              ? setCurrentData
                                                              : source?.id === editorGroup.id
                                                                ? reportCanvasData
                                                                : undefined
                                                          }
                                                          icon={
                                                            dataCollections.find(
                                                              (entry) =>
                                                                entry.datasetPath ===
                                                                  groupTab.datasetPath &&
                                                                entry.tableId === groupTab.tableId,
                                                            )?.icon
                                                          }
                                                          onOpenFile={(path) => openFile(path)}
                                                          onTitle={(title) =>
                                                            resolveCollectionTitle(
                                                              groupTab.path,
                                                              title,
                                                            )
                                                          }
                                                          onOpenScheduleSettings={() =>
                                                            openSettings("advanced")
                                                          }
                                                          role={
                                                            !shareView
                                                              ? "owner"
                                                              : membershipRole === "admin"
                                                                ? "admin"
                                                                : "member"
                                                          }
                                                          onLifecycleChanged={() => {
                                                            void refreshDatasets().catch((error) =>
                                                              reportShellError(
                                                                "dohc could not refresh Collections.",
                                                                error,
                                                              ),
                                                            );
                                                            // A deleted Collection's folder holds its files still, now as plain files on Home.
                                                            void refreshCollections();
                                                          }}
                                                          onError={collectionReports.onError}
                                                          onKeepCollections={
                                                            keepCollectionsWithList
                                                          }
                                                          onSettled={collectionReports.onSettled}
                                                          onNotice={collectionReports.onNotice}
                                                          historyRequest={
                                                            collectionHistoryTab?.tab === tab
                                                              ? collectionHistoryTab
                                                              : null
                                                          }
                                                          onHistoryShown={clearCollectionHistory}
                                                          formRequest={
                                                            formTab && formTab.tab === tab
                                                              ? formTab.datasetId
                                                              : undefined
                                                          }
                                                          onFormShown={() => setFormTab(null)}
                                                          automationFocus={
                                                            automationFocus?.dataset
                                                              ?.datasetPath ===
                                                              groupTab.datasetPath &&
                                                            automationFocus.dataset.tableId ===
                                                              groupTab.tableId
                                                              ? automationFocus
                                                              : null
                                                          }
                                                          onAutomationFocused={clearAutomationFocus}
                                                          initialOpenRecord={
                                                            tabPath === null
                                                              ? null
                                                              : (wb.openRecords[tabPath] ?? null)
                                                          }
                                                          onOpenRecordChange={(record) => {
                                                            if (tabPath !== null)
                                                              mutateWb((state) =>
                                                                setCollectionOpenRecord(
                                                                  state,
                                                                  tabPath,
                                                                  record,
                                                                ),
                                                              );
                                                          }}
                                                          initialRecordPanelWidth={
                                                            wb.recordPanelWidth
                                                          }
                                                          onRecordPanelWidthChange={(width) =>
                                                            mutateWb((state) =>
                                                              setRecordPanelWidth(state, width),
                                                            )
                                                          }
                                                          suppressRightPanel={
                                                            wb.aboutVisible &&
                                                            aboutHasSubject &&
                                                            !chatBesideData &&
                                                            isRightmostGroup
                                                          }
                                                          onOpenRightPanel={
                                                            isRightmostGroup && !chatBesideData
                                                              ? closeAboutRail
                                                              : undefined
                                                          }
                                                          onFormCreated={(appRoot, title) => {
                                                            void refreshFiles().catch((error) =>
                                                              reportShellError(
                                                                "dohc could not refresh workspace files.",
                                                                error,
                                                              ),
                                                            );
                                                            if (
                                                              openVirtualTab(
                                                                siteTabPath(appRoot),
                                                                true,
                                                                openTabOnce,
                                                              )
                                                            ) {
                                                              appReviewCollectionHost.openReview({
                                                                workspaceId,
                                                                appRoot,
                                                                formSource: tabPath
                                                                  ? {
                                                                      groupId: editorGroup.id,
                                                                      collection: tabPath,
                                                                    }
                                                                  : undefined,
                                                                title,
                                                                versionId: currentVersionId,
                                                                localApproval: "tab",
                                                              });
                                                            }
                                                          }}
                                                        />
                                                      </PreloadableFallback>
                                                    </div>
                                                  );
                                                case "collection":
                                                  return groupCollectionPath ? (
                                                    <PreloadableFallback
                                                      fallback={
                                                        <PendingState
                                                          layout="panel"
                                                          label="Loading Collection…"
                                                        />
                                                      }
                                                    >
                                                      <LazyCollectionPage
                                                        key={`${tabPath}:${collectionLineage}`}
                                                        workspaceId={workspaceId}
                                                        collectionPath={groupCollectionPath}
                                                        readOnly={!groupCollectionAllows?.editable}
                                                        receivedShare={
                                                          groupCollectionAllows?.received
                                                        }
                                                        accessEnded={shareViewEnded}
                                                        writeRefusal={
                                                          shareView ? shareWriteRefusal : undefined
                                                        }
                                                        activeViewName={
                                                          wb.collectionViews[groupCollectionPath] ??
                                                          null
                                                        }
                                                        onActiveViewChange={(viewName) =>
                                                          mutateWb((state) =>
                                                            setCollectionActiveView(
                                                              state,
                                                              groupCollectionPath,
                                                              viewName,
                                                            ),
                                                          )
                                                        }
                                                        onNewRecord={createCollectionRecord}
                                                        onOpenRecord={openFile}
                                                        // The record a tab shows open stays with the tab, by the record's id.
                                                        initialOpenRecord={
                                                          tabPath === null
                                                            ? null
                                                            : (wb.openRecords[tabPath] ?? null)
                                                        }
                                                        onOpenRecordChange={(record) => {
                                                          if (tabPath !== null)
                                                            mutateWb((state) =>
                                                              setCollectionOpenRecord(
                                                                state,
                                                                tabPath,
                                                                record,
                                                              ),
                                                            );
                                                        }}
                                                        initialRecordPanelWidth={
                                                          wb.recordPanelWidth
                                                        }
                                                        onRecordPanelWidthChange={(width) =>
                                                          mutateWb((state) =>
                                                            setRecordPanelWidth(state, width),
                                                          )
                                                        }
                                                        suppressRightPanel={
                                                          wb.aboutVisible &&
                                                          aboutHasSubject &&
                                                          isRightmostGroup
                                                        }
                                                        onOpenRightPanel={
                                                          isRightmostGroup
                                                            ? closeAboutRail
                                                            : undefined
                                                        }
                                                        renderRecordBody={
                                                          tab && editorCallbacks
                                                            ? (path) => (
                                                                <RecordBody
                                                                  bodies={recordBodies}
                                                                  groupId={editorGroup.id}
                                                                  tab={tab}
                                                                  path={path}
                                                                >
                                                                  {fileInspector(
                                                                    path,
                                                                    editorCallbacks,
                                                                    undefined,
                                                                    true,
                                                                  )}
                                                                </RecordBody>
                                                              )
                                                            : undefined
                                                        }
                                                        // What a record's body holds unsaved is saved before the record leaves the panel, as before a file tab closes.
                                                        settleRecordBody={
                                                          tab
                                                            ? (then) =>
                                                                commitAfterTabFlush(
                                                                  editorGroup.id,
                                                                  tab,
                                                                  "dohc could not save this record's page. The record stays open.",
                                                                  then,
                                                                )
                                                            : undefined
                                                        }
                                                        // A file under shared-with-me is no record of this workspace's Collections, so it has no History.
                                                        onOpenRecordHistory={
                                                          groupCollectionAllows?.mounted
                                                            ? undefined
                                                            : recordHistory.open
                                                        }
                                                        onOpenMomentDiff={
                                                          groupCollectionAllows?.mounted
                                                            ? undefined
                                                            : openMomentDiffTab
                                                        }
                                                        onOpenFile={(path) => openFile(path)}
                                                        onOpenScheduleSettings={() =>
                                                          openSettings("advanced")
                                                        }
                                                        onError={collectionReports.onError}
                                                        onNotice={collectionReports.onNotice}
                                                        automationFocus={
                                                          automationFocus?.collectionPath ===
                                                          groupCollectionPath
                                                            ? automationFocus
                                                            : null
                                                        }
                                                        onAutomationFocused={clearAutomationFocus}
                                                        onOpenRelatedRecord={(request) =>
                                                          openRelatedRecord(editorGroup.id, request)
                                                        }
                                                        recordFocus={
                                                          collectionRecordFocus?.groupId ===
                                                            editorGroup.id &&
                                                          collectionRecordFocus.collectionPath ===
                                                            groupCollectionPath
                                                            ? collectionRecordFocus
                                                            : null
                                                        }
                                                        onRecordFocused={clearCollectionRecordFocus}
                                                        initialBackTrail={(() => {
                                                          const savedRecord =
                                                            tabPath === null
                                                              ? null
                                                              : (wb.openRecords[tabPath] ?? null);
                                                          const savedTrail =
                                                            collectionBackTrails[
                                                              `${editorGroup.id}\0${groupCollectionPath}`
                                                            ];
                                                          return savedRecord !== null &&
                                                            savedTrail?.recordId === savedRecord
                                                            ? savedTrail.trail
                                                            : undefined;
                                                        })()}
                                                        onBackTrailChange={(trail, recordId) =>
                                                          setCollectionBackTrail(
                                                            editorGroup.id,
                                                            groupCollectionPath,
                                                            recordId,
                                                            trail,
                                                          )
                                                        }
                                                        onQuickCapture={
                                                          shareView
                                                            ? undefined
                                                            : () => setDialog("quickCapture", true)
                                                        }
                                                        onDropToInbox={
                                                          shareView
                                                            ? undefined
                                                            : (files) => {
                                                                const paths =
                                                                  resolveDroppedPaths(files);
                                                                if (paths.length > 0)
                                                                  void captureDroppedToInbox(paths);
                                                              }
                                                        }
                                                      />
                                                    </PreloadableFallback>
                                                  ) : (
                                                    // A persisted tab whose path names no collection folder
                                                    // (hand-edited or truncated state). Closeable, never a crash.
                                                    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
                                                      <span className="text-sm text-ink">
                                                        dohc could not open this Collection.
                                                      </span>
                                                      <button
                                                        type="button"
                                                        className="text-xs text-accent hover:underline"
                                                        onClick={() => {
                                                          if (tabPath)
                                                            closeFileTab(editorGroup.id, tabPath);
                                                        }}
                                                      >
                                                        Close tab
                                                      </button>
                                                    </div>
                                                  );
                                                case "newPage":
                                                  return (
                                                    <NewPage
                                                      key={groupTab.id}
                                                      draft={
                                                        newPageDrafts.current.get(groupTab.path)
                                                          ?.draft ?? ""
                                                      }
                                                      onDraftChange={(draft) =>
                                                        newPageDraftChanged(groupTab.path, draft)
                                                      }
                                                      body={
                                                        newPageDrafts.current.get(groupTab.path)
                                                          ?.body ?? ""
                                                      }
                                                      onBodyChange={(body) => {
                                                        const pending = newPageDrafts.current.get(
                                                          groupTab.path,
                                                        );
                                                        if (pending) pending.body = body;
                                                      }}
                                                      onLeaveTitle={() =>
                                                        void writeNewPage(groupTab.path, true)
                                                      }
                                                      file={null}
                                                      handedOff={false}
                                                      onHandedOff={() => undefined}
                                                    />
                                                  );
                                                case "removed":
                                                case undefined:
                                                case "file": {
                                                  // A new page's file renders inside the page's host until the
                                                  // tab closes, so the switch from page to file keeps it.
                                                  const born = tabPath
                                                    ? bornPages.get(tabPath)
                                                    : undefined;
                                                  const fileView: NewPageFile = (onEditorReady) =>
                                                    tabPath && tab && editorCallbacks
                                                      ? fileInspector(
                                                          tabPath,
                                                          editorCallbacks,
                                                          onEditorReady,
                                                        )
                                                      : renderHomeCanvas();
                                                  return born && tabPath ? (
                                                    <NewPage
                                                      key={born.id}
                                                      draft={
                                                        bornDrafts.current.get(tabPath)?.draft ?? ""
                                                      }
                                                      onDraftChange={(draft) => {
                                                        const page =
                                                          bornDrafts.current.get(tabPath);
                                                        if (page) page.draft = draft;
                                                      }}
                                                      body={
                                                        bornDrafts.current.get(tabPath)?.body ?? ""
                                                      }
                                                      onBodyChange={(body) => {
                                                        const page =
                                                          bornDrafts.current.get(tabPath);
                                                        if (page) page.body = body;
                                                      }}
                                                      onLeaveTitle={() => undefined}
                                                      file={fileView}
                                                      handedOff={born.handedOff}
                                                      onHandedOff={(taken) =>
                                                        pageHandedOff(tabPath, taken)
                                                      }
                                                    />
                                                  ) : (
                                                    fileView(undefined)
                                                  );
                                                }
                                              }
                                              const unhandled: never = groupTab;
                                              return unhandled;
                                            })()}
                                          </ErrorBoundary>
                                          {groupSiteRoot ? (
                                            <div
                                              data-testid="app-slot"
                                              aria-owns={appPageId(groupIndex)}
                                              style={{ anchorName: appSlotAnchor(groupIndex) }}
                                              className="flex min-h-0 flex-1 flex-col"
                                            />
                                          ) : null}
                                        </div>
                                      </EditorGroupFrame>
                                    ),
                                  };
                                })}
                                activeGroupId={wb.activeEditorGroup}
                                onFocusGroup={focusWorkbenchEditorGroup}
                                onResizeGroups={(leftGroupId, rightGroupId, leftSize) =>
                                  mutateWb((state) =>
                                    resizeEditorGroups(state, leftGroupId, rightGroupId, leftSize),
                                  )
                                }
                              />
                              {/* Each kept app's page, over its group's slot while it is that
              group's active tab. Only this placement changes when its tab
              moves, so the page keeps what the person typed. */}
                              {keptApps.map(({ path, siteRoot, groupId, groupIndex, shown }) => (
                                <div
                                  key={`${workspaceId}:${path}`}
                                  id={shown ? appPageId(groupIndex) : undefined}
                                  data-app-group-id={groupId}
                                  data-canvas-app={(canvas && !expandedId && shown) || undefined}
                                  style={shown ? appPlacement(groupIndex) : undefined}
                                  className={shown ? "absolute flex flex-col" : "hidden"}
                                  // The page is outside its group's element, so it focuses the group as the group's own content does.
                                  onPointerDownCapture={() => focusWorkbenchEditorGroup(groupId)}
                                  onFocusCapture={() => focusWorkbenchEditorGroup(groupId)}
                                  onContextMenuCapture={() => focusWorkbenchEditorGroup(groupId)}
                                >
                                  <ErrorBoundary
                                    scope="editor"
                                    resetKeys={[workspaceId, versionEpoch]}
                                  >
                                    <PreloadableFallback
                                      fallback={
                                        <PendingState layout="panel" label="Loading app…" />
                                      }
                                    >
                                      <LazySitePreviewPage
                                        compact={canvas && !expandedId}
                                        workspaceId={workspaceId}
                                        reportError={reportShellError}
                                        notices={appNotices}
                                        onOpenCollection={(target) =>
                                          openAppCollection(groupId, path, target)
                                        }
                                        records={{
                                          datasets,
                                          onOpen:
                                            shareView ||
                                            versionPending ||
                                            currentVersionId !== "main"
                                              ? openDataCollection
                                              : (dataset, table) =>
                                                  addWidget(
                                                    transactionalCollectionTabPath(dataset, table),
                                                    path,
                                                  ),
                                        }}
                                        onAgentSetup={(agentId) =>
                                          agentId ? openAgentSettings(agentId) : openAddAgent()
                                        }
                                        onOpenChat={(channelId) =>
                                          openBesideApp(
                                            groupId,
                                            path,
                                            chatTabPath({ kind: "channel", id: channelId }),
                                          )
                                        }
                                        onOpenFile={(file) => openBesideApp(groupId, path, file)}
                                        visible={shown}
                                        focused={shown && groupId === wb.activeEditorGroup}
                                        focusRequest={
                                          appTabPress.groupId === groupId &&
                                          appTabPress.path === path
                                            ? appTabPress.count
                                            : 0
                                        }
                                        onTitle={(title) => resolveAppTitle(siteRoot, title)}
                                        title={appTitles.get(siteRoot)}
                                        icon={
                                          listedAppsByRoot?.has(siteRoot)
                                            ? (listedAppsByRoot.get(siteRoot)?.icon ?? null)
                                            : undefined
                                        }
                                        summary={
                                          listedAppsByRoot?.has(siteRoot)
                                            ? (listedAppsByRoot.get(siteRoot)?.summary ?? null)
                                            : undefined
                                        }
                                        onOpenApp={openAppTab}
                                        siteRoot={siteRoot}
                                        islandUpdate={
                                          siteRoot === ISLAND_APP_ROOT ? islandUpdate : null
                                        }
                                        onShowSource={() => showPathInExplorer(siteRoot, true)}
                                        onOpenSourceBeside={(sourcePath) =>
                                          openPathBeside(sourcePath, groupId)
                                        }
                                        shareUrl={
                                          versionPending
                                            ? undefined
                                            : appShareUrls[
                                                `${workspaceId}\0${currentVersionId}\0${siteRoot}`
                                              ]
                                        }
                                        sharedView={!!shareView}
                                        onShareSite={(target) =>
                                          openShareDialog({
                                            kind: "paths",
                                            paths: target.paths,
                                            label: target.label,
                                          })
                                        }
                                        onCollectionsChange={() => {
                                          void refreshCollections();
                                          retryCollectionsList();
                                        }}
                                        access={appAccess}
                                        version={versionPreview}
                                        versionPending={versionPending}
                                        reviewForMembers={promotedApp === siteRoot}
                                        onReviewForMembersOpened={() => setPromotedApp(null)}
                                        reviewOnOpen={
                                          seededApp?.review === true && seededApp.root === siteRoot
                                        }
                                        approving={
                                          seededApp?.root === siteRoot && seededApp.approving
                                        }
                                        onArrivalShown={arrivalShown}
                                        historyEnabled={
                                          captureDecided &&
                                          historyReadable(syncStatus) &&
                                          !historyPaused
                                        }
                                        historyRefreshKey={
                                          shareView ? shareContentEpoch : historyRefreshCounter
                                        }
                                        onOpenAppHistory={openFolderHistory}
                                        onReviewOnOpenShown={() =>
                                          setSeededApp(
                                            (seeded) => seeded && { ...seeded, review: false },
                                          )
                                        }
                                      />
                                    </PreloadableFallback>
                                  </ErrorBoundary>
                                  <span
                                    data-app-stop
                                    tabIndex={0}
                                    aria-hidden="true"
                                    onFocus={leaveAppPage}
                                    className="absolute size-0 overflow-hidden"
                                  />
                                </div>
                              ))}
                            </main>

                            {/* About rail — the right-hand secondary sidebar (every workspace,
            shared views included). Hidden entirely while collapsed; the
            titlebar About button, Ctrl+Alt+B, or the toggle-about command
            bring it back. The chat list lives in the left Chats view. */}
                            {showAboutRail ? (
                              <ShellAboutRail
                                wb={shownWb}
                                mutateWb={mutateWb}
                                captureAvailable={captureAvailable}
                                captureDecided={captureDecided}
                                focusedTabPath={aboutPath}
                                syncStatus={syncStatus}
                                workspaceId={workspaceId}
                                versionId={activeVersionId}
                                versionPending={versionPending}
                                activeDocumentPath={activeDocumentPath}
                                aboutTabOpen={aboutTabOpen}
                                shareView={shareView}
                                fileCommentsClosed={fileCommentsClosed}
                                searchChatTarget={searchChatTarget}
                                onSearchHitRead={onSearchHitRead}
                                onSearchHitClosed={onSearchHitClosed}
                                openPathWithHeading={openPathWithHeading}
                                onChatsThreadRead={onChatsThreadRead}
                                reportFailureMessage={reportFailureMessage}
                                onAgentWaitsForTrust={trustForHeldAgent}
                                historyRevision={refreshCauses.history}
                                openMoment={openMomentDiffTab}
                                openHistory={openHistoryView}
                                linksRevision={contentRevision(refreshCauses)}
                                openPathAtLine={openPathAtLine}
                                openChatMention={openChatMention}
                                aboutNotices={aboutNotices}
                                accessContext={aboutAccessContext}
                                focusSection={aboutFocusSection}
                                onFocusSectionHandled={clearAboutFocusSection}
                                fileCommentRequestNonce={fileCommentRequestNonce}
                                onFileCommentRequestHandled={clearFileCommentRequest}
                                sidePaneChat={sidePaneChat}
                              />
                            ) : activeDocumentPath &&
                              fileKindForPath(activeDocumentPath).displayKind === "markdown" ? (
                              <FileCommentsReader
                                workspaceId={workspaceId}
                                path={activeDocumentPath}
                                closed={fileCommentsClosed !== undefined}
                                notices={aboutNotices}
                              />
                            ) : null}
                          </div>
                        </div>
                        {storeUpdateRefusal !== null ? (
                          <div
                            data-testid="workspace-update-required"
                            role="alert"
                            style={coverStyle}
                            className="absolute right-0 bottom-0 top-10 z-10 grid grid-rows-[1fr_auto_1fr] justify-items-center overflow-y-auto bg-bg px-6 text-center"
                          >
                            {/* The middle row holds what everyone reads. It is centered by the
              two equal rows around it, so opening the technical details in
              the bottom row moves nothing above. */}
                            <div className="row-start-2 flex flex-col items-center gap-5">
                              <div className="flex max-w-md select-text cursor-text flex-col items-center gap-3">
                                <p className="dohc-section-label m-0 text-danger">
                                  Workspace stopped
                                </p>
                                <h2 className="m-0 text-xl font-semibold leading-tight tracking-tight text-ink">
                                  This version of dohc cannot open this workspace
                                </h2>
                                <div className="space-y-1">
                                  <p className="m-0 text-[13px] leading-relaxed text-muted">
                                    {engineStoreRefusalSentence(storeUpdateRefusal)} Your files are
                                    unchanged.
                                  </p>
                                  <p className="m-0 text-[13px] leading-relaxed text-muted">
                                    Update dohc to continue, or keep working in another workspace.
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center gap-2">
                                {desktopUpdate.step ? (
                                  <PrimaryButton
                                    autoFocus
                                    data-testid="workspace-update-step"
                                    disabled={desktopUpdate.step.action === null}
                                    onClick={() => {
                                      const action = desktopUpdate.step?.action;
                                      if (action) void runDesktopUpdate(action);
                                    }}
                                    className="inline-flex items-center gap-1.5"
                                  >
                                    {desktopUpdate.step.Icon ? (
                                      <desktopUpdate.step.Icon size={14} aria-hidden />
                                    ) : null}
                                    <UpdateStepLabel step={desktopUpdate.step} />
                                  </PrimaryButton>
                                ) : null}
                                {props.onManageWorkspaces ? (
                                  <SecondaryButton onClick={manageWorkspaces}>
                                    Open another workspace
                                  </SecondaryButton>
                                ) : null}
                              </div>
                              <p
                                data-testid="workspace-update-check-result"
                                role="status"
                                className="m-0 -mt-2 min-h-4 max-w-sm select-text cursor-text text-[12px] text-subtle"
                              >
                                {storeUpdateState ? updateStatusLine(storeUpdateState) : null}
                              </p>
                              <button
                                type="button"
                                aria-expanded={storeDetailsOpen}
                                onClick={() => setStoreDetailsOpen((open) => !open)}
                                className="flex items-center gap-1 rounded text-[12px] text-subtle transition-colors hover:text-ink"
                              >
                                <ChevronRight
                                  size={12}
                                  strokeWidth={1.9}
                                  aria-hidden
                                  className={`transition-transform duration-100 ${storeDetailsOpen ? "rotate-90" : ""}`}
                                />
                                {storeDetailsOpen
                                  ? "Hide technical details"
                                  : "Show technical details"}
                              </button>
                            </div>
                            <div className="row-start-3 flex w-full max-w-md flex-col items-center gap-4 self-start pt-5">
                              {storeDetailsOpen ? (
                                <section
                                  data-testid="workspace-update-details"
                                  aria-label="Technical details"
                                  className="w-full max-w-md rounded-lg border border-line bg-panel text-left"
                                >
                                  <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
                                    <span className="dohc-section-label">Technical details</span>
                                    <CopyButton
                                      testId="workspace-update-copy-details"
                                      label="Copy"
                                      pinName
                                      iconOnly
                                      getText={() => storeDetailsText}
                                    />
                                  </div>
                                  <dl className="m-0 grid select-text cursor-text grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-3 py-2.5 text-[12px] leading-snug">
                                    {storeDetailFields.map(([label, value]) =>
                                      value ? (
                                        <Fragment key={label}>
                                          <dt className="text-subtle">{label}</dt>
                                          <dd className="m-0 break-words text-ink">{value}</dd>
                                        </Fragment>
                                      ) : null,
                                    )}
                                  </dl>
                                </section>
                              ) : null}
                            </div>
                          </div>
                        ) : oldWindow !== null ? (
                          <div
                            data-testid="workspace-old-window"
                            role="alert"
                            style={coverStyle}
                            className="absolute right-0 bottom-0 top-10 z-10 grid grid-rows-[1fr_auto_1fr] justify-items-center overflow-y-auto bg-bg px-6 text-center"
                          >
                            <div className="row-start-2 flex flex-col items-center gap-5">
                              <h2 className="m-0 max-w-md select-text cursor-text text-xl font-semibold leading-tight tracking-tight text-ink">
                                {oldWindow.openElsewhere
                                  ? "This workspace is open in another window."
                                  : "This window cannot edit this workspace anymore."}
                              </h2>
                              {oldWindow.openElsewhere ? (
                                <PrimaryButton key="go" autoFocus onClick={goToWorkspaceWindow}>
                                  Go to that window
                                </PrimaryButton>
                              ) : (
                                <PrimaryButton key="close" autoFocus onClick={closeThisWindow}>
                                  Close this window
                                </PrimaryButton>
                              )}
                            </div>
                          </div>
                        ) : folderMissing ? (
                          <div
                            data-testid="workspace-folder-missing"
                            role="alert"
                            style={coverStyle}
                            className="absolute right-0 bottom-0 top-10 z-10 flex flex-col items-center justify-center gap-3 bg-bg px-6 text-center"
                          >
                            <div className="max-w-md select-text cursor-text space-y-1.5">
                              <p className="text-sm font-medium text-ink">
                                dohc cannot find this workspace's folder
                              </p>
                              <p className="text-xs text-balance text-muted">
                                It was deleted, moved, or renamed outside dohc. If it is in the{" "}
                                {bridge().platform === "win32" ? "Recycle Bin" : "Trash"}, put it
                                back, then choose Try again.
                              </p>
                              <p title={displayPath(props.workspace.rootPath)}>
                                <PathLine
                                  path={displayPath(props.workspace.rootPath)}
                                  className="justify-center text-[12px] leading-4 text-muted"
                                />
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <PrimaryButton autoFocus onClick={requestGuardedReload}>
                                Try again
                              </PrimaryButton>
                              {props.onManageWorkspaces ? (
                                <SecondaryButton onClick={manageWorkspaces}>
                                  Open another workspace
                                </SecondaryButton>
                              ) : null}
                            </div>
                          </div>
                        ) : !workspaceIsReady && workspaceOpenFailure ? (
                          <>
                            <div
                              data-testid="workspace-open-failed"
                              role="alert"
                              style={coverStyle}
                              className="absolute right-0 bottom-0 top-10 z-10 flex flex-col items-center justify-center gap-3 bg-bg px-6 text-center"
                            >
                              <div className="max-w-md select-text cursor-text space-y-1.5">
                                <p className="text-sm font-medium text-ink">
                                  dohc could not open this workspace
                                </p>
                                <p className="text-xs text-balance text-muted">
                                  {workspaceOpenFailure.message}
                                </p>
                                <p
                                  data-testid="workspace-open-failed-folder"
                                  title={displayPath(props.workspace.rootPath)}
                                >
                                  <PathLine
                                    path={displayPath(props.workspace.rootPath)}
                                    className="justify-center text-[12px] leading-4 text-muted"
                                  />
                                </p>
                                {/* The button is the next step for a folder that can never be a workspace. */}
                                {workspaceOpenFailure.notAWorkspace ? null : (
                                  <p className="text-xs text-muted">
                                    Choose another workspace from the title bar.
                                  </p>
                                )}
                              </div>
                              <div className="flex items-center gap-2">
                                {workspaceOpenFailure.notAWorkspace ? (
                                  <PrimaryButton autoFocus onClick={requestFailedRemoval}>
                                    Remove from list
                                  </PrimaryButton>
                                ) : isPrivacyDenied(workspaceOpenFailure.message) ? (
                                  <>
                                    <PrimaryButton onClick={privacySettingsAction.run}>
                                      {privacySettingsAction.label}
                                    </PrimaryButton>
                                    <SecondaryButton onClick={retryWorkspaceOpen}>
                                      Try again
                                    </SecondaryButton>
                                  </>
                                ) : (
                                  <PrimaryButton onClick={retryWorkspaceOpen}>
                                    Try again
                                  </PrimaryButton>
                                )}
                                <CopyButton
                                  label="Copy details"
                                  pinName
                                  getText={() =>
                                    errorDetails([
                                      ["Error", "dohc could not open this workspace"],
                                      ["Detail", workspaceOpenFailure.message],
                                      ["Cause", workspaceOpenFailure.cause],
                                      ...reportFacts(Date.now()),
                                    ])
                                  }
                                />
                              </div>
                            </div>
                            {failedRemoval ? (
                              <RemoveFromListDialog
                                workspace={props.workspace}
                                busy={failedRemoval.busy}
                                error={failedRemoval.error}
                                onCancel={() => setFailedRemoval(null)}
                                onConfirm={() => void removeFailedWorkspace(true)}
                              />
                            ) : null}
                          </>
                        ) : !workbenchRestored || arrival ? (
                          <div
                            data-testid="workspace-preparing"
                            role="status"
                            aria-live="polite"
                            style={coverStyle}
                            className={`absolute right-0 bottom-0 top-10 z-10 flex flex-col items-center justify-center gap-2 px-6 text-center ${arrival ? "mb-2 mr-2" : "bg-bg"}`}
                          >
                            {arrival ? (
                              <IslandArrival arrive inset={{ left: 0, top: ISLAND_TAB_TOP }} />
                            ) : (
                              <PendingState />
                            )}
                            <div
                              className={
                                workbenchRestored
                                  ? "sr-only"
                                  : `dohc-reveal-if-slow flex flex-col items-center gap-2 ${arrival ? "dohc-elevated relative rounded-xl bg-panel px-5 py-4" : ""}`
                              }
                              style={arrival ? { animationDelay: "2s" } : undefined}
                            >
                              <p className="text-sm font-medium text-ink">
                                Preparing this workspace
                              </p>
                              {/* The check is over while the saved layout loads, and a load that
              takes a while says what it waits for and the way out. Lines are
              hidden, not removed, in slots as tall as their tallest text, so
              the heading does not move. */}
                              <div className="grid text-xs text-muted">
                                <p
                                  className={`col-start-1 row-start-1 ${workspaceIsReady ? "invisible" : ""}`}
                                >
                                  dohc is checking your existing files before editing starts.
                                </p>
                                <p
                                  className={`col-start-1 row-start-1 ${coverWaits ? "" : "invisible"}`}
                                >
                                  dohc is still waiting for this workspace to open, so it can bring
                                  back your saved tabs.
                                </p>
                              </div>
                              <p className={`text-xs text-muted ${coverWaits ? "" : "invisible"}`}>
                                Choose another workspace from the title bar.
                              </p>
                            </div>
                          </div>
                        ) : null}

                        {workspaceStopped ? null : typingRecoveryConfirmation}
                        {workspaceStopped ? null : protectedCopyConfirmation}
                        {workspaceStopped ? null : sentNoticeRetryDialog}

                        {engineRebuild ? (
                          <Overlay
                            onClose={() => {
                              if (engineRebuild.phase !== "moving") setEngineRebuild(null);
                            }}
                            panelProps={{
                              "data-testid": "engine-rebuild-dialog",
                              role: "dialog",
                              "aria-modal": true,
                              "aria-labelledby": "engine-rebuild-title",
                            }}
                          >
                            <div className="dohc-elevated flex w-[min(440px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-panel">
                              <div className="p-4">
                                {engineRebuild.phase === "complete" &&
                                engineRebuild.result.outcome === "moved" ? (
                                  <>
                                    <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                                      Data store moved
                                    </p>
                                    <p className="mb-0 mt-2 text-xs text-muted">
                                      The old data store is at{" "}
                                      <span>{ENGINE_STORE_BACKUP_DIR}</span>.
                                      {engineRebuild.result.reopenFailed
                                        ? ` ${engineRebuild.result.reopenFailed}`
                                        : " dohc is rebuilding history from your files."}
                                    </p>
                                  </>
                                ) : engineRebuild.phase === "complete" ? (
                                  <>
                                    <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                                      dohc did not move the data store
                                    </p>
                                    <p className="mb-0 mt-2 text-xs text-muted">
                                      A file or folder already exists at{" "}
                                      <span>{ENGINE_STORE_BACKUP_DIR}</span>. Move it away, then try
                                      again.
                                    </p>
                                    {engineRebuild.result.reopenFailed ? (
                                      <p className="mb-0 mt-2 text-xs text-muted">
                                        {engineRebuild.result.reopenFailed}
                                      </p>
                                    ) : null}
                                  </>
                                ) : (
                                  <>
                                    <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                                      Move the old data store aside and rebuild?
                                    </p>
                                    <p className="mb-0 mt-2 text-xs text-muted">
                                      {engineStoreRefusalSentence(engineRebuild.refusal)} dohc moves
                                      it to <span>{ENGINE_STORE_BACKUP_DIR}</span> and rebuilds
                                      history from your files.
                                    </p>
                                    <p className="mb-0 mt-2 text-xs text-muted">
                                      The old data store stays in the backup location. History and
                                      chats stored only there will not appear in the rebuilt
                                      workspace. Your workspace files stay in place.
                                    </p>
                                  </>
                                )}
                              </div>
                              <div className="flex shrink-0 justify-end gap-2 border-t border-line p-3">
                                {engineRebuild.phase === "confirm" ||
                                engineRebuild.phase === "moving" ? (
                                  <>
                                    <SecondaryButton
                                      autoFocus
                                      disabled={engineRebuild.phase === "moving"}
                                      onClick={() => setEngineRebuild(null)}
                                    >
                                      Cancel
                                    </SecondaryButton>
                                    <PrimaryButton
                                      data-testid="engine-rebuild-confirm"
                                      disabled={engineRebuild.phase === "moving"}
                                      onClick={() =>
                                        void confirmEngineRebuild(engineRebuild.refusal)
                                      }
                                    >
                                      {engineRebuild.phase === "moving"
                                        ? "Moving…"
                                        : "Move and rebuild"}
                                    </PrimaryButton>
                                  </>
                                ) : (
                                  // Force a mount so autoFocus runs instead of reusing Cancel.
                                  <SecondaryButton
                                    key="engine-rebuild-result"
                                    autoFocus
                                    onClick={() => setEngineRebuild(null)}
                                  >
                                    {engineRebuild.result.outcome === "moved" ? "Done" : "Close"}
                                  </SecondaryButton>
                                )}
                              </div>
                            </div>
                          </Overlay>
                        ) : null}

                        {/* Keep the workbench out of :last-child. Otherwise Chromium rechecks
                            the editor's nested list styles across it whenever a dialog opens. */}
                        <div className="contents">
                          {dialog.palette ? (
                            <CommandPalette
                              commands={commands}
                              recent={recentCommands}
                              onClose={() => setDialog("palette", null)}
                            />
                          ) : null}
                          {dialog.quickOpen ? (
                            <QuickOpenPalette
                              files={files}
                              recent={wb.recentFiles}
                              pinned={wb.pinned}
                              preparing={
                                fileListingCommit === null &&
                                listingsSettled === 0 &&
                                !workspaceOpenFailure &&
                                !workspaceStopped
                              }
                              onOpenPath={openFile}
                              onClose={() => setDialog("quickOpen", null)}
                            />
                          ) : null}
                        </div>
                        {unsavedClose ? (
                          <ConfirmDialog
                            icon={X}
                            intent="danger"
                            title={
                              unsavedClose.paths.length === 1
                                ? `Close ${fileDisplayName(unsavedClose.paths[0]!)} without saving?`
                                : `Close ${unsavedClose.paths.length} files without saving?`
                            }
                            confirmLabel="Close without saving"
                            testId="unsaved-close-confirm"
                            cancelTestId="unsaved-close-cancel"
                            confirmTestId="unsaved-close-confirm-button"
                            onCancel={() => setDialog("unsavedClose", null)}
                            onConfirm={() => {
                              setDialog("unsavedClose", null);
                              closeTabsAfterFlush(unsavedClose.targets, true, true);
                            }}
                          >
                            <p className="m-0">
                              What the tab shows is not saved in its file. After you close, its
                              notice in Notices can still save it.
                            </p>
                          </ConfirmDialog>
                        ) : null}
                        {dialog.personalApps ? (
                          <PersonalAppsDialog
                            workspaceId={props.workspace.workspaceId}
                            onClose={() => setDialog("personalApps", null)}
                            reportError={reportShellError}
                          />
                        ) : null}
                        {dialog.workspaceApps ? (
                          <WorkspaceAppsDialog
                            workspaceId={props.workspace.workspaceId}
                            canCopy={!!shareView?.membership}
                            canPromote={
                              !shareView &&
                              workspaceSynced &&
                              workspaceVersions.onMain &&
                              !versionPending
                            }
                            pathTaken={(path) =>
                              folders.includes(path) || fileIndex.presentPaths.has(path)
                            }
                            onPromoted={(folder) => {
                              setDialog("workspaceApps", null);
                              setPromotedApp(folder);
                              openAppTab(folder);
                            }}
                            onClose={() => setDialog("workspaceApps", null)}
                            reportError={reportShellError}
                          />
                        ) : null}
                        {dialog.newFile ? (
                          <NewFileDialog
                            workspaceId={props.workspace.workspaceId}
                            onClose={() => setDialog("newFile", null)}
                            onCreated={(path) => {
                              setDialog("newFile", null);
                              // Reveal the new file in the nested tree (expand its ancestors)
                              // and open it — a file created into a collapsed folder must
                              // never be invisible.
                              mutateWb((state) =>
                                ancestorDirs(path).reduce(
                                  (acc, dir) => setFolderExpanded(acc, dir, true),
                                  state,
                                ),
                              );
                              openFile(path);
                              void refreshFiles().catch((error) =>
                                reportShellError("dohc could not refresh workspace files.", error),
                              );
                            }}
                          />
                        ) : null}
                        {dialog.collectionConnections && workspaceIsReady ? (
                          <CollectionConnectionsDialog
                            workspaceId={workspaceId}
                            datasets={datasets}
                            documentFolders={collectionFolders}
                            owner={!shareView}
                            more={!!nextDataset}
                            onClose={() => setDialog("collectionConnections", null)}
                          />
                        ) : null}
                        {dialog.collectionRecovery &&
                        !shareView &&
                        props.workspace.mode !== "cloud-only" &&
                        workspaceIsReady ? (
                          <ConnectedCollectionRecoveryRestore
                            workspaceId={workspaceId}
                            onError={reportShellError}
                            onClose={() => setDialog("collectionRecovery", null)}
                            onRestored={(datasetPath, tableId) => {
                              openVirtualTab(transactionalCollectionTabPath(datasetPath, tableId));
                              showSuccessNotice("Restored the Collection. Sharing stays off.");
                              void refreshDatasets().catch((error) => {
                                reportShellError("dohc could not refresh Collections.", error);
                              });
                              void refreshFiles().catch((error) => {
                                reportShellError("dohc could not refresh workspace files.", error);
                              });
                            }}
                          />
                        ) : null}
                        {dialog.quickCapture && !shareView ? (
                          <QuickCaptureDialog
                            workspaceId={props.workspace.workspaceId}
                            resolveDroppedFilePaths={resolveDroppedPaths}
                            onClose={() => setDialog("quickCapture", null)}
                            onCaptured={(outcome) => {
                              setDialog("quickCapture", null);
                              handleInboxCaptureOutcome(outcome);
                            }}
                          />
                        ) : null}
                        {dialog.newApp === "choose" && createsApps ? (
                          <NewAppDialog
                            datasets={datasets}
                            onMore={nextDataset ? onMoreDataCollections : undefined}
                            onClose={() => setDialog("newApp", null)}
                            onExisting={startForm}
                            onNewList={() => setDialog("newApp", "form")}
                            onBlank={() => {
                              setDialog("newApp", null);
                              void createBlankApp();
                            }}
                          />
                        ) : null}
                        {(dialog.newCollection !== undefined &&
                          (!shareView || shareViewWritable)) ||
                        (dialog.newApp === "form" && createsApps) ? (
                          <NewCollectionDialog
                            workspaceId={props.workspace.workspaceId}
                            forForm={dialog.newApp === "form"}
                            documentsOnly={!!shareView && membershipRole !== "admin"}
                            initialFolder={dialog.newCollection}
                            onClose={() =>
                              setDialog(dialog.newApp === "form" ? "newApp" : "newCollection", null)
                            }
                            onError={reportShellError}
                            onCreated={(ref, datasetId) => {
                              setDialog("newCollection", null);
                              if (ref.kind === "transactional") {
                                void refreshDatasets().catch((error) =>
                                  reportCollectionsRead(error),
                                );
                                void refreshFiles().catch((error) =>
                                  reportShellError(
                                    "dohc could not refresh workspace files.",
                                    error,
                                  ),
                                );
                                if (dialog.newApp === "form" && datasetId)
                                  startForm(ref.datasetPath, ref.tableId, datasetId);
                                else
                                  openVirtualTab(
                                    transactionalCollectionTabPath(ref.datasetPath, ref.tableId),
                                  );
                                return;
                              }
                              const path = ref.path;
                              // Reveal the new collection folder in the tree and open its
                              // views. The engine adopts the folder from the schema write;
                              // refreshCollections routes Explorer clicks to the tab.
                              mutateWb((state) =>
                                ancestorDirs(path).reduce(
                                  (acc, dir) => setFolderExpanded(acc, dir, true),
                                  state,
                                ),
                              );
                              adoptCollectionFolder(path);
                              void refreshCollections();
                              void refreshFiles().catch((error) =>
                                reportShellError("dohc could not refresh workspace files.", error),
                              );
                              openCollectionTab(path);
                            }}
                          />
                        ) : null}
                        {workspaceStopped ? null : workspaceVersions.dialogs}
                        {dialog.conflictReview ? (
                          <ConflictReviewDialog
                            workspaceId={workspaceId}
                            onError={reportShellError}
                            beginLineageOperation={beginLineageOperation}
                            onWorkspaceStateChanged={onVersionWorkspaceStateChanged}
                            onClose={closeConflictReview}
                          />
                        ) : null}
                        {agentRunUndoTarget && canUndoAgentRun ? (
                          <AgentRunUndoDialog
                            key={`${agentRunUndoTarget.kind}:${agentRunUndoTarget.agentRunId}`}
                            workspaceId={workspaceId}
                            agentRunId={agentRunUndoTarget.agentRunId}
                            kind={agentRunUndoTarget.kind}
                            agentName={agentRunUndoTarget.agentName}
                            reviewPaths={agentRunUndoReviewPaths}
                            onBeforeRestore={beginLineageOperation}
                            onPathsDeleted={(paths) => {
                              for (const deletedPath of paths) closePathTabs(deletedPath);
                            }}
                            onRestored={refreshAfterHistoryRestore}
                            onSuccessNotice={(message, undo) =>
                              showSuccessNotice(
                                message,
                                undo
                                  ? () => {
                                      if (workspaceAdmission.superseded) return;
                                      undo();
                                    }
                                  : undefined,
                              )
                            }
                            onOpenRestoreBatch={openRestoreBatchUndo}
                            onError={(fallback, error, retry, identity) =>
                              reportShellError(fallback, error, retry, undefined, identity)
                            }
                            onClose={() => setDialog("agentRunUndo", null)}
                          />
                        ) : null}
                        {stopAndRestore.session ? (
                          <StopAndRestoreDialog
                            key={stopAndRestore.session.key}
                            workspaceId={workspaceId}
                            target={stopAndRestore.session.target}
                            start={stopAndRestore.session.start}
                            receipts={stopAndRestore.receipts}
                            onRetry={stopAndRestore.retry}
                            onClose={stopAndRestore.close}
                            onBeforeRestore={beginLineageOperation}
                            onRestored={refreshAfterHistoryRestore}
                            onOpenFile={(path) => {
                              stopAndRestore.close();
                              openFile(path);
                            }}
                            onOpenCollection={(path) => {
                              stopAndRestore.close();
                              openCollectionTab(path);
                            }}
                            onError={(fallback, error, retry, identity) =>
                              reportShellError(fallback, error, retry, undefined, identity)
                            }
                            onSettled={clearIdentity}
                          />
                        ) : null}
                        {recordHistory.session ? (
                          <LazyRecordHistoryDialog
                            key={recordHistory.session.key}
                            workspaceId={workspaceId}
                            collectionPath={recordHistory.session.target.collectionPath}
                            recordId={recordHistory.session.target.recordId}
                            recordName={recordHistory.session.target.recordName}
                            until={recordHistory.session.until}
                            onClose={recordHistory.close}
                            onOpenRun={recordHistory.openRun}
                            onFailed={recordHistory.failed}
                            onRead={recordHistory.read}
                            onRunsUnchecked={recordHistory.runsUnchecked}
                            onRunsChecked={recordHistory.runsChecked}
                          />
                        ) : null}
                        {dialog.proposalReview ? (
                          <ProposalReviewDialog
                            workspaceId={workspaceId}
                            proposalId={dialog.proposalReview}
                            onSettled={() => void reloadShareProposals().catch(() => undefined)}
                            onClose={() => setReviewProposalId(null)}
                          />
                        ) : null}
                        {dialog.settings ? (
                          <Overlay
                            onClose={closeSettings}
                            // A dialog opened from Settings dims the window once, not twice.
                            scrim={settingsScrim}
                          >
                            <LazyDesktopSettings
                              onMessageMember={(memberId) => {
                                closeSettings();
                                openChatsNavInTab({ level: "direct-new", memberId });
                              }}
                              workspaceIsReady={workspaceIsReady}
                              workspaceOpenFailed={!!workspaceOpenFailure}
                              onError={reportSettingsFailure}
                              onClearError={clearIdentity}
                              serverNamed={chatsServerNamed}
                              onNotice={showSettingsNotice}
                              onWorkspaceSettingsRead={onWorkspaceSettingsRead}
                              workspaceId={workspaceId}
                              workspacePath={props.workspace.rootPath}
                              workspaceName={workspaceName(props.workspace)}
                              membership={!!shareView?.membership}
                              {...(shareView?.membersWorkspaceId
                                ? { membersWorkspaceId: shareView.membersWorkspaceId }
                                : {})}
                              sharedView={!!shareView}
                              // Main's own decision, not the renderer's settings read:
                              // only main knows whether a recorder exists for this session, and
                              // a failed capture build leaves none.
                              sessionRecorderOn={
                                syncStatus ? !statusSaysNoRecorder(syncStatus) : undefined
                              }
                              initialSection={dialog.settings.section}
                              onSectionChange={(section) => {
                                if (section !== "cloud") cancelPendingShare();
                              }}
                              {...(dialog.settings.focus
                                ? { focus: CUSTOMIZE_TARGETS[dialog.settings.focus] }
                                : {})}
                              {...(dialog.settings.agent
                                ? { openAgent: dialog.settings.agent }
                                : {})}
                              onClose={closeSettings}
                              onOpenApp={(appRoot) => {
                                closeSettings();
                                openAppTab(appRoot);
                              }}
                              onSetAppPinned={(appRoot, pinned) =>
                                void setAppPinned(appRoot, pinned)
                              }
                              cloud={workspaceStopped && !cloudStatus ? undefined : settingsCloud}
                              {...(showWorkspaceRailViews
                                ? {
                                    onOpenSharing: (target) => {
                                      cancelPendingShare();
                                      closeSettings();
                                      openSharing(target);
                                    },
                                  }
                                : {})}
                              {...(liveDocumentsAvailable && !workspaceStopped
                                ? {
                                    // Settings stays open under the dialog, so closing it
                                    // returns there. A stopped workspace doesn't open it.
                                    onOpenLiveDocuments: () => openLiveDocuments(),
                                  }
                                : {})}
                            />
                          </Overlay>
                        ) : null}
                        {/* After Settings, so a dialog opened from Settings paints above it. */}
                        {dialog.cloud ? (
                          <Overlay
                            onClose={closeCloud}
                            panelProps={dialogPanel("Sync and sharing")}
                          >
                            {/* Once signed in, what is left is settings: the account and the
              sync switch. A session the dialog finds goes there too. */}
                            <CloudLogin
                              key={cloudRenewal}
                              handOffSession
                              renew={cloudRenew}
                              onClose={closeCloud}
                              onConnected={() => {
                                setDialog("cloud", null);
                                const statusPromise = refreshCloudStatus();
                                // A renewed sign-in resumes sync by itself: nothing in Settings
                                // is left to do.
                                if (cloudRenew) {
                                  if (settingsSection !== "cloud") {
                                    settlePendingShare(statusPromise);
                                  }
                                } else {
                                  openSettings("cloud");
                                }
                              }}
                              onConnectionError={
                                cloudRenew ? reportRenewalError : reportConnectionError
                              }
                              initialServerUrl={dialog.cloud.serverUrl}
                            />
                          </Overlay>
                        ) : null}
                        {dialog.liveDocuments ? (
                          <LiveDocumentsDialog
                            workspaceId={workspaceId}
                            load={loadLiveDocuments}
                            stop={stopLiveDocument}
                            resume={resumeLiveDocument}
                            loadRefusals={loadLiveRefusals}
                            retryRefusal={retryLiveShare}
                            onError={reportLiveDocumentsError}
                            onStopped={liveDocumentStopped}
                            onStopPending={reportPendingLiveStop}
                            stopRunning={liveStopRunning}
                            stopsFinished={liveStopsFinished}
                            saveRecoveryCopy={saveLiveRecoveryCopyFromDialog}
                            readKeptEdits={readKeptEdits}
                            makeCopy={makeLiveCopy}
                            setAside={saveOnlyLiveDocuments(syncStatus?.ownerLiveQuarantines ?? [])}
                            {...(dialog.liveDocuments.reveal === null
                              ? {}
                              : { reveal: dialog.liveDocuments.reveal })}
                            onClose={() => setDialog("liveDocuments", null)}
                          />
                        ) : null}
                        {shareTarget ? (
                          <Overlay onClose={() => setDialog("share", null)}>
                            <PreloadableFallback
                              fallback={
                                // The share dialog's own card and X, so the dialog lands in its place.
                                <div className="dohc-elevated relative w-120 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-panel p-5">
                                  <PendingState label="Loading share dialog…" />
                                  <IconButton
                                    aria-label="Close"
                                    title="Close"
                                    onClick={() => setDialog("share", null)}
                                    className="absolute right-5 top-5"
                                  >
                                    <X size={13} aria-hidden />
                                  </IconButton>
                                </div>
                              }
                            >
                              <LazyRelayShareDialog
                                workspaceId={workspaceId}
                                target={shareTarget}
                                onClose={() => setDialog("share", null)}
                                onStartSetup={() => startShareSetup(shareTarget)}
                                shareRemovals={shareRemovals}
                                disconnectedAgents={disconnectedLinkAgents}
                                accessContext={aboutAccessContext}
                                server={cloudStatus?.workspaceServerUrl ?? null}
                                notSentWhileOpen={syncStatus?.notSentWhileOpen ?? []}
                              />
                            </PreloadableFallback>
                          </Overlay>
                        ) : null}
                        {mountedAppReviews.map(({ review, visible }) => (
                          <LazyOwnerAppReviewDialog
                            key={review.instance}
                            workspaceId={workspaceId}
                            appRoot={review.appRoot}
                            version={versionPreview}
                            title={review.title}
                            localApproval={review.localApproval}
                            forMembers={review.forMembers}
                            visible={visible}
                            reportError={reportShellError}
                            access={appAccess}
                            onLocalApproval={() => {
                              const source = review.formSource;
                              if (
                                !source ||
                                !visible ||
                                review.surface !== "tab" ||
                                review.versionId !== "main" ||
                                shareView
                              )
                                return;
                              const current = wbRef.current;
                              const group = current.editorGroups.find(
                                (entry) => entry.id === source.groupId,
                              );
                              if (
                                group?.activeTab !== siteTabPath(review.appRoot) ||
                                !group.tabs.some((tab) => tab.path === source.collection)
                              )
                                return;
                              const id = crypto.randomUUID();
                              mutateWb((state) => ({
                                ...moveTabToNewGroup(
                                  state,
                                  source.groupId,
                                  source.collection,
                                  id,
                                  "preserve",
                                ),
                                sidebarVisible: false,
                              }));
                            }}
                            onLocalChange={() => {
                              const approvalKey = `${review.surface}\0${review.versionId}\0${review.appRoot}`;
                              setLocalAppApprovals((current) => ({
                                ...current,
                                [approvalKey]: (current[approvalKey] ?? 0) + 1,
                              }));
                            }}
                            onCollectionsChange={() => {
                              void refreshCollections();
                              retryCollectionsList();
                            }}
                            onOpenCollection={(target) =>
                              pauseAppReviewForCollection(review, target)
                            }
                            onActiveShareUrl={
                              visible
                                ? (url) => {
                                    const shareKey = `${workspaceId}\0${review.versionId}\0${review.appRoot}`;
                                    clearIdentity(`app-share-url:${shareKey}`);
                                    setFailedAppShareKeys((current) => {
                                      if (!current.has(shareKey)) return current;
                                      const next = new Set(current);
                                      next.delete(shareKey);
                                      return next;
                                    });
                                    setAppShareUrls((current) =>
                                      current[shareKey] === url
                                        ? current
                                        : { ...current, [shareKey]: url },
                                    );
                                  }
                                : undefined
                            }
                            onClose={() => closeAppReviewSession(review.instance)}
                            onReopen={() => reopenAppReview(review)}
                          />
                        ))}
                        {dialog.newGroup ? (
                          <NewGroupDialog
                            onCreate={createSidebarGroup}
                            access={loadSidebarNewGroupAccess}
                            onClose={() => setDialog("newGroup", null)}
                          />
                        ) : null}
                        {handoffStatus.status !== "idle" ? (
                          <Overlay onClose={leaveHandoff}>
                            <ShareHandoffSurface
                              status={handoffStatus}
                              onWorkspaceReady={props.onSwitchWorkspace}
                              onBack={leaveHandoff}
                              onOpened={() => props.onShareHandoffOpened?.()}
                              ownWorkspace={ownWorkspaceForChats !== null}
                              {...(ownWorkspaceForChats === null
                                ? {}
                                : { openInChats: openHandoffInChats })}
                              {...(handoffChatsCard === undefined
                                ? {}
                                : {
                                    chatsOutcome: handoffChatsCard,
                                    onRetryChats: retryHandoffInChats,
                                  })}
                              onConnectionError={reportConnectionError}
                              {...(shareView || workspaceStopped
                                ? {}
                                : {
                                    mountInto: {
                                      workspaceId,
                                      onMounted: handleMountedShare,
                                    },
                                  })}
                            />
                          </Overlay>
                        ) : openShare ? (
                          <Overlay onClose={() => setOpenShare(null)}>
                            <OpenSharedView
                              key={
                                openShare === "blank" ? "blank" : openShare.resolvedShare.shareId
                              }
                              {...(openShare === "blank"
                                ? {}
                                : {
                                    resolvedShare: openShare.resolvedShare,
                                    level: openShare.level,
                                  })}
                              onWorkspaceReady={(workspace) => {
                                setOpenShare(null);
                                // A share opened as its own workspace can show an automation's switch.
                                props.onSwitchWorkspace(
                                  workspace,
                                  (openShare !== "blank" ? openShare.controls : undefined) ??
                                    (openSharePath === undefined
                                      ? undefined
                                      : { to: "file", path: openSharePath }),
                                );
                              }}
                              onBack={() => setOpenShare(null)}
                              onConnectionError={reportConnectionError}
                              {...(shareView || workspaceStopped
                                ? {}
                                : {
                                    mountInto: {
                                      workspaceId,
                                      onMounted: (mounted: MountedShare) =>
                                        handleMountedShare(mounted, openSharePath),
                                    },
                                  })}
                            />
                          </Overlay>
                        ) : null}
                        <ExternalLinkConfirm workspaceId={workspaceId} />
                        {workspaceStopped ? null : retainedCopiesDialog}
                      </div>
                    </ShellNoticeClear.Provider>
                  </WorkReferences.Provider>
                </MessageLinks.Provider>
              </ShellErrorReporter.Provider>
            </WorkspaceReads>
          </CustomizeContext.Provider>
        </AgentColorContext.Provider>
      </AgentSettingsProvider>
    </>
  );
  return (
    <AgentThreadLinesProvider
      workspaceId={workspaceId}
      ready={workspaceIsReady}
      settings={props.userSettings?.settings ?? null}
      report={reportShellFailure}
      clear={clearIdentity}
    >
      <AppReviewCollectionContext.Provider value={appReviewCollectionHost}>
        {renderShell()}
      </AppReviewCollectionContext.Provider>
    </AgentThreadLinesProvider>
  );
}
