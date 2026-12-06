// Compares paired baseline and candidate receipts from paired-benchmark.mjs, one headline metric per
// journey, pair by pair. Lower is better for every metric.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_THRESHOLDS = {
  improvePercent: 5,
  improveMs: 8,
  regressPercent: 5,
  regressMs: 17,
  winFraction: 0.8,
};

// A missing sample (null, undefined or NaN) leaves the statistic missing, so the comparison fails
// instead of computing it from fewer samples.
const sorted = (values) =>
  values.length && values.every(Number.isFinite) ? [...values].sort((a, b) => a - b) : null;
export function median(input) {
  const values = sorted(input);
  if (!values) return null;
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}
// Nearest rank, as the packaged summary computes its percentiles.
export function percentile(input, fraction) {
  const values = sorted(input);
  return values ? values[Math.max(0, Math.ceil(values.length * fraction) - 1)] : null;
}

/**
 * Each journey's headline metrics from one packaged-benchmark receipt, keyed
 * `<scenario>.<metric>`. A value is the median over the receipt's runs of one number per run. A run
 * or key without its sample leaves the value missing.
 * `unit` is "ms" for a latency, which takes the millisecond floors; other units use percentages and
 * the noise floor only. A `guard` metric only guards against regression and is never a target.
 */
export function headlineMetrics(receipt) {
  const runs = receipt.runs ?? [];
  const scenario = receipt.settings?.scenario;
  const metrics = {};
  const put = (name, unit, perRun, extra = {}) => {
    metrics[`${scenario}.${name}`] = { unit, value: median(perRun), ...extra };
  };
  const of = (key) => runs.map((run) => run[key]);
  // The app's own mark for the first editable editor mounting, in milliseconds since spawn. The
  // harness records a launch only after the expected document and window validate.
  if (scenario === "startup")
    for (const phase of ["fresh", "restart"])
      put(
        `${phase}.editorEditableMs`,
        "ms",
        of(`${phase}Startup`).map((launch) => launch?.splits?.editorEditableMs),
      );
  if (scenario === "switches" || scenario === "small-switch")
    put(
      "switchEditablePaintMs",
      "ms",
      runs.map((run) => median((run.switches ?? []).map((row) => row.editablePaintObservedMs))),
    );
  if (scenario === "full") {
    // small.md has 100 paragraphs, large.md 5,000. A traced key's time is its EventLatency slice.
    for (const [document, file] of [
      ["small", "small.md"],
      ["large", "large.md"],
    ]) {
      const keys = runs.map((run) =>
        (run.typing?.find((row) => row.name === file)?.samples ?? []).map((sample) =>
          receipt.settings.typingTrace ? sample.inputToNextPaintMs : sample.dispatchToTwoRafMs,
        ),
      );
      put(`typing.${document}.p50Ms`, "ms", keys.map(median));
      put(
        `typing.${document}.p90Ms`,
        "ms",
        keys.map((values) => percentile(values, 0.9)),
        { guard: true },
      );
    }
    for (const state of ["visible", "minimized"]) {
      // A run without a window in this state counts as one missing sample.
      const idle = runs.flatMap((run) => {
        const rows = (run.idle ?? []).filter((row) => row.state === state);
        return rows.length ? rows : [null];
      });
      put(
        `idle.${state}.cpuSecondsPerMinute`,
        "cpu-s/min",
        idle.map((row) => (row ? row.deltas.cpuMs / 1000 / (row.elapsedMs / 60000) : null)),
      );
      put(
        `idle.${state}.privateBytes`,
        "bytes",
        idle.map((row) => (row ? median(row.totals.map((total) => total.privateBytes)) : null)),
      );
    }
  }
  if (scenario === "go-to") {
    const rows = of("goTo");
    put(
      "coldOpenMs",
      "ms",
      rows.map((row) => row?.cold?.keydownToPaintedMs),
    );
    put(
      "keystrokeMs",
      "ms",
      rows.map((row) => median((row?.keystrokes ?? []).map((key) => key.keydownToPaintedMs))),
    );
    put(
      "warmOpenMs",
      "ms",
      rows.map((row) => row?.warm?.keydownToPaintedMs),
    );
    put(
      "warmAfterOpenMs",
      "ms",
      rows.map((row) => row?.warmAfterOpen?.keydownToPaintedMs),
    );
  }
  if (scenario === "command-palette") {
    const rows = of("commandPalette");
    put(
      "coldOpenMs",
      "ms",
      rows.map((row) => row?.cold?.keydownToPaintedMs),
    );
    put(
      "warmOpenMs",
      "ms",
      rows.map((row) => row?.warm?.keydownToPaintedMs),
    );
  }
  if (scenario === "search") {
    put(
      "openMs",
      "ms",
      of("search").map((rows) => rows?.[0]?.open?.clickToPaintedMs),
    );
    put(
      "typedKeystrokeMs",
      "ms",
      of("searchTyped").map((row) =>
        median((row?.keystrokes ?? []).map((key) => key.keydownToResultsPaintedMs)),
      ),
    );
  }
  if (scenario === "collection")
    put(
      "openMs",
      "ms",
      of("collection").map((row) => row?.clickToRowsPaintedMs),
    );
  if (scenario === "chat-burst")
    for (const kind of ["main", "renderer"])
      put(
        `${kind}CpuMs`,
        "cpu-ms",
        of("chatBurst").map((row) => row?.cpuMs?.[kind]),
      );
  if (scenario === "chat-composer") {
    const keys = of("chatComposer").map((row) =>
      (row?.samples ?? []).map((key) => key.keydownToPaintedMs),
    );
    put("keystrokeP50Ms", "ms", keys.map(median));
    put(
      "keystrokeP90Ms",
      "ms",
      keys.map((values) => percentile(values, 0.9)),
      { guard: true },
    );
  }
  return metrics;
}

const targeted = (name, targets) =>
  targets.some((target) => name === target || name.startsWith(`${target}.`));

/**
 * One metric across pairs. `rows` holds `{ pair, baseline, candidate }` values. A target must beat
 * max(improvePercent of the baseline median, 2x noise, improveMs for times) by its median per-pair
 * difference and win at least `winFraction` of the pairs. Any other metric fails when its median
 * per-pair difference exceeds max(regressPercent, 2x noise, regressMs for times).
 */
export function compareMetric(name, unit, rows, thresholds, { target = false, noise = 0 } = {}) {
  const differences = rows.map((row) => row.candidate - row.baseline);
  const baselineMedian = median(rows.map((row) => row.baseline));
  const medianDifference = median(differences);
  const wins = differences.filter((difference) => difference < 0).length;
  const time = unit === "ms";
  const percent = target ? thresholds.improvePercent : thresholds.regressPercent;
  const floorMs = target ? thresholds.improveMs : thresholds.regressMs;
  const allowance = Math.max(
    (Math.abs(baselineMedian) * percent) / 100,
    2 * noise,
    time ? floorMs : 0,
  );
  const winsNeeded = Math.ceil(rows.length * thresholds.winFraction);
  const verdict = target
    ? -medianDifference > allowance && wins >= winsNeeded
      ? "improved"
      : "not-improved"
    : medianDifference > allowance
      ? "regressed"
      : "pass";
  return {
    metric: name,
    unit,
    target,
    pairs: rows.length,
    baselineMedian,
    candidateMedian: median(rows.map((row) => row.candidate)),
    medianDifference,
    medianDifferencePercent: baselineMedian ? (100 * medianDifference) / baselineMedian : null,
    wins,
    ...(target ? { winsNeeded } : {}),
    noise,
    allowance,
    verdict,
    differences,
  };
}

// The fewest pairs that support a keep or drop verdict or a noise floor. Startup's launches vary more.
export const MIN_PAIRS = 5;
export const MIN_STARTUP_PAIRS = 10;

/**
 * `runs` lists every planned run: `{ pair, journey, side, metrics, problem? }`, where `metrics`
 * comes from headlineMetrics and `problem` says why a run has no usable receipt. `noise` maps each
 * metric to its floor from noiseFloor. A missing receipt or sample fails, and so does a missing
 * noise map or a metric the map has no floor for. `incomplete` lists the missing receipts and
 * samples alone. A journey with fewer than MIN_PAIRS pairs (MIN_STARTUP_PAIRS for startup) is a
 * smoke result: it fails, and `smoke` says why.
 */
export function comparePairs(runs, { targets = [], noise = null } = {}) {
  const thresholds = DEFAULT_THRESHOLDS;
  const incomplete = runs.flatMap((run) =>
    run.problem ? [`Pair ${run.pair} ${run.journey} ${run.side}: ${run.problem}`] : [],
  );
  const smoke = [...new Set(runs.map((run) => run.journey))].flatMap((journey) => {
    const pairs = new Set(runs.filter((run) => run.journey === journey).map((run) => run.pair))
      .size;
    const needed = journey === "startup" ? MIN_STARTUP_PAIRS : MIN_PAIRS;
    return pairs < needed
      ? [`${journey}: ${pairs} of the ${needed} pairs a verdict needs, so this is a smoke result`]
      : [];
  });
  const problems = [...incomplete, ...smoke];
  if (!noise)
    problems.push(
      "No noise floor: pass --noise with the noise file from a paired run of two identical builds",
    );
  const byPair = new Map();
  for (const run of runs) {
    const key = `${run.journey}\0${run.pair}`;
    if (!byPair.has(key)) byPair.set(key, { pair: run.pair, journey: run.journey });
    byPair.get(key)[run.side] = run.metrics ?? {};
  }
  const names = new Map();
  for (const run of runs)
    for (const [name, metric] of Object.entries(run.metrics ?? {}))
      names.set(name, { ...metric, journey: run.journey });
  const metrics = [];
  for (const [name, { unit, guard, journey }] of [...names].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const rows = [];
    for (const pair of [...byPair.values()].filter((row) => row.journey === journey)) {
      const baseline = pair.baseline?.[name]?.value,
        candidate = pair.candidate?.[name]?.value;
      if (Number.isFinite(baseline) && Number.isFinite(candidate))
        rows.push({ pair: pair.pair, baseline, candidate });
      else {
        incomplete.push(`${name}: pair ${pair.pair} is missing a sample`);
        problems.push(`${name}: pair ${pair.pair} is missing a sample`);
      }
    }
    rows.sort((a, b) => a.pair - b.pair);
    const floor = noise?.[name];
    if (noise && !Number.isFinite(floor))
      problems.push(`${name}: the noise file has no floor for it`);
    const row = compareMetric(name, unit, rows, thresholds, {
      target: !guard && targeted(name, targets),
      noise: Number.isFinite(floor) ? floor : 0,
    });
    if (guard) row.guard = true;
    if (rows.length && (row.verdict === "regressed" || row.verdict === "not-improved"))
      problems.push(`${name}: ${row.verdict}`);
    metrics.push(row);
  }
  for (const target of targets)
    if (!metrics.some((row) => row.target && targeted(row.metric, [target])))
      problems.push(
        `Target ${target} names no measured metric that can be a target (a p90 keystroke only guards against regression)`,
      );
  return { pass: problems.length === 0, thresholds, targets, problems, incomplete, smoke, metrics };
}

/** Per metric, the 80th percentile of absolute per-pair differences between two identical builds. */
export function noiseFloor(comparison) {
  return Object.fromEntries(
    comparison.metrics.map((row) => [
      row.metric,
      percentile(
        row.differences.map((difference) => Math.abs(difference)),
        0.8,
      ),
    ]),
  );
}

/**
 * The noise file for a paired run of two identical builds. Refuses two different packages, an
 * incomplete run, a smoke run, and a run with a missing receipt or sample, whose floor would come
 * from fewer pairs than planned.
 */
export function noiseFile(comparison, manifest) {
  const baseline = manifest.baseline?.packageSha256,
    candidate = manifest.candidate?.packageSha256;
  if (!baseline || baseline !== candidate)
    throw Error(
      `Refusing to write a noise floor: the baseline package (${baseline ?? "no digest"}) and the candidate package (${candidate ?? "no digest"}) differ`,
    );
  if (manifest.status !== "complete")
    throw Error(
      `Refusing to write a noise floor: the paired run is ${manifest.status}, not complete`,
    );
  if (comparison.smoke.length)
    throw Error(
      `Refusing to write a noise floor from too few pairs: ${comparison.smoke.join("; ")}`,
    );
  if (comparison.incomplete.length)
    throw Error(
      `Refusing to write a noise floor from missing samples: ${comparison.incomplete.join("; ")}`,
    );
  return {
    kind: "dohc-paired-noise",
    directory: comparison.directory,
    harnessSha256: manifest.harnessSha256,
    harness: manifest.harness,
    metrics: noiseFloor(comparison),
  };
}

/**
 * Why a noise file cannot serve a paired run: its floors came from different harness code, or from
 * different workload arguments for one of the run's journeys.
 */
export function noiseProblems(noise, manifest) {
  const problems = [];
  if (!noise.harnessSha256 || noise.harnessSha256 !== manifest.harnessSha256)
    problems.push(
      `The noise file's harness (${noise.harnessSha256 ?? "no fingerprint"}) differs from the paired run's (${manifest.harnessSha256})`,
    );
  for (const journey of manifest.journeys ?? []) {
    const args = noise.harness?.[journey];
    if (!args) problems.push(`${journey}: the noise file has no arguments for this journey`);
    else if (JSON.stringify(args) !== JSON.stringify(manifest.harness?.[journey]))
      problems.push(
        `${journey}: the noise file ran ${args.join(" ")}, the paired run ${manifest.harness?.[journey]?.join(" ")}`,
      );
  }
  return problems;
}

/** A receipt recorded with a profiler, trace, logpoint or heap snapshot, which slow the app it measures. */
export function profiledSettings(settings) {
  return Boolean(
    settings.profileMain ||
    settings.profileRenderer ||
    settings.profileTrace ||
    settings.traceStartup ||
    settings.logpoints ||
    settings.heapSnapshotMinutes?.length,
  );
}

/**
 * Reads a paired run's manifest and each planned run's receipt into comparePairs input. A planned
 * run with a failed attempt keeps that problem even after a later attempt completed, since
 * redoing only the failures would bias the sample.
 */
export async function readPairedRuns(directory) {
  const manifest = JSON.parse(await readFile(join(directory, "paired.json"), "utf8"));
  if (manifest.kind !== "dohc-paired-benchmark")
    throw Error(`${directory} holds no paired benchmark manifest`);
  const runs = [];
  for (const planned of manifest.plan) {
    const run = { pair: planned.pair, journey: planned.journey, side: planned.side };
    const failed = (manifest.runs ?? []).filter(
      (row) => row.directory === planned.directory && row.outcome === "failed",
    );
    let receipt;
    try {
      receipt = JSON.parse(
        await readFile(join(directory, planned.directory, "result.json"), "utf8"),
      );
    } catch (error) {
      run.problem = `no receipt (${error.code ?? error.message})`;
      runs.push(run);
      continue;
    }
    const settings = receipt.settings ?? {};
    if (receipt.status !== "complete") run.problem = `receipt is ${receipt.status}`;
    else if (receipt.label !== planned.side) run.problem = `receipt is labelled ${receipt.label}`;
    else if (profiledSettings(settings))
      run.problem = "a profiled receipt cannot serve as a performance comparison";
    else if (receipt.packageSha256 !== manifest[planned.side]?.packageSha256)
      run.problem = `receipt package ${receipt.packageSha256 ?? "has no digest"}, not the planned ${planned.side} package ${manifest[planned.side]?.packageSha256}`;
    if (failed.length)
      run.problem = `attempt ${failed.map((row) => row.attempt).join(", ")} failed; a later attempt cannot replace it`;
    run.metrics = headlineMetrics(receipt);
    runs.push(run);
  }
  return { manifest, runs };
}

const usage =
  "Usage: node compare-paired-benchmark.mjs <paired-directory> [--target <metric or prefix>]... [--noise <noise.json>] [--noise-out <noise.json>]";

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const targets = [];
  let directory, noisePath, noiseOut;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!flag.startsWith("--")) {
      if (directory) throw Error(usage);
      directory = resolve(flag);
      continue;
    }
    const value = args[++index];
    if (value === undefined || value.startsWith("--")) throw Error(`${flag} needs a value`);
    if (flag === "--target") targets.push(value);
    else if (flag === "--noise") noisePath = resolve(value);
    else if (flag === "--noise-out") noiseOut = resolve(value);
    else throw Error(`Unknown option ${flag}. ${usage}`);
  }
  if (!directory) throw Error(usage);
  const { manifest, runs } = await readPairedRuns(directory);
  const noiseSource = noisePath ? JSON.parse(await readFile(noisePath, "utf8")) : null;
  const refused = noiseSource ? noiseProblems(noiseSource, manifest) : [];
  if (refused.length) throw Error(`Refusing the noise file ${noisePath}: ${refused.join("; ")}`);
  const noise = noiseSource?.metrics ?? null;
  const comparison = {
    directory,
    noise: noisePath ?? null,
    ...comparePairs(runs, { targets, noise }),
  };
  if (manifest.status !== "complete") {
    comparison.problems.unshift(`The paired run is ${manifest.status}, not complete.`);
    comparison.pass = false;
  }
  // A noise run has no floor of its own, so its comparison fails; only the noise file matters. Its
  // checks run before anything is written.
  const noiseBody = noiseOut ? noiseFile(comparison, manifest) : null;
  await writeFile(join(directory, "paired-comparison.json"), JSON.stringify(comparison, null, 2));
  console.log(JSON.stringify(comparison, null, 2));
  if (noiseOut) await writeFile(noiseOut, JSON.stringify(noiseBody, null, 2));
  else if (!comparison.pass) process.exitCode = 1;
}
