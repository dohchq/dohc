import {
  bindOwnPresentation,
  bindAgentColorUpdates,
  clearAgentColorOverrides,
} from "./workbench/actorPresentation";
import { useRequestSequence } from "./useRequestSequence";
import { lazy, Suspense, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import {
  DesktopUserSettingsResult,
  ShareHandoffStatus,
  WorkspaceRegistryResult,
  type DesktopUserSettingsResult as DesktopUserSettingsSnapshot,
  type ShareHandoffStatus as ShareHandoffStatusSnapshot,
  type WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { applyLookSettings, differsOnlyInLook } from "./theme";
import { ServerLinkDialog } from "./CloudLogin";
import { JoinSyncedWorkspace } from "./JoinSyncedWorkspace";
import { Overlay, dialogPanel } from "./Overlay";
import { ShareHandoffSurface } from "./ShareHandoffSurface";
import { Titlebar, workspaceName } from "./Titlebar";
import { ChevronDown, ChevronRight, CircleAlert, LockKeyhole } from "lucide-react";
import { PrimaryButton, SecondaryButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { readError, refusalCode } from "../ipc/errorWords";
import {
  REGISTRY_NEWER,
  REGISTRY_NEWER_NEXT,
  REGISTRY_READ_FAILURE_TITLE,
  REGISTRY_READ_RETRY_NEXT,
} from "../workspaces/registryReadFailure";
import { errorDetails } from "./shell/copyDetails";
import { StandaloneNotices, useConnectionNoticeOwner } from "./shell/connectionNotices";
import { useUpdateNotices } from "./shell/useWindowNotices";
import { ShellErrorReporter, ShellNoticeClear } from "./shell/useShellError";
import { useMenuCommandsWithoutWorkspace } from "./appMenuCommands";
import { TitlebarUpdateButton } from "./UpdateButton";
import { CopyButton } from "./ui/CopyButton";
import { PathLine } from "./ui/PathLine";
import { revealInFileManagerLabel } from "../workspaces/explorerMenu";
import { useSentNotices } from "./shell/useSentNotices";
import {
  useHeldWorkspacePathOpenFailures,
  WorkspacePathOpenFailures,
} from "./shell/workspacePathOpenFailures";
import { workLinkTarget, type NoticeTarget } from "../notices/noticeTarget";
import { ReactionStoreProvider } from "./workbench/reactionStore";
import { PendingSendsProvider } from "./workbench/pendingSends";
import { useAccountDeletion } from "./shell/useAccountDeletion";
import { useOldWindowState } from "./shell/oldWindowState";
import { OldWindowScreen, UnsupportedWorkspaceModeScreen } from "./canvas/CanvasStoppedCover";
import { CanvasFirstRun } from "./canvas/CanvasFirstRun";

// Welcome renders from the entry chunk. The canvas home is fetched as soon as
// a workspace window knows it needs one, so it parses while Welcome shows.
type CanvasShell = typeof import("./canvas/CanvasShell").CanvasShell;
const loadCanvasShell = (): Promise<CanvasShell> =>
  import("./canvas/CanvasShell").then(
    (module) => module.CanvasShell,
    // Thrown where the home would show, so the recovery screen opens there.
    (error: unknown) => () => {
      throw error;
    },
  );
const WorkspaceManager = lazy(() =>
  import("./WorkspaceManager").then((module) => ({ default: module.WorkspaceManager })),
);
const SharedWorkspaceView = lazy(() =>
  import("./SharedWorkspaceView").then((module) => ({ default: module.SharedWorkspaceView })),
);

// A window with no workspace shell, for the registry error and a copy that
// is updating access. It answers menu commands
// itself, reports into its own notices, and offers updates in its title bar.
function RegistryErrorTitlebar() {
  const owner = useConnectionNoticeOwner();
  const update = useUpdateNotices(null, owner);
  const { reportFailure } = owner;
  useMenuCommandsWithoutWorkspace(
    useCallback(
      (message: string, cause: unknown) => reportFailure({ message, cause }),
      [reportFailure],
    ),
    update.run,
  );
  return (
    <div className="app-chrome absolute inset-x-0 top-0">
      <Titlebar update={<TitlebarUpdateButton update={update} />} />
    </div>
  );
}

function RegistryRetryButton(props: { retry: () => Promise<void> }) {
  const reportFailure = useContext(ShellErrorReporter);
  const clearNotice = useContext(ShellNoticeClear);
  const [pending, setPending] = useState(false);
  const run = () => {
    setPending(true);
    void props
      .retry()
      .then(
        () => clearNotice?.("registry-read"),
        (cause: unknown) =>
          reportFailure?.({
            message: "dohc still could not read its workspace list.",
            cause,
            retry: run,
            identity: "registry-read",
          }),
      )
      .finally(() => setPending(false));
  };
  return (
    <div className="relative mt-1">
      <PrimaryButton onClick={run}>Try again</PrimaryButton>
      {pending ? (
        <PendingState className="absolute left-full top-1/2 ml-2 -translate-y-1/2" />
      ) : null}
    </div>
  );
}

function useOpenWorkspaceManager() {
  const reportFailure = useContext(ShellErrorReporter);
  return function manageWorkspaces(): void {
    void bridge()
      .openWorkspaceManager()
      .catch((error: unknown) =>
        reportFailure?.({
          message: "dohc could not open the workspace manager.",
          cause: error,
          retry: manageWorkspaces,
        }),
      );
  };
}

function UnsupportedMode(props: { workspace: Workspace }) {
  return (
    <UnsupportedWorkspaceModeScreen
      workspace={props.workspace}
      onManageWorkspaces={useOpenWorkspaceManager()}
    />
  );
}

function UnfinishedDownload(props: { onWorkspaceReady: (workspace: Workspace) => void }) {
  const manage = useOpenWorkspaceManager();
  const notices = useConnectionNoticeOwner();
  const [joining, setJoining] = useState(false);
  return (
    <div className="relative flex h-screen flex-col items-center overflow-y-auto bg-bg px-4 py-12">
      <RegistryErrorTitlebar />
      <p className="mb-3 max-w-md text-sm text-ink">
        The download stopped before this home was ready. Sign in with the same account and choose
        the unfinished home.
      </p>
      <JoinSyncedWorkspace
        onBack={manage}
        onWorkspaceReady={props.onWorkspaceReady}
        onJoiningChange={setJoining}
        onConnectionError={notices.reporter()}
      />
      <p className="mt-4 max-w-md text-xs leading-relaxed text-muted">
        If you can’t continue, choose Remove from list in Manage workspaces and join again. The
        existing files stay in their folder.
      </p>
      <SecondaryButton className="mt-2" disabled={joining} onClick={manage}>
        Manage workspaces
      </SecondaryButton>
    </div>
  );
}

// A joined workspace whose copy the engine closed because the owner changed
// what this member can see. The shell would read the closed copy, so it is
// not mounted; this says why and offers another workspace.
function UpdatingAccess(props: { workspace: Workspace }) {
  const reportFailure = useContext(ShellErrorReporter);
  const clearNotice = useContext(ShellNoticeClear);
  const manageWorkspaces = useOpenWorkspaceManager();
  const workspaceId = props.workspace.workspaceId;
  const showFolder = (): void => {
    void bridge()
      .revealWorkspaceFolder({ workspaceId })
      .catch((error: unknown) =>
        reportFailure?.({
          message: "dohc could not show this workspace's folder.",
          cause: error,
          retry: showFolder,
        }),
      );
  };
  const stopped = props.workspace.shareView?.updatingAccessStopped;
  const ended = stopped?.reason === "ended";
  const identity = `update-access:${workspaceId}`;
  // How the update ends arrives as this view's state.
  const tryAgain = useCallback((): void => {
    void bridge()
      .retryShareViewRebuild({ workspaceId })
      .catch((error: unknown) => {
        reportFailure?.({
          message: readError(error).words ?? "dohc could not update access.",
          cause: error,
          retry: tryAgain,
          identity,
        });
      });
  }, [workspaceId, reportFailure, identity]);
  // A stopped update is one thing that failed. This state shows it with Try
  // again, so it files a Notices row and no toast. Waiting for the server
  // shows here only, as an ended membership does. A new try or an ended
  // membership takes the failure back.
  const failed = stopped?.reason === "failed" ? stopped : null;
  const failedTitle = failed?.title,
    failedDetail = failed?.detail ?? null,
    failedCause = failed?.cause;
  useEffect(() => {
    if (failedDetail !== null) {
      reportFailure?.({
        quiet: true,
        ...(failedTitle ? { title: failedTitle } : {}),
        message: failedDetail,
        ...(failedCause ? { details: [["Code", failedCause] as const] } : {}),
        retry: tryAgain,
        identity,
      });
    } else clearNotice?.(identity);
  }, [failedTitle, failedDetail, failedCause, reportFailure, clearNotice, tryAgain, identity]);
  // The failure's Details, as its toast reports it but for the time. It
  // stays open only for the report it opened on.
  const report =
    failed === null
      ? null
      : errorDetails([
          ["Error", failed.detail],
          ...(failed.title ? [["Title", failed.title] as const] : []),
          ...(failed.cause ? [["Code", failed.cause] as const] : []),
          ["Platform", bridge().platform],
        ]);
  const [detailsFor, setDetailsFor] = useState<string | null>(null);
  const detailsOpen = report !== null && detailsFor === report;
  const detailsId = useId();
  return (
    <div
      data-testid="workspace-updating-access"
      role="status"
      className="relative flex h-screen flex-col items-center justify-center gap-3 bg-bg px-8 text-center"
    >
      <RegistryErrorTitlebar />
      <LockKeyhole size={20} strokeWidth={1.75} aria-hidden className="text-muted" />
      <p className="dohc-section-label m-0">
        {ended ? "Access ended" : failed ? "Access update stopped" : "Updating access"}
      </p>
      <h2 className="m-0 text-xl font-semibold leading-tight tracking-tight text-ink">
        {workspaceName(props.workspace)}
      </h2>
      {/* The owner or an admin may have made the change, so it names no one.
          A failed update opens nothing until Try again. */}
      {ended ? null : (
        <p
          data-testid="workspace-updating-access-line"
          className="m-0 max-w-md select-text text-[13px] leading-relaxed text-muted"
        >
          {failed
            ? "Your access to this workspace changed."
            : "Your access to this workspace changed. dohc is updating this copy and opens it when it's done."}
        </p>
      )}
      {stopped ? (
        <div className="flex max-w-md items-start gap-2">
          {ended ? null : (
            <CircleAlert
              size={14}
              strokeWidth={1.9}
              aria-hidden
              className="mt-[3px] shrink-0 text-danger"
            />
          )}
          <div
            className={`m-0 select-text text-[13px] leading-relaxed text-ink${ended ? "" : " text-left"}`}
          >
            {stopped.title ? <p className="m-0 font-medium">{stopped.title}</p> : null}
            <p className="m-0">{stopped.detail}</p>
          </div>
          {report === null && !ended ? (
            <CopyButton label="Copy" pinName iconOnly getText={() => stopped.detail} />
          ) : null}
        </div>
      ) : null}
      {/* The copy's own folder: name it, copy it, and open it. */}
      {ended ? (
        <div className="flex w-full max-w-md items-center justify-center gap-2">
          <PathLine
            path={props.workspace.rootPath}
            className="justify-center select-text text-[12px] text-muted"
          />
          <CopyButton label="Copy path" pinName iconOnly getText={() => props.workspace.rootPath} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {stopped && !ended ? <SecondaryButton onClick={tryAgain}>Try again</SecondaryButton> : null}
        {ended ? (
          <SecondaryButton onClick={showFolder}>
            {revealInFileManagerLabel(bridge().platform)}
          </SecondaryButton>
        ) : null}
        <SecondaryButton onClick={manageWorkspaces}>Open another workspace</SecondaryButton>
        {report === null ? null : (
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={() => setDetailsFor(detailsOpen ? null : report)}
            className="flex items-center gap-0.5 rounded px-1 text-[12px] text-muted transition-colors hover:text-ink"
          >
            {detailsOpen ? "Hide details" : "Details"}
            <ChevronDown
              size={12}
              strokeWidth={1.9}
              aria-hidden
              className={`transition-transform duration-150 ease-out${detailsOpen ? " rotate-180" : ""}`}
            />
          </button>
        )}
      </div>
      {detailsOpen ? (
        <div
          id={detailsId}
          className="relative w-full max-w-md rounded-md border border-line bg-panel-2 text-left"
        >
          <span className="absolute right-1 top-1">
            <CopyButton iconOnly pinName label="Copy details" getText={() => report} />
          </span>
          <pre
            tabIndex={0}
            className="m-0 max-h-[240px] overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere select-text py-1.5 pl-2 pr-8 font-sans text-[11px] leading-snug text-muted"
          >
            {report}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function DesktopRoot() {
  useEffect(() => bindOwnPresentation(bridge()), []);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<{
    message: string;
    cause: string | null;
    newer: boolean;
  } | null>(null);
  const [loadDetailsOpen, setLoadDetailsOpen] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const isManagerWindow = bridge().windowRole === "manager";
  const [userSettings, setUserSettings] = useState<DesktopUserSettingsSnapshot | null>(null);
  const [shareHandoffStatus, setShareHandoffStatus] = useState<ShareHandoffStatusSnapshot>({
    status: "idle",
  });
  const registryRequest = useRef(0);
  const committedRegistryRequest = useRef(0);
  const userSettingsRequests = useRequestSequence();
  const shareHandoffRevision = useRef(0);
  const sentNotices = useSentNotices(!isManagerWindow);
  const pathOpenFailures = useHeldWorkspacePathOpenFailures();
  // Outlives every workspace switch, so a sent deletion still reports.
  const accountDeletion = useAccountDeletion();
  // Forget can leave this window showing a workspace it can no longer edit.
  const { oldWindow, recheck: recheckOldWindow } = useOldWindowState(
    isManagerWindow ? null : (workspace?.workspaceId ?? null),
  );
  const activationSeq = useRef(0);
  const [activation, setActivation] = useState<{
    id: number;
    workspaceId: string;
    target: NoticeTarget | "first-canvas";
  } | null>(null);

  const refreshWorkspaceRegistry = useCallback(async (): Promise<Workspace[]> => {
    const request = ++registryRequest.current;
    const registry = WorkspaceRegistryResult.parse(await bridge().getWorkspaceRegistry());
    if (request < committedRegistryRequest.current) return registry.workspaces;
    // Whichever response commits first is startup: it may pick the opening
    // workspace, since the mount read below loses if this one wins.
    const startup = committedRegistryRequest.current === 0;
    committedRegistryRequest.current = request;
    setWorkspaces(registry.workspaces);
    // An open workspace that left the registry (forgotten, or its binding
    // retired) must not keep the shell alive with nothing to open: drop to
    // first run, or to whichever workspace remains. Once first run is
    // visible, a newly registered workspace is only listed; a join or share
    // still populating it activates it when it finishes.
    setWorkspace((current) => {
      if (startup) return current ?? registry.workspaces[0] ?? null;
      if (!current || registry.workspaces.length === 0) return null;
      return (
        registry.workspaces.find((candidate) => candidate.workspaceId === current.workspaceId) ??
        registry.workspaces[0] ??
        null
      );
    });
    setLoadError(null);
    setLoaded(true);
    return registry.workspaces;
  }, []);
  const showRegistryFailure = useCallback((cause: unknown) => {
    const { words, cause: arrived } = readError(cause);
    setLoadError({
      message: words ?? "dohc could not read your workspace list.",
      cause: arrived,
      newer: refusalCode(cause) === REGISTRY_NEWER,
    });
    setLoaded(true);
  }, []);
  const retryRegistryRead = useCallback(
    () =>
      refreshWorkspaceRegistry().then(
        () => undefined,
        (cause: unknown) => {
          if (committedRegistryRequest.current !== 0) return;
          showRegistryFailure(cause);
          if (refusalCode(cause) !== REGISTRY_NEWER) throw cause;
        },
      ),
    [refreshWorkspaceRegistry, showRegistryFailure],
  );

  // The look applies to the document directly. The shell keeps the copy it
  // has when nothing else changed, so a save that only restyles the window,
  // such as the accent or the editor font, does not render it again. Its
  // theme and zoom remain current for the appearance controls and palette.
  const acceptUserSettings = useCallback((result: DesktopUserSettingsSnapshot) => {
    applyLookSettings(result.settings);
    setUserSettings((current) =>
      current !== null &&
      differsOnlyInLook(current, result) &&
      current.settings.appearance.themeMode === result.settings.appearance.themeMode &&
      current.settings.appearance.zoomLevel === result.settings.appearance.zoomLevel
        ? current
        : result,
    );
  }, []);

  const refreshUserSettings = useCallback(async () => {
    const request = userSettingsRequests.next();
    const result = DesktopUserSettingsResult.parse(await bridge().getUserSettings());
    if (userSettingsRequests.isCurrent(request)) acceptUserSettings(result);
    return result;
  }, [acceptUserSettings]);

  const dismissShareHandoff = useCallback(() => {
    if (shareHandoffStatus.status === "idle") return;
    const { statusId } = shareHandoffStatus;
    shareHandoffRevision.current += 1;
    setShareHandoffStatus((current) =>
      current.status !== "idle" && current.statusId === statusId ? { status: "idle" } : current,
    );
    void bridge()
      .dismissShareHandoff({ statusId })
      .catch(() => undefined);
  }, [shareHandoffStatus]);

  useEffect(() => {
    let active = true;
    const api = bridge();
    const unsubscribe = api.onShareHandoffStatus((rawStatus) => {
      const status = ShareHandoffStatus.safeParse(rawStatus);
      if (!active || !status.success) return;
      shareHandoffRevision.current += 1;
      setShareHandoffStatus(status.data);
    });
    const snapshotRevision = shareHandoffRevision.current;
    void api
      .getShareHandoffStatus()
      .then((rawStatus) => {
        const status = ShareHandoffStatus.safeParse(rawStatus);
        if (!active || !status.success || shareHandoffRevision.current !== snapshotRevision) {
          return;
        }
        setShareHandoffStatus(status.data);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      shareHandoffRevision.current += 1;
      unsubscribe();
    };
  }, []);

  const [connectServerUrl, setConnectServerUrl] = useState<string | null>(null);
  const connectServerShown = useCallback(() => setConnectServerUrl(null), []);
  useEffect(() => {
    if (isManagerWindow) return;
    let active = true;
    const take = () =>
      void bridge()
        .takeConnectServerRequest()
        .then((serverUrl) => {
          if (active && serverUrl !== null) setConnectServerUrl(serverUrl);
        })
        .catch(() => undefined);
    const unsubscribe = bridge().onConnectServerRequest(take);
    take();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [isManagerWindow]);

  useEffect(() => {
    const request = ++registryRequest.current;
    void bridge()
      .getWorkspaceRegistry()
      .then((rawRegistry) => {
        const registry = WorkspaceRegistryResult.parse(rawRegistry);
        if (request < committedRegistryRequest.current) return;
        committedRegistryRequest.current = request;
        setWorkspaces((known) => {
          const next = [...registry.workspaces];
          for (const workspace of known) {
            if (!next.some((entry) => entry.workspaceId === workspace.workspaceId)) {
              next.push(workspace);
            }
          }
          return next;
        });
        setWorkspace((current) => current ?? registry.workspaces[0] ?? null);
        setLoaded(true);
      })
      // The registry deliberately refuses corrupt/newer-version files instead
      // of clobbering them — that refusal must reach the user as a message,
      // never a permanently blank window.
      .catch((cause) => {
        if (request < committedRegistryRequest.current) return;
        showRegistryFailure(cause);
      });
  }, [showRegistryFailure]);

  useEffect(() => {
    const unsubscribe = bridge().onUserSettingsChanged((result) => {
      userSettingsRequests.next();
      acceptUserSettings(result);
      // The broadcast is the writer's authoritative result. Re-read as a
      // backstop for an external edit that landed beside that write.
      void refreshUserSettings().catch(() => undefined);
    });
    void refreshUserSettings().catch(() => undefined);
    return () => {
      userSettingsRequests.next();
      unsubscribe();
    };
  }, [acceptUserSettings, refreshUserSettings]);

  const activeWorkspaceId = useRef(workspace?.workspaceId);
  // A committed shell can emit before passive effects run after a switch.
  activeWorkspaceId.current = workspace?.workspaceId;
  useEffect(() => bindAgentColorUpdates(bridge(), () => activeWorkspaceId.current), []);
  useEffect(() => {
    const closingWorkspaceId = workspace?.workspaceId;
    return () => {
      if (closingWorkspaceId !== undefined) clearAgentColorOverrides(closingWorkspaceId);
    };
  }, [workspace?.workspaceId]);
  useEffect(() => {
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && !event.summaryChanged) return;
      const refreshed = refreshWorkspaceRegistry();
      if (event.workspaceId !== undefined) {
        void refreshed.catch(() => undefined);
        return;
      }
      // Forget changes the list. A window that keeps its workspace, because
      // the list still has it or could not be read, may have been left by it.
      const shown = activeWorkspaceId.current;
      void refreshed.then((listed) => {
        if (listed.some((entry) => entry.workspaceId === shown)) recheckOldWindow();
      }, recheckOldWindow);
    });
  }, [refreshWorkspaceRegistry, recheckOldWindow]);

  useEffect(() => {
    return bridge().onWorkspaceActivated((next, file, message) => {
      setWorkspaces((known) =>
        known.some((entry) => entry.workspaceId === next.workspaceId) ? known : [...known, next],
      );
      const target: NoticeTarget | undefined =
        file !== undefined
          ? { to: "file", path: file }
          : message !== undefined
            ? workLinkTarget(message)
            : undefined;
      setActivation(
        target === undefined
          ? null
          : { id: ++activationSeq.current, workspaceId: next.workspaceId, target },
      );
      setWorkspace(next);
    });
  }, []);

  // The window list, Mission Control, and the Dock tell windows apart by
  // their workspace.
  const shownWorkspace = isManagerWindow ? null : workspace;
  useEffect(() => {
    document.title = shownWorkspace ? workspaceName(shownWorkspace) : "dohc";
  }, [shownWorkspace]);

  // Signal first paint when real content is about to mount (not while the
  // registry IPC is still pending and the root renders null). The two marks
  // tell a window that never shows apart: no answer, or no frame.
  useEffect(() => {
    if (loaded) {
      performance.mark("dohc:workspace-registry-loaded");
      requestAnimationFrame(() => {
        performance.mark("dohc:first-frame");
        window.dohcDesktopInternal?.firstPaint();
      });
    }
  }, [loaded]);

  // Welcome, or an owned home about to open: start fetching the canvas home.
  // It is held here and not in a Suspense, because React waits 300 ms to
  // replace a fallback, even an empty one.
  const [CanvasShell, setCanvasShell] = useState<CanvasShell | null>(null);
  const wantsCanvasShell =
    loaded && !loadError && !isManagerWindow && !oldWindow && !workspace?.shareView;
  useEffect(() => {
    if (wantsCanvasShell) void loadCanvasShell().then((shell) => setCanvasShell(() => shell));
  }, [wantsCanvasShell]);

  if (!loaded) return null;
  if (loadError) {
    const loadDetailsText = errorDetails([
      ["Error", REGISTRY_READ_FAILURE_TITLE],
      ["Detail", loadError.message],
      ["Cause", loadError.cause],
      ["Platform", bridge().platform],
    ]);
    return (
      <StandaloneNotices>
        <div className="relative flex h-screen flex-col items-center justify-center gap-2 bg-bg px-8 text-center">
          <RegistryErrorTitlebar />
          <span className="text-sm font-semibold text-ink">{REGISTRY_READ_FAILURE_TITLE}</span>
          <span className="max-w-lg text-xs leading-relaxed text-muted">{loadError.message}</span>
          <span className="max-w-lg text-xs text-subtle">
            {loadError.newer ? REGISTRY_NEWER_NEXT : REGISTRY_READ_RETRY_NEXT}
          </span>
          {loadError.newer ? null : <RegistryRetryButton retry={retryRegistryRead} />}
          <button
            type="button"
            aria-expanded={loadDetailsOpen}
            onClick={() => setLoadDetailsOpen((open) => !open)}
            className="mt-1 flex items-center gap-1 rounded text-[12px] text-subtle transition-colors hover:text-ink"
          >
            <ChevronRight
              size={12}
              strokeWidth={1.9}
              aria-hidden
              className={`transition-transform duration-100 ${loadDetailsOpen ? "rotate-90" : ""}`}
            />
            {loadDetailsOpen ? "Hide technical details" : "Show technical details"}
          </button>
          {loadDetailsOpen ? (
            <section
              aria-label="Technical details"
              className="w-full max-w-md rounded-lg border border-line bg-panel text-left"
            >
              <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
                <span className="dohc-section-label">Technical details</span>
                <CopyButton label="Copy" pinName iconOnly getText={() => loadDetailsText} />
              </div>
              <pre className="m-0 select-text cursor-text whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-[12px] leading-snug text-ink">
                {loadDetailsText}
              </pre>
            </section>
          ) : null}
        </div>
      </StandaloneNotices>
    );
  }
  if (isManagerWindow) {
    // The manager window: pick a workspace and it opens in its own window,
    // then this one closes. Nothing else ever renders here.
    return (
      <WorkspacePathOpenFailures.Provider value={pathOpenFailures}>
        <Suspense fallback={null}>
          <WorkspaceManager
            workspaces={workspaces}
            current={null}
            handoffStatus={shareHandoffStatus}
            onDismissShareHandoff={dismissShareHandoff}
            onShareHandoffOpened={dismissShareHandoff}
            onForgot={refreshWorkspaceRegistry}
            onOpenWorkspace={(next) =>
              bridge()
                .openWorkspaceWindow({ workspaceId: next.workspaceId })
                .then(() => bridge().closeThisWindow())
            }
          />
        </Suspense>
      </WorkspacePathOpenFailures.Provider>
    );
  }
  function openWorkspace(next: Workspace, target?: NoticeTarget | "first-canvas") {
    setWorkspaces((known) =>
      known.some((entry) => entry.workspaceId === next.workspaceId) ? known : [...known, next],
    );
    setActivation(
      target === undefined
        ? null
        : { id: ++activationSeq.current, workspaceId: next.workspaceId, target },
    );
    setWorkspace(next);
  }
  const handleActivationHandled = (id: number) => {
    setActivation((current) => (current?.id === id ? null : current));
  };
  const activeActivation =
    workspace && activation?.workspaceId === workspace.workspaceId
      ? { id: activation.id, target: activation.target }
      : undefined;
  const linksOverlay = (
    /* A link must leave the current guest and its unsent inputs mounted. */
    <ServerLinkDialog
      serverUrl={connectServerUrl}
      onShown={connectServerShown}
      defer={shareHandoffStatus.status !== "idle"}
    >
      {shareHandoffStatus.status !== "idle" ? (
        <Overlay
          onClose={dismissShareHandoff}
          panelProps={dialogPanel(
            "invitation" in shareHandoffStatus && shareHandoffStatus.invitation
              ? "Open a canvas"
              : "Open a share",
          )}
        >
          <ShareHandoffSurface
            status={shareHandoffStatus}
            onBack={dismissShareHandoff}
            onOpened={dismissShareHandoff}
            ownWorkspace={workspaces.some((candidate) => candidate.shareView === undefined)}
            onWorkspaceReady={openWorkspace}
          />
        </Overlay>
      ) : null}
    </ServerLinkDialog>
  );
  // The reaction owner stays mounted across first run and every workspace
  // switch, so a return finds its writes still in order.
  return (
    <WorkspacePathOpenFailures.Provider value={pathOpenFailures}>
      <ReactionStoreProvider workspaceId={workspace?.workspaceId ?? null}>
        <PendingSendsProvider workspaceId={workspace?.workspaceId ?? null}>
          {!workspace ? (
            <>
              <CanvasFirstRun
                onWorkspaceCreated={(next) => openWorkspace(next, "first-canvas")}
                onWorkspaceReady={openWorkspace}
                userSettings={userSettings}
                onUserSettingsChange={acceptUserSettings}
              />
              {linksOverlay}
            </>
          ) : oldWindow ? (
            <StandaloneNotices>
              <div className="relative">
                <RegistryErrorTitlebar />
                <OldWindowScreen workspace={workspace} oldWindow={oldWindow} />
              </div>
              {linksOverlay}
            </StandaloneNotices>
          ) : workspace.shareView?.updatingAccess ? (
            <StandaloneNotices>
              <UpdatingAccess key={workspace.workspaceId} workspace={workspace} />
              {linksOverlay}
            </StandaloneNotices>
          ) : workspace.shareView ? (
            <Suspense fallback={null}>
              <SharedWorkspaceView
                workspace={workspace}
                workspaces={workspaces}
                refreshWorkspaceRegistry={refreshWorkspaceRegistry}
                onSwitchWorkspace={openWorkspace}
                activation={
                  activeActivation && activeActivation.target !== "first-canvas"
                    ? { id: activeActivation.id, target: activeActivation.target }
                    : undefined
                }
                onActivationHandled={handleActivationHandled}
              />
              {linksOverlay}
            </Suspense>
          ) : workspace.joinBootstrapPending ? (
            <StandaloneNotices>
              <UnfinishedDownload onWorkspaceReady={openWorkspace} />
            </StandaloneNotices>
          ) : workspace.mode !== "local-first" ? (
            <StandaloneNotices>
              <div className="relative">
                <RegistryErrorTitlebar />
                <UnsupportedMode workspace={workspace} />
              </div>
              {linksOverlay}
            </StandaloneNotices>
          ) : CanvasShell ? (
            <>
              <CanvasShell
                workspace={workspace}
                workspaces={workspaces}
                settings={userSettings}
                onUserSettingsChange={acceptUserSettings}
                accountDeletion={accountDeletion.deletion}
                sentNotices={sentNotices}
                refreshWorkspaceRegistry={refreshWorkspaceRegistry}
                onSwitchWorkspace={openWorkspace}
                activation={activeActivation}
                onActivationHandled={handleActivationHandled}
              />
              {linksOverlay}
            </>
          ) : null}
          {accountDeletion.dialog}
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspacePathOpenFailures.Provider>
  );
}
