import { bridge } from "./bridge";
export { CollectionTableView } from "@dohc/workspace-contracts/canvas";
import {
  parseTableViews,
  tableViewsPath,
  type TableViewsSnapshot,
  type CollectionTableViews,
} from "../collectionTableViews";
export * from "../collectionTableViews";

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
