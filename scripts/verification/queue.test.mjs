import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  attemptOutcome,
  placeSubmission,
  queuePaths,
  readJson,
  verifyThroughQueue,
  writeJson,
} from "./queue.mjs";
import { defaultMemoryFloorGb, loneRunWait, runService, sampleMemory } from "./queue-service.mjs";

test("only a receipt for this exact attempt counts", () => {
  const grant = { request: "r", attempt: 2, head: "h", base: "b" };
  const receipt = (fields) => ({ grant, commit: "h", baseCommit: "b", final: true, ...fields });
  assert.equal(attemptOutcome(receipt({ verdict: "PASS" }), grant).outcome, "passed");
  assert.equal(
    attemptOutcome(receipt({ verdict: "FAIL", failure: { kind: "check" }, error: "tests" }), grant)
      .outcome,
    "failed",
  );
  assert.equal(
    attemptOutcome(
      receipt({ verdict: "FAIL", failure: { kind: "environment", cause: "doctor" } }),
      grant,
    ).cause,
    "doctor",
  );
  assert.equal(attemptOutcome(receipt({ verdict: "RUNNING" }), grant).outcome, "environment");
  assert.equal(
    attemptOutcome(receipt({ verdict: "PASS", final: false }), grant).outcome,
    "environment",
    "a pass saved before teardown finished is not trusted",
  );
  assert.equal(
    attemptOutcome({ ...receipt({ verdict: "PASS" }), grant: { ...grant, attempt: 1 } }, grant)
      .outcome,
    "environment",
    "an earlier attempt's pass is not this attempt's",
  );
  assert.equal(attemptOutcome(null, grant).outcome, "environment");
  assert.equal(
    attemptOutcome(receipt({ verdict: "PASS" }), grant, { stopped: "time limit" }).outcome,
    "failed",
  );
  assert.equal(attemptOutcome(null, grant, { stopped: "cancelled" }).outcome, "cancelled");
  assert.equal(
    attemptOutcome(null, grant, { stopped: "time budget" }).outcome,
    "error",
    "a run cut short by the shared budget gets no verdict",
  );
});

test("partial verification can only reuse the same comparison base", () => {
  const request = {
    branch: "topic",
    head: "h",
    base: "mobile-only",
    scope: "js",
    gates: { js: true },
  };
  const wider = { ...request, base: "includes-tooling" };
  for (const state of ["running", "passed", "queued"]) {
    const entries = [{ id: "narrow", request, status: { state } }];
    assert.deepEqual(placeSubmission(entries, wider), { supersede: [] }, state);
    assert.deepEqual(placeSubmission(entries, request), { attach: "narrow" });
  }
  const nightly = { ...request, full: true, nightly: true };
  assert.deepEqual(
    placeSubmission([{ id: "full", request: nightly, status: { state: "passed" } }], {
      ...nightly,
      base: nightly.head,
    }),
    { attach: "full" },
  );
});

test("the client follows an unchanged diff but refuses a narrower pass", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-queue-base-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  const git = (...args) =>
    execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  git("init", "-q");
  const tree = git("write-tree");
  const older = git("commit-tree", tree, "-m", "older");
  const base = git("commit-tree", tree, "-p", older, "-m", "base");
  const head = git("commit-tree", tree, "-p", base, "-m", "topic");
  const advanced = git("commit-tree", tree, "-p", base, "-m", "main");

  const paths = queuePaths(root);
  const request = { head, base, checkout: root, scope: "js", gates: { js: true } };
  await writeJson(paths.service, { heartbeatAt: new Date().toISOString() });
  await writeJson(join(paths.request("old"), "request.json"), request);
  await writeJson(join(paths.request("old"), "status.json"), { state: "passed", attempts: [] });
  const follow = async (comparison, detach) => {
    const key = `${comparison}-${detach}`;
    await writeJson(join(paths.keys, key), { id: "old" });
    return verifyThroughQueue({
      root,
      submission: { ...request, key, base: comparison },
      detach,
      log() {},
    });
  };
  assert.equal((await follow(advanced, false)).state, "passed");
  for (const detach of [false, true]) await assert.rejects(follow(older, detach), /upgrade/);
});

const minute = 60_000;

test("a lone run waits for memory at most its limit, and a new wait gets the full limit", () => {
  const wait = loneRunWait({ floorGb: 10, limitMs: 15 * minute });
  assert.equal(wait.waits(10, 0), false);
  assert.equal(wait.until, null);
  assert.equal(wait.waits(9.9, minute), true);
  assert.equal(wait.until, 16 * minute);
  assert.equal(wait.waits(1, 16 * minute - 1), true);
  assert.equal(wait.waits(1, 16 * minute), false);
  wait.end();
  assert.equal(wait.waits(1, 20 * minute), true);
  // The clock was set back an hour.
  assert.equal(wait.waits(1, -40 * minute), true);
  assert.equal(wait.waits(1, -25 * minute), false);
});

test("a small machine waits for a third of its memory", () => {
  assert.equal(defaultMemoryFloorGb(64 * 1024 ** 3), 10);
  assert.equal(defaultMemoryFloorGb(12 * 1024 ** 3), 4);
});

test("a run's load says when memory first fell under the failure line, and for how long", () => {
  const load = { minFreeMemGb: Infinity, lowMemAt: null, lowMemMs: 0 };
  for (const [freeGb, now] of [
    [8, 0],
    [2.5, 2000],
    [3, 4000],
    [2.9, 6000],
  ])
    sampleMemory(load, freeGb, { failGb: 3, now, awakeMs: 2000 });
  assert.deepEqual(load, {
    minFreeMemGb: 2.5,
    lowMemAt: "1970-01-01T00:00:02.000Z",
    lowMemMs: 4000,
  });
});

/** The service on private files, with a stub worker and fake free memory. */
function queue(t, { memory, lanes = 1, loneMemoryWaitMs }) {
  const root = mkdtempSync(join(tmpdir(), "dohc-queue-memory-"));
  const paths = queuePaths(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo], { windowsHide: true });
  const stop = new AbortController();
  const h = { root, memory, workers: [] };
  h.until = async (condition) => {
    const deadline = Date.now() + 20_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, "the queue did not get there in time");
      await sleep(5);
    }
  };
  h.reason = () => readJson(paths.service)?.health?.reason ?? null;
  h.status = (id) => readJson(join(paths.request(id), "status.json"));
  h.submit = (id) => {
    mkdirSync(paths.request(id), { recursive: true });
    const write = (name, value) =>
      writeFileSync(join(paths.request(id), name), JSON.stringify(value));
    write("request.json", {
      id,
      sequence: Number(id),
      head: "a".repeat(40),
      base: "b".repeat(40),
      gates: { rust: true, js: false },
      checkout: id,
      scope: "rust",
      acceptedAt: new Date().toISOString(),
    });
    write("status.json", { state: "queued", attempts: [] });
  };
  const service = runService({
    root,
    repo,
    stop: stop.signal,
    tickMs: 10,
    heartbeatMs: 20,
    floorGb: 1,
    memoryFloorGb: 10,
    memoryFailGb: 3,
    loneMemoryWaitMs,
    freeDisk: () => 100,
    freeMemory: () => h.memory,
    prepare: async () => {},
    sweep: async () => {},
    holdLane: async () => ({ release() {} }),
    strays: async () => {},
    keepAwake: () => () => {},
    threadOf: () => null,
    log: () => {},
    lanes: () => lanes,
    worker: ({ grant, output }) =>
      new Promise((done) => h.workers.push({ grant, output, done, at: Date.now() })),
  });
  t.after(async () => {
    stop.abort();
    for (const worker of h.workers) worker.done();
    await service;
    // A worker's last status write may still be landing.
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  return h;
}

test("the queue holds a lone run while memory is low, says so, and starts it when memory is back", async (t) => {
  const h = queue(t, { memory: 9.9, loneMemoryWaitMs: 15 * minute });
  h.submit("1");
  await h.until(() => h.reason());
  assert.match(
    h.reason(),
    /^waiting for memory: 9\.9 GB free, 10 GB needed; the next run starts by /u,
  );
  assert.equal(h.workers.length, 0);
  h.memory = 10;
  await h.until(() => h.workers.length === 1);
  await h.until(() => h.reason() === null);
});

test("the queue starts a lone run at its limit, but never another run beside it", async (t) => {
  const h = queue(t, { memory: 4, lanes: 2, loneMemoryWaitMs: 300 });
  const submitted = Date.now();
  h.submit("1");
  h.submit("2");
  await h.until(() => h.workers.length === 1);
  assert.ok(h.workers[0].at - submitted >= 300);
  await sleep(600);
  assert.equal(h.workers.length, 1);
  h.memory = 10;
  await h.until(() => h.workers.length === 2);
});

test("the queue records low memory with the finished run", async (t) => {
  const h = queue(t, { memory: 32 });
  h.submit("1");
  await h.until(() => h.workers.length === 1);
  const before = Date.now();
  h.memory = 2.5;
  await sleep(100);
  h.workers[0].done();
  await h.until(() => h.status("1")?.attempts[0]?.endedAt);
  const { load } = h.status("1").attempts[0];
  assert.equal(load.minFreeMemGb, 2.5);
  assert.ok(Date.parse(load.lowMemAt) >= before - 1);
  assert.equal(typeof load.lowMemSeconds, "number");
  await h.until(() => readFileSync(queuePaths(h.root).history, "utf8").includes(load.lowMemAt));
});
