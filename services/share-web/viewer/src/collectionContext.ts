/** What a read can tell other views of this list before the rows arrive. */
export type Rules = { revision: number; revisionSha256: string; history?: string };
type Column = { fieldId: string; type: string; editable: boolean };
type Table = { tableId: string; canRead?: boolean; canDelete?: boolean; fields: Column[] };
export type Description = Rules & { tables: Table[] };
export type Observation =
  | { description: Description }
  | { rejected: Rules; reason: "rules" | "history"; unreadableTable?: string };

export const sameRules = (a: Rules, b: Rules) =>
  a.revision === b.revision && a.revisionSha256 === b.revisionSha256;

export function difference(stamp: Rules, tableId: string, event: Observation) {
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
  if (difference(description, tableId, event)) return false;
  if ("rejected" in event) return true;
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

/** A failed description can never authorize a retry, even on servers without histories. */
export function validDescription(value: Record<string, unknown>, datasetId: string) {
  return (
    value.datasetId === datasetId &&
    Number.isSafeInteger(value.revision) &&
    typeof value.revisionSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.revisionSha256) &&
    (value.history === undefined ||
      (typeof value.history === "string" && /^[0-9a-f]{64}$/.test(value.history))) &&
    Array.isArray(value.tables) &&
    value.tables.every(
      (table: Table) => typeof table?.tableId === "string" && Array.isArray(table.fields),
    )
  );
}
