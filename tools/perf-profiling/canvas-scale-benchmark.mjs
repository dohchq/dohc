// Canvas-scale benchmark and soak for a packaged Windows build.
//
// node tools/perf-profiling/canvas-scale-benchmark.mjs --binary <dohc.exe> --package-commit <sha>
//   --output <new dir> [--label baseline] [--tier tiny|medium|mature] [--seed 20261218] [--runs 3]
//   [--soak-minutes 10] [--idle-seconds 60] [--fixture-cache <dir>] [--admission true|false]
//   [--skip-fresh true|false] [--profile-trace true|false] [--cold-launches 6]
//
// It measures a Fresh home (one starter page) and a Mature home (canvas-scale-fixture.mjs, seeded
// through the running package) with trusted Playwright input over CDP: cold start to usable, New
// canvas, canvas switching (including a return to the heavy canvas), typing alone and during an agent
// edit burst, an ink stroke on a large sketch, pan/zoom/drag frames, Library, All canvases and Home
// Files, repeated cold switches by click and by Ctrl+number, idle CPU visible, minimized and visible with fixture app animation paused, memory released
// by settling a canvas, and a bounded soak. Every launch runs on a fresh copy of a primed snapshot, in an
// isolated profile and home, with a loopback update feed and a loopback page server for browser
// widgets. canvas-scale-sampler.ps1 samples the app's process tree. Writes report.json and summary.md.
// Compare two reports with canvas-scale-compare.mjs.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { createWriteStream } from "node:fs";
import { appendFile, cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { acquireProfilingSlot } from "./admission.mjs";
import {
  benchmarkEnvironment,
  createEvidenceDirectory,
  packagedLaunchArgs,
} from "./packaged-benchmark-options.mjs";
import { benchmarkCancellation, closeOwnedPackage, observeExit } from "./packaged-process.mjs";
import { runSoakCycles } from "./packaged-soak.mjs";
import { classifyProcess } from "./packaged-surfaces.mjs";
import { mulberry32 } from "./canvas-scale-fixture.mjs";
import { startWindowController, waitForVisibleWindow } from "./window-controller.mjs";
import { run as runOwnedCommand } from "../../scripts/verification/process.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
// Bump when the harness seeds a cached snapshot differently, so older cache entries stop matching.
const SEED_FORMAT = 1;
const REPORT_SCHEMA = 1;
const BROWSER_PORT = 41999;
const FRESH_WORKSPACE_ID = "canvas-scale-fresh";
const MATURE_WORKSPACE_ID = "canvas-scale-mature";
const TIER_NAMES = ["tiny", "medium", "mature"];
const KINDS = ["main", "engine", "renderer", "gpu", "utility", "crashpad", "other"];
const CDP_METRICS = ["JSHeapUsedSize", "JSHeapTotalSize", "Nodes", "JSEventListeners", "Documents"];
const TRACE_CATEGORIES = [
  "toplevel",
  "v8",
  "v8.execute",
  "blink.user_timing",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-v8.cpu_profiler",
  "latencyInfo",
  "input",
  "electron",
  "ipc",
];
const STARTUP_MARK_NAMES = [
  "dohc:boot:bundle-evaluated",
  "dohc:workspace-registry-loaded",
  "dohc:first-frame",
  "dohc:launch:editor-editable",
];
const MB = 1024 * 1024;

export const usage = `node tools/perf-profiling/canvas-scale-benchmark.mjs --binary <dohc.exe> --package-commit <sha> --output <new directory> [--label baseline] [--tier ${TIER_NAMES.join("|")}] [--seed 20261218] [--runs 3] [--soak-minutes 10] [--idle-seconds 60] [--fixture-cache <dir>] [--admission true|false] [--skip-fresh true|false] [--profile-trace true|false] [--cold-launches 6]`;

// ---------------------------------------------------------------------------------------------
// Options

export function parseCanvasScaleOptions(argv) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) return { help: true };
  const names = new Set([
    "binary",
    "package-commit",
    "output",
    "label",
    "tier",
    "seed",
    "runs",
    "soak-minutes",
    "idle-seconds",
    "fixture-cache",
    "admission",
    "skip-fresh",
    "profile-trace",
    "cold-launches",
  ]);
  const args = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2);
    const value = argv[i + 1];
    if (!argv[i]?.startsWith("--") || !names.has(key)) throw Error(`Unknown option: ${argv[i]}`);
    if (args.has(key)) throw Error(`Duplicate option: --${key}`);
    if (value === undefined || value.startsWith("--")) throw Error(`Missing value: --${key}`);
    args.set(key, value);
  }
  for (const key of ["binary", "package-commit", "output"])
    if (!args.has(key)) throw Error(`Required option: --${key}`);
  const integer = (key, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) => {
    const raw = args.get(key) ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum)
      throw Error(`--${key} must be an integer from ${minimum} to ${maximum}`);
    return value;
  };
  const flag = (key, fallback) => {
    const raw = args.get(key) ?? String(fallback);
    if (!["true", "false"].includes(raw)) throw Error(`--${key} must be true or false`);
    return raw === "true";
  };
  const label = args.get("label") ?? "baseline";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(label))
    throw Error("--label must be 1-64 letters, digits, dots, dashes or underscores");
  const tier = args.get("tier") ?? "mature";
  if (!TIER_NAMES.includes(tier)) throw Error(`--tier must be ${TIER_NAMES.join("|")}`);
  const packageCommit = args.get("package-commit");
  if (!/^[a-f\d]{7,40}$/i.test(packageCommit))
    throw Error("--package-commit must be a Git commit SHA");
  // 0 measures only cold switches, unless the idle or soak time is given too.
  const runs = integer("runs", 3, 0, 50);
  return {
    binary: resolve(args.get("binary")),
    packageCommit,
    output: resolve(args.get("output")),
    label,
    tier,
    seed: integer("seed", 20261218, 0, 0xffffffff),
    runs,
    // An even count opens every canvas as often by click as by number.
    coldLaunches: integer("cold-launches", 6, 0, 50),
    soakMinutes: integer("soak-minutes", runs ? 10 : 0, 0, 24 * 60),
    idleSeconds: integer("idle-seconds", runs ? 60 : 0, 0, 3600),
    fixtureCache: args.has("fixture-cache") ? resolve(args.get("fixture-cache")) : null,
    admission: flag("admission", true),
    skipFresh: flag("skip-fresh", false),
    profileTrace: flag("profile-trace", false),
  };
}

// ---------------------------------------------------------------------------------------------
// Isolation

const AGENT_ENV =
  /^(CLAUDE|CLAUDECODE|ANTHROPIC|OPENAI|CODEX|T3_|T3CODE|CURSOR|GEMINI|GOOGLE_API|GOOGLE_GENAI|AIDER|COPILOT|GITHUB_COPILOT|OPENCODE|MCP_|AMP_|WINDSURF|CODEIUM|OLLAMA)/i;
// Kept even under the person's home: the shell, Windows app aliases and Node, which seeding launches.
const KEEP_PATH = /PowerShell|WindowsApps|System32|nodejs/i;
const AGENT_PATH =
  /[\\/](\.claude|\.codex|\.t3|\.cursor|\.gemini|\.opencode|\.aider|\.amp|\.windsurf|claude|codex|opencode|cursor)([\\/]|$)/i;

/**
 * The app's environment: benchmarkEnvironment's update feed and stripping, every home-like variable
 * pointed into `homeRoot`, agent variables removed, and PATH entries under the person's own home or
 * in agent tool folders removed, so the Room finds no agent the person installed.
 */
export function isolatedEnvironment(inherited, { homeRoot, updateUrl }) {
  const base = benchmarkEnvironment(inherited, updateUrl);
  const realHomes = [
    inherited.USERPROFILE,
    inherited.HOME,
    inherited.LOCALAPPDATA,
    inherited.APPDATA,
  ]
    .filter(Boolean)
    .map((path) => resolve(path).toLowerCase());
  const env = {};
  const stripped = { variables: [], pathEntries: 0 };
  for (const [name, value] of Object.entries(base)) {
    if (AGENT_ENV.test(name)) {
      stripped.variables.push(name);
      continue;
    }
    if (name.toUpperCase() === "PATH") {
      const kept = String(value)
        .split(";")
        .filter((entry) => {
          if (!entry) return false;
          const full = resolve(entry).toLowerCase();
          const drop =
            AGENT_PATH.test(entry) ||
            (!KEEP_PATH.test(entry) &&
              realHomes.some((home) => full === home || full.startsWith(home + "\\")));
          if (drop) stripped.pathEntries += 1;
          return !drop;
        });
      env[name] = kept.join(";");
      continue;
    }
    env[name] = value;
  }
  const dirs = {
    HOME: join(homeRoot, "home"),
    USERPROFILE: join(homeRoot, "home"),
    APPDATA: join(homeRoot, "appdata", "Roaming"),
    LOCALAPPDATA: join(homeRoot, "appdata", "Local"),
    XDG_CONFIG_HOME: join(homeRoot, "xdg", "config"),
    XDG_DATA_HOME: join(homeRoot, "xdg", "data"),
    XDG_CACHE_HOME: join(homeRoot, "xdg", "cache"),
    XDG_STATE_HOME: join(homeRoot, "xdg", "state"),
    DOHC_TEST_HOME: join(homeRoot, "dohc-test-home"),
    TEMP: join(homeRoot, "temp"),
    TMP: join(homeRoot, "temp"),
  };
  for (const name of Object.keys(env))
    if (Object.keys(dirs).includes(name.toUpperCase()) && !(name in dirs)) delete env[name];
  return { env: { ...env, ...dirs }, dirs, stripped };
}

// The canvases Ctrl+2 to Ctrl+9 open, in a seeded order. Each launch swaps which half is clicked and
// which half is opened by number, so an even count of launches gives both the same canvases. The app
// runs at most runningApps apps at once, fewer on a PC with little memory.
export function coldSwitchPlan(plan, { seed, launch, runningApps }) {
  const random = mulberry32((seed + launch) >>> 0);
  const [first, ...rest] = plan.canvases.filter((canvas) => canvas.state === "active");
  const count = (canvas, kind) => canvas.widgets.filter((widget) => widget.kind === kind).length;
  // Apps start in the order their canvases open and keep running, until the app is at its limit.
  let free = Math.max(0, runningApps - count(first, "app"));
  return rest
    .slice(0, 8)
    .map((canvas, index) => ({
      id: canvas.id,
      title: canvas.title,
      cards: canvas.widgets.length,
      notes: count(canvas, "file"),
      pdf: count(canvas, "pdf") > 0,
      ink: canvas.hasInk,
      number: index + 2,
      input: (index + launch) % 2 ? "key" : "click",
      at: random(),
    }))
    .sort((a, b) => a.at - b.at)
    .map(({ at: _at, ...canvas }) => {
      const placed = count(
        rest.find(({ id }) => id === canvas.id),
        "app",
      );
      const apps = Math.min(placed, free);
      free -= apps;
      return { ...canvas, apps };
    });
}

// ---------------------------------------------------------------------------------------------
// Statistics

export function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

export function stats(values) {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) return { n: 0, min: null, p50: null, p95: null, max: null, mean: null };
  return {
    n: finite.length,
    min: Math.min(...finite),
    p50: quantile(finite, 0.5),
    p95: quantile(finite, 0.95),
    max: Math.max(...finite),
    mean: finite.reduce((sum, value) => sum + value, 0) / finite.length,
  };
}

/** Least-squares slope of y over x; null with fewer than two distinct x values. */
export function linearSlope(points) {
  const finite = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  if (finite.length < 2) return null;
  const meanX = finite.reduce((sum, [x]) => sum + x, 0) / finite.length;
  const meanY = finite.reduce((sum, [, y]) => sum + y, 0) / finite.length;
  let num = 0;
  let den = 0;
  for (const [x, y] of finite) {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  }
  return den === 0 ? null : num / den;
}

export function frameStats(deltas, hitchMs = 33.4) {
  const summary = stats(deltas);
  return {
    frames: deltas.length,
    p50Ms: summary.p50,
    p95Ms: summary.p95,
    maxHitchMs: summary.max,
    hitches: deltas.filter((delta) => delta > hitchMs).length,
    hitchThresholdMs: hitchMs,
  };
}

// ---------------------------------------------------------------------------------------------
// Process samples

const processKey = (process) => `${process.pid}:${process.createdAt}`;
const COUNTERS = [
  "cpuMs",
  "cycleTime",
  "contextSwitches",
  "readBytes",
  "writeBytes",
  "otherBytes",
  "readOperations",
  "writeOperations",
  "otherOperations",
];

/** Memory, CPU and IO by process kind for one sample. */
export function kindsOf(sample, appPid) {
  const kinds = {};
  for (const process of sample.processes) {
    const kind = classifyProcess(process, appPid);
    const bucket = (kinds[kind] ??= { count: 0, workingSetBytes: 0, privateBytes: 0 });
    bucket.count += 1;
    bucket.workingSetBytes += process.workingSetBytes ?? 0;
    bucket.privateBytes += process.privateBytes ?? 0;
  }
  const total = { count: 0, workingSetBytes: 0, privateBytes: 0 };
  for (const bucket of Object.values(kinds))
    for (const key of Object.keys(total)) total[key] += bucket[key];
  return { completedAtMs: sample.completedAtMs, total, kinds };
}

/**
 * Counter deltas between two samples by process kind, over processes present in both (matched by
 * pid and creation time). Processes that started or ended between them are counted separately.
 */
export function deltaByKind(before, after, appPid) {
  const earlier = new Map(before.processes.map((process) => [processKey(process), process]));
  const kinds = {};
  const total = Object.fromEntries(COUNTERS.map((key) => [key, 0]));
  let started = 0;
  for (const process of after.processes) {
    const previous = earlier.get(processKey(process));
    if (!previous) {
      started += 1;
      continue;
    }
    const kind = classifyProcess(process, appPid);
    const bucket = (kinds[kind] ??= Object.fromEntries(COUNTERS.map((key) => [key, 0])));
    for (const key of COUNTERS) {
      if (process[key] === null || process[key] === undefined) {
        bucket[key] = null;
        total[key] = null;
        continue;
      }
      const delta = process[key] - previous[key];
      if (bucket[key] !== null) bucket[key] += delta;
      if (total[key] !== null) total[key] += delta;
    }
  }
  const afterKeys = new Set(after.processes.map(processKey));
  const ended = before.processes.filter((process) => !afterKeys.has(processKey(process))).length;
  return { elapsedMs: after.completedAtMs - before.completedAtMs, total, kinds, started, ended };
}

/** CPU, cycles, context switches and IO rates for an idle window from periodic samples. */
export function idleSummary(samples, appPid) {
  if (samples.length < 2) return null;
  const first = samples[0];
  const last = samples.at(-1);
  const delta = deltaByKind(first, last, appPid);
  const seconds = delta.elapsedMs / 1000;
  const rate = (value) => (value === null ? null : value / seconds);
  const byKind = Object.fromEntries(
    Object.entries(delta.kinds).map(([kind, counters]) => [
      kind,
      {
        cpuPercentOneLogicalCore:
          counters.cpuMs === null ? null : (100 * counters.cpuMs) / delta.elapsedMs,
        cyclesPerSecond: rate(counters.cycleTime),
        contextSwitchesPerSecond: rate(counters.contextSwitches),
        ioOperationsPerSecond: rate(
          counters.readOperations + counters.writeOperations + counters.otherOperations,
        ),
        ioBytesPerSecond: rate(counters.readBytes + counters.writeBytes + counters.otherBytes),
      },
    ]),
  );
  const memory = samples.map((sample) => kindsOf(sample, appPid));
  const memoryByKind = {};
  for (const kind of KINDS) {
    const series = memory.map((entry) => entry.kinds[kind]).filter(Boolean);
    if (!series.length) continue;
    memoryByKind[kind] = {
      workingSetBytesMean: stats(series.map((bucket) => bucket.workingSetBytes)).mean,
      workingSetBytesMax: Math.max(...series.map((bucket) => bucket.workingSetBytes)),
      privateBytesMean: stats(series.map((bucket) => bucket.privateBytes)).mean,
      privateBytesMax: Math.max(...series.map((bucket) => bucket.privateBytes)),
      processes: series.at(-1).count,
    };
  }
  const idleCpu = [first.systemIdleCpuMs, last.systemIdleCpuMs];
  const logical = last.logicalProcessors ?? os.cpus().length;
  const hostBusyPercent =
    idleCpu.every(Number.isFinite) && delta.elapsedMs > 0
      ? 100 * (1 - (idleCpu[1] - idleCpu[0]) / (delta.elapsedMs * logical))
      : null;
  const overhead = samples
    .slice(1)
    .reduce((sum, sample) => sum + (sample.samplerOverheadCpuMs ?? 0), 0);
  return {
    elapsedMs: delta.elapsedMs,
    samples: samples.length,
    cpuPercentOneLogicalCore:
      delta.total.cpuMs === null ? null : (100 * delta.total.cpuMs) / delta.elapsedMs,
    cycleTimeDelta: delta.total.cycleTime,
    cyclesPerSecond: rate(delta.total.cycleTime),
    contextSwitchesPerSecond: rate(delta.total.contextSwitches),
    ioOperationsPerSecond: rate(
      delta.total.readOperations + delta.total.writeOperations + delta.total.otherOperations,
    ),
    ioBytesPerSecond: rate(delta.total.readBytes + delta.total.writeBytes + delta.total.otherBytes),
    io: {
      readOperations: delta.total.readOperations,
      writeOperations: delta.total.writeOperations,
      otherOperations: delta.total.otherOperations,
      readBytes: delta.total.readBytes,
      writeBytes: delta.total.writeBytes,
      otherBytes: delta.total.otherBytes,
    },
    byKind,
    memoryByKind,
    processesStarted: delta.started,
    processesEnded: delta.ended,
    hostBusyPercentAllCores: hostBusyPercent,
    samplerCpuPercentOneLogicalCore: (100 * overhead) / delta.elapsedMs,
  };
}

// ---------------------------------------------------------------------------------------------
// Renderer helpers. Playwright serializes these into the page: keep them self-contained.

// Waits for named milestones, each a list of DOM conditions that must all hold. With a trigger,
// nothing counts before the first trusted mousedown, keydown or pointerup. A milestone's paintedMs is
// the first animation frame after it matched (performance.now() in the page). Checks run at
// installation, on focus changes, and once per animation frame when the DOM mutated since the last
// check (or every fourth frame without mutations, for layout-only changes). Mutations only mark the
// DOM dirty, so a burst of them costs one check in the next frame instead of one check each, and a
// frame check that matches counts that frame as the paint. On timeout, it resolves with the missing
// names when at least one milestone painted, and rejects otherwise. With presented, a milestone also
// gets presentedMs: the first task after that frame, once its style, layout and paint work is done.
function observeMilestones({ trigger = null, milestones, timeoutMs = 60000, presented = false }) {
  const installedMs = performance.now();
  return new Promise((resolve, reject) => {
    const eventName =
      { click: "mousedown", keydown: "keydown", pointerup: "pointerup" }[trigger] ?? null;
    let triggerMs = null;
    let triggerTrusted = null;
    let finished = false;
    let loop = null;
    let dirty = true;
    let frames = 0;
    let checkedFrame = -Infinity;
    const IDLE_FRAMES = 4;
    const state = milestones.map((m) => ({
      name: m.name,
      matchedMs: null,
      matchedIn: null,
      paintedMs: null,
      presentedMs: null,
    }));
    const doneAt = presented ? "presentedMs" : "paintedMs";
    const all = (selector) => [...document.querySelectorAll(selector)];
    const visible = (element) => {
      if (
        !element ||
        !element.isConnected ||
        element.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        return false;
      if (typeof element.checkVisibility === "function") {
        // One native walk for display, visibility, opacity and content-visibility: hidden on every
        // ancestor, without a getComputedStyle per ancestor.
        if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
          return false;
      } else
        for (let node = element; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.opacity === "0" ||
            style.contentVisibility === "hidden"
          )
            return false;
        }
      const rect = element.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < innerHeight &&
        rect.left < innerWidth
      );
    };
    const label = (element) =>
      (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
    // Placeholder text such as "Opening…" lives in widget chrome, never inside an editor's document
    // or a drawing, so the walk skips those subtrees instead of joining every paragraph of a large
    // note into one string. Each text node is tested whole, as textContent would see it.
    const SKIP_TEXT = "[contenteditable], .ProseMirror, svg, webview, iframe, script, style";
    const containsText = (root, text) => {
      const walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        (node) =>
          node.nodeType === Node.TEXT_NODE
            ? node.data.includes(text)
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_SKIP
            : node !== root && node.matches(SKIP_TEXT)
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_SKIP,
      );
      return walker.nextNode() !== null;
    };
    const holds = (c) => {
      if (c.exists) {
        let found = all(c.exists);
        if (c.visible !== false) found = found.filter(visible);
        if (c.text)
          found = found.filter((el) =>
            (el.textContent ?? "").toLowerCase().includes(c.text.toLowerCase()),
          );
        if (c.withoutClass) found = found.filter((el) => !el.classList.contains(c.withoutClass));
        return found.length >= (c.min ?? 1);
      }
      if (c.absent) return !all(c.absent).some(visible);
      if (c.noText) return !all(c.noText).some((el) => containsText(el, c.text));
      if (c.textEmpty) return all(c.textEmpty).every((el) => !(el.textContent ?? "").trim());
      if (c.attrNot) {
        const el = document.querySelector(c.attrNot);
        return !!el && el.getAttribute(c.name) !== c.value;
      }
      if (c.inputValue) {
        const el = document.querySelector(c.inputValue);
        return !!el && el.value === c.equals;
      }
      if (c.countAtMost)
        return (
          (c.visible === false ? all(c.countAtMost) : all(c.countAtMost).filter(visible)).length <=
          c.max
        );
      if (c.firstText) {
        const el = all(c.firstText).find(visible);
        return !!el && (el.textContent ?? "").toLowerCase().includes(c.includes.toLowerCase());
      }
      if (c.focused) return !!document.activeElement?.matches?.(c.focused);
      if (c.button)
        return all("button").some((el) => visible(el) && !el.disabled && label(el) === c.button);
      return false;
    };
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      observer.disconnect();
      if (loop !== null) cancelAnimationFrame(loop);
      if (eventName) window.removeEventListener(eventName, onTrigger, true);
      window.removeEventListener("focusin", onFocus, true);
      if (error) reject(error);
      else resolve(value);
    };
    const result = () => ({
      timeOrigin: performance.timeOrigin,
      installedMs,
      triggerMs,
      triggerTrusted,
      milestones: state,
      missing: state.filter((m) => m[doneAt] === null).map((m) => m.name),
    });
    // inFrame: the check runs inside an animation-frame callback, so what it saw paints in this
    // frame and paintedMs is now. Elsewhere it is the next animation frame.
    const check = (source, inFrame = false) => {
      if (finished || (eventName && triggerMs === null)) return;
      checkedFrame = frames;
      dirty = false;
      for (const [index, milestone] of milestones.entries()) {
        const entry = state[index];
        if (entry.matchedMs !== null) continue;
        if (milestone.all.every(holds)) {
          entry.matchedMs = performance.now();
          entry.matchedIn = source;
          const paint = () => {
            entry.paintedMs = performance.now();
            const done = () => {
              if (state.every((m) => m[doneAt] !== null)) finish(null, result());
            };
            if (!presented) return done();
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = () => {
              entry.presentedMs = performance.now();
              port1.close();
              done();
            };
            port2.postMessage(null);
          };
          if (inFrame) paint();
          else requestAnimationFrame(paint);
        }
      }
    };
    const onTrigger = (event) => {
      // The Control of Ctrl+2 is not the input that switches.
      if (triggerMs !== null || ["Control", "Meta"].includes(event.key)) return;
      triggerMs = event.timeStamp || performance.now();
      triggerTrusted = event.isTrusted;
      check("trigger");
    };
    const onFocus = () => check("focus");
    const observer = new MutationObserver(() => {
      dirty = true;
    });
    const deadline = setTimeout(() => {
      if (state.some((m) => m[doneAt] !== null)) finish(null, { ...result(), timedOut: true });
      else
        finish(
          Error(`No milestone within ${timeoutMs}ms: ${milestones.map((m) => m.name).join(", ")}`),
        );
    }, timeoutMs);
    if (eventName) window.addEventListener(eventName, onTrigger, true);
    window.addEventListener("focusin", onFocus, true);
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    const frame = () => {
      frames += 1;
      if (dirty) check("mutation", true);
      else if (frames - checkedFrame >= IDLE_FRAMES) check("frame", true);
      if (!finished) loop = requestAnimationFrame(frame);
    };
    check("install");
    loop = requestAnimationFrame(frame);
  });
}

// Per-key latency: trusted keydown timestamp to the first animation frame after the editor's DOM
// changed for that key.
function startKeyLatency({ selector }) {
  const editor = document.querySelector(selector);
  if (!editor) throw Error(`No editor for ${selector}`);
  const samples = [];
  const pending = [];
  const onKey = (event) => {
    if (!event.isTrusted || event.key.length !== 1) return;
    const sample = { key: event.key, downMs: event.timeStamp, mutatedMs: null, paintedMs: null };
    samples.push(sample);
    pending.push(sample);
  };
  const observer = new MutationObserver(() => {
    if (!pending.length) return;
    const now = performance.now();
    const batch = pending.splice(0);
    for (const sample of batch) sample.mutatedMs = now;
    requestAnimationFrame(() => {
      const painted = performance.now();
      for (const sample of batch) sample.paintedMs = painted;
    });
  });
  window.addEventListener("keydown", onKey, true);
  observer.observe(editor, { subtree: true, childList: true, characterData: true });
  window.__canvasScaleKeys = {
    stop() {
      window.removeEventListener("keydown", onKey, true);
      observer.disconnect();
      return samples;
    },
  };
}

// Animation-frame deltas until stop().
function startFrames() {
  const deltas = [];
  let last = null;
  let on = true;
  const tick = (time) => {
    if (!on) return;
    if (last !== null) deltas.push(time - last);
    last = time;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__canvasScaleFrames = {
    stop() {
      on = false;
      return deltas;
    },
  };
}

// A point on the current canvas's paper with no widget, control or menu under it.
function emptyStagePoint() {
  const stage = document.querySelector("[data-current-canvas] .cv-stage");
  if (!stage) return null;
  const rect = stage.getBoundingClientRect();
  for (let fy = 0.85; fy > 0.15; fy -= 0.1)
    for (let fx = 0.85; fx > 0.15; fx -= 0.1) {
      const x = rect.left + rect.width * fx;
      const y = rect.top + rect.height * fy;
      const hit = document.elementFromPoint(x, y);
      if (
        hit &&
        stage.contains(hit) &&
        !hit.closest(".cv-card, button, input, textarea, nav, [role=menu], [role=dialog]")
      )
        return { x, y };
    }
  return null;
}

// A point on the current canvas's drawing surface (in Draw mode) with no widget or tool above it.
function inkSurfacePoint({ scope }) {
  const stage = document.querySelector(`${scope} .cv-stage`);
  const surface = stage?.querySelector("svg.cv-ink-surface[data-tool]");
  if (!surface) return null;
  const rect = stage.getBoundingClientRect();
  for (let fy = 0.8; fy > 0.2; fy -= 0.1)
    for (let fx = 0.75; fx > 0.15; fx -= 0.1) {
      const x = rect.left + rect.width * fx;
      const y = rect.top + rect.height * fy;
      const far = { x: x + 140, y: y + 30 };
      const ok = (px, py) => document.elementFromPoint(px, py)?.closest("svg.cv-ink-surface");
      if (ok(x, y) === surface && ok(far.x, far.y) === surface) return { x, y };
    }
  return null;
}

// What a heavy canvas shows right now: painted PDF pages, ink pictures, painted and loading apps,
// browser pages, note editors and placeholders still opening.
function heavyLiveness({ scope }) {
  const q = (selector) => [...document.querySelectorAll(`${scope} ${selector}`)];
  return {
    cards: q(".cv-card").length,
    pdfPainted: q('.cv-pdf[aria-busy="false"]').length,
    pdfBusy: q('.cv-pdf[aria-busy="true"]').length,
    inkPictures: q(".cv-ink-world > div > svg").length,
    appsPainted: q('[data-testid="app-view-webview"]').filter(
      (el) => !el.classList.contains("opacity-0"),
    ).length,
    appsLoading: q('[data-testid="app-view-loading"]').length,
    browserViews: q('[data-testid="browser-view-webview"]').length,
    browserLoading: q('[aria-label="Loading page"]').length,
    noteEditors: q('[data-cv-kind="file"] .tiptap').length,
    unavailable: q('.cv-card[data-cv-kind="unavailable"]').length,
    opening: q(".cv-empty, .cv-heading, [role=status]").filter((el) =>
      (el.textContent ?? "").includes("Opening…"),
    ).length,
  };
}

function readMarks({ names, prefix }) {
  return {
    timeOrigin: performance.timeOrigin,
    marks: performance
      .getEntriesByType("mark")
      .filter((mark) => names.includes(mark.name) || mark.name.startsWith(prefix))
      .map((mark) => ({ name: mark.name, startTime: mark.startTime })),
  };
}

// ---------------------------------------------------------------------------------------------
// Loopback servers

/** A self-contained page for browser widgets: text, CSS layout, a 100 ms counter and an optional canvas loop. */
export function fixturePage(id, animate) {
  const safe =
    String(id)
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 64) || "page";
  const rows = Array.from(
    { length: 24 },
    (_, n) =>
      `<li><strong>Item ${n + 1}</strong><span>Row ${n + 1} of fixture ${safe}. Stock, orders and notes.</span></li>`,
  ).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture page ${safe}</title>
<style>
:root{color-scheme:light;font-family:system-ui,sans-serif}body{margin:0;background:#fafaf7;color:#222}
header{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:#1f3a5f;color:#fff}
main{display:grid;grid-template-columns:2fr 1fr;gap:16px;padding:16px}
ul{list-style:none;margin:0;padding:0;display:grid;gap:6px}li{display:flex;gap:8px;padding:6px 8px;background:#fff;border:1px solid #ddd;border-radius:6px}
aside{display:grid;gap:12px;align-content:start}canvas{width:100%;height:160px;background:#fff;border:1px solid #ddd;border-radius:6px}
.counter{font-variant-numeric:tabular-nums;font-size:20px}
</style></head><body>
<header><span>Fixture page ${safe}</span><span class="counter" id="counter">0</span></header>
<main><section><h1>Fixture ${safe}</h1><p>A loopback page for canvas-scale benchmarks. It needs no network.</p><ul>${rows}</ul></section>
<aside><canvas id="draw" width="320" height="160"></canvas><p id="mode">${animate ? "Animating" : "Static"}</p></aside></main>
<script>
let n=0;const counter=document.getElementById("counter");setInterval(()=>{counter.textContent=String(++n)},100);
const ctx=document.getElementById("draw").getContext("2d");
function draw(t){ctx.clearRect(0,0,320,160);for(let i=0;i<12;i++){ctx.fillStyle="hsl("+((i*30+t/20)%360)+",60%,55%)";ctx.fillRect(10+i*25,80+Math.sin(t/300+i)*50,18,18)}}
draw(0);${animate ? "(function loop(t){draw(t);requestAnimationFrame(loop)})(0);" : ""}
</script></body></html>`;
}

async function listen(server, port) {
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  return server.address().port;
}

// ---------------------------------------------------------------------------------------------
// Webview guests. Playwright attaches to page targets only, so app webviews are reached through
// the package's loopback DevTools endpoint directly. An app webview's top frame is dohc's launch
// shell (localAppLaunch.ts); the app document runs in its sandboxed srcdoc iframe, which Chromium
// isolates as a child iframe target. The session auto-attaches those children (flattened), and
// Runtime.enable also reports any frame kept in the guest's own process.

/** Opens one DevTools target socket with flattened child sessions. */
function devtoolsSession(webSocketUrl, { timeoutMs = 10000 } = {}) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  const listeners = new Set();
  let nextId = 0;
  const failAll = (error) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id === undefined) {
      for (const listener of listeners) listener(message);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(Error(message.error.message));
    else request.resolve(message.result);
  };
  socket.onerror = () => failAll(Error("DevTools socket failed"));
  socket.onclose = () => failAll(Error("DevTools socket closed"));
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error(`DevTools socket did not open within ${timeoutMs}ms`)),
      timeoutMs,
    );
    socket.onopen = () => (clearTimeout(timer), resolve());
  });
  return {
    on: (listener) => listeners.add(listener),
    async send(method, params = {}, sessionId) {
      await opened;
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error(`DevTools ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => (clearTimeout(timer), resolve(value)),
          reject: (error) => (clearTimeout(timer), reject(error)),
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    close() {
      try {
        socket.close();
      } catch {}
    },
  };
}

// Runs in a fixture app (canvas-scale-fixture appIndexHtml): presses its own Pause ticker button
// when the ticker runs, then confirms the tick count stopped moving. Returns null in any other
// document, such as the launch shell.
const PAUSE_TICKER = `(async () => {
  const body = document.body;
  const app = body?.dataset.scaleApp;
  if (!app) return null;
  const button = document.getElementById("ticker");
  if (!button || body.dataset.ticker !== "on")
    return { app, ticker: body.dataset.ticker ?? null, paused: false };
  button.click();
  await new Promise((done) => setTimeout(done, 300));
  const ticks = Number(body.dataset.ticks);
  await new Promise((done) => setTimeout(done, 1000));
  return {
    app,
    ticker: body.dataset.ticker,
    label: button.textContent,
    paused: body.dataset.ticker === "off",
    halted: Number(body.dataset.ticks) === ticks,
  };
})()`;

/** Presses Pause ticker in every fixture app frame of one webview target. */
async function pauseWebviewTickers(webSocketUrl, timeoutMs) {
  const session = devtoolsSession(webSocketUrl, { timeoutMs });
  const contexts = [];
  const frames = [];
  session.on((message) => {
    if (message.method === "Runtime.executionContextCreated" && !message.sessionId) {
      const context = message.params.context;
      if (context.auxData?.isDefault !== false) contexts.push(context.id);
    } else if (
      message.method === "Target.attachedToTarget" &&
      message.params.targetInfo?.type === "iframe"
    ) {
      frames.push(message.params.sessionId);
    }
  });
  try {
    // Both commands report the frames that already exist before they reply.
    await session.send("Runtime.enable");
    await session.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    const evaluate = { expression: PAUSE_TICKER, awaitPromise: true, returnByValue: true };
    const runs = [
      ...contexts.map((contextId) => [{ ...evaluate, contextId }, undefined]),
      ...frames.map((sessionId) => [evaluate, sessionId]),
    ];
    const outcomes = await Promise.all(
      runs.map(([params, sessionId]) =>
        session.send("Runtime.evaluate", params, sessionId).then(
          (result) =>
            result.exceptionDetails
              ? { error: result.exceptionDetails.exception?.description ?? "evaluate threw" }
              : result.result?.value,
          (error) => ({ error: error.message }),
        ),
      ),
    );
    const apps = outcomes.filter((outcome) => outcome?.app);
    // Errors matter only when no frame of this webview reached a fixture app.
    if (apps.length) return { frames: runs.length, apps };
    return { frames: runs.length, apps: outcomes.filter((outcome) => outcome?.error) };
  } finally {
    session.close();
  }
}

/** Pauses every running fixture app ticker in the package's live webviews. */
export async function pauseFixtureTickers(port, { timeoutMs = 10000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const targets = (await response.json()).filter(
    (target) => target.type === "webview" && target.webSocketDebuggerUrl,
  );
  const apps = [];
  let frames = 0;
  for (const target of targets) {
    const outcome = await pauseWebviewTickers(target.webSocketDebuggerUrl, timeoutMs).catch(
      (error) => ({ frames: 0, apps: [{ error: error.message }] }),
    );
    frames += outcome.frames;
    // App URLs can carry a loopback access token, so the report keeps only the fixture app number
    // and ticker state, never target URLs or titles.
    apps.push(...outcome.apps);
  }
  return { webviews: targets.length, frames, apps };
}

// ---------------------------------------------------------------------------------------------
// Sampler client

/**
 * Starts canvas-scale-sampler.ps1 on demand for one app process. sample() asks for one snapshot;
 * periodic(ms) turns on ticks, which collect into the array it returns until periodic(0).
 */
export async function startSampler({ pid, signal, log = () => {}, startupTimeoutMs = 60000 }) {
  const child = spawn(
    "pwsh.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(HERE, "canvas-scale-sampler.ps1"),
      "-AppProcessId",
      String(pid),
      "-IntervalMs",
      "0",
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  const exited = observeExit(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8000);
  });
  const pending = new Map();
  let ready;
  let collector = null;
  let failure = null;
  let nextId = 0;
  const readyPromise = new Promise((done, fail) => {
    ready = { done, fail };
  });
  const fail = (error) => {
    failure ??= error;
    ready.fail(failure);
    for (const item of pending.values()) item.reject(failure);
    pending.clear();
  };
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log(`sampler: ${line.slice(0, 200)}`);
      return;
    }
    if (message.type === "ready") return ready.done(message);
    if (message.type !== "sample") {
      const item = pending.get(String(message.requestId));
      if (item) {
        pending.delete(String(message.requestId));
        item.resolve(message);
      }
      return;
    }
    if (message.requestId !== null && pending.has(String(message.requestId))) {
      const item = pending.get(String(message.requestId));
      pending.delete(String(message.requestId));
      item.resolve(message);
    } else if (message.requestId === null) collector?.push(message);
  });
  child.once("exit", (code) => fail(Error(`Sampler exited ${code}: ${stderr}`)));
  child.once("error", fail);
  child.stdin.on("error", fail);
  const onAbort = () => fail(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => fail(Error(`Sampler startup timed out: ${stderr}`)),
    startupTimeoutMs,
  );
  const send = (payload, timeoutMs = 30000) => {
    if (failure) return Promise.reject(failure);
    const id = String(++nextId);
    return new Promise((done, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(Error(`Sampler request ${payload.cmd} timed out`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          done(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  };
  let info;
  try {
    info = await readyPromise;
  } finally {
    clearTimeout(timer);
  }
  return {
    pid: child.pid,
    mode: info.samplerMode,
    fallbackReason: info.fallbackReason,
    sample: () => send({ cmd: "sample" }),
    async periodic(ms) {
      if (ms > 0) collector = [];
      const series = collector;
      await send({ cmd: "interval", ms });
      if (ms === 0) collector = null;
      return series;
    },
    async close() {
      signal?.removeEventListener("abort", onAbort);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.stdin.end(`${JSON.stringify({ cmd: "exit" })}\n`);
        } catch {}
        const done = await Promise.race([exited, delay(5000).then(() => null)]);
        if (!done) {
          child.kill();
          await exited;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Main

async function main() {
  const options = parseCanvasScaleOptions(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return;
  }
  if (process.platform !== "win32")
    throw Error(
      "The canvas-scale benchmark samples processes through Windows APIs and requires Windows",
    );
  const {
    binary,
    packageCommit,
    output,
    label,
    tier,
    seed,
    runs,
    soakMinutes,
    idleSeconds,
    fixtureCache,
    admission,
    skipFresh,
    profileTrace,
    coldLaunches,
  } = options;
  await stat(binary).catch(() => {
    throw Error(`No packaged binary at ${binary}`);
  });
  await createEvidenceDirectory(output);
  const fixtureModule = await import(pathToFileURL(join(HERE, "canvas-scale-fixture.mjs")).href);
  const {
    writeMatureDiskFixture,
    writeFreshWorkspace,
    buildCanvasLayoutJson,
    buildDrawingElements,
  } = fixtureModule;
  const requireDesktop = createRequire(join(ROOT, "apps/desktop/package.json"));
  const { chromium } = requireDesktop("playwright");
  const tsxUrl = pathToFileURL(
    createRequire(join(ROOT, "packages/cli/package.json")).resolve("tsx"),
  ).href;
  const cliModule = join(ROOT, "packages/cli/src/index.ts");
  const seedScript = join(HERE, "canvas-scale-seed.mjs");

  const sha256File = async (path) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  const sha256Text = (text) => createHash("sha256").update(text).digest("hex");
  const json = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  const log = (message) => console.log(`[canvas-scale ${new Date().toISOString()}] ${message}`);

  const resources = join(dirname(binary), "resources");
  const startedAt = new Date().toISOString();
  const report = {
    schemaVersion: REPORT_SCHEMA,
    kind: "canvas-scale-benchmark",
    label,
    status: "setup",
    startedAt,
    completedAt: null,
    diagnostic: profileTrace,
    settings: {
      tier,
      seed,
      runs,
      soakMinutes,
      idleSeconds,
      skipFresh,
      profileTrace,
      coldLaunches,
      admission,
      fixtureCache,
    },
    package: { binary, packageCommit },
    harness: {},
    environment: {},
    fixture: {},
    sampler: {},
    fresh: null,
    mature: {},
    settleRelease: null,
    soak: null,
    errors: [],
    headline: {},
    limits: [
      "coldSwitch times run from the trusted mousedown or digit keydown to the end of the main-thread work of the frame that showed the milestone. ready adds drawn PDFs, ink and running apps to editors; lists, rooms and web pages count once their source is known. first is a canvas's first visit in that launch; again is its next visit, after the others, when its notes, files and room have unmounted but its running apps have not. Each switch waits 1.5 s after the last one was ready, and the pointer reaches a tab in the same instant as the click.",
      "Latencies end at the first animation frame after the DOM showed the milestone, within one frame of its paint.",
      "Typing latency runs from the trusted keydown timestamp to the first animation frame after the editor's DOM changed for that key. EventLatency traces are recorded only with --profile-trace.",
      "Windows has no per-process hardware energy counter. Idle energy is reported through proxies: CPU time, CPU cycle time, context switches and IO.",
      "afterSettleNatural is before any forced collection; afterSettlePostGc follows HeapProfiler.collectGarbage in the main renderer only. Both are reported.",
      "Local Y.Doc session count is not exposed externally without product instrumentation; settle release is measured via owned process count, per-kind private bytes and working set, renderer JSHeapUsedSize, and DOM Nodes.",
      "Soak growth is a least-squares slope over the second half of the measured cycles. projectedGrowthPerHour extrapolates that slope linearly; it was not measured.",
      "A cached Mature snapshot is primed by one unmeasured launch of this package, so engine migrations and index catch-up run before every measured launch.",
      "The fixture cache key covers the generator, seed format, tier and seed, not the engine store schema. A snapshot from a newer engine fails the prime integrity check and stops the run.",
      "Milestone checks run at most once per animation frame, when the DOM mutated since the last check or every fourth frame otherwise; a frame check that matches counts that frame as the paint. Visibility uses Element.checkVisibility where available.",
      "heavySettled waits for the PDF's first page to be drawn (.cv-pdf aria-busy false). Reports before this change counted the blank page canvas mounting, so the comparator marks heavySettledMs redefined.",
      "switch.heavyReturn is the second visit to Heavy in a run; inkEdit then draws one Pen stroke on Heavy's sketch and undoes it, and tidy ties arrows to its widgets, lines the widgets up and undoes that. All run before the settled reopen, typing and gesture journeys.",
      "idle.visibleProduct pauses the fixture apps' own tickers (app-01 on Primary repaints every 250 ms) and runs after the visible and minimized windows, for min(idle seconds, 30) s.",
    ],
  };
  const reportPath = join(output, "report.json");
  await json(reportPath, report);

  const cancellation = benchmarkCancellation();
  let profilingSlot;
  let feed;
  let pages;
  let windowController;
  let active = null;
  const feedRequests = [];
  const pageRequests = [];

  try {
    if (admission)
      profilingSlot = acquireProfilingSlot(process.env, {
        metadata: { purpose: "canvas-scale benchmark", checkout: ROOT },
      });
    const signal = AbortSignal.any([
      cancellation.signal,
      ...(profilingSlot ? [profilingSlot.signal] : []),
    ]);
    const sleep = (ms) => delay(ms, undefined, { signal });
    const waitUntil = async (read, timeoutMs = 60000, what = "condition") => {
      const started = performance.now();
      while (performance.now() - started < timeoutMs) {
        signal.throwIfAborted();
        const value = await read();
        if (value) return value;
        await sleep(100);
      }
      throw Error(`${what} did not settle within ${timeoutMs}ms`);
    };

    // Hashes of the package and every harness file that shapes a measurement.
    const generatorHash = sha256Text(
      [
        await sha256File(join(HERE, "canvas-scale-fixture.mjs")),
        await sha256File(seedScript),
        `seed-format:${SEED_FORMAT}`,
      ].join("\n"),
    );
    report.package.asarSha256 = await sha256File(join(resources, "app.asar"));
    report.package.engineSha256 = await sha256File(
      join(resources, "workspace-engine/dohc-workspace-engine.exe"),
    );
    report.harness = {
      benchmarkSha256: await sha256File(fileURLToPath(import.meta.url)),
      samplerSha256: await sha256File(join(HERE, "canvas-scale-sampler.ps1")),
      fixtureSha256: await sha256File(join(HERE, "canvas-scale-fixture.mjs")),
      seedSha256: await sha256File(seedScript),
      windowControllerSha256: await sha256File(join(HERE, "packaged-window-state.ps1")),
      generatorHash,
      seedFormat: SEED_FORMAT,
    };
    report.environment = {
      platform: process.platform,
      release: os.release(),
      osVersion: os.version?.() ?? null,
      node: process.version,
      host: {
        cpuModel: os.cpus()[0]?.model ?? null,
        logicalProcessors: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
        freeMemoryBytesAtStart: os.freemem(),
      },
    };

    // Loopback update feed (no update) and page server for browser widgets.
    feed = createServer((req, res) => {
      feedRequests.push({ at: Date.now(), url: req.url });
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(
        "version: 0.0.0\nfiles: []\npath: unavailable.exe\nsha512: AA==\nreleaseDate: 2020-01-01T00:00:00.000Z\n",
      );
    });
    const feedUrl = `http://127.0.0.1:${await listen(feed, 0)}`;
    pages = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      pageRequests.push({ at: Date.now(), path: url.pathname, id: url.searchParams.get("id") });
      if (url.pathname !== "/page") {
        res.writeHead(url.pathname === "/favicon.ico" ? 204 : 404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(fixturePage(url.searchParams.get("id"), url.searchParams.get("anim") === "1"));
    });
    try {
      await listen(pages, BROWSER_PORT);
    } catch (error) {
      throw Error(
        `The browser-widget page server needs 127.0.0.1:${BROWSER_PORT}, which fixture layouts name: ${error.message}`,
      );
    }
    const browserBaseUrl = `http://127.0.0.1:${BROWSER_PORT}`;

    const isolation = isolatedEnvironment(process.env, {
      homeRoot: join(output, "isolated-home"),
      updateUrl: feedUrl,
    });
    for (const dir of new Set(Object.values(isolation.dirs))) await mkdir(dir, { recursive: true });
    const env = isolation.env;
    report.environment.isolation = {
      overridden: Object.keys(isolation.dirs),
      strippedVariables: isolation.stripped.variables,
      strippedPathEntries: isolation.stripped.pathEntries,
      updateFeed: feedUrl,
      browserPages: browserBaseUrl,
    };

    windowController = await startWindowController({ signal });

    // ---- Fixture snapshots ------------------------------------------------------------------

    async function writeWorkspaceIdentity(workspaceDir, profileDir, workspaceId) {
      await mkdir(join(workspaceDir, ".dohc/local"), { recursive: true });
      await json(join(workspaceDir, ".dohc/manifest.json"), {
        version: 1,
        workspaceId,
        kind: "personal",
        mode: "local-first",
      });
      await mkdir(profileDir, { recursive: true });
      await writeRegistry(profileDir, workspaceDir, workspaceId);
    }
    async function writeRegistry(profileDir, workspaceDir, workspaceId) {
      await json(join(profileDir, "dohc-workspaces.json"), {
        version: 1,
        workspaces: [
          {
            workspaceId,
            rootPath: workspaceDir.replaceAll("\\", "/"),
            kind: "personal",
            mode: "local-first",
          },
        ],
      });
    }
    // A working copy of a snapshot, with the registry pointing at the copy.
    async function restore(snapshotDir, targetDir, workspaceId) {
      await rm(targetDir, { recursive: true, force: true });
      await mkdir(targetDir, { recursive: true });
      const workspaceDir = join(targetDir, "workspace");
      const profileDir = join(targetDir, "profile");
      await cp(join(snapshotDir, "workspace"), workspaceDir, { recursive: true });
      await cp(join(snapshotDir, "profile"), profileDir, { recursive: true });
      await rm(join(profileDir, "DevToolsActivePort"), { force: true });
      await writeRegistry(profileDir, workspaceDir, workspaceId);
      return { dir: targetDir, workspaceDir, profileDir, workspaceId };
    }
    async function freshCopy(targetDir) {
      await rm(targetDir, { recursive: true, force: true });
      const { workspaceDir, manifest } = await writeFreshWorkspace({ rootDir: targetDir, seed });
      const profileDir = join(targetDir, "profile");
      await writeWorkspaceIdentity(workspaceDir, profileDir, FRESH_WORKSPACE_ID);
      return {
        dir: targetDir,
        workspaceDir,
        profileDir,
        workspaceId: FRESH_WORKSPACE_ID,
        manifest,
      };
    }

    // ---- Seeding through the running package ------------------------------------------------

    async function runSeed(copy, request, timeoutMs = 30 * 60000) {
      const requestPath = join(output, "seed-requests", `${request.mode}-${Date.now()}.json`);
      await mkdir(dirname(requestPath), { recursive: true });
      await json(requestPath, { ...request, cliModule });
      const { stdout } = await runOwnedCommand(
        process.execPath,
        ["--import", tsxUrl, seedScript, requestPath],
        {
          cwd: copy.workspaceDir,
          env: { ...env, DOHC_STATE_DIR: copy.profileDir },
          quietStdout: true,
          timeoutMs,
          signal,
        },
      );
      const last = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
      if (!last) throw Error(`canvas-scale-seed ${request.mode} printed no result`);
      return JSON.parse(last);
    }

    function cliReady(profileDir, timeoutMs = 180000, label = "CLI endpoint") {
      return waitUntil(
        () =>
          Promise.all(
            ["dohc-cli-endpoint", "dohc-cli-token"].map((name) => stat(join(profileDir, name))),
          ).then(
            () => true,
            () => false,
          ),
        timeoutMs,
        label,
      );
    }

    async function seedMature(snapshotDir) {
      const started = performance.now();
      const { workspaceDir, plan, manifest, config } = await writeMatureDiskFixture({
        rootDir: snapshotDir,
        seed,
        tier,
        browserBaseUrl,
      });
      const profileDir = join(snapshotDir, "profile");
      await writeWorkspaceIdentity(workspaceDir, profileDir, MATURE_WORKSPACE_ID);
      const copy = { dir: snapshotDir, workspaceDir, profileDir, workspaceId: MATURE_WORKSPACE_ID };
      const seeding = { stages: {} };
      const stage = async (name, action) => {
        const at = performance.now();
        log(`seed: ${name}`);
        const value = await action();
        seeding.stages[name] = { observedMs: performance.now() - at };
        return value;
      };
      let instance = await launch(copy, "seed", join(output, "seed"), { expect: "bar" });
      try {
        await stage("cli-ready", () => cliReady(copy.profileDir, 180000, "CLI endpoint"));
        await stage("keep-collections-here", () =>
          instance.page.evaluate(
            async ({ workspaceId }) => {
              const res = await window.dohcDesktop.keepCollectionsHere({ workspaceId });
              if (!res?.kept) throw Error(`keepCollectionsHere returned ${JSON.stringify(res)}`);
            },
            { workspaceId: copy.workspaceId },
          ),
        );
        const dataset = await stage("seed-dataset", () =>
          runSeed(copy, {
            mode: "seed-dataset",
            workspaceId: copy.workspaceId,
            ...plan.datasetSpec,
          }),
        );
        seeding.dataset = { datasetId: dataset.datasetId, records: dataset.records };
        const drawings = await stage("seed-drawings", () =>
          runSeed(copy, { mode: "seed-drawings", drawings: plan.drawingSpecs }),
        );
        seeding.drawings = drawings.drawings;
        const { links } = await stage("mint-links", () =>
          runSeed(copy, {
            mode: "mint-links",
            workspaceId: copy.workspaceId,
            targets: plan.linkTargets,
          }),
        );
        seeding.links = Object.keys(links).length;
        // Rooms: one chat channel per canvas folder, then the marker with its Room and every widget.
        const roomIds = await stage("create-rooms", async () => {
          const ids = {};
          for (let i = 0; i < plan.canvases.length; i += 16) {
            const batch = plan.canvases.slice(i, i + 16).map((canvas) => ({
              folderPath: canvas.folder,
              name: canvas.channelName,
              id: canvas.id,
            }));
            const created = await instance.page.evaluate(
              async ({ workspaceId, batch }) =>
                Promise.all(
                  batch.map(async ({ folderPath, name, id }) => {
                    const { channel } = await window.dohcDesktop.createChatChannel({
                      workspaceId,
                      folderPath,
                      name,
                      type: "chat",
                    });
                    return { id, roomId: channel.wireId ?? channel.id };
                  }),
                ),
              { workspaceId: copy.workspaceId, batch },
            );
            for (const { id, roomId } of created) ids[id] = roomId;
          }
          return ids;
        });
        await stage("write-markers", async () => {
          for (let i = 0; i < plan.canvases.length; i += 16) {
            const batch = plan.canvases.slice(i, i + 16).map((canvas) => ({
              relativePath: canvas.marker,
              text: buildCanvasLayoutJson({
                canvas,
                roomId: roomIds[canvas.id],
                referenceMap: links,
              }),
            }));
            await instance.page.evaluate(
              async ({ workspaceId, batch }) =>
                Promise.all(
                  batch.map(async ({ relativePath, text }) => {
                    const current = await window.dohcDesktop.readWorkspaceText({
                      workspaceId,
                      relativePath,
                    });
                    const result = await window.dohcDesktop.writeWorkspaceText({
                      workspaceId,
                      relativePath,
                      text,
                      expectedContentHash: current.contentHash,
                    });
                    if (result.status === "conflict")
                      throw Error(`Marker changed while seeding: ${relativePath}`);
                  }),
                ),
              { workspaceId: copy.workspaceId, batch },
            );
          }
        });
        seeding.apps = await stage("approve-apps", () =>
          instance.page.evaluate(
            async ({ workspaceId, appPaths }) => {
              const outcomes = [];
              for (const appRoot of appPaths) {
                const call = (request) =>
                  window.dohcDesktop.publishOwnerApp({ workspaceId, ...request });
                const status = await call({
                  action: "checkLocal",
                  appRoot,
                  sourceIfApproved: true,
                  versionId: "main",
                });
                if (
                  status.kind === "localChecked" &&
                  !status.staged &&
                  !status.approval &&
                  !status.ended?.length
                ) {
                  const inspect = await call({
                    action: "prepareLocal",
                    appRoot,
                    versionId: "main",
                    opening: "inspect",
                  });
                  if (inspect.kind !== "openingAccess") {
                    outcomes.push({ appRoot, outcome: inspect.kind });
                    continue;
                  }
                  const prepared = await call({
                    action: "prepareLocal",
                    appRoot,
                    versionId: "main",
                    opening: inspect.candidateDigest,
                  });
                  if (prepared.kind !== "prepared")
                    throw Error(`${appRoot}: prepareLocal answered ${prepared.kind}`);
                  const approved = await call({
                    action: "approve",
                    approvalId: prepared.approvalId,
                    candidateDigest: inspect.candidateDigest,
                  });
                  if (approved.kind !== "published")
                    throw Error(`${appRoot}: approve answered ${approved.kind}`);
                  outcomes.push({ appRoot, outcome: "approved" });
                } else
                  outcomes.push({
                    appRoot,
                    outcome: status.kind === "localChecked" ? "already" : status.kind,
                  });
              }
              return outcomes;
            },
            { workspaceId: copy.workspaceId, appPaths: plan.appPaths },
          ),
        );
        await stage("prefs", async () => {
          const key = plan.prefsStorageKey(copy.workspaceId);
          const prefs = plan.prefsFor(copy.workspaceId);
          await instance.page.evaluate(({ key, value }) => localStorage.setItem(key, value), {
            key,
            value: JSON.stringify(prefs),
          });
          await instance.page.reload();
          await instance.page.locator(".cv-bar").waitFor({ timeout: 60000 });
        });
      } finally {
        await shutdown(instance);
      }
      // Relaunch: every planned canvas opens, with its Room and every widget.
      instance = await launch(copy, "seed-verify", join(output, "seed"), { expect: "bar" });
      try {
        seeding.integrity = await stage("verify", () => verifyIntegrity(instance, copy, plan));
      } finally {
        await shutdown(instance);
      }
      seeding.observedMs = performance.now() - started;
      return { plan, manifest, config, seeding };
    }

    async function verifyIntegrity(instance, copy, plan) {
      const integrity = await instance.page.evaluate(
        async ({ workspaceId, canvases }) => {
          const { channels } = await window.dohcDesktop.listChatChannels({
            workspaceId,
            localOnly: true,
            omitFileThreads: true,
          });
          const unavailable = [];
          const wrongCards = [];
          for (let i = 0; i < canvases.length; i += 16)
            await Promise.all(
              canvases.slice(i, i + 16).map(async ({ id, marker, folder, cards }) => {
                try {
                  const { text } = await window.dohcDesktop.readWorkspaceText({
                    workspaceId,
                    relativePath: marker,
                  });
                  const layout = JSON.parse(text);
                  const room = channels.find(
                    (c) => c.folderPath === folder && (c.wireId ?? c.id) === layout.roomId,
                  );
                  if (!layout.roomId || !room) unavailable.push(id);
                  else if (layout.cards.length !== cards) wrongCards.push(id);
                } catch {
                  unavailable.push(id);
                }
              }),
            );
          return {
            canvases: canvases.length,
            unavailable: unavailable.length,
            wrongCards: wrongCards.length,
            unavailableIds: unavailable.slice(0, 20),
            storedPrefs: JSON.parse(localStorage.getItem(`dohc:canvas:${workspaceId}`) ?? "null"),
          };
        },
        {
          workspaceId: copy.workspaceId,
          canvases: plan.canvases.map((canvas) => ({
            id: canvas.id,
            marker: canvas.marker,
            folder: canvas.folder,
            cards: canvas.widgets.length,
          })),
        },
      );
      const expectedSettled = plan.prefsFor(copy.workspaceId).settled.length;
      integrity.settledInPrefs = integrity.storedPrefs?.settled?.length ?? 0;
      delete integrity.storedPrefs;
      integrity.storeRefused =
        (await instance.page.locator('[data-testid="engine-store-rebuild-panel"]').count()) > 0;
      if (
        integrity.unavailable ||
        integrity.wrongCards ||
        integrity.storeRefused ||
        integrity.settledInPrefs !== expectedSettled
      )
        throw Error(`Mature fixture failed its integrity check: ${JSON.stringify(integrity)}`);
      return integrity;
    }

    // ---- Launch -----------------------------------------------------------------------------

    function heroOf(plan, role) {
      const hero = plan.heroCanvases[role];
      const canvas = plan.canvases.find((entry) => entry.id === hero.id);
      return {
        ...hero,
        cards: canvas.widgets.filter((widget) => widget.kind !== "room").length,
        apps: canvas.widgets.filter((widget) => widget.kind === "app").length,
        browsers: canvas.widgets.filter((widget) => widget.kind === "browser").length,
        pdf: canvas.widgets.some((widget) => widget.kind === "pdf"),
        ink: canvas.hasInk,
      };
    }

    function usableMilestones(expect) {
      const bar = { name: "bar", all: [{ exists: ".cv-bar" }] };
      if (expect === "bar") return [bar];
      if (expect === "fresh")
        return [bar, { name: "newCanvasButton", all: [{ button: "New canvas" }] }];
      return [
        bar,
        { name: "stage", all: [{ exists: `[data-current-canvas="${expect.id}"] .cv-stage` }] },
        {
          name: "composer",
          all: [{ exists: "[data-current-canvas] [data-canvas-room] textarea" }],
        },
        {
          name: "widgets",
          all: [
            { exists: `[data-current-canvas="${expect.id}"] .cv-card`, min: expect.cards },
            { absent: '[data-current-canvas] .cv-card[data-cv-kind="unavailable"]' },
            { noText: "[data-current-canvas]", text: "Opening…" },
          ],
        },
      ];
    }

    async function setWindowState(instance, state) {
      const title = await instance.page.title();
      return windowController.request({ pid: instance.child.pid, binary, title, state });
    }

    async function launch(copy, phase, logDir, { expect }) {
      await mkdir(logDir, { recursive: true });
      const startedEpoch = Date.now();
      const startedPerf = performance.now();
      signal.throwIfAborted();
      const child = spawn(binary, packagedLaunchArgs(copy.profileDir), {
        cwd: ROOT,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: false,
      });
      let logs = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
          logs = (logs + chunk).slice(-4 * MB);
        });
      let spawnError = null;
      child.on("error", (error) => {
        spawnError = error;
      });
      const instance = {
        child,
        exit: observeExit(child),
        phase,
        logPath: join(logDir, `${phase}-${child.pid ?? "nopid"}.log`),
        logs: () => logs,
        startedEpoch,
        copy,
      };
      active = instance;
      const port = await waitUntil(
        async () => {
          if (spawnError) throw spawnError;
          if (child.exitCode !== null)
            throw Error(`Package exited ${child.exitCode}: ${logs.slice(-4000)}`);
          try {
            const file = join(copy.profileDir, "DevToolsActivePort");
            if ((await stat(file)).mtimeMs < startedEpoch - 1000) return null;
            return Number((await readFile(file, "utf8")).split("\n")[0]) || null;
          } catch {
            return null;
          }
        },
        60000,
        "DevTools port",
      );
      instance.devtoolsPort = port;
      instance.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      instance.page = await waitUntil(
        async () =>
          instance.browser
            .contexts()
            .flatMap((context) => context.pages())
            .find((page) => page.url().includes("index.html")),
        60000,
        "app page",
      );
      instance.page.setDefaultTimeout(60000);
      const pageObservedMs = performance.now() - startedPerf;
      const usable = instance.page.evaluate(observeMilestones, {
        milestones: usableMilestones(expect),
        timeoutMs: 120000,
      });
      void usable.catch(() => {});
      instance.sampler = await startSampler({ pid: child.pid, signal, log });
      report.sampler.mode ??= instance.sampler.mode;
      if (instance.sampler.mode !== "nt-query")
        report.sampler.fallbackReason = instance.sampler.fallbackReason;
      const windowState = await waitForVisibleWindow(() => setWindowState(instance, "inspect"), {
        signal,
        timeoutMs: 60000,
      });
      const observed = await usable;
      const usableObservedMs = performance.now() - startedPerf;
      if (observed.missing.length)
        throw Error(`Launch ${phase} never showed ${observed.missing.join(", ")}`);
      const marks = await instance.page.evaluate(readMarks, {
        names: STARTUP_MARK_NAMES,
        prefix: "dohc:canvas:",
      });
      const fromSpawn = (ms) => (ms === null ? null : marks.timeOrigin + ms - startedEpoch);
      instance.startup = {
        phase,
        pid: child.pid,
        startedAt: new Date(startedEpoch).toISOString(),
        pageObservedMs,
        usableObservedMs,
        usableFromSpawnMs: Math.max(...observed.milestones.map((m) => fromSpawn(m.paintedMs))),
        milestonesFromSpawnMs: Object.fromEntries(
          observed.milestones.map((m) => [m.name, fromSpawn(m.paintedMs)]),
        ),
        marksFromSpawnMs: Object.fromEntries(
          marks.marks.map((mark) => [mark.name, fromSpawn(mark.startTime)]),
        ),
        windowState: { visible: windowState.visible, minimized: windowState.minimized },
        testBridge: await instance.page.evaluate(() => typeof window.dohcDesktopTest),
      };
      if (instance.startup.testBridge !== "undefined")
        throw Error("Unexpected test bridge in release package");
      return instance;
    }

    async function shutdown(instance) {
      if (!instance) return;
      try {
        await instance.sampler?.close();
      } catch {}
      try {
        await closeOwnedPackage(instance);
      } finally {
        await writeFile(instance.logPath, instance.logs()).catch(() => {});
        void instance.browser?.close().catch(() => {});
        if (active === instance) active = null;
      }
      return instance.exit;
    }

    async function cdpMetrics(instance) {
      if (!instance.cdp) {
        instance.cdp = await instance.page.context().newCDPSession(instance.page);
        await instance.cdp.send("Performance.enable");
      }
      const { metrics } = await instance.cdp.send("Performance.getMetrics");
      return Object.fromEntries(
        metrics.filter((metric) => CDP_METRICS.includes(metric.name)).map((m) => [m.name, m.value]),
      );
    }

    const traceCounts = new Map();
    async function traced(instance, name, action) {
      const count = (traceCounts.get(name) ?? 0) + 1;
      traceCounts.set(name, count);
      if (!profileTrace || count > 1) return action();
      const session = await instance.browser.newBrowserCDPSession();
      const complete = new Promise((done) => session.once("Tracing.tracingComplete", done));
      await session.send("Tracing.start", {
        transferMode: "ReturnAsStream",
        traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: TRACE_CATEGORIES },
      });
      let result;
      let failure = null;
      try {
        result = await action();
      } catch (error) {
        failure = error;
      }
      await session.send("Tracing.end");
      const { stream } = await complete;
      const path = join(output, "traces", `${label}-${name}.json`);
      await mkdir(dirname(path), { recursive: true });
      const file = createWriteStream(path);
      for (;;) {
        const chunk = await session.send("IO.read", { handle: stream });
        file.write(chunk.base64Encoded ? Buffer.from(chunk.data, "base64") : chunk.data);
        if (chunk.eof) break;
      }
      await session.send("IO.close", { handle: stream });
      await new Promise((done) => file.end(done));
      await session.detach().catch(() => {});
      (report.traces ??= []).push({ name, path });
      if (failure) throw failure;
      return result;
    }

    // Installs the observer, runs the trusted input, and returns milestone times from the trigger.
    async function measure(
      instance,
      { trigger, milestones, timeoutMs = 60000, presented = false },
      input,
    ) {
      await instance.page.evaluate(
        `(() => { window.__canvasScaleObs = (${observeMilestones.toString()})(${JSON.stringify({ trigger, milestones, timeoutMs, presented })}); window.__canvasScaleObs.catch(() => {}); })()`,
      );
      await input();
      const observed = await instance.page.evaluate(() => window.__canvasScaleObs);
      if (observed.triggerTrusted === false) throw Error("Untrusted trigger observed");
      const base = observed.triggerMs;
      const result = Object.fromEntries(
        observed.milestones.map((m) => {
          const at = presented ? m.presentedMs : m.paintedMs;
          return [m.name, at === null || base === null ? null : at - base];
        }),
      );
      return { ...result, missing: observed.missing, timedOut: Boolean(observed.timedOut) };
    }

    const tabButton = (page, title) =>
      page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: title, exact: true });

    function switchMilestones(hero, { heavy = false } = {}) {
      const scope = `[data-current-canvas="${hero.id}"]`;
      const milestones = [
        { name: "tabActive", all: [{ exists: scope, visible: false }] },
        { name: "stagePainted", all: [{ exists: `${scope} .cv-stage` }] },
        {
          name: "widgetsResolved",
          all: [
            { exists: `${scope} .cv-card`, min: hero.cards },
            { absent: `${scope} .cv-card[data-cv-kind="unavailable"]` },
            { noText: scope, text: "Opening…" },
          ],
        },
      ];
      if (heavy) milestones.push({ name: "heavySettled", all: bodiesReady(scope, hero) });
      return milestones;
    }

    // Slow widget bodies: the PDF drawn, the ink there (an agent's drawing shows as suggestions) and the
    // running apps painted.
    function bodiesReady(scope, hero) {
      const all = [];
      // The page canvas mounts blank; DocumentPreview's .cv-pdf scroll area turns aria-busy false
      // only once the worker's bitmap for that page is drawn into it.
      if (hero.pdf)
        all.push(
          { exists: `${scope} canvas[aria-label="PDF page 1"]` },
          { exists: `${scope} .cv-pdf[aria-busy="false"]`, visible: false },
        );
      if (hero.ink) all.push({ exists: `${scope} .cv-ink-world > div > svg`, visible: false });
      if (hero.apps)
        all.push(
          {
            exists: `${scope} [data-testid="app-view-webview"]`,
            min: hero.apps,
            withoutClass: "opacity-0",
          },
          { absent: `${scope} [data-testid="app-view-loading"]` },
        );
      return all;
    }

    async function switchTo(instance, hero, options = {}) {
      const result = await measure(
        instance,
        {
          trigger: "click",
          milestones: switchMilestones(hero, options),
          timeoutMs: options.heavy ? 120000 : 60000,
        },
        () => tabButton(instance.page, hero.title).click(),
      );
      if (options.heavy)
        result.live = await instance.page.evaluate(heavyLiveness, {
          scope: `[data-current-canvas="${hero.id}"]`,
        });
      return result;
    }
    async function ensureOn(instance, hero) {
      const current = await instance.page
        .locator("[data-current-canvas]")
        .first()
        .getAttribute("data-current-canvas")
        .catch(() => null);
      if (current !== hero.id) await switchTo(instance, hero);
    }

    // One switch, timed to the frame that changed first, the arrangement, every widget's source found, an
    // editor in every note, and every PDF, ink layer and running app drawn too.
    async function coldSwitch(instance, canvas) {
      const scope = `[data-current-canvas="${canvas.id}"]`;
      const arrangement = [{ exists: `${scope} .cv-card`, min: canvas.cards, visible: false }];
      const widgets = [
        ...arrangement,
        { countAtMost: `${scope} .cv-card[data-cv-kind="unavailable"]`, max: 0, visible: false },
      ];
      const editors = [
        ...widgets,
        {
          exists: `${scope} [data-cv-markdown] .tiptap[contenteditable="true"]`,
          min: canvas.notes,
          visible: false,
        },
      ];
      const result = await measure(
        instance,
        {
          trigger: canvas.input === "key" ? "keydown" : "click",
          presented: true,
          milestones: [
            {
              name: "response",
              all: [{ exists: `.cv-tabs [data-cv-tab="${canvas.id}"][aria-current="page"]` }],
            },
            { name: "arrangement", all: arrangement },
            { name: "widgets", all: widgets },
            { name: "editors", all: editors },
            { name: "ready", all: [...editors, ...bodiesReady(scope, canvas)] },
          ],
        },
        () =>
          canvas.input === "key"
            ? instance.page.keyboard.press(`Control+${canvas.number}`)
            : tabButton(instance.page, canvas.title).click(),
      );
      if (result.timedOut)
        throw Error(
          `${canvas.title} never showed: ${result.missing.join(", ")}. On screen: ${JSON.stringify(await instance.page.evaluate(heavyLiveness, { scope }))}`,
        );
      return { title: canvas.title, input: canvas.input, ...result };
    }

    async function newCanvas(instance) {
      const page = instance.page;
      const previous = await page
        .locator("[data-current-canvas]")
        .first()
        .getAttribute("data-current-canvas", { timeout: 1000 })
        .catch(() => null);
      const labelled = page.locator('button[aria-label="New canvas"]');
      const button = (await labelled.count())
        ? labelled.first()
        : page.getByRole("button", { name: "New canvas", exact: true }).first();
      const scope = "[data-current-canvas]";
      const tab = previous
        ? { attrNot: scope, name: "data-current-canvas", value: previous }
        : { exists: scope, visible: false };
      return measure(
        instance,
        {
          trigger: "click",
          milestones: [
            { name: "tabActive", all: [tab] },
            { name: "stagePainted", all: [tab, { exists: `${scope} .cv-stage` }] },
            {
              name: "composerReady",
              all: [tab, { focused: `${scope} [data-canvas-room] textarea` }],
            },
            {
              name: "savingSettled",
              all: [tab, { exists: `${scope} .cv-stage` }, { textEmpty: ".cv-saving" }],
            },
          ],
        },
        () => button.click(),
      );
    }

    // ---- Interaction journeys ----------------------------------------------------------------

    const benchEditor = (page) =>
      page
        .locator('[data-current-canvas] [data-cv-kind="file"] .tiptap[contenteditable="true"]')
        .filter({ hasText: "Bench note" })
        .first();

    async function typeKeys(instance, text, { during } = {}) {
      const page = instance.page;
      const editor = benchEditor(page);
      await editor.click({ position: { x: 40, y: 40 } });
      await page.keyboard.press("Control+End");
      await editor.evaluate((element) => element.setAttribute("data-canvas-scale-typing", ""));
      await page.evaluate(startKeyLatency, { selector: "[data-canvas-scale-typing]" });
      // The background load starts first, so every key lands while it runs.
      const background = during?.();
      if (background) await sleep(400);
      let samples;
      let load = null;
      try {
        await page.keyboard.type(text, { delay: 60 });
        await sleep(500);
      } finally {
        samples = await page.evaluate(() => window.__canvasScaleKeys.stop());
        await page.evaluate(() =>
          document
            .querySelector("[data-canvas-scale-typing]")
            ?.removeAttribute("data-canvas-scale-typing"),
        );
        if (background) load = await background.finish();
      }
      const latencies = samples.map((s) => (s.paintedMs === null ? null : s.paintedMs - s.downMs));
      const painted = latencies.filter(Number.isFinite);
      const summary = stats(painted);
      return {
        keys: text.length,
        observed: samples.length,
        unpainted: latencies.length - painted.length,
        p50Ms: summary.p50,
        p95Ms: summary.p95,
        maxMs: summary.max,
        meanMs: summary.mean,
        ...(load ? { agentLoad: load } : {}),
      };
    }

    // An agent working in the home: external edits to 40 notes in rapid rounds, canvas layout
    // rewrites on background canvases, and a CLI drawing write through the running app.
    function agentBurst(copy, plan, { stop, tag }) {
      const notes = plan.uniqueFileTargets
        .map((target) => target.path)
        .filter((path) => path.startsWith("Library/Notes/area-"))
        .slice(0, 40);
      const layouts = plan.canvases.filter((canvas) => canvas.role === "filler-active").slice(0, 3);
      return (async () => {
        const started = performance.now();
        const counts = {
          fileWrites: 0,
          filesTouched: new Set(),
          layoutWrites: 0,
          cliWrites: 0,
          rounds: 0,
        };
        const cli = runSeed(
          copy,
          {
            mode: "seed-drawings",
            drawings: [
              {
                relativePath: `Library/Notes/agent-burst-${tag}.excalidraw`,
                elements: buildDrawingElements({ count: 60, seed: counts.rounds + 7 }),
              },
            ],
          },
          120000,
        ).then(
          () => {
            counts.cliWrites += 1;
          },
          (error) => {
            counts.cliError = error.message;
          },
        );
        while (!stop.done) {
          counts.rounds += 1;
          const round = counts.rounds;
          const batch = notes.slice(((round - 1) * 10) % notes.length).slice(0, 10);
          await Promise.all(
            batch.map(async (path) => {
              await appendFile(join(copy.workspaceDir, path), `\nAgent edit ${tag}-${round}.\n`);
              counts.fileWrites += 1;
              counts.filesTouched.add(path);
            }),
          );
          if (round % 3 === 0 && layouts.length) {
            const canvas = layouts[round % layouts.length];
            const markerPath = join(copy.workspaceDir, canvas.marker);
            const layout = JSON.parse(await readFile(markerPath, "utf8"));
            const card = layout.cards.find((entry) => entry.reference !== "room");
            if (card) {
              card.bounds.x += round % 2 ? 8 : -8;
              await writeFile(markerPath, `${JSON.stringify(layout, null, 2)}\n`);
              counts.layoutWrites += 1;
            }
          }
          await delay(150);
        }
        await cli;
        return {
          rounds: counts.rounds,
          fileWrites: counts.fileWrites,
          filesTouched: counts.filesTouched.size,
          layoutWrites: counts.layoutWrites,
          cliWrites: counts.cliWrites,
          ...(counts.cliError ? { cliError: counts.cliError } : {}),
          observedMs: performance.now() - started,
        };
      })();
    }

    async function frames(instance, gesture) {
      await instance.page.evaluate(startFrames);
      let deltas = [];
      try {
        await gesture();
        await sleep(300);
      } finally {
        deltas = await instance.page.evaluate(() => window.__canvasScaleFrames.stop());
      }
      return frameStats(deltas);
    }

    async function panZoomDrag(instance) {
      const page = instance.page;
      const point = await page.evaluate(emptyStagePoint);
      if (!point) throw Error("No empty paper on the current canvas to pan from");
      const pan = await frames(instance, async () => {
        await page.mouse.move(point.x, point.y);
        await page.mouse.down();
        await page.mouse.move(point.x - 300, point.y - 120, { steps: 40 });
        await page.mouse.move(point.x, point.y, { steps: 40 });
        // Letting go while moving would flick the canvas.
        await sleep(120);
        await page.mouse.up();
      });
      const zoom = await frames(instance, async () => {
        await page.mouse.move(point.x, point.y);
        await page.keyboard.down("Control");
        try {
          for (let i = 0; i < 12; i++) {
            await page.mouse.wheel(0, i < 6 ? -120 : 120);
            await sleep(30);
          }
        } finally {
          await page.keyboard.up("Control");
        }
      });
      const grip = page
        .locator('[data-current-canvas] .cv-card[data-cv-kind="file"] .cv-grip')
        .first();
      const box = await grip.boundingBox();
      let drag = null;
      if (box) {
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        drag = await frames(instance, async () => {
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + 160, y + 60, { steps: 40 });
          await page.mouse.move(x, y, { steps: 40 });
          await sleep(80); // Held still, so it isn't thrown.
          await page.mouse.up();
        });
      }
      // Last, because these move the camera away from the points measured above.
      const press = async (name, times) => {
        for (let i = 0; i < times; i++) {
          await page.getByRole("button", { name, exact: true }).click();
          await sleep(220);
        }
      };
      const zoomButton = await frames(instance, async () => {
        await press("Zoom out", 3);
        await press("Zoom in", 3);
      });
      // Fitting from a fitted view would move nothing.
      await press("Zoom out", 2);
      const fit = await frames(instance, () => press("Fit to canvas", 1));
      const from = await page.evaluate(emptyStagePoint);
      let flick = null;
      if (from)
        flick = await frames(instance, async () => {
          await page.mouse.move(from.x, from.y);
          await page.mouse.down();
          for (let i = 1; i <= 10; i++) {
            await page.mouse.move(from.x - i * 16, from.y - i * 6);
            await sleep(8);
          }
          await page.mouse.up();
          await sleep(1000);
        });
      return { pan, zoom, drag, zoomButton, fit, flick };
    }

    // One trusted Pen stroke in Draw mode on a canvas with a large sketch, then Undo drawing. strokeMs
    // runs from the stroke's pointerup to the first frame showing one more [data-mark]; undoMs from
    // the Undo mousedown to the first frame back at the starting count. frames covers the whole stroke,
    // whose preview re-renders the ink layer on every pointermove.
    async function inkEditJourney(instance, hero) {
      const page = instance.page;
      const scope = `[data-current-canvas="${hero.id}"]`;
      const marks = `${scope} svg.cv-ink-surface [data-mark]`;
      await ensureOn(instance, hero);
      await page.locator(marks).first().waitFor({ state: "attached", timeout: 60000 });
      const draw = page.locator('button[aria-label="Draw on canvas"]').first();
      if ((await draw.getAttribute("aria-pressed")) !== "true") await draw.click();
      const result = {};
      try {
        // data-tool appears only once Draw mode is active and the sketch is writable.
        await page
          .locator(`${scope} svg.cv-ink-surface[data-tool="Pen"]`)
          .waitFor({ state: "attached", timeout: 60000 });
        const before = await page.locator(marks).count();
        result.marksBefore = before;
        const point = await page.evaluate(inkSurfacePoint, { scope });
        if (!point) throw Error("No open spot on the drawing surface to draw on");
        await sleep(500);
        let stroke;
        result.frames = await frames(instance, async () => {
          stroke = await measure(
            instance,
            {
              trigger: "pointerup",
              milestones: [
                { name: "markPainted", all: [{ exists: marks, min: before + 1, visible: false }] },
              ],
              timeoutMs: 30000,
            },
            async () => {
              await page.mouse.move(point.x, point.y);
              await page.mouse.down();
              await page.mouse.move(point.x + 70, point.y + 30, { steps: 12 });
              await page.mouse.move(point.x + 140, point.y + 30, { steps: 12 });
              await page.mouse.up();
            },
          );
        });
        result.strokeMs = stroke.markPainted;
        result.marksAfterStroke = await page.locator(marks).count();
        await sleep(500);
        const undo = await measure(
          instance,
          {
            trigger: "click",
            milestones: [
              {
                name: "markRemoved",
                all: [{ countAtMost: marks, max: before, visible: false }],
              },
            ],
            timeoutMs: 30000,
          },
          () => page.locator(`${scope} button[aria-label="Undo drawing"]`).click(),
        );
        result.undoMs = undo.markRemoved;
        result.marksAfterUndo = await page.locator(marks).count();
        const missing = [...stroke.missing, ...undo.missing];
        if (missing.length) result.missing = missing;
      } finally {
        const done = page.locator(`${scope} button[aria-label="Done drawing"]`);
        if (await done.count()) await done.click().catch(() => {});
        else if ((await draw.getAttribute("aria-pressed").catch(() => null)) === "true")
          await draw.click().catch(() => {});
      }
      return result;
    }

    // The seeded sketch has no marks tied to widgets, so draw arrows from each widget on screen to the
    // next one with the Arrow tool. They redraw on every frame their widgets move.
    async function tieArrows(instance, hero) {
      const page = instance.page;
      const scope = `[data-current-canvas="${hero.id}"]`;
      const marks = page.locator(`${scope} svg.cv-ink-surface [data-mark]`);
      await page.locator('button[aria-label="Fit to canvas"]').click();
      await sleep(500);
      const before = await marks.count();
      await page.locator('button[aria-label="Draw on canvas"]').first().click();
      await page
        .locator(`${scope} svg.cv-ink-surface[data-tool="Pen"]`)
        .waitFor({ state: "attached", timeout: 60000 });
      await page.locator(`${scope} .cv-ink-tools button[aria-label="Arrow"]`).click();
      const ends = await page.locator(`${scope} .cv-card`).evaluateAll((cards) => {
        const boxes = cards.map((card) => card.getBoundingClientRect());
        const open = ({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".cv-ink-surface");
        return boxes
          .slice(1)
          .map((to, i) => [
            { x: boxes[i].right, y: boxes[i].top + boxes[i].height / 2 },
            { x: to.left, y: to.top + to.height / 2 },
          ])
          .filter((pair) => pair.every(open))
          .slice(0, 20);
      });
      for (const [from, to] of ends) {
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 3 });
        await page.mouse.up();
      }
      await page.locator(`${scope} button[aria-label="Done drawing"]`).click();
      await sleep(500);
      const tied = (await marks.count()) - before;
      if (!tied) throw Error("No arrows were tied to widgets");
      return tied;
    }

    // Tidy widgets on a canvas with a large sketch, then its Undo. Every widget changes place at once
    // and takes its tied arrows along, so frames covers the ink and the widgets together.
    async function tidyJourney(instance, hero) {
      const page = instance.page;
      await ensureOn(instance, hero);
      const tied = await tieArrows(instance, hero);
      const places = () =>
        page
          .locator(`[data-current-canvas="${hero.id}"] .cv-card`)
          .evaluateAll((cards) =>
            Object.fromEntries(cards.map((card) => [card.dataset.cvId, card.style.transform])),
          );
      const settled = async (before) => {
        await sleep(400);
        const after = await places();
        return Object.keys(after).filter((id) => after[id] !== before[id]).length;
      };
      const before = await places();
      await page.locator('button[aria-label="Workspace menu"]').click();
      const item = page.locator('[role="menuitem"]', { hasText: "Tidy all widgets" });
      await item.waitFor();
      await sleep(300);
      const result = { tied };
      result.frames = await frames(instance, async () => {
        await item.click();
        result.moved = await settled(before);
      });
      if (!result.moved) throw Error("Tidy moved no widgets");
      result.undoFrames = await frames(instance, async () => {
        await page.getByRole("button", { name: "Undo", exact: true }).first().click();
        result.leftMoved = await settled(before);
      });
      return result;
    }

    async function libraryJourney(instance, query) {
      const page = instance.page;
      const open = await measure(
        instance,
        {
          trigger: "click",
          milestones: [
            {
              name: "open",
              all: [
                { exists: ".cv-add" },
                { exists: 'input[aria-label="Search library"]' },
                { exists: ".cv-add-entry" },
              ],
            },
          ],
        },
        () => page.locator(".cv-add-button").click(),
      );
      const input = page.locator('input[aria-label="Search library"]');
      await input.focus();
      const search = await measure(
        instance,
        {
          trigger: "keydown",
          milestones: [
            {
              name: "results",
              all: [
                { inputValue: 'input[aria-label="Search library"]', equals: query },
                { firstText: ".cv-add-entry", includes: query },
              ],
            },
          ],
          timeoutMs: 30000,
        },
        () => page.keyboard.type(query, { delay: 40 }),
      ).catch((error) => ({ results: null, error: error.message }));
      await page.keyboard.press("Escape");
      await page
        .locator(".cv-add")
        .waitFor({ state: "detached", timeout: 10000 })
        .catch(() => {});
      return {
        openMs: open.open,
        searchMs: search.results,
        query,
        ...(search.error ? { error: search.error } : {}),
      };
    }

    async function allCanvasesJourney(instance, query, totalVisible) {
      const page = instance.page;
      const list = '[role="group"][aria-label="All canvases"]';
      const open = await measure(
        instance,
        {
          trigger: "click",
          milestones: [
            { name: "open", all: [{ exists: `${list} .cv-row`, min: Math.min(totalVisible, 6) }] },
          ],
        },
        () => page.locator('button[aria-label="All canvases"]').click(),
      );
      const rows = await page.locator(`${list} .cv-row`).count();
      await page.locator('input[aria-label="Filter canvases"]').focus();
      const filter = await measure(
        instance,
        {
          trigger: "keydown",
          milestones: [
            {
              name: "filtered",
              all: [
                { inputValue: 'input[aria-label="Filter canvases"]', equals: query },
                { firstText: `${list} .cv-row`, includes: query },
                { countAtMost: `${list} .cv-row`, max: Math.max(1, rows - 1) },
              ],
            },
          ],
          timeoutMs: 30000,
        },
        () => page.keyboard.type(query, { delay: 40 }),
      ).catch((error) => ({ filtered: null, error: error.message }));
      await page.keyboard.press("Escape");
      if (await page.locator(list).count())
        await page.locator('button[aria-label="All canvases"]').click();
      return {
        openMs: open.open,
        rowsShown: rows,
        filterMs: filter.filtered,
        query,
        ...(filter.error ? { error: filter.error } : {}),
      };
    }

    async function homeFilesJourney(instance, query) {
      const page = instance.page;
      await page.locator(".cv-add-button").click();
      await page
        .getByRole("navigation", { name: "Categories" })
        .getByRole("button", { name: "Files", exact: true })
        .click();
      const modal = '[data-testid="canvas-home-files-modal"]';
      const open = await measure(
        instance,
        {
          trigger: "click",
          milestones: [
            {
              name: "open",
              all: [{ exists: modal }, { exists: `${modal} [data-testid="home-file-row"]` }],
            },
          ],
        },
        () => page.getByRole("button", { name: "Open file…" }).click(),
      );
      await page.locator('input[aria-label="Filter files"]').focus();
      const filter = await measure(
        instance,
        {
          trigger: "keydown",
          milestones: [
            {
              name: "filtered",
              all: [
                { inputValue: 'input[aria-label="Filter files"]', equals: query },
                { firstText: `${modal} [data-testid="home-file-row"]`, includes: query },
              ],
            },
          ],
          timeoutMs: 30000,
        },
        () => page.keyboard.type(query, { delay: 40 }),
      ).catch((error) => ({ filtered: null, error: error.message }));
      await page.keyboard.press("Escape");
      await page
        .locator(modal)
        .waitFor({ state: "detached", timeout: 10000 })
        .catch(() => {});
      return {
        openMs: open.open,
        filterMs: filter.filtered,
        query,
        ...(filter.error ? { error: filter.error } : {}),
      };
    }

    // ---- Idle ------------------------------------------------------------------------------

    async function idleWindow(instance, state, seconds = idleSeconds) {
      const windowState = await setWindowState(instance, state);
      if (state === "visible") await instance.page.bringToFront();
      await sleep(2000);
      const visibility = await instance.page.evaluate(() => document.visibilityState);
      const series = await instance.sampler.periodic(1000);
      await sleep(seconds * 1000 + 500);
      await instance.sampler.periodic(0);
      const summary = idleSummary(series, instance.child.pid);
      await setWindowState(instance, "visible");
      await instance.page.bringToFront();
      return {
        state,
        windowSeconds: seconds,
        windowState: { visible: windowState.visible, minimized: windowState.minimized },
        documentVisibility: visibility,
        ...summary,
      };
    }

    // Visible idle with the fixture apps' own animation stopped: each running app ticker (app-01 on
    // Primary repaints a progress bar every 250 ms) is paused with its Pause ticker button, so the
    // window measures what dohc itself spends while nothing changes. Runs after the unchanged
    // visible and minimized windows, so those stay comparable with earlier reports.
    async function idleVisibleProduct(instance) {
      const tickers = await pauseFixtureTickers(instance.devtoolsPort);
      const paused = tickers.apps.filter((app) => app.paused);
      if (!paused.length)
        throw Error(`No running fixture app ticker to pause: ${JSON.stringify(tickers)}`);
      if (paused.some((app) => !app.halted))
        throw Error(`A fixture app ticker kept running after pause: ${JSON.stringify(tickers)}`);
      return {
        ...(await idleWindow(instance, "visible", Math.min(idleSeconds, 30))),
        state: "visibleProduct",
        pausedTickers: paused.map((app) => app.app),
        webviews: tickers.webviews,
      };
    }

    async function idleJourney(instance, { product = false } = {}) {
      await sleep(15000);
      return {
        settleBeforeIdleMs: 15000,
        visible: await idleWindow(instance, "visible"),
        minimized: await idleWindow(instance, "minimized"),
        ...(product
          ? {
              visibleProduct: await attempt("idle-visible-product", () =>
                idleVisibleProduct(instance),
              ),
            }
          : {}),
        energyNotes: {
          measured: [
            "CPU time (user + kernel) per process kind",
            report.sampler.mode === "nt-query"
              ? "CPU cycle time per process kind"
              : "cycle time unavailable in cim-fallback mode",
            report.sampler.mode === "nt-query"
              ? "context switches per second (sum over threads)"
              : "context switches unavailable in cim-fallback mode",
            "IO operations and bytes",
            "working set and private bytes",
          ],
          unavailable:
            "Windows exposes no per-process hardware energy counter to an unprivileged sampler; Energy Estimation Engine figures are not read. Treat CPU, cycles, wakeup-like context switches and IO as energy proxies.",
          hostNoise:
            "hostBusyPercentAllCores is whole-machine CPU use from the Idle process, to flag background load.",
        },
      };
    }

    // ---- Attempts -----------------------------------------------------------------------------

    async function attempt(name, action) {
      try {
        return await action();
      } catch (error) {
        if (signal.aborted) throw error;
        report.errors.push({ journey: name, message: error.message });
        log(`${name} failed: ${error.message}`);
        return { error: error.message };
      }
    }
    async function withInstance(copy, phase, logDir, expect, action) {
      const instance = await launch(copy, phase, logDir, { expect });
      try {
        return await action(instance);
      } finally {
        await shutdown(instance);
        await rm(join(copy.dir, "workspace"), { recursive: true, force: true }).catch(() => {});
        await rm(join(copy.dir, "profile"), { recursive: true, force: true }).catch(() => {});
      }
    }

    // ---- Mature snapshot: cache, seed, prime -------------------------------------------------

    report.status = "seeding";
    await json(reportPath, report);
    const cacheKey = sha256Text(
      JSON.stringify({ generatorHash, seedFormat: SEED_FORMAT, tier, seed }),
    ).slice(0, 24);
    let snapshotDir;
    let matureFixture;
    const cacheInfo = { enabled: Boolean(fixtureCache), key: cacheKey, hit: false };
    const cachedDir = fixtureCache ? join(fixtureCache, cacheKey) : null;
    const cachedReceipt = cachedDir
      ? await readFile(join(cachedDir, "seed-receipt.json"), "utf8").then(JSON.parse, () => null)
      : null;
    if (cachedReceipt?.complete) {
      // The plan holds functions and is regenerated; the scratch copy's digest must match the cache.
      const scratch = join(output, "plan-scratch");
      const regenerated = await writeMatureDiskFixture({
        rootDir: scratch,
        seed,
        tier,
        browserBaseUrl,
      });
      await rm(scratch, { recursive: true, force: true });
      if (regenerated.manifest.totals.sha256 !== cachedReceipt.fixtureDigest)
        throw Error(
          `Fixture cache ${cachedDir} does not match this generator; delete it to reseed`,
        );
      matureFixture = {
        plan: regenerated.plan,
        manifest: regenerated.manifest,
        config: regenerated.config,
        seeding: cachedReceipt.seeding,
      };
      snapshotDir = cachedDir;
      cacheInfo.hit = true;
      cacheInfo.seededBy = cachedReceipt.seededBy;
      log(`fixture cache hit ${cacheKey}`);
    } else {
      const target = cachedDir
        ? `${cachedDir}.partial-${process.pid}`
        : join(output, "seed-snapshot");
      if (cachedDir) await mkdir(fixtureCache, { recursive: true });
      await rm(target, { recursive: true, force: true });
      matureFixture = await seedMature(target);
      const receipt = {
        complete: true,
        key: cacheKey,
        tier,
        seed,
        generatorHash,
        seedFormat: SEED_FORMAT,
        fixtureDigest: matureFixture.manifest.totals.sha256,
        seededBy: {
          label,
          packageCommit,
          engineSha256: report.package.engineSha256,
          at: new Date().toISOString(),
        },
        seeding: matureFixture.seeding,
      };
      await json(join(target, "seed-receipt.json"), receipt);
      if (cachedDir) {
        await rm(cachedDir, { recursive: true, force: true });
        await rename(target, cachedDir);
        snapshotDir = cachedDir;
      } else snapshotDir = target;
      cacheInfo.seededBy = receipt.seededBy;
    }
    const plan = matureFixture.plan;
    const heroes = {
      primary: heroOf(plan, "primary"),
      heavy: heroOf(plan, "heavy"),
      warm: heroOf(plan, "warm"),
      cold: heroOf(plan, "cold"),
      settleTarget: heroOf(plan, "settleTarget"),
      settledHero: heroOf(plan, "settledHero"),
    };
    const activeCanvases = plan.canvases.filter((canvas) => canvas.state === "active").length;
    report.fixture = {
      tier,
      seed,
      fixtureDigest: matureFixture.manifest.totals.sha256,
      files: matureFixture.manifest.totals.files,
      bytes: matureFixture.manifest.totals.bytes,
      counts: matureFixture.manifest.counts,
      heroCanvases: plan.heroCanvases,
      cache: cacheInfo,
      seeding: matureFixture.seeding,
    };

    // Prime: one unmeasured launch of this package on a master copy, then every run copies it.
    const primed = await restore(snapshotDir, join(output, "primed"), MATURE_WORKSPACE_ID);
    report.fixture.prime = await (async () => {
      const instance = await launch(primed, "prime", join(output, "prime"), {
        expect: heroes.primary,
      });
      try {
        await cliReady(primed.profileDir, 180000, "CLI endpoint after prime");
        const integrity = await verifyIntegrity(instance, primed, plan);
        await sleep(10000);
        return { startup: instance.startup, integrity };
      } finally {
        await shutdown(instance);
      }
    })();
    await json(reportPath, report);

    const matureCopy = (name) =>
      restore(primed.dir, join(output, "runs", name), MATURE_WORKSPACE_ID);
    // restore() copies <snapshot>/workspace and <snapshot>/profile; the primed copy has both.

    // ---- Runs ----------------------------------------------------------------------------------

    report.status = "measuring";
    const freshRuns = [];
    const matureRuns = [];
    for (let run = 1; run <= runs; run++) {
      if (!skipFresh) {
        log(`run ${run}: fresh`);
        const copy = await freshCopy(join(output, "runs", `fresh-${run}`));
        freshRuns.push(
          await attempt(`fresh-run-${run}`, () =>
            withInstance(copy, `fresh-${run}`, join(output, "logs"), "fresh", async (instance) => {
              const result = { run, startup: instance.startup };
              await sleep(2000);
              result.newCanvas = await attempt(`fresh-new-canvas-${run}`, () =>
                traced(instance, "fresh-new-canvas", () => newCanvas(instance)),
              );
              return result;
            }),
          ),
        );
      }
      log(`run ${run}: mature`);
      const copy = await matureCopy(`mature-${run}`);
      matureRuns.push(
        await attempt(`mature-run-${run}`, () =>
          withInstance(
            copy,
            `mature-${run}`,
            join(output, "logs"),
            heroes.primary,
            async (instance) => {
              const result = { run, startup: instance.startup, switching: {}, interaction: {} };
              await sleep(3000);
              const s = result.switching;
              // Warm: visit Warm once unmeasured, then time Primary -> Warm and back.
              await attempt("warm-prime", async () => {
                await switchTo(instance, heroes.warm);
                await sleep(1500);
                await switchTo(instance, heroes.primary);
                await sleep(1500);
              });
              s.warm = await attempt("switch-warm", () =>
                traced(instance, "switch-warm", () => switchTo(instance, heroes.warm)),
              );
              await sleep(1500);
              s.warmBack = await attempt("switch-warm-back", () =>
                switchTo(instance, heroes.primary),
              );
              await sleep(1500);
              s.cold = await attempt("switch-cold", () =>
                traced(instance, "switch-cold", () => switchTo(instance, heroes.cold)),
              );
              await sleep(1500);
              await attempt("back-to-primary", () => ensureOn(instance, heroes.primary));
              await sleep(1500);
              s.heavy = await attempt("switch-heavy", () =>
                traced(instance, "switch-heavy", () =>
                  switchTo(instance, heroes.heavy, { heavy: true }),
                ),
              );
              await sleep(1500);
              await attempt("back-to-primary", () => ensureOn(instance, heroes.primary));
              await sleep(1500);
              // Return to Heavy after it was visited once: what a second visit costs when its
              // widgets can stay warm.
              s.heavyReturn = await attempt("switch-heavy-return", () =>
                traced(instance, "switch-heavy-return", () =>
                  switchTo(instance, heroes.heavy, { heavy: true }),
                ),
              );
              await sleep(1500);
              result.interaction.inkEdit = await attempt("ink-edit", () =>
                traced(instance, "ink-edit", () => inkEditJourney(instance, heroes.heavy)),
              );
              await sleep(1500);
              result.interaction.tidy = await attempt("tidy", () =>
                traced(instance, "tidy", () => tidyJourney(instance, heroes.heavy)),
              );
              await sleep(1500);
              await attempt("back-to-primary", () => ensureOn(instance, heroes.primary));
              await sleep(1500);
              s.settledReopen = await attempt("reopen-settled", async () => {
                const page = instance.page;
                await page.locator('button[aria-label="All canvases"]').click();
                await page
                  .locator('[role="group"][aria-label="All canvases"] .cv-row', {
                    hasText: "Settled",
                  })
                  .first()
                  .click();
                const row = page
                  .locator('[role="group"][aria-label="Settled canvases"] .cv-row')
                  .filter({ hasText: heroes.settledHero.title })
                  .first();
                const filter = page.locator('input[aria-label="Filter canvases"]');
                if (await filter.count()) await filter.fill(heroes.settledHero.title);
                await row.waitFor();
                return measure(
                  instance,
                  { trigger: "click", milestones: switchMilestones(heroes.settledHero) },
                  () => row.click(),
                );
              });
              await sleep(1500);
              await attempt("back-to-primary", () => ensureOn(instance, heroes.primary));
              await sleep(3000);
              const i = result.interaction;
              i.typingSolo = await attempt("typing-solo", () =>
                traced(instance, "typing-solo", () =>
                  typeKeys(instance, "Canvas scale typing check one two three.".slice(0, 40)),
                ),
              );
              await sleep(2000);
              i.typingUnderAgentLoad = await attempt("typing-agent-load", () =>
                traced(instance, "typing-agent-load", () =>
                  typeKeys(
                    instance,
                    "Agent burst typing check four five six.".padEnd(40, ".").slice(0, 40),
                    {
                      during: () => {
                        const stop = { done: false };
                        const burst = agentBurst(copy, plan, { stop, tag: `run${run}` });
                        return {
                          finish() {
                            stop.done = true;
                            return burst;
                          },
                        };
                      },
                    },
                  ),
                ),
              );
              await sleep(3000);
              Object.assign(
                i,
                await attempt("pan-zoom-drag", () =>
                  traced(instance, "pan-zoom-drag", () => panZoomDrag(instance)),
                ),
              );
              await sleep(1500);
              i.library = await attempt("library", () => libraryJourney(instance, "note-0042"));
              await sleep(1000);
              i.allCanvases = await attempt("all-canvases", () =>
                allCanvasesJourney(instance, heroes.cold.title, activeCanvases),
              );
              await sleep(1000);
              i.homeFiles = await attempt("home-files", () =>
                homeFilesJourney(instance, "note-0042"),
              );
              await sleep(1500);
              result.newCanvas = await attempt(`mature-new-canvas-${run}`, () =>
                traced(instance, "mature-new-canvas", () => newCanvas(instance)),
              );
              return result;
            },
          ),
        ),
      );
      await json(reportPath, { ...report, partial: { freshRuns, matureRuns } });
    }

    // ---- Cold switches -------------------------------------------------------------------------

    const coldRows = [];
    let coldPlanned = 0;
    for (let launch = 1; launch <= coldLaunches; launch++) {
      log(`cold switches: launch ${launch}`);
      const copy = await matureCopy(`cold-${launch}`);
      await attempt(`cold-switches-${launch}`, () =>
        withInstance(
          copy,
          `cold-${launch}`,
          join(output, "logs"),
          heroes.primary,
          async (instance) => {
            await sleep(3000);
            const runningApps = await instance.page.evaluate(() =>
              Math.min(8, window.dohcDesktop.keptAppViews),
            );
            const canvases = coldSwitchPlan(plan, { seed, launch, runningApps });
            coldPlanned += canvases.length * 2;
            for (const visit of ["first", "again"])
              for (const canvas of canvases) {
                const row = await attempt(`cold-switch-${launch}-${visit}-${canvas.number}`, () =>
                  traced(instance, `cold-switch-${visit}`, () => coldSwitch(instance, canvas)),
                );
                if (!row.error) coldRows.push({ launch, visit, ...row });
                await sleep(1500);
              }
          },
        ),
      );
    }

    // ---- Idle --------------------------------------------------------------------------------

    let freshIdle = null;
    let matureIdle = null;
    if (idleSeconds > 0) {
      if (!skipFresh) {
        log("idle: fresh");
        const copy = await freshCopy(join(output, "runs", "fresh-idle"));
        freshIdle = await attempt("fresh-idle", () =>
          withInstance(copy, "fresh-idle", join(output, "logs"), "fresh", (instance) =>
            idleJourney(instance),
          ),
        );
      }
      log("idle: mature");
      const copy = await matureCopy("mature-idle");
      matureIdle = await attempt("mature-idle", () =>
        withInstance(copy, "mature-idle", join(output, "logs"), heroes.primary, (instance) =>
          idleJourney(instance, { product: true }),
        ),
      );
    }

    // ---- Settle release ------------------------------------------------------------------------

    if (runs > 0) {
      log("settle release");
      const copy = await matureCopy("mature-settle");
      report.settleRelease = await attempt("settle-release", () =>
        withInstance(
          copy,
          "mature-settle",
          join(output, "logs"),
          heroes.primary,
          async (instance) => {
            const page = instance.page;
            const snapshot = async (name) => {
              const sample = await instance.sampler.sample();
              const memory = kindsOf(sample, instance.child.pid);
              return {
                name,
                atMs: sample.completedAtMs,
                processCount: sample.processes.length,
                memory,
                renderer: await cdpMetrics(instance),
              };
            };
            await sleep(10000);
            const beforeHeavy = await snapshot("beforeHeavy");
            const target = heroes.settleTarget;
            await switchTo(instance, target);
            const scope = `[data-current-canvas="${target.id}"]`;
            for (let n = 0; n < target.browsers; n++) {
              const open = page.locator(`${scope} [data-testid="browser-open"]`).first();
              if (await open.count()) await open.click();
            }
            const settled = await page
              .waitForFunction(
                ({ scope, apps, browsers }) => {
                  const q = (s) => [...document.querySelectorAll(`${scope} ${s}`)];
                  return (
                    q('canvas[aria-label="PDF page 1"]').length > 0 &&
                    q(".cv-ink-world > div > svg").length > 0 &&
                    q('[data-testid="app-view-webview"]').filter(
                      (el) => !el.classList.contains("opacity-0"),
                    ).length >= apps &&
                    q('[data-testid="app-view-loading"]').length === 0 &&
                    q('[data-testid="browser-view-webview"]').length >= browsers &&
                    q('[aria-label="Loading page"]').length === 0 &&
                    !document.querySelector(scope)?.textContent?.includes("Opening…")
                  );
                },
                { scope, apps: target.apps, browsers: target.browsers },
                { timeout: 120000, polling: 100 },
              )
              .then(
                () => true,
                () => false,
              );
            await sleep(3000);
            const heavyActive = { ...(await snapshot("heavyActive")), allWidgetsLoaded: settled };
            await switchTo(instance, heroes.primary);
            await sleep(5000);
            const afterSwitchAway = await snapshot("afterSwitchAway");
            await tabButton(page, target.title).click({ button: "right" });
            await page.getByRole("menuitem", { name: "Settle canvas" }).click();
            await tabButton(page, target.title).waitFor({ state: "detached", timeout: 30000 });
            await sleep(5000);
            const afterSettleNatural = await snapshot("afterSettleNatural");
            await instance.cdp.send("HeapProfiler.collectGarbage");
            await sleep(2000);
            const afterSettlePostGc = await snapshot("afterSettlePostGc");
            const release = (from, to) => ({
              privateBytes: from.memory.total.privateBytes - to.memory.total.privateBytes,
              workingSetBytes: from.memory.total.workingSetBytes - to.memory.total.workingSetBytes,
              jsHeapUsedBytes:
                (from.renderer.JSHeapUsedSize ?? 0) - (to.renderer.JSHeapUsedSize ?? 0),
              nodes: (from.renderer.Nodes ?? 0) - (to.renderer.Nodes ?? 0),
              processes: from.processCount - to.processCount,
              byKindPrivateBytes: Object.fromEntries(
                KINDS.filter((kind) => from.memory.kinds[kind] || to.memory.kinds[kind]).map(
                  (kind) => [
                    kind,
                    (from.memory.kinds[kind]?.privateBytes ?? 0) -
                      (to.memory.kinds[kind]?.privateBytes ?? 0),
                  ],
                ),
              ),
            });
            return {
              snapshots: {
                beforeHeavy,
                heavyActive,
                afterSwitchAway,
                afterSettleNatural,
                afterSettlePostGc,
              },
              releasedNatural: release(heavyActive, afterSettleNatural),
              releasedPostGc: release(heavyActive, afterSettlePostGc),
              releasedOnSwitchAway: release(heavyActive, afterSwitchAway),
              residualVsBeforeHeavyNatural: release(afterSettleNatural, beforeHeavy),
              residualVsBeforeHeavyPostGc: release(afterSettlePostGc, beforeHeavy),
              note: "Positive release values are bytes freed. Residual values are what remains above beforeHeavy.",
            };
          },
        ),
      );
    }

    // ---- Soak ----------------------------------------------------------------------------------

    if (soakMinutes > 0) {
      log(`soak: ${soakMinutes} minutes`);
      const copy = await matureCopy("mature-soak");
      report.soak = await attempt("soak", () =>
        withInstance(
          copy,
          "mature-soak",
          join(output, "logs"),
          heroes.primary,
          async (instance) => {
            const page = instance.page;
            const rows = [];
            const startedMs = performance.now();
            const cycleErrors = [];
            const reach = async (hero) => {
              await measure(
                instance,
                {
                  trigger: "click",
                  milestones: switchMilestones(hero).slice(0, 2),
                  timeoutMs: 30000,
                },
                () => tabButton(page, hero.title).click(),
              );
            };
            await sleep(5000);
            await runSoakCycles({
              minutes: soakMinutes,
              signal,
              async runCycle(cycle) {
                const started = performance.now();
                try {
                  for (const hero of [heroes.heavy, heroes.warm, heroes.cold, heroes.primary]) {
                    await reach(hero);
                    await sleep(500);
                  }
                  const editor = benchEditor(page);
                  await editor.click({ position: { x: 40, y: 40 } });
                  await page.keyboard.press("Control+End");
                  await page.keyboard.type(`s${String(cycle).padStart(4, "0")}xyzw`.slice(0, 10), {
                    delay: 50,
                  });
                  const stop = { done: false };
                  const burst = agentBurst(copy, plan, { stop, tag: `soak${cycle}` });
                  await sleep(1200);
                  stop.done = true;
                  await burst;
                  await page.locator(".cv-add-button").click();
                  await page.locator('input[aria-label="Search library"]').fill("note");
                  await page.keyboard.press("Escape");
                  await page
                    .locator(".cv-add")
                    .waitFor({ state: "detached", timeout: 10000 })
                    .catch(() => {});
                  await page.locator('button[aria-label="All canvases"]').click();
                  await page.locator('[role="group"][aria-label="All canvases"]').waitFor();
                  await page.keyboard.press("Escape");
                  if (await page.locator('[role="group"][aria-label="All canvases"]').count())
                    await page.locator('button[aria-label="All canvases"]').click();
                } catch (error) {
                  if (signal.aborted) throw error;
                  cycleErrors.push({ cycle, message: error.message });
                  await page.keyboard.press("Escape").catch(() => {});
                  await ensureOn(instance, heroes.primary).catch(() => {});
                }
                await sleep(3000);
                rows.push({ cycle, cycleMs: performance.now() - started });
              },
              async afterCycle(cycle) {
                const sample = await instance.sampler.sample();
                const memory = kindsOf(sample, instance.child.pid);
                Object.assign(rows.at(-1), {
                  minutes: (performance.now() - startedMs) / 60000,
                  processCount: sample.processes.length,
                  privateBytes: memory.total.privateBytes,
                  workingSetBytes: memory.total.workingSetBytes,
                  byKindPrivateBytes: Object.fromEntries(
                    Object.entries(memory.kinds).map(([kind, bucket]) => [
                      kind,
                      bucket.privateBytes,
                    ]),
                  ),
                  renderer: await cdpMetrics(instance),
                });
                if (cycle % 5 === 0) await json(join(output, "soak-progress.json"), rows);
              },
            });
            const measuredMinutes = (performance.now() - startedMs) / 60000;
            const half = rows.slice(Math.floor(rows.length / 2));
            const perMinute = (key) => {
              const slope = linearSlope(half.map((row) => [row.minutes, key(row)]));
              return slope === null ? null : slope / MB;
            };
            const perCycle = (key) => linearSlope(half.map((row) => [row.cycle, key(row)]));
            const growth = {
              privateMBPerMinute: perMinute((row) => row.privateBytes),
              workingSetMBPerMinute: perMinute((row) => row.workingSetBytes),
              jsHeapMBPerMinute: perMinute((row) => row.renderer?.JSHeapUsedSize),
              nodesPerCycle: perCycle((row) => row.renderer?.Nodes),
              listenersPerCycle: perCycle((row) => row.renderer?.JSEventListeners),
            };
            const hourly = (value) => (value === null ? null : value * 60);
            return {
              measuredMinutes,
              cycles: rows.length,
              secondHalfCycles: half.length,
              cycleErrors,
              secondHalfGrowth: growth,
              projectedGrowthPerHour: {
                label: "Linear projection of the second-half slope; not measured",
                privateMB: hourly(growth.privateMBPerMinute),
                workingSetMB: hourly(growth.workingSetMBPerMinute),
                jsHeapMB: hourly(growth.jsHeapMBPerMinute),
              },
              first: rows[0] ?? null,
              last: rows.at(-1) ?? null,
              rows,
            };
          },
        ),
      );
    }

    // ---- Summaries -----------------------------------------------------------------------------

    const ok = (runs) => runs.filter((entry) => entry && !entry.error);
    const pick = (list, read) => stats(list.map(read).filter(Number.isFinite));
    const freshOk = ok(freshRuns);
    const matureOk = ok(matureRuns);
    const newCanvasSummary = (list) => ({
      tabActiveMs: pick(list, (r) => r.newCanvas?.tabActive),
      stagePaintedMs: pick(list, (r) => r.newCanvas?.stagePainted),
      composerReadyMs: pick(list, (r) => r.newCanvas?.composerReady),
      savingSettledMs: pick(list, (r) => r.newCanvas?.savingSettled),
    });
    const startupSummary = (list) => ({
      usableObservedMs: pick(list, (r) => r.startup.usableObservedMs),
      usableFromSpawnMs: pick(list, (r) => r.startup.usableFromSpawnMs),
      marksFromSpawnMs: Object.fromEntries(
        [...new Set(list.flatMap((r) => Object.keys(r.startup.marksFromSpawnMs)))].map((name) => [
          name,
          pick(list, (r) => r.startup.marksFromSpawnMs[name]),
        ]),
      ),
    });
    if (!skipFresh)
      report.fresh = {
        coldStart: {
          runs: freshRuns.map((r) => r?.startup ?? r),
          summary: startupSummary(freshOk),
        },
        newCanvas: {
          runs: freshRuns.map((r) => r?.newCanvas ?? r),
          summary: newCanvasSummary(freshOk),
        },
        idle: freshIdle,
      };
    const switchSummary = (key) => ({
      tabActiveMs: pick(matureOk, (r) => r.switching[key]?.tabActive),
      stagePaintedMs: pick(matureOk, (r) => r.switching[key]?.stagePainted),
      widgetsResolvedMs: pick(matureOk, (r) => r.switching[key]?.widgetsResolved),
      ...(key === "heavy" || key === "heavyReturn"
        ? { heavySettledMs: pick(matureOk, (r) => r.switching[key]?.heavySettled) }
        : {}),
    });
    const interactionSummary = {
      typingSolo: {
        p50Ms: pick(matureOk, (r) => r.interaction.typingSolo?.p50Ms),
        p95Ms: pick(matureOk, (r) => r.interaction.typingSolo?.p95Ms),
        maxMs: pick(matureOk, (r) => r.interaction.typingSolo?.maxMs),
      },
      typingUnderAgentLoad: {
        p50Ms: pick(matureOk, (r) => r.interaction.typingUnderAgentLoad?.p50Ms),
        p95Ms: pick(matureOk, (r) => r.interaction.typingUnderAgentLoad?.p95Ms),
        maxMs: pick(matureOk, (r) => r.interaction.typingUnderAgentLoad?.maxMs),
      },
      pan: {
        p95Ms: pick(matureOk, (r) => r.interaction.pan?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.pan?.maxHitchMs),
      },
      zoom: {
        p95Ms: pick(matureOk, (r) => r.interaction.zoom?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.zoom?.maxHitchMs),
      },
      drag: {
        p95Ms: pick(matureOk, (r) => r.interaction.drag?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.drag?.maxHitchMs),
      },
      zoomButton: {
        p95Ms: pick(matureOk, (r) => r.interaction.zoomButton?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.zoomButton?.maxHitchMs),
      },
      fit: {
        p95Ms: pick(matureOk, (r) => r.interaction.fit?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.fit?.maxHitchMs),
      },
      flick: {
        p95Ms: pick(matureOk, (r) => r.interaction.flick?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.flick?.maxHitchMs),
      },
      library: {
        openMs: pick(matureOk, (r) => r.interaction.library?.openMs),
        searchMs: pick(matureOk, (r) => r.interaction.library?.searchMs),
      },
      allCanvases: {
        openMs: pick(matureOk, (r) => r.interaction.allCanvases?.openMs),
        filterMs: pick(matureOk, (r) => r.interaction.allCanvases?.filterMs),
      },
      homeFiles: {
        openMs: pick(matureOk, (r) => r.interaction.homeFiles?.openMs),
        filterMs: pick(matureOk, (r) => r.interaction.homeFiles?.filterMs),
      },
      inkEdit: {
        strokeMs: pick(matureOk, (r) => r.interaction.inkEdit?.strokeMs),
        undoMs: pick(matureOk, (r) => r.interaction.inkEdit?.undoMs),
        frameP95Ms: pick(matureOk, (r) => r.interaction.inkEdit?.frames?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.inkEdit?.frames?.maxHitchMs),
        marksBefore: pick(matureOk, (r) => r.interaction.inkEdit?.marksBefore),
      },
      tidy: {
        p95Ms: pick(matureOk, (r) => r.interaction.tidy?.frames?.p95Ms),
        maxHitchMs: pick(matureOk, (r) => r.interaction.tidy?.frames?.maxHitchMs),
        undoP95Ms: pick(matureOk, (r) => r.interaction.tidy?.undoFrames?.p95Ms),
        undoMaxHitchMs: pick(matureOk, (r) => r.interaction.tidy?.undoFrames?.maxHitchMs),
        moved: pick(matureOk, (r) => r.interaction.tidy?.moved),
      },
    };
    const coldSummary = (rows) =>
      Object.fromEntries(
        COLD_SWITCH_STAGES.map((stage) => [`${stage}Ms`, stats(rows.map((row) => row[stage]))]),
      );
    const coldVisit = (visit) => {
      const rows = coldRows.filter((row) => row.visit === visit);
      return {
        all: coldSummary(rows),
        click: coldSummary(rows.filter((row) => row.input === "click")),
        key: coldSummary(rows.filter((row) => row.input === "key")),
      };
    };
    report.mature = {
      coldSwitch: {
        first: coldVisit("first"),
        again: coldVisit("again"),
        missing: coldPlanned - coldRows.length,
        rows: coldRows,
      },
      coldStart: { summary: startupSummary(matureOk) },
      newCanvas: { summary: newCanvasSummary(matureOk) },
      switching: {
        warm: switchSummary("warm"),
        warmBack: switchSummary("warmBack"),
        cold: switchSummary("cold"),
        heavy: switchSummary("heavy"),
        heavyReturn: switchSummary("heavyReturn"),
        settledReopen: switchSummary("settledReopen"),
      },
      interaction: interactionSummary,
      idle: matureIdle,
      runs: matureRuns,
    };
    report.headline = headlineMetrics(report);
    report.environment.feedRequests = feedRequests.length;
    report.environment.browserPageRequests = pageRequests.length;
    report.environment.freeMemoryBytesAtEnd = os.freemem();
    if (profilingSlot) report.admission = profilingSlot.evidence;
    report.status = report.errors.length ? "incomplete" : "complete";
  } catch (error) {
    report.status = cancellation.signal.aborted ? "interrupted" : "failed";
    report.error = { message: error.message, stack: error.stack };
    process.exitCode ||= 1;
  } finally {
    if (active) await closeActive(active).catch(() => {});
    await windowController?.close().catch(() => {});
    for (const server of [feed, pages]) {
      server?.closeAllConnections?.();
      await new Promise((done) => (server ? server.close(() => done()) : done()));
    }
    profilingSlot?.release();
    cancellation.dispose();
    report.completedAt = new Date().toISOString();
    await json(reportPath, report);
    await writeFile(join(output, "summary.md"), summaryMarkdown(report));
    console.log(`${report.status}: ${reportPath}`);
  }

  async function closeActive(instance) {
    await instance.sampler?.close().catch(() => {});
    await closeOwnedPackage(instance);
    void instance.browser?.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// Headline metrics and summary

const metric = (value, unit, better = "lower", extra = {}) =>
  Number.isFinite(value) ? { value, unit, better, ...extra } : null;

/**
 * Headline metrics whose meaning changed, by definition number (absent means 1). The comparator
 * reports a pair with different definitions as redefined instead of improved or regressed.
 * heavySettledMs 2: the PDF counts once its first page is drawn (.cv-pdf aria-busy false), not when
 * its blank canvas mounts.
 * heavySettledMs 3: ink counts once its pictures are drawn, not when its marks are in the page.
 */
export const METRIC_DEFINITIONS = {
  "mature.switch.heavy.heavySettledMs": 3,
  "mature.switch.heavyReturn.heavySettledMs": 3,
};

const COLD_SWITCH_STAGES = ["response", "arrangement", "widgets", "editors", "ready"];
// With fewer samples a p95 is only the slowest one or two.
const P95_MIN_SAMPLES = 40;

/** A flat map of the numbers the comparator diffs: medians across runs unless named otherwise. */
export function headlineMetrics(report) {
  const out = {};
  const put = (name, value) => {
    if (!value) return;
    out[name] = METRIC_DEFINITIONS[name]
      ? { ...value, definition: METRIC_DEFINITIONS[name] }
      : value;
  };
  const p50 = (summary) => summary?.p50;
  for (const home of ["fresh", "mature"]) {
    const section = report[home];
    if (!section) continue;
    put(
      `${home}.coldStart.usableMs`,
      metric(p50(section.coldStart?.summary?.usableObservedMs), "ms"),
    );
    put(
      `${home}.coldStart.usableFromSpawnMs`,
      metric(p50(section.coldStart?.summary?.usableFromSpawnMs), "ms"),
    );
    for (const [mark, summary] of Object.entries(
      section.coldStart?.summary?.marksFromSpawnMs ?? {},
    ))
      put(`${home}.coldStart.mark.${mark}`, metric(p50(summary), "ms"));
    put(
      `${home}.newCanvas.stagePaintedMs`,
      metric(p50(section.newCanvas?.summary?.stagePaintedMs), "ms"),
    );
    put(
      `${home}.newCanvas.composerReadyMs`,
      metric(p50(section.newCanvas?.summary?.composerReadyMs), "ms"),
    );
    put(
      `${home}.newCanvas.savingSettledMs`,
      metric(p50(section.newCanvas?.summary?.savingSettledMs), "ms"),
    );
    for (const state of ["visible", "minimized", "visibleProduct"]) {
      const idle = section.idle?.[state];
      if (!idle || idle.error) continue;
      put(`${home}.idle.${state}.cpuPercent`, metric(idle.cpuPercentOneLogicalCore, "% core"));
      put(
        `${home}.idle.${state}.contextSwitchesPerSecond`,
        metric(idle.contextSwitchesPerSecond, "/s"),
      );
      put(`${home}.idle.${state}.cyclesPerSecond`, metric(idle.cyclesPerSecond, "cycles/s"));
      put(`${home}.idle.${state}.ioOperationsPerSecond`, metric(idle.ioOperationsPerSecond, "/s"));
      const memory = Object.values(idle.memoryByKind ?? {});
      put(
        `${home}.idle.${state}.privateMB`,
        metric(memory.reduce((sum, kind) => sum + kind.privateBytesMean, 0) / MB, "MB"),
      );
    }
  }
  const sw = report.mature?.switching ?? {};
  for (const key of ["warm", "warmBack", "cold", "heavy", "heavyReturn", "settledReopen"]) {
    put(`mature.switch.${key}.stagePaintedMs`, metric(p50(sw[key]?.stagePaintedMs), "ms"));
    put(`mature.switch.${key}.widgetsResolvedMs`, metric(p50(sw[key]?.widgetsResolvedMs), "ms"));
  }
  for (const key of ["heavy", "heavyReturn"])
    put(`mature.switch.${key}.heavySettledMs`, metric(p50(sw[key]?.heavySettledMs), "ms"));
  // A switch that never finished has no times, so the rest would look faster than the app was.
  const cold = report.mature?.coldSwitch;
  for (const visit of cold?.missing === 0 ? ["first", "again"] : [])
    for (const stage of COLD_SWITCH_STAGES) {
      const summary = cold[visit].all[`${stage}Ms`];
      put(`mature.coldSwitch.${visit}.${stage}P50Ms`, metric(p50(summary), "ms"));
      if (summary?.n >= P95_MIN_SAMPLES)
        put(`mature.coldSwitch.${visit}.${stage}P95Ms`, metric(summary.p95, "ms"));
    }
  const i = report.mature?.interaction ?? {};
  put("mature.typing.solo.p50Ms", metric(p50(i.typingSolo?.p50Ms), "ms"));
  put("mature.typing.solo.p95Ms", metric(p50(i.typingSolo?.p95Ms), "ms"));
  put("mature.typing.agentLoad.p50Ms", metric(p50(i.typingUnderAgentLoad?.p50Ms), "ms"));
  put("mature.typing.agentLoad.p95Ms", metric(p50(i.typingUnderAgentLoad?.p95Ms), "ms"));
  put("mature.typing.agentLoad.maxMs", metric(p50(i.typingUnderAgentLoad?.maxMs), "ms"));
  for (const gesture of ["pan", "zoom", "drag", "zoomButton", "fit", "flick"]) {
    put(`mature.${gesture}.frameP95Ms`, metric(p50(i[gesture]?.p95Ms), "ms"));
    put(`mature.${gesture}.maxHitchMs`, metric(p50(i[gesture]?.maxHitchMs), "ms"));
  }
  put("mature.library.openMs", metric(p50(i.library?.openMs), "ms"));
  put("mature.library.searchMs", metric(p50(i.library?.searchMs), "ms"));
  put("mature.allCanvases.openMs", metric(p50(i.allCanvases?.openMs), "ms"));
  put("mature.allCanvases.filterMs", metric(p50(i.allCanvases?.filterMs), "ms"));
  put("mature.homeFiles.openMs", metric(p50(i.homeFiles?.openMs), "ms"));
  put("mature.homeFiles.filterMs", metric(p50(i.homeFiles?.filterMs), "ms"));
  put("mature.inkEdit.strokeMs", metric(p50(i.inkEdit?.strokeMs), "ms"));
  put("mature.inkEdit.undoMs", metric(p50(i.inkEdit?.undoMs), "ms"));
  put("mature.inkEdit.frameP95Ms", metric(p50(i.inkEdit?.frameP95Ms), "ms"));
  put("mature.inkEdit.maxHitchMs", metric(p50(i.inkEdit?.maxHitchMs), "ms"));
  put("mature.tidy.frameP95Ms", metric(p50(i.tidy?.p95Ms), "ms"));
  put("mature.tidy.maxHitchMs", metric(p50(i.tidy?.maxHitchMs), "ms"));
  put("mature.tidy.undoFrameP95Ms", metric(p50(i.tidy?.undoP95Ms), "ms"));
  put("mature.tidy.undoMaxHitchMs", metric(p50(i.tidy?.undoMaxHitchMs), "ms"));
  const settle = report.settleRelease;
  if (settle && !settle.error) {
    put(
      "settle.releasedNaturalPrivateMB",
      metric(settle.releasedNatural.privateBytes / MB, "MB", "higher"),
    );
    put(
      "settle.releasedPostGcPrivateMB",
      metric(settle.releasedPostGc.privateBytes / MB, "MB", "higher"),
    );
    put(
      "settle.residualNaturalPrivateMB",
      metric(settle.residualVsBeforeHeavyNatural.privateBytes / MB, "MB"),
    );
    put(
      "settle.residualPostGcPrivateMB",
      metric(settle.residualVsBeforeHeavyPostGc.privateBytes / MB, "MB"),
    );
    put(
      "settle.heavyActivePrivateMB",
      metric(settle.snapshots.heavyActive.memory.total.privateBytes / MB, "MB"),
    );
    put(
      "settle.processesReleased",
      metric(settle.releasedNatural.processes, "processes", "higher"),
    );
  }
  const soak = report.soak;
  if (soak && !soak.error) {
    put("soak.privateMBPerMinute", metric(soak.secondHalfGrowth.privateMBPerMinute, "MB/min"));
    put(
      "soak.workingSetMBPerMinute",
      metric(soak.secondHalfGrowth.workingSetMBPerMinute, "MB/min"),
    );
    put("soak.jsHeapMBPerMinute", metric(soak.secondHalfGrowth.jsHeapMBPerMinute, "MB/min"));
    put("soak.nodesPerCycle", metric(soak.secondHalfGrowth.nodesPerCycle, "nodes/cycle"));
    put(
      "soak.listenersPerCycle",
      metric(soak.secondHalfGrowth.listenersPerCycle, "listeners/cycle"),
    );
  }
  return out;
}

export function summaryMarkdown(report) {
  const lines = [
    `# Canvas-scale benchmark: ${report.label}`,
    "",
    `Status: **${report.status}**${report.diagnostic ? " (diagnostic: traced, not for comparison)" : ""}`,
    "",
    `- Package commit: \`${report.package?.packageCommit}\``,
    `- Tier ${report.settings?.tier}, seed ${report.settings?.seed}, ${report.settings?.runs} runs, ${report.settings?.coldLaunches} cold launches, idle ${report.settings?.idleSeconds} s, soak ${report.settings?.soakMinutes} min`,
    `- Fixture digest: \`${report.fixture?.fixtureDigest ?? "n/a"}\`${report.fixture?.cache?.hit ? " (from cache)" : ""}`,
    `- Sampler: ${report.sampler?.mode ?? "n/a"}${report.sampler?.fallbackReason ? ` (${report.sampler.fallbackReason})` : ""}`,
    `- Host: ${report.environment?.host?.cpuModel ?? "?"}, ${report.environment?.host?.logicalProcessors ?? "?"} logical processors`,
    "",
    "| Metric | Value | Unit | Better |",
    "| --- | ---: | --- | --- |",
  ];
  for (const [name, entry] of Object.entries(report.headline ?? {}))
    lines.push(
      `| ${name}${entry.definition ? ` (definition ${entry.definition})` : ""} | ${Number(entry.value).toFixed(entry.unit === "ms" ? 1 : 3)} | ${entry.unit} | ${entry.better} |`,
    );
  const journeys = [];
  const unfinished = report.mature?.coldSwitch?.missing;
  if (unfinished)
    journeys.push(
      `- coldSwitch: ${unfinished} switches never finished, so the table and p95 leave these times out.`,
    );
  for (const visit of ["first", "again"])
    for (const input of ["click", "key"]) {
      const cold = report.mature?.coldSwitch?.[visit][input];
      const tail = !unfinished && cold?.responseMs.n >= P95_MIN_SAMPLES;
      if (cold?.responseMs.n)
        journeys.push(
          `- coldSwitch.${visit} by ${input}, ${cold.responseMs.n} switches, p50 / ${tail ? "p95 / " : ""}max ms: ${COLD_SWITCH_STAGES.map(
            (stage) => {
              const { p50, p95, max } = cold[`${stage}Ms`];
              return `${stage} ${(tail ? [p50, p95, max] : [p50, max]).map((value) => value.toFixed(0)).join(" / ")}`;
            },
          ).join(", ")}.`,
        );
    }
  const runs = (report.mature?.runs ?? []).filter((run) => run && !run.error);
  const lastLive = (key) => runs.map((run) => run.switching?.[key]?.live).findLast(Boolean);
  for (const key of ["heavy", "heavyReturn"]) {
    const live = lastLive(key);
    if (live)
      journeys.push(
        `- switch.${key}, last run, after heavySettled: ${live.cards} widgets, ${live.pdfPainted} PDF painted (${live.pdfBusy} busy), ${live.inkPictures} ink pictures, ${live.appsPainted} apps painted (${live.appsLoading} loading), ${live.browserViews} browser pages, ${live.noteEditors} note editors, ${live.opening} still opening.`,
      );
  }
  const ink = report.mature?.interaction?.inkEdit;
  if (ink?.strokeMs?.n)
    journeys.push(
      `- inkEdit: one Pen stroke on Heavy's sketch of ${ink.marksBefore.p50} marks, then Undo drawing; ${ink.strokeMs.n} of ${runs.length} runs measured.`,
    );
  const tidied = report.mature?.interaction?.tidy;
  if (tidied?.moved?.n)
    journeys.push(
      `- tidy: Tidy widgets on Heavy moved ${tidied.moved.p50} widgets, then Undo; ${tidied.moved.n} of ${runs.length} runs measured.`,
    );
  const product = report.mature?.idle?.visibleProduct;
  if (product && !product.error)
    journeys.push(
      `- idle.visibleProduct: visible idle for ${product.windowSeconds} s with fixture app tickers paused (${product.pausedTickers.join(", ")}); idle.visible keeps them running.`,
    );
  else if (product?.error) journeys.push(`- idle.visibleProduct failed: ${product.error}`);
  if (journeys.length) lines.push("", "## Journeys", "", ...journeys);
  if (Object.values(report.headline ?? {}).some((entry) => entry.definition))
    lines.push(
      "",
      "Metrics marked with a definition number measure something different from earlier reports; the comparator shows them as redefined.",
    );
  if (report.soak && !report.soak.error)
    lines.push(
      "",
      `Soak measured ${report.soak.measuredMinutes.toFixed(1)} min over ${report.soak.cycles} cycles. Hourly growth figures are a linear projection of the second-half slope, not a measurement.`,
    );
  if (report.errors?.length) {
    lines.push("", "## Errors", "");
    for (const error of report.errors) lines.push(`- ${error.journey}: ${error.message}`);
  }
  if (report.error) lines.push("", `Run error: ${report.error.message}`);
  lines.push("", "## Limits", "", ...(report.limits ?? []).map((limit) => `- ${limit}`), "");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.stack ?? error.message);
    process.exitCode ||= 1;
  });
}
