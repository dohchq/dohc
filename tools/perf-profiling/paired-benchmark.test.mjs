import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  compareMetric,
  comparePairs,
  DEFAULT_THRESHOLDS,
  readPairedRuns,
} from "./compare-paired-benchmark.mjs";
import { profiledSettings } from "./packaged-benchmark-options.mjs";
import {
  harnessArgs,
  harnessSettings,
  JOURNEYS,
  PACKAGE_FILES,
  packageDigest,
  pairedPlan,
  pairOrder,
  parsePairedOptions,
  resumeProblems,
} from "./paired-benchmark.mjs";

const sha = (digit) => digit.repeat(40);
const required = [
  "--baseline-binary",
  "base/dohc.exe",
  "--baseline-commit",
  sha("a"),
  "--candidate-binary",
  "next/dohc.exe",
  "--candidate-commit",
  sha("b"),
  "--output",
  "out",
];

test("pairs alternate in ABBA order and every run is one unprofiled harness run", () => {
  assert.deepEqual([1, 2, 3, 4].map(pairOrder), [
    ["baseline", "candidate"],
    ["candidate", "baseline"],
    ["baseline", "candidate"],
    ["candidate", "baseline"],
  ]);
  // Startup runs its own number of pairs; the other journeys stop after theirs.
  const plan = pairedPlan({ pairs: 1, startupPairs: 3, journeys: ["startup", "search"] });
  assert.deepEqual(
    plan.map((run) => `${run.pair}:${run.journey}:${run.side}`),
    [
      "1:startup:baseline",
      "1:startup:candidate",
      "1:search:baseline",
      "1:search:candidate",
      "2:startup:candidate",
      "2:startup:baseline",
      "3:startup:baseline",
      "3:startup:candidate",
    ],
  );
  assert.equal(plan[4].directory, "startup/pair-02-candidate");
  const options = parsePairedOptions([...required, "--pairs", "2", "--journeys", "startup,search"]);
  const args = harnessArgs(options, plan[4]);
  assert.match(args[0], /packaged-benchmark\.mjs$/);
  assert.deepEqual(args.slice(1, 5), [
    "--binary",
    options.candidate.binary,
    "--package-commit",
    sha("b"),
  ]);
  // The paired runner always asks for profiling admission.
  assert.deepEqual(args.slice(7), [
    "--label",
    "candidate",
    "--runs",
    "1",
    "--admission",
    "true",
    ...JOURNEYS.startup,
  ]);
  assert.deepEqual(args.slice(9), harnessSettings("startup"));
  assert.ok(!args.some((arg) => arg.startsWith("--profile")));
});

test("paired options require both packages with full commits and known journeys", () => {
  const options = parsePairedOptions(required);
  assert.deepEqual([options.pairs, options.startupPairs], [5, 10]);
  assert.equal(pairedPlan(options).filter((run) => run.journey === "startup").length, 20);
  assert.equal(pairedPlan(options).filter((run) => run.journey === "search").length, 10);
  assert.deepEqual(options.journeys, Object.keys(JOURNEYS));
  assert.throws(() => parsePairedOptions(required.slice(2)), /--baseline-binary/);
  assert.throws(
    () => parsePairedOptions([...required.slice(0, 3), "abc", ...required.slice(4)]),
    /full Git commit/,
  );
  assert.throws(() => parsePairedOptions([...required, "--journeys", "idle"]), /Unknown journey/);
  // Inherited names such as toString or constructor are not journeys.
  assert.throws(
    () => parsePairedOptions([...required, "--journeys", "toString"]),
    /Unknown journey/,
  );
  assert.throws(() => parsePairedOptions([...required, "--journeys", "full,full"]), /repeats/);
  assert.throws(() => parsePairedOptions([...required, "--pairs", "0"]), /positive integer/);
  assert.throws(() => parsePairedOptions([...required, "--runs", "3"]), /Unknown option/);
});

const rows = (pairs) =>
  pairs.map(([baseline, candidate], index) => ({ pair: index + 1, baseline, candidate }));

test("a target must beat 5%, twice the noise and 8 ms by its median per-pair difference, winning 4 of 5", () => {
  const improved = compareMetric(
    "go-to.keystrokeMs",
    "ms",
    rows([
      [100, 88],
      [110, 95],
      [100, 90],
      [105, 107],
      [100, 80],
    ]),
    DEFAULT_THRESHOLDS,
    { target: true },
  );
  assert.deepEqual(
    [
      improved.medianDifference,
      improved.wins,
      improved.winsNeeded,
      improved.allowance,
      improved.verdict,
    ],
    [-12, 4, 4, 8, "improved"],
  );
  assert.equal(improved.medianDifferencePercent, -12);
  // Twice the noise floor raises the bar above the median improvement.
  assert.equal(
    compareMetric(
      "go-to.keystrokeMs",
      "ms",
      improved.differences.map((d, i) => ({ pair: i + 1, baseline: 100, candidate: 100 + d })),
      DEFAULT_THRESHOLDS,
      { target: true, noise: 7 },
    ).verdict,
    "not-improved",
  );
  // Three wins of five is not enough even with a large median improvement.
  assert.equal(
    compareMetric(
      "go-to.keystrokeMs",
      "ms",
      rows([
        [100, 50],
        [100, 50],
        [100, 50],
        [100, 120],
        [100, 120],
      ]),
      DEFAULT_THRESHOLDS,
      { target: true },
    ).verdict,
    "not-improved",
  );
});

// Both sides of `count` pairs of one journey, baseline first; `build(pair, side)` gives the metrics.

test("paired receipts are read from the manifest's plan and refuse failed, profiled, redone or other-package receipts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-paired-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const plan = pairedPlan({ pairs: 4, startupPairs: 10, journeys: ["collection"] });
  const digests = { baseline: "1".repeat(64), candidate: "2".repeat(64) };
  // Pair 3's baseline failed once and completed on a later attempt.
  const attempts = [
    { ...plan[4], attempt: 1, outcome: "failed" },
    { ...plan[4], attempt: 2, outcome: "complete" },
    { ...plan[5], attempt: 2, outcome: "complete" },
  ];
  await writeFile(
    join(directory, "paired.json"),
    JSON.stringify({
      kind: "dohc-paired-benchmark",
      baseline: { packageSha256: digests.baseline },
      candidate: { packageSha256: digests.candidate },
      plan,
      runs: attempts,
      status: "complete",
    }),
  );
  const receipt = (label, extra = {}) => ({
    label,
    packageSha256: digests[label],
    status: "complete",
    settings: { scenario: "collection" },
    runs: [{ collection: { clickToRowsPaintedMs: 300 } }],
    ...extra,
  });
  const receipts = [
    receipt("baseline"),
    receipt("candidate", { status: "failed" }),
    receipt("candidate", { settings: { scenario: "collection", profileRenderer: true } }),
    null,
    receipt("baseline"),
    receipt("candidate"),
    // Pair 4 runs candidate first: one receipt ran the other side's package, one recorded none.
    receipt("candidate", { packageSha256: digests.baseline }),
    receipt("baseline", { packageSha256: undefined }),
  ];
  for (const [index, body] of receipts.entries()) {
    if (!body) continue;
    await mkdir(join(directory, plan[index].directory), { recursive: true });
    await writeFile(join(directory, plan[index].directory, "result.json"), JSON.stringify(body));
  }
  const { runs } = await readPairedRuns(directory);
  for (const settings of [
    { profileMain: true },
    { profileRenderer: true },
    { profileTrace: true },
    { traceStartup: true },
    { logpoints: "points.json" },
    { heapSnapshotMinutes: [10] },
  ])
    assert.equal(profiledSettings(settings), true, JSON.stringify(settings));
  assert.equal(profiledSettings({ scenario: "collection", heapSnapshotMinutes: [] }), false);
  assert.deepEqual(
    runs.map((row) => [
      row.pair,
      row.side,
      row.problem ?? null,
      row.metrics?.["collection.openMs"]?.value ?? null,
    ]),
    [
      [1, "baseline", null, 300],
      [1, "candidate", "receipt is failed", 300],
      [2, "candidate", "a profiled receipt cannot serve as a performance comparison", 300],
      [2, "baseline", "no receipt (ENOENT)", null],
      [3, "baseline", "attempt 1 failed; a later attempt cannot replace it", 300],
      [3, "candidate", null, 300],
      [
        4,
        "candidate",
        `receipt package ${digests.baseline}, not the planned candidate package ${digests.candidate}`,
        300,
      ],
      [
        4,
        "baseline",
        `receipt package has no digest, not the planned baseline package ${digests.baseline}`,
        300,
      ],
    ],
  );
  assert.equal(comparePairs(runs, { noise: { "collection.openMs": 0 } }).pass, false);
});

// A paired run against injected runs and a fake clock: each run takes a minute and each sleep
// advances the clock by its length. `outcomes` maps "<pair>:<journey>:<side>#<nth call>" to a run
// result; every other run completes.

test("the package digest covers the app, its bundle, its engine and its capture reader, and names a missing file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-paired-package-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = async (name, body) => {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), body);
  };
  await write("dohc.exe", "app");
  await write("resources/app.asar", "bundle");
  const binary = join(directory, "dohc.exe");
  await assert.rejects(
    packageDigest(binary),
    /has no resources\/workspace-engine\/dohc-workspace-engine\.exe\. Pass the dohc\.exe of a packaged build\./,
  );
  await write("resources/workspace-engine/dohc-workspace-engine.exe", "engine");
  // A renamed executable is not what the digest hashes, so it is refused.
  await write("candidate.exe", "other app");
  await assert.rejects(
    packageDigest(join(directory, "candidate.exe")),
    /is not a package's dohc\.exe\. Pass the dohc\.exe of a packaged build\./,
  );
  // Without a reader, the digest covers the three package files alone.
  assert.deepEqual(Object.keys((await packageDigest(binary)).files), PACKAGE_FILES);
  const reader = [
    "resources/engine-reader/selection.json",
    "resources/engine-reader/node-LICENSE.txt",
    "resources/engine-reader/g1/manifest.json",
    "resources/engine-reader/g1/reader.cjs",
    "resources/app-compiler/node.exe",
  ];
  for (const name of reader) await write(name, name);
  const first = await packageDigest(binary);
  assert.deepEqual(Object.keys(first.files), [
    ...PACKAGE_FILES,
    "resources/engine-reader/g1/manifest.json",
    "resources/engine-reader/g1/reader.cjs",
    "resources/engine-reader/node-LICENSE.txt",
    "resources/engine-reader/selection.json",
    "resources/app-compiler/node.exe",
  ]);
  assert.match(first.packageSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await packageDigest(binary), first);
  // A changed bundle is a different package even when dohc.exe is identical.
  await write("resources/app.asar", "bundle 2");
  const second = await packageDigest(binary);
  assert.equal(second.files["dohc.exe"], first.files["dohc.exe"]);
  assert.notEqual(second.packageSha256, first.packageSha256);
  // So is a reader turned off, or the Node it runs on.
  for (const name of [
    "resources/engine-reader/selection.json",
    "resources/app-compiler/node.exe",
  ]) {
    const before = await packageDigest(binary);
    await write(name, `${name} 2`);
    assert.notEqual((await packageDigest(binary)).packageSha256, before.packageSha256, name);
  }
});

test("resuming is refused when the packages, digests, plan or harness settings differ", () => {
  const options = { pairs: 2, startupPairs: 2, journeys: ["search"] };
  const fresh = {
    kind: "dohc-paired-benchmark",
    baseline: { binary: "C:/base/dohc.exe", commit: sha("a"), packageSha256: "1".repeat(64) },
    candidate: { binary: "C:/next/dohc.exe", commit: sha("b"), packageSha256: "2".repeat(64) },
    ...options,
    harness: { search: harnessSettings("search") },
    harnessSha256: "4".repeat(64),
    plan: pairedPlan(options),
    status: "running",
  };
  assert.deepEqual(resumeProblems({ ...fresh, status: "interrupted", runs: [] }, fresh), []);
  assert.deepEqual(
    resumeProblems(
      {
        ...fresh,
        candidate: { ...fresh.candidate, packageSha256: "3".repeat(64) },
        harness: { search: ["--runs", "1", ...JOURNEYS.search] },
      },
      fresh,
    ),
    [
      "candidate differs from the paired run being resumed",
      "harness differs from the paired run being resumed",
    ],
  );
  assert.deepEqual(
    resumeProblems({ ...fresh, pairs: 3, plan: pairedPlan({ ...options, pairs: 3 }) }, fresh),
    [
      "pairs differs from the paired run being resumed",
      "plan differs from the paired run being resumed",
    ],
  );
  // A changed harness script, such as a new default workload, refuses the resume.
  assert.deepEqual(resumeProblems({ ...fresh, harnessSha256: "5".repeat(64) }, fresh), [
    "harnessSha256 differs from the paired run being resumed",
  ]);
  assert.deepEqual(resumeProblems({ ...fresh, status: "complete" }, fresh), [
    "The paired run is already complete",
  ]);
  // A failed run's failure stays in its sample, so it never resumes.
  assert.deepEqual(resumeProblems({ ...fresh, status: "failed" }, fresh), [
    "The paired run failed; start a new paired run with a new --output",
  ]);
  assert.equal(parsePairedOptions(required).maxWaitHours, 8);
  assert.equal(parsePairedOptions([...required, "--max-wait-hours", "0.5"]).maxWaitHours, 0.5);
  assert.throws(
    () => parsePairedOptions([...required, "--max-wait-hours", "0"]),
    /--max-wait-hours must be a positive number/,
  );
});
