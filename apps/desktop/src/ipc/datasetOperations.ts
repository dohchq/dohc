import { z } from "zod";
import {
  DESKTOP_DATASET_CAPABILITIES,
  DesktopDatasetRequest,
  DesktopDatasetResult,
} from "@dohc/cli/dataset";
import { WorkspaceIdPayload } from "./contracts/fields";
import {
  LetGoOfListChanges,
  OfflineCollectionWritesDelta,
  OfflineCollectionWritesReadResult,
  OfflineCollectionWritesSaveResult,
} from "./offlineCollectionWritesContract";
import type { OperationTable } from "./operationTable";

// The account the asking page is open for. Main answers only while it is signed in, or, signed out, about the
// copy it shows then, whose `copyToken` lets that page discard a change and nothing more.
const OfflineWritesAccount = z.string().max(200).nullable();

export const datasetOperations = {
  dataset: {
    capabilityIdsByAction: DESKTOP_DATASET_CAPABILITIES,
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
      account: OfflineWritesAccount,
      verifyKeys: z.array(z.string().uuid()).max(5000).optional(),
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
      account: OfflineWritesAccount,
      copyToken: z.string().max(100).optional(),
      change: OfflineCollectionWritesDelta,
    }).strict(),
    result: OfflineCollectionWritesSaveResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open this workspace to save queued Collection changes.",
  },
  // Only stops main from sending these from this computer. It needs no account or open workspace, removes
  // nothing, and answers nothing. An app's page is no trusted sender and has no bridge.
  letGoOfListChanges: {
    capabilityId: "dataset.offline.writes.settle",
    channel: "desktop:let-go-of-list-changes",
    payload: LetGoOfListChanges,
    guard: "trusted-sender",
    scope: "device",
  },
} as const satisfies OperationTable;
