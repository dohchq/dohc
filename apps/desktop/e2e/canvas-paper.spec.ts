import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  showExtraTools,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-paper bring a photograph of two identical lines back into a real note and undo", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  const offline = await browser.newContext({ offline: true });
  try {
    const path = "Private/At six.md";
    const original = (
      await readFile(new URL("./fixtures/at-six.md", import.meta.url), "utf8")
    ).replaceAll("\r\n", "\n");
    const opening = "at_six: ";
    const revised = opening + original;
    const lines = revised.trimEnd().split("\n\n");
    const order = [4, 5, 6, 1, 2, 3];
    const gathered = order.map((n) => lines[n - 1]).join("\n\n") + "\n";
    const disk = async () =>
      (await readFile(join(workspace.rootPath, path), "utf8")).replaceAll("\r\n", "\n");
    await writeWorkspaceFiles(workspace, [{ path, contents: original }]);
    const copy = join(workspace.baseDir, "Paper.html");
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SAVE_PATH: copy } });
    let { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await showExtraTools(page);
    await button("New canvas").click();
    let note = await placeCanvasFile(page, path);
    let editor = note.getByTestId("markdown-editor");
    const paper = page.getByRole("dialog", { name: "Paper slips" });
    const desk = page.getByRole("dialog", { name: "Pull apart" });
    await expect(editor).toHaveAttribute("data-note-format", "2");
    // Add a real editor revision before printing. A fresh process must be able
    // to recognize the exact same revision when the cut paper comes back.
    await editor.click();
    await editor.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
    await page.keyboard.type(opening);
    await expect.poll(disk).toBe(revised);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await widgetMenu(note, "Pull apart");
    await button("Paper slips").click();
    await button("Save HTML").click();
    await expect(page.getByText(/Copy saved. Open it in a browser/)).toBeVisible();
    await paper.getByRole("button", { name: "Back", exact: true }).click();
    await desk.getByRole("button", { name: "Cancel", exact: true }).click();
    await desktop.close();
    desktop = null;
    const contents = await readFile(copy, "utf8");
    expect(contents).not.toContain(workspaceId);
    expect(contents).not.toContain("At six.md");

    const bench = await offline.newPage();
    const errors: string[] = [];
    bench.on("pageerror", (error) => errors.push(error.message));
    const url = pathToFileURL(copy).href;
    offline.on("request", (request) => {
      if (request.url() !== url && !/^(data|blob):/.test(request.url())) errors.push(request.url());
    });
    await bench.goto(url);
    // Turn the actual printed SVGs into a JPEG. Only pixels reach the picker.
    const image = await bench.evaluate(async (order) => {
      const marks = document.querySelectorAll<HTMLImageElement>("#slips img");
      const canvas = document.createElement("canvas");
      canvas.width = 200;
      canvas.height = 160 * order.length;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      for (const [i, n] of order.entries()) {
        const mark = marks[n - 1]!;
        await mark.decode();
        ctx.drawImage(mark, 24, 10 + i * 160, 140, 140);
      }
      return canvas.toDataURL("image/jpeg", 0.92).split(",")[1]!;
    }, order);
    await bench.reload();
    await bench.locator("#file").setInputFiles({
      name: "table.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.from(image, "base64"),
    });
    const save = bench.getByRole("button", { name: "Save order" });
    await expect(save).toBeEnabled();
    await expect(bench.locator("#order span")).toHaveText([
      "4 → 1",
      "5 → 2",
      "6 → 3",
      "1 → 4",
      "2 → 5",
      "3 → 6",
    ]);
    const [download] = await Promise.all([bench.waitForEvent("download"), save.click()]);
    const file = join(workspace.baseDir, download.suggestedFilename());
    await download.saveAs(file);
    expect(await readFile(file, "utf8")).toMatch(
      /^dohc\.paper\.v2 [a-f0-9]{32}\.[a-f0-9]{64}\n4 5 6 1 2 3$/,
    );
    await bench.getByText("Type the codes instead").click();
    await bench.locator("#codes").fill("bad");
    await expect(save).toBeHidden();
    await bench.getByRole("button", { name: "Clear" }).click();
    const slip = (n: number) => bench.getByRole("button", { name: `Slip ${n}`, exact: true });
    for (const n of order) await slip(n).click();
    await expect(save).toBeEnabled();
    await slip(3).click();
    await expect(slip(3)).toHaveAttribute("aria-pressed", "false");
    await expect(save).toBeHidden();
    await slip(3).click();
    const [tapped] = await Promise.all([bench.waitForEvent("download"), save.click()]);
    const tappedFile = join(workspace.baseDir, "Tapped.order.txt");
    await tapped.saveAs(tappedFile);
    expect(await readFile(tappedFile, "utf8")).toBe(await readFile(file, "utf8"));
    expect(errors).toEqual([]);

    desktop = await launchDesktopApp({ workspace });
    page = desktop.page;
    note = canvasWidget(page, "At six");
    editor = note.getByTestId("markdown-editor");
    await expect(editor).toHaveAttribute("data-note-format", "2");
    await widgetMenu(note, "Pull apart");
    await button("Paper slips").click();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      button("Open order").click(),
    ]);
    await chooser.setFiles(file);
    const review = page.getByRole("region", { name: "Paper order" });
    await expect(review).toContainText(
      /The phone rang.*answering machine.*May.*clock.*phone rang.*six/s,
    );
    await page.screenshot({ path: test.info().outputPath("paper-review.png") });
    expect(await disk()).toBe(revised);
    await button("Gather").click();
    await expect(editor).toBeFocused();
    await expect.poll(disk).toBe(gathered);
    await editor.press("ControlOrMeta+z");
    await expect.poll(disk).toBe(revised);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await offline.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-paper print an untouched Windows note without changing its bytes", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "Private/At six.md";
    const contents = "Mom & Dad.\r\n\r\nThe _phone_ rang.";
    await writeWorkspaceFiles(workspace, [{ path, contents }]);
    const copy = join(workspace.baseDir, "Paper.html");
    desktop = await launchDesktopApp({ workspace, env: { DOHC_TEST_SAVE_PATH: copy } });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await showExtraTools(page);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const note = await placeCanvasFile(page, path);
    await expect(note.getByTestId("markdown-editor")).toHaveAttribute("data-note-format", "2");
    await widgetMenu(note, "Pull apart");
    await page.getByRole("button", { name: "Paper slips" }).click();
    await page.getByRole("button", { name: "Save HTML" }).click();
    await expect(page.getByText(/Copy saved. Open it in a browser/)).toBeVisible();
    const html = await readFile(copy, "utf8");
    expect(html).toContain("Mom &amp; Dad.");
    expect(html).toContain("The phone rang.");
    expect(await readFile(join(workspace.rootPath, path), "utf8")).toBe(contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
