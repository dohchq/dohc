import { expect, it } from "vitest";
import { inkScene } from "./canvasInk";
import { playEdges, playRoute, readingOrder } from "./canvasPlayModel";
import { comparePaths, pathChoices } from "./canvasPlayPaths";
import { arrowMark, mark } from "./drawingScene.fixture";
import type { Placement } from "./types";

const widget = (id: string, x: number, y = 0): Placement => ({
  id,
  reference: id,
  bounds: { x, y, width: 300, height: 200 },
  z: 1,
  source: { kind: "file", path: id + ".md" },
});

it("reads only accepted widget arrows, including their labels and actual direction", () => {
  const folder = "canvas-Fair";
  const cards = [widget("gate", 0), widget("stall", 500)];
  const binding = {
    version: 1,
    folder,
    start: { id: "gate", u: 1, v: 0.5 },
    end: { id: "stall", u: 0, v: 0.5 },
  };
  const arrow = (over = {}, change = {}) =>
    arrowMark([300, 100], [500, 100], {
      customData: { dohc: { ...binding, ...change } },
      ...over,
    });
  const reversed = arrow({ startArrowhead: "arrow", endArrowhead: null });
  const twoWay = arrow({ startArrowhead: "arrow" });
  const scene = [
    reversed,
    twoWay,
    mark("text", { containerId: reversed.id, text: "To the\n entrance" }),
    mark("text", {
      containerId: twoWay.id,
      text: "Draft",
      customData: { dohc: { version: 1, folder, suggestion: "pending" } },
    }),
    mark("text", { containerId: twoWay.id, text: "Invisible", opacity: 0 }),
    arrow({}, { suggestion: "pending" }),
    arrow({}, { folder: "other" }),
    arrow({}, { end: { ...binding.end, id: "removed" } }),
    arrow({}, { end: undefined }),
    arrow({ isDeleted: true }),
    arrow({ opacity: 0 }),
    arrow({ endBinding: { elementId: "shape" } }),
  ];
  expect(playEdges(inkScene(scene, cards, folder), scene)).toEqual([
    { from: "stall", to: "gate", label: "To the entrance" },
    { from: "gate", to: "stall" },
    { from: "stall", to: "gate" },
  ]);
});

it("starts at an arrow root, folds duplicates, and doesn't invent links at a dead end", () => {
  const cards = [
    widget("extra", -500),
    widget("left", 0),
    widget("right", 500),
    widget("gate", 0, 300),
  ];
  const edges = [
    { from: "gate", to: "right" },
    { from: "gate", to: "left" },
    { from: "gate", to: "left", label: "Scenic" },
    { from: "gate", to: "gate" },
    { from: "extra", to: "missing" },
  ];
  const route = playRoute(readingOrder(cards), cards, edges);
  expect(route.start?.id).toBe("gate");
  expect(route.paths.get("gate")).toEqual([
    { from: "gate", to: "left", label: "Scenic" },
    { from: "gate", to: "right" },
  ]);
  expect(route.paths.has("left")).toBe(false);
});

it("reads uneven rows, follows moves and skips private, missing and relinked widgets", () => {
  const cards: Placement[] = [
    widget("right", 400, -18),
    widget("below", -120, 240),
    widget("left", 0, 0),
    widget("relabeled", 330),
    { ...widget("private", -200), privateThread: true },
    { ...widget("room", -200), source: { kind: "room" } },
    { ...widget("absent", -200), source: null },
    { ...widget("secret", -200), source: { kind: "browser", url: "", profile: "incognito" } },
  ];
  const moved = widget("right", 400, 800);
  const route = playRoute(
    readingOrder(cards),
    [...cards, moved, { ...widget("relabeled", 330), reference: "different" }],
    [{ from: "room", to: "below" }],
  );
  expect(route.spatial).toBe(true);
  expect(route.stops.map((p) => p.id)).toEqual(["left", "right", "below"]);
  expect(route.stops[1]).toBe(moved);
  expect(route.paths.get("left")).toEqual([{ from: "left", to: "right" }]);
});

it("keeps distinct instructions for the same leg from either route note", () => {
  const leg = { from: "market", to: "pier" };
  const van = { ...leg, label: "Van · tail lift" };
  const boat = { ...leg, label: "Boat · quay closed" };
  const taxi = { ...leg, label: "Boat · water taxi" };
  const paths = comparePaths([van], [boat, boat, taxi])!;
  expect(paths.edges).toEqual([
    { ...leg, label: "Van · tail lift / Boat · quay closed / Boat · water taxi" },
  ]);
  expect(paths.first.get("pier")).toBe(1);
  expect(paths.second.get("pier")).toBe(1);
});

it("keeps longer alternatives but drops steps that can only finish by retracing the trail", () => {
  const a = [
    { from: "a", to: "b" },
    { from: "a", to: "c" },
    { from: "a", to: "d" },
    { from: "a", to: "e" },
    { from: "d", to: "a" },
  ];
  const b = [
    { from: "b", to: "c" },
    { from: "c", to: "end" },
    { from: "end", to: "a" },
  ];
  const paths = comparePaths(a, b, "a")!;
  expect(paths.suggested).toBe("end");
  expect(paths.needsBoth("c")).toBe(false);
  expect(paths.needsBoth("e")).toBe(false);
  expect(paths.together.get("end")).toBe(2);
  expect(pathChoices(paths.edges, a.slice(0, 4), "end", new Set(["a"]))).toEqual([a[1], a[0]]);
  expect(pathChoices(paths.edges, [b[2]!], "end", new Set(["a", "c", "end"]))).toEqual([]);
  expect(comparePaths([], [], "a")!.together.has("end")).toBe(false);
});
