// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShareHandoffStatus, WorkspaceActivityEvent } from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { ipcWireError } from "../ipc/errorWords";
import { RegistryReadError } from "../workspaces/registryReadFailure";
import { DesktopRoot } from "./DesktopRoot";
import type { Workspace } from "./DesktopWorkspaceShell";
import type { ReactionStore } from "./workbench/reactionStore";
import { deferred, type Deferred } from "../testing/deferred";
import type { NoticeTarget } from "../notices/noticeTarget";
const shellRenders = vi.hoisted(() => ({ count: 0 }));
const shellCommits = vi.hoisted(() => ({
  onCommit: null as ((workspace: Workspace) => void) | null,
}));

vi.mock("./dev/StatesPage", () => ({
  StatesPage: () => <div data-testid="states-page" />,
}));

const shellReactions = vi.hoisted(() => ({ current: null as ReactionStore | null }));

vi.mock("./canvas/CanvasShell", async () => {
  const { NewWorkspaceCard } = await import("./NewWorkspaceCard");
  return {
    CanvasShell: ({ workspace }: { workspace?: Workspace }) =>
      workspace ? (
        <input aria-label="App draft" />
      ) : (
        <NewWorkspaceCard
          canvasHome
          islandOffered={false}
          islandFirst={false}
          onWorkspaceReady={() => undefined}
        />
      ),
  };
});

vi.mock("./WorkspaceManager", () => ({
  WorkspaceManager: (props: {
    workspaces: Workspace[];
    handoffStatus: ShareHandoffStatus;
    onOpenWorkspace: (workspace: Workspace) => void;
    onDismissShareHandoff: () => void;
    onShareHandoffOpened: () => void;
    connectServerUrl?: string | null;
    onConnectServerShown?: () => void;
  }) => (
    <div data-testid="first-run">
      {props.connectServerUrl ? (
        <button type="button" data-testid="connect-server" onClick={props.onConnectServerShown}>
          {props.connectServerUrl}
        </button>
      ) : null}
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
      <button type="button" onClick={props.onDismissShareHandoff}>
        Dismiss handoff
      </button>
      <button type="button" onClick={props.onShareHandoffOpened}>
        Complete handoff
      </button>
    </div>
  ),
}));

vi.mock("./DesktopWorkspaceShell", async () => {
  const { useLayoutEffect } = await import("react");
  const { useReactions } = await import("./workbench/reactionStore");
  return {
    DesktopWorkspaceShell: (props: {
      workspace: Workspace;
      workspaces: Workspace[];
      handoffStatus: ShareHandoffStatus;
      onDismissShareHandoff: () => void;
      onShareHandoffOpened: () => void;
      onSwitchWorkspace: (workspace: Workspace, open?: NoticeTarget) => void;
      openOnReady?: NoticeTarget;
      oldWindow?: { openElsewhere: boolean } | null;
      userSettings: { settings: typeof DEFAULT_USER_SETTINGS } | null;
    }) => {
      shellRenders.count += 1;
      shellReactions.current = useReactions();
      useLayoutEffect(() => {
        shellCommits.onCommit?.(props.workspace);
      }, [props.workspace]);
      return (
        <div data-testid="workspace-shell">
          <span data-testid="active-workspace">{props.workspace.workspaceId}</span>
          <span data-testid="share-summary">
            {JSON.stringify(props.workspace.shareView ?? null)}
          </span>
          <span data-testid="workspace-count">{props.workspaces.length}</span>
          <span data-testid="open-on-ready">{JSON.stringify(props.openOnReady ?? null)}</span>
          <span data-testid="old-window">{JSON.stringify(props.oldWindow ?? null)}</span>
          <span data-testid="shell-zoom">{props.userSettings?.settings.appearance.zoomLevel}</span>
          {props.workspaces.map((next) => (
            <span key={next.workspaceId}>
              <button type="button" onClick={() => props.onSwitchWorkspace(next)}>
                {`Switch to ${next.workspaceId}`}
              </button>
              <button
                type="button"
                onClick={() => props.onSwitchWorkspace(next, { to: "file", path: "trip/day-1.md" })}
              >
                {`Open a notice in ${next.workspaceId}`}
              </button>
              <button
                type="button"
                onClick={() =>
                  props.onSwitchWorkspace(next, {
                    to: "automation-controls",
                    automation: "collection:tasks#stamp",
                  })
                }
              >
                {`Open an automation in ${next.workspaceId}`}
              </button>
            </span>
          ))}
          {props.handoffStatus.status !== "idle" ? (
            <span data-testid="handoff-active">{props.handoffStatus.status}</span>
          ) : null}
          <button type="button" onClick={props.onDismissShareHandoff}>
            Dismiss handoff
          </button>
          <button type="button" onClick={props.onShareHandoffOpened}>
            Complete handoff
          </button>
        </div>
      );
    },
  };
});

function windowBridge() {
  return {
    listNotices: vi.fn(async () => ({ account: null, notices: [] })),
    onNoticesChanged: vi.fn(() => () => undefined),
    onWorkspacePathOpenFailed: vi.fn(() => () => undefined),
    takeWorkspacePathOpenFailures: vi.fn(async () => []),
    readOldWindowState: vi.fn(async () => null),
    onOldWindowStateChanged: vi.fn(() => () => undefined),
    onMenuCommand: vi.fn(() => () => undefined),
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

describe("workspace summary changes", () => {
  function setup(canvasPreview = false, initialShare: ShareHandoffStatus = { status: "idle" }) {
    let connect: (() => void) | undefined;
    let handoff: ((status: ShareHandoffStatus) => void) | undefined;
    let url: string | null = null;
    let registry = { workspaces: [workspace("a"), workspace("b")] };
    let emit: ((event: WorkspaceActivityEvent) => void) | undefined;
    const getWorkspaceRegistry = vi.fn(async () => registry);
    vi.stubGlobal("dohcDesktop", {
      ...windowBridge(),
      getWorkspaceRegistry,
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings: vi.fn(async () => ({ settings: DEFAULT_USER_SETTINGS, source: "default" })),
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn(() => () => undefined),
      onWorkspaceActivity: vi.fn((listener: typeof emit) => {
        emit = listener;
        return () => undefined;
      }),
      onWorkspaceActivated: vi.fn(() => () => undefined),
      canvasPreview,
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
      connect: (server: string) => {
        url = server;
        connect?.();
      },
      handoff: () => handoff?.({ status: "waiting-for-sign-in", statusId: "incoming" }),
      emit: (event: WorkspaceActivityEvent) => emit?.(event),
      replace: (next: Workspace[]) => {
        registry = { workspaces: next };
      },
    };
  }

  it.each(["Folder name", "App draft"])(
    "keeps %s while opening and dismissing links",
    async (label) => {
      const h = setup(true);
      if (label === "Folder name") h.replace([]);
      render(<DesktopRoot />);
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
    const h = setup(true, { status: "waiting-for-sign-in", statusId: "incoming" });
    h.replace([]);
    render(<DesktopRoot />);
    const share = await screen.findByRole("dialog", { name: "Open a share" });
    const address = await within(share).findByLabelText("Server address");
    const folder = await screen.findByLabelText("Folder name");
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
    expect(screen.getByDisplayValue("Personal")).toBe(folder);
  });

  it("keeps a synced workspace on the regular desktop even in the preview", async () => {
    const h = setup(true);
    h.replace([{ ...workspace("a"), sync: "on" }]);
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
  });

  // The engine closed the copy: the shell would read it, so it is not
  // mounted until the summary says the access is current again.
  // A rebuild that stopped says why beside its text, which copies, and Try
  // again asks main to start it again.
  it("says why an update of access stopped and starts it again", async () => {
    const h = setup();
    const retryShareViewRebuild = vi.fn(async () => undefined);
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      retryShareViewRebuild,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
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
    // Nothing is updating now, so the label doesn't say it is.
    expect(within(panel).getByText("Access update stopped")).toBeTruthy();
    expect(within(panel).queryByText("Updating access")).toBeNull();
    // A stopped update opens nothing on its own, so the line doesn't promise it.
    expect(screen.getByTestId("workspace-updating-access-line").textContent).toBe(
      "Your access to this workspace changed.",
    );
    // This state shows the failure with Try again, so it files a Notices row
    // with Try again and no toast.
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
});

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

describe("DesktopRoot", () => {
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

    expect((await screen.findByTestId("handoff-active")).textContent).toBe("redeeming");
  });

  it("renders the states page at its address only with the dev-tools grant", async () => {
    const stub = (devTools: boolean) => ({
      windowRole: "workspace",
      devTools,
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
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
    });
    window.location.hash = "#/dev/states";
    try {
      vi.stubGlobal("dohcDesktop", stub(false));
      const withoutGrant = render(<DesktopRoot />);
      expect(await screen.findByTestId("first-run")).toBeTruthy();
      expect(screen.queryByTestId("states-page")).toBeNull();
      withoutGrant.unmount();

      vi.stubGlobal("dohcDesktop", stub(true));
      // Await cold transforms before the DOM wait for the granted page starts.
      await import("./dev/StatesPage");
      render(<DesktopRoot />);
      expect(await screen.findByTestId("states-page")).toBeTruthy();
      expect(screen.queryByTestId("first-run")).toBeNull();
    } finally {
      window.location.hash = "";
    }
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
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
      ...windowBridge(),
    });
    return { emit: (event: WorkspaceActivityEvent) => emit?.(event) };
  }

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
    expect(await screen.findByTestId("workspace-shell")).toBeTruthy();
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
      await screen.findByTestId("workspace-shell");
      return shellReactions.current!;
    };
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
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
