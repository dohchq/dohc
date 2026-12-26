import { expect, test } from "@playwright/test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { photo } from "./helpers/largePhoto";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
} from "./helpers/workspace";

test("a photo over 10 MB goes on a canvas after one question, and is there after a restart", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "large-files");
    const source = join(temp.baseDir, "Harbour.png");
    const bytes = photo();
    expect(bytes.length).toBeGreaterThan(10 * 1024 * 1024);
    await writeFile(source, bytes);
    const env = { DOHC_TEST_IMPORT_PATHS: JSON.stringify([source]) };
    desktop = await launchDesktopApp({ workspace: temp, env });
    let { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    // Cancel first, then Add.
    const questions = await desktop.app.evaluateHandle(({ dialog }) => {
      const messages: { message: string; detail?: string }[] = [];
      dialog.showMessageBox = async (
        owner: Electron.BaseWindow | Electron.MessageBoxOptions,
        options?: Electron.MessageBoxOptions,
      ) => {
        const box = options ?? owner;
        if (!("message" in box)) throw Error("Missing question");
        messages.push({ message: box.message, detail: box.detail });
        return { response: messages.length === 1 ? 1 : 0, checkboxChecked: false };
      };
      return messages;
    });
    const importFile = async () => {
      await page.getByRole("button", { name: "Add", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "Add to canvas" });
      await picker.getByRole("button", { name: "Import files" }).click();
    };
    const imported = async () =>
      (await readdir(temp.rootPath, { recursive: true })).filter((path) =>
        /Harbour[^\\/]*\.png$/.test(path),
      );

    await importFile();
    await expect(page.getByText(/Harbour\.png.*not added/)).toBeVisible();
    expect(await imported()).toEqual([]);
    await page.keyboard.press("Escape");

    await importFile();
    const card = canvasWidget(page, "Harbour.png");
    await expect(card).toBeVisible();
    await expect(card.locator("img")).toBeVisible();
    await expect(card.getByText("Only on this computer.")).toBeVisible();
    const [path] = await imported();
    expect((await readFile(join(temp.rootPath, path!))).equals(bytes)).toBe(true);
    const prompts = await questions.jsonValue();
    expect(prompts.map((prompt) => prompt.message)).toEqual([
      "Add files over 10 MB to this workspace?",
      "Add files over 10 MB to this workspace?",
    ]);
    for (const { detail } of prompts) {
      expect(detail).toContain("They stay on this computer");
      expect(detail).toContain("turn on sync");
      expect(detail).toContain("the copy a draft started with");
      expect(detail).toContain("replace or delete it");
    }

    await desktop.close();
    desktop = await launchDesktopApp({ workspace: temp, env });
    page = desktop.page;
    const again = canvasWidget(page, "Harbour.png");
    await expect(again.locator("img")).toBeVisible({ timeout: 30_000 });
    await expect(again.getByText("Only on this computer.")).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
