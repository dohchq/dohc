import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import type { CanvasContext } from "../canvas/types";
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
  notice: CanvasContext["notice"];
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
  const table = prepared.previousRevision.definition.tables[0]!.name;
  const identity = "removed-field:" + cursor.datasetId;
  const message = "Removed " + name + " from " + table;
  let used = false;
  list.notice(message, requestUndo, { identity });
  function requestUndo() {
    if (used) return;
    // Clicking Undo dismisses the notice. Keep it available until we send a request.
    if (!list.clean()) {
      list.notice(message + ". Try Undo after saving, or check History.", requestUndo, {
        identity,
      });
      return;
    }
    used = true;
    void undo().catch((error) =>
      list.report("Couldn’t confirm Undo. Check the list and History.", error, null),
    );
  }
  function unavailable() {
    list.notice(
      table + " changed or Undo expired. Check History before restoring " + name + ".",
      undefined,
      { identity: "undo-unavailable:" + request.undoRemoval, warning: true },
    );
  }
  async function undo() {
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
        return unavailable();
      }
      await apply(api, workspaceId, result);
      list.notice("Restored " + name + " to " + table);
    } catch (error) {
      if (!fieldReviewRequired(error)) throw error;
      unavailable();
    }
  }
  return "done";
}
