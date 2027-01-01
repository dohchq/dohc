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
  createCanvas,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  widgetMenu,
  canvasWidget as widget,
  type TempWorkspace,
} from "./helpers/workspace";

const launch = (workspace: TempWorkspace) => launchDesktopApp({ workspace });
const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
type View = "Table" | "Board" | "Calendar";

const tab = (page: Page, name: string) =>
  button(page.getByRole("navigation", { name: "Open canvases" }), name);

async function library(page: Page, view: View) {
  await button(page, "Add").click();
  const picker = page.getByRole("dialog", { name: "Add to canvas" });
  await button(picker, view).click();
  const fresh = button(picker, "New " + view.toLowerCase());
  await expect(fresh).toBeVisible();
  return picker;
}
async function createList(page: Page, view: View, name: string) {
  const picker = await library(page, view);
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
      await widgetMenu(list, "Fields and names");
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
    await widgetMenu(list, "Fields and names");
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
    await widgetMenu(reopened, "History");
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
    // Lifting a card shows the empty column without moving the one under the pointer.
    const lists = board.getByRole("list");
    const doing = board.getByRole("list", { name: "Doing" });
    const shown = await lists.count();
    const before = (await doing.boundingBox())!;
    await doing.getByText("Blue print").hover();
    await page.mouse.down();
    await page.mouse.move(before.x + before.width / 2, before.y + 30, { steps: 5 });
    await expect(lists).toHaveCount(shown + 1);
    const during = (await doing.boundingBox())!;
    expect(during.x).toBeCloseTo(before.x, 0);
    expect(during.width).toBeCloseTo(before.width, 0);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(lists).toHaveCount(shown);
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
    await widgetMenu(orders, "Calendar", "menuitemradio");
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
    await widgetMenu(table, "Also on");
    await expect(
      page.getByRole("menuitem", { name: firstTab + " · Calendar", exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: info.outputPath("also-on.png") });
    await page.getByRole("menuitem", { name: firstTab + " · Calendar", exact: true }).click();
    await expect(orders).toHaveAttribute("data-cv-active", "");
    await expect(orders.locator(".rbc-event")).toContainText("Red print");
    await button(page, "Back to " + secondTab).click();
    await expect(page.getByTestId("chats-lane-composer")).toHaveValue("Bring change");
    await expect(names.filter({ hasText: "Red print" })).toHaveCount(1);
    await widgetMenu(table, "Remove from canvas");
    await expect(table).toBeHidden();
    await button(page.getByTestId("workspace-shell-notice"), "Undo").click();
    await expect(names).toHaveCount(2);
    await widgetMenu(table, "Remove from canvas");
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
    await button(connections, secondTab + " · Board (settled)").click();
    await expect(page.getByLabel("Settled canvas", { exact: true })).toBeVisible();
    await expect(widget(page, "Orders")).toHaveAttribute("data-cv-active", "");
    await button(page, "Back to " + firstTab).click();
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
