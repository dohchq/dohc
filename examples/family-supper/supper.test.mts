// Run from a dohc checkout with the app backend runtime built. See README.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type TestContext } from "vitest";
import { createDatasetHost } from "../../packages/app-backend-runtime/dist/dataset-host.mjs";
import { createDatasetJournal } from "../../packages/app-backend-runtime/dist/journal.mjs";
import { createDatasetSupervisor } from "../../packages/app-backend-runtime/dist/supervisor.mjs";
import { compileDatasetOperations } from "../../packages/app-backend-runtime/dist/dataset-compiler.mjs";
import {
  parseDatasetDefinition,
  parseAppDatasetReference,
  resolveAppDatasetReferenceBinding,
} from "../../packages/security-contract/src/dataset.ts";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "../../packages/security-contract/src/datasetArtifacts.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const descriptorPath = "family-supper/list/dataset.json";
const definition = parseDatasetDefinition(JSON.parse(read("list/dataset.json")), {
  descriptorPath,
});
const schemaSql = read("list/schema.sql");
const operationSource = operationSourceToApprove(
  { definition, schemaSql, operationSource: read("list/operations.js") },
  null,
);
const revision = describeDatasetRevision({ definition, schemaSql, operationSource, revision: 1 });
const scope = { workspaceId: "home", datasetId: definition.datasetId };

async function supper(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-supper-"));
  const db = new DatabaseSync(":memory:");
  const transaction = <T,>(work: () => T) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const journal = createDatasetJournal({ db, transaction });
  const supervisor = await createDatasetSupervisor({
    journal,
    directory: async () => directory,
    maintenanceStorage: { authorize() {}, account() {} },
  });
  t.onTestFinished(async () => {
    await supervisor.close();
    db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const host = createDatasetHost({
    db,
    transaction,
    journal,
    supervisor,
    compileOperations: compileDatasetOperations,
    operationResources: () => ({ files: [], accountAndAttach() {} }),
    resolveAuthority(principalKey: string, request: { access: { appId?: string } }) {
      const caller =
        principalKey === "owner"
          ? { kind: "owner", userId: principalKey }
          : { kind: "link", principalId: principalKey, grantId: "invite" };
      return { principalKey, caller, appId: request.access.appId };
    },
  });
  await host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource,
  });
  for (const appId of ["host", "guest"]) {
    const manifest = JSON.parse(read(appId + "/app.publish.json"));
    assert.equal(manifest.dataset.datasetPath, descriptorPath);
    const binding = resolveAppDatasetReferenceBinding(
      parseAppDatasetReference(manifest.dataset),
      scope.datasetId,
      revision,
    );
    host.setBinding("owner", { ...scope, appId, binding });
  }
  return (
    principal: string,
    appId: string,
    operation: string,
    input: object = {},
    idempotencyKey: string = randomUUID(),
  ) =>
    host.invoke(principal, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: definition.operations.find((op) => op.name === operation)!.operationId,
      input,
      idempotencyKey,
      access: { kind: "app", appId },
    });
}

test("the whole guest folder can be shared without the roster or surprise", () => {
  const files = readdirSync(new URL("guest/", import.meta.url)).sort();
  assert.deepEqual(files, [
    "Table.tsx",
    "app.publish.json",
    "dohc.json",
    "index.tsx",
    "supper.css",
  ]);
  for (const path of files)
    assert.doesNotMatch(
      read("guest/" + path),
      /guestList|setGuest|Bea\b|Milo|Noor|rosemary|Surprise/i,
    );
  const manifest = JSON.parse(read("guest/app.publish.json"));
  assert.deepEqual(manifest.dataset.operations, ["openSeats", "reserve"]);
  assert.deepEqual(manifest.inputs, ["index.tsx", "Table.tsx", "supper.css"]);
});

test("the guest binding exposes only availability and taking an empty seat", async (t) => {
  const call = await supper(t);

  const open = async () => (await call("a", "guest", "openSeats")).result;
  assert.deepEqual(await open(), [2, 4, 5, 7, 8]);
  for (const who of ["owner", "a"]) {
    for (const op of ["guestList", "setGuest"])
      await assert.rejects(call(who, "guest", op), { code: "not_authorized" });
  }
  for (const operation of ["guestList", "setGuest"])
    await assert.rejects(call("a", "host", operation), { code: "not_authorized" });
  for (const input of [
    { seat: 2, name: "   " },
    { seat: 9, name: "Kai" },
    { seat: 2, name: "Kai", caller: { kind: "owner" } },
  ])
    await expect(call("a", "guest", "reserve", input)).rejects.toMatchObject({
      refusal: { code: "invalid_input" },
    });
  assert.deepEqual(await open(), [2, 4, 5, 7, 8]);
});

test("only one person gets the last seat, even after a lost reply", async (t) => {
  const call = await supper(t);
  const list = async () => (await call("owner", "host", "guestList")).result.rows;
  const open = async () => (await call("a", "guest", "openSeats")).result;
  for (const seat of [2, 4, 5, 7])
    await call("owner", "host", "setGuest", {
      id: seat,
      expectedVersion: 1,
      values: { Guest: "Friend " + seat },
    });
  assert.deepEqual(await open(), [8]);
  const race = (who: string) =>
    call(who, "guest", "reserve", { seat: 8, name: who }, "save-" + who);
  const contenders = ["June", "May"];
  const results = await Promise.allSettled(contenders.map(race));
  const winner = results.findIndex((r) => r.status === "fulfilled");
  assert.notEqual(winner, -1);
  assert.ok(results[winner].status === "fulfilled");
  assert.deepEqual(results[winner].value.result, { seat: 8 });
  const other = results[1 - winner];
  assert.ok(other.status === "rejected");
  assert.deepEqual(other.reason.refusal, {
    code: "seat_taken",
    message: "Someone just took that seat. Pick another.",
  });
  assert.deepEqual(await open(), []);
  const retry = await race(contenders[winner]);
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.result, { seat: 8 });
  const last = (await list()).find((row: { id: number }) => row.id === 8);
  assert.equal(last.values.Guest, contenders[winner]);
  assert.equal(last.version, 2);
  const clear = (expectedVersion: number) =>
    call("owner", "host", "setGuest", { id: 8, expectedVersion, values: { Guest: null } });
  await expect(clear(1)).rejects.toMatchObject({ refusal: { code: "stale_record" } });
  await clear(last.version);
  assert.deepEqual(await open(), [8]);
});
