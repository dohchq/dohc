import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
} from "./helpers/workspace";

// Noise does not compress, so a picture this size is over 10 MB.
function photo(side = 2000): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = randomBytes(side * (1 + side * 3));
  for (let row = 0; row < side; row++) rows[row * (1 + side * 3)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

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
      const messages: string[] = [];
      dialog.showMessageBox = async (
        owner: Electron.BaseWindow | Electron.MessageBoxOptions,
        options?: Electron.MessageBoxOptions,
      ) => {
        const box = options ?? owner;
        if (!("message" in box)) throw Error("Missing question");
        messages.push(box.message);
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
    await expect(card.getByText("Only on this computer.")).toBeVisible();
    await expect(card.locator("img")).toBeVisible();
    const [path] = await imported();
    expect((await readFile(join(temp.rootPath, path!))).equals(bytes)).toBe(true);
    expect(await questions.jsonValue()).toEqual([
      "Add files over 10 MB to this workspace?",
      "Add files over 10 MB to this workspace?",
    ]);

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
