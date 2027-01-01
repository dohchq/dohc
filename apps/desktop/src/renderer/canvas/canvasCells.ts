import {
  DATASET_MAX_FIELDS,
  datasetColumnFields,
  isDatasetDate,
  isDatasetWebAddress,
} from "@dohc/security-contract/dataset";
import { losslessDatasetNumber } from "@dohc/security-contract/dataset-conversion";
import {
  pastedRecords,
  previewDatasetCsv,
  createCsvImportPlan,
  type CsvTable,
} from "../datasetCsv";
import { planList } from "./canvasNewList";
import type { TransactionalFieldDraft } from "../collections/datasetDefinitionFromDrafts";

export const cellTypes = {
  text: "Text",
  number: "Number",
  date: "Date",
  checkbox: "Checkbox",
  url: "URL",
};
export type CellType = keyof typeof cellTypes;
export type Column = { name: string; type: CellType };
const encoder = new TextEncoder();

export function readCells(text: string) {
  const table = pastedRecords(text, [], DATASET_MAX_FIELDS - 1);
  const width = table.headers.length;
  const uneven = table.rows.findIndex((row) => row.length !== width);
  if (uneven >= 0)
    throw Error(
      "Row " +
        (uneven + 1) +
        " has " +
        table.rows[uneven]!.length +
        " cells. Select a rectangle with " +
        width +
        " columns.",
    );
  return table;
}

function plainNumber(value: string, exact = true) {
  const number = losslessDatasetNumber(value);
  return (
    number !== null &&
    !/[eE]/.test(value) &&
    (exact ? String(number) === value : value.trim() === value) &&
    (!Number.isInteger(number) || Number.isSafeInteger(number))
  );
}
function suggest(values: string[]): CellType {
  const filled = values.filter((value) => value !== "");
  if (filled.length) {
    if (filled.every((value) => plainNumber(value))) return "number";
    if (filled.every(isDatasetDate)) return "date";
    if (filled.every((value) => /^(true|false)$/i.test(value))) return "checkbox";
    if (filled.every(isDatasetWebAddress)) return "url";
  }
  return "text";
}

export function hasHeadings(table: CsvTable) {
  const first = table.rows[0]!;
  // Only remove a row by default with evidence of a change from labels to data.
  return (
    table.rows.length > 1 &&
    new Set(first.map((v) => v.trim().toLowerCase())).size === first.length &&
    first.every((v) => /\p{L}/u.test(v) && suggest([v]) === "text" && !/^[=+\-@]/.test(v)) &&
    first.some((_, i) => suggest(table.rows.slice(1).map((row) => row[i]!)) !== "text")
  );
}

export function suggestedColumns(table: CsvTable, header: boolean): Column[] {
  const rows = header ? table.rows.slice(1) : table.rows;
  const used = new Set(["record id"]);
  return table.rows[0]!.map((first, i) => {
    const base =
      (header && first.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()) || "Column " + (i + 1);
    let name = base;
    for (let suffix = 2; used.has(name.toLowerCase()); suffix++) name = base + " " + suffix;
    used.add(name.toLowerCase());
    return { name, type: suggest(rows.map((row) => row[i]!)) };
  });
}

export function columnProblem(
  columns: Column[],
  rows: string[][],
  header: boolean,
  suggestions?: Column[],
) {
  const names = new Set(["record id"]);
  for (const [index, column] of columns.entries()) {
    const name = column.name.trim();
    if (!name || names.has(name.toLowerCase()) || /[\u0000-\u001f\u007f]/.test(name))
      return "Give column " + (index + 1) + " a unique name. Record ID is reserved.";
    names.add(name.toLowerCase());
    const bytes = encoder.encode(name).length;
    if (bytes > 128)
      return "Column " + (index + 1) + " has a " + bytes + "-byte name. Use up to 128 bytes.";
    if (column.type === "text" || column.type === suggestions?.[index]?.type) continue;
    // Explicit Number can drop decimal padding (12.50), never digits from an ID.
    const bad = rows.findIndex(
      (row) =>
        row[index] !== "" &&
        (column.type === "number"
          ? !plainNumber(row[index]!, false)
          : suggest([row[index]!]) !== column.type),
    );
    if (bad !== -1)
      return (
        "Row " +
        (bad + (header ? 2 : 1)) +
        " in “" +
        name +
        "” doesn’t fit " +
        cellTypes[column.type] +
        ". Choose Text to keep the original value."
      );
  }
  return null;
}

// Check every value and the recovery file size before creating anything. Approval
// supplies the actual revision and digest before this plan is saved or sent.
export function prepareTable(
  workspaceId: string,
  platform: string,
  name: string,
  taken: (name: string) => boolean,
  columns: Pick<TransactionalFieldDraft, "name" | "type" | "options">[],
  rows: string[][],
  header: boolean,
  kind: "table" | "board" = "table",
) {
  const list = planList(
    kind,
    name,
    taken,
    platform,
    columns.map((column) => ({ ...column, required: false, unique: false })),
  );
  if ("error" in list) throw Error(list.error);
  const { datasetId, operations, tables } = list.definition;
  const operation = operations.find((op) => op.kind === "create")!;
  const preview = previewDatasetCsv(
    { headers: columns.map((c) => c.name), rows },
    datasetColumnFields(tables[0]!),
    operation,
    operation.fieldIds,
  );
  const bad = preview.rows.findIndex((row) => row.errors.length);
  if (bad !== -1)
    throw Error("Row " + (bad + (header ? 2 : 1)) + ". " + preview.rows[bad]!.errors[0]);
  const plan = createCsvImportPlan(
    {
      workspaceId,
      datasetId,
      operationId: operation.operationId,
      revision: 1,
      revisionSha256: "0".repeat(64),
    },
    preview,
    { preserveOrder: true },
  );
  return { list, plan };
}
