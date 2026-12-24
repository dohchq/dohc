import { expect, test, type Page } from "@playwright/test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { askInRoom } from "./helpers/agentTools";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openHomeHistory,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  seedWorkspaceManifest,
  setCanvasTheme,
  type TempWorkspace,
} from "./helpers/workspace";

const canvasTab = (page: Page, title: string) =>
  page
    .getByRole("navigation", { name: "Open canvases" })
    .getByRole("button", { name: title, exact: true });
const shown = (page: Page, title: string) =>
  expect(page.locator("[data-current-canvas]")).toHaveAttribute("aria-label", title);
const sign = (page: Page) => page.getByRole("status", { name: "Settled canvas" });

async function rename(page: Page, from: string, to: string) {
  await canvasTab(page, from).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(to);
  await page.keyboard.press("Enter");
  await expect(canvasTab(page, to)).toBeVisible();
}
async function settle(page: Page, title: string) {
  await canvasTab(page, title).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Settle canvas" }).click();
  await expect(canvasTab(page, title)).toHaveCount(0);
}
async function openFromSettledList(page: Page, title: string) {
  await page.getByRole("button", { name: "Workspace menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settled canvases" }).click();
  await page.locator(".cv-option").getByRole("button", { name: title, exact: true }).click();
}
async function expectSettledView(page: Page, title: string) {
  await shown(page, title);
  await expect(sign(page)).toContainText(`Settled: ${title}`);
  await expect(canvasTab(page, title)).toHaveCount(0);
}
async function leave(page: Page, to: string, settled: string) {
  await canvasTab(page, to).click();
  await shown(page, to);
  await expect(sign(page)).toHaveCount(0);
  await expect(canvasTab(page, settled)).toHaveCount(0);
}

test("a settled canvas opens, takes edits and survives a restart without coming back", async ({}, info) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(temp, "canvas-settle-e2e");
    await writeFile(join(temp.rootPath, "Stall.md"), "# Stall\n\nBring change.\n");
    await writeFile(join(temp.rootPath, "Posters.md"), "# Posters\n\nPrint twelve.\n");
    desktop = await launchDesktopApp({ workspace: temp });
    let { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await rename(page, await createCanvas(page), "Spring fair");
    const composer = page.locator("[data-current-canvas]").getByTestId("chats-lane-composer");
    await composer.fill("The marquee is booked");
    await composer.press("Enter");
    await placeCanvasFile(page, "Stall.md");
    await rename(page, await createCanvas(page), "Shop");

    await settle(page, "Spring fair");
    await expect(page.getByText("Canvas settled.", { exact: true })).toBeVisible();
    await shown(page, "Shop");

    // The Settled list.
    await openFromSettledList(page, "Spring fair");
    await expectSettledView(page, "Spring fair");

    // History belongs to the canvas in front, and opening it changes nothing.
    await openHomeHistory(page);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("canvas-home-history-modal")).toBeHidden();
    await expectSettledView(page, "Spring fair");
    await leave(page, "Shop", "Spring fair");

    // Search, by the canvas's name and by words in its Room.
    const search = page.getByRole("dialog", { name: "Search", exact: true });
    for (const [words, result] of [
      ["Spring fair", /^Spring fair/],
      ["marquee", /marquee is booked/],
    ] as const) {
      await page.locator('button.cv-icon[aria-label="Search"]').click();
      await search.getByRole("textbox", { name: "Search this home" }).fill(words);
      await search.getByRole("button", { name: result }).first().click();
      await expect(search).toHaveCount(0);
      await expectSettledView(page, "Spring fair");
      if (words === "Spring fair") await leave(page, "Shop", "Spring fair");
    }

    // An edit saves, and the canvas stays settled.
    await placeCanvasFile(page, "Posters.md");
    await expectSettledView(page, "Spring fair");
    const savedWidgets = async () => {
      for (const name of await readdir(temp.rootPath)) {
        if (!name.startsWith("canvas-")) continue;
        const text = await readFile(join(temp.rootPath, name, "canvas.dohc.json"), "utf8");
        const layout = JSON.parse(text) as { title: string; cards: unknown[] };
        if (layout.title === "Spring fair") return layout.cards.length;
      }
    };
    await expect.poll(savedWidgets).toBe(3);

    for (const theme of ["light", "dark"] as const) {
      await setCanvasTheme(page, theme);
      await page.screenshot({ path: info.outputPath(`settled-${theme}.png`) });
    }

    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace: temp });
    page = desktop.page;
    await expectSettledView(page, "Spring fair");
    await expect(page.locator("[data-current-canvas]")).toContainText("Print twelve.");

    // Focus mode folds the tabs into the current one, and this canvas has none.
    await page.getByRole("button", { name: "Focus mode" }).click();
    await page.mouse.move(5, 400);
    await expectSettledView(page, "Spring fair");
    await leave(page, "Shop", "Spring fair");
    await page.getByRole("button", { name: "Focus mode" }).click();
    await openFromSettledList(page, "Spring fair");
    await sign(page).getByRole("button", { name: "Reopen" }).click();
    await expect(sign(page)).toHaveCount(0);
    await shown(page, "Spring fair");
    await expect(canvasTab(page, "Spring fair")).toHaveAttribute("aria-current", "page");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

async function seedRunner(temp: TempWorkspace, mode: string, ...args: string[]) {
  const runner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
  const settings: DesktopUserSettings = {
    ...DEFAULT_USER_SETTINGS,
    agents: {
      default: {
        name: "Nova",
        hue: "olive",
        launch: { command: [`node "${runner}" ${mode}`, ...args.map((a) => `"${a}"`)].join(" ") },
        changesFiles: true,
        enabled: true,
        timeoutMinutes: 5,
      },
    },
  };
  await writeFile(join(temp.homeDir, USER_SETTINGS_FILE), JSON.stringify(settings));
}

for (const [mode, words] of [
  ["hold", "Canvas settled. An agent is still working there."],
  ["ask", "Canvas settled. An agent there is waiting for you."],
] as const)
  test(`settling a canvas says what its agent is doing (${mode}), and Undo brings it back`, async ({}, info) => {
    test.setTimeout(180_000);
    const temp = await createTempWorkspace();
    let desktop: LaunchedDesktopApp | null = null;
    try {
      await seedWorkspaceManifest(temp, `canvas-settle-${mode}-e2e`);
      const held = join(temp.baseDir, "held-run.json");
      await seedRunner(temp, mode, ...(mode === "hold" ? [held] : []));
      desktop = await launchDesktopApp({ workspace: temp });
      const { page } = desktop;
      await openWorkspaceFromFirstRun(page, temp);
      await rename(page, await createCanvas(page), "Shop");
      await rename(page, await createCanvas(page), "Spring fair");
      const room = page.locator("[data-current-canvas] [data-canvas-room]");
      await askInRoom(room);
      const composer = room.getByTestId("chats-lane-composer");
      await composer.fill("Plan the stall");
      await composer.press("Enter");
      if (mode === "hold")
        await expect(page.locator("[data-current-canvas] .cv-light")).toHaveCount(1);
      else {
        await expect(room.getByText("Which day do we ship?").first()).toBeVisible();
        // The run ends once it has asked.
        await expect(page.locator("[data-current-canvas] .cv-light")).toHaveCount(0);
      }

      await settle(page, "Spring fair");
      await shown(page, "Shop");
      const notice = page.getByTestId("workspace-shell-notice").filter({ hasText: words });
      await expect(notice).toBeVisible();
      await page.screenshot({ path: info.outputPath(`settling-${mode}.png`) });

      // Settling stopped nothing.
      if (mode === "hold") {
        await expect
          .poll(() => readFile(held, "utf8").then(JSON.parse, () => null))
          .toEqual({ runner: expect.any(Number) });
        const { runner } = JSON.parse(await readFile(held, "utf8")) as { runner: number };
        expect(() => process.kill(runner, 0)).not.toThrow();
      }
      await notice.getByRole("button", { name: "Undo" }).click();
      await shown(page, "Spring fair");
      await expect(sign(page)).toHaveCount(0);
      await expect(canvasTab(page, "Spring fair")).toHaveAttribute("aria-current", "page");
    } finally {
      await cleanupDesktopWorkspace(desktop, temp);
    }
  });
