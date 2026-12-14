import { expect, test, type Page } from "@playwright/test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRecord } from "./helpers/dataCollection";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openExplorerView,
  openWorkspaceFromFirstRun,
  trustOpenWorkspace,
} from "./helpers/workspace";

const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR;

async function shoot(desktop: Awaited<ReturnType<typeof launchDesktopApp>>, name: string) {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  // A Playwright screenshot resizes the guest for a frame and can clip the island in a split.
  const win = await desktop.app.browserWindow(desktop.page);
  const png = await win.evaluate(async (window) =>
    (await window.webContents.capturePage()).toPNG().toString("base64"),
  );
  await writeFile(join(SHOT_DIR, `${name}.png`), Buffer.from(png, "base64"));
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
          // The right edge stays clear of both the workspace loading panel and the game's title.
          run.crop = { w: Math.round(320 * ratio), h: Math.round(200 * ratio) };
          const x0 = width - run.crop.w;
          const y0 = Math.round((height + body.y * ratio - run.crop.h) / 2);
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
  const win = await desktop.app.browserWindow(desktop.page);
  await win.evaluate((window) => window.focus());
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
      `(() => { const control = document.querySelector(${JSON.stringify(selector)}); control.scrollIntoView({block:"nearest",behavior:"instant"}); const r = control.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`,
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
        await shoot(desktop, `workshop-island-switch-${theme}`);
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
      await shoot(desktop, "workshop-island-burst");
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
      await shoot(desktop, `workshop-island-add-menu-${theme}`);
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
      await actions.click();
      await expect(page.getByRole("menuitem", { name: "New app", exact: true })).toBeVisible();
      await expect(add).toHaveCount(0);
      await page.keyboard.press("Escape");
      await shoot(desktop, `workshop-island-added-${theme}`);
      await pressIsland(desktop, ".island-launch button:nth-child(2)");
      const beside = page.getByRole("region", { name: "Editor group 2" });
      await expect(beside.getByRole("columnheader", { name: "Word" })).toBeVisible();
      await expect
        .poll(() => inIsland(desktop!, "document.querySelector('.island-goal li.now')?.innerText"))
        .toMatch(/lantern.*Enter/s);
      await createRecord(beside, "lantern");
      const read = (selector: string) =>
        inIsland(
          desktop!,
          "document.querySelector(" + JSON.stringify(selector) + ")?.textContent?.trim()",
        );
      const action = ".island-goal li.now button";
      for (const step of ["Pick up lantern", "Light the lamp"]) {
        await expect.poll(() => read(action)).toBe(step);
        await pressIsland(desktop, action);
      }
      await expect.poll(() => read(action)).toBe("Open tree");
      await pressIsland(desktop, ".island-sail");
      const turns = () => read("dialog[open] .wake-score span");
      await expect.poll(turns).toBe("Turns 0 · Par 3");
      await pressIsland(desktop, ".wake-lane.left");
      await expect.poll(turns).toBe("Turns 1 · Par 3");

      // A quick player can reach this button while the host still limits repeated opens.
      const panel = page.getByTestId("collection-record-panel");
      await pressIsland(desktop, ".wake-manifest button");
      await expect
        .poll(
          async () => {
            if (await panel.isVisible()) return true;
            if (String(await read(".wake-log small")).includes("Try Open record")) {
              expect(await turns()).toBe("Turns 1 · Par 3");
              await pressIsland(desktop!, ".wake-manifest button");
            }
            return false;
          },
          { timeout: 12_000 },
        )
        .toBe(true);
      await expect(panel.getByRole("button", { name: "lantern", exact: true })).toBeVisible();
      await pressIsland(desktop, ".island-sail");
      await expect.poll(turns).toBe("Turns 1 · Par 3");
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
    await page.getByRole("button", { name: "Refresh files" }).click();
    await add();
    await expect(page.getByTestId("app-publication-dialog")).toBeVisible({ timeout: 120_000 });
    await shoot(desktop, "workshop-island-add-again-review");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("the island's Open shows Things, a new light survives restart, and the player crosses the stream", async () => {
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
    const open = `document.querySelector(".island-goal li.now button")?.textContent?.trim() ?? null`;
    const inApp = (script: string) => inIsland(desktop!, script);
    const button = () => inApp(open).catch(() => null);
    const started = Date.now();
    await expect.poll(button).toBe("Open Things");
    await pressIsland(desktop, ".island-lights button:nth-child(2)");
    await expect
      .poll(() =>
        inApp("document.querySelector('.island-lights [aria-pressed=true]')?.textContent"),
      )
      .toBe("lantern");
    if (SHOT_DIR)
      await expect
        .poll(() => inApp('getComputedStyle(document.querySelector(".island-goal")).opacity'))
        .toBe("1");
    await shoot(desktop, "workshop-island-choice");
    // Clicking a quest control leaves the island ready for keyboard play.
    await page.keyboard.press("h");
    await expect
      .poll(() => inApp("document.querySelector('.island-caption')?.textContent"))
      .toContain("Choose a light");
    await pressIsland(desktop, ".island-steps");
    await page.keyboard.press("m");
    await expect
      .poll(() => inApp("document.querySelector('.island-mute')?.textContent"))
      .toBe("Sound off");
    await page.keyboard.press("m");
    await pressIsland(desktop, ".island-steps");
    await pressIsland(desktop, ".island-goal li.now button");
    const beside = page.getByRole("region", { name: "Editor group 2" });
    await expect(beside.getByRole("columnheader", { name: "Word" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(beside.getByRole("columnheader", { name: "Where" })).toBeVisible();
    await expect
      .poll(() => inApp("document.querySelector('.island-goal li.now')?.innerText"))
      .toMatch(/lantern.*Enter/s);
    await shoot(desktop, "workshop-island-open-things");
    await createRecord(beside, "lantern");
    await expect.poll(button).toBe("Pick up lantern");
    console.log("Start to first light on the beach (ms)", Date.now() - started);
    await shoot(desktop, "workshop-island-beach");
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await openWorkspaceFromFirstRun(desktop.page, workspace);
    await expect.poll(button, { timeout: 60_000 }).toBe("Pick up lantern");
    expect(await inApp(startLine)).toBeNull();
    await expect
      .poll(() => inApp('getComputedStyle(document.querySelector(".island-goal")).opacity'))
      .toBe("1");
    await pressIsland(desktop, ".island-goal li.now button");
    await expect.poll(button).toBe("Light the lamp");
    await shoot(desktop, "workshop-island-carry");
    await pressIsland(desktop, ".island-goal li.now button");
    await expect.poll(button).toBe("Open tree");
    if (SHOT_DIR)
      await expect
        .poll(() =>
          inApp('Number(getComputedStyle(document.querySelector(".island-title")).opacity)'),
        )
        .toBeGreaterThan(0.9);
    await shoot(desktop, "workshop-island-lit");
    // The light the player chose is the one they can open and change. The
    // island follows that record even after restarting and opening the table.
    await pressIsland(desktop, ".island-list");
    const listCard = () => inApp("document.querySelector('.island-bridge')?.innerText");
    await expect.poll(listCard).toContain("Your lantern is line");
    expect(await listCard()).toMatch(/three dots next to Apps.*New app.*New list and form/s);
    if (SHOT_DIR)
      await expect
        .poll(() => inApp("getComputedStyle(document.querySelector('.island-bridge')).opacity"))
        .toBe("1");
    await shoot(desktop, "workshop-island-your-list");
    await pressIsland(desktop, ".island-bridge .island-card-actions button");
    const lampPanel = desktop.page.getByTestId("collection-record-panel");
    await lampPanel.getByRole("button", { name: "lantern", exact: true }).click();
    const lampWord = lampPanel.getByRole("textbox", { name: "Word", exact: true });
    await lampWord.fill("torch");
    await lampWord.press("Enter");
    await expect.poll(listCard).toContain("It's torch in Things and in the lamp now.");
    await shoot(desktop, "workshop-island-changed-light");
    await lampPanel.getByRole("button", { name: "torch", exact: true }).click();
    await lampWord.fill("lantern");
    await lampWord.press("Enter");
    await expect.poll(listCard).toContain("Your lantern is line");
    await pressIsland(desktop, ".island-bridge-ask summary");
    await pressIsland(desktop, ".island-bridge-ask input");
    await desktop.page.keyboard.type("Choir practice");
    await pressIsland(desktop, ".island-bridge-ask button.quiet");
    await expect
      .poll(() => inApp("document.querySelector('.island-tock blockquote')?.textContent"))
      .toContain("Choir practice");
    await pressIsland(desktop, ".island-tock button.quiet");
    await expect
      .poll(() => inApp("document.querySelector('.island-bridge-ask input')?.value"))
      .toBe("Choir practice");
    await pressIsland(desktop, ".island-bridge header button");
    await expect.poll(() => inApp("document.activeElement?.className")).toBe("island-canvas");
    await desktop.page.getByRole("button", { name: "Apps actions" }).click();
    await desktop.page.getByRole("menuitem", { name: "New app", exact: true }).click();
    await expect(desktop.page.getByRole("button", { name: /^New list and form/ })).toBeVisible();
    await desktop.page.keyboard.press("Escape");
    await expect(desktop.page.getByRole("dialog", { name: "New app" })).toBeHidden();
    await pressIsland(desktop, ".island-book");
    const lantern = "dialog[open] .island-guide-records button[aria-label*='lantern']";
    await expect
      .poll(() => inApp(`document.querySelector("${lantern}")?.textContent`))
      .toContain("lamp");
    await shoot(desktop, "workshop-island-guide");
    await desktop.page.keyboard.press("Escape");
    await expect.poll(() => inApp("document.activeElement?.className")).toBe("island-canvas");

    await pressIsland(desktop, ".island-sail");
    const score = () => inApp("document.querySelector('.wake-score span')?.textContent");
    await expect.poll(score).toBe("Turns 0 · Par 3");
    await desktop.page.keyboard.press("ArrowLeft");
    await expect.poll(score).toBe("Turns 1 · Par 3");
    await pressIsland(desktop, ".wake-lane.down");
    await expect.poll(score).toBe("Turns 2 · Par 3");
    await desktop.page.keyboard.press("ArrowLeft");
    await expect
      .poll(() => inApp("document.querySelector('.wake-next')?.textContent"))
      .toBe("Next passage");
    await shoot(desktop, "workshop-island-starwake");
    await desktop.page.keyboard.press("Escape");
    await expect.poll(() => inApp("document.activeElement?.className")).toBe("island-canvas");

    // Apply what the lamp taught to an existing record, using the panel the tree opens.
    await pressIsland(desktop, ".island-goal li.now button");
    await expect
      .poll(
        async () => {
          const step = String(await inApp("document.querySelector('li.now')?.innerText"));
          // The host limits repeated opens. A fast player can try again on the same step.
          if (
            step.includes("Open tree") &&
            !step.includes("record title") &&
            String(await inApp("document.querySelector('.island-caption')?.textContent")).includes(
              "Try again in a few seconds",
            )
          )
            await pressIsland(desktop!, ".island-goal li.now button");
          return step;
        },
        { timeout: 12_000 },
      )
      .toContain("record title");
    const panel = desktop.page.getByTestId("collection-record-panel");
    await panel.getByRole("button", { name: "tree", exact: true }).click();
    const input = panel.getByRole("textbox", { name: "Word", exact: true });
    await expect(input).toHaveValue("tree");
    await input.fill("stone");
    await input.press("Enter");
    await expect.poll(button).toBe("Pick up stone");
    await pressIsland(desktop, ".island-goal li.now button");
    await expect.poll(button).toBe("Drop in stream");
    await shoot(desktop, "workshop-island-crossing");
    await pressIsland(desktop, ".island-goal li.now button");
    await expect.poll(button).toBe("Open key");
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

test("Beat 3 tracks sink/float/ledge recovery, Tock introduces itself before Settings, and Morning skips early with Work summary opt-in", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  let printConsole = async () => {};
  try {
    desktop = await launchDesktopApp({ workspace });
    printConsole = await watchIslandConsole(desktop);
    const { page } = desktop;
    const inApp = (script: string) => inIsland(desktop!, script);

    await expect(page.getByTestId("workshop-island")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Create and play" }).click();
    await expect
      .poll(() => inApp(startLine).catch(() => null), { timeout: 120_000 })
      .toBe("Press any key");
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() => inApp(`document.querySelector(".island-goal h2")?.textContent ?? null`))
      .toBe("Light the lamp.");

    const islandDir = join(workspace.baseDir, "dohc", "Personal", "workshop-island");
    const manifest = JSON.parse(
      await readFile(join(workspace.baseDir, "dohc", "Personal", ".dohc", "manifest.json"), "utf8"),
    ) as { workspaceId: string };
    const workspaceId = manifest.workspaceId;
    const described = await page.evaluate(async (id) => {
      const bridge = (
        window as unknown as { dohcDesktop: { dataset: (req: unknown) => Promise<unknown> } }
      ).dohcDesktop;
      const result = (await bridge.dataset({
        action: "describe",
        workspaceId: id,
        datasetPath: "workshop-island/dataset.json",
      })) as {
        dataset: {
          revision: number;
          revisionSha256: string;
          tables: { name: string; fields: { fieldId: string; name: string }[] }[];
          operations: { operationId: string; name: string }[];
        };
      };
      const thingsTable = result.dataset.tables.find((table) => table.name === "Things")!;
      const fieldId = (name: string) =>
        thingsTable.fields.find((field) => field.name === name)!.fieldId;
      const opId = (name: string) =>
        result.dataset.operations.find((op) => op.name === name)!.operationId;
      return {
        revision: result.dataset.revision,
        revisionSha256: result.dataset.revisionSha256,
        wordField: fieldId("Word"),
        whereField: fieldId("Where"),
        ops: {
          things: opId("things"),
          rewrite: opId("rewrite"),
          move: opId("move"),
        },
      };
    }, workspaceId);

    let seq = 0;
    const invoke = <T>(op: keyof typeof described.ops, input: Record<string, unknown>) =>
      page.evaluate(
        async ({ id, rev, sha, opId, input, key }) => {
          const bridge = (
            window as unknown as { dohcDesktop: { dataset: (req: unknown) => Promise<unknown> } }
          ).dohcDesktop;
          const res = (await bridge.dataset({
            action: "invoke",
            workspaceId: id,
            datasetPath: "workshop-island/dataset.json",
            operationId: opId,
            revision: rev,
            revisionSha256: sha,
            input,
            idempotencyKey: key,
          })) as { result: unknown };
          return res.result;
        },
        {
          id: workspaceId,
          rev: described.revision,
          sha: described.revisionSha256,
          opId: described.ops[op],
          input,
          key: `wi-onboard-${++seq}`,
        },
      ) as Promise<T>;
    type ThingRow = { id: number; version: number; values: Record<string, string> };
    const readLine = async (line: number) => {
      const { rows } = await invoke<{ rows: ThingRow[] }>("things", { limit: 100 });
      return rows.find((row) => row.id === line)!;
    };
    const rewriteLine = async (line: number, word: string) => {
      const row = await readLine(line);
      await invoke("rewrite", {
        id: line,
        expectedVersion: row.version,
        values: { [described.wordField]: word },
      });
    };
    const moveLine = async (line: number, to: string) => {
      const row = await readLine(line);
      await invoke("move", {
        line,
        version: row.version,
        from: row.values[described.whereField]!,
        to,
      });
    };
    const goalSteps = () =>
      inApp(`(() => [...document.querySelectorAll(".island-goal ol li")].map((li) => ({
        text: li.childNodes[0]?.textContent?.trim() ?? "",
        cls: li.className,
      })))()`) as Promise<{ text: string; cls: string }[]>;

    // Beats 1 & 2 -> reach Beat 3.
    await moveLine(2, "lamp");
    await rewriteLine(2, "lantern");
    await rewriteLine(13, "stone");
    await moveLine(13, "stream");
    await expect
      .poll(() => inApp(`document.querySelector(".island-goal h2")?.textContent ?? null`))
      .toBe("Get the key and unlock the workshop.");

    // Beat 3: 4 steps with sink -> ledge un-tick recovery -> sink -> float -> gate.
    const startSteps = await goalSteps();
    expect(startSteps).toHaveLength(4);
    expect(startSteps[1]!.cls).not.toBe("done");

    await rewriteLine(4, "stone");
    await expect
      .poll(async () => (await readLine(4)).values[described.whereField])
      .toBe("bay-floor");
    await expect
      .poll(async () => (await goalSteps()).map((s) => s.cls))
      .toEqual(["done", "done", "now", ""]);

    // Reverting to key before floating ashore lets the gull snatch it to ledge: step 2 un-ticks so Hint recovers.
    await rewriteLine(4, "key");
    await expect.poll(async () => (await readLine(4)).values[described.whereField]).toBe("ledge");
    await expect
      .poll(async () => (await goalSteps()).map((s) => s.cls))
      .toEqual(["now", "", "", ""]);

    await rewriteLine(4, "stone");
    await expect
      .poll(async () => (await readLine(4)).values[described.whereField])
      .toBe("bay-floor");
    await rewriteLine(4, "plank");
    await expect.poll(async () => (await readLine(4)).values[described.whereField]).toBe("beach");
    await expect
      .poll(async () => (await goalSteps()).map((s) => s.cls))
      .toEqual(["done", "done", "done", "now"]);

    await rewriteLine(4, "key");
    await moveLine(4, "gate");
    // Beat 4: wait for both compass and embers to burn to ash, then restore compass.
    await expect
      .poll(async () => [
        (await readLine(7)).values[described.wordField],
        (await readLine(9)).values[described.wordField],
      ])
      .toEqual(["ash", "ash"]);
    await rewriteLine(7, "compass");
    await expect
      .poll(() => inApp(`document.querySelector(".island-goal h2")?.textContent ?? null`))
      .toBe("Make a way across the strait.");

    // Beat 5 shows the job before sending, then keeps it while the player visits Settings.
    await pressIsland(desktop, ".island-goal-ask button");
    await expect
      .poll(() => inApp(`document.querySelector(".island-tock h2")?.textContent ?? null`))
      .toBe("Tock, Wren's robot");
    await expect
      .poll(() => inApp(`document.querySelector(".island-tock")?.textContent ?? ""`))
      .toContain("This goes to your agent’s chat.");
    const reviewed = await inApp("document.querySelector('.island-tock blockquote')?.textContent");
    expect(reviewed).toBeTruthy();
    await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

    await pressIsland(desktop, ".island-tock .island-card-actions button:first-child");
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible({ timeout: 20_000 });
    await settingsDialog
      .getByRole("button", { name: "Cancel" })
      .click({ timeout: 2_000 })
      .catch(() => {});
    await settingsDialog.getByRole("button", { name: "Close settings" }).click();
    await expect(settingsDialog).toHaveCount(0);
    await expect
      .poll(() => inApp(`document.querySelector(".island-tock")?.textContent ?? ""`))
      .toContain("No agent is turned on yet. Add or enable one in Settings, then come back here.");
    expect(await inApp("document.querySelector('.island-tock blockquote')?.textContent")).toBe(
      reviewed,
    );

    await pressIsland(desktop, ".island-tock .island-card-actions button.quiet");
    await expect
      .poll(() => inApp(`document.querySelector(".island-tock")?.textContent ?? null`))
      .toBeNull();

    // Edit world.json and approve to reach Beat 6.
    const worldPath = join(islandDir, "world.json");
    const worldSource = await readFile(worldPath, "utf8");
    await writeFile(worldPath, worldSource.replace('"floats": false', '"floats": true'), "utf8");
    await page.getByTitle("Review app").click();
    const pubDialog = page.getByTestId("app-publication-dialog");
    await expect(pubDialog).toBeVisible({ timeout: 20_000 });
    const approveChanges = pubDialog.getByRole("button", { name: "Approve changes" });
    await expect(approveChanges).toBeVisible({ timeout: 20_000 });
    await approveChanges.click();
    await expect(pubDialog).toHaveCount(0);
    await expect.poll(() => inApp(startLine).catch(() => null), { timeout: 60_000 }).not.toBeNull();
    await pressIsland(desktop, "canvas.island-canvas");
    await expect
      .poll(() => inApp(`document.querySelector(".island-goal h2")?.textContent ?? null`), {
        timeout: 30_000,
      })
      .toBe("Light and aim the beacon.");

    // Beat 6 & 7 -> reach Beat 8 Morning.
    await rewriteLine(14, "plank");
    await expect
      .poll(async () => (await readLine(14)).values[described.whereField])
      .toBe("islet-shore");
    await rewriteLine(14, "lens");
    await moveLine(14, "beacon");
    await moveLine(7, "beacon");
    await expect
      .poll(() => inApp(`document.querySelector(".island-goal h2")?.textContent ?? null`))
      .toBe("Bring up the sun.");

    await rewriteLine(6, "sun");
    // Advance past any queued reaction captions atomically until Beat 8's dawn line shows, then click to skip early.
    await expect
      .poll(
        () =>
          inApp(`(() => {
            const caption = document.querySelector(".island-caption");
            const text = caption?.textContent ?? "";
            if (text.includes("Morning!")) return true;
            if (caption) caption.click();
            return false;
          })()`),
        { timeout: 30_000, intervals: [100] },
      )
      .toBe(true);
    expect(await inApp(`document.querySelector(".island-ending")`)).toBeNull();
    const skippedAt = Date.now();
    await pressIsland(desktop, ".island-caption");
    await expect
      .poll(() => inApp(`document.querySelector(".island-ending h2")?.textContent ?? null`), {
        timeout: 1_000,
        intervals: [25],
      })
      .toBe("Morning on Workshop Island");
    expect(Date.now() - skippedAt).toBeLessThan(1_000);

    // Morning card copy and single-primary button hierarchy (poll for async workSummary read).
    await expect
      .poll(
        () =>
          inApp(`(() =>
            [...document.querySelectorAll(".island-ending .island-card-actions button")].map((button) => ({
              text: button.textContent?.trim() ?? "",
              quiet: button.classList.contains("quiet"),
            }))
          )()`),
        { timeout: 10_000 },
      )
      .toEqual([
        { text: "Keep playing", quiet: false },
        { text: "Turn on Work summary", quiet: true },
        { text: "Ask Tock to build an app", quiet: true },
      ]);
    const morningText = (await inApp(
      `document.querySelector(".island-ending")?.textContent ?? ""`,
    )) as string;
    expect(morningText).toContain(
      "Pages, Collections, Files, and Chats are in your workspace sidebar. Sync a workspace to share pages, Collections, and other apps by link.",
    );
    expect(morningText).toContain(
      "Turn on Work summary, and Wren's later crates arrive the morning after you finish work in this workspace. The island only sees that you finished work here, never what you wrote.",
    );

    if (SHOT_DIR) {
      await mkdir(SHOT_DIR, { recursive: true });
      const win = await desktop.app.browserWindow(page);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
          return new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        }, theme);
        await expect
          .poll(() =>
            inApp(
              `parseFloat(getComputedStyle(document.querySelector(".island-ending")).opacity) >= 0.98`,
            ),
          )
          .toBe(true);
        const png = await win.evaluate(async (window) =>
          (await window.webContents.capturePage()).toPNG().toString("base64"),
        );
        await writeFile(join(SHOT_DIR, `wi-morning-card-${theme}.png`), Buffer.from(png, "base64"));
      }
      await page.emulateMedia({ colorScheme: null });
      await page.evaluate(() => delete document.documentElement.dataset.theme);
    }

    // Morning Ask Tock opens Tock's card first and returns to Morning on Not now.
    await pressIsland(desktop, ".island-ending .island-card-actions button:last-child");
    await expect
      .poll(() => inApp(`document.querySelector(".island-tock h2")?.textContent ?? null`))
      .toBe("Tock, Wren's robot");
    expect(await inApp(`document.querySelector(".island-ending")`)).toBeNull();
    await pressIsland(desktop, ".island-tock .island-card-actions button.quiet");
    await expect
      .poll(() => inApp(`document.querySelector(".island-ending h2")?.textContent ?? null`))
      .toBe("Morning on Workshop Island");

    // Turn on Work summary opens the desktop app access dialog.
    await pressIsland(desktop, ".island-ending .island-card-actions button:nth-child(2)");
    await expect(page.getByTestId("app-publication-dialog")).toBeVisible({ timeout: 20_000 });
  } finally {
    await printConsole().catch(() => {});
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
