import { z } from "zod";
import {
  DATASET_CAPABILITIES,
  DesktopDatasetRequest,
  DesktopDatasetResult,
} from "@dohc/cli/dataset";
import { WorkspaceIdPayload } from "./bridgeContract";
import {
  MAX_OFFLINE_WRITES_PER_TABLE,
  OfflineCollectionWritesReadResult,
  PersistedOfflineWriteSchema,
} from "./offlineCollectionWritesContract";
import type { OperationTable } from "./operationTable";

export const datasetOperations = {
  dataset: {
    capabilityIdsByAction: DATASET_CAPABILITIES,
    channel: "desktop:dataset",
    payload: DesktopDatasetRequest,
    result: DesktopDatasetResult,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "datasetHandler.withRendererWorkspaceOperation",
      reason:
        "The handler binds the sender's workspace and retains its per-action authority and lifetime checks.",
    },
  },
  // A person chose to keep the workspace's Collections on this computer.
  // `kept` is false when they did not confirm the question it asked.
  keepCollectionsHere: {
    capabilityId: "dataset.holder.keep",
    channel: "desktop:keep-collections-here",
    payload: WorkspaceIdPayload,
    result: z.object({ kept: z.boolean() }),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open this workspace to keep its Collections on this computer.",
  },
  readOfflineCollectionWrites: {
    capabilityId: "dataset.offline.writes.read",
    channel: "desktop:read-offline-collection-writes",
    reads: true,
    payload: WorkspaceIdPayload.extend({
      datasetId: z.string().uuid(),
      tableId: z.string().min(1).max(200),
      verifyServer: z.boolean().optional(),
    }).strict(),
    result: OfflineCollectionWritesReadResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open this workspace to read queued Collection changes.",
  },
  saveOfflineCollectionWrites: {
    capabilityId: "dataset.offline.writes.save",
    channel: "desktop:save-offline-collection-writes",
    payload: WorkspaceIdPayload.extend({
      datasetId: z.string().uuid(),
      tableId: z.string().min(1).max(200),
      writes: z.array(PersistedOfflineWriteSchema).max(MAX_OFFLINE_WRITES_PER_TABLE),
    }).strict(),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open this workspace to save queued Collection changes.",
  },
} as const satisfies OperationTable;
