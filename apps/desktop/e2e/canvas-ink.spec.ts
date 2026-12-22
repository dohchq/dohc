import { askInRoom } from "./helpers/agentTools";
import { expect, test } from "@playwright/test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { launchDesktopApp, desktopRoot } from "./helpers/desktopApp";
import { cameraStill, cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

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
    await button("Draw on canvas").click();
    const tools = page.getByRole("group", { name: "Drawing tools" });
    const tool = (name: string) => tools.getByRole("button", { name, exact: true });
    await expect(tool("Pen")).toBeVisible();
    await tool("Done drawing").click();
    const folder = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const dir = join(workspace.rootPath, "canvas-" + folder);
    expect((await readdir(dir)).some((name) => name.endsWith(".excalidraw"))).toBe(false);
    await button("Draw on canvas").click();
    await expect(tool("Pen")).toBeVisible();
    const drag = async (x: number, y: number, toX: number, toY: number) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(toX, toY, { steps: 12 });
      await page.mouse.up();
    };
    const marks = page.locator("[data-current-canvas] [data-mark]");
    await drag(64, 370, 240, 401);
    await expect(marks).toHaveCount(1);
    await tool("Undo drawing").click();
    await expect(marks).toHaveCount(0);
    await tool("Redo drawing").click();
    await expect(marks).toHaveCount(1);
    await tool("Rectangle").click();
    await tool("No fill").click();
    await drag(56, 172, 247, 255);
    await tool("Text").click();
    await page.mouse.click(90, 195);
    await page.getByLabel("Drawing text").fill("Sketch");
    await page.keyboard.press("Enter");
    await expect(marks).toHaveCount(3);
    await tool("Undo drawing").click();
    await expect(marks).toHaveCount(2);
    await tool("Redo drawing").click();
    await expect(marks).toHaveCount(3);
    await page.locator(".cv-ink-label").click();
    await expect(page.getByLabel("Drawing text")).toHaveValue("Sketch");
    await page.getByLabel("Drawing text").fill("New label");
    await page.keyboard.press("Enter");
    await expect(page.locator(".cv-ink-label")).toHaveText("New label");
    await tool("Undo drawing").click();
    await expect(page.locator(".cv-ink-label")).toHaveText("Sketch");
    await page.mouse.click(104, 305);
    const field = page.getByLabel("Drawing text");
    await field.fill("Second");
    await page.keyboard.press("Enter");
    await page.locator(".cv-ink-label").first().click();
    await field.fill("Unfinished");
    await page.locator(".cv-ink-label").last().click();
    await expect(field).toHaveValue("Second");
    await expect(field).toBeFocused();
    await page.mouse.click(80, 455);
    await expect(field).toHaveValue("");
    await expect(field).toBeFocused();
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator(".cv-ink-label")).toHaveText("Sketch");
    await tool("Arrow").click();
    await drag(100, 300, 500, 300);
    await tool("Select").click();
    await drag(80, 250, 520, 320);
    await expect(tool("Ask in Room")).toBeEnabled();
    await tool("Undo drawing").click();
    await tool("Arrow").click();
    await drag(245, 210, 363, 230);
    await expect(marks).toHaveCount(4);
    await expect
      .poll(() => page.evaluate(async () => (await document.fonts.load("20px CanvasHand")).length))
      .toBeGreaterThan(0);
    await test
      .info()
      .attach("Canvas drawing", { body: await page.screenshot(), contentType: "image/png" });
    await tool("Select").click();
    await drag(34, 155, 395, 272);
    await tool("Ask in Room").click();
    await expect(composer).toHaveValue("Check the next step");
    await expect(composer).toBeFocused();
    await expect(
      page.getByRole("button", { name: /^Remove selection-.*\.(json|png)$/i }),
    ).toHaveCount(2);
    await expect(tools).toBeHidden();
    const drawing = (await readdir(dir)).find((p) => p.endsWith(".excalidraw"))!;
    // A save can replace the drawing between listing it and reading it on Windows.
    const readDrawing = () =>
      readFile(join(dir, drawing), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
    await expect.poll(readDrawing).toContain("Sketch");
    await button("Workspace menu").click();
    await page.getByRole("menuitem", { name: "New canvas" }).click();
    await expect(marks).toHaveCount(0);
    await page.locator(".cv-tabs button:not([aria-current])").first().click();
    await expect(marks).toHaveCount(4);
    await desktop.close();
    desktop = null;
    // Reopen the same owned home with sync paused. Sketches are still local,
    // while private Room canvas tools require a home with no sync link.
    const registryPath = join(workspace.homeDir, "dohc-workspaces.json");
    const registry = JSON.parse(await readFile(registryPath, "utf8"));
    registry.workspaces[0].pausedRemote = { serverUrl: "https://relay.test", ownerUserId: "owner" };
    await writeFile(registryPath, JSON.stringify(registry));
    desktop = await launch();
    await expect(desktop.page.locator("[data-current-canvas] [data-mark]")).toHaveCount(4);
    await expect(desktop.page.locator(".cv-ink-label")).toHaveText("Sketch");
    await expect(desktop.page.locator("[data-suggestion]")).toHaveCount(0);
    const resumed = desktop.page;
    await resumed.getByRole("button", { name: "Draw on canvas" }).click();
    const toolbar = resumed.getByRole("group", { name: "Drawing tools" });
    await toolbar.getByRole("button", { name: "Ellipse" }).click();
    await resumed.mouse.move(45, 455);
    await resumed.mouse.down();
    await resumed.mouse.move(189, 512);
    await resumed.mouse.up();
    await expect(resumed.locator("[data-current-canvas] [data-mark]")).toHaveCount(5);
    await toolbar.getByRole("button", { name: "Select", exact: true }).click();
    await expect(toolbar.getByRole("button", { name: "Ask in Room" })).toHaveCount(0);
    await expect.poll(readDrawing).toContain('"ellipse"');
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
    await button("Draw on canvas").click();
    const tools = page.getByRole("group", { name: "Drawing tools" });
    const tool = (name: string) => tools.getByRole("button", { name, exact: true });
    await expect(tool("Pen")).toBeVisible();
    const drag = async (x: number, y: number, ex: number, ey: number) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(ex, ey, { steps: 10 });
      await page.mouse.up();
    };
    await drag(60, 610, 260, 630);
    await tool("Rectangle").click();
    await tool("No fill").click();
    await drag(x + 74, y - 105, x + 190, y - 40);
    await tool("Text").click();
    await page.mouse.click(x + 98, y - 75);
    await page.getByLabel("Drawing text").fill("Sketch");
    await page.keyboard.press("Enter");
    await tool("Select").click();
    await drag(x - 18, y - 125, x + 208, y + 8);
    await tool("Ask in Room").click();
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
    const marks = page.locator(".cv-ink-surface [data-mark]");
    await expect(marks).toHaveCount(5);
    await expect(page.getByText("Try this?", { exact: true })).toBeVisible();
    await test
      .info()
      .attach("Room suggestion", { body: await page.screenshot(), contentType: "image/png" });
    await tool("Dismiss").click();
    await expect(marks).toHaveCount(3);
    await page.getByTestId("workspace-shell-notice").getByRole("button", { name: "Undo" }).click();
    await expect(marks).toHaveCount(5);
    await button("Draw on canvas").click();
    await tool("Keep").click();
    await expect(marks.locator("circle")).toHaveCount(1);
    await expect(tool("Dismiss")).toHaveCount(0);
    await tool("Undo drawing").click();
    await expect(tool("Dismiss")).toBeVisible();
    await tool("Redo drawing").click();
    await expect(tool("Dismiss")).toHaveCount(0);
    await tool("Done drawing").click();
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    await expect(desktop.page.locator(".cv-ink-surface [data-mark]")).toHaveCount(5);
    await expect(desktop.page.locator(".cv-ink-surface [data-mark] circle")).toHaveCount(1);
    await expect(desktop.page.getByText("Try this?", { exact: true })).toBeVisible();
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
    await button("Draw on canvas").click();
    const tools = page.getByRole("group", { name: "Drawing tools" });
    await tools.getByRole("button", { name: "Arrow", exact: true }).click();
    await cameraStill(page);
    const r = (await widget.boundingBox())!;
    const start = { x: r.x + r.width, y: r.y + r.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 115, start.y - 77, { steps: 10 });
    await page.mouse.up();
    const dot = page.locator(".cv-ink-surface [data-mark] circle");
    const aligned = async () => {
      const box = await widget.boundingBox(),
        p = await dot.boundingBox();
      if (!p || !box) return false;
      return (
        Math.abs(p.x + p.width / 2 - (box.x + box.width)) < 2 &&
        Math.abs(p.y + p.height / 2 - (box.y + box.height / 2)) < 2
      );
    };
    await expect.poll(aligned).toBe(true);
    await tools.getByRole("button", { name: "Arrow", exact: true }).click();
    await page.keyboard.down("Space");
    await page.mouse.move(150, 380);
    await page.mouse.down();
    await page.mouse.move(120, 360, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up("Space");
    await expect(page.locator(".cv-ink-surface [data-mark]")).toHaveCount(1);
    await expect.poll(aligned).toBe(true);
    await tools.getByRole("button", { name: "Done drawing" }).click();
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
    await expect(page.locator(".cv-ink-surface [data-mark]")).toHaveAttribute(
      "stroke-dasharray",
      "6 6",
    );
    await page.getByTestId("workspace-shell-notice").getByRole("button", { name: "Undo" }).click();
    await expect.poll(aligned).toBe(true);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
