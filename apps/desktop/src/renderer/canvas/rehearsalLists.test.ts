// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { describeApprovedDataset, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { generateDatasetSources } from "../../workspaces/datasetGenerator";
import { generateDatasetSchemaChange } from "../../workspaces/datasetSchemaChanges";
import { datasetDefinitionFromDrafts } from "../collections/datasetDefinitionFromDrafts";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { tableRead } from "../transactionalCollectionModel";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import { canvasContext } from "./canvasContext.testSupport";
import { listNames } from "./canvasNewList";
import { draftView, planSheet, readSheet, sheetDigest, writeSheet } from "./rehearsalLists";
import { alignRows, changeLabel, simpleTable } from "./rehearsalModel";

afterEach(() => {
  vi.unstubAllGlobals();
});

function approved(definition: DatasetDefinition) {
  const hash = "b".repeat(64);
  return {
    definition,
    datasetId: definition.datasetId,
    revision: 1,
    revisionSha256: hash,
    definitionSha256: hash,
    schemaSha256: hash,
    operationsSha256: hash,
  };
}

// Adding a field through Fields and names leaves the original actions in place.
function seatHolds() {
  const { definition, files } = generateDatasetSources(
    datasetDefinitionFromDrafts({
      name: "Seat holds",
      schemaPath: "Seat holds/schema.sql",
      operationsPath: "Seat holds/operations.js",
      fields: [{ name: "Name", type: "text", required: false, unique: false }],
    }),
  );
  return generateDatasetSchemaChange({
    revision: approved(definition),
    schemaSql: files[definition.schemaPath]!,
    operationSource: files[definition.operationsPath]!,
    change: {
      kind: "addField",
      tableId: definition.tables[0]!.tableId,
      field: { name: "Seats", type: "number", required: false, unique: false },
    },
  }).definition;
}

type Mode =
  | "normal"
  | "stale"
  | "partial"
  | "leave"
  | "moved"
  | "custom"
  | "widened"
  | "slow"
  | "stopped";
function supper(mode: Mode, edited = false) {
  vi.stubGlobal("crypto", webcrypto);
  const original = edited
    ? seatHolds()
    : datasetDefinitionFromDrafts({
        name: "Order",
        schemaPath: "Order/schema.sql",
        operationsPath: "Order/operations.js",
        fields: [
          { name: "Dish", type: "text", required: false, unique: false },
          { name: "Covers", type: "number", required: false, unique: false },
          { name: "Paid", type: "checkbox", required: false, unique: false },
        ],
      });
  const source = {
    kind: "table" as const,
    datasetId: original.datasetId,
    tableId: original.tables[0]!.tableId,
    path: original.name + "/dataset.json",
  };
  const fields = original.tables[0]!.fields.slice(1).map((f) => f.fieldId);
  const rows = Array.from({ length: edited ? 2 : 205 }, (_, i) => ({
    id: "order-" + i,
    version: 1,
    values: edited
      ? { [fields[0]!]: i ? "Companions" : "Advance", [fields[1]!]: i ? 2 : 16 }
      : { [fields[0]!]: i === 0 ? "" : "Soba", [fields[1]!]: i || null, [fields[2]!]: false },
  }));
  const copied: typeof rows = [];
  const abort = new AbortController();
  let created: DatasetDefinition | undefined;
  const writes: string[] = [];
  const batches: string[][] = [];
  const calls: string[] = [];
  const place = { kind: "here" };
  stubDesktopBridge({
    platform: "win32",
    dataset: async (call: {
      action: string;
      definition: DatasetDefinition;
      expectedDatasetId: string;
      revisionSha256: string;
      operationId: string;
      onlyHere: boolean;
      input: { after?: { value: number } };
      rows: { input: { values: (typeof rows)[number]["values"] }; idempotencyKey: string }[];
    }) => {
      calls.push(call.action);
      if (call.action === "create") {
        created = generateDatasetSources(call.definition).definition;
        if (mode === "widened") {
          const link = created.operations.find((op) => op.name === "records.create")!;
          link.fieldIds.push(created.tables[0]!.fields[2]!.fieldId);
        }
        if (mode === "leave") abort.abort();
        return { kind: "approved", revision: approved(created) };
      }
      const data = call.expectedDatasetId === original.datasetId ? original : created!;
      assert.equal(call.expectedDatasetId, data.datasetId);
      if (call.action === "describe")
        return {
          kind: "description",
          dataset: {
            ...describeApprovedDataset(approved(data), data.operations, { owner: true }),
            datasetPath: data.name + "/dataset.json",
          },
          ...(mode === "moved" && { place: { kind: "server" } }),
        };
      if (call.action === "historyRevision") {
        assert.equal(call.revisionSha256, approved(data).revisionSha256);
        return {
          kind: "history-revision",
          revision: approved(data),
          generatedSources: mode !== "custom",
        };
      }
      assert.equal(call.onlyHere, true);
      if (call.action === "invokeMany") {
        writes.push(data.datasetId);
        batches.push(call.rows.map((row) => row.idempotencyKey));
        assert.equal(data, created);
        const create = data.operations.find((op) => op.kind === "create")!;
        assert.equal(call.operationId, create.operationId);
        return {
          kind: "invoked-many",
          place,
          rows: call.rows.map(({ input }, i) => {
            if (mode === "stopped" || (mode === "slow" && i >= 60)) return { kind: "not_run" };
            if (mode === "partial" && i === 1) return { kind: "uncertain" };
            const id = "draft-" + copied.length;
            copied.unshift({ id, version: 1, values: input.values });
            return { kind: "saved", result: { id, version: 1 } };
          }),
        };
      }
      assert.equal(call.action, "invoke");
      const read = tableRead(data.operations, data.tables[0]!.tableId)!;
      assert.equal(call.operationId, read.operationId);
      assert.equal(read.fieldIds.length, data.tables[0]!.fields.length);
      const start = call.input.after?.value ?? 0;
      const all = data === original ? rows : copied;
      return {
        kind: "invoked",
        place,
        revision: mode === "stale" && start ? 2 : 1,
        result: {
          rows: all.slice(start, start + 100),
          nextCursor: start + 100 < all.length ? { id: "next", value: start + 100 } : null,
        },
      };
    },
  });
  async function copy() {
    const sheet = await readSheet("home", source, abort.signal);
    const lists = listNames(canvasContext({ folder: "Party" }), {} as WorkspaceSession);
    const job = planSheet("home", original.name + " draft", sheet, lists.taken);
    const result = await writeSheet(job, lists.make, abort.signal);
    const after = await readSheet("home", result.source, abort.signal);
    return { sheet, after, fields: job.fields, created: created!, ...result };
  }
  return { copy, writes, original, copied, fields, source, calls, batches };
}

it("binds draft views to copied fields and refuses a stale filter", async () => {
  const { sheet, after, fields } = await supper("normal", true).copy();
  const view = {
    kind: "table" as const,
    search: "Advance",
    filters: [{ fieldId: sheet.fieldIds[1]!, value: "Advance" }],
    sort: { fieldId: sheet.fieldIds[2]!, direction: "desc" as const },
  };
  assert.notEqual(sheet.fieldIds[2], after.fieldIds[2]);
  assert.deepEqual(draftView(view, fields), {
    ...view,
    filters: [{ fieldId: after.fieldIds[1], value: "Advance" }],
    sort: { fieldId: after.fieldIds[2], direction: "desc" },
  });
  fields.delete(sheet.fieldIds[1]!);
  assert.throws(() => draftView(view, fields), /field used by this view is missing/);
});

it("continues a slow write from the first unrun row with the same keys, but stops on no progress", async () => {
  const { copy, batches, copied } = supper("slow");
  const { sheet, after, pairs } = await copy();
  assert.equal(copied.length, 205);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [100, 100, 85, 25],
  );
  for (let i = 1; i < batches.length; i++) {
    const waiting = batches[i - 1]!.slice(60);
    assert.deepEqual(batches[i]!.slice(0, waiting.length), waiting);
  }
  assert.equal(await sheetDigest(after, pairs), await sheetDigest(sheet));
  const stopped = supper("stopped");
  await assert.rejects(stopped.copy(), /incomplete rows/);
  assert.equal(stopped.writes.length, 1);
});

it("plans 40,000 eight-column rows without requiring a CSV retry report", () => {
  supper("normal");
  const columns = Array.from({ length: 8 }, (_, i) => ({
    name: "Station " + i,
    type: "text" as const,
    required: false,
    unique: false,
  }));
  const rows = Array.from({ length: 40_000 }, (_, i) => ({
    key: String(i),
    cells: columns.map((_, j) => i + "-" + j),
  }));
  const { plan } = planSheet(
    "home",
    "Show",
    {
      name: "Run",
      fieldIds: ["id", ...columns.map((column) => column.name)],
      columns,
      rows,
      standardColumns: 8,
      revisionSha256: "b".repeat(64),
    },
    () => false,
  );
  assert.equal(plan.rows.length, rows.length);
  assert.equal(new Set(plan.rows.map((row) => row.idempotencyKey)).size, rows.length);
  for (const index of [0, 99, 100, 39_999]) {
    assert.deepEqual(Object.values(plan.rows[index]!.values), rows[index]!.cells);
  }
});

it("pairs 205 rows over three reads and writes by their new ids, even in reverse order", async () => {
  const { copy, writes, original, fields, copied } = supper("normal");
  const { sheet, after, pairs, source } = await copy();
  assert.notEqual(source.datasetId, original.datasetId);
  assert.deepEqual(writes, Array(3).fill(source.datasetId));
  assert.deepEqual(sheet.rows[0]!.cells, ["", null, false]);
  assert.ok(copied.every(({ values }) => fields.every((key) => !Object.hasOwn(values, key))));
  assert.doesNotMatch(JSON.stringify(pairs), /Soba|order-|draft-/);
  const base = await sheetDigest(sheet);
  assert.equal(await sheetDigest(after, pairs), base);
  after.rows[0]!.cells[1] = 12;
  sheet.rows[0]!.cells[0] = "Cake";
  const changed = alignRows(sheet.rows, after.rows, pairs).filter((row) => row.different);
  assert.deepEqual(
    changed.map((row) => row.original?.cells[1]),
    [null, 204],
  );
  assert.equal(
    changeLabel(await sheetDigest(sheet), await sheetDigest(after, pairs), base),
    "Both changed",
  );
});

it("copies both seat holds but keeps Seats out of every helper and link action", async () => {
  const { original, copy, writes, source } = supper("normal", true);
  await assert.rejects(
    readSheet("home", { ...source, recordId: "order-0" }, new AbortController().signal),
    /Single record/,
  );
  const before = JSON.stringify(original);
  const { sheet, after, created, pairs } = await copy();
  assert.equal(JSON.stringify(original), before);
  assert.deepEqual(writes, [created.datasetId]);
  assert.deepEqual(
    sheet.rows.map((row) => row.cells),
    [
      ["Advance", 16],
      ["Companions", 2],
    ],
  );
  assert.equal(await sheetDigest(after, pairs), await sheetDigest(sheet));
  const [key, name, seats] = created.tables[0]!.fields.map((field) => field.fieldId);
  assert.deepEqual(
    created.operations.map((op) => [op.kind, op.access, op.fieldIds]),
    [
      ["edit", "owner", [name, seats]],
      ["create", "owner", [name, seats]],
      ["read", "owner", [key, name, seats]],
      ["read", "helper", [key, name]],
      ["create", "link", [name]],
      ["edit", "helper", [name]],
      ["delete", "owner", []],
    ],
  );
  const fresh = JSON.stringify(created);
  for (const id of [
    original.datasetId,
    original.tables[0]!.tableId,
    ...original.tables[0]!.fields.map((field) => field.fieldId),
    ...original.operations.map((op) => op.operationId),
  ])
    assert.ok(!fresh.includes(id));
});

it("never imports a row if the approved destination gives a link access to Seats", async () => {
  const { copy, writes } = supper("widened", true);
  await assert.rejects(copy, /new list changed/);
  assert.deepEqual(writes, []);
});

it("rejects custom or incomplete owner actions and row rules on either set of actions", () => {
  const { original } = supper("normal", true);
  const table = original.tables[0]!;
  const fieldId = table.fields[1]!.fieldId;
  for (const [index, change] of [
    [0, { name: "owner_custom" }],
    [1, { access: "helper" }],
    [2, { fieldIds: [table.fields[0]!.fieldId, fieldId] }],
    [2, { rowFilter: { fieldId, equals: "caller.id" } }],
    [3, { tableId: crypto.randomUUID() }],
    [4, { rowStamp: { fieldId, value: "caller.grantId" } }],
    [5, { fieldIds: [table.fields[2]!.fieldId] }],
  ] as const) {
    const data = describeApprovedDataset(approved(original), original.operations);
    Object.assign(data.operations[index]!, change);
    assert.equal(simpleTable(data, table.tableId), undefined);
  }
});

it("never invokes custom code even behind ordinary list action names", async () => {
  for (const edited of [false, true]) {
    const { copy, calls } = supper("custom", edited);
    await assert.rejects(copy, /rules generated by dohc/);
    assert.deepEqual(calls, ["describe", "historyRevision"]);
  }
});

it("stops on a mixed snapshot, a move to a server, a workspace switch or a partial batch", async () => {
  for (const mode of ["stale", "moved", "leave", "partial"] as const) {
    const { copy, writes } = supper(mode);
    await assert.rejects(copy);
    assert.equal(writes.length, mode === "partial" ? 1 : 0);
  }
});

it("leaves a restricted read or a linked field out instead of giving it standard list actions", () => {
  const { original } = supper("normal");
  const data = describeApprovedDataset(approved(original), original.operations);
  const id = data.tables[0]!.tableId;
  assert.ok(simpleTable(data, id));
  data.operations[0]!.access = "owner";
  assert.equal(simpleTable(data, id), undefined);
  data.operations[0]!.access = "helper";
  data.tables[0]!.fields[1]!.type = "attachment";
  assert.equal(simpleTable(data, id), undefined);
});
