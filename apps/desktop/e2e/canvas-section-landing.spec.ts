import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
} from "./helpers/workspace";

// A long Page, so a section near its end starts well below the widget's fold.
const NOTES = [
  "# Garden notes",
  ...Array.from({ length: 80 }, (_, i) => `Row ${i + 1} of the bed is planted.`),
  "## Plan",
  "Water the beans.",
].join("\n\n");

test("a section link in a Room message opens the Page on the canvas at that section", async () => {
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "section-landing");
    await writeFile(join(temp.rootPath, "Notes.md"), NOTES + "\n");
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    const room = page.locator("[data-current-canvas] [data-canvas-room]");
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill("Start with @[Notes.md#Plan]");
    await composer.press("Escape");
    await composer.press("Enter");
    const link = room.getByTestId("chats-lane-message-body-file-mention");
    await expect(link).toContainText("Plan");
    await link.click();

    const note = page.locator("[data-current-canvas] .cv-file").filter({ hasText: "Garden notes" });
    await expect(note.getByText("Water the beans.")).toBeInViewport();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
