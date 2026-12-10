import { expect, it, vi } from "vitest";
import { createDatasetAuthorityRouter, type OwnerDatasetData } from "./remoteDataset";
import type { DatasetTransferStatus } from "./localDatasetTransfer";

const localId = "00000000-0000-4000-8000-000000000001",
  remoteId = "00000000-0000-4000-8000-000000000002";
const marker = {
  workspaceId: "w",
  datasetId: remoteId,
  targetOrigin: "https://sharing.example",
  state: "imported",
  receipt: {},
} as DatasetTransferStatus;
function fixture() {
  const local = {
    list: vi.fn(async () => ({
      datasets: [
        { datasetId: localId, name: "Local" },
        { datasetId: remoteId, name: "Old local copy" },
      ],
      nextCursor: null,
    })),
    invoke: vi.fn(),
    describe: vi.fn(),
    approvedArtifacts: vi.fn(),
    upload: vi.fn(),
    file: vi.fn(),
  } as unknown as OwnerDatasetData;
  const remote = {
    list: vi.fn(),
    invoke: vi.fn(async () => ({ result: "shared", revision: 5, replayed: false })),
    describe: vi.fn(async () => ({ datasetId: remoteId, name: "Shared" })),
    approvedArtifacts: vi.fn(),
    upload: vi.fn(),
    file: vi.fn(),
  } as unknown as OwnerDatasetData;
  const status = vi.fn(async (datasetId: string) => (datasetId === remoteId ? marker : null));
  const recorded = vi.fn((datasetId: string): DatasetTransferStatus | null =>
    datasetId === remoteId ? marker : null,
  );
  const connect = vi.fn(async () => remote);
  return {
    local,
    remote,
    status,
    recorded,
    connect,
    data: createDatasetAuthorityRouter(local, { status, marker: recorded, remote: connect }),
  };
}

it("refuses unconfirmed transfers without contacting either writable authority", async () => {
  const f = fixture();
  f.status.mockResolvedValue({ ...marker, state: "ready", receipt: null });
  await expect(
    f.data.invoke({
      datasetId: remoteId,
      revision: 1,
      revisionSha256: "a".repeat(64),
      operationId: localId,
      input: {},
      idempotencyKey: "retry",
    }),
  ).rejects.toThrow(/transferring/);
  expect(f.local.invoke).not.toHaveBeenCalled();
  expect(f.remote.invoke).not.toHaveBeenCalled();
  expect(f.connect).not.toHaveBeenCalled();
});

it("does not read a stale local copy when shared authority is offline", async () => {
  const f = fixture();
  vi.mocked(f.remote.describe).mockRejectedValue(Error("offline"));
  await expect(f.data.describe(remoteId)).rejects.toThrow("offline");
  await expect(f.data.list({})).rejects.toThrow("offline");
  expect(f.local.describe).not.toHaveBeenCalled();
});

it("cancels only through the transferred authority and never falls back locally", async () => {
  const f = fixture();
  const cancel = vi.fn(async () => ({ cancelled: true as const }));
  f.remote.cancelAttempt = cancel;
  f.local.cancelAttempt = vi.fn();
  const input = { datasetId: remoteId, reference: "a".repeat(64), acknowledge: true as const };
  expect(await f.data.cancelAttempt!(input)).toEqual({ cancelled: true });
  cancel.mockRejectedValue(Error("offline"));
  await expect(f.data.cancelAttempt!(input)).rejects.toThrow("offline");
  expect(f.local.cancelAttempt).not.toHaveBeenCalled();
});
