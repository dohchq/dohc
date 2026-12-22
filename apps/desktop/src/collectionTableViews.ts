import { z } from "zod";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import {
  datasetColumnFields,
  isDatasetDate,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { COLLECTION_ICON_MAX_LENGTH } from "@dohc/workspace-contracts/collection";
import { CollectionTableView } from "@dohc/workspace-contracts/canvas";
import { inputProblem, type TransactionalField } from "./renderer/transactionalCollectionModel";

const id = z.string().uuid();
export const CollectionTableViews = z
  .object({
    formatVersion: z.literal(1),
    datasetId: id,
    tableId: id,
    icon: z.string().trim().min(1).max(COLLECTION_ICON_MAX_LENGTH).optional(),
    views: z.array(CollectionTableView).max(50),
  })
  .strict();
export type CollectionTableViews = z.infer<typeof CollectionTableViews>;
export type TableViewsSnapshot = { document: CollectionTableViews; contentHash: string | null };
export const tableViewsPath = (datasetId: string, tableId: string) =>
  `collection-views/${id.parse(datasetId)}/${id.parse(tableId)}.json`;
export function parseTableViews(
  text: string,
  datasetId: string,
  tableId: string,
): CollectionTableViews {
  if (new TextEncoder().encode(text).byteLength > 256 * 1024)
    throw Error("The saved views file is too large. Keep it below 256 KB.");
  const value = CollectionTableViews.parse(JSON.parse(text));
  if (
    value.datasetId !== datasetId ||
    value.tableId !== tableId ||
    new Set(value.views.map((view) => view.viewId)).size !== value.views.length ||
    new Set(value.views.map((view) => view.name)).size !== value.views.length
  )
    throw Error("The saved views do not match this Collection. Check their source file.");
  return value;
}

/** The key a relation points at. The description leaves out one this person can't see. */
export function relationTarget(field: TransactionalField, dataset: DatasetDescription) {
  return dataset.tables
    .find((table) => table.tableId === field.relation?.tableId)
    ?.fields.find((other) => other.fieldId === field.relation?.fieldId);
}

// Whether a list's read takes this filter value (`valid` in datasetOperations.ts). One it refuses
// would leave the whole list unable to load. Null finds records with no value.
function filterFits(
  field: TransactionalField,
  value: AppBackendJson,
  dataset: DatasetDescription,
): boolean {
  if (inputProblem(field, value)) return false;
  if (value === null) return true;
  if (value === "" && field.type !== "relation") return field.type === "text";
  switch (field.type) {
    case "checkbox":
      return typeof value === "boolean";
    case "date":
      return typeof value === "string" && isDatasetDate(value);
    case "select":
      return typeof value === "string" && !!field.options?.includes(value);
    case "multi-select":
      return (
        Array.isArray(value) &&
        value.every((item) => typeof item === "string" && field.options?.includes(item)) &&
        new Set(value).size === value.length
      );
    case "relation": {
      if (field.relation?.many && !Array.isArray(value)) return false;
      const target = relationTarget(field, dataset);
      if (value === "") return target?.type === "text";
      const keys = Array.isArray(value) ? value : [value];
      return (
        !target || keys.every((key) => (typeof key === "number") === (target.type === "number"))
      );
    }
    case "vector":
      return false;
    case "text":
    case "url":
    case "attachment":
      return typeof value === "string";
    default:
      return true;
  }
}

export function validateTableView(
  view: CollectionTableView,
  dataset: DatasetDescription,
  tableId: string,
) {
  const table = dataset.tables.find((table) => table.tableId === tableId),
    read = dataset.operations.find(
      (operation) =>
        operation.tableId === tableId && operation.kind === "read" && operation.readOnly,
    );
  if (!table || !read) throw Error("This Collection has no permitted read action.");
  const fields = datasetColumnFields(table).filter((field) =>
    read.fieldIds.includes(field.fieldId),
  );
  if (view.kind === "board") {
    const field = fields.find((field) => field.fieldId === view.groupBy);
    if (!field || !supportsDatasetSort(field))
      throw Error("Choose a readable field to group this board.");
  }
  for (const filter of view.filters) {
    const field = fields.find((field) => field.fieldId === filter.fieldId);
    if (!field)
      throw Error("This view uses a field you cannot read. Edit the view before opening it.");
    if (!filterFits(field, filter.value, dataset))
      throw Error(`Choose a valid filter for ${field.name}.`);
  }
  if (view.sort) {
    const field = fields.find((field) => field.fieldId === view.sort!.fieldId);
    if (!field || !supportsDatasetSort(field))
      throw Error("This view sorts a field you cannot use. Edit the view before opening it.");
  }
}
