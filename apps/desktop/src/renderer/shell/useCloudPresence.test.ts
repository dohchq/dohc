// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../../ipc/bridgeContract";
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
