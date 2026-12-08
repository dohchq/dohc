import { expect, test, type Page } from "@playwright/test";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openExplorerHome,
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

test("Play Workshop Island makes a new workspace, opens the island without a review, and the first key press reaches the island", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const card = page.getByTestId("workshop-island-card");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Create workspace", exact: true })).toBeVisible();
    // The preview drifts, and rests at once when the person asks for less motion.
    expect(await page.evaluate(drift("running"))).toBe(true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => page.evaluate(drift("finished"))).toBe(true);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await shoot(page, `workshop-island-card-${theme}`);
    }
    await page.evaluate(() => delete document.documentElement.dataset.theme);
    await page.emulateMedia({ reducedMotion: null });

    const review = watchForReview(page);
    const pressed = Date.now();
    // When the island's tab first shows, and when its app first loads: the rest is approving it.
    const marks: { tab?: number; app?: number } = {};
    await card.getByRole("button", { name: "Play Workshop Island" }).click();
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
    await stat(join(workspace.baseDir, "dohc", "Personal", "workshop-island", "app.publish.json"));
    await shoot(page, "workshop-island-first-frame");
    // The canvas paints its night before the island's lines arrive; the prompt waits for them.
    await expect.poll(() => inApp(startLine), { timeout: 30_000 }).toBe("Press any key");

    // The person presses a key with nothing clicked first. It goes where focus is: into the app.
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => inApp(startLine)).toBe(null);
    await expect
      .poll(() => inApp(`document.querySelector(".island-keys")?.textContent ?? null`))
      .toBe("Walk with the arrow keys or a click. Click a thing, or press E, to pick it up.");
    await shoot(page, "workshop-island-burst");
  } finally {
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
      await openExplorerHome(page);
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
    await openExplorerHome(page);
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
