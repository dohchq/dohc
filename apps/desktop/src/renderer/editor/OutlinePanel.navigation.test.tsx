// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOutlineHeadingTarget } from "./OutlinePanel";

// Every `moveCursorTo` the editor asked for. The block seam must ask for
// none — an external jump reveals a passage, it does not take the caret.
const revealCalls: Array<number | undefined> = [];
vi.mock("./OutlinePanel", async (importActual) => {
  const actual = await importActual<typeof import("./OutlinePanel")>();
  return {
    ...actual,
    revealDocPosition: (
      editor: Parameters<typeof actual.revealDocPosition>[0],
      pos: Parameters<typeof actual.revealDocPosition>[1],
      resolveElement: () => HTMLElement | null,
      moveCursorTo?: number,
    ) => {
      revealCalls.push(moveCursorTo);
      return actual.revealDocPosition(editor, pos, resolveElement, moveCursorTo);
    },
  };
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 0)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
});

afterEach(() => {
  revealCalls.length = 0;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveOutlineHeadingTarget", () => {
  const headings = [
    { level: 2, text: "Plan", pos: 2 },
    { level: 2, text: "Plan", pos: 20 },
    { level: 2, text: "Café plan", pos: 40 },
  ];

  it("uses workspace heading anchors and exact duplicate occurrences", () => {
    expect(resolveOutlineHeadingTarget(headings, { anchor: "plan", occurrence: 1 })).toEqual(
      headings[1],
    );
    expect(resolveOutlineHeadingTarget(headings, { anchor: "plan-1" })).toEqual(headings[1]);
  });
});
