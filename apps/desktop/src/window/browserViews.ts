import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  clipboard,
  Menu,
  session,
  type IpcMainInvokeEvent,
  type WebContents,
  type WebPreferences,
} from "electron";
import {
  appViewLimitError,
  type BrowserViewEvent,
  type BrowserViewRequest,
  type BrowserViewResult,
} from "../ipc/bridgeContract";
import { CHANNELS } from "../ipc/channels";
import {
  startAppNetworkGuard,
  type AppNetworkConnect,
  type AppNetworkGuard,
  type AppNetworkLookup,
} from "../security/appNetworkGuard";
import { isInternalLoopbackPort } from "../security/internalLoopbackPorts";
import { isLoopbackHostname } from "../security/loopback";
import {
  appViewShortcut,
  canvasInputPoint,
  forwardHistoryButtons,
  hardenAppSession,
} from "./appViews";
import { SessionControl } from "./browserSessionControl";
import {
  BROWSER_LAUNCH_PREFIX,
  registerWebviewKind,
  webviewCount,
  webviewLimit,
} from "./webviewGate";

type Profile = Extract<BrowserViewRequest, { action: "open" }>["profile"];
type CanvasPhase = Extract<BrowserViewEvent, { kind: "canvas-input" }>["phase"];
export const BROWSER_DEFAULT_PARTITION = "persist:dohc-browser:default";
/** browserViewPreload.ts sends [screenX, screenY, deltaY in pixels] on this channel, or nothing for an ordinary scroll. */
export const BROWSER_WHEEL_CHANNEL = "dohc:browser-view-wheel";
/** browserViewPreload.ts sends the link an Alt or Option click opens beside the page. */
export const BROWSER_LINK_CHANNEL = "dohc:browser-view-link";
// Like Chromium's popup blocker: a page opens a window, a tab or another app within 5 s of a real press, once per press.
const ACTIVATION_MS = 5_000;
const NOT_A_PRESS = new Set(["Escape", "Control", "Shift", "Alt", "Meta", "AltGraph"]);
// Notifications could pass for dohc's own. Local fonts expose a fingerprint and font files. Devices, media and screen
// capture stay with the person's own browser.
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen", "pointerLock"]);
const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const GREASE_VERSIONS = ["8", "99", "24"];

/** Chromium's low-entropy client hints with no embedder brand, as Electron sends them on subresources. */
export function lowEntropyClientHints(
  chromeVersion: string,
  platform: NodeJS.Platform,
): Record<string, string> {
  const major = Number.parseInt(chromeVersion, 10);
  const grease = `"Not${GREASE_CHARS[major % 11]}A${GREASE_CHARS[(major + 1) % 11]}Brand";v="${GREASE_VERSIONS[major % 3]}"`;
  const chromium = `"Chromium";v="${major}"`;
  return {
    "sec-ch-ua": major % 2 === 0 ? `${grease}, ${chromium}` : `${chromium}, ${grease}`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"${platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux"}"`,
  };
}

/** Chrome's reduced User-Agent on this engine: Electron's own without its app and Electron tokens. */
export function chromeUserAgent(nativeUserAgent: string, chromeVersion: string): string {
  return nativeUserAgent.replace(
    /\(KHTML, like Gecko\) .* Safari\/537\.36$/u,
    `(KHTML, like Gecko) Chrome/${Number.parseInt(chromeVersion, 10)}.0.0.0 Safari/537.36`,
  );
}

const parse = (raw: string) => URL.parse(raw);
/** A page loads at the top of a browser view only over http or https, with no name and password in the address. */
export function browserViewNavigable(raw: string): boolean {
  const parsed = parse(raw);
  return (
    (parsed?.protocol === "http:" || parsed?.protocol === "https:") &&
    !parsed.username &&
    !parsed.password
  );
}
const onLoopback = (raw: string | undefined) => {
  const parsed = raw ? parse(raw) : null;
  return (
    !!parsed &&
    ["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) &&
    isLoopbackHostname(parsed.hostname)
  );
};
const trustworthy = (raw: string) => parse(raw)?.protocol === "https:" || onLoopback(raw);
// The origin of the frame that asked, else its referrer or page. An opaque origin is "null".
function requester(details: Electron.OnBeforeRequestListenerDetails): string | undefined {
  let origin: string | undefined;
  try {
    origin = details.frame?.origin;
  } catch {
    // The frame is already gone.
  }
  return origin || details.referrer || details.webContents?.getURL();
}
/** Only a page on this computer reaches this computer's other local servers. */
export function browserPermissionAllowed(permission: string, requestingUrl: string): boolean {
  return (
    ALLOWED_PERMISSIONS.has(permission) ||
    (permission === "loopback-network" && onLoopback(requestingUrl))
  );
}

type MenuParams = Pick<
  Electron.ContextMenuParams,
  "linkURL" | "selectionText" | "isEditable" | "editFlags" | "formControlType"
>;
type Handoff = Extract<BrowserViewEvent, { kind: "context-action" }>["action"];
export interface BrowserMenuActions {
  link(use: "beside" | "external" | "copy", url: string): void;
  edit(command: "cut" | "copy" | "paste" | "selectAll"): void;
  history(command: "back" | "forward" | "reload"): void;
  handoff(action: Handoff, selectionText: string | undefined): void;
  inspect(): void;
}
/** A web page's right-click menu. It hands on only what Chromium reported, and never a password field's text. */
export function browserContextMenuTemplate(
  params: MenuParams,
  history: { canGoBack: boolean; canGoForward: boolean },
  actions: BrowserMenuActions,
): Electron.MenuItemConstructorOptions[] {
  const flags = params.editFlags;
  const password = params.formControlType === "input-password";
  const selection = password ? "" : params.selectionText.trim().slice(0, 8000);
  const link = params.linkURL && browserViewNavigable(params.linkURL) ? params.linkURL : "";
  const item = (label: string, click: () => void, enabled = true) => ({ label, click, enabled });
  const edit = (label: string, command: Parameters<BrowserMenuActions["edit"]>[0], on: boolean) =>
    item(label, () => actions.edit(command), on);
  const groups = [
    link
      ? [
          item("Open link beside", () => actions.link("beside", link)),
          item("Open link in external browser", () => actions.link("external", link)),
          item("Copy link address", () => actions.link("copy", link)),
        ]
      : [],
    params.isEditable
      ? [
          edit("Cut", "cut", flags.canCut),
          edit("Copy", "copy", flags.canCopy),
          edit("Paste", "paste", flags.canPaste),
          edit("Select All", "selectAll", flags.canSelectAll),
        ]
      : params.selectionText
        ? [edit("Copy", "copy", flags.canCopy)]
        : [],
    [
      item("Back", () => actions.history("back"), history.canGoBack),
      item("Forward", () => actions.history("forward"), history.canGoForward),
      item("Reload", () => actions.history("reload")),
    ],
    [
      item("Clip to note", () => actions.handoff("clip-to-note", selection || undefined)),
      item("Add to Room draft", () => actions.handoff("add-to-room-draft", selection || undefined)),
    ],
    [item("Inspect element", actions.inspect)],
  ];
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) => (index === 0 ? group : [{ type: "separator" as const }, ...group]));
}

export function browserViewGuestPreferences(
  partition: string,
  preload: string,
): WebPreferences & { disablePopups: false } {
  return {
    partition,
    preload,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    // The wheel preload runs in each frame, so Ctrl+wheel over an embedded frame zooms the canvas too.
    nodeIntegrationInSubFrames: true,
    webviewTag: false,
    devTools: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    // Main decides each window the page opens.
    disablePopups: false,
  };
}

type HostRequest = Extract<BrowserViewEvent, { kind: "host-open" | "host-focus" }>;
type HostAsk<R = HostRequest> = R extends HostRequest ? Omit<R, "requestId"> : never;
type HostAnswer = { placementId?: string | undefined; error?: string | undefined };
const CLOSED = "The workspace window closed before showing this page.";
export interface BrowserViewEntry {
  owner: WebContents;
  workspaceId: string;
  canvasId: string;
  viewId: string;
  placementId: string;
  profile: Profile;
  partition: string;
  token: string;
  url: string;
  /** The address the page last set out for, committed or not. */
  lastRequestedUrl: string;
  guest?: WebContents;
  attached: boolean;
  closed: boolean;
  failed: { code: number; description: string } | null;
  crashed: boolean;
  lastPress?: number;
  popups: Set<BrowserWindow>;
  control: SessionControl;
  /** The input events an agent sent and the page has yet to see, such as `mouseDown` or `key:Enter`. */
  synthetic: string[];
  auth?: { challengeId: string; host: string; realm: string; answer(...login: string[]): void };
  removeLifetime(): void;
}
type Entry = BrowserViewEntry;

export function registerBrowserViews(
  dependencies: {
    /** The built browserViewPreload.ts. */
    preload?: string;
    /** Test builds only: a stand-in for DNS and for the connections the network guard opens. */
    network?: { lookup?: AppNetworkLookup; connect?: AppNetworkConnect };
  } = {},
) {
  const preload =
    dependencies.preload ?? join(import.meta.dirname, "../preload/browser-view-preload.cjs");
  const byOwner = new Map<number, Map<string, Entry>>();
  // Each view's guest and the sign-in windows it opened.
  const byGuest = new Map<number, Entry>();
  const windowTokens = new Map<number, string>();
  const incognitoPartition = (ownerId: number) =>
    `dohc-browser:incognito:${windowTokens.get(ownerId)}`;
  const configured = new Set<string>();
  const proxied = new Map<string, Promise<void>>();
  // An Incognito partition being emptied. A page opens in it only once it is.
  const clearing = new Map<string, Promise<void>>();
  const pendingByView = new Map<string, Promise<BrowserViewResult>>();
  // What an agent asked a window to do with a page, until the window answers.
  const hostRequests = new Map<
    string,
    { ownerId: number; workspaceId: string; settle(answer: HostAnswer): void }
  >();
  // Set by the agent automation driver: an address an agent may not take a page to.
  let refuse = (_entry: Entry, _url: string) => false;
  let guard: Promise<AppNetworkGuard> | undefined;

  const send = (owner: WebContents, event: BrowserViewEvent) => {
    if (!owner.isDestroyed()) owner.send(CHANNELS.browserViewEvent, event);
  };
  const emit = (entry: Entry, event: BrowserViewEvent) => {
    if (!entry.closed) send(entry.owner, event);
  };
  const state = (entry: Entry) => {
    const guest = entry.guest;
    if (!guest || guest.isDestroyed()) return;
    emit(entry, {
      kind: "state",
      viewId: entry.viewId,
      url: guest.getURL(),
      title: guest.getTitle(),
      loading: guest.isLoading(),
      canGoBack: guest.navigationHistory.canGoBack(),
      canGoForward: guest.navigationHistory.canGoForward(),
      failed: entry.failed,
      crashed: entry.crashed,
      profile: entry.profile,
      control: entry.control.controller,
      auth: entry.auth
        ? { challengeId: entry.auth.challengeId, host: entry.auth.host, realm: entry.auth.realm }
        : null,
    });
  };
  // Without a name and password the server's sign-in fails, as a dismissed prompt would.
  const answerAuth = (entry: Entry, ...login: string[]) => {
    const auth = entry.auth;
    if (!auth) return;
    entry.auth = undefined;
    auth.answer(...login);
    state(entry);
  };
  const canvasInput = (
    entry: Entry,
    phase: CanvasPhase,
    delta = 0,
    mouse?: Pick<Electron.MouseInputEvent, "globalX" | "globalY">,
  ) => {
    const point = entry.closed ? null : canvasInputPoint(entry.owner, mouse);
    if (point)
      emit(entry, {
        kind: "canvas-input",
        viewId: entry.viewId,
        placementId: entry.placementId,
        phase,
        delta,
        ...point,
      });
  };
  // A press counts once, for whatever it opens first. Nothing opens while an agent holds the page.
  const takePress = (entry: Entry) => {
    const pressed =
      entry.lastPress !== undefined &&
      Date.now() - entry.lastPress <= ACTIVATION_MS &&
      entry.synthetic.length === 0 &&
      entry.control.controller !== "agent";
    entry.lastPress = undefined;
    return pressed;
  };
  // The event an agent sent, the first time the page sees it. Anything else is the person's.
  const expected = (entry: Entry, event: string) => {
    const at = entry.synthetic.indexOf(event);
    if (at >= 0) entry.synthetic.splice(at, 1);
    return at >= 0;
  };
  // http and https load in the page. A mail link leaves dohc after a press, through the renderer's openExternalUrl.
  const external = (entry: Entry, raw: string) => {
    if (takePress(entry) && parse(raw)?.protocol === "mailto:")
      emit(entry, { kind: "external-link", viewId: entry.viewId, url: raw });
  };

  // Cookies, storage, the HTTP and sign-in caches and open connections all go.
  const clear = (ownerId: number, partition: string) => {
    const browserSession = session.fromPartition(partition);
    const cleared = (clearing.get(partition) ?? Promise.resolve())
      .then(async () => {
        await browserSession.closeAllConnections();
        await Promise.all([browserSession.clearData(), browserSession.clearAuthCache()]);
      })
      .catch(() => {
        // Never reuse an Incognito partition whose cleanup failed; allocate a fresh one for this window.
        if (windowTokens.has(ownerId) && incognitoPartition(ownerId) === partition) {
          windowTokens.set(ownerId, randomBytes(16).toString("hex"));
          configured.delete(partition);
          proxied.delete(partition);
        }
      });
    clearing.set(partition, cleared);
    void cleared.then(() => {
      if (clearing.get(partition) === cleared) clearing.delete(partition);
    });
  };
  const close = (entry: Entry) => {
    if (entry.closed) return;
    answerAuth(entry);
    entry.closed = true;
    entry.control.close();
    entry.removeLifetime();
    const views = byOwner.get(entry.owner.id);
    if (views?.get(entry.viewId) === entry) views.delete(entry.viewId);
    for (const [id, owned] of byGuest) if (owned === entry) byGuest.delete(id);
    for (const popup of entry.popups) if (!popup.isDestroyed()) popup.destroy();
    if (entry.guest && !entry.guest.isDestroyed())
      entry.guest.close({ waitForBeforeUnload: false });
    // An Incognito session lasts as long as one of its window's views shows it.
    if (
      entry.profile === "incognito" &&
      ![...(views?.values() ?? [])].some((view) => view.partition === entry.partition)
    )
      clear(entry.owner.id, entry.partition);
  };
  const closeOwner = (ownerId: number) => {
    for (const entry of [...(byOwner.get(ownerId)?.values() ?? [])]) close(entry);
    for (const request of [...hostRequests.values()])
      if (request.ownerId === ownerId) request.settle({ error: CLOSED });
  };
  const ownerViews = (owner: WebContents) => {
    let views = byOwner.get(owner.id);
    if (views) return views;
    const created = new Map<string, Entry>();
    byOwner.set(owner.id, created);
    windowTokens.set(owner.id, randomBytes(16).toString("hex"));
    const retire = () => closeOwner(owner.id);
    owner.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument) retire();
    });
    owner.once("destroyed", () => {
      retire();
      // The window's Incognito partition is never used again.
      const incognito = incognitoPartition(owner.id);
      configured.delete(incognito);
      proxied.delete(incognito);
      clearing.delete(incognito);
      byOwner.delete(owner.id);
      windowTokens.delete(owner.id);
    });
    const window = BrowserWindow.fromWebContents(owner);
    window?.once("closed", retire);
    forwardHistoryButtons(window, (shortcut) => {
      const entry = [...created.values()].find((view) => !view.closed && view.guest?.isFocused());
      if (entry) emit(entry, { kind: "shortcut", viewId: entry.viewId, ...shortcut });
      return !!entry;
    });
    return created;
  };

  // One guard for every browser session: the internet and a person's own servers on an explicit loopback name.
  const sharedGuard = () => {
    if (!guard) {
      const started = startAppNetworkGuard({
        ...dependencies.network,
        mode: "browser",
        isInternalPort: isInternalLoopbackPort,
      });
      guard = started;
      started.catch(() => {
        if (guard === started) guard = undefined;
      });
    }
    return guard;
  };
  const prepare = async (partition: string) => {
    // Sites refuse the app and Electron tokens. Workers and a sign-in popup's first load read
    // app.userAgentFallback, so pin dohc's default session to its native user agent first.
    const nativeUserAgent = app.userAgentFallback;
    const chromeUa = chromeUserAgent(nativeUserAgent, process.versions.chrome);
    if (chromeUa !== nativeUserAgent) {
      session.defaultSession.setUserAgent(nativeUserAgent);
      app.userAgentFallback = chromeUa;
    }
    const browserSession = session.fromPartition(partition);
    if (!configured.has(partition)) {
      configured.add(partition);
      hardenAppSession(browserSession, (item, contents) => {
        const entry = contents && byGuest.get(contents.id);
        if (entry)
          emit(entry, {
            kind: "download-blocked",
            viewId: entry.viewId,
            filename: item.getFilename(),
            asked: item.hasUserGesture(),
          });
      });
      browserSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
        callback(browserPermissionAllowed(permission, details.requestingUrl)),
      );
      browserSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
        browserPermissionAllowed(permission, requestingOrigin),
      );
      browserSession.setUserAgent(chromeUa);
      const hints = lowEntropyClientHints(process.versions.chrome, process.platform);
      // Electron adds client hints to subresources only; sites that compare them across a session reject navigations
      // without them. A session has one listener, so any other header change joins this one.
      browserSession.webRequest.onBeforeSendHeaders(
        { urls: ["http://*/*", "https://*/*"] },
        ({ url, resourceType, requestHeaders }, callback) =>
          callback(
            (resourceType === "mainFrame" || resourceType === "subFrame") &&
              trustworthy(url) &&
              !Object.keys(requestHeaders).some((name) => name.toLowerCase() === "sec-ch-ua")
              ? { requestHeaders: { ...requestHeaders, ...hints } }
              : {},
          ),
      );
      // The guard sees a connection to this computer but not the page that asked for it. Only a page on this
      // computer reaches it from inside the page; a person still opens a local address at the top.
      browserSession.webRequest.onBeforeRequest((details, callback) =>
        callback({
          cancel:
            details.resourceType !== "mainFrame" &&
            onLoopback(details.url) &&
            !onLoopback(requester(details)),
        }),
      );
    }
    let ready = proxied.get(partition);
    if (!ready) {
      ready = sharedGuard().then((shared) => browserSession.setProxy(shared.proxy));
      ready.catch(() => proxied.delete(partition));
      proxied.set(partition, ready);
    }
    await ready;
    // A page opens in an Incognito partition only once the last one's data is gone.
    await clearing.get(partition);
  };

  const attach = (entry: Entry, guest: WebContents) => {
    entry.guest = guest;
    byGuest.set(guest.id, entry);
    // WebRTC sends UDP past any proxy. With this it uses only TCP, which goes through the network guard.
    guest.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    // The guest attaches blank. Main loads the page once Electron attaches it.
    const load = (_event: Electron.Event, contents: WebContents) => {
      if (contents !== guest) return;
      entry.owner.off("did-attach-webview", load);
      if (!entry.closed) guest.loadURL(entry.url).catch(() => {});
    };
    entry.owner.on("did-attach-webview", load);
    const navigate = (details: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
      if (refuse(entry, details.url)) return details.preventDefault();
      if (!details.isMainFrame) return;
      if (!browserViewNavigable(details.url)) {
        details.preventDefault();
        return external(entry, details.url);
      }
      entry.lastRequestedUrl = details.url;
    };
    guest.on("will-navigate", navigate);
    guest.on("will-redirect", navigate);
    guest.on("will-frame-navigate", (details) => {
      if (!details.isMainFrame) navigate(details);
    });
    guest.setWindowOpenHandler(({ url, disposition }) => {
      if (!browserViewNavigable(url) && url !== "about:blank") {
        external(entry, url);
        return { action: "deny" };
      }
      if (!takePress(entry)) return { action: "deny" };
      // A sign-in popup keeps its opener, in the same session.
      if (disposition === "new-window")
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            webPreferences: {
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              nodeIntegrationInSubFrames: false,
              webviewTag: false,
              webSecurity: true,
              allowRunningInsecureContent: false,
              navigateOnDragDrop: false,
            },
          },
        };
      if (
        (disposition === "foreground-tab" || disposition === "background-tab") &&
        url !== "about:blank"
      )
        emit(entry, {
          kind: "open-link-beside",
          viewId: entry.viewId,
          url,
          background: disposition === "background-tab",
        });
      return { action: "deny" };
    });
    guest.on("did-create-window", (popup) => {
      const contents = popup.webContents;
      const id = contents.id;
      entry.popups.add(popup);
      // A download in the popup is reported on its view.
      byGuest.set(id, entry);
      const forget = () => {
        entry.popups.delete(popup);
        if (byGuest.get(id) === entry) byGuest.delete(id);
      };
      popup.once("closed", forget);
      contents.once("destroyed", forget);
      if (entry.closed) return popup.destroy();
      contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      const guardPopup = (details: {
        url: string;
        isMainFrame: boolean;
        preventDefault(): void;
      }) => {
        const blank =
          details.url === "about:blank" && ["", "about:blank"].includes(contents.getURL());
        if (details.isMainFrame && !browserViewNavigable(details.url) && !blank)
          details.preventDefault();
      };
      contents.on("will-navigate", guardPopup);
      contents.on("will-redirect", guardPopup);
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
    });
    const human = () => {
      entry.lastPress = Date.now();
      entry.control.noteHumanInput();
    };
    guest.on("before-mouse-event", (event, mouse) => {
      if (expected(entry, mouse.type)) return;
      if (
        mouse.button === "middle" &&
        (mouse.type === "mouseDown" || mouse.type === "mouseMove" || mouse.type === "mouseUp")
      ) {
        event.preventDefault();
        const phase = { mouseDown: "start", mouseMove: "move", mouseUp: "end" } as const;
        canvasInput(entry, phase[mouse.type], 0, mouse);
        return;
      }
      if (mouse.type !== "mouseDown") return;
      human();
      canvasInput(entry, "focus", 0, mouse);
    });
    guest.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || expected(entry, `key:${input.key}`)) return;
      if (!input.isAutoRepeat && !NOT_A_PRESS.has(input.key)) canvasInput(entry, "stop");
      if (!input.isComposing && input.key === "Escape") canvasInput(entry, "cancel");
      const shortcut = appViewShortcut(input, process.platform);
      if (shortcut) {
        event.preventDefault();
        if (input.key === "F6") return canvasInput(entry, "heading");
        emit(entry, { kind: "shortcut", viewId: entry.viewId, ...shortcut });
      } else if (!NOT_A_PRESS.has(input.key)) human();
    });
    guest.ipc.on(BROWSER_WHEEL_CHANNEL, (_event, ...values: unknown[]) => {
      if (!values.length) {
        if (!entry.synthetic.includes("mouseWheel")) canvasInput(entry, "stop");
        return;
      }
      if (values.length !== 3 || !values.every((value) => Number.isFinite(value))) return;
      const [globalX, globalY, delta] = values as [number, number, number];
      canvasInput(entry, "zoom", delta, { globalX, globalY });
    });
    guest.ipc.on(BROWSER_LINK_CHANNEL, (_event, url: unknown) => {
      if (typeof url === "string" && browserViewNavigable(url) && takePress(entry))
        emit(entry, { kind: "open-link-beside", viewId: entry.viewId, url, background: false });
    });
    guest.on("context-menu", (_event, params) => {
      const window = BrowserWindow.fromWebContents(entry.owner);
      if (entry.closed || !window) return;
      const { viewId } = entry;
      const alive = () => !entry.closed && !guest.isDestroyed();
      const template = browserContextMenuTemplate(
        params,
        {
          canGoBack: guest.navigationHistory.canGoBack(),
          canGoForward: guest.navigationHistory.canGoForward(),
        },
        {
          link: (use, url) =>
            use === "copy"
              ? clipboard.writeText(url)
              : emit(
                  entry,
                  use === "beside"
                    ? { kind: "open-link-beside", viewId, url, background: false }
                    : { kind: "external-link", viewId, url },
                ),
          edit: (command) => alive() && guest[command](),
          history: (command) =>
            alive() &&
            (command === "reload"
              ? guest.reload()
              : guest.navigationHistory[command === "back" ? "goBack" : "goForward"]()),
          handoff: (action, selectionText) =>
            emit(entry, {
              kind: "context-action",
              viewId,
              action,
              ...(selectionText && { selectionText }),
            }),
          inspect: () => alive() && guest.inspectElement(params.x, params.y),
        },
      );
      Menu.buildFromTemplate(template).popup({ window });
    });
    const update = () => state(entry);
    guest.on("did-start-navigation", (event) => {
      // History and the browser's own loads reach no address the driver refuses either.
      if (refuse(entry, event.url)) return guest.stop();
      if (!event.isMainFrame || event.isSameDocument) return;
      entry.lastRequestedUrl = event.url;
      entry.failed = null;
      entry.crashed = false;
      answerAuth(entry);
    });
    guest.on("did-start-loading", update);
    guest.on("did-stop-loading", update);
    guest.on("did-navigate", () => {
      // A press on one page opens nothing from the next once it commits.
      entry.lastPress = undefined;
      entry.control.bumpNavigation();
      update();
    });
    // dohc's network guard never asks for a password, so a proxy's challenge fails.
    guest.on("login", (event, _details, info, callback) => {
      event.preventDefault();
      answerAuth(entry);
      if (info.isProxy || entry.closed) return callback();
      const challengeId = randomBytes(12).toString("base64url");
      const [host, realm] = [info.host.slice(0, 200), info.realm.slice(0, 200)];
      entry.auth = { challengeId, host, realm, answer: callback };
      update();
    });
    guest.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (isMainFrame) entry.control.bumpNavigation(true);
      update();
    });
    guest.on("page-title-updated", update);
    guest.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      // -3 is a load the page or a new navigation stopped.
      if (!isMainFrame || code === -3) return;
      entry.failed = { code, description };
      update();
    });
    guest.on("render-process-gone", () => {
      entry.crashed = true;
      answerAuth(entry);
      update();
    });
    guest.once("destroyed", () => {
      entry.owner.off("did-attach-webview", load);
      close(entry);
    });
  };
  registerWebviewKind(
    "browser",
    (owner, params) => {
      const token = params.partition?.slice(BROWSER_LAUNCH_PREFIX.length);
      const entry = [...(byOwner.get(owner.id)?.values() ?? [])].find(
        (view) => !view.closed && !view.attached && view.token === token,
      );
      if (!entry) return undefined;
      // A launch admits one guest.
      entry.attached = true;
      return {
        partition: entry.partition,
        preferences: browserViewGuestPreferences(entry.partition, preload),
        withoutSrc: true,
        attach: (guest) => !entry.closed && (attach(entry, guest), true),
      };
    },
    (ownerId) => byOwner.get(ownerId)?.size ?? 0,
  );

  // The desktop:browser-view row's handler. The row admits only a trusted sender, inside the workspace open in its window.
  const browserView = async (
    input: BrowserViewRequest,
    {
      event,
      operation,
    }: { event: IpcMainInvokeEvent; operation: { signal: AbortSignal; assertCurrent(): void } },
  ): Promise<BrowserViewResult> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.webContents !== event.sender)
      throw Error("Open this page from its workspace window.");
    if (input.action === "hostAck") {
      const request = hostRequests.get(input.requestId);
      const accepted =
        request?.ownerId === event.sender.id && request.workspaceId === input.workspaceId;
      // A window showing another workspace by now can only turn the request down.
      if (request?.ownerId === event.sender.id)
        request.settle(accepted ? input : { error: CLOSED });
      // Empty viewId tells the window this request was already cancelled so it starts no guest.
      return { kind: "done", viewId: accepted ? input.requestId : "" };
    }
    const views = ownerViews(event.sender);
    const { viewId } = input;
    const execute = async (): Promise<BrowserViewResult> => {
      operation.assertCurrent();
      const current = views.get(viewId);
      if (current && current.workspaceId !== input.workspaceId)
        throw Error("This page belongs to another workspace.");
      if (input.action === "close") {
        if (current) close(current);
        return { kind: "done", viewId };
      }
      if (input.action === "open") {
        if (!browserViewNavigable(input.url))
          throw Error("Open a web address that starts with http:// or https://.");
        // The view it replaces goes first, so a sole Incognito view's data is gone before the new page loads.
        if (current) close(current);
        let partition =
          input.profile === "default"
            ? BROWSER_DEFAULT_PARTITION
            : incognitoPartition(event.sender.id);
        if (input.profile === "incognito") {
          await clearing.get(partition);
          operation.assertCurrent();
          // If cleanup failed, clear() rotated the window's token to a fresh partition.
          partition = incognitoPartition(event.sender.id);
        }
        // The session opens no connection until the guard holds it.
        await prepare(partition);
        operation.assertCurrent();
        const used = webviewCount(event.sender.id);
        const limit = webviewLimit(event.sender.id);
        if (used >= limit) throw Error(appViewLimitError(used, limit));
        const entry: Entry = {
          owner: event.sender,
          workspaceId: input.workspaceId,
          canvasId: input.canvasId,
          viewId,
          placementId: input.placementId,
          profile: input.profile,
          partition,
          token: randomBytes(24).toString("base64url"),
          url: input.url,
          lastRequestedUrl: input.url,
          attached: false,
          closed: false,
          failed: null,
          crashed: false,
          popups: new Set(),
          control: new SessionControl({
            onChange() {
              // A press the person made before an agent took the page opens nothing for the agent.
              if (entry.control.controller === "agent") entry.lastPress = undefined;
              state(entry);
            },
          }),
          synthetic: [],
          removeLifetime() {},
        };
        views.set(viewId, entry);
        const retire = () => close(entry);
        operation.signal.addEventListener("abort", retire, { once: true });
        entry.removeLifetime = () => operation.signal.removeEventListener("abort", retire);
        return { kind: "opened", viewId, partition: `${BROWSER_LAUNCH_PREFIX}${entry.token}` };
      }
      const guest = current?.guest;
      if (!current || current.closed || !guest || guest.isDestroyed())
        throw Error("Open this page before using it.");
      if (input.action === "auth") {
        if (current.auth?.challengeId === input.challengeId)
          if (input.cancel) answerAuth(current);
          else answerAuth(current, input.username ?? "", input.password ?? "");
        return { kind: "done", viewId };
      }
      // The person's own toolbar takes the page back from an agent, and leaves any sign-in unanswered.
      if (input.action !== "toggleDevTools") {
        current.control.noteHumanInput();
        answerAuth(current);
      }
      switch (input.action) {
        case "navigate":
          if (!browserViewNavigable(input.url))
            throw Error("Open a web address that starts with http:// or https://.");
          guest.loadURL(input.url).catch(() => {});
          break;
        case "back":
          guest.navigationHistory.goBack();
          break;
        case "forward":
          guest.navigationHistory.goForward();
          break;
        case "reload":
          guest.reload();
          break;
        case "stop":
          guest.stop();
          break;
        case "toggleDevTools":
          if (guest.isDevToolsOpened()) guest.closeDevTools();
          else guest.openDevTools({ mode: "detach" });
          break;
      }
      return { kind: "done", viewId };
    };
    // One view's calls run in order, so a close waits for the open before it and leaves nothing behind.
    const key = `${event.sender.id}:${viewId}`;
    const pending = (pendingByView.get(key) ?? Promise.resolve()).catch(() => {}).then(execute);
    pendingByView.set(key, pending);
    try {
      return await pending;
    } finally {
      if (pendingByView.get(key) === pending) pendingByView.delete(key);
    }
  };
  const entries = () => [...byOwner.values()].flatMap((views) => [...views.values()]);
  return {
    browserView,
    closeOwner,
    closeWorkspace(workspaceId: string) {
      for (const entry of entries()) if (entry.workspaceId === workspaceId) close(entry);
      for (const request of [...hostRequests.values()])
        if (request.workspaceId === workspaceId) request.settle({ error: CLOSED });
    },
    // What the agent automation driver uses. It never reaches a view except through a workspace window.
    automation: {
      entries,
      close,
      send,
      guard(rule: typeof refuse) {
        refuse = rule;
      },
      /** Sends an agent's input. The page takes the `event` it raises as no one's, and any other as the person's. */
      async synthetic<A>(entry: Entry, event: string | null, run: () => Promise<A>): Promise<A> {
        entry.lastPress = undefined;
        if (event) entry.synthetic.push(event);
        try {
          return await run();
        } finally {
          if (event) expected(entry, event);
        }
      },
      /** Asks the window to place, show or focus a page, and resolves with its placement once the window has. */
      ask(owner: WebContents, request: HostAsk, signal: AbortSignal) {
        if (owner.isDestroyed()) return Promise.reject(Error(CLOSED));
        // Closing or reloading the window turns the request down.
        ownerViews(owner);
        return new Promise<string>((resolve, reject) => {
          if (signal.aborted) return reject(signal.reason);
          const requestId = randomBytes(12).toString("base64url");
          const settle = (answer: HostAnswer) => {
            hostRequests.delete(requestId);
            signal.removeEventListener("abort", abort);
            if (answer.placementId) resolve(answer.placementId);
            else reject(Error(answer.error || "dohc could not show this page on its canvas."));
          };
          const abort = () => (hostRequests.delete(requestId), reject(signal.reason));
          signal.addEventListener("abort", abort, { once: true });
          hostRequests.set(requestId, {
            ownerId: owner.id,
            workspaceId: request.workspaceId,
            settle,
          });
          send(owner, { ...request, requestId });
        });
      },
    },
  };
}
