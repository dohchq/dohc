import { afterEach, expect, it } from "vitest";
import { datasetRevisionsPreserveAccess } from "@dohc/security-contract/dataset";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSources } from "./datasetGenerator";
import { generateDatasetHistoryRestore } from "./datasetHistoryRestore";
import {
  createDatasetRevisionFixture,
  definition,
  id,
  call,
} from "../testing/datasetRevisionFixture";

const { fixture, approve, cleanup } = createDatasetRevisionFixture();
afterEach(cleanup);

async function restore(
  f: Awaited<ReturnType<typeof fixture>>,
  target = f.revision.revisionSha256,
  agent: { depth: number } | null = null,
) {
  const current = f.host.approvedArtifacts(id(1));
  const result = await f.handler(
    "owner",
    {
      action: "prepareHistoryRestore",
      workspaceId: "w",
      datasetPath: f.datasetPath,
      revision: current.revision.revision,
      revisionSha256: current.revision.revisionSha256,
      targetRevisionSha256: target,
      changedRevisionSha256: current.revision.revisionSha256,
    },
    agent,
  );
  if (result.kind !== "migration-prepared") throw new Error("Expected a reversal review");
  return result;
}
it("reverses an added button without SQL, then puts it back, keeping later edits, actions, and access", async () => {
  const f = await fixture();
  const created = await f.host.action(
    call(f.revision, id(6), { values: { [id(4)]: "Ada" } }, "before-button"),
  );
  const recordId = (created.result as { id: string }).id;
  const added = await approve(
    f,
    await f.prepare({ kind: "addButton", tableId: id(2), name: "Send receipt" }),
  );
  const button = added.revision.definition.tables[0]!.fields.at(-1)!;
  await f.host.action(
    call(
      added.revision,
      id(7),
      { id: recordId, expectedVersion: 1, values: { [id(4)]: "Ada Lovelace" } },
      "after-button",
    ),
  );
  const review = await restore(f);
  await expect(
    f.handler("owner", { action: "describe", workspaceId: "w", datasetPath: f.datasetPath }),
  ).resolves.toMatchObject({ kind: "description", dataset: { revision: 2 } });
  expect(review.migrationSql).toBe("SELECT 1;");
  expect(review.revision.definition.tables).toEqual(f.revision.definition.tables);
  expect(review.revision.definition.operations).toEqual(added.revision.definition.operations);
  expect(datasetRevisionsPreserveAccess(added.revision, review.revision)).toBe(true);
  const reversed = await approve(f, review);
  const rows = (await f.host.query(call(reversed.revision, id(5)))).result as {
    rows: Array<{ id: string; values: Record<string, unknown> }>;
  };
  expect(rows.rows).toMatchObject([{ id: recordId, values: { [id(4)]: "Ada Lovelace" } }]);
  // App bindings and grants pin the first approval; a call pinned to it still runs.
  expect((await f.host.query(call(f.revision, id(5)))).result).toMatchObject({
    rows: [{ values: { [id(4)]: "Ada Lovelace" } }],
  });
  const again = await restore(f, added.revision.revisionSha256);
  expect(again.migrationSql).toBe("SELECT 1;");
  expect(again.revision.definition.tables[0]!.fields.at(-1)).toEqual(button);
  const restored = await approve(f, again);
  expect(f.host.describe(id(1)).tables[0]!.fields.at(-1)).toEqual(button);
  expect((await f.host.query(call(restored.revision, id(5)))).result).toMatchObject({
    rows: [{ values: { [id(4)]: "Ada Lovelace" } }],
  });
});
it("refuses a reviewed reversal after a new registration and preserves every registration", async () => {
  const f = await fixture();
  const second = await approve(
    f,
    await f.prepare({ kind: "renameField", tableId: id(2), fieldId: id(4), name: "Full name" }),
  );
  const review = await restore(f);
  await expect(
    f.handler("owner", { action: "describe", workspaceId: "w", datasetPath: f.datasetPath }),
  ).resolves.toMatchObject({ kind: "description", dataset: { revision: 2 } });
  await f.host.action(
    call(second.revision, id(6), { values: { [id(4)]: "New submission" } }, "newer"),
  );
  await expect(approve(f, review)).rejects.toThrow("changed after review");
  expect(f.host.describe(id(1)).revision).toBe(2);
  const final = await approve(f, await restore(f));
  const rows = (await f.host.query(call(final.revision, id(5)))).result as {
    rows: Array<{ values: Record<string, unknown> }>;
  };
  expect(rows.rows[0]!.values[id(4)]).toBe("New submission");
});
it("undoes the latest change with its records until a record is saved after it", async () => {
  const f = await fixture();
  await f.host.action(call(f.revision, id(6), { values: { [id(4)]: "42" } }, "before"));
  const change = { kind: "changeField", tableId: id(2), fieldId: id(4), type: "number" } as const;
  const numbers = await approve(f, await f.prepare({ ...change, required: false }));
  expect((await f.host.query(call(numbers.revision, id(5)))).result).toMatchObject({
    rows: [{ values: { [id(4)]: 42 } }],
  });
  // Only the Owner undoes a change; an agent gets the reversing change, which cannot convert values back.
  await expect(restore(f, f.revision.revisionSha256, { depth: 0 })).rejects.toThrow(
    "This change altered fields or constraints.",
  );
  const review = await restore(f);
  expect(review.candidate.restore).toBeDefined();
  expect(review.revision.definition).toEqual(f.revision.definition);
  // Nor can an agent approve an undo the Owner prepared.
  await expect(
    f.handler(
      "owner",
      {
        action: "approveMigration",
        workspaceId: "w",
        preparationId: review.preparationId,
        revisionSha256: review.revision.revisionSha256,
        approvalDigest: review.approvalDigest,
      },
      { depth: 0 },
    ),
  ).rejects.toThrow("Only the Owner can undo a Collection change.");
  const undone = await approve(f, review);
  expect(undone.revision.revision).toBe(3);
  expect((await f.host.query(call(undone.revision, id(5)))).result).toMatchObject({
    rows: [{ values: { [id(4)]: "42" } }],
  });
  const again = await approve(f, await f.prepare({ ...change, required: false }));
  await f.host.action(call(again.revision, id(6), { values: { [id(4)]: 7 } }, "after"));
  await expect(restore(f, undone.revision.revisionSha256)).rejects.toThrow(
    "This change altered fields or constraints.",
  );
});
it("keeps current access when restoring older operation source and refuses structural conflicts", async () => {
  const generated = generateDatasetSources(definition);
  const schemaSql = generated.files[definition.schemaPath]!,
    operationSource = generated.files[definition.operationsPath]!;
  const saved = {
    schemaSql,
    operationSource,
    revision: describeDatasetRevision({
      definition: generated.definition,
      revision: 1,
      schemaSql,
      operationSource,
    }),
  };
  const nextDefinition = structuredClone(saved.revision.definition);
  nextDefinition.operations.at(-1)!.access = "owner";
  const current = {
    schemaSql,
    operationSource: operationSource + "\n// revised rule",
    revision: describeDatasetRevision({
      definition: nextDefinition,
      revision: 2,
      schemaSql,
      operationSource: operationSource + "\n// revised rule",
    }),
  };
  const result = generateDatasetHistoryRestore(current, saved, current);
  expect(result.definition.operations.at(-1)!.access).toBe("owner");
  // dohc's own code follows today's definition, as preparing it again does.
  expect(result.operationSource).toBe(generateDatasetOperations(result.definition));
  expect(operationSourceToApprove(result, current.revision)).toBe(result.operationSource);
  const changed = structuredClone(nextDefinition);
  changed.tables[0]!.fields[1]!.type = "number";
  const incompatible = {
    ...current,
    revision: describeDatasetRevision({
      definition: changed,
      revision: 2,
      schemaSql,
      operationSource: current.operationSource,
    }),
  };
  expect(() => generateDatasetHistoryRestore(incompatible, saved, incompatible)).toThrow(
    "Fields and names",
  );
  const otherSchema = {
    ...current,
    schemaSql: schemaSql + "\n",
    revision: describeDatasetRevision({
      definition: nextDefinition,
      revision: 2,
      schemaSql: schemaSql + "\n",
      operationSource: current.operationSource,
    }),
  };
  expect(() => generateDatasetHistoryRestore(otherSchema, saved, otherSchema)).toThrow(
    "Fields and names",
  );
});
