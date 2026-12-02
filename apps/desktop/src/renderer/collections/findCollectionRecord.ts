import type {
  CollectionQueryCursor,
  CollectionQueryParams,
  CollectionQueryResult,
  CollectionRecord,
} from "@dohc/workspace-contracts";

export const FIND_RECORD_PAGE = 500;
export const FIND_RECORD_LIMIT = 5000;

export type RecordPlace = CollectionQueryCursor | undefined;
export type CollectionRecordSearch =
  | { status: "found"; record: CollectionRecord; place: RecordPlace }
  | { status: "gone" }
  | { status: "limit" };

export async function findCollectionRecord(
  read: (params: CollectionQueryParams) => Promise<CollectionQueryResult | null>,
  collectionPath: string,
  recordId: string,
  options: {
    known?: { place: RecordPlace } | null;
    resolveRelations: boolean;
    superseded: () => boolean;
  },
): Promise<CollectionRecordSearch | null> {
  const page = (cursor: RecordPlace, limit: number) =>
    read({
      collectionPath,
      resolveRelations: options.resolveRelations,
      limit,
      ...(cursor ? { cursor } : {}),
    });
  if (options.known) {
    const first = await page(options.known.place, 1);
    if (!first || options.superseded()) return null;
    const record = first.records[0];
    if (record?.id === recordId) {
      return { status: "found", record, place: options.known.place };
    }
  }
  let cursor: RecordPlace;
  for (let seen = 0; seen < FIND_RECORD_LIMIT; seen += FIND_RECORD_PAGE) {
    if (options.superseded()) return null;
    const result = await page(cursor, FIND_RECORD_PAGE);
    if (!result || options.superseded()) return null;
    const at = result.records.findIndex((entry) => entry.id === recordId);
    if (at >= 0) {
      const before = result.records[at - 1];
      return {
        status: "found",
        record: result.records[at]!,
        place: before ? { sortValues: [], recordPath: before.path, recordId: before.id } : cursor,
      };
    }
    if (result.nextCursor === null) return { status: "gone" };
    cursor = result.nextCursor;
  }
  return { status: "limit" };
}
