import { expect, test, type Locator } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Layout, marker } from "../src/canvasLayout";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// Two exports at different resolutions. Their skies change, their foreground is identical.
function ridge(night: boolean) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${night ? 1800 : 900}" height="${night ? 1200 : 600}" viewBox="0 0 900 600">
    <defs>
      <linearGradient id="sky" x2="0" y2="1">
        <stop offset="0.2" stop-color="${night ? "#182554" : "#fa9159"}"/>
        <stop offset="1" stop-color="${night ? "#8795de" : "#fce8b0"}"/>
      </linearGradient>
    </defs>
    <rect width="900" height="600" fill="url(#sky)"/>
    <circle cx="450" cy="284" r="132" fill="${night ? "#dceeff" : "#fff1b3"}"/>
    <path fill="${night ? "#364985" : "#c96753"}" d="M0 240L180 285 270 253 465 352 630 251 900 370V600H0Z"/>
    <path fill="#344963" d="M0 319L215 381 335 332 490 413 650 345 742 364 900 290V600H0Z"/>
    <path fill="#162842" d="M0 394L170 428 385 391 610 467 780 389 900 422V600H0Z"/>
  </svg>`;
}

// Sample the composited pixels. Correct image element sizes alone would also pass
// if one opaque layer hid both sides or the difference blend never took effect.
async function colors(desktop: LaunchedDesktopApp, stage: Locator) {
  const shot = await stage.screenshot({ scale: "css" });
  return desktop.app.evaluate(({ nativeImage }, png) => {
    const image = nativeImage.createFromBuffer(Buffer.from(png, "base64"));
    const { width, height } = image.getSize();
    const bytes = image.toBitmap();
    const fit = Math.min(width / 900, height / 600);
    function sample(x: number, y: number) {
      const column = Math.round(width / 2 + (x - 450) * fit);
      const row = Math.round(height / 2 + (y - 300) * fit);
      const start = 4 * (row * width + column);
      return [...bytes.subarray(start, start + 3)];
    }
    return { left: sample(300, 100), right: sample(600, 100), ridge: sample(450, 550) };
  }, shot.toString("base64"));
}

test("Compare images on a canvas keeps the same detail in both exports and leaves the originals alone", async ({}, info) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const files = [
      { path: "Ridge at dusk.svg", contents: ridge(false) },
      { path: "Ridge at night.svg", contents: ridge(true) },
    ];
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const dusk = await placeCanvasFile(page, files[0].path);
    const night = await placeCanvasFile(page, files[1].path);
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    for (const widget of [dusk, night]) {
      await widget.locator(".cv-grip").click({ modifiers: ["Shift"] });
    }
    const compare = page.getByRole("button", { name: "Compare", exact: true });
    await expect(compare).toBeVisible();
    await expect(page.locator(".cv-saving")).toBeEmpty();
    const id = (await page.locator("[data-current-canvas]").getAttribute("data-current-canvas"))!;
    const cards = async () =>
      Layout.parse(JSON.parse(await readFile(join(workspace.rootPath, marker(id)), "utf8"))).cards;
    const before = await cards();
    await compare.click();
    const dialog = page.getByRole("dialog", { name: "Compare images" });
    const stage = dialog.getByRole("region", { name: "Image previews" });
    const slider = dialog.getByRole("slider", { name: "Image split" });
    await expect(slider).toHaveAttribute("aria-valuenow", "50");
    // The controls can be ready one frame before Chromium paints both SVGs.
    // Check for the orange sky on the left and a blue sky on the right (BGRA).
    const app = desktop;
    await expect(async () => {
      const { left, right } = await colors(app, stage);
      expect(left[2]).toBeGreaterThan(left[0] + 80);
      expect(right[0]).toBeGreaterThan(right[2] + 30);
    }).toPass({ timeout: 5000 });
    const initial = await colors(desktop, stage);
    await dialog.screenshot({ path: info.outputPath("ridge-split.png") });
    await dialog.getByRole("button", { name: "Swap sides" }).click();
    const swapped = await colors(desktop, stage);
    expect(swapped.left).toEqual(initial.right);
    expect(swapped.right).toEqual(initial.left);

    const box = (await stage.boundingBox())!;
    const middle = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, middle);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, middle, { steps: 8 });
    await page.mouse.up();
    await expect(slider).toHaveAttribute("aria-valuenow", "75");
    const swept = await colors(desktop, stage);
    expect(swept.left).toEqual(swept.right);

    await dialog.getByRole("radio", { name: "Difference" }).click();
    const difference = await colors(desktop, stage);
    expect(difference.ridge).toEqual([0, 0, 0]);
    expect(Math.max(...difference.left)).toBeGreaterThan(80);

    await dialog.getByRole("radio", { name: "Side by side" }).click();
    const bounds = () =>
      dialog.getByRole("img").evaluateAll((images) =>
        images.map((img) => {
          const { x, width } = img.getBoundingClientRect();
          return { x, width };
        }),
      );
    const fitted = await bounds();
    expect(fitted[0].width).toBeCloseTo(fitted[1].width, 1);
    await page.mouse.move(box.x + box.width / 4, middle);
    await expect(dialog.locator(".ic-match")).toBeVisible();
    await dialog.getByRole("button", { name: "Zoom in" }).click();
    const zoomed = await bounds();
    expect(zoomed[0].width).toBeCloseTo(2 * fitted[0].width, 1);
    await page.mouse.move(box.x + box.width / 4, middle);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 4 + 40, middle, { steps: 5 });
    await page.mouse.up();
    const moved = await bounds();
    for (const i of [0, 1]) {
      expect(moved[i].width).toBeCloseTo(zoomed[0].width, 1);
      expect(moved[i].x - zoomed[i].x).toBeCloseTo(40, 0);
    }
    await dialog.getByRole("radio", { name: "Split" }).click();
    await expect(slider).toHaveAttribute("aria-valuenow", "75");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(compare).toBeFocused();
    await expect(page.locator("[data-current-canvas] [data-cv-selected]")).toHaveCount(2);
    expect(await cards()).toEqual(before);
    for (const file of files)
      expect(await readFile(join(workspace.rootPath, file.path), "utf8")).toBe(file.contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
