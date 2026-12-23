// @vitest-environment jsdom
import { openElements, restoreUpdate } from "@dohc/excalidraw-scene/opening";
import { isInvisiblySmallElement, restoreElements } from "@excalidraw/excalidraw";
import { expect, it } from "vitest";
import newElements from "../../../../packages/excalidraw-scene/fixtures/excalidraw-elements.json";

type Source = Parameters<typeof isInvisiblySmallElement>[0];

const open = (elements: readonly object[]) =>
  openElements(elements as Source[], { restoreElements, isInvisiblySmallElement });

/** What Excalidraw itself runs over the scene it mounts. */
const mount = (elements: ReturnType<typeof open>) =>
  restoreElements(elements, null, { repairBindings: true, deleteInvisibleElements: true });

const revisions = (elements: readonly object[]) =>
  (elements as Source[]).map((e) => [e.id, e.version, e.versionNonce, e.updated, e.isDeleted]);

/** An element as Excalidraw 0.18.1 wrote it. */
const old = (id: string, type: string, index: string, extra: object = {}) => ({
  id,
  type,
  x: 0,
  y: 0,
  width: 160,
  height: 80,
  angle: 0,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 2,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  index,
  roundness: null,
  seed: 11,
  version: 7,
  versionNonce: 1234,
  isDeleted: false,
  boundElements: null,
  updated: 1_700_000_000_000,
  link: null,
  locked: false,
  ...extra,
});
const oldText = (id: string, index: string, extra: object) =>
  old(id, "text", index, {
    text: "Label",
    originalText: "Label",
    fontSize: 20,
    fontFamily: 5,
    textAlign: "center",
    verticalAlign: "middle",
    containerId: null,
    autoResize: true,
    lineHeight: 1.25,
    ...extra,
  });

it("mounts a 0.18.1 drawing without giving any element a new revision", () => {
  const box = old("box", "rectangle", "a2", {
    boundElements: [
      { id: "label", type: "text" },
      { id: "arrow", type: "arrow" },
    ],
  });
  const label = oldText("label", "a0", { containerId: "box" });
  const arrow = old("arrow", "arrow", "a3", {
    x: 170,
    points: [
      [0, 0],
      [140, 0],
    ],
    lastCommittedPoint: null,
    startBinding: { elementId: "box", focus: 0, gap: 10 },
    endBinding: null,
    startArrowhead: null,
    endArrowhead: "arrow",
    elbowed: false,
  });
  const pen = old("pen", "freedraw", "a4", {
    points: [
      [0, 0],
      [40, 30],
    ],
    pressures: [],
    simulatePressure: true,
    lastCommittedPoint: [40, 30],
  });
  const opened = open([
    label,
    box,
    arrow,
    pen,
    old("speck", "rectangle", "a5", { width: 0, height: 0 }),
    oldText("blank", "a6", { text: "", originalText: "" }),
  ]);

  // The label belongs right after its box. What nobody can see is left out instead of deleted.
  expect(opened.map((e) => e.id)).toEqual(["box", "label", "arrow", "pen"]);
  expect(revisions(opened)).toEqual(revisions([box, label, arrow, pen]));
  expect(revisions(mount(opened))).toEqual(revisions(opened));
});

it("keeps an old arrow where it meets its box when the drawing changes elsewhere", () => {
  const box = old("box", "rectangle", "a0", { boundElements: [{ id: "arrow", type: "arrow" }] });
  const arrow = old("arrow", "arrow", "a1", {
    x: 170,
    y: 10,
    points: [
      [0, 0],
      [140, 0],
    ],
    startBinding: { elementId: "box", focus: -0.8, gap: 10 },
    endBinding: null,
    elbowed: false,
  });
  const shown = restoreUpdate([box, arrow] as unknown as Source[], { restoreElements });

  // Without the conversion Excalidraw takes the arrow to meet the middle of the box.
  const { startBinding } = shown[1] as unknown as {
    startBinding: { mode: string; fixedPoint: [number, number] };
  };
  expect(startBinding.mode).toBe("orbit");
  expect(startBinding.fixedPoint[1]).toBeLessThan(0.3);
  expect(revisions(shown)).toEqual(revisions([box, arrow]));
});

it("leaves Excalidraw nothing to change in a file other tools wrote", () => {
  const { width: _w, height: _h, ...unsized } = old("unsized", "rectangle", "a2");
  const opened = open([
    old("unversioned", "rectangle", "a0", { version: 0, updated: null }),
    old("pencil", "draw", "a1", {
      width: 0,
      height: 0,
      points: [
        [0, 0],
        [100, 40],
      ],
    }),
    unsized,
    old("twin", "rectangle", "a3", { version: 3 }),
    old("twin", "ellipse", "a4", { version: 9 }),
  ]);

  expect(opened.map((e) => [e.type, e.version])).toEqual([
    ["rectangle", 1],
    ["line", 7],
    ["rectangle", 3],
    ["ellipse", 9],
  ]);
  expect(revisions(mount(opened))).toEqual(revisions(opened));
});

it("opens what this Excalidraw writes with nothing lost", () => {
  const opened = open(newElements.elements);
  expect(opened).toEqual(newElements.elements);
  expect(mount(opened)).toEqual(opened);
});
