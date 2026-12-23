import { askInRoom } from "./helpers/agentTools";
import { expect, test, type Page } from "@playwright/test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { launchDesktopApp, desktopRoot } from "./helpers/desktopApp";
import { cameraStill, cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

const surface = (page: Page) =>
  page.locator("[data-current-canvas]").getByRole("img", { name: "Canvas drawing" });
const drawing = (page: Page) => page.getByRole("group", { name: "Drawing" });
const pick = (page: Page, tool: string) =>
  page.locator(`[data-current-canvas] [data-testid="toolbar-${tool}"]`).click();
const expectTool = (page: Page, tool: string) =>
  expect(page.locator(`[data-current-canvas] [data-testid="toolbar-${tool}"]`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
const expectMarks = (page: Page, count: number) =>
  count
    ? expect(surface(page)).toHaveAttribute("data-marks", String(count))
    : expect(page.locator("[data-current-canvas] .cv-ink-surface[data-marks]")).toHaveCount(0);
async function startDrawing(page: Page) {
  await page.getByRole("button", { name: "Draw on canvas", exact: true }).click();
  await expect(surface(page)).toHaveAttribute("data-editing");
  await expectTool(page, "freedraw");
}
async function stopDrawing(page: Page) {
  await drawing(page).getByRole("button", { name: "Done drawing" }).click();
  await expect(surface(page)).not.toHaveAttribute("data-editing");
}
async function drag(page: Page, x: number, y: number, toX: number, toY: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(toX, toY, { steps: 12 });
  await page.mouse.up();
}

test("@canvas-ink draw, ask in Room and reopen a local canvas", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  const launch = () => launchDesktopApp({ workspace });
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch();
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    const composer = page.getByTestId("chats-lane-composer");
    await expect(composer).toBeFocused();
    await page.keyboard.type("Check the next step");
    await startDrawing(page);
    await stopDrawing(page);
    const folder = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const dir = join(workspace.rootPath, "canvas-" + folder);
    expect((await readdir(dir)).some((name) => name.endsWith(".excalidraw"))).toBe(false);

    await startDrawing(page);
    await drag(page, 300, 370, 480, 401);
    await expectMarks(page, 1);
    await page.keyboard.press("ControlOrMeta+z");
    await expectMarks(page, 0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expectMarks(page, 1);

    // Each tool by its button, with the panel's fill for the first shape.
    await pick(page, "rectangle");
    await page.locator('[data-testid="color-top-pick-#ffc9c9"]').click();
    await drag(page, 300, 150, 500, 250);
    await pick(page, "diamond");
    await drag(page, 540, 150, 640, 250);
    await pick(page, "ellipse");
    await drag(page, 680, 150, 780, 250);
    await pick(page, "line");
    await drag(page, 300, 460, 480, 470);
    await expectMarks(page, 5);
    // Their keys do the same, and N is left out with the sticky note.
    await page.keyboard.press("a");
    await drag(page, 520, 460, 700, 480);
    await expectMarks(page, 6);
    await page.keyboard.press("n");
    await expectTool(page, "selection");
    await expect(page.locator('[data-testid="toolbar-stickynote"]')).toBeHidden();

    await pick(page, "text");
    await page.mouse.click(540, 340);
    await page.keyboard.type("Sketch");
    await page.keyboard.press("Escape");
    await expectMarks(page, 7);
    await page.keyboard.press("ControlOrMeta+z");
    await expectMarks(page, 6);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expectMarks(page, 7);
    await pick(page, "eraser");
    await drag(page, 380, 440, 400, 500);
    await expectMarks(page, 6);
    await test
      .info()
      .attach("Canvas drawing", { body: await page.screenshot(), contentType: "image/png" });

    // Everything inside the box, and nothing outside it.
    await pick(page, "selection");
    await drag(page, 285, 130, 520, 270);
    await drawing(page).getByRole("button", { name: "Ask in Room" }).click();
    await expect(composer).toHaveValue("Check the next step");
    await expect(composer).toBeFocused();
    await expect(
      page.getByRole("button", { name: /^Remove selection-.*\.(json|png)$/i }),
    ).toHaveCount(2);
    await expect(drawing(page)).toBeHidden();
    const details = (await readdir(dir)).find((name) => /^selection-.*\.json$/i.test(name))!;
    const { selection } = JSON.parse(await readFile(join(dir, details), "utf8"));
    expect(selection.map((e: { type: string }) => e.type)).toEqual(["rectangle"]);

    const file = (await readdir(dir)).find((p) => p.endsWith(".excalidraw"))!;
    // A save can replace the drawing between listing it and reading it on Windows.
    const readDrawing = () =>
      readFile(join(dir, file), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
    await expect.poll(readDrawing).toContain("Sketch");
    await expect.poll(readDrawing).toContain("#ffc9c9");
    await button("Workspace menu").click();
    await page.getByRole("menuitem", { name: "New canvas" }).click();
    await expectMarks(page, 0);
    await page.locator(".cv-tabs button:not([aria-current])").first().click();
    await expectMarks(page, 6);
    await desktop.close();
    desktop = null;
    // Reopen the same owned home with sync paused. Sketches are still local,
    // while private Room canvas tools require a home with no sync link.
    const registryPath = join(workspace.homeDir, "dohc-workspaces.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8"));
    registry.workspaces[0].pausedRemote = { serverUrl: "https://relay.test", ownerUserId: "owner" };
    await writeFile(registryPath, JSON.stringify(registry));
    desktop = await launch();
    const resumed = desktop.page;
    await expectMarks(resumed, 6);
    await expect(surface(resumed).locator(".cv-ink-marks")).toContainText("Sketch");
    await expect(surface(resumed)).not.toHaveAttribute("data-suggested");
    await startDrawing(resumed);
    await resumed.keyboard.press("o");
    await drag(resumed, 300, 520, 440, 590);
    await expectMarks(resumed, 7);
    await expect(drawing(resumed).getByRole("button", { name: "Ask in Room" })).toHaveCount(0);
    await expect
      .poll(async () => (await readDrawing()).match(/"type": *"ellipse"/g)?.length)
      .toBe(2);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-ink-room a private Room agent reads the selected image and suggests a connection", async () => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    const fixture = resolve(desktopRoot, "e2e/fixtures/roomBuilder.mjs");
    await writeFile(
      join(workspace.homeDir, USER_SETTINGS_FILE),
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        agents: {
          default: {
            name: "Nova",
            hue: "olive",
            launch: { command: 'node "' + fixture + '" sketch' },
            changesFiles: true,
            enabled: true,
            timeoutMinutes: 5,
          },
        },
      }),
    );
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Create folder and canvas").click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    const composer = page.getByTestId("chats-lane-composer");
    await expect(composer).toBeFocused();
    await page.evaluate(async () => {
      const api = (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop;
      const { workspaces } = await api.getWorkspaceRegistry();
      await api.createWorkspaceFile({
        workspaceId: workspaces[0]!.workspaceId,
        relativePath: "Garden.md",
        initialText: "# Garden plan\n\nBring seedlings on Saturday.",
        exclusive: true,
      });
    });
    await button("Add").click();
    await page.getByLabel("Search library").fill("Garden.md");
    await page.getByRole("button", { name: /^Add Garden\.md, file/ }).click();
    const widget = page.locator('[data-cv-kind="file"]');
    await expect(widget).toContainText("Bring seedlings");
    for (let i = 0; i < 3; i++) await button("Zoom out").click();
    await cameraStill(page);
    const frame = (await widget.boundingBox())!;
    const x = frame.x + frame.width,
      y = frame.y + frame.height / 2;
    expect(x + 208).toBeLessThan(
      page.viewportSize()?.width ?? (await page.evaluate(() => window.innerWidth)),
    );
    await startDrawing(page);
    await drag(page, 300, 610, 480, 630);
    await pick(page, "rectangle");
    await drag(page, x + 74, y - 105, x + 190, y - 40);
    await pick(page, "text");
    await page.mouse.click(x + 98, y - 20);
    await page.keyboard.type("Sketch");
    await page.keyboard.press("Escape");
    // Pressing the selection tool again would switch it to the lasso.
    await expectTool(page, "selection");
    await drag(page, x - 18, y - 125, x + 208, y + 28);
    await drawing(page).getByRole("button", { name: "Ask in Room" }).click();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("");
    await expect(
      page.getByRole("button", { name: /^Remove selection-.*\.(json|png)$/i }),
    ).toHaveCount(2);
    await expect(composer).not.toHaveValue(/"widgets"/);
    await page.keyboard.type("Sketch a connection to the garden plan.");
    await askInRoom(page.locator("[data-current-canvas] [data-canvas-room]"));
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
    const transcript = page.locator("[data-current-canvas] [data-canvas-room]");
    await expect(transcript).toContainText(/Fixture failed|I added a possible next step/, {
      timeout: 90_000,
    });
    await expect(transcript).not.toContainText("Fixture failed", { timeout: 100 });
    const suggested = (at: Page, count: number) =>
      count
        ? expect(surface(at)).toHaveAttribute("data-suggested", String(count))
        : expect(surface(at)).not.toHaveAttribute("data-suggested");
    const notice = page.getByTestId("workspace-shell-notice");
    await expectMarks(page, 3);
    await suggested(page, 2);
    await expect(page.locator(".cv-ink-suggestions")).toContainText("Try this?");
    await test
      .info()
      .attach("Room suggestion", { body: await page.screenshot(), contentType: "image/png" });
    await button("Dismiss").click();
    await suggested(page, 0);
    await notice.getByRole("button", { name: "Undo" }).click();
    await suggested(page, 2);
    await expectMarks(page, 3);
    await startDrawing(page);
    await button("Keep").click();
    await expectMarks(page, 5);
    await suggested(page, 0);
    await notice.getByRole("button", { name: "Undo" }).click();
    await suggested(page, 2);
    await button("Keep").click();
    await expectMarks(page, 5);
    await stopDrawing(page);
    await expect(page.locator(".cv-ink-marks")).toContainText("Try this?");
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await expectMarks(desktop.page, 5);
    await suggested(desktop.page, 0);
    await expect(desktop.page.locator(".cv-ink-marks")).toContainText("Try this?");
    await expect(desktop.page.getByRole("button", { name: "Dismiss", exact: true })).toHaveCount(0);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-ink arrows follow a file widget through pan, zoom, move and restore", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeFile(
      join(workspace.rootPath, "Garden.md"),
      "# Garden plan\n\nBring seedlings on Saturday.",
    );
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Open an existing folder").click();
    await button("New canvas").click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    await expect(page.getByTestId("chats-lane-composer")).toBeFocused();
    await button("Add").click();
    await page.getByLabel("Search library").fill("Garden.md");
    await page.getByRole("button", { name: /^Add Garden\.md, file/ }).click();
    const widget = page.locator('[data-cv-kind="file"]');
    await expect(widget).toContainText("Bring seedlings");
    await button("Zoom out").click();
    await button("Zoom out").click();
    await startDrawing(page);
    await cameraStill(page);
    const r = (await widget.boundingBox())!;
    const start = { x: r.x + r.width, y: r.y + r.height / 2 };
    await page.keyboard.press("a");
    await drag(page, start.x, start.y, start.x + 115, start.y - 77);
    await expectMarks(page, 1);
    // Panning from the editor moves the canvas under it.
    await page.keyboard.down("Space");
    await drag(page, 350, 380, 320, 360);
    await page.keyboard.up("Space");
    await cameraStill(page);
    expect((await widget.boundingBox())!.x).toBeCloseTo(r.x - 30, 0);
    await expectMarks(page, 1);
    await stopDrawing(page);
    // The arrow runs up and to the right from the middle of the widget's right
    // edge. Its hand-drawn line strays a few pixels.
    const arrow = page.locator("[data-current-canvas] .cv-ink-marks svg > g").first();
    const aligned = async () => {
      const box = await widget.boundingBox(),
        a = await arrow.boundingBox();
      if (!a || !box) return false;
      return (
        Math.abs(a.x - (box.x + box.width)) < 5 &&
        Math.abs(a.y + a.height - (box.y + box.height / 2)) < 5
      );
    };
    await expect.poll(aligned).toBe(true);
    const grip = widget.locator(".cv-grip");
    await cameraStill(page);
    const before = (await widget.boundingBox())!.x;
    await grip.press("Shift+ArrowLeft");
    await expect.poll(async () => (await widget.boundingBox())!.x).toBeLessThan(before);
    await expect.poll(aligned).toBe(true);
    await button("Zoom in").click();
    await expect.poll(aligned).toBe(true);
    await grip.press("Enter");
    await expect(page.locator(".cv-ink-surface")).toBeHidden();
    await button("Back to canvas").click();
    await expect.poll(aligned).toBe(true);
    await widget.getByRole("button", { name: "Widget settings" }).click();
    await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    await expect(widget).toHaveCount(0);
    await expect(arrow.locator("path[stroke-dasharray]").first()).toBeAttached();
    await page.getByTestId("workspace-shell-notice").getByRole("button", { name: "Undo" }).click();
    await expect.poll(aligned).toBe(true);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-ink a dropped picture starts a drawing, is stored with it and survives reopening", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await page.getByRole("button", { name: "Open an existing folder", exact: true }).click();
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    await expect(page.getByTestId("chats-lane-composer")).toBeFocused();
    await startDrawing(page);
    const picture = await page.evaluateHandle(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 120;
      const g = canvas.getContext("2d")!;
      g.fillStyle = "#2f9e44";
      g.fillRect(0, 0, 160, 120);
      const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!)));
      const data = new DataTransfer();
      data.items.add(new File([blob], "leaf.png", { type: "image/png" }));
      return data;
    });
    const at = { dataTransfer: picture, clientX: 320, clientY: 300 };
    const paper = page.locator("[data-current-canvas] .cv-draw canvas.interactive");
    await paper.dispatchEvent("dragover", at);
    await paper.dispatchEvent("drop", at);
    await expectMarks(page, 1);
    await stopDrawing(page);
    const image = (at: Page) => at.locator("[data-current-canvas] .cv-ink-marks image");
    const drawn = (at: Page) =>
      image(at).evaluate(async (element) => {
        const bitmap = new Image();
        bitmap.src = element.getAttribute("href")!;
        await bitmap.decode();
        return [bitmap.naturalWidth, bitmap.naturalHeight];
      });
    await expect(image(page)).toBeAttached();
    expect(await drawn(page)).toEqual([160, 120]);
    const folder = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const dir = join(workspace.rootPath, "canvas-" + folder);
    await expect
      .poll(async () => {
        const name = (await readdir(dir)).find((entry) => entry.endsWith(".excalidraw"));
        return name ? readFile(join(dir, name), "utf8").catch(() => "") : "";
      })
      .toMatch(/"type": *"image"/);
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await expectMarks(desktop.page, 1);
    await expect(image(desktop.page)).toBeAttached();
    expect(await drawn(desktop.page)).toEqual([160, 120]);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
