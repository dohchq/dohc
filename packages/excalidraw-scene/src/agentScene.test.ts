import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { DrawingEdit } from "@dohc/workspace-contracts/drawing";
import { planDrawingEdit, summarizeDrawing } from "./agentScene";
import { foldScene, insertElementRevision } from "./index";

function apply(doc: Y.Doc, edit: DrawingEdit) {
  const plan = planDrawingEdit(doc, edit, 1_700_000_000_000);
  if ("reason" in plan) throw new Error(plan.reason);
  if (plan.update) Y.applyUpdate(doc, plan.update);
  return plan.written;
}

function live(doc: Y.Doc) {
  return summarizeDrawing(foldScene(doc).elements, false);
}

describe("planDrawingEdit", () => {
  it("adds labelled, bound elements in order with Excalidraw's defaults", () => {
    const doc = new Y.Doc();
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
        { id: "b", type: "ellipse", x: 400, y: 0 },
        { id: "label", type: "text", x: 0, y: 0, text: "Start", containerId: "a" },
        { id: "go", type: "arrow", x: 200, y: 50, start: "a", end: "b" },
      ],
    });
    const scene = foldScene(doc).elements;
    expect(scene.map((element) => element.id)).toEqual(["a", "b", "label", "go"]);
    const [a, , label, go] = scene;
    expect(a).toMatchObject({
      version: 1,
      angle: 0,
      roughness: 1,
      opacity: 100,
      boundElements: [
        { id: "label", type: "text" },
        { id: "go", type: "arrow" },
      ],
    });
    expect(typeof a!.seed).toBe("number");
    expect(label).toMatchObject({
      containerId: "a",
      originalText: "Start",
      textAlign: "center",
      verticalAlign: "middle",
      x: 100 - (label!.width as number) / 2,
      y: 50 - (label!.height as number) / 2,
    });
    expect(go).toMatchObject({
      x: 204,
      startBinding: { elementId: "a", focus: 0, gap: 4 },
      endBinding: { elementId: "b", focus: 0, gap: 4 },
      endArrowhead: "arrow",
    });
    expect((go!.x as number) + (go!.points as number[][])[1]![0]!).toBeCloseTo(396.11);
    expect(live(doc).find((element) => element.id === "go")).toMatchObject({ pointCount: 2 });
  });

  it("refuses a stale expectedVersion and changes nothing", () => {
    const doc = new Y.Doc();
    apply(doc, { add: [{ id: "a", type: "rectangle", x: 0, y: 0 }] });
    const before = Y.encodeStateVector(doc);
    const plan = planDrawingEdit(
      doc,
      {
        add: [{ type: "text", x: 0, y: 0, text: "x" }],
        update: [{ id: "a", expectedVersion: 0, x: 5 }],
      },
      0,
    );
    expect(plan).toEqual({ reason: expect.stringContaining("a is at version 1, not 0") });
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });

  it("moves a container's text and arrows with it and deletes the text with the container", () => {
    const doc = new Y.Doc();
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
        { id: "label", type: "text", x: 0, y: 0, text: "Hi", containerId: "a" },
        { id: "b", type: "diamond", x: 400, y: 0 },
        { id: "go", type: "arrow", x: 200, y: 50, start: "a", end: "b" },
      ],
    });
    const moved = apply(doc, { update: [{ id: "a", expectedVersion: 1, x: 100 }] });
    expect(moved.map(({ id }) => id).sort()).toEqual(["a", "go", "label"]);
    const label = foldScene(doc).elements.find((element) => element.id === "label")!;
    expect(label.x).toBe(200 - (label.width as number) / 2);
    const go = foldScene(doc).elements.find((element) => element.id === "go")!;
    expect(go.x).toBe(304);
    expect((go.x as number) + (go.points as number[][])[1]![0]!).toBeCloseTo(400.02);

    apply(doc, { delete: [{ id: "a", expectedVersion: 2 }] });
    expect(live(doc).map((element) => element.id)).toEqual(["b", "go"]);
    expect(live(doc).find((element) => element.id === "go")).not.toHaveProperty("startBinding");
  });

  it("keeps a bound arrow's ends on a shape resized in place", () => {
    const doc = new Y.Doc();
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
        { id: "b", type: "rectangle", x: 400, y: 0, width: 200, height: 100 },
        { id: "go", type: "arrow", x: 200, y: 50, start: "a", end: "b" },
      ],
    });
    apply(doc, { update: [{ id: "a", expectedVersion: 1, width: 300, height: 200 }] });
    const go = foldScene(doc).elements.find((element) => element.id === "go")!;
    const end = (go.points as number[][])[1]!;
    expect([go.x, go.y]).toEqual([304, 100]);
    expect([(go.x as number) + end[0]!, (go.y as number) + end[1]!]).toEqual([396, 50]);
  });

  it("starts and ends a new bound arrow on rotated shapes' outlines", () => {
    const doc = new Y.Doc();
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
        { id: "b", type: "rectangle", x: 400, y: 0, width: 200, height: 100 },
      ],
    });
    for (const shape of foldScene(doc).elements)
      insertElementRevision(doc, { ...shape, version: 2, angle: Math.PI / 2 });
    apply(doc, { add: [{ id: "go", type: "arrow", x: 0, y: 0, start: "a", end: "b" }] });
    const go = foldScene(doc).elements.find((element) => element.id === "go")!;
    const end = (go.points as number[][])[1]!;
    expect(go.x).toBeCloseTo(154);
    expect(go.y).toBeCloseTo(50);
    expect((go.x as number) + end[0]!).toBeCloseTo(446);
    expect((go.y as number) + end[1]!).toBeCloseTo(50);
  });

  it("wraps a long label inside its shape and grows the shape to fit", () => {
    const doc = new Y.Doc();
    const notes = "Notes: keep every RECEIPT and file them by month for the accountant";
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0 },
        { id: "b", type: "ellipse", x: 400, y: 0, width: 200, height: 100 },
        { id: "label", type: "text", x: 0, y: 0, text: notes, containerId: "a" },
        { id: "round", type: "text", x: 0, y: 0, text: "One\nTwo\nThree\nFour", containerId: "b" },
      ],
    });
    const [a, b, label, round] = foldScene(doc).elements;
    expect(a).toMatchObject({ x: 0, y: 0, width: 160 });
    expect(a!.height).toBeGreaterThan(80);
    expect(label).toMatchObject({ originalText: notes });
    expect(String(label!.text).split("\n").length).toBeGreaterThan(1);
    expect(String(label!.text).replaceAll("\n", " ")).toBe(notes);
    expectInside(label!, a!, 5);
    expect(b).toMatchObject({ x: 400, y: 0, width: 200 });
    expectInsideEllipse(round!, b!);
    expect(live(doc).find(({ id }) => id === "label")).toMatchObject({ text: notes });
  });

  it("lists a self-loop arrow once on its shape", () => {
    const doc = new Y.Doc();
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0 },
        { id: "go", type: "arrow", x: 0, y: 0, start: "a", end: "a" },
      ],
    });
    expect(live(doc).find((element) => element.id === "a")?.boundElements).toEqual([
      { id: "go", type: "arrow" },
    ]);
  });

  it("edits around a label whose shape is gone", () => {
    const doc = new Y.Doc();
    apply(doc, {
      add: [
        { id: "a", type: "rectangle", x: 0, y: 0 },
        { id: "label", type: "text", x: 0, y: 0, text: "Hi", containerId: "a" },
        { id: "b", type: "rectangle", x: 300, y: 0 },
      ],
    });
    const orphan = foldScene(doc).elements.find((element) => element.id === "a")!;
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    insertElementRevision(remote, { ...orphan, version: 2, isDeleted: true });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    apply(doc, { update: [{ id: "b", expectedVersion: 1, x: 600 }] });
    expect(live(doc).find((element) => element.id === "b")).toMatchObject({ x: 600 });
  });
});

function numberOf(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}

function corners(element: Record<string, unknown>) {
  const [x, y] = [numberOf(element.x), numberOf(element.y)];
  const [width, height] = [numberOf(element.width), numberOf(element.height)];
  return { x, y, width, height, right: x + width, bottom: y + height };
}

function expectInside(
  text: Record<string, unknown>,
  shape: Record<string, unknown>,
  padding: number,
) {
  const [inner, outer] = [corners(text), corners(shape)];
  expect(inner.x).toBeGreaterThanOrEqual(outer.x + padding);
  expect(inner.y).toBeGreaterThanOrEqual(outer.y + padding);
  expect(inner.right).toBeLessThanOrEqual(outer.right - padding);
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom - padding);
}

function expectInsideEllipse(text: Record<string, unknown>, shape: Record<string, unknown>) {
  const [inner, outer] = [corners(text), corners(shape)];
  const [cx, cy] = [outer.x + outer.width / 2, outer.y + outer.height / 2];
  for (const [x, y] of [
    [inner.x, inner.y],
    [inner.right, inner.y],
    [inner.x, inner.bottom],
    [inner.right, inner.bottom],
  ] as const) {
    expect(((x - cx) / (outer.width / 2)) ** 2 + ((y - cy) / (outer.height / 2)) ** 2).toBeLessThan(
      1,
    );
  }
}
