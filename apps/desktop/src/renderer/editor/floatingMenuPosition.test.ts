import { describe, expect, it } from "vitest";
import { resolveFloatingMenuPosition } from "./floatingMenuPosition";

describe("resolveFloatingMenuPosition", () => {
  it("flips above and clamps the left edge inside the viewport", () => {
    expect(
      resolveFloatingMenuPosition({
        cursorRect: { left: 790, top: 500, bottom: 520 },
        viewportWidth: 800,
        viewportHeight: 600,
        menuWidth: 240,
        menuMaxHeight: 180,
      }),
    ).toEqual({ x: 548, y: 314, maxHeight: 180, maxWidth: 240, placement: "above", bottom: 106 });
  });

  it("stays inside the given bounds, flipping above when they end below the cursor", () => {
    expect(
      resolveFloatingMenuPosition({
        cursorRect: { left: 10, top: 300, bottom: 320 },
        viewportWidth: 800,
        viewportHeight: 600,
        bounds: { top: 50, left: 100, right: 700, bottom: 400 },
        menuWidth: 240,
        menuMaxHeight: 180,
      }),
    ).toEqual({ x: 112, y: 114, maxHeight: 180, maxWidth: 240, placement: "above", bottom: 306 });
  });

  it("shrinks to the larger side when neither side has full height", () => {
    expect(
      resolveFloatingMenuPosition({
        cursorRect: { left: 20, top: 180, bottom: 200 },
        viewportWidth: 360,
        viewportHeight: 320,
        menuWidth: 320,
        menuMaxHeight: 300,
      }),
    ).toEqual({ x: 20, y: 12, maxHeight: 162, maxWidth: 320, placement: "above", bottom: 146 });
  });
});

it("keeps a menu at its minimum height, inside its bounds when they hold it, on screen when not", () => {
  const input = { viewportWidth: 1440, viewportHeight: 700, menuMaxHeight: 140, menuMinHeight: 46 };
  const sliver = resolveFloatingMenuPosition({
    ...input,
    bounds: { top: 0, left: 0, right: 1440, bottom: 72 },
    cursorRect: { left: 400, top: 46, bottom: 70 },
  });
  expect(sliver.maxHeight).toBe(46);
  expect(sliver.y).toBeGreaterThanOrEqual(0);
  expect(sliver.y + sliver.maxHeight).toBeLessThanOrEqual(72);
  const strip = resolveFloatingMenuPosition({
    ...input,
    bounds: { top: 664, left: 0, right: 1440, bottom: 700 },
    cursorRect: { left: 400, top: 907, bottom: 926 },
  });
  expect(strip.y).toBeGreaterThanOrEqual(0);
  expect(strip.y + strip.maxHeight).toBeLessThanOrEqual(700);
});
