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
};

export const sameRecord = (a: RecordTarget, b: WorkDestination | undefined) =>
  b?.kind === "record" &&
  a.datasetId === b.datasetId &&
  a.tableId === b.tableId &&
  a.recordId === b.recordId;

type Operations = ReturnType<typeof collectionOperations>;
type Answer = Awaited<ReturnType<Operations["record"]>>;
type DetailLevel = "summary" | "all";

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
  return {
    kind: "record",
    table: table.name,
    name: recordName(lead, record.values, files, relations),
    details: summary ? details.slice(0, 2) : details,
  };
}

/** One refresh. Share each description, and keep a large canvas from launching a request per card at once. */
export async function readRecordPreviews(
  operations: Operations,
  records: readonly (readonly [string, RecordTarget])[],
  current: (ref: string, to: RecordTarget) => boolean,
  show: (ref: string, source: RecordPreview | null) => void,
  detail: DetailLevel = "summary",
) {
  const descriptions = new Map<string, Promise<CollectionDescription>>();
  const pending = records.values();
  async function next() {
    for (const [ref, to] of pending) {
      if (!current(ref, to)) continue;
      const { datasetId, tableId, recordId } = to;
      let source: RecordPreview | null = null;
      try {
        const reading = descriptions.get(datasetId) ?? operations.describe(datasetId);
        descriptions.set(datasetId, reading);
        const description = await reading;
        if (!current(ref, to)) continue;
        const table = description.tables.find((t) => t.tableId === tableId);
        if (table?.canRead) {
          const answer = await operations.record(datasetId, table, recordId);
          if (answer.history === description.history) source = preview(table, answer, detail);
        }
      } catch {
        // Never fall back to a previous value or the list. A tap checks again.
      }
      if (current(ref, to)) show(ref, source);
    }
  }
  await Promise.all([next(), next(), next()]);
}
