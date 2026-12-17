import { createHash } from "node:crypto";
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
  APP_VIEWS_PER_WINDOW,
  type AppViewEvent,
  type AppViewRequest,
  type AppViewResult,
} from "../ipc/bridgeContract";
import { CHANNELS } from "../ipc/channels";
import {
  startAppNetworkGuard,
  type AppNetworkConnect,
  type AppNetworkLookup,
} from "../security/appNetworkGuard";
import { isInside } from "../security/pathContainment";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import {
  LocalAppNeedsApprovalError,
  type AppLaunchActions,
  type LocalAppLaunchSession,
} from "../workspaces/localAppLaunch";
import type { AppAskAgentAnswer } from "../workspaces/appAskAgent";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";

type ColorScheme = "light" | "dark";
export const LIVE_RELOAD_UNAVAILABLE =
  "Live reload works only for Main, in the app's own tab, in a workspace that doesn't sync.";
// One partition per app: every launch is on 127.0.0.1, so apps sharing one would share its cache and cookies.
export function appViewPartition(workspaceId: string, appRoot: string, versionId: string): string {
  return `dohc-app:${createHash("sha256")
    .update(
      JSON.stringify(
        versionId === "main" ? [workspaceId, appRoot] : [workspaceId, appRoot, versionId],
      ),
    )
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
    "type" | "key" | "code" | "control" | "shift" | "alt" | "meta" | "isComposing"
  >,
  platform: string = process.platform,
  canvas = false,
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
  const shell = canvas
    ? matchesShortcut(key, "command-palette", platform)
    : (
        [
          "quick-open",
          "command-palette",
          "open-home",
          "close-tab",
          "reopen-closed-tab",
          "toggle-sidebar",
          "next-tab",
          "previous-tab",
        ] as const
      ).some((id) => matchesShortcut(key, id, platform));
  const bare = !input.control && !input.meta && !input.alt && !input.shift;
  const primary =
    !input.alt &&
    (platform === "darwin" ? input.meta && !input.control : input.control && !input.meta);
  const reload = input.key.toLowerCase() === "r" && !input.shift && primary;
  const inspector = input.key.toLowerCase() === "i" && input.shift && primary;
  const history =
    ["ArrowLeft", "ArrowRight"].includes(input.key) &&
    input.alt &&
    !input.control &&
    !input.meta &&
    !input.shift;
  return shell || (bare && ["F5", "F6"].includes(input.key)) || reload || inspector || history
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
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  again: boolean;
}
export type LiveLaunch =
  | { kind: "launched"; launch: LocalAppLaunchSession; sourceRevision?: string }
  | { kind: "unchanged" }
  | { kind: "needs-review" };
const LIVE_RELOAD_DEBOUNCE_MS = 300;
interface Entry {
  owner: WebContents;
  workspaceId: string;
  appRoot: string;
  viewId: string;
  canvasPlacementId?: string;
  publicationId: string;
  partition: string;
  colorScheme: ColorScheme;
  // The owner's Main tab in the editor.
  editorTab: boolean;
  launch?: LocalAppLaunchSession;
  actions?: AppLaunchActions;
  live?: Live;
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
// The entry will-attach-webview admitted. Electron creates its guest in the same tick, before anything else runs.
let admitted: Entry | undefined;
const installedOwners = new WeakSet<WebContents>();

// Electron's native mouse hook omits the wheel delta. Keep this listener and
// its binding in an isolated world, out of the app's JavaScript environment.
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
    source: `addEventListener("wheel", event => {
      if (!event.isTrusted || !(event.ctrlKey || event.metaKey) || !event.deltaY) return;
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

// This gate is present before the workspace renderer can create any guest.
export function installAppViewEmbedder(owner: WebContents): void {
  if (installedOwners.has(owner)) return;
  installedOwners.add(owner);
  owner.on("will-attach-webview", (event, preferences, params) => {
    admitted = undefined;
    const entry = [...(issuedByOwner.get(owner.id)?.values() ?? [])].find(
      (candidate) =>
        !candidate.closed &&
        !candidate.attached &&
        candidate.launch?.url === params.src &&
        candidate.launch.isAlive(),
    );
    if (!entry) {
      event.preventDefault();
      return;
    }
    // Replace the entire renderer-supplied preference set, including preload and preloadURL.
    for (const key of Object.keys(preferences)) Reflect.deleteProperty(preferences, key);
    Object.assign(preferences, appViewGuestPreferences(entry.partition, app.isPackaged));
    for (const key of ["preload", "preloadURL", "webpreferences", "httpreferrer", "useragent"])
      Reflect.deleteProperty(params, key);
    params.partition = entry.partition;
    entry.attached = true;
    admitted = entry;
    // Electron creates the guest before this task ends. An admission it didn't use doesn't outlast the task.
    queueMicrotask(() => {
      if (admitted === entry) admitted = undefined;
    });
  });
}

export function registerAppViews<Workspace extends { workspaceId: string }>(dependencies: {
  activePublication(
    operation: AppViewOperation<Workspace>,
    appRoot: string,
    versionId: string | undefined,
  ): Promise<{
    publicationId: string;
    versionId: string;
    agent?: boolean;
    /** Visitors of a share link can sign in to the app, and it uses a Collection's actions. */
    signIn?: boolean;
  } | null>;
  askAgent?(
    workspace: Workspace,
    request: { appRoot: string; text: string | undefined },
  ): Promise<AppAskAgentAnswer>;
  /** Whether the workspace path is a file inside the app's folder, symlinks resolved. */
  appFile?(workspace: Workspace, appRoot: string, path: string): Promise<boolean>;
  launch(
    operation: AppViewOperation<Workspace>,
    publicationId: string,
    actions: AppLaunchActions,
  ): Promise<LocalAppLaunchSession>;
  /** Whether the owner can turn on live reload in this workspace. */
  liveReloadAllowed?(workspace: Workspace): boolean;
  /** Launches the approved app again, or with `build`, a build of its current source within what its approval allows. */
  liveLaunch?(input: {
    workspaceId: string;
    appRoot: string;
    publicationId: string;
    actions: AppLaunchActions;
    build: boolean;
    after: string | undefined;
    onSelected(paths: readonly string[]): void;
  }): Promise<LiveLaunch>;
  /** Test builds only: a stand-in for DNS and for the connections the network guard opens. */
  network?: { lookup?: AppNetworkLookup; connect?: AppNetworkConnect };
}) {
  const partitions = new Map<string, Map<number, Entry>>();
  // Each partition's network guard, ready once its session sends every connection through it.
  const guarded = new Map<string, Promise<void>>();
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
    const pressed = recentlyPressed(entry);
    entry.lastPress = undefined;
    const url = appViewExternalUrl(raw);
    if (url && pressed) emit(entry, { kind: "external-link", viewId: entry.viewId, url });
  };
  const close = (entry: Entry): Promise<void> => {
    if (entry.closing) return entry.closing;
    entry.closed = true;
    clearTimeout(entry.live?.timer);
    entry.live = undefined;
    if (issuedByOwner.get(entry.owner.id)?.get(entry.viewId) === entry)
      issuedByOwner.get(entry.owner.id)?.delete(entry.viewId);
    if (admitted === entry) admitted = undefined;
    if (entry.guest) partitions.get(entry.partition)?.delete(entry.guest.id);
    entry.removeLifetime();
    entry.closing = Promise.resolve().then(async () => {
      if (entry.guest && !entry.guest.isDestroyed()) {
        if (entry.guest.debugger.isAttached()) entry.guest.debugger.detach();
        entry.guest.close({ waitForBeforeUnload: false });
      }
      await entry.launch?.stop();
    });
    return entry.closing;
  };
  const closeOwner = async (ownerId: number) => {
    await Promise.all([...(issuedByOwner.get(ownerId)?.values() ?? [])].map(close));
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
      window?.on("app-command", (event, command) => {
        if (command !== "browser-backward" && command !== "browser-forward") return;
        const entry = [...ownerViews.values()].find(
          (candidate) => !candidate.closed && candidate.guest?.isFocused(),
        );
        if (!entry) return;
        event.preventDefault();
        const key = command === "browser-backward" ? "ArrowLeft" : "ArrowRight";
        emit(entry, {
          kind: "shortcut",
          viewId: entry.viewId,
          key,
          code: key,
          ctrlKey: false,
          shiftKey: false,
          altKey: true,
          metaKey: false,
        });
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
        if (details.resourceType !== "mainFrame") {
          callback({});
          return;
        }
        const entry =
          details.webContentsId === undefined
            ? undefined
            : partitionViews.get(details.webContentsId);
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
  // Electron creates the guest before loading src, but emits did-attach-webview after loadURL. createGuest emits
  // will-attach-webview and then creates the guest, which emits this, with nothing in between.
  app.on("web-contents-created", (_event, guest) => {
    if (guest.getType() !== "webview") return;
    const entry = admitted;
    admitted = undefined;
    if (
      !entry ||
      entry.closed ||
      guest.hostWebContents !== entry.owner ||
      guest.session !== session.fromPartition(entry.partition)
    ) {
      guest.close({ waitForBeforeUnload: false });
      return;
    }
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
      const host = BrowserWindow.fromWebContents(entry.owner);
      if (!host?.isFocused()) return;
      // The app may be in a child frame, transformed by the camera. Use the host's
      // coordinate system so crossing a guest edge during a pan doesn't jump.
      const point =
        mouse?.globalX !== undefined && mouse.globalY !== undefined
          ? { x: mouse.globalX, y: mouse.globalY }
          : screen.getCursorScreenPoint();
      const origin = host.getContentBounds();
      const scale = entry.owner.getZoomFactor();
      emit(entry, {
        kind: "canvas-input",
        placementId,
        viewId: entry.viewId,
        phase,
        delta,
        x: (point.x - origin.x) / scale,
        y: (point.y - origin.y) / scale,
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
      if (placementId && input.type === "keyDown" && !input.isComposing && input.key === "Escape")
        canvasInput("cancel");
      const shortcut = appViewShortcut(input, process.platform, !!placementId);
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
            !params.payload ||
            params.payload.length > 96
          )
            return;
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
  });
  // The owner's Main tab in the editor, in a workspace no one else edits.
  const liveReloadable = (entry: Entry, workspace: Workspace) =>
    entry.editorTab && !!dependencies.liveLaunch && !!dependencies.liveReloadAllowed?.(workspace);
  // An ended approval removes the page. Any other ending keeps it on screen until the tab reloads or closes. A session
  // live reload replaced ends quietly.
  const watchEnd = (entry: Entry, launch: LocalAppLaunchSession) => {
    const ended = () => {
      if (entry.launch !== launch) return;
      const approval = launch.ended.reason === "needs-approval";
      emit(entry, { kind: approval ? "approval-ended" : "session-ended", viewId: entry.viewId });
      if (approval) void close(entry);
    };
    launch.ended.addEventListener("abort", ended, { once: true });
    return ended;
  };
  // A new session gets its own origin and policy, so the tab moves to it rather than changing the running one.
  const relaunch = async (entry: Entry, live: Live, build: boolean) => {
    const inputs = new Set<string>();
    const result = await dependencies.liveLaunch!({
      workspaceId: entry.workspaceId,
      appRoot: entry.appRoot,
      publicationId: entry.publicationId,
      actions: entry.actions!,
      build,
      after: live.revision,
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
    if (result.kind === "needs-review" && entry.live === live)
      emit(entry, { kind: "live-needs-review", viewId: entry.viewId });
    // Saved back to what the tab runs, so an earlier error or review no longer applies.
    if (result.kind === "unchanged" && entry.live === live)
      emit(entry, { kind: "live-reloaded", viewId: entry.viewId });
    if (result.kind !== "launched") return;
    const next = result.launch;
    const url = appViewLaunchUrl(next.url);
    const guest = entry.guest;
    if (entry.closed || (build && entry.live !== live) || !url || !guest || guest.isDestroyed()) {
      await next.stop();
      return;
    }
    const previous = entry.launch;
    entry.launch = next;
    live.revision = result.sourceRevision;
    watchEnd(entry, next);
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
      if (input.on && !live) {
        if (!entry.guest || !liveReloadable(entry, operation.workspace))
          throw Error(LIVE_RELOAD_UNAVAILABLE);
        entry.live = { inputs: new Set(), running: false, again: false };
        void rebuild(entry, entry.live);
      } else if (!input.on && live) {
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
      return { kind: "liveReload", viewId: input.viewId, on: input.on };
    }
    const key = `${event.sender.id}:${input.viewId}`;
    let pending!: Promise<AppViewResult>;
    const execute = async (): Promise<AppViewResult> => {
      operation.assertCurrent();
      const previous = entries.get(input.viewId);
      if (previous && previous.workspaceId !== input.workspaceId)
        throw Error("This app belongs to another workspace.");
      if (previous) await close(previous);
      if (input.action === "close") return { kind: "closed", viewId: input.viewId };
      if (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
        throw Error("Choose an app in your workspace.");
      if (pendingByView.get(key) !== pending)
        throw Error("This app tab closed. Open the app again.");
      if (entries.size >= APP_VIEWS_PER_WINDOW) {
        const closing = pendingClosesByOwner.get(event.sender.id);
        const otherCloses = closing
          ? [...closing].filter((item) => item.viewId !== input.viewId).map((item) => item.promise)
          : [];
        if (otherCloses.length > 0) {
          await Promise.allSettled(otherCloses);
          operation.assertCurrent();
          if (pendingByView.get(key) !== pending)
            throw Error("This app tab closed. Open the app again.");
        }
      }
      if (entries.size >= APP_VIEWS_PER_WINDOW)
        throw Error("Close another app before opening this one.");
      const entry: Entry = {
        owner: event.sender,
        workspaceId: input.workspaceId,
        appRoot: input.appRoot,
        viewId: input.viewId,
        canvasPlacementId: input.canvasPlacementId,
        publicationId: "",
        partition: "",
        colorScheme: input.colorScheme,
        editorTab: false,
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
      try {
        const active = await dependencies.activePublication(
          operation,
          input.appRoot,
          input.versionId,
        );
        operation.assertCurrent();
        if (entry.closed) throw Error("This app tab closed. Open the app again.");
        if (!active) {
          await close(entry);
          return { kind: "unapproved", viewId: input.viewId };
        }
        const { publicationId } = active;
        entry.partition = appViewPartition(input.workspaceId, input.appRoot, active.versionId);
        // The app's session opens no connection until the guard holds it.
        await guardPartition(entry.partition);
        const focusedPress = () =>
          !entry.closed && window.isFocused() && entry.guest?.isFocused() && recentlyPressed(entry);
        // A press comes after this open's operation ends, when its workspace can no longer be read. Main checks
        // this one is still attached before it writes.
        const workspace = operation.workspace;
        const main = active.versionId === "main";
        entry.editorTab = main && !entry.canvasPlacementId && input.inEditorTab === true;
        // Only where live reload runs: no one else's data or sign-ins reach this computer to test against.
        const visitors = liveReloadable(entry, workspace) && active.signIn === true;
        const visitor = visitors ? input.visitor : undefined;
        const actions: AppLaunchActions = {
          onNotice: (notice) =>
            emit(entry, { kind: "app-notice", viewId: entry.viewId, ...notice }),
          onCrash: (message) => emit(entry, { kind: "app-crashed", viewId: entry.viewId, message }),
          ...(visitor && {
            visitor: {
              user: visitor === "signedOut" ? null : APP_PREVIEW_VISITORS[visitor],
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
          ...(main &&
            (entry.editorTab || entry.canvasPlacementId) &&
            !visitor && {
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
            }),
          ...(entry.editorTab &&
            !visitor && {
              workSummary: true,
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
        const launch = await dependencies.launch(operation, publicationId, actions);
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
          liveReload: liveReloadable(entry, operation.workspace),
          visitors,
        };
      } catch (error) {
        await close(entry);
        if (error instanceof LocalAppNeedsApprovalError)
          return { kind: "unapproved", viewId: input.viewId };
        if (error instanceof CollectionsRefusalError) throw error;
        if (
          error instanceof Error &&
          error.message === "Close another app before opening this one."
        )
          throw error;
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
    /** Rebuilds each live-reloading app whose source changed. No paths: anything may have changed. */
    filesChanged(workspaceId: string, paths: readonly string[] | null) {
      for (const entries of issuedByOwner.values())
        for (const entry of entries.values()) {
          const live = entry.live;
          if (
            live &&
            entry.workspaceId === workspaceId &&
            (!paths ||
              paths.some((path) => live.inputs.has(path) || path.startsWith(`${entry.appRoot}/`)))
          )
            schedule(entry);
        }
    },
    async closeWorkspace(workspaceId: string) {
      await Promise.all(
        [...issuedByOwner.values()]
          .flatMap((entries) => [...entries.values()])
          .filter((entry) => entry.workspaceId === workspaceId)
          .map(close),
      );
    },
  };
}
