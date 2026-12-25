import { ChangeSignals } from "./changeSignals";

const collectionChanges = new ChangeSignals();
const keyOf = (workspaceId: string, datasetId: string) => `${workspaceId} ${datasetId}`;

/** A Collection's records or rules changed, here or in this computer's copy of it. */
export function signalCollectionChange(workspaceId: string, datasetId: string): void {
  collectionChanges.signal(keyOf(workspaceId, datasetId));
}

export function subscribeCollectionChanges(
  workspaceId: string,
  datasetId: string,
  listener: () => void,
): () => void {
  return collectionChanges.subscribe(keyOf(workspaceId, datasetId), listener);
}
