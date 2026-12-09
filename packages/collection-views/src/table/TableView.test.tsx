// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import {
  TableView,
  type CollectionCellChange,
  type TableCellStatus,
  type TableCellStatuses,
  type TableViewProps,
} from "./TableView";
import { indexedValue, makeQueryResult, makeRecord, makeSchema } from "../testSupport";

// The virtualizer measures its scroll element through offsetWidth and
// offsetHeight, which jsdom reports as 0. Give every element a nonzero box
// so rows render (CollectionPage.test.tsx precedent in apps/desktop).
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

function makeRecords(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeRecord(`rec-${index}`, [indexedValue("title", `Task ${index}`)]),
  );
}

function scroller(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>(".overflow-auto");
  if (!element) throw new Error("no scroll element");
  return element;
}

describe("TableView paging", () => {
  it("calls onNearEnd when scrolling nears the end of the loaded rows", () => {
    const onNearEnd = vi.fn();
    const records = makeRecords(200);
    const { container } = render(
      <TableView schema={makeSchema()} records={records} onNearEnd={onNearEnd} />,
    );
    // The viewport renders the first ~26 rows of 200: nowhere near the end.
    expect(onNearEnd).not.toHaveBeenCalled();

    const element = scroller(container);
    element.scrollTop = records.length * 28;
    fireEvent.scroll(element);

    expect(onNearEnd).toHaveBeenCalled();
  });

  it("calls onNearEnd on first render when one page cannot outrun the viewport", () => {
    const onNearEnd = vi.fn();
    render(<TableView schema={makeSchema()} records={makeRecords(30)} onNearEnd={onNearEnd} />);
    expect(onNearEnd).toHaveBeenCalled();
  });
});

describe("an empty table", () => {
  it("says so under its header, and leaves New record to its host", () => {
    render(<TableView schema={makeSchema([{ name: "title", type: "text" }])} records={[]} />);
    expect(screen.getByRole("columnheader", { name: /title/ })).toBeDefined();
    expect(screen.getByText("No records in this Collection yet.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "New record" })).toBeNull();
  });
});

describe("paused table editing", () => {
  it("keeps a tags picker's picks and typed text mounted and still until editing resumes", () => {
    const records = [makeRecord("rec-1", [indexedValue("tags", ["alpha"])])];
    const schema = makeSchema([{ name: "tags", type: "multi-select", options: ["alpha", "beta"] }]);
    const onCellChange = vi.fn(() => 1);
    const onCreateOption = vi.fn();
    const table = (editingDisabled: boolean) => (
      <TableView
        schema={schema}
        records={records}
        editingDisabled={editingDisabled}
        onCellChange={onCellChange}
        onCreateOption={onCreateOption}
      />
    );
    const view = render(table(false));
    fireEvent.click(screen.getByRole("button", { name: "alpha" }));
    const input = screen.getByRole<HTMLInputElement>("combobox");
    fireEvent.change(input, { target: { value: "delta" } });
    view.rerender(table(true));
    expect(screen.getByRole("combobox")).toBe(input);
    expect(input.matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByRole("option", { name: "Create delta" }));
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("button", { name: "Remove delta" })).toBeNull();
    expect(onCreateOption).not.toHaveBeenCalled();
    expect(onCellChange).not.toHaveBeenCalled();

    view.rerender(table(false));
    expect(screen.getByRole("combobox")).toBe(input);
    expect(input.value).toBe("delta");
    expect(input.matches(":disabled")).toBe(false);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCreateOption).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-1",
      recordPath: records[0]!.path,
      field: "tags",
      option: "delta",
      value: ["alpha", "delta"],
      previousValues: [["alpha"]],
    });
    fireEvent.pointerDown(document.body);
    expect(onCreateOption).toHaveBeenCalledTimes(1);
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("does not commit or close a text draft when pausing blurs its input", () => {
    const records = [makeRecord("rec-1", [indexedValue("title", "Before")])];
    const schema = makeSchema([{ name: "title", type: "text" }]);
    const onCellChange = vi.fn(() => 1);
    const table = (editingDisabled: boolean) => (
      <TableView
        schema={schema}
        records={records}
        editingDisabled={editingDisabled}
        onCellChange={onCellChange}
      />
    );
    const view = render(table(false));
    fireEvent.click(screen.getByRole("button", { name: "Before" }));
    const input = screen.getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "Draft" } });
    view.rerender(table(true));
    fireEvent.blur(input);
    expect(onCellChange).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toBe(input);
    view.rerender(table(false));
    expect(input.value).toBe("Draft");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-1",
      recordPath: records[0]!.path,
      field: "title",
      value: "Draft",
    });
  });
});

describe("button fields", () => {
  it("shows a button column as a label that neither sorts nor edits", () => {
    const records = [makeRecord("rec-1", [indexedValue("title", "Invoice 12")])];
    const schema = makeSchema([
      { name: "title", type: "text" },
      { name: "Mark paid", type: "button" },
    ]);
    const onSortChange = vi.fn();
    const onCellChange = vi.fn(() => 1);
    render(
      <TableView
        schema={schema}
        records={records}
        onSortChange={onSortChange}
        onCellChange={onCellChange}
      />,
    );
    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((header) => header.textContent)).toEqual(["title", "Mark paid"]);
    expect(screen.queryByRole("button", { name: "Mark paid" })).toBeNull();
    fireEvent.click(headers[1]!);
    fireEvent.click(screen.getAllByText("Mark paid")[1]!);
    expect(onSortChange).not.toHaveBeenCalled();
    expect(onCellChange).not.toHaveBeenCalled();
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
  });

  it("lets the host draw each button cell for its record, and never a text field's", () => {
    const records = [makeRecord("rec-1", [indexedValue("title", "Invoice 12")])];
    const schema = makeSchema([
      { name: "title", type: "text" },
      { name: "Mark paid", type: "button" },
    ]);
    const renderButton = vi.fn((field: { name: string }, record: { id: string }) => (
      <button type="button">{`${field.name} for ${record.id}`}</button>
    ));
    render(<TableView schema={schema} records={records} renderButton={renderButton} />);
    expect(screen.getByRole("button", { name: "Mark paid for rec-1" })).toBeDefined();
    expect(renderButton.mock.calls.every(([field]) => field.name === "Mark paid")).toBe(true);
    expect(screen.getByText("Invoice 12")).toBeDefined();
  });
});

describe("field marks", () => {
  it("shows a field's mark after its name, and says what it means without renaming the sort control", () => {
    const schema = makeSchema([
      { name: "title", type: "text" },
      { name: "done", type: "checkbox" },
    ]);
    const marks = new Map([
      ["done", { icon: <svg data-testid="mark-icon" />, label: '"Stamp" sets this field' }],
    ]);
    const onSortChange = vi.fn();
    render(
      <TableView
        schema={schema}
        records={makeRecords(1)}
        fieldMarks={marks}
        onSortChange={onSortChange}
      />,
    );

    const done = screen.getByRole("button", { name: "done" });
    const description = document.getElementById(done.getAttribute("aria-describedby") ?? "");
    expect(description?.getAttribute("role")).toBe("tooltip");
    expect(description?.textContent).toBe('"Stamp" sets this field');
    expect(done.querySelector('[data-testid="mark-icon"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "title" }).hasAttribute("aria-describedby")).toBe(
      false,
    );
    expect(screen.getAllByTestId("table-field-mark")).toHaveLength(1);

    fireEvent.click(done);
    expect(onSortChange).toHaveBeenCalledWith([{ field: "done", direction: "asc" }]);
  });

  it("shows the words on hover and focus, keeps them while the pointer is on them, and hides them on Escape", () => {
    const schema = makeSchema([{ name: "done", type: "checkbox" }]);
    const marks = new Map([["done", { icon: <svg />, label: '"Stamp" sets this field' }]]);
    render(<TableView schema={schema} records={makeRecords(1)} fieldMarks={marks} />);
    const done = screen.getByRole("button", { name: "done" });
    const words = document.getElementById(done.getAttribute("aria-describedby") ?? "")!;
    const header = screen.getByRole("columnheader", { name: /done/ });
    expect(words.hidden).toBe(true);

    fireEvent.mouseEnter(header);
    expect(words.hidden).toBe(false);
    // The words sit inside the header, so moving onto them keeps them open.
    fireEvent.mouseOver(words);
    expect(words.hidden).toBe(false);
    fireEvent.mouseLeave(header);
    expect(words.hidden).toBe(true);

    // Focus that a pointer press gives, as when a click sorts the column, shows nothing.
    fireEvent.pointerDown(done);
    act(() => done.focus());
    fireEvent.pointerUp(done);
    expect(words.hidden).toBe(true);
    act(() => done.blur());
    act(() => done.focus());
    expect(words.hidden).toBe(false);
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    fireEvent.keyDown(done, { key: "Escape" });
    document.removeEventListener("keydown", outer);
    expect(words.hidden).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    act(() => done.blur());

    fireEvent.mouseEnter(header);
    act(() => done.focus());
    act(() => done.blur());
    expect(words.hidden).toBe(false);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(words.hidden).toBe(true);
  });

  it("closes every open mark's words with one Escape, even when the focused mark stops the key", () => {
    const schema = makeSchema([
      { name: "title", type: "text" },
      { name: "done", type: "checkbox" },
    ]);
    const marks = new Map([
      ["title", { icon: <svg />, label: '"Name" sets this field' }],
      ["done", { icon: <svg />, label: '"Stamp" sets this field' }],
    ]);
    render(<TableView schema={schema} records={makeRecords(1)} fieldMarks={marks} />);
    const title = screen.getByRole("button", { name: "title" });
    const words = (button: HTMLElement) =>
      document.getElementById(button.getAttribute("aria-describedby") ?? "")!;
    const done = screen.getByRole("button", { name: "done" });
    act(() => title.focus());
    fireEvent.mouseEnter(screen.getByRole("columnheader", { name: /done/ }));
    expect([words(title).hidden, words(done).hidden]).toEqual([false, false]);

    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    fireEvent.keyDown(title, { key: "Escape" });
    document.removeEventListener("keydown", outer);
    expect([words(title).hidden, words(done).hidden]).toEqual([true, true]);
    expect(outer).not.toHaveBeenCalled();
  });
});

describe("selection and keys", () => {
  const schema = makeSchema([
    { name: "title", type: "text" },
    { name: "estimate", type: "number" },
    { name: "done", type: "checkbox" },
    { name: "status", type: "select", options: ["todo", "doing"] },
    { name: "tags", type: "multi-select", options: ["alpha", "beta"] },
    { name: "blocks", type: "relation", collection: "tasks", many: true },
    { name: "Mark paid", type: "button" },
  ]);
  const DONE = 2;
  const taskRecords = (ids: string[] = ["a", "b", "c"]) =>
    ids.map((id) =>
      makeRecord(`rec-${id}`, [
        indexedValue("title", `Task ${id}`),
        indexedValue("estimate", 3),
        indexedValue("done", false),
        indexedValue("status", "todo"),
        indexedValue("tags", ["alpha"]),
        indexedValue("blocks", ["rec-x"]),
      ]),
    );

  function setup(props: Partial<TableViewProps> = {}) {
    const onCellChange = vi.fn((_change: CollectionCellChange) => 1);
    const table = (extra: Partial<TableViewProps> = {}) => (
      <TableView
        schema={schema}
        records={taskRecords()}
        onCellChange={onCellChange}
        {...props}
        {...extra}
      />
    );
    const view = render(table());
    const grid = screen.getByRole("grid");
    const gutter = props.onOpenRecord ? 1 : 0;
    const cell = (row: number, column: number) => {
      const found = grid.querySelectorAll<HTMLElement>(
        `[role="row"][data-index="${row}"] [role="gridcell"]`,
      )[column + gutter];
      if (!found) throw new Error(`no cell at row ${row}, column ${column}`);
      return found;
    };
    const selection = () => {
      const active = grid.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!active) return null;
      expect(grid.getAttribute("aria-activedescendant")).toBe(active.id);
      expect(grid.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
      const row = active.parentElement!;
      return [Number(row.dataset.index), [...row.children].indexOf(active) - gutter];
    };
    /** Presses a key on the grid. False when the grid kept the key from the browser. */
    const press = (
      key: string,
      modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
    ) => fireEvent.keyDown(grid, { key, ...modifiers });
    const editorInput = () => grid.querySelector<HTMLInputElement>("[data-cell-editor] input");
    const selectDone = (row = 0) => fireEvent.click(cell(row, DONE));
    return { view, table, grid, cell, selection, press, editorInput, selectDone, onCellChange };
  }

  it("selects a cell on click and rings it, and starts the edit only where the cell can be edited", () => {
    const readOnly = setup({ onCellChange: undefined });
    expect(readOnly.selection()).toBeNull();
    fireEvent.click(readOnly.cell(1, 0));
    expect(readOnly.selection()).toEqual([1, 0]);
    expect(readOnly.cell(1, 0).className).toContain("ring-2 ring-inset ring-accent");
    expect(readOnly.cell(0, 0).className).not.toContain("ring-2");
    expect(readOnly.editorInput()).toBeNull();
    cleanup();

    const editable = setup();
    fireEvent.click(screen.getByRole("button", { name: "Task b" }));
    expect(editable.selection()).toEqual([1, 0]);
    expect(editable.editorInput()?.value).toBe("Task b");
  });

  it("leaves the selection alone when a click lands in a dialog the host's button opened", () => {
    const { cell, selection } = setup({
      onCellChange: undefined,
      renderButton: () => createPortal(<button type="button">Confirm</button>, document.body),
    });
    fireEvent.click(cell(1, 0));
    // The dialog is the button cell's child in React, and outside it on the page.
    fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]!);
    expect(selection()).toEqual([1, 0]);
  });

  it("is one Tab stop, whatever the number of rows", () => {
    const { grid } = setup({ onOpenRecord: vi.fn() });
    expect(grid.tabIndex).toBe(0);
    const rowStops = [
      ...grid.querySelectorAll<HTMLElement>('[role="row"][data-index] :is(button, input)'),
    ];
    expect(rowStops.length).toBeGreaterThan(0);
    expect(rowStops.every((control) => control.tabIndex === -1)).toBe(true);
  });

  it("moves the selection with the arrow keys and stops at the edges", () => {
    const { selection, press, selectDone, grid } = setup();
    expect(press("ArrowDown")).toBe(false);
    expect(selection()).toEqual([0, 0]);
    expect(document.activeElement).toBe(grid);

    selectDone(1);
    press("ArrowRight");
    expect(selection()).toEqual([1, 3]);
    press("ArrowDown");
    press("ArrowDown");
    expect(selection()).toEqual([2, 3]);
    for (let step = 0; step < 5; step += 1) press("ArrowRight");
    expect(selection()).toEqual([2, 6]);
    for (let step = 0; step < 8; step += 1) press("ArrowLeft");
    expect(selection()).toEqual([2, 0]);
    for (let step = 0; step < 4; step += 1) press("ArrowUp");
    expect(selection()).toEqual([0, 0]);
    expect(press("ArrowDown", { ctrlKey: true })).toBe(true);
    expect(selection()).toEqual([0, 0]);
  });

  it("scrolls the cell a key selects into view, clear of the sticky header", () => {
    const { grid, press, selectDone, selection } = setup({ onOpenRecord: vi.fn() });
    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 96 });
    Object.defineProperty(grid, "clientWidth", { configurable: true, value: 400 });
    selectDone();
    // Rows are 32 tall under a 32 header: 96 of height shows rows 0 and 1.
    press("ArrowDown");
    expect(grid.scrollTop).toBe(0);
    press("ArrowDown");
    expect(grid.scrollTop).toBe(32);
    // done ends at 36 + 260 + 112 + 88 = 496, past a width of 400.
    expect(grid.scrollLeft).toBe(96);
    press("ArrowUp");
    press("ArrowUp");
    expect(grid.scrollTop).toBe(0);
    press("ArrowLeft");
    // Column 1 starts at 36 + 260 = 296, which would be hidden under frozen column 0 at scrollLeft = 96.
    expect(grid.scrollLeft).toBe(0);
    press("ArrowLeft");
    expect(grid.scrollLeft).toBe(0);
    expect(selection()).toEqual([0, 0]);
  });

  it("sticks pinned column 0 editors to the gutter throughout horizontal scrolling", () => {
    const { grid, cell, editorInput } = setup({ onOpenRecord: vi.fn() });
    Object.defineProperty(grid, "clientWidth", { configurable: true, value: 400 });
    grid.scrollLeft = 180;

    fireEvent.click(cell(0, 0));
    const editor = editorInput()?.closest("fieldset") as HTMLElement | null;
    expect(editor).not.toBeNull();
    // Pinned column 0 editors stay sticky at OPEN_COLUMN_WIDTH (36px) across horizontal scroll.
    expect(editor!.classList.contains("sticky")).toBe(true);
    expect(editor!.classList.contains("z-10")).toBe(true);
    expect(editor!.style.left).toBe("36px");
    expect(editor!.parentElement?.style.paddingTop).toBe("0px");
  });

  it("starts an edit with Enter, cancels it with Escape, and keeps the cell selected", () => {
    const { grid, cell, press, selection, editorInput, onCellChange } = setup();
    fireEvent.click(cell(0, 0));
    fireEvent.change(editorInput()!, { target: { value: "Abandoned" } });
    fireEvent.keyDown(editorInput()!, { key: "Escape" });
    expect(editorInput()).toBeNull();
    expect(onCellChange).not.toHaveBeenCalled();
    expect(selection()).toEqual([0, 0]);
    expect(document.activeElement).toBe(grid);

    press("Enter");
    expect(editorInput()?.value).toBe("Task a");
    fireEvent.keyDown(editorInput()!, { key: "Escape" });
    press("Escape");
    expect(selection()).toBeNull();
    expect(grid.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("saves once on Enter and moves down a row, staying on the last row", () => {
    const { cell, selection, editorInput, onCellChange, grid, press } = setup();
    fireEvent.click(cell(1, 0));
    fireEvent.change(editorInput()!, { target: { value: "Renamed" } });
    fireEvent.keyDown(editorInput()!, { key: "Enter" });
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-b",
      recordPath: "tasks/rec-b.md",
      field: "title",
      value: "Renamed",
    });
    expect(editorInput()).toBeNull();
    expect(selection()).toEqual([2, 0]);
    expect(document.activeElement).toBe(grid);

    // The record's own text, untouched, saves nothing.
    press("Enter");
    fireEvent.keyDown(editorInput()!, { key: "Enter" });
    expect(onCellChange).toHaveBeenCalledOnce();
    expect(editorInput()).toBeNull();
    expect(selection()).toEqual([2, 0]);
  });

  it("saves on Tab and Shift+Tab and moves sideways", () => {
    const { cell, selection, editorInput, onCellChange, press } = setup();
    fireEvent.click(cell(0, 0));
    fireEvent.change(editorInput()!, { target: { value: "Renamed" } });
    expect(fireEvent.keyDown(editorInput()!, { key: "Tab" })).toBe(false);
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ field: "title", value: "Renamed" }),
    );
    expect(selection()).toEqual([0, 1]);

    press("Enter");
    fireEvent.change(editorInput()!, { target: { value: "8" } });
    fireEvent.keyDown(editorInput()!, { key: "Tab", shiftKey: true });
    expect(onCellChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ field: "estimate", value: 8 }),
    );
    expect(onCellChange).toHaveBeenCalledTimes(2);
    expect(selection()).toEqual([0, 0]);
  });

  it("moves with Tab across rows, and lets Tab leave at the first and last cell", () => {
    const { press, selectDone, selection } = setup();
    selectDone();
    for (let step = 0; step < 4; step += 1) expect(press("Tab")).toBe(false);
    expect(selection()).toEqual([0, 6]);
    expect(press("Tab")).toBe(false);
    expect(selection()).toEqual([1, 0]);
    expect(press("Tab", { shiftKey: true })).toBe(false);
    expect(selection()).toEqual([0, 6]);
    for (let step = 0; step < 6; step += 1) press("Tab", { shiftKey: true });
    expect(selection()).toEqual([0, 0]);
    // fireEvent returns true when the grid left the key to the browser.
    expect(press("Tab", { shiftKey: true })).toBe(true);
    selectDone(2);
    for (let step = 0; step < 4; step += 1) press("Tab");
    expect(selection()).toEqual([2, 6]);
    expect(press("Tab")).toBe(true);
    press("Escape");
    expect(press("Tab")).toBe(true);
    expect(selection()).toBeNull();
  });

  it("replaces a text-like value with a typed character, and leaves other cells and shortcuts alone", () => {
    const { press, selectDone, selection, editorInput, onCellChange } = setup();
    selectDone();
    press("x");
    expect(editorInput()).toBeNull();
    press("ArrowLeft");
    expect(press("7")).toBe(false);
    expect(editorInput()?.value).toBe("7");
    fireEvent.change(editorInput()!, { target: { value: "75" } });
    fireEvent.keyDown(editorInput()!, { key: "Enter" });
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ field: "estimate", value: 75 }),
    );
    expect(selection()).toEqual([1, 1]);

    expect(press("v", { ctrlKey: true })).toBe(true);
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
  });

  it("clears a value with Delete or Backspace, except a relation, a checkbox, and a button", () => {
    const { press, selectDone, onCellChange, view, table } = setup({
      relationExecutor: vi.fn(async () => makeQueryResult([])),
    });
    selectDone();
    const cleared = () => onCellChange.mock.calls.map(([change]) => [change.field, change.value]);
    press("Delete");
    press("ArrowRight");
    press("Delete");
    press("ArrowRight");
    press("Backspace");
    press("ArrowRight");
    press("Delete");
    press("ArrowRight");
    press("Delete");
    for (let step = 0; step < 6; step += 1) press("ArrowLeft");
    press("Backspace");
    press("ArrowRight");
    press("Delete");
    expect(cleared()).toEqual([
      ["status", null],
      ["tags", []],
      ["title", null],
      ["estimate", null],
    ]);
    expect(onCellChange.mock.calls[0]?.[0]).toEqual({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "status",
      value: null,
    });

    onCellChange.mockClear();
    view.rerender(table({ records: [makeRecord("rec-a", [indexedValue("tags", [])])] }));
    press("Delete");
    for (let step = 0; step < 3; step += 1) press("ArrowRight");
    press("Delete");
    view.rerender(table({ editingDisabled: true }));
    press("Delete");
    press("Enter");
    press("x");
    expect(onCellChange).not.toHaveBeenCalled();
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
  });

  it("opens the selected row's record with Ctrl+Enter or ⌘+Enter, and toggles a checkbox with Enter or Space", () => {
    const onOpenRecord = vi.fn((_record: CollectionRecord) => {});
    const { press, selectDone, onCellChange } = setup({ onOpenRecord });
    selectDone(1);
    expect(press("Enter", { ctrlKey: true })).toBe(false);
    press("Enter", { metaKey: true });
    expect(onOpenRecord.mock.calls.map(([record]) => record.id)).toEqual(["rec-b", "rec-b"]);
    expect(onCellChange).not.toHaveBeenCalled();
    expect(document.querySelector("[data-cell-editor]")).toBeNull();

    press("Enter");
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-b",
      recordPath: "tasks/rec-b.md",
      field: "done",
      value: true,
    });
    expect(press(" ")).toBe(false);
    expect(onCellChange).toHaveBeenCalledTimes(2);

    press("ArrowLeft");
    expect(press(" ")).toBe(false);
    expect(onCellChange).toHaveBeenCalledTimes(2);
    expect(onOpenRecord).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
  });

  it("opens the host's record menu from a right press on a row or the context menu key on a selected cell", () => {
    const onRecordMenu = vi.fn();
    const { cell, press, selectDone } = setup({
      onRecordMenu,
      renderButton: () => createPortal(<button type="button">Confirm</button>, document.body),
    });
    const menuFor = () => onRecordMenu.mock.lastCall?.map((arg, index) => (index ? arg : arg.id));
    expect(fireEvent.contextMenu(cell(1, 0), { clientX: 30, clientY: 40 })).toBe(false);
    expect(menuFor()).toEqual(["rec-b", { x: 30, y: 40 }, false]);
    // A checkbox is the row's too.
    fireEvent.contextMenu(cell(2, DONE).querySelector("input")!, { clientX: 5, clientY: 6 });
    expect(menuFor()).toEqual(["rec-c", { x: 5, y: 6 }, false]);

    selectDone(0);
    expect(press("ContextMenu")).toBe(false);
    expect(menuFor()).toEqual(["rec-a", { x: 0, y: 0 }, true]);
    expect(press("F10", { shiftKey: true })).toBe(false);
    expect(onRecordMenu).toHaveBeenCalledTimes(4);

    // Selected text keeps the window's Copy menu, and the dialog a cell opened is not the row.
    const text = within(cell(1, 0)).getByText("Task b").firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 0, text, 4);
    expect(fireEvent.contextMenu(cell(1, 0))).toBe(true);
    window.getSelection()!.removeAllRanges();
    expect(fireEvent.contextMenu(screen.getAllByRole("button", { name: "Confirm" })[0]!)).toBe(
      true,
    );
    expect(onRecordMenu).toHaveBeenCalledTimes(4);
  });

  it("lets keyboard users focus, cycle, peek, and open relation chips from a selected cell while keeping Enter and F2 for editing", () => {
    const relationSchema = makeSchema([
      { name: "title", type: "text" },
      { name: "project", type: "relation", collection: "projects", many: false },
      { name: "blocks", type: "relation", collection: "tasks", many: true },
      { name: "link", type: "url" },
    ]);
    const relationRecords = [
      makeRecord("rec-a", [
        indexedValue("title", "Ship login"),
        indexedValue("project", "rec-proj", {
          resolvedRelations: [{ recordId: "rec-proj", label: "Q4 Launch" }],
        }),
        indexedValue("blocks", ["rec-1", "rec-2"], {
          resolvedRelations: [
            { recordId: "rec-1", label: "Auth spec" },
            { recordId: "rec-2", label: "Billing API" },
          ],
        }),
        indexedValue("link", "https://dohc.dev"),
      ]),
      makeRecord("rec-b", [indexedValue("title", "Write docs")]),
    ];
    const onOpenRelation = vi.fn();
    const onOpenLink = vi.fn();
    const onOpenRecord = vi.fn();
    const relationExecutor = vi.fn(async () => makeQueryResult([]));
    const hostEscape = vi.fn();
    const view = render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") hostEscape();
        }}
      >
        <TableView
          schema={relationSchema}
          records={relationRecords}
          onCellChange={vi.fn(() => 1)}
          onOpenRelation={onOpenRelation}
          onOpenLink={onOpenLink}
          onOpenRecord={onOpenRecord}
          relationExecutor={relationExecutor}
        />
      </div>,
    );
    const grid = screen.getByRole("grid");
    const pressGrid = (key: string, mods = {}) => fireEvent.keyDown(grid, { key, ...mods });

    // The table stays a single Tab stop even with interactive relation chips and links.
    const rowLinks = [
      ...grid.querySelectorAll<HTMLElement>('[role="row"][data-index] [role="link"]'),
    ];
    expect(rowLinks).toHaveLength(4);
    expect(rowLinks.every((el) => el.tabIndex === -1)).toBe(true);

    // Navigate to single-relation cell (0, 1). Space focuses the chip; Enter/Space opens it.
    grid.focus();
    pressGrid("ArrowDown");
    pressGrid("ArrowRight");
    expect(pressGrid(" ")).toBe(false);
    const projectChip = screen.getByRole("link", { name: "Q4 Launch" });
    expect(document.activeElement).toBe(projectChip);
    expect(document.querySelector("[data-cell-editor]")).toBeNull();

    // Pressing Escape on the chip returns focus to the grid cell without bubbling to the host.
    fireEvent.keyDown(projectChip, { key: "Escape" });
    expect(document.activeElement).toBe(grid);
    expect(hostEscape).not.toHaveBeenCalled();

    // Re-enter with Space and activate with Enter.
    pressGrid(" ");
    expect(document.activeElement).toBe(projectChip);
    fireEvent.keyDown(projectChip, { key: "Enter" });
    expect(onOpenRelation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-proj", label: "Q4 Launch" }),
      relationRecords[0],
    );

    // Ctrl+Enter from a focused chip still opens the row's own record.
    fireEvent.keyDown(projectChip, { key: "Enter", ctrlKey: true });
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith(relationRecords[0]);

    // Enter and F2 from the grid cell still open RelationPicker when editable.
    fireEvent.keyDown(projectChip, { key: "Escape" });
    pressGrid("F2");
    expect(document.querySelector("[data-cell-editor]")).not.toBeNull();
    pressGrid("Escape");
    expect(document.querySelector("[data-cell-editor]")).toBeNull();

    // Multi-relation cell (0, 2): Space focuses chip 1, arrows/Tab cycle to chip 2, Space opens it.
    pressGrid("ArrowRight");
    pressGrid(" ");
    const chip1 = screen.getByRole("link", { name: "Auth spec" });
    const chip2 = screen.getByRole("link", { name: "Billing API" });
    expect(document.activeElement).toBe(chip1);
    fireEvent.keyDown(chip1, { key: "ArrowRight" });
    expect(document.activeElement).toBe(chip2);
    fireEvent.keyDown(chip2, { key: " " });
    expect(onOpenRelation).toHaveBeenCalledTimes(2);
    expect(onOpenRelation).toHaveBeenLastCalledWith(
      expect.objectContaining({ recordId: "rec-2", label: "Billing API" }),
      relationRecords[0],
    );

    // ArrowLeft cycles back to chip 1; Tab moves to chip 2; Tab past chip 2 moves to next cell (0, 3).
    fireEvent.keyDown(chip2, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(chip1);
    fireEvent.keyDown(chip1, { key: "Tab" });
    expect(document.activeElement).toBe(chip2);
    fireEvent.keyDown(chip2, { key: "Tab" });
    expect(document.activeElement).toBe(grid);

    // Selected cell is now URL cell (0, 3): Space focuses link, keeps data-keyboard-nav for the focus halo, and Enter opens it.
    document.documentElement.removeAttribute("data-keyboard-nav");
    pressGrid(" ");
    const urlLink = screen.getByRole("link", { name: "https://dohc.dev" });
    expect(document.activeElement).toBe(urlLink);
    expect(document.documentElement.hasAttribute("data-keyboard-nav")).toBe(true);
    fireEvent.keyDown(urlLink, { key: "Enter" });
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith("https://dohc.dev");

    // Overflowing multi-relation cell reveals clipped chips inside the cell before focusing,
    // and resets scroll whenever focus leaves the cell's links (Escape, native Tab, or pointer blur).
    pressGrid("ArrowLeft");
    const strip = screen.getByRole("link", { name: "Auth spec" }).parentElement!.parentElement!;
    Object.defineProperty(strip, "clientWidth", { configurable: true, value: 160 });
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 360 });
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 160, 32));
    const chip2El = screen.getByRole("link", { name: "Billing API" });
    vi.spyOn(chip2El, "getBoundingClientRect").mockReturnValue(new DOMRect(280, 6, 120, 20));
    pressGrid(" ");
    fireEvent.keyDown(screen.getByRole("link", { name: "Auth spec" }), { key: "ArrowRight" });
    expect(document.activeElement).toBe(chip2El);
    expect(strip.scrollLeft).toBeGreaterThan(0);
    fireEvent.keyDown(chip2El, { key: "Escape" });
    expect(strip.scrollLeft).toBe(0);
    expect(document.activeElement).toBe(grid);

    // Native blur leaving the cell or moving to the cell's edit button also resets scroll.
    pressGrid(" ");
    fireEvent.keyDown(screen.getByRole("link", { name: "Auth spec" }), { key: "ArrowRight" });
    expect(strip.scrollLeft).toBeGreaterThan(0);
    fireEvent.blur(chip2El, { relatedTarget: screen.getByRole("button", { name: "Edit blocks" }) });
    expect(strip.scrollLeft).toBe(0);

    pressGrid(" ");
    fireEvent.keyDown(screen.getByRole("link", { name: "Auth spec" }), { key: "ArrowRight" });
    expect(strip.scrollLeft).toBeGreaterThan(0);
    fireEvent.blur(chip2El, { relatedTarget: document.body });
    expect(strip.scrollLeft).toBe(0);
    grid.focus();
    pressGrid("ArrowRight");

    // Read-only table: Enter on single-relation cell opens directly; Enter on multi-relation focuses first chip.
    onOpenRelation.mockClear();
    view.rerender(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") hostEscape();
        }}
      >
        <TableView
          schema={relationSchema}
          records={relationRecords}
          onOpenRelation={onOpenRelation}
          onOpenLink={onOpenLink}
        />
      </div>,
    );
    grid.focus();
    pressGrid("ArrowLeft");
    pressGrid("ArrowLeft");
    pressGrid("Enter");
    expect(onOpenRelation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-proj", label: "Q4 Launch" }),
      relationRecords[0],
    );
    pressGrid("ArrowRight");
    pressGrid("Enter");
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Auth spec" }));
  });

  it("keeps a number editor that cannot save open, even when another cell is clicked", () => {
    const { cell, selection, editorInput, onCellChange, grid, press } = setup();
    fireEvent.click(cell(0, 1));
    const input = editorInput()!;
    fireEvent.change(input, { target: { value: "twelve" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe("Enter a number.");
    expect(editorInput()).toBe(input);
    expect(selection()).toEqual([0, 1]);

    act(() => grid.focus());
    fireEvent.click(cell(2, 0));
    expect(editorInput()).toBe(input);
    expect(input.value).toBe("twelve");
    expect(document.activeElement).toBe(input);
    expect(selection()).toEqual([0, 1]);
    expect(onCellChange).not.toHaveBeenCalled();

    act(() => grid.focus());
    press("Escape");
    expect(editorInput()).toBeNull();
    expect(selection()).toEqual([0, 1]);
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("saves once when a click away blurs the editor, and leaves focus where the click put it", () => {
    const { cell, selection, editorInput, onCellChange, grid } = setup();
    fireEvent.click(cell(0, 0));
    const input = editorInput()!;
    fireEvent.change(input, { target: { value: "Renamed" } });
    act(() => input.blur());
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ field: "title", value: "Renamed" }),
    );
    expect(editorInput()).toBeNull();
    expect(selection()).toEqual([0, 0]);
    expect(document.activeElement).not.toBe(grid);
  });

  it("keeps the selection on its record through a refresh that reorders rows, without remounting cells", () => {
    const { view, table, cell, press, selectDone, selection, grid } = setup();
    selectDone(1);
    const rowB = cell(1, 0).firstElementChild;
    press("ArrowLeft");
    press("ArrowLeft");
    expect(cell(1, 0).firstElementChild).toBe(rowB);
    expect(selection()).toEqual([1, 0]);

    view.rerender(table({ records: taskRecords(["c", "a", "b"]) }));
    expect(selection()).toEqual([2, 0]);
    expect(cell(2, 0).textContent).toBe("Task b");
    view.rerender(table({ records: taskRecords(["c", "a"]) }));
    expect(selection()).toBeNull();
    expect(grid.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("keeps an open edit through a refresh that moves its row and a scroll past it", () => {
    const onCellChange = vi.fn((_change: CollectionCellChange) => 1);
    const table = (records: CollectionRecord[]) => (
      <TableView
        schema={makeSchema([{ name: "title", type: "text" }])}
        records={records}
        onCellChange={onCellChange}
      />
    );
    const view = render(table(makeRecords(200)));
    fireEvent.click(screen.getByRole("button", { name: "Task 3" }));
    const input = screen.getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "Draft" } });

    view.rerender(table(makeRecords(200).reverse()));
    const element = scroller(view.container);
    element.scrollTop = 100 * 32;
    fireEvent.scroll(element);
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input.value).toBe("Draft");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-3", value: "Draft" }),
    );
  });

  it("shows the host's names for fields and records, while keys drive edits and sort", () => {
    const names: Record<string, string> = { "f-1": "Name", "f-2": "Shipped", "f-3": "Mark paid" };
    const idSchema = makeSchema([
      { name: "f-1", type: "text" },
      { name: "f-2", type: "checkbox" },
      { name: "f-3", type: "button" },
    ]);
    const onCellChange = vi.fn((_change: CollectionCellChange) => 1);
    const onSortChange = vi.fn();
    render(
      <TableView
        schema={idSchema}
        records={[
          makeRecord("rec-1", [indexedValue("f-1", "Invoice 12"), indexedValue("f-2", false)]),
        ]}
        fieldLabel={(field) => names[field] ?? field}
        recordName={(record) => `Invoice for ${record.id}`}
        onCellChange={onCellChange}
        onSortChange={onSortChange}
        onOpenRecord={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "",
      "Name",
      "Shipped",
      "Mark paid",
    ]);
    expect(screen.queryByText(/^f-\d$/)).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Shipped" })).toBeDefined();
    expect(screen.getAllByText("Mark paid")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Open Invoice for rec-1" })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    expect(onSortChange).toHaveBeenCalledExactlyOnceWith([{ field: "f-1", direction: "asc" }]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Shipped" }));
    fireEvent.click(screen.getByRole("button", { name: "Invoice 12" }));
    const input = screen.getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "Invoice 13" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCellChange.mock.calls.map(([change]) => [change.field, change.value])).toEqual([
      ["f-2", true],
      ["f-1", "Invoice 13"],
    ]);
  });
});

describe("pickers", () => {
  // Column order and left edges: title 0 at 0, status 1 at 260, tags 2 at 440, due 3 at 620, owner 4 at 800, link 5 at 980.
  const schema = makeSchema([
    { name: "title", type: "text" },
    { name: "status", type: "select", options: ["todo", "doing"] },
    { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
    { name: "due", type: "date" },
    { name: "owner", type: "person" },
    { name: "link", type: "url" },
  ]);
  const [STATUS, TAGS, DUE, OWNER, LINK] = [1, 2, 3, 4, 5];
  const people = [
    { id: "user-7", name: "Ada" },
    { id: "user-9", name: "Grace" },
  ];
  const pickerRecords = () =>
    ["a", "b"].map((id) =>
      makeRecord(`rec-${id}`, [
        indexedValue("title", `Task ${id}`),
        indexedValue("status", "todo"),
        indexedValue("tags", ["alpha"]),
        indexedValue("due", "2026-11-20"),
        indexedValue("owner", "user-7"),
        indexedValue("link", "https://dohc.dev"),
      ]),
    );

  function setup(props: Partial<TableViewProps> = {}) {
    let writeId = 0;
    const onCellChange = vi.fn((_change: CollectionCellChange) => ++writeId);
    const table = (extra: Partial<TableViewProps> = {}) => (
      <TableView
        schema={schema}
        records={pickerRecords()}
        onCellChange={onCellChange}
        {...props}
        {...extra}
      />
    );
    const view = render(table());
    const grid = screen.getByRole("grid");
    const cell = (row: number, column: number) => {
      const found = grid.querySelectorAll<HTMLElement>(
        `[role="row"][data-index="${row}"] [role="gridcell"]`,
      )[column];
      if (!found) throw new Error(`no cell at row ${row}, column ${column}`);
      return found;
    };
    const open = (row: number, column: number) => fireEvent.click(cell(row, column));
    const selection = () => {
      const active = grid.querySelector<HTMLElement>('[aria-selected="true"][role="gridcell"]');
      if (!active?.parentElement?.hasAttribute("data-index")) return null;
      return [
        Number(active.parentElement.dataset.index),
        [...active.parentElement.children].indexOf(active),
      ];
    };
    const editor = () => grid.querySelector<HTMLElement>("[data-cell-editor]");
    const search = () => screen.getByRole<HTMLInputElement>("combobox");
    const option = (name: string) => screen.getByRole("option", { name });
    const chips = () =>
      screen
        .queryAllByRole("button", { name: /^Remove / })
        .map((chip) => chip.getAttribute("aria-label")?.slice(7));
    const press = (key: string) => fireEvent.keyDown(grid, { key });
    const saved = () => onCellChange.mock.calls.map(([change]) => [change.field, change.value]);
    return {
      view,
      table,
      grid,
      cell,
      open,
      selection,
      editor,
      search,
      option,
      chips,
      press,
      saved,
      onCellChange,
    };
  }

  it("opens a picker as a popover on its cell, wider than the column", () => {
    const { open, editor, press } = setup();
    open(0, STATUS);
    expect(editor()?.className).toContain("dohc-popover dohc-pop-in");
    expect(editor()?.style.width).toBe("240px");
    expect(editor()?.style.top).toBe("0px");
    press("Escape");
    open(1, DUE);
    expect(editor()?.style.width).toBe("250px");
    expect(editor()?.style.top).toBe("32px");
    fireEvent.keyDown(screen.getByRole("grid", { name: "due" }), { key: "Escape" });
    open(0, 0);
    expect(editor()?.className).not.toContain("dohc-pop-in");
    expect(editor()?.style.width).toBe("260px");
  });

  it("keeps a picker inside the visible table when its cell is near the right edge", () => {
    const { grid, open, editor, search } = setup();
    Object.defineProperty(grid, "clientWidth", { configurable: true, value: 600 });
    // status starts at 260: 240 wide, it ends at 500 and fits.
    open(0, STATUS);
    expect(editor()?.style.left).toBe("260px");
    fireEvent.keyDown(search(), { key: "Escape" });
    // tags starts at 410 and would end at 650. It moves left to end 8px inside the edge.
    open(0, TAGS);
    expect(editor()?.style.left).toBe("352px");
    fireEvent.keyDown(search(), { key: "Escape" });
    grid.scrollLeft = 300;
    open(0, DUE);
    expect(editor()?.style.left).toBe("610px");
    fireEvent.keyDown(screen.getByRole("grid", { name: "due" }), { key: "Escape" });
    Object.defineProperty(grid, "clientWidth", { configurable: true, value: 500 });
    open(0, DUE);
    expect(editor()?.style.left).toBe("542px");
  });

  it("saves a picked option, closes, and gives the keys back to the grid with the cell still selected", () => {
    const { grid, open, option, editor, selection, onCellChange } = setup();
    open(1, STATUS);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Search options" }));
    fireEvent.click(option("doing"));
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-b",
      recordPath: "tasks/rec-b.md",
      field: "status",
      value: "doing",
    });
    expect(editor()).toBeNull();
    expect(selection()).toEqual([1, STATUS]);
    expect(document.activeElement).toBe(grid);
  });

  it("saves an option picked with the pointer inside a shadow root", () => {
    // The website's demo mounts the table in a shadow root, where the document
    // sees every press as the root's host.
    const host = document.body.appendChild(document.createElement("div"));
    const container = host
      .attachShadow({ mode: "open" })
      .appendChild(document.createElement("div"));
    const onCellChange = vi.fn(() => 1);
    render(<TableView schema={schema} records={pickerRecords()} onCellChange={onCellChange} />, {
      container,
    });
    const shadow = within(container);
    fireEvent.click(
      shadow.getAllByRole("row")[2]!.querySelectorAll<HTMLElement>('[role="gridcell"]')[STATUS]!,
    );
    const doing = shadow.getByRole("option", { name: "doing" });
    fireEvent.pointerDown(doing);
    fireEvent.click(doing);
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-b", field: "status", value: "doing" }),
    );
    host.remove();
  });

  it("opens a picker with Enter, picks with the keys, and cancels with Escape", () => {
    const { grid, open, search, press, editor, selection, saved } = setup();
    open(0, STATUS);
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(editor()).toBeNull();
    expect(selection()).toEqual([0, STATUS]);
    expect(document.activeElement).toBe(grid);

    press("Enter");
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(saved()).toEqual([["status", "doing"]]);
    expect(selection()).toEqual([0, STATUS]);
    expect(document.activeElement).toBe(grid);
  });

  it("opens a select, tags, or person picker from a typed character, with the character in its search box", () => {
    const { open, search, press, editor, option, saved } = setup({ people });
    open(0, STATUS);
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(press("i")).toBe(false);
    expect(search().value).toBe("i");
    expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual(["doing"]);
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(saved()).toEqual([["status", "doing"]]);

    press("ArrowRight");
    press("g");
    expect(search().value).toBe("g");
    expect(option("gamma")).toBeDefined();
    fireEvent.keyDown(search(), { key: "Escape" });

    // A date has no search, so a typed character opens nothing.
    press("ArrowRight");
    press("1");
    expect(editor()).toBeNull();

    press("ArrowRight");
    press("g");
    expect(screen.getByRole<HTMLInputElement>("combobox", { name: "Search people" }).value).toBe(
      "g",
    );
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(saved().at(-1)).toEqual(["owner", "user-9"]);
  });

  it("saves a tags picker once on Tab and moves the selection sideways", () => {
    const { open, option, search, selection, editor, grid, onCellChange } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.click(option("gamma"));
    expect(onCellChange).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(search(), { key: "Tab" })).toBe(false);
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "tags",
      value: ["alpha", "beta", "gamma"],
      previousValues: [["alpha"]],
    });
    expect(editor()).toBeNull();
    expect(selection()).toEqual([0, DUE]);
    expect(document.activeElement).toBe(grid);

    open(0, TAGS);
    fireEvent.keyDown(search(), { key: "Tab", shiftKey: true });
    expect(selection()).toEqual([0, STATUS]);
    expect(onCellChange).toHaveBeenCalledOnce();
  });

  it("drops a tags picker's picks on Escape and keeps the cell selected", () => {
    const { open, option, search, selection, editor, onCellChange } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(editor()).toBeNull();
    expect(onCellChange).not.toHaveBeenCalled();
    expect(selection()).toEqual([0, TAGS]);
  });

  it("saves a tags picker once when a press lands outside it, and leaves the cell selected", () => {
    const { open, option, selection, editor, saved } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.pointerDown(screen.getByRole("combobox"));
    expect(editor()).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(saved()).toEqual([["tags", ["alpha", "beta"]]]);
    expect(editor()).toBeNull();
    expect(selection()).toEqual([0, TAGS]);
  });

  it("saves the open picker and opens the next cell when a click moves to another cell", () => {
    const { open, option, cell, selection, saved } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    const other = cell(1, STATUS);
    fireEvent.pointerDown(other);
    fireEvent.click(other);
    expect(saved()).toEqual([["tags", ["alpha", "beta"]]]);
    expect(selection()).toEqual([1, STATUS]);
    expect(screen.getByRole("listbox", { name: "status options" })).toBeDefined();
  });

  it("starts a second tags edit from the first when the index has not caught up", () => {
    const { open, option, search, chips, onCellChange } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.pointerDown(document.body);
    open(0, TAGS);
    expect(chips()).toEqual(["alpha", "beta"]);
    fireEvent.click(option("alpha"));
    fireEvent.keyDown(search(), { key: "Tab" });
    expect(onCellChange).toHaveBeenLastCalledWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "tags",
      value: ["beta"],
      previousValues: [["alpha"], ["alpha", "beta"]],
    });
    open(1, TAGS);
    expect(chips()).toEqual(["alpha"]);
  });

  it("clears saved tags the index does not show yet with Delete, and starts the next edit empty", () => {
    const { open, option, search, chips, press, onCellChange } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.keyDown(search(), { key: "Escape" });
    press("Delete");
    expect(onCellChange).toHaveBeenLastCalledWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "tags",
      value: [],
      previousValues: [["alpha"]],
    });
    open(0, TAGS);
    expect(chips()).toEqual([]);
    fireEvent.click(option("gamma"));
    fireEvent.pointerDown(document.body);
    expect(onCellChange).toHaveBeenLastCalledWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "tags",
      value: ["gamma"],
      previousValues: [["alpha"], []],
    });
    press("Escape");
    open(0, TAGS);
    fireEvent.keyDown(search(), { key: "Escape" });
    press("Delete");
    expect(onCellChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: [], previousValues: [["alpha"], [], ["gamma"]] }),
    );
    const calls = onCellChange.mock.calls.length;
    press("Delete");
    expect(onCellChange).toHaveBeenCalledTimes(calls);
  });

  it("forgets a saved tags edit the host discards while the picker is closed, and one the index acknowledges", () => {
    const listeners = new Set<(writeId: number) => void>();
    const subscribeToDiscardedWrites = (listener: (writeId: number) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    const discard = (writeId: number) => listeners.forEach((listener) => listener(writeId));
    const { view, table, open, option, chips } = setup({ subscribeToDiscardedWrites });
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.pointerDown(document.body);
    act(() => discard(1));
    open(0, TAGS);
    expect(chips()).toEqual(["alpha"]);
    fireEvent.click(option("gamma"));
    fireEvent.pointerDown(document.body);

    // The index now shows edit 2, with someone else's removal of alpha on top.
    view.rerender(
      table({
        records: [makeRecord("rec-a", [indexedValue("tags", ["gamma"])])],
        acknowledgedWriteId: () => 2,
      }),
    );
    open(0, TAGS);
    expect(chips()).toEqual(["gamma"]);
  });

  it("starts a tags edit from the index's picks with this table's newer ones on top while its change is pending", () => {
    let status: TableCellStatus | undefined;
    const listeners = new Set<() => void>();
    const cellStatuses: TableCellStatuses = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      get: (recordId, field) => (recordId === "rec-a" && field === "tags" ? status : undefined),
    };
    const { view, table, open, option, search, chips, press, onCellChange } = setup({
      cellStatuses,
    });
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.pointerDown(document.body);
    act(() => {
      status = { state: "pending", value: ["alpha", "beta"] };
      for (const listener of listeners) listener();
    });

    // Someone else picks gamma, and the index shows it before edit 1 lands.
    view.rerender(
      table({ records: [makeRecord("rec-a", [indexedValue("tags", ["alpha", "gamma"])])] }),
    );
    open(0, TAGS);
    expect(chips()).toEqual(["alpha", "gamma", "beta"]);
    fireEvent.keyDown(search(), { key: "Escape" });
    press("Delete");
    expect(onCellChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        value: [],
        previousValues: [
          ["alpha", "gamma"],
          ["alpha", "gamma", "beta"],
        ],
      }),
    );
  });

  it("creates a tags option immediately with pending picks, and starts the next edit from them", () => {
    const onCreateOption = vi.fn((_create: { option: string }) => 41);
    const { open, option, search, chips, onCellChange } = setup({ onCreateOption });
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.change(search(), { target: { value: "delta" } });
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onCreateOption).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      recordPath: "tasks/rec-a.md",
      field: "tags",
      option: "delta",
      value: ["alpha", "beta", "delta"],
      previousValues: [["alpha"]],
    });
    fireEvent.keyDown(search(), { key: "Tab" });
    expect(onCreateOption).toHaveBeenCalledTimes(1);
    expect(onCellChange).not.toHaveBeenCalled();
    open(0, TAGS);
    expect(chips()).toEqual(["alpha", "beta", "delta"]);
  });

  it("hands an option's new color to the host with the field's key", () => {
    const onOptionColorChange = vi.fn();
    const { open, press, search } = setup({ onOptionColorChange });
    open(0, STATUS);
    fireEvent.click(screen.getByRole("button", { name: "Options for doing" }));
    const unchosen = screen
      .getAllByRole("radio")
      .find((swatch) => swatch.getAttribute("aria-checked") === "false")!;
    fireEvent.click(unchosen);
    expect(onOptionColorChange).toHaveBeenCalledExactlyOnceWith(
      "status",
      "doing",
      unchosen.getAttribute("aria-label")!.toLowerCase(),
    );
    fireEvent.keyDown(search(), { key: "Escape" });
    press("ArrowRight");
    press("Enter");
    expect(screen.getByRole("button", { name: "Options for beta" })).toBeDefined();
  });

  it("saves a picked date and gives the keys back to the grid", () => {
    const { grid, open, selection, editor, saved } = setup();
    open(0, DUE);
    fireEvent.click(screen.getByRole("gridcell", { name: "November 3, 2026" }));
    expect(saved()).toEqual([["due", "2026-11-03"]]);
    expect(editor()).toBeNull();
    expect(selection()).toEqual([0, DUE]);
    expect(document.activeElement).toBe(grid);
  });

  it("opens a people picker when the host lists people, and a typed id when it does not", () => {
    const withPeople = setup({
      people,
      personLabel: (id) => people.find((person) => person.id === id)?.name ?? null,
    });
    expect(withPeople.cell(0, OWNER).textContent).toBe("AAda");
    withPeople.open(0, OWNER);
    fireEvent.click(withPeople.option("Grace"));
    expect(withPeople.saved()).toEqual([["owner", "user-9"]]);
    cleanup();

    const without = setup();
    without.open(0, OWNER);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(without.editor()?.querySelector("input")?.value).toBe("user-7");
    expect(without.editor()?.style.width).toBe("150px");
  });

  it("opens a filled link from its text, and edits it from a click beside the text", () => {
    const onOpenLink = vi.fn();
    const { cell, editor, selection } = setup({ onOpenLink });
    fireEvent.click(within(cell(0, LINK)).getByRole("link", { name: "https://dohc.dev" }));
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith("https://dohc.dev");
    expect(editor()).toBeNull();
    expect(selection()).toBeNull();

    fireEvent.click(within(cell(0, LINK)).getByRole("button", { name: "Edit link" }));
    expect(editor()?.querySelector("input")?.value).toBe("https://dohc.dev");
    expect(selection()).toEqual([0, LINK]);
    expect(onOpenLink).toHaveBeenCalledOnce();
    cleanup();

    const plain = setup();
    expect(within(plain.cell(0, LINK)).queryByRole("link")).toBeNull();
    plain.open(0, LINK);
    expect(plain.editor()?.querySelector("input")?.value).toBe("https://dohc.dev");
  });

  it("names a picker's parts by the field's label, not its key", () => {
    const idSchema = makeSchema([
      { name: "f-1", type: "select", options: ["todo"] },
      { name: "f-2", type: "date" },
    ]);
    render(
      <TableView
        schema={idSchema}
        records={[
          makeRecord("rec-1", [indexedValue("f-1", "todo"), indexedValue("f-2", "2026-11-20")]),
        ]}
        fieldLabel={(field) => ({ "f-1": "Stage", "f-2": "Due" })[field] ?? field}
        onCellChange={vi.fn(() => 1)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "todo" }));
    expect(screen.getByRole("listbox", { name: "Stage options" })).toBeDefined();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab" });
    fireEvent.keyDown(screen.getByRole("grid", { name: "" }), { key: "Enter" });
    expect(screen.getByRole("grid", { name: "Due" })).toBeDefined();
    expect(screen.queryByText(/f-\d/)).toBeNull();
  });

  it("keeps every cell's element while a picker opens, takes picks, and closes", () => {
    const { cell, open, option } = setup();
    const before = [
      cell(0, 0).firstElementChild,
      cell(0, TAGS).firstElementChild,
      cell(1, STATUS).firstElementChild,
    ];
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.pointerDown(document.body);
    open(1, STATUS);
    expect([
      cell(0, 0).firstElementChild,
      cell(0, TAGS).firstElementChild,
      cell(1, STATUS).firstElementChild,
    ]).toEqual(before);
    expect(before.every((element) => element?.isConnected)).toBe(true);
  });
});
