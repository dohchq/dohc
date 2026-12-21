import type { DatasetCursor } from "@dohc/app-backend-runtime/journal";

export function sameCursor(left: DatasetCursor, right: DatasetCursor) {
  return (
    left.workspaceId === right.workspaceId &&
    left.datasetId === right.datasetId &&
    left.hostEpoch === right.hostEpoch &&
    left.approvedRevisionHash === right.approvedRevisionHash &&
    left.revision === right.revision &&
    left.digest === right.digest
  );
}
