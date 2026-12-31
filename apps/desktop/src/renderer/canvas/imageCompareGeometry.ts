import type { Bounds, Camera, Point } from "./types";

export type Size = Pick<Bounds, "width" | "height">;
// x and y locate a detail in the original, as fractions of its width and height.
// Zoom is relative to each image's own fit, never a claim of equal pixel density.
export const fit: Camera = { x: 0.5, y: 0.5, zoom: 1 };
export const maxZoom = 32;

export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export function imageBounds(image: Size, pane: Size, view: Camera): Bounds {
  const scale = Math.min(pane.width / image.width, pane.height / image.height) * view.zoom;
  const width = image.width * scale;
  const height = image.height * scale;
  // A portrait and a landscape can hit different edges. Never pan either past its edge.
  function start(space: number, size: number, focus: number) {
    return size <= space ? (space - size) / 2 : clamp(space / 2 - focus * size, space - size, 0);
  }
  return {
    x: start(pane.width, width, view.x),
    y: start(pane.height, height, view.y),
    width,
    height,
  };
}

export function zoomAt(view: Camera, factor: number, pane: Size, frame: Bounds, at: Point): Camera {
  const zoom = clamp(view.zoom * factor, 1, maxZoom);
  if (zoom === 1) return fit;
  if (zoom === view.zoom) return view;
  // Keep the detail beneath the pointer still, even when the image was letterboxed.
  const edge = 0.5 / zoom;
  function focus(point: number, space: number, start: number, size: number) {
    const before = (point - start) / size;
    const offset = (point - space / 2) / (size * (zoom / view.zoom));
    return clamp(before - offset, edge, 1 - edge);
  }
  return {
    x: focus(at.x, pane.width, frame.x, frame.width),
    y: focus(at.y, pane.height, frame.y, frame.height),
    zoom,
  };
}

export function panBy(view: Camera, pane: Size, frame: Bounds, delta: Point): Camera {
  function move(focus: number, space: number, size: number, distance: number) {
    if (distance === 0) return focus;
    // When this image still fits on one axis, its partner might already scroll.
    const span = size > space ? size : space * view.zoom;
    const edge = space / (2 * span);
    return clamp(clamp(focus, edge, 1 - edge) - distance / span, edge, 1 - edge);
  }
  return {
    x: move(view.x, pane.width, frame.width, delta.x),
    y: move(view.y, pane.height, frame.height, delta.y),
    zoom: view.zoom,
  };
}

export function matchingPoint(point: Point, from: Bounds, to: Bounds): Point | null {
  const u = (point.x - from.x) / from.width;
  const v = (point.y - from.y) / from.height;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  return { x: to.x + u * to.width, y: to.y + v * to.height };
}
