// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../ipc/bridgeContract";
import { useShareMounts } from "./useShareMounts";

afterEach(cleanup);

it("keeps newer mount props when an older registry reload resolves", async () => {
  const mounts: NonNullable<WorkspaceSummary["shareMounts"]> = [
    { shareId: "share-1", label: "alex", granterEmail: null },
  ];
  const oldRegistry: WorkspaceSummary[] = [
    {
      workspaceId: "ws-1",
      rootPath: "C:/workspace",
      kind: "personal",
      mode: "local-first",
      shareMounts: mounts,
    },
  ];
  let resolve!: (registry: WorkspaceSummary[]) => void;
  const pending = new Promise<WorkspaceSummary[]>((done) => {
    resolve = done;
  });
  const refreshWorkspaceRegistry = vi.fn().mockReturnValue(pending);
  const onExplorerPathsChanged = vi.fn();
  const refreshFiles = vi.fn().mockResolvedValue(undefined);
  const reportShellError = vi.fn();
  const showSuccessNotice = vi.fn();
  const reportShellFailure = vi.fn();
  const clearIdentity = vi.fn();
  const { result, rerender } = renderHook(
    ({ shareMounts }) =>
      useShareMounts(
        "ws-1",
        shareMounts,
        refreshWorkspaceRegistry,
        onExplorerPathsChanged,
        refreshFiles,
        reportShellError,
        showSuccessNotice,
        reportShellFailure,
        clearIdentity,
        vi.fn(),
      ),
    { initialProps: { shareMounts: mounts } },
  );

  act(() => result.current.onMountsChanged());
  expect(refreshWorkspaceRegistry).toHaveBeenCalledTimes(1);
  rerender({ shareMounts: [] });
  expect(result.current.mountCount).toBe(0);
  expect(onExplorerPathsChanged).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolve(oldRegistry);
    await pending;
  });
  expect(result.current.mountCount).toBe(0);
  rerender({ shareMounts: [] });
  expect(onExplorerPathsChanged).toHaveBeenCalledTimes(1);
  expect(reportShellError).not.toHaveBeenCalled();
});

function mountRows() {
  const reportShellError = vi.fn();
  const showSuccessNotice = vi.fn();
  const reportShellFailure = vi.fn();
  const clearIdentity = vi.fn();
  const clearKind = vi.fn();
  const mounts = [
    { shareId: "share-1", label: "alex", granterEmail: null },
    { shareId: "share-2", label: "kim", granterEmail: null },
  ];
  const registry = vi.fn().mockResolvedValue([]);
  const onPathsChanged = vi.fn();
  const refreshFiles = vi.fn().mockResolvedValue(undefined);
  const hook = renderHook(
    ({ shareMounts }) =>
      useShareMounts(
        "ws-1",
        shareMounts,
        registry,
        onPathsChanged,
        refreshFiles,
        reportShellError,
        showSuccessNotice,
        reportShellFailure,
        clearIdentity,
        clearKind,
      ),
    { initialProps: { shareMounts: mounts } },
  );
  return {
    ...hook,
    mounts,
    reportShellError,
    showSuccessNotice,
    reportShellFailure,
    clearIdentity,
    clearKind,
  };
}

const refused = {
  shareId: "share-1",
  label: "alex",
  status: "failed",
  changedPaths: 0,
  errorKind: "collision-record",
};
const kimUpdated = { shareId: "share-2", label: "kim", status: "updated", changedPaths: 1 };

it("lets only the newest refresh write a share's rows", async () => {
  let finishOlder!: (value: unknown) => void;
  const refresh = vi
    .fn()
    .mockReturnValueOnce(
      new Promise((done) => {
        finishOlder = done;
      }),
    )
    .mockResolvedValueOnce({
      results: [{ ...refused, status: "unchanged", errorKind: undefined }, kimUpdated],
    });
  vi.stubGlobal("dohcDesktop", { refreshShareMounts: refresh });
  const { result, reportShellFailure, clearIdentity } = mountRows();

  let older!: Promise<void>;
  act(() => {
    older = result.current.refreshShareMounts();
  });
  await act(async () => {
    await result.current.refreshShareMounts();
  });
  expect(clearIdentity).toHaveBeenCalledWith("share-mount-collision-record:share-1");

  await act(async () => {
    finishOlder({ results: [refused, kimUpdated] });
    await older;
  });
  expect(reportShellFailure).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it("keeps one result while its inputs and mounts stay the same", () => {
  vi.stubGlobal("dohcDesktop", {});
  const { result, rerender, mounts } = mountRows();
  const first = result.current;
  rerender({ shareMounts: mounts });
  expect(result.current).toBe(first);
  vi.unstubAllGlobals();
});
