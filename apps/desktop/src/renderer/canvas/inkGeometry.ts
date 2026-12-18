import type { Bounds } from "./types";
import { inkBounds, inkPathData } from "@dohc/excalidraw-scene/canvas";
export { inkBounds, inkPathData };
import { drawingPalette } from "../tokens";
import type { Mark } from "./canvasInk";

// Redraw only known geometry. No live document, iframe or Room pixels enter the attachment.
export async function selectionImage(marks: Mark[], cards: { bounds: Bounds }[]) {
  await document.fonts.load("20px CanvasHand");
  const area = inkBounds([...marks.map((m) => m.box), ...cards.map((c) => c.bounds)])!;
  const scale = Math.min(2, 1600 / (Math.max(area.width, area.height) + 64));
  const image = document.createElement("canvas");
  image.width = Math.ceil((area.width + 64) * scale);
  image.height = Math.ceil((area.height + 64) * scale);
  const g = image.getContext("2d")!;
  g.fillStyle = drawingPalette.paper;
  g.fillRect(0, 0, image.width, image.height);
  g.scale(scale, scale);
  g.translate(32 - area.x, 32 - area.y);
  g.strokeStyle = drawingPalette.outline;
  g.fillStyle = drawingPalette.label;
  g.font = "16px sans-serif";
  for (const [i, { bounds: b }] of cards.entries()) {
    g.strokeRect(b.x, b.y, b.width, b.height);
    g.fillText("Widget " + (i + 1), b.x + 12, b.y + 24);
  }
  g.lineWidth = 2.7;
  g.lineJoin = "round";
  g.lineCap = "round";
  for (const m of marks) {
    g.save();
    if (m.angle) {
      const x = m.localBox.x + m.localBox.width / 2,
        y = m.localBox.y + m.localBox.height / 2;
      g.translate(x, y);
      g.rotate(m.angle);
      g.translate(-x, -y);
    }
    g.strokeStyle = g.fillStyle = drawingPalette.ink;
    if (m.strokeColor?.match(/^#[a-f0-9]{6}$/i)) g.strokeStyle = g.fillStyle = m.strokeColor;
    if (m.type === "text") {
      g.font = "20px CanvasHand, sans-serif";
      for (const [i, line] of (m.text ?? "").split("\n").entries())
        g.fillText(line, m.localBox.x, m.localBox.y + 20 + i * 25);
    } else {
      const path = new Path2D(inkPathData(m.type, m.localBox, m.points));
      if (m.backgroundColor?.match(/^#[a-f0-9]{6}$/i)) {
        g.fillStyle = m.backgroundColor;
        g.globalAlpha = 0.35;
        g.fill(path);
        g.globalAlpha = 1;
      }
      g.stroke(path);
      if (m.type === "arrow" && m.bind?.start && m.points[0]) {
        g.beginPath();
        g.arc(m.points[0].x, m.points[0].y, 5, 0, Math.PI * 2);
        g.fillStyle = g.strokeStyle;
        g.fill();
      }
    }
    g.restore();
  }
  const blob = await new Promise<Blob>((resolve, reject) =>
    image.toBlob((b) => (b ? resolve(b) : reject(Error("Could not render the selected marks.")))),
  );
  return new Uint8Array(await blob.arrayBuffer());
}
