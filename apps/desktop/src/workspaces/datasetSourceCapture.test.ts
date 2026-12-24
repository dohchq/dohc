import { expect, it, vi } from "vitest";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { flushDatasetSourceCapture } from "./datasetSourceCapture";

const held = {
  workspaceId: "ws",
  sourceVersionId: "main",
  objectId: "object",
  path: "sources/note.md",
  observedSha256: "digest",
  observedSize: 4,
  reason: "ydoc-resolution-not-representable" as const,
  observedAtMs: 1,
  attemptCount: 1,
  retryRequested: false,
};
function fixture() {
  const result: Awaited<ReturnType<VersionedLiveAdapter["flushCapture"]>> = {
    running: true,
    settled: true,
    degraded: false,
    heldFiles: [held],
    deferredWrites: [],
  };
  return {
    result,
    adapter: {
      reconcileCapture: vi.fn(async () => result),
      flushCapture: vi.fn(async () => result),
    },
    signal: new AbortController().signal,
  };
}

it("refuses a just-written source held by the final flush", async () => {
  const f = fixture();
  f.adapter.reconcileCapture.mockResolvedValueOnce({ ...f.result, settled: false, heldFiles: [] });
  await expect(flushDatasetSourceCapture(f.adapter, f.signal, [held.path])).rejects.toThrow(
    held.path,
  );
  expect(f.adapter.flushCapture).toHaveBeenCalledOnce();
});

it("refuses a requested outside write still waiting after reconcile", async () => {
  const f = fixture();
  Object.assign(f.result, { deferredWrites: ["sources/waiting.md"] });
  await expect(
    flushDatasetSourceCapture(f.adapter, f.signal, ["sources/waiting.md"]),
  ).rejects.toThrow("sources/waiting.md");
});
