// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceActivatedMessage,
  WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import type { NoticeTarget } from "../notices/noticeTarget";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { DesktopRoot } from "./DesktopRoot";
import { registerPendingEditorDraft } from "./pendingEditorDrafts";
import { deferred } from "../testing/deferred";

vi.mock("./canvas/CanvasFirstRun", async () => {
  const { NewWorkspaceCard } = await import("./NewWorkspaceCard");
  return {
    CanvasFirstRun: (props: { onWorkspaceCreated: (workspace: Workspace) => void }) => (
      <NewWorkspaceCard canvasHome onWorkspaceReady={props.onWorkspaceCreated} />
    ),
  };
});

vi.mock("./canvas/CanvasShell", () => ({
  CanvasShell: (props: {
    workspace: Workspace;
    activation?: { id: number; target: NoticeTarget };
    onActivationHandled?: (id: number) => void;
  }) => (
    <div data-testid="canvas-shell">
      <span data-testid="active-workspace">{props.workspace.workspaceId}</span>
      <span data-testid="activation-json">{JSON.stringify(props.activation ?? null)}</span>
      {props.activation ? (
        <button
          type="button"
          data-testid="handle-activation"
          onClick={() => props.onActivationHandled?.(props.activation!.id)}
        >
          Handle activation
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock("./SharedWorkspaceView", () => ({
  SharedWorkspaceView: () => <div data-testid="shared-workspace-view" />,
}));

function windowBridge() {
  return {
    listNotices: vi.fn(async () => ({ account: null, notices: [] })),
    onNoticesChanged: vi.fn(() => () => undefined),
    onWorkspacePathOpenFailed: vi.fn(() => () => undefined),
    takeWorkspacePathOpenFailures: vi.fn(async () => []),
    onSignInNotEnded: vi.fn(() => () => undefined),
    readOldWindowState: vi.fn(async () => null),
    onOldWindowStateChanged: vi.fn(() => () => undefined),
    onMenuCommand: vi.fn(() => () => undefined),
    getUpdateState: () => new Promise(() => {}),
    onUpdateState: () => () => {},
  };
}

function workspace(workspaceId: string): Workspace {
  return {
    workspaceId,
    rootPath: `/tmp/${workspaceId}`,
    kind: "personal",
    mode: "local-first",
  };
}

function setup() {
  let registry = { workspaces: [workspace("a"), workspace("b")] };
  let activate:
    | ((next: Workspace, file?: string, message?: WorkspaceActivatedMessage) => void)
    | undefined;
  vi.stubGlobal("dohcDesktop", {
    windowRole: "workspace",
    ...windowBridge(),
    getWorkspaceRegistry: async () => registry,
    cloudStatus: vi.fn(async () => ({ connected: false })),
    onCloudSessionChanged: vi.fn(() => () => undefined),
    getUserSettings: vi.fn(async () => ({ settings: DEFAULT_USER_SETTINGS, source: "default" })),
    onAgentColorChanged: vi.fn(() => () => undefined),
    onUserSettingsChanged: vi.fn(() => () => undefined),
    onWorkspaceActivity: () => () => undefined,
    onWorkspaceActivated: vi.fn((listener: typeof activate) => {
      activate = listener;
      return () => undefined;
    }),
    getDefaultWorkspaceRoot: async () => "/home/sam/dohc",
    suggestWorkspaceFolderName: async () => "Personal",
    takeConnectServerRequest: async () => null,
    onConnectServerRequest: () => () => undefined,
    onShareHandoffStatus: () => () => undefined,
    getShareHandoffStatus: async () => ({ status: "idle" }),
  });
  return {
    activate: (next: Workspace, file?: string, message?: WorkspaceActivatedMessage) =>
      activate?.(next, file, message),
    replace: (next: Workspace[]) => {
      registry = { workspaces: next };
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("DesktopRoot routing and links", () => {
  it("keeps a draft that needs an explicit save when another home activates", async () => {
    const h = setup();
    render(<DesktopRoot />);
    const active = () => screen.getByTestId("active-workspace").textContent;
    await screen.findByTestId("active-workspace");
    const explain = vi.fn();
    let pending = true;
    const remove = registerPendingEditorDraft(
      () => pending,
      async () => {},
      () => {},
      () => ({ workspaceId: "a", path: "Plan.xlsx" }),
      undefined,
      explain,
    );
    try {
      act(() => h.activate(workspace("a"), "Notes/plan.md"));
      expect(explain).not.toHaveBeenCalled();
      act(() => h.activate(workspace("b")));
      expect(active()).toBe("a");
      expect(explain).toHaveBeenCalledOnce();
      pending = false;
      act(() => h.activate(workspace("b"), "Notes/plan.md"));
      expect(active()).toBe("b");
    } finally {
      pending = false;
      remove();
    }
  });

  it.each([
    ["darwin", "/", "/Personal", "/Personal"],
    ["win32", "D:\\", "D:\\Personal", "D:/Personal"],
    ["win32", "D:/", "D:\\Personal", "D:/Personal"],
  ])("joins the suggested name to a %s root %s only once", async (platform, root, label, path) => {
    setup().replace([]);
    const createLocalWorkspace = vi.fn(async ({ rootPath }: { rootPath: string }) =>
      workspace(rootPath),
    );
    Object.assign(window.dohcDesktop!, {
      platform,
      getDefaultWorkspaceRoot: async () => root,
      createLocalWorkspace,
    });
    render(<DesktopRoot />);
    await screen.findByRole("button", { name: /Change/ });
    await screen.findByTitle(label);
    fireEvent.click(screen.getByRole("button", { name: "Create folder and canvas" }));
    expect(createLocalWorkspace).toHaveBeenCalledWith({ rootPath: path, kind: "personal" });
    expect((await screen.findByTestId("active-workspace")).textContent).toBe(path);
  });

  it("creates the suggested folder directly and ignores a discarded location change", async () => {
    setup().replace([]);
    const suggestion = deferred<string>();
    Object.assign(window.dohcDesktop!, {
      suggestWorkspaceFolderName: async ({ rootPath }: { rootPath: string }) =>
        rootPath === "/other" ? suggestion.promise : "Personal 2",
      pickWorkspaceRoot: async () => "/other",
      createLocalWorkspace: async ({ rootPath }: { rootPath: string }) => workspace(rootPath),
    });
    render(<DesktopRoot />);
    const saved = "/home/sam/dohc/Personal 2";
    await screen.findByTitle(saved);
    expect(screen.queryByLabelText("Folder name")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    const name = screen.getByLabelText("Folder name");
    expect(document.activeElement).toBe(name);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Change/ })));
    fireEvent.change(name, { target: { value: "Scratch" } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () => suggestion.resolve("Other"));
    expect(screen.getByTitle(saved)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create folder and canvas" }));
    expect((await screen.findByTestId("active-workspace")).textContent).toBe(saved);
    expect(JSON.parse(screen.getByTestId("activation-json").textContent!)).toMatchObject({
      target: "first-canvas",
    });
  });

  it("hands the window main's file or work link message as one Notice target", async () => {
    const h = setup();
    h.replace([{ ...workspace("a"), sync: "on" }]);
    render(<DesktopRoot />);
    const activation = async () =>
      JSON.parse((await screen.findByTestId("activation-json")).textContent ?? "null");
    act(() => h.activate(workspace("a"), "Notes/plan.md"));
    expect(await activation()).toEqual({ id: 1, target: { to: "file", path: "Notes/plan.md" } });
    act(() =>
      h.activate(workspace("a"), undefined, {
        channelId: null,
        threadId: "thread-1",
        messageId: "msg-1",
      }),
    );
    expect(await activation()).toEqual({
      id: 2,
      target: { to: "chat", channel: null, thread: "thread-1", message: "msg-1" },
    });
    fireEvent.click(screen.getByTestId("handle-activation"));
    expect(await activation()).toBeNull();
  });

  it("shows a server link over an unfinished home download", async () => {
    setup().replace([{ ...workspace("a"), joinBootstrapPending: true }]);
    Object.assign(window.dohcDesktop!, {
      takeConnectServerRequest: async () => "https://home.example.test",
    });
    render(<DesktopRoot />);
    await screen.findByText(/The download stopped before this home was ready/);
    expect(await screen.findByRole("dialog", { name: "Sync and sharing" })).toBeTruthy();
  });

  it("routes received shares to SharedWorkspaceView and never CanvasShell", async () => {
    const h = setup();
    h.replace([
      {
        ...workspace("shared-1"),
        shareView: {
          shareId: "share-1",
          granterEmail: "owner@example.com",
          subjectName: "Notes",
          access: "view",
        },
      },
    ]);
    render(<DesktopRoot />);
    await screen.findByTestId("shared-workspace-view");
    expect(screen.queryByTestId("canvas-shell")).toBeNull();
  });

  it("closes a link dialog opened on first run once a home opens", async () => {
    const h = setup();
    h.replace([]);
    Object.assign(window.dohcDesktop!, {
      takeConnectServerRequest: async () => "https://drive.example.com",
    });
    render(<DesktopRoot />);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    act(() => h.activate(workspace("a")));
    await screen.findByTestId("canvas-shell");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
