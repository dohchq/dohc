import { z } from "zod";
import { COLLECTION_ICON_MAX_LENGTH } from "@dohc/workspace-contracts/collection";
import { CollectionTableView } from "@dohc/workspace-contracts/canvas";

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
