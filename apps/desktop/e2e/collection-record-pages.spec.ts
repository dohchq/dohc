import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const ADA = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const FILES = [
  {
    path: "People/collection.yaml",
    contents: "name: People\nfields:\n  title: {type: text}\n",
  },
  {
    path: "People/ada.md",
    contents: `---\nid: ${ADA}\ntitle: Ada\n---\nAda keeps the launch checklist.\n`,
  },
  {
    path: "Tasks/collection.yaml",
    contents: [
      "name: Tasks",
      "fields:",
      "  title: {type: text}",
      "  Owner: {type: relation, collection: People, many: false}",
      "views:",
      "  - name: Table",
      "    kind: table",
    ].join("\n"),
  },
  {
    path: "Tasks/apollo.md",
    contents: `---\ntitle: Apollo\nOwner: ${ADA}\n---\nApollo needs a launch window.\n`,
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

  test("a Relation chip opens the related record in another Collection as its Page", async ({}, info) => {
    test.setTimeout(140_000);
    const { page } = desktop!;
    const fileModal = await openHomeFile(page, "Tasks/collection.yaml");
    const collection = fileModal.getByTestId("collection-page");
    const grid = collection.getByRole("grid");
    await expect(grid).toBeVisible({ timeout: 30_000 });

    const chip = grid.getByRole("link", { name: "Ada", exact: true });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await chip.click();

    await expect(fileModal.getByTestId("markdown-editor")).toContainText(
      "Ada keeps the launch checklist.",
      { timeout: 30_000 },
    );
    await expect(fileModal.getByTestId("collection-page")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("related-record-page.png") });
  });
});
