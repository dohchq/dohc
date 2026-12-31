import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { readHistoryMoments } from "./helpers/history";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-ripple change one time in a live note and leave a signed agreement alone", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const plan = "Show.md";
    const draft = "Handbill.md";
    const signed = "Signed agreement.md";
    const other = "Other dates.md";
    const original = "Crew arrives at 4 PM. Doors open at 4 PM.\n";
    const kept = "Signed by Ava. Doors at 4 PM.\n";
    const unrelated = "Archive 14 PM, 4 PMish, 4 pm and `4 PM`.\n";
    const read = (path: string) => readFile(join(workspace.rootPath, path), "utf8");
    await writeWorkspaceFiles(workspace, [
      { path: plan, contents: "Doors open at 4 PM.\n" },
      { path: draft, contents: original },
      { path: signed, contents: kept },
      { path: other, contents: unrelated },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    await placeCanvasFile(page, other);
    await placeCanvasFile(page, signed);
    const handbill = await placeCanvasFile(page, draft);
    await expect(handbill.getByTestId("markdown-editor")).toContainText("Crew arrives");
    const show = await placeCanvasFile(page, plan);
    const saves = () => readHistoryMoments(page, workspaceId, plan);
    await expect.poll(async () => (await saves())?.[0]?.objectId).toBeTruthy();
    await cameraStill(page);
    await show.getByTestId("markdown-editor").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("Doors open at 6 PM.");
    await expect.poll(() => read(plan)).toBe("Doors open at 6 PM.\n");
    await expect.poll(async () => (await saves())?.length).toBeGreaterThanOrEqual(2);
    await page.getByRole("button", { name: "Time lens", exact: true }).click();
    await page.getByRole("button", { name: "Find “4 PM” in other notes" }).click();
    const review = page.getByRole("dialog", { name: "Other notes" });
    await expect(review).toContainText("3 places in 2 notes");
    const agreement = review.getByRole("region", { name: "Signed agreement" });
    await agreement.getByRole("button", { name: "Leave as is" }).click();
    const flyer = review.getByRole("region", { name: "Handbill" });
    const change = flyer.getByRole("button", { name: "Change just this" });
    await change.nth(1).click();
    await expect(flyer.getByText("Saved", { exact: true })).toBeVisible();
    const corrected = "Crew arrives at 4 PM. Doors open at 6 PM.\n";
    expect(await read(draft)).toBe(corrected);
    await flyer.getByRole("button", { name: "Undo" }).click();
    await expect(change).toHaveCount(2);
    expect(await read(draft)).toBe(original);
    await change.nth(1).click();
    await expect(flyer.getByText("Saved", { exact: true })).toBeVisible();
    await flyer.getByRole("button", { name: "Leave as is" }).click();
    await expect(review).toContainText("1 changed · 2 kept");
    await review.getByRole("button", { name: "Done" }).click();
    await expect(handbill.getByTestId("markdown-editor")).toContainText(corrected.trim());
    expect(await read(draft)).toBe(corrected);
    expect(await read(signed)).toBe(kept);
    expect(await read(other)).toBe(unrelated);
    expect(await read(plan)).toBe("Doors open at 6 PM.\n");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
