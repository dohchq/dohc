// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../../ipc/bridgeContract";
import { ipcWireError } from "../../ipc/errorWords";
import { deferred } from "../../testing/deferred";
import { useCloudPresence } from "./useCloudPresence";

const bridgeMock = {
  cloudStatus: vi.fn<(payload: { workspaceId: string }) => Promise<CloudStatusResult>>(),
  onCloudSessionChanged: vi.fn<(listener: () => void) => () => void>(),
};
const onStatusUnavailable = vi.fn<(retry: () => void) => void>();

vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
});

afterEach(cleanup);

it("answers for the workspace on screen, not the one the window just left", async () => {
  const pending = deferred<CloudStatusResult>();
  bridgeMock.cloudStatus.mockImplementation(async (payload) =>
    payload.workspaceId === "ws-synced"
      ? { connected: true, settled: true, workspaceSynced: true }
      : await pending.promise,
  );

  const { result, rerender } = renderHook(
    ({ workspaceId }) => useCloudPresence(workspaceId, onStatusUnavailable, true),
    { initialProps: { workspaceId: "ws-synced" } },
  );
  await waitFor(() => expect(result.current.workspaceSynced).toBe(true));

  rerender({ workspaceId: "ws-local" });
  expect(result.current.workspaceSynced).toBe(false);
});

it("settles a stopped window's refresh without offering a retry", async () => {
  const { result } = renderHook(() => useCloudPresence("ws-1", onStatusUnavailable, true));
  await waitFor(() => expect(result.current.cloudStatus).not.toBeNull());
  bridgeMock.cloudStatus.mockRejectedValueOnce(ipcWireError(new Error("inactive"), "read"));
  await act(async () => {
    expect(await result.current.refreshCloudStatus()).toBeNull();
  });
  expect(result.current.cloudStatusUnreadable).toBe(false);
  expect(onStatusUnavailable).not.toHaveBeenCalled();
});

it("reports a failed read and retries the current workspace", async () => {
  bridgeMock.cloudStatus
    .mockRejectedValueOnce(new Error("engine unavailable"))
    .mockResolvedValue({ connected: true, settled: true, workspaceSynced: true });
  const { result } = renderHook(() => useCloudPresence("ws-1", onStatusUnavailable, true));
  await waitFor(() => expect(onStatusUnavailable).toHaveBeenCalledTimes(1));
  expect(result.current.cloudStatusUnreadable).toBe(true);
  expect(result.current.workspaceSynced).toBe(false);
  await act(async () => onStatusUnavailable.mock.calls[0]![0]());
  await waitFor(() => expect(result.current.workspaceSynced).toBe(true));
  expect(bridgeMock.cloudStatus).toHaveBeenNthCalledWith(2, { workspaceId: "ws-1" });
});

it("ignores stale failures and retires retry actions on workspace switch", async () => {
  const pending = deferred<CloudStatusResult>();
  bridgeMock.cloudStatus
    .mockRejectedValueOnce(new Error("old failure"))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ connected: true, settled: true, workspaceSynced: true });
  const { rerender } = renderHook(
    ({ workspaceId }) => useCloudPresence(workspaceId, onStatusUnavailable, true),
    { initialProps: { workspaceId: "ws-a" } },
  );
  await waitFor(() => expect(onStatusUnavailable).toHaveBeenCalledTimes(1));
  const retry = onStatusUnavailable.mock.calls[0]![0];
  rerender({ workspaceId: "ws-b" });
  rerender({ workspaceId: "ws-c" });
  await act(async () => pending.reject(new Error("late failure")));
  retry();
  expect(onStatusUnavailable).toHaveBeenCalledTimes(1);
  expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(3);
});

it("does not read cloud status before workspace admission", async () => {
  const { result, rerender } = renderHook(
    ({ ready }) => useCloudPresence("workspace", onStatusUnavailable, ready),
    { initialProps: { ready: false } },
  );
  expect(bridgeMock.cloudStatus).not.toHaveBeenCalled();
  result.current.refreshCloudStatus();
  expect(bridgeMock.cloudStatus).not.toHaveBeenCalled();
  await act(async () => {
    rerender({ ready: true });
  });
  expect(bridgeMock.cloudStatus).toHaveBeenCalledExactlyOnceWith({ workspaceId: "workspace" });
});

it("resolves an in-flight refresh with a superseding session-change refresh, and settles null on workspace switch", async () => {
  let onSessionChanged: (() => void) | null = null;
  bridgeMock.onCloudSessionChanged.mockImplementation((listener) => {
    onSessionChanged = listener;
    return () => {
      onSessionChanged = null;
    };
  });
  const slowFirst = deferred<CloudStatusResult>();
  const fastSessionRefresh = deferred<CloudStatusResult>();
  const switchedPending = deferred<CloudStatusResult>();
  bridgeMock.cloudStatus
    .mockResolvedValueOnce({ connected: false, settled: true, workspaceSynced: false })
    .mockReturnValueOnce(slowFirst.promise)
    .mockReturnValueOnce(fastSessionRefresh.promise)
    .mockReturnValueOnce(switchedPending.promise)
    .mockResolvedValue({ connected: true, settled: true, workspaceSynced: true });

  const { result, rerender } = renderHook(
    ({ workspaceId }) => useCloudPresence(workspaceId, onStatusUnavailable, true),
    { initialProps: { workspaceId: "ws-1" } },
  );
  await waitFor(() => expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(1));

  let firstResult: CloudStatusResult | null | undefined;
  act(() => {
    void result.current.refreshCloudStatus().then((status) => {
      firstResult = status;
    });
    onSessionChanged?.();
  });

  const synced: CloudStatusResult = {
    connected: true,
    settled: true,
    workspaceSynced: true,
    workspaceSyncConnected: true,
  };
  await act(async () => {
    fastSessionRefresh.resolve(synced);
    await fastSessionRefresh.promise;
  });
  expect(firstResult).toEqual(synced);

  await act(async () => {
    slowFirst.resolve({ connected: false, settled: true, workspaceSynced: false });
    await slowFirst.promise;
  });
  expect(result.current.workspaceSynced).toBe(true);

  let switchedResult: CloudStatusResult | null | undefined;
  act(() => {
    void result.current.refreshCloudStatus().then((status) => {
      switchedResult = status;
    });
  });
  await act(async () => {
    rerender({ workspaceId: "ws-2" });
  });
  expect(switchedResult).toBeNull();
});
