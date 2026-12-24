import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCollectionChanges } from "./offlineCollectionReplay";

const originalBridge = (globalThis as { window?: { dohcDesktop?: unknown } }).window;

afterEach(() => {
  if (originalBridge === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalBridge;
  }
});

describe("checkCollectionChanges", () => {
  it("asks about these keys and passes on only what the server said", async () => {
    const answer = { serverOnline: true, otherEpoch: ["b"], gone: ["c"] };
    const readOfflineCollectionWrites = vi.fn(async () => ({ writes: [], ...answer }));
    (globalThis as { window?: unknown }).window = {
      dohcDesktop: { readOfflineCollectionWrites },
    };
    const input = { workspaceId: "w", datasetId: "d", tableId: "t", account: "A" };
    await expect(checkCollectionChanges(input, ["a", "b", "c"])).resolves.toEqual(answer);
    expect(readOfflineCollectionWrites).toHaveBeenCalledWith({
      ...input,
      verifyKeys: ["a", "b", "c"],
    });
  });

  it("fails when nobody can answer, so the caller never takes it for a yes", async () => {
    const readOfflineCollectionWrites = vi.fn(async () => Promise.reject(Error("closed")));
    (globalThis as { window?: unknown }).window = {
      dohcDesktop: { readOfflineCollectionWrites },
    };
    const input = { workspaceId: "w", datasetId: "d", tableId: "t", account: "A" };
    await expect(checkCollectionChanges(input, ["a"])).rejects.toThrow("closed");
  });
});
