import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  showExtraTools,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-lend gather a move and one offline reply, reject a late one and undo", async ({
  browser,
}) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "PrivateDrafts/WeddingToast.md";
    const opening = "To my sister Rosa and her new husband.";
    const paragraph = "He stayed to wash the plates that Sunday.";
    const ending = "Rosa, there is a letter from Mum under your chair.";
    const first = "He stayed to wash the plates. He still does, every Sunday.";
    const late = "By the second Sunday he had brought his own apron.";
    const original = `${opening}\n\n${paragraph}\n\n${ending}\n`;
    const gathered = `${first}\n\n${opening}\n\n${ending}\n`;
    const disk = async () =>
      (await readFile(join(workspace.rootPath, path), "utf8")).replaceAll("\r\n", "\n");
    await writeWorkspaceFiles(workspace, [{ path, contents: original }]);
    const copy = join(workspace.baseDir, "Paragraph.html");
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SAVE_PATH: copy } });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await showExtraTools(page);
    await button("New canvas").click();
    const note = await placeCanvasFile(page, path);
    const editor = note.getByTestId("markdown-editor");
    await expect(editor).toHaveAttribute("data-note-format", "2");
    const desk = page.getByRole("dialog", { name: "Pull apart" });
    const slip = (number: number) =>
      desk.getByRole("textbox", { name: `Slip ${number}`, exact: true });
    await widgetMenu(note, "Pull apart");
    await expect(slip(2)).toHaveValue(paragraph);
    await slip(2).click();
    await button("Lend a paragraph").click();
    const lend = page.getByRole("dialog", { name: "Lend a paragraph" });
    await expect(lend.getByRole("article")).toHaveText(paragraph);
    await button("Save HTML").click();
    await expect(lend).toBeHidden();

    // Inspect the actual handoffs, including anything hidden from the reader.
    const checkPrivacy = (contents: string) => {
      for (const omitted of [opening, ending, "PrivateDrafts", "WeddingToast", workspaceId]) {
        expect(contents).not.toContain(omitted);
      }
    };
    const html = await readFile(copy, "utf8");
    checkPrivacy(html);
    expect(html).toContain(paragraph);

    // Each sibling opens the same file in a fresh browser with no desktop bridge or network.
    const writeBack = async (name: string, reply: string) => {
      const context = await browser.newContext({ offline: true });
      try {
        const reader = await context.newPage();
        const url = pathToFileURL(copy).href;
        const requests: string[] = [];
        const errors: Error[] = [];
        context.on("request", (request) => {
          const target = request.url();
          if (target !== url && !/^(data|blob):/.test(target)) requests.push(target);
        });
        reader.on("websocket", (socket) => requests.push(socket.url()));
        reader.on("pageerror", (error) => errors.push(error));
        await reader.goto(url);
        const draft = reader.getByRole("textbox", { name: "Your version" });
        await expect(draft).toHaveValue(paragraph);
        await draft.fill(reply);
        const [download] = await Promise.all([
          reader.waitForEvent("download"),
          reader.getByRole("button", { name: "Save reply", exact: true }).click(),
        ]);
        expect(download.suggestedFilename()).toBe("Paragraph.reply.json");
        const file = join(workspace.baseDir, `${name}.reply.json`);
        await download.saveAs(file);
        await reader.getByRole("button", { name: "I have the file" }).click();
        const contents = await readFile(file, "utf8");
        checkPrivacy(contents);
        expect(JSON.parse(contents)).toEqual({
          format: "dohc.paragraph.v1",
          id: expect.any(String),
          original: paragraph,
          reply,
        });
        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
        return file;
      } finally {
        await context.close();
      }
    };
    const fromSam = await writeBack("Sam", first);
    const fromKit = await writeBack("Kit", late);

    const review = page.getByRole("dialog", { name: "Bring back" });
    const bringBack = async (file: string, reply: string) => {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        button("Bring back").click(),
      ]);
      await chooser.setFiles(file);
      await expect(review.getByRole("article")).toHaveText([paragraph, reply]);
    };

    // Move the paragraph, then focus its old slot so a reply aimed at the cursor would miss.
    await widgetMenu(note, "Pull apart");
    await slip(2).press("Alt+ArrowUp");
    await expect(slip(1)).toHaveValue(paragraph);
    await slip(2).click();
    await bringBack(fromSam, first);
    await expect(review.getByText("As sent", { exact: true })).toBeVisible();
    await expect(review.getByText("Their version", { exact: true })).toBeVisible();
    await expect(review.locator("del")).toContainText(["that"]);
    await expect(review.locator("ins")).toContainText(["He still does"]);
    const preview = review.getByRole("region", { name: "Live preview" });
    await expect(preview.locator("[data-active]")).toHaveText(first);
    await expect(editor.locator("p")).toHaveText([opening, paragraph, ending]);
    expect(await disk()).toBe(original);
    await review.screenshot({ path: test.info().outputPath("gather-reply.png"), scale: "css" });
    await button("Gather with reply").click();
    await expect(review).toBeHidden();
    await expect(editor).toBeFocused();
    await expect.poll(disk).toBe(gathered);

    // A later answer to the same invitation must stay readable without replacing Sam’s edit.
    await widgetMenu(note, "Pull apart");
    await bringBack(fromKit, late);
    await expect(review.getByRole("alert")).toContainText("Nothing was replaced.");
    await expect(button("Copy reply")).toBeEnabled();
    const accept = review.getByRole("button", { name: /Keep reply|Gather with reply/ });
    await expect(accept).toHaveCount(0);
    await review.screenshot({ path: test.info().outputPath("late-reply.png"), scale: "css" });
    await review.getByRole("button", { name: "Back", exact: true }).click();
    await desk.getByRole("button", { name: "Cancel" }).click();
    await expect(desk).toBeHidden();
    await expect(editor.locator("p")).toHaveText([first, opening, ending]);
    expect(await disk()).toBe(gathered);
    await editor.press("ControlOrMeta+z");
    await expect(editor.locator("p")).toHaveText([opening, paragraph, ending]);
    await expect.poll(disk).toBe(original);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
