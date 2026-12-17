import type { SyncStatusResult } from "./bridgeContract";
import { engineStoreRefusalRecovery } from "./bridgeConstants";
import { CHANNELS } from "./channels";
import { datasetOperations } from "./datasetOperations";
import type { StoppedWorkspaceCall } from "./errorWords";
import type { OperationDefinition } from "./operationTable";
import { OPERATION_TABLES } from "./operationTables";

// The workspace reads: each row that says it reads, and the legacy channels
// with no row. See Reads in operationTable.ts.
const READ_CHANNELS: ReadonlySet<string> = new Set([
  ...OPERATION_TABLES.flatMap((table) =>
    Object.values<OperationDefinition>(table).flatMap((row) =>
      row.scope === "workspace" && row.reads ? [row.channel] : [],
    ),
  ),
  CHANNELS.chatDispatchStateForThread,
  CHANNELS.chatRunRecordsForThread,
  CHANNELS.cloudStatus,
  CHANNELS.findDatasetCollection,
  CHANNELS.getAgentRunStatus,
  CHANNELS.getCollection,
  CHANNELS.getCollectionAutomationRun,
  CHANNELS.getCollectionRecordHistory,
  CHANNELS.getSyncStatus,
  CHANNELS.listAutomationButtons,
  CHANNELS.listAutomationGroups,
  CHANNELS.listAutomationHolds,
  CHANNELS.listAutomationPeople,
  CHANNELS.listAutomationTargets,
  CHANNELS.listCollectionAutomationRuns,
  CHANNELS.listCollectionAutomations,
  CHANNELS.listCollectionFieldMarks,
  CHANNELS.listCollections,
  CHANNELS.listEngineMoments,
  CHANNELS.listRecordButtons,
  CHANNELS.listServerAutomationHolds,
  CHANNELS.listServerAutomationRuns,
  CHANNELS.listSites,
  CHANNELS.listWorkspaceHeadings,
  CHANNELS.queryCollectionRecords,
  CHANNELS.readEngineMoment,
  CHANNELS.readWorkspaceDatabase,
  CHANNELS.readWorkspaceDatabasePage,
]);

const DATASET_READS: ReadonlySet<unknown> = new Set([
  "list",
  "describe",
  "history",
  "historyRevision",
  "lifecycle",
  "pendingAttempts",
  "permissions",
]);

const field = (payload: unknown, name: string): unknown =>
  typeof payload === "object" && payload !== null ? Reflect.get(payload, name) : undefined;

// A failed call on the workspace the sending window has stopped cannot
// succeed until the stop ends. The window drops a failed read, which lost
// nothing, and reports any other failure without Try again.
// `stoppedWorkspaceId` runs only for a call that names a workspace.
export function stoppedWorkspaceCall(
  channel: string,
  payload: unknown,
  stoppedWorkspaceId: () => string | null,
): StoppedWorkspaceCall | undefined {
  const workspaceId = field(payload, "workspaceId");
  if (typeof workspaceId !== "string" || workspaceId !== stoppedWorkspaceId()) return undefined;
  const read =
    channel === datasetOperations.dataset.channel
      ? DATASET_READS.has(field(payload, "action"))
      : READ_CHANNELS.has(channel);
  return read ? "read" : "call";
}

// Whether a workspace's status stops it in its window: its folder is gone or
// can't be opened, or its store waits for a newer dohc.
export function statusStopsWorkspace(status: Partial<SyncStatusResult>): boolean {
  const refusal = status.engineStoreRefused;
  return (
    status.workspaceFolderMissing === true ||
    status.workspaceFolderUnreadable === true ||
    (refusal != null && engineStoreRefusalRecovery(refusal) === "update")
  );
}
