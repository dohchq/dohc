import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isAppFolder } from "@dohc/workspace-core/sites";
import { datasetColumnFields } from "@dohc/security-contract/dataset";
import { collectionsRefusalError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { dirnameOf } from "../path";
import {
  isGeneratedRecordIdField,
  tableRead,
  type TransactionalField,
} from "../transactionalCollectionModel";
import type { Source } from "./types";

export type LibraryItem = {
  title: string;
  detail: string;
  source: Exclude<Source, { kind: "room" | "browser" }>;
  fields?: TransactionalField[];
};

export async function readApps(workspaceId: string): Promise<LibraryItem[]> {
  const { sites } = await bridge().listSites({ workspaceId });
  return sites
    .filter(
      (site) =>
        site.authority.kind === "workspace" &&
        site.root !== "." &&
        isAppFolder(
          site.root,
          new Set(
            site.sourceFiles.flatMap((path) => {
              const name = path.slice(site.root.length + 1);
              return name.includes("/") ? [] : [name];
            }),
          ),
        ),
    )
    .map((site) => ({
      title: site.title,
      detail: site.root,
      source: { kind: "app", path: site.root },
    }));
}

export async function readTables(workspaceId: string, signal: AbortSignal): Promise<LibraryItem[]> {
  const items: LibraryItem[] = [];
  let after: string | null = null;
  do {
    const result = await bridge().dataset({
      action: "list",
      workspaceId,
      limit: 50,
      ...(after && { after }),
    });
    signal.throwIfAborted();
    if (result.kind === "collections-refused") throw collectionsRefusalError(result.refusal);
    if (result.kind !== "list") throw Error("Could not load tables.");
    for (const dataset of result.datasets) {
      const { datasetPath: path, datasetId, datasetAddressStatus } = dataset;
      if (
        !path ||
        dataset.archived ||
        isSharedWithMePath(path) ||
        (datasetAddressStatus && datasetAddressStatus !== "available")
      )
        continue;
      for (const table of dataset.tables) {
        const read = tableRead(dataset.operations, table.tableId);
        if (!read) continue;
        items.push({
          title: table.name,
          detail: dataset.name,
          source: { kind: "table", path, datasetId, tableId: table.tableId, name: table.name },
          fields: datasetColumnFields(table).filter(
            (field) =>
              read.fieldIds.includes(field.fieldId) &&
              !isGeneratedRecordIdField(field) &&
              supportsDatasetSort(field),
          ),
        });
      }
    }
    after = result.nextCursor;
  } while (after);
  return items;
}

export { isCanvasFolder } from "../../canvasFolder";

export function containingFolder(item: LibraryItem): string {
  const { source } = item;
  return source.kind === "app" ? source.path : dirnameOf(source.path);
}
