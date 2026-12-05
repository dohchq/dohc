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
import {
  flaggedValue,
  indexedValue,
  makeGroup,
  makeRecord,
  makeSchema,
  statusStore,
  V1_FIELDS,
} from "../testSupport";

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

  it("shows only the given groups when the host pages them", () => {
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        groupFooter={() => <span>More</span>}
      />,
    );
    const columns = screen.getAllByRole("list");
    expect(columns.map((column) => column.getAttribute("aria-label"))).toEqual(["todo", "doing"]);
  });

  it("colors each option column with the schema's chosen color", () => {
    const schema = makeSchema([
      { name: "title", type: "text" },
      { name: "status", type: "select", options: ["todo", "doing"], colors: { doing: "teal" } },
    ]);
    render(<BoardView schema={schema} groups={makeGroups()} groupBy="status" />);
    const doing = screen.getByRole("region", { name: "doing" });
    expect(doing.querySelector("[data-option-color]")?.getAttribute("data-option-color")).toBe(
      "teal",
    );
  });

  it("saves a column's color from its menu", () => {
    const onOptionColorChange = vi.fn();
    render(
      <BoardView
        schema={makeSchema([
          { name: "title", type: "text" },
          { name: "status", type: "select", options: ["todo", "doing"], colors: { doing: "teal" } },
        ])}
        groups={makeGroups()}
        groupBy="status"
        onOptionColorChange={onOptionColorChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "doing options" }));
    expect(screen.getByRole("radio", { name: "Teal" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Plum" }));
    expect(onOptionColorChange).toHaveBeenCalledExactlyOnceWith("doing", "plum");
    expect(screen.queryByRole("dialog", { name: "doing options" })).toBeNull();
  });

  it("closes a column's menu when focus leaves it", () => {
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        onOptionColorChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "doing options" }));
    const menu = screen.getByRole("dialog", { name: "doing options" });
    fireEvent.blur(within(menu).getAllByRole("radio")[0]!, { relatedTarget: menu });
    expect(screen.getByRole("dialog", { name: "doing options" })).toBe(menu);
    fireEvent.blur(within(menu).getAllByRole("radio")[0]!, { relatedTarget: document.body });
    expect(screen.queryByRole("dialog", { name: "doing options" })).toBeNull();
  });

  it("adds a record with the column's value", () => {
    const onNewRecord = vi.fn();
    render(
      <BoardView
        schema={makeSchema()}
        groups={[makeGroup(null, []), ...makeGroups()]}
        groupBy="status"
        onNewRecord={onNewRecord}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "New record in shipped" }));
    fireEvent.click(screen.getByRole("button", { name: "New record in No status" }));
    expect(onNewRecord.mock.calls).toEqual([["shipped"], [null]]);
  });

  it("shows the first visible field as the card title and the rest as cells", () => {
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        visibleFields={["title", "estimate"]}
      />,
    );
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    expect(within(card).getByText("Write the spec")).toBeDefined();
    expect(within(card).getByText("3")).toBeDefined();
    expect(within(card).queryByText("todo")).toBeNull();
  });

  it("names fields through fieldLabel when the host keys them by id", () => {
    const names: Record<string, string> = {
      status: "Stage",
      estimate: "Points",
      done: "Shipped",
      notes: "Notes",
    };
    const groups = [
      makeGroup(null, [
        makeRecord("rec-1", [
          indexedValue("title", "Write the spec"),
          indexedValue("estimate", 3),
          indexedValue("done", false),
          indexedValue("notes", "Call ahead"),
        ]),
      ]),
    ];
    render(
      <BoardView
        schema={makeSchema([...V1_FIELDS, { name: "notes", type: "text" }])}
        groups={groups}
        groupBy="status"
        visibleFields={["title", "estimate", "done", "notes"]}
        fieldLabel={(field) => names[field] ?? field}
      />,
    );
    expect(screen.getAllByRole("list")[0]?.getAttribute("aria-label")).toBe("No Stage");
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    expect(within(card).getByTitle("Points").textContent).toBe("3");
    expect(within(card).getByTitle("Notes").textContent).toBe("Call ahead");
    expect(within(card).getByText("Shipped")).toBeDefined();
    expect(within(card).queryByText("estimate")).toBeNull();
    expect(within(card).queryByText("done")).toBeNull();
  });

  it("names a record through recordName on its Open control, and on a card with no title", () => {
    const groups = [makeGroup(null, [makeRecord("rec-1")])];
    render(
      <BoardView
        schema={makeSchema()}
        groups={groups}
        groupBy="status"
        onOpenRecord={vi.fn()}
        recordName={(record) => `Invoice ${record.id}`}
      />,
    );
    expect(screen.getByRole("listitem", { name: "Invoice rec-1" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Open Invoice rec-1" })).toBeDefined();
  });

  it("labels the null group after the field and marks a flagged card with a warning dot", () => {
    const groups = [
      makeGroup(null, [makeRecord("rec-none", [indexedValue("title", "No status yet")])]),
      makeGroup("shipped!!", [
        makeRecord("rec-flagged", [
          indexedValue("title", "Bad status"),
          flaggedValue("status", "shipped!!"),
        ]),
      ]),
    ];
    render(<BoardView schema={makeSchema()} groups={groups} groupBy="status" />);
    const columns = screen.getAllByRole("list");
    expect(columns.map((column) => column.getAttribute("aria-label"))).toEqual([
      "No status",
      "todo",
      "doing",
      "shipped",
      "shipped!!",
    ]);
    const flaggedCard = screen.getByRole("listitem", { name: "Bad status" });
    expect(within(flaggedCard).getByRole("img", { name: "Invalid value" })).toBeDefined();
    const cleanCard = screen.getByRole("listitem", { name: "No status yet" });
    expect(within(cleanCard).queryByRole("img", { name: "Invalid value" })).toBeNull();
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

  it("emits null when a card lands on the no-value column", async () => {
    const onCellChange = vi.fn();
    const groups = [
      makeGroup(null, []),
      makeGroup("todo", [
        makeRecord("rec-b", [
          indexedValue("title", "Ship the board"),
          indexedValue("status", "todo"),
        ]),
      ]),
    ];
    render(
      <BoardView
        schema={makeSchema()}
        groups={groups}
        groupBy="status"
        onCellChange={onCellChange}
      />,
    );
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Ship the board" });
    await keyboardDrag(
      card,
      Array.from({ length: ARROWS_TO_NEXT_COLUMN }, () => ({
        key: "ArrowLeft",
        code: "ArrowLeft",
      })),
    );
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-b",
      recordPath: "tasks/rec-b.md",
      field: "status",
      value: null,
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

  it("shows the empty state when no group of a non-select field has records", () => {
    render(
      <BoardView
        schema={makeSchema()}
        groups={[makeGroup("Ada", []), makeGroup(null, [])]}
        groupBy="owner"
      />,
    );
    expect(screen.getByText("No records in this Collection yet.")).toBeDefined();
  });

  it("keeps a select field's empty columns so the first record has a place", () => {
    render(<BoardView schema={makeSchema()} groups={[]} groupBy="status" onNewRecord={vi.fn()} />);
    expect(screen.getAllByRole("list").map((column) => column.getAttribute("aria-label"))).toEqual([
      "todo",
      "doing",
      "shipped",
    ]);
  });

  it("emits the card's record on click, not from a keyboard drag's Enter", async () => {
    const onOpenRecord = vi.fn();
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        onOpenRecord={onOpenRecord}
        onCellChange={vi.fn()}
      />,
    );
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    fireEvent.click(card);
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "rec-a", path: "tasks/rec-a.md" }),
    );

    onOpenRecord.mockClear();
    await keyboardDrag(card, []);
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("does not lift read-only cards", async () => {
    render(<BoardView schema={makeSchema()} groups={makeGroups()} groupBy="status" />);
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    card.focus();
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    expect(card.className.includes("opacity-50")).toBe(false);
  });

  it("mounts only the cards near the column's viewport, and more on scroll", () => {
    const records = Array.from({ length: 60 }, (_, index) =>
      makeRecord(`rec-${index}`, [
        indexedValue("title", `Task ${index}`),
        indexedValue("status", "todo"),
      ]),
    );
    render(
      <BoardView schema={makeSchema()} groups={[makeGroup("todo", records)]} groupBy="status" />,
    );
    const column = screen.getAllByRole("list")[0]!;
    expect(within(column).getAllByRole("listitem").length).toBeLessThan(records.length);
    expect(within(column).queryByRole("listitem", { name: "Task 59" })).toBeNull();

    column.scrollTop = 60 * 600;
    fireEvent.scroll(column);
    expect(within(column).getByRole("listitem", { name: "Task 59" })).toBeDefined();
    expect(within(column).queryByRole("listitem", { name: "Task 0" })).toBeNull();
  });

  it("keeps a lifted card mounted while its column scrolls it out of view", async () => {
    const onCellChange = vi.fn();
    const records = Array.from({ length: 60 }, (_, index) =>
      makeRecord(`rec-${index}`, [
        indexedValue("title", `Task ${index}`),
        indexedValue("status", "todo"),
      ]),
    );
    render(
      <BoardView
        schema={makeSchema()}
        groups={[makeGroup("todo", records), makeGroup("doing", [])]}
        groupBy="status"
        onCellChange={onCellChange}
      />,
    );
    layOutBoard();
    const column = screen.getAllByRole("list")[0]!;
    const card = within(column).getByRole("listitem", { name: "Task 0" });
    card.focus();
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    await waitForLift(card, true);

    column.scrollTop = 60 * 600;
    fireEvent.scroll(column);
    expect(within(column).getByRole("listitem", { name: "Task 0" })).toBe(card);
    expect(within(column).queryByRole("listitem", { name: "Task 1" })).toBeNull();

    fireEvent.keyDown(card.ownerDocument, { key: "Enter", code: "Enter" });
    await waitFor(() => {
      expect(within(column).queryByRole("listitem", { name: "Task 0" })).toBeNull();
    });
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("marks the card of the record the host shows open, and no other", () => {
    const groups = makeGroups();
    const open = groups.flatMap((group) => group.records)[0]!;
    render(
      <BoardView schema={makeSchema()} groups={groups} groupBy="status" openRecordId={open.id} />,
    );
    const current = screen
      .getAllByRole("listitem")
      .filter((card) => card.getAttribute("aria-current") === "true");
    expect(current).toHaveLength(1);
    expect(current[0]!.getAttribute("aria-label")).toBe("Write the spec");
  });

  it("opens the record from the card's focusable Open button", () => {
    const onOpenRecord = vi.fn();
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        onOpenRecord={onOpenRecord}
      />,
    );
    const open = screen.getByRole("button", { name: "Open Write the spec" });
    open.focus();
    expect(document.activeElement).toBe(open);
    fireEvent.click(open);
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "rec-a", path: "tasks/rec-a.md" }),
    );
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

  it("draws a moved card where it was dropped, with a still mark, and counts it there until the move is refused", () => {
    const { store, set } = statusStore();
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        cellStatuses={store}
        groupCount={(group) => `${group.records.length} drawn`}
      />,
    );
    const cards = (column: string) =>
      within(screen.getByRole("list", { name: column })).queryAllByRole("listitem");
    set({ "rec-a:status": { state: "waiting", value: "doing", reason: "Waiting for the file." } });
    expect(cards("todo")).toHaveLength(0);
    const [moved] = cards("doing");
    expect(within(moved!).getByText("Write the spec")).toBeDefined();
    expect(moved!.querySelector('[data-cell-status="waiting"]')?.textContent).toBe(
      "Waiting for the file.",
    );
    expect(within(moved!).queryAllByRole("button", { name: /Try again|Dismiss|Discard/ })).toEqual(
      [],
    );
    expect(
      within(screen.getByRole("region", { name: "doing" })).getByText("2 drawn"),
    ).toBeDefined();
    expect(within(screen.getByRole("region", { name: "todo" })).getByText("0 drawn")).toBeDefined();

    set({
      "rec-a:status": {
        state: "refused",
        value: "doing",
        reason: "The file is locked.",
        dismiss: () => undefined,
        stored: true,
      },
    });
    expect(cards("doing")).toHaveLength(1);
    expect(cards("todo")[0]!.querySelector('[data-cell-status="refused"]')?.textContent).toBe(
      "The file is locked.",
    );
  });

  it("shows a card's checkbox as its change shows it, and the change's mark after the card's title", () => {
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
    render(
      <BoardView
        schema={makeSchema()}
        groups={groups}
        groupBy="status"
        visibleFields={["title", "done"]}
        cellStatuses={store}
        onCellChange={() => undefined}
      />,
    );
    set({
      "rec-a:done": {
        state: "unconfirmed",
        value: true,
        reason: "Not saved.",
        retry: () => undefined,
      },
    });
    expect(screen.getByRole("checkbox", { name: "done" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    const title = screen.getByText("Write the spec");
    expect(
      title.nextElementSibling?.querySelector('[data-cell-status="unconfirmed"]')?.textContent,
    ).toBe("Not saved.");
    expect(screen.queryByRole("button", { name: /Try again|Discard/ })).toBeNull();
  });

  it("draws a plain dot on a select column that has no color, so the labels line up", () => {
    render(<BoardView schema={makeSchema()} groups={makeGroups()} groupBy="status" />);
    const header = screen.getByRole("region", { name: "todo" }).querySelector("header, div");
    expect(header?.querySelector("span.rounded-full.bg-muted")).not.toBeNull();
  });

  it("marks each card field with its type's icon, and leaves option pills and people as they are", () => {
    const schema = makeSchema([
      ...V1_FIELDS,
      { name: "notes", type: "text" },
      { name: "owner", type: "person" },
    ]);
    const record = makeRecord("rec-a", [
      indexedValue("title", "Write the spec"),
      indexedValue("status", "todo"),
      indexedValue("notes", "Bring tea"),
      indexedValue("estimate", 3),
      indexedValue("due", "2026-08-08"),
      indexedValue("tags", ["alpha"]),
      indexedValue("owner", "user-1"),
    ]);
    render(<BoardView schema={schema} groups={[makeGroup("todo", [record])]} groupBy="status" />);
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    const icons = [...card.querySelectorAll("svg")].map((svg) =>
      [...svg.classList].find((name) => name.startsWith("lucide-")),
    );
    expect(icons).toEqual(["lucide-type", "lucide-hash", "lucide-square", "lucide-calendar-days"]);
  });

  it("renders an elevated drag overlay while a card is lifted", async () => {
    render(
      <BoardView
        schema={makeSchema()}
        groups={makeGroups()}
        groupBy="status"
        onCellChange={vi.fn()}
      />,
    );
    layOutBoard();
    const card = screen.getByRole("listitem", { name: "Write the spec" });
    card.focus();
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    await waitForLift(card, true);
    const overlay = document.querySelector("[data-drag-overlay]");
    expect(overlay).not.toBeNull();
    expect(overlay?.textContent).toContain("Write the spec");
    fireEvent.keyDown(card.ownerDocument, { key: "Escape", code: "Escape" });
    await waitForLift(card, false);
  });
});
