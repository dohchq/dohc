// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetResult } from "@dohc/cli/dataset";
import { deferred } from "../../testing/deferred";
import { readCollectionsRefusal } from "../../ipc/errorWords";
import { useCollectionFolders } from "./useCollectionFolders";

const page: DatasetResult = {
  kind: "list",
  datasets: [
    {
      datasetId: "00000000-0000-4000-8000-000000000001",
      datasetPath: "remote/dataset.json",
      name: "Remote",
      revision: 1,
      revisionSha256: "a".repeat(64),
      tables: [],
      operations: [],
    },
  ],
  nextCursor: "next-page",
};
function setup() {
  const dataset = vi.fn(async (): Promise<DatasetResult> => page);
  vi.stubGlobal("dohcDesktop", {
    dataset,
    listCollections: vi.fn(async () => ({ collections: [{ path: "local" }] })),
  });
  const hook = renderHook(({ ended }) => useCollectionFolders("share", true, true, true, ended), {
    initialProps: { ended: false },
  });
  return { ...hook, dataset };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("clears remote Collections and pagination after access ends while retaining local Collections", async () => {
  const { result, rerender } = setup();
  await act(async () => result.current.refreshDatasets());
  expect(result.current.datasets).toEqual(page.datasets);
  expect(result.current.nextDataset).toBe("next-page");
  expect(result.current.collectionFolders.has("local")).toBe(true);
  rerender({ ended: true });
  expect(result.current.datasets).toEqual([]);
  expect(result.current.nextDataset).toBeNull();
  expect(result.current.collectionFolders.has("local")).toBe(true);
  rerender({ ended: false });
  expect(result.current.datasets).toEqual([]);
});

it.each(["refresh", "load more"])(
  "discards an old %s response across end and restoration",
  async (action) => {
    const { result, rerender, dataset } = setup();
    if (action === "load more") await act(async () => result.current.refreshDatasets());
    const read = deferred<DatasetResult>();
    dataset.mockReturnValueOnce(read.promise);
    let pending!: Promise<void>;
    act(() => {
      pending =
        action === "refresh" ? result.current.refreshDatasets() : result.current.loadMoreDatasets();
    });
    rerender({ ended: true });
    rerender({ ended: false });
    await act(async () => {
      read.resolve(page);
      await pending;
    });
    expect(result.current.datasets).toEqual([]);
    expect(result.current.nextDataset).toBeNull();
  },
);

it("keeps a refusal to list the Collections here as the list's state, and reports nothing else that way", async () => {
  const { result, dataset } = setup();
  const words =
    "These Collections are on Laptop. Open this workspace there to use them, or to move them to a server.";
  dataset.mockResolvedValueOnce({
    kind: "collections-refused",
    refusal: { kind: "elsewhere", words, computer: "Laptop" },
  });
  await act(async () => result.current.refreshDatasets());
  expect(result.current.collectionsRefusal).toEqual({
    kind: "elsewhere",
    words,
    computer: "Laptop",
  });
  expect(result.current.datasets).toEqual([]);
  await act(async () => result.current.refreshDatasets());
  expect(result.current.collectionsRefusal).toBeNull();
  expect(result.current.datasets).toEqual(page.datasets);
  dataset.mockRejectedValueOnce(
    new Error("Error invoking remote method 'desktop:dataset': Error: Collection storage is full."),
  );
  await expect(act(async () => result.current.refreshDatasets())).rejects.toThrow(
    "Collection storage is full.",
  );
  expect(result.current.collectionsRefusal).toBeNull();
});

it("keeps a list main refused because no computer keeps the Collections as the list's state, and reports a later page it refused (#3016)", async () => {
  const { result, dataset } = setup();
  const refusal = {
    kind: "unclaimed",
    words:
      "dohc doesn't know which computer keeps this workspace's Collections. To keep them on this computer, choose Use this computer in dohc.",
  } as const;
  dataset.mockResolvedValueOnce({ kind: "collections-refused", refusal });
  await act(async () => result.current.refreshDatasets());
  expect(result.current.collectionsRefusal).toEqual(refusal);
  expect(result.current.datasets).toEqual([]);
  await act(async () => result.current.refreshDatasets());
  expect(result.current.collectionsRefusal).toBeNull();
  dataset.mockResolvedValueOnce({ kind: "collections-refused", refusal });
  let failure: unknown = null;
  await act(async () => {
    await result.current.loadMoreDatasets().catch((error: unknown) => {
      failure = error;
    });
  });
  expect(readCollectionsRefusal(failure)).toEqual(refusal);
  expect(result.current.collectionsRefusal).toBeNull();
  expect(result.current.datasets).toEqual(page.datasets);
});

it("drops a list that answers after the window changed workspaces", async () => {
  const dataset = vi.fn(async (): Promise<DatasetResult> => page);
  vi.stubGlobal("dohcDesktop", {
    dataset,
    listCollections: vi.fn(async () => ({ collections: [] })),
  });
  const { result, rerender } = renderHook(
    ({ workspaceId }) => useCollectionFolders(workspaceId, true, false),
    { initialProps: { workspaceId: "first" } },
  );
  const read = deferred<DatasetResult>();
  dataset.mockReturnValueOnce(read.promise);
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.refreshDatasets();
  });
  rerender({ workspaceId: "second" });
  await act(async () => {
    read.resolve(page);
    await pending;
  });
  expect(result.current.datasets).toEqual([]);
});

it("reports no failure for a list read a newer one replaced, so the newer list stays shown", async () => {
  const dataset = vi.fn(async (): Promise<DatasetResult> => page);
  vi.stubGlobal("dohcDesktop", {
    dataset,
    listCollections: vi.fn(async () => ({ collections: [] })),
  });
  const { result } = renderHook(() => useCollectionFolders("first", true, false));
  const older = deferred<DatasetResult>();
  dataset.mockReturnValueOnce(older.promise);
  let first!: Promise<void>;
  act(() => {
    first = result.current.refreshDatasets();
  });
  await act(() => result.current.refreshDatasets());
  await act(async () => {
    older.reject(Error("timed out"));
    await expect(first).resolves.toBeUndefined();
  });
  expect(result.current.datasets).toEqual(page.datasets);
});

it("marks a folder just made a Collection at once, and drops an older list that lacks it", async () => {
  const older = deferred<{ collections: { path: string }[]; unclaimedDatasetFolders: string[] }>();
  const listCollections = vi.fn(() => older.promise);
  vi.stubGlobal("dohcDesktop", { listCollections });
  const { result } = renderHook(() => useCollectionFolders("own", true, false));
  expect(listCollections).toHaveBeenCalledTimes(1);
  act(() => result.current.adoptCollectionFolder("trips"));
  expect(result.current.collectionFolders.has("trips")).toBe(true);
  await act(async () => older.resolve({ collections: [], unclaimedDatasetFolders: [] }));
  expect(result.current.collectionFolders.has("trips")).toBe(true);
});
