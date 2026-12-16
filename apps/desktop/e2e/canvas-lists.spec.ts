import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  createRecord,
  editCell,
  fieldCells,
  fillNewRecordField,
  newRecordPanel,
} from "./helpers/dataCollection";
import {
  activeWorkspace,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  seedWorkspaceManifest,
  type TempWorkspace,
} from "./helpers/workspace";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";

const launch = (workspace: TempWorkspace) =>
  launchDesktopApp({ workspace, env: { DOHC_CANVAS_PREVIEW: "1" } });
const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const tabs = (page: Page) =>
  page.getByRole("navigation", { name: "Open canvases" }).getByRole("button");
const widget = (page: Page, name: string) => page.getByRole("article", { name, exact: true });
type View = "Table" | "Board" | "Calendar";

async function newCanvas(page: Page, index: number) {
  await button(page, "New canvas").click();
  const name = page.getByLabel("Canvas name");
  await name.or(tabs(page).nth(index)).waitFor();
  if (await name.isVisible()) {
    await name.fill(index === 0 ? "Shop" : "Print fair");
    await button(page, "Create").click();
  }
  await expect(tabs(page)).toHaveCount(index + 1);
  return (await tabs(page).and(page.locator('[aria-current="page"]')).innerText()).trim();
}
const tab = (page: Page, name: string) =>
  button(page.getByRole("navigation", { name: "Open canvases" }), name);

async function library(page: Page, view: View, unclaimed = false) {
  await button(page, "Add").click();
  const picker = page.getByRole("dialog", { name: "Add to canvas" });
  await button(picker, view).click();
  const keep = button(picker, "Use this computer");
  const fresh = button(picker, "New " + view.toLowerCase());
  if (unclaimed) {
    await expect(keep).toBeVisible();
    await expect(fresh).toBeHidden();
    await keep.click();
  }
  await expect(fresh).toBeVisible();
  return picker;
}
async function createList(page: Page, view: View, name: string, unclaimed = false) {
  const picker = await library(page, view, unclaimed);
  await button(picker, "New " + view.toLowerCase()).click();
  const input = picker.getByRole("textbox", { name: "Name", exact: true });
  await expect(input).toBeFocused();
  await input.fill(name);
  await page.screenshot({ path: test.info().outputPath(view + "-form.png") });
  await input.press("Enter");
  await expect(picker).toBeHidden();
  const list = widget(page, name);
  await expect(list).toBeVisible();
  return list;
}
async function place(page: Page, view: View, name: string) {
  const picker = await library(page, view);
  await button(picker, "Add " + name + ", table, " + name).click();
  await expect(picker).toBeHidden();
  return widget(page, name);
}
async function settings(
  list: Locator,
  name: string,
  role: "menuitem" | "menuitemradio" = "menuitem",
) {
  await button(list, "Widget settings").click();
  const item = list.page().getByRole(role, { name, exact: true });
  await expect(item).toBeEnabled();
  await item.click();
}
async function reviewField(page: Page, name: string) {
  const fields = page.getByRole("dialog", { name: "Fields and names" });
  await expect(fields.getByLabel("Name", { exact: true })).toHaveValue(name);
  await button(fields, "Review change").click();
  return page.getByRole("dialog", { name: "Review Collection change" });
}
async function approveField(page: Page, name: string) {
  const review = await reviewField(page, name);
  await review.getByLabel("I reviewed this change and its effect on existing data").check();
  await button(review, "Approve change").click();
  await expect(review).toBeHidden();
}
async function addCard(list: Locator, action: string, name: string) {
  await button(list, action).click();
  const panel = newRecordPanel(list);
  await fillNewRecordField(panel, "Name", name);
  await button(panel, "Create record").click();
  await expect(panel).toBeHidden();
  await expect(list.getByText(name, { exact: true }).first()).toBeVisible();
}

test("canvas lists share edits across canvases and keep the source after removal and restart", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch(workspace);
    let { page } = desktop;
    await page.getByLabel("Folder name").fill("Studio");
    await button(page, "Create home").click();
    const firstTab = await newCanvas(page, 0);
    const board = await createList(page, "Board", "Orders");
    await addCard(board, "New record in Doing", "Blue print");
    const root = await page.evaluate(
      async () => (await window.dohcDesktop!.getWorkspaceRegistry()).workspaces[0]!.rootPath,
    );
    const source = join(root, "Orders", "dataset.json");
    const original = JSON.parse(await readFile(source, "utf8")).datasetId;
    expect(original).toEqual(expect.any(String));
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;
    desktop = await launch(workspace);
    page = desktop.page;
    const orders = widget(page, "Orders");
    await expect(orders.getByRole("list", { name: "Doing" })).toContainText("Blue print");
    await settings(orders, "Calendar", "menuitemradio");
    await button(orders, "Add a date field").click();
    await button(await reviewField(page, "Date"), "Discard review").click();
    await button(orders, "Add a date field").click();
    await approveField(page, "Date");
    await expect(orders.locator(".rbc-month-view")).toBeVisible();
    await place(page, "Calendar", "Orders");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await expect(orders).toHaveCount(1);
    await addCard(orders, "New record", "Green print");
    await expect(orders.locator(".rbc-event")).toContainText("Green print");
    const secondTab = await newCanvas(page, 1);
    const table = await place(page, "Table", "Orders");
    const names = await fieldCells(table, "Name");
    await expect(names).toHaveCount(2);
    await editCell(table, names.filter({ hasText: "Green print" }), "Proof");
    await button(table, "Undo last edit").click();
    await expect(names.filter({ hasText: "Green print" })).toHaveCount(1);
    await editCell(table, names.filter({ hasText: "Green print" }), "Red print");
    await expect(button(table, "Undo last edit")).toBeEnabled();
    await tab(page, firstTab).click();
    await expect(orders.locator(".rbc-event")).toContainText("Red print");
    await tab(page, secondTab).click();
    await expect(names.filter({ hasText: "Red print" })).toHaveCount(1);
    await settings(table, "Remove from canvas");
    await expect(table).toBeHidden();
    await button(page.getByTestId("workspace-shell-notice"), "Undo").click();
    await expect(names).toHaveCount(2);
    await settings(table, "Remove from canvas");
    await expect(table).toBeHidden();
    const placed = await place(page, "Board", "Orders");
    await expect(placed.getByRole("list", { name: "Doing" })).toContainText("Blue print");
    await expect(placed).toContainText("Red print");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await page.screenshot({ path: info.outputPath("board.png") });
    await desktop.close();
    desktop = null;
    desktop = await launch(workspace);
    page = desktop.page;
    await expect(widget(page, "Orders").getByRole("list", { name: "Doing" })).toContainText(
      "Blue print",
    );
    await tab(page, firstTab).click();
    await expect(widget(page, "Orders").locator(".rbc-event")).toContainText("Red print");
    expect(JSON.parse(await readFile(source, "utf8")).datasetId).toBe(original);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("canvas lists add Status to a calendar and reuse a CLI list in an attached folder", async ({}, info) => {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    // An existing workspace with no recorded holder needs explicit storage consent.
    await seedWorkspaceManifest(workspace, crypto.randomUUID());
    desktop = await launch(workspace);
    const { page } = desktop;
    await button(page, "Open an existing folder").click();
    await newCanvas(page, 0);
    const calendar = await createList(page, "Calendar", "Deliveries", true);
    await expect(calendar.locator(".rbc-month-view")).toBeVisible();
    await settings(calendar, "Fields and names");
    await button(page, "+ Status").click();
    await expect(page.getByLabel("Options", { exact: true })).toHaveValue("To do, Doing, Done");
    await approveField(page, "Status");
    await settings(calendar, "Board", "menuitemradio");
    await addCard(calendar, "New record in To do", "Pack envelopes");
    await settings(calendar, "Table", "menuitemradio");
    await expect(await fieldCells(calendar, "Status")).toHaveText(["To do"]);
    const { workspaceId } = await activeWorkspace(page, workspace.rootPath);
    await waitForCliEndpoint(workspace.homeDir);
    await runDohcCli(workspace, [
      "dataset",
      "create",
      JSON.stringify({
        workspaceId,
        definition: {
          formatVersion: 2,
          name: "Supplies",
          schemaPath: "Supplies/schema.sql",
          operationsPath: "Supplies/operations.js",
          tables: [
            {
              name: "Supplies",
              sqlName: "supplies",
              primaryKey: "id",
              fields: [
                { sqlColumn: "id", type: "text", generated: "record-id" },
                { sqlColumn: "name", name: "Name", type: "text" },
              ],
            },
          ],
          operations: [
            { name: "listSupplies", table: "supplies", kind: "read", fields: ["id", "name"] },
            { name: "addSupply", table: "supplies", kind: "create", fields: ["name"] },
          ],
        },
      }),
      "--as-agent",
    ]);
    await newCanvas(page, 1);
    const supplies = await place(page, "Table", "Supplies");
    await createRecord(supplies, "Paper");
    await page.keyboard.press("Escape");
    await expect(await fieldCells(supplies, "Name")).toHaveText(["Paper"]);
    const picker = await library(page, "Table");
    await page.screenshot({ path: info.outputPath("library.png") });
    await button(picker, "New table").click();
    const input = picker.getByRole("textbox", { name: "Name", exact: true });
    await input.fill("Supplies");
    await input.press("Enter");
    await expect(picker.getByRole("alert")).toContainText("already in this home");
    await input.fill("Customers");
    await input.press("Enter");
    await expect(widget(page, "Customers").getByRole("grid")).toBeVisible();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
