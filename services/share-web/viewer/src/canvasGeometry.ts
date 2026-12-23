import type { Card } from "@dohc/workspace-contracts/canvas";

// The desktop's stageGeometry and the phone's canvasRows, as pure copies. They move to one shared package
// once the open canvas changes to those files land.

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Placed = Pick<Card, "id" | "z" | "bounds">;
export type Camera = Point & { zoom: number };

/** Room for the bar above the canvas and the tabs below it. */
const TOP = 56,
  BOTTOM = 74;
const GAP = 12;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function zoomAt(camera: Camera, pivot: Point, factor: number): Camera {
  const zoom = clamp(camera.zoom * factor, 0.1, 3);
  if (zoom === camera.zoom) return camera;
  const scale = zoom / camera.zoom;
  return {
    x: pivot.x - (pivot.x - camera.x) * scale,
    y: pivot.y - (pivot.y - camera.y) * scale,
    zoom,
  };
}

/** The camera that shows every placement, never larger than life. */
export function fitCamera(stage: Size, placements: readonly Pick<Placed, "bounds">[]): Camera {
  if (!placements.length) return { x: 0, y: 0, zoom: 1 };
  const all = placements.map(({ bounds }) => bounds);
  const left = Math.min(...all.map((b) => b.x)),
    top = Math.min(...all.map((b) => b.y)),
    right = Math.max(...all.map((b) => b.x + b.width)),
    bottom = Math.max(...all.map((b) => b.y + b.height));
  const zoom = clamp(
    Math.min(
      (stage.width - 48) / (right - left),
      (stage.height - TOP - BOTTOM - 32) / (bottom - top),
    ),
    0.1,
    1,
  );
  return {
    x: stage.width / 2 - ((left + right) * zoom) / 2,
    y: (stage.height + TOP - BOTTOM) / 2 - ((top + bottom) * zoom) / 2,
    zoom,
  };
}

/**
 * The least pan that brings a placement into view. One larger than the view gives way to the control in it
 * that has focus, and a control larger still shows its top left.
 */
export function reveal(
  camera: Camera,
  stage: Size,
  placement: Card["bounds"],
  control: Card["bounds"],
): Camera {
  const shift = (start: number, length: number, min: number, max: number) =>
    start < min || length > max - min ? min - start : Math.min(0, max - start - length);
  const { zoom } = camera;
  const fits =
    placement.width * zoom <= stage.width - 48 &&
    placement.height * zoom <= stage.height - TOP - BOTTOM - 24;
  const b = fits ? placement : control;
  const dx = shift(camera.x + b.x * zoom, b.width * zoom, 24, stage.width - 24);
  const dy = shift(camera.y + b.y * zoom, b.height * zoom, TOP + 12, stage.height - BOTTOM - 12);
  return dx || dy ? { x: camera.x + dx, y: camera.y + dy, zoom } : camera;
}

/** Top to bottom. Neighbouring columns stay side by side where there is room for both. */
export function canvasRows<T extends Placed>(cards: readonly T[], width: number): T[][] {
  const ordered = [...cards].sort(
    (a, b) =>
      a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x || b.z - a.z || a.id.localeCompare(b.id),
  );
  const rows: T[][] = [];
  const pair = width >= 296 + GAP;
  for (let i = 0; i < ordered.length; i++) {
    const first = ordered[i]!,
      second = ordered[i + 1];
    if (pair && second) {
      const a = first.bounds,
        b = second.bounds;
      if (
        (a.x + a.width <= b.x || b.x + b.width <= a.x) &&
        b.y - a.y < Math.min(a.height, b.height) / 2
      ) {
        rows.push(a.x < b.x ? [first, second] : [second, first]);
        i++;
        continue;
      }
    }
    rows.push([first]);
  }
  return rows;
}
