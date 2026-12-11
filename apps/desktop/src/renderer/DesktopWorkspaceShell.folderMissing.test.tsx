// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SyncStatusResult } from "../ipc/bridgeContract";
import {
  SYNC_STATUS,
  makeBridge,
  renderShell,
  storedStateWithTabs,
  storedTabs,
} from "./DesktopWorkspaceShell.testHarness";

describe("a workspace whose folder went missing", () => {
  const MISSING: SyncStatusResult = { ...SYNC_STATUS, workspaceFolderMissing: true };

  async function status(bridge: ReturnType<typeof makeBridge>, next: SyncStatusResult) {
    bridge.getSyncStatus = vi.fn(async () => next);
    act(() => bridge.emitWorkspaceActivity());
    await waitFor(() => expect(bridge.getSyncStatus).toHaveBeenCalled());
    await act(async () => {});
  }

  // Try again reloads the window, which saves its tabs on the way out. A
  // listing taken while the folder was gone closed them, so that save would
  // lose them for good.
  it("keeps the tabs saved before it went, and stays covered until Try again", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["a.md"], "a.md")));
    renderShell(bridge);
    await screen.findByTestId("tab-a.md");

    bridge.listWorkspaceFiles = vi.fn(async () => ({
      visibility: { status: "ready" as const, rules: [] },
      files: [],
      folders: [],
    }));
    await status(bridge, MISSING);
    await screen.findByTestId("workspace-folder-missing");
    await waitFor(() => expect(screen.queryByTestId("tab-a.md")).toBeNull());
    act(() => {
      fireEvent(window, new Event("beforeunload"));
    });

    for (const [payload] of bridge.setWorkspaceUiState.mock.calls)
      expect(storedTabs(payload.state)).toContain("a.md");

    // Put back without Try again, the window still holds what the missing folder closed.
    await status(bridge, SYNC_STATUS);
    expect(screen.getByTestId("workspace-folder-missing")).toBeTruthy();
  });

  it("shows no notices over its cover", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    renderShell(bridge);
    await screen.findAllByTestId("tree-row");

    bridge.listWorkspaceFiles = vi.fn(async () => {
      throw new Error("ENOENT: no such file or directory");
    });
    await status(bridge, MISSING);
    await screen.findByTestId("workspace-folder-missing");
    await waitFor(() => expect(bridge.listWorkspaceFiles).toHaveBeenCalled());
    await act(async () => {});

    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
  });
});
