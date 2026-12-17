// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TableView } from "./TableView";
import { indexedValue, makeRecord, makeSchema } from "../testSupport";

// A canvas zoomed to half size: every element lays out at its offset size and
// draws at half of it, as a CSS transform does. jsdom lays nothing out, so the
// layout sizes are fixed and getBoundingClientRect reports half of them.
const ZOOM = 0.5;
const restore = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
};
const boundingRect = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 600 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 900 });
  Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, value: 600 });
  Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, value: 900 });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const box = this as HTMLElement;
    const header = this.classList.contains("dohc-grid-head");
    return DOMRect.fromRect({
      x: 0,
      y: 0,
      width: (box.offsetWidth ?? 0) * ZOOM,
      height: header ? 36 * ZOOM : (box.offsetHeight ?? 0) * ZOOM,
    });
  };
});

afterEach(() => {
  cleanup();
  Element.prototype.getBoundingClientRect = boundingRect;
  for (const [name, descriptor] of Object.entries(restore)) {
    const owner = name.startsWith("offset") ? HTMLElement.prototype : Element.prototype;
    if (descriptor) Object.defineProperty(owner, name, descriptor);
  }
});

const schema = makeSchema([
  { name: "title", type: "text" },
  { name: "estimate", type: "number" },
]);
const records = Array.from({ length: 12 }, (_, index) =>
  makeRecord(`rec-${index}`, [indexedValue("title", `Task ${index}`), indexedValue("estimate", 1)]),
);

describe("a table on a zoomed canvas", () => {
  it("widens a column by the distance the pointer moved in the table, not on screen", () => {
    render(<TableView schema={schema} records={records} onCellChange={() => 1} />);
    const header = screen.getByRole("columnheader", { name: "estimate" });
    const before = parseFloat(header.style.width);
    const handle = screen.getByRole("separator", { name: "Resize estimate" });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 140 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 140 });
    // 40 screen pixels at half size are 80 table pixels.
    expect(parseFloat(header.style.width)).toBe(before + 80);
  });

  it("scrolls a drag selection on when the pointer reaches the drawn bottom edge", async () => {
    render(<TableView schema={schema} records={records} onCellChange={() => 1} />);
    const grid = screen.getByRole("grid");
    grid.setPointerCapture = () => {};
    grid.hasPointerCapture = () => true;
    const cell = (row: number) =>
      grid.querySelector<HTMLElement>(`[role="row"][data-index="${row}"] [data-table-column="0"]`)!;
    fireEvent.pointerDown(cell(0), { pointerId: 1, button: 0, clientX: 20, clientY: 30 });
    // The table draws 300 px tall. Near its drawn bottom, the selection keeps growing a row at a time.
    fireEvent.pointerMove(cell(1), { pointerId: 1, buttons: 1, clientX: 20, clientY: 296 });
    await waitFor(() => expect(cell(4).getAttribute("aria-selected")).toBe("true"));
    fireEvent.pointerUp(grid, { pointerId: 1 });
  });
});
