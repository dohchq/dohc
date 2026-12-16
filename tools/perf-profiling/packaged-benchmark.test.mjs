import "./document-size.test.mjs";
import "./go-to-index-fixture.test.mjs";
import "./go-to-packaged-fixture.test.mjs";
import test from "node:test";
import vm from "node:vm";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseOptions, createEvidenceDirectory } from "./packaged-benchmark-options.mjs";
import { linkIndexReady } from "./packaged-link-rename.mjs";
import { startWindowController } from "./window-controller.mjs";
import {
  closeOwnedPackage,
  observeExit,
  benchmarkCancellation,
  verifyRestartInput,
} from "./packaged-process.mjs";
import { summarize } from "./summarize-packaged-benchmark.mjs";
import { compareSummaries, METRIC_VERSION } from "./compare-packaged-benchmark.mjs";
import { createRequire } from "node:module";
import { observeStartupReadiness, startupTargetFromRegistry } from "./startup-readiness.mjs";

test("link index readiness waits through startup refusal and indexing without hiding other errors", async () => {
  const answers = [
    Error(
      "Error invoking remote method 'desktop:links-in': DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
    ),
    { indexBuilding: true },
    { indexBuilding: false },
    Error("unrelated failure"),
  ];
  const page = {
    evaluate: async (_read, request) => {
      assert.deepEqual(request, { workspaceId: "workspace", path: "link-target.md" });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  assert.equal(await linkIndexReady(page, "workspace"), false);
  assert.equal(await linkIndexReady(page, "workspace"), false);
  assert.equal(await linkIndexReady(page, "workspace"), true);
  await assert.rejects(linkIndexReady(page, "workspace"), /unrelated failure/);
});

function fakePage(t, html) {
  const require = createRequire(new URL("../../apps/desktop/package.json", import.meta.url));
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM(html, { pretendToBeVisual: true, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const w = dom.window;
  let now = 10,
    id = 0;
  const frames = new Map(),
    timers = new Map();
  w.performance.now = () => now;
  w.requestAnimationFrame = (callback) => {
    frames.set(++id, callback);
    return id;
  };
  w.cancelAnimationFrame = (key) => frames.delete(key);
  w.setTimeout = (callback, ms) => {
    timers.set(++id, { callback, at: now + ms });
    return id;
  };
  w.clearTimeout = (key) => timers.delete(key);
  // jsdom has no layout. All DOM ancestry, selection and computed-style
  // checks are real; this supplies the visible fixture's viewport geometry.
  w.HTMLElement.prototype.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 600,
    bottom: 400,
    width: 600,
    height: 400,
  });
  const step = () => {
    now += 50;
    for (const [key, timer] of [...timers])
      if (timer.at <= now) {
        timers.delete(key);
        timer.callback();
      }
  };
  const frame = () => {
    now += 16;
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(now);
  };
  const run = (observer, options) => w.eval(`(${observer.toString()})`)(options);
  const keydown = (target, key) =>
    target.dispatchEvent(new w.KeyboardEvent("keydown", { key, bubbles: true }));
  return {
    window: w,
    document: w.document,
    run,
    step,
    frame,
    frames,
    timers,
    keydown,
    now: () => now,
  };
}
// MutationObserver callbacks are microtasks; settle them before driving the fake clock.

function readinessPage(t) {
  const p = fakePage(
    t,
    `<div data-testid="workspace-shell" data-ready="true">
    <button data-testid="workspace-switcher">workspace-0</button>
    <div data-testid="workspace-workbench">
      <section data-editor-group-id="primary" data-active="true">
        <div role="tab" aria-selected="true" data-testid="tab-small.md">small.md</div>
        <div data-testid="view-markdown"><div class="tiptap" contenteditable="true">Workspace 0 small</div></div>
      </section>
    </div>
  </div>`,
  );
  const observe = (
    target = { workspaceName: "workspace-0", path: "small.md", content: "Workspace 0 small" },
  ) => p.run(observeStartupReadiness, { ...target, timeoutMs: 1000 });
  return { ...p, observe };
}

const notReadyCases = {
  "wrong workspace": (d) => {
    const node = d.querySelector('[data-testid="workspace-switcher"]');
    node.textContent = "workspace-1";
    return () => {
      node.textContent = "workspace-0";
    };
  },
  "wrong selected tab": (d) => {
    const node = d.querySelector('[role="tab"]');
    node.setAttribute("data-testid", "tab-large.md");
    return () => node.setAttribute("data-testid", "tab-small.md");
  },
  "wrong document body": (d) => {
    const node = d.querySelector(".tiptap");
    node.textContent = "Workspace 1 small";
    return () => {
      node.textContent = "Workspace 0 small";
    };
  },
  "inactive editor group": (d) => {
    const node = d.querySelector("[data-editor-group-id]");
    node.removeAttribute("data-active");
    return () => node.setAttribute("data-active", "true");
  },
  "unselected tab": (d) => {
    const node = d.querySelector('[role="tab"]');
    node.setAttribute("aria-selected", "false");
    return () => node.setAttribute("aria-selected", "true");
  },
  "pending workspace": (d) => {
    const node = d.querySelector('[data-testid="workspace-shell"]');
    node.setAttribute("data-ready", "false");
    return () => node.setAttribute("data-ready", "true");
  },
  "hidden preserved editor": (d) => {
    const node = d.querySelector('[data-testid="view-markdown"]');
    node.hidden = true;
    return () => {
      node.hidden = false;
    };
  },
  "inert workbench": (d) => {
    const node = d.querySelector('[data-testid="workspace-workbench"]');
    node.setAttribute("inert", "");
    return () => node.removeAttribute("inert");
  },
  "CSS-hidden pane": (d) => {
    const node = d.querySelector('[data-testid="view-markdown"]');
    node.style.display = "none";
    return () => {
      node.style.display = "";
    };
  },
  "read-only editor": (d) => {
    const node = d.querySelector(".tiptap");
    node.setAttribute("contenteditable", "false");
    return () => node.setAttribute("contenteditable", "true");
  },
  "zero-sized editor": (d) => {
    const node = d.querySelector(".tiptap");
    node.getBoundingClientRect = () => ({ width: 0, height: 0 });
    return () => {
      delete node.getBoundingClientRect;
    };
  },
};
for (const [name, prepare] of Object.entries(notReadyCases))
  test(`startup observer waits for ${name} to become usable`, async (t) => {
    const p = readinessPage(t);
    const restore = prepare(p.document);
    const result = p.observe();
    assert.equal(p.frames.size, 0);
    restore();
    p.step();
    p.frame();
    p.frame();
    const observed = await result;
    assert.equal(observed.alreadyReady, false);
    assert.equal(observed.observerInstalledMs, 10);
    assert.equal(observed.predicateMatchedMs, 60);
    assert.equal(observed.secondAnimationFrameMs, 92);
  });

const fixtureWorkspaces = [0, 1].map((index) => ({
  workspaceId: `perf4-package-${index}`,
  rootPath: `C:/fixture/workspace-${index}`,
}));

test("startup target refuses unknown workspace identities and roots", () => {
  for (const selected of [
    { workspaceId: "unknown", rootPath: "C:/fixture/workspace-0" },
    { ...fixtureWorkspaces[0], rootPath: "C:/other" },
  ]) {
    assert.throws(
      () => startupTargetFromRegistry({ version: 1, workspaces: [selected] }, fixtureWorkspaces),
      /known fixture workspace/,
    );
  }
});

for (const frameNumber of [1, 2])
  test(`startup observer rejects a DOM error in animation frame ${frameNumber}`, async (t) => {
    const p = readinessPage(t);
    const result = p.observe();
    if (frameNumber === 2) p.frame();
    p.document.querySelector(".tiptap").getBoundingClientRect = () => {
      throw Error("fixture DOM failure");
    };
    const rejected = assert.rejects(result, /fixture DOM failure/);
    p.frame();
    await rejected;
    assert.equal(p.frames.size + p.timers.size, 0);
  });

const required = [
  "--binary",
  "dohc.exe",
  "--package-commit",
  "a".repeat(40),
  "--output",
  "new-output",
  "--label",
  "baseline",
];
test("strict release CLI rejects typos, duplicates, missing provenance and ambiguous modes", () => {
  assert.equal(parseOptions(required).scenario, "full");
  assert.equal(parseOptions(required).runCount, 3);
  assert.deepEqual(parseOptions(["--help"]), { help: true });
  for (const extra of [
    ["--runs"],
    ["--typo", "3"],
    ["--runs", "NaN"],
    ["--runs", "0"],
    ["--runs", "1.5"],
    ["--runs", "1e2"],
    ["--files", "1"],
    ["--switches", "-1"],
    ["--idle-seconds", "Infinity"],
    ["--runs", "2", "--runs", "3"],
    ["--label", "candidate"],
    ["--profile-main", "yes"],
    ["--profile-renderer", "1"],
    ["--scenario", "typo"],
    ["--package-dir", "other"],
    ["--engine-commit", "HEAD"],
    ["--profile-main", "true"],
    ["--profile-renderer", "true", "--scenario", "startup"],
    ["--profile-renderer", "true", "--scenario", "go-to"],
    ["--soak-minutes", "5"],
    ["--chat-messages", "5"],
    ["--records", "5"],
    ["--scenario", "soak", "--soak-minutes", "0"],
    ["--scenario", "chat-history", "--chat-messages", "1"],
    ["--scenario", "soak", "--records", "5"],
    ["--scenario", "go-to"],
    ["--scenario", "search", "--files", "4242"],
  ])
    assert.throws(() => parseOptions([...required, ...extra]), JSON.stringify(extra));
  assert.throws(
    () => parseOptions(required.filter((_, i) => i !== 2 && i !== 3)),
    /package-commit/,
  );
  assert.throws(() => parseOptions([...required, "--scenario", "go-to"]), /at least 4243/);
});

test("canvas smoke verifies functionality and cannot supply performance comparisons", async () => {
  const settings = parseOptions([...required, "--scenario", "canvas-smoke", "--runs", "1"]);
  const summary = await summarize({ settings, runs: [{ freshStartup: {}, restartStartup: {} }] });
  assert.equal(summary.diagnostic, true);
  assert.equal(summary.freshEditableObservedMs.count, 0);
  assert.equal(summary.restartEditableObservedMs.count, 0);
});

test("evidence directory is exclusive even for concurrent starts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dohc-release-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "nested", "run");
  const results = await Promise.allSettled([
    createEvidenceDirectory(output),
    createEvidenceDirectory(output),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  await writeFile(join(output, "keep.txt"), "evidence");
  await assert.rejects(createEvidenceDirectory(output), { code: "EEXIST" });
  assert.equal(await readFile(join(output, "keep.txt"), "utf8"), "evidence");
});
test(
  "missing package binary finalizes a CLI failure receipt, and only an admitted run defers to a held build slot",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "dohc-release-setup-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Another session's build holds a slot in this run's slot root.
    const slots = join(root, "slots");
    await mkdir(join(slots, "build-slot-1"), { recursive: true });
    await writeFile(
      join(slots, "build-slot-1", "owner.json"),
      JSON.stringify({
        pid: process.pid,
        start: new Date().toISOString(),
        purpose: "fixture build",
      }),
    );
    const harness = (name, extra = []) => {
      const output = join(root, name);
      const result = spawnSync(
        process.execPath,
        [
          "tools/perf-profiling/packaged-benchmark.mjs",
          "--binary",
          join(root, "missing.exe"),
          "--package-commit",
          "a".repeat(40),
          "--output",
          output,
          "--label",
          "baseline",
          ...extra,
        ],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: { ...process.env, DOHC_BUILD_SLOT_ROOT: slots, DOHC_VERIFICATION_SLOT_ROOT: "" },
        },
      );
      return { result, output };
    };
    // Without --admission the held slot does not matter: the run gets as far as the binary.
    const plain = harness("failed-run");
    assert.equal(plain.result.status, 1, plain.result.stderr);
    const receipt = JSON.parse(await readFile(join(plain.output, "result.json"), "utf8"));
    assert.equal(receipt.status, "failed");
    assert.match(receipt.error, /ENOENT.*missing\.exe/);
    assert.equal(receipt.settings.admission, false);
    assert.equal(receipt.hostContext, undefined);
    assert.equal(receipt.packageCommit, "a".repeat(40));
    assert.ok(receipt.completedAt);
    assert.deepEqual(receipt.runs, []);
    assert.deepEqual(receipt.feedRequests, []);
    const admitted = harness("admitted-run", ["--admission", "true"]);
    assert.equal(admitted.result.status, 1, admitted.result.stderr);
    const refused = JSON.parse(await readFile(join(admitted.output, "result.json"), "utf8"));
    assert.equal(refused.status, "failed");
    assert.match(refused.error, /Profiling deferred for registered host work: build-slot/);
    assert.equal(refused.settings.admission, true);
    assert.equal(refused.hostContext.observations.at(-1).lanes.at(-1).owners.length, 1);
  },
);
for (const selected of [true, false])
  test(`restart verifies saved input when edited workspace is ${selected ? "already selected" : "not selected"}`, async () => {
    const calls = [];
    const config = {
      isEditedWorkspaceSelected: async () => selected,
      marker: "saved",
      selectEditedWorkspace: async () => {
        calls.push("select workspace 0");
      },
      readEditedText: async () => {
        calls.push("read");
        return "saved";
      },
    };
    assert.equal(await verifyRestartInput(config), true);
    assert.deepEqual(calls, selected ? ["read"] : ["select workspace 0", "read"]);
    await assert.rejects(
      verifyRestartInput({ ...config, readEditedText: async () => "lost" }),
      /did not restore/,
    );
  });

const fixture = (body) => `const readline=require('node:readline'); ${body}`;
const protocol = `console.log(JSON.stringify({ready:true})); readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.state==='exit')process.exit(0);console.log(JSON.stringify({id:r.id,value:{ok:true}}));});`;
// Loaded-gate bounds for helpers that follow the protocol. A helper that ignores
// the exit request passes closeTimeoutMs: 100 so its forced stop stays quick.
function controller(code, options = {}) {
  return startWindowController({
    command: process.execPath,
    args: ["-e", fixture(code)],
    startupTimeoutMs: 20_000,
    requestTimeoutMs: 10_000,
    closeTimeoutMs: 10_000,
    ...options,
  });
}
test("helper completes requests and closes the recorded process", async () => {
  let child;
  const helper = await controller(protocol, {
    onSpawn: (value) => {
      child = value;
    },
  });
  try {
    assert.deepEqual(await helper.request({ state: "inspect" }), { ok: true });
  } finally {
    await helper.close();
  }
  assert.notEqual(child.exitCode, null);
  await assert.rejects(helper.request({ state: "ping" }), /closed/);
});
for (const [name, code, options, pattern] of [
  ["malformed readiness", `console.log('not json');setInterval(()=>{},1000);`, {}, /JSON/],
  [
    "missing readiness",
    `setInterval(()=>{},1000);`,
    { startupTimeoutMs: 100 },
    /startup timed out/,
  ],
  [
    "request timeout",
    `console.log(JSON.stringify({ready:true}));setInterval(()=>{},1000);`,
    { requestTimeoutMs: 100 },
    /request timed out/,
  ],
  [
    "invalid response object",
    `console.log('null');setInterval(()=>{},1000);`,
    {},
    /Invalid window/,
  ],
  ["unexpected exit", `process.exit(7);`, {}, /exited 7/],
]) {
  test(`helper ${name} rejects and stops its child`, async () => {
    let child;
    await assert.rejects(
      controller(code, {
        closeTimeoutMs: 100,
        ...options,
        onSpawn: (value) => {
          child = value;
        },
      }),
      pattern,
    );
    assert.ok(
      child.exitCode !== null || child.signalCode !== null,
      "owned helper must exit before rejection returns",
    );
  });
}

async function ownedNode(code) {
  const child = spawn(process.execPath, ["-e", code], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  const exit = observeExit(child);
  const [data] = await once(child.stdout, "data");
  return { child, exit, firstOutput: data.toString() };
}
test("launch before CDP cleans up the owned process and its child, preserving an unrelated process", async () => {
  const unrelated = await ownedNode(`console.log('ready');setInterval(()=>{},1000);`);
  const instance = await ownedNode(
    `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});console.log(c.pid);setInterval(()=>{},1000);`,
  );
  try {
    await assert.rejects(closeOwnedPackage(instance, 100), /before CDP/);
    assert.ok(instance.child.exitCode !== null || instance.child.signalCode !== null);
    const descendantPid = Number(instance.firstOutput.trim());
    assert.ok(Number.isSafeInteger(descendantPid) && descendantPid > 0);
    const deadline = performance.now() + 10_000;
    let descendantAlive = true;
    while (descendantAlive && performance.now() < deadline) {
      try {
        process.kill(descendantPid, 0);
        await delay(10);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        descendantAlive = false;
      }
    }
    assert.equal(descendantAlive, false, "the recorded descendant must also exit");
    assert.equal(unrelated.child.exitCode, null);
    assert.equal(unrelated.child.signalCode, null);
  } finally {
    await closeOwnedPackage(instance, 100).catch(() => {});
    await closeOwnedPackage(unrelated, 100).catch(() => {});
  }
});
// The seed script's process ownership comes from scripts/verification/process.mjs, whose job and
// process-group behavior scripts/verification/process-group.test.mjs covers. This checks the
// script's own contract against a stand-in launcher.

for (const signal of ["SIGINT", "SIGTERM"])
  test(`${signal} rejects pending work and blocks later launches`, async () => {
    const priorExitCode = process.exitCode;
    const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const cancellation = benchmarkCancellation();
    let helperChild;
    const helper = await controller(protocol, {
      signal: cancellation.signal,
      onSpawn: (child) => {
        helperChild = child;
      },
    });
    let laterLaunches = 0;
    try {
      const pending = cancellation.run(() => new Promise(() => {}));
      process.emit(signal);
      await assert.rejects(pending, new RegExp(signal));
      await assert.rejects(
        cancellation.run(() => {
          laterLaunches++;
        }),
        new RegExp(signal),
      );
      assert.equal(laterLaunches, 0);
      assert.equal(process.exitCode, signal === "SIGINT" ? 130 : 143);
      await assert.rejects(helper.request({ state: "ping" }), new RegExp(signal));
      assert.ok(
        helperChild.exitCode !== null || helperChild.signalCode !== null,
        "abort must stop the helper before fallback cleanup",
      );
    } finally {
      await helper.close();
      cancellation.dispose();
      process.exitCode = priorExitCode;
    }
    assert.ok(helperChild.exitCode !== null || helperChild.signalCode !== null);
    assert.deepEqual(
      [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")],
      listeners,
    );
  });

test("summary keeps absent timing samples missing and labels diagnostic measurements", async () => {
  const rendererReadiness = {
    timeOrigin: 1005,
    observerInstalledMs: 12,
    alreadyReady: true,
    predicateMatchedMs: 12,
    secondAnimationFrameMs: 28,
  };
  const summary = await summarize(
    {
      label: "baseline",
      status: "failed",
      settings: { profileRenderer: true },
      limits: ["16ms floor"],
      runs: [
        {
          index: 1,
          freshStartup: {
            startedAt: 1000,
            editablePaintObservedMs: 50,
            windowControlObservedMs: 4,
            rendererReadiness,
            renderer: { timeOrigin: 1005, paints: [{ name: "first-paint", startTime: 8 }] },
          },
          typing: [
            {
              name: "small.md",
              supported: true,
              samples: [{ inputToNextPaintMs: null }, {}, { inputToNextPaintMs: 16 }],
              longTasks: [],
            },
          ],
          switches: [{ phasesMs: { files: 3 } }, { phasesMs: {} }],
        },
      ],
    },
    async () => "[desktop] launch marks (ms since process start): ready 12",
  );
  assert.equal(summary.status, "failed");
  assert.equal(summary.diagnostic, true);
  assert.deepEqual(summary.restartEditableObservedMs, {
    count: 0,
    p50: null,
    p95: null,
    max: null,
  });
  assert.equal(summary.typing["small.md"].eventTimingUnreportedCount, 2);
  assert.equal(summary.typing["small.md"].inputToNextPaintReportedOnlyMs.count, 1);
  assert.equal(summary.typing["large.md"].eventTimingSupported, null);
  assert.equal(summary.nativeSwitchPhasesMs.files.count, 1);
  assert.equal(summary.startupEvidence[0].nativeMarksMsSinceModuleEvaluation.ready, 12);
  assert.equal(summary.startupEvidence[0].rendererPaintsMsSinceHarnessSpawn[0].ms, 13);
  assert.deepEqual(summary.startupEvidence[0].rendererReadiness, rendererReadiness);
  assert.equal(summary.freshEditableObservedMs.p50, 50);
  assert.deepEqual(summary.limits, ["16ms floor"]);
  assert.deepEqual(
    [
      summary.goTo,
      summary.commandPalette,
      summary.search,
      summary.chatHistory,
      summary.collection,
      summary.soak,
    ],
    [null, null, null, null, null, null],
  );
});

// The JS gate builds @dohc/app-backend-runtime before its tests; the executor's plan imports it.
test("automation fixtures pass the product contracts for automations, schemas, and datasets", () => {
  const tsx = pathToFileURL(
    createRequire(new URL("../../packages/cli/package.json", import.meta.url)).resolve("tsx"),
  ).href;
  const checked = spawnSync(
    process.execPath,
    ["--import", tsx, "tools/perf-profiling/check-automation-fixtures.mts"],
    { encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout.trim().split(/\r?\n/).at(-1)), { problems: [] });
});

const receipt = ({
  status = "complete",
  open = [100, 105, 110, 115, 120],
  typed = [20, 21, 22, 23, 24],
  settled = [800, 850, 900, 950, 1000],
  fixture = "f1",
  failures = 0,
  findCap = 50,
  contention = false,
} = {}) => ({
  label: "baseline",
  status,
  settings: {
    scenario: "collection",
    runCount: open.length,
    keystrokes: 30,
    fixtureFiles: 2,
    records: 500,
    findCap,
    writeCap: 200,
  },
  limits: [],
  runs: open.map((openMs, index) => ({
    index: index + 1,
    collection: {
      records: 500,
      indexedWaitObservedMs: 10,
      clickToRowsPaintedMs: openMs,
      rowsRendered: 20,
      loadedRecords: 100,
    },
    typing: [
      {
        name: "small.md",
        supported: true,
        longTasks: [],
        samples: [{ dispatchToTwoRafMs: typed[index], inputToNextPaintMs: null }],
      },
    ],
    collectionAutomations: {
      findCap,
      writeCap: 200,
      fixtureSha256: "all",
      dataset: { cases: [] },
      document: {
        cases: [
          {
            name: contention ? "baseline-typing" : "baseline",
            fixtureSha256: fixture,
            expected: "done",
            outcome: "done",
            pass: index >= failures,
            verification: { ok: true },
            triggerToSettledPaintedMs: settled[index],
            longTasks: [],
            typing: contention
              ? { samplesDuringRun: 1, samples: [{ dispatchToTwoRafMs: typed[index] }] }
              : null,
          },
        ],
      },
    },
  })),
});

test("the comparison refuses receipts from another metric version or typing timing", async () => {
  const withSettings = async (settings) => {
    const data = receipt();
    Object.assign(data.settings, settings);
    return summarize(data);
  };
  const current = await withSettings({ metricVersion: METRIC_VERSION, typingTrace: false });
  assert.equal(compareSummaries(current, current).pass, true);
  const older = compareSummaries(await withSettings({}), current);
  assert.equal(older.pass, false);
  assert.ok(
    older.problems.includes(
      `The baseline uses metric version 1 and the candidate version ${METRIC_VERSION}. Measure both packages with the same harness.`,
    ),
    older.problems.join("\n"),
  );
  const traced = compareSummaries(
    current,
    await withSettings({ metricVersion: METRIC_VERSION, typingTrace: true }),
  );
  assert.equal(traced.pass, false);
  assert.deepEqual(traced.problems, ["The receipts differ in typingTrace."]);
});

const heapRequired = [
  "--binary",
  "dohc.exe",
  "--package-commit",
  "a".repeat(40),
  "--output",
  "heap-evidence",
  "--label",
  "baseline",
];
const heapOptions = (...args) =>
  parseOptions([...heapRequired, "--scenario", "soak", "--soak-minutes", "60", ...args]);

test("heap snapshots reject invalid schedules and other scenarios", () => {
  for (const value of [
    "0",
    "-1",
    "1.5",
    "1e1",
    "10,",
    ",10",
    "10,,60",
    "10,10",
    "10, 60",
    "61",
    "9007199254740992",
  ]) {
    assert.throws(() => heapOptions("--heap-snapshot-minutes", value), /heap-snapshot-minutes/);
  }
  assert.throws(
    () => parseOptions([...heapRequired, "--heap-snapshot-minutes", "10"]),
    /requires --scenario soak/,
  );
});

function heapClock() {
  let time = 100;
  return {
    now: () => time,
    advance(ms) {
      time += ms;
    },
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
async function heapFixture(t, minutes = [10, 60], extra = {}) {
  const { EventEmitter } = await import("node:events");
  const { startRendererHeapSnapshots } = await import("./renderer-heap-snapshots.mjs");
  const output = await mkdtemp(join(tmpdir(), "dohc-heap-capture-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const clock = heapClock(),
    calls = [],
    captures = [],
    started = [];
  const session = new EventEmitter();
  session.send = async (method, params) => {
    calls.push({ method, params });
    if (method !== "HeapProfiler.takeHeapSnapshot") return;
    const capture = deferred();
    captures.push(capture);
    started.shift()?.resolve();
    return capture.promise;
  };
  session.detach = async () => {
    calls.push({ method: "detach" });
    for (const capture of captures) capture.reject(Error("session detached"));
  };
  const nextCapture = () => {
    const gate = deferred();
    started.push(gate);
    return gate.promise;
  };
  const controller = await startRendererHeapSnapshots({
    session,
    output,
    minutes,
    ...clock,
    ...extra,
  });
  t.after(() => controller.cancel(Error("test cleanup")).catch(() => {}));
  const chunk = (value) => session.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: value });
  const beginBoundary = (cycle) => {
    const pending = controller.captureDue(cycle);
    void pending.catch(() => {});
    return pending;
  };
  return { controller, session, output, clock, calls, captures, nextCapture, chunk, beginBoundary };
}

for (const empty of [false, true])
  test(
    "heap snapshots fail on " +
      (empty ? "empty output" : "protocol failure") +
      " and retain partial evidence",
    async (t) => {
      const f = await heapFixture(t, [1, 2]);
      const began = f.nextCapture();
      f.clock.advance(60000);
      f.beginBoundary(1);
      await began;
      if (empty) f.captures[0].resolve();
      else {
        f.chunk('{"partial":');
        f.captures[0].reject(Error("protocol failed"));
      }
      await assert.rejects(f.controller.finish(), empty ? /empty/i : /protocol failed/);
      const record = f.controller.records[0];
      assert.equal(record.status, "failed");
      assert.equal(await readFile(record.partialFile, "utf8"), empty ? "" : '{"partial":');
      await assert.rejects(readFile(record.file), { code: "ENOENT" });
      assert.equal(f.session.listenerCount("HeapProfiler.addHeapSnapshotChunk"), 0);
    },
  );

test("heap snapshots cancellation closes an active stream and cancels future captures", async (t) => {
  const abort = new AbortController();
  const f = await heapFixture(t, [1, 2], { signal: abort.signal });
  const began = f.nextCapture();
  f.clock.advance(60000);
  f.beginBoundary(1);
  await began;
  f.chunk('{"partial":');
  abort.abort(Error("benchmark interrupted"));
  await assert.rejects(f.controller.finish(), /benchmark interrupted/);
  assert.deepEqual(
    f.controller.records.map((r) => r.status),
    ["cancelled", "cancelled"],
  );
  assert.equal(f.session.listenerCount("HeapProfiler.addHeapSnapshotChunk"), 0);
  assert.equal(f.calls.at(-1).method, "detach");
});

// Run the actual signal setup and cleanup paths without launching Electron.
for (const [name, scenario, abort, expectedCode] of [
  ["document deadline", "document-size", "deadline", undefined],
  ["presence admission loss", "presence", "slot", 1],
  ["presence interrupt", "presence", "interrupt", 130],
])
  test(`benchmark cancellation preserves exit status for ${name} through cleanup errors`, async () => {
    const source = await readFile(new URL("./packaged-benchmark.mjs", import.meta.url), "utf8");
    const setup = source.slice(
      source.indexOf("const cancellation = benchmarkCancellation();"),
      source.indexOf('await json(join(output, "result.json"), receipt);'),
    );
    const teardown = source.slice(source.lastIndexOf("} catch (error) {"));
    const interrupt = new AbortController(),
      slot = new AbortController();
    const process = { env: {} },
      receipt = {},
      cleanup = [];
    await vm.runInNewContext(
      `(async () => {
    const root = '.', output = '.', feedRequests = [], json = async () => {}, join = (...parts) => parts.join('/');
    const dirname = () => '.', writeFile = async () => {}, console = { error() {} };
    let profilingSlot, feed, presenceFixture, goToFixture, helperStartup;
    const workload = Promise.resolve();
    const active = { logPath: 'run.log', logs: () => '' };
    const closeOwnedPackage = async () => { cleanup.push('package'); throw Error('package cleanup'); };
    const windowController = { close: async () => { cleanup.push('helper'); throw Error('helper cleanup'); } };
    ${setup}
    abort(documentDeadline);
    benchmarkSignal.throwIfAborted();
    ${teardown}
  })()`,
      {
        AbortController,
        AbortSignal,
        scenario,
        admission: scenario === "presence",
        process,
        receipt,
        cleanup,
        benchmarkCancellation: () => ({
          signal: interrupt.signal,
          dispose() {
            cleanup.push("dispose");
          },
        }),
        acquireProfilingSlot: () => ({
          signal: slot.signal,
          evidence: {},
          release() {
            cleanup.push("release");
          },
        }),
        abort(deadline) {
          const reason = Error(name);
          if (abort === "deadline") deadline.abort(reason);
          else if (abort === "slot") slot.abort(reason);
          else {
            process.exitCode = 130;
            interrupt.abort(reason);
          }
        },
      },
    );
    assert.equal(process.exitCode, expectedCode);
    assert.equal(receipt.status, "failed");
    assert.match(receipt.error, new RegExp(name));
    assert.match(receipt.shutdownError, /package cleanup/);
    assert.match(receipt.helperCleanupError, /helper cleanup/);
    // Only presence takes admission here, so only presence releases a slot.
    assert.deepEqual(cleanup, [
      "package",
      "helper",
      ...(scenario === "presence" ? ["release"] : []),
      "dispose",
    ]);
  });
