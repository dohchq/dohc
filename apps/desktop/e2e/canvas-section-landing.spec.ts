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

test("a Search match in a note's text opens the note at the match, placed or not", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "search-landing");
    await writeFile(join(temp.rootPath, "Notes.md"), NOTES + "\n");
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, temp);
    await createCanvas(page);
    const search = page.getByRole("dialog", { name: "Search", exact: true });
    const find = async (words: string) => {
      await page.locator('button.cv-icon[aria-label="Search"]').click();
      await search.getByRole("textbox", { name: "Search this home" }).fill(words);
      return search.getByRole("button", { name: /Water the beans/ }).first();
    };

    // Not on the canvas yet: the preview shows the match.
    await (await find("water the beans")).click();
    const preview = search.locator(".cv-add-preview");
    await expect(preview.getByText("Water the beans.")).toBeInViewport();
    await search.getByRole("button", { name: "Add to canvas" }).click();
    await expect(search).toHaveCount(0);

    // Added from the preview: the widget lands on the match too.
    const note = page.locator("[data-current-canvas] .cv-file").filter({ hasText: "Garden notes" });
    await expect(note.getByText("Water the beans.")).toBeInViewport();

    // On the canvas, scrolled back to its top: its widget shows the match.
    const top = note.getByRole("heading", { name: "Garden notes" });
    // Scroll only the note's own text, so the canvas stays where it is.
    await top.evaluate((heading) => {
      let at = heading.parentElement;
      while (
        at &&
        !(at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY))
      )
        at = at.parentElement;
      if (at) at.scrollTop = 0;
    });
    await expect(top).toBeInViewport();
    await expect(note.getByText("Water the beans.")).not.toBeInViewport();
    await (await find("water the beans")).click();
    await expect(search).toHaveCount(0);
    await expect(note.getByText("Water the beans.")).toBeInViewport();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
