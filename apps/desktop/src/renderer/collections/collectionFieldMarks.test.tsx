// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ListCollectionFieldMarksPayload,
  ListCollectionFieldMarksResult,
} from "../../ipc/bridgeContract";
import {
  CollectionFieldMarksProvider,
  useCollectionFieldMarks,
  useDatasetFieldMarks,
} from "./collectionFieldMarks";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubBridge(
  answer: (payload: ListCollectionFieldMarksPayload) => Promise<ListCollectionFieldMarksResult>,
) {
  const listeners: Array<(event: { workspaceId: string }) => void> = [];
  const listCollectionFieldMarks = vi.fn(answer);
  vi.stubGlobal("dohcDesktop", {
    listCollectionFieldMarks,
    onCollectionAutomationsChanged: (listener: (event: { workspaceId: string }) => void) => {
      listeners.push(listener);
      return () => undefined;
    },
  });
  return {
    listCollectionFieldMarks,
    changed: (workspaceId: string) => {
      for (const listener of listeners) listener({ workspaceId });
    },
  };
}

function wrapperFor(workspace: { id: string }) {
  return ({ children }: { children: ReactNode }) => (
    <CollectionFieldMarksProvider workspaceId={workspace.id}>
      {children}
    </CollectionFieldMarksProvider>
  );
}

it("never shows one workspace's marks in another, and asks nothing for null", async () => {
  const answers: Array<() => void> = [];
  const bridge = stubBridge(
    ({ workspaceId }) =>
      new Promise<ListCollectionFieldMarksResult>((resolve) =>
        answers.push(() => resolve({ marks: [{ field: "Done", automations: [workspaceId] }] })),
      ),
  );
  const workspace = { id: "ws-1" };
  const { result, rerender } = renderHook(
    ({ path }: { path: string | null }) => useCollectionFieldMarks(path),
    {
      initialProps: { path: "Tasks" as string | null },
      wrapper: ({ children }: { children: ReactNode }) => (
        <CollectionFieldMarksProvider workspaceId={workspace.id}>
          {children}
        </CollectionFieldMarksProvider>
      ),
    },
  );
  workspace.id = "ws-2";
  rerender({ path: "Tasks" });
  await act(async () => {
    for (const answer of answers.splice(0)) answer();
  });
  expect([...result.current]).toEqual([["Done", ["ws-2"]]]);

  const reads = bridge.listCollectionFieldMarks.mock.calls.length;
  rerender({ path: null });
  expect(result.current.size).toBe(0);
  expect(bridge.listCollectionFieldMarks).toHaveBeenCalledTimes(reads);
});

it("reads one dataset table's marks by the dataset's id and the table's name, apart from a folder of the same name", async () => {
  const bridge = stubBridge(async (payload) => ({
    marks: [
      {
        field: "Status",
        automations: [
          "datasetId" in payload ? `${payload.datasetId} ${payload.table}` : payload.collectionPath,
        ],
      },
    ],
  }));
  const { result } = renderHook(
    () =>
      [useDatasetFieldMarks("dataset-1", "Invoices"), useCollectionFieldMarks("Invoices")] as const,
    {
      wrapper: wrapperFor({ id: "ws-1" }),
    },
  );
  await act(async () => undefined);
  expect(bridge.listCollectionFieldMarks.mock.calls.map(([payload]) => payload)).toEqual([
    { workspaceId: "ws-1", datasetId: "dataset-1", table: "Invoices" },
    { workspaceId: "ws-1", collectionPath: "Invoices" },
  ]);
  expect([...result.current[0]]).toEqual([["Status", ["dataset-1 Invoices"]]]);
  expect([...result.current[1]]).toEqual([["Status", ["Invoices"]]]);
});
