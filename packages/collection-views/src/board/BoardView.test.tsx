// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @dnd-kit/dom references ResizeObserver while its module evaluates and
// tracks droppable geometry with IntersectionObserver. jsdom implements
// neither, so the stubs must exist before the imports below run.
vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, {
    ResizeObserver: ObserverStub,
    IntersectionObserver: ObserverStub,
  });
});

import { BoardView } from "./BoardView";
import { indexedValue, makeGroup, makeRecord, makeSchema, statusStore } from "../testSupport";

Element.prototype.scrollIntoView = () => {};
Document.prototype.getAnimations = () => [];
Element.prototype.getAnimations = () => [];
Document.prototype.elementFromPoint = () => null;
Element.prototype.animate = () => ({ finished: Promise.resolve() }) as unknown as Animation;
window.matchMedia = (query: string): MediaQueryList =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }) as MediaQueryList;

// The column virtualizer measures its scroll element through offsetWidth
// and offsetHeight, which jsdom reports as 0. Give every element a nonzero
// box so cards render (TableView.test.tsx precedent).
const offsetDescriptors = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    value: 900,
  });
});

afterEach(() => {
  cleanup();
  for (const [name, descriptor] of Object.entries(offsetDescriptors)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
});

/**
 * jsdom reports every rect as 0x0 at the origin, which would make every
 * column collide at the same point. Give an element real geometry so the
 * keyboard sensor's collision detection can tell columns apart. The drag
 * feedback moves the lifted card with a CSS translate, which a fixed rect
 * would hide, so the rect follows the element's translate style.
 */
function setRect(element: Element, x: number, y: number, width: number, height: number): void {
  element.getBoundingClientRect = () => {
    const style = element instanceof HTMLElement ? element.style : null;
    const translate = style?.getPropertyValue("--dnd-translate") ?? "";
    const match = /(-?[\d.]+)px\s+(-?[\d.]+)px/.exec(translate);
    const baseLeft = Number.parseFloat(style?.getPropertyValue("--dnd-left") ?? "");
    const baseTop = Number.parseFloat(style?.getPropertyValue("--dnd-top") ?? "");
    const baseWidth = Number.parseFloat(style?.getPropertyValue("--dnd-width") ?? "");
    const baseHeight = Number.parseFloat(style?.getPropertyValue("--dnd-height") ?? "");
    const left = (Number.isFinite(baseLeft) ? baseLeft : x) + (match ? Number(match[1]) : 0);
    const top = (Number.isFinite(baseTop) ? baseTop : y) + (match ? Number(match[2]) : 0);
    const rectWidth = Number.isFinite(baseWidth) ? baseWidth : width;
    const rectHeight = Number.isFinite(baseHeight) ? baseHeight : height;
    return {
      x: left,
      y: top,
      width: rectWidth,
      height: rectHeight,
      top,
      left,
      right: left + rectWidth,
      bottom: top + rectHeight,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

function makeGroups() {
  return [
    makeGroup("todo", [
      makeRecord("rec-a", [
        indexedValue("title", "Write the spec"),
        indexedValue("status", "todo"),
        indexedValue("estimate", 3),
      ]),
    ]),
    makeGroup("doing", [
      makeRecord("rec-b", [
        indexedValue("title", "Ship the board"),
        indexedValue("status", "doing"),
      ]),
    ]),
  ];
}

/** Horizontal distance between adjacent column origins in layOutBoard. */
const COLUMN_PITCH = 300;
/**
 * How far one shifted arrow press moves a lifted card: the keyboard
 * sensor's 10px offset times its 5x shift factor.
 */
const SHIFTED_ARROW_PX = 50;
/**
 * Presses that cross one COLUMN_PITCH, plus one so the card lands well
 * inside the neighbor column instead of on its boundary.
 */
const ARROWS_TO_NEXT_COLUMN = Math.ceil(COLUMN_PITCH / SHIFTED_ARROW_PX) + 1;

function layOutBoard(): void {
  const columns = screen.getAllByRole("list");
  // jsdom computes every overflow style as "", which @dnd-kit/dom reads as a
  // clipping ancestor; with 0x0 ancestor rects every droppable would be
  // invisible. Give the whole ancestor chain viewport-sized rects first,
  // then the real geometry below.
  let ancestor: Element | null = columns[0] ?? null;
  while (ancestor) {
    setRect(ancestor, 0, 0, 1024, 768);
    ancestor = ancestor.parentElement;
  }
  columns.forEach((column, index) => {
    setRect(column, index * COLUMN_PITCH + 10, 30, 240, 360);
    const columnElement = column.closest("section");
    if (columnElement) setRect(columnElement, index * COLUMN_PITCH, 0, 260, 400);
    within(column)
      .queryAllByRole("listitem")
      .forEach((card, cardIndex) => {
        setRect(card, index * COLUMN_PITCH + 20, 40 + cardIndex * 90, 220, 80);
        // The virtual-item wrappers between the card and its column read as
        // 0x0 clipping ancestors to @dnd-kit/dom; viewport-sized rects keep
        // them from hiding the card.
        let wrapper: Element | null = card.parentElement;
        while (wrapper && wrapper !== column) {
          setRect(wrapper, 0, 0, 1024, 768);
          wrapper = wrapper.parentElement;
        }
      });
  });
  const overlay = document.querySelector("[data-dnd-overlay]");
  if (overlay) setRect(overlay, 0, 0, 220, 80);
}

async function waitForLift(card: HTMLElement, lifted: boolean) {
  await waitFor(() => {
    expect(card.className.includes("opacity-50")).toBe(lifted);
    if (!lifted) expect(card.ownerDocument.querySelector("[data-drag-overlay]")).toBeNull();
  });
}

async function keyboardDrag(card: HTMLElement, arrows: { key: string; code: string }[]) {
  card.focus();
  fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
  await waitForLift(card, true);
  const moved =
    (card.ownerDocument.querySelector("[data-dnd-overlay]") as HTMLElement | null) ?? card;
  for (const arrow of arrows) {
    const before = moved.style.getPropertyValue("--dnd-translate");
    fireEvent.keyDown(card.ownerDocument, { ...arrow, shiftKey: true });
    await waitFor(() => {
      expect(moved.style.getPropertyValue("--dnd-translate")).not.toBe(before);
    });
  }
  fireEvent.keyDown(card.ownerDocument, { key: "Enter", code: "Enter" });
  await waitForLift(card, false);
}

describe("BoardView", () => {
  it("renders a column per select option, including options no record uses", () => {
    render(<BoardView schema={makeSchema()} groups={makeGroups()} groupBy="status" />);
    const columns = screen.getAllByRole("list");
    expect(columns.map((column) => column.getAttribute("aria-label"))).toEqual([
      "todo",
      "doing",
      "shipped",
    ]);
    expect(within(columns[0]!).getAllByRole("listitem")).toHaveLength(1);
    expect(within(columns[2]!).queryAllByRole("listitem")).toHaveLength(0);
    const shipped = screen.getByRole("region", { name: "shipped" });
    expect(within(shipped).getByText("0")).toBeDefined();
  });

  it("hides the empty column of records with no value only when asked, and shows it while a card is dragged", async () => {
    const board = (hide: boolean, records = [] as ReturnType<typeof makeRecord>[]) => (
      <BoardView
        schema={makeSchema()}
        groups={[...makeGroups(), makeGroup(null, records)]}
        groupBy="status"
        hideEmptyNoValue={hide}
        onCellChange={vi.fn()}
      />
    );
    const names = () =>
      screen.getAllByRole("list").map((column) => column.getAttribute("aria-label"));
    const { rerender } = render(board(false));
    const all = names();
    expect(all).toHaveLength(4);
    const last = [...all.slice(1), all[0]];
    rerender(board(true));
    expect(names()).toEqual(["todo", "doing", "shipped"]);
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    card.focus();
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    await waitForLift(card, true);
    expect(names()).toEqual(last);
    fireEvent.keyDown(card.ownerDocument, { key: "Escape", code: "Escape" });
    await waitForLift(card, false);
    expect(names()).toHaveLength(3);
    rerender(board(true, [makeRecord("rec-z", [indexedValue("title", "No status yet")])]));
    expect(names()).toEqual(last);
  });

  it("emits the grouped-field change when a keyboard drag lands on another column", async () => {
    const onCellChange = vi.fn();
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        onCellChange={onCellChange}
      />,
    );
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    await keyboardDrag(
      card,
      Array.from({ length: ARROWS_TO_NEXT_COLUMN }, () => ({
        key: "ArrowRight",
        code: "ArrowRight",
      })),
    );
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "status",
      value: "doing",
    });
  });

  it("emits nothing when the drag is canceled or stays in its column", async () => {
    const onCellChange = vi.fn();
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        onCellChange={onCellChange}
      />,
    );
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });

    card.focus();
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    await waitForLift(card, true);
    fireEvent.keyDown(card.ownerDocument, { key: "Escape", code: "Escape" });
    await waitForLift(card, false);

    await keyboardDrag(card, []);
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("does not lift read-only cards", async () => {
    render(<BoardView schema={makeSchema()} groups={makeGroups()} groupBy="status" />);
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    card.focus();
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    expect(card.className.includes("opacity-50")).toBe(false);
  });

  it("toggles a checkbox chip inline without opening the record", () => {
    const onCellChange = vi.fn();
    const onOpenRecord = vi.fn();
    const groups = [
      makeGroup("todo", [
        makeRecord("rec-a", [
          indexedValue("title", "Write the spec"),
          indexedValue("status", "todo"),
          indexedValue("done", false),
        ]),
      ]),
    ];
    render(
      <BoardView
        schema={makeSchema()}
        groups={groups}
        groupBy="status"
        visibleFields={["title", "done"]}
        onCellChange={onCellChange}
        onOpenRecord={onOpenRecord}
      />,
    );
    const toggle = screen.getByRole("checkbox", { name: "done" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "done",
      value: true,
    });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("repaints memoized cards when mutable cell statuses update", () => {
    const { store, set } = statusStore();
    const groups = [
      makeGroup("todo", [
        makeRecord("rec-a", [
          indexedValue("title", "Original title"),
          indexedValue("status", "todo"),
        ]),
      ]),
    ];
    render(
      <BoardView schema={makeSchema()} groups={groups} groupBy="status" cellStatuses={store} />,
    );
    expect(screen.getByText("Original title")).toBeTruthy();

    set({ "rec-a:title": { state: "pending", value: "Optimistic title" } });
    expect(screen.getByText("Optimistic title")).toBeTruthy();
    expect(screen.getByText("Saving")).toBeTruthy();

    set({
      "rec-a:title": {
        state: "unconfirmed",
        value: "Optimistic title",
        reason: "Save failed",
        retry: vi.fn(),
      },
    });
    expect(screen.getByText("Save failed")).toBeTruthy();
  });

  it("lands a card's box when its own tick is saved, and not when the save fails", () => {
    const { store, set } = statusStore();
    const groups = [
      makeGroup("todo", [
        makeRecord("rec-a", [
          indexedValue("title", "Write the spec"),
          indexedValue("status", "todo"),
          indexedValue("done", false),
        ]),
      ]),
    ];
    const { container } = render(
      <BoardView
        schema={makeSchema()}
        groups={groups}
        groupBy="status"
        visibleFields={["title", "done"]}
        onCellChange={vi.fn()}
        cellStatuses={store}
      />,
    );
    const landed = () => container.querySelectorAll(".dohc-landed").length;
    const toggle = () => fireEvent.click(screen.getByRole("checkbox", { name: "done" }));
    toggle();
    set({ "rec-a:done": { state: "pending", value: true } });
    set({
      "rec-a:done": { state: "unconfirmed", value: true, reason: "Save failed", retry: vi.fn() },
    });
    set({});
    expect(landed()).toBe(0);
    toggle();
    set({ "rec-a:done": { state: "pending", value: true } });
    set({});
    expect(landed()).toBe(1);
  });
});
