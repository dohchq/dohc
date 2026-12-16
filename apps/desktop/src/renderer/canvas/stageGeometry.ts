import type { Bounds, Camera, Placement, Point } from "./types";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const coordinate = (n: number) => clamp(n, -1_000_000, 1_000_000);
export const edges = ["n", "s", "e", "w", "nw", "ne", "se", "sw"] as const;
export type Edge = (typeof edges)[number];

export function world(camera: Camera, point: Point): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function zoomAt(camera: Camera, pivot: Point, factor: number): Camera {
  const zoom = clamp(camera.zoom * factor, 0.1, 3);
  if (zoom === camera.zoom) return camera;
  const anchor = world(camera, pivot);
  return { x: pivot.x - anchor.x * zoom, y: pivot.y - anchor.y * zoom, zoom };
}

export function viewport(rect: Pick<DOMRect, "width" | "height">) {
  return {
    center: { x: rect.width / 2, y: (rect.height + 56 - 74) / 2 },
    width: rect.width - 48,
    height: rect.height - 56 - 74 - 32,
  };
}

// The first widget starts in the middle. Let a second share the view
// without moving either the original widget or a manually chosen camera.
export function beside(
  first: Bounds,
  next: Bounds,
  area: Pick<Bounds, "width" | "height">,
): Bounds | null {
  const gap = 20;
  if (
    first.width + gap + next.width > area.width ||
    Math.max(first.height, next.height) > area.height
  )
    return null;
  const x = first.x + first.width + gap;
  const y = Math.round(first.y + (first.height - next.height) / 2);
  if (x > 1_000_000 || Math.abs(y) > 1_000_000) return null;
  return { ...next, x, y };
}

export function fitCamera(
  rect: DOMRect,
  placements: readonly Pick<Placement, "bounds">[],
  maxZoom = 1,
): Camera {
  if (!placements.length) return { x: 0, y: 0, zoom: 1 };
  const { width, height, center } = viewport(rect);
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const { bounds: b } of placements) {
    left = Math.min(left, b.x);
    top = Math.min(top, b.y);
    right = Math.max(right, b.x + b.width);
    bottom = Math.max(bottom, b.y + b.height);
  }
  const zoom = clamp(Math.min(width / (right - left), height / (bottom - top)), 0.1, maxZoom);
  return {
    x: center.x - ((left + right) * zoom) / 2,
    y: center.y - ((top + bottom) * zoom) / 2,
    zoom,
  };
}

export function adjust(b: Bounds, edge: Edge | undefined, dx: number, dy: number): Bounds {
  if (!edge) return { ...b, x: coordinate(b.x + dx), y: coordinate(b.y + dy) };
  const west = edge.includes("w");
  const north = edge.includes("n");
  const width = clamp(b.width + (west ? -dx : edge.includes("e") ? dx : 0), 240, 8000);
  const height = clamp(b.height + (north ? -dy : edge.includes("s") ? dy : 0), 160, 8000);
  const x = west ? coordinate(b.x + b.width - width) : b.x;
  const y = north ? coordinate(b.y + b.height - height) : b.y;
  return {
    x,
    y,
    width: west ? b.width + b.x - x : width,
    height: north ? b.height + b.y - y : height,
  };
}
