import { createHash } from "node:crypto";
import { privateFolder } from "./private-folder.test-helper";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { AppBackendLimitError } from "@dohc/security-contract/app-backend";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { createDatasetJournal } from "./journal.js";
import { createDatasetReplicaHost } from "./replica-host.js";
import { createDatasetReplica, type DatasetReplica, type DatasetReplicaSource } from "./replica.js";
import { createReplayBatch, REPLAY_BATCH_BYTES } from "./persistent-protocol.js";
import type { PersistentRuntimeOptions } from "./persistent.js";

// Makes a folder's flush fail, as a network share or another filesystem might.
const folderSync = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args),
        code = folderSync.code;
      if (code && (await handle.stat()).isDirectory())
        handle.sync = () => Promise.reject(Object.assign(new Error(code), { code }));
      return handle;
    },
  };
});

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = { workspaceId: "workspace", datasetId: id(1) };
const schemaSql =
  "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT NOT NULL,secret TEXT NOT NULL);";
const source =
  "globalThis.operations={read(ctx){globalThis.readCount=(globalThis.readCount||0)+1;if(globalThis.readCount!==1)throw Error('read state leaked');return ctx.db.query('SELECT id,value FROM items ORDER BY id')},add(ctx){ctx.db.execute(\"INSERT INTO items VALUES(99,'bad','private')\");}};";
const definition: DatasetDefinition = {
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
        {
          fieldId: id(7),
          name: "Secret",
          sqlColumn: "secret",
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
    {
      operationId: id(6),
      name: "add",
      label: "Add",
      tableId: id(2),
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(schema = schemaSql) {
  const directory = await mkdtemp(join(tmpdir(), "dohc-replica-test-")),
    db = new DatabaseSync(join(directory, "host.sqlite")),
    seedPath = join(directory, "seed.sqlite"),
    seed = new DatabaseSync(seedPath);
  seed.exec(schema);
  const tx = <T>(run: () => T) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = run();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const journal = createDatasetJournal({ db, transaction: tx }),
    approved = describeDatasetRevision({
      definition,
      revision: 1,
      schemaSql: schema,
      operationSource: source,
    });
  let head = journal.initialize({
    scope,
    hostEpoch: "host",
    approvedRevisionHash: approved.revisionSha256,
    source,
    schemaSql: schema,
    definitionJson: JSON.stringify(approved),
    checkpoint: await readFile(seedPath),
    authorize() {},
  });
  let allowed = true,
    owner = true;
  const host = createDatasetReplicaHost({
    journal,
    owner(context: string) {
      if (!allowed || context !== "owner") throw Error("revoked");
      return { principal: "owner" };
    },
  });
  const remote: DatasetReplicaSource = {
    async capture() {
      return host.replicaCapture("owner", scope);
    },
    async page(input) {
      return host.replicaPage("owner", { ...scope, ...input });
    },
    async blob(input) {
      return host.replicaBlob("owner", { ...scope, ...input });
    },
  };
  const copies: DatasetReplica[] = [];
  async function open(runtime?: PersistentRuntimeOptions, maxCheckpointBytes?: number) {
    const replica = await createDatasetReplica({
      directory: await privateFolder(join(directory, "copy"))(),
      scope,
      ownerKey: "owner",
      origin: "https://relay",
      runtime,
      maxCheckpointBytes,
      assertOwner() {
        if (!owner) throw Error("owner changed");
      },
    });
    copies.push(replica);
    return replica;
  }
  cleanups.push(async () => {
    for (const copy of copies) await copy.close();
    seed.close();
    db.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  });
  function add(value: string, resultJson = "null") {
    const session = seed.createSession({ table: "items" });
    seed.prepare("INSERT INTO items(value,secret) VALUES(?,'private')").run(value);
    const changeset = session.changeset();
    session.close();
    const result = journal.commitOperation({
      expected: head,
      proposalId: value,
      operation: "add",
      callerKey: "owner",
      idempotencyKey: value,
      payloadSha256: hash(value),
      resultJson,
      ...(resultJson !== "null" ? { profile: "bulk" } : {}),
      changeset,
      changesetSha256: hash(changeset),
      attachedFileIds: [],
      authorize() {},
      accountAndAttach() {},
    });
    if (result.kind !== "committed") throw Error("replay");
    head = result.event.cursor;
  }
  const read = {
    operationId: id(5),
    revision: 1,
    revisionSha256: approved.revisionSha256,
    input: {},
  };
  async function transition() {
    head = journal.transitionCheckpoint({
      expected: head,
      hostEpoch: "new-host",
      approvedRevisionHash: approved.revisionSha256,
      source,
      schemaSql: schema,
      definitionJson: JSON.stringify(approved),
      checkpoint: await readFile(seedPath),
      authorize() {},
    });
  }
  return {
    directory,
    seed,
    remote,
    host,
    open,
    add,
    read,
    transition,
    head: () => head,
    revoke: () => {
      allowed = false;
    },
    changeOwner: () => {
      owner = false;
    },
  };
}
it("keeps a copy current across a committed bulk receipt larger than 1 MiB", async () => {
  const f = await fixture();
  f.add("bulk", JSON.stringify("x".repeat(2 * 1024 * 1024)));
  const replica = await f.open();
  await replica.catchUp(f.remote);
  expect(replica.state()?.cursor).toEqual(f.head());
  expect((await replica.read(f.read)).result).toEqual([{ id: 1, value: "bulk" }]);
});
it("inspects approved fields offline after restart, catches up across a writer checkpoint, and refuses writes", async () => {
  const f = await fixture();
  f.add("first");
  const replica = await f.open();
  await replica.catchUp(f.remote);
  expect(await replica.read(f.read)).toMatchObject({
    result: [{ id: 1, value: "first" }],
    offline: true,
    revision: 1,
  });
  await expect(replica.read({ ...f.read, operationId: id(6) })).rejects.toThrow("read-only");
  await replica.close();
  const resumed = await f.open();
  f.revoke();
  expect((await resumed.read(f.read)).result).toEqual([{ id: 1, value: "first" }]);
  await expect(resumed.catchUp(f.remote)).rejects.toThrow("revoked");
  await resumed.revoke();
  await expect(resumed.read(f.read)).rejects.toThrow("unavailable");
});
it("continues through an explicit writer transition without running source actions", async () => {
  const f = await fixture();
  f.add("first");
  const replica = await f.open();
  await replica.catchUp(f.remote);
  f.add("before transition");
  await f.transition();
  f.add("second");
  await replica.catchUp(f.remote);
  expect(replica.state()?.cursor).toEqual(f.head());
  expect((await replica.read(f.read)).result).toEqual([
    { id: 1, value: "first" },
    { id: 2, value: "before transition" },
    { id: 3, value: "second" },
  ]);
});
it("retains the prior committed page across interruption and retries after restart", async () => {
  const f = await fixture();
  f.add("first");
  const replica = await f.open();
  await replica.catchUp(f.remote);
  f.add("second");
  await expect(
    replica.catchUp({
      ...f.remote,
      async blob() {
        throw Error("disconnected");
      },
    }),
  ).rejects.toThrow("disconnected");
  expect(replica.state()?.cursor.revision).toBe(1);
  await replica.close();
  const resumed = await f.open();
  await resumed.catchUp(f.remote);
  expect((await resumed.read(f.read)).result).toHaveLength(2);
});
it("drains checked prefixes before reading a change that would exceed the batch limit", async () => {
  const f = await fixture();
  const after = f.head();
  for (const name of ["one", "two", "three", "four"]) f.add(name);
  const page = await f.remote.page({ through: f.head(), after, limit: 4 });
  const steps: string[] = [];
  const batch = createReplayBatch(
    {
      async applyBatch(events) {
        steps.push(`batch ${events.map((event) => event.revision).join(",")}`);
        return events[0]!;
      },
      async apply(event) {
        steps.push(`single ${event.revision}`);
        return event;
      },
    },
    () => {},
    async (record) => {
      steps.push(`read ${record.cursor.revision}`);
      return new Uint8Array();
    },
  );
  for (const record of page.records) {
    if (record.kind !== "event") throw Error("unexpected checkpoint");
    const byteLength =
      record.cursor.revision === 4 ? REPLAY_BATCH_BYTES + 1 : REPLAY_BATCH_BYTES / 2;
    await batch.add({ ...record, byteLength });
  }
  await batch.flush();
  expect(steps).toEqual([
    "read 1",
    "read 2",
    "batch 1,2",
    "batch 2",
    "read 3",
    "batch 3",
    "read 4",
    "single 4",
  ]);
});
it("discards an entire page with a broken foreign key even before a replacement checkpoint", async () => {
  const f = await fixture(
    "CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT NOT NULL UNIQUE,secret TEXT NOT NULL REFERENCES items(value));",
  );
  const replica = await f.open();
  await replica.catchUp(f.remote);
  // A damaged host recorded changes referring to a missing row.
  f.seed.exec("PRAGMA foreign_keys=OFF");
  f.add("one");
  f.add("two");
  await expect(replica.catchUp(f.remote)).rejects.toMatchObject({ code: "invalid_changeset" });
  expect(replica.state()?.cursor.revision).toBe(0);
  await replica.close();
  // Even a valid replacement snapshot must not hide the invalid run before it.
  f.seed.exec("INSERT INTO items(value,secret) VALUES('private','private')");
  await f.transition();
  const resumed = await f.open();
  await expect(resumed.catchUp(f.remote)).rejects.toMatchObject({ code: "invalid_changeset" });
  expect(resumed.state()?.cursor.revision).toBe(0);
  expect((await resumed.read(f.read)).result).toEqual([]);
});
it("resumes an interrupted multi-page catch-up from the last saved page", async () => {
  const f = await fixture();
  for (let n = 1; n <= 40; n++) f.add(`item-${n}`);
  const replica = await f.open();
  await expect(
    replica.catchUp({
      ...f.remote,
      async page(input) {
        if (input.after.revision > 0) throw Error("disconnected");
        return f.remote.page(input);
      },
    }),
  ).rejects.toThrow("disconnected");
  expect(replica.state()?.cursor.revision).toBe(32);
  await replica.close();
  const resumed = await f.open(),
    requested: number[] = [];
  await resumed.catchUp({
    ...f.remote,
    async page(input) {
      requested.push(input.after.revision);
      return f.remote.page(input);
    },
  });
  expect(requested).toEqual([32]);
  expect((await resumed.read(f.read)).result).toHaveLength(40);
});
it("catches up where a folder can't be flushed, and keeps the previous copy when the flush fails otherwise", async () => {
  const f = await fixture();
  f.add("first");
  const replica = await f.open();
  try {
    folderSync.code = "EISDIR";
    await replica.catchUp(f.remote);
    expect(replica.state()?.cursor.revision).toBe(1);
    f.add("second");
    await f.transition();
    folderSync.code = "EIO";
    await expect(replica.catchUp(f.remote)).rejects.toThrow("EIO");
  } finally {
    folderSync.code = undefined;
    await replica.close();
  }
  const reopened = await f.open();
  expect(reopened.state()?.cursor.revision).toBe(1);
  expect((await reopened.read(f.read)).result).toEqual([{ id: 1, value: "first" }]);
});
it("keeps the previous copy when a new snapshot fails before it becomes current", async () => {
  const f = await fixture();
  f.add("first");
  const copy = join(f.directory, "copy"),
    snapshots = async () =>
      (await readdir(copy)).filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name));
  const first = await f.open();
  await first.catchUp(f.remote);
  await first.close();
  const [previous] = await snapshots(),
    limit = (await stat(join(copy, previous!))).size;
  const replica = await f.open(undefined, limit);
  // The next snapshot is written in full but is larger than this copy accepts, so it is never recorded.
  for (let n = 1; n <= 40; n++) f.add(`${n}-${"x".repeat(120)}`);
  await expect(replica.catchUp(f.remote)).rejects.toThrow("Invalid Collection copy file");
  await replica.close();
  const reopened = await f.open(undefined, limit);
  expect(await snapshots()).toEqual([previous]);
  expect(reopened.state()?.cursor.revision).toBe(1);
  expect((await reopened.read(f.read)).result).toEqual([{ id: 1, value: "first" }]);
});
it("rejects duplicate pages, changed bytes, and another local owner without advancing", async () => {
  const f = await fixture();
  f.add("first");
  const replica = await f.open();
  await replica.catchUp(f.remote);
  f.add("second");
  await expect(
    replica.catchUp({
      ...f.remote,
      async page(input) {
        const page = await f.remote.page(input);
        return { ...page, records: [page.records[0]!, page.records[0]!] };
      },
    }),
  ).rejects.toThrow("out of order");
  expect(replica.state()?.cursor.revision).toBe(1);
  await expect(
    replica.catchUp({
      ...f.remote,
      async blob(input) {
        const bytes = await f.remote.blob(input);
        bytes[0] ^= 1;
        return bytes;
      },
    }),
  ).rejects.toThrow("history changed");
  expect(replica.state()?.cursor.revision).toBe(1);
  f.changeOwner();
  await expect(replica.read(f.read)).rejects.toThrow("owner changed");
});
it("never gives a participant the raw replica stream", async () => {
  const f = await fixture();
  expect(() => f.host.replicaCapture("participant", scope)).toThrow("revoked");
});
it("passes ownerUserId into ctx.caller and enforces standard input byte limits on replica reads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-replica-caller-"));
  const db = new DatabaseSync(join(directory, "host.sqlite"));
  const seedPath = join(directory, "seed.sqlite");
  const seed = new DatabaseSync(seedPath);
  seed.exec(schemaSql);
  seed.close();
  const tx = <T>(run: () => T) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = run();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const callerSource = "globalThis.operations={read(ctx){return {caller:ctx.caller};},add(){}};";
  const journal = createDatasetJournal({ db, transaction: tx });
  const approved = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql,
    operationSource: callerSource,
  });
  journal.initialize({
    scope,
    hostEpoch: "host",
    approvedRevisionHash: approved.revisionSha256,
    source: callerSource,
    schemaSql,
    definitionJson: JSON.stringify(approved),
    checkpoint: await readFile(seedPath),
    authorize() {},
  });
  const host = createDatasetReplicaHost({
    journal,
    owner: () => ({ principal: "owner" }),
  });
  const replicaDir = await privateFolder(join(directory, "replica"))();
  const replica = await createDatasetReplica({
    directory: replicaDir,
    scope,
    ownerKey: "owner",
    origin: "https://relay.example",
    assertOwner: () => {},
  });
  cleanups.push(async () => {
    await replica.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await replica.catchUp({
    capture: async () => host.replicaCapture("owner", scope),
    page: async (input) => host.replicaPage("owner", { ...scope, ...input }),
    blob: async (input) => host.replicaBlob("owner", { ...scope, ...input }),
  });
  expect(
    (
      await replica.read({
        operationId: id(5),
        revision: 1,
        revisionSha256: approved.revisionSha256,
        input: {},
        ownerUserId: "user-42",
      })
    ).result,
  ).toEqual({ caller: { kind: "owner", userId: "user-42" } });
  expect(
    (
      await replica.read({
        operationId: id(5),
        revision: 1,
        revisionSha256: approved.revisionSha256,
        input: {},
      })
    ).result,
  ).toEqual({ caller: { kind: "owner" } });
  await expect(
    replica.read({
      operationId: id(5),
      revision: 1,
      revisionSha256: approved.revisionSha256,
      input: { pad: "x".repeat(80_000) },
      ownerUserId: "user-42",
    }),
  ).rejects.toBeInstanceOf(AppBackendLimitError);
});

it("returns verified snapshot bytes for preview seeding and fails closed if tampered", async () => {
  const f = await fixture();
  f.add("seeded");
  const replica = await f.open();
  expect(await replica.snapshot()).toBeNull();
  await replica.catchUp(f.remote);
  const snap = await replica.snapshot();
  expect(snap).not.toBeNull();
  expect(snap!.cursor).toEqual(f.head());
  expect(snap!.checkpoint.source).toBeTruthy();
  const preview = join(f.directory, "preview.sqlite");
  await writeFile(preview, snap!.bytes);
  const db = new DatabaseSync(preview, { readOnly: true });
  try {
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([
      { name: "items" },
    ]);
    expect(db.prepare("SELECT value FROM items").all()).toEqual([{ value: "seeded" }]);
  } finally {
    db.close();
  }

  // Tampering the on-disk snapshot invalidates the hash check and rejects.
  const replicaDir = join(f.directory, "copy");
  const snapshotName = (await readdir(replicaDir)).find((name) => name.endsWith(".sqlite"))!;
  await writeFile(join(replicaDir, snapshotName), Buffer.from("corrupted"));
  await expect(replica.snapshot()).rejects.toThrow("Collection copy changed");
});

it("persists incremental edits in the WAL tail, reopens cold, compacts at threshold, and scrubs revoked bytes", async () => {
  const f = await fixture();
  const copyDir = join(f.directory, "copy");
  const listSnapshots = async () =>
    (await readdir(copyDir)).filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name));

  const replica = await f.open();
  await replica.catchUp(f.remote);
  const [baseSnapshot] = await listSnapshots();
  expect(baseSnapshot).toBeTruthy();

  // Apply 3 small edits: base snapshot stays unchanged and edits persist in `tail`.
  const marker = "SUPER_SECRET_TAIL_MARKER_987654321";
  f.add("one");
  await replica.catchUp(f.remote);
  f.add(marker);
  await replica.catchUp(f.remote);
  f.add("three");
  await replica.catchUp(f.remote);
  expect(await listSnapshots()).toEqual([baseSnapshot]);

  // Warm read & warm snapshot match head.
  expect((await replica.read(f.read)).result).toEqual([
    { id: 1, value: "one" },
    { id: 2, value: marker },
    { id: 3, value: "three" },
  ]);
  const warmSnap = await replica.snapshot();
  expect(warmSnap?.cursor).toEqual(f.head());

  // Close & reopen cold: cold read and cold snapshot replay the tail identically.
  await replica.close();
  const reopened = await f.open();
  expect(reopened.state()?.cursor).toEqual(f.head());
  expect((await reopened.read(f.read)).result).toEqual([
    { id: 1, value: "one" },
    { id: 2, value: marker },
    { id: 3, value: "three" },
  ]);
  const coldSnap = await reopened.snapshot();
  expect(coldSnap?.cursor).toEqual(f.head());

  // EIO during threshold compaction (>64 events) preserves prior base + tail and leaves no orphan snapshot.
  for (let n = 4; n <= 65; n++) f.add(`item-${n}`);
  try {
    folderSync.code = "EIO";
    await expect(reopened.catchUp(f.remote)).rejects.toThrow("EIO");
  } finally {
    folderSync.code = undefined;
  }
  expect(await listSnapshots()).toEqual([baseSnapshot]);

  // Compaction succeeds once folder sync is healthy, replacing base snapshot and emptying tail.
  await reopened.catchUp(f.remote);
  const afterCompact = await listSnapshots();
  expect(afterCompact).toHaveLength(1);
  expect(afterCompact[0]).not.toBe(baseSnapshot);
  expect((await reopened.read(f.read)).result).toHaveLength(65);

  // Add one more tail event containing a unique marker, then revoke and verify physical scrubbing.
  const revokeMarker = "REVOKED_TAIL_BYTES_MARKER_123456789";
  f.add(revokeMarker);
  await reopened.catchUp(f.remote);
  await reopened.revoke();
  await reopened.close();
  expect(await listSnapshots()).toEqual([]);
  const metaBytes = await readFile(join(copyDir, "replica.sqlite"));
  expect(metaBytes.includes(Buffer.from(revokeMarker))).toBe(false);
  expect(metaBytes.includes(Buffer.from(marker))).toBe(false);
  const walExists = await stat(join(copyDir, "replica.sqlite-wal")).catch(() => null);
  if (walExists && walExists.size > 0) {
    const walBytes = await readFile(join(copyDir, "replica.sqlite-wal"));
    expect(walBytes.includes(Buffer.from(revokeMarker))).toBe(false);
  }
});

it("fails closed when the base snapshot or tail is tampered while warm or cold, and purges stale tail on legacy rows", async () => {
  const f = await fixture();
  const copyDir = join(f.directory, "copy");
  const listSnapshots = async () =>
    (await readdir(copyDir)).filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name));

  const replica = await f.open();
  await replica.catchUp(f.remote);
  f.add("one");
  await replica.catchUp(f.remote);
  expect((await replica.read(f.read)).result).toEqual([{ id: 1, value: "one" }]);
  const [base] = await listSnapshots();

  // Deleting the base snapshot while the worker is warm fails closed on warm read and warm catch-up.
  const savedBaseBytes = await readFile(join(copyDir, base!));
  await rm(join(copyDir, base!));
  await expect(replica.read(f.read)).rejects.toThrow("Collection copy changed");
  f.add("two");
  await expect(replica.catchUp(f.remote)).rejects.toThrow("Collection copy changed");

  // Restore base snapshot, catch up, then close and tamper with tail bytes on disk.
  await writeFile(join(copyDir, base!), savedBaseBytes);
  await replica.catchUp(f.remote);
  await replica.close();

  const meta = new DatabaseSync(join(copyDir, "replica.sqlite"));
  try {
    const row = meta.prepare("SELECT changeset FROM tail WHERE revision=1").get() as {
      changeset: Uint8Array;
    };
    const corrupted = Uint8Array.from(row.changeset);
    corrupted[0] ^= 0xff;
    meta.prepare("UPDATE tail SET changeset=? WHERE revision=1").run(corrupted);
  } finally {
    meta.close();
  }
  const tampered = await f.open();
  await expect(tampered.read(f.read)).rejects.toThrow("damaged");
  await expect(tampered.snapshot()).rejects.toThrow("damaged");
  await tampered.close();

  // Removing `head` (simulating a legacy v1 row written by an older build) purges stale tail on open.
  const legacyDb = new DatabaseSync(join(copyDir, "replica.sqlite"));
  try {
    const row = legacyDb.prepare("SELECT state FROM copy WHERE id=1").get() as { state: string };
    const parsed = JSON.parse(row.state);
    delete parsed.head;
    legacyDb.prepare("UPDATE copy SET state=? WHERE id=1").run(JSON.stringify(parsed));
  } finally {
    legacyDb.close();
  }
  const legacyOpen = await f.open();
  expect(legacyOpen.state()?.cursor.revision).toBe(0);
  expect((await legacyOpen.read(f.read)).result).toEqual([]);
  await legacyOpen.close();
});

it("rejects a final page whose cursor digest disagrees with the captured head before publishing", async () => {
  const f = await fixture();
  const replica = await f.open();
  await replica.catchUp(f.remote);
  f.add("one");
  const realHead = f.head();
  const wrongHead = { ...realHead, digest: "f".repeat(64) };
  await expect(
    replica.catchUp({
      ...f.remote,
      async capture() {
        const cap = await f.remote.capture();
        return { ...cap, head: wrongHead };
      },
      async page(input) {
        const page = await f.remote.page({ ...input, through: realHead });
        return { ...page, through: wrongHead };
      },
    }),
  ).rejects.toThrow("gap");
  expect(replica.state()?.cursor.revision).toBe(0);
});

it("enforces maxCheckpointBytes when a small indexed changeset grows the database past the limit", async () => {
  const indexedSchema =
    "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL, secret TEXT NOT NULL); CREATE INDEX items_value ON items(value); CREATE INDEX items_secret ON items(secret); CREATE INDEX items_both ON items(value, secret); CREATE INDEX items_rev ON items(secret, value);";
  const f = await fixture(indexedSchema);
  const copyDir = join(f.directory, "copy");
  const listSnapshots = async () =>
    (await readdir(copyDir)).filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name));

  const first = await f.open();
  await first.catchUp(f.remote);
  await first.close();
  const [base] = await listSnapshots();
  const baseSize = (await stat(join(copyDir, base!))).size;
  // Allow positive headroom (+4 KiB) above base, then add 32 indexed rows in one page to split B-tree pages past base + 4 KiB.
  const tightLimit = baseSize + 4096;
  const replica = await f.open(undefined, tightLimit);
  for (let i = 0; i < 32; i++) f.add(`idx-${String(i).padStart(2, "0")}-${"y".repeat(115)}`);
  await expect(replica.catchUp(f.remote)).rejects.toThrow("Invalid Collection copy file");
  expect(replica.state()?.cursor.revision).toBe(0);
  expect(await listSnapshots()).toEqual([base]);
});

it("recovers cleanly by retrying cold when a warm worker exits before catchUp", async () => {
  const f = await fixture();
  const children: Array<{ kill(): void; exited: Promise<void> }> = [];
  const { spawn } = await import("node:child_process");
  const runtime: PersistentRuntimeOptions = {
    launch(options) {
      const child = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", options.entryPath],
        {
          cwd: options.cwd,
          env: options.env,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          serialization: "advanced",
        },
      );
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.on("message", options.onMessage);
      child.on("error", options.onError);
      child.on("close", options.onExit);
      const handle = {
        postMessage(message: unknown) {
          child.send(message as object, (error) => {
            if (error) options.onError(error);
          });
        },
        kill() {
          child.kill("SIGKILL");
        },
        exited,
      };
      children.push(handle);
      return handle;
    },
  };
  const replica = await f.open(runtime);
  await replica.catchUp(f.remote);
  f.add("one");
  await replica.catchUp(f.remote);
  expect((await replica.read(f.read)).result).toEqual([{ id: 1, value: "one" }]);

  // Kill the warm worker while idle and wait for its close event, then catch up: must retry cold and succeed.
  const latest = children.at(-1)!;
  latest.kill();
  await latest.exited;
  f.add("two");
  await replica.catchUp(f.remote);
  expect((await replica.read(f.read)).result).toEqual([
    { id: 1, value: "one" },
    { id: 2, value: "two" },
  ]);
});

it("clears tail on legacy DELETE FROM copy, enforces reduced maxCheckpointBytes on cold replay, and rejects mismatched initial checkpoint digest", async () => {
  const f = await fixture();
  const copyDir = join(f.directory, "copy");

  // 1. Initial checkpoint at head revision with mismatched digest rejects before publishing anything.
  const fresh = await f.open();
  const cap = await f.remote.capture();
  await expect(
    fresh.catchUp({
      ...f.remote,
      async capture() {
        return { ...cap, head: { ...cap.head, digest: "e".repeat(64) } };
      },
    }),
  ).rejects.toThrow("another Collection copy");
  expect(fresh.state()).toBeNull();

  // 2. Populate base + tail, then reopen with a reduced maxCheckpointBytes that base satisfies but base+tail exceeds.
  await fresh.catchUp(f.remote);
  const marker = "DOWNGRADE_REVOKE_MARKER_555666";
  for (let i = 0; i < 40; i++) f.add(`${marker}-${i}-${"z".repeat(80)}`);
  await fresh.catchUp(f.remote);
  await fresh.close();
  const [base] = (await readdir(copyDir)).filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name));
  const baseSize = (await stat(join(copyDir, base!))).size;

  const tightened = await f.open(undefined, baseSize);
  await expect(tightened.read(f.read)).rejects.toThrow("Invalid Collection copy file");
  await tightened.close();

  // 3. Simulate a downgraded build revoking via `DELETE FROM copy` only (without secure_delete),
  // including a single-event tail where deleted bytes remain on an allocated B-tree page (freelist_count=0).
  const singleFixture = await fixture();
  const singleDir = join(singleFixture.directory, "copy");
  const singleReplica = await singleFixture.open();
  await singleReplica.catchUp(singleFixture.remote);
  const singleMarker = "SINGLE_TAIL_DOWNGRADE_MARKER_777888";
  singleFixture.add(singleMarker);
  await singleReplica.catchUp(singleFixture.remote);
  await singleReplica.close();
  const singleMeta = new DatabaseSync(join(singleDir, "replica.sqlite"));
  try {
    singleMeta.exec("DELETE FROM copy");
    expect(singleMeta.prepare("SELECT count(*) AS n FROM tail").get()).toEqual({ n: 0 });
    expect(singleMeta.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
  } finally {
    singleMeta.close();
  }
  const singleReopened = await singleFixture.open();
  expect(singleReopened.state()).toBeNull();
  await singleReopened.close();
  expect(
    (await readFile(join(singleDir, "replica.sqlite"))).includes(Buffer.from(singleMarker)),
  ).toBe(false);
  const singleWal = await readFile(join(singleDir, "replica.sqlite-wal")).catch(() =>
    Buffer.alloc(0),
  );
  expect(singleWal.includes(Buffer.from(singleMarker))).toBe(false);

  const meta = new DatabaseSync(join(copyDir, "replica.sqlite"));
  try {
    meta.exec("DELETE FROM copy");
    expect(meta.prepare("SELECT count(*) AS n FROM tail").get()).toEqual({ n: 0 });
  } finally {
    meta.close();
  }
  const reopened = await f.open();
  expect(reopened.state()).toBeNull();
  await reopened.close();
  const scrubbed = await readFile(join(copyDir, "replica.sqlite"));
  expect(scrubbed.includes(Buffer.from(marker))).toBe(false);

  // 4. Ownership failure right before or after warm worker handoff must reject catchUp rather than returning result.
  const ownerFixture = await fixture();
  const ownerCopyDir = await privateFolder(join(ownerFixture.directory, "copy"))();
  let ownerCalls = 0;
  let failOnCall = Number.POSITIVE_INFINITY;
  const ownedReplica = await createDatasetReplica({
    directory: ownerCopyDir,
    scope,
    ownerKey: "owner-1",
    origin: "https://relay.example.test",
    assertOwner() {
      ownerCalls += 1;
      if (ownerCalls >= failOnCall) throw Error("Owner access changed.");
    },
  });
  await ownedReplica.catchUp(ownerFixture.remote);
  ownerFixture.add("warm-measure");
  ownerCalls = 0;
  await ownedReplica.catchUp(ownerFixture.remote);
  const callsPerWarmCatchUp = ownerCalls;
  expect(callsPerWarmCatchUp).toBeGreaterThan(2);

  // Throw on the exact pre-handoff authorize(signal) call (second-to-last) and post-handoff call (last).
  for (const offset of [1, 0]) {
    await ownedReplica.read(ownerFixture.read);
    ownerFixture.add(`owner-loss-${offset}`);
    ownerCalls = 0;
    failOnCall = callsPerWarmCatchUp - offset;
    await expect(ownedReplica.catchUp(ownerFixture.remote)).rejects.toThrow(
      "Owner access changed.",
    );
    failOnCall = Number.POSITIVE_INFINITY;
  }
  await ownedReplica.close();
});
