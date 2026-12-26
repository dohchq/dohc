import { test, expect, type Page } from "@playwright/test";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openCanvasSettings,
  openWorkspaceFromFirstRun,
  setCanvasTheme,
} from "./helpers/workspace";

const FATAL_LOG_PATTERNS = [
  /MODULE_NOT_FOUND/,
  /Uncaught (Error|Exception)/i,
  /Cannot find module/,
  /Unable to load preload script/,
  /Renderer process crashed/i,
  /ERR_FILE_NOT_FOUND/,
  /blocked by CORS policy/,
];

function fatalLogs(desktop: LaunchedDesktopApp): string[] {
  return desktop.logs
    .map((entry) => entry.text)
    .filter((text) => FATAL_LOG_PATTERNS.some((pattern) => pattern.test(text)));
}

async function closeSettings(page: Page) {
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settings).toHaveCount(0);
}

test("@settings-smoke opens settings and survives a basic appearance edit", async () => {
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;

  try {
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    const page = desktop.page;
    await setCanvasTheme(page, "dark");
    const settings = await openCanvasSettings(page);
    await expect(settings.getByRole("button", { name: "dark", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await closeSettings(page);
    await openCanvasSettings(page);
    expect(fatalLogs(desktop)).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
