// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionSchema, CollectionValue } from "@dohc/workspace-contracts";
import {
  TableView,
  type TableNewRecord,
  type TableUnsavedRow,
  type TableViewProps,
} from "./TableView";
import { indexedValue, makeRecord, makeSchema } from "../testSupport";

// The virtualizer measures its scroll element, which jsdom reports as 0, so
// every element gets a nonzero box (TableView.test.tsx precedent).
const offsetDescriptors = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 600 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 900 });
});

afterEach(() => {
  cleanup();
  for (const [name, descriptor] of Object.entries(offsetDescriptors)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
});

const FIELDS: CollectionSchema["fields"] = [
  { name: "title", type: "text" },
  { name: "estimate", type: "number" },
  { name: "done", type: "checkbox" },
  { name: "status", type: "select", options: ["todo", "doing"] },
];
const schema = makeSchema(FIELDS);
const records = (ids = ["a", "b"]) =>
  ids.map((id) =>
    makeRecord(`rec-${id}`, [indexedValue("title", `Task ${id}`), indexedValue("estimate", 3)]),
  );

type Values = Record<string, CollectionValue>;
type Stop = { field: string; reason: string };

/**
 * A host that takes new records. `saves` holds what it took, in order. A
 * save it takes never answers the table again: the save is the host's.
 * `stops` answers a value that stops a save, before anything is taken.
 */
function host(
  extra: Partial<TableNewRecord> = {},
  stops: (values: Values) => Stop | undefined = () => undefined,
) {
  const saves: Values[] = [];
  let table: { start(): void; shows(recordId: string): boolean } | null = null;
  const unsaved = vi.fn<(row: TableUnsavedRow) => string | void>();
  const newRecord: TableNewRecord = {
    save: (values) => {
      const stop = stops({ ...values });
      if (stop) return stop;
      saves.push({ ...values });
    },
    bind: (handle) => {
      table = handle;
      return () => {
        table = null;
      };
    },
    onUnsaved: unsaved,
    ...extra,
  };
  return {
    newRecord,
    saves,
    unsaved,
    begin: () => table?.start(),
    start: () => act(() => table?.start()),
    shows: (recordId: string) => table?.shows(recordId),
  };
}

/** The host's own New record, as the Collection page puts it above the table. */
function hosted(made: { begin(): void }, table: ReactElement) {
  return (
    <>
      <button type="button" data-starts-new-record="" onClick={made.begin}>
        New record
      </button>
      {table}
    </>
  );
}

function setup(
  props: Partial<TableViewProps> = {},
  extra: Partial<TableNewRecord> = {},
  stops?: (values: Values) => Stop | undefined,
) {
  const made = host(extra, stops);
  const onCellChange = vi.fn(() => 1);
  const all: TableViewProps = {
    schema,
    records: records(),
    onCellChange,
    onOpenRecord: vi.fn(),
    newRecord: made.newRecord,
    ...props,
  };
  const page = (next: Partial<TableViewProps> = {}) =>
    hosted(made, <TableView {...all} {...next} />);
  const view = render(page());
  return {
    ...made,
    ...view,
    onCellChange,
    again: (next: Partial<TableViewProps>) => view.rerender(page(next)),
  };
}

const grid = () => screen.getByRole("grid");
const newRows = () => [...document.querySelectorAll<HTMLElement>("[data-new-record]")];
const newRow = () => {
  const [row] = newRows();
  if (!row) throw new Error("no new row");
  return row;
};
const cells = () => within(newRow()).getAllByRole("gridcell").slice(1);
const selected = () =>
  screen.getAllByRole("gridcell").find((cell) => cell.getAttribute("aria-selected") === "true") ??
  null;
const editorInput = () => {
  const input = document.querySelector<HTMLInputElement>("[data-cell-editor] input");
  if (!input) throw new Error("no open editor");
  return input;
};
const addRow = () => screen.getByRole("button", { name: "New record" });
const key = (name: string, extra: Parameters<typeof fireEvent.keyDown>[1] = {}) =>
  fireEvent.keyDown(grid(), { key: name, ...extra });
function type(text: string, leave: "Enter" | "Tab" | "Escape") {
  const input = editorInput();
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: leave });
}
/** A press as the pointer makes it: down, which takes focus from an input elsewhere, then the click. */
function press(element: Element) {
  fireEvent.pointerDown(element);
  const focused = document.activeElement;
  if (focused instanceof HTMLInputElement && !element.contains(focused)) act(() => focused.blur());
  fireEvent.pointerUp(element);
  fireEvent.click(element);
}
/** The titles of the rows records fill, top to bottom. */

describe("a new record's row", () => {
  it("adds one empty row at the end, in view, with the cursor in its first field", () => {
    const { saves } = setup();
    press(addRow());

    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(rows[3]).toBe(newRow());
    expect(cells().map((cell) => cell.textContent)).toEqual(["", "", "", ""]);
    expect(selected()).toBe(cells()[0]);
    expect(document.activeElement).toBe(editorInput());
    // Below the two records, under the header: the grid scrolled to the row's end.
    expect(grid().scrollTop).toBe(2 * 36 + 36 + 36);
    expect(grid().getAttribute("aria-rowcount")).toBe("4");
    expect(saves).toHaveLength(0);
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("takes three records typed with no pause: each Enter hands its row to the host and the next key lands in a fresh row", () => {
    // The host takes each save and answers nothing more, as a save that is still out.
    const { saves } = setup();
    press(addRow());
    for (const name of ["One", "Two", "Three"]) {
      fireEvent.change(editorInput(), { target: { value: name } });
      fireEvent.keyDown(editorInput(), { key: "Enter" });
      expect(newRows()).toHaveLength(1);
      expect(cells().map((cell) => cell.textContent)).toEqual(["", "", "", ""]);
      expect(selected()).toBe(cells()[0]);
      expect(document.activeElement).toBe(editorInput());
      expect(editorInput().value).toBe("");
      expect(document.querySelector("[data-new-record-status]")).toBeNull();
      expect(screen.queryByRole("note")).toBeNull();
    }
    expect(saves).toEqual([{ title: "One" }, { title: "Two" }, { title: "Three" }]);
  });

  it("keeps a row whose save a value stops, sends nothing for it, and goes on typing in it", () => {
    // Every record after the first needs an estimate.
    const { saves } = setup({}, {}, (values) =>
      values.title !== "One" && values.estimate === undefined
        ? { field: "estimate", reason: "Enter estimate." }
        : undefined,
    );
    press(addRow());
    type("One", "Enter");
    type("Two", "Enter");
    expect(saves).toEqual([{ title: "One" }]);
    expect(newRows()).toHaveLength(1);
    expect(cells()[0]!.textContent).toBe("Two");
    expect(selected()).toBe(cells()[1]);
    expect(cells()[1]!.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("note").textContent).toBe("Enter estimate.");
    key("5");
    expect(editorInput().value).toBe("5");
    type("5", "Enter");
    expect(saves).toEqual([{ title: "One" }, { title: "Two", estimate: 5 }]);
    expect(screen.queryByRole("note")).toBeNull();
    type("Three", "Tab");
    key("7");
    type("7", "Enter");
    expect(saves).toEqual([
      { title: "One" },
      { title: "Two", estimate: 5 },
      { title: "Three", estimate: 7 },
    ]);
    expect(cells().map((cell) => cell.textContent)).toEqual(["", "", "", ""]);
  });

  it.each([
    [
      "Escape",
      () => {
        fireEvent.keyDown(editorInput(), { key: "Escape" });
        key("Escape");
      },
    ],
    ["a press away", () => press(screen.getByText("Task a"))],
    ["the table closing", () => undefined],
  ])("removes a row with nothing typed in it on %s, and makes no record", async (_way, leave) => {
    const { saves, unmount } = setup();
    press(addRow());
    leave();
    if (_way === "the table closing") unmount();
    await Promise.resolve();
    expect(newRows()).toHaveLength(0);
    expect(saves).toHaveLength(0);
  });

  it("cancels only the open edit on Escape, and removes the row and what it holds with Discard", () => {
    const { saves } = setup();
    press(addRow());
    expect(screen.queryByRole("button", { name: "Discard new record" })).toBeNull();
    type("Milk", "Tab");
    key("5");
    type("58", "Escape");
    expect(newRows()).toHaveLength(1);
    expect(cells().map((cell) => cell.textContent)).toEqual(["Milk", "", "", ""]);
    expect(saves).toHaveLength(0);

    key("ArrowLeft");
    key("Tab", { shiftKey: true });
    const discard = screen.getByRole("button", { name: "Discard new record" });
    expect(document.activeElement).toBe(discard);
    fireEvent.keyDown(discard, { key: "Tab" });
    expect(selected()).toBe(cells()[0]);
    expect(document.activeElement).toBe(grid());
    key("ArrowLeft");
    expect(document.activeElement).toBe(discard);

    fireEvent.click(discard);
    expect(newRows()).toHaveLength(0);
    expect(document.activeElement).toBe(grid());
    press(document.body);
    expect(saves).toHaveLength(0);
  });

  it("starts with each field's default, sends what the cells show, and counts untouched defaults as nothing typed", () => {
    const { saves } = setup({}, { defaults: { status: "todo", done: true } });
    press(addRow());
    expect(cells()[3]!.textContent).toBe("todo");
    expect(within(cells()[2]!).getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    key("Escape");
    expect(newRows()).toHaveLength(0);
    expect(saves).toHaveLength(0);

    press(addRow());
    type("Milk", "Enter");
    expect(saves).toEqual([{ title: "Milk", status: "todo", done: true }]);
    expect(cells()[3]!.textContent).toBe("todo");

    type("Bread", "Tab");
    key("ArrowRight");
    key(" ");
    key("ArrowRight");
    key("Delete");
    expect(cells()[3]!.textContent).toBe("");
    key("Enter");
    expect(saves[1]).toEqual({ title: "Bread", status: null, done: false });

    fireEvent.keyDown(editorInput(), { key: "Escape" });
    key("ArrowRight");
    key("ArrowRight");
    key("ArrowRight");
    key("Delete");
    press(document.body);
    expect(saves[2]).toEqual({ status: null, done: true });
  });
});

describe("whether the table shows a record", () => {
  it("counts a record's row scrolled out of sight as shown, and one the view left out as not", () => {
    const ids = Array.from({ length: 40 }, (_, index) => String(index));
    const { shows } = setup({ records: records(ids) });

    expect(shows("rec-0")).toBe(true);
    // Below the rows on screen, as earlier typed rows go when more are typed after them.
    expect(shows("rec-39")).toBe(true);
    expect(shows("rec-filtered-out")).toBe(false);
  });
});
