// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ServerAccountDeletionPreview, ServerAccountDeleteResult } from "@dohc/cli/account";
import type { ShareHandoffStatus } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import { DesktopRoot } from "./DesktopRoot";
import type { Workspace } from "./DesktopWorkspaceShell";
import {
  makeBridge,
  OTHER_WORKSPACE,
  renderShell,
  WORKSPACE,
} from "./DesktopWorkspaceShell.testHarness";

// Settings mounts without its lazy boundary. Each open suspends on a fresh
// lazy(), and React holds the revealed content 300 ms of real time past its
// fallback, for every Settings open in every test. LazyDesktopSettings.test.tsx
// covers the boundary.
vi.mock("./settings/LazyDesktopSettings", async () => ({
  LazyDesktopSettings: (await import("./settings/SettingsDialog")).SettingsDialog,
  preloadDesktopSettings: async () => undefined,
}));

type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready" };
type DeleteResult = ServerAccountDeleteResult;

// Kept across tests: the account row counts sign-ins with one listener for the
// life of the window, registered on the first bridge that asks.
const sessionListeners = new Set<(event: SessionEvent) => void>();
function announceSession(sessionKey: string | null) {
  act(() => {
    for (const listener of [...sessionListeners]) listener({ sessionKey, phase: "ready" });
  });
}

const server = "https://cloud.dohc.test";
const SIGNED_IN = {
  connected: true,
  settled: true,
  email: "me@dohc.test",
  serverUrl: server,
  workspaceSynced: false,
};
const SIGNED_OUT = {
  connected: false,
  settled: true,
  email: "",
  serverUrl: "",
  workspaceSynced: false,
};
const preview: ServerAccountDeletionPreview = {
  email: "me@dohc.test",
  server,
  workspaces: [{ workspaceId: "ws-notes", name: "Notes" }],
  workspacesElsewhere: 0,
  storedBytes: 1024,
  ownedShareCount: 0,
  heldGrantCount: 0,
  previewToken: "token-1",
};
const DELETED = `Deleted me@dohc.test on ${server}. Workspaces on this computer stay.`;

function deletionBridge(deleteAccount: () => Promise<DeleteResult>) {
  let signedIn = true;
  const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
    previewServerAccountDeletion: vi.fn(async () => preview),
    deleteServerAccount: vi.fn(deleteAccount),
    retryServerAccountDisconnect: vi.fn(
      async (_input: Record<string, never>): Promise<null> => null,
    ),
    cloudLogout: vi.fn(async () => undefined),
  });
  bridge.onCloudSessionChanged = vi.fn((listener: (event: SessionEvent) => void) => {
    sessionListeners.add(listener);
    return () => {
      sessionListeners.delete(listener);
    };
  });
  bridge.cloudStatus = vi.fn(async () => (signedIn ? SIGNED_IN : SIGNED_OUT));
  const disconnect = () => {
    signedIn = false;
    announceSession(null);
  };
  return { bridge, disconnect };
}

async function openSyncSettings() {
  fireEvent.click(await screen.findByTestId("activity-settings"));
  fireEvent.click(await screen.findByTestId("settings-nav-cloud"));
  return screen.findByTestId("settings-row-account");
}

function chooseDeleteAccount(row: HTMLElement) {
  fireEvent.click(within(row).getByTestId("cloud-account-more"));
  fireEvent.click(screen.getByTestId("cloud-delete-account"));
}

async function sendDelete(bridge: ReturnType<typeof deletionBridge>["bridge"]) {
  chooseDeleteAccount(await openSyncSettings());
  await screen.findByTestId("server-account-delete-scope");
  fireEvent.change(screen.getByTestId("server-account-delete-password"), {
    target: { value: "correct horse" },
  });
  fireEvent.click(screen.getByTestId("server-account-delete-confirm"));
  await waitFor(() => expect(bridge.deleteServerAccount).toHaveBeenCalledTimes(1));
}

describe("deleting the server account from Settings", () => {
  it("keeps the deletion's message and reports a failed disconnect, whose Try again disconnects again", async () => {
    const DISCONNECT_FAILED = `dohc could not finish disconnecting from ${server}.`;
    const answer = deferred<DeleteResult>();
    const { bridge, disconnect } = deletionBridge(() => answer.promise);
    bridge.retryServerAccountDisconnect.mockRejectedValueOnce(new Error("store still failed"));
    renderShell(bridge);
    await sendDelete(bridge);

    disconnect();
    await act(async () =>
      answer.resolve({
        ok: true,
        finished: true,
        email: "me@dohc.test",
        server,
        disconnectError: "store failed",
      }),
    );
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      DISCONNECT_FAILED,
    );
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(
      within(await screen.findByTestId("notice-center")).getAllByText(DELETED).length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    await screen.findByTestId("notice-toasts");
    expect(bridge.retryServerAccountDisconnect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    expect(bridge.retryServerAccountDisconnect).toHaveBeenCalledWith({});
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      DISCONNECT_FAILED,
    );
    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    expect(bridge.retryServerAccountDisconnect).toHaveBeenCalledTimes(2);
    await act(async () => {});
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
  });

  it("runs nothing and keeps the row on an old notice's Try again while a delete is pending", async () => {
    const answer = deferred<DeleteResult>();
    const { bridge, disconnect } = deletionBridge(() => answer.promise);
    bridge.cloudLogout.mockRejectedValueOnce(new Error("dohc could not finish disconnecting."));
    renderShell(bridge);
    fireEvent.click(within(await openSyncSettings()).getByTestId("cloud-disconnect"));
    await screen.findByTestId("workspace-shell-error");
    await waitFor(() =>
      expect((screen.getByTestId("cloud-disconnect") as HTMLButtonElement).disabled).toBe(false),
    );

    chooseDeleteAccount(screen.getByTestId("settings-row-account"));
    await screen.findByTestId("server-account-delete-scope");
    fireEvent.change(screen.getByTestId("server-account-delete-password"), {
      target: { value: "correct horse" },
    });
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));
    await waitFor(() => expect(bridge.deleteServerAccount).toHaveBeenCalledTimes(1));

    // Notices closes when a row's action runs, so each look opens it again.
    const row = async () => {
      fireEvent.click(screen.getByTestId("notice-center-toggle"));
      return within(await screen.findByTestId("notice-center"))
        .getByText("dohc could not finish disconnecting.")
        .closest("li")!;
    };
    fireEvent.click(within(await row()).getByRole("button", { name: "Try again" }));
    await act(async () => {});
    expect(bridge.cloudLogout).toHaveBeenCalledTimes(1);
    expect(within(await row()).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByTestId("cloud-sync-panel")).toBeNull();
    expect(screen.getByTestId("server-account-delete")).toBeTruthy();

    disconnect();
    await act(async () =>
      answer.resolve({
        ok: true,
        finished: true,
        email: "me@dohc.test",
        server,
        disconnectError: null,
      }),
    );
    expect((await screen.findAllByText(DELETED)).length).toBeGreaterThan(0);
  });
});

describe("switch during deletion", () => {
  function renderRoot(deleteAccount: () => Promise<DeleteResult>) {
    const { bridge, disconnect } = deletionBridge(deleteAccount);
    let registry: Workspace[] = [{ ...WORKSPACE, sync: "on" }, OTHER_WORKSPACE];
    const activated = new Set<(workspace: Workspace) => void>();
    const root = Object.assign(bridge, {
      windowRole: "workspace" as const,
      getWorkspaceRegistry: vi.fn(async () => ({ workspaces: registry })),
      listNotices: vi.fn(async () => ({ account: null, notices: [] })),
      onNoticesChanged: vi.fn(() => () => undefined),
      onWorkspacePathOpenFailed: vi.fn(() => () => undefined),
      takeWorkspacePathOpenFailures: vi.fn(async () => []),
      readOldWindowState: vi.fn(async () => null),
      onOldWindowStateChanged: vi.fn(() => () => undefined),
      takeConnectServerRequest: vi.fn(async () => null),
      onConnectServerRequest: vi.fn(() => () => undefined),
      onShareHandoffStatus: vi.fn(() => () => undefined),
      getShareHandoffStatus: vi.fn(async (): Promise<ShareHandoffStatus> => ({ status: "idle" })),
      onWorkspaceActivated: vi.fn((callback: (workspace: Workspace) => void) => {
        activated.add(callback);
        return () => {
          activated.delete(callback);
        };
      }),
      pickWorkspaceRoot: vi.fn(async () => OTHER_WORKSPACE.rootPath),
      attachWorkspaceFolder: vi.fn(async () => OTHER_WORKSPACE),
      getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc/new"),
    });
    vi.stubGlobal("dohcDesktop", root);
    render(
      <>
        <CollectionFieldWriteHost />
        <DesktopRoot />
      </>,
    );
    return {
      bridge: root,
      disconnect,
      forgetAll: async () => {
        registry = [];
        await act(async () => root.emitWorkspaceActivity());
      },
      activate: (workspace: Workspace) =>
        act(() => {
          for (const callback of [...activated]) callback(workspace);
        }),
    };
  }

  async function openCanvasSyncSettings() {
    fireEvent.click(await screen.findByRole("button", { name: "Canvas menu" }));
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByTestId("canvas-settings-sync"));
    return screen.findByTestId("settings-row-account");
  }

  async function switchWhileDeleting(bridge: ReturnType<typeof renderRoot>["bridge"]) {
    chooseDeleteAccount(await openCanvasSyncSettings());
    await screen.findByTestId("server-account-delete-scope");
    fireEvent.change(screen.getByTestId("server-account-delete-password"), {
      target: { value: "correct horse" },
    });
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));
    await waitFor(() => expect(bridge.deleteServerAccount).toHaveBeenCalledTimes(1));
    const shellA = screen.getByTestId("workspace-shell");
    act(() => bridge.emitMenuCommand("open-workspace"));
    await waitFor(() => {
      const shell = screen.getByTestId("workspace-shell");
      expect(shell).not.toBe(shellA);
      expect(shell.dataset.ready).toBe("true");
    });
    await screen.findByRole("button", { name: "Canvases" });
    expect(bridge.openWorkspace).toHaveBeenLastCalledWith({
      workspaceId: OTHER_WORKSPACE.workspaceId,
    });
    expect(bridge.attachWorkspaceFolder).toHaveBeenCalledTimes(1);
    expect(shellA.isConnected).toBe(false);
    expect(screen.getByTestId("server-account-delete-confirm").textContent).toBe("Deleting…");
  }

  it("reports a failure on switching from a synced workspace to a private home and retries the review", async () => {
    const answer = deferred<DeleteResult>();
    const { bridge } = renderRoot(() => answer.promise);
    await switchWhileDeleting(bridge);

    await act(async () => answer.reject(new Error("dohc could not reach this server.")));
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      "dohc could not reach this server.",
    );
    expect(screen.queryByTestId("server-account-delete")).toBeNull();

    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    await screen.findByTestId("server-account-delete-scope");
    expect(bridge.previewServerAccountDeletion).toHaveBeenCalledTimes(2);
  });
});
