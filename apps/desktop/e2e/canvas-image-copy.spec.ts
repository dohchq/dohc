import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canvasFolder } from "../src/canvasLayout";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

type Fixture = Window & { copies?: Blob[] };

test("@canvas-image-copy paste the picture made in Compare onto the canvas", async ({}, info) => {
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    const kit = resolve(desktopRoot, "../../examples/after-dark");
    const files = await Promise.all(
      ["02 Midnight.svg", "03 Sunrise.svg"].map(async (path) => ({
        path,
        contents: await readFile(join(kit, path), "utf8"),
      })),
    );
    await writeWorkspaceFiles(workspace, files);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const midnight = await placeCanvasFile(page, files[0].path);
    const sunrise = await placeCanvasFile(page, files[1].path);
    await page.getByRole("button", { name: "Fit to canvas", exact: true }).click();
    await cameraStill(page);
    for (const widget of [midnight, sunrise])
      await widget.locator(".cv-grip").click({ modifiers: ["Shift"] });
    await expect(page.locator(".cv-saving")).toBeEmpty();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Compare images" });
    const stage = dialog.getByRole("region", { name: "Image previews" });
    const copy = dialog.getByRole("button", { name: "Copy image" });

    // Keep Chromium's real ClipboardItem, but never reach the host clipboard.
    await page.evaluate(() => {
      const copies: Blob[] = [];
      Object.assign(window, { copies });
      Object.defineProperty(navigator, "clipboard", {
        value: {
          async write(items: ClipboardItem[]) {
            if (items.length !== 1 || items[0].types.join() !== "image/png")
              throw new Error("Expected only one PNG.");
            copies.push(await items[0].getType("image/png"));
          },
        },
      });
    });
    async function copyView(number: number) {
      await expect(copy).toBeEnabled();
      const preview = await stage.screenshot({ scale: "css" });
      await copy.click();
      await expect.poll(() => page.evaluate(() => (window as Fixture).copies!.length)).toBe(number);
      // Downsample both to compare the whole composition. The grip and
      // hairline in Split, and subpixel differences in SVG edges, are fine.
      const error = await page.evaluate(async (shot) => {
        const png = (window as Fixture).copies!.at(-1)!;
        const preview = new Blob([Uint8Array.from(atob(shot), (c) => c.charCodeAt(0))]);
        const pixels = async (blob: Blob) => {
          const image = await createImageBitmap(blob);
          const ratio = image.width / image.height;
          const context = new OffscreenCanvas(128, 96).getContext("2d")!;
          context.imageSmoothingQuality = "high";
          context.drawImage(image, 0, 0, 128, 96);
          image.close();
          return { ratio, data: context.getImageData(0, 0, 128, 96).data };
        };
        const a = await pixels(preview);
        const b = await pixels(png);
        const distance = a.data.reduce((sum, value, i) => sum + Math.abs(value - b.data[i]), 0);
        return { aspect: Math.abs(a.ratio / b.ratio - 1), mean: distance / a.data.length };
      }, preview.toString("base64"));
      expect(error.aspect).toBeLessThan(0.01);
      expect(error.mean).toBeLessThan(6);
    }

    await dialog.getByRole("button", { name: "Swap sides" }).click();
    const slider = dialog.getByRole("slider");
    await slider.press("PageUp");
    await slider.press("=");
    await slider.press("Shift+ArrowRight");
    await expect(stage).toHaveAttribute("data-zoomed", "true");
    await expect(slider).toHaveAttribute("aria-valuetext", "60% B, 40% A");
    await copyView(1);
    await dialog.getByRole("radio", { name: "Side by side" }).click();
    await copyView(2);
    await stage.press("0");
    await dialog.getByRole("radio", { name: "Difference" }).click();
    await copyView(3);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    const canvas = page.locator("[data-current-canvas]");
    const cards = canvas.locator('[data-cv-kind="file"]');
    await expect(cards).toHaveCount(2);
    const expected = await canvas.locator(".cv-stage").evaluate(async (element) => {
      const png = (window as Fixture).copies!.at(-1)!;
      const data = new DataTransfer();
      data.items.add(new File([png], "image.png", { type: png.type }));
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
      const hash = await crypto.subtle.digest("SHA-256", await png.arrayBuffer());
      return Array.from(new Uint8Array(hash));
    });
    await expect(cards).toHaveCount(3);
    const folder = canvasFolder((await canvas.getAttribute("data-current-canvas"))!);
    const root = join(workspace.rootPath, folder);
    const pngs = (await readdir(root)).filter((name) => name.endsWith(".png"));
    expect(pngs).toHaveLength(1);
    const pasted = await readFile(join(root, pngs[0]));
    expect([...createHash("sha256").update(pasted).digest()]).toEqual(expected);
    await info.attach("difference.png", { body: pasted, contentType: "image/png" });
    for (const file of files)
      expect(await readFile(join(workspace.rootPath, file.path), "utf8")).toBe(file.contents);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
