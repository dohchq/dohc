import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type { createDatasetJournal } from "./journal";
import type { transactions } from "./transaction.test-helper";

export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const schemaSql = "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT NOT NULL);";
export const source =
  "globalThis.operations={read(ctx){return ctx.db.query('SELECT * FROM items')}};";
export const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Items",
  schemaPath: "schema.sql",
  operationsPath: "operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Items",
      sqlName: "items",
      primaryKey: "id",
      fields: [
        {
          fieldId: id(3),
          name: "ID",
          sqlColumn: "id",
          type: "number",
          required: true,
          unique: true,
        },
        {
          fieldId: id(4),
          name: "Value",
          sqlColumn: "value",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(5),
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
  ],
};

export function createRecoveryExportFixture(
  createJournal: typeof createDatasetJournal,
  makeTransaction: typeof transactions,
) {
  const cleanups: Array<() => Promise<void>> = [];
  async function cleanup() {
    for (const close of cleanups.splice(0).reverse()) await close();
  }

  async function fixture() {
    const directory = await mkdtemp(join(tmpdir(), "dohc-export-test-")),
      db = new DatabaseSync(join(directory, "host.sqlite"));
    const data = new DatabaseSync(join(directory, "seed.sqlite"));
    data.exec(schemaSql);
    data.close();
    const checkpoint = await readFile(join(directory, "seed.sqlite"));
    const transaction = makeTransaction(db);
    const journal = createJournal({ db, transaction }),
      scope = { workspaceId: "workspace", datasetId: id(1) },
      revision = describeDatasetRevision({
        definition,
        revision: 1,
        schemaSql,
        operationSource: source,
      });
    db.exec(
      "CREATE TABLE dohc_dataset_lifecycle(workspace_id,dataset_id,archived,generation,reason,archived_at_ms); CREATE TABLE dohc_dataset_catalog(workspace_id,dataset_id,revision_json,artifacts_json); CREATE TABLE dohc_dataset_catalog_history(workspace_id,dataset_id,revision,revision_json,artifacts_json); CREATE TABLE dohc_dataset_bindings(workspace_id,dataset_id,app_id,binding_json,token); CREATE TABLE dohc_dataset_data_grants(workspace_id,dataset_id,principal_key,grant_json,token);",
    );
    db.prepare("INSERT INTO dohc_dataset_catalog VALUES(?,?,?,?)").run(
      scope.workspaceId,
      scope.datasetId,
      JSON.stringify(revision),
      JSON.stringify({ schemaSql, operationSource: source }),
    );
    let allowed = true;
    const authorize = () => {
      if (!allowed) throw new Error("revoked");
    };
    const cursor = journal.initialize({
      scope,
      hostEpoch: "host",
      approvedRevisionHash: revision.revisionSha256,
      source,
      schemaSql,
      definitionJson: JSON.stringify(revision),
      checkpoint,
      authorize,
    });
    cleanups.push(async () => {
      db.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    });
    function commit(expected = cursor, key = "request") {
      return journal.commitOperation({
        expected,
        proposalId: key,
        operation: "read",
        callerKey: "owner",
        idempotencyKey: key,
        payloadSha256: hash(key),
        resultJson: "{}",
        changeset: new Uint8Array(),
        changesetSha256: hash(new Uint8Array()),
        attachedFileIds: [],
        authorize,
      });
    }
    return {
      db,
      journal,
      scope,
      revision,
      cursor,
      directory,
      checkpoint,
      authorize,
      commit,
      transaction,
      revoke() {
        allowed = false;
      },
    };
  }

  return { fixture, cleanup };
}
