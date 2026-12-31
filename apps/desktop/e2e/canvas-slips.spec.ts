import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-slips pull a note apart, preview a drag, gather to Markdown and undo once", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "Invitation.md";
    const original = "Bring **flowers**.\n\nMeet at the gate.\n\nCome at six.\n";
    const disk = async () =>
      (await readFile(join(workspace.rootPath, path), "utf8")).replaceAll("\r\n", "\n");
    await writeWorkspaceFiles(workspace, [{ path, contents: original }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const note = await placeCanvasFile(page, path);
    const editor = note.getByTestId("markdown-editor");
    await expect(editor).toHaveAttribute("data-note-format", "2");
    const desk = page.getByRole("dialog", { name: "Pull apart" });
    const slip = (number: number) =>
      desk.getByRole("textbox", { name: `Slip ${number}`, exact: true });
    const grip = (number: number) =>
      desk.getByRole("button", { name: `Move slip ${number}`, exact: true });
    const preview = desk.getByRole("region", { name: "Live preview" });

    await widgetMenu(note, "Pull apart");
    await expect(grip(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(desk).toBeHidden();

    await widgetMenu(note, "Pull apart");
    await slip(2).fill("Not this one.");
    await slip(2).press("Alt+ArrowUp");
    await expect(slip(1)).toHaveValue("Not this one.");
    await page.keyboard.press("Escape");
    const keep = desk.getByRole("button", { name: "Keep editing" });
    await expect(keep).toBeFocused();
    await expect(desk.getByRole("button", { name: "Copy draft" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Pull apart" })).toHaveCount(1);
    await keep.click();
    await expect(slip(1)).toBeFocused();
    await expect(slip(1)).toHaveValue("Not this one.");
    await desk.getByRole("button", { name: "Cancel" }).click();
    await desk.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(desk).toBeHidden();
    await expect(editor).not.toContainText("Not this one.");

    await widgetMenu(note, "Pull apart");
    await expect(slip(2)).toHaveValue("Meet at the gate.");
    await waitForVisibleAnimations(page);
    const from = (await grip(3).boundingBox())!;
    const to = (await grip(1).boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await expect(preview).toHaveText(/Come at six.*Bring flowers.*Meet at the gate/s);
    await expect(editor).toHaveText(/Bring flowers.*Meet at the gate.*Come at six/s);
    await page.mouse.up();
    await expect(slip(1)).toHaveValue("Come at six.");
    await slip(1).fill("Come at seven.");
    await expect(preview).toContainText("Come at seven.");
    await page.screenshot({ path: test.info().outputPath("slips.png"), scale: "css" });
    expect(await disk()).toBe(original);
    await desk.getByRole("button", { name: "Gather", exact: true }).click();
    await expect(desk).toBeHidden();
    await expect(editor).toBeFocused();
    await expect.poll(disk).toBe("Come at seven.\n\nBring **flowers**.\n\nMeet at the gate.\n");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(disk).toBe(original);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
