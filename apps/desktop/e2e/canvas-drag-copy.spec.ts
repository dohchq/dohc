import { expect, test, type Locator } from "@playwright/test";
import type { Item } from "electron";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { marker } from "../src/canvasLayout";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { photo } from "./helpers/largePhoto";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("@canvas-drag-copy drag a placed photo without moving its card or original", async ({
  page: receiver,
}) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const path = "Private studio/Dawn.png";
    const contents = photo(32);
    await writeWorkspaceFiles(workspace, [{ path, contents }]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const card = await placeCanvasFile(page, path);
    const handle = card.getByRole("button", { name: "Drag a copy of Dawn.png" });
    await expect(handle).toBeVisible();
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await cameraStill(page);
    const id = await page.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const layout = join(workspace.rootPath, marker(id!));
    const before = await readFile(layout, "utf8");

    // Intercept only the native handoff, never start a desktop drag on a test host.
    const owner = await app.browserWindow(page);
    const offered = await owner.evaluateHandle((window) => {
      const files: string[] = [];
      window.webContents.startDrag = (item: Item) => {
        if (!item.file || item.files) throw new Error("Expected one staged file.");
        files.push(item.file);
      };
      window.focus();
      return files;
    });
    const received = () => offered.evaluate((files) => files.slice());
    // Even a script that knows the exact placement cannot trigger the drag.
    await handle.evaluate(async (button) => {
      const [workspaceId, channelId, cardId, reference, path, expectedObjectId] = JSON.parse(
        button.getAttribute("data-cv-drag-copy")!,
      );
      button.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true }));
      const allowed = await window
        .dohcDesktop!.dragCanvasFile({
          workspaceId,
          channelId,
          cardId,
          reference,
          path,
          expectedObjectId: expectedObjectId ?? undefined,
        })
        .then(
          () => true,
          () => false,
        );
      if (allowed) throw new Error("A script started a native drag.");
    });
    expect(await received()).toEqual([]);
    const drag = async (target: Locator, count: number) => {
      await target.hover();
      const box = (await target.boundingBox())!;
      await page.mouse.down();
      try {
        // Release over the handle. Even when Chromium delivers a click after
        // the cancelled HTML drag, it must not pin or jump back to the widget.
        await page.mouse.move(box.x + 8, box.y + box.height / 2, { steps: 8 });
        await expect.poll(received).toHaveLength(count);
      } finally {
        await page.mouse.up();
      }
    };
    await drag(handle, 1);
    await expect(handle).toHaveAttribute("aria-pressed", "false");

    // Pick the file up, pan away, attach it again from the fixed handle,
    // then go back to the exact widget. No saved layout change.
    await handle.click();
    const held = page.getByRole("group", { name: "File at hand" });
    const edge = held.getByRole("button", { name: /Drag Dawn.png/ });
    await expect(edge).toBeVisible();
    await expect
      .poll(() => edge.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(32);
    const at = await edge.boundingBox();
    const from = (await card.boundingBox())!;
    await handle.hover();
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(45, from.y + 30, { steps: 12 });
    await page.mouse.up({ button: "middle" });
    await cameraStill(page);
    expect((await card.boundingBox())!.x).toBeLessThan(from.x - 50);
    expect(await edge.boundingBox()).toEqual(at);
    await drag(edge, 2);
    await expect(held).toBeVisible();
    await edge.click();
    await expect(held).toHaveCount(0);
    await cameraStill(page);
    await expect(card).toBeInViewport();
    await handle.click();
    await expect(held).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(held).toHaveCount(0);
    const [copy, next] = await received();
    expect(next).not.toBe(copy);
    expect(basename(copy!)).toBe("Dawn.png");
    expect(copy).not.toContain(workspace.rootPath);
    expect(copy).not.toContain("Private studio");
    expect(await readFile(copy!)).toEqual(contents);
    expect(await readFile(join(workspace.rootPath, path))).toEqual(contents);
    expect(await readFile(layout, "utf8")).toBe(before);

    // The second browser has no dohc bridge, login or network. Exercise its
    // file input separately from the OS drop that Playwright cannot perform.
    await receiver.context().setOffline(true);
    await receiver.goto(new URL("./fixtures/attachment-receipt.html", import.meta.url).href);
    const upload = receiver.getByLabel("Attach file");
    await upload.setInputFiles(copy!);
    await expect(receiver.locator("b")).toHaveText("Dawn.png");
    await expect(receiver.locator("output")).toContainText(
      createHash("sha256").update(contents).digest("hex"),
    );
    await upload.setInputFiles(next!);
    await expect(receiver.locator("#detail")).toContainText("Same bytes");
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
