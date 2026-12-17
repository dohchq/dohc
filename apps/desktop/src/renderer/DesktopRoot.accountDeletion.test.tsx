// @vitest-environment jsdom
import "../testing/legendListMock";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerAccountDeletionPreview, ServerAccountDeleteResult } from "@dohc/cli/account";
import type {
  MenuCommand,
  ShareHandoffStatus,
  SyncStatusResult,
  WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { deferred } from "../testing/deferred";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import { DesktopRoot } from "./DesktopRoot";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import { resetSharedLocalDocumentsForTests } from "./sharedLocalDocument";
import { forgetSyncFailureNoticesForTests } from "./shell/useSyncFailureNotice";

vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});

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

const WORKSPACE: Workspace = {
  workspaceId: "ws-shell-test",
  rootPath: "/home/sam/dohc/personal",
  kind: "personal",
  mode: "local-first",
};

const OTHER_WORKSPACE: Workspace = {
  ...WORKSPACE,
  workspaceId: "ws-shell-other",
  rootPath: "/home/sam/dohc/other",
};

const SYNCED: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: 1,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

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

// The screens under test sit inside the canvas home, which DesktopRoot loads
// lazily. Its first import transforms the whole canvas module graph, which took
// 41 to 70 s on a busy Windows machine, far past one test's 10 s wait.
// Loading it once here keeps that cold transform out of the tests' waits.
beforeAll(async () => {
  await import("./canvas/CanvasShell");
}, 120_000);

afterEach(() => {
  cleanup();
  resetOrphanedDrafts();
  resetSharedLocalDocumentsForTests();
  forgetSyncFailureNoticesForTests();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderRoot(deleteAccount: () => Promise<DeleteResult>, registryInput?: Workspace[]) {
  let signedIn = true;
  const registry: Workspace[] = registryInput ?? [{ ...WORKSPACE, sync: "on" }, OTHER_WORKSPACE];
  const menuListeners = new Set<(command: MenuCommand) => void>();
  const previewServerAccountDeletion = vi.fn(async () => preview);
  const deleteServerAccount = vi.fn(deleteAccount);
  const retryServerAccountDisconnect = vi.fn(
    async (_input: Record<string, never>): Promise<null> => null,
  );
  const cloudLogout = vi.fn(async () => undefined);
  const openWorkspace = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspace: registry.find((w) => w.workspaceId === workspaceId) ?? WORKSPACE,
  }));
  const attachWorkspaceFolder = vi.fn(async () => OTHER_WORKSPACE);

  const named: Record<string, unknown> = {
    platform: "linux",
    getWorkspaceRegistry: vi.fn(async () => ({ workspaces: registry })),
    openWorkspace,
    getUserSettings: vi.fn(async () => ({
      settings: DEFAULT_USER_SETTINGS,
      source: "default" as const,
    })),
    getWorkspaceSettings: vi.fn(async () => ({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "default" as const,
    })),
    getSyncStatus: vi.fn(async () => SYNCED),
    cloudStatus: vi.fn(async () => (signedIn ? SIGNED_IN : SIGNED_OUT)),
    onCloudSessionChanged: vi.fn((listener: (event: SessionEvent) => void) => {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    }),
    onMenuCommand: vi.fn((listener: (command: MenuCommand) => void) => {
      menuListeners.add(listener);
      return () => {
        menuListeners.delete(listener);
      };
    }),
    previewServerAccountDeletion,
    deleteServerAccount,
    retryServerAccountDisconnect,
    cloudLogout,
    listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
    listChatChannels: vi.fn(async () => ({ channels: [], fileThreads: [] })),
    listCollections: vi.fn(async () => ({ collections: [] })),
    listShareProposals: vi.fn(async () => ({ proposals: [] })),
    listOwnerLiveDocuments: vi.fn(async () => ({ documents: [] })),
    listOwnerLiveRefusals: vi.fn(async () => ({ refusals: [] })),
    listOwnerLiveRecoveryPackages: vi.fn(async () => ({ packages: [] })),
    listLiveDraftRecovery: vi.fn(async () => []),
    readCrashReport: vi.fn(async () => ({ report: null, sendTo: null })),
    listKeptTyping: vi.fn(async () => []),
    getCaptureRecoveryStatus: vi.fn(async () => ({ captureRecoveries: [], mergeRemovals: [] })),
    readCollectionCopiesLeft: vi.fn(async () => ({
      workspaces: [],
      recordUnreadable: false,
      sweepPending: false,
    })),
    readUsageRecord: vi.fn(async () => ({
      status: "readable" as const,
      enabled: false,
      since: null,
      incompleteDays: 0,
      rows: [],
      file: "/state/usage-record.json",
      setAside: null,
    })),
    listKeptCopies: vi.fn(async () => ({ keptCopies: [], more: false })),
    listAutomationHolds: vi.fn(async () => ({ holds: [], stops: [], unreadable: false })),
    registerChatDispatchNotices: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
      workspaceId,
      revision: 0,
      notices: [],
    })),
    listNotices: vi.fn(async () => ({ account: null, notices: [] })),
    takeWorkspacePathOpenFailures: vi.fn(async () => []),
    readOldWindowState: vi.fn(async () => null),
    takeConnectServerRequest: vi.fn(async () => null),
    getShareHandoffStatus: vi.fn(async (): Promise<ShareHandoffStatus> => ({ status: "idle" })),
    pickWorkspaceRoot: vi.fn(async () => OTHER_WORKSPACE.rootPath),
    attachWorkspaceFolder,
    getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc/new"),
  };

  const proxy = new Proxy(named, {
    get(target, key) {
      if (typeof key !== "string" || key === "then") return undefined;
      if (key in target) return target[key];
      if (/^on[A-Z]/u.test(key)) return () => () => undefined;
      return () => new Promise(() => undefined);
    },
  });
  vi.stubGlobal("dohcDesktop", proxy);
  render(
    <>
      <CollectionFieldWriteHost />
      <DesktopRoot />
    </>,
  );

  return {
    bridge: {
      previewServerAccountDeletion,
      deleteServerAccount,
      retryServerAccountDisconnect,
      cloudLogout,
      openWorkspace,
      attachWorkspaceFolder,
      emitMenuCommand(command: MenuCommand) {
        for (const listener of [...menuListeners]) listener(command);
      },
    },
    disconnect() {
      signedIn = false;
      announceSession(null);
    },
  };
}

async function openCanvasSyncSettings() {
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  fireEvent.click(screen.getByTestId("canvas-settings-sync"));
  return screen.findByTestId("settings-row-account");
}

function chooseDeleteAccount(row: HTMLElement) {
  fireEvent.click(within(row).getByTestId("cloud-account-more"));
  fireEvent.click(screen.getByTestId("cloud-delete-account"));
}

async function sendDelete(bridge: ReturnType<typeof renderRoot>["bridge"]) {
  chooseDeleteAccount(await openCanvasSyncSettings());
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
    const { bridge, disconnect } = renderRoot(() => answer.promise);
    bridge.retryServerAccountDisconnect.mockRejectedValueOnce(new Error("store still failed"));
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
    const { bridge, disconnect } = renderRoot(() => answer.promise);
    bridge.cloudLogout.mockRejectedValueOnce(new Error("dohc could not finish disconnecting."));
    fireEvent.click(within(await openCanvasSyncSettings()).getByTestId("cloud-disconnect"));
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
    await screen.findByRole("button", { name: "Settings" });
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
