import { describe, expect, it, vi } from "vitest";
import {
  createDebouncedSaver,
  parseWindowState,
  planWindowPlacement,
  type WindowState,
} from "./windowState";

const PRIMARY = { x: 0, y: 0, width: 1920, height: 1080 };
const SECOND = { x: 1920, y: 0, width: 1280, height: 1024 };

const saved: WindowState = {
  bounds: { x: 100, y: 80, width: 1280, height: 800 },
  isMaximized: false,
};

describe("parseWindowState", () => {
  it("rejects missing, corrupt, and foreign-shaped input", () => {
    expect(parseWindowState(null)).toBeNull();
    expect(parseWindowState("")).toBeNull();
    expect(parseWindowState("not json")).toBeNull();
    expect(parseWindowState("{}")).toBeNull();
    expect(parseWindowState('{"bounds":{"x":0,"y":0}}')).toBeNull();
    expect(parseWindowState('{"bounds":{"x":"0","y":0,"width":1280,"height":800}}')).toBeNull();
    expect(parseWindowState('{"bounds":{"x":0,"y":0,"width":1e999,"height":800}}')).toBeNull();
  });

  it("rejects bounds below the window minimum", () => {
    expect(parseWindowState('{"bounds":{"x":0,"y":0,"width":200,"height":100}}')).toBeNull();
  });
});

describe("planWindowPlacement", () => {
  it("resets to centered default when off every display", () => {
    const offscreen = { ...saved, bounds: { ...saved.bounds, x: 4000, y: 3000 } };
    expect(planWindowPlacement(offscreen, [PRIMARY]).bounds).toBeNull();
    expect(planWindowPlacement(saved, [SECOND]).bounds).not.toEqual(saved.bounds);
  });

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

describe("createDebouncedSaver", () => {
  it("coalesces a burst into one trailing save and flushes on demand", () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const saver = createDebouncedSaver(save, 400);
    saver.schedule();
    saver.schedule();
    saver.schedule();
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(save).toHaveBeenCalledTimes(1);

    saver.schedule();
    saver.flush();
    expect(save).toHaveBeenCalledTimes(2);
    saver.flush();
    expect(save).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
