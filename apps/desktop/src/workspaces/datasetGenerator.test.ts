import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  evaluateAppOperation,
  initializeAppDatabase,
  type JsonValue,
} from "@dohc/app-backend-runtime";
import {
  type DatasetDefinition,
  type DatasetField,
  type DatasetOperation,
} from "@dohc/security-contract/dataset";
import { generateDatasetSources } from "./datasetGenerator";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const field = (n: number, sqlColumn: string, extra: Partial<DatasetField> = {}): DatasetField => ({
  fieldId: id(n),
  sqlColumn,
  name: sqlColumn,
  type: "text",
  required: false,
  unique: false,
  ...extra,
});
function fixture(): DatasetDefinition {
  const fields = [
    field(3, "id", { required: true, unique: true }),
    field(4, "name", { required: true, unique: true }),
    field(5, "status", {
      type: "select",
      required: true,
      options: ["Pending", "Approved"],
      default: "Pending",
    }),
    field(6, "tags", { type: "multi-select", options: ["One", "Two"], default: [] }),
    field(7, "active", { type: "checkbox", default: false }),
    field(8, "date", { type: "date" }),
    field(9, "url", { type: "url" }),
    field(10, "receipt", { type: "attachment" }),
    field(11, "quantity", { type: "number" }),
  ];
  const operation = (
    n: number,
    name: string,
    kind: DatasetOperation["kind"],
    fieldIds: string[],
    access: DatasetOperation["access"] = "helper",
  ): DatasetOperation => ({
    operationId: id(n),
    tableId: id(2),
    name,
    label: name,
    kind,
    access,
    readOnly: kind === "read",
    fieldIds,
  });
  return {
    formatVersion: 1,
    datasetId: id(1),
    name: "Registrations",
    schemaPath: "data/registrations/schema.sql",
    operationsPath: "data/registrations/operations.js",
    tables: [
      { tableId: id(2), name: "Registrations", sqlName: "registrations", primaryKey: "id", fields },
    ],
    operations: [
      operation(
        20,
        "submit",
        "create",
        fields
          .filter((field) => ![id(3), id(5)].includes(field.fieldId))
          .map((field) => field.fieldId),
        "link",
      ),
      operation(
        21,
        "read",
        "read",
        fields.map((field) => field.fieldId),
      ),
      operation(
        22,
        "edit",
        "edit",
        fields.filter((field) => field.fieldId !== id(3)).map((field) => field.fieldId),
      ),
      operation(23, "delete", "delete", []),
      operation(24, "public", "read", [id(4)], "link"),
    ],
  };
}
const owner = { kind: "owner", userId: "owner" };
const link = { kind: "link", principalId: "friend", grantId: "share" };
async function runtime(definition = fixture()) {
  const { files } = generateDatasetSources(definition);
  const tables = definition.tables.map((table) => table.sqlName);
  let database = await initializeAppDatabase({ schemaSql: files[definition.schemaPath], tables });
  return {
    async call(
      operation: string,
      input: JsonValue,
      caller: JsonValue = owner,
      options: Partial<Parameters<typeof evaluateAppOperation>[0]> = {},
    ) {
      const result = await evaluateAppOperation({
        source: files[definition.operationsPath],
        operation,
        input,
        caller,
        database,
        tables,
        requestId: randomUUID(),
        nowMs: Date.now(),
        readOnly: definition.operations.find((item) => item.name === operation)?.readOnly,
        ...options,
      });
      database = result.database;
      return result;
    },
  };
}

// Each test drives a real app runtime through dozens of worker calls; a loaded
// gate host stretched one past 30 s while it passes alone in a few seconds.
describe("initial dataset source", { timeout: 60_000 }, () => {
  it("submits public fields, keeps private defaults, enforces uniqueness, and edits with a stale-write check and undo", async () => {
    const app = await runtime();
    const created = (
      await app.call("submit", { values: { [id(4)]: "Alice", [id(6)]: ["Two"] } }, link)
    ).result as { id: string; version: number };
    expect(created.version).toBe(1);
    await expect(app.call("submit", { values: { [id(4)]: "Alice" } }, link)).rejects.toThrow(
      "already uses this value",
    );
    await expect(
      app.call("submit", { values: { [id(4)]: "Bob", [id(5)]: "Approved" } }, link),
    ).rejects.toThrow("Check the fields");
    expect((await app.call("read", {})).result).toMatchObject({
      rows: [{ values: { [id(5)]: "Pending", [id(6)]: ["Two"], [id(7)]: false } }],
    });
    expect((await app.call("public", {}, link)).result).toEqual({
      rows: [{ ...created, values: { [id(4)]: "Alice" } }],
      nextCursor: null,
    });
    const edited = (
      await app.call("edit", {
        id: created.id,
        expectedVersion: 1,
        values: { [id(5)]: "Approved" },
      })
    ).result as { version: number; priorValues: JsonValue };
    expect(edited).toMatchObject({ version: 2, priorValues: { [id(5)]: "Pending" } });
    await expect(
      app.call("edit", { id: created.id, expectedVersion: 1, values: { [id(5)]: "Pending" } }),
    ).rejects.toThrow("This record changed");
    await app.call("edit", { id: created.id, expectedVersion: 2, values: edited.priorValues });
    expect((await app.call("read", {})).result).toMatchObject({
      rows: [{ version: 3, values: { [id(5)]: "Pending" } }],
    });
    await expect(app.call("delete", { id: created.id, expectedVersion: 2 })).rejects.toThrow(
      "This record changed",
    );
    await app.call("delete", { id: created.id, expectedVersion: 3 });
    expect((await app.call("read", {})).result).toMatchObject({ rows: [] });
  });

  it("derives access from the host caller and never filters or sorts hidden fields", async () => {
    const app = await runtime();
    await app.call("submit", { values: { [id(4)]: "Alice" } }, link);
    await expect(app.call("read", {}, link)).rejects.toThrow("do not have access");
    expect((await app.call("read", {}, { ...link, approvedRead: id(21) })).result).toMatchObject({
      rows: [expect.objectContaining({ values: expect.objectContaining({ [id(4)]: "Alice" }) })],
    });
    await expect(
      app.call(
        "read",
        {},
        { kind: "named", userId: "reader", grantId: "g", access: "edit", helper: false },
      ),
    ).rejects.toThrow("do not have access");
    expect(
      (
        await app.call(
          "read",
          {},
          { kind: "named", userId: "helper", grantId: "g", access: "view", helper: true },
        )
      ).result,
    ).toMatchObject({ rows: [{ values: { [id(4)]: "Alice" } }] });
    await expect(
      app.call("public", { filters: [{ fieldId: id(5), value: "Pending" }] }, link),
    ).rejects.toThrow("Check the fields");
    await expect(
      app.call("public", { sort: { fieldId: id(5), direction: "asc" } }, link),
    ).rejects.toThrow("Check the fields");
    expect((await app.call("public", { search: "Pending" }, link)).result).toMatchObject({
      rows: [],
    });
  });

  it("validates typed inputs and checks attachment capabilities before committing", async () => {
    const app = await runtime();
    for (const values of [
      { [id(8)]: "2026-02-30" },
      { [id(7)]: "true" },
      { [id(6)]: ["One", "One"] },
      { [id(9)]: "javascript:alert(1)" },
      { [id(11)]: "10" },
    ]) {
      await expect(
        app.call("submit", { values: { [id(4)]: "Invalid", ...values } }),
      ).rejects.toThrow("Check the fields");
    }
    await expect(
      app.call("submit", { values: { [id(4)]: "Unknown", [id(10)]: "missing" } }),
    ).rejects.toThrow();
    const result = await app.call(
      "submit",
      { values: { [id(4)]: "Receipt", [id(10)]: "file-1", [id(8)]: "2026-09-22" } },
      link,
      {
        files: [
          {
            fileId: "file-1",
            name: "receipt.png",
            contentType: "image/png",
            byteLength: 12,
            sha256: "a".repeat(64),
          },
        ],
      },
    );
    expect(result.attachedFileIds).toEqual(["file-1"]);
    expect((await app.call("read", {})).result).toMatchObject({
      rows: [{ values: { [id(10)]: "file-1" } }],
    });
  });

  it("stores vectors through create and edit, never reads them, and leaves rules without vectors unchanged", async () => {
    const plain = generateDatasetSources(fixture()).files["data/registrations/operations.js"]!;
    expect(plain).not.toContain("vector");
    const definition = fixture();
    definition.tables[0]!.fields.push(field(12, "emb", { type: "vector", dimensions: 3 }));
    for (const name of ["submit", "edit"])
      definition.operations.find((operation) => operation.name === name)!.fieldIds.push(id(12));
    const { files } = generateDatasetSources(definition);
    expect(files[definition.schemaPath]).toContain(
      `"emb" ANY CHECK ("emb" IS NULL OR (typeof("emb")='text' AND json_valid("emb") AND json_type("emb")='array' AND json_array_length("emb")=3))`,
    );
    expect(files[definition.schemaPath]).not.toContain(`idx_${id(12).replaceAll("-", "")}`);
    const app = await runtime(definition);
    const created = (
      await app.call("submit", { values: { [id(4)]: "Vector", [id(12)]: [0.5, -1, 2] } }, link)
    ).result as { id: string };
    for (const emb of [
      [1, 2],
      [1, "2", 3],
      [1, 2, 3, 4],
    ])
      await expect(
        app.call("submit", { values: { [id(4)]: "Invalid", [id(12)]: emb } }),
      ).rejects.toThrow("Check the fields");
    const edited = await app.call("edit", {
      id: created.id,
      expectedVersion: 1,
      values: { [id(12)]: [3, 2, 1] },
    });
    expect(edited.result).toMatchObject({ priorValues: { [id(12)]: [0.5, -1, 2] } });
    const stored = await app.call("stored", {}, owner, {
      source:
        "globalThis.operations={stored(ctx){return ctx.db.query('SELECT emb FROM registrations')}}",
      readOnly: true,
    });
    expect(stored.result).toEqual([{ emb: "[3,2,1]" }]);
    // A read listing a vector, and a vector that is required or has no length, are refused.
    for (const change of [
      (next: DatasetDefinition) =>
        next.operations.find((operation) => operation.name === "read")!.fieldIds.push(id(12)),
      (next: DatasetDefinition) =>
        Object.assign(next.tables[0]!.fields.at(-1)!, { required: true }),
      (next: DatasetDefinition) =>
        delete (next.tables[0]!.fields.at(-1) as { dimensions?: number }).dimensions,
    ]) {
      const next = structuredClone(definition);
      change(next);
      expect(() => generateDatasetSources(next)).toThrow(/vector|dimensions/);
    }
  });
});
