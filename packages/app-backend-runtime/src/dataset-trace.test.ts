import { expect, it } from "vitest";
import { createDatasetTraceBuffer, traceSuccess } from "./dataset-trace.js";

it("bounds retained traces across the host and makes room when a Collection is cleared", () => {
  const traces = createDatasetTraceBuffer();
  const entry = traceSuccess("read", "owner", performance.now(), 0);
  const scopes = Array.from({ length: 1_024 }, (_, i) => ({
    workspaceId: `workspace-${i}`,
    datasetId: "first",
  }));
  for (const scope of scopes) traces.record(scope, entry);
  const first = scopes[0]!;
  const overflow = { ...first, workspaceId: "overflow" };
  traces.record(overflow, entry);
  expect(traces.list(overflow)).toEqual([]);
  expect(scopes.filter((scope) => traces.list(scope).length)).toHaveLength(1_024);

  const replacement = { ...first, datasetId: "replacement" };
  traces.record(replacement, entry);
  expect(traces.list(replacement)).toEqual([entry]);
  expect(traces.list(first)).toEqual([]);
  expect(traces.list(scopes[1]!)).toEqual([entry]);
  traces.clear(replacement);
  traces.record(overflow, entry);
  expect(traces.list(overflow)).toEqual([entry]);
  expect(traces.list(replacement)).toEqual([]);
});

it("evicts the oldest Collection trace when a single workspace exceeds 256 traced Collections", () => {
  const traces = createDatasetTraceBuffer();
  const entry = traceSuccess("read", "owner", performance.now(), 0);
  for (let i = 0; i < 256; i++) {
    traces.record({ workspaceId: "ws-1", datasetId: `col-${i}` }, entry);
  }
  traces.record({ workspaceId: "ws-1", datasetId: "col-256" }, entry);
  expect(traces.list({ workspaceId: "ws-1", datasetId: "col-0" })).toEqual([]);
  expect(traces.list({ workspaceId: "ws-1", datasetId: "col-1" })).toEqual([entry]);
  expect(traces.list({ workspaceId: "ws-1", datasetId: "col-256" })).toEqual([entry]);
});

it("discards traces for operations that complete after their Collection is cleared", () => {
  const traces = createDatasetTraceBuffer();
  const scope = { workspaceId: "workspace", datasetId: "collection" };
  const old = traces.start(scope);
  traces.clear(scope);
  const current = traces.start(scope);
  old(traceSuccess("old", "owner", performance.now(), 0));
  current(traceSuccess("current", "owner", performance.now(), 0));
  expect(traces.list(scope)).toMatchObject([{ operation: "current" }]);
});
