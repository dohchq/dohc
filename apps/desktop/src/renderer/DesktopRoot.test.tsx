// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ShareHandoffStatus,
  WorkspaceActivatedMessage,
  WorkspaceActivityEvent,
  WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { ipcWireError } from "../ipc/errorWords";
import { RegistryReadError } from "../workspaces/registryReadFailure";
import { DesktopRoot } from "./DesktopRoot";
import type { ReactionStore } from "./workbench/reactionStore";
import { deferred, type Deferred } from "../testing/deferred";

const shellReactions = vi.hoisted(() => ({ current: null as ReactionStore | null }));

vi.mock("./canvas/CanvasShell", async () => {
  const { NewWorkspaceCard } = await import("./NewWorkspaceCard");
  const { useReactions } = await import("./workbench/reactionStore");
  function ActiveCanvasMock(props: {
    workspace: Workspace;
    workspaces?: Workspace[];
    activation?: { id: number; file?: string; message?: WorkspaceActivatedMessage };
    onActivationHandled?: (id: number) => void;
  }) {
    shellReactions.current = useReactions();
    return (
      <div data-testid="canvas-shell">
        <span data-testid="active-workspace">{props.workspace.workspaceId}</span>
        <span data-testid="workspace-count">{props.workspaces?.length ?? 0}</span>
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
        <input aria-label="App draft" />
      </div>
    );
  }
  return {
    CanvasShell: (props: {
      workspace?: Workspace;
      workspaces?: Workspace[];
      activation?: { id: number; file?: string; message?: WorkspaceActivatedMessage };
      onActivationHandled?: (id: number) => void;
      onWorkspaceReady?: (workspace: Workspace) => void;
    }) => {
      if (!props.workspace) {
        return (
          <div data-testid="first-run">
            <NewWorkspaceCard
              canvasHome
              onWorkspaceReady={(next) => props.onWorkspaceReady?.(next)}
            />
            <button
              type="button"
              onClick={() =>
                props.onWorkspaceReady?.({
                  workspaceId: "a",
                  rootPath: "/tmp/a",
                  kind: "personal",
                  mode: "local-first",
                })
              }
            >
              Open a
            </button>
          </div>
        );
      }
      return (
        <ActiveCanvasMock
          workspace={props.workspace}
          workspaces={props.workspaces}
          activation={props.activation}
          onActivationHandled={props.onActivationHandled}
        />
      );
    },
  };
});

vi.mock("./SharedWorkspaceView", () => ({
  SharedWorkspaceView: (props: {
    workspace: Workspace;
    workspaces: Workspace[];
    activation?: { id: number; file?: string };
  }) => (
    <div data-testid="shared-workspace-view">
      <span data-testid="active-workspace">{props.workspace.workspaceId}</span>
      <span data-testid="workspace-count">{props.workspaces.length}</span>
      <span data-testid="activation-json">{JSON.stringify(props.activation ?? null)}</span>
    </div>
  ),
}));

vi.mock("./WorkspaceManager", () => ({
  WorkspaceManager: (props: {
    workspaces: Workspace[];
    handoffStatus: ShareHandoffStatus;
    onOpenWorkspace: (workspace: Workspace) => void;
    onDismissShareHandoff: () => void;
    onShareHandoffOpened: () => void;
  }) => (
    <div data-testid="workspace-manager">
      {props.workspaces.map((workspace) => (
        <button
          key={workspace.workspaceId}
          type="button"
          onClick={() => props.onOpenWorkspace(workspace)}
        >
          {`Open ${workspace.workspaceId}`}
        </button>
      ))}
      {props.handoffStatus.status !== "idle" ? (
        <span data-testid="handoff-active">{props.handoffStatus.status}</span>
      ) : null}
    </div>
  ),
}));

function windowBridge() {
  return {
    listNotices: vi.fn(async () => ({ account: null, notices: [] })),
    onNoticesChanged: vi.fn(() => () => undefined),
    onWorkspacePathOpenFailed: vi.fn(() => () => undefined),
    takeWorkspacePathOpenFailures: vi.fn(async () => []),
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

function setup(initialShare: ShareHandoffStatus = { status: "idle" }) {
  let connect: (() => void) | undefined;
  let handoff: ((status: ShareHandoffStatus) => void) | undefined;
  let url: string | null = null;
  let registry = { workspaces: [workspace("a"), workspace("b")] };
  let emit: ((event: WorkspaceActivityEvent) => void) | undefined;
  let activate:
    | ((next: Workspace, file?: string, message?: WorkspaceActivatedMessage) => void)
    | undefined;
  const getWorkspaceRegistry = vi.fn(async () => registry);
  const openWorkspaceManager = vi.fn(async () => undefined);
  vi.stubGlobal("dohcDesktop", {
    windowRole: "workspace",
    ...windowBridge(),
    getWorkspaceRegistry,
    openWorkspaceManager,
    cloudStatus: vi.fn(async () => ({ connected: false })),
    onCloudSessionChanged: vi.fn(() => () => undefined),
    getUserSettings: vi.fn(async () => ({ settings: DEFAULT_USER_SETTINGS, source: "default" })),
    onAgentColorChanged: vi.fn(() => () => undefined),
    onUserSettingsChanged: vi.fn(() => () => undefined),
    onWorkspaceActivity: vi.fn((listener: typeof emit) => {
      emit = listener;
      return () => undefined;
    }),
    onWorkspaceActivated: vi.fn((listener: typeof activate) => {
      activate = listener;
      return () => undefined;
    }),
    getDefaultWorkspaceRoot: async () => "/home/sam/dohc",
    suggestWorkspaceFolderName: async () => "Personal",
    takeConnectServerRequest: async () => url,
    onConnectServerRequest: (take: () => void) => {
      connect = take;
      return () => undefined;
    },
    onShareHandoffStatus: (take: typeof handoff) => {
      handoff = take;
      return () => undefined;
    },
    dismissShareHandoff: vi.fn(async () => undefined),
    getShareHandoffStatus: vi.fn(async () => initialShare),
  });
  return {
    getWorkspaceRegistry,
    openWorkspaceManager,
    connect: (server: string) => {
      url = server;
      connect?.();
    },
    handoff: () => handoff?.({ status: "waiting-for-sign-in", statusId: "incoming" }),
    emit: (event: WorkspaceActivityEvent) => emit?.(event),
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
  it("recovers a missing default and saves only a valid folder name before creation", async () => {
    setup().replace([]);
    Object.assign(window.dohcDesktop!, {
      getDefaultWorkspaceRoot: vi
        .fn(async () => "/home/sam/dohc")
        .mockRejectedValueOnce(new Error("Unavailable")),
    });
    render(<DesktopRoot />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByTitle("/home/sam/dohc/Personal");
    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    const name = screen.getByLabelText("Folder name");
    const save = screen.getByRole("button", { name: "Save changes" });
    fireEvent.change(name, { target: { value: "not/a/folder" } });
    fireEvent.click(save);
    expect(screen.getByRole("alert").textContent).toContain("without slashes");
    fireEvent.change(name, { target: { value: "  Garden  " } });
    fireEvent.click(save);
    expect(screen.getByTitle("/home/sam/dohc/Garden")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Change/ }));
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
    fireEvent.click(screen.getByRole("button", { name: "Create folder" }));
    expect((await screen.findByTestId("active-workspace")).textContent).toBe(saved);
  });

  it.each(["Folder name", "App draft"])(
    "keeps %s while opening and dismissing links",
    async (label) => {
      const h = setup();
      if (label === "Folder name") h.replace([]);
      render(<DesktopRoot />);
      if (label === "Folder name")
        fireEvent.click(await screen.findByRole("button", { name: /Change/ }));
      const draft = await screen.findByLabelText(label);
      fireEvent.change(draft, { target: { value: "Jill" } });
      await act(async () => h.connect("https://example.invalid"));
      const login = await screen.findByRole("dialog", { name: "Sync and sharing" });
      expect(await within(login).findByDisplayValue("https://example.invalid")).toBeTruthy();
      expect(draft.isConnected).toBe(true);
      fireEvent.click(within(login).getByRole("button", { name: "Close" }));
      expect(login.isConnected).toBe(false);
      act(() => h.handoff());
      const share = await screen.findByTestId("share-handoff-surface");
      expect(draft.isConnected).toBe(true);
      fireEvent.click(within(share).getByRole("button", { name: "Back" }));
      expect(share.isConnected).toBe(false);
      expect(screen.getByDisplayValue("Jill")).toBe(draft);
    },
  );

  it("keeps focus on a share opened at first run and preserves the active address when links overlap", async () => {
    const h = setup({ status: "waiting-for-sign-in", statusId: "incoming" });
    h.replace([]);
    render(<DesktopRoot />);
    const share = await screen.findByRole("dialog", { name: "Open a share" });
    const address = await within(share).findByLabelText("Server address");
    const folder = await screen.findByTitle("/home/sam/dohc/Personal");
    expect(share.contains(document.activeElement)).toBe(true);
    fireEvent.change(address, { target: { value: "https://typed.invalid" } });
    await act(async () => h.connect("https://pending.invalid"));
    expect(screen.getByDisplayValue("https://typed.invalid")).toBe(address);
    fireEvent.click(within(share).getByRole("button", { name: "Back" }));
    const login = await screen.findByRole("dialog", { name: "Sync and sharing" });
    const pending = await within(login).findByDisplayValue("https://pending.invalid");
    fireEvent.change(pending, { target: { value: "https://editing.invalid" } });
    await act(async () => h.connect("https://second.invalid"));
    expect(screen.getByDisplayValue("https://editing.invalid")).toBe(pending);
    act(() => h.handoff());
    expect(screen.getByDisplayValue("https://editing.invalid")).toBe(pending);
    fireEvent.click(within(login).getByRole("button", { name: "Close" }));
    const next = await screen.findByRole("dialog", { name: "Open a share" });
    expect(next.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(next).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTitle("/home/sam/dohc/Personal")).toBe(folder);
  });

  it("routes owned synced homes to CanvasShell", async () => {
    const h = setup();
    h.replace([{ ...workspace("a"), sync: "on" }]);
    render(<DesktopRoot />);
    await screen.findByTestId("canvas-shell");
    expect(screen.queryByTestId("shared-workspace-view")).toBeNull();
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

  it("refuses unsupported non-local-first workspace modes explicitly", async () => {
    const h = setup();
    h.replace([{ ...workspace("legacy-cloud"), mode: "cloud-only" }]);
    render(<DesktopRoot />);
    const refused = await screen.findByTestId("workspace-unsupported-mode");
    expect(refused.textContent).toContain("cloud-only");
    expect(screen.queryByTestId("canvas-shell")).toBeNull();
    fireEvent.click(within(refused).getByRole("button", { name: "Open another workspace" }));
    expect(h.openWorkspaceManager).toHaveBeenCalledTimes(1);
  });

  it("says when Open another workspace fails from an unsupported workspace", async () => {
    const h = setup();
    h.replace([{ ...workspace("legacy-cloud"), mode: "cloud-only" }]);
    h.openWorkspaceManager.mockRejectedValueOnce(new Error("Manager window failed."));
    render(<DesktopRoot />);
    const refused = await screen.findByTestId("workspace-unsupported-mode");
    fireEvent.click(within(refused).getByRole("button", { name: "Open another workspace" }));
    expect(
      (await screen.findAllByText(/dohc could not open the workspace manager/)).length,
    ).toBeGreaterThan(0);
  });

  it("routes oldWindow state to OldWindowScreen without mounting CanvasShell", async () => {
    setup();
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      readOldWindowState: vi.fn(async () => ({ workspaceId: "a", openElsewhere: true })),
    });
    render(<DesktopRoot />);
    const cover = await screen.findByTestId("workspace-old-window");
    expect(cover.textContent).toContain("This workspace is open in another window.");
    expect(screen.queryByTestId("canvas-shell")).toBeNull();
  });

  it("forwards file and message activations monotonically to CanvasShell", async () => {
    const h = setup();
    render(<DesktopRoot />);
    await screen.findByTestId("canvas-shell");
    await act(async () => h.activate(workspace("a"), "notes/plan.md"));
    expect(JSON.parse(screen.getByTestId("activation-json").textContent!)).toEqual({
      id: 1,
      file: "notes/plan.md",
    });
    await act(async () =>
      h.activate(workspace("b"), undefined, {
        channelId: "ch-1",
        threadId: "th-1",
        messageId: "msg-1",
      }),
    );
    expect(screen.getByTestId("active-workspace").textContent).toBe("b");
    expect(JSON.parse(screen.getByTestId("activation-json").textContent!)).toEqual({
      id: 2,
      message: { channelId: "ch-1", threadId: "th-1", messageId: "msg-1" },
    });
  });

  it("says why an update of access stopped and starts it again", async () => {
    const h = setup();
    const retryShareViewRebuild = vi.fn(async () => undefined);
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      retryShareViewRebuild,
    });
    render(<DesktopRoot />);
    await screen.findByTestId("canvas-shell");
    const detail = "dohc could not update access: the disk is full.";
    const toastsWith = (text: string) =>
      screen
        .queryAllByTestId(/^workspace-shell-(?:toast|error)$/u)
        .filter((toast) => toast.textContent?.includes(text));
    const shareView = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
      updatingAccess: true as const,
      updatingAccessStopped: { reason: "failed" as const, detail },
    };
    h.replace([{ ...workspace("a"), shareView }, workspace("b")]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    const panel = screen.getByTestId("workspace-updating-access");
    expect(within(panel).getByText(detail)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Details" })).toBeTruthy();
    expect(within(panel).getByText("Access update stopped")).toBeTruthy();
    expect(within(panel).queryByText("Updating access")).toBeNull();
    expect(screen.getByTestId("workspace-updating-access-line").textContent).toBe(
      "Your access to this workspace changed.",
    );
    const toggle = await screen.findByTestId("notice-center-toggle");
    expect(toastsWith(detail)).toHaveLength(0);
    fireEvent.click(toggle);
    const center = screen.getByTestId("notice-center");
    expect(center.textContent).toContain(detail);
    expect(within(center).getByRole("button", { name: "Try again" })).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(retryShareViewRebuild).toHaveBeenCalledExactlyOnceWith({ workspaceId: "a" }),
    );
  });

  it("subscribes before the snapshot and does not let an older deferred snapshot beat a newer event", async () => {
    const snapshot = deferred<ShareHandoffStatus>();
    const calls: string[] = [];
    let handoffEvent: ((status: ShareHandoffStatus) => void) | null = null;
    vi.stubGlobal("dohcDesktop", {
      windowRole: "workspace",
      ...windowBridge(),
      getWorkspaceRegistry: vi.fn(async () => ({ workspaces: [] })),
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings: vi.fn(async () => ({
        settings: DEFAULT_USER_SETTINGS,
        source: "default" as const,
      })),
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn(() => () => undefined),
      onWorkspaceActivity: vi.fn(() => () => undefined),
      onWorkspaceActivated: vi.fn(() => () => undefined),
      getDefaultWorkspaceRoot: async () => "/home/sam/dohc",
      suggestWorkspaceFolderName: async () => "Personal",
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn((callback: (status: ShareHandoffStatus) => void) => {
        calls.push("subscribe");
        handoffEvent = callback;
        return () => undefined;
      }),
      getShareHandoffStatus: vi.fn(() => {
        calls.push("snapshot");
        return snapshot.promise;
      }),
      dismissShareHandoff: vi.fn(async () => undefined),
    });

    render(<DesktopRoot />);
    expect(calls).toEqual(["subscribe", "snapshot"]);

    act(() => handoffEvent?.({ status: "redeeming", statusId: "status-new" }));
    await act(async () => {
      snapshot.resolve({ status: "failed-refused", statusId: "status-old" });
    });

    const surface = await screen.findByTestId("share-handoff-surface");
    expect(surface.textContent).toContain("Opening share");
  });

  it("does not let a delayed registry load clobber an activated workspace", async () => {
    const registry = deferred<{ workspaces: Workspace[] }>();
    let activate: ((workspace: Workspace) => void) | null = null;
    vi.stubGlobal("dohcDesktop", {
      windowRole: "workspace",
      ...windowBridge(),
      getWorkspaceRegistry: vi.fn(() => registry.promise),
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings: vi.fn(async () => ({
        settings: DEFAULT_USER_SETTINGS,
        source: "default" as const,
      })),
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn(() => () => undefined),
      onWorkspaceActivity: vi.fn(() => () => undefined),
      onWorkspaceActivated: vi.fn((callback: (workspace: Workspace) => void) => {
        activate = callback;
        return () => undefined;
      }),
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
    });

    render(<DesktopRoot />);
    await act(async () => {
      activate?.(workspace("activated"));
      registry.resolve({ workspaces: [workspace("registry-default")] });
    });

    expect((await screen.findByTestId("active-workspace")).textContent).toBe("activated");
    expect(screen.getByTestId("workspace-count").textContent).toBe("2");
  });
});

describe("registry read failure", () => {
  function registryBridge(getWorkspaceRegistry: () => Promise<{ workspaces: Workspace[] }>) {
    let emit: ((event: WorkspaceActivityEvent) => void) | undefined;
    vi.stubGlobal("dohcDesktop", {
      windowRole: "workspace",
      platform: "win32",
      getWorkspaceRegistry,
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings: vi.fn(async () => ({
        settings: DEFAULT_USER_SETTINGS,
        source: "default" as const,
      })),
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn(() => () => undefined),
      onWorkspaceActivity: vi.fn((listener: typeof emit) => {
        emit = listener;
        return () => undefined;
      }),
      onWorkspaceActivated: vi.fn(() => () => undefined),
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
      ...windowBridge(),
    });
    return { emit: (event: WorkspaceActivityEvent) => emit?.(event) };
  }

  it("tells the person to update dohc when a newer dohc wrote the registry", async () => {
    const file = "C:dohcdohc-workspaces.json";
    const refusal = new RegistryReadError(
      `Workspace registry version 2 is newer than supported (${file}); refusing to overwrite it.`,
      file,
      true,
    );
    registryBridge(async () => {
      throw new Error(
        `Error invoking remote method 'desktop:get-workspace-registry': ${String(ipcWireError(refusal))}`,
      );
    });
    render(<DesktopRoot />);

    expect(
      await screen.findByText(
        "Your files are untouched. A newer version of dohc wrote this workspace list. Update dohc to open it.",
      ),
    ).toBeTruthy();
    expect(screen.getByText(refusal.message)).toBeTruthy();
    expect(document.body.textContent).not.toContain("Fix or move");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("reads the workspace list again from its error screen", async () => {
    const unreadable = new Error("dohc could not read dohc-workspaces.json.");
    const getWorkspaceRegistry = vi
      .fn<() => Promise<{ workspaces: Workspace[] }>>()
      .mockRejectedValueOnce(unreadable)
      .mockRejectedValueOnce(unreadable)
      .mockResolvedValue({ workspaces: [workspace("a")] });
    registryBridge(getWorkspaceRegistry);
    render(<DesktopRoot />);

    const title = await screen.findByText("dohc could not read its workspace list");
    const errorScreen = within(title.parentElement!);
    expect(errorScreen.getByText(/then try again\.$/)).toBeTruthy();
    fireEvent.click(errorScreen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      "dohc still could not read its workspace list.",
    );
    expect(screen.getByText("dohc could not read its workspace list")).toBeTruthy();

    fireEvent.click(errorScreen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("canvas-shell")).toBeTruthy();
    expect(screen.getByTestId("active-workspace").textContent).toBe("a");
    expect(getWorkspaceRegistry).toHaveBeenCalledTimes(3);
  });
});

describe("reaction writes across first run", () => {
  it("keeps a workspace's write order through first run, and retires its store once settled", async () => {
    let registry = { workspaces: [workspace("a")] };
    let emitActivity: ((event: { workspaceId?: string }) => void) | null = null;
    const writes: Deferred<unknown>[] = [];
    const setChatReaction = vi.fn(() => {
      const write = deferred<unknown>();
      writes.push(write);
      return write.promise;
    });
    vi.stubGlobal("dohcDesktop", {
      windowRole: "workspace",
      ...windowBridge(),
      getWorkspaceRegistry: vi.fn(async () => registry),
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings: vi.fn(async () => ({
        settings: DEFAULT_USER_SETTINGS,
        source: "default" as const,
      })),
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn(() => () => undefined),
      onWorkspaceActivity: vi.fn((listener: (event: { workspaceId?: string }) => void) => {
        emitActivity = listener;
        return () => undefined;
      }),
      onWorkspaceActivated: vi.fn(() => () => undefined),
      getDefaultWorkspaceRoot: async () => "/home/sam/dohc",
      suggestWorkspaceFolderName: async () => "Personal",
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
      setChatReaction,
      listChatReactions: vi.fn(async () => ({ reactions: [], viewerAuthorId: "you@x" })),
    });
    const toggle = (store: ReactionStore, nextState: "added" | "removed") =>
      act(() =>
        store.toggle({
          threadId: "thread-1",
          messageId: "m1",
          emoji: "👍",
          nextState,
          viewerAuthorId: "you@x",
          onError: vi.fn(),
        }),
      );
    const toFirstRun = async () => {
      registry = { workspaces: [] };
      await act(async () => emitActivity?.({}));
      await screen.findByTestId("first-run");
    };
    const reopen = async () => {
      registry = { workspaces: [workspace("a")] };
      await act(async () => emitActivity?.({}));
      fireEvent.click(await screen.findByRole("button", { name: "Open a" }));
      await screen.findByTestId("canvas-shell");
      return shellReactions.current!;
    };
    render(<DesktopRoot />);
    await screen.findByTestId("canvas-shell");
    const first = shellReactions.current!;
    toggle(first, "added");

    await toFirstRun();
    const returned = await reopen();
    expect(returned).toBe(first);
    toggle(returned, "removed");
    expect(setChatReaction).toHaveBeenCalledTimes(1);
    await act(async () => {
      writes[0]!.resolve({});
      await writes[0]!.promise;
    });
    await waitFor(() => expect(setChatReaction).toHaveBeenCalledTimes(2));
    await act(async () => {
      writes[1]!.resolve({});
      await writes[1]!.promise;
    });
    await act(() => new Promise<void>((resolve) => first.whenIdle(resolve)));

    await toFirstRun();
    expect(await reopen()).not.toBe(first);
  });

  it("clears handled activations so switching A -> B -> A does not replay stale deep links", async () => {
    const h = setup();
    render(<DesktopRoot />);
    await screen.findByTestId("canvas-shell");

    act(() => h.activate(workspace("a"), "notes/deep.md"));
    expect(screen.getByTestId("activation-json").textContent).toContain("notes/deep.md");
    fireEvent.click(screen.getByTestId("handle-activation"));
    expect(screen.getByTestId("activation-json").textContent).toBe("null");

    // Switching to B and back to A without a deep link must not replay notes/deep.md.
    act(() => h.activate(workspace("b")));
    expect(screen.getByTestId("active-workspace").textContent).toBe("b");
    act(() => h.activate(workspace("a")));
    expect(screen.getByTestId("active-workspace").textContent).toBe("a");
    expect(screen.getByTestId("activation-json").textContent).toBe("null");
  });
});
