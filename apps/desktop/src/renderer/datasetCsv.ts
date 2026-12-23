import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_INPUT_BYTES,
  parseAppBackendJson,
  type AppBackendJson,
} from "@dohc/security-contract/app-backend";
import type { DatasetRowOutcome } from "@dohc/cli/dataset";
import { isDatasetWebAddress, type DatasetOperation } from "@dohc/security-contract/dataset";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import {
  parsePage,
  type TransactionalCursor,
  type TransactionalField,
} from "./transactionalCollectionModel";

export const CSV_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const CSV_IMPORT_MAX_ROWS = 10_000;
/** Rows saved together. Small enough that progress shows and Stop answers within about a second. */
const CSV_CHUNK_ROWS = 100;
const CSV_CHUNK_BYTES = 1024 * 1024;
const ROW_TOO_LARGE = "This row is too large. Shorten its field values.";
const encoder = new TextEncoder();
export interface CsvTable {
  headers: string[];
  rows: string[][];
  /** Source adapters retain nulls and empty text; CSV itself has no distinction. */
  literalValues?: Array<Array<AppBackendJson | undefined>>;
  rowErrors?: string[];
  cellErrors?: string[][];
}
export interface CsvPreviewRow {
  row: number;
  values: Record<string, AppBackendJson>;
  errors: string[];
}
export interface CsvPreview {
  fields: TransactionalField[];
  rows: CsvPreviewRow[];
}
export type CsvOutcome = "pending" | "invalid" | "accepted" | "refused" | "failed" | "uncertain";
/** Rows an import sends again. */
export const RETRYABLE: ReadonlySet<CsvOutcome> = new Set(["pending", "failed", "uncertain"]);
export interface CsvImportRow extends CsvPreviewRow {
  idempotencyKey: string;
  outcome: CsvOutcome;
  message?: string;
}
export interface CsvImportPlan {
  formatVersion: 1;
  scope: Omit<TransactionalInvoke, "input" | "idempotencyKey">;
  rows: CsvImportRow[];
}
export type CsvInvoke = (
  request: TransactionalInvoke,
  signal: AbortSignal,
) => Promise<{ result: AppBackendJson; revision: number }>;

/** Runs the plan's create action for these rows, and answers each one in order. */
export type CsvInvokeMany = (
  request: Omit<TransactionalInvoke, "input" | "idempotencyKey"> & {
    rows: Pick<TransactionalInvoke, "input" | "idempotencyKey">[];
  },
  signal: AbortSignal,
) => Promise<DatasetRowOutcome[]>;

/** Clipboard and CSV imports use the same bounds and quoted cells. */
function delimitedRows(text: string, delimiter: "," | "\t") {
  const csv = delimiter === ",";
  function checkLimit(used: number, limit: number, unit: string) {
    if (used <= limit) return;
    throw Error(
      `This ${csv ? "CSV" : "paste"} has ${used.toLocaleString("en-US")} ${unit}. ` +
        `${csv ? "Import" : "Paste"} up to ${limit.toLocaleString("en-US")} ${unit} at a time.`,
    );
  }
  checkLimit(encoder.encode(text).byteLength, CSV_IMPORT_MAX_BYTES, "bytes");
  const source = text.replace(/^\uFEFF/, "");
  // The grid copies one plain cell literally, including any quotes.
  if (delimiter === "\t") {
    const single = source.replace(/(?:\r\n?|\n)$/u, "");
    if (!/[\t\r\n]/.test(single)) return [[single]];
  }
  const rows: string[][] = [];
  const maxColumns = 128;
  const headers = csv ? 1 : 0;
  let lines = 0,
    columns = 0,
    widest = 0;
  let row: string[] = [],
    value = "",
    quoted = false,
    closed = false;
  function cell() {
    // Keep counting quoted rows and cells without retaining excess data.
    columns++;
    if (columns <= maxColumns && lines < CSV_IMPORT_MAX_ROWS + headers) row.push(value);
    value = "";
    closed = false;
  }
  function line() {
    cell();
    widest = Math.max(widest, columns);
    columns = 0;
    lines++;
    if (lines <= CSV_IMPORT_MAX_ROWS + headers) {
      rows.push(row);
      row = [];
    }
  }
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          value += '"';
          index++;
        } else {
          quoted = false;
          closed = true;
        }
      } else value += char;
    } else if (char === delimiter) cell();
    else if (char === "\r" || char === "\n") {
      line();
      if (char === "\r" && source[index + 1] === "\n") index++;
    } else if (char === '"' && value === "" && !closed) quoted = true;
    else if (closed || char === '"')
      throw Error(
        delimiter === ","
          ? "The CSV has a misplaced quote. Fix the file and try again."
          : "Check the quotes in the pasted cells.",
      );
    else value += char;
  }
  if (quoted)
    throw Error(
      delimiter === ","
        ? "The CSV has an unclosed quote. Fix the file and try again."
        : "Check the quotes in the pasted cells.",
    );
  if (value || columns || closed) line();
  checkLimit(widest, maxColumns, "columns");
  checkLimit(lines - headers, CSV_IMPORT_MAX_ROWS, "rows");
  return rows;
}

export function pastedRecords(text: string, labels: readonly string[]): CsvTable {
  const rows = delimitedRows(text, "\t");
  if (!rows.some((row) => row.some((cell) => cell.trim())))
    throw Error("The pasted cells are empty.");
  const width = rows.reduce((n, row) => Math.max(n, row.length), 0);
  return { headers: Array.from({ length: width }, (_, column) => labels[column] ?? ""), rows };
}

export function parseDatasetCsv(text: string): CsvTable {
  const rows = delimitedRows(text, ",");
  if (!rows.length || rows[0]!.every((header) => !header.trim()))
    throw Error("Add a header row to this CSV file.");
  return { headers: rows[0]!, rows: rows.slice(1) };
}

const TITLE_HEADERS = new Set(["name", "title", "item", "task", "label"]);
const normalHeader = (text: string) => text.trim().toLowerCase();
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
export function suggestCsvMapping(
  csv: CsvTable,
  fields: readonly TransactionalField[],
  operation: DatasetOperation | undefined,
): Array<string | null> {
  const allowed = fields.filter((field) => operation?.fieldIds.includes(field.fieldId));
  const used = new Set<string>();
  const mapping = csv.headers.map((header) => {
    const field = allowed.find(
      (field) =>
        !used.has(field.fieldId) &&
        (field.fieldId === header || normalHeader(field.name) === normalHeader(header)),
    );
    if (field) used.add(field.fieldId);
    return field?.fieldId ?? null;
  });
  const title = fields.find((field) => !field.generated);
  if (!title || title.type !== "text" || !allowed.includes(title) || used.has(title.fieldId))
    return mapping;
  const cells = (column: number) =>
    csv.rows.map((row) => row[column]?.trim() ?? "").filter(Boolean);
  const text = (cell: string) =>
    /\p{L}/u.test(cell) && !NUMBER.test(cell) && !/^(true|false)$/i.test(cell);
  const named = csv.headers.findIndex(
    (header, column) =>
      mapping[column] === null &&
      TITLE_HEADERS.has(normalHeader(header)) &&
      cells(column).some((cell) => !NUMBER.test(cell)),
  );
  const first = cells(0);
  const column =
    named !== -1 ? named : mapping[0] === null && first.length && first.every(text) ? 0 : -1;
  if (column !== -1) mapping[column] = title.fieldId;
  return mapping;
}
function convert(field: TransactionalField, raw: string): AppBackendJson | undefined {
  if (raw === "") {
    if (Object.hasOwn(field, "default")) return undefined;
    if (field.required) throw Error(`Enter ${field.name}.`);
    return null;
  }
  switch (field.type) {
    case "text":
      return raw;
    case "number": {
      if (!NUMBER.test(raw.trim()) || !Number.isFinite(Number(raw)))
        throw Error(`Enter a number for ${field.name}.`);
      return Number(raw);
    }
    case "checkbox":
      if (/^(true|false)$/i.test(raw)) return raw.toLowerCase() === "true";
      throw Error(`Use true or false for ${field.name}.`);
    case "select":
      if (field.options?.includes(raw)) return raw;
      throw Error(`Choose a listed option for ${field.name}.`);
    case "date": {
      const date = new Date(`${raw}T00:00:00.000Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(raw) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== raw
      )
        throw Error(`Use YYYY-MM-DD for ${field.name}.`);
      return raw;
    }
    case "url":
      if (isDatasetWebAddress(raw)) return raw;
      throw Error(`Enter a web address for ${field.name}.`);
    case "attachment":
      throw Error(`Upload ${field.name} through the Collection. CSV cannot upload files.`);
    case "vector":
      throw Error(`Write ${field.name} through an app operation. CSV cannot import vectors.`);
    case "multi-select": {
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        throw Error(`Use a JSON array for ${field.name}.`);
      }
      if (
        !Array.isArray(value) ||
        value.some((entry) => typeof entry !== "string" || !field.options?.includes(entry)) ||
        new Set(value).size !== value.length
      )
        throw Error(`Use a JSON array of listed options for ${field.name}.`);
      return value;
    }
    case "relation": {
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        throw Error(`Use a JSON record key for ${field.name}.`);
      }
      const key = (entry: unknown) =>
        (typeof entry === "string" && entry.length > 0 && entry.length <= 1024) ||
        (typeof entry === "number" && Number.isSafeInteger(entry));
      if (
        field.relation?.many
          ? !Array.isArray(value) ||
            value.length > 100 ||
            !value.every(key) ||
            new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length
          : !key(value)
      )
        throw Error(
          `Use ${field.relation?.many ? "a JSON array of record keys" : "a JSON record key"} for ${field.name}.`,
        );
      return value as AppBackendJson;
    }
  }
}
/** Whether a row is within what the create action takes, so it cannot refuse the rows sent with it. */
function fitsOneSave(values: Record<string, AppBackendJson>, { profile }: DatasetOperation) {
  try {
    parseAppBackendJson(
      { values },
      profile === "bulk" ? APP_BACKEND_BULK_LIMITS.inputBytes : APP_BACKEND_INPUT_BYTES,
      profile,
    );
    return true;
  } catch {
    return false;
  }
}
export function previewDatasetCsv(
  csv: CsvTable,
  fields: readonly TransactionalField[],
  operation: DatasetOperation,
  mapping: readonly (string | null)[],
): CsvPreview {
  if (operation.kind !== "create" || operation.readOnly)
    throw Error("Choose a permitted create action for this import.");
  const allowed = fields.filter((field) => operation.fieldIds.includes(field.fieldId));
  const selected = mapping.filter((id): id is string => id !== null);
  if (
    mapping.length !== csv.headers.length ||
    selected.some((id) => !allowed.some((field) => field.fieldId === id)) ||
    selected.length !== new Set(selected).size
  )
    throw Error("Map each CSV column to a different permitted field.");
  if (!selected.length) throw Error("Map at least one CSV column to a field.");
  const missing = allowed.filter(
    (field) =>
      field.required && !Object.hasOwn(field, "default") && !selected.includes(field.fieldId),
  );
  return {
    fields: allowed,
    rows: csv.rows.map((cells, index) => {
      const values: Record<string, AppBackendJson> = {},
        errors = missing.map((field) => `Map the required field ${field.name}.`);
      if (csv.rowErrors?.[index]) errors.push(csv.rowErrors[index]!);
      if (cells.length !== csv.headers.length)
        errors.push(`Expected ${csv.headers.length} columns; found ${cells.length}.`);
      for (const [column, fieldId] of mapping.entries()) {
        if (fieldId === null || cells[column] === undefined) continue;
        if (csv.cellErrors?.[index]?.[column]) {
          errors.push(csv.cellErrors[index]![column]!);
          continue;
        }
        const field = allowed.find((field) => field.fieldId === fieldId)!;
        try {
          const literal = csv.literalValues?.[index]?.[column];
          let value: AppBackendJson | undefined;
          if (csv.literalValues && literal === undefined) value = convert(field, "");
          else if (csv.literalValues && literal === null) {
            if (field.required) throw Error(`Enter ${field.name}.`);
            value = null;
          } else if (csv.literalValues && literal === "") {
            if (field.type !== "text")
              throw Error(`Empty source text is not a ${field.type} value for ${field.name}.`);
            value = "";
          } else
            value = convert(
              field,
              csv.literalValues && field.type === "relation"
                ? JSON.stringify(literal)
                : cells[column]!,
            );
          if (value !== undefined) values[fieldId] = value;
        } catch (error) {
          errors.push(error instanceof Error ? error.message : "Check this field.");
        }
      }
      if (!fitsOneSave(values, operation)) {
        errors.push(ROW_TOO_LARGE);
        for (const fieldId of Object.keys(values)) delete values[fieldId];
      }
      return { row: index + 2, values, errors };
    }),
  };
}
export function createCsvImportPlan(
  scope: CsvImportPlan["scope"],
  preview: CsvPreview,
  uuid: () => string = () => crypto.randomUUID(),
): CsvImportPlan {
  const plan: CsvImportPlan = {
    formatVersion: 1,
    scope: structuredClone(scope),
    rows: preview.rows.map((row) => ({
      ...structuredClone(row),
      idempotencyKey: uuid(),
      outcome: row.errors.length ? "invalid" : "pending",
    })),
  };
  if (encoder.encode(JSON.stringify(plan, null, 2)).byteLength > 16 * 1024 * 1024)
    throw Error("This retry report is too large. Import fewer rows at a time.");
  return plan;
}
/**
 * Saves the rows in chunks. Each row keeps its own retry key and result, so a refused row does not
 * hold back the others. A connection failure may follow a commit: stop there, and send the same
 * rows and keys again before proceeding.
 */
export async function runCsvImport(
  plan: CsvImportPlan,
  invokeMany: CsvInvokeMany,
  signal: AbortSignal,
  checkpoint?: (plan: CsvImportPlan) => void,
): Promise<CsvImportPlan> {
  const next = structuredClone(plan);
  const having = (match: (outcome: CsvOutcome) => boolean) =>
    next.rows.flatMap(({ outcome }, index) => (match(outcome) ? [index] : []));
  // Rows that went wrong before go last, so ones that always fail cannot hold back the rest.
  let queue = [
    ...having((outcome) => outcome === "pending"),
    ...having((outcome) => outcome !== "pending" && RETRYABLE.has(outcome)),
  ];
  let failures = 0;
  while (queue.length && failures < 2 && !signal.aborted) {
    const rows: Parameters<CsvInvokeMany>[0]["rows"] = [];
    let bytes = 0;
    for (const index of queue) {
      const { values, idempotencyKey } = next.rows[index]!,
        row = { input: { values }, idempotencyKey };
      bytes += encoder.encode(JSON.stringify(row)).byteLength;
      if (rows.length && (rows.length === CSV_CHUNK_ROWS || bytes > CSV_CHUNK_BYTES)) break;
      rows.push(row);
    }
    let outcomes: DatasetRowOutcome[],
      lost = false;
    try {
      outcomes = await invokeMany({ ...next.scope, rows }, signal);
      if (outcomes.length !== rows.length) throw Error("dohc could not confirm the save.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "dohc could not confirm the save.";
      outcomes = rows.map(() => ({ kind: "uncertain", message }));
    }
    const waiting: number[] = [];
    for (const [position, outcome] of outcomes.entries()) {
      const index = queue[position]!;
      if (outcome.kind === "not_run") {
        waiting.push(index);
        continue;
      }
      // Earlier progress snapshots can still be on screen. Replace only the rows that changed.
      const { message: _, ...row } = next.rows[index]!;
      if (outcome.kind === "saved") {
        failures = 0;
        next.rows[index] = { ...row, outcome: "accepted" };
        continue;
      }
      if (outcome.kind === "failed") failures++;
      if (outcome.kind === "uncertain") lost = true;
      next.rows[index] = {
        ...row,
        outcome: outcome.kind,
        message: outcome.message,
      };
    }
    checkpoint?.({ ...next, rows: next.rows.slice() });
    // A chunk that ran nothing would repeat forever.
    if (lost || waiting.length === rows.length) break;
    queue = [...waiting, ...queue.slice(rows.length)];
  }
  return next;
}

function csvCell(value: AppBackendJson | undefined, safe: boolean): string {
  let text =
    value === undefined || value === null
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  if (safe && typeof value === "string" && /^[\s\u0000-\u001f]*[=+\-@]/u.test(text))
    text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
export class CsvExportChangedError extends Error {
  constructor() {
    super("The Collection changed during export. Start the export again.");
  }
}

export async function exportDatasetCsv(input: {
  scope: CsvImportPlan["scope"];
  operation: DatasetOperation;
  fields: readonly TransactionalField[];
  invoke: CsvInvoke;
  signal: AbortSignal;
  spreadsheetSafe?: boolean;
}): Promise<{ content: string; rows: number }> {
  if (
    input.operation.kind !== "read" ||
    !input.operation.readOnly ||
    input.operation.operationId !== input.scope.operationId
  )
    throw Error("Choose a permitted read action for this export.");
  const fields = input.fields.filter((field) => input.operation.fieldIds.includes(field.fieldId));
  if (!fields.length) throw Error("This read action exposes no fields to export.");
  const safe = input.spreadsheetSafe !== false;
  const lines = [fields.map((field) => csvCell(field.name, safe)).join(",")];
  let after: TransactionalCursor | null = null,
    dataRevision: number | undefined,
    count = 0,
    bytes = encoder.encode(lines[0]!).byteLength;
  const cursors = new Set<string>(),
    records = new Set<string>();
  do {
    input.signal.throwIfAborted();
    const response = await input.invoke(
      {
        ...input.scope,
        input: { limit: 50, after: after ? { ...after } : null },
        idempotencyKey: crypto.randomUUID(),
      },
      input.signal,
    );
    input.signal.throwIfAborted();
    dataRevision ??= response.revision;
    if (response.revision !== dataRevision) throw new CsvExportChangedError();
    const page = parsePage(
      response.result,
      fields.map((field) => field.fieldId),
    );
    for (const row of page.rows) {
      const key = JSON.stringify(row.id);
      if (records.has(key)) throw new CsvExportChangedError();
      records.add(key);
      const line = fields
        .map((field) => {
          const value = row.values[field.fieldId];
          return csvCell(
            field.type === "relation" && value !== undefined && value !== null
              ? JSON.stringify(value)
              : value,
            safe,
          );
        })
        .join(",");
      bytes += encoder.encode(line).byteLength + 2;
      if (++count > 100_000 || bytes > 32 * 1024 * 1024)
        throw Error("This export is over the 100,000-row or 32 MB limit. Export a smaller view.");
      lines.push(line);
    }
    after = page.nextCursor;
    if (after !== null) {
      const key = JSON.stringify(after);
      if (!page.rows.length || cursors.has(key))
        throw Error("The read action returned a repeated page. Check its pagination.");
      cursors.add(key);
    }
  } while (after !== null);
  return { content: lines.join("\r\n") + "\r\n", rows: count };
}

/** Recovery reports preserve captured inputs and retry identities, scoped to the exact approved revision. */
export function parseCsvImportReport(
  text: string,
  scope: CsvImportPlan["scope"],
  fields: readonly TransactionalField[],
  operation: DatasetOperation,
): CsvImportPlan {
  if (encoder.encode(text).byteLength > 16 * 1024 * 1024)
    throw Error("Choose an import report smaller than 16 MB.");
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const value: unknown = JSON.parse(text);
  if (
    !object(value) ||
    value.formatVersion !== 1 ||
    !object(value.scope) ||
    !Array.isArray(value.rows) ||
    value.rows.length > CSV_IMPORT_MAX_ROWS
  )
    throw Error("Choose an import report for this Collection revision and create action.");
  const capturedScope = value.scope;
  if (Object.keys(scope).some((key) => capturedScope[key] !== scope[key as keyof typeof scope]))
    throw Error("Choose an import report for this Collection revision and create action.");
  const keys = new Set<string>(),
    numbers = new Set<number>(),
    allowed = new Set(
      fields
        .filter((field) => operation.fieldIds.includes(field.fieldId))
        .map((field) => field.fieldId),
    );
  const rows = value.rows.map((item) => {
    if (
      !object(item) ||
      typeof item.row !== "number" ||
      !Number.isSafeInteger(item.row) ||
      item.row < 2 ||
      numbers.has(item.row) ||
      typeof item.idempotencyKey !== "string" ||
      !/^[0-9a-f-]{36}$/.test(item.idempotencyKey) ||
      keys.has(item.idempotencyKey) ||
      typeof item.outcome !== "string" ||
      !["pending", "invalid", "accepted", "refused", "failed", "uncertain"].includes(
        item.outcome,
      ) ||
      !object(item.values) ||
      Object.keys(item.values).some((id) => !allowed.has(id)) ||
      !Array.isArray(item.errors) ||
      item.errors.some((error) => typeof error !== "string") ||
      (item.message !== undefined && typeof item.message !== "string")
    )
      throw Error("This import report is invalid. Choose an unchanged report.");
    keys.add(item.idempotencyKey);
    numbers.add(item.row);
    const values = parseAppBackendJson(item.values) as Record<string, AppBackendJson>,
      errors = item.errors as string[],
      // A report from before this check can hold a row no save would take.
      tooLarge = RETRYABLE.has(item.outcome as CsvOutcome) && !fitsOneSave(values, operation);
    return {
      row: item.row,
      idempotencyKey: item.idempotencyKey,
      outcome: tooLarge ? "invalid" : (item.outcome as CsvOutcome),
      values,
      errors: tooLarge ? [...errors, ROW_TOO_LARGE] : errors,
      ...(typeof item.message === "string" ? { message: item.message } : {}),
    };
  });
  return { formatVersion: 1, scope: structuredClone(scope), rows };
}
