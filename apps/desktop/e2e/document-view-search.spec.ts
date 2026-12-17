import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const SCHEMA = [
  "name: Tasks",
  "fields:",
  "  title: {type: text}",
  "  Status: {type: select, options: [Todo, Doing]}",
  "  Notes: {type: text}",
  "views:",
  "  - name: Lanes",
  "    kind: board",
  "  - name: By status",
  "    kind: board",
  "    groupBy: Status",
].join("\n");

test("a Document page searches names and text ignoring case, and shows a Board without its field as a table", async ({}, info) => {
  test.setTimeout(140_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Tasks/collection.yaml", contents: SCHEMA },
      {
        path: "Tasks/apollo.md",
        contents: "---\ntitle: Apollo\nStatus: Todo\nNotes: Launch window opens\n---\n",
      },
      { path: "Tasks/zephyr.md", contents: "---\ntitle: Zephyr\nStatus: Doing\n---\n" },
      { path: "Tasks/gamma.md", contents: "---\nname: Gamma Notes\nStatus: Todo\n---\n" },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await openHomeFile(page, "Tasks/collection.yaml");
    const collection = page.getByTestId("collection-page");
    await expect(collection).toBeVisible({ timeout: 30_000 });

    // The saved Board "Lanes" names no grouping field, so it shows the records as a table, as the phone lists them.
    const table = collection.getByRole("grid");
    await expect(table).toBeVisible({ timeout: 30_000 });
    await expect(collection.locator('section[aria-label="Todo"]')).toHaveCount(0);
    await expect(table.getByText("Apollo", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("board-without-field-as-table.png") });

    // Search finds text in another field, ignoring capitalization.
    const search = collection.getByRole("searchbox", { name: "Search records" });
    await search.fill("WINDOW");
    await search.press("Enter");
    await expect(table.getByText("Zephyr", { exact: true })).toBeHidden();
    await expect(table.getByText("Apollo", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("search-ignores-case.png") });

    // It finds a record by its name even when the schema does not declare the name field.
    await search.fill("gamma notes");
    await search.press("Enter");
    await expect(collection.getByText("1 record", { exact: true })).toBeVisible();
    await expect(table.getByText("Apollo", { exact: true })).toBeHidden();
    await expect(table.getByText("Zephyr", { exact: true })).toBeHidden();

    await search.fill("nothing here");
    await search.press("Enter");
    await expect(collection.getByText("No records match your search.")).toBeVisible();

    // The Board with a grouping field still groups.
    await collection
      .getByTestId("collection-view-switcher")
      .getByRole("button", { name: "By status" })
      .click();
    await expect(collection.locator('section[aria-label="Todo"]')).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: info.outputPath("board-with-field.png") });
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
