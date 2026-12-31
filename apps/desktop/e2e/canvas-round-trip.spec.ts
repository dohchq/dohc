import { canvasFolder, Layout, marker, workReferences } from "@dohc/workspace-contracts/canvas";
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { photo } from "./helpers/largePhoto";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-round-trip compare an offline reader’s reply", async ({ page: reader }) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const question = "Which picture should we print?";
    const answer = "Dusk — I’ll bring the stamps.";
    const original = { path: "PrivateStudio/Postcard.md", contents: `# Harbour\n\n${question}\n` };
    const privateNote = { path: "Outtakes.md", contents: "Unannounced exhibition" };
    const files = [
      original,
      { path: "Dawn.png", contents: photo(16) },
      { path: "Dusk.png", contents: photo(32) },
      privateNote,
    ];
    await writeWorkspaceFiles(workspace, files);
    const read = (path: string) => readFile(join(workspace.rootPath, path), "utf8");
    // Both handoffs go through files outside the home. Only the native pickers are bypassed.
    const copyPath = join(workspace.baseDir, "Harbour.html");
    const replyPath = join(workspace.baseDir, "Reply.md");
    desktop = await launchDesktopApp({
      workspace,
      env: {
        DOHC_TEST_SAVE_PATH: copyPath,
        DOHC_TEST_IMPORT_PATHS: JSON.stringify([replyPath]),
      },
    });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    for (const file of files) await button(file.path).click();
    await button("Start with 4 files").click();
    const canvas = page.locator("[data-current-canvas]");
    await expect(canvas.locator('[data-cv-kind="file"]')).toHaveCount(4);
    const canvasId = (await canvas.getAttribute("data-current-canvas"))!;
    const { cards } = Layout.parse(JSON.parse(await read(marker(canvasId))));
    await button("Play canvas").click();
    await button("Save playable copy").click();
    const copy = page.getByRole("dialog", { name: "Save playable copy", exact: true });
    await expect(copy.getByRole("checkbox", { name: "Outtakes" })).toBeEnabled();
    await expect(copy.getByRole("checkbox", { checked: true })).toHaveCount(0);
    for (const name of ["Postcard", "Dawn", "Dusk"]) {
      await copy.getByRole("checkbox", { name }).check();
    }
    await copy.getByRole("button", { name: "Review copy" }).click();
    await copy.getByRole("button", { name: "Save HTML file" }).click();
    await expect(copy).toBeHidden();
    const html = await readFile(copyPath, "utf8");
    for (const omitted of [
      "Outtakes",
      privateNote.contents,
      "PrivateStudio",
      workspaceId,
      canvasId,
      ...cards.map((card) => card.id),
      ...workReferences(cards),
    ]) {
      expect(html).not.toContain(omitted);
    }

    // A fresh Chromium context has no desktop bridge, workspace or network.
    const url = pathToFileURL(copyPath).href;
    const requests: string[] = [];
    const errors: Error[] = [];
    await reader.context().setOffline(true);
    reader.context().on("request", (request) => {
      const target = request.url();
      if (target !== url && !/^(data|blob):/.test(target)) requests.push(target);
    });
    reader.on("websocket", (socket) => requests.push(socket.url()));
    reader.on("pageerror", (error) => errors.push(error));
    await reader.goto(url);
    await expect(reader.getByRole("article", { name: "Postcard" })).toContainText(question);
    const slider = reader.getByRole("slider", { name: "Sweep between pictures" });
    await expect(slider).toBeVisible();
    // Both pictures must decode, even if a single working layer could cover the other.
    await expect(reader.getByRole("img", { name: "Dawn" })).toHaveJSProperty("naturalWidth", 16);
    await expect(reader.getByRole("img", { name: "Dusk" })).toHaveJSProperty("naturalWidth", 32);
    await slider.press("End");
    await expect(slider).toHaveAttribute("aria-valuetext", /^100% Dawn.*0% Dusk/);
    await reader.getByRole("banner").getByRole("button", { name: "Write back" }).click();
    const reply = reader.getByRole("textbox", { name: "Your reply" });
    await expect(reply).toBeFocused();
    await expect(reply).toHaveValue("");
    await reader.getByRole("button", { name: "Start with this note" }).click();
    await expect(reply).toHaveValue(original.contents);
    const markdown = original.contents.replace(question, answer);
    await reply.fill(markdown);
    const [download] = await Promise.all([
      reader.waitForEvent("download"),
      reader.getByRole("button", { name: "Save reply (.md)", exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("Reply.md");
    await download.saveAs(replyPath);
    expect(await readFile(replyPath, "utf8")).toBe(markdown);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);

    await page.keyboard.press("Escape");
    await button("Add").click();
    const picker = page.getByRole("dialog", { name: "Add to canvas" });
    await picker.getByRole("button", { name: "Import files" }).click();
    await expect(canvasWidget(page, "Reply")).toBeVisible();
    // A sidebar import leaves the Library open so a search can continue.
    await picker.getByRole("button", { name: "Close", exact: true }).click();
    await button("Fit to canvas").click();
    await cameraStill(page);
    for (const title of ["Postcard", "Reply"]) {
      await canvasWidget(page, title)
        .locator(".cv-grip")
        .click({ modifiers: ["Shift"] });
    }
    await button("Compare").click();
    const comparison = page.getByRole("dialog", { name: "Compare notes" });
    const change = comparison.getByRole("group", { name: "Change 1", exact: true });
    await expect(change).toContainText(question);
    await expect(change).toContainText(answer);
    expect(await read(original.path)).toBe(original.contents);
    expect(await read(join(canvasFolder(canvasId), "Reply.md"))).toBe(markdown);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
