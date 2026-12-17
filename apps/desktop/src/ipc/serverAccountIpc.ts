import { serverAccountOperations, type CloudAccountUsageResult } from "./bridgeContract";
import { registerOperations, type OperationBoundary } from "./operationTable";
import type { ServerAccountDeletion } from "../workspaces/serverAccountDeletion";
import type { CloudSyncedHome } from "../workspaces/cloudSyncedHomes";

export function registerServerAccountIpc<Event, Operation>(
  boundary: OperationBoundary<Event, Operation>,
  deletion: ServerAccountDeletion,
  readUsage: () => Promise<CloudAccountUsageResult>,
  syncedHomes: () => Promise<CloudSyncedHome[]>,
): void {
  registerOperations(boundary, serverAccountOperations, {
    previewServerAccountDeletion: () => deletion.preview(),
    readServerAccountUsage: () => readUsage(),
    deleteServerAccount: (input) => deletion.delete(input),
    listCloudSyncedHomes: async () => ({ homes: await syncedHomes() }),
    retryServerAccountDisconnect: async () => {
      await deletion.retryDisconnect();
      return null;
    },
  });
}
