import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type {
  CaptureFileHold,
  DesktopUserSettingsResult,
  SyncStatusResult,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { isHistoryCatchingUp, liveEditingStoppedPaths, readError } from "../../ipc/errorWords";
import type { NoticeTarget } from "../../notices/noticeTarget";
import { isRefusalNoticeKind } from "../../notices/refusalNoticeKind";
import { serverHoldNoticesKey } from "../../notices/sentNoticePlace";
import type { PrivacySettings } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { loadLiveDraftRecovery, noteWorkspaceLabel, useAllOrphanedDrafts } from "../orphanedDrafts";
import { ReportsPrivacyDialog, type ReportsPrivacyProps } from "../settings/ReportsPrivacyDialog";
import { workspaceName } from "../Titlebar";
import { useDesktopUpdate, useUpdateFailureNotices, type DesktopUpdate } from "../UpdateButton";
import { isHistoryPaused } from "../workbench/EngineHistory";
import type { PendingTreeChange } from "../workbench/file-tree-optimistic";
import {
  NoticeCenter,
  type ActiveAgentRunNotice,
  type RowOpen,
  type WorkspaceErrorNotice,
} from "../workbench/NoticeCenter";
import type { ChatsNav } from "../workbench/ChatsView";
import type { ConnectionErrorReport } from "./connectionNotices";
import { fileObservationFailureCopy } from "./capabilityOffCopy";
import { errorDetails, shellNoticeFields } from "./copyDetails";
import { LiveRecoveryPackageNotices, type LiveRecoveryPackage } from "./LiveRecoveryPackageNotices";
import { useInstallationNotices } from "./installationNotices";
import { useOpenShareToEdit } from "./shareCopyEdit";
import { useUsageRecordStops } from "./usageRecordStops";
import { useAutomationHolds } from "./useAutomationHolds";
import { useCaptureHoldNotices } from "./useCaptureHoldNotices";
import { useCaptureRecoveryNotices } from "./useCaptureRecoveryNotices";
import { useChatDispatchNotices } from "./useChatDispatchNotices";
import { useCollectionCopiesLeftNotice } from "./useCollectionCopiesLeftNotice";
import { useCollectionsWaitingNotice } from "./useCollectionsWaitingNotice";
import { useCrashReport } from "./useCrashReport";
import { useDocumentSaveNotices } from "./useDocumentSaveNotices";
import { useKeptCopyNotices } from "./useKeptCopyNotices";
import { useKeptTyping } from "./useKeptTyping";
import { useMergeRemovalNotices } from "./useMergeRemovalNotices";
import { useOutsideChangeNotices } from "./useOutsideChangeNotices";
import { usePhoneAppNotices } from "./usePhoneAppNotices";
import { useProtectedCopyNotices } from "./useProtectedCopyNotices";
import { useReportsNotice } from "./useReportsNotice";
import { useRetainedCopiesNotice } from "./useRetainedCopiesNotice";
import { useScheduleHostNotice } from "./useScheduleHostNotice";
import type { SentNotices } from "./useSentNotices";
import { useSentNoticeProps, type NoticeShare } from "./useSentNoticeProps";
import { useSettingsFileNotices } from "./useSettingsFileNotices";
import { useShareMounts } from "./useShareMounts";
import {
  useDisconnectedLinkAgents,
  useShareRemovalNotices,
  type ShareRemovalNotices,
} from "./useShareRemovalNotices";
import {
  ShellErrorReporter,
  ShellNoticeClear,
  useShellError,
  type ReportShellFailure,
} from "./useShellError";
import { useStatusNotices } from "./useStatusNotices";
import { useSyncFailureNotice } from "./useSyncFailureNotice";
import { useTypingRecoveryNotices } from "./useTypingRecoveryNotices";
import { useWorkspacePathOpenFailures } from "./workspacePathOpenFailures";

type Shell = ReturnType<typeof useShellError>;

/**
 * What a surface inside an owned home reaches through WorkspaceNotices: the
 * same reporters, clears and steps the workspace shell gives its own views.
 */
export interface WorkspaceNoticesHandle {
  workspaceId: string;
  reportFailure: ReportShellFailure;
  reportError: Shell["reportShellError"];
  reportOpenFolderFailure: Shell["reportOpenFolderFailure"];
  showSuccess: Shell["showSuccessNotice"];
  showWarning: Shell["showWarningNotice"];
  clearIdentity: Shell["clearIdentity"];
  clearKind: Shell["clearKind"];
  privacySettingsAction: Shell["privacySettingsAction"];
  shareRemovalNotices: ShareRemovalNotices;
  disconnectedAgents: ReadonlySet<string>;
  // Counts each share removal and Undo, so an open list of shares reads again.
  sharesRevision: number;
  desktopUpdate: DesktopUpdate;
  syncFailureNotice: ReturnType<typeof useSyncFailureNotice>;
  // Opens Notices, as the bell does.
  openNotices: () => void;
  // Opens Privacy settings (either the host's surface or the inline dialog).
  openPrivacy: () => void;
  privacySettings: ReportsPrivacyProps;
  // Files in this workspace whose save failed.
  failedSaves: number;
  // Hand each workspace settings read here, so an ignored setting files its notice.
  onWorkspaceSettingsRead: ReturnType<typeof useSettingsFileNotices>;
  retryHeldCapture: ReturnType<typeof useCaptureHoldNotices>;
  refreshKeptCopies: ReturnType<typeof useKeptCopyNotices>;
  refreshActivityNotices: () => void;
  onHistoryRestored: (momentId?: string) => void;
  onRestoreRefused: (path: string, error: unknown) => boolean;
  shareMounts: ReturnType<typeof useShareMounts>;
  openShareToEdit: ReturnType<typeof useOpenShareToEdit>;
}

const WorkspaceNoticesContext = createContext<WorkspaceNoticesHandle | null>(null);

/** The handle of the WorkspaceNotices above. Throws outside one. */
export function useWorkspaceNoticesContext(): WorkspaceNoticesHandle {
  const handle = useContext(WorkspaceNoticesContext);
  if (!handle) throw new Error("useWorkspaceNoticesContext needs a WorkspaceNotices above it.");
  return handle;
}

export interface WorkspaceNoticesProps {
  // An owned home: a local workspace or a connected one, never a received share.
  workspace: WorkspaceSummary;
  workspaces?: readonly WorkspaceSummary[] | undefined;
  workspaceStopped?: boolean | undefined;
  userSettings: DesktopUserSettingsResult | null;
  // The workspace's newest sync status. Null until the first one arrives.
  syncStatus: SyncStatusResult | null;
  // The workspace finished opening, so reads that need it can start.
  ready: boolean;
  // The notices sent to this person, from DesktopRoot's useSentNotices.
  sentNotices?: SentNotices | undefined;
  conflictSummaries?: readonly string[] | undefined;
  activeAgentRun?: ActiveAgentRunNotice | null | undefined;
  refreshWorkspaceRegistry: () => Promise<WorkspaceSummary[]>;
  onSwitchWorkspace?: ((workspace: WorkspaceSummary, target?: NoticeTarget) => void) | undefined;
  // Reads the file listing again, after a share's content changed.
  refreshFiles?: (() => Promise<unknown>) | undefined;
  onExplorerPathsChanged?: ((changes: PendingTreeChange[]) => void) | undefined;
  onOpenShare?: ((share: NoticeShare) => void) | undefined;
  // The steps a notice offers. A step left out does nothing.
  onOpenFile?: ((path: string) => void) | undefined;
  onOpenHistory?: (() => void) | undefined;
  // Open the recovery change a capture recovery names.
  onOpenRecoveryMoment?: ((momentId: string, path: string) => void) | undefined;
  onOpenConflicts?: (() => void) | undefined;
  onRebuildEngineStore?: (() => void) | undefined;
  onRetryLiveDelivery?: (() => void) | undefined;
  onConnectServer?: ((serverUrl?: string) => void) | undefined;
  onSignInAgain?: (() => void) | undefined;
  onConfirmSyncAccount?: (() => void) | undefined;
  onOpenSyncSettings?: (() => void) | undefined;
  onSyncPaused?: (() => void) | undefined;
  // When true, connection/installation notice retries run nothing and stay open
  // so no disconnect, sign-in, or sync retry races an active account deletion.
  reviewingAccountDeletion?: (() => boolean) | undefined;
  // Opens Privacy elsewhere. Without it, Privacy settings opens a dialog
  // here, which saves through onChangePrivacy.
  onOpenPrivacySettings?: (() => void) | undefined;
  onChangePrivacy?: ((privacy: PrivacySettings) => void) | undefined;
  // Opens what a row is about. Resolves to null once it opened, or to a
  // sentence for the row.
  onOpenTarget?: ((target: NoticeTarget, signal: AbortSignal) => RowOpen) | undefined;
  // Optional toolbar container to portal the Notices bell into (e.g. canvas top
  // toolbar) so it never covers bottom-right canvas controls.
  bellContainer?: HTMLElement | null | undefined;
  children: ReactNode | ((handle: WorkspaceNoticesHandle) => ReactNode);
}

const NO_SHARE_MOUNTS: NonNullable<WorkspaceSummary["shareMounts"]> = [];
const NO_SUMMARIES: readonly string[] = [];
const NOT_HERE = "dohc cannot open this from the canvas.";

/**
 * Notices for an owned home on the canvas: one owner scoped to the
 * workspace, with the data-safety notices the workspace shell files, and the
 * Notices center docked bottom-right. Set-aside edits for this workspace
 * always show it, so recoverable text never sits where nobody can reach it.
 * Mount it inside the home's WorkspaceSessionProvider.
 */
export function WorkspaceNotices(props: WorkspaceNoticesProps) {
  const { workspace, syncStatus, ready } = props;
  const workspaceId = workspace.workspaceId;
  // The newest props, so the steps handed to hooks keep one identity.
  const latest = useRef(props);
  latest.current = props;
  const live = useRef(workspaceId);
  live.current = workspaceId;

  const {
    shellErrors,
    hideShellError,
    reportShellError,
    reportShellFailure,
    reportOpenFolderFailure,
    clearKind,
    reportSyncFailure,
    reportCollectionsWaiting,
    clearCollectionsWaiting,
    showSyncRefusals,
    clearSyncFailure,
    showRetainedCopies,
    reportRecoveryUnavailable,
    reportSecretKeyUnavailable,
    reportProtectedFiles,
    showHistoryPaused,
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
    dismissShellError,
    retryShellError,
    setShellRetryBusy,
    runShellErrorAction,
    clearIdentity,
    noticeOwner,
    privacySettingsAction,
  } = useShellError(workspaceId);

  useEffect(() => {
    noteWorkspaceLabel(workspaceId, workspaceName(workspace));
  }, [workspaceId, workspace]);

  const openFile = useCallback((path: string) => latest.current.onOpenFile?.(path), []);
  const openHistory = useCallback(() => latest.current.onOpenHistory?.(), []);
  const openSyncSettings = useCallback(() => latest.current.onOpenSyncSettings?.(), []);
  const openRecovery = useCallback(
    (momentId: string, path: string) => latest.current.onOpenRecoveryMoment?.(momentId, path),
    [],
  );
  const refreshFiles = useCallback(() => latest.current.refreshFiles?.() ?? Promise.resolve(), []);
  const explorerPathsChanged = useCallback(
    (changes: PendingTreeChange[]) => latest.current.onExplorerPathsChanged?.(changes),
    [],
  );
  const openShare = useCallback((share: NoticeShare) => latest.current.onOpenShare?.(share), []);

  const [openRequest, requestOpen] = useReducer((count: number) => count + 1, 0);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const openPrivacy = useCallback(() => {
    const elsewhere = latest.current.onOpenPrivacySettings;
    if (elsewhere) elsewhere();
    else setPrivacyOpen(true);
  }, []);
  useEffect(() => setPrivacyOpen(false), [workspaceId]);

  const reportInstallationError = useCallback(
    (error: ConnectionErrorReport) =>
      reportShellFailure({
        message: error.message,
        cause: error.cause,
        retry: () => {
          if (latest.current.reviewingAccountDeletion?.()) return false;
          if (error.retry?.()) return;
          if (error.serverUrl !== null && latest.current.onConnectServer) {
            latest.current.onConnectServer(error.serverUrl);
          } else {
            latest.current.onOpenSyncSettings?.();
          }
        },
      }),
    [reportShellFailure],
  );
  useInstallationNotices(reportInstallationError);

  useScheduleHostNotice({
    workspaceId,
    ready,
    show: showScheduleHostNotice,
    report: reportShellFailure,
  });
  useWorkspacePathOpenFailures(workspaceId, reportShellFailure);
  const desktopUpdate = useDesktopUpdate(reportShellFailure);
  const clearUpdateFailure = useCallback(() => clearKind("update"), [clearKind]);
  useUpdateFailureNotices(
    desktopUpdate,
    workspaceId,
    reportShellFailure,
    clearUpdateFailure,
    showSuccessNotice,
  );

  const [sharesRevision, sharesChanged] = useReducer((revision: number) => revision + 1, 0);
  const [disconnectedAgents, linkAgentDisconnected] = useDisconnectedLinkAgents();
  const shareRemovalNotices = useShareRemovalNotices({
    workspaceId,
    showSuccessNotice,
    reportShellFailure,
    clearIdentity,
    onSharesChanged: sharesChanged,
    onAgentDisconnected: linkAgentDisconnected,
  });

  const reportMessage = useCallback(
    (message: string) => reportShellFailure({ message }),
    [reportShellFailure],
  );
  const onWorkspaceSettingsRead = useSettingsFileNotices({
    workspaceId,
    workspaceIsReady: ready,
    userSettings: props.userSettings,
    show: showSettingsFileNotice,
    reportError: reportMessage,
  });

  const reportKeptCopyFailure = useCallback(
    (message: string, retry: () => void) => reportShellFailure({ message, retry }),
    [reportShellFailure],
  );
  const refreshKeptCopies = useKeptCopyNotices({
    workspaceId,
    workspaceIsReady: ready,
    show: showKeptCopies,
    showSaved: showKeptCopySaved,
    reportShellError,
    reportFailure: reportKeptCopyFailure,
    openFile,
  });
  const failedSaves = useDocumentSaveNotices({
    workspaceId,
    report: reportShellFailure,
    clear: clearIdentity,
    open: openFile,
  });

  const captureRecoveries = useCaptureRecoveryNotices({
    workspaceId,
    workspaceIsReady: ready,
    show: showCaptureRecoveries,
    reportShellError,
    openRecovery,
  });
  const mergeRemovals = useMergeRemovalNotices({
    workspaceId,
    workspaceIsReady: ready,
    show: showMergeRemovals,
    reportShellError,
  });
  const refreshActivityNotices = useCallback(() => {
    void refreshKeptCopies();
    void captureRecoveries.refresh();
    void mergeRemovals.refresh();
  }, [refreshKeptCopies, captureRecoveries, mergeRemovals]);
  const onHistoryRestored = useCallback(
    (momentId?: string) => {
      if (momentId) captureRecoveries.restored(momentId);
      void captureRecoveries.refresh();
      void mergeRemovals.refresh();
    },
    [captureRecoveries, mergeRemovals],
  );
  const onRestoreRefused = useCallback(
    (path: string, error: unknown) => captureRecoveries.restoreRefused(path, error),
    [captureRecoveries],
  );
  // A hold main pushes outranks the status that came before it, in this
  // workspace only.
  const [heldEvent, setHeldEvent] = useState<{
    workspaceId: string;
    files: CaptureFileHold[];
  } | null>(null);
  useEffect(
    () =>
      bridge().onCaptureHolds((event) => {
        if (event.workspaceId !== workspaceId || live.current !== workspaceId) return;
        setHeldEvent({ workspaceId, files: event.heldFiles });
      }),
    [workspaceId],
  );
  const heldFiles =
    heldEvent?.workspaceId === workspaceId ? heldEvent.files : syncStatus?.heldFiles;
  const retryHeldCapture = useCaptureHoldNotices({
    workspaceId,
    heldFiles,
    show: showCaptureHolds,
    reportShellError,
    reportShellFailure,
  });

  const shareMounts = useShareMounts(
    workspaceId,
    workspace.shareMounts ?? NO_SHARE_MOUNTS,
    props.refreshWorkspaceRegistry,
    explorerPathsChanged,
    refreshFiles,
    reportShellError,
    showSuccessNotice,
    reportShellFailure,
    clearIdentity,
    clearKind,
  );
  const reportOpenShareError = useCallback(
    (message: string, cause: unknown, retry: (() => void) | null) =>
      reportShellFailure({ message, cause, retry }),
    [reportShellFailure],
  );
  const openShareToEdit = useOpenShareToEdit({
    workspaceId,
    onOpenShare: openShare,
    reportError: reportOpenShareError,
  });

  // Main also sets drafts aside while the workspace is open, such as the text
  // of a file deleted outside dohc. Each read is for this workspace only, and
  // a read that lands after a switch changes nothing.
  const reportErrorRef = useRef(reportShellError);
  reportErrorRef.current = reportShellError;
  useEffect(() => {
    if (!ready) return;
    let current = true;
    const isCurrent = () => current && live.current === workspaceId;
    const recover = (): void => {
      void loadLiveDraftRecovery(workspaceId, isCurrent).catch((error: unknown) => {
        if (isCurrent())
          reportErrorRef.current("dohc could not read set-aside edits.", error, recover);
      });
    };
    recover();
    const unsubscribe = bridge().onLiveDraftRecoveryChanged((event) => {
      if (event.workspaceId === workspaceId) recover();
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [workspaceId, ready]);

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
    ready,
    reportShellError,
    serverHoldNoticesKey(props.sentNotices?.notices, workspaceId),
  );
  const crashReportNotice = useCrashReport({
    reportError: reportShellError,
    showSuccess: showSuccessNotice,
  });
  const privacy = props.userSettings?.settings.privacy ?? null;
  const reportsNoticeRow = shellErrors.find((error) => error.kind === "reports");
  const reportsNoticeShown = useReportsNotice({
    workspaceId,
    privacy,
    notice: reportsNoticeRow?.reports
      ? { id: reportsNoticeRow.id, reports: reportsNoticeRow.reports }
      : null,
    show: (reports) => showReportsNotice(reports, openPrivacy),
  });
  const keptTyping = useKeptTyping({ reportFailure: reportShellFailure, clearIdentity });
  const reportUsageRecordStop = useCallback(
    (message: string, cause?: unknown, retry?: () => Promise<void>) =>
      reportShellFailure({
        message,
        cause,
        retry: retry ? () => void retry() : null,
      }),
    [reportShellFailure],
  );
  useUsageRecordStops(reportUsageRecordStop);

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

  usePhoneAppNotices({
    workspaceId,
    apps: syncStatus ? syncStatus.appsNotSent : null,
    report: reportShellFailure,
    clear: clearIdentity,
  });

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

  const trustWorkspaceRef = useRef<() => void>(() => undefined);
  const trustWorkspace = useCallback(() => {
    const askedFor = workspaceId;
    void bridge()
      .requestWorkspaceTrust({ workspaceId: askedFor })
      .catch((cause: unknown) => {
        if (live.current === askedFor)
          reportShellError("dohc could not trust this workspace.", cause, () =>
            trustWorkspaceRef.current(),
          );
      });
  }, [workspaceId, reportShellError]);
  trustWorkspaceRef.current = trustWorkspace;

  const activeChatNavControllers = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      for (const controller of activeChatNavControllers.current) controller.abort();
      activeChatNavControllers.current.clear();
    },
    [workspaceId],
  );
  const openChatNav = useCallback(
    (nav: ChatsNav) => {
      const target: NoticeTarget | null =
        nav.level === "thread"
          ? {
              to: "chat",
              channel: nav.channel.id,
              thread: nav.thread.id,
              ...(nav.focusMessageId ? { message: nav.focusMessageId } : {}),
            }
          : nav.level === "channel"
            ? nav.focusThreadId
              ? {
                  to: "chat",
                  channel: nav.channel.id,
                  thread: nav.focusThreadId,
                  ...(nav.focusMessageId ? { message: nav.focusMessageId } : {}),
                }
              : { to: "chat-channel", channel: nav.channel.id }
            : nav.level === "direct"
              ? { to: "direct", conversationId: nav.conversationId }
              : null;
      if (!target) return;
      const controller = new AbortController();
      activeChatNavControllers.current.add(controller);
      const run = latest.current.onOpenTarget;
      void Promise.resolve(run ? run(target, controller.signal) : NOT_HERE)
        .then(
          (refusal) => {
            if (refusal && !controller.signal.aborted) showWarningNotice(refusal);
          },
          (error: unknown) => {
            if (!controller.signal.aborted)
              reportShellError("dohc could not open this chat.", error);
          },
        )
        .finally(() => {
          activeChatNavControllers.current.delete(controller);
        });
    },
    [showWarningNotice, reportShellError],
  );
  useChatDispatchNotices(
    workspaceId,
    ready,
    reportShellFailure,
    clearKind,
    clearIdentity,
    trustWorkspace,
    openChatNav,
  );

  const retryCloudSync = useCallback(
    (askedFor: string, reason: "person" | "reconnect") =>
      bridge().retryCloudSync({ workspaceId: askedFor, reason }),
    [],
  );
  const onSyncPaused = useCallback(() => latest.current.onSyncPaused?.(), []);
  const collectionsWaitingNotice = useCollectionsWaitingNotice({
    workspaceId,
    waiting: syncStatus === null ? undefined : (syncStatus.collectionsWaitingForSync ?? null),
    paused: Boolean(syncStatus?.syncPause),
    retryCloudSync,
    openSyncSettings,
    report: reportCollectionsWaiting,
    reportFailure: reportShellError,
    reportPaused: showSuccessNotice,
    onPaused: onSyncPaused,
    clear: clearCollectionsWaiting,
  });

  const filedObservationFailure = useRef<
    SyncStatusResult["fileObservationFailure"] | null | undefined
  >(undefined);
  const observationFailure =
    syncStatus === null ? undefined : (syncStatus.fileObservationFailure ?? null);
  const retryFileObservationRef = useRef<() => void>(() => undefined);
  const retryFileObservation = useCallback(() => {
    const askedFor = workspaceId;
    void bridge()
      .retryFileObservation({ workspaceId: askedFor })
      .then(
        (status) => {
          if (live.current !== askedFor) return;
          const next = status.fileObservationFailure ?? null;
          filedObservationFailure.current = next;
          if (next) {
            reportShellFailure({
              message: fileObservationFailureCopy(next),
              identity: "file-observation",
              retry: () => retryFileObservationRef.current(),
            });
          } else {
            clearIdentity("file-observation");
          }
        },
        (error: unknown) => {
          if (live.current !== askedFor) return;
          filedObservationFailure.current = undefined;
          reportShellError(
            "dohc could not restart file watching.",
            error,
            () => retryFileObservationRef.current(),
            undefined,
            "file-observation",
          );
        },
      );
  }, [workspaceId, reportShellFailure, reportShellError, clearIdentity]);
  retryFileObservationRef.current = retryFileObservation;
  useEffect(() => {
    filedObservationFailure.current = undefined;
  }, [workspaceId]);
  useEffect(() => {
    if (observationFailure === undefined || observationFailure === filedObservationFailure.current)
      return;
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
  }, [observationFailure, reportShellFailure, clearIdentity]);

  const syncFailureNotice = useSyncFailureNotice({
    workspaceId,
    failure: syncStatus === null ? undefined : (syncStatus.syncFailure ?? null),
    retryCloudSync,
    report: reportSyncFailure,
    clear: clearSyncFailure,
  });
  const statusNotices = useStatusNotices({
    workspaceId,
    status: syncStatus,
    failedSaves,
    conflictSummaries: props.conflictSummaries ?? NO_SUMMARIES,
    steps: {
      openConflicts: () => latest.current.onOpenConflicts?.(),
      // An owned home has no shared view to refresh.
      refreshShareView: () => undefined,
      rebuildEngineStore: () => latest.current.onRebuildEngineStore?.(),
      retryLiveDelivery: props.onRetryLiveDelivery,
      connectServer: props.onConnectServer ? () => latest.current.onConnectServer?.() : undefined,
      signInAgain: props.onSignInAgain,
      confirmSyncAccount: props.onConfirmSyncAccount,
      openSyncSettings: props.onOpenSyncSettings,
    },
  });

  // Reading a refusal's row stores its read mark. Closing its toast alone
  // doesn't, so an unread one toasts again the next time dohc starts.
  const sentNotices = props.sentNotices;
  const readWorkspaceError = useCallback(
    (id: string) => {
      const refusal = sentNotices?.notices.find(
        (notice) => notice.noticeId === id && isRefusalNoticeKind(notice.kind),
      );
      if (!sentNotices || !refusal) return undefined;
      const identity = `notice-read:${id}`;
      const attempt = (): Promise<boolean> =>
        sentNotices.read([refusal]).then(
          () => {
            clearIdentity(identity);
            return true;
          },
          (error: unknown) => {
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
    [sentNotices, reportShellError, clearIdentity],
  );
  useEffect(() => {
    showSyncRefusals(
      (sentNotices?.notices ?? []).filter(
        (notice) => isRefusalNoticeKind(notice.kind) && notice.workspaceId === workspaceId,
      ),
      syncFailureNotice.retry,
      openFile,
      openHistory,
      readWorkspaceError,
    );
  }, [
    sentNotices?.notices,
    workspaceId,
    showSyncRefusals,
    syncFailureNotice.retry,
    openFile,
    openHistory,
    readWorkspaceError,
  ]);

  // Where the workspace lives: each warning stays until it is dismissed.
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
      .catch((error: unknown) => {
        if (live.current === askedFor)
          reportShellError("dohc could not show the recovery folder.", error);
      });
  }, [workspaceId, reportShellError]);
  const retryFileRecovery = useCallback(() => {
    const askedFor = workspaceId;
    void bridge()
      .retryFileRecovery({ workspaceId: askedFor })
      .then(
        () => {
          if (live.current !== askedFor) return;
          reportRecoveryUnavailable(false, () => undefined, revealRecoveryWorkspace);
        },
        (error: unknown) => {
          if (live.current !== askedFor) return;
          reportShellError(
            "dohc could not retry file recovery.",
            error,
            retryFileRecovery,
            "file-recovery-unavailable",
          );
        },
      );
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
          if (live.current === askedFor) reportSecretKeyUnavailable(null, retrySecretKey);
        },
        () => {
          // A healthy status that arrived first already cleared the row.
          const reason = secretKeyUnavailableRef.current;
          if (reason === null || live.current !== askedFor) return;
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

  // History stopped recording. Try again keeps its row busy until the
  // restart answers.
  const historyPaused = isHistoryPaused(syncStatus);
  const historyPausedRef = useRef(historyPaused);
  historyPausedRef.current = historyPaused;
  const retryHistoryCapture = useCallback((): false => {
    const askedFor = workspaceId;
    if (!setShellRetryBusy(`history-capture:${askedFor}`, true)) return false;
    void bridge()
      .retryHistoryCapture({ workspaceId: askedFor })
      .then(
        () => {
          if (live.current === askedFor) showHistoryPaused(null);
        },
        (error: unknown) => {
          // A healthy status that arrived first already cleared the row.
          if (!historyPausedRef.current || live.current !== askedFor) return;
          const { cause } = readError(error);
          const paths = liveEditingStoppedPaths(error);
          showHistoryPaused({
            retry: retryHistoryCapture,
            openHistory,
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
  }, [workspaceId, setShellRetryBusy, showHistoryPaused, openHistory]);
  useEffect(() => {
    showHistoryPaused(historyPaused ? { retry: retryHistoryCapture, openHistory } : null);
  }, [historyPaused, showHistoryPaused, retryHistoryCapture, openHistory]);

  const typingRecoveryConfirmation = useTypingRecoveryNotices({
    workspaceId,
    ready,
    openHistory,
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
    workspaceName: workspaceName(workspace),
    summary: syncStatus?.retainedCopies,
    show: showRetainedCopies,
    showDone: showSuccessNotice,
    report: reportShellFailure,
    reportError: reportShellError,
  });

  const dismissWorkspaceError = useCallback(
    (id: string) => {
      const kind = shellErrors.find((error) => error.id === id)?.kind;
      if (kind === "cloud-sync") syncFailureNotice.noteDismissed();
      if (kind === "collections-waiting") collectionsWaitingNotice.noteDismissed();
      if (kind === "collection-copies-left") collectionCopiesLeftNotice.noteDismissed();
      const refusal = sentNotices?.notices.find(
        (notice) => notice.noticeId === id && isRefusalNoticeKind(notice.kind),
      );
      if (sentNotices && refusal) {
        void sentNotices.dismiss([refusal]).catch((error: unknown) => {
          reportShellError("dohc could not dismiss this Notice.", error);
        });
      } else dismissShellError(id);
    },
    [
      shellErrors,
      syncFailureNotice,
      collectionsWaitingNotice,
      collectionCopiesLeftNotice,
      sentNotices,
      reportShellError,
      dismissShellError,
    ],
  );

  const appVersion = desktopUpdate.state?.currentVersion
    ? desktopUpdate.state.channel
      ? `${desktopUpdate.state.currentVersion} (${desktopUpdate.state.channel})`
      : desktopUpdate.state.currentVersion
    : null;
  const workspaceErrors = useMemo<WorkspaceErrorNotice[]>(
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
          : {
              copy: {
                report: errorDetails([
                  ...shellNoticeFields(error),
                  ["Workspace", workspaceName(workspace)],
                  ["Folder", workspace.rootPath],
                  ["dohc", appVersion],
                  ["Platform", bridge().platform],
                  ["Time", new Date(error.atMs).toISOString()],
                ]),
              },
            }),
        atMs: error.atMs,
        canRetry: error.retry !== null,
        ...(error.retryBusy ? { retryBusy: true } : {}),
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
    [shellErrors, workspace, appVersion],
  );

  const openTarget = useCallback(
    (target: NoticeTarget, signal: AbortSignal): RowOpen => {
      if (target.to === "privacy-settings") {
        openPrivacy();
        return Promise.resolve(null);
      }
      if (target.to === "conflicts" && latest.current.onOpenConflicts) {
        latest.current.onOpenConflicts();
        return Promise.resolve(null);
      }
      return latest.current.onOpenTarget?.(target, signal) ?? Promise.resolve(NOT_HERE);
    },
    [openPrivacy],
  );

  const openTargetPromise = useCallback(
    (target: NoticeTarget, signal: AbortSignal): Promise<string | null> =>
      Promise.resolve(openTarget(target, signal)),
    [openTarget],
  );
  const switchWorkspace = useCallback((next: WorkspaceSummary, target?: NoticeTarget) => {
    if (latest.current.onSwitchWorkspace) {
      latest.current.onSwitchWorkspace(next, target);
      return;
    }
    void bridge().openWorkspaceWindow({ workspaceId: next.workspaceId });
  }, []);
  const allWorkspaces = useMemo(
    () => props.workspaces ?? [workspace],
    [props.workspaces, workspace],
  );
  const { retryDialog: sentNoticeRetryDialog, ...sentNoticeProps } = useSentNoticeProps({
    sentNotices: props.sentNotices,
    workspaceId,
    workspaces: allWorkspaces,
    openTarget: openTargetPromise,
    onSwitchWorkspace: switchWorkspace,
    onOpenShare: openShare,
    reportShellError,
    clearShellError: clearIdentity,
    reportShellFailure,
    keptTyping,
  });

  const allRecoveryRows = useAllOrphanedDrafts();
  const recoveryCount = useMemo(
    () => allRecoveryRows.filter((row) => row.workspaceId === workspaceId).length,
    [allRecoveryRows, workspaceId],
  );
  const activeAgentRun = props.activeAgentRun ?? null;
  const shown =
    openRequest > 0 ||
    workspaceErrors.length > 0 ||
    statusNotices.length > 0 ||
    (sentNoticeProps.sentNotices?.length ?? 0) > 0 ||
    sentNoticeProps.sentNoticeToast !== null ||
    recoveryCount > 0 ||
    crashReportNotice.crashReport !== null ||
    keptTyping.keptTyping.length > 0 ||
    automationHolds.length > 0 ||
    automationStops.length > 0 ||
    automationHoldsUnreadable ||
    activeAgentRun !== null;

  const handle = useMemo<WorkspaceNoticesHandle>(
    () => ({
      workspaceId,
      reportFailure: reportShellFailure,
      reportError: reportShellError,
      reportOpenFolderFailure,
      showSuccess: showSuccessNotice,
      showWarning: showWarningNotice,
      clearIdentity,
      clearKind,
      privacySettingsAction,
      shareRemovalNotices,
      disconnectedAgents,
      sharesRevision,
      desktopUpdate,
      syncFailureNotice,
      openNotices: requestOpen,
      openPrivacy,
      privacySettings: { privacy, onChange: props.onChangePrivacy, onError: reportUsageRecordStop },
      failedSaves,
      onWorkspaceSettingsRead,
      retryHeldCapture,
      refreshKeptCopies,
      refreshActivityNotices,
      onHistoryRestored,
      onRestoreRefused,
      shareMounts,
      openShareToEdit,
    }),
    [
      workspaceId,
      reportShellFailure,
      reportShellError,
      reportOpenFolderFailure,
      showSuccessNotice,
      showWarningNotice,
      clearIdentity,
      clearKind,
      privacySettingsAction,
      shareRemovalNotices,
      disconnectedAgents,
      sharesRevision,
      desktopUpdate,
      syncFailureNotice,
      openPrivacy,
      privacy,
      props.onChangePrivacy,
      reportUsageRecordStop,
      failedSaves,
      onWorkspaceSettingsRead,
      retryHeldCapture,
      refreshKeptCopies,
      refreshActivityNotices,
      onHistoryRestored,
      onRestoreRefused,
      shareMounts,
      openShareToEdit,
    ],
  );

  const noticesNode = shown ? (
    <div
      data-testid="workspace-notices"
      className={props.bellContainer ? "inline-flex items-center" : "fixed top-12 right-5 z-50"}
    >
      <NoticeCenter
        workspaceId={workspaceId}
        host="top"
        openRequest={openRequest}
        agentRunning={activeAgentRun !== null}
        activeAgentRun={activeAgentRun}
        onOpenHistory={openHistory}
        statusNotices={statusNotices}
        workspaceErrors={workspaceErrors}
        onRetryWorkspaceError={retryShellError}
        onWorkspaceErrorAction={runShellErrorAction}
        onHideWorkspaceError={hideShellError}
        onReadWorkspaceError={readWorkspaceError}
        onDismissWorkspaceError={dismissWorkspaceError}
        onWorkspaceErrorShown={reportsNoticeShown}
        onOpenTarget={openTarget}
        {...sentNoticeProps}
        {...crashReportNotice}
        keptTyping={keptTyping.keptTyping}
        onDismissKeptTyping={keptTyping.dismiss}
        automationHolds={automationHolds}
        onAllowAutomationHold={allowAutomationHold}
        automationHoldsUnreadable={automationHoldsUnreadable}
        onResetAutomationHolds={resetAutomationHolds}
        onRevealAutomationHolds={revealAutomationHolds}
        automationStops={automationStops}
        onDismissAutomationStops={dismissAutomationStops}
      />
    </div>
  ) : null;
  return (
    <WorkspaceNoticesContext.Provider value={handle}>
      <ShellErrorReporter.Provider value={reportShellFailure}>
        <ShellNoticeClear.Provider value={clearIdentity}>
          {ready ? (
            <LiveRecoveryPackageNotices
              workspaceId={workspaceId}
              show={showRecoveryPackage}
              fail={failRecoveryPackages}
            />
          ) : null}
          {typeof props.children === "function" ? props.children(handle) : props.children}
          {props.workspaceStopped ? null : typingRecoveryConfirmation}
          {props.workspaceStopped ? null : protectedCopyConfirmation}
          {props.workspaceStopped ? null : retainedCopiesDialog}
          {props.workspaceStopped ? null : sentNoticeRetryDialog}
          {privacyOpen ? (
            <ReportsPrivacyDialog
              {...handle.privacySettings}
              onClose={() => setPrivacyOpen(false)}
            />
          ) : null}
          {noticesNode && props.bellContainer
            ? createPortal(noticesNode, props.bellContainer)
            : noticesNode}
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>
    </WorkspaceNoticesContext.Provider>
  );
}
