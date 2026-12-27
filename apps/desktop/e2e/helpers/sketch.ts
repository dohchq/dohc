import { expect, type Locator } from "@playwright/test";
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

type TestImage = { name: string; colour: string; width: number; height: number };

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

export async function dropImage(
  canvas: Locator,
  image: TestImage,
  at: { x: number; y: number },
): Promise<void> {
  const target = canvas.locator("canvas.interactive");
  const box = (await target.boundingBox())!;
  const point = { x: box.x + box.width * at.x, y: box.y + box.height * at.y };
  await target.evaluate(
    async (element, { image, point }) => {
      const imageCanvas = new OffscreenCanvas(image.width, image.height);
      const context = imageCanvas.getContext("2d")!;
      context.fillStyle = image.colour;
      context.fillRect(0, 0, image.width, image.height);
      const png = await imageCanvas.convertToBlob({ type: "image/png" });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([png], image.name, { type: "image/png" }));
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
