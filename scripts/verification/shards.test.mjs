import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  assertTaskCoverage,
  javascriptGroups,
  javascriptTasks,
  nativeTestFiles,
  packedPreparedArtifactPaths,
  partitionJavascript,
  preparedArtifactPaths,
  simulateJavascript,
} from "./shards.mjs";
import { MIN_TASK_SECONDS, refreshShardTimes } from "./refresh-shard-times.mjs";
import { readWorkspacePackages } from "./selection.mjs";
import {
  CLOUD_JOB_GRAPH,
  aggregateJavascript,
  aggregateRust,
  completedGateTiming,
  verifyCompletedCloud,
} from "./cloud-aggregate.mjs";
import { JS_SHARDS } from "./cloud.mjs";
import {
  RUST_ARCHIVE_PROOFS,
  RUST_NODE_WORKSPACE_PREFIXES,
  RUST_POLICY_STEPS,
  RUST_READER_SHARD,
  RUST_SHARDS,
  RUST_TEST_PROOFS,
  partitionRustTests,
  rustPartitionFilters,
  assertRustPartitionInventory,
} from "./cloud-rust.mjs";
import { waitForPreparation } from "./wait-preparation.mjs";
import { cloudApi } from "./cloud-api.mjs";

test("shards cover every task once, including uneven and small workloads", () => {
  for (const count of [1, 3, 8])
    for (const size of [1, 3, 31]) {
      const tasks = Array.from({ length: size }, (_, index) => ({
        id: `task-${index}`,
        weight: index + 1,
      }));
      const shards = partitionJavascript(tasks, count);
      assert.deepEqual(shards, partitionJavascript(tasks.toReversed(), count));
      const records = shards.map((tasks, part) => ({
        part,
        verdict: "PASS",
        completed: tasks.map((task) => task.id),
      }));
      assertTaskCoverage(tasks, records);
      assert.throws(
        () =>
          assertTaskCoverage(
            tasks,
            records.map((row) => ({ ...row, completed: [] })),
          ),
        /did not finish/u,
      );
      assert.throws(
        () => assertTaskCoverage(tasks, [...records, records.find((row) => row.completed.length)]),
        /repeated/u,
      );
      assert.throws(
        () =>
          assertTaskCoverage(
            tasks,
            records.map((row) => ({ ...row, verdict: "FAIL" })),
          ),
        /did not pass/u,
      );
    }
});

test("package typechecks and native proofs stay complete when changed files select no package tests", async () => {
  const packages = readWorkspacePackages(process.cwd()).filter(
    (pkg) => pkg.manifest.scripts?.typecheck,
  );
  const tasks = await javascriptTasks({ changed: ["docs/guide.md"], proofs: true });
  // The long proof runs one task per test. Every other native file runs as one task.
  const native = Map.groupBy(
    tasks.filter((task) => task.kind === "self-host-native"),
    (task) => task.file,
  );
  const split = native.get("services/share-web/src/selfHostedLiveNative.integration.ts") ?? [];
  assert.ok(split.length > 1);
  assert.deepEqual(
    split.filter((task) => task.requiresChromium).map((task) => task.name),
    ["opens an agent-written file in two Chromium Edit shares with the desktop offline"],
  );
  const shards = partitionJavascript(javascriptGroups(tasks));
  const lintShard = shards.find((shard) =>
    shard.some((group) => group.id === "repository:pnpm lint"),
  );
  assert.deepEqual(
    lintShard.map((group) => group.id),
    ["repository:pnpm lint"],
  );
  for (const task of split) assert.equal(task.id, `self-host-native:${task.name}`);
  for (const file of [
    "services/share-web/src/namedRecipientAuthenticatedNative.integration.ts",
    "services/share-web/src/remoteMcpNative.integration.ts",
  ])
    assert.deepEqual(
      native.get(file)?.map(({ id, name }) => ({ id, name })),
      [{ id: `self-host-native:${file}`, name: undefined }],
    );
  for (const file of native.keys()) assert.ok(existsSync(resolve(file)), file);
  const typechecks = tasks.filter((task) => task.id.startsWith("typecheck:"));
  assert.deepEqual(
    typechecks.map((task) => task.id).sort(),
    packages.map((pkg) => `typecheck:${pkg.name}`).sort(),
  );
  assert.ok(!tasks.some((task) => task.id === "typecheck"));
  for (const pkg of packages) {
    const task = typechecks.find((task) => task.id === `typecheck:${pkg.name}`);
    assert.equal(task.cwd, pkg.path);
    assert.equal(task.command, "pnpm");
    assert.deepEqual(task.args, ["run", "typecheck"]);
    assert.ok(!task.native);
  }
  const mobile = typechecks.find((task) => task.id === "typecheck:@dohc/mobile");
  const groups = javascriptGroups([
    mobile,
    { id: "mobile-test", kind: "vitest", package: "@dohc/mobile", weight: 1 },
  ]);
  assert.ok(groups[0].resource);
  assert.equal(groups[0].resource, groups[1].resource);
});

test("prepared artifact references keep tests and their helpers behind restoration", (t) => {
  const parent = resolve(".agent-artifacts/verification/prepared-readers");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflow = readFileSync(resolve(".github/workflows/pr-checks.yml"), "utf8");
  const pack = workflow.match(
    /- name: Pack prepared artifacts\s+run: >-\s+([\s\S]*?)(?=\r?\n      -)/u,
  )[1];
  const paths = pack
    .trim()
    .split(/\s+/u)
    .slice(pack.trim().split(/\s+/u).indexOf("/tmp/javascript-prepared.tar.zst") + 1);
  assert.deepEqual(new Set(paths), new Set(packedPreparedArtifactPaths));
  const expected = [];
  for (const [index, path] of preparedArtifactPaths.entries()) {
    for (const [style, expression] of Object.entries({
      literal: `join(repoRoot, ${JSON.stringify(path)})`,
      joined: `join(repoRoot, ${path
        .split("/")
        .map((part) => JSON.stringify(part))
        .join(", ")})`,
      relative: `new URL(${JSON.stringify(relative(root, resolve(path)).replaceAll("\\", "/"))}, import.meta.url)`,
      template: "`${repoRoot}/" + path + "`",
    })) {
      const file = join(root, `${index}-${style}.test.mjs`);
      writeFileSync(file, `statSync(${expression});`);
      expected.push(file);
    }
  }
  for (const name of ["DOHC_TEST_ENGINE_BINARY", "DOHC_TEST_RELAY_MAIN"]) {
    const helper = join(root, `${name}.mjs`),
      file = join(root, `${name}.test.mjs`);
    writeFileSync(helper, `export const path = process.env.${name};`);
    writeFileSync(file, `import {path} from './${name}.mjs'; statSync(path);`);
    expected.push(file);
  }
  const pure = join(root, "pure.test.mjs");
  writeFileSync(
    pure,
    `statSync(join(scratch, 'dist')); statSync(new URL('../packages/app-backend-runtime/dist', import.meta.url));`,
  );
  assert.deepEqual(nativeTestFiles([...expected, pure]), new Set(expected));
});

test("execution groups preserve files, projects, native prerequisites, and command tasks", () => {
  const files = Array.from({ length: 30 }, (_, index) => ({
    id: `file-${index}`,
    kind: "vitest",
    package: index % 2 ? "@dohc/workspace-api" : index === 0 ? "@dohc/sync-relay" : "desktop",
    project: index % 3 ? "node" : "dom",
    native: index % 4 === 0,
    weight: index + 1,
  }));
  const tasks = [...files, { id: "typecheck", kind: "command", weight: 100 }];
  const groups = javascriptGroups(tasks);
  for (const group of groups.filter((group) => group.kind === "vitest")) {
    assert.equal(new Set(group.tasks.map((task) => task.package)).size, 1);
    assert.equal(new Set(group.tasks.map((task) => task.project)).size, 1);
    assert.equal(new Set(group.tasks.map((task) => task.native)).size, 1);
    assert.equal(group.native, group.tasks[0].native);
    assert.equal(
      group.resource === "postgres",
      group.pkg === "@dohc/workspace-api" || group.pkg === "@dohc/sync-relay",
    );
  }
  assert.deepEqual(javascriptGroups(tasks.toReversed()), groups);
  assertTaskCoverage(
    tasks,
    partitionJavascript(groups).map((groups, part) => ({
      part,
      verdict: "PASS",
      completed: groups.flatMap((group) => group.tasks.map((task) => task.id)),
    })),
  );
});

test("lint runs alone before and after native preparation completes", () => {
  const groups = javascriptGroups([
    { id: "repository:pnpm lint", kind: "command", weight: 60 },
    { id: "projection", kind: "vitest", package: "@dohc/ydoc-projection", weight: 30 },
    { id: "native", kind: "command", native: true, weight: 20 },
  ]);
  const { steps } = simulateJavascript(groups, { inventory: 0, nativeReady: 10 });
  const lint = steps.find((step) => step.id === "repository:pnpm lint");
  assert.equal(lint.startedAt, 0);
  assert.equal(lint.finishedAt, 60);
  assert.ok(steps.filter((step) => step !== lint).every((step) => step.startedAt >= 60));
});

test("partitioning spreads desktop browser groups, projection tests, lint, and desktop typecheck", () => {
  const tasks = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `desktop-${index}`,
      kind: "vitest",
      package: "@dohc/desktop",
      project: "desktop",
      weight: 60,
    })),
    ...Array.from({ length: 2 }, (_, index) => ({
      id: `projection-${index}`,
      kind: "vitest",
      package: "@dohc/ydoc-projection",
      weight: 60,
    })),
    { id: "repository:pnpm lint", kind: "command", weight: 60 },
    { id: "typecheck:@dohc/desktop", kind: "command", weight: 60 },
  ];
  const shards = partitionJavascript(javascriptGroups(tasks), 5);
  assert.deepEqual(
    shards.map((shard) => shard.length),
    [1, 1, 1, 1, 1],
  );
  assertTaskCoverage(
    tasks,
    shards.map((shard, part) => ({
      part,
      verdict: "PASS",
      completed: shard.flatMap((group) => group.tasks.map((task) => task.id)),
    })),
  );
});

test("timing refresh uses measured medians, retains missing weights, and keeps planner keys", () => {
  const record = (seconds) => ({
    scope: "js",
    verdict: "PASS",
    tests: [
      { id: "vitest:example:node:src/example.test.ts", seconds },
      { id: "vitest:example::src/tiny.test.ts", seconds: 0 },
    ],
    steps: [
      { name: "typecheck:example", seconds: seconds + 1 },
      { name: "native preparation", seconds: 100 },
    ],
  });
  const records = [record(1), record(8), record(3), record(5)];
  const weights = refreshShardTimes(records, { missing: 7 });
  assert.deepEqual(weights, {
    missing: 7,
    "src/example.test.ts": 4,
    "src/tiny.test.ts": MIN_TASK_SECONDS,
    "typecheck:example": 5,
  });
  assert.deepEqual(weights, refreshShardTimes(records.toReversed(), { missing: 7 }));
  const override = "vitest:example:node:src/example.test.ts";
  assert.equal(refreshShardTimes(records, { [override]: 10 })[override], 4);
  assert.throws(() => refreshShardTimes([{ ...record(1), verdict: "FAIL" }]), /passing/u);
  assert.throws(() => refreshShardTimes([record(NaN)]), /Invalid/u);
});

test("JavaScript receipts reject missing, failed, duplicated, or different-head work", () => {
  const records = [{ part: "prepare-0", commit: "head", verdict: "PASS" }];
  for (let index = 0; index < JS_SHARDS; index++)
    records.push({
      part: `worker-${index}`,
      commit: "head",
      verdict: "PASS",
      planned: Array.from({ length: JS_SHARDS }, (_, id) => `task-${id}`),
      assigned: [`task-${index}`],
      completed: [`task-${index}`],
      tests: [],
      ...(!index ? { selfHostNative: {} } : {}),
    });
  assert.equal(aggregateJavascript(records).tasks, JS_SHARDS);
  assert.throws(() => aggregateJavascript(records.slice(1)), {
    message:
      "The JavaScript preparation receipt is missing, duplicated, or unsuccessful; check preparation and worker jobs.",
  });
  for (const mutate of [
    (rows) => rows.pop(),
    (rows) => {
      rows[1].completed = [];
    },
    (rows) => {
      rows[1].verdict = "FAIL";
    },
    (rows) => {
      rows[1].commit = "other";
    },
    (rows) => {
      rows[1].planned.push("forgotten");
    },
    (rows) => rows.push(rows[1]),
    (rows) => rows.push({ part: "unexpected", commit: "head", verdict: "FAIL" }),
  ]) {
    const broken = structuredClone(records);
    mutate(broken);
    assert.throws(() => aggregateJavascript(broken));
  }
});

test("Rust receipts require every policy row and exactly the full passing test inventory", () => {
  const steps = RUST_POLICY_STEPS.map((name) => ({ name, status: "PASS" }));
  const all = Array.from({ length: RUST_SHARDS }, (_, index) => `crate test${index}`);
  const row = (part, extra = {}) => ({
    part,
    commit: "head",
    verdict: "PASS",
    provenance: { status: "PASS" },
    ...extra,
  });
  const archiveSteps = RUST_ARCHIVE_PROOFS.map((name) => ({ name, verdict: "PASS" }));
  const records = [
    row("policy", { steps }),
    row("archive-0", { planned: all, steps: archiveSteps, scratch: { status: "PASS" } }),
    ...all.map((id, index) =>
      row(`tests-${index}`, {
        planned: all,
        assigned: [id],
        completed: [id],
        scratch: { status: "PASS" },
        steps:
          index === RUST_READER_SHARD
            ? RUST_TEST_PROOFS.map((name) => ({ name, verdict: "PASS" }))
            : [],
      }),
    ),
  ];
  assert.equal(aggregateRust(records).tasks, RUST_SHARDS);
  for (const mutate of [
    (rows) => {
      rows[0].steps.pop();
    },
    (rows) => {
      rows[0].steps[0].status = "SKIP";
    },
    (rows) => {
      rows[2].completed = [];
    },
    (rows) => {
      rows[2].completed.push(rows[3].completed[0]);
    },
    (rows) => {
      rows[2].scratch.status = "FAIL";
    },
    (rows) => {
      rows[2].provenance.status = "FAIL";
    },
    (rows) => {
      rows[1].planned.push("unrun");
    },
    (rows) => {
      rows[1].commit = "other";
    },
    (rows) => rows.pop(),
    (rows) => {
      rows[1].steps.pop();
    },
    (rows) => {
      rows[1].steps[0].verdict = "FAIL";
    },
    (rows) => {
      rows[1].scratch.status = "FAIL";
    },
    (rows) => {
      rows[RUST_READER_SHARD + 2].steps = [];
    },
    (rows) => {
      rows[RUST_READER_SHARD + 2].steps[0].verdict = "FAIL";
    },
    (rows) => {
      rows[2].steps = structuredClone(rows[RUST_READER_SHARD + 2].steps);
    },
    (rows) => {
      rows[1].steps.push(...structuredClone(rows[RUST_READER_SHARD + 2].steps));
    },
    (rows) => {
      rows[2].steps = rows[RUST_READER_SHARD + 2].steps;
      rows[RUST_READER_SHARD + 2].steps = [];
    },
  ]) {
    const broken = structuredClone(records);
    mutate(broken);
    assert.throws(() => aggregateRust(broken));
  }
});

test("Rust time partitions are deterministic and cover each test exactly once", () => {
  const times = {
    defaultSeconds: 0.5,
    binaries: { crate: 1 },
    tests: { "crate slow": 66, "crate medium": 7, "crate fast": 2 },
  };
  const inventory = [
    "crate slow",
    "crate medium",
    "crate fast",
    ...Array.from({ length: 601 }, (_, i) => `crate new_${i}`),
  ];
  for (const count of [1, 4, 5, 6, 7, 8, inventory.length + 1]) {
    const partitions = partitionRustTests(inventory, count, times);
    assert.deepEqual(partitions, partitionRustTests(inventory.toReversed(), count, times));
    assert.equal(partitions.length, count);
    assert.deepEqual(partitions.flat().sort(), inventory.toSorted());
    assert.equal(new Set(partitions.flat()).size, inventory.length);
  }
  assert.throws(() => partitionRustTests(["crate same", "crate same"]), /Duplicate/u);
  for (const count of [0, -1, 1.5, NaN])
    assert.throws(() => partitionRustTests(inventory, count), /positive integer/u);
});

test("Rust partitioning pins workspace-Node tests to the reader shard and clamps single-shard runs", () => {
  const pinned = `${RUST_NODE_WORKSPACE_PREFIXES[0]}paired_public_collection_backup_preserves_acceptance_and_refuses_stale_relay`;
  const inventory = [pinned, "crate fast_a", "crate fast_b", "crate slow_c"];
  const times = {
    defaultSeconds: 1,
    binaries: {},
    tests: { [pinned]: 8, "crate slow_c": 10 },
  };
  for (const count of [1, 2, 5]) {
    const partitions = partitionRustTests(inventory, count, times, 1000);
    const expectedShard = count > RUST_READER_SHARD ? RUST_READER_SHARD : 0;
    assert.ok(
      partitions[expectedShard].includes(pinned),
      `count=${count} must pin workspace-Node test to shard ${expectedShard}`,
    );
    assert.deepEqual(partitions.flat().sort(), inventory.toSorted());
    assert.deepEqual(partitions, partitionRustTests(inventory.toReversed(), count, times, 1000));
  }
});

test("Rust filters select exact tests in exact binaries and escape filterset syntax", () => {
  assert.deepEqual(rustPartitionFilters(["crate same", "crate::integration same_longer"]), [
    "-E",
    "(binary_id(=crate) & test(=same)) | (binary_id(=crate::integration) & test(=same_longer))",
  ]);
  assert.deepEqual(rustPartitionFilters(["crate::bin/tool test(a,b)\\ path\n雪"]), [
    "-E",
    "(binary_id(=crate::bin\\u{2f}tool) & test(=test\\u{28}a\\u{2c}b\\u{29}\\u{5c}\\u{20}path\\u{a}\\u{96ea}))",
  ]);
  assert.deepEqual(rustPartitionFilters([]), ["-E", "none()"]);
});

test("Rust partition inventory rejects missing, unexpected, and duplicate listed tests", () => {
  const assigned = ["crate first", "crate second"];
  assert.doesNotThrow(() => assertRustPartitionInventory(assigned, assigned.toReversed()));
  for (const listed of [
    [],
    assigned.slice(1),
    [...assigned, "crate extra"],
    [assigned[0], assigned[0]],
  ])
    assert.throws(
      () => assertRustPartitionInventory(assigned, listed),
      /differs from its assignment/u,
    );
});

function adaptTimingFixture(jobs, recordedJsShards) {
  const worker = jobs.find((job) => job.name === "JS worker 4");
  const extraWorkers = Array.from({ length: JS_SHARDS - recordedJsShards }, (_, index) => ({
    ...worker,
    name: `JS worker ${recordedJsShards + index}`,
  }));
  const active = new Set(Object.values(CLOUD_JOB_GRAPH).flatMap((node) => node.names));
  return [...jobs, ...extraWorkers].filter((job) => active.has(job.name));
}

function passingCloudJobs() {
  const { jobs } = JSON.parse(
    readFileSync(new URL("./fixtures/passing-cloud-jobs.json", import.meta.url), "utf8"),
  );
  return adaptTimingFixture(jobs, 12);
}

const apiEnv = {
  GITHUB_API_URL: "https://api.example.test",
  GITHUB_REPOSITORY: "test/repo",
  GITHUB_RUN_ID: "1",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_TOKEN: "fixture",
};
const apiResponse = (value, status = 200, etag = '"fixture"') =>
  new Response(status === 304 ? null : JSON.stringify(value), {
    status,
    headers: {
      etag,
      "x-ratelimit-limit": "1000",
      "x-ratelimit-remaining": "997",
      "x-ratelimit-used": "3",
    },
  });
function dependencyFinishedAt(jobs, name) {
  const node = Object.values(CLOUD_JOB_GRAPH).find((node) => node.names.includes(name));
  if (!node?.needs.length) return Date.parse(jobs.find((job) => job.name === name).started_at);
  return Math.max(
    ...node.needs
      .flatMap((id) => CLOUD_JOB_GRAPH[id].names)
      .map((name) => Date.parse(jobs.find((job) => job.name === name).completed_at)),
  );
}
const withoutWaits = () => {
  const jobs = passingCloudJobs();
  for (const job of jobs) {
    if (job.name !== "what changed")
      job.started_at = new Date(dependencyFinishedAt(jobs, job.name)).toISOString();
    job.created_at = job.started_at;
  }
  return jobs;
};
function withRunnerWait(jobs, name, seconds) {
  const job = jobs.find((job) => job.name === name),
    ready = dependencyFinishedAt(jobs, name);
  job.created_at = new Date(ready).toISOString();
  job.started_at = new Date(ready + seconds * 1000).toISOString();
}

test("uncontended ceiling overruns fail; contended overruns retain their measured span", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const [scope, finalJob, budget] of [
    ["js", "JS worker 0", 400],
    ["rust", "Rust tests 0", 700],
  ]) {
    const jobs = withoutWaits(),
      start = Date.parse(jobs[0].started_at);
    const last = jobs.find((job) => job.name === finalJob);
    last.completed_at = new Date(start + (budget + 50) * 1000).toISOString();
    assert.throws(
      () => completedGateTiming(scope, jobs, jobs[0].head_sha),
      (error) => {
        assert.equal(error.timing.seconds, budget + 50);
        assert.equal(error.timing.timing, "over budget");
        return /exceeding.*budget/u.test(error.message);
      },
    );
    withRunnerWait(jobs, finalJob, 30);
    assert.throws(
      () => completedGateTiming(scope, jobs, jobs[0].head_sha),
      /exceeding/u,
      "30 seconds does not count as contention",
    );
    withRunnerWait(jobs, finalJob, 31);
    const result = completedGateTiming(scope, jobs, jobs[0].head_sha);
    assert.equal(result.contended, true);
    assert.equal(result.timing, "unmeasured");
    assert.match(
      result.warning,
      new RegExp(`${budget + 50}s.*${budget - 100}s.*${finalJob}.*31s`, "u"),
    );
    last.completed_at = new Date(start + (budget - 100) * 1000).toISOString();
    const within = completedGateTiming(scope, jobs, jobs[0].head_sha);
    assert.equal(within.contended, true);
    assert.equal(within.timing, "within budget");
    assert.equal(within.warning, undefined);
  }
  assert.equal(
    warn.mock.calls.length,
    0,
    "timing classification leaves warning emission to final verification",
  );
});

for (const [name, bodyMs, recovers] of [
  ["a slow second body completes", 75_000, true],
  ["two stalled bodies exhaust both transfers", 180_000, false],
]) {
  test(`prepared artifact body timeout: ${name}`, async (t) => {
    t.mock.method(console, "log", () => {});
    let clock = 0,
      timeout;
    const attempts = [];
    t.mock.method(AbortSignal, "timeout", (ms) => {
      const controller = new AbortController();
      timeout = { ms, controller };
      return controller.signal;
    });
    const result = waitForPreparation("js", {
      env: apiEnv,
      now: () => clock,
      pause: async () => assert.fail("no readiness pause for body timeouts"),
      download: (response) => response.text(),
      request: async (url, { signal }) => {
        if (url.includes("/artifacts?"))
          return apiResponse({ artifacts: [{ id: 42, name: "javascript-prepared-1" }] });
        assert.match(url, /\/artifacts\/42\/zip$/u);
        const { ms, controller } = timeout;
        attempts.push(ms);
        return new Response(
          new ReadableStream(
            {
              pull(body) {
                clock += Math.min(ms, bodyMs);
                if (ms < bodyMs) {
                  controller.abort(new DOMException("body timed out", "TimeoutError"));
                  body.error(signal.reason);
                } else {
                  body.enqueue(Buffer.from("complete archive"));
                  body.close();
                }
              },
            },
            { highWaterMark: 0 },
          ),
        );
      },
    });
    if (recovers) assert.equal((await result).value, "complete archive");
    else await assert.rejects(result, /body transfer failed after 180s \(2 attempts\)/u);
    assert.deepEqual(attempts, [60_000, 120_000]);
  });
}

for (const [scope, jobName, artifact] of [["js", "shared preparation", "javascript-prepared"]]) {
  test(`${scope} preparation polls artifacts conditionally before reading jobs`, async (t) => {
    let clock = 0,
      jobReads = 0,
      artifactReads = 0;
    const log = t.mock.method(console, "log", () => {});
    const result = await waitForPreparation(scope, {
      env: apiEnv,
      now: () => clock,
      pause: async (ms) => {
        clock += ms;
      },
      request: async (url, { headers }) => {
        assert.equal(headers.Authorization, "Bearer fixture");
        if (url.includes("/jobs?")) {
          jobReads++;
          return apiResponse(
            { jobs: [{ name: jobName, status: clock < 60_000 ? "queued" : "in_progress" }] },
            200,
            `"jobs-${jobReads}"`,
          );
        }
        if (url.endsWith("/zip")) return apiResponse("archive");
        artifactReads++;
        if (artifactReads === 1)
          return apiResponse(
            {
              artifacts: [
                { name: `${artifact}-10`, expired: false },
                { name: `${artifact}-1`, expired: true },
              ],
            },
            200,
            '"empty"',
          );
        assert.equal(headers["If-None-Match"], '"empty"');
        return artifactReads === 2
          ? apiResponse(null, 304)
          : apiResponse({ artifacts: [{ id: 42, name: `${artifact}-1`, expired: false }] });
      },
    });
    assert.equal(result.artifact.id, 42);
    assert.equal(clock, 5_000);
    assert.equal(jobReads, 0);
    assert.match(
      log.mock.calls.at(-1).arguments[0],
      new RegExp(
        `x-ratelimit-limit=1000 x-ratelimit-remaining=997 x-ratelimit-used=3 counted=3 304=1`,
        "u",
      ),
    );
  });

  test(`${scope} listed artifacts retry transient download statuses before returning`, async () => {
    for (const status of [404, 429, 500, 503]) {
      let clock = 0,
        downloads = 0;
      const result = await waitForPreparation(scope, {
        env: apiEnv,
        download: scope === "js" ? (response) => response.json() : false,
        now: () => clock,
        pause: async (ms) => {
          assert.equal(ms, 2_000);
          clock += ms;
        },
        request: async (url, { headers }) => {
          if (url.includes("/jobs?"))
            return apiResponse({ jobs: [{ name: jobName, status: "in_progress" }] });
          if (url.includes("/artifacts?"))
            return apiResponse({ artifacts: [{ id: 42, name: `${artifact}-1` }] });
          assert.equal(url, "https://api.example.test/repos/test/repo/actions/artifacts/42/zip");
          assert.equal(headers["If-None-Match"], undefined);
          return ++downloads < 3 ? apiResponse(null, status) : apiResponse("archive");
        },
      });
      assert.equal(downloads, 3);
      assert.equal(clock, 4_000);
      assert.equal(result.artifact.id, 42);
      if (scope === "js")
        assert.equal(
          result.value,
          "archive",
          "JS consumes the successful response without another request",
        );
      else
        assert.equal(
          result.value,
          undefined,
          "Rust only checks readiness before its download action",
        );
    }
  });

  test(`${scope} listed artifacts cap transient download statuses at 30 seconds and reject other failures`, async () => {
    for (const status of [404, 429, 500, 503, 403]) {
      let clock = 0,
        downloads = 0;
      await assert.rejects(
        waitForPreparation(scope, {
          env: apiEnv,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
          request: async (url) => {
            if (url.includes("/jobs?"))
              return apiResponse({ jobs: [{ name: jobName, status: "in_progress" }] });
            if (url.includes("/artifacts?"))
              return apiResponse({ artifacts: [{ id: 42, name: `${artifact}-1` }] });
            downloads++;
            return apiResponse(null, status);
          },
        }),
        status !== 403 ? /listed but never became downloadable.*30/u : /HTTP 403/u,
      );
      assert.equal(clock, status !== 403 ? 30_000 : 0);
      assert.equal(downloads, status !== 403 ? 15 : 1);
    }
  });

  test(`${scope} artifact request errors retry within the readiness cap and preserve the last cause`, async () => {
    for (const persistent of [false, true]) {
      let clock = 0,
        downloads = 0;
      const causes = [];
      const waiting = waitForPreparation(scope, {
        env: apiEnv,
        now: () => clock,
        pause: async (ms) => {
          assert.equal(ms, 2_000);
          clock += ms;
        },
        request: async (url) => {
          if (url.includes("/jobs?"))
            return apiResponse({ jobs: [{ name: jobName, status: "in_progress" }] });
          if (url.includes("/artifacts?"))
            return apiResponse({ artifacts: [{ id: 42, name: `${artifact}-1` }] });
          downloads++;
          if (!persistent && downloads === 2) return apiResponse("archive");
          const cause = new TypeError("fetch failed");
          causes.push(cause);
          throw cause;
        },
      });
      if (persistent)
        await assert.rejects(waiting, (error) => {
          assert.equal(
            error.message,
            `Preparation artifact ${artifact}-1 download timed out waiting for a response within its 30-second retry cap.`,
          );
          assert.equal(error.cause, causes.at(-1));
          return true;
        });
      else assert.equal((await waiting).artifact.id, 42);
      assert.equal(downloads, persistent ? 15 : 2);
      assert.equal(clock, persistent ? 30_000 : 2_000);
    }
  });

  test(`${scope} download caps preserve the cause and distinguish stalls from observed 404s`, async () => {
    for (const saw404 of [false, true]) {
      let clock = 0,
        downloads = 0;
      const cause = new Error("download connection stalled");
      await assert.rejects(
        waitForPreparation(scope, {
          env: apiEnv,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
          request: async (url) => {
            if (url.includes("/jobs?"))
              return apiResponse({ jobs: [{ name: jobName, status: "in_progress" }] });
            if (url.includes("/artifacts?"))
              return apiResponse({ artifacts: [{ id: 42, name: `${artifact}-1` }] });
            if (++downloads === 1 && saw404) return apiResponse(null, 404);
            clock = 30_000;
            throw cause;
          },
        }),
        (error) => {
          assert.equal(error.cause, cause);
          assert.equal(
            error.message,
            saw404
              ? `Preparation artifact ${artifact}-1 was listed but never became downloadable within its 30-second retry cap.`
              : `Preparation artifact ${artifact}-1 download timed out waiting for a response within its 30-second retry cap.`,
          );
          return true;
        },
      );
      assert.equal(downloads, saw404 ? 2 : 1);
    }
  });

  test(`${scope} unchanged artifact bodies on 200 permanently slow polling to 10 seconds`, async () => {
    let clock = 0,
      reads = 0;
    const pauses = [];
    await waitForPreparation(scope, {
      env: apiEnv,
      now: () => clock,
      pause: async (ms) => {
        pauses.push(ms);
        clock += ms;
      },
      request: async (url, { headers }) => {
        if (url.includes("/jobs?"))
          return apiResponse({ jobs: [{ name: jobName, status: "in_progress" }] });
        if (url.endsWith("/zip")) return apiResponse("archive");
        reads++;
        if (reads > 1)
          assert.equal(headers["If-None-Match"], reads === 2 ? '"first"' : '"changed"');
        if (reads <= 2)
          return apiResponse({ artifacts: [] }, 200, reads === 1 ? '"first"' : '"changed"');
        if (reads === 3) return apiResponse(null, 304);
        return apiResponse({ artifacts: [{ id: 42, name: `${artifact}-1` }] });
      },
    });
    assert.deepEqual(pauses, [2_500, 10_000, 10_000]);
    assert.equal(clock, 22_500);
  });

  const capMinutes = scope === "rust" ? 25 : 15,
    cap = capMinutes * 60_000;
  test(`${scope} preparation stops after ${capMinutes} minutes with the last observed build state`, async () => {
    for (const state of ["queued", "in_progress", "missing", "completed"]) {
      let clock = 0,
        lastJobRead = -1;
      const jobReadTimes = [];
      await assert.rejects(
        waitForPreparation(scope, {
          env: apiEnv,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
          request: async (url) => {
            if (url.includes("/jobs?")) {
              lastJobRead = clock;
              jobReadTimes.push(clock);
              return apiResponse({
                jobs:
                  state === "missing"
                    ? []
                    : [
                        {
                          name: jobName,
                          status: state,
                          conclusion: state === "completed" ? "success" : null,
                        },
                      ],
              });
            }
            return apiResponse({ artifacts: [] });
          },
        }),
        new RegExp(
          `${capMinutes}-minute wait cap.*${state === "missing" ? "build job missing from the job list" : state === "completed" ? "no published artifact" : state === "queued" ? "queued for a runner" : "running"}`,
          "u",
        ),
      );
      assert.equal(clock, cap);
      assert.equal(lastJobRead, cap, "the cap refreshes the build state");
      // The build job is read every two minutes until the cap, then once more at the cap.
      assert.deepEqual(jobReadTimes, [
        ...Array.from(
          { length: Math.ceil(cap / 120_000) - 1 },
          (_, index) => (index + 1) * 120_000,
        ),
        cap,
      ]);
    }
    for (const conclusion of ["failure", "cancelled", "skipped", "duplicate"]) {
      let clock = 0;
      await assert.rejects(
        waitForPreparation(scope, {
          env: apiEnv,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
          request: async (url) =>
            url.includes("/jobs?")
              ? apiResponse({
                  jobs:
                    conclusion === "duplicate"
                      ? [{ name: jobName }, { name: jobName }]
                      : [{ name: jobName, status: "completed", conclusion }],
                })
              : apiResponse({ artifacts: [] }),
        }),
        conclusion === "duplicate" ? /Duplicate/u : new RegExp(`ended with ${conclusion}`, "u"),
      );
      assert.equal(clock, 120_000);
    }
  });
}

function writeTimingReceipts(root, scope, commit) {
  const all = Array.from(
    { length: scope === "js" ? JS_SHARDS : RUST_SHARDS },
    (_, i) => `task-${i}`,
  );
  const records =
    scope === "js"
      ? [
          { part: "prepare-0" },
          ...all.map((id, index) => ({
            part: `worker-${index}`,
            planned: all,
            assigned: [id],
            completed: [id],
            tests: [],
            ...(!index ? { selfHostNative: {} } : {}),
          })),
        ]
      : [
          { part: "policy", steps: RUST_POLICY_STEPS.map((name) => ({ name, status: "PASS" })) },
          {
            part: "archive-0",
            planned: all,
            steps: RUST_ARCHIVE_PROOFS.map((name) => ({ name, verdict: "PASS" })),
          },
          ...all.map((id, index) => ({
            part: `tests-${index}`,
            planned: all,
            assigned: [id],
            completed: [id],
            steps:
              index === RUST_READER_SHARD
                ? RUST_TEST_PROOFS.map((name) => ({ name, verdict: "PASS" }))
                : [],
          })),
        ];
  for (const row of records) {
    const directory = join(root, `${row.part}-1`);
    mkdirSync(directory);
    writeFileSync(
      join(directory, "result.json"),
      JSON.stringify({
        scope,
        commit,
        verdict: "PASS",
        provenance: { status: "PASS" },
        scratch: { status: "PASS" },
        ...row,
      }),
    );
  }
}

for (const fixture of [
  {
    run: "45431027391",
    start: "2026-11-24T15:55:12Z",
    selectionEnd: 23,
    workerStart: 26,
    lateJob: ["JS worker 9", 300, 402],
    lastWork: ["JS worker 7", 329, 332],
    completedSeconds: 402,
    delay: 73,
  },
  {
    run: "45434028943",
    start: "2026-11-24T16:10:36Z",
    selectionEnd: 28,
    workerStart: 31,
    lateJob: ["JS worker 3", 291, 393],
    lastWork: ["JS worker 6", 303, 305],
    completedSeconds: 393,
    delay: 90,
  },
]) {
  test(`job completion delay in run ${fixture.run}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "completion-delay-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outputDirectory = join(root, "aggregate");
    const at = (seconds) => new Date(Date.parse(fixture.start) + seconds * 1000).toISOString();
    const jobs = withoutWaits();
    const selection = jobs.find((job) => job.name === "what changed");
    const commit = selection.head_sha;
    Object.assign(selection, {
      created_at: at(0),
      started_at: at(0),
      completed_at: at(fixture.selectionEnd),
    });
    for (const job of jobs.filter(
      (job) => job.name.startsWith("JS worker ") || job.name === "shared preparation",
    )) {
      const [, stepEnd, jobEnd] = [fixture.lateJob, fixture.lastWork].find(
        ([name]) => name === job.name,
      ) ?? [job.name, 230, 233];
      Object.assign(job, {
        created_at: at(fixture.selectionEnd),
        started_at: at(fixture.workerStart),
        completed_at: at(jobEnd),
        steps: [{ name: "Complete job", conclusion: "success", completed_at: at(stepEnd) }],
      });
    }
    writeTimingReceipts(root, "js", commit);
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", () => {});

    const timing = await verifyCompletedCloud("js", {
      directory: root,
      env: { GITHUB_SHA: commit, DOHC_WORKFLOW_HEAD_SHA: commit },
      outputDirectory,
      readJobs: async () => structuredClone(jobs),
    });
    assert.equal(timing.timing, "unmeasured");
    assert.equal(timing.contended, true);
    assert.equal(timing.spanSeconds, fixture.completedSeconds);
    assert.equal(timing.completionDelaySeconds, fixture.delay);
    assert.equal(
      timing.warning,
      `js timing unmeasured: ${fixture.completedSeconds}s exceeds the 300s target; GitHub took ${fixture.delay}s to mark finished jobs complete.`,
    );

    const overBudget = structuredClone(jobs);
    const slowWork = overBudget.find((job) => job.name === fixture.lastWork[0]);
    const delayed = overBudget.find((job) => job.name === fixture.lateJob[0]);
    slowWork.steps[0].completed_at = at(401);
    slowWork.completed_at = at(403);
    delayed.completed_at = at(401 + fixture.delay);
    assert.throws(
      () => completedGateTiming("js", overBudget, commit),
      (error) => {
        assert.equal(error.timing.timing, "over budget");
        assert.equal(error.timing.completionDelaySeconds, fixture.delay);
        return /exceeding its 400s budget/u.test(error.message);
      },
    );
  });
}

test("a re-run of failed jobs aggregates each part's receipt from the newest attempt that ran it", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  for (const scope of ["js", "rust"]) {
    const root = mkdtempSync(join(tmpdir(), "partial-rerun-")),
      outputDirectory = join(root, "aggregate"),
      jobs = withoutWaits(),
      commit = jobs[0].head_sha,
      [part, rerun, final] =
        scope === "js"
          ? ["worker-3", "JS worker 3", "JS worker 0"]
          : ["tests-3", "Rust tests 3", "Rust tests 0"];
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeTimingReceipts(root, scope, commit);
    const first = join(root, `${part}-1`, "result.json"),
      passed = readFileSync(first, "utf8");
    mkdirSync(join(root, `${part}-2`));
    writeFileSync(join(root, `${part}-2`, "result.json"), passed);
    writeFileSync(first, JSON.stringify({ ...JSON.parse(passed), verdict: "FAIL", completed: [] }));
    const rerunAt = Date.parse(jobs.find((job) => job.name === final).completed_at) + 3_600_000;
    for (const job of jobs) {
      job.created_at = new Date(rerunAt).toISOString();
      if (job.name === rerun) {
        job.started_at = job.created_at;
        job.completed_at = new Date(rerunAt + 200_000).toISOString();
      }
    }
    const run = () =>
      verifyCompletedCloud(scope, {
        directory: root,
        env: { GITHUB_SHA: commit, DOHC_WORKFLOW_HEAD_SHA: commit },
        outputDirectory,
        readJobs: async () => jobs,
      });
    const report = await run();
    assert.equal(report.verdict, "PASS");
    assert.equal(report.timing, "unmeasured");
    rmSync(join(root, `${part}-2`), { recursive: true });
    await assert.rejects(run(), new RegExp(`${part}|did not pass`, "u"));
  }
});

for (const [scope, finalJob, target, ceiling] of [
  ["js", "JS worker 0", 300, 400],
  ["rust", "Rust tests 0", 600, 700],
]) {
  test(`${scope} timing boundaries agree in full and completed receipts`, async (t) => {
    const parent = resolve(".agent-artifacts/verification");
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, "timing-boundaries-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outputDirectory = join(root, "aggregate"),
      summary = join(root, "summary.md");
    const commit = passingCloudJobs()[0].head_sha;
    const env = {
      GITHUB_SHA: commit,
      DOHC_WORKFLOW_HEAD_SHA: commit,
      GITHUB_STEP_SUMMARY: summary,
    };
    writeTimingReceipts(root, scope, commit);
    t.mock.method(console, "log", () => {});
    const warn = t.mock.method(console, "warn", () => {});
    for (const seconds of [target, target + 1, ceiling, ceiling + 1])
      for (const wait of [0, 30, 31]) {
        await t.test(`${seconds}s with ${wait}s runner wait`, async () => {
          const jobs = withoutWaits(),
            start = Date.parse(jobs[0].started_at);
          const final = jobs.find((job) => job.name === finalJob);
          final.completed_at = new Date(start + seconds * 1000).toISOString();
          withRunnerWait(jobs, finalJob, wait);
          const timing =
            seconds <= target
              ? "within budget"
              : wait > 30
                ? "unmeasured"
                : seconds <= ceiling
                  ? "over target"
                  : "over budget";
          const fails = timing === "over budget";
          const warning =
            timing === "over target"
              ? `${scope} timing over target: ${seconds}s exceeds the ${target}s target; the gate fails above ${ceiling}s.`
              : timing === "unmeasured"
                ? `${scope} timing unmeasured: ${seconds}s exceeds the ${target}s target; longest runner wait ${finalJob}: ${wait}s.`
                : undefined;
          const before = warn.mock.calls.length;
          const completedRun = verifyCompletedCloud(scope, {
            directory: root,
            env,
            outputDirectory,
            readJobs: async () => jobs,
          });
          if (fails) await assert.rejects(completedRun, /exceeding.*budget/u);
          else await completedRun;
          const full = JSON.parse(
            readFileSync(join(outputDirectory, `${scope}-result.json`), "utf8"),
          );
          const completed = JSON.parse(
            readFileSync(join(outputDirectory, `${scope}-completed-result.json`), "utf8"),
          );
          for (const report of [full, completed]) {
            assert.equal(report.complete, true);
            assert.equal(report.verdict, fails ? "FAIL" : "PASS");
            assert.equal(report.seconds, seconds);
            assert.equal(report.spanSeconds, seconds);
            assert.equal(report.targetSeconds, target);
            assert.equal(report.budgetSeconds, ceiling);
            assert.equal(report.contended, wait > 30);
            assert.equal(report.timing, timing);
            assert.equal(report.warning, warning);
          }
          assert.deepEqual(
            warn.mock.calls.slice(before).map((call) => call.arguments[0]),
            warning ? [`::warning::${warning}`] : [],
          );
          if (warning) {
            assert.equal(readFileSync(summary, "utf8"), warning + "\n");
            rmSync(summary);
          } else assert.equal(existsSync(summary), false);
        });
      }
  });
}

test("exhausted workflow allowance fails reads and downloads immediately with one annotation", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const message =
    "The repository's hourly GitHub API allowance for workflow runs is used up. Re-run all jobs after 2026-11-13T16:30:00.000Z.";
  for (const status of [403, 429])
    for (const operation of ["read", "download", "preparation download"]) {
      let requests = 0,
        pauses = 0;
      const request = async (url) => {
        requests++;
        if (operation === "preparation download" && url.includes("/artifacts?"))
          return apiResponse({ artifacts: [{ id: 42, name: "javascript-prepared-1" }] });
        return new Response(null, {
          status,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1794587400" },
        });
      };
      const options = {
        env: apiEnv,
        request,
        pause: async () => {
          pauses++;
        },
      };
      const api = cloudApi(options);
      const before = log.mock.calls.length;
      await assert.rejects(
        operation === "read"
          ? api.read("/artifacts")
          : operation === "download"
            ? api.download(42, 30_000, 60_000)
            : waitForPreparation("js", options),
        { message },
      );
      assert.equal(requests, operation === "preparation download" ? 2 : 1);
      assert.equal(pauses, 0);
      assert.equal(log.mock.calls.length, before + 1);
      assert.equal(
        log.mock.calls.at(-1).arguments[0],
        `::error title=GitHub API allowance used up::${message}`,
      );
    }
  for (const reset of [undefined, "soon"]) {
    const api = cloudApi({
      env: apiEnv,
      request: async () =>
        new Response("{}", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            ...(reset ? { "x-ratelimit-reset": reset } : {}),
          },
        }),
    });
    await assert.rejects(api.read("/artifacts"), {
      message:
        "The repository's hourly GitHub API allowance for workflow runs is used up. Re-run all jobs after the reset time.",
    });
  }
});
