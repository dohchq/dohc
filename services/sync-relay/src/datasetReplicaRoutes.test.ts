import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { JOURNAL_RECORD_BYTES } from "@dohc/app-backend-runtime/journal";
import type { DatasetCursor, JournalExportRecord } from "@dohc/app-backend-runtime/journal";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { compileDatasetOperations } from "./datasetCompiler";
import type { RelayDatasetHost } from "./datasetHost";
import { createDatasetReplicaRoutes, type DatasetReplicaRoute } from "./datasetReplicaRoutes";
import {
  definition,
  fixture,
  id,
  limits,
  operationSource,
  revision,
  schemaSql,
} from "./datasetTestFixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const owner = { kind: "named" as const, workspaceId: "w", userId: "owner" };
const scope = { workspaceId: "w", datasetId: id(1) };
const WITH_CHANGES = { "x-dohc-copy-changes": "1" };

function asker(routes: ReturnType<typeof createDatasetReplicaRoutes>, auth = owner) {
  return (
    action: DatasetReplicaRoute["action"],
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    routes(
      new Request(`https://relay/${action}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { route: "dataset-replica", ...scope, action },
      auth,
    );
}

/** A list with three edits, new rules, then another edit: a checkpoint in the middle of its history. */
async function realList() {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "relay-replica-routes-"));
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    compileOperations: compileDatasetOperations,
    onShutdownError(error) {
      throw error;
    },
  });
  cleanups.push(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  await host.activate(owner, { workspaceId: "w", revision, schemaSql, operationSource });
  const after = host.replicaCapture(owner, scope).head;
  const add = (rules: typeof revision, name: string) =>
    host.invoke(owner, {
      ...scope,
      revision: rules.revision,
      revisionSha256: rules.revisionSha256,
      operationId: id(5),
      input: { name },
      idempotencyKey: name,
      access: { kind: "data" },
    });
  for (const name of ["one", "two", "three"]) await add(revision, name);
  const nextSchema = schemaSql.replace("receipt TEXT", "receipt TEXT, note TEXT");
  const nextSource = operationSource.replace("VALUES(?,?,?)", "VALUES(?,?,?,NULL)");
  const next = describeDatasetRevision({
    definition,
    revision: 2,
    schemaSql: nextSchema,
    operationSource: nextSource,
  });
  const change = await host.prepareMigration(owner, {
    workspaceId: "w",
    revision: next,
    schemaSql: nextSchema,
    operationSource: nextSource,
    expected: host.replicaCapture(owner, scope).head,
    migrationSql: "ALTER TABLE requests ADD COLUMN note TEXT;",
  });
  await host.approveMigration(owner, {
    ...scope,
    candidateId: change.candidateId,
    checkpointSha256: change.checkpointSha256,
  });
  await add(next, "four");
  const routes = createDatasetReplicaRoutes(host, f.storage, { nowMs: () => 10 });
  const through = host.replicaCapture(owner, scope).head;
  return { ...f, host, routes, ask: asker(routes), page: { through, after, limit: 32 } };
}

it("sends a page's changes beside its records only to a copy that asks in the header", async () => {
  const f = await realList();
  const page = f.host.replicaPage(owner, { ...scope, ...f.page });
  expect(page.records.map((record) => record.kind)).toEqual([
    "event",
    "event",
    "event",
    "checkpoint",
    "event",
  ]);

  // A desktop that doesn't know the header refuses any new field.
  const plain = await f.ask("page", f.page);
  expect(plain.status).toBe(200);
  expect(await plain.text()).toBe(JSON.stringify(page));

  const { changes, ...rest } = await (await f.ask("page", f.page, WITH_CHANGES)).json();
  expect(rest).toEqual(JSON.parse(JSON.stringify(page)));
  expect(changes).toHaveLength(5);
  for (const [index, record] of page.records.entries()) {
    // A starting version is a whole file, which the copy fetches on its own.
    if (record.kind === "checkpoint") {
      expect(changes[index]).toBeNull();
      continue;
    }
    const blob = await f.ask("blob", { record, offset: 0, length: record.byteLength });
    const bytes = Buffer.from(changes[index], "base64");
    expect(bytes).toEqual(Buffer.from(await blob.arrayBuffer()));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(record.changesetSha256);
  }
});

it("sends no page with changes to anyone but the owner, and none once the owner's access ends", async () => {
  const f = await realList();
  await expect(
    asker(f.routes, { ...owner, userId: "helper" })("page", f.page, WITH_CHANGES),
  ).rejects.toMatchObject({ code: "not_found" });
  expect((await f.ask("page", { ...f.page, limit: 1 }, WITH_CHANGES)).status).toBe(200);
  f.storage.tx(() =>
    f.storage.db
      .prepare("UPDATE sync_relay_workspaces SET owner_user_id='other' WHERE workspace_id='w'")
      .run(),
  );
  await expect(f.ask("page", f.page, WITH_CHANGES)).rejects.toMatchObject({ code: "not_found" });
});

it("answers overlapping pages with changes, though one export runs at a time", async () => {
  const f = await realList();
  const answers = await Promise.all(
    Array.from({ length: 4 }, () => f.ask("page", f.page, WITH_CHANGES)),
  );
  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
});

it("keeps the whole answer within what a desktop reads, whatever the edits hold", async () => {
  const f = fixture();
  const cursor = (revision: number): DatasetCursor => ({
    ...scope,
    hostEpoch: "epoch",
    approvedRevisionHash: "a".repeat(64),
    revision,
    digest: "b".repeat(64),
  });
  const answer = async (edits: Array<{ change: number; result: number }>) => {
    const records = edits.map(
      ({ change, result }, index) =>
        ({
          kind: "event",
          cursor: cursor(index + 1),
          resultJson: JSON.stringify("x".repeat(result)),
          byteLength: change,
        }) as JournalExportRecord,
    );
    const host = {
      replicaPage: () => ({ through: cursor(edits.length), after: cursor(0), records }),
      replicaBlob: (_auth: unknown, { record }: { record: JournalExportRecord }) =>
        new Uint8Array(record.byteLength),
    } as unknown as RelayDatasetHost;
    const ask = asker(createDatasetReplicaRoutes(host, f.storage, { nowMs: () => 10 }));
    const body = { through: cursor(edits.length), after: cursor(0), limit: 32 };
    const text = await (await ask("page", body, WITH_CHANGES)).text();
    return {
      bytes: Buffer.byteLength(text),
      plainBytes: Buffer.byteLength(await (await ask("page", body)).text()),
      sent: (JSON.parse(text).changes as Array<string | null> | undefined)?.map(
        (change) => change !== null,
      ),
    };
  };
  const MiB = 1024 * 1024;

  // Large changes: as many as fit in 1 MiB, and later ones that still fit.
  const large = await answer([
    ...Array.from({ length: 31 }, () => ({ change: 100_000, result: 0 })),
    { change: 10, result: 0 },
  ]);
  expect(large.bytes).toBeLessThanOrEqual(MiB);
  expect(large.sent).toEqual(Array.from({ length: 32 }, (_, index) => index < 7 || index === 31));

  // One change too large for any page.
  expect((await answer([{ change: 3 * MiB, result: 0 }])).sent).toBeUndefined();

  // Records that nearly fill the page leave little room for changes.
  const full = await answer(Array.from({ length: 32 }, () => ({ change: 6_000, result: 31_800 })));
  expect(full.bytes).toBeLessThanOrEqual(MiB);
  expect(full.sent).toContain(true);
  expect(full.sent).toContain(false);

  // The largest record a page carries: the answer is what it was without the header.
  const largest = await answer([{ change: 10, result: JOURNAL_RECORD_BYTES - 500 }]);
  expect(largest.sent).toBeUndefined();
  expect(largest.bytes).toBe(largest.plainBytes);
  expect(largest.bytes).toBeLessThanOrEqual(JOURNAL_RECORD_BYTES + 4096);
});
