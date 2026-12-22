import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPersistentAppBackend } from "../dist/persistent.mjs";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const schemaSql = `
  CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT, embedding ANY) STRICT;
  CREATE TABLE archive(id INTEGER PRIMARY KEY, title TEXT, visits INTEGER) STRICT;
`;

function readOp(ctx, expected) {
  let total = 0;
  for (let i = 1; i <= 1000; i++) {
    const row = ctx.db.query("SELECT id, visits FROM archive WHERE id=?", [i])[0];
    if (row.id !== i || row.visits !== expected) throw new Error("Wrong archive row");
    total += row.id;
  }
  return total;
}

function computePureOp(_ctx, count) {
  let state = 2463534242;
  const groups = Object.create(null);
  const weights = [1.35, 0.9, 1.15, 0.75, 1.45, 1.05];
  let totalScore = 0;
  let highCount = 0;
  for (let i = 1; i <= count; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const topic = "topic" + (i % 64);
    const region = "region" + (state & 7);
    const tier = ((state >>> 3) % 4) + 1;
    const raw =
      topic +
      "|" +
      region +
      "|tier" +
      tier +
      "|item-" +
      i +
      "-" +
      ((state >>> 8) & 1023) +
      "-notes";
    const parts = raw.split("|");
    const parsedTopic = parts[0];
    const parsedRegion = parts[1];
    const parsedTier = Number(parts[2].slice(4));
    const slugTokens = parts[3].split("-");
    let tokenHash = 0;
    for (let j = 0; j < slugTokens.length; j++) {
      const token = slugTokens[j];
      for (let k = 0; k < token.length; k++) {
        tokenHash = (Math.imul(tokenHash, 31) + token.charCodeAt(k)) & 0x7fffffff;
      }
    }
    const base = ((state >>> 12) % 1000) + 1;
    const effort = ((state >>> 22) % 50) + 1;
    const urgency = ((i * 37 + tokenHash) % 100) + 1;
    let signalSum = 0;
    let signalSq = 0;
    for (let f = 0; f < weights.length; f++) {
      const factor = (((state >>> (f * 3)) ^ (tokenHash + i * (f + 5))) & 255) + 1;
      const weighted = factor * weights[f];
      signalSum += weighted;
      signalSq += weighted * weighted;
    }
    const signalRms = Math.sqrt(signalSq / weights.length);
    const score = Math.round(
      ((base * parsedTier * 1.15 +
        urgency * 4.5 +
        signalSum * 0.65 +
        signalRms * 1.2 +
        parsedRegion.length * 12) /
        Math.sqrt(effort + 1)) *
        100,
    );
    const priority = score >= 60000 ? "high" : score >= 30000 ? "medium" : "low";
    totalScore += score;
    if (priority === "high") highCount += 1;
    let group = groups[parsedTopic];
    if (!group) {
      group = {
        topic: parsedTopic,
        count: 0,
        totalScore: 0,
        maxScore: score,
        minScore: score,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        checksum: 0,
        scores: [],
      };
      groups[parsedTopic] = group;
    }
    group.count += 1;
    group.totalScore += score;
    if (score > group.maxScore) group.maxScore = score;
    if (score < group.minScore) group.minScore = score;
    if (priority === "high") group.highCount += 1;
    else if (priority === "medium") group.mediumCount += 1;
    else group.lowCount += 1;
    group.checksum = (group.checksum + (tokenHash & 65535)) & 0x7fffffff;
    group.scores.push(score);
  }
  const summary = [];
  const keys = Object.keys(groups);
  for (let i = 0; i < keys.length; i++) {
    const g = groups[keys[i]];
    g.scores.sort((a, b) => a - b);
    const avgScore = Math.round(g.totalScore / g.count);
    let sqDiffSum = 0;
    for (let j = 0; j < g.scores.length; j++) {
      const diff = g.scores[j] - avgScore;
      sqDiffSum += diff * diff;
    }
    summary.push({
      topic: g.topic,
      count: g.count,
      totalScore: g.totalScore,
      avgScore,
      stdDevScore: Math.round(Math.sqrt(sqDiffSum / g.count)),
      medianScore: g.scores[g.scores.length >> 1],
      p90Score: g.scores[Math.floor((g.scores.length - 1) * 0.9)],
      maxScore: g.maxScore,
      minScore: g.minScore,
      highCount: g.highCount,
      mediumCount: g.mediumCount,
      lowCount: g.lowCount,
      checksum: g.checksum,
    });
  }
  summary.sort(
    (a, b) => b.totalScore - a.totalScore || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0),
  );
  return {
    processed: count,
    groupCount: summary.length,
    totalScore,
    highCount,
    top: summary.slice(0, 20),
  };
}

function queryAndComputeOp(ctx, limit) {
  const rows = ctx.db.query("SELECT id, title, visits FROM archive WHERE id <= ?", [limit]);
  const groups = Object.create(null);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const tokens = row.title.split(" ");
    const topic = tokens[0];
    let tokenWeight = 0;
    for (let j = 0; j < tokens.length; j++) {
      const token = tokens[j];
      tokenWeight += token.length * (j + 1) + token.charCodeAt(0);
    }
    const recency = Math.sqrt(row.id);
    const score = Math.round(
      (((row.visits + 1) * 120 + tokenWeight * 3.5) / (1 + recency * 0.05)) * 100,
    );
    let group = groups[topic];
    if (!group) {
      group = {
        topic,
        count: 0,
        totalVisits: 0,
        activeCount: 0,
        totalScore: 0,
        maxScore: score,
        topRowId: row.id,
        scores: [],
      };
      groups[topic] = group;
    }
    group.count += 1;
    group.totalVisits += row.visits;
    if (row.visits > 0) group.activeCount += 1;
    group.totalScore += score;
    group.scores.push(score);
    if (score > group.maxScore || (score === group.maxScore && row.id < group.topRowId)) {
      group.maxScore = score;
      group.topRowId = row.id;
    }
  }
  const summary = [];
  const keys = Object.keys(groups);
  for (let i = 0; i < keys.length; i++) {
    const g = groups[keys[i]];
    g.scores.sort((a, b) => a - b);
    summary.push({
      topic: g.topic,
      count: g.count,
      totalVisits: g.totalVisits,
      activeCount: g.activeCount,
      totalScore: g.totalScore,
      avgScore: Math.round(g.totalScore / g.count),
      medianScore: g.scores[g.scores.length >> 1],
      maxScore: g.maxScore,
      topRowId: g.topRowId,
    });
  }
  summary.sort(
    (a, b) => b.totalScore - a.totalScore || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0),
  );
  return summary.slice(0, 20);
}

const source = `globalThis.operations = {
  get(ctx,id) { return ctx.db.query("SELECT title FROM docs WHERE id=?", [id])[0].title; },
  text(ctx,n) { return ctx.search.fts("docs", "topic"+n); },
  archive(ctx,n) { return ctx.search.fts("archive", "topic"+n); },
  vector(ctx,v) { return ctx.search.vector("docs", "embedding", v); },
  read: ${readOp.toString()},
  write(ctx) {
    let total = 0;
    for (let i = 1; i <= 1000; i++)
      total += ctx.db.execute("UPDATE archive SET visits=visits+1 WHERE id=?", [i]).changes;
    return total;
  },
  computePure: ${computePureOp.toString()},
  queryAndCompute: ${queryAndComputeOp.toString()},
}`;
const docs = 4096,
  archive = 49152,
  dimensions = 384,
  topics = 64,
  computeRecords = 2000,
  computeIterations = 20;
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

function createV8Context(db) {
  const statements = new Map();
  return {
    db: {
      query(sql, params = []) {
        let statement = statements.get(sql);
        if (!statement) {
          statement = db.prepare(sql);
          statements.set(sql, statement);
        }
        return statement.all(...params);
      },
    },
  };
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
      ...(["read", "write", "queryAndCompute"].includes(operation) ? { profile: "bulk" } : {}),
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
  let expectedRead;
  let expectedQueryAndCompute;
  let expectedComputePure;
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
    expectedComputePure = await invoke("computePure", computeRecords, "first-computePure");
    assert.equal(expectedComputePure.processed, computeRecords);
    assert.equal(expectedComputePure.top.length, 20);
    for (let i = 0; i < computeIterations; i++) {
      assert.deepEqual(await invoke("computePure", computeRecords), expectedComputePure);
    }
    assert.equal(await invoke("read", 0, "firstBulk"), 500500);
    for (let i = 1; i <= 10; i++) {
      assert.equal(await invoke("write", null), 1000);
      expectedRead = await invoke("read", i);
      assert.equal(expectedRead, 500500);
    }
    assert.equal(await invoke("read", 10, "first-readCompare"), expectedRead);
    for (let i = 0; i < 10; i++) {
      assert.equal(await invoke("read", 10, "readCompare"), expectedRead);
    }
    expectedQueryAndCompute = await invoke(
      "queryAndCompute",
      computeRecords,
      "first-queryAndCompute",
    );
    assert.equal(expectedQueryAndCompute.length, 20);
    for (let i = 0; i < computeIterations; i++) {
      assert.deepEqual(await invoke("queryAndCompute", computeRecords), expectedQueryAndCompute);
    }
  } finally {
    await worker.close();
  }

  // Native Node V8 comparisons against the exact same JS functions and final SQLite DB state.
  // SQL workloads wrap each call in one read transaction to match persistent-child.ts.
  const v8Db = new DatabaseSync(join(directory, "app.sqlite"));
  try {
    v8Db.exec("PRAGMA temp_store=MEMORY; PRAGMA query_only=ON;");
    const v8Ctx = createV8Context(v8Db);
    function invokeV8(fn, input, label, { transaction = false } = {}) {
      const before = performance.now();
      let result;
      if (transaction) {
        v8Db.exec("BEGIN");
        try {
          result = fn(v8Ctx, input);
        } finally {
          v8Db.exec("ROLLBACK");
        }
      } else {
        result = fn(v8Ctx, input);
      }
      record(label, performance.now() - before);
      return result;
    }
    assert.deepEqual(
      invokeV8(computePureOp, computeRecords, "first-computePureV8"),
      expectedComputePure,
    );
    for (let i = 0; i < computeIterations; i++) {
      assert.deepEqual(
        invokeV8(computePureOp, computeRecords, "computePureV8"),
        expectedComputePure,
      );
    }
    assert.deepEqual(
      invokeV8(queryAndComputeOp, computeRecords, "first-queryAndComputeV8", {
        transaction: true,
      }),
      expectedQueryAndCompute,
    );
    for (let i = 0; i < computeIterations; i++) {
      assert.deepEqual(
        invokeV8(queryAndComputeOp, computeRecords, "queryAndComputeV8", { transaction: true }),
        expectedQueryAndCompute,
      );
    }
    assert.deepEqual(
      invokeV8(readOp, 10, "first-readCompareV8", { transaction: true }),
      expectedRead,
    );
    for (let i = 0; i < 10; i++) {
      assert.deepEqual(invokeV8(readOp, 10, "readCompareV8", { transaction: true }), expectedRead);
    }
  } finally {
    v8Db.close();
  }
}

const root = await mkdtemp(join(await realpath(tmpdir()), "dohc-operations-"));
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
  const compare = (quickjsKey, v8Key) => {
    const quickjs = results[quickjsKey];
    const v8 = results[v8Key];
    return {
      quickjsP50Ms: quickjs.p50Ms,
      v8P50Ms: v8.p50Ms,
      quickjsP95Ms: quickjs.p95Ms,
      v8P95Ms: v8.p95Ms,
      slowdownP50: quickjs.p50Ms / v8.p50Ms,
      slowdownP95: quickjs.p95Ms / v8.p95Ms,
      quickjsCallsPerSecond: quickjs.callsPerSecond,
      v8CallsPerSecond: v8.callsPerSecond,
    };
  };
  const v8Comparison = {
    computePure: compare("computePure", "computePureV8"),
    queryAndCompute: compare("queryAndCompute", "queryAndComputeV8"),
    read: compare("readCompare", "readCompareV8"),
  };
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
        v8Comparison,
      },
      null,
      2,
    ),
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
}
