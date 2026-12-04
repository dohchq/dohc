import { expect, test } from "@playwright/test";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
} from "./helpers/workspace";

const QUICK_CAPTURE = process.platform === "darwin" ? "Meta+Shift+N" : "Control+Shift+N";

test("quick capture keeps its draft when it closes by Escape, and Cancel clears it", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const { page } = desktop;
    const dialog = page.getByTestId("quick-capture-dialog");

    await page.keyboard.press(QUICK_CAPTURE);
    await dialog.getByLabel("Title").fill("Tent pegs");
    await dialog.getByLabel("Note").fill("Bring twelve.");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.keyboard.press(QUICK_CAPTURE);
    await expect(dialog.getByLabel("Title")).toHaveValue("Tent pegs");
    await expect(dialog.getByLabel("Note")).toHaveValue("Bring twelve.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    await page.keyboard.press(QUICK_CAPTURE);
    await expect(dialog.getByLabel("Title")).toHaveValue("");
    await expect(dialog.getByLabel("Note")).toHaveValue("");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
