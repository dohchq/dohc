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
import { recordTitle } from "../transactionalVisualQueries";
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
  // The table record that Search matched, and the value it matched in.
  recordId?: string | number;
  canPlaceRecord?: boolean;
  found?: string;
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

export async function* datasetPages(
  workspaceId: string,
  signal: AbortSignal,
  includeArchived = false,
) {
  let after: string | null = null;
  do {
    const result = await bridge().dataset({
      action: "list",
      workspaceId,
      limit: 50,
      ...(includeArchived && { includeArchived }),
      ...(after && { after }),
    });
    signal.throwIfAborted();
    if (result.kind === "collections-refused") throw collectionsRefusalError(result.refusal);
    if (result.kind !== "list") throw Error("Could not load tables.");
    yield result.datasets;
    after = result.nextCursor;
  } while (after);
}

export async function readTables(workspaceId: string, signal: AbortSignal): Promise<LibraryItem[]> {
  const items: LibraryItem[] = [];
  for await (const datasets of datasetPages(workspaceId, signal)) {
    for (const dataset of datasets) {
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
          canPlaceRecord:
            !!table.primaryKeyFieldId && read.fieldIds.includes(table.primaryKeyFieldId),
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
  }
  return items;
}

const RECORDS_PER_TABLE = 5;
// A table also matches text it doesn't show, such as a record's generated id, so a search reads on past those.
const READ_AT_ONCE = 50;
const MOST_READS = 10;
// A table on a slow or unreachable server must not hold back the others.
const TABLE_TIME_MS = 3_000;
const TABLES_AT_ONCE = 4;
// A table that takes longer than this goes on searching beside the next ones.
const STEP_ASIDE_MS = 300;

async function readRecords(
  workspaceId: string,
  source: Extract<LibraryItem["source"], { kind: "table" }>,
  read: NonNullable<LibraryItem["read"]>,
  search: string,
  after: unknown,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const invocationId = crypto.randomUUID();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => {
    stopped.reject(signal.reason);
    void bridge()
      .dataset({ action: "cancelInvoke", workspaceId, invocationId })
      .catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const reply = await Promise.race([
      bridge().dataset({
        action: "invoke",
        workspaceId,
        datasetPath: source.path,
        expectedDatasetId: source.datasetId,
        revision: read.revision,
        revisionSha256: read.revisionSha256,
        operationId: read.operationId,
        input: { limit: READ_AT_ONCE, search, ...(after ? { after } : {}) },
        idempotencyKey: crypto.randomUUID(),
        invocationId,
      }),
      stopped.promise,
    ]);
    if (reply.kind !== "invoked") throw Error("Could not search this table.");
    return reply.result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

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
  include: (table: LibraryItem) => boolean,
  signal: AbortSignal,
  // Hears all the records found so far, each time a table answers.
  onFound: (items: LibraryItem[]) => void,
) {
  const tables = (await readTables(workspaceId, signal)).filter(include);
  const needle = foldCase(query);
  const items: LibraryItem[] = [];
  let missed = false;
  const search = async (table: LibraryItem) => {
    const { source, read } = table;
    if (source.kind !== "table" || !read) return;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(TABLE_TIME_MS)]);
    let after: unknown = null;
    let found = 0;
    for (let reads = 0; reads < MOST_READS; reads++) {
      const page = parsePage(
        await readRecords(workspaceId, source, read, query, after, stop),
        read.fieldIds,
        READ_AT_ONCE,
      );
      for (const row of page.rows) {
        const shown = (table.fields ?? [])
          .map((field) => ({ name: field.name, value: display(row.values[field.fieldId]) }))
          .filter((field) => field.value);
        const match = shown.find((field) => foldCase(field.value).includes(needle));
        if (!match) continue;
        const title = recordTitle(row, table.fields ?? []) ?? shown[0]!.value;
        items.push({
          title,
          detail: table.title,
          ...(match.value === title ? {} : { excerpt: match.name + " · " + match.value }),
          source,
          recordId: row.id,
          canPlaceRecord: table.canPlaceRecord,
          found: match.value,
        });
        if (++found === RECORDS_PER_TABLE) return;
      }
      if (page.nextCursor === null) return;
      after = page.nextCursor;
    }
    throw Error("This table has more records than one search reads.");
  };
  const waiting = tables.values();
  const searches: Promise<void>[] = [];
  const next = async () => {
    for (const table of waiting) {
      if (signal.aborted) return;
      const done = search(table).then(
        () => onFound([...items]),
        () => {
          missed = true;
        },
      );
      searches.push(done);
      await Promise.race([done, new Promise((free) => setTimeout(free, STEP_ASIDE_MS))]);
    }
  };
  await Promise.all(Array.from({ length: TABLES_AT_ONCE }, next));
  await Promise.all(searches);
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

/** Search keeps the list as its navigation fallback. Only the record goes on the canvas. */
export function recordSource({ source, recordId, canPlaceRecord, title }: LibraryItem) {
  if (source.kind !== "table" || recordId === undefined || !canPlaceRecord) return;
  const { kind, path, datasetId, tableId } = source;
  return { kind, path, datasetId, tableId, recordId, name: title } as const;
}

export function sourceKey(source: LibraryItem["source"], recordId?: string | number) {
  return JSON.stringify(
    source.kind === "table"
      ? [source.kind, source.path, source.datasetId, source.tableId, recordId ?? source.recordId]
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
        view: source.kind === "table" && source.recordId === undefined ? card.view : undefined,
      });
      locations.set(key, places);
    }
  }
  return locations;
}

/** A content search the engine refused because it is still recording the home's files. */
export class HomeUpdating extends Error {}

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
      if (result.status === "refused") reject(new HomeUpdating("This home is updating."));
    }, reject);
  });
  try {
    await done;
    return { files, lines, notice };
  } finally {
    unsubscribe?.();
  }
}
