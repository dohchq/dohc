import { collectionWords } from "@dohc/interface-words/collections";
import { isDatasetWebAddress } from "@dohc/security-contract/dataset";
import { parseTypedNumber, typedNumberText } from "@dohc/workspace-contracts/typed-number";
import {
  isRelationKey,
  type CollectionField,
  type CollectionRecord,
  type CollectionTable,
  type CreateCollectionField,
  type RecordId,
  type RecordValue,
  type RelationLabels,
} from "../server/phoneCollections";
import { formatDay } from "../dateFormat";
import { routeParam } from "../workspace/fileRoute";

// How the phone shows a record's values, read-only and plain, by field type.

export type ShownValue =
  | { readonly kind: "empty" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "check"; readonly checked: boolean }
  /** A web address, which opens through the external-link rule (@dohc/workspace-contracts/browser-url). */
  | { readonly kind: "link"; readonly url: string }
  | { readonly kind: "attachment"; readonly fileId: string; readonly name: string };

export const initialDrafts = (
  fields: readonly CreateCollectionField[],
  submitted?: Readonly<Record<string, RecordValue>>,
): Record<string, Draft> =>
  Object.fromEntries(
    fields.map((field) => [
      field.fieldId,
      draftOf(
        field,
        submitted && Object.hasOwn(submitted, field.fieldId)
          ? submitted[field.fieldId]
          : field.default,
        { emptyDate: true },
      ),
    ]),
  );

const EMPTY: ShownValue = { kind: "empty" };
const isEmpty = (value: RecordValue) =>
  value === null || value === "" || (Array.isArray(value) && value.length === 0);
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
let fieldOffset = Number.NaN;
let momentFormat: Intl.DateTimeFormat;
function ensureFieldFormats() {
  const offset = new Date().getTimezoneOffset();
  if (offset === fieldOffset) return;
  fieldOffset = offset;
  momentFormat = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const plain = (value: RecordValue): string =>
  Array.isArray(value)
    ? value.map(plain).join(", ")
    : typeof value === "object" && value !== null
      ? JSON.stringify(value)
      : String(value);

/** A date as the phone's locale writes it: a day alone, or a day and time. Anything else as it is. */
function date(value: string): string {
  const day = dateOf(value);
  if (day) return formatDay(day);
  if (DAY.test(value)) return value;
  ensureFieldFormats();
  const moment = new Date(value);
  return Number.isNaN(moment.getTime()) ? value : momentFormat.format(moment);
}

/** One field's value. `files` names attached files by ID; `relationLabels` maps JSON-encoded keys to labels. */
export function shownValue(
  field: Pick<CollectionField, "type">,
  value: RecordValue | undefined,
  files: Readonly<Record<string, string>>,
  relationLabels?: Readonly<Record<string, string>>,
): ShownValue {
  if (field.type === "checkbox") return { kind: "check", checked: value === true };
  if (value === undefined || isEmpty(value)) return EMPTY;
  switch (field.type) {
    case "date":
      return { kind: "text", text: typeof value === "string" ? date(value) : plain(value) };
    case "url":
      return typeof value === "string"
        ? { kind: "link", url: value }
        : { kind: "text", text: plain(value) };
    case "attachment":
      return typeof value === "string"
        ? { kind: "attachment", fileId: value, name: files[value] ?? collectionWords.attachedFile }
        : { kind: "text", text: plain(value) };
    case "relation": {
      const label = (item: RecordValue) => relationLabels?.[JSON.stringify(item)] ?? plain(item);
      return {
        kind: "text",
        text: Array.isArray(value) ? value.map(label).join(", ") : label(value),
      };
    }
    default:
      return { kind: "text", text: plain(value) };
  }
}

/** A value as one line of a record's row: a link's address, and a checkbox as its field's name only when checked. */
export function rowText(shown: ShownValue, fieldName: string): string | null {
  switch (shown.kind) {
    case "empty":
      return null;
    case "check":
      return shown.checked ? fieldName : null;
    case "link":
      return shown.url;
    case "attachment":
      return shown.name;
    default:
      return shown.text;
  }
}

/** A value alone, where an empty one and an unticked box still need words. */
export function fieldText(shown: ShownValue, fieldName: string): string {
  if (shown.kind === "check")
    return shown.checked ? collectionWords.checked : collectionWords.notChecked;
  return rowText(shown, fieldName) ?? collectionWords.emptyValue;
}

/** What the record holds now, for an editor that starts from an unsaved change. Null when the two are the same. */
export function heldInstead(
  field: Pick<CollectionField, "name" | "type">,
  start: RecordValue,
  current: RecordValue,
  files: Readonly<Record<string, string>>,
  relationLabels: Readonly<Record<string, string>>,
): string | null {
  if (JSON.stringify(start) === JSON.stringify(current)) return null;
  return fieldText(shownValue(field, current, files, relationLabels), field.name);
}

/** The field that names a record in its row and its title: the table's primary field, or its first. */
export const leadField = (table: CollectionTable) =>
  table.fields.find((field) => field.fieldId === table.primaryFieldId) ?? table.fields[0];

/** A record's name, from the field that names it: Untitled when it has none, or only spaces, as on the desktop. */
export function recordName(
  lead: CollectionField | null,
  values: Readonly<Record<string, RecordValue>>,
  files: Readonly<Record<string, string>>,
  relations?: RelationLabels,
): string {
  const text =
    lead &&
    rowText(shownValue(lead, values[lead.fieldId], files, relations?.[lead.fieldId]), lead.name);
  return text?.trim() ? text : collectionWords.untitledRecord;
}

export const supportsSearch = (fields: readonly Pick<CollectionField, "type">[]): boolean =>
  fields.some((f) => f.type === "text" || f.type === "url" || f.type === "select");

/** Opens the editor of the open record's field, on `value` instead of the record's when one is given. */
export const fieldEditorRoute = (field: string, value?: RecordValue) => ({
  pathname: "/collection-field" as const,
  params: { field, ...(value === undefined ? {} : { value: routeParam(JSON.stringify(value)) }) },
});

export const hasFieldEditor = (field: Pick<CollectionField, "type" | "relation">) =>
  field.type !== "vector" && (field.type !== "relation" || !!field.relation);

/**
 * A date field's day, `YYYY-MM-DD` as the Collection takes it, at local midnight; null for anything else. Read in local
 * calendar terms, never through UTC, so a picker shows the stored day in every time zone.
 */
export function dateOf(day: string): Date | null {
  const match = DAY.exec(day);
  if (!match) return null;
  const date = new Date(2000, 0, 1);
  // setFullYear, unlike the constructor, keeps years before 100.
  date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return dayOf(date) === day ? date : null;
}

/** The local calendar day a picked date falls on, as a date field stores it. */
export function dayOf(date: Date): string {
  const pad = (part: number, width = 2) => String(part).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Android's MaterialDatePicker reads its initial selection timestamp in UTC. Pairing `materialPickerDate`
 * with `timeZoneName: "UTC"` and `utcDayOf` avoids both east-of-UTC off-by-one shifts and DST gap rollovers.
 */
export function materialPickerDate(date: Date): Date {
  const utc = new Date(0);
  // setUTCFullYear, unlike Date.UTC, keeps years before 100.
  utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  return utc;
}

/** The UTC calendar day a UTC-pinned picker returned, as a date field stores it. */
export function utcDayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export type Draft = string | boolean | readonly RecordId[];

/** Keep schema order and include choices that disappeared after the value was saved. */
export function selectOptions(options: readonly string[], chosen: readonly string[]) {
  return [...new Set([...options, ...chosen])];
}

/** A date starts from today when editing alone and empty, or empty in a multi-field form. */
export function draftOf(
  field: Pick<CollectionField, "type" | "relation">,
  value: RecordValue | undefined,
  options?: { readonly emptyDate?: boolean },
): Draft {
  switch (field.type) {
    case "date":
      return typeof value === "string" && dateOf(value)
        ? value
        : options?.emptyDate
          ? ""
          : dayOf(new Date());
    case "checkbox":
      return value === true;
    case "select":
      return typeof value === "string" ? [value] : [];
    case "multi-select":
      return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
    case "relation":
      return field.relation?.many
        ? Array.isArray(value)
          ? value.filter(isRelationKey)
          : []
        : isRelationKey(value)
          ? [value]
          : [];
    default:
      if (field.type === "number" && typeof value === "number") return typedNumberText(value);
      return typeof value === "string" || typeof value === "number" ? String(value) : "";
  }
}

/**
 * The value an editor saves, which the Collection checks; empty saves as null. Null for text that isn't a number, which
 * the editor keeps rather than send as null and empty the field.
 */
export function valueOf(
  field: Pick<CollectionField, "type" | "options" | "relation">,
  draft: Draft,
): { readonly value: RecordValue } | null {
  if (field.type === "checkbox") return { value: draft === true };
  if (field.type === "select" || field.type === "multi-select") {
    // Keep unlisted choices visible to validation until the person explicitly clears them.
    const selected = Array.isArray(draft)
      ? draft.filter((item): item is string => typeof item === "string")
      : [];
    const chosen = selectOptions(field.options, selected).filter((item) => selected.includes(item));
    return { value: field.type === "multi-select" ? chosen : (chosen[0] ?? null) };
  }
  if (field.type === "relation") {
    const chosen = Array.isArray(draft) ? draft.filter(isRelationKey) : [];
    return { value: field.relation?.many ? chosen : (chosen[0] ?? null) };
  }
  if (typeof draft !== "string") return { value: null };
  if (field.type === "text") return { value: draft === "" ? null : draft };
  const typed = draft.trim();
  if (typed === "") return { value: null };
  if (field.type !== "number") return { value: typed };
  const number = parseTypedNumber(typed);
  return number === null ? null : { value: number };
}

/** What an editor holds, as text to copy when it can't be saved. Null when it holds nothing. */
export function draftText(
  field: Pick<CollectionField, "name" | "type" | "options" | "relation">,
  draft: Draft,
): string | null {
  if (typeof draft === "string") return draft || null;
  if (Array.isArray(draft) && draft.length === 0) return null;
  return fieldText(shownValue(field, valueOf(field, draft)?.value, {}), field.name);
}

/**
 * A change the server refused because someone else changed the record first. `seen` is the newer value once it is on
 * screen, with its version: saving again replaces that one, never one that arrived later.
 */
export interface Conflict {
  readonly refused: number;
  readonly seen?: { readonly version: number; readonly text: string };
}

/** `conflict` once a read has the newer record. What the person has already seen stays. */
export function seeConflict(
  conflict: Conflict,
  row: Pick<CollectionRecord, "version" | "values"> | undefined,
  field: Pick<CollectionField, "fieldId" | "name" | "type">,
  files: Readonly<Record<string, string>>,
): Conflict {
  if (conflict.seen || row?.version == null || row.version <= conflict.refused) return conflict;
  const text = fieldText(shownValue(field, row.values[field.fieldId], files), field.name);
  return { ...conflict, seen: { version: row.version, text } };
}

export function draftProblem(
  field: Pick<CreateCollectionField, "name" | "type" | "required" | "options" | "relation">,
  draft: Draft,
): string | null {
  const parsed = valueOf(field, draft);
  if (!parsed) return collectionWords.enterNumber;
  const v = parsed.value;
  if (isEmpty(v)) {
    if (!field.required) return null;
    return ["relation", "select", "multi-select", "date", "attachment"].includes(field.type)
      ? collectionWords.chooseField(field.name)
      : collectionWords.enterField(field.name);
  }
  if (field.type === "url" && typeof v === "string" && !isDatasetWebAddress(v))
    return collectionWords.enterUrl;
  if (field.type === "relation" && field.relation?.many && Array.isArray(v) && v.length > 100)
    return collectionWords.tooManyRelations;
  return null;
}
