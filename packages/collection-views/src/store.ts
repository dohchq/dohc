import type {
  CollectionQueryCursor,
  CollectionQueryParams,
  CollectionQueryResult,
  CollectionQuerySort,
  CollectionRecord,
  CollectionRecordGroup,
  CollectionSummary,
  CollectionValue,
} from "@dohc/workspace-contracts";

/**
 * Runs one `collections.query` request. Hosts bind this to their transport:
 * the desktop renderer to its engine bridge, the SDK to its capability call.
 * The store never writes files or talks to an engine itself.
 */
export type CollectionQueryExecutor = (
  params: CollectionQueryParams,
) => Promise<CollectionQueryResult>;

export interface CollectionQueryInput {
  filter?: CollectionQueryParams["filter"];
  sort?: CollectionQuerySort[];
  groupBy?: string;
  search?: string;
  resolveRelations?: boolean;
}

export type CollectionStoreStatus = "idle" | "loading" | "ready" | "error";

export interface CollectionStoreState {
  status: CollectionStoreStatus;
  collection: CollectionSummary | null;
  records: CollectionRecord[];
  groups: CollectionRecordGroup[] | null;
  nextCursor: CollectionQueryCursor | null;
  error: string | null;
  query: CollectionQueryInput;
}

export interface CollectionStore {
  getState(): CollectionStoreState;
  subscribe(listener: () => void): () => void;
  /** Supply paths only when they cover every affected record, including resolved labels. */
  refresh(paths?: readonly string[]): Promise<void>;
  /** Merges `input` into the query, drops the cursor, and re-runs. */
  setQuery(input: Partial<CollectionQueryInput>): Promise<void>;
  /**
   * Fetches the next page and appends it. No-op without a cursor or while a
   * previous loadMore is still in flight, so hosts may call it eagerly
   * (scroll handlers, drain loops) without double-fetching a page.
   */
  loadMore(): Promise<void>;
}

export interface CollectionStoreOptions {
  collectionPath: string;
  executor: CollectionQueryExecutor;
  /** Transfer host read receipts only when a winning response reuses a record. */
  onReuseRecord?: (kept: CollectionRecord, fresh: CollectionRecord) => void;
}

function groupKey(value: CollectionValue): string {
  return JSON.stringify(value, (_key, raw: unknown) =>
    typeof raw === "bigint" ? `bigint:${raw}` : raw,
  );
}

function mergeGroups(
  existing: CollectionRecordGroup[] | null,
  incoming: CollectionRecordGroup[] | null,
): CollectionRecordGroup[] | null {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const merged = existing.map((group) => ({ ...group }));
  const byKey = new Map(merged.map((group) => [groupKey(group.value), group]));
  for (const group of incoming) {
    const match = byKey.get(groupKey(group.value));
    if (match) {
      match.records = [...match.records, ...group.records];
    } else {
      merged.push(group);
    }
  }
  return merged;
}

// Records are plain transport data, including nested values and bigint. Compare
// all of it, including validation, resolved labels and delivery status.
function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameData(value, right[index]))
    );
  if (Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameData((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
}

export function createCollectionStore(options: CollectionStoreOptions): CollectionStore {
  const { collectionPath, executor } = options;
  const listeners = new Set<() => void>();
  // A monotonically increasing token guards every async response: only the
  // latest request may write state, so a slow response can never clobber a
  // newer one.
  let requestToken = 0;
  let loadingMore: symbol | null = null;

  let state: CollectionStoreState = {
    status: "idle",
    collection: null,
    records: [],
    groups: null,
    nextCursor: null,
    error: null,
    query: {},
  };

  function setState(next: Partial<CollectionStoreState>): void {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }

  function reuse(previous: CollectionRecord | undefined, fresh: CollectionRecord) {
    if (!previous || !sameData(previous, fresh)) return fresh;
    options.onReuseRecord?.(previous, fresh);
    return previous;
  }

  function refresh(paths?: readonly string[]) {
    const { query, records, status, groups } = state;
    // Overlapping invalidations must include the earlier edit too. Only a
    // settled, unfiltered view has a known path/id position for each file.
    const index =
      status === "ready" &&
      !loadingMore &&
      !groups &&
      paths?.length === 1 &&
      !query.filter &&
      !query.search &&
      !query.groupBy &&
      !query.sort?.length
        ? records.findIndex((record) => record.path === paths[0])
        : -1;
    return run(query, null, records.length, index);
  }

  async function run(
    query: CollectionQueryInput,
    cursor: CollectionQueryCursor | null,
    restore = 0,
    index = -1,
  ): Promise<void> {
    const token = ++requestToken;
    if (!cursor) {
      loadingMore = null;
      setState({ status: "loading", query });
    }
    try {
      if (index >= 0) {
        const previous = state.records[index - 1];
        const current = state.records[index]!;
        const page = await executor({
          collectionPath,
          ...query,
          limit: 1,
          ...(previous
            ? { cursor: { sortValues: [], recordPath: previous.path, recordId: previous.id } }
            : {}),
        });
        if (token !== requestToken) return;
        const fresh = page.records[0];
        // A deletion, rename or replacement shifts the page. Restore the
        // full depth below instead of overwriting a neighbour or losing a row.
        const hasMore = index < state.records.length - 1 || state.nextCursor !== null;
        if (
          sameData(page.collection, state.collection) &&
          (page.nextCursor !== null) === hasMore &&
          page.records.length === 1 &&
          fresh?.id === current.id &&
          fresh.path === current.path
        ) {
          const records = state.records.slice();
          records[index] = reuse(current, fresh);
          setState({ status: "ready", collection: page.collection, records, error: null });
          return;
        }
      }
      // An invalidation must not briefly replace a long table with page one.
      // Restore its loaded depth before publishing, within the engine's 500-row limit.
      const records = cursor ? state.records.slice() : [];
      let groups = cursor ? state.groups : null;
      let next = cursor;
      let result: CollectionQueryResult;
      do {
        result = await executor({
          collectionPath,
          ...query,
          ...(next ? { cursor: next } : {}),
          ...(restore > 100 ? { limit: Math.min(500, restore - records.length) } : {}),
        });
        if (token !== requestToken) return;
        records.push(...result.records);
        groups = mergeGroups(groups, result.groups);
        next = result.nextCursor;
      } while (next && result.records.length > 0 && records.length < restore);
      // Reconcile after the final token check. A superseded page must never
      // advance a retained record's write acknowledgements.
      if (
        !cursor &&
        state.records.length &&
        result.collection.objectId === state.collection?.objectId
      ) {
        const previous = new Map(state.records.map((record) => [record.path, record]));
        for (const [i, record] of records.entries())
          records[i] = reuse(previous.get(record.path), record);
        if (groups) {
          const byPath = new Map(records.map((record) => [record.path, record]));
          groups = groups.map((group) => ({
            ...group,
            records: group.records.map((record) => byPath.get(record.path) ?? record),
          }));
        }
      }
      setState({
        status: "ready",
        collection: result.collection,
        records,
        groups,
        nextCursor: result.nextCursor,
        error: null,
      });
    } catch (error) {
      if (token !== requestToken) return;
      setState({
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    setQuery: (input) => run({ ...state.query, ...input }, null),
    loadMore() {
      if (loadingMore || !state.nextCursor || state.status !== "ready") {
        return Promise.resolve();
      }
      const pageRequest = Symbol("page-request");
      loadingMore = pageRequest;
      return run(state.query, state.nextCursor).finally(() => {
        if (loadingMore === pageRequest) loadingMore = null;
      });
    },
  };
}
