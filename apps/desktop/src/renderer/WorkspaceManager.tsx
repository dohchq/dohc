import { DohcMark } from "@dohc/brand";
import {
  ArrowLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  Laptop,
  Link,
  Link2,
  MoreHorizontal,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopUserSettingsResult, ShareHandoffStatus } from "../ipc/bridgeContract";
import type { NoticeTarget } from "../notices/noticeTarget";
import type { PrivacySettings } from "../settings/userSettings";
import { bridge } from "./bridge";
import type { Workspace } from "./DesktopWorkspaceShell";
import { CloudLogin } from "./CloudLogin";
import { JoinSyncedWorkspace } from "./JoinSyncedWorkspace";
import { dialogPanel, Overlay } from "./Overlay";
import { displayPath, NewWorkspaceCard, openExistingFolder } from "./NewWorkspaceCard";
import { OpenSharedView } from "./OpenSharedView";
import { ShareHandoffSurface } from "./ShareHandoffSurface";
import { ReportsPrivacyDialog } from "./settings/ReportsPrivacyDialog";
import { ConnectionNotices, useConnectionNotices } from "./shell/connectionNotices";
import { reportInstallationFailure } from "./shell/installationNotices";
import { useKeptTyping } from "./shell/useKeptTyping";
import { useCrashReport } from "./shell/useCrashReport";
import { useStandaloneReportsNotice } from "./shell/useReportsNotice";
import { ShellErrorReporter } from "./shell/useShellError";
import { useWorkspacePathOpenFailures } from "./shell/workspacePathOpenFailures";
import { useMenuCommandsWithoutWorkspace } from "./appMenuCommands";
import { JoinedWorkspaceMark, Titlebar, workspaceName } from "./Titlebar";
import { TitlebarUpdateButton, useDesktopUpdate, useUpdateFailureNotices } from "./UpdateButton";
import { ipcErrorMessage } from "./ipcError";
import { REMOVE_FAILED, RemoveFromListDialog } from "./RemoveFromListDialog";
import { GhostButton, IconButton, ROW_PRESS } from "./ui/controls";
import { Menu } from "./ui/Menu";
import { PendingStateAt } from "./ui/PendingState";
import { usePendingPhase } from "./ui/useShownAfter";
import { removalFacts } from "./workspaceRemoval";
import { PathLine } from "./ui/PathLine";
import { PageLandscape } from "./workbench/StartTileArt";
import { useCommitOnRelease } from "./workbench/useCommitOnRelease";
import { useRequestSequence } from "./useRequestSequence";
import { revealInFileManagerLabel } from "../workspaces/explorerMenu";

// The workspace manager. It is the first-run screen and the "manage
// workspaces" screen in one: with nothing registered it is only the routes
// on the right; with workspaces, the list on the left is the switcher, each
// row showing the name and the path the dropdown cannot fit. Nothing new to
// learn between the two states.

function RouteButton(props: {
  icon: LucideIcon;
  label: string;
  detail: string;
  testId?: string;
  onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <button
      type="button"
      aria-label={props.label}
      aria-description={props.detail}
      data-testid={props.testId}
      onClick={props.onClick}
      className={`group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left @min-[42rem]:py-3 transition-colors hover:bg-hover ${ROW_PRESS}`}
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-bg text-muted group-hover:text-ink">
        <Icon size={17} strokeWidth={1.8} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-ink">{props.label}</span>
        <span className="mt-0.5 block text-[12px] text-muted">{props.detail}</span>
      </span>
      <ChevronRight size={14} aria-hidden className="shrink-0 text-subtle group-hover:text-ink" />
    </button>
  );
}

export function openedLabel(thenMs: number, nowMs = Date.now()): string {
  const minutes = Math.floor(Math.max(0, nowMs - thenMs) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(thenMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// Most recently opened first; never-stamped rows keep registry order at the end.
export function byRecency(workspaces: readonly Workspace[]): Workspace[] {
  return [...workspaces].sort((a, b) => (b.lastOpenedAt ?? -1) - (a.lastOpenedAt ?? -1));
}

const LIST_WIDTH_KEY = "dohc.workspace-manager.list-width";
const LIST_MIN_WIDTH = 220;
const LIST_MAX_WIDTH = 560;
const LIST_DEFAULT_WIDTH = 320;
const KEYBOARD_RESIZE_STEP = 16;

function clampListWidth(width: number): number {
  if (!Number.isFinite(width)) return LIST_DEFAULT_WIDTH;
  return Math.min(LIST_MAX_WIDTH, Math.max(LIST_MIN_WIDTH, Math.round(width)));
}

function readListWidth(): number {
  try {
    const stored = window.localStorage.getItem(LIST_WIDTH_KEY);
    return stored === null ? LIST_DEFAULT_WIDTH : clampListWidth(Number(stored));
  } catch {
    return LIST_DEFAULT_WIDTH;
  }
}

function writeListWidth(width: number): void {
  try {
    window.localStorage.setItem(LIST_WIDTH_KEY, String(width));
  } catch {
    // The width is a convenience; storage refusal must not break the manager.
  }
}

const ROW_MENU_WIDTH = 176;
const LIST_REFRESH = "workspace-list:refresh";

function reportCutOffPrivacySave(
  change: {
    settings: DesktopUserSettingsResult["settings"];
    base: DesktopUserSettingsResult["settings"];
  },
  cause: unknown,
): void {
  reportInstallationFailure({
    message: ipcErrorMessage(cause, "dohc could not save your settings."),
    cause,
    serverUrl: null,
    retry: () => {
      void bridge()
        .setUserSettings(change)
        .catch((next: unknown) => reportCutOffPrivacySave(change, next));
      return true;
    },
  });
}
type RemovalDialog = { workspace: Workspace; busy: boolean; error: string | null };
const ROW_ACTIONS = ["open", "reveal", "remove"] as const;
type RowAction = (typeof ROW_ACTIONS)[number];
const rowIdentity = (action: RowAction, workspaceId: string) =>
  `workspace-row:${action}:${workspaceId}`;

function WorkspaceRow(props: {
  workspace: Workspace;
  current: boolean;
  opening: boolean;
  onOpen: () => void;
  onReveal: () => void;
  onRemove: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const label = `More for ${workspaceName(props.workspace)}`;
  const opening = usePendingPhase(props.opening);

  return (
    <li
      data-testid="workspace-manager-row"
      data-workspace-id={props.workspace.workspaceId}
      className={`dohc-row-open group flex items-center gap-2 rounded-lg px-3 py-2.5 transition-colors ${
        props.current ? "bg-selected font-medium" : ""
      }`}
    >
      {props.workspace.kind === "shared" || props.workspace.shareView ? (
        <Link2 size={14} aria-hidden className="shrink-0 text-subtle" />
      ) : (
        <Folder size={14} aria-hidden className="shrink-0 text-subtle" />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <button
          type="button"
          title={displayPath(props.workspace.rootPath)}
          onClick={props.onOpen}
          className={`dohc-row-open-target flex min-w-0 items-center gap-1.5 text-left text-[13px] font-medium leading-5 text-ink ${props.opening ? "after:cursor-wait" : ""}`}
        >
          <span className="truncate">{workspaceName(props.workspace)}</span>
          {props.workspace.shareView?.membership ? <JoinedWorkspaceMark /> : null}
        </button>
        {opening === "quiet" ? (
          <PathLine
            path={displayPath(props.workspace.rootPath)}
            className="text-[12px] leading-4 text-subtle"
          />
        ) : (
          <PendingStateAt
            label="Opening…"
            stalled="Its window has not finished loading."
            phase={opening}
            className="flex flex-col [animation-delay:0ms]!"
          />
        )}
      </div>
      {/* One slot at the end: when it was last opened at rest, the row menu
          on hover, focus, or while open. Nothing else moves. */}
      <div className="relative grid size-7 shrink-0 place-items-center">
        {props.workspace.lastOpenedAt !== undefined ? (
          <time
            dateTime={new Date(props.workspace.lastOpenedAt).toISOString()}
            className={`pointer-events-none col-start-1 row-start-1 text-[12px] tabular-nums text-subtle transition-opacity ${
              menuOpen ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0"
            }`}
          >
            {openedLabel(props.workspace.lastOpenedAt)}
          </time>
        ) : null}
        <Menu
          label={label}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          width={ROW_MENU_WIDTH}
          trigger={(trigger) => (
            <IconButton
              {...trigger}
              aria-label={label}
              title={label}
              className={`col-start-1 row-start-1 ${
                menuOpen
                  ? "text-ink"
                  : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
              }`}
            >
              <MoreHorizontal size={14} aria-hidden />
            </IconButton>
          )}
          items={[
            {
              id: "reveal",
              label: revealInFileManagerLabel(window.dohcDesktop?.platform),
              onSelect: props.onReveal,
            },
            { id: "remove", label: "Remove from list", onSelect: props.onRemove },
          ]}
        />
      </div>
    </li>
  );
}

export function WorkspaceManager(props: {
  workspaces: Workspace[];
  // The workspace open behind the manager, when there is one. Back returns
  // to it; removing it from the list drops to whatever remains.
  current: Workspace | null;
  userSettings?: DesktopUserSettingsResult | null;
  onUserSettingsChange?: (result: DesktopUserSettingsResult) => void;
  // May reject: the manager stays open and a toast says why.
  // `island`: Create and play made it.
  onOpenWorkspace: (workspace: Workspace, island?: true) => void | Promise<void>;
  onForgot: () => Promise<unknown>;
  handoffStatus?: ShareHandoffStatus;
  onDismissShareHandoff?: () => void;
  onShareHandoffOpened?: () => void;
  connectServerUrl?: string | null;
  onConnectServerShown?: () => void;
}) {
  const [joining, setJoining] = useState(false);
  const [connectingTo, setConnectingTo] = useState<string | null>(null);
  const [openingShare, setOpeningShare] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [pendingPrivacy, setPendingPrivacy] = useState<Partial<PrivacySettings>>({});
  const [removing, setRemovingState] = useState<RemovalDialog | null>(null);
  const [opening, setOpening] = useState<readonly string[]>([]);
  // Written only with the state, so two requests in one turn see each other
  // whenever React renders.
  const removingRef = useRef<RemovalDialog | null>(null);
  const setRemoving = (next: RemovalDialog | null) => {
    removingRef.current = next;
    setRemovingState(next);
  };
  // The manager owns connection notices rather than the route that raised
  // them: a route change unmounts the panel, and the failure has to survive
  // it along with the way to try again.
  const connectionNotices = useConnectionNotices();
  const keptTyping = useKeptTyping(connectionNotices);
  const crashReportNotice = useCrashReport(connectionNotices);
  const committedSettingsRef = useRef(props.userSettings ?? null);
  const broadcastSettingsRef = useRef<DesktopUserSettingsResult | null>(null);
  const inFlightPrivacyRef = useRef<Partial<PrivacySettings>>({});
  const queuedPrivacyRef = useRef<Partial<PrivacySettings>>({});
  const savingPrivacyRef = useRef(false);
  const mountedRef = useRef(true);
  const onUserSettingsChangeRef = useRef(props.onUserSettingsChange);
  onUserSettingsChangeRef.current = props.onUserSettingsChange;
  useEffect(() => {
    if (!savingPrivacyRef.current) {
      committedSettingsRef.current = props.userSettings ?? null;
      broadcastSettingsRef.current = null;
    } else if (props.userSettings && props.userSettings !== committedSettingsRef.current) {
      broadcastSettingsRef.current = props.userSettings;
    }
  }, [props.userSettings]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const committedPrivacy = props.userSettings?.settings.privacy ?? null;
  const committedUsage = committedPrivacy?.usageReports;
  const committedErrors = committedPrivacy?.errorReports;
  const pendingUsage = pendingPrivacy.usageReports;
  const pendingErrors = pendingPrivacy.errorReports;
  const effectivePrivacy = useMemo<PrivacySettings | null>(
    () =>
      committedUsage === undefined || committedErrors === undefined
        ? null
        : {
            usageReports: pendingUsage ?? committedUsage,
            errorReports: pendingErrors ?? committedErrors,
          },
    [committedUsage, committedErrors, pendingUsage, pendingErrors],
  );
  const { showReportsNotice: pushReportsNotice, reportsNotice } = connectionNotices;
  const reportsNoticeShown = useStandaloneReportsNotice({
    enabled: props.userSettings !== undefined,
    privacy: committedPrivacy,
    notice: reportsNotice,
    show: (reports) => pushReportsNotice(reports, () => setPrivacyOpen(true)),
  });
  const enqueuePrivacyPatch = useCallback(
    (patch: Partial<PrivacySettings>) => {
      const keys = Object.keys(patch) as Array<keyof PrivacySettings>;
      if (keys.length === 0) return;
      queuedPrivacyRef.current = { ...queuedPrivacyRef.current, ...patch };
      if (mountedRef.current) {
        setPendingPrivacy({ ...inFlightPrivacyRef.current, ...queuedPrivacyRef.current });
      }
      if (savingPrivacyRef.current) return;
      savingPrivacyRef.current = true;
      void (async () => {
        try {
          while (Object.keys(queuedPrivacyRef.current).length > 0) {
            const current = committedSettingsRef.current;
            if (!current) {
              queuedPrivacyRef.current = {};
              inFlightPrivacyRef.current = {};
              if (mountedRef.current) setPendingPrivacy({});
              return;
            }
            const batch = queuedPrivacyRef.current;
            queuedPrivacyRef.current = {};
            inFlightPrivacyRef.current = batch;
            const batchKeys = Object.keys(batch) as Array<keyof PrivacySettings>;
            const nextPrivacy: PrivacySettings = { ...current.settings.privacy, ...batch };
            const change = {
              settings: { ...current.settings, privacy: nextPrivacy },
              base: current.settings,
            };
            try {
              const saved = await bridge().setUserSettings(change);
              committedSettingsRef.current = saved;
              broadcastSettingsRef.current = null;
              inFlightPrivacyRef.current = {};
              const nextPending = { ...queuedPrivacyRef.current };
              if (mountedRef.current) {
                onUserSettingsChangeRef.current?.(saved);
                for (const key of batchKeys) {
                  connectionNotices.clearIdentity(`first-run-privacy:${key}`);
                }
                setPendingPrivacy(nextPending);
              }
            } catch (cause) {
              if (broadcastSettingsRef.current) {
                committedSettingsRef.current = broadcastSettingsRef.current;
                broadcastSettingsRef.current = null;
              }
              inFlightPrivacyRef.current = {};
              const nextPending = { ...queuedPrivacyRef.current };
              if (mountedRef.current) {
                setPendingPrivacy(nextPending);
                for (const key of batchKeys) {
                  const value = batch[key];
                  if (value === undefined) continue;
                  const retryPatch: Partial<PrivacySettings> = { [key]: value };
                  connectionNotices.reportError(
                    "dohc could not save your settings.",
                    cause,
                    () => enqueuePrivacyPatch(retryPatch),
                    undefined,
                    `first-run-privacy:${key}`,
                  );
                }
              } else {
                reportCutOffPrivacySave(change, cause);
              }
            }
          }
        } finally {
          if (broadcastSettingsRef.current) {
            committedSettingsRef.current = broadcastSettingsRef.current;
            broadcastSettingsRef.current = null;
          }
          inFlightPrivacyRef.current = {};
          savingPrivacyRef.current = false;
        }
      })();
    },
    [connectionNotices.clearIdentity, connectionNotices.reportError],
  );
  const savePrivacy = useCallback(
    (nextPrivacy: PrivacySettings) => {
      if (!effectivePrivacy) return;
      const patch: Partial<PrivacySettings> = {};
      if (nextPrivacy.usageReports !== effectivePrivacy.usageReports) {
        patch.usageReports = nextPrivacy.usageReports;
      }
      if (nextPrivacy.errorReports !== effectivePrivacy.errorReports) {
        patch.errorReports = nextPrivacy.errorReports;
      }
      enqueuePrivacyPatch(patch);
    },
    [effectivePrivacy, enqueuePrivacyPatch],
  );
  const openNoticeTarget = useCallback((target: NoticeTarget) => {
    if (target.to === "privacy-settings") setPrivacyOpen(true);
    return Promise.resolve(null);
  }, []);
  // A folder the command line or the OS asked for that did not open.
  useWorkspacePathOpenFailures(null, connectionNotices.reportFailure);
  const update = useDesktopUpdate(connectionNotices.reportFailure);
  const { clearKind } = connectionNotices;
  const clearUpdateFailure = useCallback(() => clearKind("update"), [clearKind]);
  useUpdateFailureNotices(update, "", connectionNotices.reportFailure, clearUpdateFailure);
  // Without the workspace shell, the manager answers the menu commands that
  // need no workspace. Open workspace asks for a folder, as Open folder does.
  useMenuCommandsWithoutWorkspace(
    connectionNotices.reportError,
    update.run,
    () => void openExisting(),
  );
  // The address a failed attempt used, put back when a notice's Try again
  // reopens the route it came from.
  const [retryServerUrl, setRetryServerUrl] = useState("");
  const handoffStatus = props.handoffStatus ?? { status: "idle" as const };
  const hasWorkspaces = props.workspaces.length > 0;
  const workspaces = useMemo(() => byRecency(props.workspaces), [props.workspaces]);
  const [listWidth, setListWidth] = useState(readListWidth);
  // Offered only where local apps run; null until the answer arrives. A
  // failed read leaves it out.
  const [islandOffered, setIslandOffered] = useState<boolean | null>(null);
  // On by default only for someone with no workspace yet, settled once.
  const [islandFirst] = useState(props.workspaces.length === 0);
  useEffect(() => {
    let current = true;
    void bridge()
      .workshopIslandOffered({})
      .then((offered) => current && setIslandOffered(offered))
      .catch(() => current && setIslandOffered(false));
    return () => {
      current = false;
    };
  }, []);
  const asideRef = useRef<HTMLElement | null>(null);
  const dragLeft = useRef<number | null>(null);
  const resize = useCommitOnRelease((width: number) => {
    setListWidth(width);
    writeListWidth(width);
  });
  const width = resize.previewValue ?? listWidth;

  useEffect(() => {
    if (handoffStatus.status === "idle") return;
    setJoining(false);
    setOpeningShare(false);
  }, [handoffStatus.status]);

  const { connectServerUrl, onConnectServerShown } = props;
  const routeConnects = joining || openingShare || handoffStatus.status !== "idle";
  useEffect(() => {
    if (!connectServerUrl || routeConnects) return;
    onConnectServerShown?.();
    setConnectingTo((open) => open ?? connectServerUrl);
  }, [connectServerUrl, onConnectServerShown, routeConnects]);

  const currentWorkspace = props.current;
  const openCurrentRef = useRef<() => void>(() => undefined);
  openCurrentRef.current = () => {
    if (currentWorkspace) void open(currentWorkspace);
  };
  useEffect(() => {
    if (
      !currentWorkspace ||
      joining ||
      openingShare ||
      privacyOpen ||
      handoffStatus.status !== "idle" ||
      removing !== null
    )
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.documentElement.dataset.menuOpen !== undefined) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
        )
      ) {
        return;
      }
      event.preventDefault();
      openCurrentRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentWorkspace, handoffStatus.status, joining, openingShare, privacyOpen, removing]);

  // A failed row action is a toast and a Notices row with Try again: the list
  // stays as it was, so the row is still there to act on. Each failure has an
  // identity, so a repeat replaces its row and a later success takes it back.
  const { reportError, clearIdentity } = connectionNotices;
  // A retry that returns false started nothing, so its failure stays listed.
  const reportRowError = (
    action: RowAction,
    workspaceId: string,
    fallback: string,
    cause: unknown,
    retry: () => void | false,
  ) => reportError(fallback, cause, retry, undefined, rowIdentity(action, workspaceId));
  // The removed row is gone, so none of its failures has anything to retry.
  const clearRow = (workspaceId: string) => {
    for (const action of ROW_ACTIONS) clearIdentity(rowIdentity(action, workspaceId));
  };
  // A retry reads the list as it is now: the row may have gone, or gained
  // something the removal has to ask about.
  const listRefresh = useRequestSequence();
  const workspacesRef = useRef(props.workspaces);
  workspacesRef.current = props.workspaces;

  async function open(workspace: Workspace, island?: true) {
    setOpening((ids) => [...ids, workspace.workspaceId]);
    try {
      await props.onOpenWorkspace(workspace, island);
      clearIdentity(rowIdentity("open", workspace.workspaceId));
    } catch (cause) {
      reportRowError(
        "open",
        workspace.workspaceId,
        "dohc could not open this workspace.",
        cause,
        () => void open(workspace),
      );
    } finally {
      setOpening((ids) => ids.toSpliced(ids.indexOf(workspace.workspaceId), 1));
    }
  }

  async function openExisting() {
    const workspace = await openExistingFolder((cause, folder) =>
      connectionNotices.reportOpenFolderFailure(cause, folder, () => void openExisting()),
    );
    if (workspace) await open(workspace);
  }

  async function reveal(workspace: Workspace) {
    try {
      await bridge().revealWorkspaceFolder({ workspaceId: workspace.workspaceId });
      clearIdentity(rowIdentity("reveal", workspace.workspaceId));
    } catch (cause) {
      reportRowError(
        "reveal",
        workspace.workspaceId,
        "dohc could not show this workspace's folder.",
        cause,
        () => void reveal(workspace),
      );
    }
  }

  // The row leaves the list, which is the result in view, so success says
  // nothing.
  async function removeFromList(workspace: Workspace) {
    const { workspaceId } = workspace;
    try {
      await bridge().forgetWorkspace({ workspaceId });
    } catch (cause) {
      reportRowError("remove", workspaceId, REMOVE_FAILED, cause, () => {
        const current = workspacesRef.current.find((row) => row.workspaceId === workspaceId);
        if (!current) {
          clearIdentity(rowIdentity("remove", workspaceId));
          return undefined;
        }
        // Blocked by another row's open dialog: false keeps this failure listed.
        return requestRemoval(current) ? undefined : false;
      });
      return;
    }
    clearRow(workspaceId);
    await refreshAfterRemoval();
  }

  // The removal already worked, so trying again only refreshes the list.
  // Only the newest refresh reports, so an older one can't undo its result.
  async function refreshAfterRemoval() {
    const token = listRefresh.next();
    try {
      await props.onForgot();
      if (listRefresh.isCurrent(token)) clearIdentity(LIST_REFRESH);
    } catch (cause) {
      if (!listRefresh.isCurrent(token)) return;
      reportError(
        "dohc could not refresh the workspace list.",
        cause,
        () => void refreshAfterRemoval(),
        undefined,
        LIST_REFRESH,
      );
    }
  }

  // A row that holds more than its place asks first and says what goes. An
  // open dialog stays as it is, and the request says it started nothing.
  function requestRemoval(workspace: Workspace): boolean {
    if (removalFacts(workspace).length === 0) {
      void removeFromList(workspace);
      return true;
    }
    if (removingRef.current) return false;
    setRemoving({ workspace, busy: false, error: null });
    return true;
  }

  async function confirmRemoval(workspace: Workspace) {
    setRemoving({ workspace, busy: true, error: null });
    try {
      await bridge().forgetWorkspace({ workspaceId: workspace.workspaceId });
    } catch (cause) {
      setRemoving({ workspace, busy: false, error: ipcErrorMessage(cause, REMOVE_FAILED) });
      return;
    }
    clearRow(workspace.workspaceId);
    setRemoving(null);
    await refreshAfterRemoval();
  }

  const onWorkspaceReady = (workspace: Workspace, island?: true) => void open(workspace, island);
  // Where Try again goes when the panel that failed is gone. A handoff is
  // driven from outside the manager, so its retry lands on the share route,
  // which is the same connect step the user was on.
  function reopen(route: "join" | "share") {
    return (serverUrl: string | null) => {
      setRetryServerUrl(serverUrl ?? "");
      setJoining(route === "join");
      setOpeningShare(route === "share");
    };
  }
  function leaveRoute() {
    setRetryServerUrl("");
    setJoining(false);
    setOpeningShare(false);
  }
  const routes =
    handoffStatus.status !== "idle" ? (
      <ShareHandoffSurface
        status={handoffStatus}
        onWorkspaceReady={onWorkspaceReady}
        onBack={() => props.onDismissShareHandoff?.()}
        onOpened={() => props.onShareHandoffOpened?.()}
        ownWorkspace={props.workspaces.some((candidate) => candidate.shareView === undefined)}
        onConnectionError={connectionNotices.reporter(reopen("share"))}
        initialServerUrl={retryServerUrl}
      />
    ) : joining ? (
      <JoinSyncedWorkspace
        onWorkspaceReady={onWorkspaceReady}
        onBack={leaveRoute}
        onConnectionError={connectionNotices.reporter(reopen("join"))}
        initialServerUrl={retryServerUrl}
      />
    ) : openingShare ? (
      <OpenSharedView
        onWorkspaceReady={onWorkspaceReady}
        onBack={leaveRoute}
        onConnectionError={connectionNotices.reporter(reopen("share"))}
        initialServerUrl={retryServerUrl}
      />
    ) : (
      <div className="flex w-full max-w-105 flex-col items-center gap-4 @min-[42rem]:max-w-[50rem] @min-[42rem]:flex-row @min-[42rem]:gap-6 @min-[50rem]:gap-14">
        <div className="flex w-full max-w-105 shrink-0 flex-col gap-4 @min-[42rem]:w-[58%]">
          <div className="flex flex-col gap-1.5">
            <h1 className="font-serif text-3xl tracking-tight">Create a workspace</h1>
            <p className="text-[13px] leading-5 text-muted text-balance">
              Keep pages, lists and apps in one folder on this computer. No account needed.
            </p>
          </div>
          <NewWorkspaceCard
            onWorkspaceReady={onWorkspaceReady}
            islandOffered={islandOffered}
            islandFirst={islandFirst}
          />
        </div>
        <div className="flex w-full min-w-0 flex-col border-t border-line pt-5 @min-[42rem]:border-t-0 @min-[42rem]:pt-0">
          <h2 className="mb-2 px-3 font-serif text-2xl tracking-tight">Open a workspace</h2>
          <RouteButton
            icon={FolderOpen}
            label="Open folder"
            detail="Work with files on this computer."
            onClick={() => void openExisting()}
          />
          <RouteButton
            icon={Link}
            label="Open a share"
            detail="Open files someone shared with you."
            testId="first-run-open-share"
            onClick={() => setOpeningShare(true)}
          />
          <RouteButton
            icon={Laptop}
            label="Join a synced workspace"
            detail="Continue from another device."
            testId="first-run-join-synced"
            onClick={() => setJoining(true)}
          />
        </div>
      </div>
    );

  return (
    <div
      data-testid="workspace-manager"
      className="app-chrome flex h-screen flex-col bg-bg text-ink"
    >
      {/* Frameless window: without the drag strip it could not be moved. */}
      <Titlebar update={<TitlebarUpdateButton update={update} />} />
      <div className="flex min-h-0 flex-1">
        {hasWorkspaces ? (
          <aside
            ref={asideRef}
            data-testid="workspace-manager-list"
            className="relative flex shrink-0 flex-col border-r border-line bg-panel"
            style={{ width }}
          >
            <div className="flex h-11 items-center gap-2 px-4">
              <span className="text-[13px] font-semibold text-ink">Workspaces</span>
              {props.current ? (
                <GhostButton
                  data-testid="workspace-manager-back"
                  onClick={() => void open(props.current!)}
                  className="ml-auto"
                >
                  <ArrowLeft size={14} aria-hidden />
                  Back
                </GhostButton>
              ) : null}
            </div>
            <ul className="m-0 flex list-none flex-col gap-0.5 overflow-y-auto px-2 pb-2">
              {workspaces.map((workspace) => (
                <WorkspaceRow
                  key={workspace.workspaceId}
                  workspace={workspace}
                  current={workspace.workspaceId === props.current?.workspaceId}
                  opening={opening.includes(workspace.workspaceId)}
                  onOpen={() => void open(workspace)}
                  onReveal={() => void reveal(workspace)}
                  onRemove={() => requestRemoval(workspace)}
                />
              ))}
            </ul>
            <div
              data-testid="workspace-manager-list-resize"
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize workspace list"
              aria-valuemin={LIST_MIN_WIDTH}
              aria-valuemax={LIST_MAX_WIDTH}
              aria-valuenow={width}
              onKeyDown={(event) => {
                const next =
                  event.key === "ArrowLeft"
                    ? clampListWidth(width - KEYBOARD_RESIZE_STEP)
                    : event.key === "ArrowRight"
                      ? clampListWidth(width + KEYBOARD_RESIZE_STEP)
                      : event.key === "Home"
                        ? LIST_MIN_WIDTH
                        : event.key === "End"
                          ? LIST_MAX_WIDTH
                          : null;
                if (next === null) return;
                event.preventDefault();
                setListWidth(next);
                writeListWidth(next);
              }}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                dragLeft.current = asideRef.current?.getBoundingClientRect().left ?? 0;
                resize.begin(event.pointerId, width);
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (dragLeft.current === null || !resize.isActive(event.pointerId)) return;
                resize.update(
                  event.pointerId,
                  clampListWidth(event.clientX - dragLeft.current),
                  event.buttons,
                );
              }}
              onPointerUp={(event) => resize.commit(event.pointerId)}
              onPointerCancel={(event) => resize.commit(event.pointerId)}
              onLostPointerCapture={(event) => resize.commit(event.pointerId)}
              onDoubleClick={() => {
                setListWidth(LIST_DEFAULT_WIDTH);
                writeListWidth(LIST_DEFAULT_WIDTH);
              }}
              className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize bg-transparent transition-colors hover:bg-line/80 keyboard:focus-visible:bg-focus"
            />
          </aside>
        ) : null}
        <div className="dohc-paper-grid relative @container flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-6 py-8">
          {!hasWorkspaces && !routeConnects ? (
            <div
              aria-hidden
              className="pointer-events-none absolute bottom-0 right-0 hidden h-[clamp(0px,50vh-15rem,14rem)] w-[60%] opacity-75 @min-[42rem]:block"
            >
              <PageLandscape />
            </div>
          ) : null}
          <div
            className={`relative m-auto flex w-full flex-col items-center ${routeConnects ? "max-w-105" : ""}`}
          >
            {routeConnects ? <DohcMark size={32} className="mb-8 text-ink" /> : null}
            {routes}
          </div>
        </div>
      </div>
      {connectingTo !== null ? (
        <Overlay onClose={() => setConnectingTo(null)} panelProps={dialogPanel("Sync and sharing")}>
          <CloudLogin
            initialServerUrl={connectingTo}
            onClose={() => setConnectingTo(null)}
            onConnected={() => setConnectingTo(null)}
            onConnectionError={connectionNotices.reporter((serverUrl) =>
              setConnectingTo(serverUrl ?? ""),
            )}
          />
        </Overlay>
      ) : null}
      {removing ? (
        <RemoveFromListDialog
          workspace={removing.workspace}
          busy={removing.busy}
          error={removing.error}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void confirmRemoval(removing.workspace)}
        />
      ) : null}
      {privacyOpen && effectivePrivacy ? (
        <ShellErrorReporter.Provider value={connectionNotices.reportFailure}>
          <ReportsPrivacyDialog
            privacy={effectivePrivacy}
            onChange={savePrivacy}
            onError={(message, cause) => connectionNotices.reportError(message, cause, null)}
            onClose={() => setPrivacyOpen(false)}
          />
        </ShellErrorReporter.Provider>
      ) : null}
      <ConnectionNotices
        notices={connectionNotices.notices}
        reportFailure={connectionNotices.reportFailure}
        onRetry={connectionNotices.retryNotice}
        onAction={connectionNotices.runNoticeAction}
        onHide={connectionNotices.hideNotice}
        onDismiss={connectionNotices.dismissNotice}
        onShown={reportsNoticeShown}
        onOpenTarget={openNoticeTarget}
        {...crashReportNotice}
        keptTyping={keptTyping.keptTyping}
        onDismissKeptTyping={keptTyping.dismiss}
      />
    </div>
  );
}
