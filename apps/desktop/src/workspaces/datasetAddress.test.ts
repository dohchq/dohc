import { expect, it, vi } from "vitest";
import { describeApprovedDataset, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  addressDatasets,
  uniqueDatasetPaths,
  datasetPathOf,
  resolveDatasetAddress,
  invalidateDatasetAddresses,
  unclaimedDatasetFolders,
} from "./datasetAddress";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Equipment",
  schemaPath: "data/schema.sql",
  operationsPath: "data/actions.js",
  tables: [
    {
      tableId: id(2),
      name: "Equipment",
      sqlName: "equipment",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", type: "text", sqlColumn: "id", required: true, unique: true },
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      tableId: id(2),
      name: "list",
      label: "List",
      kind: "read",
      readOnly: true,
      access: "owner",
      fieldIds: [id(3)],
    },
  ],
};
const signal = new AbortController().signal;

it("keeps unique list addresses when a different list has two descriptors", async () => {
  const adapter = sourceCaptureAdapter(
    new Map([
      ["one/dataset.json", JSON.stringify(definition)],
      ["two/dataset.json", JSON.stringify(definition)],
      ["other/dataset.json", JSON.stringify({ ...definition, datasetId: id(5) })],
    ]),
    { workspaceId: "queues" },
  );
  const paths = await uniqueDatasetPaths(adapter, "queues", signal);
  expect(paths.get(id(1))).toBeNull();
  expect(paths.get(id(5))).toBe("other/dataset.json");
});

it("reads the Collection catalog again when it changes during a path lookup", async () => {
  const adapter = sourceCaptureAdapter(
    new Map([["data/dataset.json", JSON.stringify(definition)]]),
    {
      workspaceId: "moving",
    },
  );
  const list = adapter.listTextFileMetadata.bind(adapter);
  const read = Promise.withResolvers<void>();
  vi.spyOn(adapter, "listTextFileMetadata").mockImplementation(async (args) => {
    const files = await list(args);
    await read.promise;
    return files;
  });
  const lookup = datasetPathOf(adapter, "moving", id(1), signal);
  // The engine's open event arrives while the first read is still waiting.
  invalidateDatasetAddresses({ workspaceId: "moving" });
  read.resolve();
  await expect(lookup).resolves.toBe("data/dataset.json");
  expect(adapter.listTextFileMetadata).toHaveBeenCalledTimes(2);
});

it("rejects unknown, invalid, and cross-workspace source captures", async () => {
  const adapter = sourceCaptureAdapter(
    new Map([
      ["data/dataset.json", JSON.stringify(definition)],
      ["bad/dataset.json", "{}"],
    ]),
  );
  for (const path of ["unknown/dataset.json", "bad/dataset.json"])
    await expect(resolveDatasetAddress(adapter, "w", path, signal)).rejects.toThrow(
      `Collection reference broken: ${path}`,
    );
  await expect(
    resolveDatasetAddress(adapter, "other", "data/dataset.json", signal),
  ).rejects.toThrow();
  for (const path of [
    id(1),
    "data",
    "/data/dataset.json",
    "../data/dataset.json",
    "data/../dataset.json",
    ".dohc/dataset.json",
    "data\\dataset.json",
  ]) {
    await expect(resolveDatasetAddress(adapter, "w", path, signal)).rejects.toThrow(
      "relative dataset.json path",
    );
  }
});

it("excludes live documents before capture even when their content hash is cached", async () => {
  const sources = new Map([
    ["plain/dataset.json", JSON.stringify({ datasetId: id(70) })],
    ["live/dataset.json", JSON.stringify({ datasetId: id(71) })],
  ]);
  const adapter = sourceCaptureAdapter(sources);
  await resolveDatasetAddress(adapter, "w", "live/dataset.json", signal);
  invalidateDatasetAddresses({ workspaceId: "w" });
  const list = adapter.listTextFileMetadata.bind(adapter);
  vi.spyOn(adapter, "listTextFileMetadata").mockImplementation(async (input) =>
    (await list(input)).map((file) => ({ ...file, hasYdocMarker: file.path.startsWith("live/") })),
  );
  const capture = vi.spyOn(adapter, "captureSourceMetadata");
  sources.set("plain/dataset.json", JSON.stringify({ datasetId: id(72) }));
  await expect(resolveDatasetAddress(adapter, "w", "plain/dataset.json", signal)).resolves.toBe(
    id(72),
  );
  await expect(resolveDatasetAddress(adapter, "w", "live/dataset.json", signal)).rejects.toThrow(
    "Collection reference broken",
  );
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0]![0].paths).toEqual(["plain/dataset.json"]);
});

it("leaves out a Collection whose dataset.json is gone, keeps one whose file can't be read, and lists it again once the file is back", async () => {
  const sources = new Map([
    ["data/dataset.json", JSON.stringify(definition)],
    ["other/dataset.json", JSON.stringify({ datasetId: id(9) })],
  ]);
  const adapter = sourceCaptureAdapter(sources);
  const description = describeApprovedDataset(
    describeDatasetRevision({
      definition,
      revision: 1,
      schemaSql: "schema",
      operationSource: "actions",
    }),
    definition.operations,
  );
  const approvedFolder = vi.fn(async (_datasetId: string) => "data");
  const list = () => {
    invalidateDatasetAddresses({ workspaceId: "w" });
    return addressDatasets(adapter, "w", [description], signal, approvedFolder);
  };
  const available = {
    ...description,
    datasetPath: "data/dataset.json",
    datasetAddressStatus: "available",
  };
  expect(await list()).toEqual([available]);
  sources.delete("data/dataset.json");
  expect(await list()).toEqual([]);
  // With every dataset.json readable, nothing in the workspace can be its unreadable file.
  expect(approvedFolder).not.toHaveBeenCalled();
  sources.set("data/dataset.json", '{ "datasetId": ');
  expect(await list()).toEqual([
    {
      ...description,
      datasetPath: null,
      datasetAddressStatus: "unreadable",
      datasetPaths: ["data/dataset.json"],
    },
  ]);
  expect(approvedFolder).toHaveBeenCalledWith(id(1));
  sources.delete("data/dataset.json");
  sources.set("elsewhere/dataset.json", '{ "datasetId": ');
  expect(await list()).toEqual([]);
  approvedFolder.mockRejectedValueOnce(new Error("The server didn't answer."));
  sources.set("data/dataset.json", '{ "datasetId": ');
  expect(await list()).toEqual([]);
  sources.set("data/dataset.json", JSON.stringify(definition));
  expect(await list()).toEqual([available]);
  sources.set("copy/dataset.json", JSON.stringify(definition));
  expect(await list()).toEqual([
    {
      ...description,
      datasetPath: null,
      datasetAddressStatus: "ambiguous",
      datasetPaths: ["copy/dataset.json", "data/dataset.json"],
    },
  ]);
  // A share's list has no approved folder to check, so it keeps the Collection and says it's missing.
  sources.delete("copy/dataset.json");
  sources.delete("data/dataset.json");
  invalidateDatasetAddresses({ workspaceId: "w" });
  expect(await addressDatasets(adapter, "w", [description], signal)).toEqual([
    { ...description, datasetPath: null, datasetAddressStatus: "missing" },
  ]);
});

it("names the folders whose dataset.json names a Collection the store no longer keeps, and opens no store when no file names one", async () => {
  const sources = new Map([
    ["data/dataset.json", JSON.stringify(definition)],
    ["gone/dataset.json", JSON.stringify({ datasetId: id(9) })],
    ["dataset.json", JSON.stringify({ datasetId: id(8) })],
    ["draft/dataset.json", '{ "datasetId": '],
    ["gone/notes.md", "# Notes"],
  ]);
  const adapter = sourceCaptureAdapter(sources);
  const kept = vi.fn(async () => [id(1)]);
  const listed = async () => true;
  invalidateDatasetAddresses({ workspaceId: "w" });
  expect((await unclaimedDatasetFolders(adapter, "w", signal, { listed, kept })).sort()).toEqual([
    "",
    "gone",
  ]);
  sources.delete("gone/dataset.json");
  sources.delete("dataset.json");
  sources.delete("data/dataset.json");
  invalidateDatasetAddresses({ workspaceId: "w" });
  kept.mockClear();
  // A dataset.json that can't be read names nothing, so its folder keeps today's rule.
  expect(await unclaimedDatasetFolders(adapter, "w", signal, { listed, kept })).toEqual([]);
  expect(kept).not.toHaveBeenCalled();
});

it("keeps cached dataset addresses across content-only edits to unrelated files", async () => {
  const sources = new Map([["data/dataset.json", JSON.stringify(definition)]]);
  const adapter = sourceCaptureAdapter(sources);
  const list = vi.spyOn(adapter, "listTextFileMetadata");
  invalidateDatasetAddresses({ workspaceId: "w" });

  await expect(resolveDatasetAddress(adapter, "w", "data/dataset.json", signal)).resolves.toBe(
    id(1),
  );
  expect(list).toHaveBeenCalledTimes(1);

  // Content-only edit to a canvas marker or note does not change dataset.json discovery.
  invalidateDatasetAddresses({
    workspaceId: "w",
    paths: ["canvas-1/canvas.dohc.json", "notes/today.md"],
    pathSetChanged: false,
  });
  await expect(resolveDatasetAddress(adapter, "w", "data/dataset.json", signal)).resolves.toBe(
    id(1),
  );
  expect(list).toHaveBeenCalledTimes(1);

  // A dataset.json edit (including Windows casing/separators) invalidates.
  invalidateDatasetAddresses(
    {
      workspaceId: "w",
      paths: ["data\\Dataset.JSON"],
      pathSetChanged: false,
    },
    "win32",
  );
  await expect(resolveDatasetAddress(adapter, "w", "data/dataset.json", signal)).resolves.toBe(
    id(1),
  );
  expect(list).toHaveBeenCalledTimes(2);

  // Visibility policy changes and path-set mutations still invalidate conservatively.
  invalidateDatasetAddresses({
    workspaceId: "w",
    paths: [".dohc/visibility.toml"],
    pathSetChanged: false,
  });
  await expect(resolveDatasetAddress(adapter, "w", "data/dataset.json", signal)).resolves.toBe(
    id(1),
  );
  expect(list).toHaveBeenCalledTimes(3);

  invalidateDatasetAddresses({
    workspaceId: "w",
    paths: ["notes/new.md"],
    pathSetChanged: true,
  });
  await expect(resolveDatasetAddress(adapter, "w", "data/dataset.json", signal)).resolves.toBe(
    id(1),
  );
  expect(list).toHaveBeenCalledTimes(4);
});
