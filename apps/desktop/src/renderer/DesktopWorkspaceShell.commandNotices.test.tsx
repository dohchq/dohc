// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_USER_SETTINGS } from "../settings/userSettings";
import { deferred } from "../testing/deferred";
import type { Workspace } from "./DesktopWorkspaceShell";
import {
  DesktopWorkspaceShell,
  OTHER_WORKSPACE,
  STORED_STATE,
  WORKSPACE,
  makeBridge,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";
import "./DesktopWorkspaceShell.testSupport";

const settingsAt = (zoomLevel: number) => ({
  settings: {
    ...DEFAULT_USER_SETTINGS,
    appearance: { ...DEFAULT_USER_SETTINGS.appearance, zoomLevel },
  },
  source: "stored" as const,
});

async function shellAt() {
  const bridge = makeBridge(Promise.resolve(STORED_STATE));
  vi.stubGlobal("dohcDesktop", bridge);
  const shell = (workspace: Workspace, zoomLevel = 0) => (
    <DesktopWorkspaceShell
      key={workspace.workspaceId}
      workspace={workspace}
      workspaces={[WORKSPACE, OTHER_WORKSPACE]}
      {...shellBootstrapProps(bridge)}
      userSettings={settingsAt(zoomLevel)}
      onSwitchWorkspace={() => {}}
    />
  );
  const view = render(shell(WORKSPACE));
  await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
  const user = userEvent.setup();
  const saved = (zoomLevel: number) => view.rerender(shell(WORKSPACE, zoomLevel));
  return {
    bridge,
    user,
    saved,
    rerender: (workspace: Workspace) => view.rerender(shell(workspace)),
    zoomAt: (before: number, after: number) => {
      saved(before);
      bridge.stepWindowZoom.mockResolvedValueOnce(settingsAt(after));
    },
    run: async (label: string) => {
      act(() => bridge.emitMenuCommand("command-palette"));
      await user.type(await screen.findByRole("combobox", { name: "Command" }), label);
      await user.keyboard("{Enter}");
    },
  };
}

async function noticeRows(user: ReturnType<typeof userEvent.setup>) {
  if (!screen.queryByTestId("notice-center"))
    await user.click(screen.getByTestId("notice-center-toggle"));
  return within(await screen.findByTestId("notice-center"));
}

describe("recent palette commands", () => {
  it("lists the commands the palette ran first, newest first, the next time it opens", async () => {
    const { bridge, run, user, zoomAt } = await shellAt();
    zoomAt(0, 1);
    await run("Zoom in");
    zoomAt(1, 0);
    await run("Zoom out");
    await waitFor(() => expect(bridge.stepWindowZoom).toHaveBeenCalledTimes(2));

    act(() => bridge.emitMenuCommand("command-palette"));
    const results = await screen.findByRole("listbox", { name: "Results" });
    expect([...results.children].slice(0, 3).map((row) => row.textContent)).toEqual([
      "Recent",
      expect.stringContaining("Zoom out"),
      expect.stringContaining("Zoom in"),
    ]);
    await user.keyboard("{Escape}");
  });
});

describe("palette commands with no visible result", () => {
  it("says when a zoom step changed nothing, and a zoom change from anywhere takes it back", async () => {
    const { bridge, run, saved, zoomAt } = await shellAt();
    zoomAt(0, 1);
    await run("Zoom in");
    await waitFor(() => expect(bridge.stepWindowZoom).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/^Zoom is/)).toBeNull();

    zoomAt(1, 1);
    await run("Zoom in");
    await waitFor(() => expect(bridge.stepWindowZoom).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/^Zoom is/)).toBeNull();

    zoomAt(5, 5);
    await run("Zoom in");
    expect(await screen.findByText("Zoom is already 249%, the largest it goes.")).toBeTruthy();
    saved(5);
    expect(screen.getByText("Zoom is already 249%, the largest it goes.")).toBeTruthy();
    saved(4);
    await waitFor(() => expect(screen.queryByText(/^Zoom is/)).toBeNull());

    zoomAt(-5, -5);
    await run("Zoom out");
    expect(await screen.findByText("Zoom is already 40%, the smallest it goes.")).toBeTruthy();

    zoomAt(0, 0);
    await run("Reset zoom");
    expect(await screen.findByText("Zoom is already 100%.")).toBeTruthy();
  });

  it("keeps a zoom failure through a save that leaves the zoom alone, and a zoom change takes it back", async () => {
    const { bridge, run, saved, user } = await shellAt();
    saved(2);
    bridge.stepWindowZoom.mockRejectedValueOnce(new Error("The settings file is locked."));
    await run("Zoom in");
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      "The settings file is locked.",
    );
    saved(2);
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain("locked");
    saved(3);
    await waitFor(() => expect(screen.queryByTestId("workspace-shell-error")).toBeNull());
    const rows = await noticeRows(user);
    expect(rows.queryByText(/settings file is locked/)).toBeNull();
  });

  it("says where an export went, from the palette and the File menu, and a cancel keeps a failure that a saved path replaces", async () => {
    const { bridge, run, user } = await shellAt();
    await run("Export workspace as ZIP");
    expect(await screen.findByText("Exported to /tmp/workspace.zip.")).toBeTruthy();

    bridge.exportWorkspaceZip.mockRejectedValueOnce(new Error("The disk is full."));
    act(() => bridge.emitMenuCommand("export-workspace"));
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      "The disk is full.",
    );

    bridge.exportWorkspaceZip.mockResolvedValueOnce({ path: null } as never);
    act(() => bridge.emitMenuCommand("export-workspace"));
    await waitFor(() => expect(bridge.exportWorkspaceZip).toHaveBeenCalledTimes(3));
    expect((await noticeRows(user)).getByText(/The disk is full/)).toBeTruthy();

    bridge.exportWorkspaceZip.mockResolvedValueOnce({ path: null } as never);
    await user.click((await noticeRows(user)).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridge.exportWorkspaceZip).toHaveBeenCalledTimes(4));
    const rows = await noticeRows(user);
    await waitFor(() =>
      expect((rows.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(rows.getByText(/The disk is full/)).toBeTruthy();

    bridge.exportWorkspaceZip.mockResolvedValueOnce({ path: "/tmp/second.zip" });
    act(() => bridge.emitMenuCommand("export-workspace"));
    expect(await rows.findByText("Exported to /tmp/second.zip.")).toBeTruthy();
    expect(rows.queryByText(/The disk is full/)).toBeNull();
    expect(rows.getByText("Exported to /tmp/workspace.zip.")).toBeTruthy();
  });

  it("says nothing in the next workspace when an export ends after a switch", async () => {
    const { bridge, rerender, run } = await shellAt();
    const held = deferred<{ path: string }>();
    bridge.exportWorkspaceZip.mockReturnValueOnce(held.promise);
    await run("Export workspace as ZIP");
    await waitFor(() => expect(bridge.exportWorkspaceZip).toHaveBeenCalledTimes(1));
    rerender(OTHER_WORKSPACE);
    await act(async () => held.resolve({ path: "/tmp/workspace.zip" }));
    expect(screen.queryByText(/^Exported to/)).toBeNull();
  });
});
