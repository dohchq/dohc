import { afterEach, describe, expect, it, vi } from "vitest";
import { createWindowIpc } from "./windowIpc";
import { CHANNELS } from "./channels";
import { decideNavigation } from "../security/electronSecurity";
import { createExitRounds, createQuitGuard } from "../quitGuard";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { DEFAULT_USER_SETTINGS, type ZoomStep } from "../settings/userSettings";
import { createMarkRecorder } from "../performance/desktopMarks";
import { deferred } from "../testing/deferred";

const DOCUMENT = "123e4567-e89b-42d3-a456-426614174001";
const frame = { url: "http://localhost:5173/app" };
function sender(id: number) {
  let destroyed = false;
  return {
    id,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
    },
    reload: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    once(_event: "destroyed", _listener: () => void) {
      return this;
    },
  };
}
type Sender = ReturnType<typeof sender>;
type Event = { sender: Sender; senderFrame?: { url: string } | null };

async function harness(isPackaged = false) {
  const first = sender(1),
    second = sender(2);
  let retirement = Promise.resolve();
  const retiring = vi.fn(() => ({
    requiredForAdmission: retirement,
    detachedFromAdmission: Promise.resolve(),
  }));
  const sessions = new RendererWorkspaceSessionOwner<Sender>({
    retirement: {
      retireSender: retiring,
      retireWorkspace: async () => undefined,
    },
  });
  await sessions.open(first, { workspaceId: "a", attachmentId: Symbol("a") }, DOCUMENT);
  await sessions.open(second, { workspaceId: "b", attachmentId: Symbol("b") }, DOCUMENT);
  const prepareForRendererReload = vi.fn((value: Sender, document: string) =>
    sessions.retireForReload(value, document),
  );
  const quit = vi.fn(),
    forceQuit = vi.fn(),
    ask = vi.fn();
  const quitGuard = createQuitGuard({ ask, quit, forceQuit });
  const requestIds: number[] = [];
  const confirmProceed = vi.fn(async () => false);
  const exitRounds = createExitRounds<Sender>({
    participants: () => [first, second],
    participantId: (value) => value.id,
    send: (_value, message) => {
      if (message.kind === "request") requestIds.push(message.roundId);
    },
    confirmProceed,
  });
  // The settings file owner computes, saves, and applies the step; its tests
  // cover that. This handler only admits the request and hands it over.
  const stepWindowZoom = vi.fn(async (step: ZoomStep) => ({
    settings: {
      ...DEFAULT_USER_SETTINGS,
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, zoomLevel: step === "in" ? 1 : 0 },
    },
    source: "stored" as const,
  }));
  const shell = { openExternal: vi.fn(async (_url: string) => undefined) };
  const overlay = vi.fn();
  const background = vi.fn((_color: string) => undefined);
  const windows = new Map<
    Sender,
    { setBackgroundColor: typeof background; setTitleBarOverlay?: typeof overlay }
  >([[first, { setBackgroundColor: background, setTitleBarOverlay: overlay }]]);
  const BrowserWindow = { fromWebContents: vi.fn((value: Sender) => windows.get(value) ?? null) };
  const rememberChromeTheme = vi.fn();
  const titleBarOverlayOptions = vi.fn((_theme: "light" | "dark") => ({
    height: 32,
    color: "paper",
    symbolColor: "ink",
  }));
  const launchSnapshot = { appReadyMs: 1, firstWindowMs: 2, firstPaintMs: 3 };
  const launchMarks = { firstPaint: vi.fn(), snapshot: vi.fn(() => launchSnapshot) };
  let clock = 10;
  const desktopMarks = createMarkRecorder(() => clock++);
  const logLaunchMarksOnce = vi.fn();
  const isTrustedFrame = (url: string) =>
    decideNavigation(url, { httpOrigins: ["http://localhost:5173"], fileUrlPrefix: null })
      .action === "allow";
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const events = new Map<string, (event: Event) => void>();
  const order: string[] = [];
  const capability = createWindowIpc<Sender, Event, Event>({
    registerHandler: (channel, handler) => {
      if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
      handlers.set(channel, handler);
      order.push(channel);
    },
    registerEvent: (channel, handler) => {
      events.set(channel, handler);
      order.push(channel);
    },
    assertTrustedSender: (event) => {
      if (!isTrustedFrame(event.senderFrame?.url ?? "")) throw new Error("untrusted");
    },
    prepareForRendererReload,
    shell,
    BrowserWindow,
    rememberChromeTheme,
    titleBarOverlayOptions,
    stepWindowZoom,
    exitRounds,
    quitGuard,
    isTrustedFrame,
    launchMarks,
    desktopMarks,
    logLaunchMarksOnce,
    app: { isPackaged },
    versionRounds: { answer: vi.fn() },
  });
  return {
    ...capability,
    first,
    second,
    handlers,
    events,
    order,
    sessions,
    retiring,
    prepareForRendererReload,
    setRetirement: (next: Promise<void>) => {
      retirement = next;
    },
    quit,
    forceQuit,
    ask,
    quitGuard,
    exitRounds,
    requestIds,
    confirmProceed,
    stepWindowZoom,
    shell,
    overlay,
    background,
    windows,
    BrowserWindow,
    rememberChromeTheme,
    titleBarOverlayOptions,
    launchMarks,
    desktopMarks,
    logLaunchMarksOnce,
    registerAll() {
      capability.registerReload();
      capability.registerExternalUrl();
      capability.registerWindowControls();
      capability.registerQuitAndMarks();
    },
    invoke: async (
      channel: string,
      payload?: unknown,
      value = first,
      senderFrame: Event["senderFrame"] = frame,
    ) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler({ sender: value, senderFrame }, payload);
    },
    paint: (senderFrame: Event["senderFrame"]) =>
      events.get(CHANNELS.firstPaint)!({ sender: first, senderFrame }),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("registered window IPC", () => {
  it("rejects every invoke from an untrusted frame before side effects", async () => {
    vi.stubEnv("DOHC_DESKTOP_TEST", "1");
    const h = await harness();
    h.registerAll();
    for (const channel of h.handlers.keys()) {
      await expect(
        h.invoke(channel, undefined, h.first, { url: "http://localhost:5173.evil.test" }),
      ).rejects.toThrow("untrusted");
    }
    expect(h.prepareForRendererReload).not.toHaveBeenCalled();
    expect(h.shell.openExternal).not.toHaveBeenCalled();
    expect(h.rememberChromeTheme).not.toHaveBeenCalled();
    expect(h.stepWindowZoom).not.toHaveBeenCalled();
    expect(h.first.undo).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.launchMarks.snapshot).not.toHaveBeenCalled();
  });

  it("validates payloads before admitting reload, theme, zoom or URL work", async () => {
    const h = await harness();
    h.registerAll();
    for (const [channel, payload] of [
      [CHANNELS.reloadRenderer, { rendererDocumentId: "invalid" }],
      [CHANNELS.setTitlebarTheme, { theme: "other" }],
      [CHANNELS.stepWindowZoom, { step: "twice" }],
      [CHANNELS.openExternalUrl, { url: 1 }],
      [CHANNELS.nativeEditHistory, "sideways"],
    ] as const)
      await expect(h.invoke(channel, payload)).rejects.toThrow();
    expect(h.first.undo).not.toHaveBeenCalled();
    expect(h.first.redo).not.toHaveBeenCalled();
    expect(h.prepareForRendererReload).not.toHaveBeenCalled();
    expect(h.rememberChromeTheme).not.toHaveBeenCalled();
    expect(h.stepWindowZoom).not.toHaveBeenCalled();
    expect(h.shell.openExternal).not.toHaveBeenCalled();
  });

  it("runs Chromium's undo or redo in the page that asked", async () => {
    const h = await harness();
    h.registerAll();
    await h.invoke(CHANNELS.nativeEditHistory, "undo");
    await h.invoke(CHANNELS.nativeEditHistory, "redo", h.second);
    expect(h.first.undo).toHaveBeenCalledOnce();
    expect(h.first.redo).not.toHaveBeenCalled();
    expect(h.second.redo).toHaveBeenCalledOnce();
    expect(h.second.undo).not.toHaveBeenCalled();
  });

  it("reloads only the captured sender after its real session retirement drains", async () => {
    const h = await harness();
    h.registerReload();
    const held = deferred();
    h.setRetirement(held.promise);
    const reload = h.invoke(CHANNELS.reloadRenderer, { rendererDocumentId: DOCUMENT });
    try {
      expect(h.sessions.current(h.first)).toBeUndefined();
      expect(h.sessions.current(h.second)?.workspaceId).toBe("b");
      expect(h.retiring).toHaveBeenCalledTimes(1);
      expect(h.first.reload).not.toHaveBeenCalled();
    } finally {
      held.resolve();
      await Promise.allSettled([reload]);
    }
    await reload;
    expect(h.prepareForRendererReload).toHaveBeenCalledWith(h.first, DOCUMENT);
    expect(h.first.reload).toHaveBeenCalledOnce();
    expect(h.second.reload).not.toHaveBeenCalled();
  });

  it.each(["file:///private/file", "javascript:alert(1)", "custom:action"])(
    "refuses an external protocol: %s",
    async (url) => {
      const h = await harness();
      h.registerExternalUrl();
      await expect(h.invoke(CHANNELS.openExternalUrl, { url })).rejects.toThrow(
        "Refusing to open non-http(s) URL externally",
      );
      expect(h.shell.openExternal).not.toHaveBeenCalled();
    },
  );

  it("persists theme before tinting only the sender's window", async () => {
    const h = await harness();
    h.registerWindowControls();
    await h.invoke(CHANNELS.setTitlebarTheme, { theme: "dark" });
    expect(h.rememberChromeTheme).toHaveBeenCalledWith("dark");
    expect(h.rememberChromeTheme.mock.invocationCallOrder[0]).toBeLessThan(
      h.overlay.mock.invocationCallOrder[0]!,
    );
    expect(h.BrowserWindow.fromWebContents).toHaveBeenCalledWith(h.first);
    expect(h.titleBarOverlayOptions).toHaveBeenCalledWith("dark");
    expect(h.overlay).toHaveBeenCalledWith({ height: 32, color: "paper", symbolColor: "ink" });
    await h.invoke(CHANNELS.setTitlebarTheme, { theme: "light" }, h.second);
    expect(h.rememberChromeTheme).toHaveBeenLastCalledWith("light");
    expect(h.overlay).toHaveBeenCalledTimes(1);
  });

  it("holds an approved quit until the registered resume answer", async () => {
    const h = await harness();
    h.registerQuitAndMarks();
    const event = { preventDefault: vi.fn() };
    h.quitGuard.beforeQuit(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(h.ask).toHaveBeenCalledOnce();
    await h.invoke(CHANNELS.holdQuit);
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.forceQuit).not.toHaveBeenCalled();
    await h.invoke(CHANNELS.resumeQuit);
    expect(h.quit).toHaveBeenCalledOnce();
    expect(h.quitGuard.beforeQuit(event)).toBe("proceed");
    h.quitGuard.hold();
  });

  it.each([
    ["0", false],
    ["1", true],
    ["0", true],
    ["1", false],
  ] as const)("gates mark snapshots for test=%s packaged=%s", async (flag, packaged) => {
    vi.stubEnv("DOHC_DESKTOP_TEST", flag);
    const h = await harness(packaged);
    h.registerQuitAndMarks();
    expect(h.handlers.has(CHANNELS.getLaunchMarks)).toBe(flag === "1" && !packaged);
    expect(h.handlers.has(CHANNELS.getDesktopMarks)).toBe(flag === "1" && !packaged);
    expect(h.events.has(CHANNELS.firstPaint)).toBe(true);
  });
});
