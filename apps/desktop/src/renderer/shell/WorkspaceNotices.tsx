import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentProps,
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
import type { DesktopUpdate } from "../UpdateButton";
import { isHistoryPaused } from "../workbench/EngineHistory";
import {
  NoticeCenter,
  type RowOpen,
  type StatusNotice,
  type WorkspaceErrorNotice,
} from "../workbench/NoticeCenter";
import type { ChatsNav } from "./chatsNav";
import type { ConnectionErrorReport } from "./connectionNotices";
import { fileObservationFailureCopy } from "./capabilityOffCopy";
import { noticeRows } from "./noticeRows";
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
import { useDocumentSaveNotices } from "./useDocumentSaveNotices";
import { useKeptCopyNotices } from "./useKeptCopyNotices";
import { useLiveEditingSteps, type StatusReads } from "./useLiveEditingSteps";
import { useMergeRemovalNotices } from "./useMergeRemovalNotices";
import { useOutgrownFileNotices } from "./useOutgrownFileNotices";
import { useSetAsideFileNotices } from "./useSetAsideFileNotices";
import { useOutsideChangeNotices } from "./useOutsideChangeNotices";
import { usePhoneAppNotices } from "./usePhoneAppNotices";
import { usePrivateDraftNotices } from "./usePrivateDraftNotices";
import { useProtectedCopyNotices } from "./useProtectedCopyNotices";
import { useReportsNotice } from "./useReportsNotice";
import { useRetainedCopiesNotice } from "./useRetainedCopiesNotice";
import { useScheduleHostNotice } from "./useScheduleHostNotice";
import type { SentNotices } from "./useSentNotices";
import { useSentNoticeProps, type NoticeShare } from "./useSentNoticeProps";
import { useAppWaitNotices } from "./useAppWaitNotices";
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
import { NOT_ON_SERVER } from "../../workspaces/syncFailureWords";
import { limitReachedWords, useStorageUse, useWithStorageNotice } from "./useStorageUse";
import { useSyncFailureNotice } from "./useSyncFailureNotice";
import { useTypingRecoveryNotices } from "./useTypingRecoveryNotices";
import { useWindowNotices } from "./useWindowNotices";

type Shell = ReturnType<typeof useShellError>;

/** Views in an owned home use this handle to report and clear notices and offer recovery actions. */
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
  // Files capture holds in this workspace: main's latest push, else the status read.
  heldFiles: readonly CaptureFileHold[] | undefined;
  retryHeldCapture: ReturnType<typeof useCaptureHoldNotices>;
  // Pages whose refused live edits can be tried again now, and a page's own Try again.
  retryablePages: readonly string[];
  retryRefusedPage: (path: string) => void;
  // Pages a live-editing step is running on, whose own Try again reads as working.
  busyPages: ReadonlySet<string>;
  refreshKeptCopies: ReturnType<typeof useKeptCopyNotices>;
  refreshPrivateDrafts: () => void;
  refreshActivityNotices: () => void;
  onHistoryRestored: (momentId?: string) => void;
  onRestoreRefused: (path: string, error: unknown) => boolean;
  shareMounts: ReturnType<typeof useShareMounts>;
  openShareToEdit: ReturnType<typeof useOpenShareToEdit>;
}

export interface WorkspaceNoticesProps extends Pick<
  ComponentProps<typeof NoticeCenter>,
  "shareChangeNotices" | "onReviewShareChanges"
> {
  // An owned home: a local workspace or a connected one, never a received share.
  workspace: WorkspaceSummary;
  workspaces: readonly WorkspaceSummary[];
  workspaceStopped?: boolean | undefined;
  userSettings: DesktopUserSettingsResult | null;
  // The workspace's newest sync status. Null until the first one arrives.
  syncStatus: SyncStatusResult | null;
  // The signed-in server session. Null or absent while signed out or unread.
  sessionKey?: string | null | undefined;
  // The workspace finished opening, so reads that need it can start.
  ready: boolean;
  // The sync status reads a live-editing step waits on before it runs again.
  statusReads: StatusReads;
  // The notices sent to this person, from DesktopRoot's useSentNotices.
  sentNotices?: SentNotices | undefined;
  refreshWorkspaceRegistry: () => Promise<WorkspaceSummary[]>;
  onSwitchWorkspace: (workspace: WorkspaceSummary, target?: NoticeTarget) => void;
  // Reads the file listing again, after a share's content changed.
  refreshFiles?: (() => Promise<unknown>) | undefined;
  onOpenShare?: ((share: NoticeShare) => void) | undefined;
  // The steps a notice offers. A step left out does nothing.
  onOpenFile?: ((path: string) => void) | undefined;
  onOpenHistory?: (() => void) | undefined;
  // Open the recovery change a capture recovery names.
  onOpenRecoveryMoment?: ((momentId: string, path: string) => void) | undefined;
  onOpenConflicts?: (() => void) | undefined;
  onRebuildEngineStore?: (() => void) | undefined;
  onConnectServer?: ((serverUrl?: string) => void) | undefined;
  onSignInAgain?: (() => void) | undefined;
  onConfirmSyncAccount?: (() => void) | undefined;
  onOpenSyncSettings?: (() => void) | undefined;
  onSyncPaused?: (() => void) | undefined;
  // When true, connection/installation notice retries run nothing and stay open
  // so no disconnect, sign-in, or sync retry races an active account deletion.
  reviewingAccountDeletion?: (() => boolean) | undefined;
  // Privacy settings opens a dialog here, which saves through onChangePrivacy.
  onChangePrivacy?: ((privacy: PrivacySettings) => void) | undefined;
  // Opens what a row is about. Resolves to null once it opened, or to a
  // sentence for the row.
  onOpenTarget: (target: NoticeTarget, signal: AbortSignal) => RowOpen;
  onOpenAppAccess: Parameters<typeof useAppWaitNotices>[0]["open"];
  // What an agent or a command asked for, that waits for an answer.
  waitingNotices?: readonly StatusNotice[] | undefined;
  // Optional toolbar container to portal the Notices bell into (e.g. canvas top
  // toolbar) so it never covers bottom-right canvas controls.
  bellContainer?: HTMLElement | null | undefined;
}

interface WorkspaceNotices {
  handle: WorkspaceNoticesHandle;
  // Renders the home's surface under the reporters it reads, beside the
  // notices, dialogs and bell.
  render: (children: ReactNode) => ReactNode;
}

const NO_SHARE_MOUNTS: NonNullable<WorkspaceSummary["shareMounts"]> = [];
const NO_SUMMARIES: readonly string[] = [];
/**
 * One notice owner per workspace in an owned home. The bell sits in the
 * toolbar when provided, otherwise at the top right. Set-aside edits always
 * make it visible so the person can reach their recoverable text.
 * Call it inside the home's WorkspaceSessionProvider.
 */
export function useWorkspaceNotices(props: WorkspaceNoticesProps): WorkspaceNotices {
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
  const openShare = useCallback((share: NoticeShare) => latest.current.onOpenShare?.(share), []);

  const [openRequest, requestOpen] = useReducer((count: number) => count + 1, 0);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const openPrivacy = useCallback(() => setPrivacyOpen(true), []);
  useEffect(() => setPrivacyOpen(false), [workspaceId]);

  const reportInstallationError = useCallback(
    (error: ConnectionErrorReport) =>
      reportShellFailure({
        message: error.message,
        cause: error.cause,
        retry:
          error.retry === undefined
            ? null
            : () => {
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
  const {
    update: desktopUpdate,
    crash: crashReportNotice,
    keptTyping,
  } = useWindowNotices(workspaceId, {
    reportFailure: reportShellFailure,
    reportError: reportShellError,
    showSuccess: showSuccessNotice,
    clearKind,
    clearIdentity,
  });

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
  const refreshPrivateDrafts = usePrivateDraftNotices({
    workspaceId,
    rootPath: workspace.rootPath,
    enabled: ready && props.workspaceStopped !== true,
    sessionKey: props.sessionKey,
    sync: workspace.sync,
    lastSyncedAtMs: syncStatus?.lastSyncedAtMs,
    reportShellFailure,
    clearIdentity,
    clearKind,
  });
  const failedSaves = useDocumentSaveNotices({
    workspaceId,
    openRequest,
    folderLocked:
      syncStatus?.workspaceFolderUnreadable === true || syncStatus?.workspaceFolderMissing === true,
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
  const liveSteps = useLiveEditingSteps({
    workspaceId,
    syncStatus,
    statusReads: props.statusReads,
    reportError: reportShellError,
    showSuccess: showSuccessNotice,
    showWarning: showWarningNotice,
    clearNotice: clearIdentity,
    openFile,
  });

  const shareMounts = useShareMounts(
    workspaceId,
    workspace.shareMounts ?? NO_SHARE_MOUNTS,
    props.refreshWorkspaceRegistry,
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
  const warnRef = useRef(showWarningNotice);
  warnRef.current = showWarningNotice;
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
      if (event.workspaceId !== workspaceId) return;
      if (event.kept)
        warnRef.current(
          `“${event.kept}” has edits that weren't saved to it. They are kept in Notices.`,
        );
      recover();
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

  useAppWaitNotices({
    workspaceId,
    sessionKey: props.sessionKey,
    notices: props.sentNotices?.notices,
    place: "App access",
    open: props.onOpenAppAccess,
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

  // Opens a target a Notice's own button names, and says why when it cannot.
  const activeStepControllers = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      for (const controller of activeStepControllers.current) controller.abort();
      activeStepControllers.current.clear();
    },
    [workspaceId],
  );
  const openStepTarget = useCallback(
    (target: NoticeTarget, failed: string) => {
      const controller = new AbortController();
      activeStepControllers.current.add(controller);
      void Promise.resolve(latest.current.onOpenTarget(target, controller.signal))
        .then(
          (refusal) => {
            if (refusal && !controller.signal.aborted) showWarningNotice(refusal);
          },
          (error: unknown) => {
            if (!controller.signal.aborted) reportShellError(failed, error);
          },
        )
        .finally(() => {
          activeStepControllers.current.delete(controller);
        });
    },
    [showWarningNotice, reportShellError],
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
            : null;
      if (target) openStepTarget(target, "dohc could not open this chat.");
    },
    [openStepTarget],
  );
  const openSharingDeclined = useCallback(
    (versionId: string, objectId: string) =>
      openStepTarget(
        { to: "sharing-declined", versionId, objectId },
        "dohc could not open this file.",
      ),
    [openStepTarget],
  );
  useChatDispatchNotices(
    workspaceId,
    ready,
    reportShellFailure,
    clearKind,
    clearIdentity,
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
    openRequest,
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

  // Sync settings offer the way on when the server doesn't have this workspace.
  const reportSyncProblem = useCallback(
    (notice: Parameters<typeof reportSyncFailure>[0], retry: () => void) =>
      reportSyncFailure(
        notice,
        retry,
        notice.message.startsWith(NOT_ON_SERVER)
          ? { label: "Open sync settings", run: openSyncSettings }
          : undefined,
      ),
    [reportSyncFailure, openSyncSettings],
  );
  const storageUse = useStorageUse(workspaceId, syncStatus, props.sessionKey ?? null);
  const { retry: retrySyncFailure, noteDismissed } = useSyncFailureNotice({
    workspaceId,
    limitWords: limitReachedWords(storageUse),
    failure: syncStatus === null ? undefined : (syncStatus.syncFailure ?? null),
    retryCloudSync,
    report: reportSyncProblem,
    clear: clearSyncFailure,
  });
  // One identity while its steps keep theirs, so the handle stays put.
  const syncFailureNotice = useMemo(
    () => ({ retry: retrySyncFailure, noteDismissed }),
    [retrySyncFailure, noteDismissed],
  );
  // The row asking for a newer dohc offers the title bar's next update step.
  const updateStep = desktopUpdate.step;
  const updateAction = updateStep?.action;
  const liveRunning = useMemo(
    () => ({ steps: liveSteps.runningSteps, pages: liveSteps.busyPages }),
    [liveSteps.runningSteps, liveSteps.busyPages],
  );
  const workspaceStatusNotices = useStatusNotices({
    workspaceId,
    status: syncStatus,
    failedSaves,
    conflictSummaries: NO_SUMMARIES,
    steps: {
      openConflicts: () => latest.current.onOpenConflicts?.(),
      // An owned home has no shared view to refresh.
      refreshShareView: () => undefined,
      rebuildEngineStore: () => latest.current.onRebuildEngineStore?.(),
      retryLiveDelivery: liveSteps.retryLiveDelivery,
      resumeLiveEditing: liveSteps.resumeLiveEditing,
      retryLiveShares: liveSteps.retryLiveShares,
      retryRefusedEdits: liveSteps.retryRefusedEdits,
      stopRefusedPages: liveSteps.stopRefusedPages,
      writeKeptEditsAgain: liveSteps.writeKeptEditsAgain,
      saveKeptEditsCopy: liveSteps.saveKeptEditsCopy,
      runningLive: liveRunning,
      openSharingDeclined,
      connectServer: props.onConnectServer ? () => latest.current.onConnectServer?.() : undefined,
      signInAgain: props.onSignInAgain,
      confirmSyncAccount: props.onConfirmSyncAccount,
      openSyncSettings: props.onOpenSyncSettings,
      updateApp:
        updateStep && updateAction
          ? { label: updateStep.label, onClick: () => void desktopUpdate.run(updateAction) }
          : undefined,
    },
  });
  const ownStatusNotices = useWithStorageNotice(workspaceStatusNotices, {
    workspaceId,
    usage: storageUse,
    refused: syncStatus?.syncFailure?.cause === "limit-reached",
    onOpenSyncSettings: props.onOpenSyncSettings,
  });
  const { waitingNotices } = props;
  const statusNotices = useMemo(
    () => (waitingNotices?.length ? [...ownStatusNotices, ...waitingNotices] : ownStatusNotices),
    [ownStatusNotices, waitingNotices],
  );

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
  useOutgrownFileNotices({
    workspaceId,
    paths: syncStatus?.outgrownFiles,
    reportShellFailure,
    clearIdentity,
  });
  useSetAsideFileNotices({
    workspaceId,
    files: syncStatus?.setAsideFiles,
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
      noticeRows(
        shellErrors,
        {
          kind: "home",
          workspace: workspaceName(workspace),
          folder: workspace.rootPath,
          dohc: appVersion,
          stopped: props.workspaceStopped === true,
        },
        bridge().platform,
      ),
    [shellErrors, workspace, appVersion, props.workspaceStopped],
  );

  const openTarget = useCallback(
    (target: NoticeTarget, signal: AbortSignal): RowOpen =>
      latest.current.onOpenTarget(target, signal),
    [],
  );

  const openTargetPromise = useCallback(
    (target: NoticeTarget, signal: AbortSignal): Promise<string | null> =>
      Promise.resolve(openTarget(target, signal)),
    [openTarget],
  );
  const switchWorkspace = useCallback((next: WorkspaceSummary, target?: NoticeTarget) => {
    latest.current.onSwitchWorkspace(next, target);
  }, []);
  const { retryDialog: sentNoticeRetryDialog, ...sentNoticeProps } = useSentNoticeProps({
    sentNotices: props.sentNotices,
    workspaceId,
    workspaces: props.workspaces,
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
  const shown =
    openRequest > 0 ||
    workspaceErrors.length > 0 ||
    statusNotices.length > 0 ||
    (props.shareChangeNotices?.length ?? 0) > 0 ||
    (sentNoticeProps.sentNotices?.length ?? 0) > 0 ||
    sentNoticeProps.sentNoticeToast !== null ||
    recoveryCount > 0 ||
    crashReportNotice.crashReport !== null ||
    keptTyping.keptTyping.length > 0 ||
    automationHolds.length > 0 ||
    automationStops.length > 0 ||
    automationHoldsUnreadable;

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
      privacySettings: {
        workspaceId,
        privacy,
        onChange: props.onChangePrivacy,
        onWorkspaceSettingsRead,
        onError: reportUsageRecordStop,
      },
      failedSaves,
      onWorkspaceSettingsRead,
      heldFiles,
      retryHeldCapture,
      retryablePages: liveSteps.retryablePages,
      retryRefusedPage: liveSteps.retryRefusedPage,
      busyPages: liveSteps.busyPages,
      refreshKeptCopies,
      refreshPrivateDrafts,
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
      heldFiles,
      retryHeldCapture,
      liveSteps.retryablePages,
      liveSteps.retryRefusedPage,
      liveSteps.busyPages,
      refreshKeptCopies,
      refreshPrivateDrafts,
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
        activeAgentRun={null}
        onOpenHistory={openHistory}
        statusNotices={statusNotices}
        shareChangeNotices={props.shareChangeNotices}
        onReviewShareChanges={props.onReviewShareChanges}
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
  const render = (children: ReactNode) => (
    <ShellErrorReporter.Provider value={reportShellFailure}>
      <ShellNoticeClear.Provider value={clearIdentity}>
        {ready ? (
          <LiveRecoveryPackageNotices
            workspaceId={workspaceId}
            show={showRecoveryPackage}
            fail={failRecoveryPackages}
          />
        ) : null}
        {children}
        {props.workspaceStopped ? null : typingRecoveryConfirmation}
        {props.workspaceStopped ? null : protectedCopyConfirmation}
        {props.workspaceStopped ? null : retainedCopiesDialog}
        {props.workspaceStopped ? null : sentNoticeRetryDialog}
        {privacyOpen ? (
          <ReportsPrivacyDialog {...handle.privacySettings} onClose={() => setPrivacyOpen(false)} />
        ) : null}
        {noticesNode && props.bellContainer
          ? createPortal(noticesNode, props.bellContainer)
          : noticesNode}
      </ShellNoticeClear.Provider>
    </ShellErrorReporter.Provider>
  );
  return { handle, render };
}
