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
import type { CanvasView, Source } from "./types";
import { isWorkCard, type Layout } from "../../canvasLayout";

export type LibraryItem = {
  title: string;
  detail: string;
  source: Exclude<Source, { kind: "room" | "browser" }>;
  fields?: TransactionalField[];
  sourceFiles?: readonly string[];
  location?: WidgetLocation;
  excerpt?: string;
  // The line of the file's text that Search matched.
  line?: number;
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
      sourceFiles: site.sourceFiles,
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
          sourceFiles: [
            path,
            ...["schema.sql", "operations.js"].map(
              (name) => path.slice(0, path.lastIndexOf("/") + 1) + name,
            ),
          ],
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

export type WidgetLocation = {
  canvas: string;
  title: string;
  card: string;
  reference: string;
  view?: CanvasView;
};

export function sourceKey(source: LibraryItem["source"]) {
  return JSON.stringify(
    source.kind === "table"
      ? [source.kind, source.path, source.datasetId, source.tableId]
      : [source.kind, source.path],
  );
}

export function widgetLocations(layouts: readonly Layout[], sources?: ReadonlyMap<string, Source>) {
  const locations = new Map<string, WidgetLocation[]>();
  if (!sources) return locations;
  for (const layout of layouts) {
    for (const card of layout.cards) {
      const source = sources.get(card.reference);
      if (!source || !("path" in source) || !isWorkCard(card)) continue;
      const key = sourceKey(source);
      const places = locations.get(key) ?? [];
      places.push({
        canvas: layout.id,
        title: layout.title,
        card: card.id,
        reference: card.reference,
        view: source.kind === "table" ? card.view : undefined,
      });
      locations.set(key, places);
    }
  }
  return locations;
}

// The first batch can precede the reply to searchWorkspace.
export async function findContent(workspaceId: string, query: string, signal: AbortSignal) {
  const searchId = crypto.randomUUID();
  const files = new Map<string, string>();
  const lines = new Map<string, number>();
  let notice: string | undefined;
  const api = bridge();
  let unsubscribe: (() => void) | undefined;
  const done = new Promise<void>((resolve, reject) => {
    unsubscribe = api.onSearchResults((batch) => {
      if (batch.searchId !== searchId) return;
      for (const hit of batch.entries) {
        if (hit.surface === "chat" || files.has(hit.path)) continue;
        files.set(hit.path, hit.preview.trim());
        lines.set(hit.path, hit.line);
      }
      notice =
        batch.notice ??
        notice ??
        (batch.limitHit ? "Showing the first matches. Try more specific words." : undefined);
      if (batch.done) resolve();
    });
    signal.addEventListener(
      "abort",
      () => {
        void api.cancelWorkspaceSearch({ searchId }).catch(() => {});
        resolve();
      },
      { once: true },
    );
    api.searchWorkspace({ workspaceId, searchId, query }).then((result) => {
      if (result.status === "refused") reject(Error("This home is updating."));
    }, reject);
  });
  try {
    await done;
    return { files, lines, notice };
  } finally {
    unsubscribe?.();
  }
}
