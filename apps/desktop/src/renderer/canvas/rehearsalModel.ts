import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetDefinition, DatasetDescription } from "@dohc/security-contract/dataset";
import type { TransactionalFieldDraft } from "../collections/datasetDefinitionFromDrafts";
import type { TransactionalRow } from "../transactionalCollectionModel";
import type { RoundItem } from "./nextRound";

// Only the first preview opts notes in. A refresh can change the content
// under review, but never carry a choice to a different source.
export function rehearsalSelection(
  items: readonly RoundItem[],
  previous?: ReadonlySet<RoundItem>,
  placed?: ReadonlySet<string>,
) {
  if (!previous) return new Set(items.filter((item) => item.source.kind === "file"));
  const selected = new Map([...previous].map((item) => [item.key, item]));
  const kept = new Set<RoundItem>();
  for (const item of items) {
    const prior = selected.get(item.key);
    if (prior && JSON.stringify(prior.source) === JSON.stringify(item.source)) kept.add(item);
    selected.delete(item.key);
  }
  // A widget can still be placed while its address or contents are temporarily
  // unreadable. Keep the choice, never use that old source to perform a copy.
  for (const item of selected.values()) if (placed?.has(item.key)) kept.add(item);
  return kept;
}

const ownerName = (id: string) => `owner_${id.replaceAll("-", "")}`;

// The field editor appends columns for the owner. Removing the last such
// column leaves the three owner actions covering the original fields.
export function simpleTable(data: DatasetDescription, tableId: string) {
  const [table] = data.tables;
  if (data.archived || data.tables.length !== 1 || table.tableId !== tableId) return;
  const [key, ...fields] = table.fields;
  if (
    key?.type !== "text" ||
    key.generated !== "record-id" ||
    key.default !== undefined ||
    table.primaryKeyFieldId !== key.fieldId ||
    !fields.length
  )
    return;
  const columns: TransactionalFieldDraft[] = [];
  for (const field of fields) {
    if (
      field.type === "button" ||
      field.type === "attachment" ||
      field.type === "relation" ||
      field.type === "vector" ||
      field.generated ||
      field.default !== undefined
    )
      return;
    const { name, type, required, unique, options } = field;
    columns.push({ name, type, required, unique, ...(options && { options }) });
  }
  const standardColumns = data.operations.find((op) => op.name === "records.create")?.fieldIds
    .length;
  if (
    !standardColumns ||
    standardColumns > fields.length ||
    columns.slice(standardColumns).some((column) => column.required)
  )
    return;
  const initial = fields.slice(0, standardColumns);
  const owner = [
    [null, "edit", "owner", fields],
    [null, "create", "owner", fields],
    [null, "read", "owner", table.fields],
  ] as const;
  const standard = [
    ["records.list", "read", "helper", [key, ...initial]],
    ["records.create", "create", "link", initial],
    ["records.edit", "edit", "helper", initial],
    ["records.delete", "delete", "owner", []],
  ] as const;
  const expected =
    standardColumns === fields.length && data.operations.length === standard.length
      ? standard
      : [...owner, ...standard];
  if (data.operations.length !== expected.length) return;
  for (const [index, [name, kind, access, allowed]] of expected.entries()) {
    const op = data.operations[index]!;
    if (
      op.name !== (name ?? ownerName(op.operationId)) ||
      op.tableId !== tableId ||
      op.kind !== kind ||
      op.access !== access ||
      op.readOnly !== (kind === "read") ||
      op.contract ||
      op.profile ||
      op.needsApproval ||
      op.reversedBy ||
      op.rowFilter ||
      op.rowStamp ||
      op.fieldIds.length !== allowed.length ||
      op.fieldIds.some((id, i) => id !== allowed[i]!.fieldId)
    )
      return;
  }
  return {
    columns,
    standardColumns,
    fields: fields.map((field) => field.fieldId),
    read: data.operations.find((op) => op.kind === "read")!,
    create: data.operations.find((op) => op.kind === "create")!,
  };
}

// Work only from the fresh plan. Like addField, prepend full owner actions
// for the grid, then narrow the standard actions before creating the list.
export function keepOwnerFields(definition: DatasetDefinition, standardColumns: number) {
  const { operations, tables } = definition;
  if (standardColumns === tables[0]!.fields.length - 1) return;
  for (const op of [...operations]) {
    if (op.kind === "delete") continue;
    const operationId = crypto.randomUUID();
    operations.unshift({ ...op, operationId, name: ownerName(operationId), access: "owner" });
    op.fieldIds = op.fieldIds.slice(0, standardColumns + (op.kind === "read" ? 1 : 0));
  }
}

export type Row = { key: string; cells: AppBackendJson[] };
export type RowPair = [string, string];

export function cellsOf(row: TransactionalRow, fields: string[]) {
  return fields.map((field) => {
    if (!Object.hasOwn(row.values, field)) throw Error("Missing field");
    return row.values[field]!;
  });
}

// The generated record id and all field ids change. Never paste an original
// key, a field not on the reviewed sheet, or a label posing as a record id.
export function copyValues(row: Row, destination: string[]) {
  if (row.cells.length !== destination.length || new Set(destination).size !== destination.length)
    throw Error("The new fields don't match.");
  return Object.fromEntries(destination.map((id, i) => [id, row.cells[i]!]));
}

export function savedIds(
  outcomes: readonly { kind: string; result?: AppBackendJson }[],
  expected: number,
) {
  if (outcomes.length !== expected) throw Error("Incomplete batch.");
  const ids = new Set<string>();
  // A slow local transaction can yield after a saved prefix. The ordered
  // writer resubmits only the unrun suffix with the same idempotency keys.
  let yielded = false;
  for (const { kind, result } of outcomes) {
    if (kind === "not_run") {
      yielded = true;
      continue;
    }
    if (
      yielded ||
      kind !== "saved" ||
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      typeof result.id !== "string" ||
      !result.id ||
      ids.has(result.id)
    )
      throw Error("Couldn’t confirm each new record.");
    ids.add(result.id);
  }
  return [...ids];
}

export function alignRows(original: Row[], draft: Row[], pairs: RowPair[]) {
  const left = new Map(original.map((row) => [row.key, row]));
  const right = new Map(draft.map((row) => [row.key, row]));
  const rows: { original?: Row; draft?: Row; different: boolean }[] = [];
  for (const [from, to] of pairs) {
    const a = left.get(from);
    const b = right.get(to);
    left.delete(from);
    right.delete(to);
    if (a || b)
      rows.push({
        original: a,
        draft: b,
        different: JSON.stringify(a?.cells) !== JSON.stringify(b?.cells),
      });
  }
  // Even identically named new records are independent.
  for (const row of left.values()) rows.push({ original: row, different: true });
  for (const row of right.values()) rows.push({ draft: row, different: true });
  return rows;
}

export function changeLabel(original: string, draft: string, base: string) {
  if (original === draft) return original === base ? "Same" : "Both now match";
  if (original === base) return "Draft changed";
  if (draft === base) return "Original changed";
  return "Both changed";
}
