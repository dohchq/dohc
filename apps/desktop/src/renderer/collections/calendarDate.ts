import { calendarDate, setCalendarDate, finishDate, type DateChoice } from "./calendarDateChoice";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { tableRead } from "../transactionalCollectionModel";
import { pendingCanvasSave } from "../fieldRemoval";
import { isSafeDirectSchemaChange } from "../CollectionMigrationReviewDialog";
import { listDefaults } from "./datasetDefinitionFromDrafts";
import { changeEmptyField } from "./changeEmptyField";
import { discardCollectionChange } from "./collectionChangeFlow";
import type { CanvasContext } from "../canvas/types";

export function readableCalendarDate(dataset: DatasetDescription, choice: DateChoice) {
  return !!(
    dataset.tables
      .find((table) => table.tableId === choice.tableId)
      ?.fields.some((field) => field.fieldId === choice.fieldId && field.type === "date") &&
    tableRead(dataset.operations, choice.tableId)?.fieldIds.includes(choice.fieldId)
  );
}

export async function addCalendarDate(input: {
  /** Where its changes go, when not straight to the bridge. */
  api?: Pick<DohcDesktopBridge, "dataset">;
  session: WorkspaceSession;
  workspaceId: string;
  dataset: DatasetDescription;
  datasetPath: string;
  tableId: string;
  current(): boolean;
  clean(): boolean;
  openDialog(): void;
  notice: CanvasContext["notice"];
  report(message: string, cause: unknown, retry: null): void;
}) {
  const { session, workspaceId, dataset, datasetPath, tableId, clean, notice, report } = input;
  const { datasetId, revision, revisionSha256 } = dataset;
  const active = calendarDate(session, datasetId);
  if (active && ("adding" in active || active.revision >= revision)) return;
  const pending = { adding: true } as const;
  setCalendarDate(session, datasetId, pending);
  const name = listDefaults.calendar.field;
  try {
    await pendingCanvasSave(session);
    const api = input.api ?? bridge();
    if (!input.current()) return;
    if (!clean()) return input.openDialog();
    const prepared = await api.dataset({
      action: "prepareSchemaChange",
      workspaceId,
      datasetPath,
      expectedDatasetId: datasetId,
      revision,
      revisionSha256,
      change: {
        kind: "addField",
        tableId,
        field: { name, type: "date", required: false, unique: false },
      },
      checkUnused: true,
    });
    if (prepared.kind !== "migration-prepared") throw Error("Couldn’t prepare the date field.");
    const fieldId = prepared.unusedField;
    if (
      !input.current() ||
      !fieldId ||
      prepared.previousRevision.revisionSha256 !== revisionSha256 ||
      !prepared.revision.definition.tables
        .find((t) => t.tableId === tableId)
        ?.fields.some((f) => f.fieldId === fieldId && f.type === "date" && f.name === name) ||
      !isSafeDirectSchemaChange({
        preparation: prepared,
        workspaceId,
        datasetId,
        reviewer: "owner",
        canvasTableId: tableId,
      })
    ) {
      await discardCollectionChange(api, {
        workspaceId,
        preparationId: prepared.preparationId,
      }).catch(() => {});
      if (input.current()) input.openDialog();
      return;
    }
    // The window can read the new rules before approval returns.
    const choice: DateChoice = {
      placements: new Map(),
      fieldId,
      tableId,
      hash: prepared.revision.revisionSha256,
      revision: prepared.revision.revision,
    };
    setCalendarDate(session, datasetId, choice);
    // The notice can outlive every mounted calendar and its last rules refresh.
    const available = () => calendarDate(session, datasetId) === choice;
    async function finish() {
      if (!available()) return;
      let keep = false;
      try {
        const result = await api.dataset({
          action: "describe",
          workspaceId,
          datasetPath,
          expectedDatasetId: datasetId,
        });
        keep =
          result.kind === "description" &&
          result.dataset.datasetId === datasetId &&
          readableCalendarDate(result.dataset, choice);
      } catch {
        // An unavailable list cannot confirm a saved calendar selection.
      }
      finishDate(session, datasetId, choice, keep);
    }
    const cancel = () => finishDate(session, datasetId, choice, false);
    const outcome = await changeEmptyField(api, {
      workspaceId,
      datasetPath,
      name,
      prepared,
      clean,
      notice,
      report,
      addition: { finish, cancel, available },
    });
    if (outcome === "review") {
      cancel();
      if (input.current()) input.openDialog();
    }
  } catch (error) {
    report("Couldn’t add Date. Check the list and History.", error, null);
  } finally {
    finishDate(session, datasetId, pending);
  }
}
