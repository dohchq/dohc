// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ListCollectionFieldMarksPayload,
  ListCollectionFieldMarksResult,
} from "../../ipc/bridgeContract";
import { CollectionFieldMarksProvider, useCollectionFieldMarks } from "./collectionFieldMarks";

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
