// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceUiState } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  SYNC_STATUS,
  STORED_STATE,
  makeBridge,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";

function renderPlayed(arrival: boolean) {
  const open = deferred<typeof SYNC_STATUS>();
  const stored = deferred<WorkspaceUiState | null>();
  const bridge = makeBridge(stored.promise);
  bridge.openWorkspace = vi.fn(() => open.promise);
  vi.stubGlobal("dohcDesktop", bridge);
  render(
    <DesktopWorkspaceShell
      workspace={WORKSPACE}
      workspaces={[WORKSPACE]}
      {...shellBootstrapProps(bridge)}
      arrival={arrival}
      onSwitchWorkspace={() => {}}
    />,
  );
  return { open, stored, bridge };
}

describe("the cover after Create and play", () => {
  it("shows the island in place of the spinner and still says what it waits for", async () => {
    const { open, stored } = renderPlayed(true);
    const cover = await screen.findByTestId("workspace-preparing");
    expect(cover.getAttribute("role")).toBe("status");
    expect(cover.style.left).toBe(screen.getByTestId("side-panel").style.width);
    expect(cover.style.left).not.toBe("");
    expect(within(cover).getByText("Preparing this workspace")).toBeTruthy();
    expect(within(cover).getByTestId("island-arrival").getAttribute("aria-hidden")).toBe("true");
    expect(cover.querySelector("[data-pending-state]")).toBeNull();

    await act(async () => open.resolve(SYNC_STATUS));
    await act(async () => {
      stored.resolve(STORED_STATE);
      await stored.promise;
    });
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    // With no island tab to take the picture over, it goes after the handover wait.
    await waitFor(() => expect(screen.queryByTestId("workspace-preparing")).toBeNull(), {
      timeout: 5_000,
    });
  });

  it("keeps the spinner for any other workspace", async () => {
    renderPlayed(false);
    const cover = await screen.findByTestId("workspace-preparing");
    expect(within(cover).getByText("Preparing this workspace")).toBeTruthy();
    expect(within(cover).queryByTestId("island-arrival")).toBeNull();
    expect(cover.querySelector("[data-pending-state]")).not.toBeNull();
  });
});
