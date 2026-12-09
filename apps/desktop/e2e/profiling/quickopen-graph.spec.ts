import { expect, test } from "@playwright/test";
import { startLongTaskObserver, stopLongTaskObserver } from "./cdpCapture";
import { launchFixture, readRendererMarks, writeProfileArtifact } from "./harness";

test("profiles eight Quick Open keystrokes and Graph construction", async () => {
  const context = await launchFixture("large-flat", "profile-quickopen-graph");
  try {
    const { page, manifest } = context;

    await startLongTaskObserver(page);
    await page.keyboard.press("ControlOrMeta+p");
    const palette = page.getByTestId("quick-open");
    await expect(palette).toBeVisible();
    const input = palette.getByRole("combobox", { name: "File" });
    const query = "flatnote";
    const queryTimings = [];
    let typed = "";
    for (const character of query) {
      typed += character;
      await input.pressSequentially(character);
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
      );
      const snapshot = await readRendererMarks(page);
      queryTimings.push({
        query: typed,
        queryMs: snapshot.measures["file-tree-search-query"] ?? null,
        visibleMs: snapshot.measures["file-tree-search-visible"] ?? null,
      });
    }
    expect(typed).toHaveLength(8);
    await page.keyboard.press("Escape");

    // Graph opens as a tab from the Command Palette; the clock starts at the choice.
    await page.keyboard.press("ControlOrMeta+k");
    const graphOption = page
      .getByTestId("command-palette")
      .getByRole("option", { name: "Open Graph", exact: true });
    await expect(graphOption).toBeVisible();
    const graphStart = await page.evaluate(() => performance.now());
    await graphOption.click();
    const graph = page.locator(
      '[data-testid="graph-view"][data-variant="page"][data-state="ready"]',
    );
    await expect(graph).toBeVisible({ timeout: 180_000 });
    const canvas = graph.getByTestId("graph-canvas");
    await expect(canvas).toHaveAttribute("data-node-count", /^[1-9]/);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const graphReady = await page.evaluate(() => performance.now());
    const graphDocCount = await graph.getByTestId("graph-doc-count").textContent();
    const graphLinkCount = await graph.getByTestId("graph-link-count").textContent();
    const renderedGraphNodeCount = Number(await canvas.getAttribute("data-node-count"));
    const longTasks = await stopLongTaskObserver(page);

    await writeProfileArtifact("quickopen-graph", {
      fixture: {
        name: "large-flat",
        seed: manifest.seed,
        files: manifest.fixtures["large-flat"].files,
        markdownFiles: manifest.fixtures["large-flat"].markdownFiles,
      },
      measurements: {
        query,
        queryTimings,
        graphOpenToReadyMs: graphReady - graphStart,
        graphDocCount,
        graphLinkCount,
        renderedGraphNodeCount,
        rendererMarks: await readRendererMarks(page),
        longTasks,
        reactCommitCount: null,
        reactCommitCountSource: "unavailable",
      },
    });
  } finally {
    await context.close();
  }
});
