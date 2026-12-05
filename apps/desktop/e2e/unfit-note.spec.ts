import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { DOCUMENT_END } from "./helpers/keys";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const PATH = "setup.md";
const UNFIT = "# Setup\n\nRun [`npm install`](https://example.com) first.\n";

async function shoot(page: Page, name: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.screenshot({ path: test.info().outputPath(`${name}-${colorScheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
}

async function openUnfit(page: Page) {
  await explorerRow(page, PATH).click();
  await expect(page.getByTestId("unfit-note-notice")).toBeVisible({ timeout: 15_000 });
  const source = page.getByTestId("markdown-editor").locator(".cm-content");
  await expect(source).toHaveAttribute("contenteditable", "true", { timeout: 15_000 });
  return source;
}

test("@unfit-note a note format 2 can't hold edits as Markdown, saves to its file and survives restart", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [{ path: PATH, contents: UNFIT }]);
    desktop = await launchDesktopApp({ workspace: temp });
    const opened = await openWorkspaceFromFirstRun(desktop.page, temp);
    await waitForWorkspaceFile(desktop.page, opened.workspaceId, PATH);

    const source = await openUnfit(desktop.page);
    await shoot(desktop.page, "unfit-note-notice");
    await source.click();
    await desktop.page.keyboard.press(DOCUMENT_END);
    await desktop.page.keyboard.insertText("Then run the tests.\n");
    await expect
      .poll(() => readFile(join(temp.rootPath, PATH), "utf8"), { timeout: 30_000 })
      .toBe(`${UNFIT}Then run the tests.\n`);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    await desktop.close();
    desktop = null;

    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await expect(await openUnfit(desktop.page)).toContainText("Then run the tests.");
    expect(await readFile(join(temp.rootPath, PATH), "utf8")).toBe(`${UNFIT}Then run the tests.\n`);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
