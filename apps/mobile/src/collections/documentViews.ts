import { collectionWords } from "@dohc/interface-words/collections";
import { compareCodePoints } from "@dohc/workspace-contracts/chat-order";
import type { FieldDefinition, ViewSort } from "@dohc/workspace-contracts/collection";
import type { RecordValue } from "../server/phoneCollections";
import type {
  DocumentCollectionRecord,
  DocumentCollectionSummary,
} from "../server/phoneDocumentCollections";
import { dateOf, dayOf, rowText, shownValue } from "./collectionFields";

// How a document Collection's records show on the phone: its views, the filter, and the groups a board or a calendar
// puts them in. Everything here reads only the records the phone has read.

/** A sort the phone applies to the records it has read: by title when `field` is null. */
export type RecordSort = { readonly field: string | null; readonly ascending: boolean };

/** A way to show the records: a list, a board grouped by one field, or a calendar by one date field. */
export type PhoneView = { readonly name: string; readonly sort: readonly ViewSort[] } & (
  | { readonly kind: "list" }
  | { readonly kind: "board"; readonly field: FieldDefinition }
  | { readonly kind: "calendar"; readonly field: string }
);

/**
 * The Collection's saved views, as the phone can show them, then the ones the phone adds: a List when no saved view
 * lists the records, a Board by the first select field and a Calendar by the first date field when no saved view is
 * one. A board whose field is gone groups by the first select field, and a calendar's falls back to the first date
 * field, as on the desktop; one with neither is left out.
 */
export function phoneViews(collection: DocumentCollectionSummary): readonly PhoneView[] {
  const { fields } = collection;
  const select = fields.find((field) => field.type === "select");
  const dates = fields.filter((field) => field.type === "date");
  const views: PhoneView[] = [];
  for (const view of collection.views ?? []) {
    if (!view) continue;
    const base = { name: view.name, sort: view.sort };
    if (view.kind === "table") views.push({ ...base, kind: "list" });
    else if (view.kind === "board") {
      const field = fields.find((f) => f.name === view.groupBy && f.type !== "button") ?? select;
      if (field) views.push({ ...base, kind: "board", field });
    } else {
      const field = dates.find((f) => f.name === view.dateField) ?? dates[0];
      if (field) views.push({ ...base, kind: "calendar", field: field.name });
    }
  }
  const has = (kind: PhoneView["kind"]) => views.some((view) => view.kind === kind);
  if (!has("list")) views.unshift({ name: collectionWords.list, sort: [], kind: "list" });
  if (!has("board") && select)
    views.push({ name: collectionWords.board, sort: [], kind: "board", field: select });
  if (!has("calendar") && dates[0])
    views.push({
      name: collectionWords.calendar,
      sort: [],
      kind: "calendar",
      field: dates[0].name,
    });
  return views;
}

/** Relation labels keyed as `shownValue` reads them: by each ID's JSON. */
export const toJsonKeyLabels = (raw?: Readonly<Record<string, string>>) =>
  raw
    ? Object.fromEntries(Object.entries(raw).map(([id, label]) => [JSON.stringify(id), label]))
    : {};

export const viewKeyOf = (view: PhoneView) => `${view.kind}:${view.name}`;

/** The view whose key is `key`, or the first when none is. */
export const chosenView = (views: readonly PhoneView[], key: string | null): PhoneView | null =>
  views.find((view) => viewKeyOf(view) === key) ?? views[0] ?? null;

/** Whether a view needs every record the phone can read: a board, a calendar, or a sorted list. */
export const viewReadsAll = (view: PhoneView | null) =>
  view !== null && (view.kind !== "list" || view.sort.length > 0);

export const isEmptyValue = (value: RecordValue | undefined) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/** A relation's values: the records the server placed, which show as links, and any other value, shown as text. */
export function splitRelation(
  value: RecordValue | undefined,
  paths: Readonly<Record<string, string>>,
): { linked: string[]; unlinked: RecordValue[] } {
  const linked: string[] = [];
  const unlinked: RecordValue[] = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item === "string" && Object.hasOwn(paths, item)) linked.push(item);
    else if (!isEmptyValue(item)) unlinked.push(item!);
  }
  return { linked, unlinked };
}

const valueKinds = ["undefined", "null", "boolean", "number", "string", "array", "object"];
const valueKind = (value: RecordValue | undefined) =>
  valueKinds.indexOf(value === null ? "null" : Array.isArray(value) ? "array" : typeof value);

function compareSavedValues(a: RecordValue | undefined, b: RecordValue | undefined): number {
  if (a === b) return 0;
  const kind = valueKind(a) - valueKind(b);
  if (kind) return kind;
  if (typeof a === "number" || typeof a === "boolean") return Number(a) - Number(b);
  if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b);
  return compareCodePoints(JSON.stringify(a), JSON.stringify(b));
}

/** The desktop query breaks ties by path. The phone keeps one record per path. */
export function sortViewRecords(
  records: readonly DocumentCollectionRecord[],
  sort: readonly ViewSort[],
): readonly DocumentCollectionRecord[] {
  if (!sort.length) return records;
  return [...records].sort((a, b) => {
    for (const { field, direction } of sort) {
      const x = Object.hasOwn(a.values, field) ? a.values[field] : undefined;
      const y = Object.hasOwn(b.values, field) ? b.values[field] : undefined;
      const order = compareSavedValues(x, y);
      if (order) return direction === "asc" ? order : -order;
    }
    return compareCodePoints(a.path, b.path);
  });
}

function compareValues(a: RecordValue, b: RecordValue): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/** The records in `sort`'s order, with empty values last in either direction. */
export function sortRecords(
  records: readonly DocumentCollectionRecord[],
  sort: RecordSort | null,
): readonly DocumentCollectionRecord[] {
  if (!sort) return records;
  const { field, ascending } = sort;
  const valueOf = (record: DocumentCollectionRecord) =>
    field === null ? record.title : record.values[field];
  return [...records].sort((a, b) => {
    const x = valueOf(a);
    const y = valueOf(b);
    const xEmpty = isEmptyValue(x);
    const yEmpty = isEmptyValue(y);
    if (xEmpty || yEmpty || x === undefined || y === undefined)
      return Number(xEmpty) - Number(yEmpty);
    return ascending ? compareValues(x, y) : compareValues(y, x);
  });
}

const FILTERABLE: ReadonlySet<FieldDefinition["type"]> = new Set([
  "select",
  "multi-select",
  "checkbox",
  "relation",
]);
export const filterFields = (fields: readonly FieldDefinition[]) =>
  fields.filter((field) => FILTERABLE.has(field.type));

/** Records whose `field` holds `value`; null means empty, and a checkbox that isn't checked is `false`. */
export type RecordFilter = {
  readonly field: FieldDefinition;
  readonly value: string | boolean | null;
  readonly label: string;
};

function matches(record: DocumentCollectionRecord, filter: RecordFilter): boolean {
  const value = record.values[filter.field.name];
  if (filter.field.type === "checkbox") return (value === true) === (filter.value === true);
  if (filter.value === null) return isEmptyValue(value);
  return Array.isArray(value) ? value.includes(filter.value) : value === filter.value;
}

export const filterRecords = (
  records: readonly DocumentCollectionRecord[],
  filter: RecordFilter | null,
): readonly DocumentCollectionRecord[] =>
  filter ? records.filter((record) => matches(record, filter)) : records;

/**
 * The values a filter on `field` can pick: a checkbox's two states; a select's options; a relation's linked records
 * among those read, by name. Each but a checkbox ends with Empty.
 */
export function filterChoices(
  field: FieldDefinition,
  records: readonly DocumentCollectionRecord[],
  relationLabels: Readonly<Record<string, string>>,
): ReadonlyArray<{ readonly label: string; readonly value: string | boolean | null }> {
  if (field.type === "checkbox")
    return [
      { label: collectionWords.checked, value: true },
      { label: collectionWords.notChecked, value: false },
    ];
  const empty = { label: collectionWords.emptyProperty, value: null };
  if (field.type === "select" || field.type === "multi-select")
    return [...field.options.map((option) => ({ label: option, value: option })), empty];
  const ids = new Set<string>();
  for (const record of records) {
    const value = record.values[field.name];
    for (const item of Array.isArray(value) ? value : [value])
      if (typeof item === "string" && item) ids.add(item);
  }
  return [
    ...[...ids]
      .map((id) => ({
        label: Object.hasOwn(relationLabels, id) ? relationLabels[id]! : id,
        value: id,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    empty,
  ];
}

/** The type the phone shows a field's values as: a person's ID, and a button's nothing, as text. */
export const shownType = (field: FieldDefinition) =>
  field.type === "person" || field.type === "button" ? "text" : field.type;

export interface RecordSection {
  readonly key: string;
  readonly title: string;
  readonly data: readonly DocumentCollectionRecord[];
}

/**
 * A board's lanes, one per value of `field` among the records, as the desktop orders its columns: the records
 * without a value first, then a select's options in its order, then any other value as it first appears. A checkbox
 * has two lanes, checked and not. Lanes without records are left out.
 */
export function boardSections(
  records: readonly DocumentCollectionRecord[],
  field: FieldDefinition,
  relationLabels: Readonly<Record<string, string>>,
): readonly RecordSection[] {
  const checkbox = field.type === "checkbox";
  const keyOf = (value: RecordValue | undefined) =>
    checkbox ? String(value === true) : isEmptyValue(value) ? "" : JSON.stringify(value);
  const lanes = new Map<string, { title: string; data: DocumentCollectionRecord[] }>();
  const lane = (key: string, title: () => string) => {
    let found = lanes.get(key);
    if (!found) lanes.set(key, (found = { title: title(), data: [] }));
    return found;
  };
  // The order lanes take before any record lands in them.
  if (!checkbox) lane("", () => collectionWords.noValueFor(field.name));
  if (field.type === "select")
    for (const option of field.options) lane(JSON.stringify(option), () => option);
  if (checkbox) {
    lane("true", () => collectionWords.checked);
    lane("false", () => collectionWords.notChecked);
  }
  const labels = toJsonKeyLabels(relationLabels);
  for (const record of records) {
    const value = record.values[field.name];
    lane(
      keyOf(value),
      () =>
        rowText(shownValue({ type: shownType(field) }, value, {}, labels), field.name) ??
        collectionWords.noValueFor(field.name),
    ).data.push(record);
  }
  return [...lanes].flatMap(([key, { title, data }]) =>
    data.length ? [{ key, title, data }] : [],
  );
}

/**
 * A calendar's days, earliest first, each with its records in the order given; records whose date is missing or not
 * a real day last, under No date. `today` names the section for today. `todayIndex` points at it, or else at the
 * first day after it, or with every day past, at the last.
 */
export function calendarSections(
  records: readonly DocumentCollectionRecord[],
  dateField: string,
  today: Date,
): { readonly sections: readonly RecordSection[]; readonly todayIndex: number } {
  const days = new Map<string, DocumentCollectionRecord[]>();
  const undated: DocumentCollectionRecord[] = [];
  for (const record of records) {
    const value = record.values[dateField];
    const day = typeof value === "string" && dateOf(value) ? value : null;
    if (day === null) undated.push(record);
    else {
      const held = days.get(day);
      if (held) held.push(record);
      else days.set(day, [record]);
    }
  }
  // A day as a header writes it, such as "Fri, Dec 11, 2026", in the phone's locale and time zone now.
  const header = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const dayTitle = (date: Date) => header.format(date);
  const todayKey = dayOf(today);
  const sorted = [...days].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sections: RecordSection[] = sorted.map(([day, data]) => ({
    key: day,
    title:
      day === todayKey ? collectionWords.todayOn(dayTitle(dateOf(day)!)) : dayTitle(dateOf(day)!),
    data,
  }));
  const upcoming = sorted.findIndex(([day]) => day >= todayKey);
  if (undated.length) sections.push({ key: "", title: collectionWords.noDate, data: undated });
  return { sections, todayIndex: upcoming === -1 ? Math.max(0, sorted.length - 1) : upcoming };
}
