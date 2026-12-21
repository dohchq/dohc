// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasInk } from "./CanvasInkLayer";
import { createMark, inkScene, liveInk } from "./canvasInk";
import type { Layout } from "../../canvasLayout";
import type { Bounds, CanvasContext, Placement } from "./types";

vi.mock("./canvasInk", async (original) => {
  const actual = await original<typeof import("./canvasInk")>();
  return { ...actual, inkScene: vi.fn(actual.inkScene) };
});

const asked = vi.hoisted(() => ({ image: vi.fn(async (..._: unknown[]) => new Uint8Array([1])) }));
vi.mock("./inkGeometry", async (original) => ({
  ...(await original<typeof import("./inkGeometry")>()),
  selectionImage: asked.image,
}));
vi.mock("../workbench/chatAttachments", () => ({
  addChatFiles: async () => ({ paths: ["Fair/Selection.png"] }),
}));
vi.mock("../bridge", () => ({ bridge: () => ({ createWorkspaceFile: async () => {} }) }));
vi.mock("./CanvasRoom", () => ({ appendDrawingDraft: () => true }));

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
  asked.image.mockClear();
});

afterEach(() => {
  cleanup();
  (engine.doc as Y.Doc | null)?.destroy();
  engine.doc = null;
});

function Stage(props: {
  placements: readonly Placement[];
  plane?: string;
  active?: boolean;
  canAsk?: boolean;
  cards?: Layout["cards"];
}) {
  return (
    <div className="cv-stage">
      <div className="cv-plane" style={{ transform: props.plane }} />
      <CanvasInk
        ctx={ctx}
        active={props.active ?? false}
        exists
        canAsk={props.canAsk ?? false}
        onReady={() => {}}
        close={() => {}}
        cards={props.cards ?? []}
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

// Two marks far apart with a widget in the gap between them. A box around all
// the marks would cover the gap widget; each mark on its own touches nothing.
const gap: Placement = { ...stock, id: "gap", bounds: { x: 400, y: 600, width: 100, height: 50 } };
const widgets = [stock, orders, gap];
const cards = widgets.map((p) => ({
  id: p.id,
  z: p.z,
  bounds: p.bounds,
  reference: p.id[0]!.repeat(43),
})) as unknown as Layout["cards"];
function drawApart() {
  const ink = liveInk(engine.doc as Y.Doc, folder);
  for (const x of [0, 1000])
    ink.add(
      createMark(
        "Rectangle",
        [
          { x, y: 600 },
          { x: x + 50, y: 650 },
        ],
        "#203b39",
        [],
        folder,
        0,
      ),
    );
}
const sent = () => {
  const [marks, nearby] = asked.image.mock.lastCall! as [{ box: Bounds }[], { id: string }[]];
  return { marks: marks.map((m) => m.box.x), nearby: nearby.map((c) => c.id) };
};

it("asks in Room from the Pen tool with every mark and the widgets each mark touches", async () => {
  drawApart();
  render(<Stage placements={widgets} cards={cards} active canAsk />);
  expect(screen.getByRole("button", { name: "Pen" }).getAttribute("aria-pressed")).toBe("true");
  const ask = screen.getByRole("button", { name: "Ask in Room" });
  expect(ask.hasAttribute("disabled")).toBe(false);
  fireEvent.click(ask);
  await waitFor(() => expect(asked.image).toHaveBeenCalledOnce());
  const { marks, nearby } = sent();
  expect(marks).toHaveLength(3);
  expect(nearby).toEqual(["stock", "orders"]);
});

// Pointer positions map one to one onto the drawing. Returns how to undo it.
function plainPointerGeometry() {
  const proto = SVGElement.prototype as unknown as Record<string, unknown>;
  const element = Element.prototype as unknown as Record<string, unknown>;
  const capture = element.setPointerCapture;
  proto.getScreenCTM = () => ({ a: 1, inverse: () => ({}) });
  element.setPointerCapture = () => {};
  vi.stubGlobal(
    "DOMPoint",
    class {
      constructor(
        readonly x: number,
        readonly y: number,
      ) {}
      matrixTransform() {
        return this;
      }
    },
  );
  return { proto, element, capture };
}

it("draws a Pen stroke on its own path and renders nothing until the pointer lifts", async () => {
  const { proto, element, capture } = plainPointerGeometry();
  try {
    let commits = 0;
    render(
      <Profiler id="ink" onRender={() => (commits += 1)}>
        <Stage placements={[stock, orders]} active />
      </Profiler>,
    );
    const surface = screen.getByLabelText("Canvas drawing");
    const stroke = () => document.querySelector(".cv-ink-world > path")!;
    fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 600, clientY: 600 });
    commits = 0;
    for (let i = 1; i <= 30; i += 1)
      fireEvent.pointerMove(surface, {
        pointerId: 1,
        clientX: 600 + i * 4,
        clientY: 600 + (i % 2) * 6,
      });
    expect(commits).toBe(0);
    // Thirty-one points so far: a curve through each of the twenty-nine between the ends.
    expect(stroke().getAttribute("d")).toMatch(/^M600 600 Q604 606 /);
    expect(stroke().getAttribute("d")!.split(" Q")).toHaveLength(30);
    expect(stroke().getAttribute("d")).toMatch(/ L720 600$/);
    // A move too short to see adds nothing.
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 720.5, clientY: 600 });
    expect(stroke().getAttribute("d")!.split(" Q")).toHaveLength(30);
    fireEvent.pointerUp(surface, { pointerId: 1, clientX: 724, clientY: 606 });
    expect(stroke().hasAttribute("d")).toBe(false);
    await waitFor(() => expect(document.querySelectorAll("[data-mark]")).toHaveLength(2));
    // The saved mark holds every point of the stroke.
    const saved = [...document.querySelectorAll("[data-mark] > path:not(.cv-ink-hit)")].at(-1)!;
    expect(saved.getAttribute("d")!.split(" Q")).toHaveLength(31);

    // Escape drops a stroke in progress and its path.
    fireEvent.pointerDown(surface, { button: 0, pointerId: 2, clientX: 100, clientY: 900 });
    fireEvent.pointerMove(surface, { pointerId: 2, clientX: 140, clientY: 900 });
    fireEvent.pointerMove(surface, { pointerId: 2, clientX: 180, clientY: 900 });
    expect(stroke().hasAttribute("d")).toBe(true);
    fireEvent.keyDown(surface.closest(".cv-stage")!, { key: "Escape" });
    expect(stroke().hasAttribute("d")).toBe(false);
    fireEvent.pointerUp(surface, { pointerId: 2, clientX: 200, clientY: 900 });
    expect(document.querySelectorAll("[data-mark]")).toHaveLength(2);

    // So does a gesture the system takes away, and nothing renders for it.
    fireEvent.pointerDown(surface, { button: 0, pointerId: 3, clientX: 100, clientY: 900 });
    fireEvent.pointerMove(surface, { pointerId: 3, clientX: 140, clientY: 900 });
    fireEvent.pointerMove(surface, { pointerId: 3, clientX: 180, clientY: 900 });
    commits = 0;
    fireEvent.pointerCancel(surface, { pointerId: 3 });
    fireEvent.lostPointerCapture(surface, { pointerId: 3 });
    expect(stroke().hasAttribute("d")).toBe(false);
    expect(commits).toBe(0);
    expect(document.querySelectorAll("[data-mark]")).toHaveLength(2);
  } finally {
    delete proto.getScreenCTM;
    element.setPointerCapture = capture;
    vi.unstubAllGlobals();
  }
});

it("narrows Ask in Room to the marks inside a marquee", async () => {
  const { proto, element, capture } = plainPointerGeometry();
  try {
    drawApart();
    render(<Stage placements={widgets} cards={cards} active canAsk />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const surface = screen.getByLabelText("Canvas drawing");
    fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: -40, clientY: 560 });
    fireEvent.pointerUp(surface, { pointerId: 1, clientX: 90, clientY: 690 });
    fireEvent.click(screen.getByRole("button", { name: "Ask in Room" }));
    await waitFor(() => expect(asked.image).toHaveBeenCalledOnce());
    const { marks, nearby } = sent();
    expect(marks).toHaveLength(1);
    expect(marks[0]).toBeLessThan(100);
    expect(nearby).toEqual([]);

    // An explicit marquee around empty space disables Ask in Room instead of sending everything.
    fireEvent.pointerDown(surface, { button: 0, pointerId: 2, clientX: 400, clientY: 800 });
    fireEvent.pointerUp(surface, { pointerId: 2, clientX: 500, clientY: 900 });
    expect(screen.getByRole("button", { name: "Ask in Room" }).hasAttribute("disabled")).toBe(true);

    // While a Text label input is open, Ask in Room stays disabled so unfinished text isn't dropped.
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    fireEvent.pointerDown(surface, { button: 0, pointerId: 3, clientX: 200, clientY: 200 });
    expect(screen.getByLabelText("Drawing text")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ask in Room" }).hasAttribute("disabled")).toBe(true);
  } finally {
    delete proto.getScreenCTM;
    element.setPointerCapture = capture;
    vi.unstubAllGlobals();
  }
});
