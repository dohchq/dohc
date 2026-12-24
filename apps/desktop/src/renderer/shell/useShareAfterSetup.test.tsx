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

function setup() {
  const setDialog = vi.fn();
  const refreshFiles = vi.fn();
  const reportShellError = vi.fn();
  const showWarningNotice = vi.fn();
  const hook = renderHook(
    (status: CloudStatusResult) =>
      useShareAfterSetup({
        workspaceId: "ws",
        session: useWorkspaceSession(),
        stopped: { current: false },
        status,
        share: undefined,
        setupOpen: true,
        shareView: false,
        setDialog,
        refreshFiles,
        reportShellError,
        showWarningNotice,
      }),
    {
      initialProps: account,
      wrapper: ({ children }: { children: ReactNode }) => (
        <WorkspaceSessionProvider workspaceId="ws">{children}</WorkspaceSessionProvider>
      ),
    },
  );
  act(() => hook.result.current.startSetup(target));
  return { rerender: hook.rerender, setDialog };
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

it("ignores a late canvas read after account switch", async () => {
  const read = Promise.withResolvers<{ layout: { id: string; title: string } }>();
  readLayout.mockReturnValue(read.promise);
  const { rerender, setDialog } = setup();
  rerender(ready);
  expect(readLayout).toHaveBeenCalledOnce();
  rerender({ ...ready, sessionKey: "other" });
  await act(async () => {
    read.resolve({ layout: { id, title: "Print fair" } });
  });
  expect(setDialog).not.toHaveBeenCalledWith("share", expect.anything());
  expect(readLayout).toHaveBeenCalledOnce();
});
