import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  screen,
  session,
  type Input,
  type IpcMainInvokeEvent,
  type WebContents,
  type WebPreferences,
} from "electron";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import {
  APP_PREVIEW_VISITORS,
  APP_VIEW_LIMIT,
  appViewLimitError,
  type AppData,
  type AppViewEvent,
  type AppViewRequest,
  type AppViewResult,
} from "../ipc/bridgeContract";
import { AppInspectionError } from "../ipc/errorWords";
import { CHANNELS } from "../ipc/channels";
import {
  startAppNetworkGuard,
  type AppNetworkConnect,
  type AppNetworkLookup,
} from "../security/appNetworkGuard";
import { isInside } from "../security/pathContainment";
import { canvasNumberInput } from "../shortcuts/canvasNumberKey";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import {
  LocalAppNeedsApprovalError,
  type AppLaunchActions,
  type LocalAppLaunchSession,
} from "../workspaces/localAppLaunch";
import type { AppAskAgentAnswer } from "../workspaces/appAskAgent";
import type { receivedCanvasApp } from "../workspaces/receivedCanvasApp";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import { showMessageBox } from "./messageBox";
import { registerWebviewKind, webviewCount, webviewLimit } from "./webviewGate";

type ColorScheme = "light" | "dark";
export const LIVE_RELOAD_UNAVAILABLE =
  "Live reload works only for Main in your own personal workspace without other editors.";
// One partition per app: every launch is on 127.0.0.1, so apps sharing one would share its cache and cookies.
export function appViewPartition(
  workspaceId: string,
  appRoot: string,
  versionId: string,
  visitor = false,
): string {
  const parts = versionId === "main" ? [workspaceId, appRoot] : [workspaceId, appRoot, versionId];
  return `dohc-app:${createHash("sha256")
    .update(JSON.stringify(visitor ? { visitor: true, parts } : parts))
    .digest("hex")
    .slice(0, 32)}`;
}

export function appViewExternalUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "0.0.0.0" ||
      /^127(\.\d+){3}$/.test(host) ||
      host === "[::1]" ||
      host === "[::]" ||
      host === "[::ffff:0:0]" ||
      /^\[::(ffff:)?7f[0-9a-f]{2}:/.test(host)
    )
      return null;
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

// Like Chromium's popup blocker: a link leaves dohc only within 5 s of a real press in the app, once per press.
const EXTERNAL_LINK_ACTIVATION_MS = 5_000;
const ACTIVATING_INPUT = new Set(["mouseDown", "keyDown", "touchEnd", "gestureTap"]);
const NOT_A_PRESS = new Set(["Escape", "Control", "Shift", "Alt", "Meta", "AltGraph"]);

/** The workspace path of a file in the app's own folder, or null for any path that could leave it. */
export function appFilePath(appRoot: string, path: string): string | null {
  const segments = path.split("/");
  if (
    path.length > 1024 ||
    /[\\:\0]/.test(path) ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return null;
  const joined = `${appRoot}/${path}`;
  return isShareablePath(joined) ? joined : null;
}

/** Whether a workspace path is a file inside the app's folder once links and junctions resolve. */
export async function appFileInside(
  rootPath: string,
  appRoot: string,
  path: string,
): Promise<boolean> {
  try {
    const [folder, file] = await Promise.all([
      realpath(join(rootPath, appRoot)),
      realpath(join(rootPath, path)),
    ]);
    return isInside(folder, file) && (await lstat(file)).isFile();
  } catch {
    return false;
  }
}

export function appViewLaunchUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      url.port !== "" &&
      !url.username &&
      !url.password &&
      url.pathname === "/bootstrap" &&
      !url.search &&
      /^#[A-Za-z0-9_-]{43}$/.test(url.hash)
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

export function appViewNavigationAllowed(raw: string, mainFrame: boolean, origin: string): boolean {
  if (!mainFrame) return raw === "about:srcdoc" || raw === "about:blank";
  try {
    const url = new URL(raw);
    return (
      url.origin === origin &&
      !url.username &&
      !url.password &&
      url.pathname === "/bootstrap" &&
      !url.search
    );
  } catch {
    return false;
  }
}

type Shortcut = Extract<AppViewEvent, { kind: "shortcut" }>;
export function appViewShortcut(
  input: Pick<
    Input,
    "type" | "key" | "code" | "control" | "shift" | "alt" | "meta" | "isAutoRepeat" | "isComposing"
  >,
  platform: string = process.platform,
): Omit<Shortcut, "viewId" | "kind"> | null {
  if (input.type !== "keyDown" || input.isComposing) return null;
  if (["BrowserBack", "BrowserForward"].includes(input.key))
    return {
      key: input.key === "BrowserBack" ? "ArrowLeft" : "ArrowRight",
      code: input.key === "BrowserBack" ? "ArrowLeft" : "ArrowRight",
      ctrlKey: false,
      shiftKey: false,
      altKey: true,
      metaKey: false,
    };
  const key = {
    key: input.key,
    code: input.code,
    ctrlKey: input.control,
    shiftKey: input.shift,
    altKey: input.alt,
    metaKey: input.meta,
  };
  const shell = matchesShortcut(key, "command-palette", platform);
  const bare = !input.control && !input.meta && !input.alt && !input.shift;
  const primary =
    !input.alt &&
    (platform === "darwin" ? input.meta && !input.control : input.control && !input.meta);
  const reload = input.key.toLowerCase() === "r" && !input.shift && primary;
  const inspector = input.key.toLowerCase() === "i" && input.shift && primary;
  const history =
    platform !== "darwin" &&
    ["ArrowLeft", "ArrowRight"].includes(input.key) &&
    input.alt &&
    !input.control &&
    !input.meta &&
    !input.shift;
  return shell ||
    (bare && ["F5", "F6"].includes(input.key)) ||
    reload ||
    inspector ||
    history ||
    canvasNumberInput(input, platform) !== null
    ? key
    : null;
}

interface AppViewOperation<Workspace> {
  workspace: Workspace;
  signal: AbortSignal;
  assertCurrent(): void;
}
/** Live reload in one tab: what its last build read, and the source it runs once a build replaced the approved one. */
interface Live {
  inputs: Set<string>;
  revision?: string;
  remoteChangesBaseline?: number;
  remoteDirty?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  again: boolean;
}
export type LiveBaseline =
  | { kind: "ready"; remoteChanges: number; inputs: readonly string[] }
  | { kind: "needs-review"; latch?: boolean; inputs?: readonly string[] }
  | { kind: "build" };
export type LiveLaunch =
  | {
      kind: "launched";
      launch: LocalAppLaunchSession;
      sourceRevision?: string;
      remoteChanges?: number;
    }
  | { kind: "unchanged"; remoteChanges?: number }
  | { kind: "needs-review"; latch?: boolean };
const LIVE_RELOAD_DEBOUNCE_MS = 300;
interface Entry {
  owner: WebContents;
  workspaceId: string;
  appRoot: string;
  viewId: string;
  canvasPlacementId?: string;
  agentId?: string;
  publicationId: string;
  partition: string;
  colorScheme: ColorScheme;
  // The owner's Main app on a Canvas widget.
  ownerMain: boolean;
  received: boolean;
  temporary?: boolean;
  autoUpdate?: boolean;
  interacted?: boolean;
  // The session a live reload last moved the tab to. Only its reads and writes are on screen.
  session?: symbol;
  initial?: Live;
  visitorSessionId?: string;
  launch?: LocalAppLaunchSession;
  actions?: AppLaunchActions;
  live?: Live;
  enablingLive?: { promise: Promise<void>; cancelled: boolean };
  baselinePending?: { all: boolean; paths: Set<string> };
  guest?: WebContents;
  lastPress?: number;
  // The last press, when it was a pointer, Enter or Space. Arrow keys in a game don't message an agent.
  lastAskPress?: number;
  attached: boolean;
  closed: boolean;
  closing?: Promise<void>;
  themeUpdate?: Promise<void>;
  // The debugger sessions of the guest's child frames. The app's frame runs in its own process.
  frames: Set<string>;
  removeLifetime(): void;
}
const issuedByOwner = new Map<number, Map<string, Entry>>();

// Electron's native mouse hook omits wheel events. Keep this listener and
// its binding in an isolated world, out of the app's JavaScript environment.
// An ordinary scroll stays in the app and reports only that it happened, at most every 50 ms.
const wheelWorld = "dohc-canvas-wheel";
const wheelBinding = "__dohcCanvasWheel";
async function listenForCanvasZoom(guest: WebContents, sessionId?: string) {
  const send = (method: string, params = {}) =>
    guest.debugger.sendCommand(method, params, sessionId);
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Runtime.addBinding", { name: wheelBinding, executionContextName: wheelWorld });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    worldName: wheelWorld,
    runImmediately: true,
    source: `let told = -50;
    addEventListener("wheel", event => {
      if (!event.isTrusted) return;
      if (!(event.ctrlKey || event.metaKey)) {
        if (event.timeStamp - told < 50) return;
        told = event.timeStamp;
        return void ${wheelBinding}("");
      }
      if (!event.deltaY) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1;
      ${wheelBinding}([event.screenX, event.screenY, event.deltaY * unit].join(","));
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true, passive: false });`,
  });
}

export function hardenAppSession(
  isolated: Electron.Session,
  onDownload?: (item: Electron.DownloadItem, contents: WebContents | undefined) => void,
): void {
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.setDevicePermissionHandler(() => false);
  isolated.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  isolated.on("will-download", (_event, item, contents) => {
    try {
      onDownload?.(item, contents);
    } finally {
      item.cancel();
    }
  });
}

export function appViewGuestPreferences(
  partition: string,
  packaged: boolean,
): WebPreferences & { transparent: true; disablePopups: false } {
  return {
    partition,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    devTools: !packaged,
    spellcheck: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    transparent: true,
    disablePopups: false,
  };
}

type HistoryShortcut = Omit<Extract<AppViewEvent, { kind: "shortcut" }>, "kind" | "viewId">;
/** The mouse's back and forward buttons over a focused guest reach the canvas as Alt+Left and Alt+Right. */
export function forwardHistoryButtons(
  window: BrowserWindow | null,
  send: (shortcut: HistoryShortcut) => boolean,
): void {
  window?.on("app-command", (event, command) => {
    if (command !== "browser-backward" && command !== "browser-forward") return;
    const key = command === "browser-backward" ? "ArrowLeft" : "ArrowRight";
    const shortcut = {
      key,
      code: key,
      ctrlKey: false,
      shiftKey: false,
      altKey: true,
      metaKey: false,
    };
    if (send(shortcut)) event.preventDefault();
  });
}

/** Where a canvas gesture over a guest lands in its window's canvas, or null while the window isn't focused. */
export function canvasInputPoint(
  owner: WebContents,
  mouse?: Pick<Electron.MouseInputEvent, "globalX" | "globalY">,
): { x: number; y: number } | null {
  const host = BrowserWindow.fromWebContents(owner);
  if (!host?.isFocused()) return null;
  // The guest may be in a child frame, transformed by the camera. Use the host's
  // coordinate system so crossing a guest edge during a pan doesn't jump.
  const point =
    mouse?.globalX !== undefined && mouse.globalY !== undefined
      ? { x: mouse.globalX, y: mouse.globalY }
      : screen.getCursorScreenPoint();
  const origin = host.getContentBounds();
  const scale = owner.getZoomFactor();
  return { x: (point.x - origin.x) / scale, y: (point.y - origin.y) / scale };
}

// The words a share link's page shows (services/share-web/src/appLaunch.ts).
const RECEIVED_APP_CRASHED = "This app stopped working. Tell the person who shared it with you.";

export function registerAppViews<Workspace extends { workspaceId: string }>(dependencies: {
  receivedApp?(
    operation: AppViewOperation<Workspace>,
    reference: string,
  ): ReturnType<typeof receivedCanvasApp>;
  temporaryApp?(
    operation: AppViewOperation<Workspace>,
    appRoot: string,
  ): Promise<{
    digest: string;
    launch(
      actions: Pick<AppLaunchActions, "onCrash" | "onNotice" | "onData">,
    ): Promise<LocalAppLaunchSession>;
  } | null>;
  activePublication(
    operation: AppViewOperation<Workspace>,
    appRoot: string,
    versionId: string | undefined,
  ): Promise<{
    publicationId: string;
    versionId: string;
    autoUpdate?: boolean;
    agent?: boolean;
    /** Visitors of a share link can sign in to the app, and it uses a Collection's actions. */
    signIn?: boolean;
  } | null>;
  askAgent?(
    workspace: Workspace,
    request: { appRoot: string; text: string | undefined; agentId?: string },
  ): Promise<AppAskAgentAnswer>;
  /** Whether the workspace path is a file inside the app's folder, symlinks resolved. */
  appFile?(workspace: Workspace, appRoot: string, path: string): Promise<boolean>;
  launch(
    operation: AppViewOperation<Workspace>,
    publicationId: string,
    actions: AppLaunchActions,
  ): Promise<LocalAppLaunchSession>;
  /** Whether the owner can turn on live reload for the app in this folder. */
  liveReloadAllowed?(workspace: Workspace, appRoot: string): boolean | Promise<boolean>;
  /** Establishes the initial approved baseline before live reload reports active on synced workspaces. */
  liveBaseline?(input: {
    workspaceId: string;
    appRoot: string;
    publicationId: string;
  }): Promise<LiveBaseline>;
  /** Releases isolated in-memory visitor preview state for a closed or exited preview session. */
  releaseVisitorPreview?(workspaceId: string, sessionId: string): void;
  /** Launches the approved app again, or with `build`, a build of its current source within what its approval allows. */
  liveLaunch?(input: {
    workspaceId: string;
    appRoot: string;
    publicationId: string;
    actions: AppLaunchActions;
    build: boolean;
    automatic: boolean;
    after: string | undefined;
    baselineRemoteChanges: number | undefined;
    previousInputs?: readonly string[] | undefined;
    onSelected(paths: readonly string[]): void;
  }): Promise<LiveLaunch>;
  /** Test builds only: a stand-in for DNS and for the connections the network guard opens. */
  network?: { lookup?: AppNetworkLookup; connect?: AppNetworkConnect };
}) {
  const partitions = new Map<string, Map<number, Entry>>();
  const visitorPartitions = new Set<string>();
  // Each partition's network guard, ready once its session sends every connection through it.
  const guarded = new Map<string, ReturnType<typeof startAppNetworkGuard>>();
  const pendingByView = new Map<string, Promise<AppViewResult>>();
  const pendingClosesByOwner = new Map<
    number,
    Set<{ viewId: string; promise: Promise<unknown> }>
  >();
  const emit = (entry: Entry, event: AppViewEvent) => {
    if (!entry.closed && !entry.owner.isDestroyed()) entry.owner.send(CHANNELS.appViewEvent, event);
  };
  const recentlyPressed = (entry: Entry) =>
    entry.lastPress !== undefined && Date.now() - entry.lastPress <= EXTERNAL_LINK_ACTIVATION_MS;
  const external = (entry: Entry, raw: string) => {
    if (entry.received || entry.temporary) return;
    const pressed = recentlyPressed(entry);
    entry.lastPress = undefined;
    const url = appViewExternalUrl(raw);
    if (url && pressed) emit(entry, { kind: "external-link", viewId: entry.viewId, url });
  };
  const close = (entry: Entry, keepVisitorSession = false): Promise<void> => {
    if (entry.closing) return entry.closing;
    entry.closed = true;
    clearTimeout(entry.live?.timer);
    entry.live = undefined;
    if (entry.enablingLive) entry.enablingLive.cancelled = true;
    entry.enablingLive = undefined;
    entry.baselinePending = undefined;
    if (!keepVisitorSession && entry.visitorSessionId) {
      const sessionId = entry.visitorSessionId;
      entry.visitorSessionId = undefined;
      dependencies.releaseVisitorPreview?.(entry.workspaceId, sessionId);
    }
    if (issuedByOwner.get(entry.owner.id)?.get(entry.viewId) === entry)
      issuedByOwner.get(entry.owner.id)?.delete(entry.viewId);
    if (entry.guest) partitions.get(entry.partition)?.delete(entry.guest.id);
    entry.removeLifetime();
    entry.closing = Promise.resolve().then(async () => {
      if (entry.guest && !entry.guest.isDestroyed()) {
        if (entry.guest.debugger.isAttached()) entry.guest.debugger.detach();
        entry.guest.close({ waitForBeforeUnload: false });
      }
      try {
        await entry.launch?.stop();
      } finally {
        if ((entry.received || entry.temporary) && entry.partition) {
          const guard = guarded.get(entry.partition);
          guarded.delete(entry.partition);
          partitions.delete(entry.partition);
          visitorPartitions.delete(entry.partition);
          await guard?.then(
            (active) => active.close(),
            () => {},
          );
          if (entry.temporary) {
            const isolated = session.fromPartition(entry.partition);
            await Promise.allSettled([
              isolated.closeAllConnections(),
              isolated.clearStorageData(),
              isolated.clearCache(),
            ]);
          }
        }
      }
    });
    return entry.closing;
  };
  const closeOwner = async (ownerId: number) => {
    await Promise.all(
      [...(issuedByOwner.get(ownerId)?.values() ?? [])].map((entry) => close(entry)),
    );
  };
  const ownerEntries = (owner: WebContents) => {
    let entries = issuedByOwner.get(owner.id);
    if (!entries) {
      entries = new Map();
      issuedByOwner.set(owner.id, entries);
      const ownerViews = entries;
      const retire = () => {
        void closeOwner(owner.id);
      };
      owner.on("did-start-navigation", (event) => {
        if (event.isMainFrame && !event.isSameDocument) retire();
      });
      owner.once("destroyed", () => {
        retire();
        issuedByOwner.delete(owner.id);
      });
      const window = BrowserWindow.fromWebContents(owner);
      window?.once("closed", retire);
      forwardHistoryButtons(window, (shortcut) => {
        const entry = [...ownerViews.values()].find(
          (candidate) => !candidate.closed && candidate.guest?.isFocused(),
        );
        if (entry) emit(entry, { kind: "shortcut", viewId: entry.viewId, ...shortcut });
        return !!entry;
      });
    }
    return entries;
  };
  const partitionEntries = (name: string) => {
    let entries = partitions.get(name);
    if (!entries) {
      entries = new Map();
      partitions.set(name, entries);
      const partitionViews = entries;
      const isolated = session.fromPartition(name);
      const denyInternet = visitorPartitions.has(name);
      hardenAppSession(isolated, (item, contents) => {
        const filename = item.getFilename();
        const entry = contents && partitionViews.get(contents.id);
        if (entry) emit(entry, { kind: "download-blocked", viewId: entry.viewId, filename });
      });
      isolated.webRequest.onBeforeRequest((details, callback) => {
        // The app frame never loads a page. Main stops its navigations before they start; this stops any that get past.
        if (details.resourceType === "subFrame") {
          callback({ cancel: true });
          return;
        }
        const entry =
          details.webContentsId === undefined
            ? undefined
            : partitionViews.get(details.webContentsId);
        if (details.resourceType !== "mainFrame") {
          if (denyInternet || entry?.visitorSessionId) {
            // Visitor preview cannot make direct network requests outside its own launch server.
            const localInline =
              details.url.startsWith("data:") ||
              details.url.startsWith("blob:") ||
              details.url === "about:srcdoc" ||
              details.url === "about:blank";
            if (localInline) {
              callback({});
              return;
            }
            let ownOrigin = false;
            try {
              const targetOrigin = new URL(details.url).origin;
              ownOrigin = [...partitionViews.values()].some(
                (candidate) =>
                  !candidate.closed &&
                  !!candidate.launch?.isAlive() &&
                  new URL(candidate.launch.url).origin === targetOrigin,
              );
            } catch {
              ownOrigin = false;
            }
            callback({ cancel: !ownOrigin });
            return;
          }
          callback({});
          return;
        }
        const allowed =
          !!entry &&
          !entry.closed &&
          !!entry.launch?.isAlive() &&
          appViewNavigationAllowed(details.url, true, new URL(entry.launch.url).origin);
        callback({ cancel: !allowed });
      });
    }
    return entries;
  };
  // An app reaches the internet but not this computer or a local network, whatever address, redirect or name it
  // uses. Only its own launch server on this computer answers it.
  const guardPartition = (name: string) => {
    let ready = guarded.get(name);
    if (!ready) {
      const partitionViews = partitionEntries(name);
      ready = startAppNetworkGuard({
        ...dependencies.network,
        allowInternet: !visitorPartitions.has(name),
        ownPort: (port) =>
          [...partitionViews.values()].some(
            (entry) =>
              !entry.closed &&
              !!entry.launch?.isAlive() &&
              new URL(entry.launch.url).port === String(port),
          ),
      }).then(async (guard) => {
        try {
          await session.fromPartition(name).setProxy(guard.proxy);
          return guard;
        } catch (error) {
          await guard.close();
          throw error;
        }
      });
      // Every open waiting on it fails, and the next open starts a new guard.
      ready.catch(() => guarded.delete(name));
      guarded.set(name, ready);
    }
    return ready;
  };
  const media = (entry: Entry) => ({
    features: [{ name: "prefers-color-scheme", value: entry.colorScheme }],
  });
  // A guest the debugger can't reach still runs its app, in the page's own scheme.
  const theme = (entry: Entry): Promise<void> => {
    const guest = entry.guest;
    if (!guest || guest.isDestroyed()) return Promise.resolve();
    const update = async () => {
      if (entry.closed || guest.isDestroyed()) return;
      if (!guest.debugger.isAttached()) {
        guest.debugger.attach("1.3");
        // The guest's own session doesn't reach a frame in another process, so each child frame gets its own session
        // and waits for its theme before it starts.
        await guest.debugger.sendCommand("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        });
        if (entry.canvasPlacementId) await listenForCanvasZoom(guest).catch(() => {});
      }
      await guest.debugger.sendCommand("Emulation.setEmulatedMedia", media(entry));
      await Promise.all(
        [...entry.frames].map((sessionId) =>
          guest.debugger
            .sendCommand("Emulation.setEmulatedMedia", media(entry), sessionId)
            .catch(() => {}),
        ),
      );
    };
    entry.themeUpdate = (entry.themeUpdate ?? Promise.resolve()).then(update).catch((error) => {
      if (!entry.closed) console.error("[desktop] app view theme:", error);
    });
    return entry.themeUpdate;
  };
  // The gate checks the guest's owner and session.
  const attach = (entry: Entry, guest: WebContents) => {
    entry.guest = guest;
    // WebRTC sends UDP past any proxy. With this it uses only TCP, which goes through the network guard.
    guest.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    partitionEntries(entry.partition).set(guest.id, entry);
    const navigate = (details: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
      if (
        entry.launch?.isAlive() &&
        appViewNavigationAllowed(details.url, details.isMainFrame, new URL(entry.launch.url).origin)
      )
        return;
      details.preventDefault();
      external(entry, details.url);
    };
    guest.on("will-navigate", navigate);
    guest.on("will-redirect", navigate);
    guest.on("will-frame-navigate", navigate);
    guest.setWindowOpenHandler(({ url }) => {
      external(entry, url);
      return { action: "deny" };
    });
    // The before- events cover the app's child frames. input-event sees only the guest's main frame, so it adds only taps.
    const press = (input: { type: string; key?: string }) => {
      if (!ACTIVATING_INPUT.has(input.type)) return;
      entry.interacted = true;
      entry.lastPress = Date.now();
      entry.lastAskPress =
        input.type !== "keyDown" || input.key === "Enter" || input.key === " "
          ? entry.lastPress
          : undefined;
    };
    const placementId = entry.canvasPlacementId;
    const canvasInput = (
      phase: Extract<AppViewEvent, { kind: "canvas-input" }>["phase"],
      delta = 0,
      mouse?: Pick<Electron.MouseInputEvent, "globalX" | "globalY">,
    ) => {
      if (!placementId || entry.closed || !entry.launch?.isAlive()) return;
      const point = canvasInputPoint(entry.owner, mouse);
      if (point)
        emit(entry, {
          kind: "canvas-input",
          placementId,
          viewId: entry.viewId,
          phase,
          delta,
          ...point,
        });
    };
    guest.on("before-mouse-event", (event, mouse) => {
      if (placementId && mouse.button === "middle") {
        const phase = { mouseDown: "start", mouseMove: "move", mouseUp: "end" } as const;
        if (mouse.type === "mouseDown" || mouse.type === "mouseMove" || mouse.type === "mouseUp") {
          event.preventDefault();
          if (mouse.type === "mouseDown") entry.lastPress = entry.lastAskPress = undefined;
          canvasInput(phase[mouse.type], 0, mouse);
          return;
        }
      }
      if (placementId && mouse.type === "mouseDown") canvasInput("focus", 0, mouse);
      press(mouse);
    });
    guest.on("input-event", (_event, input) => {
      if (input.type === "touchEnd" || input.type === "gestureTap") press(input);
    });
    guest.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && !input.isAutoRepeat && !NOT_A_PRESS.has(input.key))
        canvasInput("stop");
      if (placementId && input.type === "keyDown" && !input.isComposing && input.key === "Escape")
        canvasInput("cancel");
      // An app received through a share has no canvases to switch, so it keeps those keys.
      const shortcut =
        entry.received && canvasNumberInput(input, process.platform) !== null
          ? null
          : appViewShortcut(input, process.platform);
      if (shortcut) {
        event.preventDefault();
        if (placementId && input.key === "F6") return canvasInput("heading");
        emit(entry, { kind: "shortcut", viewId: entry.viewId, ...shortcut });
      }
      // dohc's shortcuts, a modifier key alone and Escape aren't a press in the app.
      else if (!NOT_A_PRESS.has(input.key)) press(input);
    });
    // A press doesn't carry over into a page dohc reloads. A navigation the page starts has an initiator.
    guest.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument && !event.initiator)
        entry.lastPress = entry.lastAskPress = undefined;
    });
    guest.once("destroyed", () => {
      void close(entry);
    });
    // A child frame starts once it has the theme, or once sending it fails.
    guest.debugger.on(
      "message",
      (
        _event,
        method: string,
        params: {
          sessionId?: string;
          targetInfo?: { type?: string };
          name?: string;
          payload?: string;
        },
        sender?: string,
      ) => {
        if (method === "Runtime.bindingCalled" && placementId && params.name === wheelBinding) {
          if (
            (sender && !entry.frames.has(sender)) ||
            params.payload === undefined ||
            params.payload.length > 96
          )
            return;
          if (!params.payload) return canvasInput("stop");
          const values = params.payload.split(",").map(Number);
          if (values.length !== 3 || !values.every(Number.isFinite)) return;
          const [globalX, globalY, delta] = values;
          canvasInput("zoom", delta, { globalX, globalY });
          return;
        }
        const sessionId = params.sessionId;
        if (!sessionId) return;
        if (method === "Target.detachedFromTarget") {
          entry.frames.delete(sessionId);
          return;
        }
        if (method !== "Target.attachedToTarget") return;
        const frame = params.targetInfo?.type === "iframe";
        if (frame) entry.frames.add(sessionId);
        void (
          frame
            ? Promise.all([
                guest.debugger.sendCommand("Emulation.setEmulatedMedia", media(entry), sessionId),
                placementId && listenForCanvasZoom(guest, sessionId),
              ])
            : Promise.resolve()
        )
          .catch(() => {})
          .then(() => guest.debugger.sendCommand("Runtime.runIfWaitingForDebugger", {}, sessionId))
          .catch(() => {});
      },
    );
    guest.debugger.on("detach", () => entry.frames.clear());
    void theme(entry);
  };
  registerWebviewKind(
    "app",
    (owner, params) => {
      const entry = [...(issuedByOwner.get(owner.id)?.values() ?? [])].find(
        (candidate) =>
          !candidate.closed &&
          !candidate.attached &&
          candidate.launch?.url === params.src &&
          candidate.launch.isAlive(),
      );
      if (!entry) return undefined;
      entry.attached = true;
      return {
        partition: entry.partition,
        preferences: appViewGuestPreferences(entry.partition, app.isPackaged),
        attach: (guest) => !entry.closed && (attach(entry, guest), true),
      };
    },
    (ownerId) => issuedByOwner.get(ownerId)?.size ?? 0,
  );
  // The owner's Main app on a Canvas widget, in a personal workspace where no one else edits the app.
  const liveReloadable = async (entry: Entry, workspace: Workspace) =>
    entry.ownerMain &&
    !!dependencies.liveLaunch &&
    !!(await dependencies.liveReloadAllowed?.(workspace, entry.appRoot));
  // An ended approval removes the page. Any other ending keeps it on screen until the tab reloads or closes. A session
  // live reload replaced ends quietly.
  const watchEnd = (entry: Entry, launch: LocalAppLaunchSession) => {
    const ended = () => {
      if (entry.launch !== launch) return;
      const approval = entry.temporary || launch.ended.reason === "needs-approval";
      emit(entry, { kind: approval ? "approval-ended" : "session-ended", viewId: entry.viewId });
      if (approval || entry.received) void close(entry);
    };
    launch.ended.addEventListener("abort", ended, { once: true });
    return ended;
  };
  // A new session gets its own origin and policy, so the tab moves to it rather than changing the running one.
  const relaunch = async (entry: Entry, live: Live, build: boolean) => {
    if (build && live.remoteDirty) {
      if (entry.live === live) emit(entry, { kind: "live-needs-review", viewId: entry.viewId });
      return;
    }
    const inputs = new Set<string>();
    // What the new session reads is not on screen until the tab moves to it, which may never happen.
    let early: AppData[] | null = [];
    // An older session can still end a read after the tab has moved on.
    const session = Symbol();
    const onData = (data: AppData) => {
      if (early) early.push(data);
      else if (entry.session === session)
        emit(entry, { kind: "app-data", viewId: entry.viewId, data });
    };
    const result = await dependencies.liveLaunch!({
      workspaceId: entry.workspaceId,
      appRoot: entry.appRoot,
      publicationId: entry.publicationId,
      actions: { ...entry.actions!, onData },
      build,
      automatic: !!entry.autoUpdate,
      after: live.revision,
      baselineRemoteChanges: live.remoteChangesBaseline,
      previousInputs: [...live.inputs],
      // Watched from the moment the build picks them, so a save while it compiles rebuilds again.
      onSelected: (paths) =>
        paths.forEach((path) => {
          inputs.add(path);
          live.inputs.add(path);
        }),
    }).finally(() => {
      if (inputs.size) live.inputs = inputs;
    });
    // The tab keeps its running app until a later save fits the approval again, or the owner reviews it.
    if (result.kind === "needs-review" && entry.live === live) {
      if (result.latch) live.remoteDirty = true;
      emit(entry, { kind: "live-needs-review", viewId: entry.viewId });
    }
    // Saved back to what the tab runs, so an earlier error or review no longer applies.
    if (result.kind === "unchanged" && entry.live === live) {
      if (live.remoteChangesBaseline === undefined && result.remoteChanges !== undefined) {
        live.remoteChangesBaseline = result.remoteChanges;
      }
      emit(entry, { kind: "live-reloaded", viewId: entry.viewId });
    }
    if (result.kind !== "launched") return;
    const next = result.launch;
    const url = appViewLaunchUrl(next.url);
    const guest = entry.guest;
    if (entry.closed || (build && entry.live !== live) || !url || !guest || guest.isDestroyed()) {
      await next.stop();
      return;
    }
    if (build && live.remoteChangesBaseline === undefined && result.remoteChanges !== undefined) {
      live.remoteChangesBaseline = result.remoteChanges;
    }
    if (build && entry.autoUpdate && entry.interacted) {
      emit(entry, { kind: "live-update-ready", viewId: entry.viewId });
      await next.stop();
      return;
    }
    const previous = entry.launch;
    entry.interacted = false;
    entry.launch = next;
    entry.session = session;
    live.revision = result.sourceRevision;
    watchEnd(entry, next);
    const reads = early;
    early = null;
    reads.forEach(onData);
    entry.lastPress = entry.lastAskPress = undefined;
    // The old origin is gone, so Back has nowhere to go.
    void guest.loadURL(url).then(
      () => guest.isDestroyed() || guest.navigationHistory.clear(),
      () => {},
    );
    emit(entry, { kind: "live-reloaded", viewId: entry.viewId });
    await previous?.stop();
  };
  const rebuild = async (entry: Entry, live: Live) => {
    if (live.running) return void (live.again = true);
    live.running = true;
    try {
      do {
        live.again = false;
        await relaunch(entry, live, true).catch((error: unknown) => {
          if (entry.live !== live) return;
          const message = error instanceof Error ? error.message : String(error);
          emit(entry, {
            kind: "live-error",
            viewId: entry.viewId,
            message: message.slice(0, 4000) || "The build stopped without a message.",
          });
        });
      } while (live.again && entry.live === live);
    } finally {
      live.running = false;
    }
  };
  const schedule = (entry: Entry) => {
    const live = entry.live;
    if (!live) return;
    clearTimeout(live.timer);
    live.timer = setTimeout(() => void rebuild(entry, live), LIVE_RELOAD_DEBOUNCE_MS);
  };
  // The desktop:app-view row's handler. The row admits only a trusted sender, inside the workspace open in its window.
  const appView = async (
    input: AppViewRequest,
    { event, operation }: { event: IpcMainInvokeEvent; operation: AppViewOperation<Workspace> },
  ): Promise<AppViewResult> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.webContents !== event.sender)
      throw Error("Open this app from its workspace window.");
    const entries = ownerEntries(event.sender);
    if (input.action === "inspectReceived") {
      const app = await dependencies.receivedApp?.(operation, input.reference);
      operation.assertCurrent();
      return { kind: "received", publicationId: app?.publicationId ?? null };
    }
    if (input.action === "colorScheme") {
      await Promise.all(
        [...entries.values()]
          .filter((entry) => entry.workspaceId === input.workspaceId)
          .map((entry) => {
            entry.colorScheme = input.colorScheme;
            return theme(entry);
          }),
      );
      operation.assertCurrent();
      return { kind: "colorScheme" };
    }
    if (input.action === "liveReload") {
      const entry = entries.get(input.viewId);
      if (!entry || entry.closed || entry.workspaceId !== input.workspaceId || !entry.launch)
        throw Error("Open this app before turning on live reload.");
      const live = entry.live;
      if (input.on && input.applyUpdate && live && entry.autoUpdate) {
        // Keep the synced baseline. A new press while rebuilding protects the next draft too.
        entry.interacted = false;
        void rebuild(entry, live);
      } else if (input.on && !live) {
        const existing = entry.enablingLive;
        if (existing) {
          await existing.promise;
          operation.assertCurrent();
          if (entry.closed || !entry.guest || entry.guest.isDestroyed() || !entry.live)
            throw Error("Open this app before turning on live reload.");
          return { kind: "liveReload", viewId: input.viewId, on: input.on };
        }
        const enabling = { cancelled: false, promise: Promise.resolve() };
        enabling.promise = (async () => {
          if (!entry.guest || !(await liveReloadable(entry, operation.workspace)))
            throw Error(LIVE_RELOAD_UNAVAILABLE);
          operation.assertCurrent();
          if (enabling.cancelled || entry.closed || !entry.guest || entry.guest.isDestroyed())
            throw Error("Open this app before turning on live reload.");
          if (entry.live) return;
          if (entry.initial) {
            const initial = entry.initial;
            entry.live = initial;
            entry.initial = undefined;
            if (initial.again || initial.remoteDirty) void rebuild(entry, initial);
          } else if (dependencies.liveBaseline) {
            const pendingChanges = { all: false, paths: new Set<string>() };
            entry.baselinePending = pendingChanges;
            let baseline: LiveBaseline;
            try {
              baseline = await dependencies.liveBaseline({
                workspaceId: entry.workspaceId,
                appRoot: entry.appRoot,
                publicationId: entry.publicationId,
              });
            } finally {
              if (entry.baselinePending === pendingChanges) entry.baselinePending = undefined;
            }
            operation.assertCurrent();
            if (enabling.cancelled || entry.closed || !entry.guest || entry.guest.isDestroyed())
              throw Error("Open this app before turning on live reload.");
            if (entry.live) return;
            if (baseline.kind === "ready") {
              entry.live = {
                inputs: new Set(baseline.inputs),
                remoteChangesBaseline: baseline.remoteChanges,
                running: false,
                again: false,
              };
              if (
                pendingChanges.all ||
                [...pendingChanges.paths].some(
                  (path) => entry.live!.inputs.has(path) || path.startsWith(`${entry.appRoot}/`),
                )
              ) {
                schedule(entry);
              }
            } else if (baseline.kind === "needs-review") {
              entry.live = {
                inputs: new Set(baseline.inputs ?? []),
                remoteDirty: Boolean(baseline.latch),
                running: false,
                again: false,
              };
              emit(entry, { kind: "live-needs-review", viewId: entry.viewId });
            } else {
              entry.live = { inputs: new Set(), running: false, again: false };
              void rebuild(entry, entry.live);
            }
          } else {
            entry.live = { inputs: new Set(), running: false, again: false };
            void rebuild(entry, entry.live);
          }
        })();
        entry.enablingLive = enabling;
        try {
          await enabling.promise;
        } finally {
          if (entry.enablingLive === enabling) entry.enablingLive = undefined;
        }
      } else if (!input.on) {
        if (entry.enablingLive) {
          entry.enablingLive.cancelled = true;
          entry.enablingLive = undefined;
          entry.baselinePending = undefined;
        }
        if (live) {
          if (entry.autoUpdate && entry.interacted && live.revision !== undefined) {
            const choice = await showMessageBox(
              {
                type: "warning",
                message: "Turn off live reload and reopen the approved version?",
                detail: "Any unsaved work in this app will be lost. Cancel to save it first.",
                buttons: ["Cancel", "Turn off and reload"],
                defaultId: 0,
                cancelId: 0,
              },
              window,
            );
            operation.assertCurrent();
            if (choice.response !== 1 || entry.closed || entry.live !== live)
              return { kind: "liveReload", viewId: input.viewId, on: !!entry.live };
          }
          entry.live = undefined;
          clearTimeout(live.timer);
          // The tab goes back to the approved app, or closes, so no unreviewed source runs once the switch is off.
          if (live.revision !== undefined)
            await relaunch(entry, live, false).catch(async (error: unknown) => {
              await close(entry);
              throw Error("dohc could not open the approved app again. Open it again.", {
                cause: error,
              });
            });
        }
      }
      return { kind: "liveReload", viewId: input.viewId, on: input.on };
    }
    if (input.action === "agent") {
      const entry = entries.get(input.viewId);
      if (entry && !entry.closed && !entry.temporary && entry.workspaceId === input.workspaceId)
        entry.agentId = input.agentId ?? undefined;
      return { kind: "agent", viewId: input.viewId };
    }
    const key = `${event.sender.id}:${input.viewId}`;
    let pending!: Promise<AppViewResult>;
    const execute = async (): Promise<AppViewResult> => {
      operation.assertCurrent();
      const previous = entries.get(input.viewId);
      if (previous && previous.workspaceId !== input.workspaceId)
        throw Error("This app belongs to another workspace.");
      const keepVisitorSession =
        input.action === "open" &&
        input.visitor !== undefined &&
        previous?.appRoot === input.appRoot &&
        previous.visitorSessionId !== undefined
          ? previous.visitorSessionId
          : undefined;
      if (previous) await close(previous, keepVisitorSession !== undefined);
      if (input.action === "close") return { kind: "closed", viewId: input.viewId };
      if (
        input.action === "open" &&
        (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
      ) {
        if (keepVisitorSession)
          dependencies.releaseVisitorPreview?.(input.workspaceId, keepVisitorSession);
        throw Error("Choose an app in your workspace.");
      }
      if (pendingByView.get(key) !== pending) {
        if (keepVisitorSession)
          dependencies.releaseVisitorPreview?.(input.workspaceId, keepVisitorSession);
        throw Error("This app tab closed. Open the app again.");
      }
      if (webviewCount(event.sender.id) >= webviewLimit(event.sender.id)) {
        const closing = pendingClosesByOwner.get(event.sender.id);
        const otherCloses = closing
          ? [...closing].filter((item) => item.viewId !== input.viewId).map((item) => item.promise)
          : [];
        if (otherCloses.length > 0) {
          await Promise.allSettled(otherCloses);
          try {
            operation.assertCurrent();
          } catch (error) {
            if (keepVisitorSession)
              dependencies.releaseVisitorPreview?.(input.workspaceId, keepVisitorSession);
            throw error;
          }
          if (pendingByView.get(key) !== pending) {
            if (keepVisitorSession)
              dependencies.releaseVisitorPreview?.(input.workspaceId, keepVisitorSession);
            throw Error("This app tab closed. Open the app again.");
          }
        }
      }
      const used = webviewCount(event.sender.id);
      const limit = webviewLimit(event.sender.id);
      if (used >= limit) {
        if (keepVisitorSession)
          dependencies.releaseVisitorPreview?.(input.workspaceId, keepVisitorSession);
        throw Error(appViewLimitError(used, limit));
      }
      const entry: Entry = {
        owner: event.sender,
        workspaceId: input.workspaceId,
        appRoot: input.action === "open" ? input.appRoot : "",
        received: input.action === "openReceived",
        viewId: input.viewId,
        canvasPlacementId: input.canvasPlacementId,
        agentId: input.action === "open" ? input.agentId : undefined,
        publicationId: "",
        partition: "",
        colorScheme: input.colorScheme,
        ownerMain: false,
        visitorSessionId: keepVisitorSession,
        attached: false,
        closed: false,
        frames: new Set(),
        removeLifetime() {},
      };
      entries.set(input.viewId, entry);
      const retire = () => {
        void close(entry);
      };
      operation.signal.addEventListener("abort", retire, { once: true });
      entry.removeLifetime = () => operation.signal.removeEventListener("abort", retire);
      const onData = (data: AppData) => {
        if (!entry.session) emit(entry, { kind: "app-data", viewId: entry.viewId, data });
      };
      const opened = async (
        launch: LocalAppLaunchSession,
        publicationId: string,
        liveReload: boolean,
        visitors: boolean,
      ): Promise<AppViewResult> => {
        entry.launch = launch;
        if (entry.closed) {
          await launch.stop();
          throw Error("This app tab closed. Open the app again.");
        }
        operation.assertCurrent();
        const url = appViewLaunchUrl(launch.url);
        if (!url) throw Error("The app address is not on this computer. Open the app again.");
        entry.publicationId = publicationId;
        const ended = watchEnd(entry, launch);
        if (!launch.isAlive()) {
          ended();
          throw Error("This app's approval changed. Review the app again.");
        }
        return {
          kind: "opened",
          viewId: input.viewId,
          publicationId,
          url,
          partition: entry.partition,
          liveReload,
          ...(entry.autoUpdate && { autoUpdate: true }),
          ...(entry.temporary && { temporary: true }),
          visitors,
        };
      };
      try {
        if (input.action === "openReceived") {
          const received = await dependencies.receivedApp?.(operation, input.reference);
          operation.assertCurrent();
          if (entry.closed || received?.publicationId !== input.publicationId) {
            await close(entry);
            return { kind: "unapproved", viewId: input.viewId };
          }
          // A fresh, in-memory session for this guest alone. No owner callbacks or live reload.
          entry.partition = appViewPartition(
            input.workspaceId,
            input.reference,
            randomUUID(),
            true,
          );
          visitorPartitions.add(entry.partition);
          await guardPartition(entry.partition);
          operation.assertCurrent();
          if (entry.closed) throw Error("This app closed.");
          const launched = await received.launch(
            () =>
              emit(entry, {
                kind: "app-crashed",
                viewId: entry.viewId,
                message: RECEIVED_APP_CRASHED,
              }),
            onData,
          );
          return await opened(launched, received.publicationId, false, false);
        }
        const { sessionDigest, appRoot, viewId } = input;
        let active;
        if (!sessionDigest) {
          active = await dependencies
            .activePublication(operation, appRoot, input.versionId)
            .catch((error: unknown) => {
              if (error instanceof CollectionsRefusalError && error.refusal.kind === "unclaimed")
                return error;
              throw error;
            });
        }
        operation.assertCurrent();
        if (entry.closed) throw Error("This app tab closed. Open the app again.");
        if (sessionDigest || active instanceof CollectionsRefusalError) {
          const expired = new AppInspectionError("The app or home changed. Check it again.");
          entry.temporary = true;
          const page =
            input.canvasPlacementId &&
            input.versionId === "main" &&
            !input.visitor &&
            (await dependencies.temporaryApp?.(operation, appRoot));
          operation.assertCurrent();
          if (!page) throw active instanceof CollectionsRefusalError ? active : expired;
          if (!sessionDigest) {
            await close(entry);
            return { kind: "temporary", viewId, digest: page.digest };
          }
          if (page.digest !== sessionDigest || entry.closed || pendingByView.get(key) !== pending)
            throw expired;
          entry.agentId = undefined;
          entry.partition = appViewPartition(input.workspaceId, appRoot, randomUUID());
          await guardPartition(entry.partition);
          operation.assertCurrent();
          if (entry.closed || pendingByView.get(key) !== pending) throw expired;
          const launched = await page.launch({
            onNotice: (notice) => emit(entry, { kind: "app-notice", viewId, ...notice }),
            onCrash: (message) => emit(entry, { kind: "app-crashed", viewId, message }),
            onData,
          });
          if (pendingByView.get(key) !== pending) {
            await launched.stop();
            throw expired;
          }
          return await opened(launched, page.digest, false, false);
        }
        if (!active) {
          await close(entry);
          return { kind: "unapproved", viewId: input.viewId };
        }
        const { publicationId } = active;
        const focusedPress = () =>
          !entry.closed && window.isFocused() && entry.guest?.isFocused() && recentlyPressed(entry);
        // A press comes after this open's operation ends, when its workspace can no longer be read. Main checks
        // this one is still attached before it writes.
        const workspace = operation.workspace;
        const main = active.versionId === "main";
        entry.ownerMain = main && Boolean(entry.canvasPlacementId);
        const liveReload = await liveReloadable(entry, workspace);
        operation.assertCurrent();
        if (entry.closed) throw Error("This app tab closed. Open the app again.");
        // Only where live reload runs: the owner's own personal workspace without other editors.
        entry.autoUpdate = liveReload && !!entry.canvasPlacementId && active.autoUpdate === true;
        const visitors = liveReload && active.signIn === true;
        if (input.visitor !== undefined && !visitors) {
          throw Error(LIVE_RELOAD_UNAVAILABLE);
        }
        const visitor = input.visitor;
        if (visitor) {
          entry.visitorSessionId ??= randomUUID();
        } else if (entry.visitorSessionId) {
          const staleSession = entry.visitorSessionId;
          entry.visitorSessionId = undefined;
          dependencies.releaseVisitorPreview?.(entry.workspaceId, staleSession);
        }
        entry.partition = appViewPartition(
          input.workspaceId,
          input.appRoot,
          active.versionId,
          Boolean(visitor),
        );
        if (visitor) visitorPartitions.add(entry.partition);
        // The app's session opens no connection until the guard holds it.
        await guardPartition(entry.partition);
        operation.assertCurrent();
        if (entry.closed) throw Error("This app tab closed. Open the app again.");
        const actions: AppLaunchActions = {
          onNotice: (notice) =>
            emit(entry, { kind: "app-notice", viewId: entry.viewId, ...notice }),
          onCrash: (message) => emit(entry, { kind: "app-crashed", viewId: entry.viewId, message }),
          onData,
          ...(visitor && {
            visitor: {
              user: visitor === "signedOut" ? null : APP_PREVIEW_VISITORS[visitor],
              sessionId: entry.visitorSessionId,
              switchTo: (signedIn) => {
                emit(entry, {
                  kind: "app-visitor",
                  viewId: entry.viewId,
                  visitor: signedIn ? "a" : "signedOut",
                });
                return true;
              },
            },
          }),
          // A visitor gets none of the owner's own actions.
          ...(entry.ownerMain &&
            !visitor && {
              workSummary: true,
              beginOpenCollection: () => {
                if (!focusedPress()) return;
                const press = entry.lastPress;
                // The open's operation has ended by now. The tab's own lifetime guards a request.
                return (target) => {
                  if (entry.lastPress !== press || !focusedPress() || entry.owner.isDestroyed())
                    return false;
                  entry.lastPress = undefined;
                  emit(entry, { kind: "app-open-collection", viewId: entry.viewId, ...target });
                  return true;
                };
              },
              beginOpenFile: () => {
                if (!focusedPress() || !dependencies.appFile) return;
                entry.lastPress = entry.lastAskPress = undefined;
                return async (path) => {
                  const file = appFilePath(input.appRoot, path);
                  if (!file || !(await dependencies.appFile?.(workspace, input.appRoot, file)))
                    return false;
                  emit(entry, { kind: "app-open-file", viewId: entry.viewId, path: file });
                  return true;
                };
              },
              beginOpenAccess: () =>
                focusedPress()
                  ? () => {
                      entry.lastPress = undefined;
                      emit(entry, { kind: "app-open-access", viewId: entry.viewId });
                      return true;
                    }
                  : undefined,
              ...(active.agent &&
                dependencies.askAgent && {
                  beginAskAgent: () => {
                    if (!focusedPress() || entry.lastAskPress !== entry.lastPress) return;
                    entry.lastPress = entry.lastAskPress = undefined;
                    return async (text) => {
                      const answer = await dependencies.askAgent!(workspace, {
                        appRoot: input.appRoot,
                        text,
                        ...(entry.agentId ? { agentId: entry.agentId } : {}),
                      });
                      if (answer.kind === "setup")
                        emit(entry, {
                          kind: "app-agent-setup",
                          viewId: entry.viewId,
                          ...(answer.agentId ? { agentId: answer.agentId } : {}),
                        });
                      if (answer.kind === "sent")
                        emit(entry, {
                          kind: "app-open-chat",
                          viewId: entry.viewId,
                          channelId: answer.channelId,
                        });
                      return answer.kind;
                    };
                  },
                }),
            }),
        };
        entry.actions = actions;
        // Reopening should start the current build once, without first running
        // yesterday's code. A failed build still leaves the approved app usable.
        if (entry.autoUpdate) entry.initial = { inputs: new Set(), running: false, again: false };
        const initial =
          entry.autoUpdate && dependencies.liveLaunch
            ? await dependencies
                .liveLaunch({
                  workspaceId: input.workspaceId,
                  appRoot: input.appRoot,
                  publicationId,
                  actions,
                  build: true,
                  automatic: true,
                  after: undefined,
                  baselineRemoteChanges: undefined,
                  onSelected: (paths) => paths.forEach((path) => entry.initial?.inputs.add(path)),
                })
                .catch(() => null)
            : null;
        if (entry.initial && initial?.kind === "launched")
          entry.initial.revision = initial.sourceRevision;
        if (!initial || (initial.kind === "needs-review" && !initial.latch))
          entry.initial = undefined;
        else if (entry.initial) {
          if (initial.kind === "needs-review") entry.initial.remoteDirty = true;
          else entry.initial.remoteChangesBaseline = initial.remoteChanges;
        }
        const launch =
          initial?.kind === "launched"
            ? initial.launch
            : await dependencies.launch(operation, publicationId, actions);
        return await opened(launch, publicationId, liveReload, visitors);
      } catch (error) {
        await close(entry);
        if (error instanceof AppInspectionError) throw error;
        if (input.action === "open" && input.sessionDigest)
          throw new AppInspectionError("Couldn’t open this page for this session. Check it again.");
        if (error instanceof LocalAppNeedsApprovalError)
          return { kind: "unapproved", viewId: input.viewId };
        if (error instanceof CollectionsRefusalError) throw error;
        if (
          error instanceof Error &&
          (error.message.includes(APP_VIEW_LIMIT) || error.message === LIVE_RELOAD_UNAVAILABLE)
        )
          throw error;
        if (entry.received)
          throw Error("Couldn’t open this shared app. Refresh the canvas and try again.", {
            cause: error,
          });
        throw Error("dohc could not open this app. Review its approval and try again.", {
          cause: error,
        });
      }
    };
    pending = (pendingByView.get(key) ?? Promise.resolve()).catch(() => {}).then(execute);
    pendingByView.set(key, pending);
    let ownerCloses: Set<{ viewId: string; promise: Promise<unknown> }> | undefined;
    let closeItem: { viewId: string; promise: Promise<unknown> } | undefined;
    if (input.action === "close") {
      ownerCloses = pendingClosesByOwner.get(event.sender.id);
      if (!ownerCloses) {
        ownerCloses = new Set();
        pendingClosesByOwner.set(event.sender.id, ownerCloses);
      }
      closeItem = { viewId: input.viewId, promise: pending };
      ownerCloses.add(closeItem);
    }
    try {
      return await pending;
    } finally {
      if (pendingByView.get(key) === pending) pendingByView.delete(key);
      if (ownerCloses && closeItem) {
        ownerCloses.delete(closeItem);
        if (ownerCloses.size === 0) pendingClosesByOwner.delete(event.sender.id);
      }
    }
  };
  return {
    appView,
    closeOwner,
    /** Whether any window has the app of this canvas widget running or starting. */
    placementOpen: (workspaceId: string, placementId: string) =>
      [...issuedByOwner.values()].some((entries) =>
        [...entries.values()].some(
          (entry) => entry.workspaceId === workspaceId && entry.canvasPlacementId === placementId,
        ),
      ),
    /** Rebuilds each live-reloading app whose source changed. No paths: anything may have changed. */
    filesChanged(workspaceId: string, paths: readonly string[] | null) {
      for (const entries of issuedByOwner.values())
        for (const entry of entries.values()) {
          if (entry.workspaceId !== workspaceId) continue;
          const live = entry.live ?? entry.initial;
          if (
            live &&
            (!paths ||
              paths.some((path) => live.inputs.has(path) || path.startsWith(`${entry.appRoot}/`)))
          ) {
            if (live === entry.initial) live.again = true;
            else schedule(entry);
            continue;
          }
          const pending = entry.baselinePending;
          if (pending) {
            if (!paths) pending.all = true;
            else paths.forEach((path) => pending.paths.add(path));
          }
        }
    },
    async closeTemporary(workspaceId: string) {
      const pending: Promise<void>[] = [];
      for (const entries of issuedByOwner.values())
        for (const entry of entries.values()) {
          if (entry.workspaceId !== workspaceId || !entry.temporary) continue;
          emit(entry, { kind: "approval-ended", viewId: entry.viewId });
          pending.push(close(entry));
        }
      await Promise.all(pending);
    },
    async closeWorkspace(workspaceId: string) {
      await Promise.all(
        [...issuedByOwner.values()]
          .flatMap((entries) => [...entries.values()])
          .filter((entry) => entry.workspaceId === workspaceId)
          .map((entry) => close(entry)),
      );
    },
  };
}
