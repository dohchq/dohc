import { mkdtemp, mkdir, open as openFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openPersistentAppBackend } from "./persistent.ts";
import type {
  PersistentAppBackend,
  PersistentOpenInput,
  PersistentPrepareInput,
  PreparedOperation,
} from "./persistent.ts";
import { ftsQuery } from "./search-sidecar.ts";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const initial = { revision: 0, digest: hash("initial") };
const scope = {
  workspaceId: "workspace",
  datasetId: "dataset",
  hostEpoch: "epoch-1",
  approvedRevisionHash: hash("approved"),
};
const schemaSql =
  "CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT NOT NULL, secret TEXT, n INTEGER);" +
  "CREATE TABLE tags(name TEXT NOT NULL PRIMARY KEY COLLATE NOCASE, note text);" +
  "CREATE TABLE places(at REAL NOT NULL PRIMARY KEY, name TEXT, label TEXT AS ('near ' || name));";
const source = `globalThis.operations={
  write(ctx,input){ for (const [sql,params] of input.statements) ctx.db.execute(sql,params); return null; },
  search(ctx,input){ return ctx.search.fts(input.table,input.query,input.options); },
  fallback(ctx,input){ try { return ctx.search.fts(input.table,input.query); } catch (error) { return 'caught: '+error.message+' '+ctx.db.query('SELECT count(*) AS n FROM items')[0].n; } },
}`;

type Cursor = { revision: number; digest: string };
function event(prepared: PreparedOperation, previous: Cursor) {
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
  run: (
    open: (input?: Partial<PersistentOpenInput>) => Promise<PersistentAppBackend>,
    root: string,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "dohc-search-test-"));
  const workers: PersistentAppBackend[] = [];
  let sequence = 0;
  try {
    await run(async (input = {}) => {
      const directory = join(root, String(++sequence));
      await mkdir(directory);
      const worker = await openPersistentAppBackend({
        directory,
        schemaSql,
        tables: ["items", "tags", "places"],
        scope,
        cursor: initial,
        ...input,
      });
      workers.push(worker);
      return worker;
    }, root);
  } finally {
    await Promise.all(workers.map((worker) => worker.close().catch(() => {})));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
}

function session(worker: PersistentAppBackend, start: Cursor = initial) {
  let cursor = start;
  const base = (input: Partial<PersistentPrepareInput>): PersistentPrepareInput => ({
    source,
    operation: "search",
    input: {},
    caller: { kind: "owner" },
    nowMs: 1,
    requestId: "request",
    expected: cursor,
    ...input,
  });
  return {
    get cursor() {
      return cursor;
    },
    async write(statements: [string, unknown[]][]) {
      const prepared = await worker.prepare(
        base({ operation: "write", input: { statements } as never }),
      );
      const next = event(prepared, cursor);
      cursor = await worker.finalize(next);
      return next;
    },
    async search(
      table: string,
      query: string,
      options?: unknown,
      extra: Partial<PersistentPrepareInput> = {},
    ) {
      const prepared = await worker.prepare(
        base({
          readOnly: true,
          input: { table, query, ...(options === undefined ? {} : { options }) } as never,
          ...extra,
        }),
      );
      return prepared.result as { id: string | number; score: number }[];
    },
    prepare: (input: Partial<PersistentPrepareInput>) => worker.prepare(base(input)),
  };
}

const ids = (hits: { id: string | number }[]) => hits.map((hit) => hit.id);

describe("ctx.search.fts", () => {
  it("ranks matches, folds case and accents, and keeps up with later commits", async () => {
    await fixture(async (open) => {
      const worker = await open();
      const s = session(worker);
      await s.write([
        ["INSERT INTO items VALUES(?,?,?,?)", [1, "Café crème recipe", "cafe", 1]],
        ["INSERT INTO items VALUES(?,?,?,?)", [2, "Tea notes", null, 2]],
        ["INSERT INTO items VALUES(?,?,?,?)", [3, "cafe cafe cafe", null, 3]],
      ]);
      expect(ids(await s.search("items", "CAFE"))).toEqual([3, 1]);
      expect(ids(await s.search("items", "caf", { prefix: true }))).toEqual([3, 1]);
      expect(ids(await s.search("items", "caf"))).toEqual([]);
      // Commits after the build reach the index at the next search.
      await s.write([
        ["UPDATE items SET title=? WHERE id=?", ["plain", 3]],
        ["DELETE FROM items WHERE id=?", [1]],
        ["INSERT INTO items VALUES(?,?,?,?)", [4, "new café", null, 4]],
        ["INSERT INTO tags VALUES(?,?)", ["coffee", "café"]],
      ]);
      await s.write([]);
      expect(ids(await s.search("tags", "cafe"))).toEqual(["coffee"]);
      expect(ids(await s.search("items", "cafe"))).toEqual([4]);
      const [hit] = await s.search("items", "cafe");
      expect(hit!.score).toBeGreaterThan(0);
    });
  });

  it("matches only the columns an operation names", async () => {
    await fixture(async (open) => {
      const s = session(await open());
      await s.write([
        ["INSERT INTO items VALUES(?,?,?,?)", [1, "public", "hidden word", 1]],
        ["INSERT INTO items VALUES(?,?,?,?)", [2, "word in title", null, 2]],
      ]);
      expect(ids(await s.search("items", "word")).sort()).toEqual([1, 2]);
      expect(ids(await s.search("items", "word", { columns: ["title"] }))).toEqual([2]);
      expect(ids(await s.search("items", "hidden", { columns: ["TITLE", "title"] }))).toEqual([]);
    });
  });

  it("indexes generated text columns and records with decimal keys", async () => {
    await fixture(async (open) => {
      const s = session(await open());
      await s.write([["INSERT INTO places(at,name) VALUES(?,?)", [1.5, "harbour"]]]);
      expect(ids(await s.search("places", "near", { columns: ["label"] }))).toEqual([1.5]);
    });
  });

  it("orders equal scores by record ID and keeps a NOCASE key's records", async () => {
    await fixture(async (open, root) => {
      const s = session(await open());
      await s.write([
        ["INSERT INTO tags VALUES(?,?)", ["beta", "same"]],
        ["INSERT INTO tags VALUES(?,?)", ["Alpha", "same"]],
      ]);
      expect(ids(await s.search("tags", "same"))).toEqual(["Alpha", "beta"]);
      await s.write([["UPDATE tags SET note=? WHERE name=?", ["other", "ALPHA"]]]);
      expect(ids(await s.search("tags", "same"))).toEqual(["beta"]);
      expect(ids(await s.search("tags", "other"))).toEqual(["Alpha"]);
      // A key whose case changes across commits keeps one indexed record, and catches up:
      // a rebuild would replace the index file. Holding it open keeps its inode from reuse.
      const file = join(root, "1", "search.sqlite");
      const held = await openFile(file);
      const built = (await held.stat({ bigint: true })).ino;
      const index = async () => (await stat(file, { bigint: true })).ino;
      await s.write([["DELETE FROM tags WHERE name=?", ["Alpha"]]]);
      await s.write([["INSERT INTO tags VALUES(?,?)", ["ALPHA", "v2"]]]);
      await s.write([["DELETE FROM tags WHERE name=?", ["ALPHA"]]]);
      await s.write([["INSERT INTO tags VALUES(?,?)", ["Alpha", "v3"]]]);
      expect(ids(await s.search("tags", "v3"))).toEqual(["Alpha"]);
      expect(await index()).toBe(built);
      // SQLite records a key's case change in one commit as an update the decoder refuses,
      // so this one rebuilds.
      await s.write([["UPDATE tags SET name=?, note=? WHERE name=?", ["ALPHA", "v4", "Alpha"]]]);
      expect(ids(await s.search("tags", "v4"))).toEqual(["ALPHA"]);
      expect(ids(await s.search("tags", "v3"))).toEqual([]);
      expect(await index()).not.toBe(built);
      await held.close();
    });
  });

  it("follows replayed commits and leaves the index out of checkpoints", async () => {
    await fixture(async (open, root) => {
      const writer = await open();
      const s = session(writer);
      const first = await s.write([
        ["INSERT INTO items VALUES(?,?,?,?)", [1, "first apple", null, 1]],
      ]);
      const checkpoint = await writer.snapshot(join(root, "checkpoint.sqlite"));
      expect(ids(await s.search("items", "apple"))).toEqual([1]);
      const second = await s.write([
        ["INSERT INTO items VALUES(?,?,?,?)", [2, "second apple", null, 2]],
      ]);
      const third = await s.write([["DELETE FROM items WHERE id=?", [1]]]);
      const copy = new DatabaseSync(checkpoint.path, { readOnly: true });
      expect(copy.prepare("SELECT name FROM sqlite_schema WHERE name LIKE '%fts%'").all()).toEqual(
        [],
      );
      copy.close();
      expect(first.revision).toBe(1);

      const replica = await open({ checkpointPath: checkpoint.path, cursor: checkpoint.cursor });
      const r = session(replica, checkpoint.cursor);
      expect(ids(await r.search("items", "apple"))).toEqual([1]);
      await replica.applyBatch([second]);
      await replica.apply(third);
      const replayed = session(replica, { revision: 3, digest: third.digest });
      expect(ids(await replayed.search("items", "apple"))).toEqual([2]);
    });
  });

  it("refuses what it cannot serve, and an operation can catch the refusal", async () => {
    await fixture(async (open) => {
      const worker = await open();
      const s = session(worker);
      await s.write([["INSERT INTO items VALUES(?,?,?,?)", [1, "x", null, 1]]]);
      const refusal = (promise: Promise<unknown>) =>
        promise.then(
          () => null,
          (error) => error.refusal,
        );
      expect(
        await refusal(
          s.prepare({ operation: "search", input: { table: "items", query: "x" } as never }),
        ),
      ).toMatchObject({ code: "search_unavailable" });
      expect(await refusal(s.search("items", "x", undefined, { tables: ["tags"] }))).toMatchObject({
        code: "invalid_input",
        message: expect.stringContaining("isn't one of the tables"),
      });
      for (const options of [
        { column: ["title"] },
        { columns: [] },
        { columns: ["n"] },
        { limit: 101 },
        { prefix: 1 },
      ])
        expect(await refusal(s.search("items", "x", options))).toMatchObject({
          code: "invalid_input",
        });
      expect(await refusal(s.search("items", "a\0b"))).toMatchObject({ code: "invalid_input" });
      expect(await refusal(s.search("items", "x ".repeat(17)))).toMatchObject({
        code: "invalid_input",
      });
      expect(await s.search("items", "   ")).toEqual([]);
      const caught = await s.prepare({
        operation: "fallback",
        readOnly: true,
        input: { table: "nope", query: "x" } as never,
      });
      expect(caught.result).toMatch(/^caught: /);
      expect(caught.metrics?.statementCount).toBe(2);
    });
  });

  it("drops an index that fails and keeps refusing until the worker closes", async () => {
    await fixture(async (open, root) => {
      const s = session(await open({ databaseBytes: 48 * 1024 }));
      await s.write([
        [
          "WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<999) INSERT INTO items SELECT x, 'w'||x, NULL, x FROM n",
          [],
        ],
      ]);
      // The tags index fits on its own. Adding the items index exceeds the shared 96 KiB limit.
      expect(await s.search("tags", "w1")).toEqual([]);
      const fallback = {
        operation: "fallback",
        readOnly: true,
        input: { table: "items", query: "w1" } as never,
      };
      const first = await s.prepare(fallback);
      expect(first.result).toMatch(/^caught: Search index .*limit.* 1000$/);
      expect(await readdir(join(root, "1"))).not.toContain("search.sqlite");
      // Search stays unavailable until the worker closes; the records are untouched.
      expect((await s.prepare(fallback)).result).toBe(first.result);
    });
  });

  it("reads no user text as FTS5 syntax", async () => {
    await fixture(async (open) => {
      const s = session(await open());
      await s.write([["INSERT INTO items VALUES(?,?,?,?)", [1, 'say "hi" AND NEAR', null, 1]]]);
      for (const query of [
        '"',
        '""',
        "*",
        "AND",
        "OR NOT",
        "NEAR(a b)",
        "{title}: hi",
        "^hi",
        "-hi",
        "hi:",
        "(",
        "a)",
        "c0 : x",
        "'",
        '"hi" AND',
      ])
        for (const prefix of [false, true])
          await expect(s.search("items", query, { prefix })).resolves.toBeInstanceOf(Array);
      expect(ids(await s.search("items", '"hi"'))).toEqual([1]);
      expect(ftsQuery('a "b', [0, 2], true)).toBe('{c0 c2} : ("a"* """b"*)');
    });
  });

  it("builds a large index outside the operation's own time and CPU budget", async () => {
    await fixture(async (open, root) => {
      // A new worker's first operation spends about 100 ms of CPU starting up, more on a slow
      // runner, so an empty write takes that. Building 200,000 records takes over twice the budget.
      const worker = await open({ limits: { cpuBudgetMs: 600, evaluationMs: 1000 } });
      const s = session(worker);
      await s.write([]);
      for (let from = 0; from < 200_000; from += 10_000)
        await s.write([
          [
            "WITH RECURSIVE n(x) AS (VALUES(?1 + 1) UNION ALL SELECT x+1 FROM n WHERE x<?1 + 10000) INSERT INTO items SELECT x, 'word'||(x%997)||' alpha bravo charlie delta echo '||x, 'foxtrot golf hotel india juliet kilo lima', x FROM n",
            [from],
          ],
        ]);
      expect(ids(await s.search("items", "word5", { limit: 3 }))).toEqual([5, 1002, 1999]);
      const files = await readdir(join(root, "1"));
      expect(files).toContain("search.sqlite");
    });
  }, 60_000);
});

describe("ctx.search.vector and ctx.search.hybrid", () => {
  // The generated schema's vector column: STRICT ANY holding a JSON array.
  const vectorSchema =
    "CREATE TABLE docs(id TEXT NOT NULL PRIMARY KEY COLLATE NOCASE, body TEXT, emb ANY CHECK (emb IS NULL OR (typeof(emb)='text' AND json_valid(emb) AND json_type(emb)='array' AND json_array_length(emb)=3))) STRICT;" +
    "CREATE TABLE plain(id INTEGER PRIMARY KEY, emb ANY);";
  const vectorSource = `globalThis.operations={
    write(ctx,input){ for (const [sql,params] of input.statements) ctx.db.execute(sql,params); return null; },
    vector(ctx,input){ return ctx.search.vector(input.table,input.column,input.vector,input.options); },
    hybrid(ctx,input){ return ctx.search.hybrid(input.table,input.options); },
    fts(ctx,input){ return ctx.search.fts(input.table,input.query); },
    caught(ctx,input){ try { return ctx.search.vector(input.table,input.column,input.vector); } catch (error) { return 'caught: '+error.message; } },
  }`;
  const doc = (id: string, body: string, emb: number[] | string | null) =>
    [
      "INSERT INTO docs VALUES(?,?,?)",
      [id, body, emb === null || typeof emb === "string" ? emb : JSON.stringify(emb)],
    ] as [string, unknown[]];
  async function vectorSession(
    open: (input?: Partial<PersistentOpenInput>) => Promise<PersistentAppBackend>,
  ) {
    const worker = await open({ schemaSql: vectorSchema, tables: ["docs", "plain"] });
    const s = session(worker);
    const run = async (operation: string, input: unknown) =>
      (await s.prepare({ source: vectorSource, operation, readOnly: true, input: input as never }))
        .result as { id: string | number; score: number }[] | string;
    const write = (statements: [string, unknown[]][]) => s.write(statements);
    return { s, worker, run, write };
  }

  it("ranks by cosine, skips values that aren't vectors, and keeps up with later commits", async () => {
    await fixture(async (open) => {
      const { run, write } = await vectorSession(open);
      await write([
        doc("a", "alpha", [1, 0, 0]),
        doc("b", "bravo", [0.9, 0.1, 0]),
        doc("c", "charlie", [0, 1, 0]),
        doc("z", "zero", [0, 0, 0]),
        doc("n", "none", null),
        ["INSERT INTO plain VALUES(?,?)", [1, "not json"]],
      ]);
      expect(
        ids((await run("vector", { table: "docs", column: "emb", vector: [2, 0, 0] })) as never),
      ).toEqual(["a", "b", "c"]);
      const [top] = (await run("vector", {
        table: "docs",
        column: "EMB",
        vector: [1, 0, 0],
        options: { limit: 1 },
      })) as { score: number }[];
      expect(top!.score).toBeCloseTo(1);
      // A vector column is not text, so full-text search never reads its digits.
      expect(await run("fts", { table: "docs", query: "0" })).toEqual([]);
      // Commits after the build reach the slab at the next search: an update, a delete, an insert, and a key's case change.
      await write([
        ["UPDATE docs SET emb=? WHERE id=?", [JSON.stringify([0, 0, 1]), "a"]],
        ["DELETE FROM docs WHERE id=?", ["b"]],
        doc("d", "delta", [1, 0.2, 0]),
      ]);
      await write([["DELETE FROM docs WHERE id=?", ["c"]]]);
      await write([doc("C", "charlie again", [0, 1, 0])]);
      expect(
        ids((await run("vector", { table: "docs", column: "emb", vector: [1, 0, 0] })) as never),
      ).toEqual(["d", "C", "a"]);
    });
  });

  it("fuses full-text and vector ranks, and refuses what it cannot serve", async () => {
    await fixture(async (open) => {
      const { s, run, write } = await vectorSession(open);
      await write([
        doc("a", "harbour lights", [0, 1, 0]),
        doc("b", "harbour", [1, 0, 0]),
        doc("c", "meadow", [0.95, 0.05, 0]),
      ]);
      // b is first in both lists, c only in the vector list, a only in the text list.
      const fused = (await run("hybrid", {
        table: "docs",
        options: { query: "harbour", column: "emb", vector: [1, 0, 0], limit: 3 },
      })) as { id: string; score: number }[];
      expect(ids(fused)).toEqual(["b", "a", "c"]);
      expect(fused[0]!.score).toBeCloseTo(2 / 61);
      expect(await run("caught", { table: "docs", column: "emb", vector: [1, 0] })).toBe(
        'caught: "emb" holds vectors of 3 numbers. This one has 2.',
      );
      expect(await run("caught", { table: "docs", column: "body", vector: [1, 0, 0] })).toBe(
        `caught: "body" isn't a vector column ctx.search.vector can search in "docs".`,
      );
      expect(await run("caught", { table: "docs", column: "emb", vector: [0, 0, 0] })).toBe(
        "caught: A search vector holds finite numbers, and not only zeros.",
      );
      expect(
        await run("caught", { table: "docs", column: "emb", vector: Array(4097).fill(1) }),
      ).toBe("caught: A search vector has at most 4096 numbers. This one has 4097.");
      await expect(
        run("hybrid", { table: "docs", options: { query: "harbour", vector: [1, 0, 0] } }),
      ).rejects.toThrow("ctx.search.hybrid takes query, column, and vector.");
      const ungranted = await s.prepare({
        source: vectorSource,
        operation: "caught",
        readOnly: true,
        tables: ["plain"],
        input: { table: "docs", column: "emb", vector: [1, 0, 0] } as never,
      });
      expect(ungranted.result).toBe(
        `caught: ctx.search can't search "docs": it isn't one of the tables this operation can use.`,
      );
      // A column with no vectors has nothing to rank.
      expect(await run("vector", { table: "plain", column: "emb", vector: [1] })).toEqual([]);
      await expect(run("fts", { table: "plain", query: "x" })).rejects.toThrow(
        /has no text columns to search/,
      );
    });
  });
});
