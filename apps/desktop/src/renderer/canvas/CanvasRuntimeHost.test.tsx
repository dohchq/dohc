// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SyncStatusResult,
  VersionRoundMessage,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { registerPendingEditorDraft } from "../pendingEditorDrafts";
import { openWorkLinkInDohc } from "../workLinkOpener";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRuntimeHost, type CanvasRuntimeHandle } from "./CanvasRuntimeHost";

const WORKSPACE: WorkspaceSummary = {
  workspaceId: "ws-canvas-1",
  rootPath: "/tmp/home",
  kind: "personal",
  mode: "local-first",
  sync: "on",
};

const SYNCED: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: 1_700_000_000_000,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

function setupBridge(overrides: Record<string, unknown> = {}) {
  let versionRound: ((message: VersionRoundMessage) => void) | null = null;
  let menuCommand: ((command: string) => void) | null = null;
  const answerVersionRound = vi.fn(async () => undefined);
  const checkForUpdates = vi.fn(async () => ({
    status: "idle",
    message: "",
    canCheck: true,
  }));
  const getSyncStatus = vi.fn(async (): Promise<SyncStatusResult> => SYNCED);
  const listWorkspaceVersionConflicts = vi.fn(async () => ({
    conflicts: [],
    nextAfterConflictId: null,
  }));
  const listWorkspaceVersions = vi.fn(async () => ({
    versions: [],
    activeVersionId: "main",
  }));
  const named: Record<string, unknown> = {
    platform: "win32",
    getSyncStatus,
    onWorkspaceActivity: vi.fn(() => () => undefined),
    onCloudSessionChanged: vi.fn(() => () => undefined),
    cloudStatus: vi.fn(async () => ({
      connected: true,
      email: "me@example.com",
      serverUrl: "https://sync.example.com",
      relayUrl: "https://sync.example.com",
      workspaceSynced: true,
      workspaceSyncConnected: true,
      workspaceSecretState: "none",
    })),
    listShareProposals: vi.fn(async () => ({ proposals: [] })),
    listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
    listWorkspaceVersionConflicts,
    listWorkspaceVersions,
    onVersionRound: vi.fn((listener: (message: VersionRoundMessage) => void) => {
      versionRound = listener;
      return () => undefined;
    }),
    answerVersionRound,
    onMenuCommand: vi.fn((listener: (command: string) => void) => {
      menuCommand = listener;
      return () => undefined;
    }),
    getUpdateState: vi.fn(async () => ({ status: "idle", message: "", canCheck: true })),
    onUpdateState: vi.fn(() => () => undefined),
    checkForUpdates,
    onCaptureHolds: vi.fn(() => () => undefined),
    getCaptureRecoveryStatus: vi.fn(async () => ({ captureRecoveries: [], mergeRemovals: [] })),
    listKeptCopies: vi.fn(async () => ({ copies: [], more: false })),
    listAutomationHolds: vi.fn(async () => ({ holds: [] })),
    onAutomationHoldsChanged: vi.fn(() => () => undefined),
    listAutomationStops: vi.fn(async () => ({ stops: [] })),
    onAutomationStopsChanged: vi.fn(() => () => undefined),
    listLiveDraftRecovery: vi.fn(async () => []),
    onLiveDraftRecoveryChanged: vi.fn(() => () => undefined),
    listKeptTyping: vi.fn(async () => []),
    onKeptTypingChanged: vi.fn(() => () => undefined),
    readCrashReport: vi.fn(async () => ({ report: null, sendTo: null })),
    readScheduleHost: vi.fn(async () => ({ kind: "this-computer" })),
    readReportsNotice: vi.fn(async () => ({ usage: false, errors: false })),
    openWorkspaceManager: vi.fn(async () => undefined),
    ...overrides,
  };
  const api = new Proxy(named, {
    get(target, key) {
      if (typeof key !== "string" || key === "then") return undefined;
      if (key in target) return target[key];
      if (/^on[A-Z]/u.test(key)) return () => () => undefined;
      return () => new Promise(() => undefined);
    },
  });
  vi.stubGlobal("dohcDesktop", api);
  return {
    api: named,
    emitVersionRound: (message: VersionRoundMessage) => versionRound?.(message),
    emitMenuCommand: (command: string) => menuCommand?.(command),
  };
}

function TestDesk(props: {
  runtime: CanvasRuntimeHandle;
  openCanvasSettings: () => void;
  openChat?: (target: { channelId?: string | null; threadId?: string; messageId?: string }) => void;
}) {
  const { runtime, openCanvasSettings, openChat } = props;
  const { registerDesk } = runtime;
  useEffect(() => {
    registerDesk({
      files: [],
      hasActiveCanvas: false,
      refreshFiles: vi.fn(),
      openCanvasSettings,
      placeFileOnCanvas: vi.fn(),
      importFiles: vi.fn(),
      openChat,
    });
    return () => registerDesk(null);
  }, [registerDesk, openCanvasSettings, openChat]);
  return (
    <div data-testid="canvas-body">
      {runtime.statusBar}
      <button type="button" data-testid="trigger-rebuild" onClick={runtime.openRebuildEngineStore}>
        Rebuild
      </button>
    </div>
  );
}

function renderHost(
  openCanvasSettings = vi.fn(),
  options?: {
    ready?: boolean;
    statusReady?: boolean;
    onEngineStoreRebuilt?: () => void;
    onSwitchWorkspace?: (workspace: WorkspaceSummary, message?: unknown) => void;
    openChat?: (target: {
      channelId?: string | null;
      threadId?: string;
      messageId?: string;
    }) => void;
  },
) {
  const accountDeletion = {
    start: vi.fn(),
    reviewing: () => false,
    attach: () => () => undefined,
  };
  return render(
    <WorkspaceSessionProvider workspaceId={WORKSPACE.workspaceId}>
      <CanvasRuntimeHost
        workspace={WORKSPACE}
        workspaces={[
          WORKSPACE,
          {
            workspaceId: "ws-canvas-2",
            rootPath: "/tmp/other",
            kind: "personal",
            mode: "local-first",
          },
        ]}
        settings={{ settings: DEFAULT_USER_SETTINGS, source: "default" }}
        accountDeletion={accountDeletion}
        refreshWorkspaceRegistry={async () => [WORKSPACE]}
        onSwitchWorkspace={options?.onSwitchWorkspace}
        ready={options?.ready ?? true}
        statusReady={options?.statusReady}
        onEngineStoreRebuilt={options?.onEngineStoreRebuilt}
      >
        {(runtime) => (
          <TestDesk
            runtime={runtime}
            openCanvasSettings={openCanvasSettings}
            openChat={options?.openChat}
          />
        )}
      </CanvasRuntimeHost>
    </WorkspaceSessionProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CanvasRuntimeHost", () => {
  it("answers version rounds ready when edits settle and refuses when an open draft cannot settle", async () => {
    const { api, emitVersionRound } = setupBridge();
    renderHost();

    await act(async () => {
      emitVersionRound({ kind: "begin", roundId: 1, workspaceId: WORKSPACE.workspaceId });
    });
    await waitFor(() =>
      expect(api.answerVersionRound).toHaveBeenCalledWith({ roundId: 1, ready: true }),
    );
    await act(async () => {
      emitVersionRound({ kind: "end", roundId: 1, changed: true, activeVersionId: "main" });
    });

    const unregister = registerPendingEditorDraft(
      () => true,
      async () => {
        throw new Error("disk full");
      },
      () => undefined,
    );
    try {
      await act(async () => {
        emitVersionRound({ kind: "begin", roundId: 2, workspaceId: WORKSPACE.workspaceId });
      });
      await waitFor(() =>
        expect(api.answerVersionRound).toHaveBeenCalledWith({
          roundId: 2,
          ready: false,
          reason: expect.stringContaining("could not be saved"),
        }),
      );
    } finally {
      unregister();
    }
  });

  it("wires app menu commands for Settings and Check for updates", async () => {
    const { api, emitMenuCommand } = setupBridge();
    const openCanvasSettings = vi.fn();
    renderHost(openCanvasSettings);

    act(() => emitMenuCommand("settings"));
    expect(openCanvasSettings).toHaveBeenCalledTimes(1);

    act(() => emitMenuCommand("check-updates"));
    await waitFor(() => expect(api.checkForUpdates).toHaveBeenCalledTimes(1));
  });

  it("opens ConflictReviewDialog when clicking the conflict sync status control", async () => {
    setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        state: "conflict",
        conflictCount: 1,
      })),
    });
    renderHost();

    const syncStatus = await screen.findByTestId("sync-status");
    await waitFor(() => expect(syncStatus.dataset.state).toBe("conflict"));
    fireEvent.click(syncStatus.querySelector("button")!);
    expect(await screen.findByTestId("conflict-review-dialog")).toBeTruthy();
  });

  it("renders WorkspaceFolderMissingCover when the workspace folder disappears and keeps open-workspace working", async () => {
    const pickWorkspaceRoot = vi.fn(async () => null);
    const { api, emitMenuCommand } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        workspaceFolderMissing: true,
      })),
      pickWorkspaceRoot,
    });
    renderHost();

    const cover = await screen.findByTestId("workspace-folder-missing");
    expect(screen.getByTestId("canvas-body").parentElement?.hasAttribute("inert")).toBe(true);
    const notices = screen.getByTestId("workspace-notices");
    expect(notices.closest("[inert]")).toBeNull();
    act(() => emitMenuCommand("open-workspace"));
    await waitFor(() => expect(pickWorkspaceRoot).toHaveBeenCalledTimes(1));
    fireEvent.click(cover.querySelectorAll("button")[1]!);
    await waitFor(() => expect(api.openWorkspaceManager).toHaveBeenCalledTimes(1));
  });

  it("loads sync status when ready transitions false -> true and supports engine-store rebuild when statusReady is true", async () => {
    const rebuildEngineStore = vi.fn(async () => ({ outcome: "moved" as const }));
    const onEngineStoreRebuilt = vi.fn();
    const { api } = setupBridge({
      getSyncStatus: vi.fn(async (): Promise<SyncStatusResult> => ({
        ...SYNCED,
        historyCaptureFailed: true,
        engineStoreRefused: "foreign-database",
      })),
      rebuildEngineStore,
    });
    const openSettings = vi.fn();
    const accountDeletion = {
      start: vi.fn(),
      reviewing: () => false,
      attach: () => () => undefined,
    };
    const view = renderHost(openSettings, {
      ready: false,
      statusReady: false,
      onEngineStoreRebuilt,
    });
    expect(api.getSyncStatus).not.toHaveBeenCalled();

    view.rerender(
      <WorkspaceSessionProvider workspaceId={WORKSPACE.workspaceId}>
        <CanvasRuntimeHost
          workspace={WORKSPACE}
          workspaces={[WORKSPACE]}
          settings={{ settings: DEFAULT_USER_SETTINGS, source: "default" }}
          accountDeletion={accountDeletion}
          refreshWorkspaceRegistry={async () => [WORKSPACE]}
          ready={false}
          statusReady
          onEngineStoreRebuilt={onEngineStoreRebuilt}
        >
          {(runtime) => <TestDesk runtime={runtime} openCanvasSettings={openSettings} />}
        </CanvasRuntimeHost>
      </WorkspaceSessionProvider>,
    );

    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId("trigger-rebuild"));
    const dialog = await screen.findByTestId("engine-rebuild-dialog");
    expect(dialog.textContent).toContain("Move the old data store aside and rebuild?");

    fireEvent.click(screen.getByTestId("engine-rebuild-confirm"));
    await waitFor(() =>
      expect(rebuildEngineStore).toHaveBeenCalledWith({ workspaceId: WORKSPACE.workspaceId }),
    );
    await waitFor(() => expect(onEngineStoreRebuilt).toHaveBeenCalledTimes(1));
  });

  it("installs the work-link opener and routes resolved links to the canvas desk or target workspace", async () => {
    const openChat = vi.fn();
    const onSwitchWorkspace = vi.fn();
    setupBridge({
      resolveWorkLink: vi
        .fn()
        .mockResolvedValueOnce({
          workspaceId: WORKSPACE.workspaceId,
          channelId: "chan-1",
          threadId: "thread-1",
          messageId: "msg-1",
        })
        .mockResolvedValueOnce({
          workspaceId: "ws-canvas-2",
          channelId: "chan-2",
          threadId: "thread-2",
          messageId: "msg-2",
        }),
    });
    renderHost(vi.fn(), { openChat, onSwitchWorkspace });

    const handledLocal = await openWorkLinkInDohc(`https://dohc.example/l/${"a".repeat(43)}`);
    expect(handledLocal).toBe(true);
    expect(openChat).toHaveBeenCalledWith({
      channelId: "chan-1",
      threadId: "thread-1",
      messageId: "msg-1",
    });

    const handledOther = await openWorkLinkInDohc(`https://dohc.example/l/${"b".repeat(43)}`);
    expect(handledOther).toBe(true);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-canvas-2" }),
      { channelId: "chan-2", threadId: "thread-2", messageId: "msg-2" },
    );
  });
});
