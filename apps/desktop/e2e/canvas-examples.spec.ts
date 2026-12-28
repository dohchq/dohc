import { expect, test, type Locator } from "@playwright/test";
import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appFrame, runInApp } from "./helpers/appFrame";
import { editCell, fieldCells, fillNewRecordField } from "./helpers/dataCollection";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasFile,
  placeCanvasTable,
  waitForWorkspaceFile,
  widgetMenu,
} from "./helpers/workspace";

// Start with the folder a reader downloads. Only the desktop review should create the list.
async function tryExample(
  folder: string,
  firstApp: string,
  check: (desktop: LaunchedDesktopApp, title: string) => Promise<void>,
) {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await cp(resolve(desktopRoot, "../../examples", folder), join(workspace.rootPath, folder), {
      recursive: true,
    });
    await waitForWorkspaceFile(page, workspaceId, folder + "/" + firstApp + "/app.publish.json");
    const title = await createCanvas(page);
    await check(desktop, title);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
}

async function openApp({ app, page }: LaunchedDesktopApp, path: string, createsList = true) {
  const widget = await placeCanvasApp(page, path);
  await widgetMenu(widget, "App access");
  const dialog = page.getByTestId("app-publication-dialog");
  if (createsList) await expect(dialog.getByTestId("staged-app-collections")).toBeVisible();
  await dialog.getByRole("button", { name: "Approve and open", exact: true }).click();
  await expect(dialog).toBeHidden();
  const view = widget.getByTestId("app-view-webview");
  await expect(view).toBeVisible();
  return { view, ...appFrame(view, app) };
}

async function enterValue({ app }: LaunchedDesktopApp, view: Locator, value: string) {
  await expect.poll(() => runInApp(app, view, "!!document.querySelector('input')")).toBe(true);
  await runInApp(
    app,
    view,
    `{
    const field = document.querySelector("input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }`,
  );
}

test("@canvas-examples the reading shelf and the Books table edit one bookmark", async () => {
  await tryExample("my-corner", "shelf", async (desktop) => {
    const shelf = await openApp(desktop, "my-corner/shelf");
    await expect.poll(() => shelf.text(".bookmark strong")).toBe("84");
    const books = await placeCanvasTable(desktop.page, "Books", "Reading list");
    const pages = await fieldCells(books, "Page");
    await shelf.click(".bookmark");
    await enterValue(desktop, shelf.view, "96");
    await shelf.click("button[type=submit]");
    const cell = pages.filter({ hasText: /^96$/ });
    await expect(cell).toBeVisible();
    await editCell(books, cell, "112");
    await expect.poll(() => shelf.text(".bookmark strong")).toBe("112");
    await placeCanvasFile(desktop.page, "my-corner/Last boat home.md");
  });
});

test("@canvas-examples a fair sale appears in the original shop", async () => {
  await tryExample("little-shop", "counter", async (desktop, shop) => {
    const { app, page } = desktop;
    const shelf = await openApp(desktop, "little-shop/counter");
    await expect.poll(() => shelf.text(".count")).toContain("8 prints left");
    const sales = await placeCanvasTable(page, "Sales", "Little Shop");
    await createCanvas(page);
    const fair = await placeCanvasApp(page, "little-shop/counter");
    const counter = appFrame(fair.getByTestId("app-view-webview"), app);
    const last = 'button[aria-label="Sell one · Last Ferry"]';
    await expect.poll(() => counter.text(last)).toBe("Sell one");
    await counter.click(last);
    await expect.poll(() => counter.text(".receipt")).toContain("Sold Last Ferry");
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: shop, exact: true })
      .click();
    await expect.poll(() => shelf.text(".count")).toContain("7 prints left");
    await expect(await fieldCells(sales, "Status")).toHaveText(["Sold"]);
  });
});

test("@canvas-examples the invitation reserves an open seat beside the host's plan", async () => {
  await tryExample("family-supper", "host", async (desktop) => {
    const host = await openApp(desktop, "family-supper/host");
    await expect.poll(() => host.text('[aria-label="Seat 2, Open"]')).toBe("2");
    const list = await placeCanvasTable(desktop.page, "Guest list", "Supper guests");
    const guest = await openApp(desktop, "family-supper/guest", false);
    const plate = '[aria-label="Seat 2, Open"]';
    await expect.poll(() => guest.text(plate)).toBe("2");
    await guest.click(plate);
    await enterValue(desktop, guest.view, "Alex");
    await expect.poll(() => guest.text("button.primary")).toBe("Save me seat 2");
    await guest.click("button.primary");
    await expect.poll(() => guest.text(".receipt h2")).toBe("Seat 2 is yours!");
    await expect.poll(() => host.text('[aria-label="Seat 2, Alex"]')).toBe("Alex");
    await expect((await fieldCells(list, "Guest")).filter({ hasText: "Alex" })).toHaveCount(1);
  });
});

test("@canvas-examples changing a route keeps both bookings and can be undone", async () => {
  await tryExample("wayfarer", "app", async (desktop) => {
    const trip = await openApp(desktop, "wayfarer/app");
    const firstDay = 'nav[aria-label="Trip days"] button:first-child';
    await expect.poll(() => trip.text(firstDay)).toContain("Higashiyama");
    await trip.click(firstDay);
    const departure = () => trip.text(".timeline .visit:first-child time");
    await expect.poll(departure).toBe("09:00");
    await trip.click(".tools .rain + button");
    await expect.poll(() => trip.text(".comparison")).toContain("15 min late");
    await trip.click(".replan");
    await expect.poll(() => trip.text(".comparison")).toContain("2 booked times kept");
    await trip.click(".compare-actions .primary");
    await expect.poll(() => trip.text(".undo:enabled")).toContain("Undo");
    await expect.poll(departure).toBe("10:00");
    await trip.click(".undo");
    await expect.poll(departure).toBe("09:00");
  });
});

test("@canvas-examples a private follow-up stays off the ballot when a plan changes", async () => {
  await tryExample("shortlist", "host", async (desktop) => {
    const { page } = desktop;
    const host = await openApp(desktop, "shortlist/host");
    await expect.poll(() => host.text("button.primary")).toBe("Open ballot");
    const list = await placeCanvasTable(page, "Decisions", "Shortlist plans");
    const plan = (await fieldCells(list, "Plan")).filter({ hasText: "A rainy day in Kyoto" });
    await plan.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Add to canvas", exact: true }).click();
    const decision = page.getByTestId("canvas-record");
    const stage = decision.getByRole("group", { name: "Stage", exact: true });
    await expect(stage).toContainText("Draft");
    await fillNewRecordField(decision, "Private follow-up", "Pack the birthday present");
    await expect.poll(() => host.text("body")).toContain("Pack the birthday present");
    await host.click("button.primary");
    await expect(stage).toContainText("Open");
    const guest = await openApp(desktop, "shortlist/guest", false);
    await expect.poll(() => guest.text("body")).toContain("Nishiki Market");
    expect(await guest.text("body")).not.toContain("Pack the birthday present");
  });
});
