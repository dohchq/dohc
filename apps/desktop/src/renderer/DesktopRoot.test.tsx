// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MenuCommand,
  ShareHandoffStatus,
  UpdateCheckResult,
  UpdateStateEvent,
  WorkspaceActivityEvent,
} from "../ipc/bridgeContract";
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
  function setup() {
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
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" })),
    });
    return {
      getWorkspaceRegistry,
      emit: (event: WorkspaceActivityEvent) => emit?.(event),
      replace: (next: Workspace[]) => {
        registry = { workspaces: next };
      },
    };
  }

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

  it("titles a stop that says only why, and keeps its code out of its Notices row", async () => {
    const h = setup();
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const title = "dohc could not update access";
    const detail =
      "The file or folder at projects/site is a link. Put what it links to in its place, then choose Try again.";
    const shareView = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
      updatingAccess: true as const,
      updatingAccessStopped: {
        reason: "failed" as const,
        title,
        detail,
        cause: "share-view-rebuild-linked-folder",
      },
    };
    h.replace([{ ...workspace("a"), shareView }]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    const panel = screen.getByTestId("workspace-updating-access");
    expect(within(panel).getByText(title)).toBeTruthy();
    expect(within(panel).getByText(detail)).toBeTruthy();
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const center = screen.getByTestId("notice-center");
    expect(center.textContent).toContain(title);
    expect(center.textContent).toContain(detail);
    expect(center.textContent).not.toContain("share-view-rebuild-linked-folder");
  });

  // The panel's Details is its Notices row's: what it copies, with the
  // engine's code, shows under the actions, and Copy details copies exactly that.
  it("shows a stop's code and copies it from the panel's Details", async () => {
    const h = setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      platform: "win32",
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const title = "dohc could not update access";
    const detail =
      "It could not read private/vm.vhdx. If another program has it open, close it, then choose Try again.";
    const code = "share-view-rebuild-disk-unreadable";
    const shareView = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
      updatingAccess: true as const,
      updatingAccessStopped: { reason: "failed" as const, title, detail, cause: code },
    };
    h.replace([{ ...workspace("a"), shareView }]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    const panel = screen.getByTestId("workspace-updating-access");
    expect(within(panel).queryByRole("button", { name: "Copy" })).toBeNull();
    expect(panel.textContent).not.toContain(code);
    const details = within(panel).getByRole("button", { name: "Details" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(details.textContent).toBe("Hide details");
    const block = document.getElementById(details.getAttribute("aria-controls")!)!;
    const report = block.querySelector("pre")!.textContent!;
    expect(report).toBe(
      [`Error: ${detail}`, `Title: ${title}`, `Code: ${code}`, "Platform: win32"].join("\n"),
    );
    fireEvent.click(within(block).getByRole("button", { name: "Copy details" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(report));
    fireEvent.click(details);
    expect(document.getElementById(details.getAttribute("aria-controls")!)).toBeNull();
    // The Notices row's Details carries the same code.
    fireEvent.click(await screen.findByTestId("notice-center-toggle"));
    const center = screen.getByTestId("notice-center");
    fireEvent.click(within(center).getByRole("button", { name: "Details" }));
    expect(center.textContent).toContain(`Code: ${code}`);
  });

  // A new try clears the stop, and an ended membership offers no Try again:
  // the stop's Notices row goes with it.
  it.each([
    ["a new try runs", { updatingAccess: true as const }],
    [
      "the membership ended",
      {
        ended: true,
        updatingAccess: true as const,
        updatingAccessStopped: {
          reason: "ended" as const,
          detail:
            "Your membership ended. This copy stays on this computer. Ask the owner to invite you again to keep working in it.",
        },
      },
    ],
  ])("takes back a stopped update's notice once %s", async (_case, next) => {
    const h = setup();
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const detail = "dohc could not update access: the disk is full.";
    const view = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
    };
    h.replace([
      {
        ...workspace("a"),
        shareView: {
          ...view,
          updatingAccess: true as const,
          updatingAccessStopped: { reason: "failed" as const, detail },
        },
      },
    ]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    await screen.findByTestId("connection-notices");
    h.replace([{ ...workspace("a"), shareView: { ...view, ...next } }]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    expect(screen.getByTestId("workspace-updating-access")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("connection-notices")).toBeNull());
  });

  // Try again's own refresh can fail before it starts the update again.
  it("reports what stopped Try again", async () => {
    const h = setup();
    const retryShareViewRebuild = vi.fn(async () => {
      throw new Error("dohc could not reach the server.");
    });
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      retryShareViewRebuild,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const shareView = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
      updatingAccess: true as const,
      updatingAccessStopped: {
        reason: "waiting" as const,
        detail: "dohc could not reach the server. It keeps trying.",
      },
    };
    h.replace([{ ...workspace("a"), shareView }, workspace("b")]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    const panel = screen.getByTestId("workspace-updating-access");
    // Waiting for the server is no failure yet: it shows here only.
    expect(screen.queryAllByTestId("workspace-shell-error")).toHaveLength(0);
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    const toast = await screen.findByTestId("workspace-shell-error");
    expect(toast.textContent).toContain("dohc could not reach the server");
  });

  it("says a membership ended during an update, with no Try again, and shows its folder", async () => {
    const h = setup();
    const revealWorkspaceFolder = vi.fn(async () => undefined);
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      platform: "win32",
      revealWorkspaceFolder,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const detail =
      "Your membership ended. This copy stays on this computer. Ask the owner to invite you again to keep working in it.";
    const shareView = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
      ended: true,
      updatingAccess: true as const,
      updatingAccessStopped: { reason: "ended" as const, detail },
    };
    h.replace([{ ...workspace("a"), shareView }, workspace("b")]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    const panel = screen.getByTestId("workspace-updating-access");
    expect(within(panel).getByText("Access ended")).toBeTruthy();
    expect(within(panel).queryByText("Updating access")).toBeNull();
    expect(within(panel).getByText(detail)).toBeTruthy();
    expect(screen.queryByTestId("workspace-updating-access-line")).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "Open another workspace" })).toBeTruthy();
    // The folder is named, copies from beside its path, and opens.
    expect(panel.textContent).toContain("/tmp/a");
    expect(within(panel).queryByRole("button", { name: "Copy" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Copy path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("/tmp/a"));
    fireEvent.click(within(panel).getByRole("button", { name: "Show in File Explorer" }));
    expect(revealWorkspaceFolder).toHaveBeenCalledExactlyOnceWith({ workspaceId: "a" });
  });

  it("shows Updating access instead of the shell while a joined copy is closed", async () => {
    const h = setup();
    const openWorkspaceManager = vi.fn(async () => undefined);
    vi.stubGlobal("dohcDesktop", {
      ...(globalThis as unknown as { dohcDesktop: object }).dohcDesktop,
      openWorkspaceManager,
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const shareView = {
      shareId: "share",
      granterEmail: null,
      subjectName: "Community",
      access: "edit" as const,
      membership: true as const,
      updatingAccess: true as const,
    };
    h.replace([{ ...workspace("a"), shareView }, workspace("b")]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    const panel = screen.getByTestId("workspace-updating-access");
    expect(screen.queryByTestId("workspace-shell")).toBeNull();
    expect(within(panel).getByText("Updating access")).toBeTruthy();
    expect(within(panel).getByRole("heading", { name: "Community" })).toBeTruthy();
    // It names no one: the owner or an admin may have changed the access.
    expect(screen.getByTestId("workspace-updating-access-line").textContent).toBe(
      "Your access to this workspace changed. dohc is updating this copy and opens it when it's done.",
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Open another workspace" }));
    expect(openWorkspaceManager).toHaveBeenCalledOnce();
    const { updatingAccess: _, ...current } = shareView;
    h.replace([{ ...workspace("a"), shareView: current }, workspace("b")]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    expect(await screen.findByTestId("workspace-shell")).toBeTruthy();
    expect(screen.queryByTestId("workspace-updating-access")).toBeNull();
  });

  it("keeps all registry changes when a summary refresh overtakes a full refresh", async () => {
    const h = setup();
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    const read = deferred<{ workspaces: Workspace[] }>();
    h.getWorkspaceRegistry.mockReturnValueOnce(read.promise);
    act(() => h.emit({}));
    const shareView = { granterEmail: null, ended: true };
    h.replace([{ ...workspace("a"), shareView }, workspace("b"), workspace("c")]);
    await act(async () => h.emit({ workspaceId: "a", summaryChanged: true }));
    await act(async () =>
      read.resolve({ workspaces: [workspace("a"), workspace("b"), workspace("c")] }),
    );
    expect(JSON.parse(screen.getByTestId("share-summary").textContent!)).toEqual(shareView);
    expect(screen.getByRole("button", { name: "Switch to c" })).toBeTruthy();
  });

  it.each([false, true])(
    "retains a pending summary across a switch (return: %s)",
    async (returnToA) => {
      const h = setup();
      render(<DesktopRoot />);
      await screen.findByTestId("workspace-shell");
      const read = deferred<{ workspaces: Workspace[] }>();
      h.getWorkspaceRegistry.mockReturnValueOnce(read.promise);
      act(() => h.emit({ workspaceId: "a", summaryChanged: true }));
      fireEvent.click(screen.getByRole("button", { name: "Switch to b" }));
      if (returnToA) fireEvent.click(screen.getByRole("button", { name: "Switch to a" }));
      const shareView = { granterEmail: null, ended: true };
      await act(async () =>
        read.resolve({ workspaces: [{ ...workspace("a"), shareView }, workspace("b")] }),
      );
      expect(screen.getByTestId("active-workspace").textContent).toBe(returnToA ? "a" : "b");
      if (!returnToA) {
        expect(screen.getByTestId("share-summary").textContent).toBe("null");
        fireEvent.click(screen.getByRole("button", { name: "Switch to a" }));
      }
      expect(JSON.parse(screen.getByTestId("share-summary").textContent!)).toEqual(shareView);
    },
  );

  it("refreshes the workspace registry when summaryChanged arrives for an inactive workspace", async () => {
    const h = setup();
    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    expect(screen.getByTestId("active-workspace").textContent).toBe("a");
    const callsBefore = h.getWorkspaceRegistry.mock.calls.length;

    const endedShare = { granterEmail: null, membership: true as const, ended: true };
    h.replace([workspace("a"), { ...workspace("b"), shareView: endedShare }]);
    await act(async () => h.emit({ workspaceId: "b", summaryChanged: true }));

    expect(h.getWorkspaceRegistry).toHaveBeenCalledTimes(callsBefore + 1);
    fireEvent.click(screen.getByRole("button", { name: "Switch to b" }));
    expect(JSON.parse(screen.getByTestId("share-summary").textContent!)).toEqual(endedShare);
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

  it("keeps an idle handoff out of the ordinary first-run product", async () => {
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
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
    });

    render(<DesktopRoot />);

    expect(await screen.findByTestId("first-run")).toBeTruthy();
    expect(screen.queryByTestId("handoff-active")).toBeNull();
  });

  it("takes a connect link's server when main says one is waiting, and holds it until it is shown", async () => {
    let waiting: string | null = null;
    let ping: (() => void) | null = null;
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
      takeConnectServerRequest: vi.fn(async () => {
        const serverUrl = waiting;
        waiting = null;
        return serverUrl;
      }),
      onConnectServerRequest: vi.fn((listener: () => void) => {
        ping = listener;
        return () => undefined;
      }),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
    });

    render(<DesktopRoot />);
    expect(await screen.findByTestId("first-run")).toBeTruthy();

    expect(screen.queryByTestId("connect-server")).toBeNull();

    waiting = "https://drive.example";
    act(() => ping?.());
    expect((await screen.findByTestId("connect-server")).textContent).toBe("https://drive.example");
    fireEvent.click(screen.getByTestId("connect-server"));
    expect(screen.queryByTestId("connect-server")).toBeNull();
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

  it("keeps handoff B visible while dismissal captured from A is still pending", async () => {
    const dismissal = deferred<void>();
    const dismissShareHandoff = vi.fn(() => dismissal.promise);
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
        handoffEvent = callback;
        return () => undefined;
      }),
      getShareHandoffStatus: vi.fn(async () => ({
        status: "failed-network" as const,
        statusId: "status-a",
      })),
      dismissShareHandoff,
    });

    render(<DesktopRoot />);
    await screen.findByTestId("handoff-active");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss handoff" }));

    expect(dismissShareHandoff).toHaveBeenCalledWith({ statusId: "status-a" });
    act(() => handoffEvent?.({ status: "redeeming", statusId: "status-b" }));
    expect(screen.getByTestId("handoff-active").textContent).toBe("redeeming");

    await act(async () => dismissal.resolve());
    expect(screen.getByTestId("handoff-active").textContent).toBe("redeeming");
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

describe("a settings file save", () => {
  it("restyles the window without rendering the shell when only the look changed", async () => {
    type Read = { settings: typeof DEFAULT_USER_SETTINGS; source: "stored" };
    let onDisk: Read = { settings: DEFAULT_USER_SETTINGS, source: "stored" };
    let settingsChanged: ((result: Read) => void) | null = null;
    const getUserSettings = vi.fn(async () => onDisk);
    vi.stubGlobal("dohcDesktop", {
      ...windowBridge(),
      getWorkspaceRegistry: vi.fn(async () => ({ workspaces: [workspace("a")] })),
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings,
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn((callback: typeof settingsChanged) => {
        settingsChanged = callback;
        return () => undefined;
      }),
      onWorkspaceActivity: vi.fn(() => () => undefined),
      onWorkspaceActivated: vi.fn(() => () => undefined),
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
    });
    const save = async (settings: typeof DEFAULT_USER_SETTINGS) => {
      onDisk = { settings, source: "stored" };
      const reads = getUserSettings.mock.calls.length;
      act(() => settingsChanged?.(onDisk));
      await waitFor(() => expect(getUserSettings.mock.calls.length).toBe(reads + 1));
      await act(async () => undefined);
    };

    render(<DesktopRoot />);
    await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(getUserSettings).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    const settled = shellRenders.count;

    await save({
      ...DEFAULT_USER_SETTINGS,
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, accentColor: "#224488" },
      editor: { ...DEFAULT_USER_SETTINGS.editor, fontFamily: "serif", fontSize: 18 },
    });
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--dohc-accent")).not.toBe("");
    expect(style.getPropertyValue("--dohc-editor-font-size")).toBe("18px");
    expect(shellRenders.count).toBe(settled);

    await save({ ...onDisk.settings, profile: { preferredName: "Ada" } });
    expect(shellRenders.count).toBeGreaterThan(settled);
  });

  it("gives the shell a zoom level that changed alone", async () => {
    type Read = { settings: typeof DEFAULT_USER_SETTINGS; source: "stored" };
    let onDisk: Read = { settings: DEFAULT_USER_SETTINGS, source: "stored" };
    let settingsChanged: ((result: Read) => void) | null = null;
    vi.stubGlobal("dohcDesktop", {
      ...windowBridge(),
      getWorkspaceRegistry: vi.fn(async () => ({ workspaces: [workspace("a")] })),
      cloudStatus: vi.fn(async () => ({ connected: false })),
      onCloudSessionChanged: vi.fn(() => () => undefined),
      getUserSettings: vi.fn(async () => onDisk),
      onAgentColorChanged: vi.fn(() => () => undefined),
      onUserSettingsChanged: vi.fn((callback: typeof settingsChanged) => {
        settingsChanged = callback;
        return () => undefined;
      }),
      onWorkspaceActivity: vi.fn(() => () => undefined),
      onWorkspaceActivated: vi.fn(() => () => undefined),
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async () => ({ status: "idle" as const })),
      dismissShareHandoff: vi.fn(async () => undefined),
    });
    render(<DesktopRoot />);
    await waitFor(() => expect(screen.getByTestId("shell-zoom").textContent).toBe("0"));

    const appearance = { ...DEFAULT_USER_SETTINGS.appearance, zoomLevel: 5 };
    onDisk = { settings: { ...DEFAULT_USER_SETTINGS, appearance }, source: "stored" };
    await act(async () => settingsChanged?.(onDisk));
    expect(screen.getByTestId("shell-zoom").textContent).toBe("5");
  });
});

describe("startup selection", () => {
  it("lets an activity refresh that beats the mount read open the first workspace", async () => {
    const startupRead = deferred<{ workspaces: Workspace[] }>();
    let emitActivity: ((event: { workspaceId?: string }) => void) | null = null;
    const getWorkspaceRegistry = vi
      .fn(async () => ({ workspaces: [workspace("a")] }))
      .mockReturnValueOnce(startupRead.promise);
    vi.stubGlobal("dohcDesktop", {
      windowRole: "workspace",
      ...windowBridge(),
      getWorkspaceRegistry,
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
    });
    render(<DesktopRoot />);
    expect(getWorkspaceRegistry).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitActivity?.({});
    });
    expect((await screen.findByTestId("active-workspace")).textContent).toBe("a");

    await act(async () => {
      startupRead.resolve({ workspaces: [workspace("b"), workspace("a")] });
    });
    expect(screen.getByTestId("active-workspace").textContent).toBe("a");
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

  it("offers no Try again once a retry finds a list from a newer dohc", async () => {
    const file = "C:dohcdohc-workspaces.json";
    const newer = new RegistryReadError(
      `Workspace registry version 2 is newer than supported (${file}).`,
      file,
      true,
    );
    const unreadable = new Error("dohc could not read dohc-workspaces.json.");
    const getWorkspaceRegistry = vi
      .fn<() => Promise<{ workspaces: Workspace[] }>>()
      .mockRejectedValueOnce(unreadable)
      .mockRejectedValueOnce(unreadable)
      .mockRejectedValue(
        new Error(
          `Error invoking remote method 'desktop:get-workspace-registry': ${String(ipcWireError(newer))}`,
        ),
      );
    registryBridge(getWorkspaceRegistry);
    render(<DesktopRoot />);

    const title = await screen.findByText("dohc could not read its workspace list");
    fireEvent.click(within(title.parentElement!).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("workspace-shell-error")).toBeTruthy();
    fireEvent.click(within(title.parentElement!).getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText(
        "Your files are untouched. A newer version of dohc wrote this workspace list. Update dohc to open it.",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("workspace-shell-error")).toBeNull());
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps the opened list when a retry fails after another read succeeded", async () => {
    const retry = deferred<{ workspaces: Workspace[] }>();
    const getWorkspaceRegistry = vi
      .fn<() => Promise<{ workspaces: Workspace[] }>>()
      .mockRejectedValueOnce(new Error("dohc could not read dohc-workspaces.json."))
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValue({ workspaces: [workspace("a")] });
    const root = registryBridge(getWorkspaceRegistry);
    render(<DesktopRoot />);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await act(async () => root.emit({}));
    expect(await screen.findByTestId("workspace-shell")).toBeTruthy();
    await act(async () => retry.reject(new Error("dohc could not read dohc-workspaces.json.")));
    expect(screen.getByTestId("workspace-shell")).toBeTruthy();
    expect(screen.queryByText("dohc could not read its workspace list")).toBeNull();
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
  });
});

describe("registry grows under an idle first-run window", () => {
  it("lists a workspace registered mid-join without leaving the first-run screen", async () => {
    let registry: { workspaces: Workspace[] } = { workspaces: [] };
    let emitActivity: ((event: { workspaceId?: string }) => void) | null = null;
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
    });
    render(<DesktopRoot />);
    expect(await screen.findByTestId("first-run")).toBeTruthy();

    registry = { workspaces: [workspace("joined")] };
    await act(async () => {
      emitActivity?.({});
    });
    expect(await screen.findByRole("button", { name: "Open joined" })).toBeTruthy();
    expect(screen.queryByTestId("workspace-shell")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open joined" }));
    expect((await screen.findByTestId("active-workspace")).textContent).toBe("joined");
  });
});

describe("registry emptied under an open workspace", () => {
  it("drops to first run instead of keeping a shell with nothing to open", async () => {
    const workspace = {
      workspaceId: "ws-1",
      rootPath: "/home/sam/dohc/personal",
      kind: "personal" as const,
      mode: "local-first" as const,
    };
    let registry: { workspaces: (typeof workspace)[] } = { workspaces: [workspace] };
    let emitActivity: ((event: { workspaceId?: string }) => void) | null = null;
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
    });
    render(<DesktopRoot />);
    expect(await screen.findByTestId("workspace-shell")).toBeTruthy();

    registry = { workspaces: [] };
    await act(async () => {
      emitActivity?.({});
    });
    expect(await screen.findByTestId("first-run")).toBeTruthy();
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

describe("opening a notice in another workspace", () => {
  it("hands the notice's file to that workspace once, and forgets it on the next switch", async () => {
    vi.stubGlobal("dohcDesktop", {
      windowRole: "workspace",
      ...windowBridge(),
      getWorkspaceRegistry: vi.fn(async () => ({ workspaces: [workspace("a"), workspace("b")] })),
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
    render(<DesktopRoot />);
    expect((await screen.findByTestId("active-workspace")).textContent).toBe("a");

    fireEvent.click(screen.getByRole("button", { name: "Open a notice in b" }));
    expect(screen.getByTestId("active-workspace").textContent).toBe("b");
    expect(screen.getByTestId("open-on-ready").textContent).toBe(
      JSON.stringify({ to: "file", path: "trip/day-1.md" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Switch to a" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch to b" }));
    expect(screen.getByTestId("active-workspace").textContent).toBe("b");
    expect(screen.getByTestId("open-on-ready").textContent).toBe("null");

    fireEvent.click(screen.getByRole("button", { name: "Switch to a" }));
    fireEvent.click(screen.getByRole("button", { name: "Open an automation in b" }));
    expect(screen.getByTestId("open-on-ready").textContent).toBe(
      JSON.stringify({ to: "automation-controls", automation: "collection:tasks#stamp" }),
    );
  });
});

describe("the window's title and menu commands", () => {
  function stub(options: {
    windowRole: "workspace" | "manager";
    platform: NodeJS.Platform;
    workspaces: Workspace[];
    registryFails?: boolean;
    update?: UpdateStateEvent;
  }) {
    let menu: ((command: MenuCommand) => void) | null = null;
    const closeThisWindow = vi.fn(async () => undefined);
    const downloadUpdate = vi.fn(async (_payload: object) => ({
      accepted: true,
      state: options.update,
    }));
    vi.stubGlobal("dohcDesktop", {
      windowRole: options.windowRole,
      platform: options.platform,
      ...windowBridge(),
      onMenuCommand: vi.fn((listener: (command: MenuCommand) => void) => {
        menu = listener;
        return () => {
          if (menu === listener) menu = null;
        };
      }),
      closeThisWindow,
      downloadUpdate,
      checkForUpdates: vi.fn(async (): Promise<UpdateCheckResult> => ({
        checked: true,
        state: {
          status: "error",
          message: "feed returned 500",
          canCheck: true,
          failure: { step: "check", id: 1 },
        },
      })),
      getWorkspaceRegistry: vi.fn(async () => {
        if (options.registryFails) throw new Error("dohc could not read dohc-workspaces.json.");
        return { workspaces: options.workspaces };
      }),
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
      getUpdateState: () =>
        options.update ? Promise.resolve(options.update) : new Promise(() => {}),
      onUpdateState: () => () => {},
    });
    return {
      closeThisWindow,
      downloadUpdate,
      send: (command: MenuCommand) => act(() => menu?.(command)),
      listening: () => menu !== null,
    };
  }

  it.each(["darwin", "win32"] as const)(
    "answers menu commands on the registry error screen (%s)",
    async (platform) => {
      const root = stub({ windowRole: "workspace", platform, workspaces: [], registryFails: true });
      render(<DesktopRoot />);
      await screen.findByText("dohc could not read its workspace list");
      expect(document.title).toBe("dohc");
      await waitFor(() => expect(root.listening()).toBe(true));

      root.send("check-updates");
      expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
        "dohc could not check for updates. feed returned 500",
      );

      root.send("close-tab");
      expect(root.closeThisWindow).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
    },
  );
});
