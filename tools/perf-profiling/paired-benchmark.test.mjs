import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  compareMetric,
  comparePairs,
  DEFAULT_THRESHOLDS,
  headlineMetrics,
  median,
  noiseFile,
  noiseFloor,
  noiseProblems,
  percentile,
  readPairedRuns,
} from "./compare-paired-benchmark.mjs";
import { profiledSettings } from "./packaged-benchmark-options.mjs";
import {
  admissionRefused,
  harnessArgs,
  harnessFingerprint,
  harnessSettings,
  HARNESS_CHECKOUT_PATHS,
  JOURNEYS,
  PACKAGE_FILES,
  packageDigest,
  pairedPlan,
  pairOrder,
  pairUnits,
  parsePairedOptions,
  resumeProblems,
  runPairedPlan,
} from "./paired-benchmark.mjs";
import { startupSplits } from "./startup-readiness.mjs";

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

test("startup splits convert renderer marks to time since spawn and report elapsed boot time", () => {
  const target = { path: "small.md" };
  const splits = startupSplits(
    {
      timeOrigin: 1000,
      responseEnd: 40,
      marks: [
        { name: "dohc:boot:bundle-evaluated", startTime: 140 },
        { name: "dohc:workspace-switch:1:switch-start", startTime: 200 },
        { name: "dohc:workspace-switch:1:files-painted:cached", startTime: 260 },
        { name: "dohc:launch:editor-editable", startTime: 410, path: "small.md" },
      ],
    },
    900,
    target,
  );
  assert.deepEqual(splits, {
    editorEditableMs: 510,
    responseEndMs: 140,
    bundleEvaluatedMs: 240,
    elapsedBootMs: 100,
    firstMountMs: {
      "switch-start": 300,
      "session-admitted": null,
      "files-painted": 360,
      "files-revalidated": null,
      "history-ready": null,
      "restored-active-surface-ready": null,
    },
    listingSource: "cached",
  });
  // A package without the boot and editor marks has neither time.
  const start = { name: "dohc:workspace-switch:1:switch-start", startTime: 200 };
  const old = startupSplits({ timeOrigin: 1000, responseEnd: 40, marks: [start] }, 900, target);
  assert.deepEqual(
    [old.bundleEvaluatedMs, old.elapsedBootMs, old.editorEditableMs],
    [null, null, null],
  );
  // Splits from switch 1 are refused once another switch has started, or before any has.
  for (const marks of [
    [],
    [start, { name: "dohc:workspace-switch:2:switch-start", startTime: 900 }],
  ])
    assert.throws(
      () => startupSplits({ timeOrigin: 1000, responseEnd: 40, marks }, 900, target),
      new RegExp(`one workspace switch before reading startup splits, saw ${marks.length}`),
    );
  const editable = { name: "dohc:launch:editor-editable", startTime: 300, path: "small.md" };
  const splitsOf = (marks) =>
    startupSplits({ timeOrigin: 1000, responseEnd: 40, marks }, 900, target);
  assert.throws(
    () => splitsOf([start, editable, editable]),
    /at most one dohc:launch:editor-editable mark, saw 2/,
  );
  // The mark must belong to the restored document, never another one.
  assert.throws(
    () => splitsOf([start, { ...editable, path: "other.md" }]),
    /marked other\.md before the restored small\.md/,
  );
});

const launch = (ms, alreadyReady = false) => ({
  editablePaintObservedMs: ms + 400,
  rendererReadiness: { alreadyReady },
  splits: { editorEditableMs: ms, firstMountMs: { "restored-active-surface-ready": ms - 50 } },
});

test("headline metrics read each journey from its receipt; startup reads the app's editor-editable mark", () => {
  const startup = headlineMetrics({
    settings: { scenario: "startup" },
    runs: [
      { freshStartup: launch(900), restartStartup: launch(500, true) },
      { freshStartup: launch(1000), restartStartup: launch(600, true) },
    ],
  });
  // An editor that was ready before the observer attached is still a valid launch.
  assert.deepEqual(startup, {
    "startup.fresh.editorEditableMs": { unit: "ms", value: 950 },
    "startup.restart.editorEditableMs": { unit: "ms", value: 550 },
  });
  // A launch without the mark has no sample.
  const unmarked = headlineMetrics({
    settings: { scenario: "startup" },
    runs: [{ freshStartup: { splits: { editorEditableMs: null, firstMountMs: {} } } }],
  });
  assert.equal(unmarked["startup.fresh.editorEditableMs"].value, null);

  const keys = Array.from({ length: 10 }, (_, n) => ({
    dispatchToTwoRafMs: 100 + n,
    inputToNextPaintMs: n === 9 ? 90 : 10 + n,
  }));
  const idle = (state, cpuMs) => ({
    state,
    elapsedMs: 30000,
    deltas: { cpuMs },
    totals: [{ privateBytes: 10 }, { privateBytes: 30 }, { privateBytes: 20 }],
  });
  const full = (typingTrace) =>
    headlineMetrics({
      settings: { scenario: "full", typingTrace },
      runs: [
        {
          typing: [
            { name: "small.md", samples: keys },
            { name: "large.md", samples: [{ dispatchToTwoRafMs: 999 }] },
          ],
          idle: [idle("visible", 1500), idle("minimized", 300)],
        },
      ],
    });
  const traced = full(true);
  assert.equal(traced["full.typing.small.p50Ms"].value, 14.5);
  assert.deepEqual(traced["full.typing.small.p90Ms"], { unit: "ms", value: 18, guard: true });
  assert.equal(full(false)["full.typing.small.p90Ms"].value, 108);
  assert.deepEqual(full(false)["full.typing.large.p50Ms"], { unit: "ms", value: 999 });
  assert.deepEqual(full(false)["full.typing.large.p90Ms"], { unit: "ms", value: 999, guard: true });
  // A run that typed only small.md leaves large.md missing, and a comparison fails on it.
  const smallOnly = (side, pair) => ({
    pair,
    journey: "full",
    side,
    metrics: headlineMetrics({
      settings: { scenario: "full" },
      runs: [{ typing: [{ name: "small.md", samples: keys }], idle: [] }],
    }),
  });
  assert.equal(smallOnly("baseline", 1).metrics["full.typing.large.p50Ms"].value, null);
  const missing = comparePairs([smallOnly("baseline", 1), smallOnly("candidate", 1)], {
    targets: ["full.typing.large.p50Ms"],
  });
  assert.equal(missing.pass, false);
  assert.ok(missing.problems.includes("full.typing.large.p50Ms: pair 1 is missing a sample"));
  assert.ok(missing.problems.includes("full.typing.large.p90Ms: pair 1 is missing a sample"));
  assert.deepEqual(traced["full.idle.visible.cpuSecondsPerMinute"], {
    unit: "cpu-s/min",
    value: 3,
  });
  assert.equal(traced["full.idle.minimized.cpuSecondsPerMinute"].value, 0.6);
  assert.deepEqual(traced["full.idle.visible.privateBytes"], { unit: "bytes", value: 20 });

  const goTo = headlineMetrics({
    settings: { scenario: "go-to" },
    runs: [
      {
        goTo: {
          cold: { keydownToPaintedMs: 50 },
          keystrokes: [{ keydownToPaintedMs: 10 }, { keydownToPaintedMs: 30 }],
          warm: { keydownToPaintedMs: 20 },
          warmAfterOpen: { keydownToPaintedMs: 25 },
        },
      },
    ],
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(goTo).map(([name, metric]) => [name, metric.value])),
    {
      "go-to.coldOpenMs": 50,
      "go-to.keystrokeMs": 20,
      "go-to.warmOpenMs": 20,
      "go-to.warmAfterOpenMs": 25,
    },
  );

  const search = headlineMetrics({
    settings: { scenario: "search" },
    runs: [
      {
        search: [{ open: { clickToPaintedMs: 40 } }, { open: null }],
        searchTyped: {
          keystrokes: [{ keydownToResultsPaintedMs: 200 }, { keydownToResultsPaintedMs: 220 }],
        },
      },
    ],
  });
  assert.deepEqual(
    [search["search.openMs"].value, search["search.typedKeystrokeMs"].value],
    [40, 210],
  );

  const burst = headlineMetrics({
    settings: { scenario: "chat-burst" },
    runs: [{ chatBurst: { cpuMs: { main: 800, renderer: 300, engine: 50 } } }],
  });
  assert.deepEqual(burst, {
    "chat-burst.mainCpuMs": { unit: "cpu-ms", value: 800 },
    "chat-burst.rendererCpuMs": { unit: "cpu-ms", value: 300 },
  });

  const composer = headlineMetrics({
    settings: { scenario: "chat-composer" },
    runs: [
      {
        chatComposer: {
          samples: keys.map((key) => ({ keydownToPaintedMs: key.inputToNextPaintMs })),
        },
      },
    ],
  });
  assert.deepEqual(
    [
      composer["chat-composer.keystrokeP50Ms"].value,
      composer["chat-composer.keystrokeP90Ms"].value,
    ],
    [14.5, 18],
  );

  // A run that never produced a sample leaves its metric missing, not zero.
  const failed = headlineMetrics({ settings: { scenario: "collection" }, runs: [{}] });
  assert.deepEqual(failed["collection.openMs"], { unit: "ms", value: null });
});

test("a missing key or run leaves the metric missing instead of shrinking the sample", () => {
  assert.equal(median([75, 75, null, null, 100]), null);
  assert.equal(percentile([75, 75, Number.NaN, 100], 0.9), null);
  assert.equal(median([]), null);
  const composer = (runs) => headlineMetrics({ settings: { scenario: "chat-composer" }, runs });
  const keys = (values) => ({
    chatComposer: { samples: values.map((keydownToPaintedMs) => ({ keydownToPaintedMs })) },
  });
  // Two keys that never painted cannot pass as the median of the three that did.
  const gaps = composer([keys([75, 75, null, null, 100])]);
  assert.deepEqual(
    [gaps["chat-composer.keystrokeP50Ms"].value, gaps["chat-composer.keystrokeP90Ms"].value],
    [null, null],
  );
  // A run without the journey's row is a missing run, not one fewer run.
  assert.equal(composer([keys([10, 20, 30]), {}])["chat-composer.keystrokeP50Ms"].value, null);
  const idle = headlineMetrics({
    settings: { scenario: "full" },
    runs: [{ idle: [{ state: "visible", elapsedMs: 60000, deltas: { cpuMs: 1000 }, totals: [] }] }],
  });
  assert.equal(idle["full.idle.minimized.cpuSecondsPerMinute"].value, null);

  const runs = makePairs("chat-composer", 5, (pair, side) =>
    composer([
      keys(
        side === "baseline"
          ? [75, 75, 80, 90, 100]
          : pair === 2
            ? [75, 75, null, null, 100]
            : [70, 70, 75, 80, 90],
      ),
    ]),
  );
  const comparison = comparePairs(runs, {
    noise: { "chat-composer.keystrokeP50Ms": 0, "chat-composer.keystrokeP90Ms": 0 },
  });
  assert.equal(comparison.pass, false);
  assert.deepEqual(comparison.problems, [
    "chat-composer.keystrokeP50Ms: pair 2 is missing a sample",
    "chat-composer.keystrokeP90Ms: pair 2 is missing a sample",
  ]);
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

test("another metric may not regress by more than 5%, twice the noise or 17 ms; idle uses no millisecond floor", () => {
  const within = rows([
    [100, 115],
    [100, 116],
    [100, 110],
  ]);
  assert.equal(compareMetric("search.openMs", "ms", within, DEFAULT_THRESHOLDS).verdict, "pass");
  assert.equal(
    compareMetric("search.openMs", "ms", within, { ...DEFAULT_THRESHOLDS, regressMs: 10 }).verdict,
    "regressed",
  );
  const idle = rows([
    [1, 1.1],
    [1, 1.08],
    [1, 1.2],
  ]);
  const cpu = compareMetric(
    "full.idle.visible.cpuSecondsPerMinute",
    "cpu-s/min",
    idle,
    DEFAULT_THRESHOLDS,
  );
  assert.ok(Math.abs(cpu.allowance - 0.05) < 1e-9);
  assert.equal(cpu.verdict, "regressed");
  assert.equal(
    compareMetric("full.idle.visible.cpuSecondsPerMinute", "cpu-s/min", idle, DEFAULT_THRESHOLDS, {
      noise: 0.06,
    }).verdict,
    "pass",
  );
});

const run = (pair, side, journey, metrics, problem) => ({
  pair,
  side,
  journey,
  metrics,
  ...(problem ? { problem } : {}),
});
const value = (unit, v, extra = {}) => ({ unit, value: v, ...extra });

// Both sides of `count` pairs of one journey, baseline first; `build(pair, side)` gives the metrics.
const makePairs = (journey, count, build) =>
  Array.from({ length: count }, (_, n) => n + 1).flatMap((pair) =>
    ["baseline", "candidate"].map((side) => run(pair, side, journey, build(pair, side))),
  );

test("the paired comparison fails on a missing sample, receipt or noise floor, or a target that names nothing", () => {
  const search = makePairs("search", 5, () => ({ "search.openMs": value("ms", 40) }));
  const goTo = makePairs("go-to", 5, () => ({
    "go-to.coldOpenMs": value("ms", 100),
    "go-to.keystrokeMs": value("ms", 20),
  }));
  const noise = { "search.openMs": 0 };
  for (const [label, runs, options, problems] of [
    ["every sample and floor", search, { noise }, []],
    [
      "a missing sample and receipt",
      [
        run(1, "baseline", "search", { "search.openMs": value("ms", 40) }),
        run(1, "candidate", "search", { "search.openMs": value("ms", null) }),
        run(2, "candidate", "search", { "search.openMs": value("ms", 40) }),
        run(2, "baseline", "search", undefined, "no receipt (ENOENT)"),
      ],
      { noise },
      [
        "Pair 2 search baseline: no receipt (ENOENT)",
        "search: 2 of the 5 pairs a verdict needs, so this is a smoke result",
        "search.openMs: pair 1 is missing a sample",
        "search.openMs: pair 2 is missing a sample",
      ],
    ],
    [
      "a target that names nothing",
      search,
      { targets: ["full.typing"], noise },
      [
        "Target full.typing names no measured metric that can be a target (a p90 keystroke only guards against regression)",
      ],
    ],
    // Regression checks alone still need the floor.
    [
      "no noise file",
      goTo,
      {},
      [
        "No noise floor: pass --noise with the noise file from a paired run of two identical builds",
      ],
    ],
    [
      "a noise file without every floor",
      goTo,
      { targets: ["go-to.keystrokeMs"], noise: { "go-to.keystrokeMs": 0 } },
      ["go-to.coldOpenMs: the noise file has no floor for it", "go-to.keystrokeMs: not-improved"],
    ],
    ["every floor", goTo, { noise: { "go-to.coldOpenMs": 2, "go-to.keystrokeMs": 1 } }, []],
  ]) {
    const comparison = comparePairs(runs, options);
    assert.deepEqual(comparison.problems, problems, label);
    assert.equal(comparison.pass, problems.length === 0, label);
  }
  assert.equal(comparePairs(search, { noise }).metrics[0].verdict, "pass");
});

test("a journey target makes its p50 keystroke must-improve while its p90 only guards against regression", () => {
  const composer = (p90Offset) => {
    const runs = makePairs("chat-composer", 5, (pair, side) => {
      const offset = side === "candidate" ? 1 : 0;
      return {
        "chat-composer.keystrokeP50Ms": value("ms", 50 - 20 * offset),
        "chat-composer.keystrokeP90Ms": value("ms", 120 + p90Offset * offset, { guard: true }),
      };
    });
    return comparePairs(runs, {
      targets: ["chat-composer"],
      noise: { "chat-composer.keystrokeP50Ms": 0, "chat-composer.keystrokeP90Ms": 0 },
    });
  };
  // An unchanged p90 is no reason to fail.
  const steady = composer(0);
  assert.deepEqual(
    steady.metrics.map((row) => [row.metric, row.target, row.guard ?? false, row.verdict]),
    [
      ["chat-composer.keystrokeP50Ms", true, false, "improved"],
      ["chat-composer.keystrokeP90Ms", false, true, "pass"],
    ],
  );
  assert.equal(steady.pass, true);
  // The guard allows max(5%, 2x noise, 17 ms): 17 ms passes, 18 ms fails.
  assert.equal(composer(17).pass, true);
  assert.deepEqual(composer(18).problems, ["chat-composer.keystrokeP90Ms: regressed"]);
});

test("startup must win 8 of 10 pairs in each launch phase, and a launch without the mark fails", () => {
  const startup = (freshWins, restartWins, unmarkedPair = null) => {
    const runs = makePairs("startup", 10, (pair, side) => {
      const faster = (wins) => (side === "candidate" ? (pair <= wins ? 850 : 1010) : 1000);
      return {
        "startup.fresh.editorEditableMs": value("ms", faster(freshWins)),
        "startup.restart.editorEditableMs": value(
          "ms",
          pair === unmarkedPair && side === "candidate" ? null : faster(restartWins),
        ),
      };
    });
    return comparePairs(runs, {
      targets: ["startup"],
      noise: { "startup.fresh.editorEditableMs": 0, "startup.restart.editorEditableMs": 0 },
    });
  };
  assert.equal(startup(8, 8).pass, true);
  assert.deepEqual(startup(8, 7).problems, ["startup.restart.editorEditableMs: not-improved"]);
  const restart = startup(8, 7).metrics.find(
    (row) => row.metric === "startup.restart.editorEditableMs",
  );
  assert.deepEqual([restart.wins, restart.winsNeeded], [7, 8]);
  assert.deepEqual(startup(10, 10, 4).problems, [
    "startup.restart.editorEditableMs: pair 4 is missing a sample",
  ]);
});

test("the noise floor is the 80th percentile of absolute per-pair differences", () => {
  const comparison = comparePairs(
    makePairs("search", 5, (pair, side) => ({
      "search.openMs": value("ms", side === "baseline" ? 100 : 100 + [-1, 4, -3, 2, -9][pair - 1]),
    })),
  );
  assert.deepEqual(noiseFloor(comparison), { "search.openMs": 4 });
});

test("a noise file comes only from a complete paired run of one package with enough pairs and every sample", () => {
  const pairs = (missingPair, count = 5) =>
    comparePairs(
      makePairs("search", count, (pair, side) => ({
        "search.openMs": value(
          "ms",
          side === "baseline" ? 100 : pair === missingPair ? null : 100 + pair,
        ),
      })),
    );
  const same = { packageSha256: "a".repeat(64) };
  const harness = { search: harnessSettings("search") };
  const complete = {
    status: "complete",
    baseline: same,
    candidate: same,
    journeys: ["search"],
    harness,
    harnessSha256: "4".repeat(64),
  };
  assert.deepEqual(noiseFile({ ...pairs(null), directory: "C:/perf/noise-run" }, complete), {
    kind: "dohc-paired-noise",
    directory: "C:/perf/noise-run",
    harnessSha256: "4".repeat(64),
    harness,
    metrics: { "search.openMs": 4 },
  });
  assert.throws(
    () => noiseFile(pairs(null), { ...complete, candidate: { packageSha256: "b".repeat(64) } }),
    /Refusing to write a noise floor: the baseline package \(a{64}\) and the candidate package \(b{64}\) differ/,
  );
  assert.throws(
    () => noiseFile(pairs(null), { status: "complete" }),
    /the baseline package \(no digest\) and the candidate package \(no digest\) differ/,
  );
  assert.throws(
    () => noiseFile(pairs(null), { ...complete, status: "failed" }),
    /Refusing to write a noise floor: the paired run is failed, not complete/,
  );
  // Four pairs make a smoke result, never a floor.
  assert.deepEqual(pairs(null, 4).smoke, [
    "search: 4 of the 5 pairs a verdict needs, so this is a smoke result",
  ]);
  assert.equal(pairs(null, 4).pass, false);
  assert.throws(
    () => noiseFile(pairs(null, 4), complete),
    /Refusing to write a noise floor from too few pairs: search: 4 of the 5 pairs/,
  );
  assert.throws(
    () => noiseFile(pairs(2), complete),
    /Refusing to write a noise floor from missing samples: search.openMs: pair 2 is missing a sample/,
  );
  const lost = comparePairs(
    makePairs("search", 5, () => ({ "search.openMs": value("ms", 100) })).map((row) =>
      row.pair === 1 && row.side === "candidate"
        ? run(1, "candidate", "search", undefined, "receipt is failed")
        : row,
    ),
  );
  assert.throws(() => noiseFile(lost, complete), /Pair 1 search candidate: receipt is failed/);
});

test("a noise file serves only a paired run with the same harness and the same arguments for each journey", () => {
  const harness = { search: harnessSettings("search"), "go-to": harnessSettings("go-to") };
  const manifest = { journeys: ["search", "go-to"], harness, harnessSha256: "4".repeat(64) };
  const noise = { harnessSha256: "4".repeat(64), harness, metrics: {} };
  assert.deepEqual(noiseProblems(noise, manifest), []);
  // A noise file of more journeys than the run compares still serves it.
  assert.deepEqual(noiseProblems(noise, { ...manifest, journeys: ["go-to"] }), []);
  assert.deepEqual(
    noiseProblems(
      {
        harnessSha256: "5".repeat(64),
        harness: { search: ["--runs", "1", ...JOURNEYS.search, "--files", "2"] },
      },
      manifest,
    ),
    [
      `The noise file's harness (${"5".repeat(64)}) differs from the paired run's (${"4".repeat(64)})`,
      `search: the noise file ran --runs 1 ${JOURNEYS.search.join(" ")} --files 2, the paired run ${harness.search.join(" ")}`,
      "go-to: the noise file has no arguments for this journey",
    ],
  );
  assert.deepEqual(noiseProblems({ metrics: {} }, { ...manifest, journeys: [] }), [
    `The noise file's harness (no fingerprint) differs from the paired run's (${"4".repeat(64)})`,
  ]);
});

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

const lane = (kind, owners = 0, waiters = 0) => ({
  kind,
  owners: Array.from({ length: owners }, (_, n) => ({ name: `${kind}-${n + 1}` })),
  waiters: Array.from({ length: waiters }, (_, n) => ({ name: `${kind}-waiter-${n + 1}` })),
});
const idleHost = { lanes: [lane("verification-slot"), lane("build-slot")] };
const busyHost = { lanes: [lane("verification-slot", 0, 1), lane("build-slot", 1)] };
const refusal = {
  status: "failed",
  error:
    "Error: Profiling deferred for registered host work: build-slot. Rerun after gates and builds finish.",
};

// A paired run against injected runs and a fake clock: each run takes a minute and each sleep
// advances the clock by its length. `outcomes` maps "<pair>:<journey>:<side>#<nth call>" to a run
// result; every other run completes.
function pairedHarness({ plan, outcomes = {}, hosts = [], maxWaitMs = 8 * 3_600_000, manifest }) {
  let clock = Date.UTC(2026, 11, 6);
  const calls = [],
    logs = [],
    asides = [],
    seen = new Map();
  manifest ??= { kind: "dohc-paired-benchmark", plan, runs: [], status: "running" };
  const deps = {
    now: () => clock,
    async run(planned) {
      const key = `${planned.pair}:${planned.journey}:${planned.side}`;
      const nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      calls.push(`${key}#${nth}`);
      clock += 60_000;
      return (
        outcomes[`${key}#${nth}`] ?? { exitCode: 0, signal: null, receipt: { status: "complete" } }
      );
    },
    observeHost: () => hosts.shift() ?? idleHost,
    async sleep(ms) {
      clock += ms;
    },
    save: async () => {},
    async setAside(directory) {
      asides.push(directory);
    },
    log: (entry) => logs.push(entry),
    maxWaitMs,
  };
  return { manifest, deps, calls, logs, asides, run: () => runPairedPlan(manifest, deps) };
}

test("admission refusals are told apart from other failed runs by the receipt", () => {
  assert.equal(admissionRefused(refusal), true);
  // An interruption mid-run can surface as an abort, but admission observed the busy host.
  assert.equal(
    admissionRefused({
      status: "failed",
      error: "AbortError: This operation was aborted",
      hostContext: { observations: [idleHost, busyHost] },
    }),
    true,
  );
  assert.equal(
    admissionRefused({
      status: "failed",
      error: "Error: Go to ranked a.txt first",
      hostContext: { observations: [idleHost] },
    }),
    false,
  );
  assert.equal(admissionRefused(null), false);
  assert.deepEqual(
    pairUnits(pairedPlan({ pairs: 2, startupPairs: 2, journeys: ["startup", "search"] })).map(
      (unit) => unit.map((run) => `${run.pair}:${run.journey}:${run.side}`).join(" "),
    ),
    [
      "1:startup:baseline 1:startup:candidate",
      "1:search:baseline 1:search:candidate",
      "2:startup:candidate 2:startup:baseline",
      "2:search:candidate 2:search:baseline",
    ],
  );
});

test("a run admission refuses waits for an idle host and redoes its whole pair from the first side", async () => {
  const plan = pairedPlan({ pairs: 2, startupPairs: 2, journeys: ["search"] });
  const h = pairedHarness({
    plan,
    // Pair 2's second side is interrupted by a build; the host stays busy for two polls.
    outcomes: { "2:search:baseline#1": { exitCode: 1, signal: null, receipt: refusal } },
    hosts: [busyHost, busyHost, idleHost],
  });
  const manifest = await h.run();
  assert.equal(manifest.status, "complete");
  assert.deepEqual(h.calls, [
    "1:search:baseline#1",
    "1:search:candidate#1",
    "2:search:candidate#1",
    "2:search:baseline#1",
    "2:search:candidate#2",
    "2:search:baseline#2",
  ]);
  assert.deepEqual(
    manifest.runs.map((run) => [run.directory, run.attempt, run.outcome]),
    [
      ["search/pair-01-baseline", 1, "complete"],
      ["search/pair-01-candidate", 1, "complete"],
      ["search/pair-02-candidate", 1, "complete"],
      ["search/pair-02-baseline", 1, "admission"],
      ["search/pair-02-candidate", 2, "complete"],
      ["search/pair-02-baseline", 2, "complete"],
    ],
  );
  // The redo moves the first attempt's evidence aside before each run.
  assert.deepEqual(
    h.asides,
    plan.map((run) => run.directory).concat(plan.slice(2).map((run) => run.directory)),
  );
  const waits = h.logs.filter((entry) => entry.phase === "admission-wait");
  assert.deepEqual(
    waits.map((entry) => [entry.pair, entry.kinds, entry.waitedMs]),
    [
      [2, ["verification-slot", "build-slot"], 60_000],
      [2, ["verification-slot", "build-slot"], 90_000],
    ],
  );
  assert.deepEqual(manifest.admissionWaits, [
    {
      pair: 2,
      journey: "search",
      attempt: 1,
      waitedMs: 60_000,
      kinds: ["verification-slot", "build-slot"],
    },
  ]);
});

test("any other failure stops the paired run without waiting", async () => {
  const plan = pairedPlan({ pairs: 2, startupPairs: 2, journeys: ["search"] });
  const h = pairedHarness({
    plan,
    outcomes: {
      "1:search:candidate#1": {
        exitCode: 1,
        signal: null,
        receipt: { status: "failed", error: "Error: Search did not settle within 180000ms" },
      },
    },
    hosts: [busyHost],
  });
  const manifest = await h.run();
  assert.equal(manifest.status, "failed");
  assert.deepEqual(h.calls, ["1:search:baseline#1", "1:search:candidate#1"]);
  assert.equal(manifest.runs.at(-1).outcome, "failed");
  assert.equal(h.logs.filter((entry) => entry.phase === "admission-wait").length, 0);
});

test("admission waiting stops cleanly at its cap, counting refused runs and waits", async () => {
  const plan = pairedPlan({ pairs: 1, startupPairs: 1, journeys: ["search"] });
  const h = pairedHarness({
    plan,
    outcomes: { "1:search:baseline#1": { exitCode: 1, signal: null, receipt: refusal } },
    hosts: Array(1000).fill(busyHost),
    maxWaitMs: 3_600_000,
  });
  const manifest = await h.run();
  assert.equal(manifest.status, "admission-timeout");
  assert.match(
    manifest.stopReason,
    /Admission waits reached the 1-hour cap \(--max-wait-hours\)\. Completed pairs are kept; rerun with the same --output to resume\./,
  );
  // One refused minute, then 59 minutes of 30-second polls.
  assert.equal(h.logs.at(-1).phase, "admission-timeout");
  assert.equal(h.logs.at(-1).waitedMs, 3_600_000);
  assert.deepEqual(h.calls, ["1:search:baseline#1"]);
  // A run refused while every poll looks idle still spends from the cap.
  const flapping = pairedHarness({
    plan,
    outcomes: Object.fromEntries(
      Array.from({ length: 10 }, (_, n) => [
        `1:search:baseline#${n + 1}`,
        { exitCode: 1, signal: null, receipt: refusal },
      ]),
    ),
    maxWaitMs: 180_000,
  });
  assert.equal((await flapping.run()).status, "admission-timeout");
  assert.deepEqual(flapping.calls, [
    "1:search:baseline#1",
    "1:search:baseline#2",
    "1:search:baseline#3",
  ]);
  assert.deepEqual(flapping.logs.at(-1), { phase: "admission-timeout", waitedMs: 180_000 });
});

test("another benchmark holding the profiling slot is an admission wait, not a failure", async () => {
  const held = {
    status: "failed",
    error:
      "Error: Another run owns C:\\w\\_locks\\profiling-slot-1: pid 4242, packaged go-to benchmark.\n    at acquireExclusiveSlot",
  };
  assert.equal(admissionRefused(held), true);
  // A lock root may hold spaces.
  assert.equal(
    admissionRefused({
      status: "failed",
      error: "Error: Another run owns C:\\w\\my locks\\profiling-slot-1: pid 4242",
    }),
    true,
  );
  assert.equal(
    admissionRefused({
      status: "failed",
      error: "Error: Another run owns C:\\w\\_locks\\checkout-1",
    }),
    false,
  );
  const plan = pairedPlan({ pairs: 1, startupPairs: 1, journeys: ["search"] });
  const profiler = { lanes: [...idleHost.lanes, lane("profiling-slot", 1)] };
  const h = pairedHarness({
    plan,
    outcomes: { "1:search:baseline#1": { exitCode: 1, signal: null, receipt: held } },
    hosts: [profiler, profiler],
  });
  const manifest = await h.run();
  assert.equal(manifest.status, "complete");
  assert.deepEqual(manifest.admissionWaits, [
    { pair: 1, journey: "search", attempt: 1, waitedMs: 60_000, kinds: ["profiling-slot"] },
  ]);
  assert.deepEqual(h.calls, ["1:search:baseline#1", "1:search:baseline#2", "1:search:candidate#1"]);
});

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

test("the harness fingerprint changes with any harness script, the CLI or the process runner, but not with tests or the comparator", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dohc-paired-harness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (name, body) => {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), body);
  };
  const checkout = HARNESS_CHECKOUT_PATHS.map((path) =>
    /\.\w+$/.test(path) ? path : `${path}/index.mjs`,
  );
  for (const name of [
    "packaged-benchmark.mjs",
    "packaged-window-state.ps1",
    "packaged-benchmark.test.mjs",
    "compare-paired-benchmark.mjs",
    "README.md",
  ])
    await write(`tools/perf-profiling/${name}`, "one");
  for (const name of checkout.slice(1)) await write(name, "one");
  // packages/cli/bin is missing.
  await assert.rejects(harnessFingerprint(root), /found no packages\/cli\/bin in /);
  await write(checkout[0], "one");
  const first = await harnessFingerprint(root);
  for (const name of ["packaged-benchmark.test.mjs", "compare-paired-benchmark.mjs", "README.md"])
    await write(`tools/perf-profiling/${name}`, "two");
  assert.equal(await harnessFingerprint(root), first);
  let previous = first;
  for (const name of [
    "tools/perf-profiling/packaged-window-state.ps1",
    "packages/cli/src/index.mjs",
    "scripts/verification/windows-job.ps1",
    "tools/rust-engine-program/build-slot.mjs",
  ]) {
    await write(name, "two");
    const next = await harnessFingerprint(root);
    assert.notEqual(next, previous, name);
    previous = next;
  }
  // The checkout's own fingerprint covers its real CLI and runner.
  assert.match(await harnessFingerprint(), /^[0-9a-f]{64}$/);
});

test("a resumed paired run keeps complete pairs and redoes a half-finished pair", async () => {
  const plan = pairedPlan({ pairs: 3, startupPairs: 3, journeys: ["search"] });
  const done = (planned, attempt, outcome = "complete") => ({ ...planned, attempt, outcome });
  const manifest = {
    kind: "dohc-paired-benchmark",
    plan,
    status: "interrupted",
    runs: [
      done(plan[0], 1),
      done(plan[1], 1, "admission"),
      done(plan[0], 2),
      done(plan[1], 2),
      // Pair 2 stopped after its first side.
      done(plan[2], 1),
    ],
  };
  const h = pairedHarness({ plan, manifest });
  await h.run();
  assert.equal(manifest.status, "complete");
  assert.deepEqual(h.calls, [
    "2:search:candidate#1",
    "2:search:baseline#1",
    "3:search:baseline#1",
    "3:search:candidate#1",
  ]);
  assert.deepEqual(
    manifest.runs.slice(5).map((run) => [run.directory, run.attempt]),
    [
      ["search/pair-02-candidate", 2],
      ["search/pair-02-baseline", 2],
      ["search/pair-03-baseline", 1],
      ["search/pair-03-candidate", 1],
    ],
  );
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
