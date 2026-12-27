import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { runInApp } from "../../apps/desktop/e2e/helpers/appFrame.ts";
import {
  assertDesktopEngineHealthy,
  launchDesktopApp,
  waitForPaintedFrames,
} from "../../apps/desktop/e2e/helpers/desktopApp.ts";
import {
  approveAppInWindow,
  cameraStill,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  waitForWorkspaceReady,
  writeWorkspaceFiles,
} from "../../apps/desktop/e2e/helpers/workspace.ts";
import { checkLimit, checkRoot } from "../../scripts/verification/heavy-check.mjs";
import { buildQueueStatus } from "../rust-engine-program/build-slot.mjs";
import { acquireProfilingSlot, profilingHostContext } from "./admission.mjs";
import {
  frameStats,
  idleSummary,
  kindsOf,
  startSampler,
  stats,
} from "./canvas-scale-benchmark.mjs";
import { appPath, buildCanvasLayoutJson } from "./canvas-scale-fixture.mjs";

const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function observe() {
  const context = profilingHostContext();
  const root = checkRoot();
  const slots = root && checkLimit(root);
  if (slots) context.lanes.push(buildQueueStatus({ root, slots, kind: "check-slot" }));
  return context;
}

// The counter deliberately lives only in this document. A new guest cannot restore it.
function counter(n) {
  return `<!doctype html><title>Counter ${n}</title>
<style>body{margin:0} button{width:100vw;height:100vh;font:20px system-ui}</style>
<button>Counter ${n} · <output>0</output></button>
<script>
  const output = document.querySelector("output");
  document.querySelector("button").onclick = event => {
    if (!event.isTrusted) return;
    const count = Number(output.textContent) + 1;
    output.textContent = String(count);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      output.dataset.frames = String(performance.now() - event.timeStamp);
      output.dataset.done = String(count);
    }));
  };
</script>`;
}

// Both arms have the same files, approvals, two canvases and geometry. Only the references differ.
async function seed(workspace, count, apps) {
  const widgets = Array.from({ length: count }, (_, z) => ({
    cardId: randomUUID(),
    z,
    key: String(z),
    kind: apps ? "app" : "file",
    path: apps ? appPath(z + 1) : `tile-${z}.png`,
    bounds: { x: (z % 5) * 300, y: Math.floor(z / 5) * 216, width: 280, height: 192 },
  }));
  await writeWorkspaceFiles(
    workspace,
    widgets.flatMap(({ z }) => {
      const root = appPath(z + 1);
      return [
        { path: `tile-${z}.png`, contents: image },
        {
          path: `${root}/dohc.json`,
          contents: JSON.stringify({ version: 1, type: "app", title: `Counter ${z + 1}` }),
        },
        {
          path: `${root}/app.publish.json`,
          contents: JSON.stringify({ version: 1, entryPath: "index.html", inputs: ["index.html"] }),
        },
        { path: `${root}/index.html`, contents: counter(z + 1) },
      ];
    }),
  );
  const desktop = await launchDesktopApp({ workspace });
  const { page } = desktop;
  const away = randomUUID(),
    grid = randomUUID();
  try {
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await waitForWorkspaceFile(page, workspaceId, appPath(count) + "/index.html");
    const referenceMap = {};
    for (const { z, key, kind, path } of widgets) {
      await approveAppInWindow(page, workspaceId, appPath(z + 1));
      referenceMap[key] = await page.evaluate(
        (input) => window.dohcDesktop.makeWorkReference(input),
        { workspaceId, target: { kind, path } },
      );
    }
    for (const [id, title] of [
      [grid, "Counters"],
      [away, "Away"],
    ]) {
      const folderPath = `canvas-${id}`;
      const roomId = await page.evaluate(
        async ({ workspaceId, folderPath, name }) => {
          const api = window.dohcDesktop;
          await api.createWorkspaceFolder({
            workspaceId,
            relativePath: folderPath,
            exclusive: true,
          });
          const { channel } = await api.createChatChannel({
            workspaceId,
            folderPath,
            name,
            type: "chat",
          });
          return channel.wireId ?? channel.id;
        },
        { workspaceId, folderPath, name: title },
      );
      const initialText = buildCanvasLayoutJson({
        canvas: { id, title, channelName: title, widgets: id === grid ? widgets : [] },
        referenceMap,
        roomId,
      });
      await page.evaluate((input) => window.dohcDesktop.createWorkspaceFile(input), {
        workspaceId,
        relativePath: folderPath + "/canvas.dohc.json",
        initialText,
        exclusive: true,
      });
    }
    await page.evaluate(
      ({ workspaceId, away, grid }) => {
        localStorage.setItem(
          "dohc:canvas:" + workspaceId,
          JSON.stringify({ current: away, order: [away, grid], pinned: [], settled: [] }),
        );
      },
      { workspaceId, away, grid },
    );
    assertDesktopEngineHealthy(desktop.logs);
    return { grid, away };
  } finally {
    await desktop.close();
  }
}

const panel = (id) => `[data-current-canvas="${id}"]`;
const card = (page, id) => page.locator(`[data-current-canvas] [data-cv-id="${id}"]`);
const view = (page, id) => card(page, id).getByTestId("app-view-webview");

// Time from trusted tab click until the destination has the expected card shells and
// a subsequent frame. Guest readiness and response to input are measured separately.
async function switchTo(page, id, count) {
  const tab = page.locator(`[data-cv-tab="${id}"]`);
  await tab.evaluate(
    (button, { selector, count }) => {
      window.switchTime = new Promise((resolve) => {
        button.addEventListener(
          "click",
          (event) => {
            const start = (window.switchStart = event.timeStamp);
            function tick() {
              const stage = document.querySelector(selector + " .cv-stage");
              if (stage && stage.querySelectorAll(".cv-card").length === count) {
                requestAnimationFrame(() => resolve(performance.now() - start));
              } else if (performance.now() - start > 15000) resolve(null);
              else requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
          },
          { once: true, capture: true },
        );
      });
    },
    { selector: panel(id), count },
  );
  await tab.click();
  const elapsed = await page.evaluate(() => window.switchTime);
  expect(elapsed).not.toBeNull();
  return elapsed;
}

async function zoom(page) {
  const plane = page.locator("[data-current-canvas] .cv-plane");
  const before = await plane.evaluate((el) => el.style.transform);
  const sample = await page.evaluateHandle(() => {
    const deltas = [];
    let last;
    let handle;
    function tick(now) {
      if (last !== undefined) deltas.push(now - last);
      last = now;
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(handle);
      return deltas;
    };
  });
  for (const name of ["Zoom out", "Zoom out", "Zoom in", "Zoom in"]) {
    await page
      .locator("button.cv-icon")
      .and(page.getByRole("button", { name, exact: true }))
      .click();
    await delay(240);
    if (name === "Zoom out")
      expect(await plane.evaluate((el) => el.style.transform)).not.toEqual(before);
  }
  const intervals = await sample.evaluate((stop) => stop());
  await sample.dispose();
  expect(intervals.length).toBeGreaterThan(0);
  return frameStats(intervals);
}

function guestCount(app) {
  return app.evaluate(
    ({ webContents }) =>
      webContents.getAllWebContents().filter((w) => w.getType() === "webview" && !w.isCrashed())
        .length,
  );
}

async function census({ app, page }, count, apps) {
  const ready = await page.waitForFunction(
    ({ count, apps }) => {
      const cards = [
        ...document.querySelectorAll(
          `[data-current-canvas] .cv-card[data-cv-kind="${apps ? "app" : "file"}"]`,
        ),
      ];
      if (cards.length !== count) return false;
      const resident = [],
        paused = [];
      for (const node of cards) {
        if (!apps && node.querySelector("img")?.naturalWidth > 0) continue;
        if (node.querySelector("webview:not(.opacity-0)")) resident.push(node.dataset.cvId);
        else if (node.querySelector(".cv-empty p")?.textContent === "App paused")
          paused.push(node.dataset.cvId);
        else return false;
      }
      if (apps && !resident.length) return false;
      return { placed: cards.length, resident, paused };
    },
    { count, apps },
    { timeout: 20000 },
  );
  const { placed, resident, paused } = await ready.jsonValue();
  await ready.dispose();
  const guests = await guestCount(app);
  expect(guests).toBe(resident.length);
  return { placed, resident, paused, guests };
}

async function readCounter({ page, app }, id) {
  return runInApp(
    app,
    view(page, id),
    `(()=>{
    const output=document.querySelector("output");
    return output && {count:Number(output.textContent),done:Number(output.dataset.done||0),framesMs:Number(output.dataset.frames||0)};
  })()`,
  );
}

// Only a real click reaching this particular document can advance the counter.
async function probe(desktop, id, openedAt) {
  const { page } = desktop;
  // A newly opened webview can paint before its sandboxed document is ready.
  // Include that wait in recovery.
  const deadline = performance.now() + 10000;
  let before = await readCounter(desktop, id);
  const missingAtFirstRead = !before;
  while (!before && performance.now() < deadline) {
    await delay(10);
    before = await readCounter(desktop, id);
  }
  if (!before) throw Error("Missing counter document");
  const readiness =
    openedAt === undefined ? {} : { missingAtFirstRead, documentMs: performance.now() - openedAt };
  async function click(count) {
    const box = await view(page, id).boundingBox();
    const start = performance.now();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    while (performance.now() - start < 2000) {
      const after = await readCounter(desktop, id);
      if (after?.done === count + 1)
        return {
          before: count,
          after: after.count,
          framesMs: after.framesMs,
          observedMs: performance.now() - start,
        };
      await delay(5);
    }
    return { before: count, after: null, framesMs: null, observedMs: null };
  }
  const first = await click(before.count);
  // Keep the miss, even if a second click with a fresh hit point succeeds.
  if (first.after !== null) return { id, ...readiness, ...first };
  const current = await readCounter(desktop, id);
  return { id, ...readiness, ...first, delayed: await click(current.count) };
}

async function recover(desktop, id) {
  const { page } = desktop;
  const open = card(page, id).getByRole("button", { name: "Open", exact: true });
  const box = await open.boundingBox();
  const start = performance.now();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForFunction(
    (selector) => document.querySelector(selector + " webview:not(.opacity-0)"),
    `[data-cv-id="${id}"]`,
    { timeout: 15000 },
  );
  const paintedMarkerMs = performance.now() - start;
  const result = await probe(desktop, id, start);
  return {
    ...result,
    paintedMarkerMs,
    recoveryMs: result.after === null ? null : performance.now() - start,
  };
}

function lastCount(probe) {
  return probe.after ?? probe.delayed?.after;
}

async function measure(desktop, plan, count, apps, slot) {
  const { page, app } = desktop;
  await waitForWorkspaceReady(page);
  await expect(page.locator(panel(plan.away) + " .cv-stage")).toBeVisible();
  const conditions = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    tier: window.dohcDesktop.renderTier,
    budget: window.dohcDesktop.keptAppViews,
  }));
  const pid = await app.evaluate(() => process.pid);
  const sampler = await startSampler({ pid, signal: slot.signal });
  try {
    const sample = async () => {
      await delay(1000, undefined, { signal: slot.signal });
      return sampler.sample();
    };
    const blank = await sample();
    const firstSwitchMs = await switchTo(page, plan.grid, count);
    const initial = await census(desktop, count, apps);
    const firstReadyObservedMs = await page.evaluate(() => performance.now() - window.switchStart);
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    await waitForPaintedFrames(page);
    const shown = await sample();
    const zoomFrames = await zoom(page);
    await cameraStill(page);
    const probes = [];
    for (const id of initial.resident) {
      slot.check();
      probes.push(await probe(desktop, id));
    }
    const interactive = probes.filter((p) => p.after !== null).length;
    const awayMs = await switchTo(page, plan.away, 0);
    const hidden = await sample();
    const hiddenGuests = await guestCount(app);
    const backMs = await switchTo(page, plan.grid, count);
    const returned = await census(desktop, count, apps);
    const afterSwitch = [];
    for (const id of returned.resident) afterSwitch.push(await probe(desktop, id));
    const preserved = afterSwitch.filter((p) =>
      probes.some((q) => q.id === p.id && lastCount(q) === p.before),
    ).length;
    const recovery = [];
    let eviction = null;
    if (returned.paused.length) {
      for (const id of returned.paused) {
        slot.check();
        recovery.push(await recover(desktop, id));
      }
      const rotated = await census(desktop, count, apps);
      const evicted = afterSwitch.find(
        (p) => lastCount(p) != null && rotated.paused.includes(p.id),
      );
      if (evicted)
        eviction = { previous: lastCount(evicted), ...(await recover(desktop, evicted.id)) };
    }
    const final = await census(desktop, count, apps);
    const end = await sample();
    return {
      conditions,
      initial,
      interactive,
      hiddenGuests,
      returned,
      preserved,
      final,
      hostBusyPercentAllCores: idleSummary([blank, end], pid).hostBusyPercentAllCores,
      memory: {
        sampler: sampler.mode,
        blank: kindsOf(blank, pid),
        shown: kindsOf(shown, pid),
        hidden: kindsOf(hidden, pid),
        end: kindsOf(end, pid),
      },
      firstSwitchMs,
      firstReadyObservedMs,
      awayMs,
      backMs,
      zoomFrames,
      inputFramesMs: stats([...probes, ...afterSwitch].map((p) => p.framesMs)),
      recoveryMs: stats(recovery.map((p) => p.recoveryMs)),
      probes,
      afterSwitch,
      recovery,
      eviction,
    };
  } finally {
    await sampler.close();
  }
}

for (const count of [5, 10, 20]) {
  for (const kind of ["static", "apps"]) {
    test(`${count} ${kind}`, async ({}, info) => {
      test.skip(process.platform !== "win32", "Uses the Windows process tree sampler");
      const slot = acquireProfilingSlot(process.env, {
        observe,
        metadata: { purpose: "interactive-views" },
      });
      let workspace, desktop, result;
      try {
        workspace = await createTempWorkspace();
        const plan = await seed(workspace, count, kind === "apps");
        slot.check();
        desktop = await launchDesktopApp({ workspace });
        result = await measure(desktop, plan, count, kind === "apps", slot);
        assertDesktopEngineHealthy(desktop.logs);
        slot.check();
      } finally {
        slot.release();
        try {
          await desktop?.close();
        } finally {
          await workspace?.cleanup();
        }
      }
      const report = {
        schema: 2,
        revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        count,
        kind,
        at: new Date().toISOString(),
        admission: { coordinated: slot.evidence.coordinated, samples: slot.evidence.samples },
        ...result,
      };
      const path = info.outputPath("metrics.json");
      await writeFile(path, JSON.stringify(report, null, 2) + "\n");
      console.log(path);
      const attempts = [...result.probes, ...result.afterSwitch, ...result.recovery];
      if (result.eviction) attempts.push(result.eviction);
      const misses = attempts.filter((p) => p.after === null);
      if (misses.length)
        console.warn(
          `${misses.length} of ${attempts.length} first clicks missed. See delayed probes in metrics.json.`,
        );
      expect(misses.filter((p) => p.delayed?.after == null)).toEqual([]);
      if (kind === "apps") {
        expect(result.initial.guests).toBeGreaterThan(0);
        expect(result.initial.guests + result.initial.paused.length).toBe(count);
        if (result.returned.paused.length) expect(result.eviction).not.toBeNull();
      }
      expect(result.recovery).toHaveLength(result.returned.paused.length);
    });
  }
}
