import { expect, test } from "@playwright/test";
import { cp, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
} from "./helpers/workspace";
test("two shifts meet on the same canvas and a reader writes a new ending", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const kit = resolve(desktopRoot, "../../examples/after-dark");
    const files = [
      "01 Last shift.md",
      "02 Midnight.svg",
      "03 Sunrise.svg",
      "04 Stay late.md",
      "05 Come early.md",
    ];
    const disk = () =>
      Promise.all(files.map((file) => readFile(resolve(workspace.rootPath, file), "utf8")));
    await cp(kit, workspace.rootPath, { recursive: true });
    const before = await disk();
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const shot = async (name: string) =>
      page.screenshot({
        path: test.info().outputPath("after-" + name + ".png"),
        scale: "css",
        animations: "disabled",
      });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    for (const file of files) await button(file).click();
    await shot("setup");
    await button("Start with 5 files").click();
    const canvas = page.locator("[data-current-canvas]");
    const cards = canvas.locator('[data-cv-kind="file"]');
    await expect(cards).toHaveCount(5);
    await expect(
      canvas.getByTestId("markdown-editor").filter({ hasText: "noodle shop" }),
    ).toHaveCount(1);
    await cameraStill(page);
    for (const card of await cards.all())
      await expect(card.locator(".cv-grip")).toBeInViewport({ ratio: 0.99 });
    await shot("open");
    async function compare(...names: string[]) {
      for (const name of names) {
        await cards
          .filter({ has: page.locator(".cv-heading", { hasText: name }) })
          .locator(".cv-grip")
          .click({ modifiers: ["Shift"] });
      }
      await button("Compare").click();
    }
    await compare("02 Midnight", "03 Sunrise");
    const viewer = page.getByRole("dialog", { name: "Compare images" });
    await expect(viewer.getByRole("slider")).toBeVisible();
    await shot("reunion");
    await button("Swap sides").click();
    await shot("cats");
    await viewer.getByRole("radio", { name: "Difference" }).click();
    await shot("tiles");
    await page.keyboard.press("Escape");
    await expect(button("Compare")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(button("Compare")).toHaveCount(0);
    await compare("04 Stay", "05 Come");
    await button("Use B for change 1").click();
    await expect(button("Use A for change 3")).toBeVisible();
    await shot("letter");
    await button("Create new note").click();
    await expect(cards).toHaveCount(6);
    const mix = cards.filter({ has: page.locator(".cv-heading", { hasText: "Mix" }) });
    await expect(mix).toContainText("good shirt");
    await expect(mix).toContainText("hot pandesal");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    expect(await disk()).toEqual(before);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
