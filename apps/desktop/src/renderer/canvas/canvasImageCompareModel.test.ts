import { expect, it } from "vitest";
import type { Placement } from "./types";
import { canCompareImages, imagePair } from "./canvasImageCompareModel";
import { fit, imageBounds, matchingPoint, panBy, zoomAt } from "./imageCompareGeometry";

it("offers Compare only for two different resolved image files in the owner’s home", () => {
  const file = (path: string): Placement => ({
    id: path,
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    z: 1,
    source: { kind: "file", path },
  });
  const a = file("Day/Light #1.SVG");
  const b = file("Night/Light #1.SVG");
  expect(canCompareImages([a, b])).toBe(true);
  const right = { ...a, bounds: { ...a.bounds, x: 450 } };
  expect(imagePair([right, b])).toEqual([b.source, a.source]);
  const wrapped = { ...b, bounds: { ...b.bounds, y: 320 } };
  expect(imagePair([wrapped, right])).toEqual([a.source, b.source]);
  expect(canCompareImages([file("scan.BMP"), file("edit.avif")])).toBe(true);
  expect(canCompareImages([a])).toBe(false);
  expect(canCompareImages([a, b, file("third.jpg")])).toBe(false);
  expect(canCompareImages([a, { ...a, id: "alias" }])).toBe(false);
  const same = [a, b].map((p) => ({
    ...p,
    source: { kind: "file" as const, path: p.id, expectedObjectId: "same" },
  }));
  expect(canCompareImages(same)).toBe(false);
  expect(canCompareImages([a, { ...b, source: null }])).toBe(false);
  expect(canCompareImages([a, { ...b, source: { kind: "app", path: "demo.png" } }])).toBe(false);
  for (const path of ["B.md", "shared-with-me/B.png", "https://example.org/B.png", "../B.jpg"]) {
    expect(canCompareImages([a, file(path)])).toBe(false);
  }
});

it("maps a detail between portrait and landscape without stretching or pointing in the letterbox", () => {
  const pane = { width: 600, height: 400 };
  const tall = { width: 400, height: 800 };
  const wide = { width: 1200, height: 400 };
  const portrait = imageBounds(tall, pane, fit);
  const landscape = imageBounds(wide, pane, fit);
  expect(portrait).toEqual({ x: 200, y: 0, width: 200, height: 400 });
  expect(landscape).toEqual({ x: 0, y: 100, width: 600, height: 200 });
  expect(matchingPoint({ x: 350, y: 100 }, portrait, landscape)).toEqual({ x: 450, y: 150 });
  expect(matchingPoint({ x: 100, y: 100 }, portrait, landscape)).toBeNull();

  const view = zoomAt(fit, 4, pane, portrait, { x: 325, y: 100 });
  const enlarged = imageBounds(tall, pane, view);
  expect(matchingPoint({ x: 325, y: 100 }, portrait, enlarged)).toEqual({ x: 325, y: 100 });
  const other = imageBounds(wide, pane, view);
  expect(matchingPoint({ x: 300, y: 200 }, enlarged, other)).toEqual({ x: 300, y: 200 });

  // A long drag on one must not lose the other, even at very different scales.
  const edge = panBy(view, pane, enlarged, { x: -5000, y: 5000 });
  for (const image of [wide, tall]) {
    const bounds = imageBounds(image, pane, edge);
    expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(pane.width);
    expect(bounds.y).toBe(0);
  }
  expect(zoomAt(edge, 0.1, pane, enlarged, { x: 0, y: 0 })).toEqual(fit);
});
