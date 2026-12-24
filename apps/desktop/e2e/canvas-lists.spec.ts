import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile, rm } from "node:fs/promises";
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
  cameraStill,
  createCanvas,
  activeWorkspace,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  seedWorkspaceManifest,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";

const launch = (workspace: TempWorkspace) => launchDesktopApp({ workspace });
const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const widget = (page: Page, name: string) => page.getByRole("article", { name, exact: true });
type View = "Table" | "Board" | "Calendar";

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
  const menu = list.page().getByRole("menu", { name: "Widget settings", exact: true });
  const item = menu.getByRole(role, { name, exact: true });
  const more = menu.getByRole("menuitem", { name: "More", exact: true });
  await expect(item.or(more).first()).toBeVisible();
  if (!(await item.isVisible())) await more.click();
  await expect(item).toBeEnabled();
  await item.click();
}
async function addField(page: Page, name: string) {
  const fields = page.getByRole("dialog", { name: "Fields and names" });
  await expect(fields.getByLabel("Name", { exact: true })).toHaveValue(name);
  await button(fields, "Add field").click();
  await expect(fields).toBeHidden();
}
async function addCard(list: Locator, action: string, name: string) {
  await button(list, action).click();
  if (action !== "New record") {
    const input = list.getByRole("textbox", { name: "Card name" });
    await expect(input).toBeFocused();
    await input.fill(name);
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await input.press("Escape");
    await expect(list.getByText(name, { exact: true }).first()).toBeVisible();
    return;
  }
  const panel = newRecordPanel(list);
  await fillNewRecordField(panel, "Name", name);
  await button(panel, "Create record").click();
  await expect(panel).toBeHidden();
  await expect(list.getByText(name, { exact: true }).first()).toBeVisible();
}

test("History restores a removed field and keeps later records across restarts", async ({}, info) => {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch(workspace);
    let { page } = desktop;
    await button(page, "Create folder and canvas").click();
    const list = await createList(page, "Table", "Orders");
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    for (const name of ["Price", "Delivery"]) {
      await settings(list, "Fields and names");
      await fields.getByLabel("Name", { exact: true }).fill(name);
      await addField(page, name);
      await fieldCells(list, name);
    }
    for (const name of ["Coffee", "Juice"]) {
      await createRecord(list, name);
      await page.keyboard.press("Escape");
      await expect((await fieldCells(list, "Name")).filter({ hasText: name })).toHaveCount(1);
    }
    await editCell(list, (await fieldCells(list, "Price")).first(), "10");
    const deliveries = await fieldCells(list, "Delivery");
    await editCell(list, deliveries.first(), "Friday");
    await editCell(list, deliveries.last(), "Monday");
    await expect(deliveries).toHaveText(["Friday", "Monday"]);
    await settings(list, "Fields and names");
    await fields.getByLabel("Change", { exact: true }).selectOption("removeField");
    await fields.getByLabel("Field", { exact: true }).selectOption({ label: "Delivery" });
    await button(fields, "Remove field").click();
    const remove = page.getByRole("dialog", { name: "Review list change" });
    await remove.getByRole("checkbox").check();
    await button(remove, "Approve change").click();
    await expect(remove).toBeHidden();
    await expect(list.getByRole("columnheader").filter({ hasText: "Delivery" })).toHaveCount(0);
    await editCell(list, (await fieldCells(list, "Price")).first(), "12");
    await createRecord(list, "Tea");
    await page.keyboard.press("Escape");
    const names = await fieldCells(list, "Name");
    await expect(names).toHaveText(["Coffee", "Juice", "Tea"]);
    await names.nth(1).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete record…" }).click();
    await button(page, "Delete record").click();
    await expect(names).toHaveText(["Coffee", "Tea"]);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = await launch(workspace);
    page = desktop.page;
    const reopened = widget(page, "Orders");
    await expect((await fieldCells(reopened, "Price")).first()).toHaveText("12");
    await settings(reopened, "History");
    const history = page.getByTestId("collection-history-panel");
    const removal = history
      .locator("details")
      .filter({ has: page.locator("summary", { hasText: "Fields and rules" }) })
      .first();
    await removal.locator("summary").first().click();
    await button(removal, "Compare change").click();
    await expect(button(removal, "Review reversal")).toBeVisible();
    await page.screenshot({ path: info.outputPath("history.png"), animations: "disabled" });
    await button(removal, "Review reversal").click();
    const review = page.getByRole("dialog", { name: "Restore Delivery" });
    await expect(review.getByRole("row").filter({ hasText: "Coffee" })).toContainText("Friday");
    await expect(review.getByRole("row").filter({ hasText: "Tea" })).toContainText("Empty");
    await expect(review).not.toContainText("Monday");
    await page.screenshot({ path: info.outputPath("restore.png"), animations: "disabled" });
    await button(review, "Restore Delivery").click();
    await expect(review).toBeHidden();
    await expect((await fieldCells(reopened, "Delivery")).first()).toHaveText("Friday");
    await desktop.close();
    desktop = await launch(workspace);
    const result = widget(desktop.page, "Orders");
    await expect(await fieldCells(result, "Name")).toHaveText(["Coffee", "Tea"]);
    await expect((await fieldCells(result, "Price")).first()).toHaveText("12");
    await expect(await fieldCells(result, "Delivery")).toHaveText(["Friday", ""]);
    await desktop.page.screenshot({ path: info.outputPath("result.png"), animations: "disabled" });
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("canvas lists share edits across canvases and keep the source after removal and restart", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch(workspace);
    let { page } = desktop;
    await button(page, "Create folder and canvas").click();
    await page.locator(".cv-welcome").getByRole("button", { name: "Room" }).click();
    await expect(page.getByTestId("chats-lane-composer")).toBeFocused();
    await expect(page.locator(".cv-tabs button")).toHaveCount(1);
    const firstTab = (await page.locator("[data-current-canvas]").getAttribute("aria-label"))!;
    await page.getByTestId("chats-lane-composer").fill("Pack the display");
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
    await expect(orders.locator(".rbc-month-view")).toBeVisible();
    const dateAdded = page
      .getByTestId("workspace-shell-notice")
      .filter({ hasText: "Added Date to Orders" });
    await button(dateAdded, "Undo").click();
    await button(orders, "Add a date field").click();
    await expect(orders.locator(".rbc-month-view")).toBeVisible();
    await place(page, "Calendar", "Orders");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await expect(orders).toHaveCount(1);
    await addCard(orders, "New record", "Green print");
    await expect(orders.locator(".rbc-event")).toContainText("Green print");
    const secondTab = await createCanvas(page);
    await expect(page.getByTestId("chats-lane-composer")).toHaveValue("");
    await page.getByTestId("chats-lane-composer").fill("Bring change");
    // The previous canvas stays warm. Its list has no History link here.
    await button(page, "History").click();
    const changes = page.getByRole("region", { name: "Canvas changes" });
    await expect(changes).toContainText(/Layout saved|No saved changes yet/);
    await expect(changes.getByText("Orders")).toHaveCount(0);
    await page.keyboard.press("Escape");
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
    await tab(page, firstTab).click();
    await button(page, "Show connections").click();
    await expect(page.getByText("No app or data connections found on this canvas.")).toBeVisible();
    await page.keyboard.press("Escape");
    await tab(page, secondTab).click();
    const placed = await place(page, "Board", "Orders");
    await expect(placed.getByRole("list", { name: "Doing" })).toContainText("Blue print");
    await expect(placed).toContainText("Red print");
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await page.screenshot({ path: info.outputPath("board.png") });
    await tab(page, secondTab).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Settle canvas" }).click();
    await expect(page.getByTestId("chats-lane-composer")).toHaveValue("Pack the display");
    await desktop.close();
    desktop = null;
    desktop = await launch(workspace);
    page = desktop.page;
    await expect(widget(page, "Orders").locator(".rbc-event")).toContainText("Red print");
    await button(page, "Show connections").click();
    const connections = page.getByRole("dialog", { name: "Connections" });
    await expect(connections.getByText("Also on")).toHaveCount(1);
    await expect(connections.getByText("Orders", { exact: true })).toBeVisible();
    await expect(connections.getByText(secondTab + " (settled)")).toBeVisible();
    await page.keyboard.press("Escape");
    await button(page, "Workspace menu").click();
    await page.getByRole("menuitem", { name: "Settled canvases" }).click();
    await button(page.locator(".cv-option"), secondTab).click();
    await expect(page.getByTestId("chats-lane-composer")).toHaveValue("Bring change");
    await expect(widget(page, "Orders").getByRole("list", { name: "Doing" })).toContainText(
      "Blue print",
    );
    await tab(page, firstTab).click();
    await expect(widget(page, "Orders").locator(".rbc-event")).toContainText("Red print");
    await button(page, "History").click();
    const openOrders = page
      .getByRole("region", { name: "Canvas changes" })
      .getByRole("button", { name: /Orders.*All changes to this list/ });
    await expect(openOrders).toBeVisible();
    await page
      .getByRole("dialog", { name: "History" })
      .screenshot({ path: info.outputPath("list-links.png") });
    await openOrders.click();
    const panel = widget(page, "Orders").getByTestId("collection-history-panel");
    await expect(panel.locator("summary").first()).toContainText("Edited Name");
    await panel.screenshot({ path: info.outputPath("list-history.png") });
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
    await createCanvas(page);
    const calendar = await createList(page, "Calendar", "Deliveries", true);
    await expect(calendar.locator(".rbc-month-view")).toBeVisible();
    await settings(calendar, "Fields and names");
    await button(page, "+ Status").click();
    await expect(page.getByLabel("Options", { exact: true })).toHaveValue("To do, Doing, Done");
    await addField(page, "Status");
    await settings(calendar, "Board", "menuitemradio");
    await addCard(calendar, "New record in To do", "Pack envelopes");
    await settings(calendar, "Table", "menuitemradio");
    await expect(await fieldCells(calendar, "Status")).toHaveText(["To do"]);
    // Direct-apply lossless select option editing (including a comma) without a second modal.
    await settings(calendar, "Fields and names");
    let fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Change", { exact: true }).selectOption("changeField");
    await fields.getByLabel("Field", { exact: true }).selectOption({ label: "Status" });
    await button(fields, "+ Add option").click();
    await fields.getByLabel("Option 4", { exact: true }).fill("Wait, hold");
    await button(fields, "Save changes").click();
    await expect(fields).toBeHidden();
    // An unused field comes straight back with Undo. A saved value requires review.
    await settings(calendar, "Fields and names");
    fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Name", { exact: true }).fill("Temp");
    await addField(page, "Temp");
    await expect(calendar.getByRole("columnheader").filter({ hasText: "Temp" })).toBeVisible();
    await settings(calendar, "Fields and names");
    fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Change", { exact: true }).selectOption("removeField");
    await fields.getByLabel("Field", { exact: true }).selectOption({ label: "Temp" });
    await button(fields, "Remove field").click();
    const temp = calendar.getByRole("columnheader").filter({ hasText: "Temp" });
    await expect(temp).toHaveCount(0);
    const removal = page.getByTestId("workspace-shell-notice").filter({ hasText: "Removed Temp" });
    await button(removal, "Undo").click();
    await expect(temp).toBeVisible();
    await editCell(calendar, (await fieldCells(calendar, "Temp")).first(), "Keep this");
    await expect(await fieldCells(calendar, "Temp")).toHaveText(["Keep this"]);
    await settings(calendar, "Fields and names");
    await fields.getByLabel("Change", { exact: true }).selectOption("removeField");
    await fields.getByLabel("Field", { exact: true }).selectOption({ label: "Temp" });
    await button(fields, "Remove field").click();
    const removeReview = page.getByRole("dialog", { name: "Review list change" });
    await removeReview.getByLabel("I reviewed this change and its effect on existing data").check();
    await button(removeReview, "Approve change").click();
    await expect(removeReview).toBeHidden();
    await expect(calendar.getByRole("columnheader").filter({ hasText: "Temp" })).toHaveCount(0);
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
    await createCanvas(page);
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
    await expect(picker.getByRole("alert")).toContainText("already exists");
    await input.fill("Customers");
    await input.press("Enter");
    await expect(widget(page, "Customers").getByRole("grid")).toBeVisible();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("canvas lists all load after reopening a canvas with twelve lists", async ({}, info) => {
  test.setTimeout(240_000);
  // Three times as many lists as dohc runs Collection workers at once, so loads wait their turn.
  const names = Array.from({ length: 12 }, (_, index) => `List ${index + 1}`);
  async function allLoad(page: Page) {
    for (const name of names) {
      const list = widget(page, name);
      await expect(list.getByRole("grid").or(button(list, "Try again")).first()).toBeVisible();
    }
    await expect(page.getByText(/^dohc could not load /)).toHaveCount(0);
    await expect(page.getByText(/busy with other Collection work/)).toHaveCount(0);
    for (const name of names) await expect(widget(page, name).getByRole("grid")).toBeVisible();
  }
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch(workspace);
    let { page } = desktop;
    await button(page, "Create folder and canvas").click();
    for (const name of names) await createList(page, "Table", name);
    await allLoad(page);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;
    desktop = await launch(workspace);
    page = desktop.page;
    await allLoad(page);
    await page.screenshot({ path: info.outputPath("reopened.png") });
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("canvas Undo brings back a removed table beside another table of the same list, and an unavailable list keeps its widget", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch(workspace);
    let { page } = desktop;
    await button(page, "Create folder and canvas").click();
    const searched = await createList(page, "Table", "Stock");
    await createRecord(searched, "Blue shirt");
    await page.keyboard.press("Escape");
    await createRecord(searched, "Red shirt");
    await page.keyboard.press("Escape");
    const names = await fieldCells(searched, "Name");
    await expect(names).toHaveText(["Blue shirt", "Red shirt"]);
    await settings(searched, "Search and filter");
    // Each pause sends the search, so later letters are typed while it reads.
    const search = searched.getByRole("searchbox", { name: "Search records" });
    await search.pressSequentially("Blue", { delay: 210 });
    await expect(search).toHaveValue("Blue");
    await expect(names).toHaveText(["Blue shirt"]);

    // The same list added as a board, then switched to a table, has no saved search.
    await place(page, "Board", "Stock");
    const stock = widget(page, "Stock");
    await expect(stock).toHaveCount(2);
    // A board saves the field it groups by when it opens. That isn't a change that keeps Undo from it.
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await stock.nth(1).locator(".cv-grip").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(stock).toHaveCount(1);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
    await expect(stock).toHaveCount(2);
    await settings(stock.nth(1), "Table", "menuitemradio");
    await expect(await fieldCells(stock.nth(1), "Name")).toHaveText(["Blue shirt", "Red shirt"]);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    // Compare the two tables from the same view even when Undo pans to the restored one.
    await button(page, "Fit to canvas").click();
    await expect(stock.nth(0)).toBeInViewport({ ratio: 1 });
    await cameraStill(page);
    const before = await stock.nth(0).boundingBox();

    await settings(stock.nth(0), "Remove from canvas");
    await expect(stock).toHaveCount(1);
    await button(page.getByTestId("workspace-shell-notice"), "Undo").click();
    await expect(stock).toHaveCount(2);
    const restored = stock.filter({ has: button(page, "Remove “Blue”") });
    await expect(restored).toHaveCount(1);
    await expect(await fieldCells(restored, "Name")).toHaveText(["Blue shirt"]);
    await button(page, "Fit to canvas").click();
    await expect.poll(() => restored.boundingBox()).toEqual(before);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await page.screenshot({ path: info.outputPath("undo.png") });

    // A widget whose list is gone stays in place as unavailable, with no size to reset to.
    const root = await page.evaluate(
      async () => (await window.dohcDesktop!.getWorkspaceRegistry()).workspaces[0]!.rootPath,
    );
    await desktop.close();
    desktop = null;
    await rm(join(root, "Stock"), { recursive: true });
    desktop = await launch(workspace);
    page = desktop.page;
    const gone = page.locator('[data-cv-kind="unavailable"]');
    await expect(gone).toHaveCount(2, { timeout: 15_000 });
    await expect(gone.first()).toContainText("This item is unavailable.");
    await button(gone.first(), "Widget settings").click();
    await expect(page.getByRole("menuitem", { name: "Remove from canvas" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Reset size" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("unavailable.png") });
    await page.getByRole("menuitem", { name: "Remove from canvas" }).click();
    await expect(gone).toHaveCount(1);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

// The canvas plane is transformed, so a fixed list placed in window
// coordinates would land as far from its trigger as the widget is from the
// plane's corner. Each menu and popover opens beside what opened it.
test("canvas widget menus and popovers open beside their trigger after panning and zooming", async ({}, info) => {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    desktop = await launch(workspace);
    const { page } = desktop;
    await writeWorkspaceFiles(workspace, [
      { path: "proof.md", contents: "# Notes\n\nOriginal.\n" },
    ]);
    await button(page, "Open an existing folder").click();
    await createCanvas(page);
    const list = await createList(page, "Table", "Orders");
    await createRecord(list, "Blue print");
    await page.keyboard.press("Escape");
    const names = await fieldCells(list, "Name");
    await expect(names).toHaveText(["Blue print"]);
    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    type Box = { x: number; y: number; width: number; height: number };
    const boxOf = async (locator: Locator): Promise<Box> => {
      await expect(locator).toBeVisible();
      await cameraStill(page);
      const box = await locator.boundingBox();
      if (!box) throw new Error("no box");
      return box;
    };
    // On screen, and touching the trigger's top or bottom edge within the menu gap.
    const beside = async (opened: Locator, trigger: Box, shot: string) => {
      await expect(opened).toBeVisible();
      // Measure where it settles, not the first frame of its entrance.
      await expect
        .poll(() =>
          opened.evaluate(
            (el) =>
              el.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length,
          ),
        )
        .toBe(0);
      const box = await boxOf(opened);
      await page.screenshot({ path: info.outputPath(shot + ".png") });
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      expect(box.x + box.width).toBeGreaterThanOrEqual(trigger.x - 8);
      expect(box.x).toBeLessThanOrEqual(trigger.x + trigger.width + 8);
      const gap = Math.min(
        Math.abs(box.y - (trigger.y + trigger.height)),
        Math.abs(box.y + box.height - trigger.y),
      );
      expect(gap).toBeLessThanOrEqual(8);
    };
    const checkAll = async (step: string) => {
      const cell = await boxOf(names.first());
      const at = { x: cell.x + 12, y: cell.y + cell.height / 2, width: 0, height: 0 };
      await page.mouse.click(at.x, at.y, { button: "right" });
      const records = page.getByRole("menu", { name: "Record actions" });
      await beside(records, at, step + "-record-actions");
      await page.keyboard.press("Escape");
      await expect(records).toBeHidden();

      const manage = button(list, "Widget settings");
      const manageBox = await boxOf(manage);
      await manage.click();
      await beside(
        page.getByRole("menu", { name: "Widget settings" }),
        manageBox,
        step + "-manage",
      );
      await page.keyboard.press("Escape");

      const filter = button(list, "Filter");
      const filterBox = await boxOf(filter);
      await filter.click();
      const filtering = page.getByRole("dialog", { name: "Filter records" });
      await beside(filtering, filterBox, step + "-filter");
      await page.keyboard.press("Escape");
      await expect(filtering).toBeHidden();

      await button(list, "Options for Name").click();
      await page.getByRole("menuitem", { name: "Filter by this field…" }).click();
      const header = await boxOf(list.getByRole("columnheader").filter({ hasText: "Name" }));
      await beside(filtering, header, step + "-filter-field");
      await page.keyboard.press("Escape");
      await expect(filtering).toBeHidden();
    };

    // Away from where the plane starts: a pan, then a zoom out.
    // Pan from bare canvas: no widget may take the wheel.
    const bare = await page.evaluate(() => {
      for (let y = window.innerHeight - 160; y > 120; y -= 16)
        for (let x = 40; x < window.innerWidth - 40; x += 16)
          if (document.elementFromPoint(x, y)?.matches(".cv-stage, .cv-plane")) return { x, y };
      return null;
    });
    if (!bare) throw new Error("no bare canvas to pan from");
    const before = await boxOf(list);
    await page.mouse.move(bare.x, bare.y);
    await page.mouse.wheel(-40, -30);
    await expect.poll(async () => (await list.boundingBox())?.x).not.toBe(before.x);
    await settings(list, "Search and filter");
    await checkAll("panned");
    await button(page, "Zoom out").click();
    await expect(page.locator(".cv-plane")).not.toHaveAttribute("style", /scale\(1\)/);
    await checkAll("zoomed");

    // The editor's own popovers place themselves at the caret.
    await button(page, "Add").click();
    await page.getByLabel("Search library").fill("proof.md");
    await page.getByRole("button", { name: /^Add proof\.md, file/ }).click();
    const editor = page.getByTestId("markdown-editor");
    await editor.getByText("Original.").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    const caret = await page.evaluate(() => {
      const box = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      return { x: box.x, y: box.y, width: 1, height: box.height };
    });
    await beside(page.locator(".dohc-slash-menu"), caret, "slash-menu");
    await page.keyboard.press("Escape");
    await expect(page.locator(".dohc-slash-menu")).toBeHidden();
    await page.keyboard.press("Backspace");
    await page.keyboard.type("[[pro");
    const linkCaret = await page.evaluate(() => {
      const box = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      return { x: box.x, y: box.y, width: 1, height: box.height };
    });
    const picker = page.locator(".dohc-wikilink-picker");
    await beside(picker, linkCaret, "link-picker");
    // A dialog drawn over the canvas covers the editor's popovers too.
    await button(page, "Add").click();
    await expect(page.getByLabel("Search library")).toBeVisible();
    await expect(picker).toBeHidden();
    // One Escape closes the dialog, and the picker comes back at the caret.
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("Search library")).toBeHidden();
    await expect(picker).toBeVisible();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("Connections includes a reused app even when its new widget is paused", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const apps = Array.from({ length: 8 }, (_, i) => "tally" + i);
    await writeWorkspaceFiles(
      workspace,
      apps.flatMap((name) => [
        { path: name + "/main.ts", contents: 'document.body.textContent = "0";' },
        {
          path: name + "/app.publish.json",
          contents: JSON.stringify({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
        },
      ]),
    );
    desktop = await launch(workspace);
    const { page } = desktop;
    await button(page, "Open an existing folder").click();
    const shop = await createCanvas(page);
    const limit = await page.evaluate(() => window.dohcDesktop!.keptAppViews);
    const placeApp = async (name: string) => {
      await button(page, "Add").click();
      await page.getByLabel("Search library").fill(name);
      await page.getByRole("button", { name: new RegExp(`^Add .+, app, ${name}$`) }).click();
    };
    for (const app of apps.slice(0, limit)) await placeApp(app);
    await expect(page.locator('[data-cv-kind="app"]')).toHaveCount(limit);
    await createCanvas(page);
    await placeApp("tally0");
    await expect(page.getByText("App paused")).toBeVisible();
    await button(page, "Show connections").click();
    const panel = page.getByRole("dialog", { name: "Connections" });
    await expect(panel.getByText("Also on")).toHaveCount(1);
    await expect(panel.getByText(shop, { exact: true })).toBeVisible();
    await expect(panel).toContainText(/tally0/i);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
