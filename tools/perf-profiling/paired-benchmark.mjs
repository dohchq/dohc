// Runs a baseline and a candidate package alternately, one unprofiled packaged-benchmark run per
// invocation, in ABBA order: pair 1 runs baseline first, pair 2 candidate first, and so on. Each
// invocation takes profiling admission itself. A run that admission refuses or interrupts waits for
// the host and redoes its whole pair. compare-paired-benchmark.mjs reads the result.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PROFILING_SLOT, profilingHostContext } from "./admission.mjs";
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
  // The comparator reads only the Collection's open, so the run stops once its rows paint.
  collection: ["--scenario", "collection", "--records", "500", "--collection-open-only", "true"],
  "chat-burst": ["--scenario", "chat-burst", "--files", "5000"],
  "chat-composer": ["--scenario", "chat-composer", "--files", "5000"],
};

const usage = `node tools/perf-profiling/paired-benchmark.mjs --baseline-binary <dohc.exe> --baseline-commit <40-digit SHA> --candidate-binary <dohc.exe> --candidate-commit <40-digit SHA> --output <new directory, or one holding paired.json to resume> [--pairs 5] [--startup-pairs 10] [--journeys ${Object.keys(JOURNEYS).join(",")}] [--max-wait-hours 8]`;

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
        "max-wait-hours",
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
  const maxWaitHours = Number(args.get("max-wait-hours") ?? 8);
  if (!Number.isFinite(maxWaitHours) || maxWaitHours <= 0)
    throw Error("--max-wait-hours must be a positive number");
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
    maxWaitHours,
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

/** Every run's harness settings for a journey: one run with profiling admission. */
export function harnessSettings(journey) {
  return ["--runs", "1", "--admission", "true", ...JOURNEYS[journey]];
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
    ...harnessSettings(planned.journey),
  ];
}

export const ADMISSION_REFUSAL = "Profiling deferred for registered host work";
// Another benchmark holds the profiling slot. acquireExclusiveSlot names the slot's directory,
// `<lock root>/profiling-slot-<n>`, whose root may hold spaces and a drive letter.
const SLOT_HELD = new RegExp(`Another run owns [^\\r\\n]*[\\\\/]${PROFILING_SLOT}-\\d+:`);
const busyLanes = (context) =>
  (context?.lanes ?? []).filter((lane) => lane.owners.length || lane.waiters.length);

/**
 * Whether profiling admission refused or interrupted a failed run, from its receipt. Admission
 * aborts the run whenever it observes registered host work, so a busy observation counts even when
 * the abort surfaced as another error. Another benchmark holding the profiling slot also refuses.
 */
export function admissionRefused(receipt) {
  return Boolean(
    receipt?.error?.includes(ADMISSION_REFUSAL) ||
    SLOT_HELD.test(receipt?.error ?? "") ||
    receipt?.hostContext?.observations?.some((context) => busyLanes(context).length),
  );
}

/** The plan's runs grouped by pair: both sides of one journey's pair, in run order. */
export function pairUnits(plan) {
  const units = [];
  for (const planned of plan) {
    const last = units.at(-1);
    if (last?.[0].pair === planned.pair && last[0].journey === planned.journey) last.push(planned);
    else units.push([planned]);
  }
  return units;
}

const sameUnit = (a, b) => a.pair === b.pair && a.journey === b.journey;
function unitComplete(manifest, unit) {
  const attempts = new Set(
    manifest.runs.filter((run) => sameUnit(run, unit[0])).map((run) => run.attempt),
  );
  return [...attempts].some((attempt) =>
    unit.every((planned) =>
      manifest.runs.some(
        (run) =>
          run.attempt === attempt &&
          run.directory === planned.directory &&
          run.outcome === "complete",
      ),
    ),
  );
}

/**
 * What would change if `manifest` resumed with `fresh`, the manifest a new run would write. Resuming
 * is refused unless the packages, their digests, the plan, each journey's harness arguments and the
 * harness files match. A failed run is never resumed, since its failure stays in the sample.
 */
export function resumeProblems(manifest, fresh) {
  if (manifest.kind !== "dohc-paired-benchmark") return ["The directory holds no paired benchmark"];
  if (manifest.status === "complete") return ["The paired run is already complete"];
  if (manifest.status === "failed")
    return ["The paired run failed; start a new paired run with a new --output"];
  const fields = [
    "baseline",
    "candidate",
    "pairs",
    "startupPairs",
    "journeys",
    "harness",
    "harnessSha256",
    "plan",
  ];
  return fields.flatMap((field) =>
    JSON.stringify(manifest[field]) === JSON.stringify(fresh[field])
      ? []
      : [`${field} differs from the paired run being resumed`],
  );
}

/**
 * Runs every pair the manifest does not already hold complete, appending each run to
 * `manifest.runs` and saving after each. A failed run that admission refused or interrupted waits
 * until the host has no registered owners or waiters, polling every `pollMs`, then redoes its whole
 * pair from the first side so the pair's runs stay adjacent. The refused runs and the waits count
 * toward `maxWaitMs`; reaching it stops with status `admission-timeout`. Any other failure stops.
 * `setAside(directory)` moves an earlier attempt's evidence out of the planned directory.
 */
export async function runPairedPlan(manifest, deps) {
  const {
    run,
    observeHost,
    sleep,
    save,
    setAside,
    log = () => {},
    now = Date.now,
    stopping = () => null,
    pollMs = 30_000,
    maxWaitMs,
  } = deps;
  manifest.admissionWaits ??= [];
  let admissionMs = 0;
  const finish = async (status, reason) => {
    manifest.status = status;
    if (reason) manifest.stopReason = reason;
    manifest.completedAt = new Date(now()).toISOString();
    await save();
    return manifest;
  };
  const capReached = () =>
    `Admission waits reached the ${maxWaitMs / 3_600_000}-hour cap (--max-wait-hours). Completed pairs are kept; rerun with the same --output to resume.`;
  for (const unit of pairUnits(manifest.plan)) {
    if (unitComplete(manifest, unit)) continue;
    for (;;) {
      const attempt =
        1 +
        Math.max(
          0,
          ...manifest.runs.filter((row) => sameUnit(row, unit[0])).map((row) => row.attempt),
        );
      let refused = false;
      for (const planned of unit) {
        await setAside(planned.directory);
        const startedAt = now();
        log({ phase: "paired-run", ...planned, attempt });
        const { exitCode, signal, receipt } = await run(planned);
        const interrupted = stopping();
        const outcome =
          exitCode === 0 && !signal
            ? "complete"
            : interrupted
              ? "interrupted"
              : admissionRefused(receipt)
                ? "admission"
                : "failed";
        manifest.runs.push({
          ...planned,
          attempt,
          startedAt: new Date(startedAt).toISOString(),
          completedAt: new Date(now()).toISOString(),
          exitCode,
          signal,
          outcome,
        });
        await save();
        if (interrupted) return finish("interrupted");
        if (outcome === "failed") return finish("failed");
        if (outcome === "admission") {
          admissionMs += now() - startedAt;
          refused = true;
          break;
        }
      }
      if (!refused) break;
      const waitStarted = now();
      let kinds = [];
      for (;;) {
        const busy = busyLanes(observeHost());
        if (!busy.length) break;
        kinds = [...new Set(busy.map((lane) => lane.kind))];
        const waitedMs = admissionMs + now() - waitStarted;
        if (waitedMs >= maxWaitMs) {
          admissionMs = waitedMs;
          log({ phase: "admission-timeout", waitedMs });
          return finish("admission-timeout", capReached());
        }
        log({
          phase: "admission-wait",
          pair: unit[0].pair,
          journey: unit[0].journey,
          kinds,
          waitedMs,
        });
        await sleep(pollMs);
        if (stopping()) return finish("interrupted");
      }
      admissionMs += now() - waitStarted;
      manifest.admissionWaits.push({
        pair: unit[0].pair,
        journey: unit[0].journey,
        attempt,
        waitedMs: now() - waitStarted,
        kinds,
      });
      // A run refused while the host already looked idle still spends from the cap.
      if (admissionMs >= maxWaitMs) {
        log({ phase: "admission-timeout", waitedMs: admissionMs });
        return finish("admission-timeout", capReached());
      }
    }
  }
  return finish("complete");
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// Every file under `path` inside `root`, as sorted root-relative names; none when it is absent.
async function filesUnder(root, path) {
  const full = join(root, path);
  if (!existsSync(full)) return [];
  if (!(await stat(full)).isDirectory()) return [path];
  return (await readdir(full, { withFileTypes: true, recursive: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

// One digest over `names` inside `root`, one "<sha256>  <name>" line each, with each file's digest.
async function digestFiles(root, names) {
  const files = {};
  for (const name of names) files[name] = await sha256File(join(root, name));
  const lines = names.map((name) => `${files[name]}  ${name}\n`).join("");
  return { sha256: createHash("sha256").update(lines).digest("hex"), files };
}

// The files that make a Windows package what it is: the app, its bundle and its engine.
export const PACKAGE_FILES = [
  "dohc.exe",
  "resources/app.asar",
  "resources/workspace-engine/dohc-workspace-engine.exe",
];
// The capture reader, hashed whatever it holds: selection.json picks its generation or turns it
// off, and on Windows the reader runs on the app compiler's Node.
export const PACKAGE_READER_PATHS = ["resources/engine-reader", "resources/app-compiler/node.exe"];

/** One digest over the package files and the reader beside `binary`, with each file's own digest. */
export async function packageDigest(binary) {
  // The digest hashes dohc.exe, so it must be the file the harness launches.
  if (basename(binary).toLowerCase() !== "dohc.exe")
    throw Error(`${binary} is not a package's dohc.exe. Pass the dohc.exe of a packaged build.`);
  const root = dirname(binary);
  for (const name of PACKAGE_FILES)
    if (!existsSync(join(root, name)))
      throw Error(`The package at ${root} has no ${name}. Pass the dohc.exe of a packaged build.`);
  const names = [...PACKAGE_FILES];
  for (const path of PACKAGE_READER_PATHS) names.push(...(await filesUnder(root, path)));
  const { sha256, files } = await digestFiles(root, names);
  return { packageSha256: sha256, files };
}

// What runs execute from outside tools/perf-profiling, as packaged receipts hash it: the checkout
// CLI that seeds chats and Collections, the process runner, and the modules the harness imports.
export const CLI_PATHS = ["bin", "src", "package.json"];
export const PROCESS_RUNNER_PATHS = ["process.mjs", "windows-job.ps1", "windows-command.mjs"];
export const HARNESS_CHECKOUT_PATHS = [
  ...CLI_PATHS.map((path) => `packages/cli/${path}`),
  ...PROCESS_RUNNER_PATHS.map((path) => `scripts/verification/${path}`),
  "scripts/verification/close-electron.mjs",
  "tools/rust-engine-program/build-slot.mjs",
  "tools/rust-engine-program/git-read.mjs",
];

/**
 * One digest over the code a run can execute: every script in tools/perf-profiling except the
 * tests and the comparator, which runs after the runs, and HARNESS_CHECKOUT_PATHS.
 */
export async function harnessFingerprint(root = fileURLToPath(new URL("../..", import.meta.url))) {
  const names = (await readdir(join(root, "tools/perf-profiling")))
    .filter(
      (name) =>
        /\.(mjs|mts|js|ps1)$/.test(name) &&
        !name.includes(".test.") &&
        name !== "compare-paired-benchmark.mjs",
    )
    .map((name) => `tools/perf-profiling/${name}`);
  for (const path of HARNESS_CHECKOUT_PATHS) {
    const files = await filesUnder(root, path);
    if (!files.length) throw Error(`The harness fingerprint found no ${path} in ${root}`);
    names.push(...files);
  }
  return (await digestFiles(root, names.sort())).sha256;
}

// Moves an earlier attempt's directory to the first free `<directory>.attempt-<n>`.
async function setAsideAttempt(output, directory) {
  const path = join(output, directory);
  if (!existsSync(path)) return;
  let n = 1;
  while (existsSync(`${path}.attempt-${n}`)) n++;
  await rename(path, `${path}.attempt-${n}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log(usage);
    process.exit(0);
  }
  const options = parsePairedOptions(process.argv.slice(2));
  const side = async (name) => ({
    ...options[name],
    ...(await packageDigest(options[name].binary)),
  });
  const fresh = {
    kind: "dohc-paired-benchmark",
    version: 1,
    startedAt: new Date().toISOString(),
    baseline: await side("baseline"),
    candidate: await side("candidate"),
    pairs: options.pairs,
    startupPairs: options.startupPairs,
    journeys: options.journeys,
    harness: Object.fromEntries(
      options.journeys.map((journey) => [journey, harnessSettings(journey)]),
    ),
    harnessSha256: await harnessFingerprint(),
    plan: pairedPlan(options),
    runs: [],
    status: "running",
  };
  const manifestPath = join(options.output, "paired.json");
  let manifest = fresh;
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const problems = resumeProblems(manifest, fresh);
    if (problems.length)
      throw Error(`Refusing to resume ${options.output}: ${problems.join("; ")}`);
    manifest.status = "running";
    delete manifest.stopReason;
    delete manifest.completedAt;
    (manifest.resumedAt ??= []).push(new Date().toISOString());
  } else await createEvidenceDirectory(options.output);
  const save = () => writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await save();
  // Ctrl-C reaches the running harness through the console, which stops its own package. The
  // runner records that run and starts no other; a wait for the host ends at once.
  let stopping = null;
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      stopping ??= signal;
      stop.abort();
    });
  // The harness reads the checkout from its working directory.
  const checkout = fileURLToPath(new URL("../..", import.meta.url));
  await runPairedPlan(manifest, {
    async run(planned) {
      const child = spawn(process.execPath, harnessArgs(options, planned), {
        cwd: checkout,
        stdio: "inherit",
      });
      const [exitCode, signal] = await new Promise((done) =>
        child.once("exit", (code, signal) => done([code, signal])),
      );
      const receipt = await readFile(join(options.output, planned.directory, "result.json"), "utf8")
        .then(JSON.parse)
        .catch(() => null);
      return { exitCode, signal, receipt };
    },
    // Another benchmark's profiling slot counts as host work to wait out.
    observeHost: () => profilingHostContext(process.env, { profilers: true }),
    sleep: (ms) => delay(ms, undefined, { signal: stop.signal }).catch(() => {}),
    save,
    setAside: (directory) => setAsideAttempt(options.output, directory),
    log: (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry })),
    stopping: () => stopping,
    maxWaitMs: options.maxWaitHours * 3_600_000,
  });
  if (manifest.stopReason) console.error(manifest.stopReason);
  console.log(JSON.stringify({ phase: "paired-complete", status: manifest.status }));
  if (manifest.status !== "complete") process.exitCode = 1;
}
