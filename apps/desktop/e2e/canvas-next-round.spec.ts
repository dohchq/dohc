import { canvasFolder, Layout, marker } from "@dohc/workspace-contracts/canvas";
import { expect, test } from "@playwright/test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createRecord, editCell, fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-next-round a second market has fresh prep, live stock and a new Room", async () => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const original =
      "# Bake\n\nSold out by noon.\n\n- [x] Pay for flour\n- [ ] Feed starter\n\n## Pack\n\n- [ ] Bring change\n";
    const carried = "# Bake\n\n- [ ] Feed starter\n\n## Pack\n\n- [ ] Bring change\n";
    const post = "We paid for stall seven.";
    const read = (path: string) => readFile(join(workspace.rootPath, path), "utf8");
    await writeWorkspaceFiles(workspace, [{ path: "Prep.md", contents: original }]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const canvas = page.locator("[data-current-canvas]");
    const room = canvas.locator("[data-canvas-room]");
    const tabs = page.getByRole("navigation", { name: "Open canvases" });
    const tab = (name: string) => tabs.getByRole("button", { name, exact: true });
    await openWorkspaceFromFirstRun(page, workspace);
    await tab(await createCanvas(page)).dblclick();
    const name = page.getByRole("textbox", { name: "Canvas name" });
    await name.fill("Market Jan 2");
    await name.press("Enter");
    const composer = room.getByTestId("chats-lane-composer");
    await composer.fill(post);
    await composer.press("Enter");
    const messages = room.getByTestId("chats-lane-message");
    await expect(messages).toContainText(post);
    const prep = await placeCanvasFile(page, "Prep.md");
    const stock = await createCanvasList(page, "Stock");
    await createRecord(stock, "Flour 12 kg");
    await page.keyboard.press("Escape");
    const flour = await fieldCells(stock, "Name");
    await expect(flour).toHaveText(["Flour 12 kg"]);
    await stock.locator(".cv-grip").press("ArrowDown");

    // Match saved placements by their visible widgets, independent of array order and camera.
    const layout = async () => {
      await expect(page.locator(".cv-saving")).toBeEmpty();
      const id = (await canvas.getAttribute("data-current-canvas"))!;
      const { cards, roomId } = Layout.parse(JSON.parse(await read(marker(id))));
      const card = (key: string | null) => cards.find((item) => item.id === key)!;
      return {
        id,
        roomId,
        prep: card(await prep.getAttribute("data-cv-id")),
        stock: card(await stock.getAttribute("data-cv-id")),
      };
    };
    const first = await layout();
    await tab("Market Jan 2").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Next round…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Next round" });
    await expect(dialog.getByRole("combobox", { name: /Prep/ })).toHaveValue("carry");
    await expect(dialog.getByRole("combobox", { name: /Stock/ })).toHaveValue("linked");
    await expect(dialog.locator("pre")).toHaveText(carried);
    await name.fill("Market Jan 9");
    const folders = (await readdir(workspace.rootPath)).filter((dir) => dir.startsWith("canvas-"));
    expect(folders).toEqual([canvasFolder(first.id)]);
    await dialog.getByRole("button", { name: "Create canvas" }).click();
    await expect(tab("Market Jan 9")).toHaveAttribute("aria-current", "page");
    // The empty Room picture appears only after the conversation has loaded.
    await expect(room.locator(".cv-room-mark")).toBeVisible();
    await expect(messages).toHaveCount(0);
    const second = await layout();
    expect(second.roomId).not.toBe(first.roomId);
    expect(second.prep.bounds).toEqual(first.prep.bounds);
    expect(second.prep.reference).not.toBe(first.prep.reference);
    expect(second.stock).toMatchObject({
      reference: first.stock.reference,
      bounds: first.stock.bounds,
    });
    const fresh = () => read(join(canvasFolder(second.id), "Prep.md"));
    expect(await fresh()).toBe(carried);

    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    const editor = prep.getByTestId("markdown-editor");
    await expect(editor).toBeEditable();
    await expect(editor.getByRole("heading")).toHaveText(["Bake", "Pack"]);
    await expect(editor.getByRole("checkbox", { checked: false })).toHaveCount(2);
    await editor.getByRole("checkbox").first().check();
    await expect.poll(fresh).toContain("[x] Feed starter");
    await expect(flour).toHaveText(["Flour 12 kg"]);
    await editCell(stock, flour, "Flour 9 kg");
    await expect(flour).toHaveText(["Flour 9 kg"]);

    await tab("Market Jan 2").click();
    await expect(messages).toContainText(post);
    await expect(flour).toHaveText(["Flour 9 kg"]);
    await expect(editor).toContainText("Sold out by noon.");
    expect(await read("Prep.md")).toBe(original);

    // Starting from the workspace menu, reopen even the completed tasks.
    await page.getByRole("button", { name: "Workspace menu" }).click();
    await page.getByRole("menuitem", { name: "Next round…", exact: true }).click();
    await dialog.getByRole("button", { name: "Reopen completed tasks" }).click();
    await expect(dialog.getByRole("combobox", { name: /Prep/ })).toHaveValue("repeat");
    const repeated = carried.replace(
      "- [ ] Feed starter",
      "- [ ] Pay for flour\n- [ ] Feed starter",
    );
    await expect(dialog.locator("pre")).toHaveText(repeated);
    await name.fill("Market Jan 16");
    await name.press("Enter");
    await expect(tab("Market Jan 16")).toHaveAttribute("aria-current", "page");
    const third = await layout();
    expect(await read(join(canvasFolder(third.id), "Prep.md"))).toBe(repeated);
    expect(await read("Prep.md")).toBe(original);
    expect(await fresh()).toContain("[x] Feed starter");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
