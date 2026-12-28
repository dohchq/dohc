import type { CloudAccountUsageResult } from "./contracts/accounts";
import { serverAccountOperations } from "./contracts/device";
import type { AccountDevices } from "../workspaces/accountDevices";
import { registerOperations, type OperationBoundary } from "./operationTable";
import type { ServerAccountDeletion } from "../workspaces/serverAccountDeletion";
import type { CloudSyncedHome } from "../workspaces/cloudSyncedHomes";

export function registerServerAccountIpc<Event, Operation>(
  boundary: OperationBoundary<Event, Operation>,
  deletion: ServerAccountDeletion,
  readUsage: () => Promise<CloudAccountUsageResult>,
  devices: AccountDevices,
  syncedHomes: () => Promise<CloudSyncedHome[]>,
): void {
  registerOperations(boundary, serverAccountOperations, {
    previewServerAccountDeletion: () => deletion.preview(),
    readServerAccountUsage: () => readUsage(),
    listAccountDevices: (input) => devices.list(input),
    removeAccountDevice: (input) => devices.remove(input),
    deleteServerAccount: (input) => deletion.delete(input),
    listCloudSyncedHomes: async () => ({ homes: await syncedHomes() }),
    retryServerAccountDisconnect: async () => {
      await deletion.retryDisconnect();
      return null;
    },
  });
}
