// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";

// React keeps the setTimeout it finds as it loads. Here its delayed timers
// never run and `open` stops its clock, so a screen React holds back for a
// moment never shows at all, however fast or slow the computer is.
await vi.hoisted(async () => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms?: number) =>
    ms ? 0 : real(run, ms)) as unknown as typeof setTimeout;
  await import("react-dom/client");
  globalThis.setTimeout = real;
});

const home: Workspace = {
  workspaceId: "a",
  rootPath: "/tmp/a",
  kind: "personal",
  mode: "local-first",
};
const share: Workspace = {
  ...home,
  shareView: {
    shareId: "share-1",
    granterEmail: "owner@example.com",
    subjectName: "Notes",
    access: "view",
  },
};
const screens = [
  { name: "the canvas home", file: "./canvas/CanvasShell", exported: "CanvasShell", open: home },
  {
    name: "a shared workspace",
    file: "./SharedWorkspaceView",
    exported: "SharedWorkspaceView",
    open: share,
  },
  {
    name: "the workspace manager",
    file: "./WorkspaceManager",
    exported: "WorkspaceManager",
    open: home,
    windowRole: "manager",
  },
];

let code: { asked: boolean; load: () => void; fail: () => void };

async function open({ file, exported, open: workspace, windowRole }: (typeof screens)[number]) {
  vi.doMock(file, async () => {
    code.asked = true;
    const loaded = await new Promise<boolean>((resolve) => {
      code.load = () => resolve(true);
      code.fail = () => resolve(false);
    });
    const Screen = () => <div data-testid="screen" />;
    return {
      // Thrown here, because vitest replaces the message of an error thrown above.
      get [exported]() {
        if (!loaded) throw new Error("The code did not load.");
        return Screen;
      },
    };
  });
  vi.stubGlobal("dohcDesktop", {
    windowRole: windowRole ?? "workspace",
    getWorkspaceRegistry: async () => ({ workspaces: [workspace] }),
    getUserSettings: async () => ({ settings: DEFAULT_USER_SETTINGS, source: "default" }),
    cloudStatus: async () => ({ connected: false }),
    listNotices: async () => ({ account: null, notices: [] }),
    takeWorkspacePathOpenFailures: async () => [],
    readOldWindowState: async () => null,
    takeConnectServerRequest: async () => null,
    getShareHandoffStatus: async () => ({ status: "idle" }),
    onNoticesChanged: () => () => undefined,
    onWorkspacePathOpenFailed: () => () => undefined,
    onOldWindowStateChanged: () => () => undefined,
    onCloudSessionChanged: () => () => undefined,
    onAgentColorChanged: () => () => undefined,
    onUserSettingsChanged: () => () => undefined,
    onWorkspaceActivity: () => () => undefined,
    onWorkspaceActivated: () => () => undefined,
    onConnectServerRequest: () => () => undefined,
    onShareHandoffStatus: () => () => undefined,
  });
  const { DesktopRoot } = await import("./DesktopRoot");
  const { AppErrorBoundary } = await import("./ErrorBoundary");
  vi.spyOn(performance, "now").mockReturnValue(performance.now());
  render(
    <AppErrorBoundary>
      <DesktopRoot />
    </AppErrorBoundary>,
  );
  await vi.waitFor(() => expect(code.asked).toBe(true));
  expect(screen.queryByTestId("screen")).toBeNull();
}

beforeEach(() => {
  code = { asked: false, load: () => undefined, fail: () => undefined };
  vi.resetModules();
});

afterEach(() => {
  cleanup();
  for (const { file } of screens) vi.doUnmock(file);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(screens)("opening $name", (opened) => {
  it("shows it once its code has loaded, without React holding it back", async () => {
    await open(opened);
    code.load();
    expect(await screen.findByTestId("screen")).toBeTruthy();
  });

  it("opens the recovery screen when its code cannot load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await open(opened);
    code.fail();
    const recovery = await screen.findByTestId("app-crash-screen");
    expect(recovery.textContent).toContain("The code did not load.");
    expect(screen.queryByTestId("screen")).toBeNull();
  });
});
