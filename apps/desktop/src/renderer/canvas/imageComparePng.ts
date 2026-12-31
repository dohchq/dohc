import type { Size } from "./imageCompareGeometry";
import type { Bounds } from "./types";

export type ComparisonView = {
  mode: "split" | "beside" | "difference";
  cut: number;
  size: Size;
  frames: Bounds[];
};

// Keep even a noisy RGBA image under the canvas paste limit (10 MiB).
// At most two 9 MiB surfaces, independent of the zoom or original sizes.
const LONG_EDGE = 2048;
const PIXELS = LONG_EDGE * 1152;

type Context = OffscreenCanvasRenderingContext2D;

function surface(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Couldn’t draw this comparison.");
  return context;
}

// Mirror the transparency grid inside each picture. Anchor it to the
// picture's own top left, just as the background on .ic-layer img moves.
function checker(context: Context, style: CSSStyleDeclaration) {
  const tile = surface(16, 16);
  tile.fillStyle = style.getPropertyValue("--dohc-bg");
  tile.fillRect(0, 0, 16, 16);
  tile.fillStyle = style.getPropertyValue("--dohc-ink");
  tile.globalAlpha = 0.07;
  tile.fillRect(8, 0, 8, 8);
  tile.fillRect(0, 8, 8, 8);
  return context.createPattern(tile.canvas, "repeat")!;
}

// Draw the two actual stage frames, including their independent fit and pan.
// Decode one original at a time and never draw controls, filenames or markers.
export async function comparisonPng(
  { mode, cut, size, frames }: ComparisonView,
  style: CSSStyleDeclaration,
  read: (index: 0 | 1, paint: (image: HTMLImageElement) => void) => Promise<void>,
) {
  const scale = Math.min(
    window.devicePixelRatio,
    LONG_EDGE / Math.max(size.width, size.height),
    Math.sqrt(PIXELS / (size.width * size.height)),
  );
  const width = Math.max(1, Math.floor(size.width * scale));
  const height = Math.max(1, Math.floor(size.height * scale));
  const output = surface(width, height);
  const matte = style.backgroundColor;
  const difference = mode === "difference";
  const seam = Math.round(width * (mode === "beside" ? 0.5 : cut / 100));
  let second: Context | undefined;
  try {
    const grid = difference ? null : checker(output, style);
    for (const index of [0, 1] as const) {
      // Difference blends two complete, opaque layers. A transparent pixel
      // on the upper layer must compare against the same matte as the lower.
      if (difference && index === 1) second = surface(width, height);
      const layer = second ?? output;
      layer.save();
      if (!difference) {
        layer.beginPath();
        layer.rect(index ? seam : 0, 0, index ? width - seam : seam, height);
        layer.clip();
      }
      layer.fillStyle = matte;
      layer.fillRect(0, 0, width, height);
      const frame = frames[index];
      layer.scale(width / size.width, height / size.height);
      layer.translate(frame.x + (mode === "beside" && index ? size.width / 2 : 0), frame.y);
      if (grid) {
        layer.fillStyle = grid;
        layer.fillRect(0, 0, frame.width, frame.height);
      }
      await read(index, (image) => layer.drawImage(image, 0, 0, frame.width, frame.height));
      layer.restore();
    }
    if (second) {
      output.globalCompositeOperation = "difference";
      output.drawImage(second.canvas, 0, 0);
    }
    return await output.canvas.convertToBlob({ type: "image/png" });
  } finally {
    output.canvas.width = 0;
    if (second) second.canvas.width = 0;
  }
}
