import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ENGINE_STORE_BACKUP_DIR,
  engineStoreRefusalRecovery,
  engineStoreRefusalSentence,
} from "../../ipc/bridgeConstants";
import type {
  DesktopUserSettingsResult,
  EngineStoreRefusal,
  ListWorkspaceFilesResult,
  MenuCommand,
  RebuildEngineStoreResult,
  RelayShareReceivedRow,
  SyncStatusResult,
  WorkspaceActivatedMessage,
  WorkspaceFileEntry,
  WorkspaceSummary as Workspace,
} from "../../ipc/bridgeContract";
import { isEditorMenuCommand } from "../../ipc/channels";
import {
  AUTOMATION_NOT_HERE_NOTE,
  workLinkTarget,
  type NoticeTarget,
} from "../../notices/noticeTarget";
import type { PrivacySettings } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { CloudLogin } from "../CloudLogin";
import { closeHiddenEngineDocs } from "../collab/engineDocLease";
import { beginCollectionLineageOperation } from "../collections/collectionLineageGate";
import { advanceCollectionWriteLineage } from "../collections/recordFieldWrites";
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
import { openExistingFolder } from "../NewWorkspaceCard";
import { OpenSharedView, shareLevel } from "../OpenSharedView";
import { dialogPanel, Overlay } from "../Overlay";
import { closeTopOverlay } from "../overlayStack";
import { closeTopMenu } from "../ui/useDismiss";
import { settlePendingEditorDrafts } from "../pendingEditorDrafts";
import { settleYDocDeliveries } from "../pendingYDocDeliveries";
import { RelayShareDialog, type RelayShareTarget } from "../RelayShareDialog";
import { addedShareNotice, editCopyAt } from "../shell/shareCopyEdit";
import type { AccountDeletion } from "../shell/useAccountDeletion";
import { useCloudPresence } from "../shell/useCloudPresence";
import type { SentNotices } from "../shell/useSentNotices";
import { useShareAfterSetup } from "../shell/useShareAfterSetup";
import { useShellDialogs, type ShellDialog } from "../shell/useShellDialogs";
import { findNoticeChat } from "../shell/findNoticeChat";
import { versionRefusal } from "../shell/versionRefusal";
import {
  collectionFile,
  findNoticeAutomation,
  type NoticeAutomationPlace,
} from "../shell/findNoticeAutomation";
import { resumeLiveEditing, retryLiveShares, type LiveTryAgain } from "../shell/liveTryAgain";
import { namedList } from "../../ipc/errorWords";
import { useVersionRounds } from "../shell/useVersionRounds";
import { useWorkLinkOpener } from "../shell/useWorkLinkOpener";
import { reportInstallationFailure } from "../shell/installationNotices";
import { WorkspaceNotices, type WorkspaceNoticesHandle } from "../shell/WorkspaceNotices";
import { StopAndRestoreDialog, useStopAndRestore } from "../StopAndRestoreDialog";
import { toggleTheme } from "../theme";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { TitlebarUpdateButton, type DesktopUpdate } from "../UpdateButton";
import type { AboutNotices } from "../workbench/AccessStatus";
import type { AccessContext } from "../workbench/accessReason";
import { ConflictReviewDialog } from "../workbench/ConflictReviewDialog";
import { isHistoryPaused } from "../workbench/EngineHistory";
import type { RowOpen } from "../workbench/NoticeCenter";
import { ProposalReviewDialog } from "../workbench/ProposalReviewDialog";
import type { OpenedShare, SharingFocus } from "../workbench/SharingView";
import { WorkspaceSyncStatus } from "../workbench/WorkspaceSyncStatus";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import { CanvasFileModal, type CanvasAutomationFocus } from "./CanvasFileModal";
import { CanvasHomeFilesModal } from "./CanvasHomeFilesModal";
import { CanvasHomeHistoryModal, type SelectedHistoryMoment } from "./CanvasHomeHistoryModal";
import { EngineStoreRefusedCover, WorkspaceFolderMissingCover } from "./CanvasStoppedCover";
import { CanvasSyncSheet, type CanvasSyncTab } from "./CanvasSyncSheet";
import type { Report } from "./types";

const SHARE_RELAY_POLL_MS = 60_000;
const SYNC_ACTIVE_POLL_MS = 3_000;
const SYNC_IDLE_POLL_MS = 15_000;
const NO_PROPOSALS = [] as const;
const NO_FILES: readonly WorkspaceFileEntry[] = [];
const NO_FOLDERS: readonly string[] = [];

function sameFiles(
  a: readonly WorkspaceFileEntry[] | null,
  b: readonly WorkspaceFileEntry[] | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.path !== b[i]?.path || a[i]?.kind !== b[i]?.kind) return false;
  }
  return true;
}

function sameStrings(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Main answers status as plain JSON, so equal text is an equal status.
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface CanvasDeskCallbacks {
  files: readonly WorkspaceFileEntry[];
  folders?: readonly string[];
  // Canvas folder → canvas title.
  canvasTitles?: ReadonlyMap<string, string>;
  hasActiveCanvas: boolean;
  refreshFiles: () => Promise<unknown> | void;
  openCanvasSettings: (page?: "automations") => void;
  // Settings › Agents, at the personal agent whose id is given.
  openAgentSettings: (agentId?: string) => void;
  openCanvasHistory: () => void;
  placeFileOnCanvas: (path: string) => void;
  importFiles: () => void;
  // Edit > Find with focus outside every editor.
  openSearch: () => void;
  // Closes the canvas surface on top that isn't a dialog, such as an
  // expanded widget. False when none is open.
  closeTop: () => boolean;
  closeSheets?: () => void;
  openChat?: (target: { channelId?: string | null; threadId?: string; messageId?: string }) => void;
}

export interface CanvasRuntimeHandle {
  notices: WorkspaceNoticesHandle;
  accessContext: AccessContext;
  syncStatus: SyncStatusResult | null;
  mountContentEpoch: number;
  versionEpoch: number;
  workspaceStopped: boolean;
  statusBar: ReactNode;
  update: DesktopUpdate;
  openSyncSettings: () => void;
  syncSettings?: { content: ReactNode; close: () => void; covered: boolean };
  openHomeHistory: (moment?: SelectedHistoryMoment) => void;
  openHomeFiles: (initialQuery?: string) => void;
  openHomeFile: (path: string, heading?: HeadingTarget) => void;
  openSharePath: (path: string) => void;
  openConflicts: () => void;
  openRebuildEngineStore: () => void;
  openNoticeTarget: (target: NoticeTarget) => void;
  openToEditFor: (path: string) => (() => void) | undefined;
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
  onSwitchWorkspace?: (workspace: Workspace, target?: NoticeTarget) => void;
  ready: boolean;
  // Allows sync/engine-store status checks once workspace admission succeeded,
  // even if canvas chat discovery failed due to a refused engine store.
  statusReady?: boolean;
  onEngineStoreRebuilt?: () => void;
  onWorkspaceStateChanged?: () => void;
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
  const [historyModal, setHistoryModal] = useState<SelectedHistoryMoment | "timeline" | null>(null);
  const [homeFileModal, setHomeFileModal] = useState<string | null>(null);
  // A Notice's automation, for the ⚡ panel of the Collection file it opened.
  const [automationFocus, setAutomationFocus] = useState<CanvasAutomationFocus | null>(null);
  const automationFocusSeq = useRef(0);
  // Where a section link asked the open page to start. Each open replaces it.
  const [homeFileHeading, setHomeFileHeading] = useState<HeadingTarget | null>(null);
  const [homeFilesModal, setHomeFilesModal] = useState<{ query: string } | null>(null);
  const [fileRevision, setFileRevision] = useState(0);
  // Only an open home file or Files modal reads fileRevision.
  const fileModalOpen = useRef(false);
  fileModalOpen.current = homeFileModal !== null || homeFilesModal !== null;
  const [hasActiveCanvas, setHasActiveCanvas] = useState(false);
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
  const refreshCloudStatusRef = useRef<(() => Promise<unknown>) | null>(null);
  const registerDesk = useCallback((desk: CanvasDeskCallbacks | null) => {
    deskRef.current = desk;
    const active = desk?.hasActiveCanvas ?? false;
    setHasActiveCanvas((prev) => (prev === active ? prev : active));
    const nextFiles = desk?.files ?? null;
    setDeskFiles((prev) => (sameFiles(prev, nextFiles) ? prev : nextFiles));
    const nextFolders = desk?.folders ?? null;
    setDeskFolders((prev) => (sameStrings(prev, nextFolders) ? prev : nextFolders));
    setDeskCanvasTitles(desk?.canvasTitles);
  }, []);

  // An unchanged poll answers with the status already shown, so it repaints
  // nothing that reads it.
  const lastSync = useRef<{ workspaceId: string; status: SyncStatusResult } | null>(null);
  const syncQuery = useWorkspaceQuery(session, {
    key: `sync-status:${workspaceId}`,
    manual: true,
    load: async (signal) => {
      const status = await bridge().getSyncStatus({ workspaceId });
      const last = lastSync.current;
      if (last?.workspaceId === workspaceId && sameJson(last.status, status)) return last.status;
      if (!signal.aborted) lastSync.current = { workspaceId, status };
      return status;
    },
  });
  const syncStatus = syncQuery.value ?? null;
  const syncStatusRef = useRef(syncStatus);
  syncStatusRef.current = syncStatus;
  const retrySyncStatus = syncQuery.retry;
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

  useEffect(() => {
    if (!statusReady) return;
    const coalescer = createActivityCoalescer(() => {
      void retrySyncStatus();
    });
    const stopActivity = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      if (fileModalOpen.current && (event.paths?.length || event.pathSetChanged)) {
        setFileRevision((n) => n + 1);
      }
      coalescer.schedule();
    });
    const stopCloud = bridge().onCloudSessionChanged(() => {
      coalescer.schedule();
    });
    return () => {
      coalescer.cancel();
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
    key: `share-proposals:${workspaceId}`,
    manual: true,
    load: () => bridge().listShareProposals({ workspaceId }),
  });
  const proposals = proposalsQuery.value?.proposals ?? NO_PROPOSALS;
  const reloadProposals = proposalsQuery.retry;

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
      setDialog("settings", (current) => current ?? { section: "cloud" });
    },
    [setDialog],
  );
  const openConnectServer = useCallback(
    (serverUrl?: string) => {
      setDialog("cloud", {
        serverUrl: typeof serverUrl === "string" ? serverUrl : "",
        renew: false,
      });
    },
    [setDialog],
  );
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
    setHomeFileModal(path);
  }, []);
  const openAutomation = useCallback(
    (place: NoticeAutomationPlace, automationId: string, run: string | null, controls: boolean) => {
      if (stoppedRef.current) return;
      openHomeFile(place.path);
      automationFocusSeq.current += 1;
      setAutomationFocus({
        ...place,
        automationId,
        run,
        controls,
        seq: automationFocusSeq.current,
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

  const retryLiveDeliveryRef = useRef<() => void>(() => undefined);
  const retryLiveDelivery = useCallback(() => {
    void bridge()
      .retryOwnerLiveDelivery({ workspaceId })
      .catch((error: unknown) => {
        noticesRef.current?.reportError(
          "dohc could not retry live editing for this workspace.",
          error,
          () => retryLiveDeliveryRef.current(),
        );
      });
  }, [workspaceId]);
  retryLiveDeliveryRef.current = retryLiveDelivery;
  // A live-editing Notice's Try again. Each document or share that fails
  // again is reported with its files.
  const tryLiveAgain = useCallback(
    (run: (workspaceId: string) => Promise<LiveTryAgain>, none: string, again: () => void) => {
      const reportHere = () => {
        const notices = noticesRef.current;
        return notices?.workspaceId === workspaceId ? notices : null;
      };
      void run(workspaceId).then(
        ({ tried, failed }) => {
          const notices = reportHere();
          if (!notices) return;
          if (tried === 0) notices.showWarning(none);
          for (const { names, error } of failed)
            notices.reportError(
              `dohc could not start live editing for ${namedList(names)}.`,
              error,
              again,
            );
        },
        (error: unknown) =>
          reportHere()?.reportError("dohc could not try live editing again.", error, again),
      );
    },
    [workspaceId],
  );
  const resumeLive = useCallback(
    () =>
      tryLiveAgain(
        resumeLiveEditing,
        "No document in this workspace can resume live editing now.",
        () => resumeLive(),
      ),
    [tryLiveAgain],
  );
  const retryShares = useCallback(
    () =>
      tryLiveAgain(
        retryLiveShares,
        "No share in this workspace is waiting to start live editing.",
        () => retryShares(),
      ),
    [tryLiveAgain],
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
      props.onSwitchWorkspace?.(workspace, workLinkTarget(message));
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
        openHomeFile(collectionFile(target.path ?? ""));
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
      if (target.to === "privacy-settings") {
        if (noticesRef.current?.openPrivacy) {
          noticesRef.current.openPrivacy();
          return Promise.resolve(null);
        }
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
      if (target.to === "sync-settings") {
        openSyncSheet("sync");
        return Promise.resolve(null);
      }
      if (target.to === "server-connection") {
        openConnectServer();
        return Promise.resolve(null);
      }
      if (target.to === "agents-settings") {
        deskRef.current?.openAgentSettings(target.agent);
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
      openConnectServer,
      openSharingDeclined,
      openAutomation,
      setDialog,
      refreshFilesForHooks,
    ],
  );

  return (
    <WorkspaceNotices
      workspace={workspace}
      workspaces={props.workspaces}
      workspaceStopped={workspaceStopped}
      userSettings={props.settings}
      syncStatus={syncStatus}
      ready={ready}
      sentNotices={props.sentNotices}
      refreshWorkspaceRegistry={props.refreshWorkspaceRegistry}
      onSwitchWorkspace={props.onSwitchWorkspace}
      refreshFiles={refreshFilesForHooks}
      onOpenShare={(share) => setDialog("openShare", share)}
      onOpenFile={openHomeFile}
      onOpenHistory={() => openHomeHistory()}
      onOpenRecoveryMoment={(momentId, path) => openHomeHistory({ momentId, path })}
      onOpenConflicts={openConflicts}
      onRebuildEngineStore={openRebuildEngineStore}
      onRetryLiveDelivery={retryLiveDelivery}
      onResumeLiveEditing={resumeLive}
      onRetryLiveShares={retryShares}
      onConnectServer={openConnectServer}
      onSignInAgain={openSignInAgain}
      onConfirmSyncAccount={() => openSyncSheet("sync")}
      onOpenSyncSettings={() => openSyncSheet("sync")}
      onSyncPaused={() => {
        refreshSyncStatus();
        void refreshCloudStatusRef.current?.();
      }}
      reviewingAccountDeletion={props.accountDeletion.reviewing}
      onChangePrivacy={changePrivacy}
      onOpenTarget={openNoticeTarget}
      bellContainer={workspaceStopped ? null : bellSlot}
    >
      {(notices) => {
        noticesRef.current = notices;
        return (
          <RuntimeInner
            workspace={workspace}
            workspaces={props.workspaces}
            settings={props.settings}
            accountDeletion={props.accountDeletion}
            refreshWorkspaceRegistry={props.refreshWorkspaceRegistry}
            onSwitchWorkspace={props.onSwitchWorkspace}
            ready={ready}
            initialFiles={props.initialFiles}
            initialFolders={props.initialFolders}
            notices={notices}
            syncStatus={syncStatus}
            refreshSyncStatus={refreshSyncStatus}
            refreshCloudStatusRef={refreshCloudStatusRef}
            versionEpoch={versionEpoch}
            hasActiveCanvas={hasActiveCanvas}
            deskFiles={deskFiles}
            deskFolders={deskFolders}
            deskCanvasTitles={deskCanvasTitles}
            folderMissing={folderMissing}
            folderUnreadable={folderUnreadable}
            storeUpdateRefusal={storeUpdateRefusal}
            workspaceStopped={workspaceStopped}
            stoppedRef={stoppedRef}
            dialog={dialog}
            setDialog={setDialog}
            closeDialog={closeDialog}
            syncSheetTab={syncSheetTab}
            setSyncSheetTab={setSyncSheetTab}
            sharingFocus={sharingFocus}
            setSharingFocus={setSharingFocus}
            historyModal={historyModal}
            setHistoryModal={setHistoryModal}
            homeFileModal={homeFileModal}
            setHomeFileModal={setHomeFileModal}
            automationFocus={automationFocus}
            setAutomationFocus={setAutomationFocus}
            homeFileHeading={homeFileHeading}
            homeFilesModal={homeFilesModal}
            setHomeFilesModal={setHomeFilesModal}
            fileRevision={fileRevision}
            setFileRevision={setFileRevision}
            proposals={proposals}
            reloadProposals={reloadProposals}
            refreshFilesForHooks={refreshFilesForHooks}
            deskRef={deskRef}
            registerDesk={registerDesk}
            openSyncSheet={openSyncSheet}
            openConnectServer={openConnectServer}
            openSignInAgain={openSignInAgain}
            openConflicts={openConflicts}
            openHomeHistory={openHomeHistory}
            openHomeFiles={openHomeFiles}
            openHomeFile={openHomeFile}
            openRebuildEngineStore={openRebuildEngineStore}
            openNoticeTarget={openNoticeTarget}
            onWorkspaceStateChanged={props.onWorkspaceStateChanged}
            setBellSlot={setBellSlot}
            engineRebuild={engineRebuild}
            setEngineRebuild={setEngineRebuild}
            confirmEngineRebuild={confirmEngineRebuild}
          >
            {props.children}
          </RuntimeInner>
        );
      }}
    </WorkspaceNotices>
  );
}

function RuntimeInner(props: {
  workspace: Workspace;
  workspaces: Workspace[];
  settings: DesktopUserSettingsResult | null;
  accountDeletion: AccountDeletion;
  refreshWorkspaceRegistry: () => Promise<Workspace[]>;
  onSwitchWorkspace?: (workspace: Workspace, target?: NoticeTarget) => void;
  ready: boolean;
  initialFiles?: readonly WorkspaceFileEntry[];
  initialFolders?: readonly string[];
  notices: WorkspaceNoticesHandle;
  syncStatus: SyncStatusResult | null;
  refreshSyncStatus: () => void;
  refreshCloudStatusRef: { current: (() => Promise<unknown>) | null };
  versionEpoch: number;
  hasActiveCanvas: boolean;
  deskFiles: readonly WorkspaceFileEntry[] | null;
  deskFolders: readonly string[] | null;
  deskCanvasTitles: ReadonlyMap<string, string> | undefined;
  folderMissing: boolean;
  folderUnreadable: boolean;
  storeUpdateRefusal: NonNullable<SyncStatusResult["engineStoreRefused"]> | null;
  workspaceStopped: boolean;
  stoppedRef: { readonly current: boolean };
  dialog: ReturnType<typeof useShellDialogs>["shown"];
  setDialog: ReturnType<typeof useShellDialogs>["set"];
  closeDialog: <K extends ShellDialog>(kind: K) => void;
  syncSheetTab: CanvasSyncTab;
  setSyncSheetTab: (tab: CanvasSyncTab) => void;
  sharingFocus: SharingFocus | null;
  setSharingFocus: (focus: SharingFocus | null) => void;
  historyModal: SelectedHistoryMoment | "timeline" | null;
  setHistoryModal: (modal: SelectedHistoryMoment | "timeline" | null) => void;
  homeFileModal: string | null;
  setHomeFileModal: (path: string | null) => void;
  automationFocus: CanvasAutomationFocus | null;
  setAutomationFocus: (focus: CanvasAutomationFocus | null) => void;
  homeFileHeading: HeadingTarget | null;
  homeFilesModal: { query: string } | null;
  setHomeFilesModal: (next: { query: string } | null) => void;
  fileRevision: number;
  setFileRevision: (updater: (n: number) => number) => void;
  proposals: readonly import("../../ipc/bridgeContract").ShareProposalRow[];
  reloadProposals: () => Promise<void>;
  refreshFilesForHooks: () => Promise<ListWorkspaceFilesResult>;
  deskRef: { readonly current: CanvasDeskCallbacks | null };
  registerDesk: (desk: CanvasDeskCallbacks | null) => void;
  openSyncSheet: (tab?: CanvasSyncTab) => void;
  openConnectServer: (serverUrl?: string) => void;
  openSignInAgain: () => void;
  openConflicts: () => void;
  openHomeHistory: (moment?: SelectedHistoryMoment) => void;
  openHomeFiles: (initialQuery?: string) => void;
  openHomeFile: (path: string, heading?: HeadingTarget) => void;
  openRebuildEngineStore: () => void;
  openNoticeTarget: (target: NoticeTarget, signal: AbortSignal) => RowOpen;
  onWorkspaceStateChanged?: () => void;
  setBellSlot: (slot: HTMLSpanElement | null) => void;
  engineRebuild:
    | { phase: "confirm"; refusal: EngineStoreRefusal }
    | { phase: "moving"; refusal: EngineStoreRefusal }
    | { phase: "complete"; result: RebuildEngineStoreResult }
    | null;
  setEngineRebuild: (
    next:
      | { phase: "confirm"; refusal: EngineStoreRefusal }
      | { phase: "moving"; refusal: EngineStoreRefusal }
      | { phase: "complete"; result: RebuildEngineStoreResult }
      | null,
  ) => void;
  confirmEngineRebuild: (refusal: EngineStoreRefusal) => Promise<void>;
  children: (runtime: CanvasRuntimeHandle) => ReactNode;
}) {
  const {
    workspace,
    ready,
    notices,
    syncStatus,
    refreshSyncStatus,
    dialog,
    setDialog,
    closeDialog,
    reloadProposals,
  } = props;
  const workspaceId = workspace.workspaceId;
  const session = useWorkspaceSession();

  const onCloudStatusUnavailable = useCallback(
    (retry: () => void) => {
      notices.reportFailure({
        message: "dohc could not check your server connection.",
        retry,
      });
    },
    [notices.reportFailure],
  );
  const {
    chatCollaboration,
    cloudStatus,
    cloudStatusUnreadable,
    refreshCloudStatus,
    readCloudStatusAgainIfBusy,
  } = useCloudPresence(workspaceId, onCloudStatusUnavailable, ready);
  useEffect(() => {
    const ref = props.refreshCloudStatusRef;
    ref.current = refreshCloudStatus;
    return () => {
      if (ref.current === refreshCloudStatus) ref.current = null;
    };
  }, [props.refreshCloudStatusRef, refreshCloudStatus]);

  useEffect(() => {
    if (!ready) return;
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      readCloudStatusAgainIfBusy();
      if (event.paths?.length || event.pathSetChanged) {
        notices.refreshActivityNotices();
      }
    });
  }, [ready, workspaceId, readCloudStatusAgainIfBusy, notices.refreshActivityNotices]);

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
              if (error.serverUrl !== null) props.openConnectServer(error.serverUrl);
              else props.openSyncSheet("sync");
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
      props.openConnectServer,
      props.openSyncSheet,
    ],
  );

  // Poll share mounts and incoming share proposals on the relay cadence.
  const mountCount = notices.shareMounts.shareMounts.length;
  useEffect(() => {
    if (!ready || props.workspaceStopped) return;
    const pull = () => {
      if (mountCount > 0) void notices.shareMounts.refreshShareMounts();
      void reloadProposals();
    };
    pull();
    const timer = setInterval(pull, SHARE_RELAY_POLL_MS);
    return () => clearInterval(timer);
  }, [
    ready,
    props.workspaceStopped,
    mountCount,
    notices.shareMounts.refreshShareMounts,
    reloadProposals,
  ]);

  // Lineage gate + version rounds (CLI / MCP version switches).
  const beginLineageOperation = useCallback(async () => {
    const release = await beginCollectionLineageOperation(workspaceId, async () => {
      // An open document's typing reaches main as Y.Doc updates, apart from
      // the drafts; both must land before the version changes under them.
      if (!(await settleYDocDeliveries()) || !(await settlePendingEditorDrafts())) {
        throw new Error("Open edits could not be saved before changing versions.");
      }
    });
    let resume: () => void;
    try {
      resume = await closeHiddenEngineDocs(workspaceId);
    } catch (error) {
      release();
      throw error;
    }
    return () => {
      resume();
      release();
    };
  }, [workspaceId]);

  const onWorkspaceStateChanged = useCallback(() => {
    advanceCollectionWriteLineage(workspaceId);
    advanceReopenKey(workspaceId);
    props.setFileRevision((n) => n + 1);
    void props.deskRef.current?.refreshFiles();
    props.onWorkspaceStateChanged?.();
    refreshSyncStatus();
  }, [
    workspaceId,
    props.setFileRevision,
    props.deskRef,
    props.onWorkspaceStateChanged,
    refreshSyncStatus,
  ]);

  useVersionRounds(workspaceId, beginLineageOperation, onWorkspaceStateChanged);

  const shareSetupReady =
    cloudStatus !== null && cloudStatus.connected && cloudStatus.workspaceSynced === true;
  const shareAfterSetup = useShareAfterSetup({
    workspaceId,
    session,
    stopped: props.stoppedRef,
    ready: shareSetupReady,
    setupOpen: Boolean(dialog.cloud || dialog.settings?.section === "cloud"),
    shareView: false,
    setDialog,
    refreshFiles: props.refreshFilesForHooks,
    reportShellError: notices.reportError,
    showWarningNotice: notices.showWarning,
  });

  const openSharePath = useCallback(
    (path: string) => {
      shareAfterSetup.open({ kind: "paths", paths: [path] });
    },
    [shareAfterSetup.open],
  );

  const openShareTarget = useCallback(
    (target: RelayShareTarget) => {
      shareAfterSetup.open(target);
    },
    [shareAfterSetup.open],
  );

  const startShareSetup = useCallback(
    (target: RelayShareTarget) => {
      shareAfterSetup.startSetup(target);
      closeDialog("share");
      if (cloudStatus?.connected) {
        props.openSyncSheet("sync");
      } else {
        props.openConnectServer();
      }
    },
    [
      shareAfterSetup.startSetup,
      closeDialog,
      cloudStatus?.connected,
      props.openSyncSheet,
      props.openConnectServer,
    ],
  );

  const manageWorkspaces = useCallback(() => {
    void bridge()
      .openWorkspaceManager()
      .catch((cause: unknown) =>
        notices.reportError("dohc could not open the workspace manager.", cause, manageWorkspaces),
      );
  }, [notices.reportError]);

  const stopAndRestore = useStopAndRestore(workspaceId, {
    ready: ready && !props.workspaceStopped,
    onError: (fallback, error, retry, identity) =>
      notices.reportError(fallback, error, retry, undefined, identity),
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
          if (props.onSwitchWorkspace) props.onSwitchWorkspace(next);
          else void bridge().openWorkspaceWindow({ workspaceId: next.workspaceId });
        });
      };
      openNext();
      return;
    }
    if (command === "close-tab") {
      if (props.engineRebuild) {
        if (props.engineRebuild.phase !== "moving") props.setEngineRebuild(null);
        return;
      }
      // ⌘W closes an open menu, then the topmost panel, such as a
      // confirmation over a dialog, then an expanded widget, and only then
      // the window.
      if (closeTopMenu() || closeTopOverlay()) return;
      if (stopAndRestore.session) {
        stopAndRestore.close();
        return;
      }
      if (dialog.openShare) {
        closeDialog("openShare");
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
      if (dialog.share) {
        closeDialog("share");
        return;
      }
      if (dialog.cloud) {
        closeDialog("cloud");
        return;
      }
      if (dialog.settings) {
        closeDialog("settings");
        return;
      }
      if (props.historyModal) {
        props.setHistoryModal(null);
        return;
      }
      if (props.homeFileModal) {
        props.setHomeFileModal(null);
        return;
      }
      if (props.homeFilesModal) {
        props.setHomeFilesModal(null);
        return;
      }
      if (props.deskRef.current?.closeTop()) return;
      if (bridge().platform === "darwin") {
        void bridge()
          .closeThisWindow()
          .catch((error: unknown) =>
            notices.reportError("dohc could not close this window.", error),
          );
      }
      return;
    }
    if (props.workspaceStopped) return;
    if (command === "settings") {
      props.deskRef.current?.openCanvasSettings();
      return;
    }
    if (command === "import-files") {
      props.deskRef.current?.importFiles();
      return;
    }
    if (isEditorMenuCommand(command) && !sendToFocusedEditor(command))
      props.deskRef.current?.openSearch();
  });
  useEffect(() => bridge().onMenuCommand((command) => onMenuCommand(command)), []);

  const report: Report = useCallback(
    (message, cause, retry) => notices.reportFailure({ message, cause, retry }),
    [notices.reportFailure],
  );

  const cloudSettings = useMemo(
    () => ({
      status: cloudStatus,
      unreadable: cloudStatusUnreadable,
      onChanged: () => {
        void refreshCloudStatus();
        refreshSyncStatus();
      },
      onConnect: (serverUrl?: string) => props.openConnectServer(serverUrl),
      signInExpired: syncStatus?.state === "sign-in-expired",
      protectedFiles: syncStatus?.protectedFiles,
      protectedFilesConfirmed: syncStatus?.protectedFilesConfirmed,
      onSignInAgain: props.openSignInAgain,
      onError: (error: import("../shell/connectionNotices").ConnectionErrorReport) => {
        notices.reportFailure({
          message: error.message,
          cause: error.cause,
          retry: () => {
            if (props.accountDeletion.reviewing()) return false;
            if (!error.retry?.()) props.openSyncSheet("sync");
          },
        });
      },
      onAccountError: reportInstallationFailure,
      hasReceivedShares: mountCount > 0,
      onDeleteAccount: props.accountDeletion.start,
    }),
    [
      cloudStatus,
      cloudStatusUnreadable,
      refreshCloudStatus,
      refreshSyncStatus,
      props.openConnectServer,
      syncStatus?.state,
      syncStatus?.protectedFiles,
      syncStatus?.protectedFilesConfirmed,
      props.openSignInAgain,
      notices.reportFailure,
      props.openSyncSheet,
      mountCount,
      props.accountDeletion,
    ],
  );

  const accessContext = useMemo<AccessContext>(
    () => ({
      facts: {
        cloud: cloudStatusUnreadable
          ? "unreadable"
          : cloudStatus === null
            ? "checking"
            : {
                connected: cloudStatus.connected,
                workspaceSynced: cloudStatus.workspaceSynced === true,
                workspaceSyncConnected: cloudStatus.workspaceSyncConnected === true,
              },
        shareView: false,
      },
      server: cloudStatus?.serverUrl ?? null,
      openSyncSettings: () => props.openSyncSheet("sync"),
      connect: () => props.openConnectServer(),
      share: openSharePath,
      openSharing: (target) => {
        props.setSharingFocus(target);
        props.openSyncSheet("sharing");
      },
      sharing: dialog.share !== undefined,
    }),
    [
      cloudStatus,
      cloudStatusUnreadable,
      props.openSyncSheet,
      props.openConnectServer,
      openSharePath,
      props.setSharingFocus,
      dialog.share,
    ],
  );

  const aboutNotices = useMemo<AboutNotices>(
    () => ({
      report: (failure) =>
        notices.reportFailure({
          identity: failure.identity,
          message: failure.message,
          cause: failure.cause,
          retry: failure.retry,
        }),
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

  const showSyncPill =
    workspace.sync === "on" ||
    cloudStatus?.workspaceSynced === true ||
    notices.failedSaves > 0 ||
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
            failedSaves={notices.failedSaves}
            onOpenConflicts={props.openConflicts}
            onOpenSyncSettings={() => props.openSyncSheet("sync")}
            onConnectServer={() => props.openConnectServer()}
            onSignInAgain={props.openSignInAgain}
            onOpenNotices={notices.openNotices}
          />
        ) : null}
        <TitlebarUpdateButton update={notices.desktopUpdate} />
        <span ref={props.setBellSlot} className="inline-flex items-center" />
      </div>
    ),
    [
      showSyncPill,
      syncStatus,
      notices.failedSaves,
      notices.openNotices,
      notices.desktopUpdate,
      props.openConflicts,
      props.openSyncSheet,
      props.openConnectServer,
      props.openSignInAgain,
      props.setBellSlot,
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
      versionEpoch: props.versionEpoch,
      workspaceStopped: props.workspaceStopped,
      statusBar,
      update: notices.desktopUpdate,
      openSyncSettings: () => {
        props.setSyncSheetTab("sync");
        setDialog("settings", {
          section: "cloud",
          fromCanvasSettings: true,
        });
      },
      openHomeHistory: props.openHomeHistory,
      openHomeFiles: props.openHomeFiles,
      openHomeFile: props.openHomeFile,
      openSharePath,
      openConflicts: props.openConflicts,
      openRebuildEngineStore: props.openRebuildEngineStore,
      openNoticeTarget: (target) => {
        const controller = new AbortController();
        activeNoticeControllers.current.add(controller);
        void Promise.resolve(props.openNoticeTarget(target, controller.signal))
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
      registerDesk: props.registerDesk,
      manageWorkspaces,
    }),
    [
      notices,
      accessContext,
      syncStatus,
      props.versionEpoch,
      props.workspaceStopped,
      statusBar,
      props.setSyncSheetTab,
      setDialog,
      props.openHomeHistory,
      props.openHomeFiles,
      props.openHomeFile,
      openSharePath,
      props.openConflicts,
      props.openRebuildEngineStore,
      props.openNoticeTarget,
      openToEditFor,
      props.registerDesk,
      manageWorkspaces,
    ],
  );

  const embedded = dialog.settings?.fromCanvasSettings && !props.workspaceStopped && ready;
  function closeSync() {
    closeDialog("settings");
    shareAfterSetup.settle(refreshCloudStatus());
  }
  const syncSheet =
    dialog.settings?.section === "cloud" ? (
      <CanvasSyncSheet
        workspaceId={workspaceId}
        tab={props.syncSheetTab}
        onTabChange={props.setSyncSheetTab}
        sharingFocus={props.sharingFocus}
        onSharingFocused={() => props.setSharingFocus(null)}
        onShowSharing={(target) => {
          props.setSharingFocus(target);
          props.setSyncSheetTab("sharing");
        }}
        onSharingOpenTaken={() => props.setSharingFocus(null)}
        cloud={cloudSettings}
        agents={props.settings?.settings.agents}
        accessContext={accessContext}
        aboutNotices={aboutNotices}
        conflictCount={syncStatus?.state === "conflict" ? (syncStatus.conflictCount ?? 0) : null}
        onReviewConflicts={props.openConflicts}
        proposals={props.proposals}
        onReviewChanges={(proposalId) => setDialog("proposalReview", proposalId)}
        mounts={notices.shareMounts.shareMounts}
        onMountsChanged={() => void notices.shareMounts.reloadShareMounts()}
        onUnmount={(path) => notices.shareMounts.unmountShare(path)}
        shareRemovals={notices.shareRemovalNotices}
        sharesRevision={notices.sharesRevision}
        reportError={(fallback, error, retry, identity) =>
          notices.reportError(fallback, error, retry, undefined, identity)
        }
        onOpenMembership={(share: RelayShareReceivedRow) => {
          setDialog("openShare", {
            resolvedShare: { shareId: share.shareId, shareCode: share.shareCode, share },
            level: shareLevel(share),
            path: null,
          });
        }}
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

  const allFiles = props.deskFiles ?? props.initialFiles ?? NO_FILES;
  const allFolders = props.deskFolders ?? props.initialFolders ?? NO_FOLDERS;
  // Keyed on the notes themselves: a status read that changes anything else
  // must not repaint every open page.
  const fileViewFacts = JSON.stringify({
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
  const { retryHeldCapture } = notices;
  const { openHomeHistory } = props;
  const fileViewHost = useMemo(() => {
    const facts = JSON.parse(fileViewFacts) as {
      paused: ReturnType<typeof liveEditingPausedEntries>;
      pendingShare: string[];
      held: string[];
      history: boolean;
    };
    return {
      workspaceId,
      liveEditingPaused: new Map(facts.paused),
      pendingShare: new Set(facts.pendingShare),
      captureHeld: new Set(facts.held),
      retryHeldCapture: (path: string) => void retryHeldCapture(path),
      historyEnabled: facts.history,
      openMomentDiff: (momentId: string, path: string) => openHomeHistory({ momentId, path }),
      markNotices: aboutNotices,
    };
  }, [workspaceId, fileViewFacts, retryHeldCapture, openHomeHistory, aboutNotices]);

  return (
    <FileViewHostProvider value={fileViewHost}>
      <div
        inert={props.workspaceStopped || undefined}
        className="relative isolate z-0 h-full w-full"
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
      </div>

      {props.storeUpdateRefusal ? (
        <EngineStoreRefusedCover
          workspace={workspace}
          refusal={props.storeUpdateRefusal}
          detail={syncStatus?.engineStoreRefusedDetail}
          update={notices.desktopUpdate}
          onRunUpdate={notices.desktopUpdate.run}
          onManageWorkspaces={manageWorkspaces}
        />
      ) : props.folderMissing || props.folderUnreadable ? (
        <WorkspaceFolderMissingCover
          workspace={workspace}
          unreadable={!props.folderMissing}
          onCheckAgain={props.refreshSyncStatus}
          onManageWorkspaces={manageWorkspaces}
        />
      ) : null}

      {!props.workspaceStopped && props.homeFilesModal ? (
        <CanvasHomeFilesModal
          key={`${workspaceId}:${props.homeFilesModal.query}`}
          workspaceId={workspaceId}
          files={allFiles}
          revision={props.fileRevision}
          initialQuery={props.homeFilesModal.query}
          onOpenFile={props.openHomeFile}
          onRefreshFiles={() => void props.deskRef.current?.refreshFiles()}
          onClose={() => props.setHomeFilesModal(null)}
        />
      ) : null}

      {!props.workspaceStopped && props.homeFileModal ? (
        <CanvasFileModal
          key={`${workspaceId}:${props.homeFileModal}`}
          workspaceId={workspaceId}
          path={props.homeFileModal}
          files={allFiles}
          folders={allFolders}
          {...(props.deskCanvasTitles ? { canvasTitles: props.deskCanvasTitles } : {})}
          revision={props.fileRevision}
          versionEpoch={props.versionEpoch}
          mountContentEpoch={notices.shareMounts.mountContentEpoch}
          presence={chatCollaboration}
          report={report}
          notice={notices.showSuccess}
          onOpenPath={props.openHomeFile}
          {...(props.homeFileHeading ? { headingTarget: props.homeFileHeading } : {})}
          onRefreshFiles={() => props.deskRef.current?.refreshFiles()}
          onSharePath={openSharePath}
          onOpenToEdit={openToEditFor(props.homeFileModal)}
          automationFocus={
            props.automationFocus?.path === props.homeFileModal ? props.automationFocus : null
          }
          onAutomationFocused={() => props.setAutomationFocus(null)}
          onOpenSettings={() => {
            props.setHomeFileModal(null);
            props.deskRef.current?.openCanvasSettings("automations");
          }}
          onPlaceOnCanvas={
            props.hasActiveCanvas
              ? () => {
                  const target = props.homeFileModal;
                  props.setHomeFileModal(null);
                  if (target) props.deskRef.current?.placeFileOnCanvas(target);
                }
              : undefined
          }
          onClose={() => props.setHomeFileModal(null)}
        />
      ) : null}

      {!props.workspaceStopped && props.historyModal ? (
        <CanvasHomeHistoryModal
          workspaceId={workspaceId}
          onShowCanvas={
            props.hasActiveCanvas
              ? () => {
                  props.setHistoryModal(null);
                  props.deskRef.current?.openCanvasHistory();
                }
              : undefined
          }
          initialMoment={props.historyModal === "timeline" ? null : props.historyModal}
          paused={isHistoryPaused(syncStatus)}
          beginLineageOperation={beginLineageOperation}
          onRestored={(momentId) => {
            notices.onHistoryRestored(momentId);
            onWorkspaceStateChanged();
          }}
          onOpenFile={props.openHomeFile}
          onStopAndRestore={stopAndRestore.open}
          onError={(fallback, error, retry, identity, path) => {
            if (path && notices.onRestoreRefused(path, error)) return;
            notices.reportError(fallback, error, retry ?? null, undefined, identity);
          }}
          onSettled={notices.clearIdentity}
          onClose={() => props.setHistoryModal(null)}
        />
      ) : null}

      {!embedded && syncSheet}

      {dialog.cloud ? (
        <Overlay
          onClose={() => {
            closeDialog("cloud");
            shareAfterSetup.settle(refreshCloudStatus());
          }}
          panelProps={dialogPanel("Sync and sharing")}
        >
          <CloudLogin
            initialServerUrl={dialog.cloud.serverUrl}
            renew={dialog.cloud.renew}
            onClose={() => {
              closeDialog("cloud");
              shareAfterSetup.settle(refreshCloudStatus());
            }}
            onConnected={() => {
              closeDialog("cloud");
              const status = refreshCloudStatus();
              refreshSyncStatus();
              shareAfterSetup.settle(status);
            }}
          />
        </Overlay>
      ) : null}

      {dialog.share ? (
        <Overlay onClose={() => closeDialog("share")} panelProps={dialogPanel("Share")}>
          <RelayShareDialog
            workspaceId={workspaceId}
            target={dialog.share}
            onClose={() => closeDialog("share")}
            onStartSetup={() => startShareSetup(dialog.share!)}
            shareRemovals={notices.shareRemovalNotices}
            disconnectedAgents={notices.disconnectedAgents}
            accessContext={accessContext}
            server={cloudStatus?.serverUrl ?? null}
            notSentWhileOpen={syncStatus?.notSentWhileOpen ?? []}
          />
        </Overlay>
      ) : null}

      {dialog.conflictReview ? (
        <ConflictReviewDialog
          workspaceId={workspaceId}
          onError={(message, cause) => notices.reportError(message, cause)}
          beginLineageOperation={beginLineageOperation}
          onWorkspaceStateChanged={onWorkspaceStateChanged}
          onClose={() => closeDialog("conflictReview")}
        />
      ) : null}

      {dialog.proposalReview ? (
        <ProposalReviewDialog
          workspaceId={workspaceId}
          proposalId={dialog.proposalReview}
          onSettled={() => {
            void reloadProposals();
            onWorkspaceStateChanged();
          }}
          onClose={() => closeDialog("proposalReview")}
        />
      ) : null}

      {dialog.openShare ? (
        <Overlay onClose={() => closeDialog("openShare")} panelProps={dialogPanel("Open a share")}>
          <div className="dohc-elevated w-[min(480px,calc(100vw-32px))] rounded-xl border border-line bg-panel p-5">
            <OpenSharedView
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
                if (props.onSwitchWorkspace) {
                  props.onSwitchWorkspace(opened, target);
                  return;
                }
                void bridge()
                  .openWorkspaceWindow({ workspaceId: opened.workspaceId })
                  .catch((error: unknown) =>
                    notices.reportError("dohc could not open the shared view.", error),
                  );
              }}
              mountInto={{
                workspaceId,
                onMounted: (mounted) => {
                  closeDialog("openShare");
                  void notices.shareMounts.reloadShareMounts();
                  void props.deskRef.current?.refreshFiles();
                  const added = addedShareNotice(mounted, () => {
                    void notices.openShareToEdit({ shareId: mounted.shareId, path: null });
                  });
                  notices.showSuccess(added.message, undefined, undefined, added.action);
                },
              }}
            />
          </div>
        </Overlay>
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
          onRestored={() => {
            notices.onHistoryRestored();
            onWorkspaceStateChanged();
          }}
          onOpenFile={(path) => {
            stopAndRestore.close();
            props.openHomeFile(path);
          }}
          onOpenCollection={(path) => {
            stopAndRestore.close();
            props.openHomeFile(path);
          }}
          onError={(fallback, error, retry, identity) =>
            notices.reportError(fallback, error, retry, undefined, identity)
          }
          onSettled={notices.clearIdentity}
        />
      ) : null}

      {props.engineRebuild ? (
        <Overlay
          onClose={() => {
            if (props.engineRebuild?.phase !== "moving") props.setEngineRebuild(null);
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
              {props.engineRebuild.phase === "complete" &&
              props.engineRebuild.result.outcome === "moved" ? (
                <>
                  <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                    Data store moved
                  </p>
                  <p className="mb-0 mt-2 text-xs text-muted">
                    The old data store is at <span>{ENGINE_STORE_BACKUP_DIR}</span>.
                    {props.engineRebuild.result.reopenFailed
                      ? ` ${props.engineRebuild.result.reopenFailed}`
                      : " dohc is rebuilding history from your files."}
                  </p>
                </>
              ) : props.engineRebuild.phase === "complete" ? (
                <>
                  <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                    dohc did not move the data store
                  </p>
                  <p className="mb-0 mt-2 text-xs text-muted">
                    A file or folder already exists at <span>{ENGINE_STORE_BACKUP_DIR}</span>. Move
                    it away, then try again.
                  </p>
                  {props.engineRebuild.result.reopenFailed ? (
                    <p className="mb-0 mt-2 text-xs text-muted">
                      {props.engineRebuild.result.reopenFailed}
                    </p>
                  ) : null}
                </>
              ) : (
                <>
                  <p id="engine-rebuild-title" className="m-0 text-sm text-ink">
                    Move the old data store aside and rebuild?
                  </p>
                  <p className="mb-0 mt-2 text-xs text-muted">
                    {engineStoreRefusalSentence(props.engineRebuild.refusal)} dohc moves it to{" "}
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
              {props.engineRebuild.phase === "confirm" || props.engineRebuild.phase === "moving" ? (
                <>
                  <SecondaryButton
                    autoFocus
                    disabled={props.engineRebuild.phase === "moving"}
                    onClick={() => props.setEngineRebuild(null)}
                  >
                    Cancel
                  </SecondaryButton>
                  <PrimaryButton
                    data-testid="engine-rebuild-confirm"
                    disabled={props.engineRebuild.phase === "moving"}
                    onClick={() => {
                      if (
                        props.engineRebuild &&
                        (props.engineRebuild.phase === "confirm" ||
                          props.engineRebuild.phase === "moving")
                      ) {
                        void props.confirmEngineRebuild(props.engineRebuild.refusal);
                      }
                    }}
                  >
                    {props.engineRebuild.phase === "moving" ? "Moving…" : "Move and rebuild"}
                  </PrimaryButton>
                </>
              ) : (
                <SecondaryButton
                  key="engine-rebuild-result"
                  autoFocus
                  onClick={() => props.setEngineRebuild(null)}
                >
                  {props.engineRebuild.result.outcome === "moved" ? "Done" : "Close"}
                </SecondaryButton>
              )}
            </div>
          </div>
        </Overlay>
      ) : null}

      <ExternalLinkConfirm workspaceId={workspaceId} />
    </FileViewHostProvider>
  );
}
