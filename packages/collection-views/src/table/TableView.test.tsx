// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TableView, type CollectionCellChange, type TableViewProps } from "./TableView";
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
    element.scrollTop = records.length * 36;
    fireEvent.scroll(element);

    expect(onNearEnd).toHaveBeenCalled();
  });

  it("opens another page at its first row", () => {
    const table = (offset: number) => (
      <TableView schema={makeSchema()} records={makeRecords(50)} rowOffset={offset} />
    );
    const view = render(table(0));
    const element = scroller(view.container);
    element.scrollTop = 1563;
    fireEvent.scroll(element);
    view.rerender(table(50));
    expect(element.scrollTop).toBe(0);
    element.scrollTop = 900;
    view.rerender(table(50));
    // The same page, re-read, keeps its place.
    expect(element.scrollTop).toBe(900);
    view.rerender(table(0));
    expect(element.scrollTop).toBe(0);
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
    expect(readOnly.cell(1, 0).hasAttribute("data-active")).toBe(true);
    expect(readOnly.cell(0, 0).hasAttribute("data-active")).toBe(false);
    expect(readOnly.editorInput()).toBeNull();
    cleanup();

    const editable = setup();
    fireEvent.click(screen.getByRole("button", { name: "Task b" }));
    expect(editable.selection()).toEqual([1, 0]);
    expect(editable.editorInput()?.value).toBe("Task b");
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
    expect(press("ArrowDown", { ctrlKey: true })).toBe(false);
    expect(selection()).toEqual([2, 0]);
  });

  it("starts an edit with Enter, cancels it with Escape, and keeps the cell selected", () => {
    const { grid, cell, press, selection, editorInput, onCellChange } = setup();
    fireEvent.click(cell(0, 0));
    press("F2");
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
    press("F2");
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
    press("F2");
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

  it("keeps a number editor that cannot save open, even when another cell is clicked", () => {
    const { cell, selection, editorInput, onCellChange, grid, press } = setup();
    fireEvent.click(cell(0, 1));
    press("F2");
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
  const [STATUS, TAGS, _DUE, _OWNER, _LINK] = [1, 2, 3, 4, 5];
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
    const open = (row: number, column: number) => {
      fireEvent.click(cell(row, column));
      press("F2");
    };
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

  it("drops a tags picker's picks on Escape and keeps the cell selected", () => {
    const { open, option, search, selection, editor, onCellChange } = setup();
    open(0, TAGS);
    fireEvent.click(option("beta"));
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(editor()).toBeNull();
    expect(onCellChange).not.toHaveBeenCalled();
    expect(selection()).toEqual([0, TAGS]);
  });
});
