import { expect, test } from "@playwright/test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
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
    await expect(button("Compare the two shifts")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("ready.png"), animations: "disabled" });
    await button("Compare the two shifts").click();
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
