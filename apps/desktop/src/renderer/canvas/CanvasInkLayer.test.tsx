// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasInk } from "./CanvasInkLayer";
import { createMark, inkScene, liveInk } from "./canvasInk";
import type { Bounds, CanvasContext, Placement } from "./types";

vi.mock("./canvasInk", async (original) => {
  const actual = await original<typeof import("./canvasInk")>();
  return { ...actual, inkScene: vi.fn(actual.inkScene) };
});

const engine = vi.hoisted(() => ({ doc: null as unknown }));
vi.mock("../collab/useEngineDoc", () => ({
  useEngineDoc: () => ({
    doc: engine.doc,
    available: true,
    opening: false,
    engineMayEdit: true,
    readOnlyReason: null,
    changedOutside: false,
    saveError: null,
    saveState: {},
    deletedWhileEditing: false,
    flushPendingLocalUpdates: async () => {},
  }),
}));

const folder = "Fair";
const ctx = {
  folder,
  workspaceId: "workspace",
  versionEpoch: 0,
  channel: { id: "channel" },
  report: vi.fn(),
  notice: vi.fn(),
  refresh: vi.fn(),
} as unknown as CanvasContext;
const stock: Placement = {
  id: "stock",
  source: { kind: "app", path: "inventory" },
  z: 1,
  bounds: { x: 10, y: 20, width: 300, height: 200 },
};
const orders: Placement = { ...stock, id: "orders", bounds: { ...stock.bounds, x: 500 } };

beforeEach(() => {
  const doc = new Y.Doc();
  // An arrow from the right edge of Stock to the left edge of Orders.
  liveInk(doc, folder).add(
    createMark(
      "Arrow",
      [
        { x: 308, y: 120 },
        { x: 504, y: 40 },
      ],
      "#203b39",
      [stock, orders],
      folder,
      10,
    ),
  );
  engine.doc = doc;
  vi.mocked(inkScene).mockClear();
});

afterEach(() => {
  cleanup();
  (engine.doc as Y.Doc | null)?.destroy();
  engine.doc = null;
});

function Stage(props: { placements: readonly Placement[]; plane?: string; active?: boolean }) {
  return (
    <div className="cv-stage">
      <div className="cv-plane" style={{ transform: props.plane }} />
      <CanvasInk
        ctx={ctx}
        active={props.active ?? false}
        exists
        canAsk={false}
        onReady={() => {}}
        close={() => {}}
        cards={[]}
        boundsRef={{ current: undefined as Bounds | undefined }}
        placements={props.placements}
      />
    </div>
  );
}

const arrow = () => document.querySelector<SVGGElement>("[data-mark]")!;
const line = () => arrow().querySelector("path")!.getAttribute("d");

it("starts aligned with widgets when ink mounts after the canvas has moved", () => {
  render(<Stage placements={[stock, orders]} plane="translate(120px, -40px) scale(0.75)" />);
  expect(document.querySelector<SVGGElement>(".cv-ink-world")!.style.transform).toBe(
    "translate(120px, -40px) scale(0.75)",
  );
});

it("keeps the drawing when the canvas re-renders with the same widget frames", () => {
  const { rerender } = render(<Stage placements={[stock, orders]} />);
  const calls = vi.mocked(inkScene).mock.calls.length;
  const before = line();
  const mark = arrow();
  // A new list with new objects, and a raised z, as the Desk rebuilds it.
  rerender(<Stage placements={[{ ...stock, z: 4 }, { ...orders }]} />);
  rerender(<Stage placements={[{ ...stock }, { ...orders, source: { ...orders.source! } }]} />);
  expect(vi.mocked(inkScene).mock.calls.length).toBe(calls);
  expect(arrow()).toBe(mark);
  expect(line()).toBe(before);
});

it("redraws a bound arrow when its widget moves, loses its source or leaves the canvas", () => {
  const { rerender } = render(<Stage placements={[stock, orders]} />);
  const scene = vi.mocked(inkScene);
  const calls = scene.mock.calls.length;
  const before = line();
  expect(arrow().getAttribute("stroke-dasharray")).toBeNull();

  const moved = { ...stock, bounds: { ...stock.bounds, y: 60 } };
  rerender(<Stage placements={[moved, orders]} />);
  expect(scene.mock.calls.length).toBe(calls + 1);
  expect(line()).not.toBe(before);

  const gone = { ...moved, source: null };
  rerender(<Stage placements={[gone, orders]} />);
  expect(scene.mock.calls.length).toBe(calls + 2);
  expect(scene.mock.lastCall![1]).toEqual([gone, orders]);

  rerender(<Stage placements={[orders]} />);
  expect(scene.mock.calls.length).toBe(calls + 3);
  expect(arrow().getAttribute("stroke-dasharray")).toBe("6 6");
});

it("shares one hatch pattern per fill color across every filled mark", () => {
  const ink = liveInk(engine.doc as Y.Doc, folder);
  for (let i = 0; i < 6; i++)
    ink.add(
      createMark(
        i % 2 ? "Ellipse" : "Rectangle",
        [
          { x: i * 60, y: 300 },
          { x: i * 60 + 50, y: 350 },
        ],
        "#203b39",
        [],
        folder,
        0,
        undefined,
        i % 3 ? "#a5d8be" : "#ffd27b",
      ),
    );
  render(<Stage placements={[stock, orders]} />);
  expect(document.querySelectorAll("[data-mark]")).toHaveLength(7);
  const patterns = [...document.querySelectorAll("pattern")];
  expect(patterns).toHaveLength(2);
  const ids = new Set(patterns.map((p) => `url(#${p.id})`));
  const hatched = [...document.querySelectorAll("[clip-path] > path")];
  expect(hatched).toHaveLength(6);
  for (const path of hatched) expect(ids.has(path.getAttribute("fill")!)).toBe(true);
});

it("adds stroke hit targets only while Draw is on", () => {
  const { rerender } = render(<Stage placements={[stock, orders]} />);
  expect(document.querySelector(".cv-ink-hit")).toBeNull();
  rerender(<Stage placements={[stock, orders]} active />);
  expect(document.querySelectorAll(".cv-ink-hit")).toHaveLength(1);
  rerender(<Stage placements={[stock, orders]} />);
  expect(document.querySelector(".cv-ink-hit")).toBeNull();
});
