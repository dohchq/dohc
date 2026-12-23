import { exportScene } from "@excalidraw/excalidraw";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { inkBounds } from "@dohc/excalidraw-scene/canvas";
import { drawingPalette } from "../tokens";
import type { Bounds } from "./types";
import type { InkFiles } from "./useInkFiles";

type Scene = Parameters<typeof exportScene>[0]["data"];
const scene = (elements: readonly ElementSnapshot[], files: InkFiles) =>
  ({ elements: elements.filter((e) => !e.isDeleted), files }) as unknown as Scene;

// Excalidraw's own rendering of the drawing, in canvas coordinates: the
// picture's origin is the canvas origin, and marks overflow its one-pixel box.
export async function drawingPicture(
  elements: readonly ElementSnapshot[],
  theme: "light" | "dark",
  files: InkFiles,
) {
  const svg = await exportScene({
    type: "svg",
    data: scene(elements, files),
    config: {
      theme,
      canvasBackgroundColor: false,
      padding: 0,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      // The app has these fonts already.
      skipInliningFonts: true,
    },
  });
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

// Redraw only known geometry. No live document, iframe or Room pixels enter the attachment.
export async function selectionImage(
  elements: readonly ElementSnapshot[],
  boxes: Bounds[],
  cards: { bounds: Bounds }[],
  files: InkFiles,
) {
  const area = inkBounds([...boxes, ...cards.map((c) => c.bounds)])!;
  const scale = Math.min(2, 1600 / (Math.max(area.width, area.height) + 64));
  const marks = await exportScene({
    type: "canvas",
    data: scene(elements, files),
    config: {
      theme: "light",
      canvasBackgroundColor: false,
      padding: 0,
      x: area.x - 32,
      y: area.y - 32,
      width: area.width + 64,
      height: area.height + 64,
      scale,
    },
  });
  const image = document.createElement("canvas");
  image.width = marks.width;
  image.height = marks.height;
  const g = image.getContext("2d")!;
  g.fillStyle = drawingPalette.paper;
  g.fillRect(0, 0, image.width, image.height);
  g.save();
  g.scale(scale, scale);
  g.translate(32 - area.x, 32 - area.y);
  g.strokeStyle = drawingPalette.outline;
  g.fillStyle = drawingPalette.label;
  g.font = "16px sans-serif";
  for (const [i, { bounds: b }] of cards.entries()) {
    g.strokeRect(b.x, b.y, b.width, b.height);
    g.fillText("Widget " + (i + 1), b.x + 12, b.y + 24);
  }
  g.restore();
  g.drawImage(marks, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    image.toBlob((b) => (b ? resolve(b) : reject(Error("Could not render the selected marks.")))),
  );
  return new Uint8Array(await blob.arrayBuffer());
}
