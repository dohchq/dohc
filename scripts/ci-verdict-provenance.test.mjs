import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, matchesGlob, resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { requireCiPassVerdict } from "../tools/rust-engine-program/require-ci-pass-verdict.mjs";
import { JS_SHARDS } from "./verification/shards.mjs";
import { CLOUD_JOB_GRAPH } from "./verification/cloud-aggregate.mjs";
import { RUST_SHARDS } from "./verification/cloud-rust.mjs";
import { environmentInputs } from "./verification/build.mjs";
import {
  HEAD_REFLOG_RECOVERY,
  classifyTreeProvenance,
  formatTreeStamp,
  formatTreeState,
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
const cacheWorkflow = await readFile(
  new URL("../.github/workflows/warm-ci-caches.yml", import.meta.url),
  "utf8",
);
const passVerdict =
  "- 2026-07-27T00:00:00.000Z | run-rust-checks | linux/x64 " +
  "(rust cfg x86_64/linux/gnu, head 1f47af31 clean, 11 reads) | PASS | " +
  "tree provenance=PASS " +
  "native target=PASS fixture drift=PASS fmt --check=PASS clippy -D warnings=PASS " +
  "test --workspace=PASS reader tests=PASS doctests=PASS build daemon=PASS " +
  "cargo-deny=PASS cargo-audit=PASS scratch leak=PASS";

test("CI verdict helper can be imported from Node eval without a script path", () => {
  const helper = new URL(
    "../tools/rust-engine-program/require-ci-pass-verdict.mjs",
    import.meta.url,
  ).href;
  const source = `
    import assert from 'node:assert/strict';
    assert.equal(process.argv[1], undefined);
    const {requireCiPassVerdict} = await import(${JSON.stringify(helper)});
    assert.equal(typeof requireCiPassVerdict, 'function');
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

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

test("a PASS verdict requires scratch cleanup to have passed", () => {
  for (const replacement of ["", " scratch leak=SKIP", " scratch leak=FAIL"]) {
    assert.throws(
      () => check(passVerdict.replace(" scratch leak=PASS", replacement)),
      /scratch leak/,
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

test("a status is matched whole, so `PASSED` is not a PASS", () => {
  // The substring hole on the status axis: without a word boundary after the
  // status, `native target=PASSED` reads as `native target=PASS` followed by
  // a row named `ED fixture drift`.
  assert.throws(
    () => check(passVerdict.replace("native target=PASS", "native target=PASSED")),
    /native target/,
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

test("an extra ` | ` is rejected, because the verdict is read by position", () => {
  // Reading the verdict from field 4 makes the field count load-bearing: a
  // sixth field shifts every later field, and the rows this line carries would
  // otherwise satisfy all nine required steps while the verdict being read
  // came from somewhere else.
  assert.throws(() => check(`${passVerdict} note=SKIP [a | b]`), /expected exactly 5/);
});

test("a summary field that is not a list of rows is refused, not scanned", () => {
  const [when, gate, plat, verdict] = passVerdict.split(" | ");
  assert.throws(
    () => check([when, gate, plat, verdict, "see the log above"].join(" | ")),
    /is not a list of `name=STATUS` rows/,
  );
});

test("a status ends at the row's end, not at a word boundary", () => {
  // A word boundary sits before `-` and `[` too, so both of these read as a
  // PASS while carrying something else.
  for (const forgery of ["native target=PASS-ignored", "native target=PASS[x]"]) {
    assert.throws(
      () => check(passVerdict.replace("native target=PASS", forgery)),
      /native target/,
      forgery,
    );
  }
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

test("the gate name is required in its own field, not anywhere in the line", () => {
  // The line is found by its gate name. Put that name where the platform goes
  // and the line passes the search, holds five fields, and reports PASS in the
  // verdict field with every required row present.
  const impostor =
    "- 2026-07-27T00:00:00.000Z | not-the-gate | run-rust-checks | PASS | " +
    "native target=PASS fixture drift=PASS fmt --check=PASS clippy -D warnings=PASS " +
    "test --workspace=PASS doctests=PASS build daemon=PASS " +
    "cargo-deny=PASS cargo-audit=PASS";
  assert.throws(() => check(impostor), /step field reads `not-the-gate`/);
});

test("the verdict must name the commit its gate examined", () => {
  assert.throws(
    () => check(passVerdict.replace(", head 1f47af31 clean, 11 reads", "")),
    /does not name the commit the run examined/,
  );
  // What a refused run stamps. The row could still read PASS in a forged or
  // regressed line; the stamp is what names the tree, so it is checked.
  assert.throws(
    () => check(passVerdict.replace("head 1f47af31 clean, 11 reads", "head UNATTRIBUTABLE")),
    /does not name the commit the run examined/,
  );
  assert.throws(
    () => check(passVerdict.replace("head 1f47af31", "head zzzzzzzz")),
    /does not name the commit the run examined/,
  );
  assert.throws(
    () => check(passVerdict.replace("1f47af31 clean,", "1f47af31,")),
    /does not name the commit the run examined/,
  );
  // The read count is part of the claim, not decoration: a stamp without it
  // reads as though the tree had been watched for the whole run.
  assert.throws(
    () => check(passVerdict.replace(" clean, 11 reads)", " clean)")),
    /does not name the commit the run examined/,
  );
  // One reading observes no interval at all — there is nothing before it to
  // compare against.
  assert.throws(() => check(passVerdict.replace("11 reads", "1 reads")), /at least 2/);
  // The stamp closes the field, where the producer writes it. Text after it
  // rewrites the claim it makes: `head 1f47af31 clean, then reset to 700f1cfc`
  // names two trees and stands behind neither.
  assert.throws(
    () =>
      check(
        passVerdict.replace(
          "head 1f47af31 clean, 11 reads)",
          "head 1f47af31 clean, 11 reads, then reset to 700f1cfc)",
        ),
      ),
    /does not name the commit the run examined/,
  );
  // The stamp answers from the platform field, not from anywhere in the line:
  // a step's reason quoting a stamp is not the gate naming its tree.
  assert.throws(
    () =>
      check(
        passVerdict
          .replace(", head 1f47af31 clean, 11 reads", "")
          .replace("cargo-audit=PASS", "cargo-audit=PASS head 1f47af31 clean, 11 reads)"),
      ),
    /does not name the commit the run examined/,
  );
  // Uncommitted work is recorded, not refused: the gate runs over a dirty
  // tree in the normal local loop, and the stamp says so.
  assert.doesNotThrow(() => check(passVerdict.replace("clean,", "dirty(2),")));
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

test("distributed gate jobs retain source identity and pinned Rust tools", () => {
  const { jobs, env } = load(workflow);
  for (const [name, job] of Object.entries(jobs)) {
    if (["changes", "verification"].includes(name)) continue;
    assert.ok([job.needs].flat().includes("changes"), name + " cannot bypass selection");
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.equal(checkout.with.ref, "${{ github.sha }}");
    assert.equal(checkout.with["fetch-depth"], 2);
    assert.equal(checkout.with["persist-credentials"], false);
  }
  for (const [name, tools] of [
    ["javascript-prepare", ["nextest"]],
    ["rust-archive", ["nextest"]],
    ["rust-tests", ["nextest"]],
    ["rust-policy", ["deny", "audit"]],
  ]) {
    const install = jobs[name].steps.find((step) =>
      step.uses?.startsWith("taiki-e/install-action@"),
    );
    assert.deepEqual(
      install.with.tool.split(",").sort(),
      tools.map((tool) => `cargo-${tool}@${env[`CARGO_${tool.toUpperCase()}_VERSION`]}`).sort(),
    );
  }
  assert.equal(jobs["rust-archive"].needs, "changes", "Rust compilation can overlap JavaScript");
  assert.equal(jobs["rust-policy"].needs, "changes", "cold policy checks can overlap JavaScript");
  const workers = jobs["javascript-workers"];
  assert.equal(workers.needs, "changes", "pure work can start while native artifacts build");
  assert.equal(workers.env.GITHUB_TOKEN, "${{ github.token }}");
  const inventory = workers.steps.find(
    (step) => step.name === "Run the complete assigned inventory",
  );
  assert.equal(inventory.run, "node scripts/verification/cloud.mjs worker ${{ matrix.shard }}");
  assert.equal(inventory["timeout-minutes"], 7);
  const workerEvidence = workers.steps[workers.steps.indexOf(inventory) + 1];
  assert.ok(workerEvidence.uses.startsWith("actions/upload-artifact@"));
  assert.equal(workerEvidence.if, "always()");
  const tests = jobs["rust-tests"];
  assert.deepEqual(
    tests.needs,
    ["changes", "rust-archive"],
    "Rust test runners start only after the shared archive is built",
  );
  {
    const job = tests;
    const install = job.steps.findIndex((step) => step.name === "Install dependencies");
    const download = job.steps.findIndex((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    assert.ok(install >= 0 && install < download);
    assert.equal(job.steps[download].with.name, "${{ needs.rust-archive.outputs.artifact }}");
    assert.ok(
      !job.steps.some((step) => step.run?.includes("wait-preparation.mjs")),
      "Rust tests depend on rust-archive directly without polling",
    );
  }
  const steps = jobs["rust-archive"].steps;
  const compile = steps.findIndex(
    (step) => step.run === "node scripts/verification/cloud-rust.mjs archive",
  );
  const upload = steps.findIndex(
    (step) => step.with?.name === "rust-tests-${{ github.run_attempt }}",
  );
  const record = steps.findIndex((step) => step.id === "archive-artifact");
  assert.ok(compile >= 0 && upload > compile && record > upload);
  assert.equal(jobs["rust-archive"].outputs.artifact, "${{ steps.archive-artifact.outputs.name }}");
});

test("downloads read each artifact from the attempt that produced it, not the current one", () => {
  const { jobs } = load(workflow);
  const downloads = Object.entries(jobs).flatMap(([id, job]) =>
    (job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/download-artifact@"))
      .map((step) => [id, step]),
  );
  assert.ok(downloads.length >= 6);
  for (const [id, step] of downloads) {
    assert.equal(step.with["run-id"], "${{ github.run_id }}", id);
    assert.equal(step.with["github-token"], "${{ github.token }}", id);
    assert.doesNotMatch(JSON.stringify(step.with), /run_attempt/u, id);
  }
  assert.deepEqual(jobs.together.needs, ["changes", "javascript-prepare"]);
  assert.equal(
    jobs.together.steps.find((step) => step.id === "prepared-download").with.name,
    "${{ needs.javascript-prepare.outputs.artifact }}",
  );
});

test("downloads list past a run's first 100 artifacts, where a later attempt finds earlier receipts", () => {
  const { jobs } = load(workflow);
  const actions = new Set(
    Object.values(jobs).flatMap((job) =>
      (job.steps ?? [])
        .map((step) => step.uses)
        .filter((uses) => uses?.startsWith("actions/download-artifact@")),
    ),
  );
  assert.deepEqual(
    [...actions],
    ["actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333"],
  );
});

test("shared Rust archive downloads retry once under bounded step timeouts", () => {
  const { jobs } = load(workflow);
  const action = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
  const inputs = {
    name: "${{ needs.rust-archive.outputs.artifact }}",
    path: ".agent-artifacts/verification",
    "run-id": "${{ github.run_id }}",
    "github-token": "${{ github.token }}",
  };
  const steps = jobs["rust-tests"].steps,
    first = steps.findIndex((step) => step.id === "rust-archive-download");
  assert.ok(first >= 0);
  assert.deepEqual(steps[first], {
    id: "rust-archive-download",
    uses: action,
    "timeout-minutes": 2,
    "continue-on-error": true,
    with: inputs,
  });
  assert.deepEqual(steps[first + 1], {
    name: "Download the shared Rust archive again after a stalled transfer",
    if: "steps.rust-archive-download.outcome == 'failure'",
    uses: action,
    "timeout-minutes": 3,
    with: inputs,
  });
  assert.equal(
    steps.filter((step) => step.with?.name === inputs.name).length,
    2,
    "there are exactly two archive attempts",
  );
  assert.equal(
    steps[first + 2].run,
    "node scripts/verification/cloud-rust.mjs tests ${{ matrix.shard }}",
  );
  assert.equal(steps[first + 2].if, undefined, "tests run only after a successful download");
});

test("together downloads retry once before unpacking the prepared archive", () => {
  const { jobs } = load(workflow);
  const steps = jobs.together.steps;
  const first = steps.findIndex((step) => step.id === "prepared-download");
  assert.ok(first >= 0);
  const action = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
  const inputs = {
    name: "${{ needs.javascript-prepare.outputs.artifact }}",
    path: "${{ runner.temp }}",
    "run-id": "${{ github.run_id }}",
    "github-token": "${{ github.token }}",
  };
  assert.deepEqual(steps[first], {
    id: "prepared-download",
    uses: action,
    "timeout-minutes": 2,
    "continue-on-error": true,
    with: inputs,
  });
  assert.deepEqual(steps[first + 1], {
    name: "Download the prepared engine and share page again",
    if: "steps.prepared-download.outcome == 'failure'",
    uses: action,
    "timeout-minutes": 3,
    with: inputs,
  });
  assert.equal(steps.filter((step) => step.with?.name === inputs.name).length, 2);
  assert.match(
    steps[first + 2].run,
    /tar -I zstd -xf "\$RUNNER_TEMP\/javascript-prepared\.tar\.zst"/,
  );
  assert.match(
    steps[first + 2].run,
    /cp target\/debug\/dohc-workspace-engine apps\/desktop\/target\/debug\/dohc-workspace-engine/,
  );
  assert.equal(steps[first + 2].if, undefined);
});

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
const githubRunner = (name) => (name === "windows" ? "windows-2025" : "ubuntu-24.04");

test("ready same-repository PRs, merge groups, and manual runs use GitHub Ubuntu unless Blacksmith is on", () => {
  const document = load(workflow);
  assert.deepEqual(Object.keys(document.on).sort(), [
    "merge_group",
    "pull_request",
    "workflow_dispatch",
  ]);
  assert.deepEqual(document.on.pull_request.types, [
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
    "converted_to_draft",
  ]);
  assert.deepEqual(document.on.merge_group.types, ["checks_requested"]);
  for (const job of Object.values(document.jobs).filter((job) => job !== document.jobs.changes))
    assert.ok([job.needs].flat().includes("changes"), "every job depends on selection");
  for (const enabled of ["", "false", "0", "disabled"]) {
    for (const draft of [false, true])
      for (const fork of [false, true]) {
        const context = workflowContext({ enabled, draft, fork });
        assert.equal(workflowExpression(document.jobs.changes.if, context), !draft && !fork);
        for (const [name, job] of Object.entries(document.jobs)) {
          assert.deepEqual(workflowExpression(job["runs-on"], context), [githubRunner(name)], name);
        }
      }
    assert.equal(
      workflowExpression(document.jobs.verification.if, {
        ...workflowContext({ enabled }),
        needs: { changes: { result: "skipped" } },
      }),
      false,
    );
    const mergeGroup = {
      github: {
        event_name: "merge_group",
        repository: "dohchq/dohc",
        event: { merge_group: { base_sha: "base", head_sha: "head" } },
      },
      vars: { BLACKSMITH_ENABLED: enabled },
      inputs: {},
    };
    assert.equal(workflowExpression(document.jobs.changes.if, mergeGroup), true);
    for (const [name, job] of Object.entries(document.jobs)) {
      assert.deepEqual(workflowExpression(job["runs-on"], mergeGroup), [githubRunner(name)], name);
    }
    const manual = workflowContext({ enabled, event: "workflow_dispatch", size: "8" });
    assert.equal(workflowExpression(document.jobs.changes.if, manual), true);
    for (const [name, job] of Object.entries(document.jobs)) {
      assert.deepEqual(workflowExpression(job["runs-on"], manual), [githubRunner(name)], name);
    }
  }
});

test("manual Blacksmith selection leaves automatic and default runs unchanged", () => {
  const document = load(workflow);
  assert.equal(document.on.workflow_dispatch.inputs.runner_provider.default, "github");
  assert.deepEqual(document.on.workflow_dispatch.inputs.runner_provider.options, [
    "github",
    "blacksmith",
  ]);
  for (const enabled of ["", "false"])
    for (const size of ["4", "8", "32", ""]) {
      const manual = workflowContext({
        enabled,
        size,
        event: "workflow_dispatch",
        provider: "blacksmith",
      });
      const automatic = {
        ...workflowContext({ enabled }),
        inputs: { runner_provider: "blacksmith", runner_size: size },
      };
      const unknown = workflowContext({
        enabled,
        size,
        event: "workflow_dispatch",
        provider: "unknown",
      });
      for (const [name, job] of Object.entries(document.jobs)) {
        if (["javascript-prepare", "windows"].includes(name)) {
          assert.deepEqual(workflowExpression(job["runs-on"], manual), [githubRunner(name)], name);
          continue;
        }
        const cpus = ["changes", "verification"].includes(name) ? "2" : size === "8" ? "8" : "4";
        assert.deepEqual(
          workflowExpression(job["runs-on"], manual),
          [`blacksmith-${cpus}vcpu-ubuntu-2404`],
          name,
        );
        assert.deepEqual(workflowExpression(job["runs-on"], automatic), ["ubuntu-24.04"], name);
        assert.deepEqual(workflowExpression(job["runs-on"], unknown), ["ubuntu-24.04"], name);
      }
    }
});

test("runner selection keeps shared preparation and the Windows package on GitHub in every mode", () => {
  const { jobs } = load(workflow);
  for (const enabled of ["", "false", "true"]) {
    for (const event of ["pull_request", "merge_group", "workflow_dispatch"])
      for (const provider of ["github", "blacksmith", "unknown"]) {
        for (const size of ["4", "8", "32", ""]) {
          const context = workflowContext({ enabled, event, provider, size });
          const all =
            enabled === "true" || (event === "workflow_dispatch" && provider === "blacksmith");
          const selectedSize = event === "workflow_dispatch" && size === "8" ? "8" : "4";
          for (const [name, job] of Object.entries(jobs)) {
            let expected = githubRunner(name);
            if (!["javascript-prepare", "windows"].includes(name) && all)
              expected = `blacksmith-${["changes", "verification"].includes(name) ? "2" : selectedSize}vcpu-ubuntu-2404`;
            assert.deepEqual(
              workflowExpression(job["runs-on"], context),
              [expected],
              JSON.stringify({ name, enabled, event, provider, size }),
            );
          }
        }
      }
  }
});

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

test("prepared artifact consumers share preparation's fingerprint environment", () => {
  const { jobs } = load(workflow);
  const fingerprintEnv = (env) =>
    Object.fromEntries(
      Object.entries(env ?? {}).filter(([name]) =>
        Object.values(environmentInputs).some((pattern) => pattern.test(name)),
      ),
    );
  const expected = fingerprintEnv(jobs["javascript-prepare"].env);
  for (const [name, job] of Object.entries(jobs)) {
    // Workers restore and validate artifacts inside cloud.mjs.
    if (
      job.steps.some((step) =>
        /assertPrepared\b|javascript-prepared|cloud\.mjs (?:worker|prepare)\b|--prepared-runtime\b/u.test(
          JSON.stringify(step),
        ),
      )
    ) {
      assert.deepEqual(fingerprintEnv(job.env), expected, name);
    }
  }
});

test("job names match the workflow graph and timeout backstops", () => {
  const { jobs } = load(workflow);
  // The graph times the distributed gates. Android, editing together, and the Windows package are one job each, outside them.
  assert.deepEqual(
    Object.keys(CLOUD_JOB_GRAPH).sort(),
    Object.keys(jobs)
      .filter((name) => !["verification", "android", "together", "windows"].includes(name))
      .sort(),
  );
  for (const [id, node] of Object.entries(CLOUD_JOB_GRAPH)) {
    const job = jobs[id];
    assert.deepEqual(node.needs, [job.needs ?? []].flat(), id);
    // jobReadyAt expects one job per need. A skipped matrix need leaves only a placeholder row.
    for (const need of node.needs) {
      assert.equal(CLOUD_JOB_GRAPH[need].names.length, 1, `${id} needs ${need}`);
    }
    assert.deepEqual(
      node.names,
      job.strategy?.matrix?.shard
        ? job.strategy.matrix.shard.map((shard) => job.name.replace("${{ matrix.shard }}", shard))
        : [job.name],
      id,
    );
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(jobs).map(([id, job]) => [id, job["timeout-minutes"]])),
    {
      changes: 10,
      "javascript-prepare": 30,
      "javascript-workers": 25,
      "rust-archive": 25,
      "rust-tests": 20,
      "rust-policy": 20,
      android: 20,
      together: 20,
      windows: 30,
      verification: 10,
    },
  );
  const upload = jobs.verification.steps.find(
    (step) => step.with?.name === "verification-completed-${{ github.run_attempt }}",
  );
  assert.equal(upload.if, "always()");
  assert.equal(upload.with.path, ".agent-artifacts/verification/aggregate/*-completed-result.json");
});

test("the editing-together check is selected by what it runs and loads, and only with the JavaScript gate", () => {
  const filters = load(
    load(workflow).jobs.changes.steps.find((step) => step.id === "filter").with.filters,
  );
  const selects = (name, file) => filters[name].some((pattern) => matchesGlob(file, pattern));
  for (const file of [
    // The path a shared note's edit takes.
    "services/sync-relay/src/namedLiveRoutes.ts",
    "services/share-web/viewer/src/NamedDocumentEditor.tsx",
    "packages/ydoc-projection/src/browser-editor.ts",
    "packages/security-contract/src/visibilityPolicy.ts",
    "crates/dohc-workspace-engine/src/rpc/owner_activation.rs",
    "Cargo.lock",
    // The check, and the desktop code that plays the note's owner in it.
    "apps/desktop/e2e/together/stack.ts",
    "apps/desktop/e2e/helpers/syncRelay.ts",
    "apps/desktop/src/workspaces/workspaceEngineCapture.ts",
    "apps/desktop/src/testing/engineBinary.ts",
    "apps/desktop/scripts/run-playwright.mjs",
    "apps/desktop/playwright.together.config.ts",
    "services/workspace-api/e2e/harness.ts",
    // The share page's own tests, and an app they publish.
    "services/share-web/e2e/smoke.spec.ts",
    "examples/trip-poll/package.json",
    "tools/single-react.ts",
    "scripts/verification/wait-preparation.mjs",
    "pnpm-lock.yaml",
    ".github/workflows/pr-checks.yml",
  ]) {
    assert.ok(selects("together", file), file);
    // The job starts what shared preparation builds, and that runs only for a gate.
    assert.ok(selects("js", file), `${file} must select the JavaScript gate too`);
  }
  for (const file of [
    "docs/guide.md",
    "apps/site/src/pages/index.astro",
    "apps/mobile/app/index.tsx",
    "README.md",
  ])
    assert.ok(!selects("together", file), file);
});

test("the Windows package check is selected by what the package is built from and what opens it", () => {
  const filters = load(
    load(workflow).jobs.changes.steps.find((step) => step.id === "filter").with.filters,
  );
  const selects = (file) => filters.windows.some((pattern) => matchesGlob(file, pattern));
  for (const file of [
    // What the desktop build compiles, stages, and bundles.
    "apps/desktop/src/renderer/AppView.tsx",
    "apps/desktop/src/main.ts",
    "apps/desktop/scripts/stage-app-compiler.mjs",
    "apps/desktop/electron.vite.config.ts",
    "packages/cli/src/index.ts",
    "services/sync-relay/src/namedLiveRoutes.ts",
    "services/sqlite-worker/src/sqliteEngine.ts",
    "tools/single-react.ts",
    // The engine, and the build budget its build script imports.
    "crates/dohc-workspace-engine/src/rpc/owner_activation.rs",
    "vendor/yrs-0.27.3/src/lib.rs",
    "Cargo.lock",
    "rust-toolchain.toml",
    "apps/desktop/scripts/build-workspace-engine.mjs",
    "scripts/verification/build.mjs",
    "tools/rust-engine-program/build-slot.mjs",
    // What electron-builder packs.
    "apps/desktop/electron-builder.yml",
    "apps/desktop/build/icon.ico",
    // The smoke and a module it imports.
    "tools/perf-profiling/packaged-benchmark.mjs",
    "tools/perf-profiling/window-controller.mjs",
    "scripts/verification/process.mjs",
    // What installs it.
    "apps/site/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "patches/app-builder-lib@26.15.3.patch",
    ".node-version",
    "tsconfig.base.json",
    ".github/workflows/pr-checks.yml",
  ])
    assert.ok(selects(file), file);
  for (const file of [
    "docs/guide.md",
    "README.md",
    // The build reads no end-to-end test, test configuration, or example app.
    "apps/desktop/e2e/together/stack.ts",
    "apps/desktop/e2e/helpers/syncRelay.ts",
    "apps/desktop/playwright.config.ts",
    "apps/desktop/vitest.config.ts",
    "examples/trip-poll/frontend.tsx",
    // The desktop bundles neither of these services, the site, nor the phone app.
    "services/share-web/viewer/src/NamedDocumentEditor.tsx",
    "services/workspace-api/e2e/harness.ts",
    "apps/site/src/pages/index.astro",
    "apps/mobile/app/index.tsx",
    // The release workflow packs its own installers.
    ".github/workflows/desktop-release.yml",
    "scripts/check-brand.mjs",
  ])
    assert.ok(!selects(file), file);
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

test("cloud matrices run every JavaScript and Rust shard with separate evidence", () => {
  const { jobs } = load(workflow);
  assert.equal(JS_SHARDS, 16);
  assert.equal(RUST_SHARDS, 5);
  for (const [name, count] of [
    ["javascript-workers", JS_SHARDS],
    ["rust-tests", RUST_SHARDS],
  ]) {
    const job = jobs[name];
    assert.deepEqual(
      job.strategy.matrix,
      { shard: Array.from({ length: count }, (_, index) => index) },
      name,
    );
    assert.equal(
      job.strategy["fail-fast"],
      false,
      "one failed shard must not cancel the others' evidence",
    );
    assert.match(job.name, /\$\{\{ matrix\.shard \}\}/);
    const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    assert.match(
      upload.with.name,
      /\$\{\{ matrix\.shard \}\}/,
      "shards must not overwrite each other's evidence",
    );
  }
});

// One runner per matrix leg: the gates split by shard, the browser job by suite.
const legs = (job) => (job.strategy?.matrix?.shard ?? job.strategy?.matrix?.suite)?.length ?? 1;

test("the workflow graph pins its total and peak concurrent jobs", () => {
  const { jobs } = load(workflow),
    names = Object.keys(jobs);
  assert.equal(
    names.reduce((total, name) => total + legs(jobs[name]), 0),
    30,
  );
  const ancestors = (name) => {
    const needs = jobs[name].needs ?? [];
    return new Set(
      (Array.isArray(needs) ? needs : [needs]).flatMap((parent) => [parent, ...ancestors(parent)]),
    );
  };
  const before = new Map(names.map((name) => [name, ancestors(name)]));
  const initial = [
    "javascript-prepare",
    "javascript-workers",
    "rust-archive",
    "rust-policy",
    "android",
    "windows",
  ];
  const phaseTwoPeak = [
    "javascript-workers",
    "rust-tests",
    "rust-policy",
    "android",
    "together",
    "windows",
  ];
  const concurrent = (simultaneous) => {
    assert.ok(
      simultaneous.every((name) => simultaneous.every((other) => !before.get(name).has(other))),
    );
    return simultaneous.reduce((n, name) => n + legs(jobs[name]), 0);
  };
  let peak = 0;
  for (let mask = 1; mask < 2 ** names.length; mask++) {
    const simultaneous = names.filter((_, index) => mask & (2 ** index));
    if (simultaneous.some((name) => simultaneous.some((other) => before.get(name).has(other))))
      continue;
    peak = Math.max(
      peak,
      simultaneous.reduce((n, name) => n + legs(jobs[name]), 0),
    );
  }
  assert.equal(concurrent(initial), JS_SHARDS + 5);
  assert.equal(concurrent(phaseTwoPeak), JS_SHARDS + RUST_SHARDS + 5);
  assert.equal(peak, concurrent(phaseTwoPeak));
  assert.equal(peak, 26);
  assert.ok(peak <= 60, "one combined gate fits the plan limit");
});

test("cloud selection uses the tested Git checkout and evidence has bounded retention", () => {
  const { jobs } = load(workflow);
  const checkout = jobs.changes.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  const filter = jobs.changes.steps.find((step) => step.id === "filter");
  assert.equal(
    checkout.if,
    "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
  );
  assert.equal(checkout.with.ref, "${{ github.sha }}");
  assert.equal(
    workflowExpression(checkout.with["fetch-depth"], workflowContext({ event: "pull_request" })),
    2,
  );
  assert.equal(
    workflowExpression(checkout.with["fetch-depth"], workflowContext({ event: "merge_group" })),
    0,
  );
  assert.equal(
    filter.if,
    "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
  );
  assert.equal(filter.with.token, "", "do not truncate selection at the PR API file limit");
  const base = jobs.changes.steps.find((step) => step.id === "merge-base");
  assert.equal(
    base.if,
    "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
  );
  assert.equal(base.env.EVENT_NAME, "${{ github.event_name }}");
  assert.equal(base.env.MERGE_GROUP_BASE_SHA, "${{ github.event.merge_group.base_sha }}");
  assert.ok(base.run.includes("git merge-base --is-ancestor"));
  assert.ok(base.run.includes("git rev-parse --verify HEAD^2"));
  assert.ok(base.run.includes('echo "sha=$(git rev-parse HEAD^1)" >> "$GITHUB_OUTPUT"'));
  assert.equal(filter.with.base, "${{ steps.merge-base.outputs.sha }}");
  assert.ok(jobs.changes.steps.indexOf(base) < jobs.changes.steps.indexOf(filter));
  for (const scope of ["js", "rust"]) {
    const download = jobs.verification.steps.find(
      (step) => step.with?.pattern === `verification-${scope}-*-*`,
    );
    assert.deepEqual(download.with, {
      pattern: `verification-${scope}-*-*`,
      path: `.agent-artifacts/verification/downloaded/${scope}`,
      "run-id": "${{ github.run_id }}",
      "github-token": "${{ github.token }}",
    });
    const upload = jobs.verification.steps.find(
      (step) => step.with?.path === `.agent-artifacts/verification/aggregate/${scope}-result.json`,
    );
    assert.equal(upload.if, "always()");
    assert.equal(upload.with["retention-days"], 7);
    assert.equal(upload.with["include-hidden-files"], true);
  }
});

test("PR checks restore caches read-only and match the main cache warmer keys and Rust env", () => {
  const pr = load(workflow);
  const warmer = load(cacheWorkflow);
  for (const [name, job] of Object.entries(pr.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/setup-node@"))
        assert.equal(step.with?.cache, undefined, `${name} setup-node must not save caches`);
      if (step.uses?.startsWith("actions/setup-java@"))
        assert.equal(step.with?.cache, undefined, `${name} setup-java must not save caches`);
      assert.ok(
        !/^actions\/cache(?:@|\/save@)/u.test(step.uses ?? ""),
        `${name} must not save GitHub caches on PR or merge_group runs`,
      );
      if (step.uses?.startsWith("Swatinem/rust-cache@"))
        assert.equal(step.with?.["save-if"], false, `${name} rust-cache must be restore-only`);
    }
  }
  assert.deepEqual(Object.keys(warmer.on).sort(), ["push", "workflow_dispatch"]);
  assert.deepEqual(warmer.on.push.branches, ["main"]);
  for (const [name, job] of Object.entries(warmer.jobs)) {
    assert.ok(
      ["ubuntu-24.04", "windows-2025"].includes(job["runs-on"]),
      `${name} cache warmer must stay on GitHub standard runners`,
    );
  }
  for (const key of [
    "CARGO_PROFILE_DEV_DEBUG",
    "CARGO_DENY_VERSION",
    "CARGO_AUDIT_VERSION",
    "CARGO_NEXTEST_VERSION",
  ]) {
    assert.equal(warmer.env[key], pr.env[key], `warmer env ${key} must match pr-checks`);
  }
  assert.equal(warmer.env.CARGO_INCREMENTAL, "0");
  const prRustKeys = Object.entries(pr.jobs).flatMap(([name, job]) => {
    const step = (job.steps ?? []).find((s) => s.uses?.startsWith("Swatinem/rust-cache@"));
    if (!step) return [];
    assert.equal(job.env?.CARGO_INCREMENTAL, "0", `${name} must match warmer CARGO_INCREMENTAL`);
    return [step.with["shared-key"]];
  });
  const warmerRustKeys = [
    ...warmer.jobs["rust-linux"].strategy.matrix.key,
    warmer.jobs.windows.steps.find((s) => s.uses?.startsWith("Swatinem/rust-cache@")).with[
      "shared-key"
    ],
  ];
  assert.deepEqual(prRustKeys.sort(), warmerRustKeys.sort());
});

test("cloud JavaScript jobs do not inherit the event's base SHA", () => {
  const { jobs, env } = load(workflow);
  assert.equal(env.PR_BASE_SHA, undefined);
  for (const [name, job] of Object.entries(jobs)) {
    if (!job.steps.some((step) => /cloud\.mjs (?:worker|prepare)\b/u.test(step.run ?? "")))
      continue;
    assert.equal(job.env?.PR_BASE_SHA, undefined, name);
    assert.ok(!JSON.stringify(job).includes("github.event.pull_request.base.sha"), name);
    assert.ok(
      job.steps.every((step) => step.env?.PR_BASE_SHA === undefined),
      name,
    );
  }
});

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
const logged = (n, top = A.head) => ({
  ...A,
  reflog: { present: true, count: A.reflog.count + n, top },
});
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

test("a tree that changed and changed back is caught by the reading between", () => {
  // Endpoint comparison certifies an interval nothing observed: another
  // process checks out B, the gate's middle steps run against it, and the
  // tree is restored before the final read. The two ends agree perfectly and
  // describe a run that did not happen.
  const restored = classifyTreeProvenance([
    { step: "start", state: A },
    { step: "native target", state: A },
    { step: "build daemon", state: B },
    { step: "test --workspace", state: A },
  ]);
  assert.equal(restored.status, "FAIL");
  // The step is named, because that is what a reader has to re-run.
  assert.match(restored.reason, /HEAD moved during `build daemon`/);
  assert.equal(restored.stamp, "UNATTRIBUTABLE");

  // The same for an edit that is reverted: A, dirty, A.
  const edited = classifyTreeProvenance([
    { step: "start", state: A },
    { step: "fmt --check", state: { ...A, dirty: [" M a.rs"] } },
    { step: "clippy -D warnings", state: A },
  ]);
  assert.equal(edited.status, "FAIL");
  assert.match(edited.reason, /worktree changed during `fmt --check`/);
  assert.match(edited.reason, /a\.rs/);
  assert.equal(edited.stamp, "UNATTRIBUTABLE");

  // What the readings CANNOT see is stated in the stamp rather than assumed
  // away: a change made and undone inside one step leaves both its readings
  // identical, so the count is what the gate reports — how many readings
  // agreed, not that the tree was watched.
  const unobserved = classifyTreeProvenance(readingsOf(A, A, A));
  assert.equal(unobserved.status, "PASS");
  assert.equal(unobserved.stamp, "1f47af31 clean, 3 reads");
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

test("a run with fewer than two readings observed no interval", () => {
  // One reading has nothing before it to disagree with, so a run that took
  // one cannot claim its tree held for anything. Refusing beats reporting a
  // clean run nothing watched.
  const lonely = classifyTreeProvenance([{ step: "start", state: A }]);
  assert.equal(lonely.status, "FAIL");
  assert.match(lonely.reason, /took 1 tree readings/);
  assert.equal(lonely.stamp, "UNATTRIBUTABLE");
  assert.equal(classifyTreeProvenance([]).status, "FAIL");
  assert.equal(classifyTreeProvenance(undefined).status, "FAIL");
});

test("a tree git cannot resolve fails rather than reading as green", () => {
  const unknown = { head: null, dirty: null, reflog: null };
  assert.equal(classifyTreeProvenance(readingsOf(unknown, A)).status, "FAIL");
  assert.equal(classifyTreeProvenance(readingsOf(A, unknown)).status, "FAIL");

  // A reading with no commit fails for having no commit. Asserting only the
  // status let the worktree-status check answer for this one, which left the
  // commit check itself unpinned.
  const headless = { ...A, head: null };
  const noHead = classifyTreeProvenance(readingsOf(headless, A));
  assert.equal(noHead.status, "FAIL");
  assert.match(noHead.reason, /could not resolve HEAD/);
  assert.equal(noHead.stamp, "UNATTRIBUTABLE");
  assert.equal(formatTreeStamp(unknown, 2), "UNATTRIBUTABLE");
  assert.equal(formatTreeState(unknown), "UNATTRIBUTABLE");

  // A worktree status git did not answer is not an empty worktree status. A
  // run that reads `clean` off silence is inventing the fact it exists to
  // report.
  const unread = { ...A, dirty: null };
  const unreadable = classifyTreeProvenance(readingsOf(unread, A));
  assert.equal(unreadable.status, "FAIL");
  assert.match(unreadable.reason, /could not read the worktree status/);
  assert.equal(formatTreeStamp(unread, 2), "UNATTRIBUTABLE");
  assert.equal(classifyTreeProvenance(readingsOf(A, unread)).status, "FAIL");
  // A middle reading git could not answer is refused too: a run cannot skip
  // the interval it failed to observe.
  assert.equal(classifyTreeProvenance(readingsOf(A, unread, A)).status, "FAIL");

  // A HEAD reflog git did not answer is the same shape: the run cannot say
  // whether HEAD moved and came back while a step ran.
  const unlogged = { ...A, reflog: null };
  const unloggable = classifyTreeProvenance(readingsOf(unlogged, A));
  assert.equal(unloggable.status, "FAIL");
  assert.match(unloggable.reason, /could not read the HEAD reflog/);
  assert.equal(classifyTreeProvenance(readingsOf(A, unlogged)).status, "FAIL");
});

test("a dirty tree is recorded, not failed", () => {
  // Running the gate over uncommitted work is the normal local loop. Failing
  // it would get the check removed; recording it tells the reader the commit
  // does not describe everything that ran.
  const dirty = { ...A, dirty: [" M a.rs", " M b.rs", "?? c.rs"] };
  const recorded = classifyTreeProvenance(readingsOf(dirty, dirty, dirty));
  assert.equal(recorded.status, "PASS");
  assert.equal(recorded.stamp, "1f47af31 dirty(3), 3 reads");
  assert.equal(formatTreeState(dirty), "1f47af31 dirty(3)");
  assert.equal(formatTreeStamp(dirty, 11), "1f47af31 dirty(3), 11 reads");
  assert.equal(formatTreeState(A), "1f47af31 clean");
});

test("the tree state lists changed paths, and survives a silent git", () => {
  const asked = [];
  const answers = {
    "git rev-parse HEAD": "1f47af31ed00\n",
    "git status --porcelain --untracked-files=all": " M a.rs\n?? b.rs\n\n",
    "git rev-list --walk-reflogs --count HEAD": "2\n",
    "git reflog show --format=%H -n 1 HEAD": "1f47af31ed00\n",
  };
  const capture = (cmd) => {
    asked.push(cmd);
    return answers[cmd];
  };
  const found = () => true;
  readTreeState(capture, found);
  // `--untracked-files=all` is load-bearing, not decoration: without it git
  // collapses an untracked directory into one entry, `?? crates/newthing/`,
  // and any churn inside that subtree during the run leaves the entry string
  // identical. It also makes the recorded count a count of paths.
  assert.deepEqual(asked, [
    "git rev-parse HEAD",
    "git status --porcelain --untracked-files=all",
    // The commit alone cannot see a checkout that came back inside one step;
    // this checkout's HEAD log can, because git wrote both moves down while
    // `rev-parse` kept answering the same. It is read as a count and a newest
    // entry, never as the whole log: a full read grows without bound and stops
    // answering at about 25,000 entries.
    "git rev-list --walk-reflogs --count HEAD",
    "git reflog show --format=%H -n 1 HEAD",
  ]);
  // The entries are kept whole, status codes and all: the comparison that
  // catches an edit mid-run needs to tell ` M a.rs` from `M  a.rs`.
  assert.deepEqual(readTreeState(capture, found), {
    head: "1f47af31ed00",
    dirty: [" M a.rs", "?? b.rs"],
    reflog: { present: true, count: 2, top: "1f47af31ed00" },
  });
  // A repo that cannot answer must not read as a clean tree at an unknown
  // commit — that is the shape of evidence with no subject.
  assert.deepEqual(
    readTreeState(() => null, found),
    {
      head: null,
      dirty: null,
      reflog: null,
    },
  );
  // rev-parse answered, the rest did not. Half an answer is not a clean tree.
  assert.deepEqual(
    readTreeState((cmd) => (cmd === "git rev-parse HEAD" ? "1f47af31\n" : null), found),
    { head: "1f47af31", dirty: null, reflog: null },
  );

  // The log file decides whether there is a HEAD log to read. When it is
  // missing, the counts git offers are the checked-out branch's, and no part
  // of that answer may reach the state.
  const missing = readTreeState(capture, () => false);
  assert.deepEqual(missing.reflog, { present: false, count: 0, top: null });

  // And a log whose path git could not resolve at all is unread, not absent.
  assert.equal(readTreeState(capture, () => null).reflog, null);

  // A count that is not a number is not a count.
  assert.equal(
    readTreeState(
      (cmd) =>
        cmd === "git rev-list --walk-reflogs --count HEAD" ? "not-a-number\n" : answers[cmd],
      found,
    ).reflog,
    null,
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

test("the HEAD log is read from this checkout, never through git's fallback", () => {
  // `HEAD` is not a reflog name git looks up literally. With `logs/HEAD` gone,
  // `git reflog show HEAD` answers from the checked-out branch's log — and a
  // checkout away and back does not touch that log. This runs the exact
  // scenario against a real repository: the fallback reads IDENTICAL across
  // the switch, which is why the reading may not trust it.
  const { repo, git, capture, headLog, read } = scratchRepo(false);
  try {
    const first = git("rev-parse", "HEAD~2");

    // A checkout with a branch log but no HEAD log of its own.
    rmSync(headLog, { force: true });
    assert.equal(existsSync(join(repo, ".git", "logs", "refs", "heads", "main")), true);

    // Where `git reflog show HEAD` gets its answer with no HEAD log: the
    // branch's log, to the byte.
    const branchLog = () => capture("git reflog show --format=%H refs/heads/main");
    assert.equal(capture("git reflog show --format=%H HEAD"), branchLog());

    const wasBranchLog = branchLog();
    const before = read();
    git("checkout", "-q", first);
    git("checkout", "-q", "main");
    const after = read();

    // And why that answer is worthless here: the branch never moved, so the
    // log the fallback reads is the same on both sides of a switch that
    // happened. HEAD reads the same too.
    assert.equal(branchLog(), wasBranchLog);
    assert.equal(before.head, after.head);

    // What the reading does instead: no HEAD log, so the run is refused rather
    // than stamped over a switch it could not see.
    assert.deepEqual(before.reflog, { present: false, count: 0, top: null });
    const refused = classifyTreeProvenance([
      { step: "start", state: before },
      { step: "test --workspace", state: after },
    ]);
    assert.equal(refused.status, "FAIL");
    assert.match(refused.reason, /keeps no HEAD reflog/);
    assert.equal(refused.stamp, "UNATTRIBUTABLE");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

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

test("a HEAD that moved and came back inside one step is refused", () => {
  const returned = classifyTreeProvenance([
    { step: "start", state: A },
    { step: "build daemon", state: A },
    { step: "test --workspace", state: logged(2) },
  ]);
  assert.equal(returned.status, "FAIL");
  assert.match(returned.reason, /HEAD was updated 2 times/);
  assert.match(returned.reason, /during `test --workspace`/);
  assert.match(returned.reason, /1f47af31/);
  assert.equal(returned.stamp, "UNATTRIBUTABLE");

  const once = classifyTreeProvenance(readingsOf(A, logged(1)));
  assert.equal(once.status, "FAIL");
  assert.match(once.reason, /HEAD was updated 1 time /);

  assert.equal(classifyTreeProvenance(readingsOf(A, A, A)).status, "PASS");
});

test("a HEAD reflog that is not the one before it cannot say what HEAD did", () => {
  // `git gc` expires reflog entries, so a later reading can be shorter than
  // the one before it. Nothing here can tell an expiry from a rewrite, so the
  // run says that rather than reading it as HEAD holding still.
  const pruned = classifyTreeProvenance(readingsOf(logged(2), A));
  assert.equal(pruned.status, "FAIL");
  assert.match(pruned.reason, /HEAD reflog was rewritten during `step 1`/);
  assert.match(pruned.reason, /3 entries then 1/);
  assert.equal(pruned.stamp, "UNATTRIBUTABLE");

  // Same count, a different newest entry: the log was replaced, not extended.
  assert.match(classifyTreeProvenance(readingsOf(A, logged(0, B.head))).reason, /was rewritten/);
});

test("a checkout that keeps no HEAD reflog is refused, not passed", () => {
  // `core.logAllRefUpdates=false`, or a removed `logs/HEAD`. Git still answers
  // `git reflog show HEAD` there — from the checked-out branch's log — and
  // that log does not move when HEAD is checked out elsewhere and back, so the
  // comparison would agree with itself across the switch it exists to catch.
  const unlogged = { ...A, reflog: { present: false, count: 0, top: null } };
  const refused = classifyTreeProvenance(readingsOf(unlogged, unlogged));
  assert.equal(refused.status, "FAIL");
  assert.match(refused.reason, /keeps no HEAD reflog/);
  assert.equal(refused.stamp, "UNATTRIBUTABLE");
  // A reading with no log of its own is never printed as a clean tree either.
  // The tests above it pass on the stamp the JUDGEMENT returns; this is the
  // line the gate prints before its first step, from the reading itself.
  assert.equal(formatTreeState(unlogged), "UNATTRIBUTABLE");
  assert.equal(formatTreeStamp(unlogged, 10), "UNATTRIBUTABLE");
  assert.equal(formatTreeState({ ...A, reflog: null }), "UNATTRIBUTABLE");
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

test("prepared uploads require success while failure evidence remains available", () => {
  const { jobs } = load(workflow);
  for (const [job, prepared, evidence] of [
    ["javascript-prepare", "javascript-prepared", "verification-js-prepare"],
    ["rust-archive", "rust-tests", "verification-rust-archive"],
  ]) {
    const upload = (name) =>
      jobs[job].steps.find(
        (step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.name === `${name}-\${{ github.run_attempt }}`,
      );
    assert.ok(upload(prepared));
    assert.equal(Object.hasOwn(upload(prepared), "if"), false);
    assert.equal(upload(evidence).if, "always()");
  }
});
