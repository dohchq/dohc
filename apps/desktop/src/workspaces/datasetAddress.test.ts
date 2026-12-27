import { expect, it, vi } from "vitest";
import { describeApprovedDataset } from "@dohc/security-contract/dataset";
import { collectionFiles } from "../testing/collectionFiles";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  addressDatasets,
  datasetPathOf,
  resolveDatasetAddress,
  invalidateDatasetAddresses,
} from "./datasetAddress";

const { files, revision } = collectionFiles("data", 1);
const descriptor = files["data/dataset.json"]!;
const signal = new AbortController().signal;

it("shares a listing while letting each caller cancel independently", async () => {
  const { files, revision } = collectionFiles("shared", 2);
  const adapter = sourceCaptureAdapter(new Map(Object.entries(files)));
  const list = vi.spyOn(adapter, "listTextFileMetadata");
  const controller = new AbortController();
  const first = resolveDatasetAddress(adapter, "w", "shared/dataset.json", controller.signal);
  const second = resolveDatasetAddress(adapter, "w", "shared/dataset.json", signal);
  controller.abort(new Error("Workspace changed"));
  await expect(first).rejects.toBe(controller.signal.reason);
  await expect(second).resolves.toBe(revision.datasetId);
  expect(list).toHaveBeenCalledOnce();
});

it("only returns a unique path from the current authorized listing", async () => {
  const sources = new Map([
    ["data/dataset.json", descriptor],
    ["copy/dataset.json", descriptor],
    ["third/dataset.json", descriptor],
    ["bad/dataset.json", "{}"],
  ]);
  const adapter = sourceCaptureAdapter(sources);
  const lookup = () => datasetPathOf(adapter, "w", revision.datasetId, signal);
  expect(await lookup()).toBeNull();
  sources.delete("copy/dataset.json");
  sources.delete("third/dataset.json");
  invalidateDatasetAddresses({ workspaceId: "w" });
  expect(await lookup()).toBe("data/dataset.json");
  expect(await datasetPathOf(adapter, "w", "missing", signal)).toBeNull();
  const other = sourceCaptureAdapter(new Map());
  expect(await datasetPathOf(other, "w", revision.datasetId, signal)).toBeNull();
  sources.clear();
  invalidateDatasetAddresses({ workspaceId: "w" });
  expect(await lookup()).toBeNull();
});

it("retries a superseded listing and honors each lookup's cancellation", async () => {
  const adapter = sourceCaptureAdapter(new Map([["data/dataset.json", descriptor]]));
  const list = vi.spyOn(adapter, "listTextFileMetadata").mockResolvedValueOnce([]);
  const controller = new AbortController();
  const canceled = datasetPathOf(adapter, "w", revision.datasetId, controller.signal);
  const pending = datasetPathOf(adapter, "w", revision.datasetId, signal);
  controller.abort(new Error("Workspace changed"));
  invalidateDatasetAddresses({ workspaceId: "w" });
  await expect(canceled).rejects.toBe(controller.signal.reason);
  await expect(pending).resolves.toBe("data/dataset.json");
  expect(list).toHaveBeenCalledTimes(2);
});

it("keeps the replacement catalog when a superseded read fails", async () => {
  const adapter = sourceCaptureAdapter(new Map([["data/dataset.json", descriptor]]));
  const failure = new Error("Listing failed");
  const list = vi.spyOn(adapter, "listTextFileMetadata").mockRejectedValueOnce(failure);
  const lookup = () => datasetPathOf(adapter, "w", revision.datasetId, signal);
  const pending = lookup();
  invalidateDatasetAddresses({ workspaceId: "w" });
  const replacement = lookup();
  await expect(pending).rejects.toBe(failure);
  expect(await replacement).toBe("data/dataset.json");
  expect(await lookup()).toBe("data/dataset.json");
  expect(list).toHaveBeenCalledTimes(2);
});

it("rejects unknown, invalid, and cross-workspace source captures", async () => {
  const adapter = sourceCaptureAdapter(
    new Map([
      ["data/dataset.json", descriptor],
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
    revision.datasetId,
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
    ["data/dataset.json", descriptor],
    ["other/dataset.json", collectionFiles("other", 9).files["other/dataset.json"]!],
  ]);
  const adapter = sourceCaptureAdapter(sources);
  const description = describeApprovedDataset(revision, revision.definition.operations);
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
  expect(approvedFolder).toHaveBeenCalledWith(revision.datasetId);
  sources.delete("data/dataset.json");
  sources.set("elsewhere/dataset.json", '{ "datasetId": ');
  expect(await list()).toEqual([]);
  approvedFolder.mockRejectedValueOnce(new Error("The server didn't answer."));
  sources.set("data/dataset.json", '{ "datasetId": ');
  expect(await list()).toEqual([]);
  sources.set("data/dataset.json", descriptor);
  expect(await list()).toEqual([available]);
  sources.set("copy/dataset.json", descriptor);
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
