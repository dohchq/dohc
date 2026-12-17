import { expect, test } from "@playwright/test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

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
    const composer = page.getByTestId("chats-lane-composer");
    await expect(composer).toBeFocused();
    await page.keyboard.type("Check the next step");
    await button("Draw on canvas").click();
    const tools = page.getByRole("group", { name: "Drawing tools" });
    const tool = (name: string) => tools.getByRole("button", { name, exact: true });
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
    await expect(composer).toHaveValue(/^Check the next step[\s\S]*Selection[\s\S]*Drawing-/i);
    await expect(tools).toBeHidden();
    const folder = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const dir = join(workspace.rootPath, "canvas-" + folder);
    const drawing = (await readdir(dir)).find((p) => p.endsWith(".excalidraw"))!;
    await expect.poll(() => readFile(join(dir, drawing), "utf8")).toContain("Sketch");
    await button("Workspace menu").click();
    await page.getByRole("menuitem", { name: "New canvas" }).click();
    await expect(marks).toHaveCount(0);
    await page.locator(".cv-tabs button:not([aria-current])").first().click();
    await expect(marks).toHaveCount(4);
    await desktop.close();
    desktop = null;
    desktop = await launch();
    await expect(desktop.page.locator("[data-current-canvas] [data-mark]")).toHaveCount(4);
    await expect(desktop.page.locator(".cv-ink-label")).toHaveText("Sketch");
    await expect(desktop.page.getByText("Suggested marks", { exact: true })).toHaveCount(0);
    expect(desktop.logs.filter((e) => e.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
