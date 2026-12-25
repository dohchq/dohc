import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { load } from "js-yaml";
import {
  assertTaskCoverage,
  desktopProofFiles,
  javascriptGroups,
  javascriptTasks,
  partitionJavascript,
} from "./shards.mjs";
import { readWorkspacePackages } from "./selection.mjs";
import { desktopProofTags } from "./verify.mjs";
import { aggregateJavascript, aggregateRust } from "./cloud-aggregate.mjs";
import { JS_SHARDS } from "./cloud.mjs";
import {
  RUST_ARCHIVE_PROOFS,
  RUST_POLICY_STEPS,
  RUST_READER_SHARD,
  RUST_SHARDS,
  RUST_TEST_PROOFS,
} from "./cloud-rust.mjs";

// Planning opens Vitest over every proof, so the tests that only read this plan share one.
let documentationTasks;
const documentationPlan = () =>
  (documentationTasks ??= javascriptTasks({ changed: ["docs/guide.md"], proofs: true }));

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
  const tasks = await documentationPlan();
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
  // The PR checks give this worker no Rust toolchain, so it runs nothing but lint.
  assert.deepEqual(
    shards[JS_SHARDS - 1].map((group) => group.id),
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

test("a desktop proof whose tests sit in several spec files runs one task per file", async () => {
  const tasks = await documentationPlan();
  const desktop = tasks.filter((task) => task.kind === "desktop");
  // The share proofs sit in several files; one of them alone takes over two minutes.
  const shares = desktopProofFiles("@canvas-cutover-shares");
  assert.ok(shares.length > 1);
  assert.ok(shares.includes("apps/desktop/e2e/canvas-share-cli.spec.ts"));
  for (const tag of desktopProofTags().required) {
    const files = desktopProofFiles(tag);
    assert.ok(files.length, tag);
    assert.deepEqual(
      desktop.filter((task) => task.tag === tag).map(({ id, file }) => ({ id, file })),
      files.length === 1
        ? [{ id: `desktop:${tag}`, file: undefined }]
        : files.map((file) => ({ id: `desktop:${tag}:${file}`, file })),
    );
  }
  assert.equal(
    desktop.length,
    desktopProofTags().required.flatMap((tag) => desktopProofFiles(tag)).length,
  );
  // The files are the ones Playwright itself finds each proof's tests in, so a split drops none.
  const listing = spawnSync(
    process.execPath,
    [
      "apps/desktop/scripts/run-playwright.mjs",
      "--config",
      "apps/desktop/playwright.config.ts",
      "--list",
      "--reporter=json",
      "--grep",
      desktopProofTags().required.join("|"),
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(listing.status, 0, listing.stderr);
  const listed = JSON.parse(listing.stdout).suites.flatMap((suite) => {
    const titles = [];
    const walk = (node, path) => {
      for (const spec of node.specs ?? [])
        titles.push([...path, spec.title, ...spec.tags.map((tag) => `@${tag}`)].join(" "));
      for (const child of node.suites ?? []) walk(child, [...path, child.title]);
    };
    walk(suite, []);
    const file = `apps/desktop/e2e/${suite.file.replaceAll("\\", "/")}`;
    return titles.map((title) => ({ file, title }));
  });
  for (const tag of desktopProofTags().required)
    assert.deepEqual(
      [
        ...new Set(listed.filter(({ title }) => title.includes(tag)).map(({ file }) => file)),
      ].sort(),
      desktopProofFiles(tag),
      tag,
    );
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

test("the Rust test jobs are the planner's shards, and the reader shard installs what its tests need", () => {
  const workflow = new URL("../../.github/workflows/pr-checks.yml", import.meta.url);
  const job = load(readFileSync(workflow, "utf8")).jobs["rust-tests"];
  assert.deepEqual(
    job.strategy.matrix.shard,
    Array.from({ length: RUST_SHARDS }, (_, index) => index),
  );
  const install = job.steps.find((step) => step.name === "Install dependencies");
  assert.equal(install.if, `matrix.shard == ${RUST_READER_SHARD}`);
});
