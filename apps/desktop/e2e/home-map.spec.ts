import { expect, test } from "@playwright/test";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  placeCanvasTable,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@home-map five canvases, one List, two views and a way back", async ({}, info) => {
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      { path: "Ink colours.md", contents: "# Ink colours\n\nOchre and indigo." },
      { path: "Floor plan.md", contents: "# Floor plan\n\nPrints by the door." },
      { path: "Last year.md", contents: "# Last year\n\nPack more string." },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const tabs = page.getByRole("navigation", { name: "Open canvases" });
    const tab = (name: string) => tabs.getByRole("button", { name, exact: true });
    const current = page.locator("[data-current-canvas]");
    const create = async (name: string, paper: string) => {
      await tab(await createCanvas(page)).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(name);
      await page.keyboard.press("Enter");
      await expect(tab(name)).toBeVisible();
      await button("Canvas style").click();
      await button(paper).click();
    };

    await create("Print shop", "Mint");
    await createCanvasList(page, "Orders", "Board");
    await placeCanvasFile(page, "Ink colours.md");
    await create("Last market", "Dusk");
    await placeCanvasFile(page, "Last year.md");
    await create("Stall", "Lakeside");
    await placeCanvasFile(page, "Floor plan.md");
    await placeCanvasFile(page, "Ink colours.md");
    await tab("Last market").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Settle canvas" }).click();
    await expect(tab("Last market")).toHaveCount(0);
    await button("New canvas").click();
    await expect(current.locator(".cv-welcome")).toBeVisible();
    const empty = (await current.getAttribute("aria-label"))!;
    await create("Dispatch", "Paper");
    await placeCanvasTable(page, "Orders");
    await button("Zoom out").click();
    await cameraStill(page);
    const camera = () =>
      current.locator(".cv-plane").evaluate((el) => getComputedStyle(el).transform);
    const before = await camera();
    const map = page.getByRole("dialog", { name: "Home map", exact: true });
    await button("Home map").click();
    await expect(map.getByRole("region")).toHaveCount(5);
    await expect(map.locator("[data-map-stop]")).toHaveCount(2);
    await expect(map.locator(".hm-route path").first()).toHaveAttribute("d", /C/);
    await expect(button("Open canvas " + empty)).toBeVisible();
    await expect(map.getByText("Settled", { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        map
          .locator("[data-map-stop] span")
          .evaluateAll(
            (labels) =>
              labels.filter(
                (el) =>
                  el.clientWidth > 0 &&
                  el.scrollWidth <= el.clientWidth &&
                  parseFloat(getComputedStyle(el).fontSize) >= 12,
              ).length,
          ),
      )
      .toBe(2);
    await map.screenshot({ path: info.outputPath("home-map.png"), animations: "disabled" });
    await map.hover();
    await page.mouse.wheel(0, 120);
    await page.keyboard.press("Escape");
    await expect(map).toBeHidden();
    expect(await camera()).toBe(before);

    // Neither end shares a widget. Follow Orders through Print shop to the
    // note it shares with Stall, then land on that exact copy of the note.
    await button("Home map").click();
    await button("Show route to Stall").click();
    await expect(map.getByRole("region")).toHaveCount(3);
    await expect(map.locator("[data-map-stop]")).toHaveCount(4);
    await expect(button("Open Orders · Table on Dispatch")).toBeVisible();
    await expect(button("Open Ink colours on Print shop")).toBeVisible();
    await map.screenshot({ path: info.outputPath("home-route.png"), animations: "disabled" });
    await button("Jump to Ink colours on Stall").click();
    await expect(current).toHaveAttribute("aria-label", "Stall");
    await expect(canvasWidget(page, "Ink colours")).toHaveAttribute("data-cv-active", "");
    await button("Back to Dispatch").click();
    await expect(current).toHaveAttribute("aria-label", "Dispatch");

    await button("Home map").click();
    await button("Trace Orders on 2 canvases").click();
    await expect(map.getByRole("region")).toHaveCount(2);
    await expect(button("Jump to Orders · Table on Dispatch")).toBeVisible();
    await button("Jump to Orders · Board on Print shop").click();
    await expect(current).toHaveAttribute("aria-label", "Print shop");
    await expect(canvasWidget(page, "Orders")).toHaveAttribute("data-cv-active", "");
    await expect(canvasWidget(page, "Orders").getByRole("list", { name: "Doing" })).toBeVisible();
    await button("Back to Dispatch").click();
    await expect(current).toHaveAttribute("aria-label", "Dispatch");
    await cameraStill(page);
    expect(await camera()).toBe(before);

    await button("Home map").focus();
    await page.keyboard.press("ControlOrMeta+Shift+m");
    const search = map.getByRole("searchbox");
    await expect(search).toBeFocused();
    await search.fill("last year");
    await expect(map.getByRole("region")).toHaveCount(1);
    await search.press("Enter");
    await expect(map).toBeHidden();
    await expect(canvasWidget(page, "Last year")).toHaveAttribute("data-cv-active", "");
    await expect(button("Home map")).toBeFocused();
    await expect(tab("Last market")).toHaveCount(0);
    await button("Home map").click();
    await button("List widgets on Stall").click();
    await map.locator(".hm-index").getByRole("button", { name: "Floor plan", exact: true }).click();
    await expect(canvasWidget(page, "Floor plan")).toHaveAttribute("data-cv-active", "");
    await button("Home map").click();
    await button("Open canvas " + empty).click();
    await expect(current.locator(".cv-welcome")).toBeVisible();
    await expect(button("New canvas")).toBeEnabled();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
