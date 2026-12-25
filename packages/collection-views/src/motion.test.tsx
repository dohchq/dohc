// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});

import { BoardView } from "./board/BoardView";
import { CalendarView } from "./calendar/CalendarView";
import { refuse } from "./motion";
import { RecordProperties } from "./record/RecordProperties";
import { TableView, type TableViewProps } from "./table/TableView";
import { indexedValue, makeGroup, makeRecord, makeSchema, recordShakes } from "./testSupport";

let shaken: Element[] = [];
beforeEach(() => {
  shaken = recordShakes();
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.getAnimations = () => [];
  Document.prototype.getAnimations = () => [];
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.systemReducedMotion;
});

const schema = makeSchema([
  { name: "title", type: "text" },
  { name: "estimate", type: "number" },
  { name: "done", type: "checkbox" },
  { name: "status", type: "select", options: ["todo", "doing"] },
  { name: "due", type: "date" },
]);
const today = new Date();
const due = [
  today.getFullYear(),
  String(today.getMonth() + 1).padStart(2, "0"),
  String(today.getDate()).padStart(2, "0"),
].join("-");
const record = makeRecord("rec-a", [
  indexedValue("title", "Write the spec"),
  indexedValue("estimate", 3),
  indexedValue("done", false),
  indexedValue("status", "todo"),
  indexedValue("due", due),
]);

/** Presses `target`, moves by `by` pixels, and lets go. */
function drag(target: Element, by: number, end: "pointerUp" | "pointerCancel" = "pointerUp") {
  fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(window, { pointerId: 1, buttons: 1, clientX: 10 + by, clientY: 10 });
  fireEvent[end](window, { pointerId: 1, clientX: 10 + by, clientY: 10 });
}

it("shakes for less than 300 ms, once for one press, and holds still with reduced motion", () => {
  const box = document.body.appendChild(document.createElement("div"));
  const animate = vi.spyOn(box, "animate");
  refuse(box);
  refuse(box);
  expect(animate).toHaveBeenCalledOnce();
  const [frames, options] = animate.mock.calls[0]!;
  expect((options as KeyframeAnimationOptions).duration).toBeLessThan(300);
  // It ends where it began.
  expect((frames as Keyframe[]).at(-1)).toEqual({ translate: "0px" });

  document.documentElement.dataset.systemReducedMotion = "true";
  refuse(box);
  const still = animate.mock.calls[1]![0] as Keyframe[];
  expect(still[0]).toEqual(still[1]);
  expect(still[0]).not.toHaveProperty("translate");
  box.remove();
});

function table(props: Partial<TableViewProps>) {
  render(<TableView schema={schema} records={[record]} {...props} />);
  const grid = screen.getByRole("grid");
  return {
    grid,
    cell: (field: string) => grid.querySelector(`[data-index="0"] [data-field="${field}"]`)!,
    press: (key: string) => fireEvent.keyDown(grid, { key }),
  };
}

it.each<[string, (at: ReturnType<typeof table>) => void]>([
  ["F2", ({ press }) => void press("F2")],
  ["Enter", ({ press }) => void press("Enter")],
  ["typing", ({ press }) => void press("x")],
  ["Delete", ({ press }) => void press("Delete")],
  ["a second click", ({ cell }) => void fireEvent.click(cell("title"))],
  [
    "a paste",
    ({ grid }) => void fireEvent.paste(grid, { clipboardData: { getData: () => "New" } }),
  ],
])("shakes a cell that cannot be changed on %s, and one that can never", (_, act) => {
  const locked = table({ onCellChange: vi.fn(), canEditCell: () => false });
  fireEvent.click(locked.cell("title"));
  locked.press("ArrowRight");
  locked.press("ArrowLeft");
  locked.press("Shift");
  expect(shaken).toEqual([]);
  act(locked);
  expect(shaken).toEqual([locked.cell("title")]);
  cleanup();

  shaken = recordShakes();
  const open = table({ onCellChange: vi.fn(() => 1) });
  fireEvent.click(open.cell("title"));
  act(open);
  expect(shaken).toEqual([]);
});

it("shakes an editor that holds a value it cannot save, and not on Escape", () => {
  const { grid, cell, press } = table({ onCellChange: vi.fn(() => 1) });
  fireEvent.click(cell("estimate"));
  press("F2");
  const input = grid.querySelector("[data-cell-editor] input")!;
  fireEvent.change(input, { target: { value: "lots" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(shaken).toEqual([input]);
  shaken.length = 0;
  fireEvent.keyDown(input, { key: "Escape" });
  expect(shaken).toEqual([]);
});

it("shakes a checkbox nobody may change when it is pressed", () => {
  const box = table({}).cell("done").querySelector("input")!;
  fireEvent.pointerDown(box, { button: 0 });
  expect(shaken).toEqual([box]);
});

it.each(["board", "calendar"])("shakes a record dragged on a %s that cannot move it", (kind) => {
  const open = vi.fn();
  render(
    kind === "board" ? (
      <BoardView
        schema={schema}
        groups={[makeGroup("todo", [record])]}
        groupBy="status"
        onOpenRecord={open}
      />
    ) : (
      <CalendarView schema={schema} records={[record]} dateField="due" onOpenRecord={open} />
    ),
  );
  const card = screen.getByText("Write the spec").closest("[data-record-id]")!;
  drag(card, 3);
  drag(card, 0, "pointerCancel");
  // Let go over a web page, which the window does not hear.
  fireEvent.pointerDown(card, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(window, { pointerId: 1, buttons: 0, clientX: 90, clientY: 10 });
  expect(shaken).toEqual([]);
  drag(card, 40);
  expect(shaken).toEqual([kind === "board" ? card : card.closest(".rbc-event")]);
  // The click that ends the drag opens nothing.
  fireEvent.click(card);
  expect(open).not.toHaveBeenCalled();
  fireEvent.pointerDown(card, { button: 0, pointerId: 1 });
  fireEvent.click(card);
  expect(open).toHaveBeenCalledOnce();
});

it("shakes a value in a record's panel that a click cannot open", () => {
  const panel = (more: object) =>
    render(<RecordProperties schema={schema} record={record} {...more} />);
  panel({});
  fireEvent.click(screen.getByText("Write the spec"));
  expect(shaken).toHaveLength(1);
  expect(shaken[0]!.textContent).toContain("Write the spec");
  cleanup();
  shaken = recordShakes();
  panel({ onCellChange: vi.fn(() => 1) });
  fireEvent.click(screen.getByText("Write the spec"));
  expect(shaken).toEqual([]);
});
