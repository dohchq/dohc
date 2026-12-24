import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createRecord, fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli } from "./helpers/dohcCli";
import { reopenWithVersions } from "./helpers/versions";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  placeCanvasFile,
  writeWorkspaceFiles,
  widgetMenu,
  type TempWorkspace,
} from "./helpers/workspace";

// An agent opens an older version with `dohc version` while a person has a canvas open.

const agent = (temp: TempWorkspace, ...args: string[]) =>
  runDohcCli(temp, ["version", ...args, "--json"]);
const onDisk = (temp: TempWorkspace, path: string) => readFile(join(temp.rootPath, path), "utf8");

/** Renames a file through dohc's own move, which every rename in the app uses. */
async function renameInDohc(page: Page, fromPath: string, toPath: string) {
  await page.evaluate(
    async (paths) => {
      type Api = {
        getWorkspaceRegistry(): Promise<{ workspaces: { workspaceId: string }[] }>;
        moveWorkspacePath(move: typeof paths & { workspaceId: string }): Promise<unknown>;
      };
      const api = (window as unknown as { dohcDesktop: Api }).dohcDesktop;
      const { workspaceId } = (await api.getWorkspaceRegistry()).workspaces[0]!;
      await api.moveWorkspacePath({ workspaceId, ...paths });
    },
    { fromPath, toPath },
  );
}

async function typeAtEnd(page: Page, widget: Locator, line: string, text: string) {
  await widget.getByText(line, { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
}

test("@canvas-cutover-home a canvas shows the open version's work and goes back to Main in one click", async ({}, info) => {
  test.setTimeout(150_000);
  const shot = (name: string) => info.outputPath(name + ".png");
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "Plan.md", contents: "Dinner at eight\n" },
      { path: "Packing.md", contents: "Two coats\n" },
      {
        path: "garden/index.html",
        contents: "<!doctype html><title>Garden</title><p>Main garden</p>",
      },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const first = desktop.page;
    await openWorkspaceFromFirstRun(first, temp);
    await createCanvas(first);
    await createRecord(await createCanvasList(first, "Guests"), "Mara");
    await first.keyboard.press("Escape");
    // It uses no data, so placing it opens it, and it opens itself after a restart.
    const placed = await placeCanvasApp(first, "garden");
    await expect(placed.getByTestId("app-view-webview")).toBeVisible();
    await placeCanvasFile(first, "Packing.md");
    await expect(await placeCanvasFile(first, "Plan.md")).toContainText("Dinner at eight");
    ({ desktop } = await reopenWithVersions(desktop, temp, "Cheaper trip"));

    const { page } = desktop;
    const list = canvasWidget(page, "Guests");
    const names = await fieldCells(list, "Name");
    await expect(names.filter({ hasText: "Mara" })).toHaveCount(1);
    const garden = page.locator('[data-cv-kind="app"]');
    const running = garden.getByTestId("app-view-webview");
    await expect(running).toBeVisible();
    const packing = canvasWidget(page, "Packing");
    const plan = canvasWidget(page, "Plan");
    await expect(plan).toContainText("Dinner at eight");
    const version = page.getByRole("status", { name: "Open version" });
    await expect(version).toBeHidden();
    await page.screenshot({ path: shot("1-main") });

    await agent(temp, "switch", "Cheaper trip");
    await expect(version).toContainText("Cheaper trip");
    await expect(canvasWidget(page, "Unavailable")).toHaveCount(0);
    await expect(plan).toContainText("Dinner at eight");
    await expect(packing).toContainText("Two coats");
    await expect(names.filter({ hasText: "Mara" })).toHaveCount(1);
    await expect(list).not.toContainText("Loading records");
    // The version's copy of an app is a preview that asks for its own access.
    await expect(garden.getByTestId("app-view-review")).toBeVisible();
    await expect(running).toHaveCount(0);
    await page.screenshot({ path: shot("2-version") });

    // Typing in the widget changes this version's page only.
    await typeAtEnd(page, plan, "Dinner at eight", ", picnic");
    await expect.poll(() => onDisk(temp, "Plan.md")).toContain("Dinner at eight, picnic");

    await version.getByRole("button", { name: "Back to Main", exact: true }).click();
    await expect(version).toBeHidden();
    await expect(plan).toContainText("Dinner at eight");
    await expect(plan).not.toContainText("picnic");
    await expect(packing).toContainText("Two coats");
    expect(await onDisk(temp, "Plan.md")).toBe("Dinner at eight\n");
    await expect(running).toBeVisible();
    await expect(names.filter({ hasText: "Mara" })).toHaveCount(1);
    await page.screenshot({ path: shot("3-main-again") });

    // The version keeps its own arrangement, so a page placed on Main since isn't in it.
    await writeWorkspaceFiles(temp, [{ path: "Tickets.md", contents: "Two seats\n" }]);
    const tickets = await placeCanvasFile(page, "Tickets.md");
    await expect(tickets).toContainText("Two seats");

    await agent(temp, "switch", "Cheaper trip");
    await expect(plan).toContainText("Dinner at eight, picnic");
    await expect(tickets).toHaveCount(0);
    await expect(canvasWidget(page, "Unavailable")).toHaveCount(0);
    await page.screenshot({ path: shot("4-version-again") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("@canvas-cutover-home a widget never shows other work a version keeps at its path, and an app's review is that version's", async ({}, info) => {
  test.setTimeout(150_000);
  const shot = (name: string) => info.outputPath(name + ".png");
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "Plan.txt", contents: "Dinner at eight\n" },
      { path: "Budget.txt", contents: "Two hundred euros\n" },
      {
        path: "garden/index.html",
        contents: "<!doctype html><title>Garden</title><p>Main garden</p>",
      },
      { path: "shed/index.html", contents: "<!doctype html><title>Shed</title><p>Shed</p>" },
      { path: "club/app.publish.json", contents: "{}" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const first = desktop.page;
    await openWorkspaceFromFirstRun(first, temp);
    await createCanvas(first);
    const placed = await placeCanvasApp(first, "garden");
    await expect(placed.getByTestId("app-view-webview")).toBeVisible();
    await expect(await placeCanvasFile(first, "Plan.txt")).toContainText("Dinner at eight");
    ({ desktop } = await reopenWithVersions(desktop, temp, "Cheaper trip", "Seats", "Later"));

    const { page } = desktop;
    const garden = page.locator('[data-cv-kind="app"]');
    await expect(garden.getByTestId("app-view-webview")).toBeVisible();
    await expect(canvasWidget(page, "Plan.txt")).toContainText("Dinner at eight");
    const review = page.getByTestId("app-publication-dialog");
    await widgetMenu(garden, "App access");
    await expect(review.getByTestId("app-publish-unsynced")).toBeVisible();
    await review.getByRole("button", { name: "Close", exact: true }).click();

    await agent(temp, "switch", "Cheaper trip");
    const version = page.getByRole("status", { name: "Open version" });
    await expect(version).toContainText("Cheaper trip");

    // The app's review says whose approval it is, and leaves out Main's publishing.
    await garden.getByTestId("app-view-review").click();
    await expect(review).toContainText("Version: Cheaper trip");
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled();
    await expect(review.getByTestId("app-publish-unsynced")).toHaveCount(0);
    await expect(review.getByRole("heading", { name: "Publish" })).toHaveCount(0);
    await page.screenshot({ path: shot("1-review") });
    await review.getByTestId("app-publication-approve").click();
    await expect(garden.getByTestId("app-view-webview")).toBeVisible();

    // Budget takes the deleted plan's path here. Text files, since an open page keeps a deleted file's text. The plan's widget must not become the budget.
    const gone = canvasWidget(page, "Unavailable");
    await rm(join(temp.rootPath, "Plan.txt"));
    await expect(gone).toContainText("Not in the version “Cheaper trip”.");
    await rename(join(temp.rootPath, "Budget.txt"), join(temp.rootPath, "Plan.txt"));
    const budget = await placeCanvasFile(page, "Plan.txt");
    await expect(budget).toContainText("Two hundred euros");
    await expect(gone).toHaveCount(1);
    await expect(gone).toContainText("Not in the version “Cheaper trip”.");
    await page.screenshot({ path: shot("2-other-work") });
    await version.getByRole("button", { name: "Back to Main", exact: true }).click();
    await expect(version).toBeHidden();
    await expect(canvasWidget(page, "Plan.txt")).toContainText("Dinner at eight");
    expect(await onDisk(temp, "Plan.txt")).toBe("Dinner at eight\n");

    // A merge brings a file made in the version to Main as the same file, so its widget shows it in both.
    await agent(temp, "switch", "Seats");
    await expect(version).toContainText("Seats");
    await writeWorkspaceFiles(temp, [{ path: "Tickets.md", contents: "Two seats\n" }]);
    const tickets = await placeCanvasFile(page, "Tickets.md");
    await expect(tickets).toContainText("Two seats");
    await expect(page.getByText("Saving…")).toHaveCount(0);
    await agent(temp, "switch", "Main");
    await expect(tickets).toHaveCount(0);
    await agent(temp, "merge", "Seats");
    await expect(tickets).toContainText("Two seats");
    await expect(gone).toHaveCount(0);
    await page.screenshot({ path: shot("3-merged") });
    await agent(temp, "switch", "Seats");
    await expect(version).toContainText("Seats");
    await expect(tickets).toContainText("Two seats");

    // So does a version updated after the merge, and Main again once that version renames the file.
    await agent(temp, "switch", "Main");
    await expect(version).toBeHidden();
    await agent(temp, "update", "Later");
    await agent(temp, "switch", "Later");
    await expect(version).toContainText("Later");
    await expect(tickets).toContainText("Two seats");
    await renameInDohc(page, "Tickets.md", "Booked.md");
    const booked = canvasWidget(page, "Booked");
    await expect(booked).toContainText("Two seats");
    await agent(temp, "switch", "Main");
    await expect(tickets).toContainText("Two seats");
    await agent(temp, "merge", "Later");
    await expect(booked).toContainText("Two seats");
    await expect(gone).toHaveCount(0);
    await page.screenshot({ path: shot("4-renamed-and-merged") });

    // An app stays itself when it gains an app.publish.json, and is gone once its page is part of another app.
    const shed = await placeCanvasApp(page, "shed");
    await writeWorkspaceFiles(temp, [{ path: "garden/app.publish.json", contents: "{}" }]);
    await renameInDohc(page, "shed/index.html", "club/index.html");
    await expect(gone).toHaveCount(1);
    await expect(shed).toHaveCount(0);
    await expect(garden).toHaveCount(1);
    await expect(canvasWidget(page, "club")).toHaveCount(0);
    await page.screenshot({ path: shot("5-moved-app") });
    // The version it was made in keeps its own name for it.
    await agent(temp, "switch", "Seats");
    await expect(version).toContainText("Seats");
    await expect(tickets).toContainText("Two seats");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
