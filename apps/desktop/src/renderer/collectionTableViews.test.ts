import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { beforeEach, expect, it, vi } from "vitest";
import { validateTableView } from "../collectionTableViews";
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
it("opens a saved view on a hidden related list only with keys its read could take", () => {
  const field = (n: number, type: string, more = {}) => ({
    fieldId: id(n),
    name: `Field ${n}`,
    type,
    required: false,
    unique: false,
    ...more,
  });
  const relation = (n: number) => ({
    relation: { datasetId: id(1), tableId: id(3), fieldId: id(n), many: false },
  });
  const dataset = {
    datasetId: id(1),
    tables: [
      {
        tableId: id(2),
        fields: [
          field(4, "relation", relation(7)),
          field(5, "relation", relation(8)),
          field(6, "relation"),
        ],
      },
      { tableId: id(3), fields: [field(7, "text"), field(8, "number")] },
    ],
    operations: [{ tableId: id(2), kind: "read", readOnly: true, fieldIds: [id(4), id(5), id(6)] }],
  } as unknown as DatasetDescription;
  const open = (n: number, value: string | number) => () =>
    validateTableView(
      {
        viewId: id(9),
        name: "Mine",
        kind: "table",
        search: "",
        sort: null,
        filters: [{ fieldId: id(n), value }],
      },
      dataset,
      id(2),
    );
  expect(open(4, "")).not.toThrow();
  expect(open(5, "")).toThrow("Choose a valid filter for Field 5.");
  expect(open(6, "")).toThrow("Choose a valid filter for Field 6.");
  expect(open(6, "7")).not.toThrow();
});
