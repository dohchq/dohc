// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { EngineMomentRecord } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import {
  historyPageFields,
  timelineCursor,
  timelinePage,
  type TimelinePage,
} from "../testing/historyPageFixture";
import type { Workspace } from "./DesktopWorkspaceShell";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  OTHER_WORKSPACE,
  SYNC_STATUS,
  makeBridge,
  renderShell,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";

describe("history page", () => {
  function historyMoment(id: string, summary: string): EngineMomentRecord {
    return {
      id,
      versionId: "main",
      path: "notes/plan.md",
      recordedAtMs: 100,
      operation: "write",
      origin: "local-file",
      momentOrder: 1,
      summary,
    };
  }

  function historyPage(
    moments: EngineMomentRecord[],
    versionId = "main",
    workspaceId = WORKSPACE.workspaceId,
  ): TimelinePage {
    return timelinePage(
      moments.map((moment) => ({ kind: "file", moment })),
      { workspaceId, versionId },
    );
  }

  // DesktopRoot keys the shell by workspace, so a switch remounts it. A history
  // answer A asked for before the switch can land after B is on screen, and it
  // must never paint there. The E2E switch spec covers this only as a smoke
  // test against the real app; here A's answer is held until B has painted.
  it("keeps a history answer workspace A asked for out of workspace B", async () => {
    const A_VISIBLE_BEFORE_SWITCH = "A_CONTROL wrote the A plan";
    const A_STALE = "A_STALE answered after the switch";
    const B_ONLY = "B_ONLY wrote the B note";
    const heldA = deferred<TimelinePage>();
    let selected = WORKSPACE.workspaceId;
    let holdA = false;
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listHistory = vi.fn(async () => {
      if (selected === OTHER_WORKSPACE.workspaceId) {
        return historyPage([historyMoment("m-b", B_ONLY)], "main", OTHER_WORKSPACE.workspaceId);
      }
      return holdA ? heldA.promise : historyPage([historyMoment("m-a", A_VISIBLE_BEFORE_SWITCH)]);
    });
    const shell = (workspace: Workspace) => (
      <DesktopWorkspaceShell
        key={workspace.workspaceId}
        workspace={workspace}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />
    );
    vi.stubGlobal("dohcDesktop", bridge);
    const user = userEvent.setup();
    const view = render(shell(WORKSPACE));

    await user.click(screen.getByTestId("activity-history"));
    expect(await screen.findByText(A_VISIBLE_BEFORE_SWITCH)).toBeTruthy();

    holdA = true;
    const readsBeforeHold = bridge.listHistory.mock.calls.length;
    act(() => {
      bridge.emitWorkspaceActivity();
    });
    await waitFor(() =>
      expect(bridge.listHistory.mock.calls.length).toBeGreaterThan(readsBeforeHold),
    );
    const heldRead = bridge.listHistory.mock.calls.length;
    expect(bridge.listHistory).toHaveBeenNthCalledWith(
      heldRead,
      expect.objectContaining({ workspaceId: WORKSPACE.workspaceId }),
    );

    // Switch to B the way DesktopRoot does, and wait for B's own history.
    selected = OTHER_WORKSPACE.workspaceId;
    view.rerender(shell(OTHER_WORKSPACE));
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    await user.click(screen.getByTestId("activity-history"));
    expect(await screen.findByText(B_ONLY)).toBeTruthy();
    expect(screen.queryByText(A_VISIBLE_BEFORE_SWITCH)).toBeNull();

    await act(async () => {
      heldA.resolve(historyPage([historyMoment("m-a-stale", A_STALE)]));
      await heldA.promise;
    });
    await act(async () => {});

    expect(screen.queryByText(A_STALE)).toBeNull();
    expect(screen.queryByText(A_VISIBLE_BEFORE_SWITCH)).toBeNull();
    expect(screen.getByText(B_ONLY)).toBeTruthy();
    expect(screen.getAllByTestId("engine-moment-open")).toHaveLength(1);
  });

  it("never paints the version the user left over the one they switched to", async () => {
    const first = deferred<TimelinePage>();
    const staleRefresh = deferred<TimelinePage>();
    const stalePage = deferred<TimelinePage>();
    let failSwitchRefresh!: (error: Error) => void;
    const switchRefresh = new Promise<never>((_resolve, reject) => {
      failSwitchRefresh = reject;
    });
    const responses: Promise<TimelinePage>[] = [
      first.promise,
      staleRefresh.promise,
      stalePage.promise,
      switchRefresh,
    ];
    let issued = 0;
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listHistory = vi.fn(() => responses[issued++]!);
    let switched = false;
    bridge.listWorkspaceVersions = vi.fn(async () => ({
      versions: [
        {
          id: "main",
          name: "Main",
          kind: "main" as const,
          createdAtMs: 0,
          canMergeIntoMain: false,
        },
        {
          id: "draft-1",
          name: "Draft",
          kind: "named" as const,
          createdAtMs: 1,
          canMergeIntoMain: true,
        },
      ],
      activeVersionId: switched ? "main" : "draft-1",
      ...historyPageFields,
    }));
    bridge.switchWorkspaceVersion = vi.fn(async () => {
      switched = true;
      return { activeVersionId: "main", ...historyPageFields, changedFileCount: 0 };
    });
    const user = userEvent.setup();
    renderShell(bridge);

    await user.click(screen.getByTestId("activity-history"));
    await waitFor(() => expect(bridge.listHistory).toHaveBeenCalledTimes(1));
    await act(async () => {
      first.resolve({
        ...historyPage([historyMoment("m-first", "Wrote the note in the draft")], "draft-1"),
        nextCursor: timelineCursor(1),
      });
      await first.promise;
    });
    expect(await screen.findByText("Wrote the note in the draft")).toBeTruthy();

    act(() => {
      bridge.emitWorkspaceActivity();
    });
    await waitFor(() => expect(bridge.listHistory).toHaveBeenCalledTimes(2));
    await user.click(screen.getByTestId("engine-history-load-more"));
    await waitFor(() => expect(bridge.listHistory).toHaveBeenCalledTimes(3));

    // Switch back to Main. Its own refresh fails, so nothing newer ever
    // answers — exactly when the stale answers would win.
    await user.click(await screen.findByTestId("version-menu-button"));
    const mainItem = (await screen.findAllByTestId("version-item")).find(
      (item) => item.dataset.versionId === "main",
    );
    await user.click(mainItem!);
    await waitFor(() => expect(bridge.switchWorkspaceVersion).toHaveBeenCalled());
    await waitFor(() => expect(bridge.listHistory).toHaveBeenCalledTimes(4));
    await act(async () => {
      failSwitchRefresh(new Error("history failed"));
      await Promise.resolve();
    });

    await act(async () => {
      staleRefresh.resolve(
        historyPage([historyMoment("m-stale", "Edited the note in the draft")], "draft-1"),
      );
      await staleRefresh.promise;
    });
    await act(async () => {
      stalePage.resolve(
        historyPage([historyMoment("m-stale-page", "Started the draft")], "draft-1"),
      );
      await stalePage.promise;
    });

    expect(screen.queryByText("Edited the note in the draft")).toBeNull();
    expect(screen.queryByText("Started the draft")).toBeNull();
  });

  // The reverse path, end to end. Separating the lanes took one away: a
  // sibling that fails while the page succeeds renders the timeline, and the
  // timeline hides History's Try again — so the only control that could reach
  // this read is the one on the banner. It has to work, not just be there.
  it("asks the failed lane again from the banner", async () => {
    const syncingStatus = { ...SYNC_STATUS, state: "syncing" as const };
    let nextStatus: typeof SYNC_STATUS | typeof syncingStatus = SYNC_STATUS;
    let failNextRead = false;
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listHistory = vi.fn(async () => historyPage([historyMoment("m-1", "Wrote the plan")]));
    bridge.getSyncStatus = vi.fn(() => {
      if (failNextRead) {
        failNextRead = false;
        return Promise.reject(new Error("sync status failed"));
      }
      return Promise.resolve(nextStatus);
    });
    const user = userEvent.setup();
    renderShell(bridge);

    const treeRows = await screen.findAllByTestId("tree-row");
    await user.click(treeRows.find((row) => row.dataset.path === "a.md")!);
    await screen.findByTestId("tab-a.md");
    await user.click(screen.getByTestId("activity-history"));
    expect(await screen.findByText("Wrote the plan")).toBeTruthy();

    failNextRead = true;
    act(() => {
      bridge.emitWorkspaceActivity();
    });
    await waitFor(() => expect(failNextRead).toBe(false));

    const banner = await screen.findByTestId("workspace-shell-error");
    expect(banner.textContent).toContain("dohc could not refresh sync status.");
    expect(screen.queryByTestId("history-load-failed")).toBeNull();
    expect(screen.getByText("Wrote the plan")).toBeTruthy();

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    await waitFor(() =>
      expect(screen.getAllByRole("region", { name: /Editor group/ })).toHaveLength(2),
    );
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
      "dohc could not refresh sync status.",
    );
    expect(screen.getByTestId("workspace-shell-error-retry")).toBeTruthy();

    nextStatus = syncingStatus;
    await user.click(screen.getByTestId("workspace-shell-error-retry"));

    await waitFor(() => expect(screen.getByTestId("sync-status").dataset.state).toBe("syncing"));
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
  });
});
