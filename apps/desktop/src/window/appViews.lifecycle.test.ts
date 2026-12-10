import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: Object.assign(new EventEmitter(), { isPackaged: false }),
    BrowserWindow: { fromWebContents: vi.fn() },
    session: { fromPartition: vi.fn() },
  };
});
import { app, BrowserWindow, session, type IpcMainInvokeEvent, type WebContents } from "electron";
import { appViewOperations, AppViewRequest } from "../ipc/bridgeContract";
import { CHANNELS } from "../ipc/channels";
import { registerOperations } from "../ipc/operationTable";
import { LocalAppNeedsApprovalError, type AppLaunchActions } from "../workspaces/localAppLaunch";
import {
  appFileInside,
  appFilePath,
  appViewPartition,
  installAppViewEmbedder,
  registerAppViews,
} from "./appViews";

let nextId = 1000;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  app.removeAllListeners();
  vi.clearAllMocks();
});
function fakeDebugger() {
  let attached = false;
  return Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
    }),
    sendCommand: vi.fn(async (_method: string, _params?: unknown, _sessionId?: string) => {}),
  });
}
function fixture(extra: Pick<Parameters<typeof registerAppViews>[0], "askAgent" | "appFile"> = {}) {
  const isolated = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
  });
  vi.mocked(session.fromPartition).mockReturnValue(isolated as unknown as Electron.Session);
  const owner = Object.assign(new EventEmitter(), {
    id: nextId++,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const window = Object.assign(new EventEmitter(), { webContents: owner, isFocused: () => true });
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(
    window as unknown as Electron.BrowserWindow,
  );
  const lifetime = new AbortController();
  // Like main's workspace lease, an operation ends when its call returns, and then its workspace can't be read.
  let operationEnded = false;
  const operation = {
    get workspace() {
      if (operationEnded) throw Error("This operation ended. Try again.");
      return { workspaceId: "w" };
    },
    signal: lifetime.signal,
    assertCurrent: () => {
      if (operationEnded) throw Error("This operation ended. Try again.");
      lifetime.signal.throwIfAborted();
    },
  };
  const launches: Array<{
    url: string;
    ended: AbortSignal;
    stop: ReturnType<typeof vi.fn>;
    isAlive(): boolean;
    end(reason: string): void;
    actions: AppLaunchActions;
  }> = [];
  const activePublication = vi.fn(
    async () =>
      ({ publicationId: "approved", versionId: "main" }) as {
        publicationId: string;
        versionId: string;
        agent?: boolean;
      } | null,
  );
  let handler!: (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>;
  const launch = vi.fn(
    async (_operation: unknown, _publicationId: string, actions: AppLaunchActions) => {
      const ended = new AbortController();
      const launch = {
        actions,
        url: `http://127.0.0.1:${43000 + launches.length}/bootstrap#${"a".repeat(43)}`,
        ended: ended.signal,
        stop: vi.fn(async () => {
          ended.abort("ended");
        }),
        isAlive: () => !ended.signal.aborted,
        end: (reason: string) => ended.abort(reason),
      };
      launches.push(launch);
      return launch;
    },
  );
  const manager = registerAppViews({ activePublication, launch, ...extra });
  // Calls go through the row, as main registers it, in a window whose open workspace is "w".
  registerOperations<typeof appViewOperations, IpcMainInvokeEvent, typeof operation>(
    {
      handle: (channel, listener) => {
        if (channel === appViewOperations.appView.channel) handler = listener;
      },
      assertTrustedSender: () => {},
      withActiveWorkspace: async (_event, workspaceId, _message, work) => {
        if (workspaceId !== "w") throw Error("Wrong workspace");
        operationEnded = false;
        try {
          return await work(operation);
        } finally {
          operationEnded = true;
        }
      },
    },
    appViewOperations,
    { appView: manager.appView, setAppWorkSummary: async () => {} },
  );
  installAppViewEmbedder(owner as unknown as WebContents);
  cleanups.push(() => manager.closeOwner(owner.id));
  const invoke = (payload: unknown, sender: unknown = owner) =>
    Promise.resolve(handler({ sender } as unknown as IpcMainInvokeEvent, payload));
  const open = (viewId = "one", inEditorTab?: boolean) =>
    invoke({
      action: "open",
      workspaceId: "w",
      appRoot: "app",
      viewId,
      colorScheme: "dark",
      ...(inEditorTab === undefined ? {} : { inEditorTab }),
    });
  return {
    manager,
    owner,
    window,
    isolated,
    activePublication,
    launch,
    launches,
    lifetime,
    invoke,
    open,
  };
}
it("opens the version's approved app in that version's partition", async () => {
  const f = fixture();
  f.activePublication.mockResolvedValueOnce({ publicationId: "approved", versionId: "feature" });
  const result = (await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "one",
    colorScheme: "dark",
    versionId: "feature",
    inEditorTab: true,
  })) as { partition: string };
  expect(f.activePublication).toHaveBeenCalledWith(expect.anything(), "app", "feature");
  expect(result.partition).toBe(appViewPartition("w", "app", "feature"));
  expect(f.launches[0]!.actions.beginOpenCollection).toBeUndefined();
  const main = (await f.open("two")) as { partition: string };
  expect(f.activePublication).toHaveBeenLastCalledWith(expect.anything(), "app", undefined);
  expect(main.partition).toBe(appViewPartition("w", "app", "main"));
});

it("denies unissued attachments and strips every renderer-supplied preference from an issued one", async () => {
  const f = fixture();
  const reject = { preventDefault: vi.fn() };
  f.owner.emit("will-attach-webview", reject, { preload: "evil" }, { src: "file:///evil" });
  expect(reject.preventDefault).toHaveBeenCalledOnce();
  const result = (await f.open()) as { url: string; partition: string };
  const prefs: Record<string, unknown> = {
    preload: "evil",
    preloadURL: "file:///evil",
    nodeIntegration: true,
    nodeIntegrationInSubFrames: true,
    webviewTag: true,
    webSecurity: false,
    session: "default",
    arbitrary: true,
  };
  const params = {
    src: result.url,
    preload: "evil",
    webpreferences: "nodeIntegration=yes",
    partition: "persist:evil",
  };
  const allow = { preventDefault: vi.fn() };
  f.owner.emit("will-attach-webview", allow, prefs, params);
  expect(allow.preventDefault).not.toHaveBeenCalled();
  expect(prefs).toMatchObject({
    partition: result.partition,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    disablePopups: false,
    webSecurity: true,
  });
  for (const key of ["preload", "preloadURL", "session", "arbitrary"])
    expect(prefs).not.toHaveProperty(key);
  expect(params.partition).toBe(result.partition);
  f.owner.emit("will-attach-webview", reject, {}, { src: result.url });
  expect(reject.preventDefault).toHaveBeenCalledTimes(2);
});
it("clears an admission that Electron didn't use in the same task", async () => {
  const f = fixture();
  const opened = (await f.open()) as { url: string };
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  await Promise.resolve();
  const late = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    close: vi.fn(),
  });
  app.emit("web-contents-created", {}, late);
  expect(late.close).toHaveBeenCalledOnce();
});
it("sends an app's notice to the window that owns its tab, and none after the tab closes", async () => {
  const f = fixture();
  await f.open();
  f.launches[0]!.actions.onNotice!({
    message: "Bank import stopped at row 40",
    detail: "Row 40 has no date.",
  });
  expect(f.owner.send).toHaveBeenCalledWith(CHANNELS.appViewEvent, {
    kind: "app-notice",
    viewId: "one",
    message: "Bank import stopped at row 40",
    detail: "Row 40 has no date.",
  });
  await f.invoke({ action: "close", workspaceId: "w", viewId: "one" });
  const sent = f.owner.send.mock.calls.length;
  f.launches[0]!.actions.onNotice!({ message: "Too late" });
  expect(f.owner.send).toHaveBeenCalledTimes(sent);
});

it("offers no Collection open to an app outside an editor tab, as one pinned in the side panel", async () => {
  const f = fixture();
  await f.open("side");
  await f.open("pinned", false);
  expect(f.launches.map((launch) => launch.actions.beginOpenCollection)).toEqual([
    undefined,
    undefined,
  ]);
});

it("offers the work summary and open access only to a Main app in an editor tab", async () => {
  const f = fixture();
  await f.open("side");
  await f.open("tab", true);
  f.activePublication.mockResolvedValueOnce({ publicationId: "approved", versionId: "feature" });
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "feature",
    colorScheme: "dark",
    versionId: "feature",
    inEditorTab: true,
  });
  expect(
    f.launches.map(({ actions }) => [actions.workSummary, typeof actions.beginOpenAccess]),
  ).toEqual([
    [undefined, "undefined"],
    [true, "function"],
    [undefined, "undefined"],
  ]);
});

it("uses one current press to open a Collection from a focused app view", async () => {
  const f = fixture();
  const opened = (await f.open("one", true)) as { url: string };
  let focused = true;
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => focused,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: fakeDebugger(),
  });
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  app.emit("web-contents-created", {}, guest);
  const begin = f.launches[0]!.actions.beginOpenCollection!;
  const target = {
    datasetPath: "orders/dataset.json",
    datasetId: "00000000-0000-4000-8000-000000000002",
    tableId: "00000000-0000-4000-8000-000000000001",
    history: true,
  };
  expect(begin()).toBeUndefined();
  guest.emit("before-input-event", {}, { type: "keyDown", key: "Enter", code: "Enter" });
  const show = begin()!;
  focused = false;
  expect(begin()).toBeUndefined();
  expect(show(target)).toBe(false);
  expect(f.owner.send).not.toHaveBeenCalled();
  focused = true;
  expect(begin()!(target)).toBe(true);
  expect(f.owner.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.appViewEvent, {
    kind: "app-open-collection",
    viewId: "one",
    ...target,
  });
  expect(begin()).toBeUndefined();
  expect(show(target)).toBe(false);
  guest.emit("before-input-event", {}, { type: "keyDown", key: "Enter", code: "Enter" });
  const late = begin()!;
  await f.manager.closeWorkspace("w");
  expect(late(target)).toBe(false);
  expect(f.owner.send).toHaveBeenCalledOnce();
});
it("offers a file open to a Main app in an editor tab, and asking the agent only with its approval", async () => {
  const askAgent = vi.fn(async () => ({ kind: "ready" as const }));
  const f = fixture({ askAgent, appFile: async () => true });
  await f.open("side");
  await f.open("tab", true);
  f.activePublication.mockResolvedValueOnce({ publicationId: "approved", versionId: "feature" });
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "feature",
    colorScheme: "dark",
    versionId: "feature",
    inEditorTab: true,
  });
  f.activePublication.mockResolvedValueOnce({
    publicationId: "approved",
    versionId: "main",
    agent: true,
  });
  await f.open("agent", true);
  f.activePublication.mockResolvedValueOnce({
    publicationId: "approved",
    versionId: "feature",
    agent: true,
  });
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "feature-agent",
    colorScheme: "dark",
    versionId: "feature",
    inEditorTab: true,
  });
  expect(
    f.launches.map(({ actions }) => [typeof actions.beginOpenFile, typeof actions.beginAskAgent]),
  ).toEqual([
    ["undefined", "undefined"],
    ["function", "undefined"],
    ["undefined", "undefined"],
    ["function", "function"],
    ["undefined", "undefined"],
  ]);
});

it("asks the agent on one click, Enter or Space in a focused app, never on an arrow key", async () => {
  const answers = [
    { kind: "sent" as const, channelId: "dm-1" },
    { kind: "setup" as const, agentId: "codex" },
    { kind: "setup" as const },
  ];
  const askAgent = vi.fn(async () => answers.shift()!);
  const f = fixture({ askAgent });
  f.activePublication.mockResolvedValueOnce({
    publicationId: "approved",
    versionId: "main",
    agent: true,
  });
  const opened = (await f.open("one", true)) as { url: string };
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: fakeDebugger(),
  });
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  app.emit("web-contents-created", {}, guest);
  const begin = f.launches[0]!.actions.beginAskAgent!;
  const key = (key: string) => guest.emit("before-input-event", {}, { type: "keyDown", key });
  expect(begin()).toBeUndefined();
  for (const arrow of ["ArrowLeft", "ArrowUp", "a"]) {
    key(arrow);
    expect(begin()).toBeUndefined();
  }
  // An arrow key after Enter takes its place as the last press.
  key("Enter");
  key("ArrowRight");
  expect(begin()).toBeUndefined();
  key("Enter");
  expect(await begin()!("Tock is stuck.")).toBe("sent");
  expect(begin()).toBeUndefined();
  key(" ");
  expect(await begin()!(undefined)).toBe("setup");
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  expect(await begin()!(undefined)).toBe("setup");
  expect(askAgent.mock.calls).toEqual([
    [{ workspaceId: "w" }, { appRoot: "app", text: "Tock is stuck." }],
    [{ workspaceId: "w" }, { appRoot: "app", text: undefined }],
    [{ workspaceId: "w" }, { appRoot: "app", text: undefined }],
  ]);
  expect(f.owner.send.mock.calls).toEqual([
    [CHANNELS.appViewEvent, { kind: "app-open-chat", viewId: "one", channelId: "dm-1" }],
    [CHANNELS.appViewEvent, { kind: "app-agent-setup", viewId: "one", agentId: "codex" }],
    [CHANNELS.appViewEvent, { kind: "app-agent-setup", viewId: "one" }],
  ]);
});

it("refuses a file reached through a junction out of the app's folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "dohc-app-file-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "island", "notes"), { recursive: true });
  await mkdir(join(root, "private"));
  await writeFile(join(root, "island", "notes", "day-1.md"), "# Day 1\n");
  await writeFile(join(root, "private", "secret.md"), "# Not the app's\n");
  await symlink(join(root, "private"), join(root, "island", "out"), "junction");
  expect(await appFileInside(root, "island", "island/notes/day-1.md")).toBe(true);
  expect(await appFileInside(root, "island", "island/out/secret.md")).toBe(false);
  expect(await appFileInside(root, "island", "island/notes")).toBe(false);
  expect(await appFileInside(root, "island", "island/missing.md")).toBe(false);
});

it("opens only a file inside the app's own folder", async () => {
  expect(appFilePath("apps/island", "notes/day-1.md")).toBe("apps/island/notes/day-1.md");
  for (const path of [
    "",
    "../secret.md",
    "notes/../../secret.md",
    "./notes.md",
    "notes//day.md",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "notes\\day.md",
    "notes/",
    "a\0b",
  ])
    expect(appFilePath("apps/island", path)).toBeNull();
  const appFile = vi.fn(async (_workspace: unknown, _appRoot: string, path: string) =>
    path.endsWith(".md"),
  );
  const f = fixture({ appFile });
  const opened = (await f.open("one", true)) as { url: string };
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: fakeDebugger(),
  });
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  app.emit("web-contents-created", {}, guest);
  const begin = f.launches[0]!.actions.beginOpenFile!;
  const click = () => guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  expect(begin()).toBeUndefined();
  click();
  expect(await begin()!("../outside.md")).toBe(false);
  click();
  // A symlink out of the folder is main's check, on the resolved path.
  expect(await begin()!("link.png")).toBe(false);
  click();
  expect(await begin()!("notes/day-1.md")).toBe(true);
  expect(appFile.mock.calls.map(([, appRoot, path]) => [appRoot, path])).toEqual([
    ["app", "app/link.png"],
    ["app", "app/notes/day-1.md"],
  ]);
  expect(f.owner.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.appViewEvent, {
    kind: "app-open-file",
    viewId: "one",
    path: "app/notes/day-1.md",
  });
});

it("creates no launch or guest authorization without an active approval", async () => {
  const f = fixture();
  f.activePublication.mockResolvedValue(null);
  expect(await f.open()).toEqual({ kind: "unapproved", viewId: "one" });
  expect(f.launches).toHaveLength(0);
  const event = { preventDefault: vi.fn() };
  f.owner.emit("will-attach-webview", event, {}, { src: "http://127.0.0.1:43000/bootstrap" });
  expect(event.preventDefault).toHaveBeenCalledOnce();
});
it("reports an app whose approval no longer holds as unapproved", async () => {
  const f = fixture();
  f.launch.mockRejectedValueOnce(new LocalAppNeedsApprovalError("The Collection schema changed."));
  expect(await f.open()).toEqual({ kind: "unapproved", viewId: "one" });
});
it("opens dohc's tab session only for a workspace window's own page, never for an app's view or a frame inside one", async () => {
  const f = fixture();
  const request = {
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "one",
    colorScheme: "dark",
  };
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
  await expect(f.invoke(request, guest)).rejects.toThrow(
    "Open this app from its workspace window.",
  );
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(
    f.window as unknown as Electron.BrowserWindow,
  );
  await expect(f.invoke(request, guest)).rejects.toThrow(
    "Open this app from its workspace window.",
  );
  expect(f.activePublication).not.toHaveBeenCalled();
  expect(f.launches).toHaveLength(0);
  expect(await f.open()).toMatchObject({ kind: "opened", viewId: "one" });
  expect(f.launches).toHaveLength(1);
});
it("refuses a launch URL issued to another owning window", async () => {
  const first = fixture();
  const opened = (await first.open()) as { url: string };
  const second = fixture();
  const event = { preventDefault: vi.fn() };
  second.owner.emit("will-attach-webview", event, {}, { src: opened.url });
  expect(event.preventDefault).toHaveBeenCalledOnce();
});
it("limits pending opens to eight and replaces or closes their launcher sessions", async () => {
  const f = fixture();
  await Promise.all(Array.from({ length: 8 }, (_, i) => f.open(`tab${i}`)));
  await expect(f.open("ninth")).rejects.toThrow("Close another app before opening this one.");
  await f.open("tab0");
  expect(f.launches[0]!.stop).toHaveBeenCalled();
  await f.invoke({ action: "close", workspaceId: "w", viewId: "tab0" });
  expect(f.launches[8]!.stop).toHaveBeenCalled();
  await f.manager.closeWorkspace("w");
  expect(f.launches.every((launch) => launch.stop.mock.calls.length > 0)).toBe(true);
});
it("denies permission checks and display capture, and guards main-frame requests before guest load", async () => {
  const f = fixture();
  const opened = (await f.open()) as { url: string; partition: string };
  const prefs: Record<string, unknown> = {};
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, prefs, { src: opened.url });
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: fakeDebugger(),
  });
  app.emit("web-contents-created", {}, guest);
  const permission = vi.fn();
  f.isolated.setPermissionRequestHandler.mock.calls[0]![0](guest, "notifications", permission);
  expect(permission).toHaveBeenCalledExactlyOnceWith(false);
  expect(f.isolated.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
  expect(f.isolated.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false);
  const capture = vi.fn();
  f.isolated.setDisplayMediaRequestHandler.mock.calls[0]![0]({}, capture);
  expect(capture).toHaveBeenCalledExactlyOnceWith({});
  const request = f.isolated.webRequest.onBeforeRequest.mock.calls[0]![0];
  for (const [url, cancel] of [
    [opened.url, false],
    ["https://example.com/", true],
    ["http://127.0.0.1:43001/bootstrap", true],
    ["http://127.0.0.1:43000/backend", true],
    ["file:///evil", true],
  ] as const) {
    const callback = vi.fn();
    request({ resourceType: "mainFrame", webContentsId: guest.id, url }, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith({ cancel });
  }
  for (const url of [opened.url, "https://example.com/"]) {
    const callback = vi.fn();
    request({ resourceType: "subFrame", webContentsId: guest.id, url }, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  }
  const download = { getFilename: () => "blocked.txt", cancel: vi.fn() };
  f.isolated.emit("will-download", {}, download, guest);
  expect(download.cancel).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenCalledWith(CHANNELS.appViewEvent, {
    kind: "download-blocked",
    viewId: "one",
    filename: "blocked.txt",
  });
  const links = () =>
    f.owner.send.mock.calls.filter(
      ([, event]) => (event as { kind: string }).kind === "external-link",
    );
  const unprompted = {
    url: "https://example.com/unprompted",
    isMainFrame: false,
    preventDefault: vi.fn(),
  };
  guest.emit("will-frame-navigate", unprompted);
  expect(unprompted.preventDefault).toHaveBeenCalledOnce();
  expect(links()).toHaveLength(0);
  guest.emit("input-event", {}, { type: "mouseMove" });
  guest.emit("will-frame-navigate", unprompted);
  expect(links()).toHaveLength(0);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  const navigation = {
    url: "https://example.com/out",
    isMainFrame: false,
    preventDefault: vi.fn(),
  };
  guest.emit("will-frame-navigate", navigation);
  expect(navigation.preventDefault).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenCalledWith(CHANNELS.appViewEvent, {
    kind: "external-link",
    viewId: "one",
    url: navigation.url,
  });
  guest.emit("will-frame-navigate", { ...navigation, url: "https://example.com/again" });
  expect(links()).toHaveLength(1);
  // Ctrl+Tab as typed (Control, then Tab) and Escape aren't a press.
  for (const key of [
    { key: "Control", code: "ControlLeft", control: true },
    { key: "Tab", code: "Tab", control: true },
    { key: "Escape", code: "Escape" },
  ]) {
    guest.emit(
      "before-input-event",
      { preventDefault: vi.fn() },
      {
        type: "keyDown",
        shift: false,
        alt: false,
        meta: false,
        control: false,
        isComposing: false,
        ...key,
      },
    );
  }
  guest.emit("input-event", {}, { type: "rawKeyDown", key: "Escape" });
  guest.emit("will-frame-navigate", { ...navigation, url: "https://example.com/shortcut" });
  expect(links()).toHaveLength(1);
  const pageNavigation = { isMainFrame: true, isSameDocument: false, initiator: {} };
  const dohcReload = { isMainFrame: true, isSameDocument: false, initiator: null };
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  guest.emit("did-start-navigation", pageNavigation);
  guest.emit("will-frame-navigate", { ...navigation, url: "https://example.com/kept" });
  expect(links()).toHaveLength(2);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  guest.emit("did-start-navigation", dohcReload);
  guest.emit("will-frame-navigate", { ...navigation, url: "https://example.com/reloaded" });
  expect(links()).toHaveLength(2);
  expect(guest.setWindowOpenHandler.mock.calls[0]![0]({ url: "file:///evil" })).toEqual({
    action: "deny",
  });
  guest.emit("destroyed");
  await expect.poll(() => f.launches[0]!.stop.mock.calls.length).toBeGreaterThan(0);
});
it("gives the app's frame dohc's theme before it starts, follows each change, and detaches with the tab", async () => {
  const f = fixture();
  const opened = (await f.open()) as { url: string };
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  const debug = fakeDebugger();
  debug.sendCommand.mockImplementation(async (method, _params, sessionId) => {
    if (method === "Emulation.setEmulatedMedia" && sessionId === "gone")
      throw Error("No session with given id");
  });
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: debug,
  });
  app.emit("web-contents-created", {}, guest);
  await expect
    .poll(() => debug.sendCommand.mock.calls)
    .toContainEqual([
      "Target.setAutoAttach",
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    ]);
  const scheme = (value: string) => ({ features: [{ name: "prefers-color-scheme", value }] });
  // The app's frame gets the theme, then starts. A frame the theme can't reach and a worker start anyway.
  for (const [sessionId, type] of [
    ["app", "iframe"],
    ["gone", "iframe"],
    ["worker", "worker"],
  ]) {
    debug.emit(
      "message",
      {},
      "Target.attachedToTarget",
      { sessionId, targetInfo: { type }, waitingForDebugger: true },
      "",
    );
  }
  const started = () =>
    debug.sendCommand.mock.calls
      .filter(([method]) => method === "Runtime.runIfWaitingForDebugger")
      .map((call) => call[2]);
  await expect.poll(() => started().sort()).toEqual(["app", "gone", "worker"]);
  const calls = debug.sendCommand.mock.calls;
  expect(
    calls.findIndex((call) => call[0] === "Emulation.setEmulatedMedia" && call[2] === "app"),
  ).toBeLessThan(
    calls.findIndex((call) => call[0] === "Runtime.runIfWaitingForDebugger" && call[2] === "app"),
  );
  expect(calls).toContainEqual(["Emulation.setEmulatedMedia", scheme("dark"), "app"]);
  expect(
    calls.some((call) => call[0] === "Emulation.setEmulatedMedia" && call[2] === "worker"),
  ).toBe(false);
  debug.emit("message", {}, "Target.detachedFromTarget", { sessionId: "gone" }, "");
  debug.sendCommand.mockClear();
  await f.invoke({ action: "colorScheme", workspaceId: "w", colorScheme: "light" });
  expect(
    debug.sendCommand.mock.calls.filter(([method]) => method === "Emulation.setEmulatedMedia"),
  ).toEqual([
    ["Emulation.setEmulatedMedia", scheme("light")],
    ["Emulation.setEmulatedMedia", scheme("light"), "app"],
  ]);
  await f.invoke({ action: "close", workspaceId: "w", viewId: "one" });
  expect(debug.detach).toHaveBeenCalledOnce();
  expect(debug.detach.mock.invocationCallOrder[0]).toBeLessThan(
    guest.close.mock.invocationCallOrder[0]!,
  );
});
it("runs an app whose guest the debugger can't reach", async () => {
  const f = fixture();
  const opened = (await f.open()) as { url: string };
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  const debug = fakeDebugger();
  debug.attach.mockImplementation(() => {
    throw Error("Another debugger is already attached");
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(async () => logged.mockRestore());
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    debugger: debug,
  });
  app.emit("web-contents-created", {}, guest);
  await expect.poll(() => logged.mock.calls.length).toBe(1);
  expect(guest.close).not.toHaveBeenCalled();
  expect(f.owner.send).not.toHaveBeenCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ kind: "session-ended" }),
  );
  await expect(
    f.invoke({ action: "colorScheme", workspaceId: "w", colorScheme: "light" }),
  ).resolves.toEqual({ kind: "colorScheme" });
});
it("retires a session when its owner reloads", async () => {
  const f = fixture();
  await f.open();
  f.owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await expect.poll(() => f.launches[0]!.stop.mock.calls.length).toBeGreaterThan(0);
  expect(
    AppViewRequest.safeParse({ action: "reload", workspaceId: "w", viewId: "one" }).success,
  ).toBe(false);
});
it("keeps a page whose session ended until its tab reloads, and removes one whose approval ended", async () => {
  const f = fixture();
  const attach = async (viewId: string) => {
    const opened = (await f.open(viewId)) as { url: string };
    const prefs: Record<string, unknown> = {};
    f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, prefs, { src: opened.url });
    const guest = Object.assign(new EventEmitter(), {
      id: nextId++,
      hostWebContents: f.owner,
      session: f.isolated,
      getType: () => "webview",
      isDestroyed: () => false,
      close: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      debugger: fakeDebugger(),
    });
    app.emit("web-contents-created", {}, guest);
    return guest;
  };
  const kept = await attach("one");
  f.launches[0]!.end("ended");
  expect(f.owner.send).toHaveBeenCalledWith(CHANNELS.appViewEvent, {
    kind: "session-ended",
    viewId: "one",
  });
  await Promise.resolve();
  expect(kept.close).not.toHaveBeenCalled();
  await f.open("one");
  expect(kept.close).toHaveBeenCalledOnce();
  const removed = await attach("two");
  f.launches.at(-1)!.end("needs-approval");
  expect(f.owner.send).toHaveBeenCalledWith(CHANNELS.appViewEvent, {
    kind: "approval-ended",
    viewId: "two",
  });
  await expect.poll(() => removed.close.mock.calls.length).toBe(1);
});
