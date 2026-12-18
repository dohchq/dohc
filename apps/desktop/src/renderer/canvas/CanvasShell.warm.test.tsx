// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MAX_WARM_WIDGET_CANVASES, nextWarmCanvases, useWarmCanvases } from "./CanvasShell";

vi.mock("../bridge", () => ({ bridge: () => ({ platform: "win32" }) }));

const all = () => true;
type Home = { workspaceId: string; current: string | undefined };

it("keeps the current canvas and the one before it warm, and drops the older one for a third", () => {
  expect(MAX_WARM_WIDGET_CANVASES).toBe(2);
  let warm = nextWarmCanvases([], "heavy", all);
  warm = nextWarmCanvases(warm, "shop", all);
  expect(warm).toEqual(["shop", "heavy"]);
  // Going back and forth keeps both.
  warm = nextWarmCanvases(warm, "heavy", all);
  expect(warm).toEqual(["heavy", "shop"]);
  warm = nextWarmCanvases(warm, "fair", all);
  expect(warm).toEqual(["fair", "heavy"]);
  // Nothing changed: the same list, so nothing re-renders for it.
  expect(nextWarmCanvases(warm, "fair", all)).toBe(warm);
  // With no current canvas the rest stay until they are put away.
  expect(nextWarmCanvases(warm, undefined, all)).toBe(warm);
});

it("drops a settled, deleted or removed canvas at once, even the current one's neighbour", () => {
  const warm = ["fair", "heavy"];
  expect(nextWarmCanvases(warm, "fair", (canvas) => canvas !== "heavy")).toEqual(["fair"]);
  // Settling the current canvas moves to another; the settled one is gone in the same step.
  expect(nextWarmCanvases(warm, "shop", (canvas) => canvas !== "fair")).toEqual(["shop", "heavy"]);
  expect(nextWarmCanvases(warm, undefined, () => false)).toEqual([]);
});

it("unmounts a settled canvas's widgets in the render that settles it and starts over in another home", () => {
  let settled = new Set<string>();
  const { result, rerender } = renderHook(
    ({ workspaceId, current }: Home) =>
      useWarmCanvases(workspaceId, current, (canvas) => !settled.has(canvas)),
    { initialProps: { workspaceId: "home", current: "heavy" } as Home },
  );
  rerender({ workspaceId: "home", current: "shop" });
  expect(result.current).toEqual(["shop", "heavy"]);
  rerender({ workspaceId: "home", current: "heavy" });
  expect(result.current).toEqual(["heavy", "shop"]);
  // Settle Heavy: the next render leaves it out, and undoing the settle later doesn't bring it back warm.
  settled = new Set(["heavy"]);
  rerender({ workspaceId: "home", current: "shop" });
  expect(result.current).toEqual(["shop"]);
  settled = new Set();
  rerender({ workspaceId: "home", current: "shop" });
  expect(result.current).toEqual(["shop"]);
  rerender({ workspaceId: "other", current: "notes" });
  expect(result.current).toEqual(["notes"]);
  rerender({ workspaceId: "other", current: undefined });
  expect(result.current).toEqual(["notes"]);
});
