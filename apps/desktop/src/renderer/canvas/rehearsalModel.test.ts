import assert from "node:assert/strict";
import { it } from "vitest";
import { describeApprovedDataset } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetSources } from "../../workspaces/datasetGenerator";
import { generateDatasetSchemaChange } from "../../workspaces/datasetSchemaChanges";
import { datasetDefinitionFromDrafts } from "../collections/datasetDefinitionFromDrafts";
import type { RoundItem } from "./nextRound";
import { rehearsalSelection, simpleTable } from "./rehearsalModel";

function removeExtraField() {
  const { definition, files } = generateDatasetSources(
    datasetDefinitionFromDrafts({
      name: "Seats",
      schemaPath: "Seats/schema.sql",
      operationsPath: "Seats/operations.js",
      fields: [
        { name: "Name", type: "text", required: false, unique: false },
        { name: "Count", type: "number", required: false, unique: false },
      ],
    }),
  );
  const tableId = definition.tables[0]!.tableId;
  const initial = {
    definition,
    schemaSql: files[definition.schemaPath]!,
    operationSource: files[definition.operationsPath]!,
  };
  const added = generateDatasetSchemaChange({
    ...initial,
    revision: describeDatasetRevision({ ...initial, revision: 1 }),
    change: {
      kind: "addField",
      tableId,
      field: { name: "Waitlist", type: "checkbox", required: false, unique: false },
    },
  });
  const fieldId = added.definition.tables[0]!.fields.at(-1)!.fieldId;
  const removed = generateDatasetSchemaChange({
    ...added,
    revision: describeDatasetRevision({ ...added, revision: 2 }),
    change: { kind: "removeField", tableId, fieldId },
  });
  const revision = describeDatasetRevision({ ...removed, revision: 3 });
  const data = describeApprovedDataset(revision, revision.definition.operations, { owner: true });
  return { data, tableId, fieldId };
}

it("can rehearse the remaining list after Fields and names removes the last added field", () => {
  const { data, tableId } = removeExtraField();
  assert.equal(data.operations.length, 7);
  const table = simpleTable(data, tableId);
  assert.ok(table);
  assert.equal(table.standardColumns, 2);
  assert.deepEqual(
    table.columns.map((field) => field.name),
    ["Name", "Count"],
  );
  const ids = data.tables[0]!.fields.map((field) => field.fieldId);
  assert.deepEqual(table.read.fieldIds, ids);
  assert.deepEqual(table.create.fieldIds, ids.slice(1));
});

it("requires the complete generated owner actions even when all fields are standard again", () => {
  const { data, tableId, fieldId } = removeExtraField();
  const [edit, create, read] = data.operations;
  for (const [index, change] of [
    [0, { kind: "create" }],
    [0, { name: `owner_${crypto.randomUUID().replaceAll("-", "")}` }],
    [1, { access: "link" }],
    [1, { fieldIds: [...create!.fieldIds, fieldId] }],
    [1, { rowStamp: { fieldId, value: "caller.id" } }],
    [2, { tableId: crypto.randomUUID() }],
    [2, { fieldIds: read!.fieldIds.slice(1) }],
    [2, { readOnly: false }],
    [3, { fieldIds: read!.fieldIds.toReversed() }],
    [5, { fieldIds: edit!.fieldIds.slice(1) }],
  ] as const) {
    const changed = structuredClone(data);
    Object.assign(changed.operations[index]!, change);
    assert.equal(simpleTable(changed, tableId), undefined);
  }
  data.operations.shift();
  assert.equal(simpleTable(data, tableId), undefined);
});

it("keeps choices only for sources still present in the refreshed preview", () => {
  const note = (key: string): RoundItem => ({
    key,
    source: { kind: "file", path: key + ".md" },
    cards: [],
  });
  const seats: RoundItem = {
    key: "seats",
    source: { kind: "table", path: "Seats/dataset.json", datasetId: "a", tableId: "b" },
    cards: [],
  };
  const menu = note("Menu");
  const plan = note("Plan");
  const picked = rehearsalSelection([menu, seats, plan]);
  assert.deepEqual([...picked], [menu, plan]);
  picked.delete(menu);
  picked.add(seats);
  const fresh = structuredClone([seats, note("New"), menu, plan]);
  const kept = rehearsalSelection(fresh, picked);
  assert.deepEqual([...kept], [fresh[0], fresh[3]]);
  const replaced = { ...seats, source: { ...seats.source, datasetId: "other" } };
  const none = rehearsalSelection([replaced], kept);
  assert.equal(none.size, 0);
  assert.equal(rehearsalSelection([seats, plan], none).size, 0);
});
