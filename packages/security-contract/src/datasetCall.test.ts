import { describe, expect, it } from "vitest";
import type { AppBackendJson } from "./appBackend";
import { parseDatasetDefinition, type DatasetColumnField, type DatasetOperation } from "./dataset";
import { nameAppDatasetCall, resolveNamedDatasetCall, type NamedDatasetCall } from "./datasetCall";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const field = (
  n: number,
  name: string,
  sqlColumn: string,
  extra: Partial<DatasetColumnField> = {},
): DatasetColumnField => ({
  fieldId: id(n),
  name,
  sqlColumn,
  type: "text",
  required: false,
  unique: false,
  ...extra,
});
const operation = (
  n: number,
  name: string,
  kind: DatasetOperation["kind"],
  fieldIds: string[],
): DatasetOperation => ({
  operationId: id(n),
  tableId: id(2),
  name,
  label: name,
  kind,
  access: "owner",
  readOnly: kind === "read",
  fieldIds,
});

function tasks(extra: DatasetColumnField[] = []) {
  const fields = [
    field(3, "Record ID", "id", { required: true, unique: true }),
    field(4, "Title", "title", { required: true }),
    field(5, "Status", "status", { type: "select", options: ["To do", "Done"], required: true }),
    field(6, "Due", "due", { type: "date" }),
    ...extra,
  ];
  const all = fields.map((entry) => entry.fieldId);
  return parseDatasetDefinition({
    formatVersion: 1,
    datasetId: id(1),
    name: "Tasks",
    schemaPath: "tasks/schema.sql",
    operationsPath: "tasks/operations.js",
    tables: [{ tableId: id(2), name: "Tasks", sqlName: "tasks", primaryKey: "id", fields }],
    operations: [
      operation(20, "addTask", "create", all),
      operation(21, "listTasks", "read", all),
      operation(22, "editTask", "edit", all.slice(1)),
      operation(23, "deleteTask", "delete", []),
      operation(24, "renameTask", "edit", [id(4)]),
    ],
  });
}

const call = (
  name: string,
  input: AppBackendJson,
  { generated = true, definition = tasks() } = {},
) => resolveNamedDatasetCall(definition, { operation: name, input }, { generated });
function resolved(answer: ReturnType<typeof call>): NamedDatasetCall {
  if ("refused" in answer) throw new Error(answer.refused.message);
  return answer;
}
function refused(answer: ReturnType<typeof call>) {
  if (!("refused" in answer)) throw new Error("The call was not refused.");
  expect(new TextEncoder().encode(answer.refused.message).byteLength).toBeLessThanOrEqual(1024);
  return answer.refused;
}

describe("a generated operation called by name", () => {
  it("takes values by field name and answers prior values by name", () => {
    const edit = resolved(
      call("editTask", { id: "a", expectedVersion: 2, values: { Status: "Done", Due: null } }),
    );
    expect(edit).toMatchObject({
      operationId: id(22),
      input: { id: "a", expectedVersion: 2, values: { [id(5)]: "Done", [id(6)]: null } },
    });
    expect(edit.result({ id: "a", version: 3, priorValues: { [id(5)]: "To do" } })).toEqual({
      id: "a",
      version: 3,
      priorValues: { Status: "To do" },
    });
  });

  it("takes every read option by field name and answers rows by name", () => {
    const read = resolved(
      call("listTasks", {
        limit: 5,
        after: { id: "a", value: "x" },
        search: "ship",
        filters: [
          { field: "Status", value: "Done" },
          { field: "Title", value: "Ship" },
        ],
        sort: { field: "Title", direction: "asc" },
        range: { field: "Due", start: "2026-01-01", end: "2026-02-01" },
        group: { field: "Status", value: "Done" },
      }),
    );
    expect(read.input).toEqual({
      limit: 5,
      after: { id: "a", value: "x" },
      search: "ship",
      filters: [
        { fieldId: id(5), value: "Done" },
        { fieldId: id(4), value: "Ship" },
      ],
      sort: { fieldId: id(4), direction: "asc" },
      range: { fieldId: id(6), start: "2026-01-01", end: "2026-02-01" },
      group: { fieldId: id(5), value: "Done" },
    });
    expect(
      read.result({
        rows: [{ id: "a", version: 1, values: { [id(4)]: "Ship", [id(5)]: "Done" } }],
        nextCursor: { id: "a", value: "Ship" },
        range: { fieldId: id(6), start: "2026-01-01", end: "2026-02-01" },
        group: { fieldId: id(5), value: "Done" },
      }),
    ).toEqual({
      rows: [{ id: "a", version: 1, values: { Title: "Ship", Status: "Done" } }],
      nextCursor: { id: "a", value: "Ship" },
      range: { field: "Due", start: "2026-01-01", end: "2026-02-01" },
      group: { field: "Status", value: "Done" },
    });
    const counts = resolved(call("listTasks", { groupBy: "Status", limit: 8 }));
    expect(counts.input).toEqual({ groupBy: id(5), limit: 8 });
    const groups = ["Done", "To do"];
    expect(counts.result({ groupBy: id(5), groups, nextGroupCursor: null })).toEqual({
      groupBy: "Status",
      groups,
      nextGroupCursor: null,
    });
  });

  it("names the fields an operation takes when one is wrong or out of its reach", () => {
    expect(refused(call("addTask", { values: { Titel: "Ship" } }))).toEqual({
      code: "unknown_field",
      message:
        'addTask has no field "Titel". addTask takes { values } with Record ID (text), Title (text, required), Status (one of "To do" | "Done", required), Due (date as YYYY-MM-DD).',
    });
    expect(
      refused(call("renameTask", { id: "a", expectedVersion: 1, values: { Status: "Done" } })),
    ).toEqual({
      code: "unknown_field",
      message:
        'renameTask has no field "Status". renameTask takes { id, expectedVersion, values } with Title (text).',
    });
    const reads: AppBackendJson[] = [
      { filters: [{ field: "Owner", value: "me" }] },
      { sort: { field: "Owner", direction: "asc" } },
      { range: { field: "Owner", start: "a", end: "b" } },
      { group: { field: "Owner", value: "me" } },
      { groupBy: "Owner" },
    ];
    for (const input of reads)
      expect(refused(call("listTasks", input)).message).toMatch(/^listTasks has no field "Owner"/);
  });
});

it("tells an app's visitor only which name was wrong, and a form only its own fields", () => {
  const named = (binding: Parameters<typeof nameAppDatasetCall>[1], kind: "owner" | "link") =>
    nameAppDatasetCall(tasks(), binding, id(20), { values: { Status: "Done" } }, { kind });
  const form = { createFields: [{ operationId: id(20), fieldIds: [id(4)] }] };
  const refusal = { code: "invalid_input", message: "Check the fields and try again." };
  const visit = resolved(named({}, "link"));
  expect(visit.input).toEqual({ values: { [id(5)]: "Done" } });
  expect(visit.refusal(refusal)).toEqual(refusal);
  expect(refused(named(form, "link")).message).toBe('addTask has no field "Status".');
  expect(refused(named(form, "owner")).message).toBe(
    'addTask has no field "Status". addTask takes { values } with Title (text, required).',
  );
});

it("gives someone's own operation its input, and its answer, untouched", () => {
  const input = { values: { Title: "x" }, filters: [{ field: "Status" }] };
  const own = resolved(call("addTask", input, { generated: false }));
  expect(own.input).toBe(input);
  const answer = { rows: [{ values: { [id(4)]: "x" } }] };
  expect(own.result(answer)).toBe(answer);
  const refusal = { code: "invalid_input", message: "Pick a day." };
  expect(own.refusal(refusal)).toBe(refusal);
});
