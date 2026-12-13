// @vitest-environment jsdom
import { ENGINE_STORE_BACKUP_DIR } from "../ipc/bridgeConstants";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  OTHER_WORKSPACE,
  SYNC_STATUS,
  makeBridge,
  renderShell,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";
import { deferred } from "../testing/deferred";
import type {
  DohcDesktopBridge,
  SaveOwnerLiveRecoveryCopyResult,
  SyncStatusResult,
} from "../ipc/bridgeContract";

import "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { EDIT_HISTORY_EVENTS } from "../ipc/channels";

import type { Workspace } from "./DesktopWorkspaceShell";

it("says History paused with Try again, restarts capture from the row, and keeps the row cleared once capture runs", async () => {
  const bridge = makeBridge(Promise.resolve(null));
  let status: SyncStatusResult = {
    ...SYNC_STATUS,
    historyCaptureFailed: true,
    engineStoreRefused: null,
  };
  bridge.openWorkspace = vi.fn(async () => status);
  bridge.getSyncStatus = vi.fn(async () => status);
  const restart = deferred<void>();
  bridge.retryHistoryCapture.mockReturnValueOnce(restart.promise);
  renderShell(bridge);
  const user = userEvent.setup();

  const toast = await screen.findByTestId("workspace-shell-error");
  expect(toast.textContent).toContain("History paused");
  expect(within(toast).getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(within(toast).getByRole("button", { name: "Details" })).toBeTruthy();

  await user.click(screen.getByTestId("titlebar-primary-sidebar"));
  expect(screen.queryByTestId("side-panel")).toBeNull();
  expect(screen.getByTestId("activity-settings").closest("[inert]")).toBeNull();
  await user.click(await screen.findByTestId("notice-center-toggle"));
  const notices = await screen.findByTestId("notice-center");
  const row = await within(notices).findByTestId("notice-history-capture-failed");
  expect(within(row).getByRole("button", { name: "Open History" })).toBeTruthy();
  await user.click(within(row).getByRole("button", { name: "Try again" }));
  expect(bridge.retryHistoryCapture).toHaveBeenCalledExactlyOnceWith({
    workspaceId: WORKSPACE.workspaceId,
  });
  expect(within(notices).getByTestId("notice-history-capture-failed")).toBeTruthy();

  status = SYNC_STATUS;
  act(() => bridge.emitWorkspaceActivity());
  await waitFor(() => expect(screen.queryByTestId("notice-history-capture-failed")).toBeNull());
  await act(async () => {
    restart.reject(new Error("History is still paused."));
    await restart.promise.catch(() => undefined);
  });
  expect(screen.queryByTestId("notice-history-capture-failed")).toBeNull();
});

describe("edits the server refused", () => {
  const quarantine = {
    objectId: "object-1",
    path: "notes/plan.md",
    reason: "invalid-update",
    storedOn: "this-computer" as const,
    incident: "outbox:delivery:0",
    recovery: "paused" as const,
  };
  const quarantined = (
    ...rows: NonNullable<SyncStatusResult["ownerLiveQuarantines"]>
  ): SyncStatusResult => ({ ...SYNC_STATUS, ownerLiveQuarantines: rows });
  const TITLE = "Live editing paused for notes/plan.md";

  it("saves a recovery copy from the notice, opens it, and keeps the notice", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.getSyncStatus = vi.fn(async () =>
      quarantined({ ...quarantine, recovery: "not-written" }),
    );
    const saving = deferred<SaveOwnerLiveRecoveryCopyResult>();
    bridge.saveOwnerLiveRecoveryCopy = vi.fn(() => saving.promise);
    renderShell(bridge);
    const user = userEvent.setup();
    await user.click(
      within(await screen.findByTestId("workspace-shell-error")).getByRole("button", {
        name: "Save recovery copy",
      }),
    );
    expect(bridge.saveOwnerLiveRecoveryCopy).toHaveBeenCalledExactlyOnceWith({
      workspaceId: WORKSPACE.workspaceId,
      path: "notes/plan.md",
      incident: quarantine.incident,
    });
    await act(async () => {
      saving.resolve({
        copyPath: "notes/plan (recovered).md",
        packagePath: ".dohc/local/live-recovery/notes/plan (recovered).dohc-recovery.json",
        notInNote: 2,
        storedOn: "this-computer",
        keptEdits: "kept",
      });
      await saving.promise;
    });
    expect(
      await screen.findByText(
        "Saved a recovery copy of notes/plan.md in notes. 2 edits did not fit in the note and are listed at the end. Your kept edits stay on this computer.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    await user.click(screen.getByTestId("notice-center-toggle"));
    expect(
      within(await screen.findByTestId("notice-center")).getByText(
        "Edits not written to notes/plan.md",
      ),
    ).toBeTruthy();
    expect(bridge.stopOwnerLiveDocument).not.toHaveBeenCalled();
  });

  it("never paints workspace A's late Try again failure into workspace B", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    let shown = WORKSPACE.workspaceId;
    bridge.getSyncStatus = vi.fn(async () =>
      shown === WORKSPACE.workspaceId ? quarantined(quarantine) : SYNC_STATUS,
    );
    const answer = deferred<void>();
    bridge.retryOwnerLiveQuarantine = vi.fn(() => answer.promise);
    vi.stubGlobal("dohcDesktop", bridge);
    const shell = (workspace: Workspace) => (
      <DesktopWorkspaceShell
        workspace={workspace}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />
    );
    const view = render(shell(WORKSPACE));
    await userEvent.setup().click(
      within(await screen.findByTestId("workspace-shell-error")).getByRole("button", {
        name: "Try again",
      }),
    );
    const reads = bridge.getSyncStatus.mock.calls.length;
    shown = OTHER_WORKSPACE.workspaceId;
    view.rerender(shell(OTHER_WORKSPACE));
    await waitFor(() => expect(bridge.getSyncStatus.mock.calls.length).toBeGreaterThan(reads));
    await act(async () => {
      answer.reject(new Error("late refusal"));
      await answer.promise.catch(() => undefined);
    });
    expect(screen.queryByText(/could not try again/)).toBeNull();
    expect(screen.queryByText(TITLE)).toBeNull();
  });
});

describe("engine store recovery", () => {
  const refusedStatus = {
    ...SYNC_STATUS,
    historyCaptureFailed: true as const,
    engineStoreRefused: "unsupported-fingerprint" as const,
  };

  async function openRebuildDialog(bridge: ReturnType<typeof makeBridge>) {
    const user = userEvent.setup();
    renderShell(bridge);
    await user.click(await screen.findByTestId("notice-center-toggle"));
    await user.click(
      within(await screen.findByTestId("notice-engine-store-refused")).getByRole("button", {
        name: "Rebuild",
      }),
    );
    return { user, dialog: await screen.findByTestId("engine-rebuild-dialog") };
  }

  it("confirms before moving, then shows a moved result and its reverse path", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.openWorkspace = vi.fn(async () => refusedStatus);
    bridge.getSyncStatus = vi.fn(async () => refusedStatus);
    // A partial move completed during reopen has this same result.
    bridge.rebuildEngineStore = vi.fn(async () => ({
      outcome: "moved" as const,
    }));
    const { user, dialog } = await openRebuildDialog(bridge);

    expect(
      screen.getByRole("dialog", {
        name: "Move the old data store aside and rebuild?",
      }),
    ).toBe(dialog);

    expect(dialog.textContent).toContain(".dohc/engine/pre-v2-backup");
    expect(dialog.textContent).toContain(
      "The old data store stays in the backup location. History and chats stored only there will not appear in the rebuilt workspace. Your workspace files stay in place.",
    );
    expect(bridge.rebuildEngineStore).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Move and rebuild" }));
    expect(bridge.rebuildEngineStore).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
    });
    // The reverse path, named in the success copy (product invariant: every
    // reversible state change shows its reverse).
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Data store moved" })).toBe(dialog);
      expect(screen.getByTestId("engine-rebuild-dialog").textContent).toContain(
        `The old data store is at ${ENGINE_STORE_BACKUP_DIR}`,
      );
    });
  });
});

it("keeps a failed workspace inert and opens it when the user retries", async () => {
  const bridge = makeBridge(Promise.resolve(null));
  bridge.openWorkspace
    .mockRejectedValueOnce(new Error("Watcher failed"))
    .mockRejectedValueOnce(new Error("Watcher still unavailable"));

  renderShell(bridge);

  const recovery = await screen.findByTestId("workspace-open-failed");
  expect(recovery.getAttribute("role")).toBe("alert");
  expect(recovery.textContent).toContain("dohc could not open this workspace");
  expect(recovery.textContent).toContain("Watcher failed");
  expect(recovery.textContent).toContain("Choose another workspace from the title bar");
  expect(within(recovery).queryByRole("button", { name: /dismiss/i })).toBeNull();
  expect(screen.getByTestId("workspace-workbench").hasAttribute("inert")).toBe(true);

  fireEvent.click(within(recovery).getByRole("button", { name: "Try again" }));

  await waitFor(() => expect(bridge.openWorkspace).toHaveBeenCalledTimes(2));
  const repeatedRecovery = await screen.findByTestId("workspace-open-failed");
  expect(repeatedRecovery.textContent).toContain("Watcher still unavailable");
  expect(screen.getByTestId("workspace-workbench").hasAttribute("inert")).toBe(true);

  fireEvent.click(within(repeatedRecovery).getByRole("button", { name: "Try again" }));

  await waitFor(() => expect(bridge.openWorkspace).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
  expect(screen.queryByTestId("workspace-open-failed")).toBeNull();
  // The workbench stays inert until the saved layout has loaded.
  await waitFor(() =>
    expect(screen.getByTestId("workspace-workbench").hasAttribute("inert")).toBe(false),
  );
});

describe("crash report notice", () => {
  const REPORT = {
    revision: 3,
    through: 3,
    read: false,
    source: "engine" as const,
    problems: 1,
    atMs: 5_000,
    text: "dohc crash report\n\nTime: 1970-01-01T00:00:05.000Z\nProcess: workspace engine",
  };

  it("hands Send report to main, which asks, and says Report sent only when it went", async () => {
    const user = userEvent.setup();
    const bridge = makeBridge(Promise.resolve(null));
    bridge.readCrashReport.mockResolvedValue({ report: REPORT, sendTo: "reports.example.test" });
    // The person cancelled main's dialog.
    bridge.sendCrashReport.mockResolvedValueOnce({ sent: false });
    renderShell(bridge);

    await user.click(await screen.findByTestId("crash-report-toast-send"));
    await waitFor(() => expect(bridge.sendCrashReport).toHaveBeenCalledWith({}));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("crash-report-toast-send")).toBeTruthy());
    expect(screen.queryByTestId("workspace-shell-notice")).toBeNull();

    bridge.sendCrashReport.mockResolvedValueOnce({ sent: true });
    bridge.readCrashReport.mockResolvedValue({ report: null, sendTo: "reports.example.test" });
    await user.click(screen.getByTestId("crash-report-toast-send"));
    await waitFor(() => expect(screen.queryByTestId("crash-report-toast")).toBeNull());
    expect((await screen.findByTestId("workspace-shell-notice")).textContent).toContain(
      "Report sent",
    );
  });
});

describe("Undo on an Explorer notice", () => {
  const DELETED = "dohc-operation:22222222-2222-4222-8222-222222222222";
  type UndoAnswer = Awaited<ReturnType<DohcDesktopBridge["undoHistoryOperation"]>>;

  function undoBridge() {
    const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
      deleteWorkspacePath: vi.fn(async () => ({
        trashed: true,
        operationId: DELETED,
        undo: { available: true as const },
      })),
      undoHistoryOperation: vi.fn(async (): Promise<UndoAnswer> => ({
        ok: true,
        tracked: { state: "restored", momentCount: 1 },
        restored: [],
        remaining: [],
      })),
    });
    bridge.readExplorerMenu.mockResolvedValue([{ kind: "item", label: "Delete", id: "delete" }]);
    return bridge;
  }

  async function deleteFromMenu(path: string) {
    fireEvent.contextMenu(
      (await screen.findAllByTestId("tree-row")).find((row) => row.dataset.path === path)!,
    );
    fireEvent.click(await screen.findByTestId("explorer-menu-item-delete"));
  }

  async function undoFromNotices(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByTestId("notice-center-toggle"));
    await user.click(
      within(screen.getByRole("dialog", { name: "Notices" })).getByRole("button", { name: "Undo" }),
    );
  }

  it("undoes a delete after the side panel hid the Explorer", async () => {
    const bridge = undoBridge();
    const user = userEvent.setup();
    renderShell(bridge);
    await deleteFromMenu("a.md");
    await screen.findAllByText("Deleted a. It is in the system trash.");
    await user.click(screen.getByTestId("titlebar-primary-sidebar"));
    expect(screen.queryByTestId("file-tree")).toBeNull();

    await undoFromNotices(user);
    await waitFor(() =>
      expect(bridge.undoHistoryOperation).toHaveBeenCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        operationId: DELETED,
      }),
    );
    expect(await screen.findAllByText("Restored a")).not.toHaveLength(0);
  });

  // ⌘Z in Files and the notice's Undo undo the change once, so either ends the other.
  it("takes Undo off the notice once Edit > Undo in Files undid the change", async () => {
    const bridge = undoBridge();
    const user = userEvent.setup();
    renderShell(bridge);
    await deleteFromMenu("a.md");
    await screen.findAllByText("Deleted a. It is in the system trash.");

    const undo = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
    act(() => void screen.getByTestId("file-tree").dispatchEvent(undo));
    expect(undo.defaultPrevented).toBe(true);
    expect(await screen.findAllByText("Restored a")).not.toHaveLength(0);

    await user.click(screen.getByTestId("notice-center-toggle"));
    const notices = screen.getByRole("dialog", { name: "Notices" });
    expect(within(notices).queryByRole("button", { name: "Undo" })).toBeNull();
    expect(bridge.undoHistoryOperation).toHaveBeenCalledTimes(1);
  });
});

it("signs in again from Notices, and sync resumes with no enable or pause", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let status: SyncStatusResult = {
      ...SYNC_STATUS,
      state: "sign-in-expired",
      signInExpired: true,
    };
    const bridge = Object.assign(makeBridge(Promise.resolve(null)), {
      cloudEnableSync: vi.fn(),
      cloudStopSync: vi.fn(),
      cloudLogout: vi.fn(),
      cloudLoginStart: vi.fn(async () => ({
        userCode: "ABCD",
        verificationUri: "https://cloud.dohc.test/device",
      })),
      cloudLoginPoll: vi.fn(async () => {
        status = { ...SYNC_STATUS };
        return { status: "complete" as const, email: "me@dohc.test" };
      }),
    });
    bridge.openWorkspace = vi.fn(async () => status);
    bridge.getSyncStatus = vi.fn(async () => status);
    bridge.cloudStatus = vi.fn(async () => ({
      connected: true,
      settled: true,
      email: "me@dohc.test",
      serverUrl: "https://cloud.dohc.test",
      workspaceSynced: true,
      workspaceSyncConnected: true,
    }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderShell(bridge);

    const title = await screen.findByTestId("sync-status");
    expect(title.textContent).toBe("Sign in again to sync");
    expect(title.getAttribute("title")).toBe("Not syncing. Your sign-in expired.");
    await user.click(await screen.findByTestId("notice-center-toggle"));
    const row = await screen.findByTestId("notice-sign-in-expired");
    expect(row.textContent).toContain("Your sign-in expired");
    await user.click(within(row).getByRole("button", { name: "Sign in again" }));
    await screen.findByTestId("cloud-user-code");
    expect(bridge.cloudLoginStart).toHaveBeenCalledWith({ serverUrl: "https://cloud.dohc.test" });
    expect(screen.queryByTestId("cloud-connected")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    await waitFor(() => expect(screen.queryByTestId("cloud-sync-panel")).toBeNull());
    act(() => bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId }));
    await waitFor(() =>
      expect(screen.getByTestId("sync-status").getAttribute("data-state")).toBe("synced"),
    );
    expect(screen.queryByTestId("notice-sign-in-expired")).toBeNull();
    expect(screen.queryByTestId("settings-dialog")).toBeNull();
    expect(bridge.cloudEnableSync).not.toHaveBeenCalled();
    expect(bridge.cloudStopSync).not.toHaveBeenCalled();
    expect(bridge.cloudLogout).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
