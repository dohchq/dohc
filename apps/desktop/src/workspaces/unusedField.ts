import { opendir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { DatasetMigrationPreparation, DatasetMigrationPreviewPage } from "@dohc/cli/dataset";
import { datasetColumnFields } from "@dohc/security-contract/dataset";
import { isKnownCard, isWorkCard, isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { parseTableViews, tableViewsPath } from "../collectionTableViews";
import { readCanvasLayout } from "./roomLayout";
import { readWorkspaceText } from "./workspaceAssets";
import { joinedThroughServer } from "./syncHistory";
import { readOwnedLocalStateFolder } from "./workspaceLocalState";

export type RemovedField = { datasetId: string; tableId: string; fieldId: string };

// Only for the host's generated removeField after its source and SQL have matched.
// The field must disappear solely from the owner's generated operations. In
// particular, the helper and link operations a fresh list starts with must stay intact.
export async function removesOnlyNulls(
  review: DatasetMigrationPreparation,
  fieldId: string,
  next: (after: string) => Promise<DatasetMigrationPreviewPage>,
  signal: AbortSignal,
) {
  const { previousRevision, revision, candidate } = review;
  const expected = structuredClone(previousRevision.definition);
  const table = expected.tables[0];
  if (
    !table ||
    expected.tables.length !== 1 ||
    candidate.restore ||
    review.boundAppsIncomplete ||
    review.boundApps?.length ||
    review.warnings?.length
  )
    return false;
  const field = table.fields.find((f) => f.fieldId === fieldId);
  if (
    !field ||
    field.type === "button" ||
    field.required ||
    field.sqlColumn === table.primaryKey ||
    field.default != null ||
    field.relation ||
    field.unique
  )
    return false;
  const column = field.sqlColumn;
  const affected = expected.operations.filter((op) => op.fieldIds.includes(fieldId));
  if (
    affected.some(
      (op) => op.access !== "owner" || op.tableId !== table.tableId || op.rowFilter || op.rowStamp,
    ) ||
    !isDeepStrictEqual(affected.map((op) => op.kind).sort(), ["create", "edit", "read"])
  )
    return false;
  for (const op of affected) op.fieldIds = op.fieldIds.filter((id) => id !== fieldId);
  table.fields = table.fields.filter((f) => f.fieldId !== fieldId);
  expected.schemaPath = revision.definition.schemaPath;
  expected.operationsPath = revision.definition.operationsPath;
  if (!isDeepStrictEqual(expected, revision.definition)) return false;

  const { tables, firstPage } = candidate.preview;
  const totals = tables[0];
  const retained = [
    ...datasetColumnFields(table).map((f) => f.sqlColumn),
    "_record_version",
  ].sort();
  const original = [...retained, column].sort();
  if (
    !totals ||
    tables.length !== 1 ||
    totals.table !== table.sqlName ||
    totals.deletedRows ||
    totals.beforeRows !== totals.afterRows ||
    totals.changedRows !== totals.beforeRows ||
    !isDeepStrictEqual(Object.keys(totals.beforeValues).sort(), original) ||
    !isDeepStrictEqual(Object.keys(totals.afterValues).sort(), retained) ||
    totals.beforeValues[column] !== 0
  )
    return false;

  // Dropping a column emits every record. Counts alone treat "" like null.
  const seen = new Set<string>();
  let page = firstPage;
  for (;;) {
    signal.throwIfAborted();
    for (const { table: name, kind, key, before, after } of page.changes) {
      const id = before?.[table.primaryKey];
      if (
        name !== table.sqlName ||
        kind !== "update" ||
        !before ||
        !after ||
        before[column] !== null ||
        typeof id !== "string" ||
        seen.has(id) ||
        key[table.primaryKey] !== id ||
        !isDeepStrictEqual(Object.keys(after).sort(), retained)
      )
        return false;
      const { [column]: _removed, ...kept } = before;
      if (!isDeepStrictEqual(kept, after)) return false;
      seen.add(id);
    }
    if (page.nextCursor === null) return seen.size === totals.beforeRows;
    if (!page.changes.length || seen.size >= totals.beforeRows) return false;
    // Reading one bounded page is synchronous. Give the window time between pages.
    await setImmediate(undefined, { signal });
    page = await next(page.nextCursor);
  }
}

// Check saved work, including settled and deleted canvases. External file
// changes after this snapshot are independent of the list's journal.
export async function noSavedFieldUses(root: string, field: RemovedField, signal: AbortSignal) {
  if (await joinedThroughServer(root)) return false;
  const empty = await readOwnedLocalStateFolder(
    root,
    "staged-apps",
    async (dir) => dir === null || (dir !== "unusable" && (await readdir(dir)).length === 0),
  );
  if (!empty) return false;
  const viewFile = tableViewsPath(field.datasetId, field.tableId).toLowerCase();
  const dirs = [""];
  while (dirs.length) {
    const folder = dirs.pop()!;
    signal.throwIfAborted();
    for await (const entry of await opendir(join(root, folder))) {
      signal.throwIfAborted();
      const name = entry.name.toLowerCase();
      const path = folder ? folder + "/" + entry.name : entry.name;
      if (!folder && name === ".dohc") continue;
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) return false;
      // Automations in another folder can also address this list.
      if (name === "automations.yaml" || name === "app.publish.json") return false;
      if (!folder && isCanvasFolder(entry.name)) {
        const record = await readCanvasLayout(root, entry.name);
        if (!record) return false;
        for (const card of record.layout.cards) {
          if (!isKnownCard(card)) return false;
          if (!isWorkCard(card) || !card.view) continue;
          const { kind, field: chosen, filters, sort } = card.view;
          if (
            (kind !== "table" && !chosen) ||
            chosen === field.fieldId ||
            sort?.fieldId === field.fieldId ||
            filters?.some((f) => f.fieldId === field.fieldId)
          )
            return false;
        }
      }
      if (path.toLowerCase() === viewFile) {
        const file = await readWorkspaceText(root, path);
        if (
          file.truncated ||
          parseTableViews(file.text, field.datasetId, field.tableId).views.length
        )
          return false;
      }
      if (entry.isDirectory()) dirs.push(path);
    }
  }
  return true;
}
