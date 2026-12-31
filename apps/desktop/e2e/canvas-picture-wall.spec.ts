import { expect, test } from "@playwright/test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Layout, marker } from "../src/canvasLayout";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// The horizon stays level as the light moves across the harbour. Frame two
// and its visitor have opposite skies so we can check the composited pixels.
function harbour(i: number) {
  const skies = ["#386e9d", "#ef895a", "#82749d", "#3b8790", "#dbac65", "#a35364", "#213475"];
  const sun = 120 + ((i * 157) % 560);
  const hill = 160 + ((i * 58) % 155);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 550" width="800" height="550">
    <defs><linearGradient id="light" x2="0" y2="1">
      <stop offset=".45" stop-color="${skies[i % skies.length]}"/><stop offset="1" stop-color="#ffcc96"/>
    </linearGradient></defs>
    <rect width="800" height="550" fill="url(#light)"/>
    <circle cx="${sun}" cy="232" r="71" fill="#ffefb6"/>
    <path fill="#293856" d="M0 ${hill} Q140 300 385 332 T800 ${430 - hill}V550H0Z"/>
    <path fill="#356884" d="M0 346H800V550H0Z"/>
    <path fill="#ffdcaf" d="M${sun} 350l-42 6 65 8-30 10 81-11-56-4z"/>
    <g transform="translate(${750 - sun} 432)"><path fill="#112a42" d="M-66 0H72L54 20H-35Z"/>
      <path fill="#fff9e3" d="M-4-106V-7H-60Z M3-88V-7H46Z"/></g>
  </svg>`;
}

test("@picture-wall try the seventh across six places, peek and undo without touching the 30 files", async ({}, info) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const files = Array.from({ length: 30 }, (_, i) => ({
      path: "Coast/Light " + String(i + 1).padStart(2, "0") + ".svg",
      contents: harbour(i),
    }));
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    for (const file of files.slice(0, 6)) await button(file.path).click();
    await button("Start with 6 files").click();
    const canvas = page.locator("[data-current-canvas]");
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(6);
    await cameraStill(page);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    const id = (await canvas.getAttribute("data-current-canvas"))!;
    const cards = async () =>
      Layout.parse(JSON.parse(await readFile(join(workspace.rootPath, marker(id)), "utf8"))).cards;
    const before = await cards();
    const target = await canvasWidget(page, "Light 02.svg").getAttribute("data-cv-id");
    await widgetMenu(canvasWidget(page, "Light 01.svg"), "Try another picture");
    const wall = page.getByRole("dialog", { name: "Try another picture" });
    const candidate = button("Try Coast/Light 07.svg");
    const second = button("Try in place of Coast/Light 02.svg");
    await candidate.scrollIntoViewIfNeeded();
    const from = (await candidate.boundingBox())!;
    const to = (await second.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();
    await expect(second).toHaveAttribute("aria-pressed", "true");
    const keep = button("Keep change");
    await expect(keep).toBeEnabled();
    const sky = async () => {
      const shot = await second.screenshot({ scale: "css" });
      return app.evaluate(({ nativeImage }, data) => {
        const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
        const { width, height } = image.getSize();
        const row = Math.floor(height / 2 - Math.min(width / 800, height / 550) * 180);
        const offset = 4 * (width * row + Math.floor(width / 2));
        const bgra = image.toBitmap();
        return bgra[offset] - bgra[offset + 2];
      }, shot.toString("base64"));
    };
    await expect.poll(sky).toBeGreaterThan(40);
    await wall.screenshot({ path: info.outputPath("seventh.png") });
    await page.keyboard.down("Space");
    await expect.poll(sky).toBeLessThan(-60);
    await page.keyboard.up("Space");
    await expect.poll(sky).toBeGreaterThan(40);
    await page.keyboard.press("g");
    const all = wall.getByRole("group", { name: "Choose an arrangement" });
    const options = all.getByRole("button");
    await expect(options).toHaveCount(6);
    const selected = button("See Coast/Light 07.svg in place of Coast/Light 02.svg");
    await expect(selected).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(selected).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("ArrowUp");
    await expect(selected).toBeFocused();
    // A grid with six buttons can still have collapsed or clipped pictures.
    await expect
      .poll(() =>
        all.evaluate((group) => {
          const wall = group.getBoundingClientRect();
          return [...group.querySelectorAll("button")].map((option) => {
            const box = option.getBoundingClientRect();
            return [...option.querySelectorAll("img")].filter((image) => {
              const rect = image.getBoundingClientRect();
              return (
                image.naturalWidth &&
                rect.width > 0 &&
                rect.height > 0 &&
                rect.left >= Math.max(box.left, wall.left) &&
                rect.right <= Math.min(box.right, wall.right) &&
                rect.top >= Math.max(box.top, wall.top) &&
                rect.bottom <= Math.min(box.bottom, wall.bottom)
              );
            }).length;
          });
        }),
      )
      .toEqual([6, 6, 6, 6, 6, 6]);
    await wall.screenshot({ path: info.outputPath("six-possibilities.png") });
    await page.keyboard.press("Enter");
    await expect(all).toHaveCount(0);
    await expect(wall).toBeFocused();
    await expect(keep).toBeEnabled();
    expect(await cards()).toEqual(before);
    await page.keyboard.press("Enter");
    await expect(wall).toHaveCount(0);
    await expect(canvasWidget(page, "Light 07.svg")).toHaveAttribute("data-cv-id", target!);
    const was = before.find((c) => c.id === target)!;
    await expect
      .poll(async () => (await cards()).find((c) => c.id === target)?.reference)
      .not.toBe(was.reference);
    const after = await cards();
    const replacement = after.find((c) => c.id === target)!;
    expect(after).toEqual(
      before.map((c) => (c === was ? { ...c, reference: replacement.reference } : c)),
    );
    await button("Undo").click();
    await expect.poll(cards).toEqual(before);
    await expect(canvasWidget(page, "Light 02.svg")).toHaveAttribute("data-cv-id", target!);
    expect(await readdir(join(workspace.rootPath, "Coast"))).toHaveLength(30);
    for (const file of files)
      expect(await readFile(join(workspace.rootPath, file.path), "utf8")).toEqual(file.contents);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@picture-wall keeps layers and keyboard focus across a long column and a distant outlier", async ({}, info) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const name = (n: number) => "Light " + String(n).padStart(2, "0") + ".svg";
    const files = Array.from({ length: 14 }, (_, i) => ({
      path: name(i + 1),
      contents: harbour(i),
    }));
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.unmaximize();
      window.setContentSize(1440, 900);
    });
    await openWorkspaceFromFirstRun(page, workspace);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Start with files").click();
    for (const file of files.slice(0, 13)) await button(file.path).click();
    await button("Start with 13 files").click();
    const canvas = page.locator("[data-current-canvas]");
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(13);
    await cameraStill(page);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    const id = (await canvas.getAttribute("data-current-canvas"))!;
    const path = join(workspace.rootPath, marker(id));
    const read = async () => Layout.parse(JSON.parse(await readFile(path, "utf8")));
    const layout = await read();
    // Keep the overlapping pair within reach of the current camera. Open
    // from the back card so the stage's temporary lift cannot hide a bug.
    const origin = await canvas.locator(".cv-plane").evaluate((plane) => {
      const matrix = new DOMMatrix(getComputedStyle(plane).transform);
      return {
        x: Math.round((120 - matrix.e) / matrix.a),
        y: Math.round((110 - matrix.f) / matrix.a),
      };
    });
    for (let n = 1; n <= 13; n++) {
      const cardId = await canvasWidget(page, name(n)).getAttribute("data-cv-id");
      const card = layout.cards.find((item) => item.id === cardId)!;
      card.z = 20 - n;
      card.bounds =
        n < 3
          ? { x: origin.x + (n - 1) * 200, y: origin.y + (n - 1) * 100, width: 400, height: 300 }
          : {
              x: origin.x + (n === 13 ? 8000 : 0),
              y: origin.y + 800 + (n - 3) * 300,
              width: 320,
              height: 230,
            };
    }
    await writeFile(path, JSON.stringify({ ...layout, title: "Long wall", autoTitle: undefined }));
    await expect(page.locator(".cv-tabs")).toContainText("Long wall");
    await cameraStill(page);
    await widgetMenu(canvasWidget(page, name(2)), "Try another picture");
    const wall = page.getByRole("dialog", { name: "Try another picture" });
    const back = button("Try in place of " + name(2));
    const keep = button("Keep change");
    await expect(keep).toBeEnabled();
    // The left sample falls in the front card's water. Only the exposed
    // right sample should change from blue sky to orange when we peek.
    const colours = async () => {
      const shot = await back.screenshot({ scale: "css" });
      return app.evaluate(({ nativeImage }, data) => {
        const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
        const { width, height } = image.getSize();
        const bytes = image.toBitmap();
        return [0.2, 0.8].map((x) => {
          const offset = 4 * (Math.floor(0.32 * height) * width + Math.floor(x * width));
          const blue = bytes[offset] - bytes[offset + 2];
          if (blue < -80) return "orange";
          if (blue > 55) return bytes[offset + 1] > 80 ? "water" : "blue";
          return "other";
        });
      }, shot.toString("base64"));
    };
    await expect.poll(colours).toEqual(["water", "blue"]);
    await page.keyboard.down("Space");
    await expect.poll(colours).toEqual(["water", "orange"]);
    await page.keyboard.up("Space");
    await page.keyboard.press("g");
    await page.keyboard.press("PageDown");
    const option = (n: number) => button("See " + name(14) + " in place of " + name(n));
    await expect(option(7)).toBeFocused();
    await expect(option(7)).toHaveCSS("outline-style", "double");
    const tiles = wall.locator(".pw-options .pw-replacement");
    await expect(tiles).toHaveCount(6);
    await expect
      .poll(() =>
        tiles.evaluateAll((images) =>
          images.every((img) => {
            const box = img.getBoundingClientRect();
            return (img as HTMLImageElement).naturalWidth && box.width > 85 && box.height > 60;
          }),
        ),
      )
      .toBe(true);
    await wall.screenshot({ path: info.outputPath("long-column.png") });
    await page.keyboard.press("PageDown");
    await expect(option(13)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(wall).toBeFocused();
    await expect(keep).toBeEnabled();
    await expect(wall.locator(".pw-board .pw-cursor")).toHaveCSS("outline-style", "double");
    const preview = wall.locator(".pw-preview");
    expect((await preview.boundingBox())!.width).toBeGreaterThan(300);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(button("Try in place of " + name(11))).toHaveAttribute("aria-pressed", "true");
    await expect(keep).toBeEnabled();
    expect((await preview.boundingBox())!.width).toBeGreaterThan(180);
    await page.keyboard.press("Escape");
    await expect(wall).toHaveCount(0);
    expect((await read()).cards).toEqual(layout.cards);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
