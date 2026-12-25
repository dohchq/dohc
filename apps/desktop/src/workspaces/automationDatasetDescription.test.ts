import { expect, it, vi } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { describeAutomationDataset } from "./automationDatasetDescription";

function fixture() {
  const operation = {
    workspace: { workspaceId: "workspace", shareView: { shareId: "share" } },
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
  };
  const description = (datasetId: string): DatasetDescription => ({
    datasetId,
    name: datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [],
    operations: [],
  });
  const owner = { describe: vi.fn(async (id: string) => description(id)) };
  const named = { describe: vi.fn(async (id: string) => description(id)) };
  const dependencies = {
    dataForWorkspace: vi.fn(async () => owner),
    namedDataForWorkspace: vi.fn(async () => named),
  };
  return { operation, owner, named, dependencies };
}

it("uses only recipient authority for a shared view and propagates its refusal", async () => {
  const f = fixture();
  f.named.describe.mockRejectedValue(new Error("No access to this Collection"));
  await expect(
    describeAutomationDataset(f.operation, "destination-dataset", f.dependencies),
  ).rejects.toThrow("No access");
  expect(f.named.describe).toHaveBeenCalledWith("destination-dataset");
  expect(f.dependencies.dataForWorkspace).not.toHaveBeenCalled();
  expect(f.owner.describe).not.toHaveBeenCalled();
});
