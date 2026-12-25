import { describe, expect, it, vi } from "vitest";
import type { RegistryEntry } from "./registryStore";
import { createWorkspaceRetrievalReader } from "./workspaceRetrieval";

function ownerWorkspace(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    workspaceId: "ws-owner",
    name: "Owner",
    rootPath: "/tmp/owner",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as RegistryEntry;
}

describe("createWorkspaceRetrievalReader", () => {
  it("refuses standalone received shares before touching the adapter or channel sync", async () => {
    const withAdapter = vi.fn();
    const syncWorkspaceSharedChannels = vi.fn();
    const reader = createWorkspaceRetrievalReader({
      withAdapter,
      syncWorkspaceSharedChannels,
    });

    await expect(
      reader.search(
        ownerWorkspace({ shareView: { shareId: "sh-1" } as RegistryEntry["shareView"] }),
        { query: "tokyo" },
      ),
    ).rejects.toThrow("Only the original workspace supports workspace search.");
    expect(withAdapter).not.toHaveBeenCalled();
    expect(syncWorkspaceSharedChannels).not.toHaveBeenCalled();
  });
});
