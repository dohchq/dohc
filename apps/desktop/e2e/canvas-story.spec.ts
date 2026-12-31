import { expect, test } from "@playwright/test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Layout } from "../src/canvasLayout";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { requestCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { cleanupDesktopWorkspace, createTempWorkspace } from "./helpers/workspace";

test("@canvas-story preview without writing and keep an existing story intact", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Create folder and canvas").click();
    const start = button("Try a story");
    await expect(start).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("welcome.png"), animations: "disabled" });
    await start.click();
    const dialog = page.getByRole("dialog", { name: "Table for Two" });
    const slider = dialog.getByRole("slider");
    await expect(slider).toHaveValue("100");
    await page.screenshot({ path: test.info().outputPath("story.png"), animations: "disabled" });
    await slider.press("Home");
    await expect(slider).toHaveValue("0");
    await page.keyboard.press("Escape");
    await expect(start).toBeFocused();

    const root = await page.evaluate(
      async () => (await window.dohcDesktop!.getWorkspaceRegistry()).workspaces[0]!.rootPath,
    );
    const canvas = page.locator("[data-current-canvas]");
    const id = await canvas.getAttribute("data-current-canvas");
    const folder = join(root, "canvas-" + id);
    const existing = join(folder, "Table for Two");
    await mkdir(existing);
    await writeFile(join(existing, "01 Last shift.md"), "My own story");
    await start.click();
    await button("Add 5 files").click();
    await expect(dialog).toBeHidden();
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(5);
    await expect(
      canvas.getByTestId("markdown-editor").filter({ hasText: "noodle shop" }),
    ).toHaveCount(1);
    const compare = button("Compare the two shifts");
    await expect(compare).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("ready.png"), animations: "disabled" });
    // Needs you opens above the tabs without setting the menu flag. Give the
    // temporary home's Room a question so the real panel can share that space.
    await waitForCliEndpoint(workspace.homeDir);
    const marker = await readFile(join(folder, "canvas.dohc.json"), "utf8");
    const layout = Layout.parse(JSON.parse(marker));
    await requestCli({ ...workspace, rootPath: root }, "post", {
      group: layout.channelName,
      agent: "Studio",
      body: "Which shift should we open with?",
      needsDecision: true,
      options: ["First", "Last"],
      attachments: [],
    });
    const frame = await desktop.app.browserWindow(page);
    try {
      for (const [width, height] of [
        [720, 620],
        [1280, 720],
      ] as const) {
        await frame.evaluate((win, size) => win.setContentSize(size.width, size.height), {
          width,
          height,
        });
        await button("All canvases").click();
        await expect(compare).toBeHidden();
        await page.keyboard.press("Escape");
        await expect(compare).toBeVisible();
        await page.getByTestId("needs-you-count").click();
        await expect(page.getByTestId("needs-you")).toBeVisible();
        await expect(compare).toBeHidden();
        await page.keyboard.press("Escape");
        await expect(compare).toBeVisible();
        await button("Add").press("ArrowUp");
        await expect(page.getByRole("group", { name: "Quick add" })).toBeVisible();
        await expect(compare).toBeHidden();
        await page.keyboard.press("Escape");
        await expect(compare).toBeVisible();
        await canvas.locator(".cv-stage").focus();
        await page.keyboard.press("ControlOrMeta+a");
        await expect(button("Fit selection")).toBeVisible();
        await expect(compare).toBeHidden();
        await page.keyboard.press("Escape");
        await expect(compare).toBeVisible();
      }
    } finally {
      await frame.dispose();
    }
    await compare.click();
    await expect(page.getByRole("dialog", { name: "Compare images" })).toBeVisible();
    await page.keyboard.press("Escape");
    await button("Mix the endings").click();
    await expect(page.getByRole("dialog", { name: "Compare notes" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button("Mix the endings")).toHaveCount(0);
    const story = join(folder, "Table for Two 2");
    const kit = join(desktopRoot, "../../examples/after-dark");
    const names = (await readdir(kit)).filter((name) => /^0[1-5] /.test(name)).sort();
    expect((await readdir(story)).sort()).toEqual(names);
    for (const name of names) {
      const original = await readFile(join(kit, name), "utf8");
      expect(await readFile(join(story, name), "utf8")).toBe(original);
    }
    expect(await readFile(join(existing, "01 Last shift.md"), "utf8")).toBe("My own story");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
