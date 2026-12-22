import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
const NATIVE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) dohc/0.4.0 Chrome/150.0.7871.212 Electron/43.3.0 Safari/537.36";
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      userAgentFallback:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) dohc/0.4.0 Chrome/150.0.7871.212 Electron/43.3.0 Safari/537.36",
    }),
    screen: { getCursorScreenPoint: () => ({ x: 300, y: 180 }) },
    BrowserWindow: { fromWebContents: vi.fn() },
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
    clipboard: { writeText: vi.fn() },
    session: {
      defaultSession: { setUserAgent: vi.fn() },
      fromPartition: vi.fn(),
    },
  };
});
import {
  app,
  BrowserWindow,
  Menu,
  session,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import {
  appViewLimitError,
  BrowserViewRequest,
  type BrowserViewResult,
} from "../ipc/bridgeContract";
import { CHANNELS } from "../ipc/channels";
import {
  BROWSER_DEFAULT_PARTITION,
  BROWSER_LINK_CHANNEL,
  BROWSER_WHEEL_CHANNEL,
  browserContextMenuTemplate,
  browserPermissionAllowed,
  browserViewNavigable,
  chromeUserAgent,
  lowEntropyClientHints,
  registerBrowserViews,
} from "./browserViews";
import { installWebviewGate, registerWebviewKind } from "./webviewGate";

let nextId = 5000;
// Electron's main process reports its Chromium; Node, which runs these tests, has none.
const CHROME = "150.0.7871.212";
beforeAll(() => {
  Object.defineProperty(process.versions, "chrome", { value: CHROME, configurable: true });
});
afterAll(() => {
  Reflect.deleteProperty(process.versions, "chrome");
});
afterEach(() => {
  app.removeAllListeners();
  app.userAgentFallback = NATIVE_UA;
  vi.clearAllMocks();
  registerWebviewKind(
    "app",
    () => undefined,
    () => 0,
  );
});

type Handler = (...args: never[]) => unknown;
function fakeSession() {
  const handlers: Record<string, Handler> = {};
  return Object.assign(new EventEmitter(), {
    handlers,
    setPermissionRequestHandler: vi.fn((handler: Handler) => (handlers.request = handler)),
    setPermissionCheckHandler: vi.fn((handler: Handler) => (handlers.check = handler)),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    getUserAgent: () =>
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) dohc/0.4.0 Chrome/150.0.7871.212 Electron/43.3.0 Safari/537.36",
    setUserAgent: vi.fn(),
    webRequest: {
      onBeforeSendHeaders: vi.fn((_filter: unknown, handler: Handler) => {
        handlers.headers = handler;
      }),
      onBeforeRequest: vi.fn((handler: Handler) => {
        handlers.request_ = handler;
      }),
    },
    setProxy: vi.fn(async (_config: Electron.ProxyConfig) => {}),
    closeAllConnections: vi.fn(async () => {}),
    clearData: vi.fn(async () => {}),
    clearAuthCache: vi.fn(async () => {}),
  });
}
type FakeSession = ReturnType<typeof fakeSession>;

function fakeOwner() {
  const owner = Object.assign(new EventEmitter(), {
    id: nextId++,
    isDestroyed: (): boolean => false,
    send: vi.fn(),
    getZoomFactor: () => 2,
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: owner,
    isFocused: () => true,
    getContentBounds: () => ({ x: 100, y: -20 }),
  });
  return { owner, window };
}

function fixture() {
  const sessions = new Map<string, FakeSession>();
  vi.mocked(session.fromPartition).mockImplementation((name: string) => {
    if (!sessions.has(name)) sessions.set(name, fakeSession());
    return sessions.get(name) as unknown as Electron.Session;
  });
  const windows = new Map<unknown, unknown>();
  vi.mocked(BrowserWindow.fromWebContents).mockImplementation(
    (contents) => (windows.get(contents) ?? null) as Electron.BrowserWindow | null,
  );
  const manager = registerBrowserViews({ preload: "/dist/preload/browser-view-preload.cjs" });
  const lifetime = new AbortController();
  const operation = {
    signal: lifetime.signal,
    assertCurrent: () => lifetime.signal.throwIfAborted(),
  };
  const addOwner = (limit?: number) => {
    const created = fakeOwner();
    windows.set(created.owner, created.window);
    installWebviewGate(created.owner as unknown as WebContents, limit);
    return created;
  };
  const { owner, window } = addOwner();
  const call = (payload: unknown, sender: unknown = owner) =>
    manager.browserView(BrowserViewRequest.parse(payload), {
      event: { sender } as unknown as IpcMainInvokeEvent,
      operation,
    });
  const open = async (
    viewId = "one",
    options: { profile?: "default" | "incognito"; sender?: unknown; url?: string } = {},
  ) =>
    (await call(
      {
        action: "open",
        workspaceId: "w",
        viewId,
        canvasId: "canvas",
        placementId: `slot-${viewId}`,
        url: options.url ?? "https://example.com/start",
        profile: options.profile ?? "default",
      },
      options.sender,
    )) as Extract<BrowserViewResult, { kind: "opened" }>;
  /** The renderer mounts <webview partition=…> and Electron creates and attaches its guest. */
  const mount = (
    partition: string,
    target: { owner: typeof owner } = { owner },
    guestSession?: FakeSession,
  ) => {
    const event = { preventDefault: vi.fn() };
    const preferences: Record<string, unknown> = { preload: "evil", nodeIntegration: true };
    const params: Record<string, string> = {
      partition,
      src: "about:blank",
      preload: "evil",
      useragent: "evil",
    };
    target.owner.emit("will-attach-webview", event, preferences, params);
    if (event.preventDefault.mock.calls.length > 0) return { event, preferences, params };
    const guest = fakeGuest(
      target.owner,
      guestSession ?? sessions.get(preferences.partition as string)!,
    );
    app.emit("web-contents-created", {}, guest);
    target.owner.emit("did-attach-webview", {}, guest);
    return { event, preferences, params, guest };
  };
  return { manager, owner, window, sessions, lifetime, call, open, mount, addOwner };
}

function fakeGuest(owner: unknown, guestSession: unknown) {
  let url = "https://example.com/start";
  return Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: owner,
    session: guestSession,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    loadURL: vi.fn(async (next: string) => {
      url = next;
    }),
    getURL: () => url,
    getTitle: () => "Example",
    isLoading: () => false,
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    ipc: new EventEmitter(),
    reload: vi.fn(),
    stop: vi.fn(),
    isDevToolsOpened: () => false,
    openDevTools: vi.fn(),
    closeDevTools: vi.fn(),
  });
}
type FakeGuest = ReturnType<typeof fakeGuest>;

const sent = (owner: { send: ReturnType<typeof vi.fn> }) =>
  owner.send.mock.calls.map(([channel, event]) => {
    expect(channel).toBe(CHANNELS.browserViewEvent);
    return event as { kind: string } & Record<string, unknown>;
  });
const press = (guest: FakeGuest) =>
  guest.emit(
    "before-mouse-event",
    { preventDefault: vi.fn() },
    { type: "mouseDown", button: "left" },
  );

it("admits one guest per launch, in the profile's partition, with only main's preferences", async () => {
  const f = fixture();
  const opened = await f.open();
  expect(opened.partition).toMatch(/^dohc-launch:[A-Za-z0-9_-]{32}$/u);
  const first = f.mount(opened.partition);
  expect(first.event.preventDefault).not.toHaveBeenCalled();
  expect(first.preferences).toEqual({
    partition: BROWSER_DEFAULT_PARTITION,
    preload: "/dist/preload/browser-view-preload.cjs",
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: true,
    webviewTag: false,
    devTools: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    disablePopups: false,
  });
  // The guest attaches blank: Electron loads no src, and main loads the page once it attaches.
  expect(first.params).toEqual({ partition: BROWSER_DEFAULT_PARTITION });
  expect(first.guest!.loadURL).toHaveBeenCalledExactlyOnceWith("https://example.com/start");
  expect(first.guest!.close).not.toHaveBeenCalled();
  expect(first.guest!.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
  const again = f.mount(opened.partition);
  expect(again.event.preventDefault).toHaveBeenCalledOnce();
});

it("refuses a launch another window was issued, an unknown launch and a guest it didn't admit", async () => {
  const f = fixture();
  const opened = await f.open();
  const other = f.addOwner();
  expect(f.mount(opened.partition, other).event.preventDefault).toHaveBeenCalledOnce();
  expect(f.mount("dohc-launch:not-issued").event.preventDefault).toHaveBeenCalledOnce();
  // Without the launch prefix a request goes to the app gate, which knows no browser partition.
  expect(f.mount(BROWSER_DEFAULT_PARTITION).event.preventDefault).toHaveBeenCalledOnce();
  const stray = fakeGuest(f.owner, f.sessions.get(BROWSER_DEFAULT_PARTITION));
  app.emit("web-contents-created", {}, stray);
  expect(stray.close).toHaveBeenCalledOnce();
  // The issued launch still works, once, but a guest in another session is closed.
  const wrongSession = f.mount(opened.partition, { owner: f.owner }, fakeSession());
  expect(wrongSession.guest!.close).toHaveBeenCalledOnce();
  expect(wrongSession.guest!.loadURL).not.toHaveBeenCalled();
  expect(f.mount(opened.partition).event.preventDefault).toHaveBeenCalledOnce();
  // An admission goes only to a guest of the window that asked for it.
  const second = await f.open("two");
  f.owner.emit(
    "will-attach-webview",
    { preventDefault: vi.fn() },
    {},
    { partition: second.partition },
  );
  const elsewhere = fakeGuest(other.owner, f.sessions.get(BROWSER_DEFAULT_PARTITION));
  app.emit("web-contents-created", {}, elsewhere);
  expect(elsewhere.close).toHaveBeenCalledOnce();
  expect(elsewhere.loadURL).not.toHaveBeenCalled();
});

it("refuses a guest whose view closed between admission and creation", async () => {
  const f = fixture();
  const opened = await f.open();
  const event = { preventDefault: vi.fn() };
  const preferences: Record<string, unknown> = {};
  f.owner.emit("will-attach-webview", event, preferences, { partition: opened.partition });
  await f.call({ action: "close", workspaceId: "w", viewId: "one" });
  const guest = fakeGuest(f.owner, f.sessions.get(BROWSER_DEFAULT_PARTITION));
  app.emit("web-contents-created", {}, guest);
  expect(guest.close).toHaveBeenCalledOnce();
});

it("shares the window's guest limit with its apps", async () => {
  const f = fixture();
  registerWebviewKind(
    "app",
    () => undefined,
    (ownerId) => (ownerId === f.owner.id ? 5 : 0),
  );
  for (const viewId of ["a", "b", "c"]) await f.open(viewId);
  await expect(f.open("d")).rejects.toThrow(appViewLimitError(8, 8));
  // Opening a view again replaces it rather than adding one.
  expect((await f.open("c")).kind).toBe("opened");
  await f.call({ action: "close", workspaceId: "w", viewId: "a" });
  expect((await f.open("d")).kind).toBe("opened");
  // Another window has its own limit, and a small computer's window holds fewer.
  const small = f.addOwner(2);
  for (const viewId of ["a", "b"])
    expect((await f.open(viewId, { sender: small.owner })).kind).toBe("opened");
  await expect(f.open("c", { sender: small.owner })).rejects.toThrow(appViewLimitError(2, 2));
});

it("closes a view whose close arrived while it was still opening", async () => {
  const f = fixture();
  const opening = f.open("one", { profile: "incognito" });
  const closing = f.call({ action: "close", workspaceId: "w", viewId: "one" });
  const opened = await opening;
  expect(await closing).toEqual({ kind: "done", viewId: "one" });
  // The launch admits nothing and the window holds no view.
  expect(f.mount(opened.partition).event.preventDefault).toHaveBeenCalledOnce();
  const incognito = [...f.sessions.entries()].find(([name]) => name.includes("incognito"))![1];
  expect(incognito.clearData).toHaveBeenCalledOnce();
  const small = f.addOwner(1);
  await f.open("two", { sender: small.owner });
  await f.call({ action: "close", workspaceId: "w", viewId: "two" }, small.owner);
  await f.call({ action: "close", workspaceId: "w", viewId: "two" }, small.owner);
  expect((await f.open("three", { sender: small.owner })).kind).toBe("opened");
});

it("opens only http and https at the top level and sends a pressed mail link to the renderer", async () => {
  const f = fixture();
  await expect(f.open("one", { url: "file:///C:/secrets.txt" })).rejects.toThrow("http://");
  const { guest } = f.mount((await f.open()).partition);
  for (const url of [
    "file:///etc/passwd",
    "dohc-file://workspace/notes.md",
    "javascript:alert(1)",
    "chrome://settings",
    "data:text/html,hi",
    "view-source:https://example.com",
    "mailto:someone@example.com",
  ]) {
    const details = { url, isMainFrame: true, preventDefault: vi.fn() };
    guest!.emit("will-navigate", details);
    expect(details.preventDefault, url).toHaveBeenCalledOnce();
  }
  for (const url of ["https://example.com/next", "http://localhost:5173/"]) {
    const details = { url, isMainFrame: true, preventDefault: vi.fn() };
    guest!.emit("will-redirect", details);
    expect(details.preventDefault, url).not.toHaveBeenCalled();
  }
  const frame = { url: "data:text/html,frame", isMainFrame: false, preventDefault: vi.fn() };
  guest!.emit("will-navigate", frame);
  expect(frame.preventDefault).not.toHaveBeenCalled();
  expect(sent(f.owner).filter((event) => event.kind === "external-link")).toEqual([]);
  press(guest!);
  // Electron emits did-start-navigation before will-navigate for a clicked mailto: link.
  guest!.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  guest!.emit("will-navigate", {
    url: "mailto:someone@example.com",
    isMainFrame: true,
    preventDefault: vi.fn(),
  });
  expect(sent(f.owner).filter((event) => event.kind === "external-link")).toEqual([
    { kind: "external-link", viewId: "one", url: "mailto:someone@example.com" },
  ]);
  await expect(
    f.call({ action: "navigate", workspaceId: "w", viewId: "one", url: "javascript:alert(1)" }),
  ).rejects.toThrow("http://");
  await f.call({
    action: "navigate",
    workspaceId: "w",
    viewId: "one",
    url: "https://example.org/",
  });
  expect(guest!.loadURL).toHaveBeenLastCalledWith("https://example.org/");
  expect(browserViewNavigable("HTTPS://EXAMPLE.COM")).toBe(true);
  expect(browserViewNavigable("not a url")).toBe(false);
  expect(browserViewNavigable("https://user:pass@example.com/")).toBe(false);
  expect(browserViewNavigable("https://user@example.com/")).toBe(false);
  await expect(f.open("two", { url: "https://user:pass@example.com/" })).rejects.toThrow("http://");
  // A press on one page opens nothing from the page after it commits.
  press(guest!);
  guest!.emit("did-navigate");
  guest!.emit("will-navigate", {
    url: "mailto:other@example.com",
    isMainFrame: true,
    preventDefault: vi.fn(),
  });
  expect(sent(f.owner).filter((event) => event.kind === "external-link")).toHaveLength(1);
});

it("opens a pressed sign-in popup hardened in the same session, and other tabs beside the view", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const handler = guest!.setWindowOpenHandler.mock.calls[0]![0] as (details: {
    url: string;
    disposition: string;
  }) => { action: string; overrideBrowserWindowOptions?: Electron.BrowserWindowConstructorOptions };
  // No press, no window.
  expect(handler({ url: "https://accounts.example.com/", disposition: "new-window" })).toEqual({
    action: "deny",
  });
  press(guest!);
  const popup = handler({ url: "https://accounts.example.com/", disposition: "new-window" });
  expect(popup.action).toBe("allow");
  expect(popup.overrideBrowserWindowOptions?.webPreferences).toEqual({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
  });
  // The press opened one window.
  expect(handler({ url: "https://accounts.example.com/", disposition: "new-window" }).action).toBe(
    "deny",
  );
  let popupUrl = "";
  const contents = Object.assign(new EventEmitter(), {
    id: nextId++,
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    getURL: () => popupUrl,
  });
  let destroyed = false;
  const child = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => (destroyed = true)),
  });
  guest!.emit("did-create-window", child, { url: "about:blank" });
  expect(contents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
  const nested = contents.setWindowOpenHandler.mock.calls[0]![0] as () => unknown;
  expect(nested()).toEqual({ action: "deny" });
  const navigate = (url: string) => {
    const details = { url, isMainFrame: true, preventDefault: vi.fn() };
    contents.emit("will-navigate", details);
    return details.preventDefault.mock.calls.length === 0;
  };
  expect(navigate("about:blank")).toBe(true);
  expect(navigate("https://accounts.example.com/o/oauth2")).toBe(true);
  popupUrl = "https://accounts.example.com/o/oauth2";
  expect(navigate("about:blank")).toBe(false);
  expect(navigate("file:///etc/passwd")).toBe(false);
  expect(navigate("javascript:alert(1)")).toBe(false);
  // A download the popup starts is cancelled and reported on its view.
  const download = { getFilename: () => "invoice.pdf", cancel: vi.fn() };
  f.sessions.get(BROWSER_DEFAULT_PARTITION)!.emit("will-download", {}, download, contents);
  expect(download.cancel).toHaveBeenCalledOnce();
  expect(sent(f.owner).at(-1)).toEqual({
    kind: "download-blocked",
    viewId: "one",
    filename: "invoice.pdf",
  });
  press(guest!);
  expect(handler({ url: "https://example.com/doc", disposition: "foreground-tab" })).toEqual({
    action: "deny",
  });
  press(guest!);
  expect(handler({ url: "https://example.com/more", disposition: "background-tab" })).toEqual({
    action: "deny",
  });
  press(guest!);
  expect(handler({ url: "file:///etc/passwd", disposition: "new-window" })).toEqual({
    action: "deny",
  });
  expect(sent(f.owner).filter((event) => event.kind === "open-link-beside")).toEqual([
    { kind: "open-link-beside", viewId: "one", url: "https://example.com/doc", background: false },
    { kind: "open-link-beside", viewId: "one", url: "https://example.com/more", background: true },
  ]);
  // The popup lasts no longer than its view.
  await f.call({ action: "close", workspaceId: "w", viewId: "one" });
  expect(child.destroy).toHaveBeenCalledOnce();
  expect(guest!.close).toHaveBeenCalledOnce();
});

it("allows clipboard writes, fullscreen and pointer lock, and loopback access only to a page on this computer", async () => {
  const f = fixture();
  await f.open();
  const browserSession = f.sessions.get(BROWSER_DEFAULT_PARTITION)!;
  const request = browserSession.handlers.request as (
    contents: unknown,
    permission: string,
    callback: (granted: boolean) => void,
    details: { requestingUrl: string },
  ) => void;
  const check = browserSession.handlers.check as (
    contents: unknown,
    permission: string,
    origin: string,
  ) => boolean;
  const granted = (permission: string, url: string) => {
    let result: boolean | undefined;
    request(null, permission, (value) => (result = value), { requestingUrl: url });
    expect(check(null, permission, url)).toBe(result);
    return result;
  };
  for (const permission of ["clipboard-sanitized-write", "fullscreen", "pointerLock"])
    expect(granted(permission, "https://example.com/"), permission).toBe(true);
  for (const permission of [
    "notifications",
    "local-fonts",
    "media",
    "display-capture",
    "geolocation",
    "clipboard-read",
    "midi",
    "hid",
    "serial",
    "usb",
    "openExternal",
  ])
    expect(granted(permission, "https://example.com/"), permission).toBe(false);
  expect(granted("loopback-network", "http://localhost:3000/")).toBe(true);
  expect(granted("loopback-network", "https://127.0.0.1:8443/")).toBe(true);
  expect(granted("loopback-network", "http://[::1]:3000/")).toBe(true);
  expect(granted("loopback-network", "https://example.com/")).toBe(false);
  expect(granted("loopback-network", "http://192.168.1.4/")).toBe(false);
  expect(browserPermissionAllowed("loopback-network", "file:///C:/")).toBe(false);
  expect(browserSession.setDevicePermissionHandler).toHaveBeenCalled();
  expect(browserSession.setDisplayMediaRequestHandler).toHaveBeenCalled();
});

it("sends Chrome's user agent and its low-entropy client hints on trustworthy pages and frames", async () => {
  const f = fixture();
  await f.open();
  const browserSession = f.sessions.get(BROWSER_DEFAULT_PARTITION)!;
  const chrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
  // Default session keeps dohc's native user agent while browser pages, workers and sign-in popups inherit Chrome's.
  expect(session.defaultSession.setUserAgent).toHaveBeenCalledExactlyOnceWith(NATIVE_UA);
  expect(app.userAgentFallback).toBe(chrome);
  expect(browserSession.setUserAgent).toHaveBeenCalledExactlyOnceWith(chrome);
  expect(
    chromeUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) dohc/0.4.0 Chrome/150.0.7871.212 Electron/43.3.0 Safari/537.36",
      "150.0.7871.212",
    ),
  ).toBe(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  );
  // What Electron 43.3.0's Chromium sent on a page's fetch on Windows. It sent none on the page's own navigation.
  expect(lowEntropyClientHints("150.0.7871.212", "win32")).toEqual({
    "sec-ch-ua": `"Not;A=Brand";v="8", "Chromium";v="150"`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": `"Windows"`,
  });
  expect(lowEntropyClientHints(CHROME, "darwin")["sec-ch-ua-platform"]).toBe(`"macOS"`);
  expect(lowEntropyClientHints(CHROME, "linux")["sec-ch-ua-platform"]).toBe(`"Linux"`);
  const [filter] = browserSession.webRequest.onBeforeSendHeaders.mock.calls[0]!;
  expect(filter).toEqual({ urls: ["http://*/*", "https://*/*"] });
  const headers = browserSession.handlers.headers as (
    details: { url: string; resourceType: string; requestHeaders: Record<string, string> },
    callback: (response: { requestHeaders?: Record<string, string> }) => void,
  ) => void;
  const send = (url: string, resourceType: string, requestHeaders: Record<string, string> = {}) => {
    let response: { requestHeaders?: Record<string, string> } | undefined;
    headers({ url, resourceType, requestHeaders }, (value) => (response = value));
    return response;
  };
  const hints = lowEntropyClientHints(CHROME, process.platform);
  expect(send("https://example.com/", "mainFrame", { Accept: "text/html" })).toEqual({
    requestHeaders: { Accept: "text/html", ...hints },
  });
  expect(send("https://frame.example/", "subFrame")).toEqual({ requestHeaders: hints });
  expect(send("http://localhost:3000/", "mainFrame")).toEqual({ requestHeaders: hints });
  expect(send("http://example.com/", "mainFrame")).toEqual({});
  expect(send("https://example.com/app.js", "script")).toEqual({});
  expect(send("https://example.com/", "mainFrame", { "Sec-CH-UA": "kept" })).toEqual({});
});

it("lets only a page on this computer reach this computer from inside the page", async () => {
  const f = fixture();
  await f.open();
  const rule = f.sessions.get(BROWSER_DEFAULT_PARTITION)!.handlers.request_ as (
    details: {
      url: string;
      resourceType: string;
      frame?: { origin: string };
      referrer: string;
      webContents?: { getURL(): string };
    },
    callback: (response: { cancel: boolean }) => void,
  ) => void;
  const cancelled = (
    url: string,
    resourceType: string,
    from: { origin?: string; referrer?: string; page?: string },
  ) => {
    let result: boolean | undefined;
    rule(
      {
        url,
        resourceType,
        frame: from.origin === undefined ? undefined : { origin: from.origin },
        referrer: from.referrer ?? "",
        webContents: from.page === undefined ? undefined : { getURL: () => from.page! },
      },
      (response) => (result = response.cancel),
    );
    return result;
  };
  const publicPage = { origin: "https://example.com" };
  for (const [url, type] of [
    ["http://127.0.0.1:5173/secret", "xhr"],
    ["http://localhost:5173/secret.png", "image"],
    ["http://[::1]:5173/", "subFrame"],
    ["ws://localhost:5173/", "webSocket"],
  ])
    expect(cancelled(url!, type!, publicPage), url).toBe(true);
  expect(
    cancelled("http://127.0.0.1:5173/secret", "xhr", {
      origin: "null",
      referrer: "http://localhost:5173/",
    }),
  ).toBe(true);
  expect(cancelled("http://127.0.0.1:5173/secret", "xhr", {})).toBe(true);
  expect(cancelled("http://127.0.0.1:5173/secret", "xhr", { page: "https://example.com/" })).toBe(
    true,
  );
  // A person opens a local address at the top, and a local page reaches its own servers.
  expect(cancelled("http://localhost:5173/", "mainFrame", publicPage)).toBe(false);
  expect(cancelled("http://localhost:5173/api", "xhr", { origin: "http://localhost:5173" })).toBe(
    false,
  );
  expect(
    cancelled("ws://localhost:5173/", "webSocket", { referrer: "http://127.0.0.1:5173/" }),
  ).toBe(false);
  expect(cancelled("http://[::1]:3000/", "script", { page: "http://[::1]:3000/" })).toBe(false);
  expect(cancelled("https://cdn.example/app.js", "script", publicPage)).toBe(false);
});

it("sends each browser session through one network guard before any page opens", async () => {
  const f = fixture();
  await f.open("one");
  await f.open("two", { profile: "incognito" });
  const defaultSession = f.sessions.get(BROWSER_DEFAULT_PARTITION)!;
  const incognito = [...f.sessions.entries()].find(([name]) =>
    name.startsWith("dohc-browser:incognito:"),
  )!;
  expect(incognito[0]).toMatch(/^dohc-browser:incognito:[0-9a-f]{32}$/u);
  expect(defaultSession.setProxy).toHaveBeenCalledOnce();
  expect(incognito[1].setProxy).toHaveBeenCalledOnce();
  const proxy = defaultSession.setProxy.mock.calls[0]![0];
  expect(proxy).toEqual({
    mode: "fixed_servers",
    proxyRules: expect.stringMatching(/^socks5:\/\/127\.0\.0\.1:\d+$/u),
    proxyBypassRules: "<-loopback>",
  });
  expect(incognito[1].setProxy.mock.calls[0]![0]).toEqual(proxy);
  await f.open("three");
  expect(defaultSession.setProxy).toHaveBeenCalledOnce();
});

it("gives each window one Incognito session, cleared when its last Incognito view closes", async () => {
  const f = fixture();
  const first = f.mount((await f.open("one", { profile: "incognito" })).partition);
  await f.open("two", { profile: "incognito" });
  const other = f.addOwner();
  await f.open("three", { profile: "incognito", sender: other.owner });
  const incognito = [...f.sessions.keys()].filter((name) =>
    name.startsWith("dohc-browser:incognito:"),
  );
  expect(incognito).toHaveLength(2);
  const mine = f.sessions.get(first.preferences.partition as string)!;
  await f.open("four");
  await f.call({ action: "close", workspaceId: "w", viewId: "one" });
  expect(mine.clearData).not.toHaveBeenCalled();
  await f.call({ action: "close", workspaceId: "w", viewId: "two" });
  // Connections close first, then the cache, sign-ins and storage go.
  await vi.waitFor(() => expect(mine.clearData).toHaveBeenCalledOnce());
  expect(mine.clearAuthCache).toHaveBeenCalledOnce();
  expect(mine.closeAllConnections.mock.invocationCallOrder[0]).toBeLessThan(
    mine.clearData.mock.invocationCallOrder[0]!,
  );
  expect(f.sessions.get(BROWSER_DEFAULT_PARTITION)!.clearData).not.toHaveBeenCalled();
  // The other window's Incognito session goes when that window does.
  const theirs = f.sessions.get(incognito.find((name) => name !== first.preferences.partition)!)!;
  expect(theirs.clearData).not.toHaveBeenCalled();
  other.owner.emit("destroyed");
  await vi.waitFor(() => expect(theirs.clearData).toHaveBeenCalledOnce());
});

it("opens a page that replaces the sole Incognito view only once the partition is empty", async () => {
  const f = fixture();
  const first = f.mount((await f.open("one", { profile: "incognito" })).partition);
  const partition = first.preferences.partition as string;
  const mine = f.sessions.get(partition)!;
  let finish!: () => void;
  mine.clearData.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
  let reopened = false;
  const reopening = f.open("one", { profile: "incognito" }).then((result) => {
    reopened = true;
    return result;
  });
  await vi.waitFor(() => expect(mine.clearData).toHaveBeenCalledOnce());
  expect(first.guest!.close).toHaveBeenCalledOnce();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(reopened).toBe(false);
  finish();
  expect((await reopening).kind).toBe("opened");
});

it("rotates to a fresh Incognito partition if cleanup fails", async () => {
  const f = fixture();
  const first = f.mount((await f.open("one", { profile: "incognito" })).partition);
  const firstPartition = first.preferences.partition as string;
  f.sessions.get(firstPartition)!.clearData.mockRejectedValueOnce(Error("disk busy"));
  const second = f.mount((await f.open("one", { profile: "incognito" })).partition);
  const secondPartition = second.preferences.partition as string;
  expect(secondPartition).toMatch(/^dohc-browser:incognito:/u);
  expect(secondPartition).not.toBe(firstPartition);
  // A subsequent open after a failed close also gets a fresh partition.
  f.sessions.get(secondPartition)!.clearAuthCache.mockRejectedValueOnce(Error("locked"));
  await f.call({ action: "close", workspaceId: "w", viewId: "one" });
  await vi.waitFor(() =>
    expect(f.sessions.get(secondPartition)!.clearAuthCache).toHaveBeenCalledOnce(),
  );
  const third = f.mount((await f.open("one", { profile: "incognito" })).partition);
  expect(third.preferences.partition).not.toBe(secondPartition);
});

it("hands camera gestures to the canvas", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const pan = { preventDefault: vi.fn() };
  guest!.emit("before-mouse-event", pan, {
    type: "mouseDown",
    button: "middle",
    globalX: 102,
    globalY: 20,
  });
  expect(pan.preventDefault).toHaveBeenCalledOnce();
  press(guest!);
  guest!.ipc.emit(BROWSER_WHEEL_CHANNEL, {}, 140, 60, -120);
  guest!.ipc.emit(BROWSER_WHEEL_CHANNEL, {}, "140", 60, -120);
  guest!.ipc.emit(BROWSER_WHEEL_CHANNEL, {}, 140, 60);
  guest!.ipc.emit(BROWSER_WHEEL_CHANNEL, {}, 140, 60, Number.NaN);
  guest!.ipc.emit(BROWSER_WHEEL_CHANNEL, {});
  const key = (input: Record<string, unknown>) => {
    const event = { preventDefault: vi.fn() };
    guest!.emit("before-input-event", event, {
      type: "keyDown",
      code: "",
      control: false,
      shift: false,
      alt: false,
      meta: false,
      isComposing: false,
      ...input,
    });
    return event.preventDefault.mock.calls.length > 0;
  };
  expect(key({ key: "Escape" })).toBe(false);
  expect(key({ key: "F6" })).toBe(true);
  expect(key({ key: "ArrowLeft", alt: true })).toBe(true);
  expect(key({ key: "a" })).toBe(false);
  f.window.emit("app-command", { preventDefault: vi.fn() }, "browser-forward");
  const scale = (x: number, y: number) => ({ x: (x - 100) / 2, y: (y + 20) / 2 });
  // A plain scroll, F6, Alt+Left and "a" each end a camera motion.
  const stop = {
    kind: "canvas-input",
    viewId: "one",
    placementId: "slot-one",
    phase: "stop",
    delta: 0,
    ...scale(300, 180),
  };
  expect(sent(f.owner).filter((event) => event.kind !== "state")).toEqual([
    {
      kind: "canvas-input",
      viewId: "one",
      placementId: "slot-one",
      phase: "start",
      delta: 0,
      ...scale(102, 20),
    },
    {
      kind: "canvas-input",
      viewId: "one",
      placementId: "slot-one",
      phase: "focus",
      delta: 0,
      ...scale(300, 180),
    },
    {
      kind: "canvas-input",
      viewId: "one",
      placementId: "slot-one",
      phase: "zoom",
      delta: -120,
      ...scale(140, 60),
    },
    stop,
    {
      kind: "canvas-input",
      viewId: "one",
      placementId: "slot-one",
      phase: "cancel",
      delta: 0,
      ...scale(300, 180),
    },
    stop,
    {
      kind: "canvas-input",
      viewId: "one",
      placementId: "slot-one",
      phase: "heading",
      delta: 0,
      ...scale(300, 180),
    },
    stop,
    {
      kind: "shortcut",
      viewId: "one",
      key: "ArrowLeft",
      code: "",
      ctrlKey: false,
      shiftKey: false,
      altKey: true,
      metaKey: false,
    },
    stop,
    {
      kind: "shortcut",
      viewId: "one",
      key: "ArrowRight",
      code: "ArrowRight",
      ctrlKey: false,
      shiftKey: false,
      altKey: true,
      metaKey: false,
    },
  ]);
});

it("reports the page's state, failures, crashes and blocked downloads, and runs the toolbar's actions", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  guest!.emit("did-stop-loading");
  guest!.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://nope.example/", true);
  guest!.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
  guest!.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://ads.example/", false);
  guest!.emit("render-process-gone", {}, { reason: "crashed" });
  guest!.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  guest!.emit("page-title-updated");
  const state = {
    kind: "state",
    viewId: "one",
    url: "https://example.com/start",
    title: "Example",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    profile: "default",
    control: "none",
    auth: null,
  };
  const failed = { code: -105, description: "ERR_NAME_NOT_RESOLVED" };
  expect(sent(f.owner)).toEqual([
    { ...state, failed: null, crashed: false },
    { ...state, failed, crashed: false },
    { ...state, failed, crashed: true },
    { ...state, failed: null, crashed: false },
  ]);
  const download = { getFilename: () => "report.pdf", cancel: vi.fn() };
  f.sessions.get(BROWSER_DEFAULT_PARTITION)!.emit("will-download", {}, download, guest);
  expect(download.cancel).toHaveBeenCalledOnce();
  expect(sent(f.owner).at(-1)).toEqual({
    kind: "download-blocked",
    viewId: "one",
    filename: "report.pdf",
  });
  const act = (action: string) => f.call({ action, workspaceId: "w", viewId: "one" });
  for (const action of ["back", "forward", "reload", "stop", "toggleDevTools"])
    expect(await act(action)).toEqual({ kind: "done", viewId: "one" });
  expect(guest!.navigationHistory.goBack).toHaveBeenCalledOnce();
  expect(guest!.navigationHistory.goForward).toHaveBeenCalledOnce();
  expect(guest!.reload).toHaveBeenCalledOnce();
  expect(guest!.stop).toHaveBeenCalledOnce();
  expect(guest!.openDevTools).toHaveBeenCalledWith({ mode: "detach" });
  await expect(f.call({ action: "reload", workspaceId: "w", viewId: "missing" })).rejects.toThrow(
    "Open this page before using it.",
  );
  await expect(f.call({ action: "reload", workspaceId: "other", viewId: "one" })).rejects.toThrow(
    "This page belongs to another workspace.",
  );
});

it("closes a window's views when its page reloads, its workspace closes or its lifetime ends", async () => {
  const f = fixture();
  const one = f.mount((await f.open("one")).partition);
  f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(one.guest!.close).toHaveBeenCalledOnce();
  const two = f.mount((await f.open("two")).partition);
  f.manager.closeWorkspace("w");
  expect(two.guest!.close).toHaveBeenCalledOnce();
  const three = f.mount((await f.open("three")).partition);
  f.lifetime.abort();
  expect(three.guest!.close).toHaveBeenCalledOnce();
  // A closed view's launch admits nothing.
  expect(
    f.mount((await f.open("four").catch(() => ({ partition: "dohc-launch:x" }))).partition).event
      .preventDefault,
  ).toHaveBeenCalledOnce();
});

it("builds a page's right-click menu from what Chromium reported, never a password's text", () => {
  const actions = {
    link: vi.fn(),
    edit: vi.fn(),
    history: vi.fn(),
    handoff: vi.fn(),
    inspect: vi.fn(),
  };
  const flags = {
    canUndo: false,
    canRedo: false,
    canCut: false,
    canCopy: true,
    canPaste: false,
    canDelete: false,
    canSelectAll: true,
    canEditRichly: false,
  };
  const menu = (params: Partial<Parameters<typeof browserContextMenuTemplate>[0]>) =>
    browserContextMenuTemplate(
      {
        linkURL: "",
        selectionText: "",
        isEditable: false,
        editFlags: flags,
        formControlType: "none",
        ...params,
      },
      { canGoBack: true, canGoForward: false },
      actions,
    );
  const labels = (items: ReturnType<typeof menu>) => items.map((i) => i.label ?? "—");
  const click = (items: ReturnType<typeof menu>, label: string) =>
    (items.find((i) => i.label === label)!.click as () => void)();

  const page = menu({
    linkURL: "https://example.com/next",
    selectionText: `  ${"a".repeat(9000)} `,
  });
  expect(labels(page)).toEqual([
    "Open link beside",
    "Open link in external browser",
    "Copy link address",
    "—",
    "Copy",
    "—",
    "Back",
    "Forward",
    "Reload",
    "—",
    "Clip to Note",
    "Add to Room draft",
    "—",
    "Inspect element",
  ]);
  expect(page.find((i) => i.label === "Forward")!.enabled).toBe(false);
  click(page, "Open link beside");
  expect(actions.link).toHaveBeenCalledWith("beside", "https://example.com/next");
  click(page, "Clip to Note");
  expect(actions.handoff).toHaveBeenCalledWith("clip-to-note", "a".repeat(8000));

  // A link the canvas browser won't open, and a password field's selection, are left out.
  const field = menu({
    linkURL: "javascript:alert(1)",
    selectionText: "hunter2",
    isEditable: true,
    formControlType: "input-password",
  });
  expect(labels(field).slice(0, 4)).toEqual(["Cut", "Copy", "Paste", "Select All"]);
  expect(field.find((i) => i.label === "Paste")!.enabled).toBe(false);
  click(field, "Add to Room draft");
  expect(actions.handoff).toHaveBeenLastCalledWith("add-to-room-draft", undefined);
  click(field, "Inspect element");
  expect(actions.inspect).toHaveBeenCalledOnce();
});

it("opens a pressed Alt or Option click's link beside the page, and only a web address", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const link = (url: unknown) => guest!.ipc.emit(BROWSER_LINK_CHANNEL, {}, url);
  // Without a press, a page's own script can't open anything.
  link("https://example.com/unpressed");
  press(guest!);
  link("javascript:alert(1)");
  press(guest!);
  link(42);
  press(guest!);
  link("https://user:pass@example.com/");
  press(guest!);
  link("https://example.com/next");
  link("https://example.com/again");
  expect(sent(f.owner).filter((event) => event.kind === "open-link-beside")).toEqual([
    { kind: "open-link-beside", viewId: "one", url: "https://example.com/next", background: false },
  ]);
});

it("leaves a closed page alone when its right-click menu outlasts it", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const build = vi.mocked(Menu.buildFromTemplate);
  build.mockClear();
  guest!.emit(
    "context-menu",
    {},
    {
      x: 1,
      y: 2,
      linkURL: "",
      selectionText: "",
      isEditable: true,
      formControlType: "input-text",
      editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    },
  );
  const template = build.mock.calls[0]![0] as Electron.MenuItemConstructorOptions[];
  const click = (label: string) => (template.find((i) => i.label === label)!.click as () => void)();
  const paste = vi.fn();
  const inspectElement = vi.fn();
  Object.assign(guest!, { paste, inspectElement });
  await f.call({ action: "close", workspaceId: "w", viewId: "one" });
  for (const label of ["Paste", "Back", "Reload", "Inspect element"]) click(label);
  expect(paste).not.toHaveBeenCalled();
  expect(guest!.navigationHistory.goBack).not.toHaveBeenCalled();
  expect(guest!.reload).not.toHaveBeenCalled();
  expect(inspectElement).not.toHaveBeenCalled();
});

it("counts an agent's input as no one's, and anything else the page gets meanwhile as the person's", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const entry = f.manager.automation.entries()[0]!;
  const key = (name: string) =>
    guest!.emit("before-input-event", { preventDefault: vi.fn() }, { type: "keyDown", key: name });
  await f.manager.automation.synthetic(entry, "mouseDown", async () => press(guest!));
  await f.manager.automation.synthetic(entry, "key:a", async () => key("a"));
  await f.manager.automation.synthetic(
    entry,
    "mouseWheel",
    async () => void guest!.ipc.emit(BROWSER_WHEEL_CHANNEL, {}),
  );
  expect(entry.lastPress).toBeUndefined();
  expect(entry.control).toMatchObject({ controller: "none", generation: 0 });
  expect(sent(f.owner).filter((event) => event.kind === "canvas-input")).toEqual([]);
  // A press or key the person makes while the agent's own event is on its way is still theirs.
  await f.manager.automation.synthetic(entry, "mouseUp", async () => {
    press(guest!);
    guest!.emit(
      "before-mouse-event",
      { preventDefault: vi.fn() },
      { type: "mouseMove", button: "middle", x: 1, y: 2 },
    );
  });
  expect(entry.synthetic).toEqual([]);
  expect(entry.lastPress).toBeTypeOf("number");
  expect(entry.control.controller).toBe("human");
  expect(sent(f.owner).filter((event) => event.kind === "canvas-input")).toMatchObject([
    { phase: "focus" },
    { phase: "move" },
  ]);
  expect(
    sent(f.owner)
      .filter((event) => event.kind === "state")
      .at(-1),
  ).toMatchObject({ control: "human" });
  await f.manager.automation.synthetic(entry, "key:Enter", async () => key("x"));
  expect(entry.control.generation).toBe(2);
  // A new document spoils every ref and read. A jump within the page spoils only refs.
  guest!.emit("did-navigate");
  expect(entry.control).toMatchObject({ generation: 3, navigationGeneration: 1 });
  guest!.emit("did-navigate-in-page", {}, "https://example.com/start#b", true);
  guest!.emit("did-navigate-in-page", {}, "https://ads.example/#c", false);
  expect(entry.control).toMatchObject({ generation: 4, navigationGeneration: 1 });
  const fresh = await f.open("two");
  f.mount(fresh.partition);
  const second = f.manager.automation.entries().find((view) => view.viewId === "two")!;
  await f.call({ action: "reload", workspaceId: "w", viewId: "two" });
  expect(second.control.controller).toBe("human");
});

it("opens nothing for an agent from a press the person made before it took the page", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const entry = f.manager.automation.entries()[0]!;
  const opens = guest!.setWindowOpenHandler.mock.calls[0]![0] as (details: {
    url: string;
    disposition: string;
  }) => { action: string };
  const tab = { url: "https://example.com/tab", disposition: "foreground-tab" };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    press(guest!);
    // The person's control lapses after 4 s; their press would count for 5 s.
    vi.advanceTimersByTime(4_200);
    expect(entry.control.controller).toBe("none");
    await entry.control.agent("agent", async () => {
      expect(opens(tab)).toEqual({ action: "deny" });
    });
    press(guest!);
    await f.manager.automation.synthetic(entry, "mouseUp", async () => {
      expect(opens(tab)).toEqual({ action: "deny" });
    });
  } finally {
    vi.useRealTimers();
  }
  expect(sent(f.owner).filter((event) => event.kind === "open-link-beside")).toEqual([]);
  press(guest!);
  expect(opens(tab)).toEqual({ action: "deny" });
  expect(sent(f.owner).filter((event) => event.kind === "open-link-beside")).toHaveLength(1);
});

it("leaves a server's sign-in to the person, and cancels it on a new page, a crash or close", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const login = (isProxy = false, host = "intranet.example") => {
    const event = { preventDefault: vi.fn() };
    const callback = vi.fn();
    const info = { isProxy, scheme: "basic", host, port: 443, realm: "Staff" };
    guest!.emit("login", event, { url: "https://intranet.example/" }, info, callback);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    return callback;
  };
  const proxy = login(true);
  expect(proxy).toHaveBeenCalledWith();
  const first = login();
  const second = login();
  expect(first).toHaveBeenCalledWith();
  const asked = sent(f.owner)
    .filter((event) => event.kind === "state")
    .at(-1)!;
  expect(asked.auth).toEqual({
    challengeId: expect.any(String),
    host: "intranet.example",
    realm: "Staff",
  });
  const answer = (challengeId: unknown, more: object) =>
    f.call({ action: "auth", workspaceId: "w", viewId: "one", challengeId, ...more });
  await answer("stale", { username: "ada", password: "pw" });
  expect(second).not.toHaveBeenCalled();
  await answer((asked.auth as { challengeId: string }).challengeId, {
    username: "ada",
    password: "pw",
  });
  expect(second).toHaveBeenCalledWith("ada", "pw");
  expect(sent(f.owner).at(-1)).toMatchObject({ kind: "state", auth: null });
  const third = login();
  guest!.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(third).toHaveBeenCalledWith();
  const fourth = login();
  await f.call({ action: "back", workspaceId: "w", viewId: "one" });
  expect(fourth).toHaveBeenCalledWith();
  // A site can't fill the prompt with its own text.
  const long = login(false, "h".repeat(5_000));
  expect(sent(f.owner).at(-1)).toMatchObject({ auth: { host: "h".repeat(200) } });
  guest!.emit("render-process-gone", {}, { reason: "crashed" });
  expect(long).toHaveBeenCalledWith();
  expect(sent(f.owner).at(-1)).toMatchObject({ kind: "state", crashed: true, auth: null });
  const fifth = login();
  await f.call({ action: "close", workspaceId: "w", viewId: "one" });
  expect(fifth).toHaveBeenCalledWith();
});

it("turns a page and its frames away from an address the automation driver refuses, before it loads", async () => {
  const f = fixture();
  const { guest } = f.mount((await f.open()).partition);
  const entry = f.manager.automation.entries()[0]!;
  expect(entry.lastRequestedUrl).toBe("https://example.com/start");
  f.manager.automation.guard((_entry, url) => url.startsWith("https://drive.dohc.computer/"));
  const going = (url: string, isMainFrame = true) => ({
    url,
    isMainFrame,
    preventDefault: vi.fn(),
  });
  for (const name of ["will-navigate", "will-redirect", "will-frame-navigate"]) {
    const isMainFrame = name !== "will-frame-navigate";
    const refused = going("https://drive.dohc.computer/files", isMainFrame);
    const allowed = going(`https://example.com/${name}`, isMainFrame);
    guest!.emit(name, refused);
    guest!.emit(name, allowed);
    expect(refused.preventDefault).toHaveBeenCalledOnce();
    expect(allowed.preventDefault).not.toHaveBeenCalled();
  }
  // The page set out for the last main-frame address it was allowed, never a frame's.
  expect(entry.lastRequestedUrl).toBe("https://example.com/will-redirect");
  // History and a frame's own load stop before they reach a refused address.
  guest!.emit("did-start-navigation", {
    url: "https://drive.dohc.computer/",
    isMainFrame: true,
    isSameDocument: false,
  });
  expect(guest!.stop).toHaveBeenCalledOnce();
  expect(entry.lastRequestedUrl).toBe("https://example.com/will-redirect");
  guest!.emit("did-start-navigation", {
    url: "https://example.com/back",
    isMainFrame: true,
    isSameDocument: false,
  });
  expect(guest!.stop).toHaveBeenCalledOnce();
  expect(entry.lastRequestedUrl).toBe("https://example.com/back");
  expect(sent(f.owner).filter((event) => event.kind === "external-link")).toEqual([]);
});

it("asks the window that shows the workspace to place or show a page, and takes only its answer", async () => {
  const f = fixture();
  const other = f.addOwner();
  const owner = f.owner as unknown as WebContents;
  const request = {
    kind: "host-open",
    workspaceId: "w",
    canvasId: "canvas",
    url: "https://example.com/",
    profile: "default",
  } as const;
  const ask = (signal = new AbortController().signal) => {
    const answer = f.manager.automation.ask(owner, request, signal);
    return { answer, requestId: sent(f.owner).at(-1)!.requestId };
  };
  const ack = (requestId: unknown, more: object, sender: unknown = f.owner) =>
    f.call({ action: "hostAck", workspaceId: "w", requestId, ...more }, sender);
  const placed = ask();
  expect(sent(f.owner).at(-1)).toEqual({ ...request, requestId: placed.requestId });
  expect(await ack(placed.requestId, { placementId: "card" }, other.owner)).toEqual({
    kind: "done",
    viewId: "",
  });
  expect(await ack(placed.requestId, { placementId: "card" })).toEqual({
    kind: "done",
    viewId: placed.requestId,
  });
  await expect(placed.answer).resolves.toBe("card");
  // A window showing another workspace by now turns the request down at once.
  const moved = ask();
  await ack(moved.requestId, { placementId: "card", workspaceId: "elsewhere" });
  await expect(moved.answer).rejects.toThrow(
    "The workspace window closed before showing this page.",
  );
  const refused = ask();
  await ack(refused.requestId, { error: "Switch to this canvas before automating its browser." });
  await expect(refused.answer).rejects.toThrow(
    "Switch to this canvas before automating its browser.",
  );
  const gone = new AbortController();
  const abandoned = ask(gone.signal);
  gone.abort(new Error("timed out"));
  await expect(abandoned.answer).rejects.toThrow("timed out");
  expect(await ack(abandoned.requestId, { placementId: "late" })).toEqual({
    kind: "done",
    viewId: "",
  });
});

it("turns down an agent's request once its window reloads or closes, or its workspace closes", async () => {
  const f = fixture();
  const request = {
    kind: "host-focus",
    workspaceId: "w",
    canvasId: "canvas",
    placementId: "card",
    viewId: "one",
    focus: true,
  } as const;
  const closed = "The workspace window closed before showing this page.";
  const ask = (owner: unknown) =>
    f.manager.automation.ask(owner as WebContents, request, new AbortController().signal);
  const reloaded = ask(f.owner);
  f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await expect(reloaded).rejects.toThrow(closed);
  const workspace = ask(f.owner);
  f.manager.closeWorkspace("other");
  f.manager.closeWorkspace("w");
  await expect(workspace).rejects.toThrow(closed);
  const window = f.addOwner();
  const destroyed = ask(window.owner);
  const kept = ask(f.owner);
  window.owner.emit("destroyed");
  await expect(destroyed).rejects.toThrow(closed);
  const requestId = sent(f.owner).at(-1)!.requestId;
  await f.call({ action: "hostAck", workspaceId: "w", requestId, placementId: "card" });
  await expect(kept).resolves.toBe("card");
  window.owner.isDestroyed = () => true;
  await expect(ask(window.owner)).rejects.toThrow(closed);
});
