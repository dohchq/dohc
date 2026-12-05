// Runs a baseline and a candidate package alternately, one unprofiled packaged-benchmark run per
// invocation, in ABBA order: pair 1 runs baseline first, pair 2 candidate first, and so on. Each
// invocation takes profiling admission itself. compare-paired-benchmark.mjs reads the result.
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createEvidenceDirectory } from "./packaged-benchmark-options.mjs";

// The harness arguments for each journey's scenario. Every run passes `--runs 1`.
export const JOURNEYS = {
  startup: ["--scenario", "startup"],
  switches: ["--scenario", "switches", "--files", "5000"],
  "small-switch": ["--scenario", "small-switch"],
  full: ["--scenario", "full", "--typing-trace", "true"],
  "go-to": ["--scenario", "go-to", "--files", "5000"],
  "command-palette": ["--scenario", "command-palette"],
  search: ["--scenario", "search", "--files", "5000"],
  collection: ["--scenario", "collection", "--records", "500"],
  "chat-burst": ["--scenario", "chat-burst", "--files", "5000"],
  "chat-composer": ["--scenario", "chat-composer", "--files", "5000"],
};

const usage = `node tools/perf-profiling/paired-benchmark.mjs --baseline-binary <dohc.exe> --baseline-commit <40-digit SHA> --candidate-binary <dohc.exe> --candidate-commit <40-digit SHA> --output <new directory> [--pairs 5] [--startup-pairs 10] [--journeys ${Object.keys(JOURNEYS).join(",")}]`;

export function parsePairedOptions(argv) {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.slice(2),
      value = argv[index + 1];
    if (
      !argv[index].startsWith("--") ||
      ![
        "baseline-binary",
        "baseline-commit",
        "candidate-binary",
        "candidate-commit",
        "output",
        "pairs",
        "startup-pairs",
        "journeys",
      ].includes(key)
    )
      throw Error(`Unknown option: ${argv[index]}\n${usage}`);
    if (args.has(key)) throw Error(`Duplicate option: --${key}`);
    if (!value || value.startsWith("--")) throw Error(`Missing value: --${key}`);
    args.set(key, value);
  }
  for (const key of [
    "baseline-binary",
    "baseline-commit",
    "candidate-binary",
    "candidate-commit",
    "output",
  ])
    if (!args.has(key)) throw Error(`Required option: --${key}\n${usage}`);
  for (const key of ["baseline-commit", "candidate-commit"])
    if (!/^[a-f\d]{40}$/i.test(args.get(key)))
      throw Error(`--${key} must be a full Git commit SHA`);
  const count = (key, fallback) => {
    const value = Number(args.get(key) ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1)
      throw Error(`--${key} must be a positive integer`);
    return value;
  };
  // Startup decides on 8 wins of 10 pairs in each launch phase; other journeys on 4 of 5.
  const pairs = count("pairs", 5),
    startupPairs = count("startup-pairs", 10);
  const journeys = (args.get("journeys") ?? Object.keys(JOURNEYS).join(",")).split(",");
  for (const journey of journeys)
    if (!Object.hasOwn(JOURNEYS, journey)) throw Error(`Unknown journey ${journey}\n${usage}`);
  if (new Set(journeys).size !== journeys.length) throw Error("--journeys repeats a journey");
  return {
    baseline: { binary: resolve(args.get("baseline-binary")), commit: args.get("baseline-commit") },
    candidate: {
      binary: resolve(args.get("candidate-binary")),
      commit: args.get("candidate-commit"),
    },
    output: resolve(args.get("output")),
    pairs,
    startupPairs,
    journeys,
  };
}

/** Pair 1 is baseline then candidate, pair 2 candidate then baseline, and so on. */
export function pairOrder(pair) {
  return pair % 2 === 1 ? ["baseline", "candidate"] : ["candidate", "baseline"];
}

/**
 * Every run in order, round by round: each round runs a pair of every journey that still needs
 * one, one run per side. Startup runs `startupPairs` pairs; every other journey runs `pairs`.
 */
export function pairedPlan({ pairs, startupPairs, journeys }) {
  const count = (journey) => (journey === "startup" ? startupPairs : pairs);
  const plan = [];
  for (let pair = 1; pair <= Math.max(...journeys.map(count)); pair++)
    for (const journey of journeys) {
      if (pair > count(journey)) continue;
      for (const side of pairOrder(pair))
        plan.push({
          pair,
          journey,
          side,
          directory: `${journey}/pair-${String(pair).padStart(2, "0")}-${side}`,
        });
    }
  return plan;
}

export function harnessArgs(options, planned) {
  const side = options[planned.side];
  return [
    fileURLToPath(new URL("./packaged-benchmark.mjs", import.meta.url)),
    "--binary",
    side.binary,
    "--package-commit",
    side.commit,
    "--output",
    join(options.output, planned.directory),
    "--label",
    planned.side,
    "--runs",
    "1",
    ...JOURNEYS[planned.journey],
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log(usage);
    process.exit(0);
  }
  const options = parsePairedOptions(process.argv.slice(2));
  await createEvidenceDirectory(options.output);
  const manifest = {
    kind: "dohc-paired-benchmark",
    version: 1,
    startedAt: new Date().toISOString(),
    baseline: options.baseline,
    candidate: options.candidate,
    pairs: options.pairs,
    startupPairs: options.startupPairs,
    journeys: options.journeys,
    plan: pairedPlan(options),
    runs: [],
    status: "running",
  };
  const save = () =>
    writeFile(join(options.output, "paired.json"), JSON.stringify(manifest, null, 2));
  await save();
  // Ctrl-C reaches the running harness through the console, which stops its own package. The
  // runner records that run and starts no other.
  let stopping = null;
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => (stopping ??= signal));
  // The harness reads the checkout from its working directory.
  const checkout = fileURLToPath(new URL("../..", import.meta.url));
  for (const planned of manifest.plan) {
    const startedAt = new Date().toISOString();
    console.log(JSON.stringify({ phase: "paired-run", ...planned }));
    const child = spawn(process.execPath, harnessArgs(options, planned), {
      cwd: checkout,
      stdio: "inherit",
    });
    const [exitCode, signal] = await new Promise((done) =>
      child.once("exit", (code, signal) => done([code, signal])),
    );
    manifest.runs.push({
      ...planned,
      startedAt,
      completedAt: new Date().toISOString(),
      exitCode,
      signal,
    });
    if (exitCode !== 0 || stopping) {
      manifest.status = stopping ? "interrupted" : "failed";
      break;
    }
    await save();
  }
  if (manifest.status === "running") manifest.status = "complete";
  manifest.completedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ phase: "paired-complete", status: manifest.status }));
  if (manifest.status !== "complete") process.exitCode = 1;
}
