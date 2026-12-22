// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../../ipc/bridgeContract";
import type { RelayShareTarget } from "../RelayShareDialog";
import { WorkspaceSessionProvider, useWorkspaceSession } from "../workspace/workspaceSession";
import { useShareAfterSetup } from "./useShareAfterSetup";

const readLayout = vi.hoisted(() => vi.fn());
vi.mock("../canvas/canvasStore", () => ({ readLayout }));

const id = "11111111-2222-4333-8444-555555555555";
const target: RelayShareTarget = {
  kind: "paths",
  paths: [`canvas-${id}`],
  label: "Print fair",
  canvas: { id },
};
const account: CloudStatusResult = { connected: true, settled: true, sessionKey: "owner" };
const ready = { ...account, workspaceSynced: true, workspaceSyncConnected: true };

function setup(inline = false) {
  let workspaceId = "ws";
  let setupOpen = !inline;
  let share = inline ? target : undefined;
  const setDialog = vi.fn();
  const showWarningNotice = vi.fn();
  const refreshFiles = vi.fn();
  const reportShellError = vi.fn();
  const hook = renderHook(
    (status: CloudStatusResult) =>
      useShareAfterSetup({
        workspaceId,
        session: useWorkspaceSession(),
        stopped: { current: false },
        status,
        share,
        setupOpen,
        shareView: false,
        setDialog,
        refreshFiles,
        reportShellError,
        showWarningNotice,
      }),
    {
      initialProps: inline ? { connected: false, settled: true, workspaceSynced: true } : account,
      wrapper: ({ children }: { children: ReactNode }) => (
        <WorkspaceSessionProvider workspaceId={workspaceId}>{children}</WorkspaceSessionProvider>
      ),
    },
  );
  if (!inline) act(() => hook.result.current.startSetup(target));
  return {
    ...hook,
    setDialog,
    showWarningNotice,
    refreshFiles,
    reportShellError,
    closeShare: () => {
      share = undefined;
      hook.rerender(ready);
    },
    showSetup: (open: boolean) => {
      setupOpen = open;
      hook.rerender(ready);
    },
    switchWorkspace: () => {
      workspaceId = "other-home";
      hook.rerender(ready);
    },
  };
}

afterEach(() => {
  cleanup();
  readLayout.mockReset();
});

it("returns to the same canvas only after this account syncs the home", async () => {
  readLayout.mockResolvedValue({ layout: { id, title: "New name" } });
  const { rerender, setDialog } = setup();
  rerender({ ...ready, workspaceSyncConnected: false });
  rerender({ ...ready, settled: false });
  expect(readLayout).not.toHaveBeenCalled();
  rerender(ready);
  await waitFor(() =>
    expect(setDialog).toHaveBeenCalledWith("share", { ...target, label: "New name" }),
  );
  expect(readLayout).toHaveBeenCalledWith("ws", id);
});

it("does not reopen a deleted canvas whose folder still exists", async () => {
  readLayout.mockResolvedValue({ layout: { id, title: "Print fair", deleted: true } });
  const { rerender, setDialog, showWarningNotice } = setup();
  rerender(ready);
  await waitFor(() => expect(showWarningNotice).toHaveBeenCalledOnce());
  expect(setDialog).not.toHaveBeenCalledWith("share", expect.anything());
});

it("keeps Settings open on Disconnect and retires the return even if the owner signs back in", () => {
  const { rerender, setDialog, showWarningNotice } = setup();
  rerender({ connected: false, settled: true });
  rerender(ready);
  expect(setDialog).not.toHaveBeenCalled();
  expect(showWarningNotice).not.toHaveBeenCalled();
  expect(readLayout).not.toHaveBeenCalled();
});

it("rechecks an existing synced canvas after inline sign-in before showing invitations", async () => {
  const read = Promise.withResolvers<{ layout: { title: string } }>();
  readLayout.mockReturnValue(read.promise);
  const { rerender, setDialog, result } = setup(true);
  rerender(ready);
  expect(result.current.checkingCanvas).toBe(true);
  expect(readLayout).toHaveBeenCalledWith("ws", id);
  await act(async () => read.resolve({ layout: { title: "Renamed" } }));
  expect(setDialog).toHaveBeenCalledWith("share", { ...target, label: "Renamed" });
});

it("closes Share if the canvas was deleted while signing in", async () => {
  readLayout.mockResolvedValue({ layout: { id, deleted: true } });
  const { rerender, setDialog, showWarningNotice } = setup(true);
  rerender(ready);
  await waitFor(() => expect(showWarningNotice).toHaveBeenCalledOnce());
  expect(setDialog).toHaveBeenCalledWith("share", null);
});

it("drops the inline canvas check when Share closes", async () => {
  const read = Promise.withResolvers<{ layout: { title: string } }>();
  readLayout.mockReturnValue(read.promise);
  const { rerender, setDialog, closeShare } = setup(true);
  rerender(ready);
  expect(readLayout).toHaveBeenCalledOnce();
  closeShare();
  await act(async () => read.resolve({ layout: { title: "Renamed" } }));
  expect(setDialog).not.toHaveBeenCalled();
});

it.each([true, false])(
  "checks a missing canvas against the latest listing (cached %s)",
  async (cached) => {
    readLayout.mockRejectedValue(new Error("read failed"));
    const { rerender, refreshFiles, reportShellError, showWarningNotice } = setup();
    refreshFiles.mockResolvedValue({ files: [], cached, visibility: { status: "ready" } });
    rerender(ready);
    await waitFor(() =>
      expect(cached ? reportShellError : showWarningNotice).toHaveBeenCalledOnce(),
    );
    expect(refreshFiles).toHaveBeenCalledOnce();
    expect(cached ? showWarningNotice : reportShellError).not.toHaveBeenCalled();
  },
);

it.each(["cancel", "account switch", "home switch", "leaving and reopening Sync"])(
  "ignores a late canvas read after %s",
  async (action) => {
    const read = Promise.withResolvers<{ layout: { id: string; title: string } }>();
    readLayout.mockReturnValue(read.promise);
    const { result, rerender, setDialog, switchWorkspace, showSetup } = setup();
    rerender(ready);
    expect(readLayout).toHaveBeenCalledOnce();
    if (action === "cancel") act(() => result.current.cancel());
    else if (action === "home switch") switchWorkspace();
    else if (action === "leaving and reopening Sync") {
      showSetup(false);
      showSetup(true);
    } else rerender({ ...ready, sessionKey: "other" });
    await act(async () => {
      read.resolve({ layout: { id, title: "Print fair" } });
    });
    expect(setDialog).not.toHaveBeenCalledWith("share", expect.anything());
    expect(readLayout).toHaveBeenCalledOnce();
  },
);
