import { PHONE_RECORD_BATCH } from "@dohc/workspace-contracts/phone-reads";
import { fieldText, leadField, recordName, shownValue } from "./collectionFields";
import type {
  collectionOperations,
  CollectionDescription,
  CollectionTable,
} from "../server/phoneCollections";
import type { WorkDestination } from "../server/workspaceReads";

export type RecordTarget = Extract<WorkDestination, { kind: "record" }>;
type Detail = { fieldId: string; label: string; value: string; highlighted: boolean };
export type RecordPreview = {
  kind: "record";
  table: string;
  name: string;
  details?: readonly Detail[];
  /** It shows a relation, whose label can be from another Collection, which may stop being shown here at any time. */
  linked?: true;
};

export const sameRecord = (a: RecordTarget, b: WorkDestination | undefined) =>
  b?.kind === "record" &&
  a.datasetId === b.datasetId &&
  a.tableId === b.tableId &&
  a.recordId === b.recordId;

type Operations = ReturnType<typeof collectionOperations>;
type Answer = Awaited<ReturnType<Operations["record"]>>;
type DetailLevel = "summary" | "all";
/** A reference, and the record it names. */
type Placed = readonly [string, RecordTarget];

function preview(
  table: CollectionTable,
  { record, files, relations }: Answer,
  level: DetailLevel,
): RecordPreview | null {
  if (!record) return null;
  const lead = leadField(table);
  const details: Detail[] = [];
  // The summary gives a choice or check (often a status) the first line. Expanded evidence keeps table order.
  const summary = level === "summary";
  for (const field of table.fields) {
    if (field === lead || (summary && field.type === "vector")) continue;
    const highlighted = field.type === "select" || field.type === "checkbox";
    if (summary && details.length === 2 && !highlighted) continue;
    const raw = record.values[field.fieldId];
    if (raw == null) continue;
    const shown = shownValue(field, raw, files, relations[field.fieldId]);
    if (shown.kind === "empty") continue;
    const value = fieldText(shown, field.name).trim();
    if (!value) continue;
    const detail = { fieldId: field.fieldId, label: field.name, value, highlighted };
    if (summary && highlighted && !details[0]?.highlighted) details.unshift(detail);
    else details.push(detail);
    if (summary && details.length >= 2 && details[0]?.highlighted) break;
  }
  const kept = summary ? details.slice(0, 2) : details;
  const linked = table.fields.some(
    (field) =>
      field.type === "relation" &&
      (field === lead || kept.some(({ fieldId }) => fieldId === field.fieldId)),
  );
  return {
    kind: "record",
    table: table.name,
    name: recordName(lead, record.values, files, relations),
    details: kept,
    ...(linked ? { linked } : {}),
  };
}

function grouped(items: readonly Placed[], key: (to: RecordTarget) => string) {
  const groups = new Map<string, Placed[]>();
  for (const item of items) {
    const group = groups.get(key(item[1]));
    if (group) group.push(item);
    else groups.set(key(item[1]), [item]);
  }
  return groups;
}

const READERS = 3;
/** Before a failed batch is tried again: the server allows a sign-in 2 requests a second. */
const RETRY_MS = 1_000;

/**
 * One refresh. Share each description, read a table's records together when the server can, and keep a large canvas from
 * launching all its requests at once.
 */
export async function readRecordPreviews(
  operations: Operations,
  records: readonly Placed[],
  current: (ref: string, to: RecordTarget) => boolean,
  show: (ref: string, source: RecordPreview | null) => void,
  detail: DetailLevel = "summary",
) {
  const wanted = (items: readonly Placed[]) => items.filter(([ref, to]) => current(ref, to));
  const queue: (() => Promise<void>)[] = [];

  /** Shows what a read gave each record, or unavailable. Never a previous value or the list. A tap checks again. */
  function answered(items: readonly Placed[], source: (to: RecordTarget) => RecordPreview | null) {
    for (const [ref, to] of wanted(items)) {
      let shown: RecordPreview | null = null;
      try {
        shown = source(to);
      } catch {}
      show(ref, shown);
    }
  }

  async function readOne(item: Placed, description: CollectionDescription, table: CollectionTable) {
    if (!wanted([item]).length) return;
    const { datasetId, recordId } = item[1];
    const answer = await operations.record(datasetId, table, recordId).catch(() => null);
    answered([item], () =>
      answer && answer.history === description.history ? preview(table, answer, detail) : null,
    );
  }

  async function readMany(
    asked: readonly Placed[],
    description: CollectionDescription,
    table: CollectionTable,
    again = false,
  ): Promise<void> {
    const items = wanted(asked);
    if (!items.length) return;
    const ids = [...new Set(items.map(([, to]) => to.recordId))];
    const answer = await operations
      .recordsById(description.datasetId, table, ids)
      .catch(() => null);
    if (!answer && !again) {
      // One refusal would leave every card of it unavailable, where single reads lose one each.
      await new Promise((done) => setTimeout(done, RETRY_MS));
      return readMany(items, description, table, true);
    }
    const ofHistory = answer?.history === description.history ? answer : null;
    // An answer that got through none of them would be asked for again forever.
    const later = (to: RecordTarget) =>
      !!ofHistory && ofHistory.unread.size < ids.length && ofHistory.unread.has(to.recordId);
    answered(
      items.filter(([, to]) => !later(to)),
      (to) => {
        const record = ofHistory?.records.get(to.recordId);
        return ofHistory && record ? preview(table, { ...ofHistory, record }, detail) : null;
      },
    );
    const rest = items.filter(([, to]) => later(to));
    if (rest.length) queue.unshift(() => readMany(rest, description, table));
  }

  /** Reads what's placed from one Collection, before the next one is described. */
  async function describe(datasetId: string, items: readonly Placed[]) {
    if (!wanted(items).length) return;
    const description = await operations.describe(datasetId).catch(() => null);
    const reads: typeof queue = [];
    for (const [tableId, placed] of grouped(items, (to) => to.tableId)) {
      const table = description?.tables.find((t) => t.tableId === tableId);
      if (!description || !table?.canRead) for (const [ref] of wanted(placed)) show(ref, null);
      else if (description.readsRecordsById && placed.length > 1)
        for (let i = 0; i < placed.length; i += PHONE_RECORD_BATCH) {
          const batch = placed.slice(i, i + PHONE_RECORD_BATCH);
          reads.push(() => readMany(batch, description, table));
        }
      else for (const item of placed) reads.push(() => readOne(item, description, table));
    }
    queue.unshift(...reads);
  }

  for (const [datasetId, items] of grouped(records, (to) => to.datasetId))
    queue.push(() => describe(datasetId, items));
  await new Promise<void>((done, failed) => {
    let reading = 0;
    const next = () => {
      if (!queue.length && !reading) return done();
      while (reading < READERS && queue.length) {
        reading++;
        queue.shift()!().then(() => {
          reading--;
          next();
        }, failed);
      }
    };
    next();
  });
}
