import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { openPersistentAppBackend } from "./persistent.ts";
import type {
  PersistentAppBackend,
  PersistentOpenInput,
  PersistentPrepareInput,
  PersistentRuntimeOptions,
  PreparedOperation,
} from "./persistent.ts";
import type { AppRuntimeLauncher } from "./protocol.ts";
import { acquireSupervisorOwnership } from "./worker-ownership.ts";

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const initial = { revision: 0, digest: hash("initial") };
const scope = {
  workspaceId: "workspace",
  datasetId: "dataset",
  hostEpoch: "epoch-1",
  approvedRevisionHash: hash("approved"),
};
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
function event(prepared: PreparedOperation, previous = initial) {
  return {
    proposalId: prepared.proposalId,
    previousDigest: previous.digest,
    revision: previous.revision + 1,
    digest: hash(previous.digest + prepared.changesetSha256),
    changesetSha256: prepared.changesetSha256,
    changeset: prepared.changeset,
  };
}
async function fixture(
  run: (context: {
    root: string;
    open: (
      input?: Partial<PersistentOpenInput>,
      launch?: AppRuntimeLauncher,
      runtime?: Omit<PersistentRuntimeOptions, "launch">,
    ) => Promise<PersistentAppBackend>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dohc-persistent-test-"));
  const workers: PersistentAppBackend[] = [];
  let sequence = 0;
  try {
    await run({
      root,
      async open(input = {}, launch, runtime = {}) {
        const directory = join(root, String(++sequence));
        await mkdir(directory);
        const worker = await openPersistentAppBackend(
          { directory, schemaSql, tables: ["items"], scope, cursor: initial, ...input },
          { ...runtime, launch },
        );
        workers.push(worker);
        return worker;
      },
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
}
function scriptLauncher(
  script: string,
  ended: (signal: NodeJS.Signals | null) => void = () => {},
): AppRuntimeLauncher {
  return (options) => {
    const child = spawn(process.execPath, ["-e", script], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    child.on("message", options.onMessage);
    child.on("error", options.onError);
    child.on("close", (code, signal) => {
      ended(signal);
      options.onExit(code);
    });
    return {
      postMessage(message) {
        child.send(message as object);
      },
      kill() {
        child.kill("SIGKILL");
      },
    };
  };
}

describe("persistent dataset worker", () => {
  it("kills a worker that is still starting when opening is cancelled", async () => {
    await fixture(async ({ open }) => {
      const controller = new AbortController();
      let ended!: (signal: NodeJS.Signals | null) => void;
      const exit = new Promise<NodeJS.Signals | null>((resolve) => {
        ended = resolve;
      });
      const launch = scriptLauncher("setInterval(()=>{},60_000)", ended);
      // The stand-in never sends ready, so only the cancellation can end this open before the 30 s startup limit.
      const opening = open({ signal: controller.signal }, (options) => {
        const child = launch(options);
        setImmediate(() => controller.abort(new Error("Opening was cancelled.")));
        return child;
      });
      await expect(opening).rejects.toThrow("Opening was cancelled.");
      expect(await exit).toBe("SIGKILL");
    });
  });
  it("releases its private directory before the closed worker process exits", async () => {
    await fixture(async ({ root, open }) => {
      const directory = join(root, "removable");
      await mkdir(directory);
      let removed = false,
        removalError: unknown;
      const launch: AppRuntimeLauncher = (options) => {
        let closeId: number | undefined;
        const child = spawn(process.execPath, [options.entryPath], {
          cwd: options.cwd,
          env: options.env,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          serialization: "advanced",
          windowsHide: true,
        });
        child.on("message", (message) => {
          const reply = message as { id: number; ok: boolean };
          if (reply.id !== closeId || !reply.ok) {
            options.onMessage(message);
            return;
          }
          expect(child.exitCode).toBeNull();
          void rm(directory, { recursive: true, force: true }).then(
            () => {
              removed = true;
              options.onMessage(message);
            },
            (error) => {
              removalError = error;
              options.onError(error);
            },
          );
        });
        child.on("error", options.onError);
        child.on("close", options.onExit);
        return {
          postMessage(message) {
            const request = message as { id: number; command: { kind: string } };
            if (request.command.kind === "close") closeId = request.id;
            child.send(message as object);
          },
          kill() {
            child.kill("SIGKILL");
          },
        };
      };
      const worker = await open({ directory }, launch);
      await worker.close();
      expect(removalError).toBeUndefined();
      expect(removed).toBe(true);
    });
  });

  it("holds its owned-directory lease until worker close and refuses expired ownership", async () => {
    await fixture(async ({ root, open }) => {
      const owner = await acquireSupervisorOwnership(root);
      try {
        const directory = await owner.createDirectory();
        const worker = await open({
          directory,
          ownership: { root: owner.root, session: owner.session },
        });
        await expect(owner.removeDirectory(directory)).rejects.toThrow(
          "Another copy of dohc is using this Collection folder",
        );
        await worker.close();
        await owner.removeDirectory(directory);
        const next = await owner.createDirectory();
        await expect(
          open({
            directory: next,
            ownership: { root: owner.root, session: "00000000-0000-0000-0000-000000000000" },
          }),
        ).rejects.toThrow("earlier dohc session");
        await owner.removeDirectory(next);
      } finally {
        owner.close();
      }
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

  it("discards speculative writes and preserves structured refusal and fresh guest contexts", async () => {
    await fixture(async ({ open }) => {
      const worker = await open();
      const prepared = await worker.prepare(operation(initial, { id: 1, value: "discard" }));
      await worker.discard(prepared.proposalId);
      await expect(worker.prepare(operation(initial, { refuse: true }))).rejects.toMatchObject({
        refusal: { code: "full", message: "No spaces remain." },
      });
      const read = await worker.prepare({ ...operation(), readOnly: true });
      expect(read.readOnly).toBe(true);
      expect(read.result).toEqual([]);
      expect((await worker.prepare({ ...operation(), readOnly: true })).result).toEqual([]);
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

  it("returns the JSON of exactly the result dohc checked", async () => {
    await fixture(async ({ open }) => {
      const worker = await open();
      const run = (body: string) =>
        worker.prepare({
          ...operation(),
          readOnly: true,
          source: `globalThis.operations={run(){${body}}}`,
        });
      for (const [body, result] of [
        [
          "return {b:[1,0.1,-0,1e21,'é',null],a:{c:true},7:'x'};",
          { 7: "x", b: [1, 0.1, 0, 1e21, "é", null], a: { c: true } },
        ],
        ["return ['\\u2028\\ud800\\u0001'];", [" \ud800\u0001"]],
      ] as const) {
        const read = await run(body);
        expect(read.result).toEqual(result);
        expect(read.resultJson).toBe(JSON.stringify(result));
      }
      await expect(run(`return JSON.parse('{"__proto__":{"admin":true},"a":1}');`)).rejects.toThrow(
        "Invalid app backend record property.",
      );
    });
  });

  it("stops an operation at its memory limit and keeps serving the dataset", async () => {
    await fixture(async ({ open }) => {
      const worker = await open();
      const hoard =
        "globalThis.operations={run(){const held=[];for(let i=0;i<64;i++)held.push(new Uint8Array(1<<20));return held.length}}";
      await expect(worker.prepare({ ...operation(), source: hoard })).rejects.toThrow(
        "App operation needed more than its 24 MiB memory limit, so it stopped.",
      );
      expect((await worker.prepare(operation(initial, { id: 1, value: "after" }))).result).toEqual([
        { id: 1, value: "after" },
      ]);
    });
  });

  it("checks foreign keys before returning a timed prefix and closes a failed copy", async () => {
    await fixture(async ({ root, open }) => {
      const sql =
        "CREATE TABLE parents(id INTEGER PRIMARY KEY); CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT NOT NULL,parent INTEGER REFERENCES parents(id));";
      const raw = new DatabaseSync(join(root, "raw.sqlite"), {
        enableForeignKeyConstraints: false,
      });
      raw.exec(sql);
      let session = raw.createSession();
      raw.exec("INSERT INTO items VALUES(1,'child',1)");
      const firstChanges = session.changeset();
      session.close();
      session = raw.createSession();
      raw.exec("INSERT INTO parents VALUES(1)");
      const secondChanges = session.changeset();
      session.close();
      raw.close();
      const first = {
        revision: 1,
        digest: hash("first"),
        previousDigest: initial.digest,
        changeset: firstChanges,
        changesetSha256: hash(firstChanges),
      };
      const second = {
        revision: 2,
        digest: hash("second"),
        previousDigest: first.digest,
        changeset: secondChanges,
        changesetSha256: hash(secondChanges),
      };
      const input = { schemaSql: sql, tables: ["parents", "items"] };
      const complete = await open(input);
      expect(await complete.applyBatch([first, second])).toMatchObject({ revision: 2 });
      const chunked = await open(input);
      await expect(chunked.applyBatch([first, second], 0)).rejects.toMatchObject({
        code: "invalid_changeset",
      });
      await expect(chunked.snapshot(join(root, "invalid.sqlite"))).rejects.toThrow();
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
      for (const [primary, keyA, keyB] of [
        ["INTEGER PRIMARY KEY", "9223372036854775806", "9223372036854775807"],
      ]) {
        const schemaSql = `CREATE TABLE items(id ${primary}, generated TEXT GENERATED ALWAYS AS (value || '!') STORED,value TEXT NOT NULL UNIQUE,large INTEGER NOT NULL);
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
            id: keyA.replaceAll("'", ""),
            value: "b",
            generated: "b!",
            large: "9223372036854775806",
          },
          {
            id: keyB.replaceAll("'", ""),
            value: "a",
            generated: "a!",
            large: "9223372036854775807",
          },
        ]);
      }
    });
  });

  it("aborts a prepared transaction and waits for process exit before cleanup", async () => {
    await fixture(async ({ root, open }) => {
      const worker = await open();
      await worker.prepare(operation(initial, { id: 1, value: "not committed" }));
      await worker.abort("Authority revoked.");
      await expect(worker.prepare(operation())).rejects.toMatchObject({ code: "worker_aborted" });
      const database = new DatabaseSync(join(root, "1", "app.sqlite"));
      try {
        expect(database.prepare("SELECT * FROM items").all()).toEqual([]);
        expect(database.prepare("SELECT revision FROM dohc_applied").get()?.revision).toBe(0);
      } finally {
        database.close();
      }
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

  it("refuses unsafe or mismatched migration without changing live data", async () => {
    for (const migrationSql of [
      "ATTACH DATABASE ':memory:' AS escape",
      "DROP TABLE items",
      "UPDATE items SET value='changed'; CREATE TABLE escape(id INTEGER PRIMARY KEY)",
    ]) {
      await fixture(async ({ root, open }) => {
        const worker = await open();
        const prepared = await worker.prepare(operation(initial, { id: 1, value: "original" }));
        const cursor = await worker.finalize(event(prepared));
        const path = join(root, "refused.sqlite");
        await expect(
          worker.migrateCheckpoint({ path, schemaSql, tables: ["items"], migrationSql }),
        ).rejects.toThrow();
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await worker.prepare({ ...operation(cursor), readOnly: true })).result).toEqual([
          { id: 1, value: "original" },
        ]);
      });
    }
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

  // Short SQLite work can register zero CPU ticks on a loaded Windows host.
  // Compute a costly index per row so replay and integrity checks exceed that granularity.
  const cpuBudgetSchema =
    "CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL); CREATE INDEX items_heavy ON items(length(printf('%.200000c',value)));";

  const insertRows = (from: number, to: number) => `globalThis.operations={run(ctx){
    ctx.db.execute("INSERT INTO items SELECT x, 'value' FROM (WITH RECURSIVE n(x) AS (VALUES(${from}) UNION ALL SELECT x+1 FROM n WHERE x<${to}) SELECT x FROM n)");return 1}}`;

  it("ends a dataset check at its own CPU budget and names it", async () => {
    await fixture(async ({ root, open }) => {
      const writer = await open({ schemaSql: cpuBudgetSchema });
      const cursor = await writer.finalize(
        event(await writer.prepare({ ...operation(), source: insertRows(1, 1_000) })),
      );
      const checkpointPath = join(root, "heavy.sqlite");
      await writer.snapshot(checkpointPath);
      // The integrity check at open computes the index for every row.
      await expect(
        open({
          schemaSql: cpuBudgetSchema,
          checkpointPath,
          cursor,
          limits: { datasetCheckCpuMs: 1, datasetCheckCpuMsPerMiB: 1 },
        }),
      ).rejects.toMatchObject({
        code: "worker_budget",
        message: expect.stringMatching(
          /^dohc's checks of this Collection ran too long: they used more than \d+ ms of CPU time while checking the tables\. Try again\.$/,
        ),
      });
      await expect(
        open({ schemaSql: cpuBudgetSchema, checkpointPath, cursor }),
      ).resolves.toBeDefined();
    });
  }, 60_000);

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

  it("recovers a commit whose acknowledgement was lost", async () => {
    await fixture(async ({ root, open }) => {
      let finalizeId: number | undefined;
      const launch: AppRuntimeLauncher = (options) => {
        const child = spawn(process.execPath, [options.entryPath], {
          cwd: options.cwd,
          env: options.env,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          serialization: "advanced",
          windowsHide: true,
        });
        child.on("message", (message) => {
          if (finalizeId !== undefined && (message as { id?: number }).id === finalizeId)
            child.kill("SIGKILL");
          else options.onMessage(message);
        });
        child.on("error", options.onError);
        child.on("close", options.onExit);
        return {
          postMessage(message) {
            const request = message as { id: number; command: { kind: string } };
            if (request.command.kind === "finalize") finalizeId = request.id;
            child.send(message as object);
          },
          kill() {
            child.kill("SIGKILL");
          },
        };
      };
      const worker = await open({}, launch);
      const checkpointPath = join(root, "before.sqlite");
      await worker.snapshot(checkpointPath);
      const prepared = await worker.prepare(operation(initial, { id: 1, value: "committed" }));
      const committed = event(prepared);
      await expect(worker.finalize(committed)).rejects.toMatchObject({ code: "worker_stopped" });
      const recovered = await open({ checkpointPath });
      const cursor = await recovered.apply(committed);
      expect((await recovered.prepare({ ...operation(cursor), readOnly: true })).result).toEqual([
        { id: 1, value: "committed" },
      ]);
      expect((await readFile(checkpointPath)).byteLength).toBeGreaterThan(100);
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

it("checks every foreign key after a write, including deferred ones", async () => {
  await fixture(async ({ open }) => {
    // A step that reports a CPU budget is a dataset check, such as a foreign-key scan.
    const budgeted: string[] = [];
    const launch: AppRuntimeLauncher = (options) => {
      const child = spawn(process.execPath, [options.entryPath], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      });
      child.on("message", (message: { progress?: string; cpuBudgetMs?: number }) => {
        if (message?.cpuBudgetMs !== undefined) budgeted.push(message.progress!);
        options.onMessage(message);
      });
      child.on("error", options.onError);
      child.on("close", options.onExit);
      return {
        postMessage: (message) => child.send(message as object),
        kill: () => child.kill("SIGKILL"),
      };
    };
    const immediate = await open(
      {
        schemaSql:
          "CREATE TABLE parents(id INTEGER PRIMARY KEY); CREATE TABLE items(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES parents(id) /* not DEFERRABLE */ CHECK(typeof(parent) <> 'deferrable'));",
        tables: ["parents", "items"],
      },
      launch,
    );
    budgeted.length = 0;
    const write = (sql: string) => ({
      ...operation(),
      source: `globalThis.operations={run(ctx){${sql};return 1;}}`,
    });
    await expect(
      immediate.prepare({
        ...write("ctx.db.execute('INSERT INTO items VALUES(1,9)')"),
        tables: ["parents", "items"],
      }),
    ).rejects.toThrow("App operation failed.");
    await immediate.prepare({
      ...write(
        "ctx.db.execute('INSERT INTO parents VALUES(1)');ctx.db.execute('INSERT INTO items VALUES(1,1)')",
      ),
      tables: ["parents", "items"],
    });
    expect(budgeted).toContain("checking the action's foreign keys");

    const accountingSql = await readFile(
      new URL("../../../examples/accounting/schema.sql", import.meta.url),
      "utf8",
    );
    const tables = [...accountingSql.matchAll(/^CREATE TABLE (\w+)/gm)].map((match) => match[1]!);
    const deferred = await open({ schemaSql: accountingSql, tables }, launch);
    budgeted.length = 0;
    // Lines go in before their entry, so only the deferred key can catch a line with no entry.
    await expect(
      deferred.prepare({
        ...write(
          "ctx.db.execute(\"INSERT INTO journal_lines(id,entry_id,line_no,account_id,debit_cents,credit_cents) VALUES('l1','missing',1,'1000',100,0)\")",
        ),
        tables,
      }),
    ).rejects.toMatchObject({ refusal: { code: "relation_conflict" } });
    expect(budgeted).toContain("checking the action's foreign keys");

    // SQLite ends a -- comment only at a line feed, so this DEFERRABLE is code, not a block comment.
    const hidden = await open(
      {
        schemaSql:
          "CREATE TABLE parents(id INTEGER PRIMARY KEY) STRICT;\nCREATE TABLE items(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents(id) --\r/*\n DEFERRABLE INITIALLY DEFERRED) STRICT;",
        tables: ["parents", "items"],
      },
      launch,
    );
    for (const sql of [
      "ctx.db.execute('INSERT INTO items VALUES(1,9)')",
      // A write to the parent table breaks the deferred key held by items.
      "ctx.db.execute('INSERT INTO parents VALUES(1)');ctx.db.execute('INSERT INTO items VALUES(1,1)');ctx.db.execute('DELETE FROM parents')",
    ])
      await expect(
        hidden.prepare({ ...write(sql), tables: ["parents", "items"] }),
      ).rejects.toMatchObject({ refusal: { code: "relation_conflict" } });
  });
});

it("reads only changed rows to check foreign keys after a small change, and still refuses a broken key", async () => {
  await fixture(async ({ root, open }) => {
    // Reports each foreign-key scan a worker starts.
    const report = `data:text/javascript,${encodeURIComponent(`
      import { DatabaseSync } from "node:sqlite";
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function (sql) {
        if (/foreign_key_check/.test(sql)) process.send({ scan: sql });
        return prepare.call(this, sql);
      };`)}`;
    const scans: string[] = [];
    const launch: AppRuntimeLauncher = (options) => {
      const child = spawn(process.execPath, ["--import", report, options.entryPath], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      });
      child.on("message", (message: { scan?: string }) => {
        if (message?.scan) scans.push(message.scan);
        else options.onMessage(message);
      });
      child.on("error", options.onError);
      child.on("close", options.onExit);
      return {
        postMessage: (message) => child.send(message as object),
        kill: () => child.kill("SIGKILL"),
      };
    };
    for (const deferred of ["", " DEFERRABLE INITIALLY DEFERRED"]) {
      const sql = `CREATE TABLE parents(id INTEGER PRIMARY KEY) STRICT;
        CREATE TABLE items(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parents(id)${deferred}) STRICT;
        CREATE INDEX items_parent ON items(parent);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO parents SELECT i FROM n;
        INSERT INTO items SELECT id,id FROM parents WHERE id<=4000;`;
      const input = { schemaSql: sql, tables: ["parents", "items"] };
      const writer = await open(input, launch);
      const single = await open(input, launch);
      const batched = await open(input, launch);
      // Opening still reads every row.
      expect(scans).toHaveLength(3);
      scans.length = 0;
      const write = (cursor: typeof initial, statement: string) =>
        writer.prepare({
          ...operation(cursor),
          tables: input.tables,
          source: `globalThis.operations={run(ctx){${statement};return 1;}}`,
        });
      const events: ReturnType<typeof event>[] = [];
      let cursor = initial;
      for (const statement of [
        "ctx.db.execute('INSERT INTO parents VALUES(9001)');ctx.db.execute('INSERT INTO items VALUES(9001,9001)')",
        "ctx.db.execute('UPDATE items SET parent=7 WHERE id=9001');ctx.db.execute('DELETE FROM parents WHERE id=9001')",
      ]) {
        const next = event(await write(cursor, statement), cursor);
        await writer.finalize(next);
        await single.apply(next);
        events.push(next);
        cursor = next;
      }
      await batched.applyBatch(events);
      expect(scans).toEqual([]);

      const raw = new DatabaseSync(join(root, `raw${deferred.length}.sqlite`), {
        enableForeignKeyConstraints: false,
      });
      raw.exec(sql);
      const session = raw.createSession();
      raw.exec("DELETE FROM parents WHERE id=3");
      const changeset = session.changeset();
      session.close();
      raw.close();
      const broken = {
        previousDigest: cursor.digest,
        revision: 3,
        digest: hash("broken"),
        changeset,
        changesetSha256: hash(changeset),
      };
      if (deferred)
        await expect(
          write(cursor, "ctx.db.execute('DELETE FROM parents WHERE id=3')"),
        ).rejects.toMatchObject({
          refusal: {
            code: "relation_conflict",
            message:
              "This change would leave a record linked to one that doesn't exist. Nothing was saved.",
          },
        });
      await expect(single.apply(broken)).rejects.toMatchObject({
        code: "invalid_changeset",
        message: "dohc cannot apply this saved change to the Collection.",
      });
      await expect(batched.applyBatch([broken])).rejects.toMatchObject({
        code: "invalid_changeset",
        message: "The saved changes break a foreign key between records.",
      });
      expect(scans).toEqual([]);

      // A worker that also writes keeps every key checked, so applying the next change reads no more.
      const { proposalId: _, ...own } = events[0]!;
      const mixed = await open(input, launch);
      const first = event(
        await mixed.prepare({
          ...operation(),
          tables: input.tables,
          source:
            "globalThis.operations={run(ctx){ctx.db.execute('INSERT INTO parents VALUES(9001)');ctx.db.execute('INSERT INTO items VALUES(9001,9001)');return 1;}}",
        }),
      );
      expect(first.changesetSha256).toBe(own.changesetSha256);
      await mixed.finalize(first);
      scans.length = 0;
      await mixed.apply(events[1]!);
      expect(scans).toEqual([]);
    }
  });
});

it("elides unchanged source on IPC without desyncing when a queued operation expires", async () => {
  await fixture(async ({ open }) => {
    const sentSources: Array<string | undefined> = [];
    let holdFirst = false;
    let releaseFirst: (() => void) | undefined;
    const launch: AppRuntimeLauncher = (options) => {
      const child = spawn(process.execPath, [options.entryPath], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      });
      child.on("message", options.onMessage);
      child.on("error", options.onError);
      child.on("close", options.onExit);
      return {
        postMessage(message) {
          const request = message as {
            command: { kind: string; guest?: { source?: string } };
          };
          if (request.command.kind === "prepare") {
            sentSources.push(request.command.guest?.source);
            if (holdFirst) {
              holdFirst = false;
              releaseFirst = () => child.send(message as object);
              return;
            }
          }
          child.send(message as object);
        },
        kill() {
          child.kill("SIGKILL");
        },
      };
    };
    const sourceA = "globalThis.operations={run(){return 'A';}}";
    const sourceB = "globalThis.operations={run(){return 'B';}}";
    const worker = await open({ queueDeadlineMs: 40 }, launch);
    expect((await worker.prepare({ ...operation(), readOnly: true, source: sourceA })).result).toBe(
      "A",
    );
    expect((await worker.prepare({ ...operation(), readOnly: true, source: sourceA })).result).toBe(
      "A",
    );
    expect(sentSources).toEqual([sourceA, undefined]);
    holdFirst = true;
    const active = worker.prepare({ ...operation(), readOnly: true, source: sourceA });
    const expired = worker.prepare({ ...operation(), readOnly: true, source: sourceB });
    await expect(expired).rejects.toMatchObject({ code: "queue_deadline" });
    releaseFirst!();
    expect((await active).result).toBe("A");
    // Because the queued sourceB expired before postMessage, the next sourceB call must send sourceB.
    expect((await worker.prepare({ ...operation(), readOnly: true, source: sourceB })).result).toBe(
      "B",
    );
    expect(sentSources).toEqual([sourceA, undefined, undefined, sourceB]);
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
  const directory = await mkdtemp(join(tmpdir(), "dohc-trigger-batch-"));
  const opened: PersistentAppBackend[] = [];
  const open = async (name: string) => {
    const dir = join(directory, name);
    await mkdir(dir, { recursive: true });
    const worker = await openPersistentAppBackend({
      directory: dir,
      schemaSql: triggerSchema,
      tables: ["items", "audit"],
      scope,
      cursor: initial,
    });
    opened.push(worker);
    return worker;
  };
  try {
    const writer = await open("writer");
    const events: Array<{
      revision: number;
      digest: string;
      previousDigest: string;
      changesetSha256: string;
      changeset: Uint8Array;
    }> = [];
    let cur = initial;
    const record = async (op: string, input: Record<string, string | number> = {}) => {
      const prep = await writer.prepare({
        expected: cur,
        source: triggerSource,
        operation: op,
        caller: { kind: "owner" },
        input,
        nowMs: 1,
        requestId: `req-${cur.revision + 1}`,
        readOnly: false,
      });
      const next = { revision: cur.revision + 1, digest: hash(`rev-${cur.revision + 1}`) };
      await writer.finalize({
        proposalId: prep.proposalId,
        previousDigest: cur.digest,
        revision: next.revision,
        digest: next.digest,
        changesetSha256: prep.changesetSha256,
      });
      events.push({
        revision: next.revision,
        digest: next.digest,
        previousDigest: cur.digest,
        changesetSha256: prep.changesetSha256,
        changeset: prep.changeset,
      });
      cur = next;
    };
    await record("add", { id: 1, value: "a" });
    await record("add", { id: 2, value: "b" });
    // Triggers a secondary-constraint conflict (replayThroughShadow) mid-batch!
    await record("swap");
    await record("add", { id: 3, value: "c" });

    // 1. Full batch including mid-batch shadow fallback: no duplicate trigger rows, and triggers fire on next write.
    const full = await open("full");
    expect(await full.applyBatch(events)).toEqual(cur);
    const livePrep = await full.prepare({
      expected: cur,
      source: triggerSource,
      operation: "add",
      caller: { kind: "owner" },
      input: { id: 4, value: "d" },
      nowMs: 1,
      requestId: "req-live",
      readOnly: false,
    });
    const liveCursor = { revision: cur.revision + 1, digest: hash("live") };
    await full.finalize({
      proposalId: livePrep.proposalId,
      previousDigest: cur.digest,
      revision: liveCursor.revision,
      digest: liveCursor.digest,
      changesetSha256: livePrep.changesetSha256,
    });
    const fullRead = await full.prepare({
      expected: liveCursor,
      source: triggerSource,
      operation: "read",
      caller: { kind: "owner" },
      input: {},
      nowMs: 1,
      requestId: "req-read",
      readOnly: true,
    });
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
    const partial = await open("partial");
    const prefix = await partial.applyBatch(events, 0);
    expect(prefix.revision).toBe(1);
    const afterPrefix = await partial.prepare({
      expected: prefix,
      source: triggerSource,
      operation: "add",
      caller: { kind: "owner" },
      input: { id: 9, value: "z" },
      nowMs: 1,
      requestId: "req-after-prefix",
      readOnly: false,
    });
    const afterPrefixCursor = { revision: 2, digest: hash("after-prefix") };
    await partial.finalize({
      proposalId: afterPrefix.proposalId,
      previousDigest: prefix.digest,
      revision: afterPrefixCursor.revision,
      digest: afterPrefixCursor.digest,
      changesetSha256: afterPrefix.changesetSha256,
    });
    const partialRead = await partial.prepare({
      expected: afterPrefixCursor,
      source: triggerSource,
      operation: "read",
      caller: { kind: "owner" },
      input: {},
      nowMs: 1,
      requestId: "req-partial-read",
      readOnly: true,
    });
    expect(partialRead.result).toEqual({
      items: [
        { id: 1, value: "a" },
        { id: 9, value: "z" },
      ],
      audit: [{ note: "ins:a" }, { note: "ins:z" }],
    });
  } finally {
    await Promise.allSettled(opened.map((worker) => worker.close()));
    await rm(directory, { recursive: true, force: true });
  }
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
  order = "1",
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
        read(ctx,table){return ctx.db.query('SELECT * FROM '+table+' ORDER BY ${order}')}}`,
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

it.each(["", ", WITHOUT ROWID"])(
  "applies a primary key's change to an equal one on every copy (STRICT%s)",
  async (option) => {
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
      `CREATE TABLE items(id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, value TEXT) STRICT${option};`,
      ["items"],
    );
  },
);

it("applies several changes to one row with a number key on every copy", async () => {
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save("INSERT INTO items VALUES(1,'x')", "UPDATE items SET value='y' WHERE id=1");
      await save("INSERT INTO items VALUES(2,'x')", "INSERT INTO items VALUES(3,'x')");
      await save("DELETE FROM items WHERE id=2", "INSERT INTO items VALUES(2,'again')");
      await save("INSERT OR REPLACE INTO items VALUES(3,'replaced')");
      expect(await rows()).toEqual({
        items: [
          { id: 1, value: "y" },
          { id: 2, value: "again" },
          { id: 3, value: "replaced" },
        ],
      });
      await reopen();
    },
    "CREATE TABLE items(id REAL PRIMARY KEY NOT NULL, value TEXT) STRICT;",
    ["items"],
  );
});

it.each(["apply", "applyBatch"] as const)(
  "still reads a number key's changes as SQLite recorded them (%s)",
  async (method) => {
    const schemaSql = "CREATE TABLE items(id REAL PRIMARY KEY NOT NULL, value TEXT) STRICT;";
    const db = new DatabaseSync(":memory:");
    db.exec(schemaSql);
    const recorded = [
      "INSERT INTO items VALUES(1,'x'); UPDATE items SET value='y' WHERE id=1;",
      "DELETE FROM items WHERE id=1; INSERT INTO items VALUES(1,'again');",
    ].map((sql) => {
      const session = db.createSession();
      db.exec(sql);
      const changeset = session.changeset();
      session.close();
      return changeset;
    });
    db.close();
    await fixture(async ({ open }) => {
      const copy = await open({ schemaSql, tables: ["items"] });
      let cursor = initial;
      const events = recorded.map((changeset) => {
        const change = event(
          { proposalId: "saved", changeset, changesetSha256: hash(changeset) } as PreparedOperation,
          cursor,
        );
        cursor = { revision: change.revision, digest: change.digest };
        return change;
      });
      if (method === "applyBatch") await copy.applyBatch(events);
      else for (const change of events) await copy.apply(change);
      const read = await copy.prepare({ ...operation(cursor), tables: ["items"], readOnly: true });
      expect(read.result).toEqual([{ id: 1, value: "again" }]);
    });
  },
);

const recorded = (schemaSql: string, before: string, change: string) => {
  using db = new DatabaseSync(":memory:");
  db.exec(schemaSql + before);
  const session = db.createSession();
  db.exec(change);
  return session.changeset();
};

it.each([
  [
    "an edit of a missing record",
    "TEXT COLLATE NOCASE",
    "'a'",
    "'b'",
    "UPDATE items SET value='new'",
  ],
  ["an added record that is there", "REAL", "2", "1", "INSERT INTO items VALUES(1,'new')"],
  [
    "a new key for a record that is different",
    "TEXT COLLATE NOCASE",
    "'a'",
    "'a'",
    "UPDATE items SET id='A',value='new'",
  ],
  ["a new key alone", "TEXT COLLATE NOCASE", "'a'", "'a'", "UPDATE items SET id='A'"],
  [
    "an edit of an equal key",
    "TEXT COLLATE NOCASE",
    "'a'",
    "'A'",
    "UPDATE items SET value='other'",
  ],
  ["a removal of an equal key", "TEXT COLLATE NOCASE", "'a'", "'A'", "DELETE FROM items"],
  [
    "a new key for an equal key",
    "TEXT COLLATE NOCASE",
    "'aa'",
    "'aA'",
    "UPDATE items SET id='AA',value='other'",
  ],
  [
    "an added record with an equal key",
    "TEXT COLLATE NOCASE",
    "'b'",
    "'a'",
    "INSERT INTO items VALUES('A','other')",
  ],
  ["a record put back", "REAL", "1", "1", "DELETE FROM items; INSERT INTO items VALUES(1,'new')"],
])(
  "refuses a saved change that conflicts with the copy's records: %s",
  async (_, type, there, copied, change) => {
    const schemaSql = `CREATE TABLE items(id ${type} PRIMARY KEY NOT NULL, value TEXT) STRICT;`;
    const saved = (changeset: Uint8Array, previous = initial) =>
      event(
        { proposalId: "saved", changeset, changesetSha256: hash(changeset) } as PreparedOperation,
        previous,
      );
    await fixture(async ({ open }) => {
      for (const method of ["apply", "applyBatch"] as const) {
        const copy = await open({ schemaSql, tables: ["items"] });
        const first = saved(recorded(schemaSql, "", `INSERT INTO items VALUES(${copied},'other')`));
        await copy.apply(first);
        const next = saved(
          recorded(schemaSql, `INSERT INTO items VALUES(${there},'first');`, change),
          { revision: first.revision, digest: first.digest },
        );
        await expect(
          method === "apply" ? copy.apply(next) : copy.applyBatch([next]),
        ).rejects.toMatchObject({ code: "invalid_changeset" });
      }
    });
  },
);

it("applies later changes to a key that went from 0 to -0.0 on every copy", async () => {
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save("INSERT INTO items VALUES(0.0,'a','x')");
      await save("UPDATE items SET id=-0.0,value='y'");
      await save("UPDATE items SET value='z'");
      await save("UPDATE items SET part='A'");
      expect(await rows()).toMatchObject({ items: [{ part: "A", value: "z" }] });
      await reopen();
    },
    `CREATE TABLE items(id ANY NOT NULL, part TEXT COLLATE NOCASE NOT NULL, value TEXT,
       PRIMARY KEY(id,part)) STRICT;`,
    ["items"],
  );
});

it("applies a new key whose text is not UTF-8 on every copy", async () => {
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save("INSERT INTO items VALUES(CAST(x'61ff' AS TEXT),'x')");
      await save("UPDATE items SET id=CAST(x'41ff' AS TEXT),value='y'");
      expect(await rows()).toMatchObject({ items: [{ value: "y" }] });
      await save("DELETE FROM items WHERE hex(id)='41FF'");
      expect(await rows()).toEqual({ items: [] });
      await reopen();
    },
    "CREATE TABLE items(id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL, value TEXT) STRICT;",
    ["items"],
  );
});

it("saves changes to a table with very many columns", async () => {
  const names = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`);
  const keys = names(256);
  await hostAndCopy(
    async ({ save, refused, rows }) => {
      await save(`INSERT INTO keys VALUES(${keys.map(() => 1)},'x')`);
      await save("UPDATE keys SET value='y'");
      expect(await rows()).toMatchObject({ keys: [{ value: "y" }] });
      expect(await refused("INSERT INTO wide(id) VALUES('a')", "UPDATE wide SET id='A'")).toBe(
        "saved",
      );
    },
    `CREATE TABLE keys(${keys.map((key, index) => `${key} ${index ? "INTEGER" : "REAL"} NOT NULL`)},
       value TEXT, PRIMARY KEY(${keys})) STRICT;
     CREATE TABLE wide(id TEXT COLLATE NOCASE PRIMARY KEY NOT NULL,
       ${names(1000).map((name) => `${name} TEXT`)}) STRICT;`,
    ["keys", "wide"],
  );
});

it("applies several changes to one row on every copy when a record holds text that is not UTF-8", async () => {
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save(
        "INSERT INTO notes VALUES('note',CAST(x'61ff' AS TEXT))",
        "INSERT INTO items VALUES(1,CAST(x'61ff' AS TEXT))",
        "UPDATE items SET value='y' WHERE id=1",
      );
      expect(await rows()).toMatchObject({ items: [{ id: 1, value: "y" }] });
      await reopen();
    },
    `CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL, value TEXT) STRICT;
     CREATE TABLE items(id REAL PRIMARY KEY NOT NULL, value TEXT) STRICT;`,
    ["notes", "items"],
  );
});

it("keeps records whose keys differ only for the primary key's own comparison", async () => {
  await hostAndCopy(
    async ({ save, rows, reopen }) => {
      await save("INSERT INTO items VALUES('a',1)");
      await save("INSERT INTO items VALUES('A',2)");
      expect(await rows()).toEqual({
        items: [
          { id: "A", value: 2 },
          { id: "a", value: 1 },
        ],
      });
      await reopen();
    },
    `CREATE TABLE items(id ANY COLLATE NOCASE NOT NULL, value ANY,
       PRIMARY KEY(id COLLATE BINARY)) STRICT, WITHOUT ROWID;`,
    ["items"],
    "id COLLATE BINARY",
  );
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

it("saves an action that catches a type error while an accepted record no longer meets a CHECK", async () => {
  const table = (check: string) =>
    `CREATE TABLE items(id INTEGER PRIMARY KEY, value INTEGER${check}) STRICT;`;
  using accepted = new DatabaseSync(":memory:");
  accepted.exec(table(""));
  const session = accepted.createSession();
  accepted.exec("INSERT INTO items VALUES(1,11)");
  const changeset = session.changeset();
  await fixture(async ({ open }) => {
    const worker = await open({ schemaSql: table(" CHECK(value < 10)") });
    const earlier = event({
      proposalId: "accepted",
      changeset,
      changesetSha256: hash(changeset),
    } as PreparedOperation);
    await worker.apply(earlier);
    const prepared = await worker.prepare({
      ...operation({ revision: earlier.revision, digest: earlier.digest }),
      source: `globalThis.operations={run(ctx){
        try{ctx.db.execute("INSERT INTO items VALUES(2,'text')")}catch{}
        return ctx.db.execute('INSERT INTO items VALUES(3,3)').changes}}`,
    });
    expect(prepared.result).toBe(1);
  });
});

it("saves a deferred link that holds, though SQLite refuses to commit it", async () => {
  await hostAndCopy(
    async ({ save, refused, rows, reopen }) => {
      // The link compares 1 with '1', which a foreign key counts as equal. SQLite misses that when a row links to itself.
      expect(await save("INSERT INTO nodes VALUES(1,'1',1)")).toEqual([1]);
      expect(await save("INSERT INTO nodes VALUES(2,'2',1)")).toEqual([1]);
      expect(await refused("INSERT INTO nodes VALUES(3,'3',9)")).toMatchObject({
        code: "relation_conflict",
      });
      expect(await rows()).toEqual({
        nodes: [
          { id: 1, key: "1", parent: 1 },
          { id: 2, key: "2", parent: 1 },
        ],
      });
      await reopen();
    },
    `CREATE TABLE nodes(id INTEGER PRIMARY KEY, key TEXT UNIQUE,
       parent INTEGER REFERENCES nodes(key) DEFERRABLE INITIALLY DEFERRED) STRICT;`,
    ["nodes"],
  );
});

it.each([
  ["a checkbox named n", "other", "n", "checkbox"],
  ["text named N", "other", "N", "text"],
  ["a number named n", "other", "n", "number"],
  ["a table named Positions", "Positions", "label", "text"],
] as const)("checks links to many records in %s", async (_, table, column, type) => {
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
        sqlName: table,
        primaryKey: "id",
        fields: [
          { ...key, fieldId: id(6) },
          {
            fieldId: id(7),
            name: "Label",
            sqlColumn: column,
            type,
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
      await save(
        `INSERT INTO ${table}(id,${column}) VALUES('a',0),('b',1),('c',NULL),('unlinked',0)`,
      );
      expect(
        await save(
          `INSERT INTO items(id,related) VALUES('one','["a","b","c"]')`,
          `INSERT INTO items(id,related) VALUES('none','[]')`,
          `INSERT INTO items(id,related) VALUES('two','["a","missing"]')`,
          `UPDATE items SET related='["missing","a"]' WHERE id='none'`,
          `DELETE FROM ${table} WHERE id='c'`,
          `UPDATE ${table} SET id='d' WHERE id='b'`,
          `DELETE FROM ${table} WHERE id='unlinked'`,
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
    ["items", table],
  );
});
