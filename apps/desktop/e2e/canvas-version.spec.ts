import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRecord, fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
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
  type TempWorkspace,
} from "./helpers/workspace";

// An agent opens a version with `dohc version` while a person has a canvas open.

const agent = (temp: TempWorkspace, ...args: string[]) =>
  runDohcCli(temp, ["version", ...args, "--json"]);
const onDisk = (temp: TempWorkspace, path: string) => readFile(join(temp.rootPath, path), "utf8");
const page10MB = "A file over 10 MB";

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
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await waitForCliEndpoint(temp.homeDir);
    await createCanvas(page);
    const list = await createCanvasList(page, "Guests");
    await createRecord(list, "Mara");
    await page.keyboard.press("Escape");
    const names = await fieldCells(list, "Name");
    await expect(names.filter({ hasText: "Mara" })).toHaveCount(1);
    const garden = await placeCanvasApp(page, "garden");
    // It uses no data, so placing it opens it.
    const running = garden.getByTestId("app-view-webview");
    await expect(running).toBeVisible();
    const packing = await placeCanvasFile(page, "Packing.md");
    const plan = await placeCanvasFile(page, "Plan.md");
    await expect(plan).toContainText("Dinner at eight");
    const version = page.getByRole("status", { name: "Open version" });
    await expect(version).toBeHidden();
    await page.screenshot({ path: shot("1-main") });

    await agent(temp, "create", "Cheaper trip");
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

    // Added on Main after the version was made.
    await writeWorkspaceFiles(temp, [{ path: "Tickets.md", contents: "Two seats\n" }]);
    const tickets = await placeCanvasFile(page, "Tickets.md");
    await expect(tickets).toContainText("Two seats");

    await agent(temp, "switch", "Cheaper trip");
    await expect(plan).toContainText("Dinner at eight, picnic");
    // Work that is not in the open version says so, without the 10 MB sentence.
    const missing = canvasWidget(page, "Unavailable");
    await expect(missing).toContainText("Not in the version “Cheaper trip”.");
    await expect(missing).not.toContainText(page10MB);
    await page.screenshot({ path: shot("4-missing") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
