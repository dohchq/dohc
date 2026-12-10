import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runVitestGroup } from "./vitest-group.mjs";
import {
  nextestFailures,
  nextestFlaky,
  playwrightFailures,
  playwrightFlaky,
  reportFlaky,
  vitestFailures,
} from "./flaky.mjs";
import { flakyFixtureFiles } from "./flaky-fixture.mjs";

test("retry reports name tasks and tests; only final reporting writes summaries and escaped annotations", (t) => {
  const root = mkdtempSync(join(tmpdir(), "flaky-output-")),
    summary = join(root, "summary.md");
  const previousSummary = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = summary;
  t.after(() => {
    if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previousSummary;
    rmSync(root, { recursive: true, force: true });
  });
  const rows = [
    { id: "vitest:fixture.test.ts", test: "recovered case" },
    { id: "desktop:@proof", test: "proof.spec.ts › @proof recovered" },
    { id: "node:once.mjs", test: "once.mjs › recovers" },
    { id: "task%\r\n", test: "case%\r\n" },
  ];
  const lines = rows.map((row) => "Passed on retry: " + row.id + " › " + row.test);
  const log = t.mock.method(console, "log", () => {});
  reportFlaky(rows);
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    lines,
  );
  assert.equal(existsSync(summary), false);
  log.mock.resetCalls();
  reportFlaky(rows, { summary, annotate: true });
  const warnings = [
    "::warning title=Passed on retry::vitest:fixture.test.ts › recovered case",
    "::warning title=Passed on retry::desktop:@proof › proof.spec.ts › @proof recovered",
    "::warning title=Passed on retry::node:once.mjs › once.mjs › recovers",
    "::warning title=Passed on retry::task%25%0D%0A › case%25%0D%0A",
  ];
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    lines.flatMap((line, index) => [line, warnings[index]]),
  );
  assert.equal(readFileSync(summary, "utf8"), lines.join("\n") + "\n");
  assert.ok(warnings.every((line) => !/[\r\n]/u.test(line)));
});

test("flaky fixtures include every relative module imported at load time", () => {
  const copied = new Set(
    flakyFixtureFiles.map((file) => new URL(`../../${file}`, import.meta.url).href),
  );
  for (const file of copied) {
    const source = readFileSync(new URL(file), "utf8");
    // Static imports and re-exports load with the module; import() runs only when called.
    const imports = /^\s*(?:import|export)\s+(?:[^;]*?\s+from\s+)?["'](\.[^"']+)["']/gmu;
    for (const [, specifier] of source.matchAll(imports)) {
      assert.ok(
        copied.has(new URL(specifier, file).href),
        `${file} imports ${specifier}, which flakyFixtureFiles does not copy`,
      );
    }
  }
});

test("nextest's summary names the tests that failed on their last try, as FLAKY names the ones that passed on retry", () => {
  // cargo-nextest 0.9.143 with one retry: an in-run failure that passed on retry is not a failure.
  const retried = [
    "  \x1b[31mTRY 1 FAIL\x1b[0m [   0.027s] (───) sample tests::flaky_once",
    "  stdout ───",
    "    test tests::flaky_once ... FAILED",
    "        PASS [   0.035s] (1/3) sample tests::passes",
    "  TRY 1 FAIL [   0.043s] (───) sample tests::fails_twice",
    "  TRY 2 PASS [   0.019s] (2/3) sample tests::flaky_once",
    "  TRY 2 FAIL [   0.021s] (3/3) sample tests::fails_twice",
    "────────────",
    "     Summary [   0.069s] 3 tests run: 2 passed (1 flaky), 1 failed, 0 skipped",
    "   FLAKY 2/2 [   0.019s] (2/3) sample tests::flaky_once",
    "  TRY 2 FAIL [   0.021s] (3/3) sample tests::fails_twice",
    "error: test run failed",
  ].join("\n");
  assert.deepEqual(nextestFailures(retried), ["sample tests::fails_twice"]);
  assert.deepEqual(nextestFlaky(retried), ["sample tests::flaky_once"]);
  // A gate log without retries: a timeout, a Windows abort, and a test binary that could not start all fail.
  const crashed = [
    "        FAIL [   3.748s] (2361/3893) dohc-engine-sync tests::file_export_lane::lane_delete",
    "     Summary [1253.042s] 3893 tests run: 3873 passed (11 slow), 2 failed, 1 exec failed, 1 timed out, 32 skipped",
    "        FAIL [   3.748s] (2361/3893) dohc-engine-sync tests::file_export_lane::lane_delete",
    "       XFAIL [   0.001s] (2406/3893) dohc-engine-sync tests::owner_publication::reused_state",
    "       ABORT [   0.018s] (2411/3893) dohc-engine-sync tests::owner_publication::blocked_origin",
    "           - with code 0xc000012d: The paging file is too small for this operation to complete. (os error 1455)",
    "     TIMEOUT [ 180.077s] (3142/3893) dohc-engine-sync tests::passive_store::first_pull",
    "error: test run failed",
    "",
    "--- doctests ---",
  ].join("\n");
  assert.deepEqual(nextestFailures(crashed), [
    "dohc-engine-sync tests::file_export_lane::lane_delete",
    "dohc-engine-sync tests::owner_publication::reused_state",
    "dohc-engine-sync tests::owner_publication::blocked_origin",
    "dohc-engine-sync tests::passive_store::first_pull",
  ]);
  assert.deepEqual(
    nextestFailures(
      "  TRY 1 FAIL [   0.9s] (───) sample tests::interrupted\nCancelling due to interrupt",
    ),
    [],
    "a run without a summary names none",
  );
});

test("Playwright and vitest reports name their flaky and failed tests", (t) => {
  const suites = [
    {
      specs: [{ file: "a.spec.ts", title: "steady", tests: [{ status: "expected" }] }],
      suites: [
        {
          specs: [
            { file: "b.spec.ts", title: "settles on retry", tests: [{ status: "flaky" }] },
            {
              file: "b.spec.ts",
              title: "@states-page every shared part matches its baseline",
              ok: false,
              tests: [
                {
                  status: "unexpected",
                  results: [
                    { status: "failed", retry: 0 },
                    { status: "timedOut", retry: 1 },
                  ],
                },
              ],
            },
            {
              file: "b.spec.ts",
              title: "stopped mid-run",
              tests: [{ status: "skipped", results: [{ status: "interrupted", retry: 0 }] }],
            },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(playwrightFlaky(suites), ["b.spec.ts › settles on retry"]);
  assert.deepEqual(playwrightFailures(suites), [
    "b.spec.ts › @states-page every shared part matches its baseline",
  ]);
  assert.deepEqual(playwrightFailures(undefined), []);
  const root = mkdtempSync(join(tmpdir(), "dohc-flaky-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = join(root, "vitest.json");
  writeFileSync(
    report,
    JSON.stringify({
      testResults: [
        {
          assertionResults: [
            { status: "passed", fullName: "ok" },
            { status: "failed", fullName: "proof › acknowledged" },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(vitestFailures(report), ["proof › acknowledged"]);
  assert.deepEqual(vitestFailures(join(root, "missing.json")), []);
});

test("cloud Vitest retries once, completes a recovered file, and retains both kinds of errors", async (t) => {
  const parent = resolve(".agent-artifacts/verification/retry-tests");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "vitest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(root, "vitest.config.mjs"),
    "export default {test:{include:['*.test.mjs'],fileParallelism:false}};",
  );
  const tasks = ["once", "twice"].map((name, index) => {
    const file = join(root, name + ".test.mjs");
    writeFileSync(
      file,
      "import {it,expect} from 'vitest'; let attempts=0; it('" +
        name +
        "',()=>{ expect(++attempts, 'first failure " +
        name +
        "').toBeGreaterThan(" +
        (index + 1) +
        "); });",
    );
    return {
      id: "vitest:retry::" + relative(process.cwd(), file).replaceAll("\\", "/"),
      package: "retry",
      cwd: root,
      script: "vitest run",
    };
  });
  const record = { tests: [], completed: [] },
    exitCode = process.exitCode;
  try {
    await assert.rejects(runVitestGroup(tasks, record, () => {}));
  } finally {
    process.exitCode = exitCode;
  }
  assert.deepEqual(record.completed, [tasks[0].id]);
  const recovered = record.tests.find((row) => row.id === tasks[0].id);
  assert.equal(recovered.passed, 1);
  assert.deepEqual(recovered.failedTests, []);
  assert.equal(recovered.flakyTests.length, 1);
  assert.equal(recovered.flakyTests[0].name, "once");
  assert.equal(recovered.flakyTests[0].retries, 1);
  assert.match(recovered.flakyTests[0].errors[0], /first failure once/u);
  const failed = record.tests.find((row) => row.id === tasks[1].id);
  assert.equal(failed.failed, 1);
  assert.deepEqual(failed.flakyTests, []);
  assert.equal(failed.failedTests[0].retries, 1);
  assert.match(failed.failedTests[0].errors.join("\n"), /first failure twice/u);
});
