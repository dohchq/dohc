import { expect, test, type Page } from "@playwright/test";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { DOCUMENT_END } from "./helpers/keys";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

type Bridge = Pick<DohcDesktopBridge, "cloudEnableSync">;
const WORKSPACE_ID = "body-sequence-note";
const PATH = "plan.md";
const env = {
  DOHC_ENGINE_NOTE_BODY_SEQUENCE: "1",
  DOHC_ENGINE_NEW_NOTE_BODY_SEQUENCE: "1",
  DOHC_TEST_SYNC_DEBOUNCE_MS: "150",
  DOHC_TEST_SYNC_BACKOFF_MS: "250",
};

async function openNote(page: Page, rootPath: string, sync = false) {
  await openWorkspaceFromFirstRun(page, { rootPath });
  await waitForWorkspaceFile(page, WORKSPACE_ID, PATH);
  if (sync) {
    await page.evaluate(async (workspaceId) => {
      await (window as unknown as { dohcDesktop: Bridge }).dohcDesktop.cloudEnableSync({
        workspaceId,
      });
    }, WORKSPACE_ID);
    await expect(page.getByTestId("sync-status")).toHaveAttribute("data-state", "synced", {
      timeout: 60_000,
    });
  }
  await explorerRow(page, PATH).click();
  const editor = page.getByTestId("markdown-editor").first();
  await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 15_000 });
  await expect(editor).toHaveAttribute("data-note-format", "2");
  return editor;
}

const onDisk = (rootPath: string) => readFile(join(rootPath, PATH), "utf8");

async function menuUndo(desktop: LaunchedDesktopApp) {
  await desktop.app.evaluate(({ BrowserWindow, Menu }) => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]!;
    const entry = Menu.getApplicationMenu()!
      .items.flatMap((item) => item.submenu?.items ?? [])
      .find((item) => item.role === "undo")!;
    entry.click(undefined, window, window.webContents);
  });
}

test("a format-2 note edits, undoes, saves, splits, reloads and restarts @body-sequence-note", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(temp, WORKSPACE_ID);
    await writeWorkspaceFiles(temp, [{ path: PATH, contents: "# Plan\n\nPack bags.\n" }]);
    relay = await spawnSyncRelay({
      dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
      env: { DOHC_RELAY_ENGINE_API_MIN: "2", DOHC_RELAY_BODY_SEQUENCE_NOTES: "1" },
    });
    await seedWorkspaceRegistry(temp, [{ workspaceId: WORKSPACE_ID, rootPath: temp.rootPath }]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: "e2e-body-sequence-note",
    });
    desktop = await launchDesktopApp({ workspace: temp, env });
    const { page } = desktop;
    const editor = await openNote(page, temp.rootPath, true);

    await editor.getByText("Pack bags.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" Then ");
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type("leave");
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type(".x");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await page.keyboard.type("- Milk");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Eggs");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("[ ] Call home");
    await expect(editor.locator("strong")).toHaveText("leave");
    await expect(editor.locator("ul:not([data-type]) > li")).toHaveText(["Milk", "Eggs"]);
    await expect(editor.locator('ul[data-type="taskList"] li p')).toHaveText("Call home");
    await expect
      .poll(() => onDisk(temp.rootPath), { timeout: 20_000 })
      .toMatch(
        /^# Plan\r?\n\r?\nPack bags\. Then \*\*leave\*\*\.\r?\n\r?\n- Milk\r?\n- Eggs\r?\n\r?\n- \[ \] Call home\s*$/,
      );

    await page.keyboard.type(" now");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor.locator('ul[data-type="taskList"] li p')).toHaveText("Call home");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(editor.locator('ul[data-type="taskList"] li p')).toHaveText("Call home now");
    await menuUndo(desktop);
    await expect(editor.locator('ul[data-type="taskList"] li p')).toHaveText("Call home");
    await page.keyboard.press("ControlOrMeta+y");
    await expect(editor.locator('ul[data-type="taskList"] li p')).toHaveText("Call home now");

    await page.getByTestId("create-editor-group-right").click();
    const right = page
      .getByRole("region", { name: "Editor group 2" })
      .getByTestId("markdown-editor");
    const left = page
      .getByRole("region", { name: "Editor group 1" })
      .getByTestId("markdown-editor");
    await expect(right).toHaveAttribute("data-note-format", "2");
    await right.getByText("Eggs").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" and bread");
    await expect(left.locator("ul:not([data-type]) > li")).toHaveText(["Milk", "Eggs and bread"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(left.locator("ul:not([data-type]) > li")).toHaveText(["Milk", "Eggs"]);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(left.locator("ul:not([data-type]) > li")).toHaveText(["Milk", "Eggs and bread"]);
    await expect
      .poll(() => onDisk(temp.rootPath), { timeout: 20_000 })
      .toContain("- Eggs and bread");
    await expect(page.getByTestId("markdown-save-state").first()).toHaveAttribute(
      "data-state",
      "saved",
      { timeout: 20_000 },
    );

    const outside = "# Plan\n\nWritten by an agent.\n";
    await writeFile(join(temp.rootPath, `${PATH}.tmp`), outside);
    await rename(join(temp.rootPath, `${PATH}.tmp`), join(temp.rootPath, PATH));
    await expect(left).toContainText("Written by an agent.", { timeout: 30_000 });
    await expect(right).toContainText("Written by an agent.");
    await expect(left).toHaveAttribute("data-note-format", "2");
    await left.getByText("Written by an agent.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" Checked.");
    await expect
      .poll(() => onDisk(temp.rootPath), { timeout: 20_000 })
      .toMatch(/^# Plan\r?\n\r?\nWritten by an agent\. Checked\.\s*$/);
    await expect(page.getByTestId("markdown-save-state").first()).toHaveAttribute(
      "data-state",
      "saved",
      { timeout: 20_000 },
    );

    await desktop.close();
    desktop = await launchDesktopApp({ workspace: temp, env });
    const reopened = await openNote(desktop.page, temp.rootPath);
    await expect(reopened).toContainText("Written by an agent. Checked.");
    await reopened.getByText("Written by an agent. Checked.").click();
    await desktop.page.keyboard.press(DOCUMENT_END);
    await desktop.page.keyboard.type(" Again.");
    await expect
      .poll(() => onDisk(temp.rootPath), { timeout: 20_000 })
      .toMatch(/^# Plan\r?\n\r?\nWritten by an agent\. Checked\. Again\.\s*$/);
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
