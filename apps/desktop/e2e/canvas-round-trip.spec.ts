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

test("@canvas-round-trip draw a reading order and trim the private ending", async ({
  page: reader,
}) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const files = [
      { path: "A.md", contents: "Keep this private" },
      { path: "B.md", contents: "Second scene" },
      { path: "C.md", contents: "Opening scene" },
    ];
    const copyPath = join(workspace.baseDir, "Opening.html");
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SAVE_PATH: copyPath } });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("Start with files").click();
    for (const file of files) await button(file.path).click();
    await button("Start with 3 files").click();
    await button("Play canvas").click();
    await button("Save playable copy").click();
    await button("Select all").click();
    await button("Arrange and trim").click();
    const field = page.getByRole("group", { name: "Story cards" });
    const card = (name: string) => field.getByRole("button", { name, exact: true });
    await card("C").hover();
    await page.mouse.down();
    await card("A").hover();
    await page.mouse.up();
    await button("Gather 3").click();
    await page.getByRole("slider", { name: "Last stop in the copy" }).press("ArrowLeft");
    await button("Review copy").click();
    const review = page.getByRole("dialog", { name: "Save playable copy" });
    await expect(review.getByRole("article")).toHaveCount(2);
    await expect(review).not.toContainText("Keep this private");
    await button("Save HTML file").click();
    await expect(review).toBeHidden();
    expect(await readFile(copyPath, "utf8")).not.toContain("Keep this private");
    await reader.context().setOffline(true);
    await reader.goto(pathToFileURL(copyPath).href);
    await expect(reader.getByRole("article", { name: "C", exact: true })).toContainText(
      "Opening scene",
    );
    expect(await readFile(join(workspace.rootPath, "A.md"), "utf8")).toBe("Keep this private");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-round-trip compare an offline reply and make a board from its tasks", async ({
  page: reader,
}) => {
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
    await copy.getByRole("button", { name: "Cancel" }).click();
    await button("Exit Play").click();
    await button("Fit to canvas").click();
    await cameraStill(page);
    for (const name of ["Postcard", "Dawn.png", "Dusk.png"]) {
      await canvasWidget(page, name).locator(".cv-heading").hover();
      await button("Select " + name).click();
    }
    await page.screenshot({ path: test.info().outputPath("selection.png"), scale: "css" });
    await button("Save playable copy").click();
    await expect(copy.getByRole("checkbox", { checked: true })).toHaveCount(3);
    await expect(copy.getByRole("checkbox", { name: "Outtakes" })).toHaveCount(0);
    await copy.getByRole("button", { name: "Review copy" }).click();
    await copy.getByRole("button", { name: "Save HTML file" }).click();
    await expect(copy).toBeHidden();
    await expect(canvas.locator("[data-cv-selected]")).toHaveCount(0);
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
    const markdown = original.contents.replace(
      question,
      answer + "\n\n- [ ] Bring the stamps\n- [x] Print Dusk",
    );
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
    await page.keyboard.press("Escape");
    await expect(comparison).toBeHidden();
    // Compare leaves the pair selected. Keep only the reply for the new board.
    await canvasWidget(page, "Postcard").locator(".cv-heading").hover();
    await button("Select Postcard").click();
    await expect(button("Select Reply")).toHaveAttribute("aria-pressed", "true");
    await button("Make a board").click();
    const preview = page.getByRole("dialog", { name: "Make a board" });
    await preview.getByRole("button", { name: "Checklist items" }).click();
    await expect(preview.getByText("2 cards selected")).toBeVisible();
    await preview.getByRole("textbox", { name: "Board name" }).fill("Print day");
    await button("Create board").click();
    const list = canvasWidget(page, "Print day");
    await expect(list.getByRole("list", { name: "To do", exact: true })).toContainText(
      "Bring the stamps",
    );
    await expect(list.getByRole("list", { name: "Done", exact: true })).toContainText("Print Dusk");
    await expect(list.getByRole("link", { name: /Open original Reply/ })).toHaveCount(2);
    await expect(list).not.toContainText(privateNote.contents);
    expect(await read(original.path)).toBe(original.contents);
    expect(await read(join(canvasFolder(canvasId), "Reply.md"))).toBe(markdown);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
