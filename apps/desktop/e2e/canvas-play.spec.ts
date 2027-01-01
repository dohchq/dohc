import { expect, test, type Locator } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { canvasFolder, inkPath, marker } from "@dohc/workspace-contracts/canvas";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  showExtraTools,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-play-path two notes connect real cards without changing the files", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const kit = join(desktopRoot, "../../examples/piano-by-sea");
    const names = ["Piano", "Fish Market", "Shipyard", "Lighthouse", "Vans", "Boats"];
    const files = await Promise.all(
      names.map(async (name) => ({
        path: name + ".md",
        contents: await readFile(join(kit, name + ".md"), "utf8"),
      })),
    );
    await writeWorkspaceFiles(workspace, files);
    const saved = join(workspace.baseDir, "Crossing.html");
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SAVE_PATH: saved } });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const shot = async (name: string) => {
      await cameraStill(page);
      await page.screenshot({
        path: test.info().outputPath(name + ".png"),
        animations: "disabled",
      });
    };
    await openWorkspaceFromFirstRun(page, workspace);
    await showExtraTools(page);
    await button("Start with files").click();
    for (const file of files) await button(file.path).click();
    await button("Start with 6 files").click();
    await expect(canvasWidget(page, "Boats")).toBeVisible();
    await shot("before");
    await button("Play canvas").click();
    await button("Find a path").click();
    await page.getByLabel("First route note").selectOption({ label: "Vans" });
    await page.getByLabel("Second route note").selectOption({ label: "Boats" });
    await button("Compare links").click();
    const finder = page.getByRole("dialog", { name: "Find a path" });
    await expect(finder.getByText("No path")).toHaveCount(2);
    await expect(finder.getByText("Only together")).toBeVisible();
    await expect(finder.getByText("2 steps")).toBeVisible();
    await shot("together");
    await button("Play path").click();
    const market = button("Go to Vans · The van has a tail lift. · Fish Market");
    await expect(market).toBeVisible();
    await shot("fork");
    await market.click();
    await expect(canvasWidget(page, "Fish Market")).toHaveAttribute("data-cv-active");
    await button("Next Boats · Jo’s ferry takes 300 kg. · Lighthouse").click();
    await expect(canvasWidget(page, "Lighthouse")).toHaveAttribute("data-cv-active");
    await expect(canvasWidget(page, "Lighthouse")).toContainText("drum kit");
    await shot("arrival");
    await button("Save this path").click();
    const copy = page.getByRole("dialog", { name: "Save playable copy" });
    await expect(copy.getByRole("checkbox")).toHaveCount(3);
    await expect(copy.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await copy.getByRole("button", { name: "Select all" }).click();
    await button("Review copy").click();
    await expect(copy.getByRole("article").locator("h4 bdi")).toHaveText([
      "Piano",
      "Fish Market",
      "Lighthouse",
    ]);
    await button("Save HTML file").click();
    await expect(copy).toBeHidden();
    const html = await readFile(saved, "utf8");
    expect(html).toContain("drum kit");
    expect(html).not.toMatch(/Boats|Vans|Shipyard|tail lift|deck crane/);
    await button("Try another path").click();
    await button("Go to Vans · The flatbed fits the gate. · Shipyard").click();
    await expect(canvasWidget(page, "Shipyard")).toHaveAttribute("data-cv-active");
    await page.keyboard.press("Escape");
    await expect(button("Play canvas")).toBeFocused();
    for (const file of files)
      expect(await readFile(join(workspace.rootPath, file.path), "utf8")).toBe(file.contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-play a layout becomes a choice on drawing arrows, and Play leaves it intact", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const files = [
      { path: "Crossing.md", contents: "# Crossing\n\nWhich way to the market?\n" },
      { path: "Ferry.md", contents: "# Ferry\n\nThe next boat leaves at noon.\n" },
      { path: "Bridge.md", contents: "# Bridge\n\nTake the path past the mill.\n" },
    ];
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    const title = await createCanvas(page);
    const canvas = page.locator("[data-current-canvas]");
    const id = (await canvas.getAttribute("data-current-canvas"))!;
    const crossing = await placeCanvasFile(page, "Crossing.md");
    const ferry = await placeCanvasFile(page, "Ferry.md");
    const bridge = await placeCanvasFile(page, "Bridge.md");
    await button("Workspace menu").click();
    await page.getByRole("menuitem", { name: "Tidy all widgets" }).click();
    await cameraStill(page);
    await button("Fit to canvas").click();
    await cameraStill(page);
    await button("Zoom out").click();
    await cameraStill(page);
    const plane = canvas.locator(".cv-plane");
    const camera = () => plane.evaluate((el) => getComputedStyle(el).transform);
    const active = () =>
      canvas
        .locator("[data-cv-active]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-cv-id")));
    const before = await camera();
    const selected = await active();
    const entry = button("Play canvas");
    const play = page.getByRole("dialog", { name: "Play " + title, exact: true });
    await entry.click();
    await expect(play.getByRole("status")).toContainText("1 of 3");
    await expect(play.getByText(/Draw arrows/)).toBeVisible();
    await expect(canvas.locator('[data-cv-kind="room"]')).toBeHidden();
    await cameraStill(page);
    expect(await camera()).not.toEqual(before);
    await page.keyboard.press("ArrowRight");
    await expect(play.getByRole("status")).toContainText("2 of 3");
    await page.keyboard.press("Escape");
    await expect(entry).toBeFocused();
    await cameraStill(page);
    expect(await camera()).toEqual(before);
    expect(await active()).toEqual(selected);

    // Snap to the right edges away from Excalidraw's palette and controls.
    await button("Draw on canvas").click();
    const drawing = canvas.getByRole("img", { name: "Canvas drawing" });
    await expect(drawing).toHaveAttribute("data-editing");
    await cameraStill(page);
    async function connect(to: Locator, fraction: number) {
      await page.keyboard.press("a");
      await expect(canvas.getByTestId("toolbar-arrow")).toHaveAttribute("aria-pressed", "true");
      const from = (await crossing.boundingBox())!;
      const dest = (await to.boundingBox())!;
      await page.mouse.move(from.x + from.width, from.y + from.height * fraction);
      await page.mouse.down();
      await page.mouse.move(dest.x + dest.width, dest.y + dest.height / 2, { steps: 12 });
      await page.mouse.up();
    }
    await connect(ferry, 0.3);
    await expect(drawing).toHaveAttribute("data-marks", "1");
    await connect(bridge, 0.7);
    await expect(drawing).toHaveAttribute("data-marks", "2");
    await button("Done drawing").click();
    await expect(drawing).not.toHaveAttribute("data-editing");
    const read = (path: string) => readFile(join(workspace.rootPath, path), "utf8");
    const ink = inkPath(canvasFolder(id));
    await expect
      .poll(async () => {
        const saved = await read(ink).catch(() => "");
        return saved.match(/"customData":\s*\{\s*"dohc"/g)?.length;
      })
      .toBe(2);
    const contents = () => Promise.all([marker(id), ink, ...files.map((f) => f.path)].map(read));
    const original = await contents();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await entry.click();
    await expect(play.getByRole("status")).toContainText("Crossing");
    await expect(button("Go to Ferry")).toBeVisible();
    await expect(button("Go to Bridge")).toBeVisible();
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("route-choice.png"), scale: "css" });
    await page.keyboard.press("ArrowRight");
    await expect(button("Go to Ferry")).toBeFocused();
    await page.keyboard.press("2");
    await expect(bridge).toHaveAttribute("data-cv-active");
    await expect(bridge).toContainText("path past the mill");
    await expect(bridge).toBeInViewport({ ratio: 0.99 });
    await button("Try another path").click();
    await button("Go to Ferry").click();
    await expect(ferry).toHaveAttribute("data-cv-active");
    await page.keyboard.press("ArrowLeft");
    await expect(crossing).toHaveAttribute("data-cv-active");
    await button("Exit Play").click();
    await expect(entry).toBeFocused();
    await cameraStill(page);
    expect(await contents()).toEqual(original);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
