#!/usr/bin/env node
// Compares two canvas-scale benchmark reports (baseline vs candidate) metric by metric.
//
//   node tools/perf-profiling/canvas-scale-compare.mjs <baseline-report.json> <candidate-report.json>
//     [--out <comparison.json>] [--threshold <percent>] [--strict]
//
// Exit codes: 0 compared, 1 reports are not comparable (or --strict and a warning), 2 usage error.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COMPARISON_SCHEMA = 1;
const SUPPORTED_REPORT_SCHEMA = 1;

/** Settings that must match, or the two runs measured different work. */
const MUST_MATCH = [
  ["tier", (r) => r.settings?.tier],
  ["seed", (r) => r.settings?.seed],
  ["fixtureDigest", (r) => r.fixture?.fixtureDigest],
];
/** Settings that change what a metric means but still allow a careful read. */
const SHOULD_MATCH = [
  ["idleSeconds", (r) => r.settings?.idleSeconds],
  ["soakMinutes", (r) => r.settings?.soakMinutes],
  ["runs", (r) => r.settings?.runs],
  ["coldLaunches", (r) => r.settings?.coldLaunches],
  ["skipFresh", (r) => r.settings?.skipFresh],
];

/**
 * Smallest absolute change that counts as a real difference, per unit. A change must clear
 * both this floor and the relative threshold. Slopes sit near zero, so they use the floor only.
 */
export const ABSOLUTE_FLOORS = {
  ms: 5,
  MB: 5,
  "% core": 0.5,
  "/s": 5,
  "cycles/s": 5e6,
  processes: 1,
  "MB/min": 0.5,
  "nodes/cycle": 5,
  "listeners/cycle": 1,
};
const FLOOR_ONLY_UNITS = new Set(["MB/min", "nodes/cycle", "listeners/cycle"]);

export function parseCompareArgs(argv) {
  const positional = [];
  const options = { out: null, threshold: 5, strict: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === "--out") options.out = value();
    else if (arg === "--threshold") {
      const threshold = Number(value());
      if (!Number.isFinite(threshold) || threshold < 0)
        throw new UsageError("--threshold must be a percent >= 0");
      options.threshold = threshold;
    } else if (arg === "--strict") options.strict = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("--")) throw new UsageError(`unknown flag ${arg}`);
    else positional.push(arg);
  }
  if (options.help) return options;
  if (positional.length !== 2)
    throw new UsageError("expected <baseline-report.json> <candidate-report.json>");
  [options.baseline, options.candidate] = positional.map((path) => resolve(path));
  options.out = options.out
    ? resolve(options.out)
    : join(dirname(options.candidate), "comparison.json");
  return options;
}

export class UsageError extends Error {}

export const usage = `Usage: node tools/perf-profiling/canvas-scale-compare.mjs <baseline-report.json> <candidate-report.json> [options]

  --out <file>         Comparison JSON (default: comparison.json next to the candidate report)
  --threshold <pct>    Relative change that counts as real, on top of a per-unit floor (default 5)
  --strict             Fail on warnings too (idle/soak/runs mismatch, diagnostic or incomplete reports)
`;

/** Checks the two reports measured the same thing. Returns { failures, warnings }. */
export function validatePair(baseline, candidate) {
  const failures = [];
  const warnings = [];
  for (const [name, report] of [
    ["baseline", baseline],
    ["candidate", candidate],
  ]) {
    if (report?.kind !== "canvas-scale-benchmark")
      failures.push(
        `${name} is not a canvas-scale benchmark report (kind ${JSON.stringify(report?.kind)})`,
      );
    else if (report.schemaVersion !== SUPPORTED_REPORT_SCHEMA)
      failures.push(
        `${name} has report schema ${report.schemaVersion}; this comparator reads ${SUPPORTED_REPORT_SCHEMA}`,
      );
    if (report?.diagnostic)
      warnings.push(`${name} was traced (--profile-trace); its timings carry tracing overhead`);
    if (report?.status && report.status !== "complete")
      warnings.push(`${name} status is ${report.status}; some metrics may be missing`);
    if (report?.headline == null) failures.push(`${name} has no headline metrics`);
  }
  if (failures.length) return { failures, warnings };
  for (const [field, read] of MUST_MATCH) {
    const a = read(baseline);
    const b = read(candidate);
    if (a == null || b == null)
      failures.push(`${field} is missing (baseline ${a ?? "none"}, candidate ${b ?? "none"})`);
    else if (a !== b) failures.push(`${field} differs: baseline ${a}, candidate ${b}`);
  }
  for (const [field, read] of SHOULD_MATCH) {
    const a = read(baseline);
    const b = read(candidate);
    if (a !== b)
      warnings.push(`${field} differs: baseline ${a ?? "none"}, candidate ${b ?? "none"}`);
  }
  const hardware = (r) => {
    const host = r.environment?.host;
    return host
      ? `${host.cpuModel ?? "?"} x${host.logicalProcessors ?? "?"}, ${Math.round((host.totalMemoryBytes ?? 0) / 2 ** 30)} GiB`
      : null;
  };
  const hostA = hardware(baseline);
  const hostB = hardware(candidate);
  if (hostA && hostB && hostA !== hostB)
    warnings.push(
      `reports come from different hardware (${hostA}; ${hostB}); absolute numbers are not comparable`,
    );
  return { failures, warnings };
}

/**
 * Diffs one metric. Verdict is improved, regressed, unchanged, added, removed, or redefined when
 * the two reports measured it under different definitions (a headline entry's `definition`, 1 when
 * absent), so the delta is shown but not judged.
 */
export function compareMetric(name, base, cand, thresholdPercent = 5) {
  const unit = cand?.unit ?? base?.unit ?? "";
  const better = cand?.better ?? base?.better ?? "lower";
  if (!base) return { name, unit, better, baseline: null, candidate: cand.value, verdict: "added" };
  if (!cand)
    return { name, unit, better, baseline: base.value, candidate: null, verdict: "removed" };
  const delta = cand.value - base.value;
  const deltaPercent = base.value === 0 ? null : (delta / Math.abs(base.value)) * 100;
  const definitions = { baseline: base.definition ?? 1, candidate: cand.definition ?? 1 };
  if (definitions.baseline !== definitions.candidate)
    return {
      name,
      unit,
      better,
      baseline: base.value,
      candidate: cand.value,
      delta,
      deltaPercent,
      definitions,
      verdict: "redefined",
    };
  const floor = ABSOLUTE_FLOORS[unit] ?? 0;
  const clearsFloor = Math.abs(delta) > floor;
  const clearsRelative =
    FLOOR_ONLY_UNITS.has(unit) ||
    deltaPercent === null ||
    Math.abs(deltaPercent) > thresholdPercent;
  let verdict = "unchanged";
  if (clearsFloor && clearsRelative) {
    const gotBetter = better === "higher" ? delta > 0 : delta < 0;
    verdict = gotBetter ? "improved" : "regressed";
  }
  return {
    name,
    unit,
    better,
    baseline: base.value,
    candidate: cand.value,
    delta,
    deltaPercent,
    noiseFloor: floor,
    verdict,
  };
}

export function compareReports(baseline, candidate, { thresholdPercent = 5 } = {}) {
  const validation = validatePair(baseline, candidate);
  const rows = [];
  if (!validation.failures.length) {
    const names = [
      ...new Set([...Object.keys(baseline.headline), ...Object.keys(candidate.headline)]),
    ].sort();
    for (const name of names)
      rows.push(
        compareMetric(name, baseline.headline[name], candidate.headline[name], thresholdPercent),
      );
  }
  const counts = { improved: 0, regressed: 0, unchanged: 0, added: 0, removed: 0, redefined: 0 };
  for (const row of rows) counts[row.verdict] += 1;
  return {
    schemaVersion: COMPARISON_SCHEMA,
    kind: "canvas-scale-comparison",
    comparable: validation.failures.length === 0,
    failures: validation.failures,
    warnings: validation.warnings,
    thresholdPercent,
    absoluteFloors: ABSOLUTE_FLOORS,
    baseline: describe(baseline),
    candidate: describe(candidate),
    counts,
    metrics: rows,
  };
}

function describe(report) {
  return {
    label: report?.label ?? null,
    status: report?.status ?? null,
    diagnostic: Boolean(report?.diagnostic),
    startedAt: report?.startedAt ?? null,
    packageCommit: report?.package?.packageCommit ?? null,
    tier: report?.settings?.tier ?? null,
    seed: report?.settings?.seed ?? null,
    fixtureDigest: report?.fixture?.fixtureDigest ?? null,
    runs: report?.settings?.runs ?? null,
    idleSeconds: report?.settings?.idleSeconds ?? null,
    soakMinutes: report?.settings?.soakMinutes ?? null,
  };
}

const formatNumber = (value) => {
  if (value === null || value === undefined) return "—";
  const magnitude = Math.abs(value);
  if (magnitude >= 1e6) return value.toExponential(2);
  if (magnitude >= 100) return value.toFixed(0);
  if (magnitude >= 10) return value.toFixed(1);
  return value.toFixed(2);
};
const signed = (value, suffix = "") =>
  value === null || value === undefined
    ? "—"
    : `${value > 0 ? "+" : ""}${formatNumber(value)}${suffix}`;
const MARK = {
  improved: "✅ improved",
  regressed: "❌ regressed",
  unchanged: "· unchanged",
  added: "＋ new",
  removed: "－ gone",
  redefined: "≠ redefined",
};

export function comparisonMarkdown(comparison) {
  const { baseline: a, candidate: b } = comparison;
  const lines = [
    `## Canvas-scale comparison: ${a.label} → ${b.label}`,
    "",
    `Tier **${b.tier ?? a.tier}**, seed ${b.seed ?? a.seed}, fixture \`${(b.fixtureDigest ?? a.fixtureDigest ?? "n/a").slice(0, 16)}\`. ` +
      `A change counts when it clears ${comparison.thresholdPercent}% and the per-unit floor.`,
    "",
  ];
  for (const failure of comparison.failures) lines.push(`> **Not comparable:** ${failure}`);
  for (const warning of comparison.warnings) lines.push(`> Warning: ${warning}`);
  if (comparison.failures.length || comparison.warnings.length) lines.push("");
  if (!comparison.comparable) return lines.join("\n");
  const c = comparison.counts;
  lines.push(
    `${c.regressed} regressed, ${c.improved} improved, ${c.unchanged} unchanged` +
      (c.added || c.removed ? `, ${c.added} new, ${c.removed} gone` : "") +
      (c.redefined ? `, ${c.redefined} redefined` : "") +
      ".",
    "",
    "| Metric | Unit | Baseline | Candidate | Δ | Δ% | Verdict |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
  );
  const order = { regressed: 0, improved: 1, redefined: 2, added: 3, removed: 4, unchanged: 5 };
  const rows = [...comparison.metrics].sort(
    (x, y) => order[x.verdict] - order[y.verdict] || x.name.localeCompare(y.name),
  );
  for (const row of rows)
    lines.push(
      `| \`${row.name}\` | ${row.unit}${row.better === "higher" ? " ↑" : ""} | ${formatNumber(row.baseline)} | ${formatNumber(row.candidate)} | ${signed(row.delta)} | ${signed(row.deltaPercent, "%")} | ${MARK[row.verdict]}${row.definitions ? ` (definition ${row.definitions.baseline} → ${row.definitions.candidate})` : ""} |`,
    );
  lines.push("", "↑ marks metrics where higher is better; everything else is lower-is-better.");
  if (c.redefined)
    lines.push(
      "Redefined metrics measured something different in each report (see the benchmark's METRIC_DEFINITIONS); their delta is not a like-for-like change.",
    );
  if (c.added)
    lines.push(
      "New metrics exist only in the candidate: an older baseline did not measure them, so they have no verdict.",
    );
  return lines.join("\n");
}

function readReport(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`cannot read report ${path}: ${error.message}`);
  }
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCompareArgs(argv);
    if (options.help) {
      process.stdout.write(usage);
      return 0;
    }
    const comparison = compareReports(readReport(options.baseline), readReport(options.candidate), {
      thresholdPercent: options.threshold,
    });
    comparison.inputs = { baseline: options.baseline, candidate: options.candidate };
    writeFileSync(options.out, `${JSON.stringify(comparison, null, 2)}\n`);
    process.stdout.write(`${comparisonMarkdown(comparison)}\n\nWrote ${options.out}\n`);
    if (!comparison.comparable) return 1;
    if (options.strict && comparison.warnings.length) {
      process.stderr.write("--strict: failing on warnings\n");
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${usage}`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main();
