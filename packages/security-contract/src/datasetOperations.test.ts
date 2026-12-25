import { describe, expect, it } from "vitest";
import type { DatasetDefinition, DatasetOperation } from "./dataset";
import {
  DATASET_ARTIFACT_BYTES,
  brokenDatasetOperations,
  completeDatasetOperations,
  dohcDatasetOperations,
  generateDatasetOperations,
} from "./datasetOperations";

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
  });

  // The text may not show all a source defines, so one it mentions is taken for its own.
  it.each([
    `const operations = { read() {}, edit() {} }; globalThis.operations = Object.freeze(operations);`,
    `"use strict"; Object.defineProperty(globalThis, "operations", { value: { read() {}, edit() {} } });`,
    `const rules = ${JSON.stringify(standard)}; globalThis.operations = Object.fromEntries(rules.map(({ name }) => [name, run]));`,
  ])("leaves a source alone that may define what it mentions: %s", (source) => {
    expect(complete(source, standard)).toBe(source);
  });

  // Whatever the text shows, the source's own operation is the one that runs.
  it.each([
    `globalThis.operations = { finish() {}, ["re" + "ad"]: "own" };`,
    `globalThis.operations = Object.freeze(Object.fromEntries([["read", "own"]]));`,
    `globalThis.operations = {}; Object.defineProperty(globalThis.operations, "read", { value: "own" });`,
    `const operations = (globalThis.operations = {}); operations.read = "own";`,
    `const own = { read: "own" }; globalThis.operations = { ...own, finish() {} };`,
  ])("never replaces an operation of the source's own: %s", (source) => {
    const ran = run(complete(source));
    expect(ran.read).toBe("own");
    expect(ran.edit).toEqual(expect.any(Function));
  });

  it.each([
    `globalThis.operations = { finish() {}, async read(ctx) {}, "edit": () => {} };`,
    `function read() {} const edit = () => {}; globalThis.operations = { finish() {}, read, edit };`,
    `globalThis.operations = {}; globalThis.operations.read = () => {}; globalThis.operations["edit"] = () => {};`,
    `(globalThis as any).operations = { async read<T>(ctx: Ctx, input: { id: string }): Record<string, T> {}, ["edit"]: edit } satisfies Rules;`,
    'globalThis.operations = { link: () => "https://a.b", accept: "image/*", sql: `${id("}")} /*`, read() {}, /** Edits. */ edit() {} };',
    `const quote = (text) => text.replace(/* All. */ /["'{]/g, ""), half = 1 / 2; globalThis.operations = { read() {}, edit() {} };`,
  ])("leaves a source that defines them all alone: %s", (source) => {
    expect(complete(source)).toBe(source);
  });

  // Someone else may have written it, and the window reads it too.
  it.each(["/a[", '\\"', "/*", "globalThis.operations = {", "`${"])(
    "reads a long source quickly when it never closes what it opens: %s",
    (part) => {
      const source = part.repeat(200_000 / part.length);
      expect(complete(source).startsWith(source)).toBe(true);
    },
  );

  it.each([
    `// { read() {}, edit() {} }
globalThis.operations = {
  finish(ctx, { edit }) {
    log(ctx, read(ctx));
    ctx.db.execute("INSERT INTO log(id, read, edit)");
    return { read: true, edit, name: "read" };
  },
};
function read(ctx) {}
`,
    `globalThis.operations = { read() {}, edit() {} };
globalThis.operations = { finish() { return globalThis.operations.edit(); } };`,
    "const edit = 1, tag = () => edit; function read() {} globalThis.operations = { finish: tag`${edit, read()}` };",
    `const use = ["read", "edit"]; globalThis.operations = { finish(ctx, at) { return this[use[at]](ctx); } };`,
  ])("does not take other text for an operation's code: %s", (source) => {
    expect(Object.keys(run(complete(source))).sort()).toEqual(["edit", "finish", "read"]);
  });

  it("keeps a long source of someone's own when dohc's code doesn't fit beside it", () => {
    const source = `globalThis.operations = { finish() {} }; // ${"é".repeat(130_000)}`;
    expect(complete(source)).toBe(source);
    // Kept as it is, a part dohc wrote before would no longer follow the definition.
    const first = complete("globalThis.operations = { finish() {} };");
    const full = `//${"x".repeat(DATASET_ARTIFACT_BYTES - first.length - 3)}\n${first}`;
    expect(complete(full)).toBe(full);
    expect(() => complete(full, [...standard, operation(8, "all", "read"), finish])).toThrow(
      /^tasks\/operations\.js would be \d+ bytes with the part dohc writes, and it can have 262144\./,
    );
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

  it("leaves out what a table without the version column can't run", () => {
    const plain = `CREATE TABLE tasks(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL DEFAULT ';');`;
    const unwritten = (operationSource: string, schema = plain) =>
      brokenDatasetOperations({
        definition: define([...standard, finish]),
        schemaSql: schema,
        operationSource,
      }).unwritten.map(({ name }) => name);
    const source = "globalThis.operations = { finish() {} };";
    expect(complete(source, undefined, plain)).toBe(source);
    expect(unwritten(source)).toEqual(["read", "edit"]);
    expect(unwritten(`declare global { var operations: Rules; }\n${source}`)).toHaveLength(2);
    expect(
      unwritten(
        `(globalThis as unknown as { operations: Rules }).operations = { finish(ctx: Ctx) {} };`,
      ),
    ).toHaveLength(2);
    expect(unwritten(source, plain.replace("title", "source_record_version"))).toHaveLength(2);
    // The text may not show all a source defines.
    for (const more of [
      "for (const name of names) globalThis.operations[name] = () => {};",
      "globalThis.operations.read ??= () => {};",
      "const rules = globalThis.operations; rules.read = () => {};",
    ]) {
      expect(complete(`${source}\n${more}`, undefined, plain)).toBe(`${source}\n${more}`);
      expect(unwritten(`${source}\n${more}`)).toEqual([]);
    }
    const noted = `CREATE TABLE tasks(id TEXT PRIMARY KEY, -- shown first; required
      title TEXT DEFAULT ';', "_record_version" INTEGER NOT NULL DEFAULT 1);`;
    expect(unwritten(source, noted)).toEqual([]);
    // Code dohc wrote earlier runs on its own table, and a new table still needs the column.
    const notes = { tableId: id(10), fieldIds: [id(12)] };
    const definition = define([
      ...standard,
      { ...standard[0]!, ...notes, operationId: id(9), name: "notes" },
    ]);
    const [tasks] = definition.tables;
    definition.tables.push({
      ...tasks!,
      ...{ tableId: notes.tableId, name: "Notes", sqlName: "notes" },
      fields: tasks!.fields!.map((field, at) => ({ ...field, fieldId: id(11 + at) })),
    });
    expect(
      brokenDatasetOperations({
        definition,
        schemaSql: `${schemaSql}\nCREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL);`,
        operationSource: generateDatasetOperations(define(standard)),
      }).unwritten.map(({ name }) => name),
    ).toEqual(["notes"]);
  });
});

it("knows which approved operations run dohc's code", () => {
  const byDohc = (operationSource: string, operations = [...standard, finish]) => [
    ...dohcDatasetOperations({ definition: define(operations), schemaSql, operationSource }),
  ];
  const own = "globalThis.operations = { finish() {}, read() {} };";
  expect(byDohc(own)).toEqual([]);
  expect(byDohc(complete(own))).toEqual(["edit"]);
  expect(byDohc(complete("", standard), standard)).toEqual(["read", "edit"]);
  // Someone can also keep the file dohc generated and add code below it.
  const generated = generateDatasetOperations(define(standard));
  expect(byDohc(`${generated}\nglobalThis.operations.edit = () => {};`)).toEqual(["read"]);
  // The text doesn't show every operation these define, so any may be the author's.
  const hidden = `{ finish() {}, ["re" + "ad"]() {} }`;
  expect(byDohc(complete(`globalThis.operations = ${hidden};`))).toEqual([]);
  for (const more of [
    `Object.assign(globalThis.operations, ${hidden});`,
    "globalThis[`operations`].read = () => {};",
    `(globalThis as any)["oper" + "ations"].read = () => {};`,
    `const all = globalThis; all["oper" + "ations"].read = () => {};`,
    "this[`operations`].read = () => {};",
    String.raw`globalThis.operations["\u0072ead"] = () => {};`,
    String.raw`globalThis.\u006fperations.read = () => {};`,
    `eval("globalThis." + "operations.read = () => {}");`,
  ])
    expect(byDohc(`${generated}\n${more}`)).toEqual([]);
  // Other uses of the global object, and of `this`, hide nothing.
  expect(
    byDohc(
      `${generated}\nclass Rules { get id() { return this.key + this["name"]; } }
(globalThis as unknown as { operations: Rules }).operations.edit = () => globalThis.crypto.randomUUID();`,
    ),
  ).toEqual(["read"]);
});
