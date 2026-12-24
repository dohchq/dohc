import { afterEach, describe, expect, it, vi } from "vitest";
import { createWindowIpc } from "./windowIpc";
import { CHANNELS } from "./channels";
import { decideNavigation } from "../security/electronSecurity";
import { createExitRounds, createQuitGuard } from "../quitGuard";
import { RendererWorkspaceSessionOwner } from "../window/rendererWorkspaceSessionOwner";
import { createMarkRecorder } from "../performance/desktopMarks";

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
    exitRounds,
    quitGuard,
    isTrustedFrame,
    launchMarks,
    desktopMarks,
    logLaunchMarksOnce,
    app: { isPackaged },
    versionRounds: { answer: vi.fn(), join: vi.fn() },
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
    expect(h.first.undo).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.launchMarks.snapshot).not.toHaveBeenCalled();
  });

  it("validates payloads before admitting reload, theme or URL work", async () => {
    const h = await harness();
    h.registerAll();
    for (const [channel, payload] of [
      [CHANNELS.reloadRenderer, { rendererDocumentId: "invalid" }],
      [CHANNELS.setTitlebarTheme, { theme: "other" }],
      [CHANNELS.openExternalUrl, { url: 1 }],
      [CHANNELS.nativeEditHistory, "sideways"],
    ] as const)
      await expect(h.invoke(channel, payload)).rejects.toThrow();
    expect(h.first.undo).not.toHaveBeenCalled();
    expect(h.first.redo).not.toHaveBeenCalled();
    expect(h.prepareForRendererReload).not.toHaveBeenCalled();
    expect(h.rememberChromeTheme).not.toHaveBeenCalled();
    expect(h.shell.openExternal).not.toHaveBeenCalled();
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
