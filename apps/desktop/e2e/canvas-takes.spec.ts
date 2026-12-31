import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { readHistoryMoments } from "./helpers/history";
import { LINE_END } from "./helpers/keys";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-takes copy a live note, compare two versions and keep an editable mix", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Garden.md", contents: "Open the greenhouse.\n\nBring seeds.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await button("New canvas").click();
    const current = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const read = (title: string) =>
      readFile(join(workspace.rootPath, "canvas-" + current, title + ".md"), "utf8");
    const original = await placeCanvasFile(page, "Garden.md");
    const editor = (name: string) => canvasWidget(page, name).getByTestId("markdown-editor");
    async function append(title: string, line: string, text: string) {
      await editor(title).getByText(line, { exact: true }).click();
      await page.keyboard.press(LINE_END);
      await page.keyboard.type(text);
      await expect(editor(title)).toContainText(line + text);
    }
    await append("Garden", "Bring seeds.", " And gloves.");
    // Don't wait for autosave. The command has to settle the latest words.
    await widgetMenu(original, "Try another version");
    const copy = "Garden · Take 2";
    await expect(editor(copy)).toContainText("And gloves.");
    await expect(editor(copy)).toBeFocused({ timeout: 4000 });
    await cameraStill(page);
    await append(copy, "Open the greenhouse.", " At seven.");
    await append(copy, "Bring seeds. And gloves.", " And a tray.");
    await button("Fit to canvas").click();
    await cameraStill(page);
    // Start on the later draft and choose the original without selecting either card.
    const settings = canvasWidget(page, copy).getByRole("button", { name: "Widget settings" });
    await settings.press("ArrowDown");
    await page.getByRole("menuitem", { name: "Compare with…" }).press("ArrowRight");
    await expect(page.getByRole("menuitem", { name: "Garden", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Compare notes" });
    await expect(dialog.getByRole("button", { name: "Use B for change 1" })).toContainText(
      "At seven.",
    );
    await page.keyboard.press("Escape");
    await expect(settings).toBeFocused();
    for (const card of [original, canvasWidget(page, copy)])
      await card.locator(".cv-grip").click({ modifiers: ["Shift"] });
    await button("Compare").click();
    await expect(dialog).toBeVisible();
    await button("Use B for change 1").click();
    await expect(button("Use A for change 2")).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: test.info().outputPath("compare-notes.png") });
    await button("Preview").click();
    await expect(dialog).toContainText("At seven.");
    await expect(dialog).not.toContainText("And a tray.");
    await button("Create new note").click();
    await expect(dialog).toBeHidden();
    const mix = "Garden · Mix";
    await expect(editor(mix)).toContainText("At seven.");
    await expect(editor(mix)).toBeFocused({ timeout: 4000 });
    await append(mix, "Bring seeds. And gloves.", " And lunch.");
    await expect.poll(() => read(mix)).toContain("And lunch.");
    expect(await read(mix)).not.toContain("And a tray.");
    expect(await read(copy)).toContain("And gloves. And a tray.");
    expect(await read(copy)).not.toContain("And lunch.");
    expect(await readFile(join(workspace.rootPath, "Garden.md"), "utf8")).toBe(
      "Open the greenhouse.\n\nBring seeds. And gloves.\n",
    );
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-takes a private copy reopens with its own plan.png, even when the canvas has another", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    // Both files decode successfully. A broken-image check alone misses a
    // copy that silently picked the canvas's one-pixel plan after reopening.
    const source = "Sketch for the garden.\n\n![Garden plan](plan.png)\n";
    await writeWorkspaceFiles(workspace, [
      { path: "Archive/Sketch.md", contents: source },
      {
        path: "Archive/plan.png",
        contents: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwAAi/gMJABvyA/1NQqYrAAAAAElFTkSuQmCC",
          "base64",
        ),
      },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const current = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    expect(current).toBeTruthy();
    await writeWorkspaceFiles(workspace, [
      {
        path: "canvas-" + current + "/plan.png",
        contents: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          "base64",
        ),
      },
    ]);
    const original = await placeCanvasFile(page, "Archive/Sketch.md");
    await expect(original.getByAltText("Garden plan")).toHaveJSProperty("naturalWidth", 2);
    await widgetMenu(original, "Try another version");
    await page.getByRole("button", { name: "Create copy", exact: true }).click();
    const name = "Sketch · Take 2";
    await expect(canvasWidget(page, name).getByAltText("Garden plan")).toBeVisible();
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    const image = canvasWidget(desktop.page, name).getByAltText("Garden plan");
    await expect(image).toHaveJSProperty("naturalWidth", 2);
    await expect(image).toHaveAttribute("src", /\/Archive\/plan\.png$/);
    expect(await readFile(join(workspace.rootPath, "Archive", name + ".md"), "utf8")).toBe(source);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@canvas-takes Time lens recovers an image passage beside its page in a canvas subfolder", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const current = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const folder = "canvas-" + current + "/Table for Two";
    const path = folder + "/Last shift.md";
    const image = "![Plan](plan.png)";
    await writeWorkspaceFiles(workspace, [
      { path, contents: "Before closing.\n\n" + image + "\n" },
      {
        path: folder + "/plan.png",
        contents: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwAAi/gMJABvyA/1NQqYrAAAAAElFTkSuQmCC",
          "base64",
        ),
      },
    ]);
    const saves = () => readHistoryMoments(page, workspaceId, path);
    await expect.poll(async () => (await saves())?.[0]?.objectId).toBeTruthy();
    await page.evaluate(
      async ({ workspaceId, path }) => {
        const api = window.dohcDesktop!;
        const file = { workspaceId, relativePath: path };
        const read = await api.readWorkspaceText(file);
        if (read.truncated) throw new Error("Unexpected truncated fixture");
        const result = await api.writeWorkspaceText({
          ...file,
          expectedContentHash: read.contentHash,
          text: "Before closing.\n\nLock the door.\n",
        });
        if (result.status !== "written") throw new Error(result.status);
      },
      { workspaceId, path },
    );
    await expect.poll(async () => (await saves())?.length).toBeGreaterThanOrEqual(2);
    await placeCanvasFile(page, path);
    await cameraStill(page);
    await page.getByRole("button", { name: "Time lens", exact: true }).click();
    const lens = page.getByRole("dialog", { name: "Time lens" });
    await expect(lens.getByLabel("Earlier text", { exact: true })).toHaveValue(image);
    await lens.getByRole("button", { name: "Recover passage as note" }).click();
    const note = canvasWidget(page, "Recovered Last shift");
    await expect(note.getByAltText("Plan")).toHaveJSProperty("naturalWidth", 2);
    expect(
      await readFile(join(workspace.rootPath, folder, "Recovered Last shift.md"), "utf8"),
    ).toBe(image);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
