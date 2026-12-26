// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TableView, type CollectionCellChange, type TableViewProps } from "./TableView";
import {
  virtualViewport,
  indexedValue,
  makeQueryResult,
  makeRecord,
  makeSchema,
} from "../testSupport";

virtualViewport();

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
    const cell = (row: number, column: number) => {
      const found = grid.querySelectorAll<HTMLElement>(
        `[role="row"][data-index="${row}"] [role="gridcell"]`,
      )[column];
      if (!found) throw new Error(`no cell at row ${row}, column ${column}`);
      return found;
    };
    const selection = () => {
      const active = grid.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!active) return null;
      expect(grid.getAttribute("aria-activedescendant")).toBe(active.id);
      expect(grid.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
      const row = active.parentElement!;
      return [Number(row.dataset.index), [...row.children].indexOf(active)];
    };
    /** Presses a key on the grid. False when the grid kept the key from the browser. */
    const press = (key: string) => fireEvent.keyDown(grid, { key });
    const editorInput = () => grid.querySelector<HTMLInputElement>("[data-cell-editor] input");
    const selectDone = () => fireEvent.click(cell(0, DONE));
    return { view, table, grid, cell, selection, press, editorInput, selectDone, onCellChange };
  }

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
});

it("opens no editor for a record that left the table and came back", () => {
  const schema = makeSchema([{ name: "estimate", type: "number" }]);
  const records = [makeRecord("rec-a", [indexedValue("estimate", 42)])];
  const onDraftAbandoned = vi.fn();
  const table = (shown = records) => (
    <TableView
      schema={schema}
      records={shown}
      onCellChange={vi.fn(() => 1)}
      onDraftAbandoned={onDraftAbandoned}
    />
  );
  const { rerender } = render(table());
  const grid = screen.getByRole("grid");
  fireEvent.click(screen.getByText("42"));
  fireEvent.keyDown(grid, { key: "1" });
  fireEvent.change(grid.querySelector("[data-cell-editor] input")!, { target: { value: "1x" } });
  rerender(table([]));
  expect(onDraftAbandoned).toHaveBeenCalledWith(expect.objectContaining({ text: "1x" }));
  rerender(table());
  expect(screen.getByText("42")).toBeTruthy();
  expect(grid.querySelector("[data-cell-editor]")).toBeNull();
});
