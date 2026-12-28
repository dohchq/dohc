// A shared host's limit on heavy JavaScript checks.
//
// Agents on one computer each start test suites, typechecks, and desktop tests. Together they run it out of
// memory, checks fail, and agents rerun them. So a heavy check takes one of a few check slots first, from the
// same slot code that limits Cargo builds (build-slot.mjs).
//
// - `node scripts/verification/heavy-check.mjs <node|pnpm> <args>` holds a slot while a command runs.
// - `checkWorkers()` in a vitest config takes one for a whole suite. A run that matches only a few test files takes
//   none and gets fewer workers, so it never waits behind a suite.
//
// A check that starts another check shares its slot: DOHC_CHECK_SLOT names the process that was admitted, and
// counts only while that process lives and still owns the slot. The PR verifier sets it once it has a lane,
// because the queue already limits lanes.
//
// Lock order: check slot, then build slot. A check may wait for a build slot (qa:e2e builds the engine). Code
// that holds a build slot must not start a check, so the two cannot deadlock.
//
// CI and computers without the verification queue have no limit.

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, globSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  acquireSlot,
  buildQueueStatus,
  resolveBuildBudget,
} from "../../tools/rust-engine-program/build-slot.mjs";

const kind = "check-slot";
const marker = "DOHC_CHECK_SLOT";
// Over 8 days in December 2026, a shared host had under 8 GB of memory free in 9% of minutes with 3 or 4 heavy
// commands running, and in 23% with 5 to 7. Builds and verification lanes run beside these checks, so the default
// is the lower number.
const defaultLimit = 3;
const maxLimit = 8;
const waitMs = 60 * 60_000;
const focusedFiles = 5;
const focusedWorkers = 2;
// Longer than the 10 seconds process.mjs may take to stop its own commands.
const stopGraceMs = 15_000;
/** The exit code for "no slot came free, so nothing ran": EX_TEMPFAIL. */
const notRun = 75;

/** The slot root of a shared host, or null in CI and on a computer without the verification queue. */
export function checkRoot(env = process.env, host = {}) {
  if (env.CI && !["false", "0"].includes(env.CI.toLowerCase())) return null;
  const root = resolveBuildBudget(env, host)?.root;
  if (!root) return null;
  const installed = host.installed ?? existsSync;
  return env.DOHC_BUILD_SLOT_ROOT || installed(join(dirname(root), "_verification", "current"))
    ? root
    : null;
}

/** The host's limit: the number in `heavy-checks` in the slot root, 0 for no limit, or the default. */
export function checkLimit(root) {
  const path = join(root, "heavy-checks");
  let setting;
  try {
    setting = readFileSync(path, "utf8").trim();
  } catch {
    return defaultLimit;
  }
  if (/^\d+$/u.test(setting) && Number(setting) <= maxLimit) return Number(setting);
  console.error(`${path} must contain a number from 0 to ${maxLimit}. Using ${defaultLimit}.`);
  return defaultLimit;
}

/** The environment that lets a live process's children share its admission. */
export const admittedEnvironment = (slot) => ({
  [marker]: JSON.stringify({ pid: process.pid, slot }),
});

/** Whether a live process that started this one already has the host's admission. */
export function admitted(env = process.env) {
  let holder;
  try {
    holder = JSON.parse(env[marker]);
    process.kill(holder.pid, 0);
  } catch (error) {
    if (error.code !== "EPERM") return false;
  }
  if (!holder.slot) return true;
  try {
    return JSON.parse(readFileSync(join(holder.slot, "owner.json"), "utf8")).pid === holder.pid;
  } catch (error) {
    // A slot that is gone was released. One that is only busy still belongs to its live holder.
    return error.code !== "ENOENT";
  }
}

/**
 * Take a check slot, or null when this process needs none. Rejects when none came free in time, since going ahead
 * would start every waiter at once on a host that is already full. A broken slot folder never stops a check.
 */
export async function takeCheckSlot(
  purpose,
  { env = process.env, cooperativeCancellation = false, wait = waitMs } = {},
) {
  const root = checkRoot(env);
  if (!root || admitted(env)) return null;
  const slots = checkLimit(root);
  if (!slots) return null;
  // The wait is reported on stderr, so a command's own stdout stays as it was.
  const log = console.log;
  console.log = console.error;
  try {
    return await acquireSlot({
      root,
      kind,
      lanes: "heavy JavaScript checks",
      slots,
      maxSlots: maxLimit,
      // A lowered limit also holds back checks that are already waiting.
      limit: () => checkLimit(root) || maxLimit,
      metadata: { purpose, checkout: process.cwd() },
      waitMs: wait,
      pollMs: 60_000,
      cooperativeCancellation,
    });
  } catch (error) {
    if (process.exitCode) throw error; // Interrupted while waiting.
    if (error.message.startsWith("no check slot freed")) {
      // Set here, because vitest exits with 1 for a config that throws unless a code is already set.
      process.exitCode = notRun;
      throw new Error(`${purpose} did not run, so it has no result. ${error.message}`);
    }
    console.error(`Running ${purpose} without a check slot: ${error.message}`);
    return null;
  } finally {
    console.log = log;
  }
}

/** What vitest's arguments ask for: its root, whether it keeps watching, and the file filters. */
export function vitestPlan(parseCLI, args, watchByDefault) {
  // vitest takes its subcommand from the first word that is not an option or its value. parseCLI drops that word
  // without naming it, so a placeholder goes first.
  const { filter, options } = parseCLI(["vitest", "placeholder", ...args]);
  const [, command, ...rest] = filter;
  const root = resolve(options.root ?? ".");
  if (command === "run" || command === "list")
    return { root, watching: Boolean(options.watch), filters: rest };
  // Everywhere else, --run wins over --watch.
  if (command === "watch" || command === "dev")
    return { root, watching: !options.run, filters: rest };
  return {
    root,
    watching: !options.run && Boolean(options.watch ?? watchByDefault),
    // The files that `related` names can have any number of dependents.
    filters: command === "related" ? [] : filter.slice(1),
  };
}

/**
 * Whether vitest's file filters match only a few test files, by the rule of vitest's own `filterFiles`. No match is
 * not focused: a filter this reads wrongly then waits for a slot instead of passing the limit. `outside` are the test
 * files the config includes from outside its root, relative to it.
 */
export function focusedRun(filters, root = process.cwd(), cwd = process.cwd(), outside = []) {
  const slash = (path) => path.replaceAll("\\", "/");
  const names = filters.map((filter) => {
    const name = filter.replace(/:\d+$/u, "");
    const plain = process.platform === "win32" ? slash(name) : name;
    const local = slash(relative(root, resolve(cwd, slash(name))));
    // Only a trailing slash tells the folder "note/" from the start of "notebook".
    const parts = [plain, plain.endsWith("/") ? posix.join(local, "/") : local];
    return { plain, parts: parts.map((part) => part.toLocaleLowerCase()) };
  });
  // Every package that calls checkWorkers keeps its vitest files here. Playwright and node:test run the others.
  const files = globSync("**/src/**/*.test.{ts,tsx}", {
    cwd: root,
    exclude: (path) => basename(path) === "node_modules",
  });
  const matches = [...files, ...outside].filter((file) => {
    const local = slash(file).toLocaleLowerCase();
    return names.some(
      ({ plain, parts }) =>
        (isAbsolute(plain) && slash(resolve(root, file)).startsWith(plain)) ||
        parts.some((part) => local.includes(part)),
    );
  }).length;
  return matches > 0 && matches <= focusedFiles;
}

/**
 * The worker limit for a vitest config: `workers` unless this is a shared host. There a whole suite waits for a
 * check slot, held until vitest exits, and a focused or watching run gets at most two workers. A config that includes
 * test files from outside its root names them in `outside`.
 * @param {number} [workers]
 * @param {{ env?: NodeJS.ProcessEnv, argv?: string[], outside?: string[] }} [options]
 */
export async function checkWorkers(
  workers,
  { env = process.env, argv = process.argv, outside = [] } = {},
) {
  // Other tools load the config too, such as the cloud's shard planner.
  if (basename(argv[1] ?? "") !== "vitest.mjs" || !checkRoot(env) || admitted(env)) return workers;
  const { parseCLI } = await import("vitest/node");
  const { configDefaults } = await import("vitest/config");
  // By default vitest watches only in a person's terminal.
  const { watching, filters, root } = vitestPlan(parseCLI, argv.slice(2), configDefaults.watch);
  if (watching || focusedRun(filters, root, process.cwd(), outside))
    return Math.min(workers ?? focusedWorkers, focusedWorkers);
  const slot = await takeCheckSlot(`vitest in ${basename(process.cwd())}`, { env });
  if (slot) {
    Object.assign(env, admittedEnvironment(slot.dir));
    // An interrupted vitest exits before its workers have stopped. The slot then waits for the stale sweep. The
    // listener stays on: signal-exit, which rolldown loads, ends the process by the signal when only its own is left.
    for (const signal of ["SIGINT", "SIGTERM"]) process.prependListener(signal, slot.abandon);
  }
  return workers;
}

/** The processes in this process's group, and whether the group is its terminal's foreground, which Ctrl+C reaches. */
function ownGroup() {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,pgid=,tpgid="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 10_000,
  })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number));
  const [, group, foreground] = rows.find(([pid]) => pid === process.pid);
  const pids = new Set(rows.filter(([, pgid]) => pgid === group).map(([pid]) => pid));
  return { pids, foreground: group === foreground };
}

/**
 * On macOS and Linux, stop `child` and every process below it, and resolve once none runs. The signal goes to the
 * child, which may stop its own processes, and then to each process whose parent stopped without it. What still
 * runs after `graceMs` gets SIGKILL. When a terminal's Ctrl+C already reached all of them, the signal is sent again
 * only to what still runs after a first `graceMs`.
 *
 * A signal to the whole group can stop a parent before this first looks, so its children are no longer known to be
 * the command's. This waits for any process that joined the group after `before` and lost its parent, but never
 * signals it, since it may belong to something else. It throws if one still runs at the end.
 */
export async function stopTree(child, signal, { graceMs = stopGraceMs, before = new Set() } = {}) {
  const { members, processTable, stopProcesses } = await import("./queue-supervisor.mjs");
  let delivered = signal === "SIGINT" && ownGroup().foreground;
  const known = new Map();
  // Linux works out a start time from the boot time, which moves when the clock is adjusted.
  const table = () =>
    processTable().map((row) => {
      const start = known.get(row.pid);
      const same = start && Math.abs(Date.parse(row.start) - Date.parse(start)) <= 2000;
      return same ? { ...row, start } : row;
    });
  const signalled = new Set();
  let deadline = Date.now() + graceMs;
  while (true) {
    const running = child.exitCode === null && child.signalCode === null;
    const group = ownGroup().pids;
    const rows = table().filter((row) => !row.zombie);
    for (const [pid, start] of members(rows, new Set(running ? [child.pid] : []), known))
      known.set(pid, start);
    const left = rows.filter((row) => known.get(row.pid) === row.start);
    const strays = rows.filter(
      ({ pid, ppid }) => group.has(pid) && !before.has(pid) && !group.has(ppid) && !known.has(pid),
    );
    if (!left.length && !strays.length) return;
    if (Date.now() >= deadline) {
      if (!delivered) {
        await stopProcesses({ known, table });
        if (!strays.length) return;
        throw new Error(`processes ${strays.map((row) => row.pid).join(", ")} still run`);
      }
      delivered = false;
      deadline = Date.now() + graceMs;
    }
    const pids = new Set(left.map((row) => row.pid));
    for (const { pid, ppid } of delivered ? [] : left) {
      if (pids.has(ppid) || signalled.has(pid)) continue;
      signalled.add(pid);
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    await sleep(100);
  }
}

export async function runHeld([command, ...args]) {
  if (!["node", "pnpm"].includes(command))
    throw new Error("Usage: heavy-check.mjs <node|pnpm> <args>, or --status.");
  const purpose = process.env.npm_lifecycle_event ?? [command, ...args].join(" ");
  const slot = await takeCheckSlot(purpose, { cooperativeCancellation: true });
  const windows = process.platform === "win32";
  try {
    let launch = args;
    if (command === "pnpm") {
      const { pnpm } = await import("./process.mjs");
      launch = pnpm(args)[1];
    }
    let before;
    try {
      if (!windows) before = ownGroup().pids;
    } catch {
      // The command runs without ps. Only an interruption needs it, and says so.
    }
    const child = spawn(process.execPath, launch, {
      stdio: "inherit",
      env: slot ? { ...process.env, ...admittedEnvironment(slot.dir) } : process.env,
    });
    // Keep the slot until everything the command started has stopped. A Windows console sends Ctrl+C to the
    // command itself, and kill() there would end it before its own cleanup, so there this only waits for it.
    const stops = [];
    const stop = (signal) => {
      // When a terminal closes, a parent can stop at once and leave commands it detached, which stopTree cannot find.
      if (signal === "SIGHUP") slot?.abandon();
      if (windows || stops.length) return;
      const stopped = async () => {
        try {
          await stopTree(child, signal, { before });
        } catch (error) {
          console.error(
            `Could not confirm that every process of ${purpose} stopped: ${error.message}`,
          );
          // The stale sweep frees the slot some minutes after this process exits.
          slot?.abandon();
          child.kill(signal);
        }
      };
      stops.push(stopped());
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
    const [code, signal] = await once(child, "exit");
    await Promise.all(stops);
    return code ?? 128 + (osConstants.signals[signal] ?? 0);
  } finally {
    slot?.release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args[0] === "--status") {
    const root = checkRoot();
    const limit = root ? checkLimit(root) : 0;
    // Show every held slot, including one above a lowered limit.
    const held = Array.from({ length: maxLimit }, (_, index) => index + 1).filter(
      (slot) => root && existsSync(join(root, `${kind}-${slot}`)),
    );
    const status = limit && buildQueueStatus({ root, slots: Math.max(limit, ...held), kind });
    console.log(JSON.stringify({ limit: limit || null, ...status }, null, 2));
  } else
    try {
      process.exitCode = await runHeld(args);
    } catch (error) {
      console.error(error.cause?.message ?? error.message);
      process.exitCode ||= 1;
    }
}
