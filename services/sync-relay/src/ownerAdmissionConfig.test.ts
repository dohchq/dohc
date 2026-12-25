import { expect, it, vi } from "vitest";
import { OwnerKnownRefusals } from "@dohc/workspace-engine-client/owner-ydoc-drainer";
import { startOwnerAdmission } from "./ownerAdmissionConfig.js";

it("resumes a bounded workspace scan and aborts the active pass on close", async () => {
  vi.useFakeTimers();
  const unavailable = new AbortController(),
    calls: string[] = [];
  const workspaceDocs = new Map([
    ["a", ["a1", "a2"]],
    ["b", ["b1"]],
  ]);
  const storage = {
    unavailable: unavailable.signal,
    createLiveCommittedDeliveryStore: () => ({
      nextOwnerDocument(workspaceId: string, after: string) {
        const objectId = workspaceDocs.get(workspaceId)!.find((id) => id > after);
        return objectId
          ? { workspaceId, mainVersionId: "main", objectId, lineageClaimId: "a".repeat(64) }
          : undefined;
      },
    }),
  };
  let held: AbortSignal | undefined;
  const config = {
    admission: {
      trustedAccount: (accountId: string) => ({ accountId, name: "Owner name" }),
      workspaceIds: new Set(["a", "b"]),
      maxEntriesPerDrain: 1,
      maxBytesPerDrain: 1000,
      refusals: new OwnerKnownRefusals(),
      validate: vi.fn(),
    },
    maxDocumentsPerPass: 2,
    pollIntervalMs: 100,
    passDeadlineMs: 30_000,
  };
  const runner = startOwnerAdmission({
    config,
    storage: storage as never,
    history: {} as never,
    onError: vi.fn(),
    control: {
      settle: async (doc, signal) => {
        calls.push(doc.objectId);
        if (calls.length > 3) {
          held = signal;
          await new Promise<void>((_, reject) =>
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
          );
        }
        return {} as never;
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["a1", "a2"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(["a1", "a2", "b1"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(held?.aborted).toBe(false);
    const closed = runner.close();
    expect(held?.aborted).toBe(true);
    await closed;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(4);
  } finally {
    await runner.close();
    vi.useRealTimers();
  }
});
