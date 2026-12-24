import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: Object.assign(new EventEmitter(), { isPackaged: false }),
    screen: { getCursorScreenPoint: () => ({ x: 300, y: 180 }) },
    BrowserWindow: { fromWebContents: vi.fn() },
    dialog: { showMessageBox: vi.fn() },
    session: { fromPartition: vi.fn() },
  };
});
import {
  app,
  BrowserWindow,
  dialog,
  session,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { appViewLimitError, appViewOperations } from "../ipc/bridgeContract";
import { CHANNELS } from "../ipc/channels";
import { registerOperations } from "../ipc/operationTable";
import { type AppLaunchActions } from "../workspaces/localAppLaunch";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import { checkLiveReloadSourceProvenance } from "../workspaces/liveReloadPolicy";
import { appNetworkDestination } from "../security/appNetworkGuard";
import {
  appFileInside,
  appFilePath,
  appViewPartition,
  registerAppViews,
  type LiveBaseline,
  type LiveLaunch,
} from "./appViews";
import { installWebviewGate, registerWebviewKind } from "./webviewGate";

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
function fixture(
  extra: Pick<
    Parameters<typeof registerAppViews>[0],
    | "askAgent"
    | "receivedApp"
    | "temporaryApp"
    | "appFile"
    | "liveBaseline"
    | "liveLaunch"
    | "liveReloadAllowed"
    | "releaseVisitorPreview"
  > = {},
  limit?: number,
) {
  const isolated = Object.assign(new EventEmitter(), {
    closeAllConnections: vi.fn(),
    clearStorageData: vi.fn(),
    clearCache: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    setProxy: vi.fn(async (_config: Electron.ProxyConfig) => {}),
  });
  vi.mocked(session.fromPartition).mockReturnValue(isolated as unknown as Electron.Session);
  const owner = Object.assign(new EventEmitter(), {
    id: nextId++,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: owner,
    isFocused: () => true,
    isDestroyed: () => false,
  });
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
        autoUpdate?: boolean;
        agent?: boolean;
        signIn?: boolean;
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
    {
      appView: manager.appView,
      setAppWorkSummary: async () => {},
      publishIntake: async () => {
        throw new Error("Unexpected publication");
      },
    },
  );
  installWebviewGate(owner as unknown as WebContents, limit);
  cleanups.push(() => manager.closeOwner(owner.id));
  const invoke = (payload: unknown, sender: unknown = owner) =>
    Promise.resolve(handler({ sender } as unknown as IpcMainInvokeEvent, payload));
  const open = (viewId = "one", canvasPlacementId?: string) =>
    invoke({
      action: "open",
      workspaceId: "w",
      appRoot: "app",
      viewId,
      colorScheme: "dark",
      ...(canvasPlacementId === undefined ? {} : { canvasPlacementId }),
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
it("retires a temporary Open even while the page is being checked", async () => {
  const digest = "a".repeat(64);
  const launch = vi.fn(async () => {
    throw Error("Unexpected launch");
  });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = fixture({
    temporaryApp: async () => {
      started.resolve();
      await resume.promise;
      return { digest, launch };
    },
  });
  const result = f.invoke({
    action: "open",
    workspaceId: "w",
    viewId: "one",
    canvasPlacementId: "card",
    appRoot: "app",
    versionId: "main",
    colorScheme: "dark",
    sessionDigest: digest,
  });
  await started.promise;
  await f.manager.closeTemporary("w");
  resume.resolve();
  await expect(result).rejects.toThrow();
  expect(f.activePublication).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  expect(f.owner.send).toHaveBeenCalledWith(CHANNELS.appViewEvent, {
    kind: "approval-ended",
    viewId: "one",
  });
});

const canvasNumberPress = {
  type: "keyDown",
  key: "2",
  code: "Digit2",
  control: process.platform !== "darwin",
  meta: process.platform === "darwin",
  shift: false,
  alt: false,
  isAutoRepeat: false,
  isComposing: false,
};

it("isolates two received widgets, denies outside links and never asks for local approval", async () => {
  const publicationId = "a".repeat(64);
  const reference = "b".repeat(43);
  const ends: AbortController[] = [];
  const f = fixture({
    liveReloadAllowed: () => true,
    liveLaunch: vi.fn(),
    receivedApp: async () => ({
      publicationId,
      launch: async () => {
        const end = new AbortController();
        ends.push(end);
        return {
          url: `http://127.0.0.1:${43000 + ends.length}/bootstrap#${"a".repeat(43)}`,
          ended: end.signal,
          isAlive: () => !end.signal.aborted,
          stop: async () => end.abort(),
        };
      },
    }),
  });
  const target = { workspaceId: "w", reference };
  expect(await f.invoke({ action: "inspectReceived", ...target })).toEqual({
    kind: "received",
    publicationId,
  });
  const open = async (viewId: string, expected = publicationId) =>
    (await f.invoke({
      ...target,
      action: "openReceived",
      viewId,
      publicationId: expected,
      canvasPlacementId: viewId,
      colorScheme: "light",
    })) as { url: string; partition: string };
  expect(await open("stale", "c".repeat(64))).toMatchObject({ kind: "unapproved" });
  const first = await open("one");
  const second = await open("two");
  expect(first).toMatchObject({ kind: "opened", liveReload: false, visitors: false });
  expect(first.partition).not.toBe(second.partition);
  expect(first.partition).not.toContain("persist:");
  expect(f.activePublication).not.toHaveBeenCalled();
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.isolated.setProxy).toHaveBeenCalledTimes(2);
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: first.url });
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    debugger: fakeDebugger(),
  });
  Object.assign(f.window, { getContentBounds: () => ({ x: 0, y: 0 }) });
  Object.assign(f.owner, { getZoomFactor: () => 1 });
  app.emit("web-contents-created", {}, guest);
  expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
  const canvasNumber = { preventDefault: vi.fn() };
  guest.emit("before-input-event", canvasNumber, canvasNumberPress);
  expect(canvasNumber.preventDefault).not.toHaveBeenCalled();
  expect(f.owner.send).not.toHaveBeenCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ kind: "shortcut" }),
  );
  const gate = f.isolated.webRequest.onBeforeRequest.mock.calls[0]![0];
  for (const url of [second.url, "https://example.com/image", "ws://example.com/"]) {
    const answer = vi.fn();
    gate({ resourceType: "xhr", url }, answer);
    expect(answer).toHaveBeenCalledWith({ cancel: true });
  }
  guest.emit("input-event", {}, { type: "touchEnd" });
  const outside = { url: "https://example.com", isMainFrame: false, preventDefault: vi.fn() };
  guest.emit("will-frame-navigate", outside);
  expect(outside.preventDefault).toHaveBeenCalledOnce();
  expect(f.owner.send).not.toHaveBeenCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ kind: "external-link" }),
  );
  await expect(
    f.invoke({ action: "liveReload", viewId: "one", workspaceId: "w", on: true }),
  ).rejects.toThrow();
  ends[0]!.abort("needs-approval");
  await vi.waitFor(() => expect(guest.close).toHaveBeenCalledOnce());
  expect(ends[1]!.signal.aborted).toBe(false);
});

it("says a received app stopped working in dohc's own words, in its widget alone", async () => {
  const publicationId = "a".repeat(64);
  const crashes: Array<() => void> = [];
  const f = fixture({
    receivedApp: async () => ({
      publicationId,
      launch: async (onCrash) => {
        crashes.push(onCrash);
        return {
          url: `http://127.0.0.1:${43000 + crashes.length}/bootstrap#${"a".repeat(43)}`,
          ended: new AbortController().signal,
          isAlive: () => true,
          stop: async () => {},
        };
      },
    }),
  });
  for (const viewId of ["one", "two"])
    await f.invoke({
      action: "openReceived",
      workspaceId: "w",
      reference: "b".repeat(43),
      viewId,
      publicationId,
      canvasPlacementId: viewId,
      colorScheme: "light",
    });
  expect(f.owner.send).not.toHaveBeenCalled();
  crashes[0]!();
  expect(f.owner.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.appViewEvent, {
    kind: "app-crashed",
    viewId: "one",
    message: "This app stopped working. Tell the person who shared it with you.",
  });
});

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
    canvasPlacementId: "slot-0",
  })) as { partition: string };
  expect(f.activePublication).toHaveBeenCalledWith(expect.anything(), "app", "feature");
  expect(result.partition).toBe(appViewPartition("w", "app", "feature"));
  expect(f.launches[0]!.actions.beginOpenCollection).toBeUndefined();
  f.activePublication.mockResolvedValueOnce({ publicationId: "approved", versionId: "feature" });
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "canvas",
    canvasPlacementId: "slot",
    versionId: "feature",
    colorScheme: "dark",
  });
  expect(f.launches[1]!.actions.beginOpenCollection).toBeUndefined();
  expect(f.launches[1]!.actions.beginOpenFile).toBeUndefined();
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

it("preserves a location refusal from the app's store", async () => {
  const f = fixture();
  f.activePublication.mockRejectedValueOnce(new CollectionsRefusalError({ kind: "unclaimed" }));
  await expect(f.open()).rejects.toMatchObject({ code: "collections-unclaimed" });
  expect(f.launches).toHaveLength(0);
});

it("allows a pressed canvas app to open verified targets but gives camera gestures no authority", async () => {
  const f = fixture({
    appFile: async (_, __, path) => path === "app/notes.md",
    askAgent: vi.fn(),
    liveLaunch: vi.fn(),
    liveReloadAllowed: () => true,
  });
  f.activePublication.mockResolvedValueOnce({
    publicationId: "approved",
    versionId: "main",
    agent: true,
    signIn: true,
  });
  Object.assign(f.window, { getContentBounds: () => ({ x: 100, y: -20 }) });
  Object.assign(f.owner, { getZoomFactor: () => 2 });
  const opened = (await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "one",
    canvasPlacementId: "photo",
    colorScheme: "dark",
  })) as { url: string };
  expect(opened).toMatchObject({ liveReload: true, visitors: true });
  const actions = f.launches[0]!.actions;
  expect(actions.workSummary).toBe(true);
  expect(typeof actions.beginOpenAccess).toBe("function");
  expect(typeof actions.beginAskAgent).toBe("function");
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    debugger: fakeDebugger(),
  });
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  app.emit("web-contents-created", {}, guest);
  const event = { preventDefault: vi.fn() };
  guest.emit("before-mouse-event", event, { type: "mouseWheel" });
  guest.emit("before-input-event", event, {
    type: "keyDown",
    key: "b",
    code: "KeyB",
    control: true,
    shift: false,
    meta: false,
    alt: false,
    isComposing: false,
  });
  expect(event.preventDefault).not.toHaveBeenCalled();
  // A key only ends a camera motion. The app still gets it.
  expect(f.owner.send).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenLastCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ kind: "canvas-input", phase: "stop" }),
  );
  f.owner.send.mockClear();
  const canvasNumber = { preventDefault: vi.fn() };
  guest.emit("before-input-event", canvasNumber, canvasNumberPress);
  expect(canvasNumber.preventDefault).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenLastCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ kind: "shortcut", viewId: "one", code: "Digit2" }),
  );
  f.owner.send.mockClear();
  guest.emit("before-mouse-event", event, {
    type: "mouseDown",
    button: "middle",
    globalX: 102,
    globalY: 20,
  });
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(actions.beginOpenCollection!()).toBeUndefined();
  expect(actions.beginOpenFile!()).toBeUndefined();
  expect(actions.beginOpenAccess!()).toBeUndefined();
  expect(actions.beginAskAgent!()).toBeUndefined();
  const route = { kind: "canvas-input", viewId: "one", placementId: "photo" };
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    ...route,
    phase: "start",
    x: 1,
    y: 20,
    delta: 0,
  });
  guest.setWindowOpenHandler.mock.calls[0]![0]({ url: "https://example.com" });
  expect(f.owner.send).toHaveBeenCalledOnce();
  const attach = (sessionId: string) =>
    guest.debugger.emit("message", {}, "Target.attachedToTarget", {
      sessionId,
      targetInfo: { type: "iframe" },
    });
  attach("app");
  await expect
    .poll(() =>
      guest.debugger.sendCommand.mock.calls.some(
        ([method, , id]) => method === "Runtime.runIfWaitingForDebugger" && id === "app",
      ),
    )
    .toBe(true);
  const binding = guest.debugger.sendCommand.mock.calls.find(
    ([method, , id]) => method === "Runtime.addBinding" && id === "app",
  )?.[1] as { name: string; executionContextName: string } | undefined;
  expect(binding?.executionContextName).toBeTruthy();
  const sequence = guest.debugger.sendCommand.mock.calls
    .filter(([, , id]) => id === "app")
    .map(([method]) => method);
  expect(sequence).toContain("Runtime.enable");
  expect(sequence.indexOf("Runtime.enable")).toBeLessThan(
    sequence.indexOf("Page.addScriptToEvaluateOnNewDocument"),
  );
  expect(guest.debugger.sendCommand).toHaveBeenCalledWith(
    "Page.addScriptToEvaluateOnNewDocument",
    expect.objectContaining({ worldName: binding!.executionContextName }),
    "app",
  );
  const wheel = (session: string, payload: string) =>
    guest.debugger.emit(
      "message",
      {},
      "Runtime.bindingCalled",
      { name: binding!.name, payload },
      session,
    );
  wheel("unrelated", "300,180,-30");
  wheel("app", "300,180,NaN");
  expect(f.owner.send).toHaveBeenCalledOnce();
  wheel("app", "300,180,-30");
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    ...route,
    phase: "zoom",
    x: 100,
    y: 100,
    delta: -30,
  });
  wheel("unrelated", "");
  expect(f.owner.send).toHaveBeenCalledTimes(2);
  wheel("app", "");
  expect(f.owner.send).toHaveBeenLastCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ ...route, phase: "stop", delta: 0 }),
  );
  guest.emit("before-mouse-event", event, { type: "mouseDown", button: "left" });
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenLastCalledWith(
    CHANNELS.appViewEvent,
    expect.objectContaining({ ...route, phase: "focus" }),
  );
  guest.debugger.emit("message", {}, "Target.detachedFromTarget", { sessionId: "app" });
  wheel("app", "300,180,-30");
  expect(f.owner.send).toHaveBeenCalledTimes(4);
  const target = {
    datasetPath: "app/dataset.json",
    datasetId: "stock",
    tableId: "item",
    history: false,
  };
  expect(actions.beginOpenCollection!()!(target)).toBe(true);
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "app-open-collection",
    viewId: "one",
    ...target,
  });
  expect(actions.beginOpenFile!()).toBeUndefined();
  guest.emit("before-mouse-event", event, { type: "mouseDown", button: "left" });
  expect(await actions.beginOpenFile!()!("missing.md")).toBe(false);
  guest.emit("before-mouse-event", event, { type: "mouseDown", button: "left" });
  expect(await actions.beginOpenFile!()!("notes.md")).toBe(true);
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "app-open-file",
    viewId: "one",
    path: "app/notes.md",
  });
  await f.manager.closeOwner(f.owner.id);
  f.owner.send.mockClear();
  wheel("", "300,180,-30");
  expect(f.owner.send).not.toHaveBeenCalled();
});

it("says a canvas widget's app is open until its view closes", async () => {
  const f = fixture();
  expect(f.manager.placementOpen("w", "card-1")).toBe(false);
  const opening = f.open("one", "card-1");
  await vi.waitFor(() => expect(f.manager.placementOpen("w", "card-1")).toBe(true));
  await opening;
  expect(f.manager.placementOpen("w", "card-1")).toBe(true);
  expect(f.manager.placementOpen("w", "card-2")).toBe(false);
  expect(f.manager.placementOpen("other", "card-1")).toBe(false);
  await f.manager.closeWorkspace("w");
  expect(f.manager.placementOpen("w", "card-1")).toBe(false);
});

it("offers no Collection open to an app that is not on a canvas", async () => {
  const f = fixture();
  await f.open("side");
  expect(f.launches.map((launch) => launch.actions.beginOpenCollection)).toEqual([undefined]);
});

it("offers the work summary and open access only to a Main app on a canvas", async () => {
  const f = fixture();
  await f.open("side");
  await f.open("tab", "card-0");
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "canvas",
    canvasPlacementId: "card-1",
    colorScheme: "dark",
  });
  f.activePublication.mockResolvedValueOnce({ publicationId: "approved", versionId: "feature" });
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "feature",
    canvasPlacementId: "card-3",
    colorScheme: "dark",
    versionId: "feature",
  });
  f.activePublication.mockResolvedValueOnce({ publicationId: "approved", versionId: "feature" });
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "feature-canvas",
    canvasPlacementId: "card-2",
    colorScheme: "dark",
    versionId: "feature",
  });
  expect(
    f.launches.map(({ actions }) => [actions.workSummary, typeof actions.beginOpenAccess]),
  ).toEqual([
    [undefined, "undefined"],
    [true, "function"],
    [true, "function"],
    [undefined, "undefined"],
    [undefined, "undefined"],
  ]);
});

it("forwards and live-updates the canvas Room agentId on canvas app asks", async () => {
  const askAgent = vi.fn(async () => ({ kind: "sent" as const, channelId: "dm-claude" }));
  const f = fixture({ askAgent });
  f.activePublication.mockResolvedValueOnce({
    publicationId: "approved",
    versionId: "main",
    agent: true,
  });
  Object.assign(f.window, { getContentBounds: () => ({ x: 0, y: 0 }) });
  Object.assign(f.owner, { getZoomFactor: () => 1 });
  const opened = (await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "canvas-ask",
    canvasPlacementId: "card-1",
    agentId: "claude",
    colorScheme: "dark",
  })) as { url: string };
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    debugger: fakeDebugger(),
  });
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  app.emit("web-contents-created", {}, guest);
  const actions = f.launches[0]!.actions;

  guest.emit(
    "before-mouse-event",
    { preventDefault: vi.fn() },
    { type: "mouseDown", button: "left" },
  );
  expect(await actions.beginAskAgent!()?.("Hello")).toBe("sent");
  expect(askAgent).toHaveBeenLastCalledWith(
    { workspaceId: "w" },
    { appRoot: "app", text: "Hello", agentId: "claude" },
  );

  // Live-updating the canvas Room agent takes effect without reopening the view.
  expect(
    await f.invoke({
      action: "agent",
      workspaceId: "w",
      viewId: "canvas-ask",
      agentId: "codex",
    }),
  ).toEqual({ kind: "agent", viewId: "canvas-ask" });
  guest.emit(
    "before-mouse-event",
    { preventDefault: vi.fn() },
    { type: "mouseDown", button: "left" },
  );
  expect(await actions.beginAskAgent!()?.("Second")).toBe("sent");
  expect(askAgent).toHaveBeenLastCalledWith(
    { workspaceId: "w" },
    { appRoot: "app", text: "Second", agentId: "codex" },
  );

  // Clearing the Room agent reverts to default agent selection.
  await f.invoke({
    action: "agent",
    workspaceId: "w",
    viewId: "canvas-ask",
    agentId: null,
  });
  guest.emit(
    "before-mouse-event",
    { preventDefault: vi.fn() },
    { type: "mouseDown", button: "left" },
  );
  expect(await actions.beginAskAgent!()?.("Third")).toBe("sent");
  expect(askAgent).toHaveBeenLastCalledWith(
    { workspaceId: "w" },
    { appRoot: "app", text: "Third" },
  );
});

it("runs a sign-in app as a link's visitor only on the owner's canvas where live reload runs, with none of the owner's actions", async () => {
  let allowed = false;
  const f = fixture({ liveLaunch: vi.fn(), liveReloadAllowed: () => allowed });
  f.activePublication.mockResolvedValue({
    publicationId: "approved",
    versionId: "main",
    signIn: true,
  });
  const open = async (viewId: string, visitor: "signedOut" | "a" | "b", placed = true) => {
    const opened = (await f.invoke({
      action: "open",
      workspaceId: "w",
      appRoot: "app",
      viewId,
      colorScheme: "dark",
      ...(placed && { canvasPlacementId: viewId }),
      visitor,
    })) as { visitors: boolean };
    return { visitors: opened.visitors, actions: f.launches.at(-1)!.actions };
  };
  // A workspace where live reload is disallowed, or an app not on a canvas, refuses visitor preview instead of silently launching as owner.
  await expect(open("synced", "a")).rejects.toThrow(/without other editors/);
  allowed = true;
  await expect(open("side", "a", false)).rejects.toThrow(/without other editors/);
  expect(f.launches).toHaveLength(0);
  const { visitors, actions } = await open("tab", "b");
  expect(visitors).toBe(true);
  expect(actions.visitor?.user).toEqual({ appUserId: "preview-b", email: "visitor-b@example.com" });
  for (const owners of [
    actions.workSummary,
    actions.beginOpenAccess,
    actions.beginOpenCollection,
    actions.beginOpenFile,
    actions.beginAskAgent,
  ])
    expect(owners).toBeUndefined();
  expect(actions.visitor!.switchTo(false)).toBe(true);
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "app-visitor",
    viewId: "tab",
    visitor: "signedOut",
  });
  expect((await open("out", "signedOut")).actions.visitor?.user).toBeNull();
  // An app that doesn't let visitors sign in refuses visitor preview, and runs as owner only without visitor.
  f.activePublication.mockResolvedValue({ publicationId: "approved", versionId: "main" });
  await expect(open("owner", "a")).rejects.toThrow(/without other editors/);
  const ownerOpened = (await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "owner",
    colorScheme: "dark",
    canvasPlacementId: "owner",
  })) as { visitors: boolean };
  expect(ownerOpened.visitors).toBe(false);
  expect(f.launches.at(-1)!.actions.visitor).toBeUndefined();
  expect(f.launches.at(-1)!.actions.workSummary).toBe(true);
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
  // A canvas Widget reports presses to its host in window coordinates.
  Object.assign(f.window, { getContentBounds: () => ({ x: 0, y: 0 }) });
  Object.assign(f.owner, { getZoomFactor: () => 1 });
  const opened = (await f.open("one", "one")) as { url: string };
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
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
  // A press on the Widget also tells the canvas where it landed.
  expect(
    f.owner.send.mock.calls.filter(
      ([, event]) => (event as { kind: string }).kind !== "canvas-input",
    ),
  ).toEqual([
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
  // A canvas Widget reports presses to its host in window coordinates.
  Object.assign(f.window, { getContentBounds: () => ({ x: 0, y: 0 }) });
  Object.assign(f.owner, { getZoomFactor: () => 1 });
  const opened = (await f.open("one", "one")) as { url: string };
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    isFocused: () => true,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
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
  // A press on the Widget also tells the canvas where it landed.
  expect(
    f.owner.send.mock.calls.filter(
      ([, event]) => (event as { kind: string }).kind !== "canvas-input",
    ),
  ).toEqual([
    [CHANNELS.appViewEvent, { kind: "app-open-file", viewId: "one", path: "app/notes/day-1.md" }],
  ]);
});

it("counts the window's web pages against the apps it can open", async () => {
  const f = fixture();
  let pages = 8;
  registerWebviewKind(
    "browser",
    () => undefined,
    () => pages,
  );
  try {
    await expect(f.open()).rejects.toThrow(appViewLimitError(8, 8));
    expect(f.launches).toHaveLength(0);
    pages = 7;
    expect(await f.open()).toMatchObject({ kind: "opened", viewId: "one" });
  } finally {
    pages = 0;
  }
});

it("opens no more apps than a small computer keeps", async () => {
  const f = fixture({}, 2);
  expect(await f.open("one")).toMatchObject({ kind: "opened" });
  expect(await f.open("two")).toMatchObject({ kind: "opened" });
  await expect(f.open("three")).rejects.toThrow(appViewLimitError(2, 2));
  expect(f.launches).toHaveLength(2);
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

it("sends every connection of the app's session through the network guard before the app opens", async () => {
  const f = fixture();
  expect(await f.open()).toMatchObject({ kind: "opened" });
  expect(f.isolated.setProxy).toHaveBeenCalledExactlyOnceWith({
    mode: "fixed_servers",
    proxyRules: expect.stringMatching(/^socks5:\/\/127\.0\.0\.1:\d+$/u),
    proxyBypassRules: "<-loopback>",
  });
});

it("opens no app when its session can't take the network guard, and tries again on the next open", async () => {
  const f = fixture();
  f.isolated.setProxy.mockRejectedValueOnce(Error("no proxy"));
  await expect(f.open()).rejects.toThrow("dohc could not open this app.");
  expect(f.launches).toHaveLength(0);
  expect(await f.open()).toMatchObject({ kind: "opened" });
  expect(f.isolated.setProxy).toHaveBeenCalledTimes(2);
  // The session is set up once; only the guard starts again.
  expect(f.isolated.webRequest.onBeforeRequest).toHaveBeenCalledOnce();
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
    setWebRTCIPHandlingPolicy: vi.fn(),
    debugger: fakeDebugger(),
  });
  app.emit("web-contents-created", {}, guest);
  // WebRTC's UDP would skip the network guard.
  expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith(
    "disable_non_proxied_udp",
  );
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
  // dohc's own shortcuts, a modifier key alone and Escape aren't a press.
  for (const key of [
    { key: "F5", code: "F5" },
    { key: "Control", code: "ControlLeft", control: true },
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
      setWebRTCIPHandlingPolicy: vi.fn(),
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

it("live reload moves the owner's Main Widget to a new session for each clean build, and back to the approved app when off", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(async () => void vi.useRealTimers());
  const builds: Array<() => Promise<LiveLaunch>> = [];
  let selected = ["app/main.tsx", "shared/theme.ts"];
  const liveLaunch = vi.fn(
    async (
      input: Parameters<NonNullable<Parameters<typeof registerAppViews>[0]["liveLaunch"]>>[0],
    ) => {
      input.onSelected(selected);
      return input.build ? builds.shift()!() : launched(undefined);
    },
  );
  let allowed = false;
  const f = fixture({ liveLaunch, liveReloadAllowed: () => allowed });
  const launched = async (sourceRevision: string | undefined): Promise<LiveLaunch> => ({
    kind: "launched",
    launch: (await f.launch(undefined, "approved", {})) as never,
    ...(sourceRevision ? { sourceRevision } : {}),
  });
  const read = () =>
    liveLaunch.mock.lastCall![0].actions.onData!({ kind: "files", digest: `${builds.length}` });
  const reads = () => sent().filter((event) => event.kind === "app-data");
  const attach = async (viewId: string, placed: boolean) => {
    const opened = (await f.open(viewId, placed ? viewId : undefined)) as {
      url: string;
      liveReload: boolean;
    };
    // The Widget shows the switch only where main allows live reload.
    expect(opened.liveReload).toBe(placed && allowed);
    f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
    const guest = Object.assign(new EventEmitter(), {
      id: nextId++,
      hostWebContents: f.owner,
      session: f.isolated,
      getType: () => "webview",
      isDestroyed: () => false,
      close: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      setWebRTCIPHandlingPolicy: vi.fn(),
      loadURL: vi.fn(async () => {}),
      navigationHistory: { clear: vi.fn() },
      debugger: fakeDebugger(),
    });
    app.emit("web-contents-created", {}, guest);
    return guest;
  };
  const live = (viewId: string, on: boolean) =>
    f.invoke({ action: "liveReload", workspaceId: "w", viewId, on });
  const sent = () => f.owner.send.mock.calls.map(([, event]) => event as { kind: string });

  await attach("synced", true);
  await expect(live("synced", true)).rejects.toThrow(/without other editors/);
  allowed = true;
  await attach("side", false);
  await expect(live("side", true)).rejects.toThrow(/without other editors/);
  const guest = await attach("tab", true);
  const approved = f.launches.at(-1)!;
  // On, it builds at once. Source that matches the approval leaves the tab as it is.
  builds.push(async () => ({ kind: "unchanged" }));
  await live("tab", true);
  expect(liveLaunch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      publicationId: "approved",
      appRoot: "app",
      build: true,
      after: undefined,
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(guest.loadURL).not.toHaveBeenCalled();

  // A save to a file the build read, even outside the app's folder, rebuilds once after the saves settle.
  builds.push(() => {
    read();
    return launched("r2");
  });
  f.manager.filesChanged("w", ["elsewhere/notes.md"]);
  f.manager.filesChanged("w", ["shared/theme.ts"]);
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(liveLaunch).toHaveBeenCalledTimes(2);
  const dev = f.launches.at(-1)!;
  expect(guest.loadURL).toHaveBeenCalledWith(dev.url);
  expect(approved.stop).toHaveBeenCalledOnce();
  expect(sent()).toContainEqual({ kind: "live-reloaded", viewId: "tab" });
  // What the new session read comes once the tab moves to it, and goes on from there.
  expect(reads()).toHaveLength(1);
  read();
  expect(reads()).toHaveLength(2);
  // The session it moved from can still end a read, which is not on screen.
  const old = liveLaunch.mock.lastCall![0].actions.onData!;
  // The replaced session ended quietly.
  expect(sent().filter((event) => event.kind === "session-ended")).toEqual([]);

  // A build that needs more access, or fails, leaves the running app and says why.
  builds.push(async () => {
    read();
    return { kind: "needs-review" };
  });
  f.manager.filesChanged("w", ["app/app.publish.json"]);
  await vi.advanceTimersByTimeAsync(300);
  builds.push(async () => {
    throw Error('main.tsx:3:1: Expected ";"\nbut found "}"');
  });
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(sent()).toContainEqual({ kind: "live-needs-review", viewId: "tab" });
  expect(sent()).toContainEqual({
    kind: "live-error",
    viewId: "tab",
    message: 'main.tsx:3:1: Expected ";"\nbut found "}"',
  });
  expect(dev.stop).not.toHaveBeenCalled();
  // Saving back to the source the tab runs takes the error back.
  builds.push(async () => ({ kind: "unchanged" }));
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(sent().at(-1)).toEqual({ kind: "live-reloaded", viewId: "tab" });
  expect(dev.stop).not.toHaveBeenCalled();
  // A file the build picks is watched while it compiles, so a save to it then builds again.
  selected = ["app/main.tsx", "shared/extra.ts"];
  let compiled!: () => void;
  builds.push(() => new Promise((resolve) => (compiled = () => resolve({ kind: "unchanged" }))));
  builds.push(async () => ({ kind: "unchanged" }));
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  f.manager.filesChanged("w", ["shared/extra.ts"]);
  compiled();
  await vi.advanceTimersByTimeAsync(300);
  expect(liveLaunch).toHaveBeenCalledTimes(7);

  // Off, the tab runs the approved app again, and saves no longer rebuild.
  await live("tab", false);
  expect(liveLaunch).toHaveBeenLastCalledWith(expect.objectContaining({ build: false }));
  expect(dev.stop).toHaveBeenCalledOnce();
  expect(guest.loadURL).toHaveBeenLastCalledWith(f.launches.at(-1)!.url);
  old({ kind: "files", digest: "old" });
  expect(reads()).toHaveLength(2);
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(liveLaunch).toHaveBeenCalledTimes(8);
  // A build still running when the owner turns live reload off says nothing once it ends.
  let finish!: (result: LiveLaunch) => void;
  builds.push(() => new Promise((resolve) => (finish = resolve)));
  await live("tab", true);
  await live("tab", false);
  const before = sent().length;
  finish({ kind: "needs-review" });
  await vi.advanceTimersByTimeAsync(0);
  expect(sent().slice(before)).toEqual([]);
  // The session the tab runs now still ends the tab when its approval ends.
  f.launches.at(-1)!.end("needs-approval");
  expect(sent()).toContainEqual({ kind: "approval-ended", viewId: "tab" });

  // Only a save between the first build and attachment requires a second build.
  for (const changed of [false, true]) {
    const id = changed ? "edited" : "fresh";
    f.activePublication.mockResolvedValueOnce({
      publicationId: "approved",
      versionId: "main",
      autoUpdate: true,
    });
    liveLaunch.mockClear();
    builds.push(async () => ({ kind: "unchanged" }));
    await attach(id, true);
    expect(liveLaunch).toHaveBeenCalledTimes(1);
    if (changed) {
      builds.push(async () => ({ kind: "unchanged" }));
      f.manager.filesChanged("w", ["shared/extra.ts"]);
    }
    await live(id, true);
    expect(liveLaunch).toHaveBeenCalledTimes(changed ? 2 : 1);
  }
});

it("keeps the first baseline through unrelated changes and latches review on a source edit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(async () => void vi.useRealTimers());
  let remoteChanges = 4;
  let sourceRevision = "approved-rev";
  const seenCalls: Array<{ after: string | undefined; baseline: number | undefined }> = [];
  const f = fixture({
    liveReloadAllowed: () => true,
    liveLaunch: async (input) => {
      if (!input.build)
        return { kind: "launched", launch: (await f.launch(undefined, "approved", {})) as never };
      seenCalls.push({ after: input.after, baseline: input.baselineRemoteChanges });
      if (seenCalls.length > 1) expect(input.previousInputs).toEqual(["app/main.tsx"]);
      input.onSelected(["app/main.tsx"]);
      const verdict = checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: sourceRevision === "approved-rev",
        baselineRemoteChanges: input.baselineRemoteChanges,
        beforeCaptureRemoteChanges: remoteChanges,
        afterCaptureRemoteChanges: remoteChanges,
        unrelatedSince: remoteChanges <= 5 ? 4 : undefined,
      });
      if (verdict !== "allow") return { kind: "needs-review", latch: true };
      if (sourceRevision === (input.after ?? "approved-rev")) {
        return { kind: "unchanged", remoteChanges };
      }
      return {
        kind: "launched",
        launch: (await f.launch(undefined, "approved", {})) as never,
        sourceRevision,
        remoteChanges,
      };
    },
  });
  f.activePublication.mockResolvedValueOnce({
    publicationId: "approved",
    versionId: "main",
    autoUpdate: true,
  });
  Object.assign(f.window, { getContentBounds: () => ({ x: 0, y: 0 }) });
  Object.assign(f.owner, { getZoomFactor: () => 1 });
  const opened = (await f.invoke({
    action: "open",
    workspaceId: "w",
    viewId: "latched",
    appRoot: "app",
    canvasPlacementId: "slot",
    colorScheme: "dark",
  })) as { url: string };
  expect(opened).toMatchObject({ autoUpdate: true });
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    loadURL: vi.fn(async () => {}),
    navigationHistory: { clear: vi.fn() },
    debugger: fakeDebugger(),
  });
  app.emit("web-contents-created", {}, guest);

  // 1. Initial turn-on matches approved source and records baseline = 4 while live.revision stays undefined.
  await f.invoke({ action: "liveReload", workspaceId: "w", viewId: "latched", on: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(seenCalls).toEqual([{ after: undefined, baseline: undefined }]);
  expect(guest.loadURL).not.toHaveBeenCalled();

  // 2. A different canvas syncs before the first local save. Keep checking from 4.
  remoteChanges = 5;
  sourceRevision = "local-edit-1";
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(seenCalls).toEqual([
    { after: undefined, baseline: undefined },
    { after: undefined, baseline: 4 },
  ]);
  expect(guest.loadURL).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "live-reloaded",
    viewId: "latched",
  });

  // Keep the draft until the owner asks to apply the update, with the original sync baseline.
  guest.emit("before-input-event", {}, { type: "keyDown", key: "x" });
  const turnOff = () =>
    f.invoke({ action: "liveReload", workspaceId: "w", viewId: "latched", on: false });
  const cancelRevert = async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    await expect(turnOff()).resolves.toMatchObject({ on: true });
    expect(guest.loadURL).toHaveBeenCalledOnce();
  };
  await cancelRevert();
  sourceRevision = "local-edit-2";
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(guest.loadURL).toHaveBeenCalledOnce();
  expect(f.launches.at(-1)!.stop).toHaveBeenCalledOnce();
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "live-update-ready",
    viewId: "latched",
  });
  await cancelRevert();
  await f.invoke({
    action: "liveReload",
    workspaceId: "w",
    viewId: "latched",
    on: true,
    applyUpdate: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(seenCalls.at(-1)).toEqual({ after: "local-edit-1", baseline: 4 });
  expect(guest.loadURL).toHaveBeenCalledTimes(2);

  // 3. An edit to a build input latches review.
  remoteChanges = 6;
  sourceRevision = "remote-edit-2";
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(seenCalls).toHaveLength(5);
  expect(seenCalls.at(-1)?.baseline).toBe(4);
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "live-needs-review",
    viewId: "latched",
  });

  // 4. Subsequent local edit on top of the latched state does not invoke liveLaunch again.
  sourceRevision = "local-edit-3";
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(seenCalls).toHaveLength(5);
  expect(f.owner.send).toHaveBeenLastCalledWith(CHANNELS.appViewEvent, {
    kind: "live-needs-review",
    viewId: "latched",
  });
  guest.emit("before-input-event", {}, { type: "keyDown", key: "y" });
  vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  await expect(turnOff()).resolves.toMatchObject({ on: false });
  expect(guest.loadURL).toHaveBeenCalledTimes(3);
  expect(dialog.showMessageBox).toHaveBeenCalledTimes(3);
});

it("waits for an in-flight close at the app cap and avoids deadlocking rapid open+close", async () => {
  const f = fixture();
  const makeOp = () => {
    const controller = new AbortController();
    return {
      workspace: { workspaceId: "w" },
      signal: controller.signal,
      assertCurrent: () => controller.signal.throwIfAborted(),
    };
  };
  const call = (payload: Parameters<typeof f.manager.appView>[0]) =>
    f.manager.appView(payload, {
      event: { sender: f.owner } as unknown as IpcMainInvokeEvent,
      operation: makeOp(),
    });
  // Fill all 8 slots in one window.
  for (let i = 0; i < 8; i++) {
    const opened = await call({
      action: "open",
      workspaceId: "w",
      appRoot: "app",
      viewId: `v${i}`,
      colorScheme: "dark",
    });
    expect(opened.kind).toBe("opened");
  }

  // Evicting v0 while opening v8 waits for v0's close instead of throwing at the cap.
  const closingV0 = call({ action: "close", workspaceId: "w", viewId: "v0" });
  const openingV8 = call({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "v8",
    colorScheme: "dark",
  });
  expect((await closingV0).kind).toBe("closed");
  expect((await openingV8).kind).toBe("opened");

  // Rapid open+close on two views at the cap must never self-deadlock or cross-deadlock.
  const openE = call({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "e",
    colorScheme: "dark",
  });
  const closeE = call({ action: "close", workspaceId: "w", viewId: "e" });
  const openF = call({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "f",
    colorScheme: "dark",
  });
  const closeF = call({ action: "close", workspaceId: "w", viewId: "f" });

  const results = await Promise.allSettled([openE, closeE, openF, closeF]);
  expect(results[0].status).toBe("rejected");
  expect(results[1]).toMatchObject({ status: "fulfilled", value: { kind: "closed", viewId: "e" } });
  expect(results[2].status).toBe("rejected");
  expect(results[3]).toMatchObject({ status: "fulfilled", value: { kind: "closed", viewId: "f" } });
});

it("keeps a Canvas widget's visitor preview session across visitor switches and releases it when returning to owner or closing", async () => {
  const released: Array<{ workspaceId: string; sessionId: string }> = [];
  let allowed = true;
  const f = fixture({
    liveLaunch: vi.fn(),
    liveReloadAllowed: async () => allowed,
    releaseVisitorPreview: (workspaceId, sessionId) => {
      released.push({ workspaceId, sessionId });
    },
  });
  f.activePublication.mockResolvedValue({
    publicationId: "approved",
    versionId: "main",
    signIn: true,
  });

  const asA = (await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "cv-1",
    canvasPlacementId: "card-1",
    colorScheme: "light",
    visitor: "a",
  })) as { kind: "opened"; liveReload: boolean; visitors: boolean };
  expect(asA).toMatchObject({ kind: "opened", liveReload: true, visitors: true });
  const firstSession = f.launches[0]!.actions.visitor?.sessionId;
  expect(firstSession).toBeTruthy();
  expect(f.launches[0]!.actions.visitor?.user?.appUserId).toBe("preview-a");

  // Switching Visitor A -> Visitor B on the same canvas widget reuses the preview session without releasing it.
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "cv-1",
    canvasPlacementId: "card-1",
    colorScheme: "light",
    visitor: "b",
  });
  expect(f.launches[1]!.actions.visitor?.sessionId).toBe(firstSession);
  expect(f.launches[1]!.actions.visitor?.user?.appUserId).toBe("preview-b");
  expect(released).toEqual([]);

  // Returning to Owner releases the visitor preview session.
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "cv-1",
    canvasPlacementId: "card-1",
    colorScheme: "light",
  });
  expect(released).toEqual([{ workspaceId: "w", sessionId: firstSession! }]);

  // Opening a fresh visitor preview and closing the widget releases that new session too.
  await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app",
    viewId: "cv-1",
    canvasPlacementId: "card-1",
    colorScheme: "light",
    visitor: "signedOut",
  });
  const secondSession = f.launches.at(-1)!.actions.visitor?.sessionId;
  expect(secondSession).toBeTruthy();
  expect(secondSession).not.toBe(firstSession);
  await f.invoke({ action: "close", workspaceId: "w", viewId: "cv-1" });
  expect(released).toEqual([
    { workspaceId: "w", sessionId: firstSession! },
    { workspaceId: "w", sessionId: secondSession! },
  ]);

  // Once liveReloadAllowed turns false (e.g. an editor joined), requesting visitor preview refuses instead of silently opening as owner.
  allowed = false;
  const launchesBeforeRefusal = f.launches.length;
  await expect(
    f.invoke({
      action: "open",
      workspaceId: "w",
      appRoot: "app",
      viewId: "cv-1",
      canvasPlacementId: "card-1",
      colorScheme: "light",
      visitor: "a",
    }),
  ).rejects.toThrow(/without other editors/);
  expect(f.launches).toHaveLength(launchesBeforeRefusal);

  // Visitor preview uses its own network-isolated partition and blocks external subresource requests & internet egress.
  allowed = true;
  const visitorOpened = (await f.invoke({
    action: "open",
    workspaceId: "w",
    appRoot: "app-net",
    viewId: "cv-net",
    canvasPlacementId: "card-net",
    colorScheme: "light",
    visitor: "a",
  })) as { kind: "opened"; url: string; partition: string };
  expect(visitorOpened.partition).toBe(appViewPartition("w", "app-net", "main", true));
  expect(visitorOpened.partition).not.toBe(appViewPartition("w", "app-net", "main", false));
  const beforeRequest = f.isolated.webRequest.onBeforeRequest.mock.calls.at(-1)?.[0] as
    | ((
        details: { resourceType: string; url: string; webContentsId?: number },
        cb: (res: { cancel?: boolean }) => void,
      ) => void)
    | undefined;
  expect(beforeRequest).toBeDefined();
  const visitorLaunch = f.launches.at(-1)!;
  const visitorOrigin = new URL(visitorLaunch.url).origin;
  const checkReq = (url: string) => {
    let result: { cancel?: boolean } | undefined;
    beforeRequest!({ resourceType: "xhr", url }, (res) => {
      result = res;
    });
    return result;
  };
  expect(checkReq("https://example.com/leak")).toEqual({ cancel: true });
  expect(checkReq("data:text/plain;base64,SGk=")).toEqual({});
  // Network guard with allowInternet: false permits only the app's own loopback port.
  const ownPort = Number(new URL(visitorOrigin).port);
  expect(
    await appNetworkDestination("example.com", 443, {
      ownPort: (port) => port === ownPort,
      allowInternet: false,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    }),
  ).toBeNull();
  expect(
    await appNetworkDestination("127.0.0.1", ownPort, {
      ownPort: (port) => port === ownPort,
      allowInternet: false,
    }),
  ).toEqual([{ address: "127.0.0.1", family: 4 }]);
});

it("establishes liveBaseline before liveReload returns so an immediate local edit after turning on rebuilds cleanly", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(async () => void vi.useRealTimers());
  const remoteChanges = 7;
  let sourceRevision = "approved-rev";
  let resolveBaseline!: (value: LiveBaseline) => void;
  let baselineCalls = 0;
  let baselineResolved = false;
  let resolveBuild!: () => void;
  const seenBaselines: Array<number | undefined> = [];

  const f = fixture({
    liveReloadAllowed: () => true,
    liveBaseline: () => {
      baselineCalls += 1;
      return new Promise<LiveBaseline>((resolve) => {
        resolveBaseline = (value) => {
          baselineResolved = true;
          resolve(value);
        };
      });
    },
    liveLaunch: async (input) => {
      if (!input.build) {
        return {
          kind: "launched",
          launch: (await f.launch(undefined, "approved", {})) as never,
        };
      }
      seenBaselines.push(input.baselineRemoteChanges);
      input.onSelected(["app/main.tsx"]);
      // Simulate delayed capture on the follow-up edit.
      await new Promise<void>((resolve) => {
        resolveBuild = resolve;
      });
      const verdict = checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: sourceRevision === "approved-rev",
        baselineRemoteChanges: input.baselineRemoteChanges,
        beforeCaptureRemoteChanges: remoteChanges,
        afterCaptureRemoteChanges: remoteChanges,
        unrelatedSince: remoteChanges,
      });
      if (verdict !== "allow") return { kind: "needs-review", latch: true };
      return {
        kind: "launched",
        launch: (await f.launch(undefined, "approved", {})) as never,
        sourceRevision,
        remoteChanges,
      };
    },
  });

  const opened = (await f.open("delayed", "delayed")) as { url: string };
  f.owner.emit("will-attach-webview", { preventDefault: vi.fn() }, {}, { src: opened.url });
  const guest = Object.assign(new EventEmitter(), {
    id: nextId++,
    hostWebContents: f.owner,
    session: f.isolated,
    getType: () => "webview",
    isDestroyed: () => false,
    close: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    loadURL: vi.fn(async () => {}),
    navigationHistory: { clear: vi.fn() },
    debugger: fakeDebugger(),
  });
  app.emit("web-contents-created", {}, guest);
  const sent = () =>
    f.owner.send.mock.calls
      .filter(([channel]) => channel === CHANNELS.appViewEvent)
      .map(([, event]) => event as { kind: string; viewId: string });

  // 1. Turning on Live Reload must not resolve until liveBaseline finishes establishing the baseline.
  let turnOnFinished = false;
  const turnOn = f
    .invoke({ action: "liveReload", workspaceId: "w", viewId: "delayed", on: true })
    .then(() => {
      turnOnFinished = true;
    });
  await Promise.resolve();
  await Promise.resolve();
  expect(turnOnFinished).toBe(false);
  expect(baselineResolved).toBe(false);

  resolveBaseline({ kind: "ready", remoteChanges, inputs: ["app/main.tsx"] });
  await turnOn;
  expect(turnOnFinished).toBe(true);
  // No redundant initial liveLaunch ran because the approved source already matched.
  expect(seenBaselines).toEqual([]);

  // 2. An immediate local edit right after liveReload resolves sees baselineRemoteChanges === 7 and rebuilds cleanly.
  sourceRevision = "local-v2";
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(seenBaselines).toEqual([7]);
  resolveBuild();
  await vi.advanceTimersByTimeAsync(0);
  expect(guest.loadURL).toHaveBeenCalledTimes(1);
  expect(sent().filter((event) => event.kind === "live-needs-review")).toEqual([]);
  expect(sent().at(-1)).toEqual({ kind: "live-reloaded", viewId: "delayed" });

  // 3. Overlapping enable requests coalesce onto one baseline capture, and a save arriving mid-capture schedules a follow-up rebuild.
  await f.invoke({ action: "liveReload", workspaceId: "w", viewId: "delayed", on: false });
  const loadsBeforeMidSave = guest.loadURL.mock.calls.length;
  const baselineCallsBeforeOverlap = baselineCalls;
  const turnOnWithMidSaveA = f.invoke({
    action: "liveReload",
    workspaceId: "w",
    viewId: "delayed",
    on: true,
  });
  const turnOnWithMidSaveB = f.invoke({
    action: "liveReload",
    workspaceId: "w",
    viewId: "delayed",
    on: true,
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(baselineCalls).toBe(baselineCallsBeforeOverlap + 1);
  sourceRevision = "local-v3";
  f.manager.filesChanged("w", ["shared/extra.ts"]);
  resolveBaseline({ kind: "ready", remoteChanges, inputs: ["app/main.tsx", "shared/extra.ts"] });
  await Promise.all([turnOnWithMidSaveA, turnOnWithMidSaveB]);
  await vi.advanceTimersByTimeAsync(300);
  expect(seenBaselines).toEqual([7, 7]);
  resolveBuild();
  await vi.advanceTimersByTimeAsync(0);
  expect(guest.loadURL).toHaveBeenCalledTimes(loadsBeforeMidSave + 1);
  expect(sent().filter((event) => event.kind === "live-needs-review")).toEqual([]);
  expect(sent().at(-1)).toEqual({ kind: "live-reloaded", viewId: "delayed" });

  // 4. If liveBaseline finds an unreviewed diff on a synced home, it emits live-needs-review immediately and latches.
  await f.invoke({ action: "liveReload", workspaceId: "w", viewId: "delayed", on: false });
  const beforeLatchCount = seenBaselines.length;
  const turnOnDirty = f.invoke({
    action: "liveReload",
    workspaceId: "w",
    viewId: "delayed",
    on: true,
  });
  await Promise.resolve();
  await Promise.resolve();
  resolveBaseline({ kind: "needs-review", latch: true, inputs: ["app/main.tsx"] });
  await turnOnDirty;
  expect(sent().at(-1)).toEqual({ kind: "live-needs-review", viewId: "delayed" });
  f.manager.filesChanged("w", ["app/main.tsx"]);
  await vi.advanceTimersByTimeAsync(300);
  expect(seenBaselines).toHaveLength(beforeLatchCount);
  expect(sent().at(-1)).toEqual({ kind: "live-needs-review", viewId: "delayed" });
});
