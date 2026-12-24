// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ShareHandoffStatus,
  WorkspaceActivatedMessage,
  WorkspaceActivityEvent,
  WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import type { NoticeTarget } from "../notices/noticeTarget";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { ipcWireError } from "../ipc/errorWords";
import { RegistryReadError } from "../workspaces/registryReadFailure";
import { DesktopRoot } from "./DesktopRoot";
import type { ReactionStore } from "./workbench/reactionStore";
import { deferred, type Deferred } from "../testing/deferred";

const shellReactions = vi.hoisted(() => ({ current: null as ReactionStore | null }));

vi.mock("./canvas/CanvasFirstRun", async () => {
  const { NewWorkspaceCard } = await import("./NewWorkspaceCard");
  return {
    CanvasFirstRun: (props: {
      onWorkspaceReady: (workspace: Workspace) => void;
      onWorkspaceCreated: (workspace: Workspace) => void;
    }) => (
      <div data-testid="first-run">
        <NewWorkspaceCard canvasHome onWorkspaceReady={props.onWorkspaceCreated} />
        <button
          type="button"
          onClick={() =>
            props.onWorkspaceReady({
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
    ),
  };
});

vi.mock("./canvas/CanvasShell", async () => {
  const { useReactions } = await import("./workbench/reactionStore");
  function ActiveCanvasMock(props: {
    workspace: Workspace;
    workspaces?: Workspace[];
    activation?: { id: number; target: NoticeTarget };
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
    CanvasShell: ActiveCanvasMock,
  };
});

vi.mock("./SharedWorkspaceView", () => ({
  SharedWorkspaceView: (props: {
    workspace: Workspace;
    workspaces: Workspace[];
    activation?: { id: number; target: NoticeTarget };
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

  it("opens an existing folder without requesting a first canvas", async () => {
    setup().replace([]);
    render(<DesktopRoot />);
    fireEvent.click(await screen.findByRole("button", { name: "Open a" }));
    expect((await screen.findByTestId("activation-json")).textContent).toBe("null");
  });

  it("routes owned synced homes to CanvasShell", async () => {
    const h = setup();
    h.replace([{ ...workspace("a"), sync: "on" }]);
    render(<DesktopRoot />);
    await screen.findByTestId("canvas-shell");
    expect(screen.queryByTestId("shared-workspace-view")).toBeNull();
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
});
