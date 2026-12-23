import { expect, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** An empty sketch exactly as dohc saves one, so opening it is not a change. */
export const EMPTY_SKETCH = JSON.stringify(
  {
    type: "excalidraw",
    version: 2,
    source: "https://excalidraw.com",
    elements: [],
    appState: { gridModeEnabled: false, gridSize: 20, gridStep: 5, viewBackgroundColor: "#ffffff" },
    files: {},
  },
  null,
  2,
);

/** A one-colour PNG, or an SVG padded to `bytes`. The page makes it. */
export type TestImage =
  | { name: string; colour: string; width: number; height: number }
  | { name: string; bytes: number };

type SketchFile = {
  elements: { id: string; type: string; isDeleted?: boolean; fileId?: string | null }[];
  files: Record<string, { mimeType: string; dataURL: string }>;
};

export async function readSketch(rootPath: string, path: string): Promise<SketchFile> {
  return JSON.parse(await readFile(join(rootPath, path), "utf8")) as SketchFile;
}

/** The images a saved sketch shows, each as the bytes the file holds for it. */
export async function savedImages(rootPath: string, path: string): Promise<Buffer[]> {
  const sketch = await readSketch(rootPath, path);
  return sketch.elements
    .filter((element) => element.type === "image" && !element.isDeleted)
    .map((element) => {
      const file = sketch.files[element.fileId ?? ""];
      if (!file) throw new Error(`The sketch shows image ${element.id} without its bytes.`);
      return Buffer.from(file.dataURL.split(",")[1]!, "base64");
    });
}

export async function sketchReady(pane: Locator): Promise<Locator> {
  const canvas = pane.getByTestId("excalidraw-canvas");
  await expect(canvas.locator("canvas.interactive")).toBeVisible({ timeout: 30_000 });
  await expect(pane.getByTestId("drawing-save-state")).toHaveAttribute("data-state", "saved", {
    timeout: 30_000,
  });
  return canvas;
}

/** How many of the canvas's pixels have this colour. */
export function pixelsOf(canvas: Locator, colour: string): Promise<number> {
  return canvas.locator("canvas.static").evaluate((element, colour) => {
    const drawn = element as HTMLCanvasElement;
    const probe = new OffscreenCanvas(1, 1).getContext("2d")!;
    probe.fillStyle = colour;
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
    const { data } = drawn.getContext("2d")!.getImageData(0, 0, drawn.width, drawn.height);
    let count = 0;
    for (let at = 0; at < data.length; at += 4)
      if (data[at] === r && data[at + 1] === g && data[at + 2] === b) count += 1;
    return count;
  }, colour);
}

/** Give the page a function that makes a test image. */
async function installImageMaker(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { makeTestImage: unknown }).makeTestImage = async (
      image: { name: string } & Partial<{
        colour: string;
        width: number;
        height: number;
        bytes: number;
      }>,
    ): Promise<File> => {
      if (image.bytes !== undefined) {
        const padding = "x".repeat(image.bytes);
        return new File(
          [
            `<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"><desc>${padding}</desc><rect width="90" height="60"/></svg>`,
          ],
          image.name,
          { type: "image/svg+xml" },
        );
      }
      const canvas = new OffscreenCanvas(image.width!, image.height!);
      const context = canvas.getContext("2d")!;
      context.fillStyle = image.colour!;
      context.fillRect(0, 0, canvas.width, canvas.height);
      return new File([await canvas.convertToBlob({ type: "image/png" })], image.name, {
        type: "image/png",
      });
    };
  });
}

type ImageMaker = { makeTestImage(image: TestImage): Promise<File> };

async function centre(canvas: Locator, at: { x: number; y: number }) {
  const box = (await canvas.locator("canvas.interactive").boundingBox())!;
  return { x: box.x + box.width * at.x, y: box.y + box.height * at.y };
}

/** Choose an image with the image tool. It goes in the middle of the canvas. */
export async function pickImage(page: Page, canvas: Locator, image: TestImage): Promise<void> {
  await installImageMaker(page);
  // The system's file picker is outside the page, so answer for it.
  await page.evaluate((image) => {
    Object.assign(window, {
      showOpenFilePicker: async () => {
        const file = await (window as unknown as ImageMaker).makeTestImage(image);
        return [{ kind: "file", name: file.name, getFile: async () => file }];
      },
    });
  }, image);
  // A narrow canvas keeps the image tool in the menu of more tools.
  const tool = canvas.getByTestId("toolbar-image");
  if ((await tool.count()) === 0) await canvas.locator(".App-toolbar__extra-tools-trigger").click();
  await tool.click();
}

export async function dropImage(
  page: Page,
  canvas: Locator,
  image: TestImage,
  at: { x: number; y: number },
): Promise<void> {
  await installImageMaker(page);
  const point = await centre(canvas, at);
  await canvas.locator("canvas.interactive").evaluate(
    async (element, { image, point }) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(await (window as unknown as ImageMaker).makeTestImage(image));
      element.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          clientX: point.x,
          clientY: point.y,
          dataTransfer,
        }),
      );
    },
    { image, point },
  );
}

/** Paste an image from the clipboard at a point. It leaves the system clipboard alone. */
export async function pasteImage(
  page: Page,
  canvas: Locator,
  image: TestImage,
  at: { x: number; y: number },
): Promise<void> {
  await installImageMaker(page);
  const point = await centre(canvas, at);
  await page.mouse.click(point.x, point.y);
  await canvas.locator(".excalidraw").first().focus();
  await page.evaluate(async (image) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(await (window as unknown as ImageMaker).makeTestImage(image));
    document.activeElement!.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
    );
  }, image);
}
