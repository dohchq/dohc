import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  ENGINE_STORE_BACKUP_DIR,
  engineStoreRefusalRecovery,
  engineStoreRefusalSentence,
  activityAffectsFiles,
} from "../../ipc/bridgeConstants";
import type {
  CloudSessionChangedEvent,
  DesktopUserSettingsResult,
  EngineStoreRefusal,
  ListWorkspaceFilesResult,
  MenuCommand,
  RebuildEngineStoreResult,
  SyncStatusResult,
  WorkspaceActivatedMessage,
  WorkspaceFileEntry,
  WorkspaceSummary as Workspace,
} from "../../ipc/bridgeContract";
import { CANVAS_NUMBER_COMMANDS, isEditorMenuCommand } from "../../ipc/channels";
import {
  AUTOMATION_NOT_HERE_NOTE,
  workLinkTarget,
  type NoticeTarget,
} from "../../notices/noticeTarget";
import type { PrivacySettings } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { closeHiddenEngineDocs } from "../collab/engineDocLease";
import { beginCollectionLineageOperation } from "../collections/collectionLineageGate";
import * as records from "../collections/recordFieldWrites";
import * as tables from "../transactionalWriteQueue";
import { isWorkspaceVisibilityPolicyPath } from "../../ipc/bridgeContract";
import { isDatasetDescriptor } from "../path";
import { sendToFocusedEditor } from "../editor/editorMenuCommands";
import {
  advanceReopenKey,
  observeLiveSessions,
  useReopenKey,
  watchLiveSessions,
} from "../documentVersionKey";
import { ExternalLinkConfirm } from "../ExternalLinkConfirm";
import { FileViewHostProvider, liveEditingPausedEntries } from "../fileViewHost";
import type { HeadingTarget } from "../MarkdownView";
import { hasBlockingModal, MODAL_SELECTOR } from "../modalFocus";
import { openExistingFolder } from "../NewWorkspaceCard";
import { DialogBoundary } from "../DialogBoundary";
import { dialogPanel, Overlay } from "../Overlay";
import { closeTopOverlay, onOverlayClose, onOverlayOpen } from "../overlayStack";
import { closeTopMenu } from "../ui/useDismiss";
import { canvasFolder } from "@dohc/workspace-contracts/canvas";
import { isMain } from "../../canvasLayout";
import { saveDraftsBeforeVersionChange } from "../pendingEditorDrafts";
import { settleYDocDeliveries } from "../pendingYDocDeliveries";
import { shareLevel } from "../OpenSharedView";
import type { RelayShareTarget } from "../RelayShareDialog";
import { addedShareNotice, editCopyAt } from "../shell/shareCopyEdit";
import type { AccountDeletion } from "../shell/useAccountDeletion";
import { useCloudPresence } from "../shell/useCloudPresence";
import type { ConnectionErrorReport } from "../shell/connectionNotices";
import { useRequestSequence } from "../useRequestSequence";
import type { SentNotices } from "../shell/useSentNotices";
import { useShareAfterSetup } from "../shell/useShareAfterSetup";
import { useShellDialogs, type ShellDialog } from "../shell/useShellDialogs";
import { findNoticeChat } from "../shell/findNoticeChat";
import { requestFileComment } from "../workbench/fileComments";
import { versionRefusal } from "../shell/versionRefusal";
import {
  collectionFile,
  findNoticeAutomation,
  type NoticeAutomationPlace,
} from "../shell/findNoticeAutomation";
import type { StatusReads } from "../shell/useLiveEditingSteps";
import { useActiveVersion, useBackToMain, type ActiveVersion } from "../shell/useOpenVersion";
import { useVersionRounds } from "../shell/useVersionRounds";
import { useWorkLinkOpener } from "../shell/useWorkLinkOpener";
import { reportInstallationFailure } from "../shell/installationNotices";
import {
  useWaitingActions,
  useWaitingMerges,
  type WaitingAnswer,
} from "../shell/useWaitingAnswers";
import type { ActionRequest } from "../../ipc/actionRequestOperations";
import { useWorkspaceNotices, type WorkspaceNoticesHandle } from "../shell/WorkspaceNotices";
import { toggleTheme } from "../theme";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { workspaceName } from "../Titlebar";
import { TitlebarUpdateButton, type DesktopUpdate } from "../UpdateButton";
import type { AboutNotices } from "../workbench/AccessStatus";
import type { AccessContext } from "../workbench/accessReason";
import { isHistoryPaused } from "../workbench/EngineHistory";
import type { RowOpen } from "../workbench/NoticeCenter";
import { proposerName } from "../workbench/shareSubject";
import type { OpenedShare, SharingFocus } from "../workbench/SharingView";
import { WorkspaceSyncStatus } from "../workbench/WorkspaceSyncStatus";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { AgentColorContext, saveAgentColor } from "../workbench/AgentColorPicker";
import { AgentSettingsProvider } from "../workbench/AgentBadge";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import type { CanvasAutomationFocus, TableFocus } from "./CanvasFileModal";
import type { SelectedHistoryMoment } from "./CanvasHomeHistoryModal";
import type { AgentRunUndoKind } from "@dohc/workspace-contracts/agent-run-undo";
import { EngineStoreRefusedCover, WorkspaceFolderMissingCover } from "./CanvasStoppedCover";
import type { CanvasSyncTab } from "./CanvasSyncSheet";
import {
  LazyAgentRunUndoDialog,
  LazyCanvasFileModal,
  LazyCanvasHomeFilesModal,
  LazyCanvasHomeHistoryModal,
  LazyCanvasSyncSheet,
  LazyCloudLogin,
  LazyConflictReviewDialog,
  LazyOpenSharedView,
  LazyActionRequestDialog,
  LazyPrivateCopyReviewDialog,
  LazyProposalReviewDialog,
  LazyRelayShareDialog,
  LazyStopAndRestoreDialog,
} from "./lazyModals";
import { leaveSeenNotes } from "./seenFile";
import { useStopAndRestore } from "./useStopAndRestoreState";
import type { Report } from "./types";
import { OfficeHost } from "./OfficeEditor";

const SHARE_RELAY_POLL_MS = 60_000;
const SYNC_ACTIVE_POLL_MS = 3_000;
const SYNC_IDLE_POLL_MS = 15_000;
const NO_PROPOSALS = [] as const;
const NO_FILES: readonly WorkspaceFileEntry[] = [];
const NO_FOLDERS: readonly string[] = [];

// Main answers status as plain JSON, so equal text is an equal status.
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface CanvasDeskCallbacks {
  files: readonly WorkspaceFileEntry[];
  folders?: readonly string[];
  // Canvas folder → canvas title.
  canvasTitles?: ReadonlyMap<string, string>;
  filePlacement: "start" | "add" | null;
  refreshFiles: () => Promise<unknown> | void;
  openCanvasSettings: (page?: "automations") => void;
  // Settings › Agents, at the personal agent whose id is given.
  openAgentSettings: (agentId?: string) => void;
  showAppAccess: (appRoot: string, versionId?: string) => void;
  showPublish: (appRoot: string) => void;
  openCanvasHistory: () => void;
  placeFileOnCanvas: (path: string) => void;
  importFiles: () => void;
  // Edit > Find with focus outside every editor.
  openSearch: () => void;
  // Closes the canvas surface on top that isn't a dialog, such as an
  // expanded widget. False when none is open.
  closeTop: () => boolean;
  // The canvas at this place in the tab order, counted from 1.
  openCanvasNumber: (number: number) => void;
  closeSheets?: () => void;
  openChat?: (target: { channelId?: string | null; threadId?: string; messageId?: string }) => void;
  // Goes to a thread's widget, on whichever canvas it is, or says why it can't.
  openThreadWidget?: (target: { canvas: string; link: string }) => string | null;
}

export interface CanvasRuntimeHandle {
  notices: WorkspaceNoticesHandle;
  accessContext: AccessContext;
  syncStatus: SyncStatusResult | null;
  mountContentEpoch: number;
  versionEpoch: number;
  /** Whether the open version, or what it holds, is being changed. */
  versionChanging: boolean;
  /** The version open instead of Main, or null. `switching` while any version change is under way. */
  openVersion: (ActiveVersion & { switching: boolean; backToMain: () => void }) | null;
  workspaceStopped: boolean;
  statusBar: ReactNode;
  update: DesktopUpdate;
  openSyncSettings: () => void;
  syncSettings?: { content: ReactNode; close: () => void; covered: boolean };
  openHomeHistory: (moment?: SelectedHistoryMoment) => void;
  openHomeFiles: (initialQuery?: string) => void;
  openHomeFile: (path: string, heading?: HeadingTarget) => void;
  openSharePath: (path: string) => void;
  openShareTarget: (target: RelayShareTarget) => void;
  openRebuildEngineStore: () => void;
  openNoticeTarget: (target: NoticeTarget) => void;
  openToEditFor: (path: string) => (() => void) | undefined;
  // Absent while History can't undo, as History offers none then.
  undoAgentRun: ((target: { agentRunId: string; agentName: string | null }) => void) | undefined;
  registerDesk: (desk: CanvasDeskCallbacks | null) => void;
  manageWorkspaces: () => void;
}

export function CanvasRuntimeHost(props: {
  workspace: Workspace;
  workspaces: Workspace[];
  settings: DesktopUserSettingsResult | null;
  onUserSettingsChange?: (result: DesktopUserSettingsResult) => void;
  accountDeletion: AccountDeletion;
  sentNotices?: SentNotices;
  refreshWorkspaceRegistry: () => Promise<Workspace[]>;
  onSwitchWorkspace: (workspace: Workspace, target?: NoticeTarget) => void;
  ready: boolean;
  // Allows sync/engine-store status checks once workspace admission succeeded,
  // even if canvas chat discovery failed due to a refused engine store.
  statusReady?: boolean;
  onEngineStoreRebuilt?: () => void;
  onWorkspaceStateChanged?: () => void;
  /** The version the canvases shown were read in, or null before they open. */
  home?: ActiveVersion | null;
  initialFiles?: readonly WorkspaceFileEntry[];
  initialFolders?: readonly string[];
  children: (runtime: CanvasRuntimeHandle) => ReactNode;
}) {
  const { workspace, ready } = props;
  const statusReady = props.statusReady ?? ready;
  const workspaceId = workspace.workspaceId;
  const session = useWorkspaceSession();

  const [folderWentMissing, setFolderWentMissing] = useState(false);
  const [syncSheetTab, setSyncSheetTab] = useState<CanvasSyncTab>("sync");
  const [sharingFocus, setSharingFocus] = useState<SharingFocus | null>(null);
  const [historyModal, setHistoryModal] = useState<
    SelectedHistoryMoment | { momentId?: undefined; path: string } | "timeline" | null
  >(null);
  const [homeFileModal, setHomeFileModal] = useState<string | null>(null);
  // A Notice's automation, for the ⚡ panel of the Collection file it opened.
  const [automationFocus, setAutomationFocus] = useState<CanvasAutomationFocus | null>(null);
  const fileFocusSeq = useRef(0);
  const [tableFocus, setTableFocus] = useState<(TableFocus & { path: string }) | null>(null);
  // Where a section link asked the open page to start. Each open replaces it.
  const [homeFileHeading, setHomeFileHeading] = useState<HeadingTarget | null>(null);
  const [homeFilesModal, setHomeFilesModal] = useState<{ query: string } | null>(null);
  const [fileRevision, setFileRevision] = useState(0);
  // Only an open home file or Files modal reads fileRevision.
  const fileModalOpen = useRef(false);
  fileModalOpen.current = homeFileModal !== null || homeFilesModal !== null;
  const [filePlacement, setFilePlacement] = useState<CanvasDeskCallbacks["filePlacement"]>(null);
  const [deskFiles, setDeskFiles] = useState<readonly WorkspaceFileEntry[] | null>(null);
  const [deskFolders, setDeskFolders] = useState<readonly string[] | null>(null);
  const [deskCanvasTitles, setDeskCanvasTitles] = useState<ReadonlyMap<string, string>>();
  const [bellSlot, setBellSlot] = useState<HTMLSpanElement | null>(null);
  const [engineRebuild, setEngineRebuild] = useState<
    | { phase: "confirm"; refusal: EngineStoreRefusal }
    | { phase: "moving"; refusal: EngineStoreRefusal }
    | { phase: "complete"; result: RebuildEngineStoreResult }
    | null
  >(null);

  const noticesRef = useRef<WorkspaceNoticesHandle | null>(null);
  const deskRef = useRef<CanvasDeskCallbacks | null>(null);
  const registerDesk = useCallback((desk: CanvasDeskCallbacks | null) => {
    deskRef.current = desk;
    setFilePlacement(desk?.filePlacement ?? null);
    setDeskFiles(desk?.files ?? null);
    setDeskFolders(desk?.folders ?? null);
    setDeskCanvasTitles(desk?.canvasTitles);
  }, []);

  // An unchanged poll answers with the status already shown, so it repaints
  // nothing that reads it.
  const lastSync = useRef<{ workspaceId: string; status: SyncStatusResult } | null>(null);
  // How many status reads started, and the latest start that was answered.
  const statusReads = useRef({ started: 0, answered: 0 });
  const syncQuery = useWorkspaceQuery(session, {
    key: `sync-status:${workspaceId}`,
    manual: true,
    load: async (signal) => {
      const read = ++statusReads.current.started;
      const status = await bridge()
        .getSyncStatus({ workspaceId })
        .catch(() => null);
      if (status && !signal.aborted)
        statusReads.current.answered = Math.max(statusReads.current.answered, read);
      const last = lastSync.current;
      // Keep recovery and access restrictions through a failed read, but
      // withdraw confirmation until a later read actually succeeds.
      if (!status)
        return { status: last?.workspaceId === workspaceId ? last.status : null, stale: true };
      if (last?.workspaceId === workspaceId && sameJson(last.status, status))
        return { status: last.status, stale: false };
      if (!signal.aborted) lastSync.current = { workspaceId, status };
      return { status, stale: false };
    },
  });
  const syncStatus = syncQuery.value?.status ?? null;
  const stale = syncQuery.value?.stale;
  const syncStatusRef = useRef(syncStatus);
  syncStatusRef.current = syncStatus;
  const retrySyncStatus = syncQuery.retry;
  // The current query's read, for a step that ends after the query changed.
  const retrySyncStatusRef = useRef(retrySyncStatus);
  retrySyncStatusRef.current = retrySyncStatus;
  // The reads a live-editing step in Notices waits on.
  const liveStatusReads = useMemo<StatusReads>(
    () => ({ counts: statusReads.current, readAgain: () => retrySyncStatusRef.current() }),
    [],
  );
  useEffect(() => {
    if (statusReady) void retrySyncStatus();
  }, [statusReady, retrySyncStatus]);

  // Observe live-session retirements pushed through syncStatus and workspace events.
  const versionEpoch = useReopenKey(workspaceId);
  const liveSessionsGenerationRef = useRef<{ workspaceId: string; generation: number | null }>({
    workspaceId,
    generation: null,
  });
  if (liveSessionsGenerationRef.current.workspaceId !== workspaceId) {
    liveSessionsGenerationRef.current = { workspaceId, generation: null };
  }
  useEffect(() => watchLiveSessions(workspaceId), [workspaceId]);
  useEffect(() => {
    if (!statusReady || syncStatus === null) return;
    const next = syncStatus.liveSessionsGeneration;
    const previous = liveSessionsGenerationRef.current.generation;
    liveSessionsGenerationRef.current.generation = next;
    if (previous !== next) observeLiveSessions(workspaceId, next, previous !== null);
  }, [statusReady, syncStatus, workspaceId]);

  if (syncStatus?.workspaceFolderMissing === true && !folderWentMissing) {
    setFolderWentMissing(true);
  }
  const folderMissing = folderWentMissing || syncStatus?.workspaceFolderMissing === true;
  const storeUpdateRefusal =
    syncStatus?.engineStoreRefused != null &&
    engineStoreRefusalRecovery(syncStatus.engineStoreRefused) === "update"
      ? syncStatus.engineStoreRefused
      : null;
  const stoppedRef = useRef(false);
  // Unlike a missing folder, this stop lifts by itself.
  const folderUnreadable = syncStatus?.workspaceFolderUnreadable === true;
  const workspaceStopped = storeUpdateRefusal !== null || folderMissing || folderUnreadable;
  stoppedRef.current = workspaceStopped;

  const { shown: dialog, set: setDialog, stop: stopDialogs } = useShellDialogs(stoppedRef);
  const closeDialog = useCallback(
    <K extends ShellDialog>(kind: K) => setDialog(kind, null),
    [setDialog],
  );

  useEffect(() => {
    if (!workspaceStopped) return;
    stopDialogs();
    deskRef.current?.closeSheets?.();
    setHomeFilesModal(null);
    setHomeFileModal(null);
    setHistoryModal(null);
  }, [workspaceStopped, stopDialogs]);

  const refreshSyncStatus = useCallback(() => {
    if (statusReady) void retrySyncStatus();
  }, [statusReady, retrySyncStatus]);

  // A cleared failure can mean sync stopped. Refresh stale access
  // only after this workspace completes another pass.
  const [reconnects, reconnected] = useReducer((n: number) => n + 1, 0);
  const outage = useRef<{ workspaceId: string; syncedAt: number | null } | null>(null);
  useEffect(() => {
    if (!ready || workspaceStopped || !syncStatus) {
      outage.current = null;
      return;
    }
    if (outage.current?.workspaceId !== workspaceId) outage.current = null;
    if (stale) return;
    const syncedAt = syncStatus.lastSyncedAtMs;
    if (syncStatus.syncFailure) outage.current ??= { workspaceId, syncedAt };
    else if (outage.current && syncedAt !== null && syncedAt !== outage.current.syncedAt) {
      outage.current = null;
      reconnected();
    }
  }, [ready, workspaceStopped, workspaceId, syncStatus, stale]);

  const [sourcesChanging, setSourcesChanging] = useState(false);
  const [listSession, setListSession] = useState({ ready: true, revision: 0 });
  // The same account can renew its session without losing an open review.
  // A different account must start without the previous proposals, even if
  // the replacement list is slow or fails.
  const proposalAccount = useRef<string | null | undefined>(undefined);
  const [proposalRevision, resetProposals] = useReducer((n: number) => n + 1, 0);
  const onSessionChange = useEffectEvent(({ phase, sessionKey }: CloudSessionChangedEvent) => {
    const previous =
      proposalAccount.current === undefined ? cloudStatus?.sessionKey : proposalAccount.current;
    proposalAccount.current = sessionKey;
    if (previous !== sessionKey) {
      resetProposals();
      closeDialog("proposalReview");
    }
    setListSession(({ revision }) => ({ ready: phase === "ready", revision: revision + 1 }));
  });
  useEffect(() => {
    if (!statusReady) return;
    const coalescer = createActivityCoalescer(() => {
      setSourcesChanging(false);
      void retrySyncStatus();
    });
    const stopActivity = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      // Retire a moved list before another source can reuse its path.
      if (
        !event.paths ||
        event.pathSetChanged ||
        event.paths.some(
          (p) => isDatasetDescriptor(p) || isWorkspaceVisibilityPolicyPath(p, bridge().platform),
        )
      )
        setSourcesChanging(true);
      if (fileModalOpen.current && (event.paths?.length || event.pathSetChanged)) {
        setFileRevision((n) => n + 1);
      }
      coalescer.schedule();
    });
    const stopCloud = bridge().onCloudSessionChanged((event) => {
      onSessionChange(event);
      coalescer.schedule();
    });
    return () => {
      coalescer.cancel();
      // A retry can cancel the only pending callback that releases list reads.
      setSourcesChanging(false);
      stopActivity();
      stopCloud();
    };
  }, [statusReady, workspaceId, retrySyncStatus]);

  const syncState = syncStatus?.state;
  useEffect(() => {
    if (!statusReady || workspaceStopped) return;
    const active =
      syncState === "syncing" || syncState === "local-changes" || syncState === "sync-failed";
    const wantsPoll =
      active ||
      workspace.sync === "on" ||
      syncState === "conflict" ||
      syncStatus?.ownerLiveDelivery !== undefined;
    if (!wantsPoll) return;
    const timer = setInterval(
      () => void retrySyncStatus(),
      active ? SYNC_ACTIVE_POLL_MS : SYNC_IDLE_POLL_MS,
    );
    return () => clearInterval(timer);
  }, [
    statusReady,
    workspaceStopped,
    syncState,
    workspace.sync,
    syncStatus?.ownerLiveDelivery,
    retrySyncStatus,
  ]);

  const proposalsQuery = useWorkspaceQuery(session, {
    key: `share-proposals:${workspaceId}:${proposalRevision}`,
    manual: true,
    load: () => bridge().listShareProposals({ workspaceId }),
  });
  const proposals = proposalsQuery.value?.proposals ?? NO_PROPOSALS;
  const reloadProposals = listSession.ready ? proposalsQuery.retry : undefined;
  const shareChangeNotices = useMemo(
    () =>
      ready && !workspaceStopped
        ? proposals.map((proposal) => ({
            proposalId: proposal.proposalId,
            sender: proposerName(proposal),
          }))
        : [],
    [ready, workspaceStopped, proposals],
  );
  const reviewChanges = useCallback(
    (proposalId: string) => setDialog("proposalReview", proposalId),
    [setDialog],
  );

  // Imperative file listing query for useShareAfterSetup without adding a raw bridge read.
  const filesWaitersRef = useRef<
    Array<{
      resolve: (result: ListWorkspaceFilesResult) => void;
      reject: (error: unknown) => void;
    }>
  >([]);
  const filesQuery = useWorkspaceQuery(session, {
    key: `share-setup-files:${workspaceId}`,
    manual: true,
    load: async (signal) => {
      try {
        const result = await bridge().listWorkspaceFiles({ workspaceId });
        if (signal.aborted) return result;
        const waiters = filesWaitersRef.current.splice(0);
        for (const waiter of waiters) waiter.resolve(result);
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        const waiters = filesWaitersRef.current.splice(0);
        for (const waiter of waiters) waiter.reject(error);
        throw error;
      }
    },
  });
  useEffect(() => {
    return () => {
      const waiters = filesWaitersRef.current.splice(0);
      const aborted = new DOMException("Aborted", "AbortError");
      for (const waiter of waiters) waiter.reject(aborted);
    };
  }, []);

  const refreshFilesForHooks = useCallback((): Promise<ListWorkspaceFilesResult> => {
    void deskRef.current?.refreshFiles();
    return new Promise<ListWorkspaceFilesResult>((resolve, reject) => {
      filesWaitersRef.current.push({ resolve, reject });
      void filesQuery.retry();
    });
  }, [filesQuery.retry]);

  const openSyncSheet = useCallback(
    (tab: CanvasSyncTab = "sync") => {
      setSyncSheetTab(tab);
      setDialog("settings", (current) => current ?? {});
    },
    [setDialog],
  );
  // A failed sign-in opens again at its server. Otherwise this home decides:
  // one that already syncs signs in to its own server, and any other turns
  // sync on in Settings, where dohc Drive comes first.
  const homeServer = useRef<string | undefined>(undefined);
  const openConnectServer = useCallback(
    (serverUrl?: string) => {
      if (typeof serverUrl === "string") setDialog("cloud", { serverUrl, renew: false });
      else if (homeServer.current)
        setDialog("cloud", { serverUrl: homeServer.current, renew: true });
      else openSyncSheet("sync");
    },
    [setDialog, openSyncSheet],
  );
  // Shares sent to you need an account, never this home's sync, and can come
  // from another server than this home's.
  const openAccountSignIn = useCallback(() => {
    setDialog("cloud", { serverUrl: "", renew: false });
  }, [setDialog]);
  // Lasts only while the Sync tab that asked for it is open, so leaving setup
  // never starts an upload later.
  const [signedInToSync, setSignedInToSync] = useState<number | null>(null);
  const syncTabOpen = !!dialog.settings && syncSheetTab === "sync";
  useEffect(() => {
    if (!syncTabOpen) setSignedInToSync(null);
  }, [syncTabOpen]);
  const openSignInAgain = useCallback(() => {
    setDialog("cloud", { serverUrl: "", renew: true });
  }, [setDialog]);
  const openConflicts = useCallback(() => {
    setDialog("conflictReview", true);
  }, [setDialog]);
  const openHomeHistory = useCallback((moment?: SelectedHistoryMoment) => {
    if (stoppedRef.current) return;
    setHistoryModal(moment ?? "timeline");
  }, []);
  const openHomeFile = useCallback((path: string, heading?: HeadingTarget) => {
    if (stoppedRef.current) return;
    setHomeFilesModal(null);
    setHomeFileHeading(heading ?? null);
    setTableFocus(null);
    setAutomationFocus(null);
    setHomeFileModal(path);
  }, []);
  const openTable = useCallback(
    (path: string, tableId: string, historyDatasetId?: string) => {
      if (stoppedRef.current) return false;
      openHomeFile(path);
      const seq = ++fileFocusSeq.current;
      const history = historyDatasetId
        ? {
            datasetId: historyDatasetId,
            onHandled: () => setTableFocus((current) => (current?.seq === seq ? null : current)),
          }
        : undefined;
      setTableFocus({ path, tableId, seq, history });
      return true;
    },
    [openHomeFile],
  );
  const openAutomation = useCallback(
    (place: NoticeAutomationPlace, automationId: string, run: string | null, controls: boolean) => {
      if (stoppedRef.current) return;
      openHomeFile(place.path);
      fileFocusSeq.current += 1;
      setAutomationFocus({
        ...place,
        automationId,
        run,
        controls,
        seq: fileFocusSeq.current,
      });
    },
    [openHomeFile],
  );
  const openHomeFiles = useCallback((initialQuery = "") => {
    if (stoppedRef.current) return;
    setHomeFilesModal({ query: initialQuery });
  }, []);

  const openRebuildEngineStore = useCallback(() => {
    const refusal = syncStatus?.engineStoreRefused;
    if (!refusal || engineStoreRefusalRecovery(refusal) !== "rebuild") return;
    setEngineRebuild({ phase: "confirm", refusal });
  }, [syncStatus?.engineStoreRefused]);

  const engineRebuildToken = useRef(0);
  const engineRebuildWorkspaceIdRef = useRef(workspaceId);
  if (engineRebuildWorkspaceIdRef.current !== workspaceId) {
    engineRebuildWorkspaceIdRef.current = workspaceId;
    engineRebuildToken.current += 1;
    if (engineRebuild !== null) setEngineRebuild(null);
  }
  useEffect(
    () => () => {
      engineRebuildToken.current += 1;
    },
    [],
  );
  const confirmEngineRebuild = useCallback(
    async (refusal: EngineStoreRefusal) => {
      const token = engineRebuildToken.current;
      setEngineRebuild({ phase: "moving", refusal });
      try {
        const result = await bridge().rebuildEngineStore({ workspaceId });
        if (engineRebuildToken.current !== token) return;
        setEngineRebuild({ phase: "complete", result });
        void retrySyncStatus();
        if (result.outcome === "moved") props.onEngineStoreRebuilt?.();
      } catch (error) {
        if (engineRebuildToken.current !== token) return;
        setEngineRebuild(null);
        noticesRef.current?.reportError("dohc could not move this workspace's data store.", error);
      }
    },
    [workspaceId, retrySyncStatus, props.onEngineStoreRebuilt],
  );

  const changePrivacy = useCallback(
    (privacy: PrivacySettings) => {
      const current = props.settings;
      if (!current) return;
      void bridge()
        .setUserSettings({
          base: current.settings,
          settings: { ...current.settings, privacy },
        })
        .then((saved) => props.onUserSettingsChange?.(saved))
        .catch((error: unknown) => {
          noticesRef.current?.reportError("dohc could not save your privacy settings.", error, () =>
            changePrivacy(privacy),
          );
        });
    },
    [props.settings, props.onUserSettingsChange],
  );

  const openWorkLinkMessage = useCallback(
    (message: WorkspaceActivatedMessage) => {
      if (stoppedRef.current) return;
      if (deskRef.current?.openChat) {
        deskRef.current.openChat({
          channelId: message.channelId,
          threadId: message.threadId,
          messageId: message.messageId,
        });
        return;
      }
      props.onSwitchWorkspace(workspace, workLinkTarget(message));
    },
    [props.onSwitchWorkspace, workspace],
  );

  useWorkLinkOpener({
    workspaceId,
    workspaces: props.workspaces,
    enabled: !workspaceStopped,
    onOpenMessage: openWorkLinkMessage,
    onSwitchWorkspace: props.onSwitchWorkspace,
  });

  // A file too large to edit live with others opens where it is now, in the
  // open version. The newest status names its path, so a rename still lands
  // on it and a refusal that has cleared opens nothing.
  const openSharingDeclined = useCallback(
    async (versionId: string, objectId: string, signal: AbortSignal): Promise<string | null> => {
      const declinedNow = () =>
        syncStatusRef.current?.sharingDeclined?.find(
          (entry) => entry.versionId === versionId && entry.objectId === objectId,
        );
      const asked = declinedNow();
      if (!asked) return null;
      const refusal = await versionRefusal(workspaceId, asked);
      const declined = declinedNow();
      if (signal.aborted || !declined) return null;
      if (refusal !== null) return refusal;
      openHomeFile(declined.path);
      return null;
    },
    [workspaceId, openHomeFile],
  );

  const openNoticeTarget = useCallback(
    (target: NoticeTarget, signal: AbortSignal): RowOpen => {
      if (target.to === "file") {
        openHomeFile(target.path);
        return Promise.resolve(null);
      }
      if (target.to === "collection") {
        openHomeFile(collectionFile(target.path));
        return Promise.resolve(null);
      }
      if (target.to === "automation" && target.collectionPath) {
        const collectionPath = target.collectionPath;
        const datasetPath = `${collectionPath}/dataset.json`;
        const open = (path: string) => {
          if (!signal.aborted)
            openAutomation({ path, tableId: null }, target.automation, target.run ?? null, false);
          return null;
        };
        return refreshFilesForHooks().then(
          (listed) =>
            open(
              listed.files.some((entry) => entry.path === datasetPath)
                ? datasetPath
                : collectionFile(collectionPath),
            ),
          () => open(collectionFile(collectionPath)),
        );
      }
      // A run Notice opens the automation's runs; a switched-off one, its switch.
      if (
        target.to === "automation" ||
        (target.to === "automation-controls" && target.sharedFile === undefined)
      ) {
        const controls = target.to === "automation-controls";
        const run = target.to === "automation" ? (target.run ?? null) : null;
        return findNoticeAutomation(workspaceId, target.automation).then((place) => {
          if (signal.aborted) return null;
          if (place === null) return AUTOMATION_NOT_HERE_NOTE;
          openAutomation(place, target.automation, run, controls);
          return null;
        });
      }
      if (target.to === "folder") {
        openHomeFiles(target.path);
        return Promise.resolve(null);
      }
      if (target.to === "automation-controls" && target.sharedFile !== undefined) {
        openHomeFile(target.sharedFile);
        return Promise.resolve(
          "dohc cannot open automation controls from the canvas yet; opened its file instead.",
        );
      }
      if (target.to === "privacy-settings" && noticesRef.current) {
        noticesRef.current.openPrivacy();
        return Promise.resolve(null);
      }
      if (target.to === "chat") {
        if (deskRef.current?.openChat) {
          if (target.channel !== undefined) {
            deskRef.current.openChat({
              channelId: target.channel,
              threadId: target.thread,
              messageId: target.message,
            });
            return Promise.resolve(null);
          }
          // An agent's run notice names its thread but not its Room, so find
          // the conversation that holds the thread before opening it.
          return findNoticeChat(workspaceId, target).then((place) => {
            if (signal.aborted) return null;
            // A comment opens beside its file, at that comment and the reply it names.
            if (place?.open === "file" && place.thread.path !== null) {
              requestFileComment(workspaceId, place.thread.path, {
                kind: "open",
                threadIds: [place.thread.id],
                ...(place.focusMessageId ? { messageId: place.focusMessageId } : {}),
              });
              openHomeFile(place.thread.path);
              return null;
            }
            const nav = place?.open === "chats" ? place.nav : null;
            deskRef.current?.openChat?.({
              channelId: nav && "channel" in nav ? nav.channel.id : null,
              threadId: target.thread,
              messageId:
                (nav && "focusMessageId" in nav ? nav.focusMessageId : undefined) ?? target.message,
            });
            return null;
          });
        }
      }
      if (target.to === "chat-channel") {
        if (deskRef.current?.openChat) {
          deskRef.current.openChat({ channelId: target.channel });
          return Promise.resolve(null);
        }
      }
      if (target.to === "thread-widget" && deskRef.current?.openThreadWidget) {
        return Promise.resolve(deskRef.current.openThreadWidget(target));
      }
      if (target.to === "history") {
        openHomeHistory();
        return Promise.resolve(null);
      }
      if (target.to === "history-change") {
        openHomeHistory({ momentId: target.moment, path: target.path });
        return Promise.resolve(null);
      }
      if (target.to === "share-changes") {
        setDialog("proposalReview", target.proposalId);
        return Promise.resolve(null);
      }
      if (target.to === "conflicts") {
        openConflicts();
        return Promise.resolve(null);
      }
      // Opening a Notice only shows the connection. Its button signs in.
      if (target.to === "sync-settings" || target.to === "server-connection") {
        openSyncSheet("sync");
        return Promise.resolve(null);
      }
      if (target.to === "agents-settings") {
        deskRef.current?.openAgentSettings(target.agent);
        return Promise.resolve(null);
      }
      if (target.to === "automations-settings") {
        deskRef.current?.openCanvasSettings("automations");
        return Promise.resolve(null);
      }
      if (target.to === "sharing-declined") {
        return openSharingDeclined(target.versionId, target.objectId, signal);
      }
      return Promise.resolve("dohc cannot open this from the canvas.");
    },
    [
      workspaceId,
      openHomeFile,
      openHomeFiles,
      openHomeHistory,
      openConflicts,
      openSyncSheet,
      openSharingDeclined,
      openAutomation,
      setDialog,
      refreshFilesForHooks,
    ],
  );

  const onCloudStatusUnavailable = useCallback((retry: () => void) => {
    noticesRef.current?.reportFailure({
      message: "dohc could not check your server connection.",
      retry,
    });
  }, []);
  const {
    chatCollaboration,
    cloudStatus,
    cloudStatusUnreadable,
    refreshCloudStatus,
    readCloudStatusAgainIfBusy,
  } = useCloudPresence(workspaceId, onCloudStatusUnavailable, ready);

  const answersHere = { session, workspaceId, ready: ready && !workspaceStopped };
  const openMerge = useCallback(
    ({ id }: WaitingAnswer) => setDialog("privateCopyReview", id),
    [setDialog],
  );
  const waitingMerges = useWaitingMerges({ ...answersHere, open: openMerge });
  const openActionRequest = useCallback(
    ({ request }: { request: ActionRequest }) => setDialog("actionRequest", request),
    [setDialog],
  );
  const waitingActions = useWaitingActions({
    ...answersHere,
    open: openActionRequest,
  });
  const waitingNotices = useMemo(
    () => [...waitingMerges.notices, ...waitingActions.notices],
    [waitingMerges.notices, waitingActions.notices],
  );

  const { handle: notices, render: renderNotices } = useWorkspaceNotices({
    workspace,
    workspaces: props.workspaces,
    workspaceStopped,
    userSettings: props.settings,
    syncStatus,
    sessionKey: cloudStatus?.connected ? cloudStatus.sessionKey : null,
    ready,
    statusReads: liveStatusReads,
    shareChangeNotices,
    onReviewShareChanges: reviewChanges,
    sentNotices: props.sentNotices,
    refreshWorkspaceRegistry: props.refreshWorkspaceRegistry,
    onSwitchWorkspace: props.onSwitchWorkspace,
    refreshFiles: refreshFilesForHooks,
    onOpenShare: (share) => setDialog("openShare", share),
    onOpenFile: openHomeFile,
    onOpenHistory: () => openHomeHistory(),
    onOpenRecoveryMoment: (momentId, path) => openHomeHistory({ momentId, path }),
    onOpenConflicts: openConflicts,
    onRebuildEngineStore: openRebuildEngineStore,
    onConnectServer: openConnectServer,
    onSignInAgain: openSignInAgain,
    onConfirmSyncAccount: () => openSyncSheet("sync"),
    onOpenSyncSettings: () => openSyncSheet("sync"),
    onSyncPaused: () => {
      refreshSyncStatus();
      void refreshCloudStatus();
    },
    reviewingAccountDeletion: props.accountDeletion.reviewing,
    onChangePrivacy: changePrivacy,
    onOpenTarget: openNoticeTarget,
    onOpenAppAccess: (appRoot, shared) => {
      if (!shared) return deskRef.current?.showAppAccess(appRoot, "main");
      if (!shared.canvas) return deskRef.current?.showPublish(appRoot);
      const folder = canvasFolder(shared.canvas);
      openShareTarget({
        kind: "paths",
        paths: [folder],
        label: deskCanvasTitles?.get(folder),
        canvas: { id: shared.canvas, appsFor: shared.grantId },
      });
    },
    waitingNotices,
    bellContainer: workspaceStopped ? null : bellSlot,
  });
  noticesRef.current = notices;
  const setAgentColor = useMemo(
    () => saveAgentColor(bridge(), workspaceId, notices.reportError),
    [workspaceId, notices.reportError],
  );

  homeServer.current = cloudStatus?.workspaceServerUrl;
  useEffect(() => {
    if (!ready) return;
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      readCloudStatusAgainIfBusy();
      if (event.paths?.length || event.pathSetChanged) {
        notices.refreshActivityNotices();
      }
      // A large pull names no paths.
      if (activityAffectsFiles(event)) notices.refreshPrivateDrafts();
    });
  }, [
    ready,
    workspaceId,
    readCloudStatusAgainIfBusy,
    notices.refreshActivityNotices,
    notices.refreshPrivateDrafts,
  ]);

  // Attach account deletion to this home's live notices & cloud status.
  useEffect(
    () =>
      props.accountDeletion.attach({
        cloudStatus,
        report: (error) =>
          notices.reportFailure({
            message: error.message,
            cause: error.cause,
            retry: () => {
              if (props.accountDeletion.reviewing()) return false;
              if (error.retry?.()) return;
              if (error.serverUrl !== null) openConnectServer(error.serverUrl);
              else openSyncSheet("sync");
            },
          }),
        showSuccess: notices.showSuccess,
        showWarning: notices.showWarning,
        onEnded: () => void refreshCloudStatus(),
      }),
    [
      props.accountDeletion,
      cloudStatus,
      refreshCloudStatus,
      notices.reportFailure,
      notices.showSuccess,
      notices.showWarning,
      openConnectServer,
      openSyncSheet,
    ],
  );

  // Poll share mounts and incoming share proposals on the relay cadence.
  const mountCount = notices.shareMounts.shareMounts.length;
  useEffect(() => {
    if (!ready || workspaceStopped) return;
    const pull = () => {
      if (mountCount > 0) void notices.shareMounts.refreshShareMounts();
      void reloadProposals?.();
    };
    pull();
    const timer = setInterval(pull, SHARE_RELAY_POLL_MS);
    return () => clearInterval(timer);
  }, [
    ready,
    workspaceStopped,
    mountCount,
    notices.shareMounts.refreshShareMounts,
    reloadProposals,
  ]);

  // Undo run, opened from a Room's Run details, from History, or from the
  // Notice an undo left, to put that undo back. It lives here so the Notice's
  // Undo still works after the Room closes. None of them opens it while
  // History can't record, since History may be missing changes the undo
  // would need.
  const historyCanUndo = !isHistoryPaused(syncStatus) && !syncStatus?.engineStoreRefused;
  const historyCanUndoRef = useRef(historyCanUndo);
  historyCanUndoRef.current = historyCanUndo;
  const [agentRunUndo, setAgentRunUndo] = useState<{
    agentRunId: string;
    agentName: string | null;
    kind?: AgentRunUndoKind;
  } | null>(null);
  const undoAgentRun = useCallback(
    (target: { agentRunId: string; agentName: string | null; kind?: AgentRunUndoKind }) => {
      if (!stoppedRef.current && historyCanUndoRef.current) setAgentRunUndo(target);
    },
    [stoppedRef],
  );
  const undoRestoreBatch = useCallback(
    (correlationId: string) =>
      undoAgentRun({ agentRunId: correlationId, agentName: null, kind: "restore-batch" }),
    [undoAgentRun],
  );
  useEffect(() => {
    if (workspaceStopped) setAgentRunUndo(null);
  }, [workspaceStopped]);
  const undoAgentRunFromHistory = useCallback(
    (agentRunId: string, agentName: string | null) => undoAgentRun({ agentRunId, agentName }),
    [undoAgentRun],
  );

  // Lineage gate + version rounds (CLI / MCP version switches).
  const [versionChanges, setVersionChanges] = useState(0);
  const beginLineageOperation = useCallback(async () => {
    setVersionChanges((n) => n + 1);
    const ended = () => setVersionChanges((n) => n - 1);
    const release = await beginCollectionLineageOperation(workspaceId, async () => {
      // An open document's typing reaches main as Y.Doc updates, apart from
      // the drafts; both must land before the version changes under them.
      if (!(await settleYDocDeliveries()))
        throw new Error("Open edits could not be saved before changing versions.");
      const refusal = await saveDraftsBeforeVersionChange(workspaceId);
      if (refusal !== null) throw new Error(refusal);
    }).catch((error: unknown) => {
      ended();
      throw error;
    });
    let resume: () => void;
    try {
      resume = await closeHiddenEngineDocs(workspaceId);
      await leaveSeenNotes(workspaceId);
    } catch (error) {
      release();
      ended();
      throw error;
    }
    let open = true;
    return () => {
      resume();
      release();
      if (open) ended();
      open = false;
    };
  }, [workspaceId]);

  const stateChanged = useRef<(activeVersionId?: string) => void>(() => {});
  const { version, changedTo } = useActiveVersion({
    workspaceId,
    ready: statusReady,
    versionEpoch,
    home: props.home ?? null,
    onMoved: (id) => stateChanged.current(id),
  });
  const onWorkspaceStateChanged = useCallback(
    (activeVersionId?: string) => {
      if (activeVersionId !== undefined) changedTo(activeVersionId);
      records.advanceCollectionWriteLineage(workspaceId);
      advanceReopenKey(workspaceId);
      setFileRevision((n) => n + 1);
      void deskRef.current?.refreshFiles();
      props.onWorkspaceStateChanged?.();
      refreshSyncStatus();
    },
    [
      workspaceId,
      changedTo,
      setFileRevision,
      deskRef,
      props.onWorkspaceStateChanged,
      refreshSyncStatus,
    ],
  );

  stateChanged.current = onWorkspaceStateChanged;
  const changing = useVersionRounds(workspaceId, beginLineageOperation, onWorkspaceStateChanged);
  const { switching, backToMain } = useBackToMain({
    workspaceId,
    beginLineageOperation,
    onWorkspaceStateChanged,
    reportError: notices.reportError,
  });
  const openVersion = useMemo(
    () =>
      version && !isMain(version.id)
        ? { ...version, switching: switching || changing, backToMain }
        : null,
    [version, switching, changing, backToMain],
  );

  const shareAfterSetup = useShareAfterSetup({
    workspaceId,
    session,
    stopped: stoppedRef,
    status: cloudStatus,
    share: dialog.share,
    setupOpen: Boolean(dialog.cloud || syncTabOpen),
    shareView: false,
    setDialog,
    refreshFiles: refreshFilesForHooks,
    reportShellError: notices.reportError,
    showWarningNotice: notices.showWarning,
  });

  const openSharePath = useCallback(
    (path: string) => {
      shareAfterSetup.open({ kind: "paths", paths: [path] });
    },
    [shareAfterSetup.open],
  );

  const openShareTarget = shareAfterSetup.open;

  const startShareSetup = useCallback(
    (target: RelayShareTarget) => {
      shareAfterSetup.startSetup(target);
      closeDialog("share");
      if (cloudStatus?.connected) {
        openSyncSheet("sync");
      } else {
        openConnectServer();
      }
    },
    [
      shareAfterSetup.startSetup,
      closeDialog,
      cloudStatus?.connected,
      openSyncSheet,
      openConnectServer,
    ],
  );

  const manageWorkspaces = useCallback(() => {
    void bridge()
      .openWorkspaceManager()
      .catch((cause: unknown) =>
        notices.reportError("dohc could not open the workspace manager.", cause, manageWorkspaces),
      );
  }, [notices.reportError]);

  const noticeSession = useRef(session);
  noticeSession.current = session;
  function reportStopError(
    message: string,
    cause: unknown,
    retry: (() => void) | null,
    identity: string,
  ) {
    const dismiss = () => {
      void stopAndRestore.dismiss(identity).catch((error: unknown) => {
        if (!stoppedRef.current && session === noticeSession.current)
          notices.reportError(
            "dohc could not dismiss Stop and restore progress.",
            error,
            dismiss,
            undefined,
            identity,
          );
      });
    };
    notices.reportError(message, cause, retry, undefined, identity, false, dismiss);
  }
  const stopAndRestore = useStopAndRestore(workspaceId, {
    ready: ready && !workspaceStopped,
    onError: reportStopError,
  });

  // Application menu commands, heard through one subscription.
  const onMenuCommand = useEffectEvent((command: MenuCommand) => {
    if (command === "check-updates") {
      void notices.desktopUpdate.run("check");
      return;
    }
    if (command === "install-update") {
      void notices.desktopUpdate.run("install");
      return;
    }
    if (command === "toggle-theme") {
      toggleTheme();
      return;
    }
    if (command === "open-workspace") {
      const openNext = () => {
        void openExistingFolder((cause, folder) =>
          notices.reportOpenFolderFailure(cause, folder, openNext),
        ).then((next) => {
          if (!next) return;
          props.onSwitchWorkspace(next);
        });
      };
      openNext();
      return;
    }
    if (command === "close-tab") {
      // ⌘W closes an open menu, then the topmost panel, such as a
      // confirmation over a dialog, then an expanded widget, and only then
      // the window.
      if (closeTopMenu() || closeTopOverlay()) return;
      if (stopAndRestore.session) {
        stopAndRestore.close();
        return;
      }
      if (dialog.proposalReview) {
        closeDialog("proposalReview");
        return;
      }
      if (dialog.conflictReview) {
        closeDialog("conflictReview");
        return;
      }
      if (dialog.settings) {
        shareAfterSetup.cancel();
        closeDialog("settings");
        return;
      }
      if (historyModal) {
        setHistoryModal(null);
        return;
      }
      if (homeFileModal) {
        setHomeFileModal(null);
        return;
      }
      if (homeFilesModal) {
        setHomeFilesModal(null);
        return;
      }
      if (deskRef.current?.closeTop()) return;
      if (bridge().platform === "darwin") {
        void bridge()
          .closeThisWindow()
          .catch((error: unknown) =>
            notices.reportError("dohc could not close this window.", error),
          );
      }
      return;
    }
    if (workspaceStopped) return;
    if (command === "settings") {
      deskRef.current?.openCanvasSettings();
      return;
    }
    if (command === "import-files") {
      deskRef.current?.importFiles();
      return;
    }
    const number = (CANVAS_NUMBER_COMMANDS as readonly string[]).indexOf(command) + 1;
    if (number) {
      deskRef.current?.openCanvasNumber(number);
      return;
    }
    if (isEditorMenuCommand(command) && !sendToFocusedEditor(command))
      deskRef.current?.openSearch();
  });
  useEffect(() => bridge().onMenuCommand((command) => onMenuCommand(command)), []);

  const report: Report = useCallback(
    (message, cause, retry, identity) => notices.reportFailure({ message, cause, retry, identity }),
    [notices.reportFailure],
  );

  const reportCloudError = useCallback(
    (error: ConnectionErrorReport, identity?: string) => {
      notices.reportFailure({
        identity,
        message: error.message,
        cause: error.cause,
        retry: () => {
          if (props.accountDeletion.reviewing()) return false;
          if (!error.retry?.()) openSyncSheet("sync");
        },
      });
    },
    [notices.reportFailure, props.accountDeletion, openSyncSheet],
  );
  const enableAttempts = useRequestSequence([workspaceId]);
  const cloudSettings = useMemo(
    () => ({
      homeName: workspaceName(workspace),
      status: cloudStatus,
      unreadable: cloudStatusUnreadable,
      onChanged: () => {
        void refreshCloudStatus();
        refreshSyncStatus();
      },
      onConnect: (serverUrl?: string) =>
        setDialog("cloud", {
          serverUrl: serverUrl ?? "",
          renew: serverUrl !== undefined,
          ownServer: serverUrl === undefined,
        }),
      signedInToSync,
      onSignedInToSyncTaken: () => setSignedInToSync(null),
      syncStatus,
      onSignInAgain: openSignInAgain,
      onError: reportCloudError,
      beginEnableSync: () => {
        const attempt = enableAttempts.next();
        const identity = `cloud-enable-sync:${workspaceId}`;
        notices.clearIdentity(identity);
        return (error: ConnectionErrorReport) => {
          if (enableAttempts.isCurrent(attempt)) reportCloudError(error, identity);
        };
      },
      onAccountError: reportInstallationFailure,
      hasReceivedShares: mountCount > 0,
      onDeleteAccount: props.accountDeletion.start,
    }),
    [
      workspace,
      cloudStatus,
      cloudStatusUnreadable,
      refreshCloudStatus,
      refreshSyncStatus,
      setDialog,
      signedInToSync,
      syncStatus,
      openSignInAgain,
      reportCloudError,
      enableAttempts,
      workspaceId,
      notices.clearIdentity,
      mountCount,
      props.accountDeletion,
    ],
  );

  const accessContext = useMemo<AccessContext>(
    () => ({
      facts: {
        cloud:
          cloudStatusUnreadable && !shareAfterSetup.checkingCanvas
            ? "unreadable"
            : !cloudStatus?.settled || shareAfterSetup.checkingCanvas
              ? "checking"
              : {
                  connected: cloudStatus.connected,
                  workspaceSynced: cloudStatus.workspaceSynced === true,
                  workspaceSyncConnected: cloudStatus.workspaceSyncConnected === true,
                },
        shareView: false,
      },
      server: cloudStatus?.workspaceServerUrl ?? cloudStatus?.serverUrl ?? null,
      openSyncSettings: () => openSyncSheet("sync"),
      connect: () => openConnectServer(),
      signIn: openAccountSignIn,
      share: openSharePath,
      openSharing: (target) => {
        setSharingFocus(target);
        openSyncSheet("sharing");
      },
      sharing: dialog.share !== undefined,
      reconnects,
    }),
    [
      cloudStatus,
      cloudStatusUnreadable,
      shareAfterSetup.checkingCanvas,
      openSyncSheet,
      openConnectServer,
      openSharePath,
      setSharingFocus,
      reconnects,
      dialog.share,
    ],
  );

  const aboutNotices = useMemo<AboutNotices>(
    () => ({
      report: notices.reportFailure,
      clear: notices.clearIdentity,
    }),
    [notices.reportFailure, notices.clearIdentity],
  );

  const openToEditFor = useCallback(
    (path: string): (() => void) | undefined => {
      const copy = editCopyAt(
        path,
        notices.shareMounts.shareMounts,
        cloudStatus?.connected === true,
      );
      if (!copy) return undefined;
      return () => void notices.openShareToEdit(copy);
    },
    [notices.shareMounts.shareMounts, notices.openShareToEdit, cloudStatus?.connected],
  );

  const table = useSyncExternalStore(tables.subscribeToTableChanges, () =>
    tables.tableDelivery(workspaceId),
  );
  const fields = useSyncExternalStore(records.subscribeToCollectionFieldWrites, () =>
    records.collectionFieldDelivery(workspaceId),
  );
  // A home with no server can still have moved some of its Collections to one.
  const readLists = ready && listSession.ready && !sourcesChanging;
  const savedList = useWorkspaceQuery(session, {
    key: JSON.stringify(["list-delivery", listSession, readLists]),
    manual: !readLists,
    load: async () => {
      const request = { workspaceId, allowCached: true, includeListDelivery: true } as const;
      const { files } = await bridge().listWorkspaceFiles(request);
      const file = files.find((entry) => entry.listChangesWaiting);
      return file ? { path: file.path, ...file.listChangesWaiting! } : null;
    },
  });
  const lastTable = useRef(table);
  useEffect(() => {
    if (lastTable.current && !table && (savedList.value || savedList.pending))
      void savedList.retry();
    lastTable.current = table;
  }, [table, savedList.value, savedList.retry, savedList.pending]);
  const checking = ready && workspace.sync && savedList.value === undefined;
  const listCheck = savedList.error ? savedList.retry : checking ? "checking" : undefined;
  // What a table's queue in this window says of its changes is newer than their file.
  const saved = savedList.value,
    savedChanges =
      saved && !tables.holdsTable(workspaceId, saved.datasetId, saved.tableId) ? saved : null;
  const savedAttention = savedChanges?.attention === true;
  const listDelivery =
    fields === "attention" || table === "attention" || savedAttention
      ? "attention"
      : (table ?? fields ?? (savedChanges ? "waiting" : null));
  const openSavedChanges =
    savedChanges && (savedAttention ? table !== "attention" : !table) ? savedChanges : null;
  const showSyncPill =
    !!workspace.sync ||
    !!syncStatus?.syncPause ||
    cloudStatus?.workspaceSynced === true ||
    notices.failedSaves > 0 ||
    listDelivery !== null ||
    syncStatus?.collectionsWaitingForSync !== undefined ||
    !!syncStatus?.heldFiles?.length ||
    !!syncStatus?.ownerPendingShare?.length ||
    !!syncStatus?.notSentWhileOpen?.length ||
    (syncStatus !== null &&
      (syncStatus.state !== "synced" ||
        syncStatus.lastSyncedAtMs != null ||
        syncStatus.syncNotRunning === true ||
        syncStatus.workspaceFolderMissing === true ||
        syncStatus.ownerLiveDelivery !== undefined ||
        syncStatus.updateRequired !== undefined));

  const statusBar = useMemo(
    () => (
      <div className="flex items-center gap-1">
        {showSyncPill ? (
          <WorkspaceSyncStatus
            syncStatus={syncStatus}
            onCheckStatus={stale ? refreshSyncStatus : undefined}
            listCheck={listCheck}
            listDelivery={listDelivery}
            onOpenPage={openHomeFile}
            onReviewList={() => {
              const failed = records
                .collectionWriteFailures()
                .find((entry) => entry.workspaceId === workspaceId);
              if (failed) return openHomeFile(collectionFile(failed.collectionPath));
              if (openSavedChanges) {
                const { path, tableId } = openSavedChanges;
                openTable(path, tableId);
                return;
              }
              tables.showTableChanges(workspaceId);
              notices.openNotices();
            }}
            onRetrySync={notices.syncFailureNotice.retry}
            failedSaves={notices.failedSaves}
            onOpenConflicts={openConflicts}
            onOpenSyncSettings={() => openSyncSheet("sync")}
            onConnectServer={() => openConnectServer()}
            onSignInAgain={openSignInAgain}
            onOpenNotices={notices.openNotices}
          />
        ) : null}
        <TitlebarUpdateButton update={notices.desktopUpdate} />
        <span ref={setBellSlot} className="inline-flex items-center" />
      </div>
    ),
    [
      showSyncPill,
      listCheck,
      stale,
      refreshSyncStatus,
      listDelivery,
      openSavedChanges?.path,
      openSavedChanges?.tableId,
      workspaceId,
      openHomeFile,
      openTable,
      notices.syncFailureNotice.retry,
      syncStatus,
      notices.failedSaves,
      notices.openNotices,
      notices.desktopUpdate,
      openConflicts,
      openSyncSheet,
      openConnectServer,
      openSignInAgain,
      setBellSlot,
    ],
  );

  const activeNoticeControllers = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      for (const controller of activeNoticeControllers.current) controller.abort();
      activeNoticeControllers.current.clear();
    },
    [workspaceId],
  );

  const runtime = useMemo<CanvasRuntimeHandle>(
    () => ({
      notices,
      accessContext,
      syncStatus,
      mountContentEpoch: notices.shareMounts.mountContentEpoch,
      versionEpoch,
      versionChanging: versionChanges > 0,
      openVersion,
      workspaceStopped,
      statusBar,
      update: notices.desktopUpdate,
      openSyncSettings: () => {
        setSyncSheetTab("sync");
        setDialog("settings", {
          fromCanvasSettings: true,
        });
      },
      openHomeHistory,
      openHomeFiles,
      openHomeFile,
      openSharePath,
      openShareTarget,
      openRebuildEngineStore,
      openNoticeTarget: (target) => {
        const controller = new AbortController();
        activeNoticeControllers.current.add(controller);
        void Promise.resolve(openNoticeTarget(target, controller.signal))
          .then(
            (refusal) => {
              if (refusal && !controller.signal.aborted) {
                notices.showWarning(refusal);
              }
            },
            (error: unknown) => {
              if (!controller.signal.aborted) {
                notices.reportError("dohc could not open this notice.", error);
              }
            },
          )
          .finally(() => {
            activeNoticeControllers.current.delete(controller);
          });
      },
      openToEditFor,
      undoAgentRun: historyCanUndo ? undoAgentRun : undefined,
      registerDesk,
      manageWorkspaces,
    }),
    [
      notices,
      accessContext,
      syncStatus,
      versionEpoch,
      versionChanges,
      openVersion,
      workspaceStopped,
      statusBar,
      setSyncSheetTab,
      setDialog,
      openHomeHistory,
      openHomeFiles,
      openHomeFile,
      openSharePath,
      openShareTarget,
      openRebuildEngineStore,
      openNoticeTarget,
      openToEditFor,
      historyCanUndo,
      undoAgentRun,
      registerDesk,
      manageWorkspaces,
    ],
  );

  const embedded = dialog.settings?.fromCanvasSettings && !workspaceStopped && ready;
  function closeCloudSignIn() {
    // Your own server's form sits over Settings, where setup goes on.
    const inSettings = dialog.cloud?.ownServer;
    closeDialog("cloud");
    if (!inSettings) shareAfterSetup.cancel();
    void refreshCloudStatus();
  }
  function closeSync() {
    closeDialog("settings");
    shareAfterSetup.cancel();
    void refreshCloudStatus();
  }
  const syncSheet = dialog.settings ? (
    <LazyCanvasSyncSheet
      workspaceId={workspaceId}
      tab={syncSheetTab}
      onTabChange={setSyncSheetTab}
      sharingFocus={sharingFocus}
      onSharingFocused={() => setSharingFocus(null)}
      cloud={cloudSettings}
      agents={props.settings?.settings.agents}
      accessContext={accessContext}
      aboutNotices={aboutNotices}
      conflictCount={syncStatus?.state === "conflict" ? (syncStatus.conflictCount ?? 0) : null}
      onReviewConflicts={openConflicts}
      proposals={proposals}
      notSentWhileOpen={syncStatus?.notSentWhileOpen ?? []}
      onReviewChanges={reviewChanges}
      mounts={notices.shareMounts.shareMounts}
      onMountsChanged={() => void notices.shareMounts.reloadShareMounts()}
      onUnmount={(path) => notices.shareMounts.unmountShare(path)}
      shareRemovals={notices.shareRemovalNotices}
      sharesRevision={notices.sharesRevision}
      reportError={(fallback, error, retry, identity) =>
        notices.reportError(fallback, error, retry, undefined, identity)
      }
      onShare={openShareTarget}
      onOpenShare={({ shareId, shareCode, share }: OpenedShare) => {
        setDialog("openShare", {
          resolvedShare: { shareId, shareCode, share },
          level: shareLevel(share),
          path: null,
        });
      }}
      onClose={embedded ? undefined : closeSync}
    />
  ) : null;

  useEffect(() => {
    let bareModalObserver: MutationObserver | null = null;
    const disconnectBareObserver = () => {
      bareModalObserver?.disconnect();
      bareModalObserver = null;
    };
    const watchBareModals = () => {
      const bare = document.querySelector<HTMLElement>(
        `${MODAL_SELECTOR}:not([data-dohc-modal="true"] *)`,
      );
      document.documentElement.toggleAttribute("data-modal-open", !!bare || hasBlockingModal());
      if (!bare) {
        disconnectBareObserver();
        return;
      }
      if (!bareModalObserver) {
        // Observe document.body only while a bare non-Overlay modal is mounted
        // so removing an ancestor (e.g. closing a card with IconPicker open)
        // still clears data-modal-open immediately.
        bareModalObserver = new MutationObserver(watchBareModals);
        bareModalObserver.observe(document.body, {
          childList: true,
          subtree: true,
        });
      }
    };
    watchBareModals();
    const stopOpen = onOverlayOpen(watchBareModals);
    const stopClose = onOverlayClose(watchBareModals);
    return () => {
      stopOpen();
      stopClose();
      disconnectBareObserver();
      document.documentElement.toggleAttribute("data-modal-open", hasBlockingModal());
    };
  }, [workspaceStopped]);

  const allFiles = deskFiles ?? props.initialFiles ?? NO_FILES;
  const allFolders = deskFolders ?? props.initialFolders ?? NO_FOLDERS;
  // Keyed on the notes themselves: a status read that changes anything else
  // must not repaint every open page.
  const fileViewFacts = JSON.stringify({
    retryable: notices.retryablePages,
    busy: [...notices.busyPages],
    paused: liveEditingPausedEntries(
      syncStatus?.ownerLivePausedPaths,
      syncStatus?.ownerLiveQuarantines,
    ),
    pendingShare: syncStatus?.pendingShareWhileOpen ?? [],
    held: (notices.heldFiles ?? [])
      .filter((file) => file.workspaceId === workspaceId)
      .map((file) => file.path),
    // Main's answer to whether anything records here: a home whose History
    // can't record or has paused marks no changes.
    history:
      syncStatus != null &&
      !(
        syncStatus.historyShareView ||
        syncStatus.historyRecordingUnavailable ||
        syncStatus.engineStoreRefused
      ) &&
      !isHistoryPaused(syncStatus),
  });
  const { retryHeldCapture, retryRefusedPage } = notices;
  const fileViewHost = useMemo(() => {
    const facts = JSON.parse(fileViewFacts) as {
      retryable: string[];
      busy: string[];
      paused: ReturnType<typeof liveEditingPausedEntries>;
      pendingShare: string[];
      held: string[];
      history: boolean;
    };
    return {
      workspaceId,
      liveEditingPaused: new Map(facts.paused),
      retryablePages: new Set(facts.retryable),
      retryRefused: retryRefusedPage,
      busyPages: new Set(facts.busy),
      pendingShare: new Set(facts.pendingShare),
      captureHeld: new Set(facts.held),
      retryHeldCapture: (path: string) => void retryHeldCapture(path),
      historyEnabled: facts.history,
      openMomentDiff: (momentId: string, path: string) => openHomeHistory({ momentId, path }),
      openTable,
      markNotices: aboutNotices,
    };
  }, [
    workspaceId,
    fileViewFacts,
    retryRefusedPage,
    retryHeldCapture,
    openTable,
    openHomeHistory,
    aboutNotices,
  ]);

  // The file whose History a conflict's question opened. That History is drawn
  // above the question, so it offers nothing that would open below it.
  const askedPath =
    historyModal && historyModal !== "timeline" && historyModal.momentId === undefined
      ? historyModal.path
      : null;
  const historyDialog =
    !workspaceStopped && historyModal ? (
      <LazyCanvasHomeHistoryModal
        workspaceId={workspaceId}
        filePath={askedPath}
        initialMoment={historyModal === "timeline" || !historyModal.momentId ? null : historyModal}
        {...(askedPath === null
          ? {
              onShowCanvas:
                filePlacement === "add"
                  ? () => {
                      setHistoryModal(null);
                      deskRef.current?.openCanvasHistory();
                    }
                  : undefined,
              onOpenFile: openHomeFile,
              onOpenCollectionHistory: (path: string, tableId: string, datasetId: string) => {
                if (openTable(path, tableId, datasetId)) setHistoryModal(null);
              },
              onStopAndRestore: stopAndRestore.open,
              onUndoAgentRun: historyCanUndo ? undoAgentRunFromHistory : undefined,
              onUndoRestoreBatch: historyCanUndo ? undoRestoreBatch : undefined,
            }
          : {})}
        paused={isHistoryPaused(syncStatus)}
        beginLineageOperation={beginLineageOperation}
        onRestored={(momentId) => {
          notices.onHistoryRestored(momentId);
          onWorkspaceStateChanged();
        }}
        onError={(fallback, error, retry, identity, path) => {
          if (path && notices.onRestoreRefused(path, error)) return;
          notices.reportError(fallback, error, retry ?? null, undefined, identity);
        }}
        onSettled={notices.clearIdentity}
        onClose={() => setHistoryModal(null)}
      />
    ) : null;

  return renderNotices(
    <FileViewHostProvider value={fileViewHost}>
      <div inert={workspaceStopped || undefined} className="relative isolate z-0 h-full w-full">
        <AgentSettingsProvider settings={props.settings?.settings ?? null}>
          <AgentColorContext.Provider value={setAgentColor}>
            <OfficeHost
              key={workspaceId}
              workspaceId={workspaceId}
              showCopy={
                filePlacement && !workspaceStopped
                  ? (path) => deskRef.current?.placeFileOnCanvas(path)
                  : undefined
              }
            >
              {props.children(
                embedded
                  ? {
                      ...runtime,
                      syncSettings: {
                        content: syncSheet,
                        close: closeSync,
                        covered: Object.keys(dialog).some((kind) => kind !== "settings"),
                      },
                    }
                  : runtime,
              )}
            </OfficeHost>
          </AgentColorContext.Provider>
        </AgentSettingsProvider>
      </div>

      {storeUpdateRefusal ? (
        <EngineStoreRefusedCover
          workspace={workspace}
          refusal={storeUpdateRefusal}
          detail={syncStatus?.engineStoreRefusedDetail}
          update={notices.desktopUpdate}
          onManageWorkspaces={manageWorkspaces}
        />
      ) : folderMissing || folderUnreadable ? (
        <WorkspaceFolderMissingCover
          workspace={workspace}
          unreadable={!folderMissing}
          onCheckAgain={refreshSyncStatus}
          onManageWorkspaces={manageWorkspaces}
        />
      ) : null}

      {!workspaceStopped && homeFilesModal ? (
        <LazyCanvasHomeFilesModal
          key={`${workspaceId}:${homeFilesModal.query}`}
          workspaceId={workspaceId}
          files={allFiles}
          revision={fileRevision}
          initialQuery={homeFilesModal.query}
          onOpenFile={openHomeFile}
          onRefreshFiles={() => void deskRef.current?.refreshFiles()}
          onClose={() => setHomeFilesModal(null)}
        />
      ) : null}

      {!workspaceStopped && homeFileModal ? (
        <LazyCanvasFileModal
          key={`${workspaceId}:${homeFileModal}`}
          workspaceId={workspaceId}
          path={homeFileModal}
          files={allFiles}
          folders={allFolders}
          {...(deskCanvasTitles ? { canvasTitles: deskCanvasTitles } : {})}
          revision={fileRevision}
          versionEpoch={versionEpoch}
          mountContentEpoch={notices.shareMounts.mountContentEpoch}
          presence={chatCollaboration}
          report={report}
          notice={(message, undo, options) =>
            notices.showSuccess(
              message,
              undo,
              undefined,
              undefined,
              undefined,
              options?.identity,
              options?.onDismiss,
            )
          }
          onOpenPath={openHomeFile}
          {...(homeFileHeading ? { headingTarget: homeFileHeading } : {})}
          onRefreshFiles={() => deskRef.current?.refreshFiles()}
          onSharePath={openSharePath}
          onOpenToEdit={openToEditFor(homeFileModal)}
          automationFocus={automationFocus?.path === homeFileModal ? automationFocus : null}
          tableFocus={tableFocus?.path === homeFileModal ? tableFocus : null}
          onAutomationFocused={() => setAutomationFocus(null)}
          onOpenSettings={() => {
            setHomeFileModal(null);
            deskRef.current?.openCanvasSettings("automations");
          }}
          placement={
            filePlacement
              ? {
                  label:
                    filePlacement === "start" ? "Start canvas with this file" : "Add to canvas",
                  run: () => {
                    const desk = deskRef.current;
                    if (!desk || desk.filePlacement !== filePlacement) return;
                    setHomeFileModal(null);
                    desk.placeFileOnCanvas(homeFileModal);
                  },
                }
              : undefined
          }
          onClose={() => setHomeFileModal(null)}
        />
      ) : null}

      {askedPath === null ? historyDialog : null}

      {!workspaceStopped && agentRunUndo ? (
        <LazyAgentRunUndoDialog
          key={`${agentRunUndo.kind ?? "agent-run"}:${agentRunUndo.agentRunId}`}
          workspaceId={workspaceId}
          agentRunId={agentRunUndo.agentRunId}
          {...(agentRunUndo.kind ? { kind: agentRunUndo.kind } : {})}
          agentName={agentRunUndo.agentName}
          canvasTitles={deskCanvasTitles}
          onBeforeRestore={beginLineageOperation}
          onRestored={onWorkspaceStateChanged}
          onSuccessNotice={notices.showSuccess}
          // While History is paused it offers no undo, so neither do this
          // dialog's Undo and Try again.
          {...(historyCanUndo
            ? { onUndoRestore: undoRestoreBatch, onReopen: () => undoAgentRun(agentRunUndo) }
            : {})}
          onError={(fallback, error, retry, identity) =>
            notices.reportError(fallback, error, retry, undefined, identity)
          }
          onClose={() => setAgentRunUndo(null)}
        />
      ) : null}

      {!embedded && syncSheet}

      {dialog.cloud ? (
        <Overlay onClose={closeCloudSignIn} panelProps={dialogPanel("Sync and sharing")}>
          <DialogBoundary onClose={closeCloudSignIn}>
            <LazyCloudLogin
              // A Notice can ask for another sign-in while this one is open.
              key={JSON.stringify(dialog.cloud)}
              initialServerUrl={dialog.cloud.serverUrl}
              renew={dialog.cloud.renew}
              ownServer={dialog.cloud.ownServer}
              note={
                dialog.cloud.ownServer
                  ? `Signing in uploads all of “${workspaceName(workspace)}” to your server and keeps it in sync. You choose what to share separately.`
                  : undefined
              }
              onClose={closeCloudSignIn}
              onConnected={(attempt) => {
                // Settings syncs this home next, and Share returns after that.
                const syncsNext = dialog.cloud?.ownServer && attempt !== undefined;
                if (syncsNext) setSignedInToSync(attempt);
                closeDialog("cloud");
                void refreshCloudStatus();
                refreshSyncStatus();
                if (!syncsNext) shareAfterSetup.signedIn();
              }}
            />
          </DialogBoundary>
        </Overlay>
      ) : null}

      {dialog.share ? (
        <Overlay onClose={() => closeDialog("share")} panelProps={dialogPanel("Share")}>
          <DialogBoundary onClose={() => closeDialog("share")}>
            <LazyRelayShareDialog
              workspaceId={workspaceId}
              target={dialog.share}
              onClose={() => closeDialog("share")}
              onStartSetup={() => startShareSetup(dialog.share!)}
              onConnected={() => void refreshCloudStatus()}
              shareRemovals={notices.shareRemovalNotices}
              disconnectedAgents={notices.disconnectedAgents}
              accessContext={accessContext}
              server={cloudStatus?.workspaceServerUrl ?? cloudStatus?.serverUrl ?? null}
              notSentWhileOpen={syncStatus?.notSentWhileOpen ?? []}
            />
          </DialogBoundary>
        </Overlay>
      ) : null}

      {dialog.conflictReview ? (
        <LazyConflictReviewDialog
          workspaceId={workspaceId}
          covered={askedPath !== null}
          onError={(message, cause) => notices.reportError(message, cause)}
          beginLineageOperation={beginLineageOperation}
          onWorkspaceStateChanged={onWorkspaceStateChanged}
          onOpenHistory={(path) => setHistoryModal({ path })}
          onClose={() => closeDialog("conflictReview")}
        />
      ) : null}

      {askedPath === null ? null : historyDialog}

      {dialog.proposalReview ? (
        <LazyProposalReviewDialog
          workspaceId={workspaceId}
          proposalId={dialog.proposalReview}
          onSettled={() => {
            void reloadProposals?.();
            onWorkspaceStateChanged();
          }}
          onClose={() => closeDialog("proposalReview")}
        />
      ) : null}

      {dialog.privateCopyReview ? (
        <LazyPrivateCopyReviewDialog
          key={dialog.privateCopyReview}
          workspaceId={workspaceId}
          reviewId={dialog.privateCopyReview}
          waiting={waitingMerges.isWaiting(dialog.privateCopyReview)}
          onMerged={(message) =>
            notices.showSuccess(message, undefined, undefined, {
              label: "Open History",
              run: () => openHomeHistory(),
            })
          }
          onFailed={(message) => notices.reportFailure({ message })}
          onClose={() => closeDialog("privateCopyReview")}
        />
      ) : null}

      {dialog.actionRequest ? (
        <LazyActionRequestDialog
          key={dialog.actionRequest.requestId}
          workspaceId={workspaceId}
          request={dialog.actionRequest}
          waiting={waitingActions.isWaiting(dialog.actionRequest.requestId)}
          onRan={(message) => notices.showSuccess(message)}
          onFailed={(message) => notices.reportFailure({ message })}
          onClose={() => closeDialog("actionRequest")}
        />
      ) : null}

      {dialog.openShare ? (
        <Overlay onClose={() => closeDialog("openShare")} panelProps={dialogPanel("Open a share")}>
          <div className="dohc-elevated w-[min(480px,calc(100vw-32px))] rounded-xl border border-line bg-panel p-5">
            <DialogBoundary>
              <LazyOpenSharedView
                resolvedShare={
                  dialog.openShare === "blank" ? undefined : dialog.openShare.resolvedShare
                }
                level={dialog.openShare === "blank" ? undefined : dialog.openShare.level}
                onBack={() => closeDialog("openShare")}
                onOpened={() => closeDialog("openShare")}
                onWorkspaceReady={(opened) => {
                  const openShare = dialog.openShare;
                  closeDialog("openShare");
                  const target =
                    openShare && openShare !== "blank"
                      ? (openShare.controls ??
                        (openShare.path
                          ? ({ to: "file", path: openShare.path } as const)
                          : undefined))
                      : undefined;
                  props.onSwitchWorkspace(opened, target);
                }}
                mountInto={{
                  workspaceId,
                  onMounted: (mounted) => {
                    closeDialog("openShare");
                    void notices.shareMounts.reloadShareMounts();
                    void deskRef.current?.refreshFiles();
                    const added = addedShareNotice(mounted, () => {
                      void notices.openShareToEdit({ shareId: mounted.shareId, path: null });
                    });
                    notices.showSuccess(added.message, undefined, undefined, added.action);
                  },
                }}
              />
            </DialogBoundary>
          </div>
        </Overlay>
      ) : null}

      {stopAndRestore.session ? (
        <LazyStopAndRestoreDialog
          key={stopAndRestore.session.key}
          workspaceId={workspaceId}
          target={stopAndRestore.session.target}
          start={stopAndRestore.session.start}
          receipts={stopAndRestore.receipts}
          onRetry={stopAndRestore.retry}
          onClose={stopAndRestore.close}
          onBeforeRestore={beginLineageOperation}
          onRestored={() => {
            notices.onHistoryRestored();
            onWorkspaceStateChanged();
          }}
          onOpenFile={(path) => {
            stopAndRestore.close();
            openHomeFile(path);
          }}
          onError={reportStopError}
          onSettled={notices.clearIdentity}
        />
      ) : null}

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
              {engineRebuild.phase === "complete" && engineRebuild.result.outcome === "moved" ? (
                <>
                  <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                    Data store moved
                  </p>
                  <p className="mb-0 mt-2 text-xs text-muted">
                    The old data store is at <span>{ENGINE_STORE_BACKUP_DIR}</span>.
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
                    A file or folder already exists at <span>{ENGINE_STORE_BACKUP_DIR}</span>. Move
                    it away, then try again.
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
                    {engineStoreRefusalSentence(engineRebuild.refusal)} dohc moves it to{" "}
                    <span>{ENGINE_STORE_BACKUP_DIR}</span> and rebuilds history from your files.
                  </p>
                  <p className="mb-0 mt-2 text-xs text-muted">
                    The old data store stays in the backup location. History and chats stored only
                    there will not appear in the rebuilt workspace. Your workspace files stay in
                    place.
                  </p>
                </>
              )}
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-line p-3">
              {engineRebuild.phase === "confirm" || engineRebuild.phase === "moving" ? (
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
                    onClick={() => void confirmEngineRebuild(engineRebuild.refusal)}
                  >
                    {engineRebuild.phase === "moving" ? "Moving…" : "Move and rebuild"}
                  </PrimaryButton>
                </>
              ) : (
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

      <ExternalLinkConfirm workspaceId={workspaceId} />
    </FileViewHostProvider>,
  );
}
