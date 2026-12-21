import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import { sameCursor } from "../../datasetCursor";
import { fieldReviewRequired } from "../../ipc/errorWords";
import {
  approveCollectionChange,
  discardCollectionChange,
  type CollectionChangeApi,
} from "./collectionChangeFlow";

type Api = Pick<CollectionChangeApi, "dataset">;
type List = {
  workspaceId: string;
  datasetPath: string;
  name: string;
  clean(): boolean;
  notice(message: string, undo?: () => void): void;
  report(message: string, error: unknown, retry: null): void;
};

function apply(api: Api, workspaceId: string, prepared: DatasetMigrationPreparation) {
  return approveCollectionChange(api, {
    workspaceId,
    preparationId: prepared.preparationId,
    approvalDigest: prepared.approvalDigest,
    revisionSha256: prepared.revision.revisionSha256,
    onlyIfUnused: true,
  });
}

export async function removeUnusedField(
  api: Api,
  { prepared, ...list }: List & { prepared: DatasetMigrationPreparation },
): Promise<"review" | "done"> {
  const { workspaceId, name } = list;
  if (!list.clean()) {
    await discardCollectionChange(api, {
      workspaceId,
      preparationId: prepared.preparationId,
    }).catch(() => {});
    return "review";
  }
  let removed;
  try {
    removed = await apply(api, workspaceId, prepared);
  } catch (error) {
    if (fieldReviewRequired(error)) return "review";
    list.report("Couldn’t confirm the removal. Check the list and History.", error, null);
    return "done";
  }
  const { cursor, revision } = removed;
  const request = {
    action: "prepareHistoryRestore" as const,
    workspaceId,
    datasetPath: list.datasetPath,
    expectedDatasetId: cursor.datasetId,
    revision: revision.revision,
    revisionSha256: cursor.approvedRevisionHash,
    changedRevisionSha256: cursor.approvedRevisionHash,
    targetRevisionSha256: prepared.previousRevision.revisionSha256,
    undoRemoval: prepared.preparationId,
  };
  // The notice belongs to the workspace. The original widget may have closed.
  let used = false;
  list.notice("Removed " + name, () => {
    if (used) return;
    used = true;
    void undo().catch((error) =>
      list.report("Couldn’t confirm Undo. Check the list and History.", error, null),
    );
  });
  async function undo() {
    if (!list.clean())
      return list.notice("Finish saving your edits before restoring the field from History.");
    try {
      const result = await api.dataset(request);
      if (result.kind !== "migration-prepared") throw Error("Couldn’t prepare Undo.");
      if (
        !list.clean() ||
        result.candidate.restore?.revision !== cursor.revision - 1 ||
        !sameCursor(result.expected, cursor)
      ) {
        await discardCollectionChange(api, {
          workspaceId,
          preparationId: result.preparationId,
        }).catch(() => {});
        return list.notice("The list changed. Check History before restoring the field.");
      }
      await apply(api, workspaceId, result);
      list.notice("Restored " + name);
    } catch (error) {
      if (!fieldReviewRequired(error)) throw error;
      list.notice("The list changed or Undo expired. Check History before restoring the field.");
    }
  }
  return "done";
}
