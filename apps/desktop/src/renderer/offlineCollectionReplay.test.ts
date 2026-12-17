import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyOfflineCollectionReplay } from "./offlineCollectionReplay";

const originalBridge = (globalThis as { window?: { dohcDesktop?: unknown } }).window;

afterEach(() => {
  if (originalBridge === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalBridge;
  }
});

describe("verifyOfflineCollectionReplay", () => {
  it("returns the real serverOnline and hostEpochMismatch flags and honors abort", async () => {
    const readOfflineCollectionWrites = vi.fn();
    (globalThis as { window?: unknown }).window = {
      dohcDesktop: { readOfflineCollectionWrites },
    };
    const input = { workspaceId: "w", datasetId: "d", tableId: "t" };

    readOfflineCollectionWrites.mockResolvedValueOnce({
      writes: [],
      hostEpochMismatch: false,
      serverOnline: true,
    });
    const active = new AbortController();
    await expect(verifyOfflineCollectionReplay(input, active.signal)).resolves.toEqual({
      hostEpochMismatch: false,
      serverOnline: true,
    });
    expect(readOfflineCollectionWrites).toHaveBeenCalledWith({ ...input, verifyServer: true });

    readOfflineCollectionWrites.mockResolvedValueOnce({
      writes: [],
      hostEpochMismatch: true,
      serverOnline: true,
    });
    await expect(verifyOfflineCollectionReplay(input, active.signal)).resolves.toEqual({
      hostEpochMismatch: true,
      serverOnline: true,
    });

    active.abort();
    await expect(verifyOfflineCollectionReplay(input, active.signal)).resolves.toEqual({
      hostEpochMismatch: false,
      serverOnline: false,
    });
  });
});
