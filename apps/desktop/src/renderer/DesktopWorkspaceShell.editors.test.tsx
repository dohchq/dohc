// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceUiState } from "../ipc/bridgeContract";
import { type Workspace } from "./DesktopWorkspaceShell";
import { deferred } from "../testing/deferred";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  OTHER_WORKSPACE,
  SYNC_STATUS,
  storedStateWithTabs,
  makeBridge,
  renderShell,
  enterMarkdownSource,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";

describe("ui-state merge-on-load", () => {
  it("drops saved state answered after the shell changes workspaces", async () => {
    const first = deferred<WorkspaceUiState | null>();
    const bridge = makeBridge(first.promise);
    bridge.getWorkspaceUiState
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(storedStateWithTabs(["b.md"], "b.md"));
    // One mounted shell changes workspace, so A's answer can only be dropped
    // by the response guard, not by an unmount.
    const shell = (workspace: Workspace) => (
      <DesktopWorkspaceShell
        workspace={workspace}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />
    );
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(shell(WORKSPACE));
    // A's read must be in flight, or the switch only cancels it before it starts.
    await waitFor(() =>
      expect(bridge.getWorkspaceUiState).toHaveBeenCalledExactlyOnceWith({
        workspaceId: WORKSPACE.workspaceId,
      }),
    );

    view.rerender(shell(OTHER_WORKSPACE));
    expect(await screen.findByTestId("tab-b.md")).toBeTruthy();

    await act(async () => {
      first.resolve(storedStateWithTabs(["a.md"], "a.md"));
      await first.promise;
    });

    expect(
      screen.getByTestId("tab-b.md"),
      "omit the response guard's cleanup invalidation. The first workspace's late answer replaces b.md with a.md here.",
    ).toBeTruthy();
    expect(screen.queryByTestId("tab-a.md")).toBeNull();
  });

  // A shared view has no recorder, so its refresh is what meets a store a
  // newer dohc migrated. Main records the refusal; the workspace stops with
  // the update actions, and the refresh adds no toast of its own.
  it("stops a shared view whose store a newer build migrated", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const refused = {
      ...SYNC_STATUS,
      historyShareView: true,
      historyCaptureFailed: true as const,
      engineStoreRefused: "migrated-by-newer-build" as const,
      engineStoreRefusedDetail:
        "a newer build ran migration 5 (from-a-newer-build), which this build does not define",
    };
    bridge.refreshSharedView = vi.fn(async () => {
      bridge.getSyncStatus = vi.fn(async () => refused);
      throw new Error("migrated-by-newer-build: a newer build ran migration 5");
    });
    renderShell(bridge, {
      ...WORKSPACE,
      shareView: {
        shareId: "share-1",
        granterEmail: "granter@dohc.test",
        access: "edit",
      },
    });

    await waitFor(() => expect(bridge.refreshSharedView).toHaveBeenCalledTimes(1));
    act(() => {
      bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId });
    });
    const blocked = await screen.findByTestId("workspace-update-required");
    expect(blocked.textContent).toContain(
      "A newer version of dohc updated this workspace's data store.",
    );
    expect(within(blocked).getByRole("button", { name: "Check for updates" })).toBeTruthy();
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
  });

  // Closing a dirty tab unmounts the inspector mid-draft, and its cleanup
  // flushes best-effort to a path that no longer exists. resolveWorkspaceFile
  // requires the file, the write fails, the failure is swallowed — the draft
  // would be gone with no error and no way back.
  it("never closes a restored tab with an unsaved draft, and closes it once saved", async () => {
    const listing = (...paths: string[]) => ({
      visibility: { status: "ready" as const, rules: [] },
      files: paths.map((path) => ({ path, kind: "file" as const })),
      folders: [] as string[],
    });
    const user = userEvent.setup();
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs(["a.md"], "a.md")));
    renderShell(bridge);

    await screen.findByTestId("view-markdown");
    await user.type(await enterMarkdownSource(user), "Draft!");
    const saveState = () => screen.getByTestId("markdown-save-state").dataset.state;
    await waitFor(() => expect(saveState()).toBe("saving"));
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();

    bridge.listWorkspaceFiles = vi.fn(async () => listing("b.md"));
    await act(async () => {
      bridge.emitWorkspaceActivity();
      await Promise.resolve();
    });

    // The tab stays open, so the draft still has somewhere to live.
    expect(screen.getByTestId("tab-a.md")).toBeTruthy();
    expect(saveState()).toBe("saving");

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.queryByTestId("tab-a.md")).toBeNull();
    });
  });
});
