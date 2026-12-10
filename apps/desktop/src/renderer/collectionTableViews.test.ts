import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseTableViews,
  readTableViews,
  tableViewsPath,
  writeTableViews,
} from "./collectionTableViews";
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
it("rejects source files for another Collection and duplicate view identities", () => {
  expect(() => parseTableViews(JSON.stringify(document), id(3), id(2))).toThrow(/do not match/);
  const view = {
    viewId: id(5),
    name: "Pending",
    kind: "table",
    search: "",
    filters: [],
    sort: null,
  };
  expect(() =>
    parseTableViews(JSON.stringify({ ...document, views: [view, view] }), id(1), id(2)),
  ).toThrow(/do not match/);
});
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

describe("writeTableIcon", () => {
  it("creates collection-views exclusively when writing views from a missing snapshot", async () => {
    const signal = new AbortController().signal;
    backend.createWorkspaceFile.mockResolvedValueOnce({ path: tableViewsPath(id(1), id(2)) });
    backend.readWorkspaceText.mockResolvedValueOnce({
      text: `${JSON.stringify(document, null, 2)}\n`,
      contentHash: "h-new",
      truncated: false,
    });
    await writeTableViews("w", { document, contentHash: null }, document, signal);
    expect(backend.createWorkspaceFile).toHaveBeenCalledWith(
      expect.objectContaining({
        relativePath: tableViewsPath(id(1), id(2)),
        exclusive: true,
      }),
    );
  });
});
