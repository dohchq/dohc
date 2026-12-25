import { describe, expect, it } from "vitest";
import type { DatasetDefinition, DatasetOperation } from "./dataset";
import { completeDatasetOperations, generateDatasetOperations } from "./datasetOperations";

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const operation = (
  number: number,
  name: string,
  kind: DatasetOperation["kind"],
): DatasetOperation => ({
  operationId: id(number),
  name,
  label: name,
  tableId: id(2),
  kind,
  access: "owner",
  readOnly: kind === "read",
  fieldIds: [id(4)],
});
const standard = [operation(5, "read", "read"), operation(6, "edit", "edit")];
const finish = operation(7, "finish", "action");
const define = (operations: DatasetOperation[]): DatasetDefinition => ({
  formatVersion: 1,
  datasetId: id(1),
  name: "Tasks",
  schemaPath: "tasks/schema.sql",
  operationsPath: "tasks/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Tasks",
      sqlName: "tasks",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Title",
          sqlColumn: "title",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations,
});
const schemaSql = `CREATE TABLE tasks(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, "_record_version" INTEGER NOT NULL DEFAULT 1);`;
const complete = (
  operationSource: string,
  operations = [...standard, finish],
  schema = schemaSql,
) =>
  completeDatasetOperations({ definition: define(operations), schemaSql: schema, operationSource });

/** What each operation is after the source runs. */
function run(source: string): Record<string, unknown> {
  const guest: { operations?: Record<string, unknown> } = {};
  new Function("globalThis", source)(guest);
  return guest.operations!;
}

describe("completeDatasetOperations", () => {
  it("adds code for the operations the source leaves out, and keeps its own", () => {
    const source = `globalThis.operations = { finish: "own" };`;
    const completed = complete(source);
    expect(completed.startsWith(`${source}\n// dohc wrote this part`)).toBe(true);
    expect(run(completed)).toEqual({
      finish: "own",
      read: expect.any(Function),
      edit: expect.any(Function),
    });
    // The source's own operation wins, even written in a way the text doesn't show.
    expect(
      run(complete(`globalThis.operations = { finish: "own", ["re" + "ad"]: "own" };`)),
    ).toMatchObject({ read: "own" });
  });

  it.each([
    `globalThis.operations = { finish() {}, async read(ctx) {}, "edit": () => {} };`,
    `function read() {} const edit = () => {}; globalThis.operations = { finish() {}, read, edit };`,
    `globalThis.operations = {}; operations.read = () => {}; globalThis.operations["edit"] = () => {};`,
    `globalThis.operations = Object.fromEntries([{ name: "read" }, { name: "edit" }].map(({ name }) => [name, () => {}]));`,
  ])("leaves a source that defines them all alone: %s", (source) => {
    expect(complete(source)).toBe(source);
  });

  it("does not take a comment, a value or a call for an operation's code", () => {
    const source = `// { read() {}, edit() {} }
globalThis.operations = { finish(ctx, input) { if (input.kind === "edit") read(ctx); } };
function read(ctx) {}
`;
    expect(Object.keys(run(complete(source))).sort()).toEqual(["edit", "finish", "read"]);
  });

  it("replaces what it wrote before when the definition changes", () => {
    const source = `globalThis.operations = { finish() {} };\n`;
    const first = complete(source);
    expect(complete(first)).toBe(first);
    const remove = { ...operation(8, "remove", "delete"), fieldIds: [] };
    expect(complete(first, [...standard, remove, finish])).toBe(
      complete(source, [...standard, remove, finish]),
    );
    expect(complete(`${first}// Mine again.\n`, [finish])).toBe(`${source}// Mine again.\n`);
  });

  it("writes everything for a source with no code of its own", () => {
    const generated = generateDatasetOperations(define(standard));
    expect(complete("// dohc writes these.\n", standard)).toBe(generated);
    // Generated code follows the definition too, also once the first action joins it.
    expect(complete(generateDatasetOperations(define([standard[0]!])), standard)).toBe(generated);
    expect(complete(generated)).toBe(complete("", [...standard, finish]));
    // Code added to it makes it someone's own.
    const extended = `${generated}globalThis.operations.finish = () => {};\n`;
    expect(complete(extended)).toBe(extended);
  });

  it("asks for the version column its code needs, unless the source may have its own", () => {
    const plain = "CREATE TABLE tasks(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL);";
    expect(() => complete("globalThis.operations = { finish() {} };", undefined, plain)).toThrow(
      'tasks/operations.js has no code for read. Write it, or add this column to tasks in tasks/schema.sql and dohc writes it: "_record_version" INTEGER NOT NULL DEFAULT 1.',
    );
    const looped = `globalThis.operations = { finish() {} };
for (const name of ["read", "edit"]) globalThis.operations[name] = () => {};`;
    expect(complete(looped, undefined, plain)).toBe(looped);
  });
});
