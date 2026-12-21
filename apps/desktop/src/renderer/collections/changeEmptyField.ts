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
  addition?: { available(): boolean; finish(): void; cancel(): void };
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

export async function changeEmptyField(
  api: Api,
  { prepared, ...list }: List & { prepared: DatasetMigrationPreparation },
): Promise<"review" | "done"> {
  const { workspaceId, name, addition } = list;
  if (!list.clean()) {
    await discardCollectionChange(api, {
      workspaceId,
      preparationId: prepared.preparationId,
    }).catch(() => {});
    return "review";
  }
  let changed;
  try {
    changed = await apply(api, workspaceId, prepared);
  } catch (error) {
    addition?.cancel();
    if (fieldReviewRequired(error)) return "review";
    list.report(
      addition
        ? "Couldn’t confirm adding Date. Check the list and History."
        : "Couldn’t confirm the removal. Check the list and History.",
      error,
      null,
    );
    return "done";
  }
  const { cursor, revision } = changed;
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
  const options = {
    identity: "empty-field:" + cursor.datasetId,
    ...(addition && { onDismiss: addition.finish }),
  };
  const message = addition
    ? "Added " + name + " to " + table
    : "Removed " + name + " from " + table;
  let used = false;
  list.notice(message, requestUndo, options);
  function requestUndo() {
    if (used) return;
    if (addition && !addition.available()) return unavailable();
    // Clicking Undo dismisses the notice. Keep it available until we send a request.
    if (!list.clean()) {
      list.notice(message + ". Try Undo after saving, or check History.", requestUndo, options);
      return;
    }
    used = true;
    void undo().catch((error) => {
      addition?.cancel();
      list.report("Couldn’t confirm Undo. Check the list and History.", error, null);
    });
  }
  function unavailable() {
    // A definite refusal leaves the addition in place, just like dismissing Undo.
    addition?.finish();
    list.notice(
      table +
        " changed or Undo expired. Check History before " +
        (addition ? "removing " : "restoring ") +
        name +
        ".",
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
        (addition && !addition.available()) ||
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
      addition?.cancel();
      list.notice(
        addition ? "Removed " + name + " from " + table : "Restored " + name + " to " + table,
      );
    } catch (error) {
      if (!fieldReviewRequired(error)) throw error;
      unavailable();
    }
  }
  return "done";
}
