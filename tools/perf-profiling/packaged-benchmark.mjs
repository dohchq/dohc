import {
  observePresenceOwner,
  recordPresenceOwnerLastKey,
  waitForPresenceOwner,
  readPresenceOwner,
  validatePresenceWorkload,
  samplePresenceClock,
  validatePresenceClocks,
  rebasePresenceWindow,
  withPresencePeers,
} from "./presence-owner.mjs";
import {
  linkFixtureFile,
  measureLinkRename,
  rearmLinkReceipt,
  readLinkRecord,
} from "./packaged-link-rename.mjs";
import {
  startTypingTrace,
  stopTypingTraceAfterFrames,
  measureTypingTrace,
  typingTraceMark,
} from "./presence-typing-trace.mjs";
import { acquireProfilingSlot } from "./admission.mjs";
import { summarize } from "./summarize-packaged-benchmark.mjs";
import { DEFAULT_MARGIN, METRIC_VERSION } from "./compare-packaged-benchmark.mjs";
import {
  compareDocumentSize,
  documentCaseBlocked,
  documentExtensionTarget,
} from "./document-size-summary.mjs";
import {
  documentFixture,
  documentMatrix,
  runtimeEstimate,
  pairsForCase,
  documentControlFiles,
  DOCUMENT_CONTROL_OPENS,
} from "./document-size-fixtures.mjs";
import { measurePackagedDocument } from "./packaged-document-size.mjs";
import { startWindowController, waitForVisibleWindow } from "./window-controller.mjs";
import {
  parseOptions,
  createEvidenceDirectory,
  benchmarkEnvironment,
  packagedLaunchArgs,
  usage,
} from "./packaged-benchmark-options.mjs";
import { runSoakCycles } from "./packaged-soak.mjs";
import { startRendererHeapSnapshots } from "./renderer-heap-snapshots.mjs";
import {
  observeExit,
  closeOwnedPackage,
  benchmarkCancellation,
  fileTextOrEmpty,
  verifyRestartInput,
} from "./packaged-process.mjs";
import { snapshotMacProcesses } from "./packaged-process-snapshot.mjs";
import { run as runOwnedCommand } from "../../scripts/verification/process.mjs";
import { CLI_PATHS, packageDigest, PROCESS_RUNNER_PATHS } from "./paired-benchmark.mjs";
import {
  FIRST_MOUNT_PHASES,
  observeStartupReadiness,
  readStartupMarks,
  STARTUP_MARKS,
  startupSplits,
  startupTargetFromRegistry,
} from "./startup-readiness.mjs";
import {
  observeSurface,
  observeSearchSubmit,
  seededPostThreadId,
  collectionFixtureFiles,
  aggregateByKind,
  showExplorer,
} from "./packaged-surfaces.mjs";
import {
  automationCases,
  automationFixtureDigest,
  automationOf,
  automationsYaml,
  CASE_TIMEOUT_MS,
  classifyOutcome,
  cpuByKind,
  DATASET_FOLDER,
  dismissToasts,
  datasetListRequest,
  datasetRowValues,
  datasetSetupRequest,
  DOCUMENT_FOLDER,
  documentAutomationFiles,
  journalBytes,
  observeAutomationRun,
  noticeForPress,
  outcomeTexts,
  peakByKind,
  readAutomationNotices,
  readDocumentCase,
  readRunJournal,
  runForPress,
  TRIGGER,
  verifyCase,
  waitForQuiet,
} from "./packaged-collection-automations.mjs";
import { spawn, execFile, execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile, stat, readdir } from "node:fs/promises";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const options = parseOptions(process.argv.slice(2));
if (options.help) {
  console.log(usage);
  process.exit(0);
}
if (options.scenario === "document-size" && options.documentMode === "dry-run") {
  await createEvidenceDirectory(options.output);
  const plan = {
    diagnostic: true,
    status: "dry-run",
    settings: options,
    matrix: documentMatrix(options),
    estimate: runtimeEstimate(),
  };
  await writeFile(join(options.output, "document-size-plan.json"), JSON.stringify(plan, null, 2));
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}
if (!["win32", "darwin"].includes(process.platform))
  throw Error("The packaged release benchmark requires Windows or macOS");
const mac = process.platform === "darwin";
// Only Windows has a job object that owns every seeding descendant.
if (
  mac &&
  [
    "chat-history",
    "chat-burst",
    "chat-composer",
    "collection",
    "go-to-mixed",
    "presence",
    "document-size",
  ].includes(options.scenario)
)
  throw Error(`--scenario ${options.scenario} requires Windows`);
const root = resolve(".");
const {
  output,
  binary,
  label,
  runCount,
  idleSeconds,
  keystrokes,
  switches,
  scenario,
  profileRenderer,
  profileMain,
  profileTrace,
  traceStartup,
  logpoints,
  typingTrace,
  admission,
  fixtureFiles,
  soakMinutes,
  heapSnapshotMinutes,
  chatMessages,
  records,
  findCap,
  writeCap,
  collectionOpenOnly,
  presencePeers,
} = options;
const canvasSmoke = scenario === "canvas-smoke";
await createEvidenceDirectory(output);
const json = (path, value) => writeFile(path, JSON.stringify(value, null, 2));
const settings = {
  metricVersion: METRIC_VERSION,
  runCount,
  idleSeconds,
  keystrokes,
  switches,
  scenario,
  profileRenderer,
  profileMain,
  profileTrace,
  traceStartup,
  logpoints,
  typingTrace,
  admission,
  fixtureFiles,
  soakMinutes,
  heapSnapshotMinutes,
  chatMessages,
  records,
  ...(scenario === "collection" ? { findCap, writeCap, collectionOpenOnly } : {}),
  ...(scenario === "link-rename" ? { links: options.links } : {}),
  ...(scenario === "presence"
    ? { presencePeers, selectionHz: 20, peerTypingHz: 5, presenceTiming: "event-latency-v1" }
    : {}),
  ...(scenario === "document-size"
    ? {
        documentMiB: options.documentMiB,
        relaySessions: options.relaySessions,
        updatesPerSecond: options.updatesPerSecond,
        churnEdits: options.churnEdits,
        documentMode: options.documentMode,
        label: options.label,
      }
    : {}),
};
const receipt = {
  label,
  binary,
  packageCommit: options.packageCommit,
  engineCommit: options.engineCommit,
  startedAt: new Date().toISOString(),
  platform: process.platform,
  node: process.version,
  settings,
  runs: [],
  status: "setup",
};
const feedRequests = [];
let feed,
  active,
  windowController,
  helperStartup,
  workload,
  goToFixture,
  presenceFixture,
  profilingSlot;
const automationFailures = [];
const cancellation = benchmarkCancellation();
const documentDeadline = new AbortController();
if (scenario === "document-size")
  cancellation.signal = AbortSignal.any([cancellation.signal, documentDeadline.signal]);

try {
  // With admission, the run refuses to overlap registered builds and verification jobs. Presence
  // always takes it; the paired runner asks for it on every run.
  if (admission)
    profilingSlot = acquireProfilingSlot(process.env, {
      metadata: { purpose: `packaged ${scenario} benchmark`, checkout: root },
    });
  const benchmarkSignal = AbortSignal.any([
    cancellation.signal,
    ...(profilingSlot ? [profilingSlot.signal] : []),
  ]);
  await json(join(output, "result.json"), receipt);
  const require = createRequire(join(root, "apps/desktop/package.json"));
  const exec = promisify(execFile);
  const sha256 = async (path) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  // One digest over the named files and directory trees, in sorted relative-path order.
  async function sha256Tree(base, subpaths) {
    const files = [];
    for (const subpath of subpaths) {
      const path = join(base, subpath);
      if ((await stat(path)).isDirectory())
        files.push(
          ...(await readdir(path, { withFileTypes: true, recursive: true }))
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name)),
        );
      else files.push(path);
    }
    const hash = createHash("sha256");
    for (const file of files.sort())
      hash
        .update(`${relative(base, file).replaceAll("\\", "/")}\0`)
        .update(await readFile(file))
        .update("\0");
    return hash.digest("hex");
  }
  const resources = join(dirname(binary), mac ? "../Resources" : "resources");
  const asar = join(resources, "app.asar");
  const engineBinary = join(
    resources,
    mac ? "workspace-engine/dohc-workspace-engine" : "workspace-engine/dohc-workspace-engine.exe",
  );
  const cli = join(root, "packages/cli");
  const cliLauncher = join(cli, "bin/dohc.js");
  const cliHashedPaths = CLI_PATHS;
  const seedScript = join(dirname(fileURLToPath(import.meta.url)), "seed-chat-cli.mjs");
  const automationsModule = join(
    dirname(fileURLToPath(import.meta.url)),
    "packaged-collection-automations.mjs",
  );
  const datasetCliScript = join(dirname(fileURLToPath(import.meta.url)), "dataset-cli.mjs");
  const processRunner = fileURLToPath(new URL("../../scripts/verification", import.meta.url));
  const processRunnerPaths = PROCESS_RUNNER_PATHS;
  if (scenario === "document-size") {
    const patch = execFileSync(
      "git",
      [
        "-C",
        options.relayCheckout,
        "diff",
        "HEAD",
        "--",
        "services/sync-relay/src",
        "packages/ydoc-projection/src",
        "packages/live-session-contract/src",
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    await writeFile(join(output, "relay-source.patch"), patch);
    receipt.relayCheckout = options.relayCheckout;
    receipt.relayCommit = execFileSync("git", ["-C", options.relayCheckout, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    receipt.relayPatchSha256 = createHash("sha256").update(patch).digest("hex");
  }
  // Candidate extensions and early stops decide 2 MiB against this baseline, as the comparator does.
  let documentBaseline = null;
  if (scenario === "document-size" && options.baseline) {
    const text = await readFile(join(options.baseline, "result.json"));
    documentBaseline = {
      ...(await summarize(JSON.parse(text))),
      resultSha256: createHash("sha256").update(text).digest("hex"),
    };
    if (
      documentBaseline.status !== "complete" ||
      documentBaseline.label !== "baseline" ||
      documentBaseline.settings?.scenario !== "document-size" ||
      documentBaseline.settings.documentMode !== options.documentMode
    )
      throw Error(
        "--baseline must name a complete document-size baseline receipt in the same mode",
      );
    // Every pilot receipt is diagnostic, so only a gate refuses one.
    if (options.documentMode === "gate" && documentBaseline.diagnostic)
      throw Error("--baseline names a profiled receipt, which cannot decide a gate");
    receipt.documentBaseline = {
      directory: options.baseline,
      resultSha256: documentBaseline.resultSha256,
    };
  }
  Object.assign(receipt, {
    label,
    binary,
    binarySha256: await sha256(binary),
    asar,
    asarSha256: await sha256(asar),
    packageCommit: options.packageCommit,
    engineBinary,
    engineSha256: await sha256(engineBinary),
    engineCommit: options.engineCommit,
    // The paired comparator checks each run against its planned side's digest.
    ...(mac
      ? {}
      : await packageDigest(binary).then(({ packageSha256, files }) => ({
          packageSha256,
          packageFiles: files,
        }))),
    packageDescription: `${mac ? "macOS" : "Windows"} packaged release; check companion build and signature receipt for ownership and signing status.`,
    harnessSha256: await sha256(fileURLToPath(import.meta.url)),
    ...(scenario === "document-size"
      ? {
          documentSizeHarnessSha256: await sha256Tree(root, [
            "tools/perf-profiling/document-size-fixtures.mjs",
            "tools/perf-profiling/packaged-document-size.mjs",
            "tools/perf-profiling/document-size-pool.mjs",
            "tools/perf-profiling/document-size-worker.mjs",
            "tools/perf-profiling/document-size-relay.mjs",
            "tools/perf-profiling/document-size-native.mjs",
            "tools/perf-profiling/document-size-sockets.mjs",
            "tools/perf-profiling/document-size-runner.mjs",
            "tools/perf-profiling/document-size-summary.mjs",
            "tools/perf-profiling/document-size-generator.mjs",
            "tools/perf-profiling/packaged-document-peer.mjs",
          ]),
          relaySourceSha256: await sha256Tree(options.relayCheckout, [
            "services/sync-relay/src",
            "packages/ydoc-projection/src",
            "packages/live-session-contract/src",
          ]),
          runtimeEstimate: runtimeEstimate(),
        }
      : {}),
    samplerSha256: await sha256(
      join(
        dirname(fileURLToPath(import.meta.url)),
        mac ? "packaged-process-snapshot.mjs" : "packaged-process-snapshot.ps1",
      ),
    ),
    windowControllerSha256: await sha256(
      join(
        dirname(fileURLToPath(import.meta.url)),
        mac ? "packaged-window-state.js" : "packaged-window-state.ps1",
      ),
    ),
    windowClientSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "window-controller.mjs"),
    ),
    lifecycleSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "packaged-process.mjs"),
    ),
    startupReadinessSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "startup-readiness.mjs"),
    ),
    soakLifecycleSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "packaged-soak.mjs"),
    ),
    heapSnapshotsSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "renderer-heap-snapshots.mjs"),
    ),
    optionsSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "packaged-benchmark-options.mjs"),
    ),
    surfacesSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "packaged-surfaces.mjs"),
    ),
    closeImplementationSha256: await sha256(
      fileURLToPath(new URL("../../scripts/verification/close-electron.mjs", import.meta.url)),
    ),
    summarizerSha256: await sha256(
      join(dirname(fileURLToPath(import.meta.url)), "summarize-packaged-benchmark.mjs"),
    ),
    ...(["chat-history", "chat-burst", "chat-composer", "collection", "go-to-mixed"].includes(
      scenario,
    )
      ? {
          cli,
          cliHashedPaths,
          cliSha256: await sha256Tree(cli, cliHashedPaths),
          processRunner,
          processRunnerPaths,
          processRunnerSha256: await sha256Tree(processRunner, processRunnerPaths),
        }
      : {}),
    ...(scenario === "go-to-mixed"
      ? {
          goToFixtureSha256: await sha256(
            join(dirname(fileURLToPath(import.meta.url)), "go-to-packaged-fixture.mts"),
          ),
          goToFixtureGeneratorsSha256: await sha256Tree(root, [
            "packages/mcp/src/tools.ts",
            "apps/desktop/src/renderer/collections/schemaAuthoring.ts",
            "apps/desktop/e2e/helpers/syncRelay.ts",
            "apps/desktop/src/testing/relayFilePeer.ts",
          ]),
        }
      : {}),
    ...(scenario === "presence"
      ? {
          presenceFixtureSha256: await sha256(
            join(root, "apps/desktop/e2e/helpers/presenceBenchmark.ts"),
          ),
          presenceRuleSha256: await sha256(
            join(root, "tools/perf-profiling/packaged-presence.mjs"),
          ),
          presenceTraceSha256: await sha256(
            join(root, "tools/perf-profiling/presence-typing-trace.mjs"),
          ),
          presenceOwnerSha256: await sha256(join(root, "tools/perf-profiling/presence-owner.mjs")),
        }
      : {}),
    ...(["chat-history", "chat-burst", "chat-composer"].includes(scenario)
      ? { cliLauncher, seedScript, seedScriptSha256: await sha256(seedScript) }
      : {}),
    ...(scenario === "collection"
      ? {
          automationsModule,
          automationsModuleSha256: await sha256(automationsModule),
          datasetCliScript,
          datasetCliSha256: await sha256(datasetCliScript),
        }
      : {}),
    harnessCheckout: root,
    harnessCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    startedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    settings,
    runs: [],
    limits: [
      "Fresh profile/process is not cold OS filesystem cache. Restart reuses the same profile and workspace.",
      "Startup/switch/open wall times include CDP/Playwright detection and scheduling; readiness is observed DOM plus two animation frames, not an instrumented compositor presentation.",
      "Startup renderer timestamps record observer installation, the expected visible non-inert editor predicate, and a second animation-frame callback. Already-ready samples are left-censored; no earlier readiness time is inferred and no overhead is subtracted.",
      scenario === "presence"
        ? "Presence input-to-next-paint is the uncensored KEY_PRESSED EventLatency trace slice through presentation. Every trusted key must match once. Reported keydown Event Timing is supplemental and must agree within 5ms (4ms rounding plus 1ms)."
        : "Only PerformanceEventTiming.duration is called input-to-next-paint here. Chromium quantizes durations to 8ms and does not report event entries below the requested 16ms floor. Missing samples stay missing.",
      "Keyboard uses trusted Chromium CDP input; physical keyboard/OS delivery before Chromium is not measured. EventTiming measures presentation opportunity, not photons.",
      "Idle measures a small local workspace without cloud or sync peers. Minimized is the background condition; it does not model every occlusion/power mode.",
      "Win32 IsWindowVisible/IsIconic verifies the owned app window. DOM visibility is recorded separately because CDP may keep it visible while minimized. A persistent prewarmed Win32 helper verifies the window before readiness; individual round-trip overhead remains included and separately recorded.",
      "Windows IO transfer counters include file/device/network transfers and cache effects; they are not physical disk traffic.",
      "Snapshots cover observed descendants of the launched PID. Processes born and exited between samples are not included. PID and creation time are matched for deltas.",
      "Process context switches and hardware wakeups are unavailable in this lightweight harness; no surrogate is reported. CIM sampler overhead is recorded and excluded from app counters.",
      "Native launch log marks start when launchMarks.ts evaluates, not at OS process birth; no launch phase is renamed to actual process-start time.",
      "Renderer CPU profiling is optional and diagnostic; profiled runs cannot serve as unprofiled performance comparisons.",
      "The local updater feed advertises version 0.0.0 and has no downloadable asset; update installation is never requested.",
      "Go to, command palette, search, chat, and collection durations start at the renderer receipt of the trusted keydown or mousedown and end at the first animation-frame callback after the DOM predicate matched. They include React commit and layout, not compositor presentation.",
      "The renderer observer evaluates its predicate at installation, on every animation frame, on mutations and on focus changes, and reads computed style each frame. Visible means the first frame where no ancestor computes to opacity 0; a palette entrance animation counts from that frame and entranceAnimating records whether it was still running.",
      "A painted time, the first animation-frame callback after the predicate matched, is within one frame of the paint that first shows the surface: that callback runs before the paint when the match came between frames, and one frame after it when the match came during a frame. matchedIn records which check saw the match (install, frame, mutation or focus); the end rule is the same for all four.",
      "Every palette close first waits until no animation runs on the palette or its ancestors, so a warm reopen never interrupts the cold open's entrance animation.",
      "Search submits with Enter after one programmatic fill. Search-as-you-type debounces at 60 ms; a sample whose search id changed before Enter is flagged debounceFiredBeforeSubmit.",
      "With an engine capture, search queries the engine index and returns at most 50 results in one batch, so limitHit false does not mean the results are complete. sawUpdating records whether the view passed through updating, whose retry backoff lands in the settled time.",
      "chat-history seeds one #general post and its replies through the checkout CLI (packages/cli) against the running package, then restarts before measuring. Seeding runs seed-chat-cli.mjs through scripts/verification/process.mjs. The benchmark runs only on Windows, where that runner holds seeding in a job object that kills every descendant when the harness-owned job owner exits. Each CLI call times out after 60 seconds. Each message runs two Node processes, the launcher and the CLI. The thread comment list is not virtualized; every reply renders.",
      "collection seeds Markdown records with pre-minted ids. The table is virtualized and pages on demand: rowsRendered is the visible window and loadedRecords is the first page.",
      "collection then types in small.md, and then runs the automation phase: it writes a document Collection to disk and creates a dataset Collection through the checkout CLI, and presses one Button per case on a trigger record. Seeding starts no run. Before the first document case, the harness scrolls the table until it holds every record, so no Find runs before the engine indexed its records. A case starts once main and the engine used under 5% of one core over three consecutive intervals of at least 1 s. Before each press, the harness dismisses the shown toast, so the settle text arrives as new text in the toast stack or Notices.",
      "Automation settle times run from the renderer receipt of the trusted mousedown to the first animation-frame callback after the settle text appeared. startMs runs from that mousedown to the run header startedAtMs, before any Find. runMs runs from startedAtMs to finishedAtMs. Saved steps supply findMs for reads and Finds, including read access and permission checks, and planMs for planning and formula evaluation. Saved effects supply writeMs for effect application, excluding each effect result append but including created-record and replan appends, and writes for completed effect applications. Unmeasured stages and runs refused before saving a header stay missing.",
      "Automation CPU is per process kind between the snapshot that ended the quiet wait and one started when the run settled; PowerShell start-up adds about half a second to that window. The formula evaluator runs on a worker thread in main, so its CPU is part of main CPU. Peak memory and header bytes are sampled about once a second, so a short peak can be missed.",
      "Contention cases press the button, then run the typing workload in small.md; samplesDuringRun counts trusted input events between the press and the settle text, and a case expected to finish fails when none arrived. Their CPU ends when the run settles, not when typing ends. Document values are read from the settled Markdown; dataset values through the approved list operation.",
      "Renderer heap snapshots are optional diagnostics. The harness finishes the mixed cycle before streaming a due snapshot, with no browser step running. V8 pauses the renderer and can alter GC/memory. Each receipt records the boundary cycle and pause duration. Capture runs cannot serve as uninstrumented performance comparisons. Snapshot timestamps are elapsed from soak start, and completion includes file-stream close.",
      "soak samples working set and private bytes per process kind after each mixed cycle. Growth includes allocator and garbage-collector timing; it is not a leak proof.",
    ],
  });
  if (canvasSmoke) {
    receipt.diagnostic = true;
    receipt.limits = ["Functional check of a private home. No performance comparison."];
  }
  const { chromium } = require("playwright");
  await json(join(output, "result.json"), receipt);
  feed = createServer((req, res) => {
    feedRequests.push({ at: Date.now(), url: req.url });
    res.writeHead(200, { "content-type": "text/yaml" });
    res.end(
      "version: 0.0.0\nfiles: []\npath: unavailable.exe\nsha512: AA==\nreleaseDate: 2020-01-01T00:00:00.000Z\n",
    );
  });
  await new Promise((resolve, reject) => {
    feed.once("error", reject);
    feed.listen(0, "127.0.0.1", resolve);
  });
  const feedUrl = `http://127.0.0.1:${feed.address().port}`;
  const env = benchmarkEnvironment(process.env, feedUrl);
  let profileOrdinal = 0;
  // Every process's V8 samples, the renderer timeline and IPC, for --profile-trace and --trace-startup.
  const TRACE_CATEGORIES = [
    "toplevel",
    "v8",
    "v8.execute",
    "blink.user_timing",
    "devtools.timeline",
    "disabled-by-default-devtools.timeline",
    "disabled-by-default-v8.cpu_profiler",
    "electron",
    "mojom",
    "ipc",
  ];
  const traceCounts = new Map();
  receipt.traces = [];
  // With --profile-trace, records a browser-wide Chromium trace around `run`. Each window name is
  // traced at most `limit` times; the rest run untraced.
  async function traced(page, name, run, limit = 2) {
    const count = (traceCounts.get(name) ?? 0) + 1;
    traceCounts.set(name, count);
    if (!profileTrace || count > limit) return run();
    const session = await page.context().browser().newBrowserCDPSession();
    const complete = new Promise((resolve) => session.once("Tracing.tracingComplete", resolve));
    await session.send("Tracing.start", {
      transferMode: "ReturnAsStream",
      traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: TRACE_CATEGORIES },
    });
    const startedAt = Date.now();
    let result, failure;
    try {
      result = await run();
    } catch (error) {
      failure = error;
    }
    const endedAt = Date.now();
    await session.send("Tracing.end");
    const { stream } = await complete;
    const path = join(output, `trace-${name}-${count}.json`);
    const chunks = [];
    for (;;) {
      const { data, eof, base64Encoded } = await session.send("IO.read", {
        handle: stream,
        size: 1 << 20,
      });
      chunks.push(Buffer.from(data, base64Encoded ? "base64" : "utf8"));
      if (eof) break;
    }
    await session.send("IO.close", { handle: stream });
    await session.detach();
    await writeFile(path, Buffer.concat(chunks));
    receipt.traces.push({ name, count, path, startedAt, endedAt });
    if (failure) throw failure;
    return result;
  }

  async function waitUntil(read, timeout = 60000) {
    const started = performance.now();
    while (performance.now() - started < timeout) {
      benchmarkSignal.throwIfAborted();
      const value = await read();
      if (value) return value;
      await delay(50, undefined, { signal: benchmarkSignal });
    }
    throw Error(`Condition did not settle within ${timeout}ms`);
  }
  async function painted(page) {
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  }
  async function ready(page) {
    const state = await page.waitForFunction(
      () => {
        if (document.body.innerText.includes("dohc could not open this document for editing."))
          return "editing-refused";
        if (
          document.querySelector('[data-testid="workspace-shell"][data-ready="true"]') &&
          document.querySelector('.tiptap[contenteditable="true"]')
        )
          return "ready";
        return false;
      },
      null,
      { timeout: 30000, polling: 50 },
    );
    if ((await state.jsonValue()) === "editing-refused")
      throw Error(
        "Actual packaged app refused document editing: dohc could not open this document for editing.",
      );
    await painted(page);
  }
  async function fixture(runDir, documentCase) {
    const profile = join(runDir, "profile");
    await mkdir(profile, { recursive: true });
    const workspaces = [];
    const fixtureHashes = [];
    const sizeDocument = documentCase
      ? documentFixture(documentCase.mib, documentCase.shape)
      : null;
    for (let index = 0; index < (canvasSmoke ? 1 : 2); index++) {
      benchmarkSignal.throwIfAborted();
      const workspace = {
        workspaceId: `perf4-package-${index}`,
        rootPath: join(runDir, `workspace-${index}`).replaceAll("\\", "/"),
        kind: "personal",
        mode: "local-first",
      };
      await mkdir(join(workspace.rootPath, ".dohc/local"), { recursive: true });
      await json(join(workspace.rootPath, ".dohc/manifest.json"), {
        version: 1,
        workspaceId: workspace.workspaceId,
        kind: workspace.kind,
        mode: workspace.mode,
      });
      if (!canvasSmoke)
        await json(join(workspace.rootPath, ".dohc/local/ui-state.json"), {
          version: 3,
          activeView: "explorer",
          sidebarVisible: true,
          sidebarWidth: 320,
          editorGroups: [{ id: "primary", tabs: ["small.md"], activeTab: "small.md", size: 1 }],
          activeEditorGroup: "primary",
          aboutVisible: false,
          aboutWidth: 360,
        });
      const workspaceHash = createHash("sha256");
      if (sizeDocument && index === 0) {
        await mkdir(join(workspace.rootPath, "linked"), { recursive: true });
        const controls = documentControlFiles();
        for (let begin = 0; begin < controls.length; begin += 32)
          await Promise.all(
            controls.slice(begin, begin + 32).map((file) => {
              workspaceHash.update(file.name + "\0" + file.text + "\0");
              return writeFile(join(workspace.rootPath, file.name), file.text);
            }),
          );
      }
      for (const [name, paragraphs] of [
        ["small", 100],
        ["large", 5000],
      ]) {
        const content =
          `# Workspace ${index} ${name}\n\n${Array.from({ length: scenario === "small-tab" ? 100 : paragraphs }, (_, n) => `Paragraph ${n}. Performance text.`).join("\n\n")}\n` +
          (scenario === "link-rename" && name === "large" && options.links
            ? "\n[[link-target#part|label]]"
            : "");
        await writeFile(join(workspace.rootPath, `${name}.md`), content);
        workspaceHash.update(`${name}.md\0${content}\0`);
      }
      for (let begin = 2; begin < (scenario === "go-to-mixed" ? 2 : fixtureFiles); begin += 32) {
        benchmarkSignal.throwIfAborted();
        const batch = [];
        for (let n = begin; n < Math.min(fixtureFiles, begin + 32); n++) {
          const { name, content } =
            scenario === "link-rename"
              ? linkFixtureFile(n, options.links)
              : {
                  name: `fixture-${String(n).padStart(6, "0")}.txt`,
                  content: `Workspace ${index}, fixture ${n}.\n`,
                };
          workspaceHash.update(`${name}\0${content}\0`);
          batch.push(writeFile(join(workspace.rootPath, name), content));
        }
        await Promise.all(batch);
      }
      const collection =
        scenario === "collection" && index === 0 ? collectionFixtureFiles(records) : [];
      if (collection.length) await mkdir(join(workspace.rootPath, dirname(collection[0].path)));
      for (let begin = 0; begin < collection.length; begin += 32) {
        benchmarkSignal.throwIfAborted();
        await Promise.all(
          collection.slice(begin, begin + 32).map((file) => {
            workspaceHash.update(`${file.path}\0${file.content}\0`);
            return writeFile(join(workspace.rootPath, file.path), file.content);
          }),
        );
      }
      if (sizeDocument && index === 0) {
        await writeFile(join(workspace.rootPath, "document-size.md"), sizeDocument.text);
        workspaceHash.update("document-size.md\0" + sizeDocument.text + "\0");
      }
      fixtureHashes.push({
        workspaceId: workspace.workspaceId,
        files:
          scenario === "go-to-mixed" ? 2 : fixtureFiles + (sizeDocument && index === 0 ? 502 : 0),
        collectionFiles: collection.length,
        digest: workspaceHash.digest("hex"),
        algorithm:
          "SHA256 of name,NUL,UTF8-content,NUL in generation order; workspace metadata excluded",
      });
      workspaces.push(workspace);
    }
    await json(join(profile, "dohc-workspaces.json"), { version: 1, workspaces });
    await json(join(runDir, "fixture.json"), fixtureHashes);
    return { profile, workspaces, fixtureHashes, sizeDocument };
  }
  async function launch(runDir, fixture, phase) {
    const startupTarget = canvasSmoke
      ? null
      : phase === "fresh"
        ? { workspaceName: "workspace-0", path: "small.md", content: "Workspace 0 small" }
        : startupTargetFromRegistry(
            JSON.parse(await readFile(join(fixture.profile, "dohc-workspaces.json"), "utf8")),
            fixture.workspaces,
          );
    const logPath = join(runDir, `${phase}.log`);
    const v8LogDir = join(runDir, `${phase}-v8`);
    const profileArgs = [];
    if (profileMain) {
      await mkdir(v8LogDir);
      const logFile = join(v8LogDir, "startup-v8.log").replaceAll("\\", "/");
      if (/\s/.test(logFile)) throw Error("V8 diagnostic log path must have no whitespace");
      profileArgs.push(`--js-flags=--prof --logfile=${logFile}`);
    }
    const startupTrace = join(runDir, `${phase}-startup-trace.json`);
    if (traceStartup)
      profileArgs.push(
        `--trace-startup=${TRACE_CATEGORIES.join(",")}`,
        `--trace-startup-file=${startupTrace}`,
        "--trace-startup-duration=12",
        "--trace-startup-format=json",
      );
    const started = performance.now();
    const startedAt = Date.now();
    benchmarkSignal.throwIfAborted();
    const child = spawn(binary, packagedLaunchArgs(fixture.profile, profileArgs), {
      cwd: root,
      env: { ...env, ...fixture.presenceEnvironment },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      detached: mac,
    });
    const launchStages = { spawnReturnedObservedMs: performance.now() - started };
    let logs = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        logs += chunk;
      });
    const exit = observeExit(child);
    active = {
      child,
      exit,
      logPath,
      logs: () => logs,
      fixture,
      startedAt,
      phase,
      v8LogDir,
      startupTrace,
    };
    let spawnError;
    child.on("error", (error) => {
      spawnError = error;
      logs += `\nSPAWN ERROR: ${error.stack}`;
    });
    await json(join(runDir, `${phase}-instance.json`), {
      binary,
      asarSha256: receipt.asarSha256,
      engineBinary,
      engineSha256: receipt.engineSha256,
      engineCommit: receipt.engineCommit,
      pid: child.pid,
      startedAt,
      profile: fixture.profile,
      workspaces: fixture.workspaces,
      feedUrl,
      profileArgs,
    });
    launchStages.spawnedObservedMs = performance.now() - started;
    const port = await waitUntil(async () => {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null)
        throw Error(`Package exited ${child.exitCode}/${child.signalCode}: ${logs}`);
      try {
        const portFile = join(fixture.profile, "DevToolsActivePort");
        if ((await stat(portFile)).mtimeMs < startedAt) return null;
        return Number((await readFile(portFile, "utf8")).split("\n")[0]) || null;
      } catch {
        return null;
      }
    });
    launchStages.debugPortObservedMs = performance.now() - started;
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    active.browser = browser;
    launchStages.cdpAttachedObservedMs = performance.now() - started;
    const page = await waitUntil(async () =>
      browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => p.url().includes("index.html")),
    );
    active.page = page;
    if (logpoints) {
      const debug = await page.context().newCDPSession(page);
      await debug.send("Debugger.enable");
      for (const point of JSON.parse(await readFile(logpoints, "utf8")))
        await debug.send("Debugger.setBreakpointByUrl", {
          urlRegex: point.urlRegex,
          lineNumber: point.lineNumber,
          columnNumber: point.columnNumber,
          condition: `console.timeStamp(${JSON.stringify(point.label)}), false`,
        });
      active.debug = debug;
    }
    launchStages.pageObservedMs = performance.now() - started;
    if (canvasSmoke) page.setDefaultTimeout(30000);
    const readiness = canvasSmoke
      ? page.locator(".cv-bar").waitFor()
      : page.evaluate(observeStartupReadiness, startupTarget);
    // Window ownership verification and renderer observation run concurrently.
    // The launch failure path owns shutdown if either rejects.
    void readiness.catch(() => {});
    const windowControlStart = performance.now();
    const windowState = await waitForVisibleWindow(() => setWindowState(active, "inspect"), {
      signal: benchmarkSignal,
    });
    const windowControlObservedMs = performance.now() - windowControlStart;
    if (!windowState.visible || windowState.minimized)
      throw Error("Fresh release window is not visible; startup sample invalid");
    launchStages.visibleWindowVerifiedObservedMs = performance.now() - started;
    const rendererReadiness = await readiness;
    const startup = {
      phase,
      startedAt,
      ...(canvasSmoke ? {} : { editablePaintObservedMs: performance.now() - started }),
      pid: child.pid,
      windowState,
      windowControlObservedMs,
      launchStages,
      rendererReadiness,
      renderer: await page.evaluate(() => ({
        timeOrigin: performance.timeOrigin,
        now: performance.now(),
        paints: performance.getEntriesByType("paint").map((e) => e.toJSON()),
        visibility: document.visibilityState,
        testBridge: typeof window.dohcDesktopTest,
        testMarks: typeof window.dohcDesktopMarks,
      })),
    };
    if (startup.renderer.testBridge !== "undefined")
      throw Error("Unexpected test bridge in release package");
    // Only the startup journey reads the splits. The first mount's later phases can land after the
    // editable paint. This wait is outside every timing; a mark that never lands stays null.
    if (scenario === "startup") {
      startup.splitsComplete = await page
        .waitForFunction(
          ({ phases, editorEditable }) => {
            const names = performance.getEntriesByType("mark").map((mark) => mark.name);
            return (
              names.includes(editorEditable) &&
              phases.every((phase) =>
                names.some((name) => name.startsWith(`dohc:workspace-switch:1:${phase}`)),
              )
            );
          },
          { phases: FIRST_MOUNT_PHASES, editorEditable: STARTUP_MARKS.editorEditable },
          { timeout: 30000, polling: 25 },
        )
        .then(
          () => true,
          () => false,
        );
      // The headline is splits.editorEditableMs: the app's own mark for the first editable editor
      // mounting. The readiness observer and window check above validate the launch.
      startup.splits = startupSplits(
        await page.evaluate(readStartupMarks, STARTUP_MARKS),
        startedAt,
        startupTarget,
      );
    }
    await json(join(runDir, `${phase}-startup.json`), startup);
    return { ...active, startup };
  }
  async function shutdown(runDir, instance) {
    // Chromium writes the startup trace once its duration ends.
    if (traceStartup)
      await waitUntil(
        () =>
          stat(instance.startupTrace).then(
            (file) => file.size > 0,
            () => false,
          ),
        60000,
      );
    try {
      await closeOwnedPackage(instance);
    } finally {
      await writeFile(instance.logPath, instance.logs());
    }
    const exited = await instance.exit;
    if (instance.startup)
      instance.startup.nativeLaunchMarksMsSinceModuleEvaluation = parseNativeLaunchMarks(
        instance.logs(),
      );
    await json(join(runDir, `${instance.phase}-exit.json`), exited);
    if (profileMain) {
      const logs = await readdir(instance.v8LogDir);
      const mainLogs = logs.filter(
        (name) => name.includes(`-${instance.child.pid}-`) && name.endsWith("startup-v8.log"),
      );
      if (!mainLogs.length)
        throw Error(`No V8 profile matched recorded main PID ${instance.child.pid}`);
      instance.startup.v8MainLogs = mainLogs.map((name) => join(instance.v8LogDir, name));
    }
    void instance.browser.close().catch(() => {});
    active = null;
  }
  async function smokeCanvas(runDir, fresh, data) {
    const { page, fixture } = fresh;
    const file = join(fixture.workspaces[0].rootPath, "small.md");
    const heading = "Workspace 0 small";
    const marker = "x".repeat(keystrokes);
    const edited = marker + heading;
    const editor = (view) =>
      view.locator('[data-current-canvas] [data-cv-kind="file"] .tiptap[contenteditable="true"]');
    const current = (view) =>
      view.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    async function create(title) {
      if (await page.locator("[data-current-canvas]").count()) {
        await page.getByRole("button", { name: "Workspace menu" }).click();
        await page.getByRole("menuitem", { name: "New canvas" }).click();
      } else {
        await page.getByRole("button", { name: "New canvas" }).click();
      }
      await page.getByRole("region", { name: title, exact: true }).locator(".cv-stage").waitFor();
      const canvas = page.locator("[data-current-canvas]");
      await canvas
        .locator(".cv-welcome")
        .getByRole("button", { name: "Room", exact: true })
        .click();
      await canvas.locator("[data-canvas-room] textarea:focus").waitFor();
      const id = await current(page);
      if (!id) throw Error(`Missing canvas ID for ${title}`);
      return id;
    }
    const notes = await create("Canvas");
    await page.locator(".cv-add-button").click();
    await page.locator(".cv-add input").fill("small.md");
    await page.getByRole("button", { name: /^Add small\.md, file/i }).click();
    await editor(page)
      .filter({ hasText: heading })
      .click({ position: { x: 30, y: 30 } });
    await page.keyboard.press(mac ? "Meta+ArrowUp" : "Control+Home");
    await page.keyboard.type(marker);
    await editor(page).filter({ hasText: edited }).waitFor();
    await waitUntil(async () => (await fileTextOrEmpty(file)).includes(edited), 30000);
    const savedSha256 = await sha256(file);
    const other = await create("Canvas 2");
    if (notes === other || (await page.locator("[data-current-canvas] .cv-card").count()) !== 1)
      throw Error("Expected a separate canvas with just its Room");

    async function confirm(view, phase) {
      await editor(view).filter({ hasText: edited }).waitFor();
      if ((await current(view)) !== notes) throw Error(`Wrong canvas after ${phase}`);
      if ((await sha256(file)) !== savedSha256) throw Error(`small.md changed after ${phase}`);
      await view.screenshot({ path: join(runDir, `${phase}.png`) });
    }
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: "Canvas", exact: true })
      .click();
    await confirm(page, "reopen");
    data.canvasSmoke = { notes, other, file, edited, savedSha256 };
    await shutdown(runDir, fresh);
    const restart = await launch(runDir, fixture, "restart");
    data.restartStartup = restart.startup;
    if (restart.child.pid === fresh.child.pid) throw Error("Expected a new process after restart");
    await confirm(restart.page, "restart");
    await shutdown(runDir, restart);
    data.restartHasSavedInput = true;
  }
  // A large fixture's virtualized tree renders only the rows in view. Scroll the tree, outside the
  // timed open, until the document's row exists.
  async function revealTreeRow(page, name) {
    await showExplorer(page, "files");
    const row = page.getByTestId("file-tree").locator(`[role="treeitem"][data-path="${name}"]`);
    for (let step = 0; !(await row.count()); step++) {
      if (step > 400) throw Error(`Explorer never rendered ${name}`);
      await page.getByTestId("file-tree").evaluate((tree, down) => {
        tree.scrollTop = down ? tree.scrollTop + tree.clientHeight : 0;
      }, step > 0);
      await painted(page);
    }
    await row.scrollIntoViewIfNeeded();
    return row;
  }
  async function openDoc(page, name) {
    const row = await revealTreeRow(page, name);
    const start = performance.now();
    await row.click();
    await page.waitForFunction(
      (name) =>
        document
          .querySelector('[data-testid="view-markdown"]')
          ?.textContent?.includes(`Workspace 0 ${name === "small.md" ? "small" : "large"}`),
      name,
      { timeout: 120000 },
    );
    await painted(page);
    const openObservedMs = performance.now() - start;
    if (
      (await page.locator("body").innerText()).includes(
        "dohc could not open this document for editing.",
      )
    )
      throw Error("Actual packaged app refused document editing after tab switch");
    const surface = await page.waitForFunction(
      () => {
        if (document.body.innerText.includes("dohc could not open this document for editing."))
          return "refused";
        if (document.querySelector('[contenteditable="true"]')) return "editable";
        if (
          document.querySelector(
            '[data-testid="markdown-edit-toggle"]:not(:disabled):not([aria-disabled="true"])',
          )?.textContent === "Edit"
        )
          return "read";
        return false;
      },
      null,
      { timeout: 30000, polling: 50 },
    );
    const settledSurface = await surface.jsonValue();
    if (settledSurface === "refused")
      throw Error("Actual packaged app refused document editing after tab switch");
    const editButton = page.getByRole("button", { name: "Edit", exact: true });
    let editActivationObservedMs = null;
    if (settledSurface === "read") {
      const editStart = performance.now();
      await editButton.click();
      await page.locator('[contenteditable="true"]').waitFor({ timeout: 120000 });
      await painted(page);
      editActivationObservedMs = performance.now() - editStart;
    }
    await page.locator('[contenteditable="true"]').waitFor({ timeout: 120000 });
    return { openObservedMs, editActivationObservedMs };
  }
  async function typing(
    page,
    name,
    { rich = false, traced = rich, arm, beforeInput = () => {}, afterInput = () => {} } = {},
  ) {
    const windowState = await setWindowState(active, "visible");
    const { openObservedMs, editActivationObservedMs } = await openDoc(page, name);
    console.log(
      JSON.stringify({
        label,
        phase: "typing-start",
        name,
        openObservedMs,
        editActivationObservedMs,
      }),
    );
    if (rich && (await page.locator('[contenteditable="true"].cm-content').count())) {
      await page.getByRole("button", { name: "WYSIWYG", exact: true }).click();
      await page.locator('[contenteditable="true"].tiptap').waitFor({ timeout: 120000 });
    }
    const editor = page.locator(
      rich ? '[contenteditable="true"].tiptap' : '[contenteditable="true"]',
    );
    const mode = await editor.evaluate((element) =>
      element.classList.contains("tiptap")
        ? "rich"
        : element.classList.contains("cm-content")
          ? "source"
          : "unknown",
    );
    await editor.click({ position: { x: 30, y: 30 } });
    await page.keyboard.press(mac ? "Meta+ArrowDown" : "Control+End");
    await painted(page);
    if (rich) await editor.evaluate(observePresenceOwner);
    const clockBefore = rich
      ? await samplePresenceClock(page, { retryAfterPaint: () => painted(page) })
      : null;
    const trace = traced ? await startTypingTrace(page) : null;
    let traceResult;
    try {
      await page.evaluate((traced) => {
        const state = (window.__packagedEvents = {
          events: [],
          inputs: [],
          keys: [],
          longTasks: [],
          supported: PerformanceObserver.supportedEntryTypes.includes("event"),
        });
        state.onInput = (event) =>
          state.inputs.push({
            timestamp: performance.now(),
            trusted: event.isTrusted,
            type: event.inputType,
          });
        document.addEventListener("input", state.onInput, true);
        state.onKeyDown = (event) =>
          state.keys.push({
            timestamp: performance.now(),
            eventTimestamp: event.timeStamp,
            trusted: event.isTrusted,
            key: event.key,
          });
        if (traced) document.addEventListener("keydown", state.onKeyDown, true);
        if (state.supported) {
          state.observer = new PerformanceObserver((list) =>
            state.events.push(
              ...list.getEntries().map((e) => ({
                name: e.name,
                startTime: e.startTime,
                duration: e.duration,
                processingStart: e.processingStart,
                processingEnd: e.processingEnd,
                interactionId: e.interactionId,
              })),
            ),
          );
          state.observer.observe({ type: "event", durationThreshold: 16 });
        }
        state.longObserver = new PerformanceObserver((list) =>
          state.longTasks.push(
            ...list.getEntries().map((e) => ({ startTime: e.startTime, duration: e.duration })),
          ),
        );
        state.longObserver.observe({ type: "longtask" });
      }, Boolean(trace));
      // oxlint-disable-next-line typescript/await-thenable -- await needed: callers pass async callbacks
      await beforeInput();
      const samples = [];
      for (let index = 0; index < keystrokes; index++) {
        const start = await page.evaluate(
          (mark) => {
            if (mark) performance.mark(mark);
            return performance.now();
          },
          trace ? typingTraceMark(index, "before") : null,
        );
        await page.keyboard.press("x");
        if (index === keystrokes - 1) {
          // oxlint-disable-next-line typescript/await-thenable -- await needed: callers pass async callbacks
          await afterInput();
        }
        await painted(page);
        const end = await page.evaluate(
          (mark) => {
            if (mark) performance.mark(mark);
            return performance.now();
          },
          trace ? typingTraceMark(index, "after") : null,
        );
        samples.push({ index, start, end, dispatchToTwoRafMs: end - start });
        if (rich && index === keystrokes - 1) await editor.evaluate(recordPresenceOwnerLastKey);
        // An intentionally paced user workload, not a sleep used as a correctness assertion.
        if (!rich || index < keystrokes - 1)
          await delay(80, undefined, { signal: benchmarkSignal });
      }
      const clockSync = rich
        ? validatePresenceClocks(
            clockBefore,
            await samplePresenceClock(page, { retryAfterPaint: () => painted(page) }),
          )
        : null;
      await page.waitForFunction(
        (count) => window.__packagedEvents.inputs.length === count,
        keystrokes,
      );
      const timing = await page.evaluate(() => {
        const s = window.__packagedEvents;
        if (s.observer)
          s.events.push(
            ...s.observer.takeRecords().map((e) => ({
              name: e.name,
              startTime: e.startTime,
              duration: e.duration,
              processingStart: e.processingStart,
              processingEnd: e.processingEnd,
              interactionId: e.interactionId,
            })),
          );
        s.longTasks.push(
          ...s.longObserver
            .takeRecords()
            .map((e) => ({ startTime: e.startTime, duration: e.duration })),
        );
        s.observer?.disconnect();
        s.longObserver.disconnect();
        document.removeEventListener("input", s.onInput, true);
        document.removeEventListener("keydown", s.onKeyDown, true);
        return {
          supported: s.supported,
          events: s.events,
          inputs: s.inputs,
          keys: s.keys,
          longTasks: s.longTasks,
          timeOrigin: performance.timeOrigin,
        };
      });
      for (const sample of samples) {
        const events = timing.events.filter(
          (e) => e.startTime >= sample.start && e.startTime <= sample.end && e.interactionId > 0,
        );
        sample.inputToNextPaintMs = events.length
          ? Math.max(...events.map((e) => e.duration))
          : null;
        sample.events = events;
      }
      if (!timing.inputs.every((input) => input.trusted)) throw Error("Untrusted input observed");
      const typingWindow = rich
        ? { start: timing.keys[0].eventTimestamp, end: timing.keys.at(-1).eventTimestamp }
        : null;
      const peerTypingWindow = rich ? rebasePresenceWindow(typingWindow, clockBefore) : null;
      const ownerPresence =
        rich && arm === "solo" ? await editor.evaluate(readPresenceOwner, typingWindow) : undefined;
      let traceEvidence;
      if (trace) {
        traceResult = await stopTypingTraceAfterFrames(page, trace);
        const tracePath = join(dirname(active.logPath), `presence-${arm}-${name}.trace.json`);
        await writeFile(tracePath, traceResult.raw);
        const measured = measureTypingTrace(traceResult.events, samples, timing);
        samples.splice(0, samples.length, ...measured.samples);
        traceEvidence = {
          source: "EventLatency",
          categories: traceResult.categories,
          browser: traceResult.browser,
          path: tracePath,
          validation: measured.validation,
        };
      }
      return {
        name,
        mode,
        windowState,
        paragraphs: name === "small.md" ? 100 : 5000,
        openObservedMs,
        editActivationObservedMs,
        samples,
        ...timing,
        ...(traceEvidence
          ? { trace: traceEvidence, typingWindow, peerTypingWindow, clockSync, ownerPresence }
          : {}),
      };
    } finally {
      if (trace && !traceResult) await trace.stop();
    }
  }
  function parseNativeLaunchMarks(log) {
    const line = log.match(/\[desktop\] launch marks \(ms since process start\): ([^\r\n]+)/)?.[1];
    return line
      ? Object.fromEntries(
          [...line.matchAll(/([a-z-]+) (\d+(?:\.\d+)?)/g)].map((m) => [m[1], Number(m[2])]),
        )
      : null;
  }
  async function switchTo(page, index) {
    await page.getByTestId("workspace-switcher").click();
    const option = page
      .locator(
        `[data-testid="workspace-switcher-option"][data-workspace-id="perf4-package-${index}"]`,
      )
      .getByRole("button");
    // A trial click waits until the option is visible, stable and receives events: the menu's
    // entrance animation has settled. The timed click then lands at once, as a person's would.
    await option.click({ trial: true });
    const box = await option.boundingBox();
    if (!box) throw Error(`The switcher option for workspace-${index} has no box`);
    const priorOrdinal = await page.evaluate(() =>
      Math.max(
        0,
        ...performance
          .getEntriesByType("mark")
          .map((m) => Number(m.name.match(/^dohc:workspace-switch:(\d+):/)?.[1] ?? 0)),
      ),
    );
    await page.evaluate(() => {
      window.__switchLongTasks = { entries: [] };
      window.__switchLongTasks.observer = new PerformanceObserver((list) =>
        window.__switchLongTasks.entries.push(
          ...list.getEntries().map((e) => ({ startTime: e.startTime, duration: e.duration })),
        ),
      );
      window.__switchLongTasks.observer.observe({ type: "longtask" });
    });
    let profiler;
    if (profileRenderer) {
      profiler = await page.context().newCDPSession(page);
      await profiler.send("Profiler.enable");
      await profiler.send("Profiler.start");
    }
    const started = performance.now();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForFunction(
      (index) =>
        document.querySelector('[data-testid="workspace-switcher"]')?.textContent?.trim() ===
        `workspace-${index}`,
      index,
    );
    const selectedObservedMs = performance.now() - started;
    await ready(page);
    await page.waitForFunction(
      (index) =>
        document
          .querySelector('.tiptap[contenteditable="true"]')
          ?.textContent?.includes(`Workspace ${index}`),
      index,
    );
    await painted(page);
    const editablePaintObservedMs = performance.now() - started;
    // Native renderer marks remain available in release builds without the test bridge.
    await page.waitForFunction(
      (prior) => {
        const marks = performance.getEntriesByType("mark");
        const ordinal = Math.max(
          0,
          ...marks.map((m) => Number(m.name.match(/^dohc:workspace-switch:(\d+):/)?.[1] ?? 0)),
        );
        return (
          ordinal > prior &&
          [
            "session-admitted",
            "files-painted",
            "files-revalidated",
            "history-ready",
            "restored-active-surface-ready",
          ].every((phase) =>
            marks.some((m) => m.name.startsWith(`dohc:workspace-switch:${ordinal}:${phase}`)),
          )
        );
      },
      priorOrdinal,
      { timeout: 30000, polling: 25 },
    );
    const details = await page.evaluate((prior) => {
      const marks = performance
        .getEntriesByType("mark")
        .filter((m) => m.name.startsWith("dohc:workspace-switch:"));
      const ordinal = Math.max(...marks.map((m) => Number(m.name.split(":")[2])));
      const entries = marks
        .filter((m) => Number(m.name.split(":")[2]) === ordinal)
        .map((m) => ({ name: m.name, startTime: m.startTime }));
      const base = entries.find((m) => m.name.endsWith(":switch-start"))?.startTime;
      const phasesMs = Object.fromEntries(
        entries.map((m) => [
          m.name.split(":").slice(3).join(":"),
          base === undefined ? null : m.startTime - base,
        ]),
      );
      const tasks = window.__switchLongTasks;
      tasks.entries.push(
        ...tasks.observer
          .takeRecords()
          .map((e) => ({ startTime: e.startTime, duration: e.duration })),
      );
      tasks.observer.disconnect();
      return {
        ordinal,
        phasesMs,
        entries,
        rendererTimeOrigin: performance.timeOrigin,
        longTasks: tasks.entries,
        priorOrdinal: prior,
      };
    }, priorOrdinal);
    let cpuProfilePath = null;
    if (profiler) {
      const { profile } = await profiler.send("Profiler.stop");
      cpuProfilePath = join(output, `renderer-switch-${++profileOrdinal}.cpuprofile`);
      await json(cpuProfilePath, profile);
      await profiler.detach();
    }
    return {
      to: index,
      selectedObservedMs,
      editablePaintObservedMs,
      allPhasesObservedMs: performance.now() - started,
      ...details,
      cpuProfilePath,
    };
  }
  async function snapshot(pid) {
    if (mac) return snapshotMacProcesses(pid, { signal: benchmarkSignal });
    const { stdout } = await exec(
      "pwsh.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(dirname(fileURLToPath(import.meta.url)), "packaged-process-snapshot.ps1"),
        "-AppProcessId",
        String(pid),
      ],
      { windowsHide: true, signal: benchmarkSignal, timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  }
  async function setWindowState(instance, state) {
    const cdpTitle = await instance.page.title();
    const cdpUrl = instance.page.url();
    const result = await windowController.request({
      pid: instance.child.pid,
      binary,
      title: cdpTitle,
      state,
    });
    return { ...result, cdpTitle, cdpUrl };
  }
  async function idle(instance, state) {
    const windowState = await setWindowState(instance, state);
    if (state === "visible") await instance.page.bringToFront();
    const domVisibility = await instance.page.evaluate(() => document.visibilityState);
    const samples = [await snapshot(instance.child.pid)];
    const started = performance.now();
    while (performance.now() - started < idleSeconds * 1000) {
      await delay(
        Math.min(5000, Math.max(1, idleSeconds * 1000 - (performance.now() - started))),
        undefined,
        { signal: benchmarkSignal },
      );
      samples.push(await snapshot(instance.child.pid));
    }
    const deltas = {
      cpuMs: 0,
      readBytes: 0,
      writeBytes: 0,
      otherBytes: 0,
      readOperations: 0,
      writeOperations: 0,
      otherOperations: 0,
    };
    const intervals = [];
    for (let i = 1; i < samples.length; i++) {
      const before = new Map(samples[i - 1].processes.map((p) => [`${p.pid}:${p.createdAt}`, p]));
      const delta = Object.fromEntries(Object.keys(deltas).map((key) => [key, 0]));
      for (const p of samples[i].processes) {
        const previous = before.get(`${p.pid}:${p.createdAt}`);
        if (previous) for (const key of Object.keys(delta)) delta[key] += p[key] - previous[key];
      }
      for (const key of Object.keys(deltas)) deltas[key] += delta[key];
      intervals.push(delta);
    }
    const elapsedMs = samples.at(-1).completedAtMs - samples[0].completedAtMs;
    const totals = samples.map((s) => ({
      privateBytes: s.processes.reduce((n, p) => n + p.privateBytes, 0),
      workingSetBytes: s.processes.reduce((n, p) => n + p.workingSetBytes, 0),
      processCount: s.processes.length,
    }));
    await setWindowState(instance, "visible");
    await instance.page.bringToFront();
    return {
      state,
      windowState,
      domVisibility,
      elapsedMs,
      deltas,
      cpuPercentOneLogicalCore: (100 * deltas.cpuMs) / elapsedMs,
      contextSwitches: null,
      hardwareWakeups: null,
      totals,
      samples,
      intervals,
    };
  }

  // Installs a self-contained renderer observer before the harness sends the input that it
  // times, so the trigger cannot be missed. The returned function awaits the observation.
  async function armSurface(page, observer, surfaceOptions) {
    await page.evaluate(
      `(() => { window.__dohcSurface = (${observer.toString()})(${JSON.stringify(surfaceOptions)}); window.__dohcSurface.catch(() => {}); })()`,
    );
    return async () => {
      const observed = await page.evaluate(() => window.__dohcSurface);
      if (observed.triggerTrusted === false || observed.submitTrusted === false)
        throw Error("Untrusted trigger observed");
      return observed;
    };
  }
  async function filesListed(page, rootEntries) {
    await showExplorer(page, "files");
    const started = performance.now();
    await page.waitForFunction(
      (expected) =>
        Number(
          document
            .querySelector('[data-testid="file-tree"] [data-testid="tree-row"][aria-level="1"]')
            ?.getAttribute("aria-setsize"),
        ) >= expected,
      rootEntries,
      { timeout: 120000, polling: 100 },
    );
    return { rootEntries, waitObservedMs: performance.now() - started };
  }
  const surfaces = {
    goTo: {
      name: "Go to",
      shortcut: "ControlOrMeta+p",
      key: "p",
      palette: '[data-testid="quick-open"]',
      input: '[data-testid="quick-open"] input[aria-label="File"]',
      option: '[data-testid="quick-open"] [role="option"]',
    },
    commandPalette: {
      name: "Command palette",
      shortcut: "ControlOrMeta+Shift+P",
      key: "p",
      palette: '[data-testid="command-palette"]',
      input: '[data-testid="command-palette"] input[aria-label="Command"]',
      option: '[data-testid="command-palette"] [role="option"]',
    },
  };
  const GO_TO_QUERY = "fixture-004242";
  // fixture-004242.txt holds `Workspace <n>, fixture 4242.`
  const GO_TO_TEXT = "fixture 4242.";
  const CHAT_TITLE = "Long history";
  const CHAT_BURST_MESSAGES = 30;
  const SEARCH_QUERIES = ["fixture", "fixture 4242."];
  const TYPED_SEARCH_QUERY = "fixture 4242.";
  // Both editor documents contain this word, so the soak search hits with the default fixture.
  const SOAK_SEARCH_QUERY = "Performance";
  const fromTrigger = (observed) => ({
    keydownToReadyMs: observed.matchedMs - observed.triggerMs,
    keydownToPaintedMs: observed.paintedMs - observed.triggerMs,
  });
  async function openPalette(page, surface, readyWhen) {
    if (await page.locator(surface.palette).count()) throw Error(`${surface.name} is already open`);
    const settle = await armSurface(page, observeSurface, {
      trigger: "keydown",
      triggerKey: surface.key,
      target: readyWhen === "first-row" ? surface.option : surface.input,
      focused: surface.input,
      countSelector: surface.option,
    });
    const started = performance.now();
    await page.keyboard.press(surface.shortcut);
    const observed = await settle();
    return {
      shortcut: surface.shortcut,
      readyWhen,
      observedMs: performance.now() - started,
      ...fromTrigger(observed),
      optionCount: observed.count,
      observed,
    };
  }
  // Go to's typing outlasts the entrance animation. Waiting for it here gives the command palette's
  // warm reopen the same settled start instead of interrupting the cold open's animation.
  async function closePalette(page, surface) {
    await page.waitForFunction(
      (selector) => {
        for (let node = document.querySelector(selector); node; node = node.parentElement) {
          if (node.getAnimations().some((animation) => animation.playState === "running"))
            return false;
        }
        return true;
      },
      surface.palette,
      { timeout: 10000 },
    );
    await page.keyboard.press("Escape");
    await page.locator(surface.palette).waitFor({ state: "detached", timeout: 10000 });
  }
  async function typeInPalette(page, surface, query) {
    const keystrokes = [];
    let typed = "";
    for (const character of query) {
      typed += character;
      // Ready means the input echoes the prefix and the first row's highlight is the whole prefix.
      // The palette ranks and highlights in one render, so a row still ranked for the previous
      // prefix highlights fewer characters and cannot end the key.
      const settle = await armSurface(page, observeSurface, {
        trigger: "keydown",
        triggerKey: character,
        target: surface.input,
        value: typed,
        highlightEquals: typed,
        countSelector: surface.option,
      });
      const started = performance.now();
      await page.keyboard.press(character);
      const observed = await settle();
      keystrokes.push({
        character,
        typed,
        observedMs: performance.now() - started,
        ...fromTrigger(observed),
        optionCount: observed.count,
        firstOption: observed.firstText,
      });
    }
    return keystrokes;
  }
  async function goTo(page) {
    const cold = await openPalette(page, surfaces.goTo, "editable-input");
    const keystrokes = await typeInPalette(page, surfaces.goTo, GO_TO_QUERY);
    const firstOption = keystrokes.at(-1).firstOption;
    if (firstOption !== `${GO_TO_QUERY}.txt`)
      throw Error(`Go to ranked ${JSON.stringify(firstOption)} first for ${GO_TO_QUERY}`);
    await closePalette(page, surfaces.goTo);
    const warm = await openPalette(page, surfaces.goTo, "editable-input");
    await closePalette(page, surfaces.goTo);
    return {
      query: GO_TO_QUERY,
      cold,
      keystrokes,
      firstOption,
      warm,
      warmAfterOpen: await goToWarmAfterOpen(page),
    };
  }
  // Opens the queried file through Go to and waits for its text, outside the timing, then times a
  // warm reopen. The tab is selected before the file's text loads, so the tab alone is not enough.
  async function goToWarmAfterOpen(page) {
    await openPalette(page, surfaces.goTo, "editable-input");
    await page.locator(surfaces.goTo.input).fill(GO_TO_QUERY);
    const opened = `${GO_TO_QUERY}.txt`;
    await page.waitForFunction(
      ({ option, opened }) => document.querySelector(option)?.textContent?.includes(opened),
      { option: surfaces.goTo.option, opened },
      { timeout: 60000 },
    );
    await page.keyboard.press("Enter");
    await page.locator(surfaces.goTo.palette).waitFor({ state: "detached", timeout: 10000 });
    await page
      .locator(
        `[data-editor-group-id][data-active="true"] [role="tab"][aria-selected="true"][data-testid$="${opened}"]`,
      )
      .waitFor({ timeout: 60000 });
    await page.waitForFunction(
      (text) =>
        document
          .querySelector(
            '[data-editor-group-id][data-active="true"] [data-testid="view-text-editor"]',
          )
          ?.textContent?.includes(text),
      GO_TO_TEXT,
      { timeout: 60000 },
    );
    await painted(page);
    const warm = await openPalette(page, surfaces.goTo, "editable-input");
    await closePalette(page, surfaces.goTo);
    return { opened, ...warm };
  }
  async function commandPalette(page) {
    const cold = await openPalette(page, surfaces.commandPalette, "first-row");
    await closePalette(page, surfaces.commandPalette);
    const warm = await openPalette(page, surfaces.commandPalette, "first-row");
    await closePalette(page, surfaces.commandPalette);
    return { cold, warm };
  }
  async function openSearchView(page) {
    const settle = await armSurface(page, observeSurface, {
      trigger: "click",
      target: '[data-testid="search-input"]',
      focused: '[data-testid="search-input"]',
    });
    const started = performance.now();
    await page.getByTestId("activity-search").click();
    const observed = await settle();
    return {
      observedMs: performance.now() - started,
      clickToInputFocusedMs: observed.matchedMs - observed.triggerMs,
      clickToPaintedMs: observed.paintedMs - observed.triggerMs,
    };
  }
  async function searchQuery(page, query, open) {
    const settle = await armSurface(page, observeSearchSubmit, { timeoutMs: 180000 });
    const input = page.getByTestId("search-input");
    await input.fill(query);
    const started = performance.now();
    await input.press("Enter");
    const observed = await settle();
    return {
      query,
      open,
      observedMs: performance.now() - started,
      submitToFirstResultMs:
        observed.firstResultPaintedMs === null
          ? null
          : observed.firstResultPaintedMs - observed.submitMs,
      submitToSettledMs: observed.settledPaintedMs - observed.submitMs,
      debounceFiredBeforeSubmit: observed.debounceFiredBeforeSubmit,
      sawUpdating: observed.sawUpdating,
      summary: observed.summary,
      limitHit: observed.limitHit,
      rowsRendered: observed.rowsRendered,
      observed,
    };
  }
  async function search(page) {
    const open = await openSearchView(page);
    const results = [];
    for (const [index, query] of SEARCH_QUERIES.entries())
      results.push(await searchQuery(page, query, index === 0 ? open : null));
    return results;
  }
  // Types the query one key at a time into a cleared Search input. Earlier rows stay on screen
  // while a newer search runs, and the engine trims the query before it highlights. Every key waits
  // for its own search, with a new search id. A key whose trimmed query is new ends when the first
  // result's highlight equals it. A key that leaves the trimmed query unchanged, such as a space,
  // shows the same rows and highlight, so it ends when that search completes. Both end at the first
  // animation frame after.
  async function typedSearch(page) {
    const input = page.getByTestId("search-input");
    const view = '[data-testid="search-view"]';
    const row = `${view} [data-testid="search-result-row"]`;
    await input.fill("");
    await page.waitForFunction((row) => !document.querySelector(row), row, { timeout: 30000 });
    await painted(page);
    const keystrokes = [];
    let typed = "",
      highlighted = "";
    for (const character of TYPED_SEARCH_QUERY) {
      typed += character;
      const trimmed = typed.trim();
      const endedOn = trimmed === highlighted ? "complete" : "highlight";
      highlighted = trimmed;
      const settle = await armSurface(page, observeSurface, {
        trigger: "keydown",
        triggerKey: character,
        target: `${row} mark`,
        textEquals: trimmed,
        countSelector: row,
        attributeChanged: { selector: view, name: "data-search-id" },
        ...(endedOn === "complete"
          ? { attributeEquals: { selector: view, name: "data-state", value: "complete" } }
          : {}),
        timeoutMs: 120000,
      });
      const started = performance.now();
      await page.keyboard.press(character === " " ? "Space" : character);
      const observed = await settle();
      keystrokes.push({
        character,
        typed,
        observedMs: performance.now() - started,
        keydownToResultsPaintedMs: observed.paintedMs - observed.triggerMs,
        endedOn,
        matchedIn: observed.matchedIn,
        rowsRendered: observed.count,
      });
    }
    return { query: TYPED_SEARCH_QUERY, keystrokes };
  }
  function cliReady(profile) {
    return waitUntil(
      () =>
        Promise.all(
          ["dohc-cli-endpoint", "dohc-cli-token"].map((name) => stat(join(profile, name))),
        ).then(
          () => true,
          () => false,
        ),
      60000,
    );
  }
  async function seedChat(
    instance,
    workspace,
    runDir,
    { title = CHAT_TITLE, messages = chatMessages, mode = "replies", log = "chat-seed.log" } = {},
  ) {
    const profile = instance.fixture.profile;
    await cliReady(profile);
    // The benchmark runs only on Windows, so one job object holds every CLI launcher and worker the
    // seed script starts, and the job kills them when its owner exits. The runner settles after the
    // pipes close and ends the job on timeout or interrupt. It writes both streams to chat-seed.log,
    // and a failure rejects with that log's path.
    const { stdout } = await runOwnedCommand(
      process.execPath,
      [seedScript, cliLauncher, title, String(messages), mode],
      {
        cwd: workspace.rootPath,
        env: { ...env, DOHC_STATE_DIR: profile, NODE_NO_WARNINGS: "1" },
        timeoutMs: messages * 30000,
        log: join(runDir, log),
        signal: benchmarkSignal,
      },
    );
    return {
      ...JSON.parse(stdout.trim().split(/\r?\n/).at(-1)),
      seededThrough: seedScript,
      cliLauncher,
    };
  }
  async function chatChannel(page, slug) {
    const chatsButton = page.getByTestId("activity-chat-list");
    if ((await chatsButton.getAttribute("aria-pressed", { timeout: 30000 })) !== "true") {
      await chatsButton.click();
    }
    const chats = page.getByRole("region", { name: "Chats", exact: true });
    const channel = chats
      .getByTestId("explorer-chat-row")
      .and(chats.getByTitle(new RegExp("^" + RegExp.escape(slug) + "$", "i")));
    await channel.waitFor({ timeout: 60000 });
    return channel;
  }
  // An agent posts through the CLI while a note is open: one post and its replies. CPU runs from a
  // quiet app to the app settling again after the last post; the CLI processes are not the app's.
  // Quiet includes the renderer, so the closing snapshot keeps its work on the last reply.
  const CHAT_BURST_QUIET = ["main", "renderer", "engine"];
  async function chatBurst(instance, runDir) {
    const { fixture } = instance,
      pid = instance.child.pid;
    await cliReady(fixture.profile);
    const quiet = await waitForQuiet({
      sample: () => snapshot(pid),
      appPid: pid,
      kinds: CHAT_BURST_QUIET,
      signal: benchmarkSignal,
    });
    // Traced around the posts only: a running trace keeps the app above the quiet threshold.
    const seed = await traced(instance.page, "chat-burst", () =>
      seedChat(instance, fixture.workspaces[0], runDir, {
        title: "Burst",
        messages: CHAT_BURST_MESSAGES,
        log: "chat-burst.log",
      }),
    );
    const settled = await waitForQuiet({
      sample: () => snapshot(pid),
      appPid: pid,
      kinds: CHAT_BURST_QUIET,
      signal: benchmarkSignal,
    });
    return {
      messages: CHAT_BURST_MESSAGES,
      seed,
      elapsedMs: settled.snapshot.completedAtMs - quiet.snapshot.completedAtMs,
      cpuMs: cpuByKind(quiet.snapshot, settled.snapshot, pid),
      quiet: {
        kinds: CHAT_BURST_QUIET,
        beforeWaitedMs: quiet.waitedMs,
        afterWaitedMs: settled.waitedMs,
      },
    };
  }
  // Seeds `--chat-messages` top-level #general posts, opens the channel and waits until its feed has
  // loaded all of them, then types into the channel's composer. A textarea's value change fires no
  // mutation for a DOM observer to see, so each key is timed as presence typing is: its EventLatency
  // trace slice, from the key's generation to the frame that presented it.
  async function chatComposer(instance, runDir) {
    const { page } = instance;
    const seed = await seedChat(instance, instance.fixture.workspaces[0], runDir, {
      title: "Composer",
      messages: chatMessages,
      mode: "posts",
      log: "chat-composer-seed.log",
    });
    await (await chatChannel(page, seed.channel)).click();
    const view = '[data-testid="chats-channel-view"]';
    const feed = `${view} [data-testid="chats-feed-column"]`;
    // The feed is virtualised and mounts only the rows near the viewport, so count the feed's
    // length, which every row carries in aria-setsize, not its cards.
    const loaded = await page
      .waitForFunction(
        ({ feed, posts }) =>
          document.querySelector(`${feed} [role="listitem"]`)?.getAttribute("aria-setsize") ===
            String(posts) && !document.querySelector(`${feed} [data-pending-state]`),
        { feed, posts: seed.posts },
        { timeout: 120000, polling: 50 },
      )
      .then(
        () => true,
        () => false,
      );
    if (!loaded) {
      const listed = await page
        .locator(`${feed} [role="listitem"]`)
        .first()
        .getAttribute("aria-setsize", { timeout: 1000 })
        .catch(() => null);
      throw Error(
        `The #general feed never listed the ${seed.posts} seeded posts; it listed ${listed ?? "none"}`,
      );
    }
    await painted(page);
    const postCardsMounted = await page.locator(`${feed} [data-testid="chats-post-card"]`).count();
    if (postCardsMounted < 1) throw Error("The #general feed loaded but mounted no post card");
    const composer = `${view} textarea[data-testid$="-composer"]`;
    await page.waitForFunction(
      (composer) => document.querySelector(composer)?.disabled === false,
      composer,
      { timeout: 60000 },
    );
    await page.locator(composer).click();
    await painted(page);
    const trace = await startTypingTrace(page);
    let traceResult;
    try {
      await page.evaluate(() => {
        const keys = (window.__composerKeys = []);
        window.__composerOnKey = (event) =>
          keys.push({
            timestamp: performance.now(),
            eventTimestamp: event.timeStamp,
            trusted: event.isTrusted,
            key: event.key,
          });
        document.addEventListener("keydown", window.__composerOnKey, true);
      });
      const mark = (name) =>
        page.evaluate((name) => {
          performance.mark(name);
          return performance.now();
        }, name);
      const samples = [];
      let typed = "";
      for (let index = 0; index < keystrokes; index++) {
        typed += "x";
        const start = await mark(typingTraceMark(index, "before"));
        await page.keyboard.press("x");
        // The after mark follows the frame that shows the key, so the key's slice ends between marks.
        await page.waitForFunction(
          ({ composer, typed }) =>
            document.activeElement === document.querySelector(composer) &&
            document.activeElement.value === typed,
          { composer, typed },
          { timeout: 30000, polling: "raf" },
        );
        await painted(page);
        samples.push({ index, start, end: await mark(typingTraceMark(index, "after")) });
        // An intentionally paced user workload, as in editor typing.
        await delay(80, undefined, { signal: benchmarkSignal });
      }
      const keys = await page.evaluate(() => {
        document.removeEventListener("keydown", window.__composerOnKey, true);
        return window.__composerKeys;
      });
      traceResult = await stopTypingTraceAfterFrames(page, trace);
      const tracePath = join(runDir, "chat-composer.trace.json");
      await writeFile(tracePath, traceResult.raw);
      const measured = measureTypingTrace(traceResult.events, samples, { keys, events: [] });
      if (!measured.validation.pass)
        throw Error(
          "Composer typing trace validation failed: " + measured.validation.problems.join("; "),
        );
      return {
        seed,
        posts: seed.posts,
        postCardsMounted,
        composer: await page.locator(composer).getAttribute("data-testid"),
        trace: {
          source: "EventLatency",
          categories: traceResult.categories,
          browser: traceResult.browser,
          path: tracePath,
          validation: measured.validation,
        },
        samples: measured.samples.map((sample) => ({
          index: sample.index,
          keydownToPaintedMs: sample.inputToNextPaintMs,
          trace: sample.trace,
        })),
      };
    } finally {
      if (!traceResult) await trace.stop();
    }
  }
  async function openChatHistory(page, seed) {
    const channel = await chatChannel(page, seed.channel);
    const card = '[data-testid="chats-channel-view"] [data-testid="chats-post-card"]';
    const channelSettle = await armSurface(page, observeSurface, {
      trigger: "click",
      target: card,
      countSelector: card,
    });
    const channelStarted = performance.now();
    await channel.click();
    const channelObserved = await channelSettle();
    const channelObservedMs = performance.now() - channelStarted;
    const domThreadId = await page.evaluate(seededPostThreadId, { title: seed.title });
    const comment =
      '[data-testid="chats-thread-view"] [data-testid="chats-comments"] [data-testid="chats-message"]';
    // One observer, armed before the click, carries both milestones from the same trigger timestamp.
    const threadSettle = await armSurface(page, observeSurface, {
      trigger: "click",
      target: comment,
      fullCount: seed.messages - 1,
      countSelector: comment,
      timeoutMs: 120000,
    });
    const threadStarted = performance.now();
    await page
      .locator(`${card}[data-thread-id="${domThreadId}"]`)
      .getByTestId("chats-post-title")
      .click();
    const thread = await threadSettle();
    return {
      seed,
      channelOpen: {
        observedMs: channelObservedMs,
        clickToPostsPaintedMs: channelObserved.paintedMs - channelObserved.triggerMs,
        postCards: channelObserved.count,
        observed: channelObserved,
      },
      threadOpen: {
        domThreadId,
        observedMs: performance.now() - threadStarted,
        clickToFirstCommentPaintedMs: thread.paintedMs - thread.triggerMs,
        clickToAllCommentsPaintedMs:
          thread.fullPaintedMs === null ? null : thread.fullPaintedMs - thread.triggerMs,
        allCommentsTimedOut: thread.fullTimedOut,
        commentRowsRendered: thread.count,
        observed: thread,
      },
    };
  }
  async function openCollection(page, folder) {
    const row = `[data-testid="tree-row"][data-path="${folder}"]`;
    const indexedStarted = performance.now();
    await page.locator(`${row}[data-collection="true"]`).waitFor({ timeout: 120000 });
    const indexedWaitObservedMs = performance.now() - indexedStarted;
    const gridRow = '[data-testid="collection-page"] [role="row"][data-index]';
    const settle = await armSurface(page, observeSurface, {
      trigger: "click",
      target: gridRow,
      countSelector: gridRow,
      timeoutMs: 120000,
    });
    const started = performance.now();
    await page.locator(row).click();
    const observed = await settle();
    const ariaRowCount = Number(
      await page
        .locator('[data-testid="collection-page"] [role="grid"]')
        .getAttribute("aria-rowcount"),
    );
    return {
      folder,
      records,
      indexedWaitObservedMs,
      observedMs: performance.now() - started,
      clickToFirstRowMs: observed.matchedMs - observed.triggerMs,
      clickToRowsPaintedMs: observed.paintedMs - observed.triggerMs,
      rowsRendered: observed.count,
      loadedRecords: ariaRowCount - 1,
      observed,
    };
  }
  // The automation phase: one document and one dataset Collection, one Button per case on a trigger record.
  const cliModule = join(cli, "src/index.ts");
  const tsxLoader = pathToFileURL(createRequire(join(cli, "package.json")).resolve("tsx")).href;
  const { load: loadYaml } = require("js-yaml");
  async function datasetCli(instance, runDir, name, request, timeoutMs) {
    const requestPath = join(runDir, `dataset-${name}.json`);
    await json(requestPath, { ...request, cliModule });
    // The same job object as chat seeding owns this process and anything it starts.
    const { stdout } = await runOwnedCommand(
      process.execPath,
      ["--import", tsxLoader, datasetCliScript, requestPath],
      {
        cwd: instance.fixture.workspaces[0].rootPath,
        env: { ...env, DOHC_STATE_DIR: instance.fixture.profile, NODE_NO_WARNINGS: "1" },
        timeoutMs,
        quietStdout: true,
        log: join(runDir, `dataset-${name}.log`),
      },
    );
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  }
  // A button can run once main has said which automation it runs.
  async function buttonReady(page, name, timeout = 120000) {
    await page.waitForFunction(
      (name) => {
        const button = [...document.querySelectorAll("button[aria-label]")].find(
          (candidate) => candidate.getAttribute("aria-label") === name,
        );
        return Boolean(button) && !button.hasAttribute("aria-disabled");
      },
      name,
      { timeout, polling: 100 },
    );
  }
  // The engine indexes records a writer dropped on disk after the Collection appears. The table pages on
  // demand, so the harness scrolls it to the end until it holds every record, then back to the top.
  async function tableHolds(page, expected, timeoutMs = 180000) {
    const started = performance.now();
    const scroll = (to) =>
      page.evaluate((to) => {
        // The grid is the table's scroller; scrolling it near the end pages in more records.
        const grid = document.querySelector('[data-testid="collection-page"] [role="grid"]');
        if (!grid) return null;
        grid.scrollTop = to === "end" ? grid.scrollHeight : 0;
        return Number(grid.getAttribute("aria-rowcount")) - 1;
      }, to);
    for (let held = await scroll("end"); held !== expected; held = await scroll("end")) {
      if (performance.now() - started > timeoutMs)
        throw Error(
          `The Collection table held ${held} of ${expected} records after ${timeoutMs}ms`,
        );
      await delay(250, undefined, { signal: benchmarkSignal });
    }
    await scroll("top");
    return performance.now() - started;
  }
  // Installs the observer, then presses with trusted input. Returns the pending observation in an object,
  // so awaiting the press does not also await the run.
  async function press(page, name, field, label) {
    const options = {
      button: name,
      texts: outcomeTexts(field, label),
      landed: `Ran ${field}`,
      timeoutMs: CASE_TIMEOUT_MS,
    };
    await page.evaluate(
      `(() => { window.__dohcAutomation = (${observeAutomationRun.toString()})(${JSON.stringify(options)}); window.__dohcAutomation.catch(() => {}); })()`,
    );
    await page.getByRole("button", { name, exact: true }).click();
    const settled = page.evaluate(() => window.__dohcAutomation);
    void settled.catch(() => {});
    return { settled };
  }
  async function sampleDuring(settled, pid, root, automation) {
    let done = false;
    const finished = settled.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    const snapshots = [];
    let headerPeakBytes = 0;
    while (!done) {
      snapshots.push(await snapshot(pid));
      headerPeakBytes = Math.max(
        headerPeakBytes,
        (await journalBytes(root, automation)).headerBytes,
      );
      await Promise.race([finished, delay(1000, undefined, { signal: benchmarkSignal })]);
    }
    return { snapshots, headerPeakBytes };
  }
  async function verifyDocuments(root, spec, outcome, createdPaths) {
    const started = performance.now();
    for (;;) {
      const verification = verifyCase(
        spec,
        outcome,
        await readDocumentCase(root, spec, loadYaml, createdPaths),
      );
      // Settlement writes the Markdown after the run settles.
      if (verification.ok || performance.now() - started > 120000)
        return {
          ...verification,
          settledOnDiskObservedMs: verification.ok ? performance.now() - started : null,
        };
      await delay(500, undefined, { signal: benchmarkSignal });
    }
  }
  async function automationCase(instance, runDir, kind, spec, surface) {
    const { page } = instance,
      pid = instance.child.pid,
      workspace = instance.fixture.workspaces[0],
      root = workspace.rootPath;
    const name = `${spec.name} for ${surface.label}`,
      automation = automationOf(kind, spec.name);
    if (!(await page.getByRole("button", { name, exact: true }).isVisible())) await surface.open();
    await buttonReady(page, name);
    await dismissToasts(page);
    const previousRuns = await readRunJournal(root, automation);
    const previousNotices = await readAutomationNotices(page);
    const quiet = await waitForQuiet({
      sample: () => snapshot(pid),
      appPid: pid,
      signal: benchmarkSignal,
    });
    const before = quiet.snapshot;
    const { settled } = await press(page, name, spec.name, surface.label);
    // The closing snapshot starts as the run settles, not after sampling or typing ends.
    const closing = settled.then(() => snapshot(pid));
    void closing.catch(() => {});
    const typed = spec.contention ? typing(page, "small.md") : null;
    void typed?.catch(() => {});
    const during = await sampleDuring(settled, pid, root, automation);
    const observed = await settled;
    const after = await closing;
    const typingResult = typed ? await typed : null;
    const runs = await readRunJournal(root, automation);
    const run = runForPress(runs, previousRuns);
    const notice =
      observed.outcome === "failed"
        ? noticeForPress(
            await readAutomationNotices(page),
            previousNotices,
            workspace.workspaceId,
            automation,
          )
        : null;
    const outcome = classifyOutcome(observed, notice?.body);
    const verification =
      kind === "document"
        ? await verifyDocuments(root, spec, outcome, run?.createdPaths ?? [])
        : verifyCase(
            spec,
            outcome,
            (
              await datasetCli(
                instance,
                runDir,
                `list-${spec.name}`,
                datasetListRequest(surface.setup, workspace.workspaceId, spec.name),
                120000,
              )
            ).rows.map(datasetRowValues),
          );
    const triggerEpochMs = observed.installedEpochMs + observed.triggerMs - observed.installedMs;
    // Keystroke N is the Nth trusted input event, which the renderer stamped when it arrived.
    const samplesDuringRun =
      typingResult?.inputs.filter(
        (input) => input.timestamp >= observed.triggerMs && input.timestamp <= observed.matchedMs,
      ).length ?? null;
    // A contention case that settled before the first keystroke arrived measured no contention.
    const overlapped = !spec.contention || spec.expected !== "done" || samplesDuringRun > 0;
    return {
      kind,
      name: spec.name,
      fixtureSha256: spec.fixtureSha256,
      expected: spec.expected,
      outcome,
      reason: notice?.body ?? observed.text,
      pass: outcome === spec.expected && verification.ok && overlapped,
      matches: spec.matches,
      plannedAssignments: spec.assignments,
      visibility: verification.visibility,
      verification,
      triggerTrusted: observed.triggerTrusted,
      triggerToSettledPaintedMs: observed.paintedMs - observed.triggerMs,
      triggerToSettledMatchedMs: observed.matchedMs - observed.triggerMs,
      startMs: run ? run.startedAtMs - triggerEpochMs : null,
      runMs: Number.isFinite(run?.finishedAtMs) ? run.finishedAtMs - run.startedAtMs : null,
      findMs: run?.findMs ?? null,
      planMs: run?.planMs ?? null,
      writeMs: run?.writeMs ?? null,
      writes: run?.writes ?? null,
      appendMs: run?.appendMs ?? null,
      appendCount: run?.appendCount ?? null,
      journal: { runs: run ? [run] : [], headerPeakBytesSampled: during.headerPeakBytes },
      elapsedMs: after.completedAtMs - before.completedAtMs,
      cpuMs: cpuByKind(before, after, pid),
      peakBytes: peakByKind([before, ...during.snapshots, after], pid),
      longTasks: observed.longTasks.filter(
        (task) =>
          task.startTime + task.duration >= observed.triggerMs &&
          task.startTime <= observed.paintedMs,
      ),
      quiet: { waitedMs: quiet.waitedMs, busyShare: quiet.busyShare },
      typing: typingResult && { ...typingResult, samplesDuringRun },
    };
  }
  async function automationKind(instance, runDir, kind, cases, surface, result) {
    for (const spec of cases) await buttonReady(instance.page, `${spec.name} for ${surface.label}`);
    for (const spec of cases) {
      const record = await automationCase(instance, runDir, kind, spec, surface);
      result.cases.push(record);
      await json(join(output, "result.json"), receipt);
      console.log(
        JSON.stringify({
          label,
          phase: "automation-case",
          kind,
          name: spec.name,
          expected: record.expected,
          outcome: record.outcome,
          pass: record.pass,
          ms: Math.round(record.triggerToSettledPaintedMs),
        }),
      );
    }
  }
  // Writes into data.collectionAutomations as it goes, so a failed run keeps the cases it finished.
  async function automationPhase(instance, runDir, data) {
    const { page, fixture } = instance,
      workspace = fixture.workspaces[0];
    const cases = automationCases({ findCap, writeCap });
    const result = (data.collectionAutomations = {
      findCap,
      writeCap,
      fixtureSha256: automationFixtureDigest(cases),
      document: { cases: [] },
      dataset: { cases: [] },
    });
    // Written as an agent writes files: the schema and automations first, then the records.
    const files = documentAutomationFiles(cases);
    const written = performance.now();
    await mkdir(join(workspace.rootPath, DOCUMENT_FOLDER));
    for (let begin = 0; begin < files.length; begin += 32) {
      benchmarkSignal.throwIfAborted();
      await Promise.all(
        files
          .slice(begin, begin + 32)
          .map((file) => writeFile(join(workspace.rootPath, file.path), file.content)),
      );
    }
    await page
      .locator(`[data-testid="tree-row"][data-path="${DOCUMENT_FOLDER}"][data-collection="true"]`)
      .waitFor({ timeout: 120000 });
    result.document.seed = {
      files: files.length,
      collectionObservedMs: performance.now() - written,
    };
    const documents = {
      label: TRIGGER.document.label,
      open: () => page.locator(`[data-testid="tree-row"][data-path="${DOCUMENT_FOLDER}"]`).click(),
    };
    await documents.open();
    result.document.seed.tableHoldsAllObservedMs = await tableHolds(
      page,
      files.filter((file) => file.path.endsWith(".md")).length,
    );
    // The app drops a reread of automations.yaml that waited over 30s for the engine to take in the
    // records, and does not retry it, so the buttons stay disabled. Write it again once and record that.
    const first = `${cases[0].name} for ${documents.label}`;
    result.document.seed.automationsRewritten = await buttonReady(page, first, 30000).then(
      () => false,
      async () => {
        benchmarkSignal.throwIfAborted();
        const automations = files.find((file) => file.path.endsWith("automations.yaml"));
        await writeFile(join(workspace.rootPath, automations.path), automations.content);
        return true;
      },
    );
    await automationKind(instance, runDir, "document", cases, documents, result.document);

    await cliReady(fixture.profile);
    // The fixture names no computer for the workspace's Collections, so no store opens until a person keeps them here.
    await showExplorer(page, "home");
    const collections = page.getByRole("region", { name: "Collections", exact: true });
    await collections.getByRole("button", { name: "Use this computer", exact: true }).click();
    await page.getByTestId("collections-refusal").waitFor({ state: "hidden" });
    const setup = await datasetCli(
      instance,
      runDir,
      "setup",
      datasetSetupRequest(cases, workspace.workspaceId),
      600000,
    );
    result.dataset.seed = setup;
    await writeFile(
      join(workspace.rootPath, DATASET_FOLDER, "automations.yaml"),
      automationsYaml(cases, "dataset"),
    );
    const opener = page.locator(
      `[data-testid="tree-row"][data-path="${DATASET_FOLDER}"][data-collection="true"]`,
    );
    const datasets = {
      label: TRIGGER.dataset.label,
      setup,
      open: async () => {
        await showExplorer(page, "home");
        await opener.waitFor({ timeout: 120000 });
        await opener.click();
      },
    };
    await datasets.open();
    await automationKind(instance, runDir, "dataset", cases, datasets, result.dataset);
  }
  async function soak(instance, data, runDir) {
    const page = instance.page;
    const sample = async (cycle) => ({
      cycle,
      ...aggregateByKind(await snapshot(instance.child.pid), instance.child.pid),
    });
    const result = (data.soak = {
      minutes: soakMinutes,
      searchQuery: SOAK_SEARCH_QUERY,
      goToQuery: "small",
      cycles: [],
      samples: [await sample(0)],
      elapsedMs: null,
    });
    const heaps = heapSnapshotMinutes.length
      ? await startRendererHeapSnapshots({
          session: await page.context().newCDPSession(page),
          output: runDir,
          minutes: heapSnapshotMinutes,
          signal: benchmarkSignal,
        })
      : null;
    result.heapSnapshots = heaps?.records ?? [];
    try {
      await runSoakCycles({
        minutes: soakMinutes,
        heaps,
        signal: benchmarkSignal,
        runCycle: async (index) => {
          const started = performance.now();
          const cycle = { index };
          cycle.openLargeObservedMs = (await openDoc(page, "large.md")).openObservedMs;
          cycle.openSmallObservedMs = (await openDoc(page, "small.md")).openObservedMs;
          cycle.goToOpenMs = (
            await openPalette(page, surfaces.goTo, "editable-input")
          ).keydownToPaintedMs;
          await typeInPalette(page, surfaces.goTo, "small");
          await closePalette(page, surfaces.goTo);
          cycle.commandPaletteOpenMs = (
            await openPalette(page, surfaces.commandPalette, "first-row")
          ).keydownToPaintedMs;
          await closePalette(page, surfaces.commandPalette);
          await openSearchView(page);
          cycle.searchQuery = SOAK_SEARCH_QUERY;
          cycle.searchSettledMs = (
            await searchQuery(page, SOAK_SEARCH_QUERY, null)
          ).submitToSettledMs;
          await page.getByTestId("activity-explorer").click();
          await page.getByTestId("file-tree").waitFor({ timeout: 30000 });
          cycle.switchEditableObservedMs = [
            (await switchTo(page, 1)).editablePaintObservedMs,
            (await switchTo(page, 0)).editablePaintObservedMs,
          ];
          cycle.durationMs = performance.now() - started;
          result.cycles.push(cycle);
        },
        afterCycle: async (index) => {
          const cycle = result.cycles.at(-1);
          result.heapSnapshotPauseMs = result.heapSnapshots.reduce(
            (total, capture) => total + (capture.pauseMs ?? 0),
            0,
          );
          result.samples.push(await sample(index));
          result.elapsedMs = result.samples.at(-1).completedAtMs - result.samples[0].completedAtMs;
          await json(join(output, "result.json"), receipt);
          console.log(
            JSON.stringify({
              label,
              phase: "soak-cycle",
              cycle: cycle.index,
              durationMs: Math.round(cycle.durationMs),
            }),
          );
        },
      });
    } finally {
      result.heapSnapshotPauseMs = result.heapSnapshots.reduce(
        (total, capture) => total + (capture.pauseMs ?? 0),
        0,
      );
    }
    return result;
  }

  // One cold open of each control per fresh launch, until each has its forty.
  async function documentControlOpens(page) {
    receipt.documentControls ??= { legacyOpenMs: [], linksOpenMs: [] };
    if (receipt.documentControls.legacyOpenMs.length >= DOCUMENT_CONTROL_OPENS) return;
    for (const [name, key] of [
      ["large.md", "legacyOpenMs"],
      ["links.md", "linksOpenMs"],
    ]) {
      receipt.documentControls[key].push((await openDoc(page, name)).openObservedMs);
      await openDoc(page, "small.md");
    }
  }

  // A stopped run can still choose a smaller passing size, which needs complete controls.
  async function finishDocumentControls(documentCase) {
    let launches = 0;
    while ((receipt.documentControls?.legacyOpenMs.length ?? 0) < DOCUMENT_CONTROL_OPENS) {
      const runDir = join(output, "control-" + ++launches);
      await mkdir(runDir);
      const instance = await launch(runDir, await fixture(runDir, documentCase), "fresh");
      await documentControlOpens(instance.page);
      await shutdown(runDir, instance);
      await json(join(output, "result.json"), receipt);
    }
    return launches;
  }

  async function documentRelay(runDir, documentCase, deadline) {
    const relayDir = join(runDir, "relay");
    await mkdir(relayDir);
    const relaySettings = {
      ...documentCase,
      directory: relayDir,
      checkout: options.relayCheckout,
      engineBinary,
      fullRelay: documentCase.shape === "formatted-retained",
      relaySessions: options.relaySessions,
      updates: options.documentMode === "pilot" ? Math.max(3, keystrokes) : 240,
      pilot: options.documentMode === "pilot",
      updatesPerSecond: options.updatesPerSecond,
      churnEdits: options.churnEdits,
      churn: true,
      timeoutMs: Math.max(1, deadline - performance.now()),
    };
    const settingsPath = join(relayDir, "settings.json");
    await json(settingsPath, relaySettings);
    const relayRequire = createRequire(join(root, "services/sync-relay/package.json"));
    await runOwnedCommand(
      process.execPath,
      [
        "--import",
        relayRequire.resolve("tsx"),
        join(root, "tools/perf-profiling/document-size-runner.mjs"),
        "run",
        settingsPath,
      ],
      {
        cwd: root,
        env,
        signal: benchmarkSignal,
        timeoutMs: Math.max(1, deadline - performance.now()),
        log: join(relayDir, "runner.log"),
      },
    );
    (receipt.documentRelays ??= {})[documentCase.key] = JSON.parse(
      await readFile(join(relayDir, "relay.json"), "utf8"),
    );
  }

  await cancellation.run(
    () =>
      (workload = (async () => {
        const helperStarted = performance.now();
        helperStartup = startWindowController({
          signal: benchmarkSignal,
          onSpawn(child) {
            receipt.windowHelper = { pid: child.pid };
          },
        });
        windowController = await helperStartup;
        receipt.windowHelper = {
          pid: windowController.pid,
          prewarmMs: performance.now() - helperStarted,
        };
        await json(join(output, "result.json"), receipt);
        const documentCases = scenario === "document-size" ? documentMatrix(options) : [null];
        const tasks = documentCases.flatMap((item) =>
          Array.from({ length: item ? pairsForCase(options, item) : runCount }, (_, n) => ({
            item,
            repetition: n + 1,
          })),
        );
        const deadline = performance.now() + 6 * 60 * 60 * 1000;
        let deadlineTimer;
        if (scenario === "document-size") {
          deadlineTimer = setTimeout(
            () =>
              documentDeadline.abort(
                Error("Six-hour document-size deadline: incomplete evidence is inconclusive"),
              ),
            6 * 60 * 60 * 1000,
          );
          deadlineTimer.unref();
        }
        try {
          for (let index = 0; index < tasks.length; index++) {
            benchmarkSignal.throwIfAborted();
            if (scenario === "document-size" && performance.now() >= deadline)
              throw Error("Six-hour deadline reached; evidence is inconclusive");
            const runDir = join(output, "run-" + (index + 1));
            const data = { index: index + 1 };
            receipt.runs.push(data);
            await mkdir(runDir, { recursive: true });
            const { item: documentCase, repetition } = tasks[index];
            const pairStarted = performance.now();
            const f = await fixture(runDir, documentCase);
            let fresh = await launch(runDir, f, "fresh");
            data.freshStartup = fresh.startup;
            await json(join(output, "result.json"), receipt);
            console.log(
              JSON.stringify({
                label,
                run: index + 1,
                phase: "fresh-ready",
                ms: fresh.startup.editablePaintObservedMs,
              }),
            );
            if (canvasSmoke) {
              await smokeCanvas(runDir, fresh, data);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "document-size") {
              const phase = async (instance, name, extra = {}) => {
                await filesListed(instance.page, fixtureFiles + 2);
                const row = await measurePackagedDocument({
                  instance,
                  fixture: f.sizeDocument,
                  options,
                  signal: benchmarkSignal,
                  snapshot,
                  phase: name,
                  proof: repetition <= 3,
                  ...extra,
                });
                await openDoc(instance.page, "small.md");
                return row;
              };
              data.documentSize = { ...documentCase, repetition, phases: [] };
              await documentControlOpens(fresh.page);
              data.documentSize.phases.push(await phase(fresh, "fresh"));
              if (repetition <= 3 && data.documentSize.phases[0].status === "complete") {
                for (const mode of ["peer", "churn"])
                  data.documentSize.phases.push(
                    await phase(fresh, mode, { peerMode: mode, proof: false }),
                  );
              }
              await json(join(output, "result.json"), receipt);
              await shutdown(runDir, fresh);
              const restart = await launch(runDir, f, "restart");
              data.restartStartup = restart.startup;
              data.documentSize.phases.push(await phase(restart, "restart"));
              await shutdown(runDir, restart);
              data.wallMs = performance.now() - pairStarted;
              await json(join(output, "result.json"), receipt);
              // A case ends after its planned pairs. One near-budget arm per size gets more pairs right away,
              // decided as the comparator decides it, so larger sizes see a final 2 MiB control.
              if (tasks[index + 1]?.item?.key !== documentCase.key) {
                const gateCandidate = options.documentMode === "gate" && label === "candidate";
                const summary = await summarize(receipt);
                const target =
                  gateCandidate &&
                  !receipt.documentExtensions?.some((row) => row.mib === documentCase.mib)
                    ? documentExtensionTarget(
                        summary.documentSize.cases[documentCase.key],
                        (documentCase.mib === 2 ? documentBaseline : summary).documentSize.cases[
                          "2/" + documentCase.shape
                        ],
                      )
                    : 0;
                if (target > repetition) {
                  (receipt.documentExtensions ??= []).push({
                    key: documentCase.key,
                    mib: documentCase.mib,
                    from: repetition,
                    to: target,
                  });
                  tasks.splice(
                    index + 1,
                    0,
                    ...Array.from({ length: target - repetition }, (_, n) => ({
                      item: documentCase,
                      repetition: repetition + n + 1,
                    })),
                  );
                } else {
                  if (label !== "baseline" || documentCase.mib === 2)
                    await documentRelay(runDir, documentCase, deadline);
                  // A failed case means no larger size can be chosen, so the rest of the run is skipped.
                  if (
                    gateCandidate &&
                    documentCaseBlocked(
                      compareDocumentSize(
                        documentBaseline,
                        await summarize(receipt),
                        DEFAULT_MARGIN,
                        { includeSoak: false },
                      ),
                      documentCase.key,
                    )
                  ) {
                    receipt.documentStopped = {
                      key: documentCase.key,
                      skippedPairs: tasks.length - index - 1,
                    };
                    tasks.splice(index + 1);
                    receipt.documentStopped.controlLaunches =
                      await finishDocumentControls(documentCase);
                  }
                }
              }
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "startup") {
              await shutdown(runDir, fresh);
              const restart = await launch(runDir, f, "restart");
              data.restartStartup = restart.startup;
              await shutdown(runDir, restart);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "switches") {
              data.switchPrecondition = [
                await switchTo(fresh.page, 1),
                await switchTo(fresh.page, 0),
              ];
              data.switches = [];
              for (let n = 0; n < switches; n++) {
                data.switches.push(
                  await traced(fresh.page, "switch", () =>
                    switchTo(fresh.page, n % 2 === 0 ? 1 : 0),
                  ),
                );
                await json(join(output, "result.json"), receipt);
              }
              await shutdown(runDir, fresh);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "small-switch" || scenario === "small-tab") {
              data.typing = [await typing(fresh.page, "small.md")];
              await waitUntil(
                async () =>
                  (await fileTextOrEmpty(join(f.workspaces[0].rootPath, "small.md"))).includes(
                    "x".repeat(keystrokes),
                  ),
                10000,
              );
              await json(join(output, "result.json"), receipt);
              if (scenario === "small-tab") {
                await openDoc(fresh.page, "large.md");
                await openDoc(fresh.page, "small.md");
                await ready(fresh.page);
              }
              data.switches = [];
              for (const destination of [1, 0]) {
                data.switches.push(
                  await traced(fresh.page, "small-switch", () => switchTo(fresh.page, destination)),
                );
                await json(join(output, "result.json"), receipt);
              }
              await shutdown(runDir, fresh);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "presence") {
              for (const name of ["small.md", "large.md"]) await openDoc(fresh.page, name);
              await shutdown(runDir, fresh);
              const relayRequire = createRequire(join(root, "services/sync-relay/package.json"));
              const { tsImport } = relayRequire("tsx/esm/api");
              const { createPresenceFixture } = await tsImport(
                "../../apps/desktop/e2e/helpers/presenceBenchmark.ts",
                import.meta.url,
              );
              presenceFixture = await createPresenceFixture({
                workspace: f.workspaces[0],
                profile: f.profile,
                runDir,
                signal: benchmarkSignal,
              });
              f.presenceEnvironment = presenceFixture.environment;
              fresh = await launch(runDir, f, "presence-host");
              await presenceFixture.register();
              data.presence = { fixture: presenceFixture.receipt, solo: [], peers: [] };
              for (const name of ["small.md", "large.md"]) {
                await openDoc(fresh.page, name);
                await presenceFixture.activate(name);
                const solo = await typing(fresh.page, name, { rich: true, arm: "solo" });
                data.presence.solo.push(solo);
                await json(join(output, "result.json"), receipt);
                if (!solo.trace.validation.pass)
                  throw Error(
                    "Solo typing trace validation failed: " +
                      solo.trace.validation.problems.join("; "),
                  );
                const peers = await presenceFixture.peers(name, presencePeers);
                await withPresencePeers(peers, async () => {
                  const typed = await typing(fresh.page, name, {
                    rich: true,
                    arm: "peers",
                    beforeInput: () => peers.start(),
                    afterInput: () => peers.stop(),
                  });
                  typed.workload = await peers.finish(typed.peerTypingWindow);
                  const sentEdits = typed.workload.peerCounts.reduce(
                    (sum, peer) => sum + peer.edits,
                    0,
                  );
                  await waitForPresenceOwner(fresh.page, sentEdits);
                  typed.ownerPresence = await fresh.page
                    .locator('[contenteditable="true"].tiptap')
                    .evaluate(readPresenceOwner, typed.typingWindow);
                  typed.workload = validatePresenceWorkload(typed.workload, typed.ownerPresence);
                  data.presence.peers.push(typed);
                  await json(join(output, "result.json"), receipt);
                  if (!typed.workload.pass)
                    throw Error("Presence peer rates, schedule, or owner delivery failed");
                  if (!typed.trace.validation.pass)
                    throw Error(
                      "Peer typing trace validation failed: " +
                        typed.trace.validation.problems.join("; "),
                    );
                });
                await json(join(output, "result.json"), receipt);
              }
              await shutdown(runDir, fresh);
              await presenceFixture.stop();
              presenceFixture = null;
              profilingSlot.check();
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "go-to-mixed") {
              const relayRequire = createRequire(join(root, "services/sync-relay/package.json"));
              const { tsImport } = relayRequire("tsx/esm/api");
              const { provisionGoToFixture } = await tsImport(
                "./go-to-packaged-fixture.mts",
                import.meta.url,
              );
              const { createApp } = await tsImport(
                "../../packages/mcp/src/tools.ts",
                import.meta.url,
              );
              const bridgeCall = () => (method, payload) =>
                fresh.page.evaluate(
                  async ({ method, payload }) => {
                    const api = window.dohcDesktop;
                    if (typeof api?.[method] !== "function")
                      throw Error("Missing fixture operation " + method);
                    return api[method](payload);
                  },
                  { method, payload },
                );
              goToFixture = await provisionGoToFixture({
                workspace: f.workspaces[0],
                profile: f.profile,
                runDir,
                files: fixtureFiles,
                signal: benchmarkSignal,
                call: bridgeCall(),
                createApp: (appRoot, title, agent) =>
                  createApp(
                    { root: f.workspaces[0].rootPath, home: f.profile },
                    { appRoot, title },
                    agent,
                  ),
                cli: async (args) =>
                  (
                    await runOwnedCommand(process.execPath, [cliLauncher, ...args], {
                      cwd: f.workspaces[0].rootPath,
                      env: { ...env, DOHC_STATE_DIR: f.profile, NODE_NO_WARNINGS: "1" },
                      timeoutMs: 120000,
                      signal: benchmarkSignal,
                      log: join(runDir, "go-to-cli-" + randomUUID() + ".log"),
                    })
                  ).stdout,
                signIn: async (baseUrl, userId) => {
                  await shutdown(runDir, fresh);
                  const registryPath = join(f.profile, "dohc-workspaces.json");
                  const registry = JSON.parse(await readFile(registryPath, "utf8"));
                  registry.workspaces.find(
                    (row) => row.workspaceId === f.workspaces[0].workspaceId,
                  ).remote = { serverUrl: baseUrl, ownerUserId: userId };
                  await json(registryPath, registry);
                  await json(join(f.profile, "dohc-cloud.json"), {
                    version: 1,
                    serverUrl: baseUrl,
                    relayUrl: baseUrl,
                    userId,
                    email: userId + "@dohc.test",
                    token: "plain:test:" + userId,
                  });
                  fresh = await launch(runDir, f, "go-to-admitted");
                  data.admittedStartup = fresh.startup;
                  return bridgeCall();
                },
                waitForListing: async (files, folders) => {
                  await fresh.page.waitForFunction(
                    async ({ workspaceId, files, folders }) => {
                      const result = await window.dohcDesktop.listWorkspaceFiles({ workspaceId });
                      return result.files.length === files && result.folders?.length === folders;
                    },
                    { workspaceId: f.workspaces[0].workspaceId, files, folders },
                    { timeout: 120000 },
                  );
                  await painted(fresh.page);
                },
                commandCount: async () => {
                  await fresh.page.keyboard.press("Control+Shift+P");
                  const palette = fresh.page.getByTestId("command-palette");
                  await palette.waitFor({ state: "visible", timeout: 120000 });
                  const count = await palette.getByRole("option").count();
                  await fresh.page.keyboard.press("Escape");
                  await palette.waitFor({ state: "detached", timeout: 120000 });
                  return count;
                },
              });
              data.goToFixture = goToFixture.receipt;
              Object.assign(f.fixtureHashes[0], {
                files: fixtureFiles,
                folders: 50,
                digest: goToFixture.receipt.contentSha256,
                algorithm:
                  "SHA256 of sorted canonical path,NUL,UTF8-content,NUL after normal admission; metadata excluded",
              });
              await json(join(runDir, "fixture.json"), f.fixtureHashes);
              await json(join(output, "result.json"), receipt);
            }
            if (scenario === "link-rename") {
              data.linkRename = await measureLinkRename({
                instance: fresh,
                links: options.links,
                typing,
                waitUntil,
                signal: benchmarkSignal,
              });
              await shutdown(runDir, fresh);
              await rearmLinkReceipt(f.workspaces[0].rootPath, data.linkRename.resumeOperationId);
              const resumedAt = performance.now(),
                resumed = await launch(runDir, f, "resume");
              const resumeReceipt = await waitUntil(async () => {
                const record = await readLinkRecord(
                  f.workspaces[0].rootPath,
                  data.linkRename.resumeOperationId,
                );
                return record.links.state === "done" ? record.links : false;
              }, 300_000);
              data.linkRename.resume = {
                startup: resumed.startup,
                receipt: resumeReceipt,
                launchToDoneObservedMs: performance.now() - resumedAt,
                interruption: "engine receipt completed before main persisted done",
              };
              await shutdown(runDir, resumed);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (
              ["go-to", "go-to-mixed", "command-palette", "search", "collection"].includes(scenario)
            ) {
              data.listing = await filesListed(
                fresh.page,
                fixtureFiles + (scenario === "collection" ? 1 : 0),
              );
              if (scenario === "go-to" || scenario === "go-to-mixed")
                data.goTo = await traced(fresh.page, "go-to", () => goTo(fresh.page));
              if (scenario === "command-palette")
                data.commandPalette = await commandPalette(fresh.page);
              if (scenario === "search") {
                data.search = await search(fresh.page);
                data.searchTyped = await traced(fresh.page, "search-typed", () =>
                  typedSearch(fresh.page),
                );
              }
              if (scenario === "collection")
                data.collection = await traced(
                  fresh.page,
                  "collection-open",
                  () => openCollection(fresh.page, "records"),
                  5,
                );
              if (scenario === "collection" && !collectionOpenOnly) {
                data.typing = [await typing(fresh.page, "small.md")];
                await json(join(output, "result.json"), receipt);
                await automationPhase(fresh, runDir, data);
                automationFailures.push(
                  ...["document", "dataset"].flatMap((kind) =>
                    data.collectionAutomations[kind].cases
                      .filter((c) => !c.pass)
                      .map(
                        (c) =>
                          `run ${index + 1} ${kind} ${c.name}: expected ${c.expected}, ${c.outcome}${c.verification.ok ? "" : `, ${c.verification.problemCount} wrong values`}`,
                      ),
                  ),
                );
              }
              await fresh.page.screenshot({ path: join(runDir, "completed.png") });
              await shutdown(runDir, fresh);
              if (goToFixture) {
                await goToFixture.stop();
                goToFixture = null;
              }
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "chat-burst" || scenario === "chat-composer") {
              data.listing = await filesListed(fresh.page, fixtureFiles);
              if (scenario === "chat-burst") data.chatBurst = await chatBurst(fresh, runDir);
              else data.chatComposer = await chatComposer(fresh, runDir);
              await fresh.page.screenshot({ path: join(runDir, "completed.png") });
              await shutdown(runDir, fresh);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "chat-history") {
              data.chatSeed = await seedChat(fresh, f.workspaces[0], runDir);
              await json(join(output, "result.json"), receipt);
              await shutdown(runDir, fresh);
              const restart = await launch(runDir, f, "restart");
              data.restartStartup = restart.startup;
              data.chatHistory = await openChatHistory(restart.page, data.chatSeed);
              await restart.page.screenshot({ path: join(runDir, "completed.png") });
              await shutdown(runDir, restart);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            if (scenario === "soak") {
              data.switchPrecondition = [
                await switchTo(fresh.page, 1),
                await switchTo(fresh.page, 0),
              ];
              console.log(JSON.stringify({ label, phase: "soak-start", minutes: soakMinutes }));
              await soak(fresh, data, runDir);
              await fresh.page.screenshot({ path: join(runDir, "completed.png") });
              await shutdown(runDir, fresh);
              await json(join(output, "result.json"), receipt);
              continue;
            }
            data.typing = [];
            for (const name of ["small.md", "large.md"]) {
              // A traced key's latency is its EventLatency slice, uncensored, as in presence. The editor stays
              // the one the document opens in: rich for small.md, source after Edit for large.md.
              const typed = await traced(fresh.page, `typing-${name}`, () =>
                typing(fresh.page, name, typingTrace ? { traced: true, arm: "trace" } : {}),
              );
              if (typed.trace && !typed.trace.validation.pass)
                throw Error(
                  "Typing trace validation failed: " + typed.trace.validation.problems.join("; "),
                );
              data.typing.push(typed);
              await json(join(output, "result.json"), receipt);
            }
            data.durableEdits = [];
            for (const name of ["small.md", "large.md"]) {
              await waitUntil(
                async () =>
                  (await fileTextOrEmpty(join(f.workspaces[0].rootPath, name))).includes(
                    "x".repeat(keystrokes),
                  ),
                60000,
              );
              data.durableEdits.push({
                name,
                marker: "x".repeat(keystrokes),
                observedOnDisk: true,
              });
            }
            await openDoc(fresh.page, "small.md");
            data.switchPrecondition = [
              await switchTo(fresh.page, 1),
              await switchTo(fresh.page, 0),
            ];
            data.switches = [];
            for (let n = 0; n < switches; n++) {
              data.switches.push(await switchTo(fresh.page, n % 2 === 0 ? 1 : 0));
              await json(join(output, "result.json"), receipt);
            }
            // Idle only once per package, after foreground work has settled for a fixed workload pause.
            if (index === 0) {
              await delay(10000, undefined, { signal: benchmarkSignal });
              console.log(
                JSON.stringify({ label, phase: "visible-idle-start", seconds: idleSeconds }),
              );
              data.idle = [await traced(fresh.page, "idle-visible", () => idle(fresh, "visible"))];
              await json(join(output, "result.json"), receipt);
              console.log(
                JSON.stringify({ label, phase: "background-idle-start", seconds: idleSeconds }),
              );
              data.idle.push(await idle(fresh, "minimized"));
            }
            await fresh.page.screenshot({ path: join(runDir, "completed.png") });
            await json(join(output, "result.json"), receipt);
            await shutdown(runDir, fresh);
            const restart = await launch(runDir, f, "restart");
            data.restartStartup = restart.startup;
            data.restartHasSavedInput = await verifyRestartInput({
              isEditedWorkspaceSelected: async () =>
                (await restart.page.getByTestId("workspace-switcher").textContent())?.trim() ===
                "workspace-0",
              selectEditedWorkspace: async () => {
                data.restartVerificationSwitch = await switchTo(restart.page, 0);
              },
              // innerText leaves out the blocks away from the viewport, which
              // the editor does not lay out.
              readEditedText: async () =>
                (await restart.page.locator('.tiptap[contenteditable="true"]').textContent()) ?? "",
              marker: "x".repeat(keystrokes),
            });
            await shutdown(runDir, restart);
            await json(join(output, "result.json"), receipt);
            console.log(
              JSON.stringify({
                label,
                run: index + 1,
                phase: "complete",
                restartMs: data.restartStartup.editablePaintObservedMs,
              }),
            );
          }
          if (scenario === "document-size") {
            const summary = await summarize(receipt),
              provisional = compareDocumentSize(
                documentBaseline ?? summary,
                summary,
                DEFAULT_MARGIN,
                { includeSoak: false },
              );
            receipt.provisionalDocumentDecision = provisional;
            // Refusals above 2 MiB on the baseline never prevent its control soak. A pilot soaks its size once.
            const eligible =
              label === "baseline"
                ? 2
                : options.documentMode === "pilot"
                  ? Math.max(...options.documentMiB)
                  : provisional.selectedMiB;
            receipt.documentSoaks = [];
            for (const mib of [...options.documentMiB].filter((n) => n <= eligible).reverse()) {
              const runDir = join(output, "soak-" + mib);
              await mkdir(runDir);
              const f = await fixture(runDir, { mib, shape: "formatted-retained" }),
                instance = await launch(runDir, f, "soak");
              const row = await measurePackagedDocument({
                instance,
                fixture: f.sizeDocument,
                options,
                signal: benchmarkSignal,
                snapshot,
                phase: "soak",
                soak: true,
                proof: false,
                peerMode: "churn",
              });
              receipt.documentSoaks.push(row);
              await shutdown(runDir, instance);
              await json(join(output, "result.json"), receipt);
              const value = await summarize(receipt);
              if (
                compareDocumentSize(documentBaseline ?? value, value, DEFAULT_MARGIN)
                  .selectedMiB === mib ||
                label === "baseline" ||
                options.documentMode === "pilot"
              )
                break;
              if (receipt.documentSoaks.length >= 2) {
                receipt.documentSoakIncomplete = true;
                break;
              }
            }
          }
        } finally {
          clearTimeout(deadlineTimer);
        }
        benchmarkSignal.throwIfAborted();
        // Admission samples the host once more at completion, so work that began after the last poll
        // still fails the run.
        profilingSlot?.check();
        if (automationFailures.length)
          throw Error(`Collection automation cases failed: ${automationFailures.join("; ")}`);
        receipt.status = "complete";
      })()),
  );
} catch (error) {
  receipt.status = "failed";
  receipt.error = error.stack;
  // Admission that refused the start attaches what it observed.
  if (error.hostContext) receipt.hostContext = error.hostContext;
  console.error(error);
  if (active) {
    try {
      if (active.page && !active.page.isClosed()) {
        await active.page
          .screenshot({ path: join(dirname(active.logPath), "failure.png"), timeout: 5000 })
          .catch(() => {});
        await json(join(dirname(active.logPath), "failure-dom.json"), {
          body: await active.page
            .locator("body")
            .innerText({ timeout: 5000 })
            .catch(() => "page unavailable"),
        });
      }
      await writeFile(active.logPath, active.logs());
    } catch (artifactError) {
      receipt.artifactError = artifactError.stack;
    }
  }
  if (!cancellation.signal.aborted) process.exitCode = 1;
} finally {
  if (presenceFixture) {
    try {
      await presenceFixture.stop();
    } catch (cleanupError) {
      receipt.fixtureCleanupError = cleanupError.stack;
      receipt.status = "failed";
      process.exitCode = 1;
    }
  }
  if (goToFixture) {
    try {
      await goToFixture.stop();
    } catch (cleanupError) {
      receipt.fixtureCleanupError = cleanupError.stack;
      receipt.status = "failed";
      process.exitCode = 1;
    }
  }
  if (active) {
    try {
      await closeOwnedPackage(active);
    } catch (cleanupError) {
      receipt.shutdownError = cleanupError.stack;
      receipt.status = "failed";
      if (!cancellation.signal.aborted) process.exitCode = 1;
    }
    await writeFile(active.logPath, active.logs()).catch((error) => {
      receipt.logError = error.message;
    });
    void active.browser?.close().catch(() => {});
  }
  if (helperStartup && !windowController)
    await helperStartup.catch((error) => {
      receipt.helperStartupError = error.stack;
    });
  if (windowController) {
    try {
      receipt.windowHelper.exit = await windowController.close();
    } catch (cleanupError) {
      receipt.helperCleanupError = cleanupError.stack;
      receipt.status = "failed";
      if (!cancellation.signal.aborted) process.exitCode = 1;
    }
  }
  if (cancellation.signal.aborted) await workload?.catch(() => {});
  feed?.closeAllConnections();
  if (feed?.listening) await new Promise((resolve) => feed.close(resolve));
  if (cancellation.signal.aborted) {
    receipt.status = "failed";
    receipt.error ??= cancellation.signal.reason.stack;
  }
  if (profilingSlot) {
    receipt.hostContext = profilingSlot.evidence;
    profilingSlot.release();
  }
  receipt.completedAt = new Date().toISOString();
  receipt.feedRequests = feedRequests;
  try {
    await json(join(output, "result.json"), receipt);
  } finally {
    cancellation.dispose();
  }
}
