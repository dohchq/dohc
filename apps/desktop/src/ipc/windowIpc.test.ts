import { afterEach, describe, expect, it, vi } from "vitest";
import { createWindowIpc } from "./windowIpc";
import { CHANNELS } from "./channels";
import { allowsNavigation } from "../security/electronSecurity";
const frame = { url: "http://localhost:5173/app" };
function sender() {
  return { id: 1, isDestroyed: () => false, reload: vi.fn(), undo: vi.fn(), redo: vi.fn() };
}
type Sender = ReturnType<typeof sender>;
type Event = { sender: Sender; senderFrame?: { url: string } | null };
function harness(isPackaged = false) {
  const first = sender();
  const prepareForRendererReload = vi.fn();
  const shell = { openExternal: vi.fn() };
  const rememberChromeTheme = vi.fn();
  const quitGuard = { hold: vi.fn(), resume: vi.fn() };
  const launchMarks = { firstPaint: vi.fn(), snapshot: vi.fn() };
  const isTrustedFrame = (url: string) =>
    allowsNavigation(url, { httpOrigins: ["http://localhost:5173"], fileUrlPrefix: null });
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const events = new Map<string, (event: Event) => void>();
  const capability = createWindowIpc<Sender, Event, Event>({
    registerHandler: (channel, handler) => {
      if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
      handlers.set(channel, handler);
    },
    registerEvent: (channel, handler) => {
      events.set(channel, handler);
    },
    assertTrustedSender: (event) => {
      if (!isTrustedFrame(event.senderFrame?.url ?? "")) throw new Error("untrusted");
    },
    prepareForRendererReload,
    shell,
    BrowserWindow: { fromWebContents: () => null },
    rememberChromeTheme,
    titleBarOverlayOptions: vi.fn(),
    exitRounds: { answer: vi.fn() },
    quitGuard,
    isTrustedFrame,
    launchMarks,
    desktopMarks: { markOnce: vi.fn(), snapshot: vi.fn() },
    logLaunchMarksOnce: vi.fn(),
    app: { isPackaged },
    versionRounds: { answer: vi.fn(), join: vi.fn() },
  });
  return {
    ...capability,
    first,
    handlers,
    events,
    prepareForRendererReload,
    quitGuard,
    shell,
    rememberChromeTheme,
    launchMarks,
    registerAll() {
      capability.registerReload();
      capability.registerExternalUrl();
      capability.registerWindowControls();
      capability.registerQuitAndMarks();
    },
    invoke: async (
      channel: string,
      payload?: unknown,
      senderFrame: Event["senderFrame"] = frame,
    ) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler({ sender: first, senderFrame }, payload);
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("registered window IPC", () => {
  it("rejects every invoke from an untrusted frame before side effects", async () => {
    vi.stubEnv("DOHC_DESKTOP_TEST", "1");
    const h = harness();
    h.registerAll();
    for (const channel of h.handlers.keys()) {
      await expect(
        h.invoke(channel, undefined, { url: "http://localhost:5173.evil.test" }),
      ).rejects.toThrow("untrusted");
    }
    expect(h.prepareForRendererReload).not.toHaveBeenCalled();
    expect(h.shell.openExternal).not.toHaveBeenCalled();
    expect(h.rememberChromeTheme).not.toHaveBeenCalled();
    expect(h.first.undo).not.toHaveBeenCalled();
    expect(h.quitGuard.hold).not.toHaveBeenCalled();
    expect(h.quitGuard.resume).not.toHaveBeenCalled();
    expect(h.launchMarks.snapshot).not.toHaveBeenCalled();
  });

  it("validates payloads before admitting reload, theme or URL work", async () => {
    const h = harness();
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
      const h = harness();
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
  ] as const)("gates mark snapshots for test=%s packaged=%s", (flag, packaged) => {
    vi.stubEnv("DOHC_DESKTOP_TEST", flag);
    const h = harness(packaged);
    h.registerQuitAndMarks();
    expect(h.handlers.has(CHANNELS.getLaunchMarks)).toBe(flag === "1" && !packaged);
    expect(h.handlers.has(CHANNELS.getDesktopMarks)).toBe(flag === "1" && !packaged);
    expect(h.events.has(CHANNELS.firstPaint)).toBe(true);
  });
});
