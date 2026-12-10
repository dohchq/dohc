import { expect, test, type Page } from "@playwright/test";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openExplorerView,
  openWorkspaceFromFirstRun,
  trustOpenWorkspace,
} from "./helpers/workspace";

const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR;

async function shoot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`) });
}

const drift = (state: string) => `(() => {
  const animations = document.querySelector(".dohc-island-drift")?.getAnimations() ?? [];
  return animations.length > 0 && animations.every((animation) => animation.playState === "${state}");
})()`;

const startLine = `document.querySelector(".island-start")?.textContent ?? null`;

// Play and Add approve the island as dohc ships it, so neither Review app nor its button ever shows.
function watchForReview(page: Page) {
  const seen = { review: false };
  const check = async () => {
    seen.review ||= await page
      .evaluate(
        () =>
          !!document.querySelector('[data-testid="app-publication-dialog"]') ||
          [...document.querySelectorAll("button")].some(
            (button) => button.textContent === "Review and open app",
          ),
      )
      .catch(() => false);
  };
  return { seen, check };
}

// Play's wait in the window's own pixels, every ~25 ms: which picture of the island is up, how much of the tab body is
// one color, and a crop of the island's middle to line up across each handover.
type Layer = "manager" | "cover" | "tab" | "leaving" | "game";
type WaitSample = { at: number; layer: Layer; plain: number };
type Handover = { from: Layer; to: Layer; at: number; dx: number; dy: number; diff: number };
const LAYER = `(() => {
  if (document.querySelector('[data-testid="workshop-island"]')) return "manager";
  if (document.querySelector('[data-testid="workspace-preparing"] [data-testid="island-arrival"]')) return "cover";
  const tab = document.querySelector('[data-testid="site-preview-page"] [data-testid="island-arrival"]');
  if (tab) return tab.classList.contains("dohc-island-leave") ? "leaving" : "tab";
  return "game";
})()`;
// The island tab's body, in window pixels: past the activity rail and the sidebar, below the title bar, the tab strip
// and the app's toolbar.
const TAB_BODY = { x: 48 + 320, y: 40 + 36 + 36 };

async function sampleWait(
  desktop: Awaited<ReturnType<typeof launchDesktopApp>>,
  shotsAt: number[],
) {
  const window = await desktop.app.browserWindow(desktop.page);
  await window.evaluate(
    (win, { layer, body, shotsAt }) => {
      const run = {
        stop: false,
        stopping: false,
        start: Date.now(),
        samples: [] as { at: number; layer: string; plain: number }[],
        crops: [] as (Buffer | null)[],
        crop: { w: 0, h: 0 },
        shots: [] as { name: string; png: string }[],
        done: Promise.resolve(),
      };
      (globalThis as unknown as { islandWait: typeof run }).islandWait = run;
      const shoot = (name: string, image: Electron.NativeImage) =>
        run.shots.push({ name, png: image.toPNG().toString("base64") });
      run.done = (async () => {
        while (!run.stop) {
          const begun = Date.now();
          const shown = await win.webContents.executeJavaScript(layer).catch(() => "game");
          const image = await win.webContents.capturePage();
          const at = Date.now() - run.start;
          const { width, height } = image.getSize();
          const ratio = width / win.getContentBounds().width;
          const pixels = image.toBitmap();
          const counts = new Map<number, number>();
          let total = 0;
          for (let y = Math.round(body.y * ratio); y < height; y += 4)
            for (let x = Math.round(body.x * ratio); x < width; x += 4) {
              const i = (y * width + x) * 4;
              const key = (pixels[i]! << 16) | (pixels[i + 1]! << 8) | pixels[i + 2]!;
              counts.set(key, (counts.get(key) ?? 0) + 1);
              total += 1;
            }
          const count = Math.max(...counts.values());
          run.samples.push({ at, layer: shown, plain: count / total });
          const x0 = Math.round((body.x + 40) * ratio);
          const y0 = Math.round((body.y + 40) * ratio);
          run.crop = { w: Math.round(320 * ratio), h: Math.round(200 * ratio) };
          const crop = Buffer.alloc(run.crop.w * run.crop.h * 4);
          for (let row = 0; row < run.crop.h; row++) {
            const from = ((y0 + row) * width + x0) * 4;
            pixels.copy(crop, row * run.crop.w * 4, from, from + run.crop.w * 4);
          }
          run.crops.push(shown === "manager" ? null : crop);
          const before = run.samples.at(-2)?.layer;
          if (shotsAt.length && at >= shotsAt[0]!) shoot(`${shotsAt.shift()}ms`, image);
          if (shown === "leaving" && before !== "leaving") shoot("handover", image);
          if (run.samples.at(-1)!.plain > 0.8 && run.shots.length < 12)
            shoot(`plain-${shown}-${at}ms`, image);
          // Stop once the game has shown for three samples, so its handover has a steady frame to compare.
          if (run.stopping && run.samples.slice(-3).every((sample) => sample.layer === "game"))
            run.stop = true;
          if (shown === "game" && (before === "leaving" || before === "tab"))
            shoot("first-moving-frame", image);
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, 25 - (Date.now() - begun))),
          );
        }
      })();
    },
    { layer: LAYER, body: TAB_BODY, shotsAt },
  );
  return async () =>
    desktop.app.evaluate(async ({ nativeImage }) => {
      const run = (globalThis as unknown as { islandWait: any }).islandWait;
      run.stopping = true;
      setTimeout(() => (run.stop = true), 5_000);
      await run.done;
      const { w, h } = run.crop;
      // The shift of b against a, within 4 pixels, with the least mean difference per channel.
      const line = (a: Buffer, b: Buffer) => {
        let best = { dx: 0, dy: 0, diff: Infinity };
        for (let dy = -4; dy <= 4; dy++)
          for (let dx = -4; dx <= 4; dx++) {
            let sum = 0;
            let count = 0;
            for (let y = 4; y < h - 4; y += 2)
              for (let x = 4; x < w - 4; x += 2) {
                const i = (y * w + x) * 4;
                const j = ((y + dy) * w + x + dx) * 4;
                for (let c = 0; c < 3; c++) sum += Math.abs(a[i + c]! - b[j + c]!);
                count += 3;
              }
            if (sum / count < best.diff) best = { dx, dy, diff: sum / count };
          }
        return best;
      };
      // The picture counts once the samples on both sides show it too, so the capture can't be a frame behind the page.
      // The game counts from its first sample: after that its camera turns to the keeper on its own.
      const steady = (i: number, layer: string) =>
        run.samples[i - 1]?.layer === layer &&
        run.samples[i]?.layer === layer &&
        run.samples[i + 1]?.layer === layer;
      const handovers = [];
      for (const [from, to] of [
        ["cover", "tab"],
        ["tab", "game"],
      ]) {
        const last = run.samples.findLastIndex((_: unknown, i: number) => steady(i, from));
        const next = run.samples.findIndex(
          (sample: { layer: string }, i: number) =>
            i > last && (to === "game" ? sample.layer === to : steady(i, to)),
        );
        if (last < 0 || next < 0) continue;
        for (const [end, i] of [
          ["a", last],
          ["b", next],
        ] as const)
          run.shots.push({
            name: `crop-${from}-${to}-${end}`,
            png: nativeImage
              .createFromBitmap(run.crops[i], { width: w, height: h })
              .toPNG()
              .toString("base64"),
          });
        handovers.push({
          from,
          to,
          at: run.samples[next].at,
          ...line(run.crops[last], run.crops[next]),
        });
      }
      return { samples: run.samples, handovers, shots: run.shots };
    }) as Promise<{
      samples: WaitSample[];
      handovers: Handover[];
      shots: { name: string; png: string }[];
    }>;
}

// The island's warnings and errors, printed with the test's output, so a page that never draws says why.
async function watchIslandConsole({ app }: Awaited<ReturnType<typeof launchDesktopApp>>) {
  await app.evaluate(({ app }) => {
    const lines: string[] = [];
    (globalThis as unknown as { islandConsole: string[] }).islandConsole = lines;
    app.on("web-contents-created", (_event, contents) => {
      if (contents.getType() !== "webview") return;
      contents.on("console-message", ({ level, message, sourceId, lineNumber }) => {
        if (level === "warning" || level === "error")
          lines.push(`${level}: ${message} (${sourceId}:${lineNumber})`);
      });
    });
  });
  return async () => {
    const lines = await app.evaluate(
      () => (globalThis as unknown as { islandConsole: string[] }).islandConsole,
    );
    if (lines.length) console.log(`The island's console:\n${lines.join("\n")}`);
  };
}

function inIsland({ app }: Awaited<ReturnType<typeof launchDesktopApp>>, script: string) {
  return app.evaluate(async ({ webContents }, script) => {
    const guest = webContents
      .getAllWebContents()
      .find((contents) => contents.getType() === "webview");
    const frame = guest?.mainFrame.framesInSubtree.find((entry) => entry.url === "about:srcdoc");
    if (!frame) throw Error("The app has not loaded.");
    return frame.executeJavaScript(script, true);
  }, script);
}

// A real click in the island, routed from dohc's window as a mouse's is. dohc acts on an app's request to open a table
// only for a press in the app.
async function pressIsland(
  desktop: Awaited<ReturnType<typeof launchDesktopApp>>,
  selector: string,
) {
  const view = (await desktop.page
    .locator('[data-testid="app-view-webview"]:visible')
    .boundingBox())!;
  const [frameX, frameY, x, y] = await desktop.app.evaluate(async ({ webContents }, selector) => {
    const guest = webContents
      .getAllWebContents()
      .find((contents) => contents.getType() === "webview");
    const frame = guest?.mainFrame.framesInSubtree.find((entry) => entry.url === "about:srcdoc");
    if (!guest || !frame) throw Error("The app has not loaded.");
    const corner = (await guest.mainFrame.executeJavaScript(
      "(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left, r.top]; })()",
    )) as number[];
    const middle = (await frame.executeJavaScript(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`,
    )) as number[];
    return [...corner, ...middle];
  }, selector);
  await desktop.page.mouse.click(view.x + frameX! + x!, view.y + frameY! + y!);
}

// A UI audit takes Play's wait in each look; other runs take it once, as the window opens.
const LOOKS = SHOT_DIR
  ? (["light", "dark", "reduced"] as const).flatMap((look) =>
      [1280, 1440].map((width) => ({ look, width, name: ` (${look}, ${width})` })),
    )
  : [{ look: null, width: null, name: "" }];

for (const { look, width, name } of LOOKS)
  test(`Create and play makes the named workspace with the island, opens the island without a review, and the first key press reaches the island${name}`, async () => {
    test.setTimeout(240_000);
    const workspace = await createTempWorkspace();
    let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
    let printConsole = async () => {};
    try {
      desktop = await launchDesktopApp({ workspace });
      printConsole = await watchIslandConsole(desktop);
      const { page } = desktop;
      if (width)
        await (
          await desktop.app.browserWindow(page)
        ).evaluate((window, size) => window.setSize(size.width, size.height), {
          width,
          height: Math.round((width * 10) / 16),
        });
      await expect(page.getByTestId("workshop-island")).toBeVisible({ timeout: 20_000 });
      // The first workspace gets the island unless the person turns it off.
      await expect(page.getByRole("switch", { name: "Workshop Island" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      // The preview drifts, and rests at once when the person asks for less motion.
      expect(await page.evaluate(drift("running"))).toBe(true);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect.poll(() => page.evaluate(drift("finished"))).toBe(true);
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await shoot(page, `workshop-island-switch-${theme}`);
      }
      await page.evaluate(() => delete document.documentElement.dataset.theme);
      await page.emulateMedia({
        reducedMotion: look === "reduced" ? "reduce" : null,
        colorScheme: look === "dark" ? "dark" : look ? "light" : null,
      });

      const review = watchForReview(page);
      const pressed = Date.now();
      // When the island's tab first shows, and when its app first loads: the rest is approving it.
      const marks: { tab?: number; app?: number } = {};
      const sampled = await sampleWait(desktop, [500, 2_000]);
      await page.getByRole("button", { name: "Create and play" }).click();
      // The app runs in its own guest; its page is the srcdoc frame inside it.
      const inApp = (script: string) => inIsland(desktop!, script);
      // The first frame: the canvas has drawn something other than clear pixels.
      await expect
        .poll(
          async () => {
            await review.check();
            if (await page.getByTestId("app-view-checking").isVisible()) marks.tab ??= Date.now();
            return inApp(`(() => {
            const canvas = document.querySelector("canvas.island-canvas");
            if (!canvas || !canvas.width || !canvas.height) return false;
            const pixel = canvas.getContext("2d").getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
            return pixel[3] !== 0;
          })()`)
              .then((drawn: unknown) => ((marks.app ??= Date.now()), drawn))
              .catch(() => false);
          },
          { timeout: 120_000, intervals: [25] },
        )
        .toBe(true);
      const firstFrame = Date.now();
      test.info().annotations.push({
        type: "timing",
        description: `Play to first frame ${firstFrame - pressed} ms: tab ${(marks.tab ?? NaN) - pressed}, app loaded ${(marks.app ?? NaN) - pressed}`,
      });
      expect(review.seen.review).toBe(false);
      await stat(
        join(workspace.baseDir, "dohc", "Personal", "workshop-island", "app.publish.json"),
      );
      // No screenshot until the sampler stops: Playwright's screenshot of the window resizes the island's webview to the
      // whole window for a frame or two, which a player never sees. The sampler takes the first moving frame instead.
      // The canvas paints its opening scene before the island's lines arrive; the prompt waits for them.
      await expect.poll(() => inApp(startLine), { timeout: 30_000 }).toBe("Press any key");
      const prompted = Date.now();
      const wait = await sampled();
      for (const shot of wait.shots)
        if (SHOT_DIR || shot.name.startsWith("plain"))
          await writeFile(
            SHOT_DIR
              ? join(SHOT_DIR, `workshop-island-play-${look}-${width}-${shot.name}.png`)
              : test.info().outputPath(`${shot.name}.png`),
            Buffer.from(shot.png, "base64"),
          );
      // From the window switch to the prompt, the tab body is never one plain color, and the island never moves or
      // changes size as one picture of it hands over to the next.
      const switched = wait.samples.filter((sample) => sample.layer !== "manager");
      const plainest = switched.reduce((most, sample) =>
        sample.plain > most.plain ? sample : most,
      );
      const layers = [...new Set(switched.map((sample) => sample.layer))].map(
        (layer) => `${layer} ${switched.filter((sample) => sample.layer === layer).length}`,
      );
      test.info().annotations.push({
        type: "wait",
        description: `${switched.length} samples after the switch, (${layers.join(", ")}), most of the tab body one color ${(plainest.plain * 100).toFixed(1)}% (${plainest.layer} at ${plainest.at} ms); handovers ${JSON.stringify(wait.handovers)}; Press any key ${prompted - pressed} ms`,
      });
      expect(switched.length).toBeGreaterThan(20);
      expect(switched.filter((sample) => sample.plain > 0.9)).toEqual([]);
      expect(wait.handovers.map((handover) => `${handover.from}>${handover.to}`)).toEqual([
        "cover>tab",
        "tab>game",
      ]);
      for (const handover of wait.handovers) {
        expect(Math.abs(handover.dx), JSON.stringify(handover)).toBeLessThanOrEqual(2);
        expect(Math.abs(handover.dy), JSON.stringify(handover)).toBeLessThanOrEqual(2);
        expect(handover.diff, JSON.stringify(handover)).toBeLessThan(12);
      }

      // The person presses a key with nothing clicked first. It goes where focus is: into the app.
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => inApp(startLine)).toBe(null);
      await expect
        .poll(() => inApp(`document.querySelector(".island-goal h2")?.textContent ?? null`))
        .toBe("Light the lamp.");
      await shoot(page, "workshop-island-burst");
    } finally {
      await printConsole().catch(() => {});
      await cleanupDesktopWorkspace(desktop, workspace);
    }
  });

for (const theme of ["light", "dark"] as const) {
  test(`Add Workshop Island opens the island without a review in an existing workspace (${theme})`, async () => {
    test.setTimeout(240_000);
    const workspace = await createTempWorkspace();
    let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
    try {
      desktop = await launchDesktopApp({ workspace });
      const { page } = desktop;
      await openWorkspaceFromFirstRun(page, workspace);
      await trustOpenWorkspace(desktop);
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      const actions = page.getByRole("button", { name: "Apps actions" });
      await actions.click();
      const add = page.getByRole("menuitem", { name: "Add Workshop Island" });
      await expect(add).toBeVisible();
      await shoot(page, `workshop-island-add-menu-${theme}`);
      const review = watchForReview(page);
      await add.click();
      // An app's tab carries its folder's name.
      await expect(page.getByRole("tab", { name: /workshop-island/ })).toBeVisible();
      await stat(join(workspace.rootPath, "workshop-island", "app.publish.json"));
      await expect
        .poll(
          async () => {
            await review.check();
            return inIsland(desktop!, startLine).catch(() => null);
          },
          { timeout: 120_000, intervals: [25] },
        )
        .toBe("Press any key");
      expect(review.seen.review).toBe(false);
      await expect(actions).toHaveCount(0);
      await shoot(page, `workshop-island-added-${theme}`);
    } finally {
      await cleanupDesktopWorkspace(desktop, workspace);
    }
  });
}

test("Add Workshop Island again, after its folder is gone, opens Review app: the island was approved here before", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await trustOpenWorkspace(desktop);
    await openExplorerView(page);
    const add = async () => {
      const actions = page.getByRole("button", { name: "Apps actions" });
      await expect(actions).toBeVisible({ timeout: 30_000 });
      await actions.click();
      await page.getByRole("menuitem", { name: "Add Workshop Island" }).click();
    };
    await add();
    await expect
      .poll(() => inIsland(desktop!, startLine).catch(() => null), { timeout: 120_000 })
      .toBe("Press any key");
    // The person deletes the folder outside dohc. Its approval and Island ledger stay.
    await rm(join(workspace.rootPath, "workshop-island"), { recursive: true, maxRetries: 5 });
    await add();
    await expect(page.getByTestId("app-publication-dialog")).toBeVisible({ timeout: 120_000 });
    await shoot(page, "workshop-island-add-again-review");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("the island's Open shows the Things table beside it", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await trustOpenWorkspace(desktop);
    await openExplorerView(page);
    await page.getByRole("button", { name: "Apps actions" }).click();
    await page.getByRole("menuitem", { name: "Add Workshop Island" }).click();
    await expect
      .poll(() => inIsland(desktop!, startLine).catch(() => null), { timeout: 120_000 })
      .toBe("Press any key");
    await pressIsland(desktop, "canvas.island-canvas");
    const open = `document.querySelector(".island-goal li.now button")?.textContent ?? null`;
    await expect.poll(() => inIsland(desktop!, open)).toBe("Open Things");
    await pressIsland(desktop, ".island-goal li.now button");
    const beside = page.getByRole("region", { name: "Editor group 2" });
    await expect(beside.getByRole("columnheader", { name: "Word" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(beside.getByRole("columnheader", { name: "Where" })).toBeVisible();
    await shoot(page, "workshop-island-open-things");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("Create and play from Manage workspaces opens its new window on the island's picture", async () => {
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    await openWorkspaceFromFirstRun(desktop.page, workspace);
    await desktop.page.getByTestId("workspace-switcher").click();
    const managerOpened = desktop.app.waitForEvent("window");
    await desktop.page.getByTestId("workspace-switcher-manage").click();
    const manager = await managerOpened;
    const islandOpened = desktop.app.waitForEvent("window");
    // Off by default once there is a workspace.
    const toggle = manager.getByRole("switch", { name: "Workshop Island" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await manager.getByRole("button", { name: "Create and play" }).click();
    const island = await islandOpened;
    await expect(
      island.getByTestId("workspace-preparing").getByTestId("island-arrival"),
    ).toBeVisible({ timeout: 30_000 });
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
