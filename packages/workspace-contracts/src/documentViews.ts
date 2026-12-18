import { compareCodePoints } from "./chatOrder";
import type { FieldDefinition, ViewDefinition, ViewSort } from "./collection";

// What a saved View of a Document Collection shows, wherever it shows: the field it uses, the order its records
// take, and what a search finds. The engine runs these rules in SQL for the desktop; the phone and the relay run
// them over the records they read. crates/dohc-engine-domain/tests/fixtures/collection-view-cases.json holds the
// cases every one of them must agree on.

/** A field value as a View reads it: a `CollectionValue`, which a caller may hold read-only. */
export type DocumentViewValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | readonly DocumentViewValue[]
  | { readonly [key: string]: DocumentViewValue };

/** The field a View uses: a Board's grouping field, or a Calendar's date field. */
export type DocumentViewShape =
  | { readonly kind: "table" }
  | { readonly kind: "board"; readonly field: FieldDefinition }
  | { readonly kind: "calendar"; readonly field: FieldDefinition | null };

/**
 * How a saved View shows. A Board groups by the field it names, and shows as a table without one; reading the
 * schema already drops a name that points at a missing field or a button. A Calendar uses its date field, or the
 * first date field when that one is gone, no longer a date, or was never named; with no date field it has none.
 */
export function documentViewShape(
  view: Pick<ViewDefinition, "kind" | "groupBy" | "dateField">,
  fields: readonly FieldDefinition[],
): DocumentViewShape {
  if (view.kind === "board") {
    const field = fields.find((each) => each.name === view.groupBy && each.type !== "button");
    return field ? { kind: "board", field } : { kind: "table" };
  }
  if (view.kind === "calendar") {
    const dates = fields.filter((each) => each.type === "date");
    return {
      kind: "calendar",
      field: dates.find((each) => each.name === view.dateField) ?? dates[0] ?? null,
    };
  }
  return { kind: "table" };
}

const valueKinds = ["undefined", "null", "boolean", "number", "string", "array", "object"];
const valueKind = (value: DocumentViewValue | undefined) =>
  valueKinds.indexOf(
    value === null
      ? "null"
      : Array.isArray(value)
        ? "array"
        : typeof value === "bigint"
          ? "number"
          : typeof value,
  );

function compareNumbers(a: number | bigint, b: number | bigint): number {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0;
  // One exact integer against a float: compare the float's whole part, then its fraction.
  const flip = typeof a === "number";
  const integer = (flip ? b : a) as bigint;
  const float = (flip ? a : b) as number;
  const whole = BigInt(Math.floor(float));
  const order = integer < whole ? -1 : integer > whole ? 1 : float === Math.floor(float) ? 0 : -1;
  return flip ? -order : order;
}

const json = (value: DocumentViewValue) =>
  JSON.stringify(value, (_key, child: unknown) =>
    typeof child === "bigint" ? child.toString() : child,
  );

/**
 * The engine's order of two field values: a missing value first, then null, booleans, numbers, text in code point
 * order, lists and objects. A descending sort reverses it, so missing values come last there.
 */
export function compareDocumentValues(
  a: DocumentViewValue | undefined,
  b: DocumentViewValue | undefined,
): number {
  if (a === b) return 0;
  const kind = valueKind(a) - valueKind(b);
  if (kind) return kind;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (
    (typeof a === "number" || typeof a === "bigint") &&
    (typeof b === "number" || typeof b === "bigint")
  )
    return compareNumbers(a, b);
  if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b);
  return compareCodePoints(json(a!), json(b!));
}

/** A record as these rules read it: its file, its ID when it has one, and its values by field name. */
export interface DocumentViewRecord {
  readonly path: string;
  readonly recordId?: string | null;
  readonly values: Readonly<Record<string, DocumentViewValue | undefined>>;
}

const valueOf = (record: DocumentViewRecord, field: string) =>
  Object.hasOwn(record.values, field) ? record.values[field] : undefined;

/** The engine's order of two records under a View's sort, ties by path, then record ID. */
export function compareDocumentRecords(
  a: DocumentViewRecord,
  b: DocumentViewRecord,
  sort: readonly ViewSort[],
): number {
  for (const { field, direction } of sort) {
    const order = compareDocumentValues(valueOf(a, field), valueOf(b, field));
    if (order) return direction === "asc" ? order : -order;
  }
  return compareCodePoints(a.path, b.path) || compareCodePoints(a.recordId ?? "", b.recordId ?? "");
}

/**
 * The longest search, in characters, that any surface accepts. A character is a Unicode code point, as the engine
 * counts it, so an emoji is one character although JavaScript's `length` counts two.
 */
export const DOCUMENT_SEARCH_MAX_LENGTH = 200;

/** A search's length in characters. */
const documentSearchLength = (search: string) => Array.from(search).length;

/** Why a search is refused, with the limit, its unit and the search's size, or `undefined` when it fits. */
export function documentSearchTooLong(search: string): string | undefined {
  const length = documentSearchLength(search);
  return length > DOCUMENT_SEARCH_MAX_LENGTH
    ? `Search is ${length} characters; the limit is ${DOCUMENT_SEARCH_MAX_LENGTH} characters.`
    : undefined;
}

/** The search cut to the limit, never through a character. */
export const clampDocumentSearch = (search: string) =>
  documentSearchLength(search) > DOCUMENT_SEARCH_MAX_LENGTH
    ? Array.from(search).slice(0, DOCUMENT_SEARCH_MAX_LENGTH).join("")
    : search;

/** The fields a search reads, besides the record's name. */
const DOCUMENT_SEARCH_FIELD_TYPES: ReadonlySet<FieldDefinition["type"]> = new Set([
  "text",
  "url",
  "select",
  "multi-select",
]);

/** The words a search looks for: trimmed, in lower case. Empty means no search. */
export const documentSearchText = (search: string) => search.trim().toLowerCase();

/**
 * Whether a record matches a search, ignoring case: its name as the surface shows it, or the text of any text,
 * url, select or multi-select field, contains the search's words. `search` is `documentSearchText`'s result.
 */
export function documentRecordMatchesSearch(
  record: DocumentViewRecord,
  name: string,
  fields: readonly FieldDefinition[],
  search: string,
): boolean {
  if (!search || name.toLowerCase().includes(search)) return true;
  return fields.some((field) => {
    if (!DOCUMENT_SEARCH_FIELD_TYPES.has(field.type)) return false;
    const value = valueOf(record, field.name);
    return (Array.isArray(value) ? value : [value]).some(
      (item) => typeof item === "string" && item.toLowerCase().includes(search),
    );
  });
}
