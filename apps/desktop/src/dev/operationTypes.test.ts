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

it("types each hook call by its Collection, with field IDs or names, and only dohc's own operations", async () => {
  // In the kit's folder, so the check finds React as an app's own does.
  const root = await mkdtemp(join(kit, "node_modules/.operation-types-"));
  try {
    await writeFile(
      join(root, "operations.d.ts"),
      operationTypes([
        books({ alias: "ids" }),
        books({
          alias: "names",
          fieldNames: true,
          createFields: [{ operationId: add.operationId, fieldIds: [id.id!, id.cents!] }],
        }),
      ]),
    );
    await writeFile(
      join(root, "app.ts"),
      `import { useDatasetMutation, useDatasetPages, useDatasetQuery, type DatasetOutput } from "dohc/app";
const ids = { dataset: "ids" } as const, names = { dataset: "names" } as const;

const memo: string | null | undefined = useDatasetQuery("list", {}, ids).data?.rows[0]?.values["${id.memo}"];
const tags: Array<"tax" | "travel"> | null | undefined = useDatasetPages("list", { sort: { field: "memo", direction: "asc" } }, names).data?.[0]?.rows[0]?.values.tags;
const row: DatasetOutput<"list", "names">["rows"][number] = { id: 1, version: 1, values: { memo: null, tags: ["tax"] } };
useDatasetMutation("add", ids).mutate({ values: { "${id.id}": 1, "${id.cents}": 5 } });
useDatasetMutation("add", names).mutate({ values: { id: 1, cents: 5 } }).then(({ result }) => result.id.toFixed());
// Someone's own operation takes and answers anything, and a call that names its types gets those.
useDatasetMutation("close", ids).mutate("anything");
useDatasetMutation("remove", names).mutate("anything");
useDatasetQuery<string>("list", { groupBy: "memo" }, names).data?.length;

// @ts-expect-error no such operation
useDatasetQuery("lists", {}, ids);
// @ts-expect-error no such Collection
useDatasetQuery("list", {}, { dataset: "id" });
// @ts-expect-error this app names its Collections
useDatasetQuery("list");
// @ts-expect-error this Collection takes field IDs
useDatasetQuery("list", { filters: [{ field: "memo", value: "a" }] }, ids);
// @ts-expect-error a field of several choices has no order
useDatasetPages("list", { sort: { field: "tags", direction: "asc" } }, names);
// @ts-expect-error a number is no memo
useDatasetQuery("list", { filters: [{ field: "memo", value: 1 }] }, names);
// @ts-expect-error a number key is the caller's to give
useDatasetMutation("add", ids).mutate({ values: { "${id.cents}": 5 } });
// @ts-expect-error the form leaves this field out
useDatasetMutation("add", names).mutate({ values: { id: 1, cents: 5, memo: "a" } });
export { memo, tags, row };
`,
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
    expect(result.stdout).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
