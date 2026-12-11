import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { requireCiPassVerdict } from "../tools/rust-engine-program/require-ci-pass-verdict.mjs";
import { JS_SHARDS } from "./verification/shards.mjs";
import { CLOUD_JOB_GRAPH } from "./verification/cloud-aggregate.mjs";
import { ENGINE_CACHE_WARM_PATHS } from "./verification/build.mjs";
import { RUST_READER_SHARD, RUST_SHARDS } from "./verification/cloud-rust.mjs";
import {
  HEAD_REFLOG_RECOVERY,
  classifyTreeProvenance,
  readTreeState,
} from "../tools/rust-engine-program/tree-provenance.mjs";

// The checkout a verdict is being accepted for. The checker refuses to run
// without one, so every call here supplies it; the tests that exercise the
// commit check itself call `requireCiPassVerdict` directly.
const CHECKOUT_HEAD = "1f47af310e5b8a1d3c9f0e7a2b4d6c8e1f2a3b4c";
const check = (log, resolveHead = () => CHECKOUT_HEAD) => requireCiPassVerdict(log, resolveHead);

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

test("a required step is matched by its whole name, not as a substring", () => {
  const forged = passVerdict.replace("native target=PASS", "not-native target=PASS");
  assert.throws(() => check(forged), /native target/);

  assert.doesNotThrow(() =>
    check(passVerdict.replace("native target=PASS", "not-native target=PASS native target=PASS")),
  );

  assert.throws(
    () => check(passVerdict.replace("native target=PASS", "native target=SKIP native target=PASS")),
    /2 rows for required CI gate step `native target`/,
  );
});

test("the verdict is read from its own field, not found anywhere in the line", () => {
  // A failed run can quote `| PASS |` inside a step's reason, and the quote
  // does not split the line into more fields when it carries no outer spaces.
  const forged = passVerdict.replace(
    "| PASS | tree provenance=PASS",
    "| FAIL | tree provenance=PASS[the run before this one said x| PASS |y]",
  );
  assert.throws(() => check(forged), /verdict field reads `FAIL`/);
});

test("a PASS summary may not carry a `[reason]`, so no row can hide in one", () => {
  // Each forgery deletes the last required row and writes its name inside
  // another row's reason. Only a failed run writes a reason, so a PASS line
  // carrying one is already not a line this gate produced -- and reading the
  // reason at all is what makes the forgery work, because free-form text has
  // no end a reader can find. The second vector proves it: whichever `]` the
  // reader treats as the close, the other reading mints rows from the text.
  for (const forgery of [
    "other=SKIP[x=cargo-audit=PASS]",
    "other=SKIP[x] cargo-audit=PASS z=SKIP[y]]",
  ]) {
    assert.throws(
      () => check(passVerdict.replace("cargo-audit=PASS", forgery)),
      /step row `other=SKIP` carries a `\[reason\]`/,
      forgery,
    );
  }
});

test("the verdict must name THIS checkout's commit, not any commit", () => {
  assert.throws(
    () =>
      requireCiPassVerdict(
        passVerdict.replace("head 1f47af31", "head deadbeef"),
        () => CHECKOUT_HEAD,
      ),
    /verdict examined `deadbeef` but this checkout is at `1f47af31`/,
  );
  // The producer writes 8 characters and `git rev-parse` answers with 40, so
  // the stamp is a prefix of the checkout's SHA — in that direction only.
  assert.doesNotThrow(() => requireCiPassVerdict(passVerdict, () => CHECKOUT_HEAD));
  assert.doesNotThrow(() =>
    requireCiPassVerdict(
      passVerdict.replace("head 1f47af31", `head ${CHECKOUT_HEAD}`),
      () => CHECKOUT_HEAD,
    ),
  );
  // A prefix of the stamp is not the stamp: an eight-character claim is not
  // answered by a checkout that agrees on seven.
  assert.throws(
    () => requireCiPassVerdict(passVerdict, () => `1f47af39${CHECKOUT_HEAD.slice(8)}`),
    /verdict examined `1f47af31`/,
  );
  assert.throws(
    () => requireCiPassVerdict(passVerdict, () => null),
    /could not answer `git rev-parse HEAD`/,
  );
  assert.throws(() => requireCiPassVerdict(passVerdict), /needs a resolveHead\(\)/);
});

// No frozen copy of a verdict line lives here: a copy goes stale whenever the
// producer changes. `scripts/rust-gate-artifact.test.mjs` runs the real
// producer and feeds its evidence line to this checker.

// These cases use string/boolean comparisons shared by JavaScript and Actions.
// Actionlint checks syntax; this helper does not model all Actions coercions.
// Read the actual expressions so a removed switch or dependency breaks the test.
function workflowExpression(
  expression,
  { github, vars = {}, inputs = {}, needs = {}, cancelled = false },
) {
  const source = expression
    .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/needs\.([a-z0-9-]+)\b/g, 'needs["$1"]');
  return Function(
    "github",
    "vars",
    "inputs",
    "needs",
    "fromJSON",
    "format",
    "always",
    "cancelled",
    `return (${source});`,
  )(
    github,
    vars,
    inputs,
    needs,
    JSON.parse,
    (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[index]),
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
  size = "4",
  provider = "github",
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
    inputs:
      event === "workflow_dispatch" ? { gate, runner_size: size, runner_provider: provider } : {},
  };
}

// The Windows package job uses GitHub's Windows runner in every mode.

test("Blacksmith keeps drafts and forks out and bounds manual runner sizes", () => {
  const { jobs, concurrency } = load(workflow);
  for (const draft of [false, true])
    for (const fork of [false, true]) {
      assert.equal(
        workflowExpression(jobs.changes.if, workflowContext({ enabled: "true", draft, fork })),
        !draft && !fork,
      );
    }
  for (const event of ["pull_request", "merge_group", "workflow_dispatch"]) {
    assert.equal(
      workflowExpression(concurrency["cancel-in-progress"], workflowContext({ event })),
      event === "pull_request",
    );
  }
  assert.match(concurrency.group, /github\.event_name/, "manual runs must not replace PR checks");
  assert.match(
    concurrency.group,
    /github\.event\.merge_group\.head_sha/,
    "each merge group commit gets its own concurrency group",
  );
  for (const size of ["4", "8", "32", ""]) {
    const context = workflowContext({ enabled: "true", event: "workflow_dispatch", size });
    for (const name of ["javascript-workers", "rust-archive", "rust-tests"]) {
      assert.deepEqual(workflowExpression(jobs[name]["runs-on"], context), [
        `blacksmith-${size === "8" ? "8" : "4"}vcpu-ubuntu-2404`,
      ]);
    }
    for (const name of ["changes", "verification"]) {
      assert.deepEqual(workflowExpression(jobs[name]["runs-on"], context), [
        "blacksmith-2vcpu-ubuntu-2404",
      ]);
    }
  }
  // Confinement needs Landlock, including when the other jobs use Blacksmith.
  assert.deepEqual(
    workflowExpression(jobs["javascript-prepare"]["runs-on"], workflowContext({ enabled: "true" })),
    ["ubuntu-24.04"],
  );
  for (const name of ["javascript-prepare", "javascript-workers"])
    assert.equal(jobs[name].env.DOHC_CONFINEMENT_SUITES, "exclude");
  for (const name of ["rust-archive", "rust-tests", "rust-policy"])
    assert.equal(jobs[name].env.NEXTEST_PROFILE, "without-confinement");
  assert.equal(jobs["rust-archive"].needs, "changes");
  assert.deepEqual(jobs["rust-tests"].needs, ["changes", "rust-archive"]);
  for (const js of ["true", "false"])
    for (const rust of ["true", "false"])
      for (const android of ["true", "false"]) {
        const context = {
          ...workflowContext({ enabled: "true" }),
          needs: {
            changes: { result: "success", outputs: { js, rust, android } },
            "rust-archive": { result: rust === "true" ? "success" : "skipped" },
          },
        };
        assert.equal(workflowExpression(jobs["javascript-workers"].if, context), js === "true");
        for (const name of ["rust-archive", "rust-tests", "rust-policy"])
          assert.equal(workflowExpression(jobs[name].if, context), rust === "true");
        assert.equal(
          workflowExpression(jobs["javascript-prepare"].if, context),
          js === "true" || rust === "true",
        );
        assert.equal(workflowExpression(jobs.android.if, context), android === "true");
      }
  for (const together of ["true", "false"]) {
    const context = {
      ...workflowContext({ enabled: "true" }),
      needs: {
        changes: { result: "success", outputs: { js: "true", together } },
        "javascript-prepare": { result: "success" },
      },
    };
    assert.equal(workflowExpression(jobs.together.if, context), together === "true");
  }
  // The Windows package job builds everything it runs, so it needs no other selection.
  for (const windows of ["true", "false"]) {
    const context = {
      ...workflowContext({ enabled: "true" }),
      needs: { changes: { result: "success", outputs: { js: "false", windows } } },
    };
    assert.equal(workflowExpression(jobs.windows.if, context), windows === "true");
  }
  for (const gate of ["all", "js", "rust", "android", "together", "windows"]) {
    const context = {
      ...workflowContext({ event: "workflow_dispatch", gate }),
      needs: {
        changes: { result: "success", outputs: {} },
        "rust-archive": { result: gate === "all" || gate === "rust" ? "success" : "skipped" },
      },
    };
    assert.equal(
      workflowExpression(jobs["javascript-workers"].if, context),
      gate === "all" || gate === "js",
    );
    assert.equal(
      workflowExpression(jobs["rust-archive"].if, context),
      gate === "all" || gate === "rust",
    );
    // Android and the Windows package use nothing that shared preparation builds.
    assert.equal(
      workflowExpression(jobs["javascript-prepare"].if, context),
      !["android", "windows"].includes(gate),
    );
    assert.equal(
      workflowExpression(jobs.android.if, context),
      gate === "all" || gate === "android",
    );
    // The editing-together job starts what shared preparation builds, so its own dispatch runs that too.
    assert.equal(
      workflowExpression(jobs.together.if, context),
      gate === "all" || gate === "together",
    );
    assert.equal(
      workflowExpression(jobs.windows.if, context),
      gate === "all" || gate === "windows",
    );
    for (const result of ["success", "failure", "skipped"]) {
      const selected = {
        ...context,
        needs: {
          changes: { result: "success", outputs: {} },
          "rust-archive": { result },
        },
      };
      for (const name of ["rust-archive", "rust-policy"]) {
        assert.match(
          jobs[name].if,
          /^always\(\)/,
          "Rust siblings must retain failure evidence when a sibling fails",
        );
        assert.equal(
          workflowExpression(jobs[name].if, selected),
          gate === "all" || gate === "rust",
        );
      }
      assert.equal(
        workflowExpression(jobs["rust-tests"].if, selected),
        (gate === "all" || gate === "rust") && result === "success",
      );
    }
    for (const result of ["failure", "skipped", "cancelled"]) {
      const failedSelection = {
        ...context,
        needs: { changes: { result, outputs: {} }, "rust-archive": { result: "skipped" } },
      };
      for (const name of ["rust-archive", "rust-tests", "rust-policy"])
        assert.equal(workflowExpression(jobs[name].if, failedSelection), false);
    }
  }
});

test("shared preparation runs confinement after publishing worker artifacts", () => {
  const { jobs } = load(workflow),
    prepare = jobs["javascript-prepare"];
  // Rust tests read build-time paths, so the archive and its consumers share one runner type.
  for (const name of ["rust-tests", "rust-archive", "rust-policy"])
    assert.equal(jobs[name]["runs-on"], jobs["rust-archive"]["runs-on"], name);
  const preparedUpload = prepare.steps.findIndex(
    (step) => step.with?.name === "javascript-prepared-${{ github.run_attempt }}",
  );
  assert.ok(
    prepare.steps.findIndex((step) => step.uses?.startsWith("taiki-e/install-action@")) >
      preparedUpload,
  );
  const build = prepare.steps.findIndex((step) => step.name === "Build compiler confinement tests");
  assert.ok(build > preparedUpload);
  assert.ok(
    preparedUpload > prepare.steps.findIndex((step) => step.name === "Pack prepared artifacts"),
  );
  assert.ok(!prepare.steps.some((step) => step.uses?.startsWith("actions/download-artifact@")));
  assert.ok(
    !prepare.steps.some((step) => step.with?.name === "compiler-tests-${{ github.run_attempt }}"),
  );
  assert.equal(
    prepare.steps[build].run,
    "cargo nextest run --locked --package dohc-compiler-owner --no-run",
  );
  assert.doesNotMatch(
    prepare.steps.find((step) => step.name === "Pack prepared artifacts").run,
    /packages\/app-backend-runtime\/dist/u,
  );
  const confinement = prepare.steps.findIndex((step) => step.name === "Compiler confinement");
  assert.ok(confinement > build);
  const upload = prepare.steps.findIndex(
    (step) => step.with?.name === "verification-confinement-compiler-${{ github.run_attempt }}",
  );
  assert.ok(upload > confinement);
  assert.equal(prepare.steps[upload].if, "always()");
  assert.equal(prepare.steps[upload].with.path, ".agent-artifacts/confinement/compiler.*");
  assert.ok(
    !prepare.steps.some((step) => step.with?.name?.startsWith("verification-confinement-relay-")),
  );
  const compiler = prepare.steps[confinement].run;
  assert.match(
    compiler,
    /env -u DOHC_CONFINEMENT_SUITES cargo nextest run --locked --package dohc-compiler-owner --retries=0 --no-tests=fail/,
  );
  assert.match(
    compiler,
    /scripts\/compiler-process\.test\.mjs scripts\/stage-app-compiler\.test\.mjs/,
  );
  for (const pattern of [/grep -qx '# skipped 0'/, /grep -qx '# todo 0'/, /! grep -qx '# pass 0'/])
    assert.match(compiler, pattern);
  assert.match(compiler, /DOHC_CONFINEMENT_SUITES=only pnpm/);
  assert.match(compiler, /\(compiler\) > .*compiler\.log 2>&1 &/);
  assert.match(compiler, /wait "\$compiler_pid" \|\| compiler_status=\$\?/);
  assert.match(compiler, /test "\$compiler_status" -eq 0/);
});

test("the Windows package job runs the release's packaged smoke and receives no secrets", async () => {
  const job = load(workflow).jobs.windows;
  const release = load(
    await readFile(new URL("../.github/workflows/desktop-release.yml", import.meta.url), "utf8"),
  );
  const smoke = release.jobs.build.steps.find((step) => step.name === "Windows packaged smoke");
  const opened = job.steps.at(-1);
  assert.equal(opened.name, "Open and use the packaged app");
  assert.equal(opened.run, smoke.run);
  assert.equal(opened.shell, smoke.shell);
  // The smoke opens the unpacked app that the step before it packs.
  assert.match(job.steps.at(-2).run, /electron-builder --publish never --x64 --dir$/u);
  assert.match(opened.run, /--binary apps\/desktop\/release\/win-unpacked\/dohc\.exe/u);
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|github\.token/u);
  assert.equal(job.environment, undefined);
});

// One runner per matrix leg: the gates split by shard, the browser job by suite.

test("the final CI check rejects failed, cancelled, missing, and unexpectedly skipped gates", (t) => {
  const job = load(workflow).jobs.verification;
  assert.deepEqual(job.needs, [
    "changes",
    "javascript-prepare",
    "javascript-workers",
    "rust-archive",
    "rust-policy",
    "rust-tests",
    "android",
    "together",
    "windows",
  ]);
  assert.equal(workflowExpression(job.name, workflowContext()), "PR verification");
  assert.equal(
    workflowExpression(job.name, workflowContext({ event: "merge_group" })),
    "PR verification",
    "merge queue runs must report the required PR verification check name",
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
  const run = (jobs, event = "pull_request", gate = "all", rows = completed, checkout = "head") => {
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
          JOBS: JSON.stringify(jobs),
          EVENT_NAME: event,
          REQUESTED_GATE: gate,
          TIMING_JOBS: JSON.stringify(rows),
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
  const jobs = (
    js,
    rust,
    jsResult,
    rustResult,
    confinementResult = jsResult === "success" || rustResult === "success" ? "success" : "skipped",
    android = "false",
    androidResult = android === "true" ? "success" : "skipped",
  ) => ({
    changes: {
      result: "success",
      outputs: { js, rust, android, together: "false", windows: "false" },
    },
    "javascript-workers": { result: jsResult },
    "rust-archive": { result: rustResult },
    "rust-policy": { result: rustResult },
    "rust-tests": { result: rustResult },
    "javascript-prepare": { result: confinementResult },
    android: { result: androidResult },
    together: { result: "skipped" },
    windows: { result: "skipped" },
  });
  // The editing-together check completes as selected, like a gate.
  {
    const selected = (choice, result) => {
      const base = jobs("true", "false", "success", "skipped");
      return {
        ...base,
        changes: { result: "success", outputs: { ...base.changes.outputs, together: choice } },
        together: { result },
      };
    };
    assert.equal(run(selected("true", "success")).status, 0);
    for (const result of ["failure", "cancelled", "skipped", undefined])
      assert.equal(run(selected("true", result)).status, 1);
    assert.equal(run(selected("false", "success")).status, 1);
    assert.equal(run(selected(undefined, "skipped")).status, 1, "a missing selection fails");
    // Its own dispatch runs shared preparation and nothing else.
    const alone = {
      ...jobs(undefined, undefined, "skipped", "skipped", "success"),
      together: { result: "success" },
    };
    assert.equal(run(alone, "workflow_dispatch", "together").status, 0);
    for (const name of ["together", "javascript-prepare"])
      assert.equal(
        run({ ...alone, [name]: { result: "skipped" } }, "workflow_dispatch", "together").status,
        1,
        name,
      );
  }
  // The Windows package check completes as selected, like a gate.
  {
    const selected = (choice, result) => {
      const base = jobs("true", "false", "success", "skipped");
      return {
        ...base,
        changes: { result: "success", outputs: { ...base.changes.outputs, windows: choice } },
        windows: { result },
      };
    };
    assert.equal(run(selected("true", "success")).status, 0);
    for (const result of ["failure", "cancelled", "skipped", undefined])
      assert.equal(run(selected("true", result)).status, 1);
    assert.equal(run(selected("false", "success")).status, 1);
    assert.equal(run(selected(undefined, "skipped")).status, 1, "a missing selection fails");
    // Its own dispatch starts no JavaScript, Rust, or shared preparation job.
    const alone = {
      ...jobs(undefined, undefined, "skipped", "skipped", "skipped"),
      windows: { result: "success" },
    };
    assert.equal(run(alone, "workflow_dispatch", "windows").status, 0);
    assert.equal(
      run({ ...alone, windows: { result: "skipped" } }, "workflow_dispatch", "windows").status,
      1,
    );
    for (const name of ["javascript-workers", "rust-archive", "javascript-prepare"])
      assert.equal(
        run({ ...alone, [name]: { result: "success" } }, "workflow_dispatch", "windows").status,
        1,
        name,
      );
  }
  for (const js of ["true", "false"])
    for (const rust of ["true", "false"])
      for (const android of ["true", "false"]) {
        const valid = jobs(
          js,
          rust,
          js === "true" ? "success" : "skipped",
          rust === "true" ? "success" : "skipped",
          undefined,
          android,
        );
        assert.equal(run(valid).status, 0);
        for (const name of [
          "javascript-workers",
          "rust-archive",
          "rust-policy",
          "rust-tests",
          "javascript-prepare",
          "android",
        ])
          for (const result of ["failure", "cancelled", undefined]) {
            assert.equal(run({ ...valid, [name]: { result } }).status, 1);
          }
        for (const name of [
          "javascript-workers",
          "rust-archive",
          "rust-policy",
          "rust-tests",
          "javascript-prepare",
          "android",
        ]) {
          const opposite = valid[name].result === "success" ? "skipped" : "success";
          assert.equal(run({ ...valid, [name]: { result: opposite } }).status, 1);
        }
      }
  assert.equal(
    run({
      ...jobs("false", "false", "skipped", "skipped"),
      changes: {
        result: "success",
        outputs: { js: "false", rust: "false", together: "false", windows: "false" },
      },
    }).status,
    1,
    "a missing Android selection fails",
  );
  for (const result of ["failure", "cancelled", "skipped", undefined]) {
    assert.equal(
      run({ ...jobs("true", "true", "success", "success"), changes: { result } }).status,
      1,
    );
  }
  assert.equal(run(jobs(undefined, "false", "skipped", "skipped")).status, 1);
  for (const gate of ["all", "js", "rust"]) {
    const manual = {
      ...jobs(
        undefined,
        undefined,
        gate === "rust" ? "skipped" : "success",
        gate === "js" ? "skipped" : "success",
        "success",
        undefined,
        gate === "all" ? "success" : "skipped",
      ),
      together: { result: gate === "all" ? "success" : "skipped" },
      windows: { result: gate === "all" ? "success" : "skipped" },
    };
    assert.equal(run(manual, "workflow_dispatch", gate).status, 0);
    assert.equal(
      run({ ...manual, "javascript-prepare": { result: "skipped" } }, "workflow_dispatch", gate)
        .status,
      1,
    );
    const androidOpposite = manual.android.result === "success" ? "skipped" : "success";
    assert.equal(
      run({ ...manual, android: { result: androidOpposite } }, "workflow_dispatch", gate).status,
      1,
    );
  }
  // An Android-only dispatch starts no JavaScript, Rust, or shared preparation job.
  const androidOnly = jobs(
    undefined,
    undefined,
    "skipped",
    "skipped",
    "skipped",
    undefined,
    "success",
  );
  assert.equal(run(androidOnly, "workflow_dispatch", "android").status, 0);
  for (const name of ["javascript-workers", "rust-archive", "javascript-prepare"])
    assert.equal(
      run({ ...androidOnly, [name]: { result: "success" } }, "workflow_dispatch", "android").status,
      1,
      name,
    );
  assert.equal(
    run({ ...androidOnly, android: { result: "failure" } }, "workflow_dispatch", "android").status,
    1,
  );
  const failedJavascript = run(
    jobs("true", "true", "failure", "success", "success"),
    "pull_request",
    "all",
    completed.map((row) => (row.name === "JS worker 1" ? { ...row, conclusion: "failure" } : row)),
  );
  assert.equal(failedJavascript.status, 1);
  assert.match(
    failedJavascript.stdout,
    /PASS \(rust completed group\)/,
    "a failed JavaScript gate must not omit the Rust group's completed timing verdict",
  );
  for (const [gate, finalJob, target, budget] of [
    ["js", "JS worker 0", 300, 400],
    ["rust", "Rust tests 0", 600, 700],
  ]) {
    const manual = jobs(
      undefined,
      undefined,
      gate === "js" ? "success" : "skipped",
      gate === "rust" ? "success" : "skipped",
      "success",
    );
    const at = (seconds) =>
      completed.map((row) =>
        row.name === finalJob
          ? { ...row, completed_at: new Date(started + seconds * 1000).toISOString() }
          : row,
      );
    assert.equal(run(manual, "workflow_dispatch", gate, at(budget)).status, 0);
    const overTarget = run(manual, "workflow_dispatch", gate, at(target + 1));
    assert.equal(overTarget.status, 0);
    assert.match(
      overTarget.stderr,
      new RegExp(
        `::warning::${gate} timing over target: ${target + 1}s exceeds the ${target}s target; the gate fails above ${budget}s\\.`,
      ),
    );
    const late = run(manual, "workflow_dispatch", gate, at(budget + 1));
    assert.equal(late.status, 1, `${gate} must fail above the budget`);
    assert.match(late.stderr, /complete.*budget/);
  }
  assert.equal(
    run(jobs("true", "false", "success", "skipped"), "pull_request", "all", completed, "merge-head")
      .status,
    0,
    "PR job metadata identifies the branch head while checkout and proof identify the merge commit",
  );
  assert.equal(
    run(jobs("true", "false", "success", "skipped"), "merge_group", "all", completed, "head")
      .status,
    0,
    "merge_group runs verify selected gates and report against the merge group head",
  );
  assert.equal(
    run(jobs(undefined, "false", "skipped", "skipped"), "merge_group", "all", completed, "head")
      .status,
    1,
    "merge_group rejects missing gate selection just like pull_request",
  );
  for (const gate of ["js", "rust"]) {
    const manual = jobs(
      undefined,
      undefined,
      gate === "js" ? "success" : "skipped",
      gate === "rust" ? "success" : "skipped",
      "success",
    );
    const rows = completed.filter((row) =>
      gate === "js" ? !row.name.startsWith("Rust ") : !row.name.startsWith("JS "),
    );
    assert.equal(
      run(manual, "workflow_dispatch", gate, rows).status,
      0,
      "unselected job timestamps are unnecessary",
    );
  }
});

// A run's readings: the tree before the first step, then after each step. A
// state carries the HEAD reflog as well as the commit, because a HEAD that
// moves and returns inside one step is the same at both ends and only the log
// shows it.
const A = {
  head: "1f47af31ed00",
  dirty: [],
  reflog: { present: true, count: 1, top: "1f47af31ed00" },
};
const B = {
  head: "700f1cfc3e00",
  dirty: [],
  reflog: { present: true, count: 2, top: "700f1cfc3e00" },
};
/** A reflog `n` entries further on, newest entry `top`. */
const readingsOf = (...states) =>
  states.map((state, at) => ({
    step: at === 0 ? "start" : `step ${at}`,
    state,
  }));

test("a run whose HEAD moved cannot claim either commit", () => {
  // The failure this row exists for: two runs shared one worktree, and a
  // `git checkout` moved the tree under the checks. Both logs looked like
  // verdicts; neither described a commit.
  const moved = classifyTreeProvenance([
    { step: "start", state: A },
    { step: "clippy -D warnings", state: B },
  ]);
  assert.equal(moved.status, "FAIL");
  assert.match(moved.reason, /HEAD moved during `clippy -D warnings`/);
  // Both commits are named: a reader must be able to see what it straddled.
  assert.match(moved.reason, /1f47af31/);
  assert.match(moved.reason, /700f1cfc/);
  // The stamp is the judgement's, not the opening reading's: a run that
  // straddled two commits must not print one of them beside `clean`.
  assert.equal(moved.stamp, "UNATTRIBUTABLE");

  assert.equal(classifyTreeProvenance(readingsOf(A, A)).status, "PASS");
});

test("a worktree edited under the run is never stamped clean", () => {
  // The defect this row exists for, minus the `git checkout`: an agent edits
  // the shared tree while the gate runs. HEAD never moves, so a check that
  // compares only commits reports PASS and stamps `<sha> clean` over checks
  // that read two different trees.
  const appeared = classifyTreeProvenance([
    { step: "start", state: A },
    {
      step: "test --workspace",
      state: { ...A, dirty: [" M crates/engine/src/lib.rs"] },
    },
  ]);
  assert.equal(appeared.status, "FAIL");
  assert.match(appeared.reason, /worktree changed during `test --workspace`/);
  assert.match(appeared.reason, /crates\/engine\/src\/lib\.rs/);
  assert.equal(appeared.stamp, "UNATTRIBUTABLE");

  // Reverting an edit mid-run straddles two trees just as much as making one.
  const vanished = classifyTreeProvenance(
    readingsOf({ ...A, dirty: [" M crates/engine/src/lib.rs"] }, A),
  );
  assert.equal(vanished.status, "FAIL");
  assert.equal(vanished.stamp, "UNATTRIBUTABLE");

  // A staged path is a different entry from an unstaged one: `git add` under
  // the run changes the status code, not the path.
  assert.equal(
    classifyTreeProvenance(readingsOf({ ...A, dirty: [" M a.rs"] }, { ...A, dirty: ["M  a.rs"] }))
      .status,
    "FAIL",
  );

  // Dirt that was already there and stayed there is the recorded case, not
  // the corrupted one.
  assert.equal(
    classifyTreeProvenance(readingsOf({ ...A, dirty: [" M a.rs"] }, { ...A, dirty: [" M a.rs"] }))
      .status,
    "PASS",
  );
});

/**
 * A throwaway repository with three commits, read the way the gate reads its
 * own: the HEAD log path resolved once, its existence checked per reading.
 */
function scratchRepo(detached) {
  const repo = mkdtempSync(join(tmpdir(), "dohc-reflog-"));
  const git = (...args) => {
    const run = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    return (run.stdout ?? "").trim();
  };
  const capture = (cmd) => {
    const run = spawnSync(cmd, { cwd: repo, shell: true, encoding: "utf8" });
    return run.error || run.status !== 0 ? null : run.stdout;
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "gate@dohc.ai");
  git("config", "user.name", "gate");
  git("config", "commit.gpgsign", "false");
  for (const body of ["one", "two", "three"]) {
    writeFileSync(join(repo, "a.txt"), `${body}\n`);
    git("add", "a.txt");
    git("commit", "-qm", body);
  }
  if (detached) git("checkout", "-q", "--detach", "HEAD");

  const logPath = capture("git rev-parse --git-path logs/HEAD");
  const hasHeadLog = () => (logPath === null ? null : existsSync(resolve(repo, logPath.trim())));
  return {
    repo,
    git,
    capture,
    headLog: resolve(repo, (logPath ?? "").trim()),
    read: () => readTreeState(capture, hasHeadLog),
  };
}

for (const detached of [false, true]) {
  const state = detached ? "a detached" : "an attached";
  test(`the refusal's recovery gives ${state} HEAD a log, and that log sees a move`, () => {
    // Two things are only true if they are checked in BOTH states. A HEAD
    // rewritten with the value it already holds writes a reflog entry when
    // HEAD is symbolic and nothing at all when it is detached — so an
    // instruction and a probe built on it work on a branch and quietly do
    // nothing during a bisect or a CI checkout of a sha. The recovery is run
    // here exactly as the refusal prints it.
    const { repo, git, capture, headLog, read } = scratchRepo(detached);
    try {
      const head = git("rev-parse", "HEAD");
      const symbolic = git("symbolic-ref", "-q", "HEAD");
      git("config", "core.logAllRefUpdates", "false");
      rmSync(headLog, { force: true });

      const before = read();
      assert.deepEqual(before.reflog, { present: false, count: 0, top: null });
      const refused = classifyTreeProvenance(readingsOf(before, before));
      assert.equal(refused.status, "FAIL");
      // Every command the reader is told to run is in the refusal, in order.
      for (const command of HEAD_REFLOG_RECOVERY) {
        assert.ok(
          refused.reason.includes(command),
          `the refusal must name \`${command}\`, got: ${refused.reason}`,
        );
      }

      for (const command of HEAD_REFLOG_RECOVERY) {
        assert.notEqual(capture(command), null, `\`${command}\` must run here`);
      }

      const seeded = read();
      assert.equal(seeded.reflog.present, true);
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.equal(git("symbolic-ref", "-q", "HEAD"), symbolic);
      assert.deepEqual(seeded.dirty, []);
      assert.equal(classifyTreeProvenance(readingsOf(seeded, seeded)).status, "PASS");

      git("update-ref", "-m", "away", "HEAD", `${head}~1`);
      git("update-ref", "-m", "back", "HEAD", head);
      const moved = read();
      assert.equal(moved.head, seeded.head);
      const caught = classifyTreeProvenance([
        { step: "start", state: seeded },
        { step: "test --workspace", state: moved },
      ]);
      assert.equal(caught.status, "FAIL");
      assert.match(caught.reason, /HEAD was updated 2 times during `test --workspace`/);
      assert.equal(caught.stamp, "UNATTRIBUTABLE");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
}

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

test("CI engine binary caches, shard wiring, together wait, and read-only Android caches stay aligned", async () => {
  const pr = load(workflow);
  const warm = load(
    await readFile(new URL("../.github/workflows/warm-ci-caches.yml", import.meta.url), "utf8"),
  );
  const androidUi = load(
    await readFile(new URL("../.github/workflows/android-ui.yml", import.meta.url), "utf8"),
  );

  // JS and Rust shard counts match the workflow matrices.
  assert.deepEqual(
    pr.jobs["javascript-workers"].strategy.matrix.shard,
    Array.from({ length: JS_SHARDS }, (_, i) => i),
  );
  assert.deepEqual(
    pr.jobs["rust-tests"].strategy.matrix.shard,
    Array.from({ length: RUST_SHARDS }, (_, i) => i),
  );

  // Only the Rust reader shard restores pnpm/installs workspace packages; every shard keeps Node.
  const rustSteps = pr.jobs["rust-tests"].steps;
  assert.equal(
    rustSteps.find((s) => s.uses?.startsWith("actions/setup-node@")).if,
    undefined,
    "every Rust shard stages Node for reader tests",
  );
  const shardExpr = `matrix.shard == ${RUST_READER_SHARD}`;
  for (const matcher of [
    (s) => s.uses?.startsWith("pnpm/action-setup@"),
    (s) => s.id === "pnpm-store",
    (s) => s.uses?.startsWith("actions/cache/restore@"),
    (s) => s.name === "Install dependencies",
  ]) {
    const step = rustSteps.find(matcher);
    assert.ok(step?.if?.includes(shardExpr), `rust-tests step must gate on ${shardExpr}`);
  }

  // together overlaps shared preparation, waits via wait-preparation.mjs, and scopes GITHUB_TOKEN.
  assert.deepEqual(pr.jobs.together.needs, ["changes"]);
  assert.equal(pr.jobs.together.env.GITHUB_TOKEN, undefined);
  assert.doesNotMatch(JSON.stringify(pr.jobs.together), /matrix\.shard/u);
  assert.equal(
    pr.jobs.together.steps.find((s) => s.uses?.startsWith("pnpm/action-setup@")).if,
    undefined,
  );
  assert.equal(pr.jobs.together.steps.find((s) => s.name === "Install dependencies").if, undefined);
  const waitStep = pr.jobs.together.steps.find((s) => s.id === "wait-prepared");
  assert.equal(waitStep.run, "node scripts/verification/wait-preparation.mjs js");
  assert.equal(waitStep.env.GITHUB_TOKEN, "${{ github.token }}");
  const downloadStep = pr.jobs.together.steps.find((s) => s.id === "prepared-download");
  assert.equal(downloadStep.with.name, "${{ steps.wait-prepared.outputs.name }}");

  // Engine binary caches use identical Cargo env, exact-match keys (no restore-keys),
  // LIFO-safe cache ordering after rust-cache, and complete warm push-path coverage.
  assert.equal(String(pr.env.CARGO_PROFILE_DEV_DEBUG), String(warm.env.CARGO_PROFILE_DEV_DEBUG));
  for (const job of [pr.jobs["javascript-prepare"], pr.jobs.windows]) {
    assert.equal(String(job.env.CARGO_INCREMENTAL), String(warm.env.CARGO_INCREMENTAL));
  }
  const warmPaths = new Set(warm.on.push.paths);
  for (const path of ENGINE_CACHE_WARM_PATHS) {
    assert.ok(warmPaths.has(path), `warm-ci-caches.yml on.push.paths must cover ${path}`);
  }
  assert.equal(warm.concurrency, undefined, "warm-ci-caches uses per-job concurrency");
  assert.equal(warm.jobs.windows.concurrency["cancel-in-progress"], false);
  assert.match(warm.jobs["rust-linux"].concurrency["cancel-in-progress"], /js-daemon/);
  assert.ok(
    warm.jobs["rust-linux"].steps.some(
      (s) =>
        s.uses?.startsWith("actions/setup-node@") &&
        s.with?.["node-version-file"] === ".node-version",
    ),
  );
  assert.ok(
    warm.jobs.windows.steps.some((s) =>
      s.run?.includes(
        "node apps/desktop/scripts/build-workspace-engine.mjs --target x86_64-pc-windows-msvc",
      ),
    ),
  );

  for (const [label, job, id, variant] of [
    ["pr linux", pr.jobs["javascript-prepare"], "linux-engine-bin", "linux-debug"],
    ["warm linux", warm.jobs["rust-linux"], "linux-engine-bin", "linux-debug"],
    ["pr windows", pr.jobs.windows, "windows-engine-bin", "windows-release"],
    ["warm windows", warm.jobs.windows, "windows-engine-bin", "windows-release"],
  ]) {
    const cacheStep = job.steps.find((s) => s.id === id);
    assert.ok(cacheStep, `${label} has ${id}`);
    assert.equal(
      cacheStep.with["restore-keys"],
      undefined,
      `${label} must use exact cache key only`,
    );
    assert.ok(
      job.steps.some((s) => s.run?.includes(`--engine-cache-key ${variant}`)),
      `${label} computes key via --engine-cache-key ${variant}`,
    );
  }
  for (const [label, job, id] of [
    ["warm linux", warm.jobs["rust-linux"], "linux-engine-bin"],
    ["warm windows", warm.jobs.windows, "windows-engine-bin"],
  ]) {
    const rustCacheIdx = job.steps.findIndex((s) => s.id === "rust-cache");
    const binCacheIdx = job.steps.findIndex((s) => s.id === id);
    assert.ok(
      binCacheIdx > rustCacheIdx,
      `${label}: ${id} must run after rust-cache so its post-step saves before rust-cache prunes target/`,
    );
  }

  // android-ui.yml restores main caches read-only instead of writing per-PR caches.
  const androidSteps = androidUi.jobs.android.steps;
  assert.equal(
    androidSteps.find((s) => s.uses?.startsWith("actions/setup-node@")).with.cache,
    undefined,
  );
  assert.equal(
    androidSteps.find((s) => s.uses?.startsWith("actions/setup-java@")).with.cache,
    undefined,
  );
  assert.ok(!androidSteps.some((s) => s.uses?.startsWith("actions/cache@")));
  const restores = androidSteps.filter((s) => s.uses?.startsWith("actions/cache/restore@"));
  assert.equal(restores.length, 2);
});
