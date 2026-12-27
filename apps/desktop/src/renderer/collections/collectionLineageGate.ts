import {
  COLLECTION_WRITE_STALL_MS,
  beginCollectionWriteOperation,
  collectionWriteFailures,
} from "./recordFieldWrites";

/**
 * Before changing a write's target path or lineage, pause new cell edits,
 * flush mounted drafts and drain queued writes in this workspace. A failed
 * or stalled write blocks the change, releases the pause and reports an
 * error so a retry cannot land on a path or version its author never saw.
 *
 * The caller holds the returned release across its IPCs and path projection,
 * and calls it when the operation ends, on success and on failure alike.
 */
export async function beginCollectionLineageOperation(
  workspaceId: string,
  flushDrafts: () => Promise<void>,
): Promise<() => void> {
  const operation = beginCollectionWriteOperation(workspaceId, {
    stallMs: COLLECTION_WRITE_STALL_MS,
  });
  try {
    await flushDrafts();
    const settled = await operation.settled;
    if (settled.stalled) {
      throw new Error("dohc could not finish saving a Collection change. Try again.");
    }
    const failed = collectionWriteFailures().filter(
      (failure) => failure.workspaceId === workspaceId,
    ).length;
    if (failed > 0) {
      throw new Error(
        failed === 1
          ? "A Collection change did not save. Retry or discard it, then try again."
          : `${failed} Collection changes did not save. Retry or discard them, then try again.`,
      );
    }
  } catch (error) {
    operation.release();
    throw error;
  }
  return operation.release;
}
