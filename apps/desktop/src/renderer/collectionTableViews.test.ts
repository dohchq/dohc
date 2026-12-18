import { beforeEach, expect, it, vi } from "vitest";
import { readTableViews, writeTableViews } from "./collectionTableViews";
const backend = vi.hoisted(() => ({
  readWorkspaceText: vi.fn(),
  listWorkspaceFiles: vi.fn(),
  createWorkspaceFile: vi.fn(),
  writeWorkspaceText: vi.fn(),
}));
vi.mock("./bridge", () => ({ bridge: () => backend }));
beforeEach(() => {
  for (const mock of Object.values(backend)) mock.mockReset();
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const document = { formatVersion: 1 as const, datasetId: id(1), tableId: id(2), views: [] };
it("reads a missing view file without creating it and never overwrites a changed source", async () => {
  backend.readWorkspaceText.mockRejectedValueOnce(Error("missing"));
  backend.listWorkspaceFiles.mockResolvedValueOnce({ files: [] });
  const signal = new AbortController().signal,
    snapshot = await readTableViews("w", id(1), id(2), signal);
  expect(snapshot).toEqual({ document, contentHash: null });
  expect(backend.createWorkspaceFile).not.toHaveBeenCalled();
  backend.writeWorkspaceText.mockResolvedValueOnce({
    status: "conflict",
    currentContentHash: "b".repeat(64),
  });
  await expect(
    writeTableViews("w", { ...snapshot, contentHash: "a".repeat(64) }, document, signal),
  ).rejects.toThrow(/changed elsewhere/);
  expect(backend.writeWorkspaceText).toHaveBeenCalledWith(
    expect.objectContaining({ expectedContentHash: "a".repeat(64) }),
  );
});
