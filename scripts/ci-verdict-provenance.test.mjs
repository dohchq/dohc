import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { requireCiPassVerdict } from "../tools/rust-engine-program/require-ci-pass-verdict.mjs";
import { JS_SHARDS } from "./verification/shards.mjs";
import { CLOUD_JOB_GRAPH, completedGateTiming } from "./verification/cloud-aggregate.mjs";
import { RUST_SHARDS } from "./verification/cloud-rust.mjs";
import { ciEvidence } from "./verification/verify.mjs";

// The checkout a verdict is being accepted for. The checker refuses to run
// without one, so every call here supplies it.
const CHECKOUT_HEAD = "1f47af310e5b8a1d3c9f0e7a2b4d6c8e1f2a3b4c";
const check = (log) => requireCiPassVerdict(log, () => CHECKOUT_HEAD);

test("a stalled worker checkout cannot hide another worker exceeding the JS budget", () => {
  const at = (seconds) => new Date(seconds * 1000).toISOString();
  const jobs = Object.values(CLOUD_JOB_GRAPH).flatMap(({ names }) =>
    names.map((name) => ({
      name,
      status: "completed",
      conclusion: "success",
      head_sha: CHECKOUT_HEAD,
      created_at: at(0),
      started_at: at(0),
      completed_at: at(1),
    })),
  );
  const worker = (index) => jobs.find((job) => job.name === `JS worker ${index}`);
  const checkout = {
    name: "Run actions/checkout@abc",
    conclusion: "success",
    started_at: at(1),
    completed_at: at(168),
  };
  Object.assign(worker(0), { completed_at: at(486), steps: [checkout] });
  worker(1).completed_at = at(314);
  const measure = () => completedGateTiming("js", jobs, CHECKOUT_HEAD);
  const result = measure();
  assert.equal(result.spanSeconds, 486);
  assert.equal(result.seconds, 349);
  assert.match(result.warning, /checkout/);
  worker(1).completed_at = at(401);
  assert.throws(measure, /401s/);
  worker(1).completed_at = at(314);
  checkout.completed_at = at(500);
  assert.throws(measure, /486s/);
});

const workflow = await readFile(
  new URL("../.github/workflows/pr-checks.yml", import.meta.url),
  "utf8",
);

const passVerdict =
  "- 2026-07-27T00:00:00.000Z | run-rust-checks | linux/x64 " +
  "(rust cfg x86_64/linux/gnu, head 1f47af31 clean, 11 reads) | PASS | " +
  "tree provenance=PASS " +
  "native target=PASS fixture drift=PASS fmt --check=PASS clippy -D warnings=PASS " +
  "test --workspace=PASS reader tests=PASS doctests=PASS build daemon=PASS " +
  "cargo-deny=PASS cargo-audit=PASS scratch leak=PASS";

test("canonical CI verdict requires every mandatory gate step to report PASS", () => {
  assert.doesNotThrow(() => check(passVerdict));
  assert.throws(
    () => check(passVerdict.replace("fixture drift=PASS", "fixture drift=SKIP")),
    /fixture drift/,
  );
  assert.throws(
    () => check(passVerdict.replace("cargo-deny=PASS", "cargo-deny=SKIP")),
    /cargo-deny/,
  );
  // Two runs sharing one worktree produced PASS and FAIL for the same commit,
  // and neither log could say which tree it read. A verdict without this row
  // is from a gate that never checked; a FAIL here is a run whose HEAD moved
  // mid-way, so its rows straddle two commits.
  assert.throws(() => check(passVerdict.replace("tree provenance=PASS ", "")), /tree provenance/);
  assert.throws(
    () => check(passVerdict.replace("tree provenance=PASS", "tree provenance=FAIL")),
    /tree provenance/,
  );
  // Drop this row and the platform in the verdict line is Node's unverified
  // claim again — a cross-compiled run recorded as native evidence.
  assert.throws(() => check(passVerdict.replace("native target=PASS ", "")), /native target/);
  // The advisory scan is the one that had been silently skipping: CI never
  // installed cargo-audit, so the gate probed, reported SKIP, and the verdict
  // check did not mind. Both halves are now required -- the tool is installed
  // and a SKIP fails.
  assert.throws(
    () => check(passVerdict.replace("cargo-audit=PASS", "cargo-audit=SKIP")),
    /cargo-audit/,
  );
  // The workspace run skips the ignored reader regressions, so a verdict
  // without this row says nothing about them.
  for (const replacement of ["", "reader tests=SKIP ", "reader tests=FAIL "]) {
    assert.throws(
      () => check(passVerdict.replace("reader tests=PASS ", replacement)),
      /reader tests/,
    );
  }
});

// These cases use string/boolean comparisons shared by JavaScript and Actions.
// Actionlint checks syntax; this helper does not model all Actions coercions.
// Read the actual expressions so a removed switch or dependency breaks the test.
function workflowExpression(
  expression,
  { github, vars = {}, inputs = {}, steps = {}, cancelled = false },
) {
  const source = expression
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/\bsteps\.([a-z0-9-]+)\b/g, 'steps["$1"]')
    .replaceAll(".outputs.cache-hit", '.outputs["cache-hit"]');
  return Function(
    "github",
    "vars",
    "inputs",
    "steps",
    "always",
    "cancelled",
    `return (${source});`,
  )(
    github,
    vars,
    inputs,
    steps,
    () => true,
    () => cancelled,
  );
}

function workflowContext({
  enabled = "",
  event = "pull_request",
  draft = false,
  fork = false,
  gate = "all",
} = {}) {
  return {
    github: {
      event_name: event,
      repository: "dohchq/dohc",
      event: {
        pull_request: {
          draft,
          head: { repo: { full_name: fork ? "contributor/dohc" : "dohchq/dohc" } },
        },
      },
    },
    vars: { BLACKSMITH_ENABLED: enabled },
    inputs: event === "workflow_dispatch" ? { gate } : {},
  };
}

test("Blacksmith keeps drafts and forks out", () => {
  const { jobs } = load(workflow);
  for (const draft of [false, true])
    for (const fork of [false, true]) {
      assert.equal(
        workflowExpression(jobs.changes.if, workflowContext({ enabled: "true", draft, fork })),
        !draft && !fork,
      );
    }
});

test("only a push to main can share a new Rust archive by its inputs", () => {
  const { on, jobs } = load(workflow);
  const build = jobs["rust-archive"].steps;
  const name = build.find((step) => step.id === "archive-artifact");
  const archive = build.find((step) => step.with?.path?.includes("rust-tests.tar.zst"));
  for (const event of Object.keys(on)) {
    for (const ref of ["refs/heads/main", "refs/heads/other", "refs/tags/main"]) {
      const context = workflowContext({ event });
      context.github.ref = ref;
      const shared = event === "push" && ref === "refs/heads/main";
      assert.equal(workflowExpression(name.env.SHARE_ARCHIVE, context), shared);
      assert.equal(
        workflowExpression(String(archive.with["retention-days"]), context),
        shared ? 12 : 7,
      );
    }
  }
});

test("every Rust shard uses the database made for this run, even when main supplied the binaries", () => {
  const { jobs } = load(workflow);
  const build = jobs["rust-archive"].steps;
  const tests = jobs["rust-tests"].steps;
  const archive = build.find((step) => step.with?.path?.includes("rust-tests.tar.zst"));
  const fixture = build.find((step) => step.with?.path?.includes("empty-store.db"));
  assert.notEqual(fixture.with.name, archive.with.name);
  assert.equal(fixture.if, undefined);
  assert.equal(fixture.with.overwrite, true);
  const download = tests.find((step) => step.with?.name === fixture.with.name);
  assert.ok(download.uses.startsWith("actions/download-artifact@"));
  assert.equal(fixture.with["retention-days"], 7);
  assert.equal(download.with["run-id"], "${{ github.run_id }}");
  assert.equal(download.with["github-token"], "${{ github.token }}");
  assert.equal(download.if, undefined);
  assert.equal(download.with.path + "/empty-store.db", fixture.with.path);
  assert.ok(
    tests.indexOf(download) < tests.findIndex((step) => step.run?.includes("cloud-rust.mjs tests")),
  );
  // A failed transfer may leave files on disk. A fresh compile must not see them.
  const reuse = build.find((step) => step.id === "reused-archive");
  assert.notEqual(reuse.with.path, download.with.path);
  assert.equal(reuse["continue-on-error"], true);
});

test("every JavaScript worker but the last, which only lints, installs the Rust toolchain", () => {
  const job = load(workflow).jobs["javascript-workers"];
  assert.deepEqual(
    job.strategy.matrix.shard,
    Array.from({ length: JS_SHARDS }, (_, index) => index),
  );
  const testing = job.steps.find((step) => step.run?.includes("rustup"));
  const lint = job.steps.find((step) => step.name === "Install dependencies for lint");
  assert.equal(testing.if, `matrix.shard != ${JS_SHARDS - 1}`);
  assert.equal(lint.if, `matrix.shard == ${JS_SHARDS - 1}`);
  for (const install of [testing, lint])
    assert.match(install.run, /pnpm install --frozen-lockfile/u);
  assert.doesNotMatch(lint.run, /rustup/u);
});

test("only pull requests and pushes to main build the Windows engine without optimization, and no check saves a cache", () => {
  const { on, jobs } = load(workflow);
  const build = jobs.windows.steps.find(
    (step) => step.name === "Build the desktop and Windows engine",
  );
  assert.equal(build.env.ENGINE_CACHED, "${{ steps.windows-engine-bin.outputs.cache-hit }}");
  const command = (event) =>
    build.run
      .split("\n")
      .find((line) => line.includes("run build:engine"))
      .replace(/\s*&\s*$/u, "")
      .replace(/\$\{\{.*?\}\}/gu, (part) => workflowExpression(part, workflowContext({ event })))
      .trim();
  const shipped = "pnpm --filter @dohc/desktop run build:engine --target x86_64-pc-windows-msvc";
  for (const event of Object.keys(on))
    assert.equal(
      command(event),
      ["pull_request", "push"].includes(event) ? `${shipped} --unoptimized` : shipped,
      event,
    );
  // The unoptimized engine sits at the path the optimized one is cached from.
  for (const [name, job] of Object.entries(jobs))
    for (const step of job.steps) {
      assert.doesNotMatch(step.uses ?? "", /^actions\/cache(?:\/save)?@/u, `${name} saves a cache`);
      if (step.uses?.startsWith("Swatinem/rust-cache@"))
        assert.equal(step.with["save-if"], false, `${name} saves its Rust cache`);
    }
  // Desktop Release, Warm CI caches, and the local release and preview builds must never ask for it.
  const { stdout } = spawnSync("git", ["grep", "-lF", "-e", "--unoptimized"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
  assert.deepEqual(stdout.trim().split("\n"), [
    ".github/workflows/pr-checks.yml",
    "apps/desktop/scripts/build-workspace-engine.mjs",
    "scripts/ci-verdict-provenance.test.mjs",
    "scripts/verification/artifact-inputs.test.mjs",
  ]);
});

test("a push to main runs every gate and never stops a run in progress", () => {
  const { on, jobs, concurrency } = load(workflow);
  const push = workflowContext({ event: "push" });
  Object.assign(push.github, { event: {}, ref: "refs/heads/main", run_id: 7, run_attempt: 1 });
  assert.deepEqual(on.push, { branches: ["main"] });
  assert.equal(workflowExpression(jobs.changes.if, push), true);
  for (const [gate, selected] of Object.entries(jobs.changes.outputs))
    assert.equal(workflowExpression(selected, push), true, gate);
  assert.equal(workflowExpression(concurrency["cancel-in-progress"], push), false);
  // Actions reads a missing property as empty; JavaScript throws on it.
  push.github.event = { pull_request: {}, merge_group: {} };
  const group = (run) =>
    concurrency.group.replace(/\$\{\{.*?\}\}/g, (part) =>
      workflowExpression(part, { ...push, github: { ...push.github, ...run } }),
    );
  assert.equal(group({ run_id: 8 }), group({}), "the newest merge replaces a waiting run");
  assert.notEqual(group({ run_attempt: 2 }), group({}), "a re-run waits on its own");
});

test("the final CI check rejects failed, cancelled, missing, and unexpectedly skipped gates", (t) => {
  const job = load(workflow).jobs.verification;
  assert.deepEqual(job.needs, [
    "changes",
    "javascript-engine",
    "javascript-prepare",
    "javascript-workers",
    "rust-archive",
    "rust-policy",
    "rust-tests",
    "android",
    "together",
    "windows",
    "new-tests",
  ]);
  assert.equal(workflowExpression(job.name, workflowContext()), "PR verification");
  assert.equal(
    workflowExpression(job.name, workflowContext({ event: "merge_group" })),
    "PR verification",
    "merge queue runs must report the required PR verification check name",
  );
  assert.equal(
    workflowExpression(job.name, workflowContext({ event: "push" })),
    "Main verification",
  );
  assert.equal(
    workflowExpression(job.name, workflowContext({ event: "workflow_dispatch", gate: "js" })),
    "Manual verification",
    "a partial manual run must not satisfy the PR check",
  );
  const verdictIndex = job.steps.findIndex((step) => step.name === "Require every selected gate");
  const jsDownloadIndex = job.steps.findIndex(
    (step) => step.with?.pattern === "verification-js-*-*",
  );
  const rustDownloadIndex = job.steps.findIndex(
    (step) => step.with?.pattern === "verification-rust-*-*",
  );
  assert.ok(jsDownloadIndex >= 0 && jsDownloadIndex < verdictIndex);
  assert.ok(rustDownloadIndex >= 0 && rustDownloadIndex < verdictIndex);
  assert.equal(
    job.steps[jsDownloadIndex].if,
    "needs.javascript-prepare.result == 'success' && needs.javascript-workers.result == 'success'",
  );
  assert.equal(
    job.steps[rustDownloadIndex].if,
    "needs.rust-archive.result == 'success' && needs.rust-policy.result == 'success' && needs.rust-tests.result == 'success'",
  );
  const directory = mkdtempSync(join(tmpdir(), "completed-flaky-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal(
    job.steps[verdictIndex].env.DOHC_WORKFLOW_HEAD_SHA,
    "${{ github.event.pull_request.head.sha || github.sha }}",
  );
  const setupIndex = job.steps.findIndex((step) => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(
    setupIndex >= 0 && setupIndex < verdictIndex,
    "verdicts need the selected Node on PATH",
  );
  assert.equal(job.steps[setupIndex].with["node-version"], "24");
  const source = job.steps[verdictIndex].run.match(/<<'NODE'\n([\s\S]*)\nNODE\s*$/)?.[1];
  assert.ok(source, "the final check must execute its verdict");
  const started = Date.parse("2026-11-09T00:00:00Z");
  const jobNames = Object.values(CLOUD_JOB_GRAPH).flatMap((node) => node.names);
  const completed = jobNames.map((name) => ({
    name,
    status: "completed",
    conclusion: "success",
    head_sha: "head",
    created_at: new Date(started).toISOString(),
    started_at: new Date(started).toISOString(),
    completed_at: new Date(started + 100_000).toISOString(),
  }));
  const writeReceipts = (base, scope, commit) => {
    const target = join(base, scope);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    const count = scope === "js" ? JS_SHARDS : RUST_SHARDS;
    const all = Array.from({ length: count }, (_, i) => `task-${i}`);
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
            {
              part: "policy",
              steps: [
                "tree provenance",
                "native target",
                "fixture drift",
                "fmt --check",
                "clippy -D warnings",
                "doctests",
                "cargo-deny",
                "cargo-audit",
                "scratch leak",
              ].map((name) => ({ name, status: "PASS" })),
            },
            {
              part: "archive-0",
              planned: all,
              steps: [{ name: "test fixtures", verdict: "PASS" }],
            },
            ...all.map((id, index) => ({
              part: `tests-${index}`,
              planned: all,
              assigned: [id],
              completed: [id],
              steps: index === 1 ? [{ name: "reader tests", verdict: "PASS" }] : [],
            })),
          ];
    for (const row of records) {
      const folder = join(target, `verification-${scope}-${row.part}-1`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, "result.json"),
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
  };
  const run = (jobs, event = "pull_request", checkout = "head") => {
    const receiptsRoot = join(directory, "downloaded");
    writeReceipts(receiptsRoot, "js", checkout);
    writeReceipts(receiptsRoot, "rust", checkout);
    const checkedSource = source.replace(
      "verifyCompletedCloud(gate, { directory })",
      `verifyCompletedCloud(gate, { directory: ${JSON.stringify(receiptsRoot)} + '/' + gate, outputDirectory: ${JSON.stringify(directory)} })`,
    );
    return spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `globalThis.fetch = async () => Response.json({jobs: JSON.parse(process.env.TIMING_JOBS)});\n${checkedSource}`,
      ],
      {
        env: {
          ...process.env,
          JOBS: JSON.stringify({
            "new-tests": { result: event === "pull_request" ? "success" : "skipped" },
            ...jobs,
          }),
          EVENT_NAME: event,
          REQUESTED_GATE: "all",
          TIMING_JOBS: JSON.stringify(completed),
          GITHUB_API_URL: "https://api.invalid",
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_SHA: checkout,
          DOHC_WORKFLOW_HEAD_SHA: "head",
          GITHUB_TOKEN: "fixture",
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
  };
  const gateJobs = {
    js: ["javascript-workers"],
    rust: ["rust-archive", "rust-policy", "rust-tests"],
    android: ["android"],
    together: ["together"],
    windows: ["windows"],
  };
  const gates = Object.keys(gateJobs);
  const jobs = (...selected) => {
    const result = (ran) => ({ result: ran ? "success" : "skipped" });
    return {
      changes: {
        result: "success",
        outputs: Object.fromEntries(gates.map((gate) => [gate, String(selected.includes(gate))])),
      },
      "javascript-engine": result(selected.includes("js") || selected.includes("rust")),
      "javascript-prepare": result(selected.includes("js") || selected.includes("rust")),
      ...Object.fromEntries(
        gates.flatMap((gate) =>
          gateJobs[gate].map((name) => [name, result(selected.includes(gate))]),
        ),
      ),
    };
  };
  const all = jobs(...gates),
    none = jobs();
  assert.equal(run(all).status, 0);
  assert.equal(run(none).status, 0);
  for (const result of ["failure", "cancelled", "skipped"])
    assert.equal(run({ ...none, "new-tests": { result } }).status, 1, `new tests ${result}`);
  for (const name of [
    "javascript-engine",
    "javascript-prepare",
    ...Object.values(gateJobs).flat(),
  ]) {
    for (const result of ["failure", "skipped"])
      assert.equal(run({ ...all, [name]: { result } }).status, 1, `${name} ${result}`);
    assert.equal(run({ ...none, [name]: { result: "success" } }).status, 1, `${name} unselected`);
  }
  for (const result of ["cancelled", undefined])
    assert.equal(run({ ...all, "rust-tests": { result } }).status, 1);
  for (const result of ["failure", "cancelled", "skipped", undefined])
    assert.equal(run({ ...all, changes: { result } }).status, 1);
  const missing = (gate, base) => ({
    ...base,
    changes: { result: "success", outputs: { ...base.changes.outputs, [gate]: undefined } },
  });
  for (const gate of gates)
    assert.equal(run(missing(gate, none)).status, 1, `a missing ${gate} selection fails`);
  assert.equal(run(all, "workflow_dispatch").status, 0);
  assert.equal(run({ ...all, android: { result: "skipped" } }, "workflow_dispatch").status, 1);
  assert.equal(
    run(jobs("js"), "pull_request", "merge-head").status,
    0,
    "PR job metadata identifies the branch head while checkout and proof identify the merge commit",
  );
  assert.equal(
    run(jobs("js"), "merge_group").status,
    0,
    "merge_group runs verify selected gates and report against the merge group head",
  );
  assert.equal(
    run(missing("js", none), "merge_group").status,
    1,
    "merge_group rejects missing gate selection just like pull_request",
  );
  assert.equal(run(all, "push").status, 0);
  assert.equal(run(missing("js", none), "push").status, 1, "push rejects missing gate selection");
});

test("both browser jobs run, and only editing waits for an engine", () => {
  const { together } = load(workflow).jobs;
  assert.deepEqual(together.needs, ["changes"]);
  assert.equal(together.strategy["fail-fast"], false);
  const suites = together.strategy.matrix.suite;
  assert.deepEqual(suites, ["editing together", "share page"]);
  assert.deepEqual(ciEvidence({ together: true }), suites);
  assert.equal(together.name, "${{ matrix.suite }}");
  const simulate = (suite, hit, broken = []) => {
    const steps = {},
      ran = [];
    const matches = (condition) =>
      workflowExpression(String(condition).replaceAll("matrix.suite", JSON.stringify(suite)), {
        github: {},
        steps,
      });
    let failed = false;
    for (const step of together.steps) {
      const name = step.id ?? step.name ?? step.uses.split("@")[0];
      const chosen = (!failed || step.if?.includes("always()")) && matches(step.if ?? true);
      const outcome = !chosen ? "skipped" : broken.includes(name) ? "failure" : "success";
      if (step.id) steps[step.id] = { outcome, outputs: { "cache-hit": String(chosen && hit) } };
      if (chosen) ran.push(name);
      if (outcome === "failure" && !step["continue-on-error"]) failed = true;
    }
    return { ran, failed, image: matches(together.services.postgres.image) };
  };
  const share = "Open and use share links",
    edit = "Edit together";
  const prepare = "Prepare the cached engine and share page";
  const command = (name) => together.steps.find((step) => step.name === name).run;
  assert.match(command(share), /pnpm --filter @dohc\/share-web test:e2e/u);
  assert.match(
    command(prepare),
    /assertPrepared[^]*stage-engine-reader\.mjs[^]*wait "\$reader"[^]*wait "\$browser"/u,
  );
  assert.equal(command(edit), "pnpm test:together");
  for (const hit of [true, false]) {
    const sharing = simulate("share page", hit);
    assert.equal(sharing.image, "postgres:17-alpine");
    assert.equal(sharing.failed, false);
    assert.ok(sharing.ran.includes(share));
    for (const name of [edit, prepare, "linux-engine-bin", "wait-prepared"])
      assert.ok(!sharing.ran.includes(name));
    assert.ok(simulate("share page", hit, [share]).failed);
    const editing = simulate("editing together", hit);
    assert.equal(editing.image, "");
    assert.equal(editing.failed, false);
    assert.ok(!editing.ran.includes(share) && editing.ran.includes(edit));
    assert.equal(editing.ran.includes(prepare), hit);
    for (const name of ["wait-prepared", "unpack-prepared"])
      assert.equal(editing.ran.includes(name), !hit);
    assert.ok(simulate("editing together", hit, [edit]).failed);
    for (const broken of [
      ["Install dependencies"],
      ...(hit
        ? [[prepare]]
        : [
            ["Install the browser"],
            ["wait-prepared"],
            ["prepared-download", "prepared-download-again"],
            ["unpack-prepared"],
          ]),
    ]) {
      const result = simulate("editing together", hit, broken);
      assert.ok(result.failed && !result.ran.includes(edit));
    }
  }
  const retry = simulate("editing together", false, ["prepared-download"]);
  assert.ok(
    !retry.failed && retry.ran.includes("prepared-download-again") && retry.ran.includes(edit),
  );
});

test("workflows reject self-hosted runner labels", async () => {
  const directory = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
  const files = (await readdir(directory, { recursive: true })).filter((file) =>
    /\.ya?ml$/i.test(file),
  );
  assert.ok(files.length > 0);
  const unsafe = [];
  for (const file of files) {
    const source = await readFile(join(directory, file), "utf8");
    if (/self-hosted/i.test(source)) unsafe.push(file);
  }
  assert.deepEqual(unsafe, [], "unrestricted runner labels");
});
