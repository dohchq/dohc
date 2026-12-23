import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isAppFolder } from "@dohc/workspace-core/sites";
import { datasetColumnFields } from "@dohc/security-contract/dataset";
import { collectionsRefusalError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { dirnameOf } from "../path";
import {
  display,
  isGeneratedRecordIdField,
  parsePage,
  tableRead,
  type TransactionalField,
} from "../transactionalCollectionModel";
import { foldCase } from "../workbench/quick-open-rank";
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
  // How to read a table's records.
  read?: { operationId: string; revision: number; revisionSha256: string; fieldIds: string[] };
  // The table record that Search matched.
  recordId?: string;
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
          read: {
            operationId: read.operationId,
            revision: dataset.revision,
            revisionSha256: dataset.revisionSha256,
            fieldIds: read.fieldIds,
          },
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

const RECORDS_PER_TABLE = 5;
// A table also matches text it doesn't show, such as a record's generated id. Read past those.
const READ_PER_TABLE = 25;
const TABLES_AT_ONCE = 8;

/** The longest search a table's own read takes. */
export const MOST_RECORD_SEARCH = 200;

/**
 * Asks each table for the records holding `query`, as the table's own Search
 * does. It lists the tables each time, since a table refuses a read that
 * names rules it has since changed.
 */
export async function findRecords(
  workspaceId: string,
  query: string,
  hidden: (path: string) => boolean,
  signal: AbortSignal,
) {
  const tables = (await readTables(workspaceId, signal)).filter(
    ({ source }) => source.kind === "table" && !hidden(source.path),
  );
  const needle = foldCase(query);
  const items: LibraryItem[] = [];
  let missed = false;
  const search = async (table: LibraryItem): Promise<LibraryItem[]> => {
    const { source, read } = table;
    if (source.kind !== "table" || !read) return [];
    const reply = await bridge().dataset({
      action: "invoke",
      workspaceId,
      datasetPath: source.path,
      expectedDatasetId: source.datasetId,
      revision: read.revision,
      revisionSha256: read.revisionSha256,
      operationId: read.operationId,
      input: { limit: READ_PER_TABLE, search: query },
      idempotencyKey: crypto.randomUUID(),
    });
    if (reply.kind !== "invoked") throw Error("Could not search this table.");
    const found = parsePage(reply.result, read.fieldIds, READ_PER_TABLE).rows.flatMap((row) => {
      const shown = (table.fields ?? [])
        .map((field) => ({ name: field.name, value: display(row.values[field.fieldId]) }))
        .filter((field) => field.value);
      const match = shown.find((field) => foldCase(field.value).includes(needle));
      if (!match) return [];
      const first = shown[0]!;
      return {
        title: first.value,
        detail: table.title,
        ...(match === first ? {} : { excerpt: match.name + " · " + match.value }),
        source,
        recordId: String(row.id),
      };
    });
    return found.slice(0, RECORDS_PER_TABLE);
  };
  for (let at = 0; at < tables.length && !signal.aborted; at += TABLES_AT_ONCE) {
    const found = await Promise.allSettled(tables.slice(at, at + TABLES_AT_ONCE).map(search));
    for (const result of found) {
      if (result.status === "fulfilled") items.push(...result.value);
      else missed = true;
    }
  }
  return { items, missed };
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
