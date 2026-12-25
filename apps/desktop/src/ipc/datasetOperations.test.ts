import type { DatasetResult } from "@dohc/cli/dataset";
import { expect, it, vi } from "vitest";
import { datasetOperations } from "./datasetOperations";
import { registerOperations, type OperationBoundary } from "./operationTable";

function fixture() {
  const listeners = new Map<
    string,
    (event: { sender: string }, payload: unknown) => Promise<unknown>
  >();
  const handler = vi.fn(async (): Promise<Extract<DatasetResult, { kind: "list" }>> => ({
    kind: "list",
    datasets: [],
    nextCursor: null,
  }));
  const boundary = {
    handle(channel, listener) {
      listeners.set(channel, listener);
    },
    assertTrustedSender(event) {
      if (event.sender === "untrusted") throw new Error("Untrusted IPC sender.");
    },
    withActiveWorkspace: vi.fn(async () => {
      throw new Error("Unexpected outer workspace operation.");
    }),
  } satisfies OperationBoundary<{ sender: string }, never>;
  const keep = vi.fn(async () => ({ kept: true }));
  const readOfflineCollectionWrites = vi.fn(async () => ({
    writes: [],
    serverOnline: false,
    otherEpoch: [],
    gone: [],
  }));
  const saveOfflineCollectionWrites = vi.fn(async () => ({ notKept: [], gone: [] }));
  const letGoOfListChanges = vi.fn(() => undefined);
  registerOperations(boundary, datasetOperations, {
    letGoOfListChanges,
    dataset: handler,
    keepCollectionsHere: keep,
    readOfflineCollectionWrites,
    saveOfflineCollectionWrites,
  });
  const invoke = (event: { sender: string }, payload: unknown) =>
    listeners.get(datasetOperations.dataset.channel)!(event, payload);
  const keepHere = (event: { sender: string }, payload: unknown) =>
    listeners.get(datasetOperations.keepCollectionsHere.channel)!(event, payload);
  const letGo = (event: { sender: string }, payload: unknown) =>
    listeners.get(datasetOperations.letGoOfListChanges.channel)!(event, payload);
  return { handler, keep, boundary, invoke, keepHere, letGo, letGoOfListChanges };
}

it("refuses an untrusted sender before parsing or calling the dataset handler", async () => {
  const f = fixture();
  for (const payload of [null, { action: "list", workspaceId: "workspace" }]) {
    await expect(f.invoke({ sender: "untrusted" }, payload)).rejects.toThrow(
      "Untrusted IPC sender.",
    );
  }
  expect(f.handler).not.toHaveBeenCalled();
  expect(f.boundary.withActiveWorkspace).not.toHaveBeenCalled();
});

it("keeps a workspace's Collections here only inside the sender's open workspace", async () => {
  const f = fixture();
  await expect(f.keepHere({ sender: "untrusted" }, { workspaceId: "workspace" })).rejects.toThrow(
    "Untrusted IPC sender.",
  );
  await expect(f.keepHere({ sender: "window" }, { workspaceId: "workspace" })).rejects.toThrow(
    "Unexpected outer workspace operation.",
  );
  expect(f.boundary.withActiveWorkspace).toHaveBeenCalledWith(
    { sender: "window" },
    "workspace",
    "Open this workspace to keep its Collections on this computer.",
    expect.any(Function),
  );
  expect(f.keep).not.toHaveBeenCalled();
});

it("hears which list changes a window is done with from any of dohc's own windows, and answers nothing", async () => {
  const f = fixture(),
    keys = [crypto.randomUUID()];
  await expect(f.letGo({ sender: "untrusted" }, { keys })).rejects.toThrow("Untrusted IPC sender.");
  const many = Array.from({ length: 5001 }, () => keys[0]!);
  for (const payload of [{ keys: [] }, { keys: ["x"] }, { keys: many }, { keys, extra: 1 }])
    await expect(f.letGo({ sender: "window" }, payload)).rejects.toThrow();
  expect(f.letGoOfListChanges).not.toHaveBeenCalled();
  expect(await f.letGo({ sender: "window" }, { keys })).toBeUndefined();
  expect(f.letGoOfListChanges).toHaveBeenCalledOnce();
  expect(f.boundary.withActiveWorkspace).not.toHaveBeenCalled();
});
