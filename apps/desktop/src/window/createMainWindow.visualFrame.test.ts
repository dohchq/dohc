import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => "/tmp/dohc-test-user-data" },
  BrowserWindow: vi.fn(),
  nativeTheme: { shouldUseDarkColors: false },
  screen: {},
}));

import { createVisualPreviewHost } from "../security/visualPreviewHost";
import {
  allowLoopbackFrameOrigin,
  frameNavigationAllowed,
  visualFrameTogglesSource,
} from "./createMainWindow";

const host = createVisualPreviewHost();
afterEach(() => host.stop());
const mainFrame = { url: "file:///renderer/index.html" };
const owner = { id: 3, mainFrame } as never;
const childFrame = (url: string) => ({ url, parent: mainFrame });

describe("main window frame navigation", () => {
  it("admits a visual frame's own entry URL once, and nothing it navigates to after", async () => {
    const { url } = await host.open({ senderId: 3, workspaceId: "ws", kind: "file", html: "<p>" });
    const release = allowLoopbackFrameOrigin("http://127.0.0.1:4173/");
    try {
      const fresh = { isMainFrame: false, frame: childFrame("about:blank") };
      expect(frameNavigationAllowed(owner, { ...fresh, url }, host)).toBe(true);
      // An app preview's loopback origin stays open to frames that are not visuals.
      expect(frameNavigationAllowed(owner, { ...fresh, url: "http://127.0.0.1:4173/" }, host)).toBe(
        true,
      );
      const loaded = { isMainFrame: false, frame: childFrame(url) };
      for (const target of [
        "https://example.com/",
        "http://127.0.0.1:4173/",
        "http://127.0.0.1:9/",
        url,
      ])
        expect(frameNavigationAllowed(owner, { ...loaded, url: target }, host)).toBe(false);
    } finally {
      release();
    }
  });

  it("refuses a visual URL in another window, a nested frame, or the main frame", async () => {
    const { url } = await host.open({ senderId: 3, workspaceId: "ws", kind: "file", html: "<p>" });
    const other = { id: 4, mainFrame } as never;
    const nested = { url: "about:blank", parent: { url } };
    expect(
      frameNavigationAllowed(other, { url, isMainFrame: false, frame: childFrame("") }, host),
    ).toBe(false);
    expect(frameNavigationAllowed(owner, { url, isMainFrame: false, frame: nested }, host)).toBe(
      false,
    );
    expect(
      frameNavigationAllowed(owner, { url, isMainFrame: true, frame: mainFrame as never }, host),
    ).toBe(false);
    expect(frameNavigationAllowed(owner, { url, isMainFrame: false, frame: null }, host)).toBe(
      false,
    );
  });

  it("keeps denying ordinary outside navigations", () => {
    expect(
      frameNavigationAllowed(
        owner,
        { url: "https://example.com/", isMainFrame: false, frame: childFrame("about:blank") },
        host,
      ),
    ).toBe(false);
  });
});

describe("a key pressed in a visual frame", () => {
  const slash = {
    type: "keyDown",
    key: "/",
    code: "Slash",
    control: true,
    shift: false,
    alt: false,
    meta: false,
    isAutoRepeat: false,
    isComposing: false,
  };
  it("toggles the source on the platform's Ctrl+/ or Cmd+/ only", async () => {
    const { url } = await host.open({ senderId: 3, workspaceId: "ws", kind: "file", html: "<p>" });
    const toggles = (input: Partial<typeof slash>, platform = "win32", at = url) =>
      visualFrameTogglesSource({ ...slash, ...input }, at, platform, host);
    expect(toggles({})).toBe(true);
    expect(toggles({ control: false, meta: true }, "darwin")).toBe(true);
    expect(toggles({}, "darwin")).toBe(false);
    expect(toggles({ control: false, meta: true })).toBe(false);
    expect(toggles({ shift: true })).toBe(false);
    expect(toggles({ alt: true })).toBe(false);
    expect(toggles({ isAutoRepeat: true })).toBe(false);
    expect(toggles({ isComposing: true })).toBe(false);
    expect(toggles({ type: "keyUp" })).toBe(false);
    expect(toggles({ key: "?", code: "KeyQ" })).toBe(false);
    expect(toggles({}, "win32", "file:///renderer/index.html")).toBe(false);
    expect(visualFrameTogglesSource(slash, undefined, "win32", host)).toBe(false);
  });
});
