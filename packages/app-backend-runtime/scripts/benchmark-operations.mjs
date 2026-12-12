import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPersistentAppBackend } from "../dist/persistent.mjs";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const schemaSql = `
  CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT, embedding ANY) STRICT;
  CREATE TABLE archive(id INTEGER PRIMARY KEY, title TEXT, visits INTEGER) STRICT;
`;
const source = `globalThis.operations = {
  get(ctx,id) { return ctx.db.query("SELECT title FROM docs WHERE id=?", [id])[0].title; },
  text(ctx,n) { return ctx.search.fts("docs", "topic"+n); },
  archive(ctx,n) { return ctx.search.fts("archive", "topic"+n); },
  vector(ctx,v) { return ctx.search.vector("docs", "embedding", v); },
  read(ctx, expected) {
    let total = 0;
    for (let i = 1; i <= 1000; i++) {
      const row = ctx.db.query("SELECT id, visits FROM archive WHERE id=?", [i])[0];
      if (row.id !== i || row.visits !== expected) throw new Error("Wrong archive row");
      total += row.id;
    }
    return total;
  },
  write(ctx) {
    let total = 0;
    for (let i = 1; i <= 1000; i++)
      total += ctx.db.execute("UPDATE archive SET visits=visits+1 WHERE id=?", [i]).changes;
    return total;
  },
}`;
const docs = 4096,
  archive = 49152,
  dimensions = 384,
  topics = 64;
const vector = (n) => Array.from({ length: dimensions }, (_, i) => Number(i === n));
function seed(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(schemaSql + "BEGIN");
    const insert = db.prepare("INSERT INTO docs VALUES(?,?,?)");
    const embeddings = Array.from({ length: topics }, (_, i) => JSON.stringify(vector(i)));
    for (let i = 1; i <= docs; i++) insert.run(i, "topic" + (i % topics), embeddings[i % topics]);
    db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${archive})
      INSERT INTO archive SELECT x, 'topic'||(x%${topics})||' archived project notes '||x, 0 FROM n;
      COMMIT`);
  } finally {
    db.close();
  }
}

const samples = new Map();
function record(name, value) {
  if (!samples.has(name)) samples.set(name, []);
  samples.get(name).push(value);
}
async function run(directory, checkpointPath) {
  await mkdir(directory);
  let cursor = { revision: 0, digest: hash("initial") };
  const start = performance.now();
  const worker = await openPersistentAppBackend({
    directory,
    checkpointPath,
    schemaSql,
    tables: ["docs", "archive"],
    cursor,
    scope: {
      workspaceId: "bench",
      datasetId: "search",
      hostEpoch: "one",
      approvedRevisionHash: hash(source),
    },
  });
  record("open", performance.now() - start);
  let sequence = 0;
  async function invoke(operation, input, label = operation) {
    const request = {
      operation,
      source,
      input,
      expected: cursor,
      nowMs: 1,
      requestId: String(++sequence),
      caller: { kind: "owner" },
      readOnly: operation !== "write",
      ...(["read", "write"].includes(operation) ? { profile: "bulk" } : {}),
    };
    const before = performance.now();
    const result = await worker.prepare(request);
    if (operation === "write") {
      cursor = await worker.finalize({
        proposalId: result.proposalId,
        previousDigest: cursor.digest,
        revision: cursor.revision + 1,
        digest: hash(cursor.digest + result.changesetSha256),
        changesetSha256: result.changesetSha256,
      });
    }
    record(label, performance.now() - before);
    return result.result;
  }
  try {
    assert.equal(await invoke("get", 1, "firstGet"), "topic1");
    for (let i = 1; i <= 40; i++) assert.equal(await invoke("get", i), "topic" + i);
    for (const name of ["text", "vector", "archive"]) {
      for (let i = 0; i <= 40; i++) {
        const n = i + 1;
        const hits = await invoke(
          name,
          name === "vector" ? vector(n) : n,
          i ? name : "first-" + name,
        );
        assert.deepEqual(
          hits.map((hit) => hit.id),
          Array.from({ length: 20 }, (_, k) => n + k * topics),
        );
        assert.ok(hits.every((hit) => (name === "vector" ? hit.score === 1 : hit.score > 0)));
        if (!i && name === "text")
          record("textIndexBytes", (await stat(join(directory, "search.sqlite"))).size);
      }
    }
    assert.equal(await invoke("read", 0, "firstBulk"), 500500);
    for (let i = 1; i <= 10; i++) {
      assert.equal(await invoke("write", null), 1000);
      assert.equal(await invoke("read", i), 500500);
    }
  } finally {
    await worker.close();
  }
}

const root = await mkdtemp(join(tmpdir(), "dohc-operations-"));
try {
  const checkpoint = join(root, "seed.sqlite");
  seed(checkpoint);
  const workers = 5;
  for (let i = 0; i < workers; i++) await run(join(root, String(i)), checkpoint);
  const results = {};
  for (const [name, values] of samples) {
    values.sort((a, b) => a - b);
    const percentile = (p) => values[Math.ceil(p * values.length) - 1];
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    results[name] =
      name === "textIndexBytes"
        ? percentile(0.5)
        : {
            count: values.length,
            p50Ms: percentile(0.5),
            ...(values.length > workers
              ? { p95Ms: percentile(0.95), callsPerSecond: 1000 / mean }
              : { maxMs: values.at(-1) }),
          };
  }
  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        cpu: cpus()[0].model,
        docs,
        archive,
        dimensions,
        workers,
        results,
      },
      null,
      2,
    ),
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
}
