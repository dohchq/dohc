import { canvasFolder } from "@dohc/workspace-contracts/canvas";
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { DOCUMENT_END } from "./helpers/keys";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  showExtraTools,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-keep-path edit a lantern repair and use it after restart to put on a shadow show", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const files = [
      { path: "Bench.md", contents: "An old lantern needs a bulb.\n" },
      { path: "Lamp #2.md", contents: "A warm white bulb.\n" },
      { path: "Spare.md", contents: "Keep this bulb for the bike.\n" },
      { path: "Glow.md", contents: "The light is steady.\n" },
      {
        path: "Repairs.md",
        contents:
          "Private shopping list.\n\n" +
          "- [Bench](Bench.md) → [Warm](Lamp%20%232.md) — Fit the warm bulb.\n" +
          "- [[Bench]] → [[Spare]] — Try the spare.\n",
      },
      {
        path: "Power.md",
        contents:
          "- [[Lamp %232]] → [[Glow]] — Connect USB.\n" +
          "- [[Spare]] → [[Glow]] — Buy batteries.\n",
      },
    ];
    const show = [
      { path: "Shadows.md", contents: "- [[Glow]] → [[Screen]] — Hold up the paper bird.\n" },
      { path: "Screen.md", contents: "A bird flies across the bedsheet.\n" },
    ];
    await writeWorkspaceFiles(workspace, [...files, ...show]);
    desktop = await launchDesktopApp({ workspace });
    let page = desktop.page;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    async function compare(first: string, second: string, steps: number) {
      await button("Play canvas").click();
      await button("Find a path").click();
      await page.getByLabel("First route note").selectOption({ label: first });
      await page.getByLabel("Second route note").selectOption({ label: second });
      await button("Compare links").click();
      const finder = page.getByRole("dialog", { name: "Find a path" });
      await expect(finder.getByText("No path")).toHaveCount(2);
      await expect(finder.getByText("Only together")).toBeVisible();
      await expect(finder.getByText(steps + " steps")).toBeVisible();
    }
    await openWorkspaceFromFirstRun(page, workspace);
    await showExtraTools(page);
    await button("Start with files").click();
    for (const file of files) await button(file.path).click();
    await button("Start with 6 files").click();
    await expect(canvasWidget(page, "Power")).toBeVisible();
    const canvas = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    await compare("Repairs", "Power", 2);
    await button("Play path").click();
    await button("Go to Repairs · Fit the warm bulb. · Lamp #2").click();
    await button("Next Power · Connect USB. · Glow").click();
    await button("Keep this path").click();
    const keep = page.getByRole("dialog", { name: "Keep this path" });
    await keep.getByRole("textbox", { name: "Page title" }).fill("Lantern");
    await keep.getByText("Show Markdown").click();
    const reviewed = await keep.locator("pre").textContent();
    expect(reviewed).toContain("[[/Lamp %232.md|Lamp #2]]");
    expect(reviewed).not.toMatch(/Private|Spare|Repairs|Power|batteries/);
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("keep-lantern.png") });
    await keep.getByRole("button", { name: "Create page" }).click();
    const editor = canvasWidget(page, "Lantern").getByTestId("markdown-editor");
    await expect(editor).toBeFocused();
    await expect(editor).toContainText("Connect USB.");
    const read = (path: string) => readFile(join(workspace.rootPath, path), "utf8");
    const lantern = () => read(join(canvasFolder(canvas!), "Lantern.md"));
    expect(await lantern()).toBe(reviewed);
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" Dim the room.");
    await expect.poll(lantern).toContain("Connect USB. Dim the room.");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;

    desktop = await launchDesktopApp({ workspace });
    page = desktop.page;
    await expect(canvasWidget(page, "Lantern")).toContainText("Dim the room.");
    const title = await page.locator("[data-current-canvas]").getAttribute("aria-label");
    const before = await lantern();
    await createCanvas(page);
    const stage = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    expect(stage).not.toBe(canvas);
    // Reuse the saved page and just the stops it needs, without the two source notes.
    for (const path of ["Bench.md", "Lamp #2.md", "Glow.md"]) await placeCanvasFile(page, path);
    await placeCanvasFile(
      page,
      join(canvasFolder(canvas!), "Lantern.md").replaceAll("\\", "/"),
      title!,
    );
    for (const file of show) await placeCanvasFile(page, file.path);
    await compare("Lantern", "Shadows", 3);
    await page.screenshot({ path: test.info().outputPath("only-together.png") });
    await button("Play path").click();
    await button("Next Lantern · Fit the warm bulb. · Lamp #2").click();
    await button("Next Lantern · Connect USB. Dim the room. · Glow").click();
    await button("Next Shadows · Hold up the paper bird. · Screen").click();
    const screen = canvasWidget(page, "Screen");
    await expect(screen).toHaveAttribute("data-cv-active");
    await expect(screen).toContainText("A bird flies across the bedsheet.");
    await cameraStill(page);
    await page.screenshot({ path: test.info().outputPath("shadow-show.png") });
    await button("Keep this path").click();
    await page.getByRole("textbox", { name: "Page title" }).fill("Shadow show");
    await button("Create page").click();
    const plan = canvasWidget(page, "Shadow show").getByTestId("markdown-editor");
    await expect(plan).toContainText("Hold up the paper bird.");
    const combined = await read(join(canvasFolder(stage!), "Shadow show.md"));
    expect(await lantern()).toBe(before);
    expect(combined.trimEnd().split("\n")).toHaveLength(3);
    expect(combined).toContain("Connect USB. Dim the room.");
    expect(combined).not.toMatch(/Private|Spare|Repairs|Power|batteries|Lantern|Shadows/);
    for (const file of [...files, ...show]) expect(await read(file.path)).toBe(file.contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
