import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  let nextId = 1;
  class FakeWebContents extends EventEmitter {
    id = nextId++;
    destroyed = false;
    isLoading = () => false;
    isDestroyed = () => this.destroyed;
    loadURL = vi.fn(async (_url: string) => {});
    setWebRTCIPHandlingPolicy = vi.fn();
    setWindowOpenHandler = vi.fn();
    debugger = Object.assign(new EventEmitter(), {
      attach: vi.fn(),
      sendCommand: vi.fn(async (_method: string, _params?: unknown, _sessionId?: string) => ({})),
    });
  }
  class BrowserWindow extends EventEmitter {
    static created: BrowserWindow[] = [];
    webContents = new FakeWebContents();
    destroyed = false;
    removeMenu = vi.fn();
    show = vi.fn();
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      super();
      BrowserWindow.created.push(this);
    }
    isDestroyed = () => this.destroyed;
    destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = this.webContents.destroyed = true;
      this.emit("closed");
    });
  }
  const isolated = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    setProxy: vi.fn(async () => {}),
    closeAllConnections: vi.fn(async () => {}),
    clearStorageData: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {}),
  });
  return { BrowserWindow, WebContentsView: class {}, session: { fromPartition: () => isolated } };
});
import { BrowserWindow, session } from "electron";
import { BLOCK_WEBRTC_SCRIPT } from "../security/blockWebRtc";
import { deadProxy } from "./appFrontendVerifyBrowser";
import { closeAppPreview, openAppPreview, previewOwner } from "./appPreviewWindow";

type FakeWindow = BrowserWindow & {
  options: Electron.BrowserWindowConstructorOptions;
  destroy: ReturnType<typeof vi.fn>;
  webContents: BrowserWindow["webContents"] & {
    loadURL: ReturnType<typeof vi.fn>;
    debugger: { sendCommand: ReturnType<typeof vi.fn> };
  };
};
const created = (BrowserWindow as unknown as { created: FakeWindow[] }).created;
const isolated = session.fromPartition("dohc-app-preview") as unknown as {
  webRequest: { onBeforeRequest: ReturnType<typeof vi.fn> };
  setProxy: ReturnType<typeof vi.fn>;
  clearStorageData: ReturnType<typeof vi.fn>;
};
const order = (mock: ReturnType<typeof vi.fn>, index = -1) =>
  mock.mock.invocationCallOrder.at(index)!;
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => ((resolve = done), (reject = fail)));
  return { promise, resolve, reject };
};
let port = 43000;
const launch = () => ({
  url: `http://127.0.0.1:${port++}/bootstrap#handoff`,
  stop: vi.fn(async () => {}),
});
const open = (
  start = vi.fn(async () => launch()),
  signal = new AbortController().signal,
  owner = "1",
) => openAppPreview({ owner, title: "Trip · Preview (temporary data, not saved)", signal, start });
const blocked = (url: string, webContentsId: number, resourceType = "script") => {
  const filter = isolated.webRequest.onBeforeRequest.mock.calls[0]![0] as (
    details: { url: string; resourceType: string; webContentsId?: number },
    callback: (response: { cancel: boolean }) => void,
  ) => void;
  let cancel: boolean | undefined;
  filter({ url, resourceType, webContentsId }, (response) => (cancel = response.cancel));
  return cancel;
};

afterEach(async () => {
  await closeAppPreview();
  created.splice(0);
  vi.clearAllMocks();
});

describe("openAppPreview", () => {
  it("opens a sandboxed window that reaches only its own app, with WebRTC blocked before the app loads", async () => {
    const launched = launch();
    expect(await open(vi.fn(async () => launched))).toBe("opened");
    const [window] = created;
    const wc = window!.webContents;
    const { origin, host } = new URL(launched.url);
    expect(window!.options).toMatchObject({
      title: "Trip · Preview (temporary data, not saved)",
      webPreferences: {
        partition: "dohc-app-preview",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
      },
    });
    expect(isolated.setProxy).toHaveBeenCalledWith(deadProxy(host));
    expect(wc.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
    expect(vi.mocked(wc.setWindowOpenHandler).mock.calls[0]![0]({} as never)).toEqual({
      action: "deny",
    });
    const send = wc.debugger.sendCommand;
    const sent = (method: string) => send.mock.calls.findIndex((call) => call[0] === method);
    expect(send.mock.calls[sent("Page.addScriptToEvaluateOnNewDocument")]![1]).toEqual({
      source: BLOCK_WEBRTC_SCRIPT,
    });
    expect(send.mock.calls[sent("Target.setAutoAttach")]![1]).toMatchObject({
      autoAttach: true,
      waitForDebuggerOnStart: true,
    });
    expect(wc.loadURL).toHaveBeenLastCalledWith(launched.url);
    expect(order(send)).toBeLessThan(order(wc.loadURL));

    expect(blocked(`${origin}/backend`, wc.id)).toBe(false);
    expect(blocked("https://example.com/track.js", wc.id)).toBe(true);
    expect(blocked(`${origin}/backend`, wc.id + 100)).toBe(true);
    const navigation = { url: "https://example.com/", isMainFrame: true, preventDefault: vi.fn() };
    wc.emit("will-navigate", navigation);
    expect(navigation.preventDefault).toHaveBeenCalled();

    wc.debugger.emit("message", {}, "Target.attachedToTarget", { sessionId: "child" });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith("Runtime.runIfWaitingForDebugger", {}, "child"),
    );
    const childCall = (method: string) =>
      send.mock.invocationCallOrder[
        send.mock.calls.findIndex((call) => call[0] === method && call[2] === "child")
      ]!;
    expect(childCall("Page.addScriptToEvaluateOnNewDocument")).toBeLessThan(
      childCall("Runtime.runIfWaitingForDebugger"),
    );

    await closeAppPreview("2");
    expect(window!.destroy).not.toHaveBeenCalled();
    await closeAppPreview("1");
    expect(window!.destroy).toHaveBeenCalled();
    expect(launched.stop).toHaveBeenCalled();
    expect(order(isolated.clearStorageData)).toBeGreaterThan(order(launched.stop));
    expect(blocked(`${origin}/backend`, wc.id)).toBe(true);
  });

  it("closes the earlier preview and clears its data before the next one starts", async () => {
    const first = launch();
    await open(vi.fn(async () => first));
    const start = vi.fn(async () => launch());
    expect(await open(start)).toBe("opened");
    expect(created).toHaveLength(2);
    expect(created[0]!.destroy).toHaveBeenCalled();
    expect(created[1]!.destroy).not.toHaveBeenCalled();
    expect(order(first.stop)).toBeLessThan(order(isolated.clearStorageData));
    expect(order(isolated.clearStorageData)).toBeLessThan(order(start));
  });

  it("stops a preview the person closes", async () => {
    const launched = launch();
    await open(vi.fn(async () => launched));
    created[0]!.destroy();
    await vi.waitFor(() => expect(isolated.clearStorageData).toHaveBeenCalled());
    expect(launched.stop).toHaveBeenCalled();
  });

  it("never shows a window for a preview replaced or cancelled while it starts", async () => {
    const slow = deferred<ReturnType<typeof launch>>();
    const slowStart = vi.fn(() => slow.promise);
    const replaced = open(slowStart);
    await vi.waitFor(() => expect(slowStart).toHaveBeenCalled());
    const next = open();
    const late = launch();
    slow.resolve(late);
    expect(await replaced).toBe("closed");
    expect(await next).toBe("opened");
    expect(late.stop).toHaveBeenCalled();
    expect(created).toHaveLength(1);

    const cancelled = deferred<ReturnType<typeof launch>>();
    const cancelledStart = vi.fn(() => cancelled.promise);
    const controller = new AbortController();
    const pending = open(cancelledStart, controller.signal);
    await vi.waitFor(() => expect(cancelledStart).toHaveBeenCalled());
    expect(created[0]!.destroy).toHaveBeenCalled();
    controller.abort();
    const abandoned = launch();
    cancelled.resolve(abandoned);
    await expect(pending).rejects.toThrow();
    expect(abandoned.stop).toHaveBeenCalled();
    expect(created).toHaveLength(1);
  });

  it("closes the preview and never starts a child frame still attached that could not get the WebRTC block", async () => {
    const launched = launch();
    await open(vi.fn(async () => launched));
    const wc = created[0]!.webContents;
    const send = wc.debugger.sendCommand;
    const failed = deferred<never>();
    send.mockImplementation(async (method: string, _params?: unknown, sessionId?: string) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument" && sessionId === "gone")
        return failed.promise;
      if (method === "Page.addScriptToEvaluateOnNewDocument" && sessionId === "child")
        throw new Error("Target closed");
      return {};
    });
    wc.debugger.emit("message", {}, "Target.attachedToTarget", { sessionId: "gone" });
    wc.debugger.emit("message", {}, "Target.detachedFromTarget", { sessionId: "gone" });
    failed.reject(new Error("Target closed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(created[0]!.destroy).not.toHaveBeenCalled();
    wc.debugger.emit("message", {}, "Target.attachedToTarget", { sessionId: "child" });
    await vi.waitFor(() => expect(isolated.clearStorageData).toHaveBeenCalled());
    expect(created[0]!.destroy).toHaveBeenCalled();
    expect(launched.stop).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith("Runtime.runIfWaitingForDebugger", {}, "child");
  });

  it("closes a preview once the renderer session that opened it retires, while its workspace stays open", async () => {
    const workspace = new AbortController();
    const session = (generation: number) => ({ generation, signal: new AbortController() });
    const first = session(1);
    const scope = (s: ReturnType<typeof session>, previewId = "a") =>
      previewOwner(
        "7",
        { signal: workspace.signal, session: { ...s, signal: s.signal.signal } },
        previewId,
      );
    const launched = launch();
    await open(
      vi.fn(async () => launched),
      scope(first).signal,
      scope(first).owner,
    );
    await closeAppPreview(scope(session(2)).owner);
    expect(created[0]!.destroy).not.toHaveBeenCalled();
    first.signal.abort();
    await vi.waitFor(() => expect(launched.stop).toHaveBeenCalled());
    expect(created[0]!.destroy).toHaveBeenCalled();

    const second = session(2);
    const starting = deferred<ReturnType<typeof launch>>();
    const start = vi.fn(() => starting.promise);
    const pending = open(start, scope(second).signal, scope(second).owner);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    second.signal.abort();
    const late = launch();
    starting.resolve(late);
    await expect(pending).rejects.toThrow();
    expect(late.stop).toHaveBeenCalled();
    expect(created).toHaveLength(1);
    expect(workspace.signal.aborted).toBe(false);
  });

  it("lets only the review that opened a preview close it", async () => {
    const session = { generation: 1, signal: new AbortController().signal };
    const scope = (previewId: string) =>
      previewOwner("7", { signal: new AbortController().signal, session }, previewId);
    await open(undefined, scope("a").signal, scope("a").owner);
    const b = launch();
    await open(
      vi.fn(async () => b),
      scope("b").signal,
      scope("b").owner,
    );
    await closeAppPreview(scope("a").owner);
    expect(created[1]!.destroy).not.toHaveBeenCalled();
    await closeAppPreview(scope("b").owner);
    expect(created[1]!.destroy).toHaveBeenCalled();
    expect(b.stop).toHaveBeenCalled();
  });
});
