import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { editorTabTestId } from "../src/testPins";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const PATH = "trip.md";

// Main looks the handler up on each invoke, so swapping the entry holds every
// open until release (as in document-open-layout.spec.ts).
type InvokeHandlers = Map<string, (...args: unknown[]) => unknown>;
type HeldOpens = { __dohcReleaseDocumentOpens?: () => void };

async function holdDocumentOpens(desktop: LaunchedDesktopApp): Promise<void> {
  await desktop.app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: InvokeHandlers })._invokeHandlers;
    const channel = "desktop:engine-ydoc-open";
    const original = handlers.get(channel);
    if (!original) throw new Error("main has no document open handler");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    handlers.set(channel, async (...args: unknown[]) => {
      await gate;
      return await original(...args);
    });
    (globalThis as HeldOpens).__dohcReleaseDocumentOpens = () => {
      handlers.set(channel, original);
      open();
    };
  });
}

async function releaseDocumentOpens(desktop: LaunchedDesktopApp): Promise<void> {
  await desktop.app.evaluate(() => {
    const release = (globalThis as HeldOpens).__dohcReleaseDocumentOpens;
    if (!release) throw new Error("document opens are not held");
    release();
  });
}

// Quick open from no focused control, so focus comes back to the page.
async function openHeldNote(desktop: LaunchedDesktopApp): Promise<Page> {
  const { page } = desktop;
  await holdDocumentOpens(desktop);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ControlOrMeta+P");
  const palette = page.getByTestId("quick-open");
  await palette.getByLabel("File").fill(PATH);
  await palette.getByRole("option", { name: PATH, exact: true }).click();
  await expect(palette).toBeHidden();
  await expect(page.getByTestId("view-markdown")).toContainText("Pack the tent.");
  await expect(page.getByTestId("markdown-edit-toggle")).toBeDisabled();
  return page;
}

async function launch(temp: Awaited<ReturnType<typeof createTempWorkspace>>) {
  await writeWorkspaceFiles(temp, [{ path: PATH, contents: "# Trip\n\nPack the tent.\n" }]);
  const desktop = await launchDesktopApp({ workspace: temp });
  const workspace = await openWorkspaceFromFirstRun(desktop.page, temp);
  await waitForWorkspaceFile(desktop.page, workspace.workspaceId, PATH);
  return desktop;
}

test("keys typed while a note opens land at its end, and typing carries on there", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launch(temp);
    const page = await openHeldNote(desktop);
    await page.keyboard.type("Buy fuel");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Charge lamps");
    await expect(page.getByTestId("markdown-editor")).toHaveCount(0);

    await releaseDocumentOpens(desktop);
    const editor = page.getByTestId("markdown-editor");
    await expect(editor).toContainText("Charge lamps", { timeout: 30_000 });
    await expect(editor).toBeFocused();
    await page.keyboard.type(".");
    await expect
      .poll(() => readFile(join(temp.rootPath, PATH), "utf8"), { timeout: 30_000 })
      .toBe("# Trip\n\nPack the tent.\n\nBuy fuel\n\nCharge lamps.\n");
    await expect(page.getByTestId("orphaned-draft-notice")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("keys typed into a note that closes before it opens are kept for a copy", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launch(temp);
    const page = await openHeldNote(desktop);
    await page.keyboard.type("Buy fuel");
    const tab = page.getByTestId(editorTabTestId(PATH));
    await tab.hover();
    await tab.getByRole("button", { name: /^Close / }).click();
    await expect(tab).toHaveCount(0);

    await releaseDocumentOpens(desktop);
    await page.keyboard.press("ControlOrMeta+P");
    const palette = page.getByTestId("quick-open");
    await palette.getByLabel("File").fill(PATH);
    await palette.getByRole("option", { name: PATH, exact: true }).click();
    await expect(page.getByTestId("markdown-editor")).toContainText("Pack the tent.", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("orphaned-draft-notice")).toBeVisible();
    expect(await readFile(join(temp.rootPath, PATH), "utf8")).toBe("# Trip\n\nPack the tent.\n");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
