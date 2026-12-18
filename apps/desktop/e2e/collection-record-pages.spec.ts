import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const FILES = [
  {
    path: "Tasks/collection.yaml",
    contents: [
      "name: Tasks",
      "fields:",
      "  title: {type: text}",
      "views:",
      "  - name: Table",
      "    kind: table",
    ].join("\n"),
  },
  {
    path: "Tasks/apollo.md",
    contents: `---\ntitle: Apollo\n---\nApollo needs a launch window.\n`,
  },
];

test.describe("a Document Collection's records on the canvas", () => {
  let workspace: Awaited<ReturnType<typeof createTempWorkspace>>;
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  test.beforeEach(async () => {
    workspace = await createTempWorkspace();
    await writeWorkspaceFiles(workspace, FILES);
    desktop = await launchDesktopApp({ workspace });
    await openWorkspaceFromFirstRun(desktop.page, workspace);
  });
  test.afterEach(async () => {
    await cleanupDesktopWorkspace(desktop, workspace);
    desktop = null;
  });

  test("a record opens beside its Collection, and Open as page shows its own Page", async ({}, info) => {
    test.setTimeout(140_000);
    const { page } = desktop!;
    const fileModal = await openHomeFile(page, "Tasks/collection.yaml");
    const collection = fileModal.getByTestId("collection-page");
    await expect(collection.getByRole("grid")).toBeVisible({ timeout: 30_000 });

    await collection.getByRole("button", { name: "Open Apollo", exact: true }).click();
    const panel = page.getByTestId("collection-record-panel");
    await expect(panel.getByRole("heading", { name: "Apollo" })).toBeVisible();
    // The panel shows the record's fields; its page body is on its own Page.
    await expect(panel).not.toContainText("Apollo needs a launch window.");
    await panel.getByRole("button", { name: "Open as page", exact: true }).click();

    await expect(fileModal.getByTestId("collection-page")).toHaveCount(0);
    await expect(fileModal.getByTestId("markdown-editor")).toContainText(
      "Apollo needs a launch window.",
      { timeout: 30_000 },
    );
    await page.screenshot({ path: info.outputPath("record-page.png") });
  });
});
