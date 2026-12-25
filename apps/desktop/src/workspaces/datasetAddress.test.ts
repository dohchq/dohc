import { expect, it, vi } from "vitest";
import { describeApprovedDataset, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  addressDatasets,
  resolveDatasetAddress,
  invalidateDatasetAddresses,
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
