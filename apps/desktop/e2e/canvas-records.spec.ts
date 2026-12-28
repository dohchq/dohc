import { expect, test, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { createRecord, editCell, fieldCells, fillNewRecordField } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  placeCanvasTable,
  widgetMenu,
} from "./helpers/workspace";

const recordWidget = (page: Page) =>
  page
    .locator("[data-current-canvas] article[data-cv-id]")
    .filter({ has: page.getByTestId("canvas-record") });
const recordName = (page: Page) =>
  recordWidget(page).getByRole("group", { name: "Name", exact: true });

async function pin(cell: Locator) {
  const page = cell.page();
  await cell.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Record actions" })
    .getByRole("menuitem", { name: "Add to canvas", exact: true })
    .click();
  await expect(recordWidget(page)).toHaveAttribute("data-cv-active", "");
  await cameraStill(page);
}

async function fit(page: Page) {
  await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
  await cameraStill(page);
}

test("a pinned decision stays linked across restart, settlement and removal", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const evidence = "Canvas menu.png";
    await page.locator('[data-cv-tab][aria-current="page"]').click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "Share canvas…" })).toBeVisible();
    await menu.screenshot({ path: join(workspace.rootPath, evidence), animations: "disabled" });
    await page.keyboard.press("Escape");

    const title = "dohc design decisions";
    const other = "Keep Undo beside the change";
    const draft = "Where should Share go?";
    const decision = "Keep Share in the canvas menu";
    const revised = "Show Share beside the canvas name";
    const list = await createCanvasList(page, title);
    const names = await fieldCells(list, "Name");
    for (const name of [other, draft]) {
      await createRecord(list, name);
      await page.keyboard.press("Escape");
      await expect(names.filter({ hasText: name })).toHaveCount(1);
    }

    await pin(names.filter({ hasText: draft }));
    await expect(recordName(page)).toContainText(draft);
    await fillNewRecordField(page.getByTestId("canvas-record"), "Name", decision);
    await expect(names).toHaveText([other, decision]);

    // Opening the same row again must bring the original widget back into focus.
    const id = await recordWidget(page).getAttribute("data-cv-id");
    await recordWidget(page).getByRole("button", { name: "Open source list" }).click();
    await expect(list).toHaveAttribute("data-cv-active", "");
    await cameraStill(page);
    await pin(names.filter({ hasText: decision }));
    await expect(recordWidget(page)).toHaveCount(1);
    await expect(recordWidget(page)).toHaveAttribute("data-cv-id", id!);
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await desktop.close();
    desktop = null;

    desktop = await launchDesktopApp({ workspace });
    const reopened = desktop.page;
    await expect(recordName(reopened)).toContainText(decision);
    const source = canvasWidget(reopened, title);
    const rows = await fieldCells(source, "Name");
    await expect(rows).toHaveText([other, decision]);
    const screenshot = await placeCanvasFile(reopened, evidence);
    await expect(screenshot.locator("img")).toBeVisible();
    await fit(reopened);
    await editCell(source, rows.filter({ hasText: decision }), revised);
    await expect(recordName(reopened)).toContainText(revised);
    await expect(reopened.locator(".cv-saving")).toBeEmpty();
    await reopened.screenshot({ path: info.outputPath("live-record.png"), animations: "disabled" });

    // Take only the decision and its evidence into a private canvas.
    const canvas = await reopened.locator('[data-cv-tab][aria-current="page"]').innerText();
    for (const widget of [recordWidget(reopened), screenshot]) {
      await widget.locator(".cv-grip").click({ modifiers: ["Shift"] });
    }
    const gather = reopened.getByRole("button", { name: "New private canvas" });
    await expect(gather).toContainText("2 linked widgets");
    await gather.click();
    await expect(source).toHaveCount(0);
    await expect(recordName(reopened)).toContainText(revised);
    await expect(screenshot.locator("img")).toBeVisible();
    await expect(reopened.locator("[data-current-canvas] article[data-cv-id]")).toHaveCount(2);
    await fit(reopened);
    await widgetMenu(recordWidget(reopened), "Remove from canvas");
    await expect(recordWidget(reopened)).toHaveCount(0);

    // Settling the original doesn't take the record out of the Library.
    const firstTab = reopened
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: canvas, exact: true });
    await firstTab.click({ button: "right" });
    await reopened.getByRole("menuitem", { name: "Settle canvas" }).click();
    await expect(firstTab).toHaveCount(0);
    const next = await fieldCells(await placeCanvasTable(reopened, title), "Name");
    await expect(next).toHaveText([other, revised]);
    const row = next.filter({ hasText: revised });
    await pin(row);
    await expect(recordName(reopened)).toContainText(revised);
    await fit(reopened);
    await widgetMenu(recordWidget(reopened), "Remove from canvas");
    await expect(recordWidget(reopened)).toHaveCount(0);
    await expect(next).toHaveText([other, revised]);

    // A deleted decision must not be replaced by the other row on the settled canvas.
    await row.click({ button: "right" });
    await reopened.getByRole("menuitem", { name: "Delete record…" }).click();
    await reopened.getByRole("button", { name: "Delete record", exact: true }).click();
    await expect(next).toHaveText([other]);
    await reopened.getByRole("button", { name: "Workspace menu" }).click();
    await reopened.getByRole("menuitem", { name: "Settled canvases" }).click();
    await reopened.locator(".cv-option").getByRole("button", { name: canvas, exact: true }).click();
    await expect(screenshot.locator("img")).toBeVisible();
    await expect(reopened.getByText("This record is no longer in the list.")).toBeVisible();
    await expect(recordName(reopened)).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
