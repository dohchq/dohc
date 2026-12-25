import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { datasetColumnFields, parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { completeDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { operationTypes, type AppCollection } from "./operationTypes";

const kit = fileURLToPath(new URL("../../../../packages/app-kit/", import.meta.url));
const tsc = join(
  dirname(createRequire(join(kit, "package.json")).resolve("typescript/package.json")),
  "bin/tsc",
);

const definition = parseDatasetDefinition(
  {
    formatVersion: 2,
    datasetId: "11111111-1111-4111-8111-111111111101",
    name: "Books",
    tables: [
      {
        sqlName: "entries",
        primaryKey: "id",
        fields: [
          { sqlColumn: "id", type: "number", required: true },
          { sqlColumn: "memo", type: "text" },
          { sqlColumn: "cents", type: "number", required: true },
          { sqlColumn: "cleared", type: "checkbox", required: true, default: false },
          { sqlColumn: "tags", type: "multi-select", options: ["tax", "travel"] },
          { sqlColumn: "text", name: "toString", type: "text" },
          { sqlColumn: "maker", name: "constructor", type: "text" },
        ],
      },
    ],
    operations: [
      { name: "list", table: "entries", kind: "read", fields: ["memo", "tags"] },
      {
        name: "add",
        table: "entries",
        kind: "create",
        access: "link",
        fields: ["id", "memo", "cents", "cleared"],
      },
      {
        name: "change",
        table: "entries",
        kind: "edit",
        fields: ["memo", "text", "maker"],
      },
      { name: "remove", table: "entries", kind: "delete", fields: [] },
      { name: "close", table: "entries", kind: "action", readOnly: false },
    ],
  },
  { descriptorPath: "books/dataset.json" },
);
const id = Object.fromEntries(
  datasetColumnFields(definition.tables[0]!).map(({ sqlColumn, fieldId }) => [sqlColumn, fieldId]),
);
const files = {
  definition,
  schemaSql: "",
  operationSource: "globalThis.operations = { close: (ctx) => null, remove: (ctx) => null };",
};
const books = (capability: Partial<AppCollection["capability"]>): AppCollection => ({
  capability: { operations: definition.operations, ...capability },
  ...files,
  operationSource: completeDatasetOperations(files),
});
const add = definition.operations.find(({ name }) => name === "add")!;

/** What `tsc` says about an app's code beside the types of its Collections. */
async function typeErrors(collections: readonly AppCollection[], app: string) {
  // In the kit's folder, so the check finds React as an app's own does.
  const root = await mkdtemp(join(kit, "node_modules/.operation-types-"));
  try {
    await writeFile(join(root, "operations.d.ts"), operationTypes(collections));
    await writeFile(
      join(root, "app.ts"),
      `import { useDatasetMutation, useDatasetPages, useDatasetQuery, type DatasetOutput, type DatasetQueryOptions } from "dohc/app";
${app}`,
    );
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        extends: "../../../../tsconfig.base.json",
        compilerOptions: { noEmit: true, types: [], paths: { "dohc/app": ["../../src/app.tsx"] } },
        files: ["operations.d.ts", "app.ts"],
      }),
    );
    const result = await promisify(execFile)(process.execPath, [tsc, "-p", root]).catch(
      (error: { stdout: string }) => error,
    );
    return result.stdout;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("types each hook call by its Collection, with field IDs or names, and only dohc's own operations", async () => {
  const errors = await typeErrors(
    [
      books({ alias: "ids" }),
      books({
        alias: "names",
        fieldNames: true,
        createFields: [{ operationId: add.operationId, fieldIds: [id.id!, id.cents!] }],
      }),
    ],
    `const ids = { dataset: "ids" } as const, names = { dataset: "names" } as const;

export const memo: string | null | undefined = useDatasetQuery("list", {}, ids).data?.rows[0]?.values["${id.memo}"];
export const tags: Array<"tax" | "travel"> | null | undefined = useDatasetPages("list", { sort: { field: "memo", direction: "asc" } }, names).data?.[0]?.rows[0]?.values.tags;
export const row: DatasetOutput<"list", "names">["rows"][number] = { id: 1, version: 1, values: { memo: null, tags: ["tax"] } };
const taxed = { filters: [{ field: "tags", value: ["tax"] }], group: { field: "memo", value: "a" } } as const;
export const group: "memo" | "tags" | undefined = useDatasetQuery("list", taxed, names).data?.group?.field;
useDatasetMutation("add", ids).mutate({ values: { "${id.id}": 1, "${id.cents}": 5 } });
useDatasetMutation("add", names).mutate({ values: { id: 1, cents: 5 } }).then(({ result }) => result.id.toFixed());
useDatasetMutation("change", names).mutate({ id: 1, expectedVersion: 1, values: { memo: "a" } }).then(({ result }) => result.priorValues.memo);

// Someone's own operation takes and answers anything, and a call that names its types gets those.
useDatasetMutation("close", ids).mutate("anything");
useDatasetMutation("remove", names).mutate("anything");
useDatasetQuery<string>("list", { groupBy: "memo" }, names).data?.length;
// So does one whose operation or Collection is only known when the app runs.
export const later = (name: string, options: DatasetQueryOptions) => [
  useDatasetQuery("list", { limit: 1 }, options).data,
  useDatasetQuery(\`list\${name}\`, { limit: 1 }, names).data,
  useDatasetMutation(name, { dataset: name }).mutate("anything"),
  useDatasetMutation("add", { dataset: name }).mutate("anything"),
];

// @ts-expect-error no such operation
useDatasetQuery("lists", {}, ids);
// @ts-expect-error no such Collection
useDatasetQuery("list", {}, { dataset: "id" });
// @ts-expect-error this app has two Collections
useDatasetQuery("list");
// @ts-expect-error a query can't write
useDatasetQuery("remove", {}, names);
// @ts-expect-error this Collection takes field IDs
useDatasetQuery("list", { filters: [{ field: "memo", value: "a" }] }, ids);
// @ts-expect-error a field of several choices has no order
useDatasetPages("list", { sort: { field: "tags", direction: "asc" } }, names);
// @ts-expect-error a number is no memo
useDatasetQuery("list", { filters: [{ field: "memo", value: 1 }] }, names);
const byMemo = { groupBy: "memo", limit: 8 };
// @ts-expect-error groups are no rows
useDatasetQuery("list", byMemo, names);
// @ts-expect-error a number key is the caller's to give
useDatasetMutation("add", ids).mutate({ values: { "${id.cents}": 5 } });
// @ts-expect-error the form leaves this field out
useDatasetMutation("add", names).mutate({ values: { id: 1, cents: 5, memo: "a" } });
// @ts-expect-error a call can't hold this name as a key
useDatasetMutation("change", names).mutate({ id: 1, expectedVersion: 1, values: { constructor: "a" } });
`,
  );
  expect(errors).toBe("");
}, 60_000);

it("finds an app's only Collection with or without its alias, and leaves an app without types unchecked", async () => {
  const errors = await Promise.all([
    typeErrors(
      [books({ alias: "books" })],
      `useDatasetQuery("list").data?.rows;
useDatasetQuery("list", {}, { dataset: "books" }).data?.rows;
useDatasetQuery("list", {}, { enabled: true, dataset: undefined });
// @ts-expect-error no such operation
useDatasetQuery("lists");
export type { DatasetOutput, DatasetQueryOptions }; export { useDatasetMutation, useDatasetPages };
`,
    ),
    typeErrors(
      [],
      `export const useList = <Name extends string>(name: Name) => [useDatasetQuery(name), useDatasetPages(name), useDatasetMutation(name)];
export type { DatasetOutput, DatasetQueryOptions };
`,
    ),
  ]);
  expect(errors).toEqual(["", ""]);
}, 60_000);
