import type { App, BrowserWindow, Dialog, Menu, WebContents } from "electron";
import type {
  AgentColorChangedEvent,
  DesktopUserSettingsResult,
  MenuCommand,
  WorkspaceSummary,
} from "../ipc/bridgeContract";
import { CHANNELS, type EditHistoryCommand } from "../ipc/channels";
import { createWorkspaceWindowRegistry } from "../quitGuard";
import { buildMenuTemplate, EVERY_CREATE_OFFER, type CreateOffers } from "./applicationMenu";
import { resolvePersistedZoomApplication } from "./windowZoom";
import { focusShareHandoffWindow, focusShareHandoffWindowWhenReady } from "../shareHandoffIngress";
import type { createMainWindow as createMainWindowImplementation } from "./createMainWindow";
import type { ZoomStep } from "../settings/userSettings";
import type { readCachedUserSettingsFile as readSettings } from "../settings/userSettingsStore";
import type { RendererWorkspaceSessionOwner } from "./rendererWorkspaceSessionOwner";
import { whenRendererReady } from "./openPathFailureTarget";

interface DesktopWindowsDependencies {
  app: Pick<
    App,
    | "isReady"
    | "isPackaged"
    | "getVersion"
    | "clearRecentDocuments"
    | "addRecentDocument"
    | "setUserTasks"
    | "setAboutPanelOptions"
  >;
  Menu: Pick<typeof Menu, "setApplicationMenu" | "buildFromTemplate">;
  dialog: Pick<Dialog, "showErrorBox" | "showMessageBox">;
  process: Pick<NodeJS.Process, "platform" | "execPath" | "argv">;
  workspaceSummaries(): WorkspaceSummary[];
  currentUpdateState(): { canInstall?: boolean };
  // The window with focus, if dohc has one.
  focusedWindow(): BrowserWindow | null;
  // The page with focus: a window's own, or a view inside it such as an app's.
  focusedWebContents(): WebContents | null;
  // What a workspace offers to create and import, from the rule its write
  // handlers ask (`workspaceCreateOffers`).
  createOffersFor(workspaceId: string): CreateOffers;
  stateDir(): string;
  readCachedUserSettingsFile: typeof readSettings;
  // One zoom step through the settings file owner, which saves it and puts it
  // into effect.
  stepWindowZoom(step: ZoomStep): Promise<unknown>;
  createMainWindow: typeof createMainWindowImplementation;
  // Handed to every renderer window's preload (such as the alpha-build flag).
  preloadArguments?: readonly string[];
  afterRendererCrashLoop?: () => void;
  readonly rendererWorkspaceSessions: Pick<
    RendererWorkspaceSessionOwner<WebContents>,
    "current" | "currentDocumentId" | "retireForReload" | "retireAfterCrash"
  >;
  // A workspace window that finishes loading during a pending exit round
  // joins it; one that closes leaves it.
  /** A window that closes, crashes or loads another page holds no version change back. */
  readonly versionRounds?: { join(windowId: number, workspaceId: null): void };
  readonly exitRounds?: {
    enroll(window: BrowserWindow): void;
    remove(participantId: number): void;
  };
}

function lastOpenedWorkspaceId(workspaces: WorkspaceSummary[]): string | undefined {
  let latest: WorkspaceSummary | undefined;
  for (const workspace of workspaces) {
    if (
      workspace.lastOpenedAt !== undefined &&
      workspace.lastOpenedAt > (latest?.lastOpenedAt ?? -1)
    ) {
      latest = workspace;
    }
  }
  return latest?.workspaceId;
}

export function createDesktopWindows(dependencies: DesktopWindowsDependencies) {
  const {
    app,
    Menu,
    dialog,
    process,
    workspaceSummaries,
    currentUpdateState,
    stateDir,
    readCachedUserSettingsFile,
    createMainWindow,
  } = dependencies;

  let applicationMenuCanInstallUpdate: boolean | null = null;
  type MenuOffers = CreateOffers & { workspaceOpen: boolean };
  let applicationMenuCreateOffers: MenuOffers | null = null;

  function nativeWorkspaceSummaries(): WorkspaceSummary[] {
    try {
      return workspaceSummaries();
    } catch {
      // Native recent surfaces are convenience only. The renderer still gets the
      // strict registry parse and shows the refusal screen for malformed state.
      return [];
    }
  }

  const preferredWorkspaceIds = new WeakMap<WebContents, string>();
  let lastActivatedWorkspaceId: string | null = null;

  function setPreferredWorkspaceId(workspaceId: string, sender: WebContents): void {
    preferredWorkspaceIds.set(sender, workspaceId);
    lastActivatedWorkspaceId = workspaceId;
  }

  // A window with no workspace of its own yet opens the workspace opened
  // last, so the first window of a launch returns to where dohc quit.
  function prioritizePreferredWorkspace(
    workspaces: WorkspaceSummary[],
    sender: WebContents,
  ): WorkspaceSummary[] {
    const preferredWorkspaceId =
      preferredWorkspaceIds.get(sender) ?? lastOpenedWorkspaceId(workspaces);
    if (!preferredWorkspaceId) return workspaces;
    const index = workspaces.findIndex(
      (workspace) => workspace.workspaceId === preferredWorkspaceId,
    );
    if (index <= 0) return workspaces;
    return [workspaces[index], ...workspaces.slice(0, index), ...workspaces.slice(index + 1)];
  }

  // The windows that RUN the workspace renderer. Not every BrowserWindow does:
  // the PDF export creates a hidden, preload-less one, and asking IT about
  // set-aside drafts would answer nothing. Tracked at
  // creation instead of guessed from getAllWindows().
  const workspaceWindows = createWorkspaceWindowRegistry<BrowserWindow>(
    (window) => window.isDestroyed(),
    // A closing window's webContents is destroyed before the window is.
    (window) => window.webContents.isDestroyed() || window.webContents.isCrashed(),
  );
  // The last zoom level any path applied (mutation, settings save, or the
  // persisted read). The bootstrap seeds it from the cached settings read
  // before the first window exists, so every window — including the first of
  // a launch — starts at the right scale before any show(). Null only until
  // that seed lands, which precedes every window creation.
  let knownZoomLevel: number | null = null;

  // Every window that renders dohc chrome follows the app zoom and hears
  // settings changes: workspace windows and the manager. The hidden PDF
  // export window is neither, so it keeps its own zoom.
  const zoomedWindows = new Set<BrowserWindow>();
  function liveZoomedWindows(): BrowserWindow[] {
    return [...zoomedWindows].filter((window) => !window.isDestroyed());
  }

  function trackWorkspaceWindow(window: BrowserWindow): BrowserWindow {
    workspaceWindows.track(window);
    const contents = window.webContents;
    const participantId = contents.id;
    const leaveVersionRounds = () => dependencies.versionRounds?.join(participantId, null);
    contents.on("render-process-gone", leaveVersionRounds);
    // The page that joined is gone once another one is in its place.
    contents.on("did-navigate", leaveVersionRounds);
    window.on("closed", () => {
      preferredWorkspaceIds.delete(contents);
      workspaceWindows.forget(window);
      dependencies.exitRounds?.remove(participantId);
      leaveVersionRounds();
      // With no window left, a File click opens one, so its commands answer.
      refreshApplicationMenuOffers();
    });
    // A window joins a pending round the moment it is tracked, so a
    // decision made before it existed never covers it. Its renderer cannot
    // answer until it loads; the round asks again then.
    dependencies.exitRounds?.enroll(window);
    window.webContents.on("did-finish-load", () => {
      if (!window.isDestroyed()) dependencies.exitRounds?.enroll(window);
    });
    return followAppZoom(window);
  }

  function followAppZoom(window: BrowserWindow): BrowserWindow {
    zoomedWindows.add(window);
    window.on("closed", () => zoomedWindows.delete(window));
    // The persisted zoom level is a window property main owns, set
    // synchronously at creation — before any show() on either creation path —
    // so no visible frame paints at 100% and then jumps. The async read below
    // is the reconcile backstop (a settings save can land mid-launch);
    // best-effort — a fresh install has only the default.
    if (knownZoomLevel !== null) {
      window.webContents.setZoomLevel(knownZoomLevel);
    }
    const persistedZoom = readCachedUserSettingsFile(stateDir())
      .then(({ settings }) => settings.appearance.zoomLevel)
      .catch(() => null);
    const applyPersistedZoom = () => {
      void persistedZoom.then((zoomLevel) => {
        const application = resolvePersistedZoomApplication(zoomLevel, knownZoomLevel);
        if (application === null) return;
        if ("applyEverywhere" in application) {
          // Every window opened before the read resolved takes the level.
          applyZoomLevelToWindows(application.applyEverywhere);
        } else if (!window.isDestroyed()) {
          window.webContents.setZoomLevel(application.applyToWindow);
        }
      });
    };
    window.once("ready-to-show", applyPersistedZoom);
    window.webContents.once("did-finish-load", applyPersistedZoom);
    return window;
  }
  function liveWorkspaceWindow(): BrowserWindow | undefined {
    return workspaceWindows.live();
  }

  // Where a menu command or an opened file lands: the focused window when it
  // shows dohc, else a workspace window, else the manager. Never the hidden
  // export window, which shows nothing.
  function targetWindow(window: BrowserWindow | undefined): BrowserWindow | undefined {
    if (window && showsNotices(window)) return window;
    return (
      liveWorkspaceWindow() ??
      (managerWindow && !managerWindow.isDestroyed() ? managerWindow : undefined)
    );
  }

  // Activation opens a workspace in a window that runs the workspace
  // renderer. The manager and the hidden export window cannot, so with none
  // live a new workspace window is created and activated once it loads.
  function sendWorkspaceActivated(
    window: BrowserWindow | undefined,
    workspace: WorkspaceSummary,
    onTarget?: (window: BrowserWindow) => void,
  ): Promise<BrowserWindow> {
    const target =
      window && workspaceWindows.allLive().includes(window) ? window : liveWorkspaceWindow();
    if (target) {
      setPreferredWorkspaceId(workspace.workspaceId, target.webContents);
      onTarget?.(target);
      target.webContents.send(CHANNELS.workspaceActivated, workspace);
      focusShareHandoffWindow(target);
      return Promise.resolve(target);
    }
    return openWorkspaceInWindow(workspace, () => false, onTarget);
  }

  function reportActivationFailure(workspace: WorkspaceSummary, error: unknown): void {
    console.error(`[desktop] could not open ${workspace.rootPath}:`, error);
    dialog.showErrorBox(
      "dohc could not open this workspace",
      `dohc could not open ${workspace.rootPath}. Open it again from the workspace manager.`,
    );
  }

  function quoteWindowsArg(value: string): string {
    let quoted = '"';
    let backslashes = 0;
    for (const char of value) {
      if (char === "\\") {
        backslashes += 1;
      } else if (char === '"') {
        quoted += "\\".repeat(backslashes * 2 + 1);
        quoted += char;
        backslashes = 0;
      } else {
        quoted += "\\".repeat(backslashes);
        quoted += char;
        backslashes = 0;
      }
    }
    quoted += "\\".repeat(backslashes * 2);
    quoted += '"';
    return quoted;
  }

  // Tracked workspace windows only, never getAllWindows(): a hidden utility
  // window (the PDF export renderer) must keep its own zoom, or an export
  // mid-render would change layout with the user's keystroke.
  function applyZoomLevelToWindows(zoomLevel: number): void {
    knownZoomLevel = zoomLevel;
    for (const window of liveZoomedWindows()) {
      window.webContents.setZoomLevel(zoomLevel);
    }
  }

  function broadcastUserSettings(result: DesktopUserSettingsResult): void {
    for (const window of liveZoomedWindows()) {
      window.webContents.send(CHANNELS.userSettingsChanged, result);
    }
  }

  function broadcastAgentColor(event: AgentColorChangedEvent): void {
    for (const window of liveZoomedWindows()) {
      if (
        dependencies.rendererWorkspaceSessions.current(window.webContents)?.workspaceId ===
        event.workspaceId
      ) {
        window.webContents.send(CHANNELS.agentColorChanged, event);
      }
    }
  }

  // Menu commands for a window whose renderer has not loaded, in the order
  // they were chosen. A message sent before the preload runs is lost.
  const loadingMenuCommands = new Map<BrowserWindow, MenuCommand[]>();

  // macOS keeps dohc running with no window open, so a menu command may open
  // one. A loading window takes its commands in order once it loads; the
  // preload then holds them until the window listens.
  function sendMenuCommand(window: BrowserWindow | undefined, command: MenuCommand): void {
    let target = targetWindow(window);
    if (!target) {
      target = createWorkspaceWindow();
      focusShareHandoffWindowWhenReady(target);
    }
    const queued = loadingMenuCommands.get(target);
    if (queued) {
      queued.push(command);
      return;
    }
    if (target.webContents.getURL() && !target.webContents.isLoadingMainFrame()) {
      target.webContents.send(CHANNELS.menuCommand, command);
      return;
    }
    const loading = target;
    const commands = [command];
    loadingMenuCommands.set(loading, commands);
    void whenRendererReady(loading).then((ready) => {
      loadingMenuCommands.delete(loading);
      if (!ready) return;
      for (const next of commands) loading.webContents.send(CHANNELS.menuCommand, next);
    });
  }

  // A window that renders dohc chrome offers Undo and Redo to its focused
  // surface first. Any other page, such as an app's view, undoes as Chromium
  // does, in its focused frame.
  function editHistory(command: EditHistoryCommand): void {
    const focused = dependencies.focusedWebContents();
    if (!focused || focused.isDestroyed()) return;
    if (liveZoomedWindows().some((window) => window.webContents === focused))
      focused.send(CHANNELS.editHistory, command);
    else if (command === "undo") focused.undo();
    else focused.redo();
  }

  // The offers of the workspace in the window a File click reaches. A window
  // without one (first run, Manage workspaces) answers only the commands that
  // need none. With no window, a click opens one, which may restore a workspace.
  function targetCreateOffers(): MenuOffers {
    const target = targetWindow(dependencies.focusedWindow() ?? undefined);
    if (!target || target.webContents.isDestroyed())
      return { ...EVERY_CREATE_OFFER, workspaceOpen: true };
    const workspaceId = dependencies.rendererWorkspaceSessions.current(
      target.webContents,
    )?.workspaceId;
    return workspaceId
      ? { ...dependencies.createOffersFor(workspaceId), workspaceOpen: true }
      : { ...EVERY_CREATE_OFFER, workspaceOpen: false };
  }

  // Focus moved, or a level, role, account or open workspace may have
  // changed: rebuild the menu only when File's offers did.
  function refreshApplicationMenuOffers(): void {
    if (!app.isReady()) return;
    const offers = targetCreateOffers();
    const applied = applicationMenuCreateOffers;
    if (
      applied &&
      applied.write === offers.write &&
      applied.folder === offers.folder &&
      applied.collection === offers.collection &&
      applied.workspaceOpen === offers.workspaceOpen
    )
      return;
    refreshApplicationMenu();
  }

  function refreshApplicationMenu(): void {
    if (!app.isReady()) return;
    const canInstallUpdate = currentUpdateState().canInstall === true;
    applicationMenuCanInstallUpdate = canInstallUpdate;
    const createOffers = targetCreateOffers();
    applicationMenuCreateOffers = createOffers;
    // Without these, an unpackaged About panel names Electron, and a packaged
    // one adds the bundle's build number after the version.
    if (process.platform === "darwin") {
      app.setAboutPanelOptions({
        applicationName: "dohc",
        applicationVersion: app.getVersion(),
        version: "",
      });
    }
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMenuTemplate({
          isDev: !app.isPackaged,
          platform: process.platform,
          recentWorkspaces: nativeWorkspaceSummaries(),
          canInstallUpdate,
          createOffers,
          workspaceOpen: createOffers.workspaceOpen,
          sendCommand: sendMenuCommand,
          editHistory,
          stepZoom: (step) => {
            void dependencies.stepWindowZoom(step).catch((error) => {
              console.error("[desktop] window zoom:", error);
              // The accelerator path has no renderer surface to answer on (the
              // palette and Settings show their own errors), so the refusal —
              // e.g. an unreadable settings file, named with its way out —
              // must reach the user here.
              dialog.showErrorBox(
                "dohc could not change the window zoom",
                error instanceof Error ? error.message : "dohc could not change the window zoom.",
              );
            });
          },
          openRecentWorkspace: (window, workspace) => {
            void sendWorkspaceActivated(window, workspace).catch((error: unknown) =>
              reportActivationFailure(workspace, error),
            );
            refreshNativeWorkspaceSurfaces();
          },
          showAbout: () => {
            void dialog.showMessageBox({
              title: "About dohc",
              message: "dohc",
              detail: `Version ${app.getVersion()}\nYour workspace is a folder.`,
            });
          },
        }),
      ),
    );
  }

  let appliedNativeWorkspaceRoots: readonly string[] | null = null;

  function refreshNativeWorkspaceSurfaces(): void {
    if (!app.isReady()) return;
    if (process.argv.includes("--dohc-isolated-test")) {
      refreshApplicationMenu();
      return;
    }
    const roots = nativeWorkspaceSummaries().map((workspace) => workspace.rootPath);
    try {
      if (
        appliedNativeWorkspaceRoots?.length === roots.length &&
        roots.every((root, index) => root === appliedNativeWorkspaceRoots?.[index])
      )
        return;

      // A partial refresh invalidates the previous list even if we later return to it.
      appliedNativeWorkspaceRoots = null;
      let recentDocumentsApplied = true;
      try {
        app.clearRecentDocuments();
        for (const root of [...roots].reverse()) {
          app.addRecentDocument(root);
        }
      } catch {
        // Linux and some dev shells do not expose native recent-document storage.
        recentDocumentsApplied = false;
      }
      const userTasksApplied =
        process.platform !== "win32" ||
        app.setUserTasks(
          roots.slice(0, 10).map((root) => ({
            program: process.execPath,
            arguments: `--open-workspace ${quoteWindowsArg(root)}`,
            iconPath: process.execPath,
            iconIndex: 0,
            title: `Open ${root.split(/[\\/]/).filter(Boolean).at(-1) ?? "workspace"}`,
            description: root,
          })),
        );
      if (recentDocumentsApplied && userTasksApplied) {
        appliedNativeWorkspaceRoots = roots;
      }
    } finally {
      refreshApplicationMenu();
    }
  }

  async function prepareForRendererReload(
    sender: WebContents,
    rendererDocumentId: string,
  ): Promise<boolean> {
    // `openWorkspace` records the active workspace before awaiting watcher
    // startup. Re-prioritize that sender's workspace so its replacement renderer
    // boots back into the same place, while closing every main-owned resource
    // the crashed renderer cannot clean up itself.
    const activeWorkspaceId =
      dependencies.rendererWorkspaceSessions.current(sender)?.workspaceId ??
      preferredWorkspaceIds.get(sender);
    // retireForReload invalidates the lease before returning its promise. The
    // outgoing document cannot admit fresh work while these owners drain.
    const accepted = await dependencies.rendererWorkspaceSessions.retireForReload(
      sender,
      rendererDocumentId,
    );
    if (accepted && activeWorkspaceId && !sender.isDestroyed()) {
      setPreferredWorkspaceId(activeWorkspaceId, sender);
    }
    return accepted;
  }

  async function prepareAfterRendererCrash(sender: WebContents): Promise<void> {
    const activeWorkspaceId =
      dependencies.rendererWorkspaceSessions.current(sender)?.workspaceId ??
      preferredWorkspaceIds.get(sender);
    if (activeWorkspaceId) setPreferredWorkspaceId(activeWorkspaceId, sender);
    await dependencies.rendererWorkspaceSessions.retireAfterCrash(sender);
  }

  // One manager window at a time. It is not a workspace window: it never
  // joins workspaceWindows, so quit and zoom logic ignore it.
  let managerWindow: BrowserWindow | null = null;
  function showOrCreateManagerWindow(): BrowserWindow {
    if (managerWindow && !managerWindow.isDestroyed()) {
      focusShareHandoffWindow(managerWindow);
      return managerWindow;
    }
    const window = followAppZoom(
      createMainWindow({
        beforeRendererReload: prepareAfterRendererCrash,
        currentRendererDocumentId: (sender) =>
          dependencies.rendererWorkspaceSessions.currentDocumentId(sender),
        prepareForRendererReload,
        afterRendererCrashLoop: dependencies.afterRendererCrashLoop,
        role: "manager",
        preloadArguments: dependencies.preloadArguments,
      }),
    );
    window.on("closed", () => {
      if (managerWindow === window) managerWindow = null;
      refreshApplicationMenuOffers();
    });
    managerWindow = window;
    return window;
  }

  // A window whose renderer shows Notices: a live workspace window, or the
  // manager. Never the hidden export window.
  function showsNotices(window: BrowserWindow): boolean {
    return (
      workspaceWindows.allLive().includes(window) ||
      (window === managerWindow && !window.isDestroyed())
    );
  }

  function createWorkspaceWindow(
    workspaceId: string | null = lastActivatedWorkspaceId,
  ): BrowserWindow {
    const window = trackWorkspaceWindow(
      createMainWindow({
        beforeRendererReload: prepareAfterRendererCrash,
        currentRendererDocumentId: (sender) =>
          dependencies.rendererWorkspaceSessions.currentDocumentId(sender),
        prepareForRendererReload,
        afterRendererCrashLoop: dependencies.afterRendererCrashLoop,
        preloadArguments: dependencies.preloadArguments,
      }),
    );
    if (workspaceId) setPreferredWorkspaceId(workspaceId, window.webContents);
    return window;
  }

  // Resolves once the renderer can receive activation; rejects when the
  // window closes or its main frame fails to load. Listeners come off on
  // every path.
  function whenRendererLoaded(window: BrowserWindow): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const contents = window.webContents;
      const settle = (outcome: () => void) => {
        contents.off("did-finish-load", onLoad);
        contents.off("did-fail-load", onFail);
        window.off("closed", onClosed);
        outcome();
      };
      const onLoad = () => settle(resolve);
      const onClosed = () =>
        settle(() => reject(new Error("The window closed before it finished loading.")));
      const onFail = (
        _event: unknown,
        errorCode: number,
        errorDescription: string,
        _validatedUrl: string,
        isMainFrame: boolean,
      ) => {
        // ERR_ABORTED is superseded by another navigation.
        if (!isMainFrame || errorCode === -3) return;
        settle(() =>
          reject(new Error(`The window failed to load (${errorCode} ${errorDescription}).`)),
        );
      };
      contents.on("did-finish-load", onLoad);
      contents.on("did-fail-load", onFail);
      window.on("closed", onClosed);
    });
  }

  // Opens in flight, keyed by workspace: a second request for the same
  // workspace joins the first instead of creating a second window. Sending
  // activation does not end the open: the renderer still has to receive it
  // and open its session, and a request in that gap must find the same
  // window. So the entry outlives activation and is checked on each open
  // against the window's real session: it stands while the window is live
  // and has no session yet, and retires once the window shows this
  // workspace (the caller's lookup finds it), shows another, or closes.
  const pendingOpens = new Map<
    string,
    { window: BrowserWindow; opening: Promise<BrowserWindow> }
  >();

  function pendingOpenFor(
    workspaceId: string,
  ): { window: BrowserWindow; opening: Promise<BrowserWindow> } | null {
    const pending = pendingOpens.get(workspaceId);
    if (!pending) return null;
    const session = dependencies.rendererWorkspaceSessions.current(pending.window.webContents);
    if (pending.window.isDestroyed() || session !== undefined) {
      pendingOpens.delete(workspaceId);
      return null;
    }
    return pending;
  }

  // A window for one workspace. Reuses a live window already showing it;
  // otherwise creates one and activates the workspace in it once loaded.
  function openWorkspaceInWindow(
    workspace: WorkspaceSummary,
    isShowing: (window: BrowserWindow) => boolean,
    onTarget?: (window: BrowserWindow) => void,
  ): Promise<BrowserWindow> {
    const existing = workspaceWindows.allLive().find(isShowing);
    if (existing) {
      onTarget?.(existing);
      focusShareHandoffWindow(existing);
      return Promise.resolve(existing);
    }
    const pending = pendingOpenFor(workspace.workspaceId);
    if (pending) {
      onTarget?.(pending.window);
      return pending.opening.then((window) => {
        focusShareHandoffWindow(window);
        return window;
      });
    }
    const window = createWorkspaceWindow(workspace.workspaceId);
    onTarget?.(window);
    const entry = {
      window,
      opening: (async () => {
        try {
          await whenRendererLoaded(window);
        } catch (error) {
          if (!window.isDestroyed()) window.destroy();
          throw error;
        }
        window.webContents.send(CHANNELS.workspaceActivated, workspace);
        focusShareHandoffWindow(window);
        return window;
      })(),
    };
    pendingOpens.set(workspace.workspaceId, entry);
    const release = () => {
      if (pendingOpens.get(workspace.workspaceId) === entry) {
        pendingOpens.delete(workspace.workspaceId);
      }
    };
    window.on("closed", release);
    // The caller owns the rejection; a failed open frees the slot at once.
    void entry.opening.catch(release);
    return entry.opening;
  }

  // The window a handoff or tray click should land in: a workspace window,
  // never the manager or the hidden export window. Creates one when none
  // is live.
  async function showOrCreateMainWindow(): Promise<BrowserWindow> {
    const existing = liveWorkspaceWindow();
    if (existing) {
      focusShareHandoffWindow(existing);
      return existing;
    }
    const window = createWorkspaceWindow();
    focusShareHandoffWindowWhenReady(window);
    return window;
  }

  return {
    workspaceWindows,
    prioritizePreferredWorkspace,
    trackWorkspaceWindow,
    liveWorkspaceWindow,
    targetWindow,
    sendWorkspaceActivated,
    reportActivationFailure,
    applyZoomLevelToWindows,
    broadcastUserSettings,
    broadcastAgentColor,
    refreshApplicationMenu,
    refreshApplicationMenuOffers,
    refreshNativeWorkspaceSurfaces,
    prepareForRendererReload,
    prepareAfterRendererCrash,
    showOrCreateMainWindow,
    showOrCreateManagerWindow,
    showsNotices,
    openWorkspaceInWindow,
    get applicationMenuCanInstallUpdate(): boolean | null {
      return applicationMenuCanInstallUpdate;
    },
    setPreferredWorkspaceId,
    seedZoomLevel(zoomLevel: number): void {
      knownZoomLevel ??= zoomLevel;
    },
  };
}
