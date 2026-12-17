import type { Bounds, Point } from "./types";
import { drawingPalette } from "../tokens";
import type { Mark } from "./canvasInk";

export function inkBounds(boxes: Bounds[]): Bounds | undefined {
  if (!boxes.length) return;
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const b of boxes) {
    x = Math.min(x, b.x);
    y = Math.min(y, b.y);
    right = Math.max(right, b.x + b.width);
    bottom = Math.max(bottom, b.y + b.height);
  }
  return { x, y, width: right - x, height: bottom - y };
}

export function arrowBend(a: Point, b: Point) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const bow = Math.min(0.22, 62 / Math.max(1, Math.hypot(dx, dy)));
  return { x: (a.x + b.x) / 2 + dy * bow, y: (a.y + b.y) / 2 - dx * bow };
}
export function inkPathData(type: string, b: Bounds, points: Point[]) {
  const { x, y, width: w, height: h } = b;
  const r = x + w,
    d = y + h,
    c = x + w / 2,
    m = y + h / 2;
  if (type === "ellipse")
    return `M${x} ${m} a${w / 2} ${h / 2} 0 1 0 ${w} 0 a${w / 2} ${h / 2} 0 1 0 ${-w} 0`;
  if (type === "diamond") return `M${x} ${m} L${c} ${y} L${r} ${m} L${c} ${d} Z`;
  if (type === "rectangle") {
    const a = Math.min(18, w / 4, h / 4);
    return `M${x + a} ${y} Q${c} ${y - a * 0.09} ${r - a} ${y} Q${r} ${y} ${r} ${y + a} L${r} ${d - a} Q${r} ${d} ${r - a} ${d} Q${c} ${d + a * 0.09} ${x + a} ${d} Q${x} ${d} ${x} ${d - a} L${x} ${y + a} Q${x} ${y} ${x + a} ${y}Z`;
  }
  if (points.length < 2) return "";
  const first = points[0]!,
    last = points.at(-1)!;
  let result = `M${first.x} ${first.y}`;
  const bend = type === "arrow" && points.length === 2 ? arrowBend(first, last) : undefined;
  if (bend) result += ` Q${bend.x} ${bend.y} ${last.x} ${last.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i]!,
      next = points[i + 1]!;
    result += ` Q${a.x} ${a.y} ${(a.x + next.x) / 2} ${(a.y + next.y) / 2}`;
  }
  if (!bend) result += ` L${last.x} ${last.y}`;
  if (type === "arrow") {
    const a = bend ?? points.at(-2)!,
      dx = last.x - a.x,
      dy = last.y - a.y,
      len = Math.hypot(dx, dy);
    if (!len) return result;
    const k = Math.min(0.35, 19 / len),
      u = dx * k,
      v = dy * k;
    const tip = (side: number) =>
      `M${last.x} ${last.y} q${-0.5 * u - side * 0.18 * v} ${-0.5 * v + side * 0.18 * u} ${-u - side * 0.51 * v} ${-v + side * 0.51 * u}`;
    result += tip(-1) + tip(1);
  }
  return result;
}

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
      const x = m.box.x + m.box.width / 2,
        y = m.box.y + m.box.height / 2;
      g.translate(x, y);
      g.rotate(m.angle);
      g.translate(-x, -y);
    }
    g.strokeStyle = g.fillStyle = drawingPalette.ink;
    if (m.strokeColor?.match(/^#[a-f0-9]{6}$/i)) g.strokeStyle = g.fillStyle = m.strokeColor;
    if (m.type === "text") {
      g.font = "20px CanvasHand, sans-serif";
      for (const [i, line] of (m.text ?? "").split("\n").entries())
        g.fillText(line, m.box.x, m.box.y + 20 + i * 25);
    } else {
      const path = new Path2D(inkPathData(m.type, m.box, m.points));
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
