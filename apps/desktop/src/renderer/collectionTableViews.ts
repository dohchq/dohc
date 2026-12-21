import { datasetColumnFields, type DatasetDescription } from "@dohc/security-contract/dataset";
import { inputProblem } from "./transactionalCollectionModel";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { bridge } from "./bridge";
export { CollectionTableView } from "@dohc/workspace-contracts/canvas";
import { CollectionTableView } from "@dohc/workspace-contracts/canvas";
import {
  parseTableViews,
  tableViewsPath,
  type TableViewsSnapshot,
  type CollectionTableViews,
} from "../collectionTableViews";
export * from "../collectionTableViews";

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
    const value = filter.value;
    if (
      inputProblem(field, value) ||
      (value !== null &&
        ((field.type === "checkbox" && typeof value !== "boolean") ||
          (["text", "url", "date", "select", "attachment"].includes(field.type) &&
            typeof value !== "string") ||
          (field.type === "select" && !field.options?.includes(String(value))) ||
          (field.type === "multi-select" &&
            (!Array.isArray(value) ||
              value.some(
                (value) => typeof value !== "string" || !field.options?.includes(value),
              )))))
    )
      throw Error(`Choose a valid filter for ${field.name}.`);
  }
  if (view.sort) {
    const field = fields.find((field) => field.fieldId === view.sort!.fieldId);
    if (!field || !supportsDatasetSort(field))
      throw Error("This view sorts a field you cannot use. Edit the view before opening it.");
  }
}
export async function readTableViews(
  workspaceId: string,
  datasetId: string,
  tableId: string,
  signal: AbortSignal,
): Promise<TableViewsSnapshot> {
  const relativePath = tableViewsPath(datasetId, tableId);
  signal.throwIfAborted();
  let read;
  try {
    read = await bridge().readWorkspaceText({ workspaceId, relativePath });
  } catch (error) {
    signal.throwIfAborted();
    const listing = await bridge().listWorkspaceFiles({ workspaceId, filePath: relativePath });
    signal.throwIfAborted();
    if (listing.files.some((file) => file.path === relativePath)) throw error;
    return { document: { formatVersion: 1, datasetId, tableId, views: [] }, contentHash: null };
  }
  signal.throwIfAborted();
  if (read.truncated) throw Error("The saved views file is too large. Keep it below 256 KB.");
  return {
    document: parseTableViews(read.text, datasetId, tableId),
    contentHash: read.contentHash,
  };
}
export async function writeTableViews(
  workspaceId: string,
  previous: TableViewsSnapshot,
  document: CollectionTableViews,
  signal: AbortSignal,
): Promise<TableViewsSnapshot> {
  const relativePath = tableViewsPath(document.datasetId, document.tableId),
    text = JSON.stringify(document, null, 2) + "\n";
  parseTableViews(text, previous.document.datasetId, previous.document.tableId);
  signal.throwIfAborted();
  if (previous.contentHash === null)
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath,
      initialText: text,
      exclusive: true,
    });
  else {
    const result = await bridge().writeWorkspaceText({
      workspaceId,
      relativePath,
      text,
      expectedContentHash: previous.contentHash,
    });
    if (result.status !== "written") throw Error("The saved views changed elsewhere.");
  }
  signal.throwIfAborted();
  return readTableViews(workspaceId, document.datasetId, document.tableId, signal);
}

export async function writeTableIcon(options: {
  workspaceId: string;
  datasetId: string;
  tableId: string;
  icon: string | undefined;
  listed?: boolean;
}): Promise<void> {
  const { workspaceId, datasetId, tableId } = options;
  const icon = options.icon?.trim() || undefined;
  const relativePath = tableViewsPath(datasetId, tableId);
  let createError: unknown = null;
  if (!options.listed && icon !== undefined) {
    const initial: CollectionTableViews = {
      formatVersion: 1,
      datasetId,
      tableId,
      icon,
      views: [],
    };
    const initialText = `${JSON.stringify(initial, null, 2)}\n`;
    parseTableViews(initialText, datasetId, tableId);
    try {
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath,
        initialText,
        exclusive: true,
      });
    } catch (error) {
      createError = error;
    }
  }
  let read;
  try {
    read = await bridge().readWorkspaceText({ workspaceId, relativePath });
  } catch (error) {
    if (icon === undefined) {
      const listing = await bridge().listWorkspaceFiles({ workspaceId, filePath: relativePath });
      if (!listing.files.some((file) => file.path === relativePath)) return;
    }
    throw createError ?? error;
  }
  if (read.truncated) throw Error("The saved views file is too large. Keep it below 256 KB.");
  const current = parseTableViews(read.text, datasetId, tableId);
  const saved = icon === undefined ? current.icon === undefined : current.icon === icon;
  if (saved) return;
  const { icon: _previous, ...rest } = current;
  const next: CollectionTableViews = icon === undefined ? rest : { ...rest, icon };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  parseTableViews(text, datasetId, tableId);
  const result = await bridge().writeWorkspaceText({
    workspaceId,
    relativePath,
    text,
    expectedContentHash: read.contentHash,
  });
  if (result.status !== "written")
    throw Error("The Collection's views file changed while the icon was saving. Try again.");
}
