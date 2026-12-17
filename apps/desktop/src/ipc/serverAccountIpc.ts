import { serverAccountOperations, type CloudAccountUsageResult } from "./bridgeContract";
import { registerOperations, type OperationBoundary } from "./operationTable";
import type { ServerAccountDeletion } from "../workspaces/serverAccountDeletion";

export function registerServerAccountIpc<Event, Operation>(
  boundary: OperationBoundary<Event, Operation>,
  deletion: ServerAccountDeletion,
  readUsage: () => Promise<CloudAccountUsageResult>,
): void {
  registerOperations(boundary, serverAccountOperations, {
    previewServerAccountDeletion: () => deletion.preview(),
    readServerAccountUsage: () => readUsage(),
    deleteServerAccount: (input) => deletion.delete(input),
    retryServerAccountDisconnect: async () => {
      await deletion.retryDisconnect();
      return null;
    },
  });
}
