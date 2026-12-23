import { describe, expect, it } from "vitest";
import { canvasRows, fitCamera, reveal, zoomAt } from "./canvasGeometry";

const stage = { width: 1280, height: 800 };
const placed = (id: string, x: number, y: number, width = 400, height = 300, z = 0) => ({
  id,
  z,
  bounds: { x, y, width, height },
});

describe("the canvas camera", () => {
  it("shows every widget between the bar and the tabs, never larger than life", () => {
    const cards = [placed("a", -900, -500), placed("b", 2200, 1400)];
    const camera = fitCamera(stage, cards);
    for (const { bounds } of cards) {
      expect(camera.x + bounds.x * camera.zoom).toBeGreaterThanOrEqual(0);
      expect(camera.y + bounds.y * camera.zoom).toBeGreaterThanOrEqual(56);
      expect(camera.x + (bounds.x + bounds.width) * camera.zoom).toBeLessThanOrEqual(1280);
      expect(camera.y + (bounds.y + bounds.height) * camera.zoom).toBeLessThanOrEqual(800 - 74);
    }
    expect(fitCamera(stage, [placed("a", 0, 0, 240, 160)]).zoom).toBe(1);
    expect(fitCamera(stage, [])).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it("keeps the point under the pointer still while zooming, within its limits", () => {
    const camera = { x: 40, y: 80, zoom: 1 },
      pivot = { x: 300, y: 200 };
    const closer = zoomAt(camera, pivot, 2);
    expect((pivot.x - closer.x) / closer.zoom).toBeCloseTo(pivot.x - camera.x);
    expect((pivot.y - closer.y) / closer.zoom).toBeCloseTo(pivot.y - camera.y);
    expect(zoomAt(camera, pivot, 100).zoom).toBe(3);
    expect(zoomAt(camera, pivot, 0.001).zoom).toBe(0.1);
  });

  it("moves only as far as a widget outside the view needs", () => {
    const camera = { x: 0, y: 0, zoom: 1 };
    const show = (x: number, y: number) => {
      const { bounds } = placed("a", x, y);
      return reveal(camera, stage, bounds, bounds);
    };
    expect(show(100, 100)).toBe(camera);
    expect(show(1200, 100)).toEqual({ x: -344, y: 0, zoom: 1 });
    expect(show(-50, 0)).toEqual({ x: 74, y: 68, zoom: 1 });
  });

  it("shows the focused control of a widget larger than the view", () => {
    const { bounds } = placed("room", 100, 100, 434, 900);
    const box = { x: 120, y: 940, width: 300, height: 40 };
    const camera = { x: 0, y: -400, zoom: 1 };
    expect(reveal(camera, stage, bounds, box)).toBe(camera);
    expect(reveal({ x: 0, y: 0, zoom: 1 }, stage, bounds, box)).toEqual({ x: 0, y: -266, zoom: 1 });
  });
});

describe("the narrow list", () => {
  const ids = (rows: { id: string }[][]) => rows.map((row) => row.map(({ id }) => id));
  it("reads top to bottom and keeps neighbours side by side only where they fit", () => {
    const cards = [placed("low", 0, 700), placed("right", 420, 10), placed("left", 0, 20)];
    expect(ids(canvasRows(cards, 600))).toEqual([["left", "right"], ["low"]]);
    expect(ids(canvasRows(cards, 300))).toEqual([["right"], ["left"], ["low"]]);
  });
});
