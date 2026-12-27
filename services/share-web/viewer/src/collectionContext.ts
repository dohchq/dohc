/** What a read can tell other views of this list before the rows arrive. */
export type Rules = { revision: number; revisionSha256: string; history?: string };
type Column = {
  fieldId: string;
  name?: string;
  type: string;
  editable: boolean;
  reversible?: boolean;
  relation?: { many: boolean };
  options?: string[];
};
type Table = {
  tableId: string;
  name?: string;
  canRead?: boolean;
  canCreate?: boolean;
  createFields?: readonly unknown[];
  canDelete?: boolean;
  fields: Column[];
};
export type Description = Rules & { tables: Table[] };
export type Observation =
  | { description: Description }
  | { recordsHistory: unknown }
  /** HTTP denial can cover the entire list and says nothing about a kept edit's rules. */
  | { deniedRead: true }
  | { rejected: Rules; reason: "rules" | "history"; unreadableTable?: string };

export const sameRules = (a: Rules, b: Rules) =>
  a.revision === b.revision && a.revisionSha256 === b.revisionSha256;

/** Creating can remain allowed without Read. A history change alone has its own Add question. */
export function keepsCreate(rules: Description, tableId: string, event: Observation) {
  if ("deniedRead" in event) return false;
  if ("rejected" in event)
    return !!event.unreadableTable || event.reason !== "rules" || !sameRules(rules, event.rejected);
  if (!("description" in event)) return true;
  const next = tableOf(event.description, tableId);
  return (
    sameRules(rules, event.description) &&
    next?.canCreate === true &&
    JSON.stringify(tableOf(rules, tableId)?.createFields ?? []) ===
      JSON.stringify(next.createFields ?? [])
  );
}

export function difference(stamp: Rules, tableId: string, event: Observation) {
  if ("deniedRead" in event) return null;
  if ("recordsHistory" in event) return stamp.history === event.recordsHistory ? null : "history";
  if ("rejected" in event)
    return (!event.unreadableTable || event.unreadableTable === tableId) &&
      sameRules(stamp, event.rejected) &&
      stamp.history === event.rejected.history
      ? event.reason
      : null;
  if (!sameRules(stamp, event.description)) return "rules";
  return stamp.history === event.description.history ? null : "history";
}

const tableOf = (description: Description, tableId: string) =>
  description.tables.find((table) => table.tableId === tableId);

export function compatible(description: Description, tableId: string, event: Observation) {
  if ("deniedRead" in event) return false;
  if (difference(description, tableId, event)) return false;
  if (!("description" in event)) return true;
  const before = tableOf(description, tableId);
  const after = tableOf(event.description, tableId);
  return (
    !!before &&
    !!after &&
    before.canRead === after.canRead &&
    before.canDelete === after.canDelete &&
    JSON.stringify(before.fields) === JSON.stringify(after.fields)
  );
}

export const EDITORS = new Set([
  "text",
  "url",
  "number",
  "checkbox",
  "date",
  "select",
  "multi-select",
  "relation",
  "attachment",
]);

export function canEdit(
  description: Description,
  request: Rules & { tableId: string; fieldId: string },
) {
  const table = tableOf(description, request.tableId);
  return (
    sameRules(description, request) &&
    table?.canRead !== false &&
    !!table?.fields.some(
      (field) =>
        field.fieldId === request.fieldId && field.editable === true && EDITORS.has(field.type),
    )
  );
}

const optionalFlag = (value: unknown) => value === undefined || typeof value === "boolean";
const optionalName = (value: unknown) => value === undefined || typeof value === "string";

function validTable(table: Table) {
  const fields = new Set<string>();
  return (
    typeof table?.tableId === "string" &&
    !!table.tableId &&
    optionalName(table.name) &&
    optionalFlag(table.canRead) &&
    optionalFlag(table.canCreate) &&
    optionalFlag(table.canDelete) &&
    Array.isArray(table.fields) &&
    table.fields.every((field) => {
      if (typeof field?.fieldId !== "string" || !field.fieldId || fields.has(field.fieldId))
        return false;
      fields.add(field.fieldId);
      return (
        optionalName(field.name) &&
        typeof field.type === "string" &&
        !!field.type &&
        typeof field.editable === "boolean" &&
        optionalFlag(field.reversible) &&
        (field.relation === undefined || typeof field.relation?.many === "boolean") &&
        (field.options === undefined ||
          (Array.isArray(field.options) &&
            field.options.every((option) => typeof option === "string")))
      );
    })
  );
}

/** A failed description can never authorize a retry, even on servers without histories. */
export function validDescription(value: Record<string, unknown>, datasetId: string) {
  return (
    value.datasetId === datasetId &&
    optionalName(value.name) &&
    Number.isSafeInteger(value.revision) &&
    typeof value.revisionSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.revisionSha256) &&
    (value.history === undefined ||
      (typeof value.history === "string" && /^[0-9a-f]{64}$/.test(value.history))) &&
    Array.isArray(value.tables) &&
    value.tables.every(validTable) &&
    new Set(value.tables.map((table: Table) => table.tableId)).size === value.tables.length
  );
}
