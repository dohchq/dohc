import { describe, expect, it } from "vitest";
import { planWindowPlacement, type WindowState } from "./windowState";

const PRIMARY = { x: 0, y: 0, width: 1920, height: 1080 };

const saved: WindowState = {
  bounds: { x: 100, y: 80, width: 1280, height: 800 },
  isMaximized: false,
};

describe("planWindowPlacement", () => {
  it("resets when the titlebar is above every display, even if the body is visible", () => {
    // The bottom 64px is visible, but the titlebar at y=-736 is unreachable:
    // the user can never drag the window back.
    const titlebarOffTop = {
      ...saved,
      bounds: { x: 100, y: -736, width: 1280, height: 800 },
    };
    expect(planWindowPlacement(titlebarOffTop, [PRIMARY]).bounds).toBeNull();
  });
});
