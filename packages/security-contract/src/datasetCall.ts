import type { AppBackendJson, AppBackendRefusal } from "./appBackend";
import {
  datasetColumnFields,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetOperation,
  type DatasetTable,
} from "./dataset";

/** A call by name, as `invoke` takes it, with the way back to names. */
export interface NamedDatasetCall {
  operationId: string;
  readOnly: boolean;
  input: AppBackendJson;
  /** The operation's answer with field names in place of field ids. */
  result(value: AppBackendJson): AppBackendJson;
  /** The operation's own refusal, with what it takes when it refused the input. */
  refusal(value: AppBackendRefusal): AppBackendRefusal;
}

type Row = { [key: string]: AppBackendJson };

// The host refuses a longer refusal, measured in UTF-8.
const REFUSAL_BYTES = 1024;
const encoder = new TextEncoder();

const isRow = (value: AppBackendJson | undefined): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const quoted = (value: string) => JSON.stringify(value);
const clip = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length - 1).toWellFormed()}…` : value;

class CallRefused extends Error {
  constructor(readonly refusal: AppBackendRefusal) {
    super(refusal.message);
  }
}

/** Joins as many items as the refusal has room for, and counts the rest. */
function listed(before: string, items: readonly string[]): string {
  let message = before;
  for (const [index, item] of items.entries()) {
    const next = `${message}${index ? ", " : ""}${clip(item, 160)}`;
    const rest = items.length - index - 1;
    // Room for ", and 200 more.".
    if (encoder.encode(next).byteLength > REFUSAL_BYTES - 24)
      return `${message}, and ${rest + 1} more.`;
    message = next;
  }
  return `${message}.`;
}

function takes(field: DatasetColumnField): string {
  switch (field.type) {
    case "checkbox":
      return "true or false";
    case "date":
      return "date as YYYY-MM-DD";
    case "url":
      return "http or https URL";
    case "select":
      return `one of ${(field.options ?? []).map(quoted).join(" | ")}`;
    case "multi-select":
      return `list of ${(field.options ?? []).map(quoted).join(" | ")}`;
    case "attachment":
      return "file id from upload";
    case "relation":
      return field.relation?.many ? "list of record ids" : "record id";
    case "vector":
      return `list of ${field.dimensions} numbers`;
    default:
      return field.type;
  }
}

/** What a generated operation takes, in the words a caller by name uses, after what went wrong. */
function expected(
  problem: string,
  operation: DatasetOperation,
  table: DatasetTable,
  fields: DatasetColumnField[],
): string {
  const start = `${problem}${operation.name} takes`;
  const wanted = fields.map((field) => {
    // dohc gives a record its text id, and SQLite fills in a default.
    const required =
      operation.kind === "create" &&
      field.required &&
      field.default === undefined &&
      !(field.sqlColumn === table.primaryKey && field.type === "text");
    return `${field.name} (${takes(field)}${required ? ", required" : ""})`;
  });
  switch (operation.kind) {
    case "create":
      return listed(`${start} { values } with `, wanted);
    case "edit":
      return listed(`${start} { id, expectedVersion, values } with `, wanted);
    case "delete":
      return `${start} { id, expectedVersion }.`;
    default:
      return listed(
        `${start} { limit, after, search, filters: [{ field, value }], sort: { field, direction }, range: { field, start, end } }, all optional. Fields: `,
        wanted,
      );
  }
}

/**
 * Reads a call that names an operation and its fields against the approved rules.
 *
 * `generated` says dohc wrote the operations. Only then does the input's shape belong to dohc, so names become ids
 * there and back. Someone's own operation gets its input, and gives its answer, untouched.
 *
 * It decides nothing about access: the host checks the resolved call as it checks every other.
 */
export function resolveNamedDatasetCall(
  definition: DatasetDefinition,
  call: { operation: string; input: AppBackendJson },
  { generated }: { generated: boolean },
): NamedDatasetCall | { refused: AppBackendRefusal } {
  const operation = definition.operations.find((entry) => entry.name === call.operation);
  if (!operation)
    return {
      refused: {
        code: "unknown_operation",
        message: listed(
          `${clip(definition.name, 80)} has no operation ${quoted(clip(call.operation, 64))}. It has: `,
          definition.operations.map((entry) => `${entry.name} (${entry.kind})`),
        ),
      },
    };
  if (!generated)
    return {
      operationId: operation.operationId,
      readOnly: operation.readOnly,
      input: call.input,
      result: (value) => value,
      refusal: (value) => value,
    };

  const table = definition.tables.find((entry) => entry.tableId === operation.tableId)!;
  const fields = datasetColumnFields(table).filter((field) =>
    operation.fieldIds.includes(field.fieldId),
  );
  const ids = new Map([
    ...fields.map((field) => [field.fieldId, field.fieldId] as const),
    ...fields.map((field) => [field.name, field.fieldId] as const),
  ]);
  const names = new Map(fields.map((field) => [field.fieldId, field.name]));
  const fieldId = (name: string) => {
    const id = ids.get(name);
    if (id === undefined)
      throw new CallRefused({
        code: "unknown_field",
        message: expected(
          `${operation.name} has no field ${quoted(clip(name, 64))}. `,
          operation,
          table,
          fields,
        ),
      });
    return id;
  };
  // { field, ... } as the operation spells it. Any other shape is the operation's to refuse.
  const named = (value: AppBackendJson): AppBackendJson => {
    if (!isRow(value) || typeof value.field !== "string" || Object.hasOwn(value, "fieldId"))
      return value;
    const { field, ...rest } = value;
    return { fieldId: fieldId(field as string), ...rest };
  };
  const byName = (values: AppBackendJson): AppBackendJson =>
    isRow(values)
      ? Object.fromEntries(
          Object.entries(values).map(([id, value]) => [names.get(id) ?? id, value]),
        )
      : values;

  const input = isRow(call.input) ? { ...call.input } : call.input;
  try {
    if (isRow(input) && operation.kind === "read") {
      if (Array.isArray(input.filters)) input.filters = input.filters.map(named);
      if (input.sort !== undefined) input.sort = named(input.sort);
      if (input.range !== undefined) input.range = named(input.range);
    } else if (isRow(input) && isRow(input.values)) {
      const values = Object.entries(input.values).map(
        ([name, value]) => [fieldId(name), value] as const,
      );
      const twice = values.find(
        ([id], index) => values.findIndex(([other]) => other === id) < index,
      );
      if (twice)
        throw new CallRefused({
          code: "invalid_input",
          message: `${quoted(names.get(twice[0])!)} is given twice, by name and by id. Send it once.`,
        });
      input.values = Object.fromEntries(values);
    }
  } catch (error) {
    if (error instanceof CallRefused) return { refused: error.refusal };
    throw error;
  }
  return {
    operationId: operation.operationId,
    readOnly: operation.readOnly,
    input,
    result(value) {
      if (!isRow(value)) return value;
      const answer = { ...value };
      if (Array.isArray(answer.rows))
        answer.rows = answer.rows.map((row) =>
          isRow(row) && Object.hasOwn(row, "values")
            ? { ...row, values: byName(row.values!) }
            : row,
        );
      if (Object.hasOwn(answer, "priorValues")) answer.priorValues = byName(answer.priorValues!);
      if (isRow(answer.range) && typeof answer.range.fieldId === "string") {
        const { fieldId: id, ...rest } = answer.range;
        answer.range = { field: names.get(id as string) ?? (id as string), ...rest };
      }
      return answer;
    },
    refusal: (value) =>
      value.code === "invalid_input"
        ? { code: value.code, message: expected("", operation, table, fields) }
        : value,
  };
}
