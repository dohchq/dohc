import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash, initial, scope, event } from "./persistent.test-helper";
import { describe, expect, it } from "vitest";
import { openPersistentAppBackend } from "./persistent.ts";
import { updateOnlyProposal, validProposalId } from "./persistent-protocol.ts";
import type {
  PersistentAppBackend,
  PersistentOpenInput,
  PersistentPrepareInput,
} from "./persistent.ts";

const schemaSql = "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL);";
const source = `globalThis.operations={run(ctx,input){
  if(input.refuse) ctx.refuse('full','No spaces remain.');
  if(input.id) ctx.db.execute('INSERT INTO items VALUES(?,?)',[input.id,input.value]);
  return ctx.db.query('SELECT * FROM items ORDER BY id');
}}`;
function operation(
  expected = initial,
  input: PersistentPrepareInput["input"] = {},
): PersistentPrepareInput {
  return {
    source,
    operation: "run",
    input,
    caller: { kind: "owner" },
    nowMs: 1000,
    requestId: "request",
    expected,
  };
}
async function fixture(
  run: (context: {
    root: string;
    open: (input?: Partial<PersistentOpenInput>) => Promise<PersistentAppBackend>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dohc-persistent-test-"));
  const workers: PersistentAppBackend[] = [];
  let sequence = 0;
  try {
    await run({
      root,
      async open(input = {}) {
        const directory = join(root, String(++sequence));
        await mkdir(directory);
        const worker = await openPersistentAppBackend({
          directory,
          schemaSql,
          tables: ["items"],
          scope,
          cursor: initial,
          ...input,
        });
        workers.push(worker);
        return worker;
      },
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
}

describe("persistent dataset worker", () => {
  it("witnesses only updates that preserve record identity throughout the operation", async () => {
    const legacy = crypto.randomUUID();
    expect(validProposalId(legacy)).toBe(true);
    expect(updateOnlyProposal(legacy)).toBe(false);
    for (const invalid of [
      `u2:${legacy}`,
      `u1:u1:${legacy}`,
      `u1:${legacy}x`,
      "u1:00000000-0000-0000-0000-000000000000",
      "u1:" + "-".repeat(36),
    ]) {
      expect(validProposalId(invalid)).toBe(false);
      expect(updateOnlyProposal(invalid)).toBe(false);
    }
    await fixture(async ({ open }) => {
      const worker = await open({
        schemaSql: `CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT UNIQUE, note TEXT, swap INTEGER);
          INSERT INTO items VALUES(1,'a','one',0),(2,'b','two',0);
          CREATE TRIGGER swap_item AFTER UPDATE OF swap ON items BEGIN
            DELETE FROM items WHERE id=1;
            INSERT INTO items VALUES(1,'a','one',0);
          END;`,
      });
      const witnessed = async (...statements: string[]) => {
        const prepared = await worker.prepare({
          ...operation(),
          source: `globalThis.operations={run(ctx){
            for (const sql of ${JSON.stringify(statements)}) ctx.db.execute(sql,[]);
            return true;
          }}`,
        });
        await worker.discard(prepared.proposalId);
        expect(prepared.changeset.byteLength).toBeGreaterThan(0);
        return updateOnlyProposal(prepared.proposalId);
      };
      const update = "UPDATE items SET note='other' WHERE id=2";
      for (const key of ["id", "rowid", "_rowid_", "oid"]) {
        expect(
          await witnessed(
            `UPDATE items SET ${key}=3 WHERE id=1`,
            `UPDATE items SET ${key}=1 WHERE id=3`,
            update,
          ),
        ).toBe(false);
      }
      expect(await witnessed("UPDATE items SET swap=1 WHERE id=2", update)).toBe(false);
      expect(await witnessed("UPDATE OR REPLACE items SET value='b' WHERE id=1")).toBe(false);
      // A potentially replacing update is opaque even if this time there was no conflict.
      expect(await witnessed("UPDATE OR REPLACE items SET value='c' WHERE id=1")).toBe(false);
      expect(await witnessed(update)).toBe(true);
    });
  });

  it("distinguishes an ordinary edit from changes to a referenced key", async () => {
    await fixture(async ({ open }) => {
      const worker = await open({
        schemaSql: `CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT,
          parent INTEGER REFERENCES items(id) ON UPDATE CASCADE);
          INSERT INTO items VALUES(1,'one',NULL),(2,'two',1);`,
      });
      const witnessed = async (assignment: string) => {
        const prepared = await worker.prepare({
          ...operation(),
          source: `globalThis.operations={run(ctx){
            ctx.db.execute("UPDATE items SET ${assignment} WHERE id=1");
            return true;
          }}`,
        });
        await worker.discard(prepared.proposalId);
        return updateOnlyProposal(prepared.proposalId);
      };
      expect(await witnessed("id=3")).toBe(false);
      expect(await witnessed("value='changed'")).toBe(true);
    });
  });

  it("commits only after host finalization and restores checkpoint scope/cursor", async () => {
    await fixture(async ({ root, open }) => {
      const worker = await open();
      const prepared = await worker.prepare(operation(initial, { id: 1, value: "saved" }));
      expect(prepared.result).toEqual([{ id: 1, value: "saved" }]);
      await expect(worker.prepare(operation())).rejects.toMatchObject({
        code: "pending_operation",
      });
      await expect(worker.snapshot(join(root, "pending.sqlite"))).rejects.toMatchObject({
        code: "pending_operation",
      });
      const committed = event(prepared);
      await expect(
        worker.finalize({ ...committed, previousDigest: hash("wrong") }),
      ).rejects.toMatchObject({ code: "stale_revision" });
      await expect(
        worker.finalize({ ...committed, changesetSha256: hash("wrong") }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      const cursor = await worker.finalize(committed);
      expect(cursor).toEqual({ revision: 1, digest: committed.digest });
      const checkpointPath = join(root, "checkpoint.sqlite");
      expect(await worker.snapshot(checkpointPath)).toEqual({ path: checkpointPath, cursor });
      await expect(worker.snapshot(checkpointPath)).rejects.toThrow();
      const restored = await open({ checkpointPath, cursor });
      expect((await restored.prepare({ ...operation(cursor), readOnly: true })).result).toEqual([
        { id: 1, value: "saved" },
      ]);
      await expect(
        open({ checkpointPath, cursor, scope: { ...scope, datasetId: "other" } }),
      ).rejects.toMatchObject({ code: "invalid_checkpoint" });
      await expect(
        open({ checkpointPath, cursor: { revision: 2, digest: cursor.digest } }),
      ).rejects.toMatchObject({ code: "invalid_checkpoint" });
    });
  });

  it("reads json_each and refuses SQL an operation can't use by name", async () => {
    await fixture(async ({ open }) => {
      const worker = await open();
      const run = (body: string) =>
        worker.prepare({
          ...operation(),
          readOnly: true,
          source: `globalThis.operations={run(ctx,input){${body}}}`,
        });
      expect(
        (await run("return ctx.db.query('SELECT value FROM json_each(?)', ['[1,2]'])")).result,
      ).toEqual([{ value: 1 }, { value: 2 }]);
      await expect(run("return ctx.db.query('SELECT * FROM dohc_applied')")).rejects.toMatchObject({
        name: "AppBackendRuntimeError",
        refusal: {
          code: "sql_not_allowed",
          message: "App operations can't run this kind of SQL statement.",
        },
      });
      await expect(run("return ctx.db.query('SELECT ?', [{}])")).rejects.toMatchObject({
        refusal: {
          code: "invalid_input",
          message: "SQL parameter 1 must be text, a finite number, or null.",
        },
      });
    });
  });

  it("kills a partially applied batch and recovers again from the authority checkpoint", async () => {
    await fixture(async ({ open }) => {
      const writer = await open(),
        recovered = await open();
      const first = event(await writer.prepare(operation(initial, { id: 1, value: "first" })));
      await writer.finalize(first);
      const second = event(
        await writer.prepare(operation(first, { id: 2, value: "second" })),
        first,
      );
      await writer.finalize(second);
      const conflict = {
        ...second,
        changeset: first.changeset,
        changesetSha256: first.changesetSha256,
      };
      await expect(recovered.applyBatch([first, conflict])).rejects.toMatchObject({
        code: "invalid_changeset",
      });
      await expect(recovered.prepare({ ...operation(second), readOnly: true })).rejects.toThrow();
      const reopened = await open();
      await reopened.applyBatch([first, second]);
      expect((await reopened.prepare({ ...operation(second), readOnly: true })).result).toEqual([
        { id: 1, value: "first" },
        { id: 2, value: "second" },
      ]);
    });
  });

  it("rejects internal-table changesets without partially applying admitted rows", async () => {
    await fixture(async ({ open }) => {
      const worker = await open();
      const untrusted = new DatabaseSync(":memory:");
      try {
        untrusted.exec(
          schemaSql +
            "CREATE TABLE dohc_applied(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL);",
        );
        const session = untrusted.createSession();
        try {
          untrusted.exec(
            "INSERT INTO items VALUES(1,'untrusted'); INSERT INTO dohc_applied VALUES(2,'wrong',9,'wrong')",
          );
          const changeset = session.changeset();
          await expect(
            worker.apply({
              revision: 1,
              previousDigest: initial.digest,
              digest: hash("bad"),
              changeset,
              changesetSha256: hash(changeset),
            }),
          ).rejects.toMatchObject({ code: "invalid_changeset" });
        } finally {
          session.close();
        }
      } finally {
        untrusted.close();
      }
      expect((await worker.prepare({ ...operation(), readOnly: true })).result).toEqual([]);
    });
  });

  it("preserves generated columns, bigint values and primary-key semantics during shadow replay", async () => {
    await fixture(async ({ open }) => {
      const keyA = "9223372036854775806",
        keyB = "9223372036854775807";
      const schemaSql = `CREATE TABLE items(id INTEGER PRIMARY KEY, generated TEXT GENERATED ALWAYS AS (value || '!') STORED,value TEXT NOT NULL UNIQUE,large INTEGER NOT NULL);
        INSERT INTO items(id,value,large) VALUES(${keyA},'a',9223372036854775806),(${keyB},'b',9223372036854775807);`;
      const writer = await open({ schemaSql }),
        recovered = await open({ schemaSql });
      const prepared = await writer.prepare({
        ...operation(),
        source: `globalThis.operations={run(ctx){
        ctx.db.execute("UPDATE items SET value='temp' WHERE id=${keyA}");
        ctx.db.execute("UPDATE items SET value='a' WHERE id=${keyB}");
        ctx.db.execute("UPDATE items SET value='b' WHERE id=${keyA}");return true;}}`,
      });
      const cursor = await recovered.apply(event(prepared));
      const read = await recovered.prepare({
        ...operation(cursor),
        readOnly: true,
        source:
          "globalThis.operations={run(ctx){return ctx.db.query('SELECT CAST(id AS TEXT) AS id,value,generated,CAST(large AS TEXT) AS large FROM items ORDER BY id')}}",
      });
      expect(read.result).toEqual([
        {
          id: keyA,
          value: "b",
          generated: "b!",
          large: "9223372036854775806",
        },
        {
          id: keyB,
          value: "a",
          generated: "a!",
          large: "9223372036854775807",
        },
      ]);
    });
  });

  it("migrates a disposable copy and opens its marker-free checkpoint under a new approved revision", async () => {
    await fixture(async ({ root, open }) => {
      const worker = await open();
      const prepared = await worker.prepare(operation(initial, { id: 1, value: "existing" }));
      const cursor = await worker.finalize(event(prepared));
      const nextSchema =
        "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new');";
      const path = join(root, "migrated.sqlite");
      expect(
        await worker.migrateCheckpoint({
          path,
          schemaSql: nextSchema,
          tables: ["items"],
          migrationSql: "ALTER TABLE items ADD COLUMN status TEXT NOT NULL DEFAULT 'new';",
        }),
      ).toEqual({ path, cursor });
      const checkpoint = new DatabaseSync(path);
      try {
        expect(
          checkpoint.prepare("SELECT name FROM sqlite_schema WHERE name='dohc_applied'").all(),
        ).toEqual([]);
      } finally {
        checkpoint.close();
      }
      expect((await worker.prepare({ ...operation(cursor), readOnly: true })).result).toEqual([
        { id: 1, value: "existing" },
      ]);
      const nextCursor = { revision: cursor.revision + 1, digest: hash("transition") };
      const next = await open({
        checkpointPath: path,
        cursor: nextCursor,
        schemaSql: nextSchema,
        scope: { ...scope, hostEpoch: "epoch-2", approvedRevisionHash: hash(nextSchema) },
      });
      expect((await next.prepare({ ...operation(nextCursor), readOnly: true })).result).toEqual([
        { id: 1, value: "existing", status: "new" },
      ]);
    });
  });

  it("says where a migration's tables differ from the new schema", async () => {
    const nextSchema =
      "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL,\n note TEXT); CREATE INDEX by_note ON items(note);";
    const index = "CREATE INDEX by_note ON items(note);";
    await fixture(async ({ root, open }) => {
      const worker = await open();
      for (const [migrationSql, message] of [
        [
          `ALTER TABLE items ADD COLUMN note TEXT; ${index}`,
          'The migration must make the table "items" with the same SQL as the new schema, spaces and line breaks included. It makes "NTEGER PRIMARY KEY, value TEXT NOT NULL, note TEXT)" where the new schema has "NTEGER PRIMARY KEY, value TEXT NOT NULL,\\n note TEXT)".',
        ],
        [
          "ALTER TABLE items ADD COLUMN note TEXT;",
          'The migration doesn\'t make the index "by_note", which the new schema has.',
        ],
        [
          `ALTER TABLE items ADD COLUMN note TEXT; ${index} CREATE INDEX old ON items(value);`,
          'The migration leaves the index "old", which the new schema doesn\'t have.',
        ],
      ] as const)
        await expect(
          worker.migrateCheckpoint({
            ...{ path: join(root, "differs.sqlite"), schemaSql: nextSchema },
            ...{ tables: ["items"], migrationSql },
          }),
        ).rejects.toThrow(message);
    });
  });

  it("refuses unsafe or mismatched migration without changing live data", async () => {
    await fixture(async ({ root, open }) => {
      const worker = await open();
      const prepared = await worker.prepare(operation(initial, { id: 1, value: "original" }));
      const cursor = await worker.finalize(event(prepared));
      const path = join(root, "refused.sqlite");
      for (const migrationSql of [
        "ATTACH DATABASE ':memory:' AS escape",
        "DROP TABLE items",
        "UPDATE items SET value='changed'; CREATE TABLE escape(id INTEGER PRIMARY KEY)",
      ]) {
        await expect(
          worker.migrateCheckpoint({ path, schemaSql, tables: ["items"], migrationSql }),
        ).rejects.toThrow();
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await worker.prepare({ ...operation(cursor), readOnly: true })).result).toEqual([
          { id: 1, value: "original" },
        ]);
      }
    });
  });

  it("ends native SQL at its CPU budget and requires journal recovery instead of silently restarting", async () => {
    await fixture(async ({ open }) => {
      const worker = await open({ limits: { cpuBudgetMs: 1000, evaluationMs: 100 } });
      const expensive = {
        ...operation(),
        readOnly: true,
        source: `globalThis.operations={run(ctx){return ctx.db.query('WITH RECURSIVE count(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM count WHERE x<1000000000) SELECT sum(x) FROM count')}}`,
      };
      await expect(worker.prepare(expensive)).rejects.toMatchObject({
        code: "worker_budget",
        message:
          "The app's code ran too long: it used more than 1 s of CPU time while running the Collection action. Try again.",
      });
      await expect(worker.prepare({ ...operation(), readOnly: true })).rejects.toMatchObject({
        code: "worker_budget",
      });
      await worker.close();
      const recovered = await open();
      expect((await recovered.prepare({ ...operation(), readOnly: true })).result).toEqual([]);
    });
  });

  it("opens a healthy standalone Node worker even when the parent process holds more than 256 MiB of RSS", async () => {
    await fixture(async ({ open }) => {
      const parentMemory = Buffer.alloc(270 * 1024 * 1024, 1);
      expect(parentMemory[0]).toBe(1);
      const worker = await open();
      expect((await worker.prepare({ ...operation(), readOnly: true })).result).toEqual([]);
      expect(parentMemory[parentMemory.length - 1]).toBe(1);
    });
  });

  it("reports SQL parameter limit and changeset size limit as resource_limit refusals without killing the worker", async () => {
    await fixture(async ({ open }) => {
      const worker = await open({ databaseBytes: 128 * 1024 });
      const sql136 = `SELECT ${Array.from({ length: 136 }, () => "?").join("+")} AS total`;
      await expect(
        worker.prepare({
          ...operation(),
          readOnly: true,
          source: `globalThis.operations={run(ctx){return ctx.db.query(${JSON.stringify(sql136)},Array.from({length:136},(_,i)=>i));}}`,
        }),
      ).rejects.toMatchObject({
        name: "AppBackendRuntimeError",
        refusal: {
          code: "resource_limit",
          message: "SQL statement exceeded its limit of 128 parameters. It used 136 parameters.",
        },
      });
      const seeded = await worker.prepare({
        ...operation(),
        source: `globalThis.operations={run(ctx){ctx.db.execute("INSERT INTO items VALUES(1,printf('%70000c','a'))");return 1;}}`,
      });
      const afterSeed = await worker.finalize(event(seeded));
      await expect(
        worker.prepare({
          ...operation(afterSeed),
          source: `globalThis.operations={run(ctx){ctx.db.execute("UPDATE items SET value=printf('%70000c','b') WHERE id=1");return 1;}}`,
        }),
      ).rejects.toMatchObject({
        name: "AppBackendRuntimeError",
        refusal: {
          code: "resource_limit",
          message: expect.stringMatching(
            /^Collection change exceeded its limit of 131072 bytes\. It used \d+ bytes\.$/,
          ),
        },
      });
      expect(
        (await worker.prepare({ ...operation(afterSeed), readOnly: true })).result,
      ).toHaveLength(1);
    });
  });

  it("refuses a saved copy with a damaged page or an index that disagrees with its table", async () => {
    await fixture(async ({ root, open }) => {
      const indexed =
        "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL); CREATE INDEX items_value ON items(value);";
      const writer = await open({ schemaSql: indexed });
      // About 3 MiB, more than SQLite's default page cache holds.
      const cursor = await writer.finalize(
        event(
          await writer.prepare({
            ...operation(),
            source: `globalThis.operations={run(ctx){
              ctx.db.execute("INSERT INTO items SELECT x, printf('record-%08d-%040d',x,x) FROM (WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20000) SELECT x FROM n)");return 1}}`,
          }),
        ),
      );
      const path = join(root, "saved.sqlite");
      await writer.snapshot(path);
      const saved = await readFile(path);
      const reopen = async (name: string, bytes: Uint8Array) => {
        const checkpointPath = join(root, name);
        await writeFile(checkpointPath, bytes);
        return open({ schemaSql: indexed, checkpointPath, cursor });
      };
      await expect(reopen("intact.sqlite", saved)).resolves.toBeDefined();

      // Change one record's value in the table's page and leave its index entry alone.
      const mismatched = Buffer.from(saved);
      const value = Buffer.from(`record-00010000-${"10000".padStart(40, "0")}`);
      const first = saved.indexOf(value),
        second = saved.indexOf(value, first + 1);
      expect(second).toBeGreaterThan(first);
      expect(saved.indexOf(value, second + 1)).toBe(-1);
      // A table leaf page starts with 13 and an index leaf page with 10.
      const inTable = [first, second].find((at) => saved[at - (at % 4096)] === 13)!;
      mismatched[inTable + value.length - 1] = "1".charCodeAt(0);
      await expect(reopen("mismatched.sqlite", mismatched)).rejects.toMatchObject({
        code: "invalid_checkpoint",
      });
      const quick = new DatabaseSync(join(root, "mismatched.sqlite"), { readOnly: true });
      try {
        // SQLite's quick check misses this damage, so opening needs the full one.
        expect(quick.prepare("PRAGMA quick_check(1)").get()).toEqual({ quick_check: "ok" });
      } finally {
        quick.close();
      }

      const damaged = Buffer.from(saved);
      const page = Math.floor(saved.length / 4096 / 2) * 4096;
      damaged.fill(0xff, page, page + 4096);
      await expect(reopen("damaged.sqlite", damaged)).rejects.toMatchObject({
        code: "invalid_checkpoint",
      });
      await expect(
        reopen("truncated.sqlite", saved.subarray(0, saved.length - 4096 * 8)),
      ).rejects.toMatchObject({ code: "operation_failed" });
    });
  });
});

it("bounds each operation's SQL tables while retaining the full schema for recovery", async () => {
  await fixture(async ({ open }) => {
    const worker = await open({
      schemaSql: schemaSql + " CREATE TABLE other(ROWID INTEGER PRIMARY KEY,value TEXT NOT NULL);",
      tables: ["items", "other"],
    });
    const read = {
      ...operation(),
      readOnly: true,
      tables: ["items"],
      source: "globalThis.operations={run(ctx,input){return ctx.db.query(input.sql);}}",
    };
    await expect(
      worker.prepare({ ...read, input: { sql: "SELECT * FROM other" } }),
    ).rejects.toThrow();
    await expect(
      worker.prepare({ ...read, input: { sql: "SELECT * FROM items" } }),
    ).resolves.toMatchObject({ result: [] });
    await expect(
      worker.prepare({
        ...read,
        tables: ["items", "other"],
        input: { sql: "SELECT ROWID,value FROM other" },
      }),
    ).resolves.toMatchObject({ result: [] });
    await expect(worker.prepare({ ...read, tables: ["missing"], input: {} })).rejects.toThrow(
      "exceed",
    );
  });
});

it("clears query_only after a refused or failing read-only action and still enforces foreign keys after replay", async () => {
  await fixture(async ({ open }) => {
    const sql =
      "CREATE TABLE parents(id INTEGER PRIMARY KEY); CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT NOT NULL,parent INTEGER REFERENCES parents(id));";
    const writer = await open({ schemaSql: sql, tables: ["parents", "items"] });
    const seed = await writer.prepare({
      ...operation(initial),
      tables: ["parents", "items"],
      source:
        "globalThis.operations={run(ctx){ctx.db.execute('INSERT INTO parents VALUES(1)');ctx.db.execute(\"INSERT INTO items VALUES(1,'a',1)\");return 1;}}",
    });
    const afterSeed = await writer.finalize(event(seed));
    const replayed = await open({ schemaSql: sql, tables: ["parents", "items"] });
    await replayed.apply(event(seed));
    // A refused read-only action and a SQL-failing read-only action must both reset PRAGMA query_only=OFF.
    await expect(
      replayed.prepare({
        ...operation(afterSeed, { refuse: true }),
        tables: ["parents", "items"],
        readOnly: true,
      }),
    ).rejects.toMatchObject({ refusal: { code: "full" } });
    await expect(
      replayed.prepare({
        ...operation(afterSeed),
        tables: ["parents", "items"],
        readOnly: true,
        source: "globalThis.operations={run(ctx){return ctx.db.query('SELECT * FROM missing');}}",
      }),
    ).rejects.toThrow("App operation failed.");
    // The next write must succeed and still reject foreign-key violations.
    await expect(
      replayed.prepare({
        ...operation(afterSeed),
        tables: ["parents", "items"],
        source:
          "globalThis.operations={run(ctx){ctx.db.execute(\"INSERT INTO items VALUES(2,'bad',999)\");return 2;}}",
      }),
    ).rejects.toThrow("App operation failed.");
    const ok = await replayed.prepare({
      ...operation(afterSeed),
      tables: ["parents", "items"],
      source:
        "globalThis.operations={run(ctx){ctx.db.execute(\"INSERT INTO items VALUES(2,'good',1)\");return ctx.db.query('SELECT id,value FROM items ORDER BY id');}}",
    });
    expect(ok.result).toEqual([
      { id: 1, value: "a" },
      { id: 2, value: "good" },
    ]);
  });
});

it("resends source after a rejected prepare and keeps pending writes finalizable after a rejected read", async () => {
  await fixture(async ({ open }) => {
    const sourceA = "globalThis.operations={run(){return 'A';}}";
    const sourceB = "globalThis.operations={run(){return 'B';}}";
    const stale = { revision: 99, digest: initial.digest };
    // 1. Fresh worker rejects stale prepare, then accepts retry with the same source.
    const fresh = await open();
    await expect(
      fresh.prepare({ ...operation(stale), readOnly: true, source: sourceA }),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect((await fresh.prepare({ ...operation(), readOnly: true, source: sourceA })).result).toBe(
      "A",
    );
    // 2. Warm worker rejects stale prepare with source B, then runs source B (not stale source A).
    await expect(
      fresh.prepare({ ...operation(stale), readOnly: true, source: sourceB }),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect((await fresh.prepare({ ...operation(), readOnly: true, source: sourceB })).result).toBe(
      "B",
    );
    // 3. A read-only prepare rejected while a write proposal is pending leaves finalize writable.
    const pendingWrite = await fresh.prepare(operation(initial, { id: 1, value: "saved" }));
    await expect(
      fresh.prepare({ ...operation(initial), readOnly: true, source: sourceA }),
    ).rejects.toMatchObject({ code: "pending_operation" });
    const committed = await fresh.finalize(event(pendingWrite));
    expect(committed.revision).toBe(1);
    expect(
      (await fresh.prepare({ ...operation(committed), readOnly: true, source: sourceA })).result,
    ).toBe("A");
  });
});

it("batches trigger DDL across applyBatch, restores triggers after chunkMs prefix and shadow fallback, and fires them on subsequent writes", async () => {
  const triggerSchema = `
    CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL UNIQUE);
    CREATE TABLE audit(id INTEGER PRIMARY KEY, note TEXT NOT NULL);
    CREATE TRIGGER tr_insert AFTER INSERT ON items BEGIN INSERT INTO audit(note) VALUES('ins:' || NEW.value); END;
    CREATE TRIGGER tr_update AFTER UPDATE ON items BEGIN INSERT INTO audit(note) VALUES('upd:' || NEW.value); END;
  `;
  const triggerSource = `globalThis.operations={
    add(ctx, input){ ctx.db.execute('INSERT INTO items(id,value) VALUES(?,?)', [input.id, input.value]); return true; },
    swap(ctx){ ctx.db.execute("UPDATE items SET value='tmp' WHERE id=1"); ctx.db.execute("UPDATE items SET value='a' WHERE id=2"); ctx.db.execute("UPDATE items SET value='b' WHERE id=1"); return true; },
    read(ctx){ return { items: ctx.db.query('SELECT id,value FROM items ORDER BY id'), audit: ctx.db.query('SELECT note FROM audit ORDER BY id') }; }
  };`;
  await fixture(async ({ open }) => {
    const openWithTriggers = () => open({ schemaSql: triggerSchema, tables: ["items", "audit"] });
    const writer = await openWithTriggers();
    const events: ReturnType<typeof event>[] = [];
    let cur = initial;
    const write = async (
      worker: PersistentAppBackend,
      previous: typeof initial,
      op: string,
      input: PersistentPrepareInput["input"],
      requestId: string,
    ) => {
      const prepared = await worker.prepare({
        ...operation(previous, input),
        source: triggerSource,
        operation: op,
        nowMs: 1,
        requestId,
        readOnly: false,
      });
      const next = event(prepared, previous);
      await worker.finalize(next);
      return next;
    };
    const read = (worker: PersistentAppBackend, expected: typeof initial, requestId: string) =>
      worker.prepare({
        ...operation(expected),
        source: triggerSource,
        operation: "read",
        nowMs: 1,
        requestId,
        readOnly: true,
      });
    const record = async (op: string, input: Record<string, string | number> = {}) => {
      const next = await write(writer, cur, op, input, `req-${cur.revision + 1}`);
      events.push(next);
      cur = { revision: next.revision, digest: next.digest };
    };
    await record("add", { id: 1, value: "a" });
    await record("add", { id: 2, value: "b" });
    // Triggers a secondary-constraint conflict (replayThroughShadow) mid-batch!
    await record("swap");
    await record("add", { id: 3, value: "c" });

    // 1. Full batch including mid-batch shadow fallback: no duplicate trigger rows, and triggers fire on next write.
    const full = await openWithTriggers();
    expect(await full.applyBatch(events)).toEqual(cur);
    const fullWrite = await write(full, cur, "add", { id: 4, value: "d" }, "req-live");
    const fullRead = await read(
      full,
      { revision: fullWrite.revision, digest: fullWrite.digest },
      "req-read",
    );
    expect(fullRead.result).toEqual({
      items: [
        { id: 1, value: "b" },
        { id: 2, value: "a" },
        { id: 3, value: "c" },
        { id: 4, value: "d" },
      ],
      audit: [
        { note: "ins:a" },
        { note: "ins:b" },
        { note: "upd:tmp" },
        { note: "upd:a" },
        { note: "upd:b" },
        { note: "ins:c" },
        { note: "ins:d" },
      ],
    });

    // 2. chunkMs: 0 returns a partial prefix with triggers restored and firing on subsequent writes.
    const partial = await openWithTriggers();
    const prefix = await partial.applyBatch(events, 0);
    expect(prefix.revision).toBe(1);
    const partialWrite = await write(
      partial,
      prefix,
      "add",
      { id: 9, value: "z" },
      "req-after-prefix",
    );
    const partialRead = await read(
      partial,
      { revision: partialWrite.revision, digest: partialWrite.digest },
      "req-partial-read",
    );
    expect(partialRead.result).toEqual({
      items: [
        { id: 1, value: "a" },
        { id: 9, value: "z" },
      ],
      audit: [{ note: "ins:a" }, { note: "ins:z" }],
    });
  });
});

// Runs each SQL list as one saved action on a host, and applies it to a copy and with SQLite alone. The action returns the message of any error SQLite throws.
async function hostAndCopy(
  run: (context: {
    save: (...sql: string[]) => Promise<unknown>;
    refused: (...sql: string[]) => Promise<unknown>;
    rows: () => Promise<unknown>;
    reopen: () => Promise<PersistentAppBackend>;
  }) => Promise<void>,
  schemaSql: string,
  tables: string[],
) {
  await fixture(async ({ root, open }) => {
    const host = await open({ schemaSql, tables });
    const copy = await open({ schemaSql, tables });
    using plain = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    plain.exec(schemaSql);
    let cursor = initial;
    const prepare = (sql: string[]) => ({
      ...operation(cursor, sql),
      tables,
      source: `globalThis.operations={run(ctx,input){return input.map(sql=>{
        try{return ctx.db.execute(sql).changes}catch(error){return error.message}})},
        read(ctx,table){return ctx.db.query('SELECT * FROM '+table+' ORDER BY 1')}}`,
    });
    const read = async (worker: PersistentAppBackend) => {
      const found: Record<string, unknown> = {};
      for (const table of tables)
        found[table] = (
          await worker.prepare({ ...prepare([]), operation: "read", input: table, readOnly: true })
        ).result;
      return found;
    };
    let copies = 0;
    await run({
      async save(...sql) {
        const prepared = await host.prepare(prepare(sql));
        const saved = event(prepared, cursor);
        await host.finalize(saved);
        await copy.apply(saved);
        if (saved.changeset.length) expect(plain.applyChangeset(saved.changeset)).toBe(true);
        cursor = { revision: saved.revision, digest: saved.digest };
        return prepared.result;
      },
      refused: (...sql) =>
        host.prepare(prepare(sql)).then(
          () => "saved",
          (error) => error.refusal ?? error,
        ),
      async rows() {
        const rows = await read(host);
        expect(await read(copy)).toEqual(rows);
        return rows;
      },
      async reopen() {
        const checkpointPath = join(root, `copy-${++copies}.sqlite`);
        await host.snapshot(checkpointPath);
        return open({ schemaSql, tables, checkpointPath, cursor });
      },
    });
  });
}

it("applies a primary key's change to an equal one on every copy", async () => {
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save("INSERT INTO items VALUES('a','x'),('b','y')");
      expect(await save("UPDATE items SET id='A' WHERE id='a'")).toEqual([1]);
      await save(
        "UPDATE items SET id='a' WHERE id='a'",
        "UPDATE items SET id='A',value='z' WHERE id='a'",
      );
      await save("DELETE FROM items WHERE id='B'", "INSERT INTO items VALUES('B','new')");
      expect(await rows()).toEqual({
        items: [
          { id: "A", value: "z" },
          { id: "B", value: "new" },
        ],
      });
      await reopen();
    },
    `CREATE TABLE items(id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, value TEXT) STRICT;`,
    ["items"],
  );
});

it("still reads a number key's changes as SQLite recorded them", async () => {
  const schemaSql = "CREATE TABLE items(id REAL PRIMARY KEY NOT NULL, value TEXT) STRICT;";
  const firstSql = "INSERT INTO items VALUES(1,'x'); UPDATE items SET value='y' WHERE id=1;";
  const first = saved(recorded(schemaSql, "", firstSql));
  const second = saved(
    recorded(
      schemaSql,
      firstSql,
      "DELETE FROM items WHERE id=1; INSERT INTO items VALUES(1,'again');",
    ),
    { revision: first.revision, digest: first.digest },
  );
  await fixture(async ({ open }) => {
    const copy = await open({ schemaSql, tables: ["items"] });
    await copy.apply(first);
    await copy.apply(second);
    const cursor = { revision: second.revision, digest: second.digest };
    const read = await copy.prepare({ ...operation(cursor), tables: ["items"], readOnly: true });
    expect(read.result).toEqual([{ id: 1, value: "again" }]);
  });
});

const saved = (changeset: Uint8Array, previous = initial) =>
  event({ proposalId: "saved", changeset, changesetSha256: hash(changeset) }, previous);
const recorded = (schemaSql: string, before: string, change: string) => {
  using db = new DatabaseSync(":memory:");
  db.exec(schemaSql + before);
  const session = db.createSession();
  db.exec(change);
  return session.changeset();
};

it("refuses a saved change that conflicts with the copy's records", async () => {
  const schemaSql =
    "CREATE TABLE items(id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, value TEXT) STRICT;";
  await fixture(async ({ open }) => {
    for (const method of ["apply", "applyBatch"] as const) {
      const copy = await open({ schemaSql, tables: ["items"] });
      const first = saved(recorded(schemaSql, "", "INSERT INTO items VALUES('aA','other')"));
      await copy.apply(first);
      const next = saved(
        recorded(
          schemaSql,
          "INSERT INTO items VALUES('aa','first');",
          "UPDATE items SET id='AA',value='other'",
        ),
        { revision: first.revision, digest: first.digest },
      );
      await expect(
        method === "apply" ? copy.apply(next) : copy.applyBatch([next]),
      ).rejects.toMatchObject({ code: "invalid_changeset" });
    }
  });
});

it("refuses a broken link that SQLite accepts", async () => {
  await hostAndCopy(
    async ({ save, refused, rows, reopen }) => {
      await save(
        "INSERT INTO parents VALUES('5'),('6')",
        "INSERT INTO items VALUES(1,5)",
        "INSERT INTO nodes VALUES(1,1,1)",
      );
      const before = await rows();
      const refusal = {
        code: "relation_conflict",
        message:
          "This change would leave a record linked to one that doesn't exist. Nothing was saved.",
      };
      expect(await refused("UPDATE parents SET id='05' WHERE id='5'")).toEqual(refusal);
      expect(await refused("INSERT OR REPLACE INTO nodes VALUES(2,2,9)")).toEqual(refusal);
      expect(await rows()).toEqual(before);
      // A key that no row links to can still change.
      await save("UPDATE parents SET id='06' WHERE id='6'");
      await rows();
      await reopen();
    },
    `CREATE TABLE parents(id TEXT PRIMARY KEY NOT NULL) STRICT;
     CREATE TABLE items(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents(id)) STRICT;
     CREATE TABLE nodes(id INTEGER PRIMARY KEY, key INTEGER UNIQUE,
       parent INTEGER REFERENCES nodes(key) ON UPDATE SET NULL ON DELETE SET NULL) STRICT;`,
    ["parents", "items", "nodes"],
  );
});

it("refuses an action that catches a type error which damaged an index", async () => {
  await hostAndCopy(
    async ({ save, refused, rows, reopen }) => {
      await save("INSERT INTO items VALUES(1,1)");
      expect(await refused("INSERT OR REPLACE INTO items VALUES(1,'text')")).toEqual({
        code: "invalid_input",
        message: "This action tried to save a value of the wrong type. Nothing was saved.",
      });
      // The refused action left the index whole, so it still finds a duplicate.
      expect(await save("INSERT INTO items VALUES(2,1)")).toEqual([
        "UNIQUE constraint failed: items.value",
      ]);
      // A type error that damages nothing can still be caught.
      expect(
        await save("INSERT INTO items VALUES(3,'text')", "INSERT INTO items VALUES(4,4)"),
      ).toEqual(["cannot store TEXT value in INTEGER column items.value", 1]);
      expect(await rows()).toEqual({
        items: [
          { id: 1, value: 1 },
          { id: 4, value: 4 },
        ],
      });
      await reopen();
    },
    "CREATE TABLE items(id INTEGER PRIMARY KEY, value INTEGER UNIQUE) STRICT;",
    ["items"],
  );
});

it("checks links to many records", async () => {
  const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const key = { name: "ID", sqlColumn: "id", type: "text", required: true, unique: true } as const;
  const schemaSql = generateDatasetSchema({
    formatVersion: 1,
    datasetId: id(1),
    name: "Links",
    schemaPath: "links/schema.sql",
    operationsPath: "links/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Items",
        sqlName: "items",
        primaryKey: "id",
        fields: [
          { ...key, fieldId: id(3) },
          {
            fieldId: id(4),
            name: "Related",
            sqlColumn: "related",
            type: "relation",
            relation: { datasetId: id(1), tableId: id(5), fieldId: id(6), many: true },
            required: false,
            unique: false,
          },
        ],
      },
      {
        tableId: id(5),
        name: "Other",
        sqlName: "other",
        primaryKey: "id",
        fields: [
          { ...key, fieldId: id(6) },
          {
            fieldId: id(7),
            name: "Label",
            sqlColumn: "n",
            type: "checkbox",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [],
  });
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save(`INSERT INTO other(id,n) VALUES('a',0),('b',1),('c',NULL),('unlinked',0)`);
      expect(
        await save(
          `INSERT INTO items(id,related) VALUES('one','["a","b","c"]')`,
          `INSERT INTO items(id,related) VALUES('none','[]')`,
          `INSERT INTO items(id,related) VALUES('two','["a","missing"]')`,
          `UPDATE items SET related='["missing","a"]' WHERE id='none'`,
          `DELETE FROM other WHERE id='c'`,
          `UPDATE other SET id='d' WHERE id='b'`,
          `DELETE FROM other WHERE id='unlinked'`,
        ),
      ).toEqual([
        1,
        1,
        "Unknown related record",
        "Unknown related record",
        "Record is still linked",
        "Record is still linked",
        1,
      ]);
      await rows();
      await reopen();
    },
    schemaSql,
    ["items", "other"],
  );
});
