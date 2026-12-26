// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import {
  TableView,
  type CollectionCellChange,
  type TableCellStatus,
  type TableCellStatuses,
  type TableHostCell,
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

describe("what the host allows and has not confirmed", () => {
  const schema = makeSchema([
    { name: "title", type: "text" },
    { name: "estimate", type: "number" },
    { name: "done", type: "checkbox" },
    { name: "tags", type: "multi-select", options: ["alpha", "beta"] },
  ]);
  const records = () =>
    ["a", "b"].map((id) =>
      makeRecord(`rec-${id}`, [
        indexedValue("title", `Task ${id}`),
        indexedValue("estimate", 3),
        indexedValue("done", false),
        indexedValue("tags", ["alpha"]),
      ]),
    );

  function statusStore(initial: Record<string, TableCellStatus> = {}) {
    let statuses = new Map(Object.entries(initial));
    const listeners = new Set<() => void>();
    const store: TableCellStatuses = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      get: (recordId, field) => statuses.get(`${recordId}:${field}`),
    };
    const set = (next: Record<string, TableCellStatus>) =>
      act(() => {
        statuses = new Map(Object.entries(next));
        for (const listener of listeners) listener();
      });
    return { store, set };
  }

  it("toggles the visible checkbox after a refusal", () => {
    const { store } = statusStore({
      "rec-a:done": {
        state: "refused",
        stored: true,
        value: true,
        reason: "Failed",
        dismiss: vi.fn(),
      },
    });
    const { cell, press, onCellChange } = setup({ cellStatuses: store });
    fireEvent.click(cell(0, 2));
    press(" ");
    expect(onCellChange).toHaveBeenLastCalledWith(expect.objectContaining({ value: true }));
  });
  it("does not reopen a withdrawn editor", () => {
    const { view, cell, press, editor, onCellChange } = setup();
    fireEvent.click(cell(0, 0));
    press("F2");
    expect(editor()).toBeTruthy();
    view.rerender(<TableView schema={schema} records={records()} />);
    view.rerender(<TableView schema={schema} records={records()} onCellChange={onCellChange} />);
    expect(editor()).toBeNull();
  });
  function setup(props: Partial<TableViewProps> = {}) {
    const onCellChange = vi.fn((_change: CollectionCellChange) => 1);
    const view = render(
      <TableView schema={schema} records={records()} onCellChange={onCellChange} {...props} />,
    );
    const grid = screen.getByRole("grid");
    const cell = (row: number, column: number) => {
      const found = grid.querySelectorAll<HTMLElement>(
        `[role="row"][data-index="${row}"] [role="gridcell"]`,
      )[column];
      if (!found) throw new Error(`no cell at row ${row}, column ${column}`);
      return found;
    };
    /** Presses a key on the grid. False when the grid kept the key from the browser. */
    const press = (key: string, modifiers: { shiftKey?: boolean } = {}) =>
      fireEvent.keyDown(grid, { key, ...modifiers });
    const editor = () => grid.querySelector<HTMLElement>("[data-cell-editor]");
    return { view, grid, cell, press, editor, onCellChange };
  }

  it("selects first, extends by key or over a checkbox, and copies the same records after a refresh", () => {
    const { cell, grid, editor, press, onCellChange, view } = setup();
    fireEvent.click(cell(0, 0), { detail: 1 });
    expect(editor()).toBeNull();
    expect(document.activeElement).toBe(grid);
    expect(press("ArrowDown", { shiftKey: true })).toBe(false);
    expect(press("ArrowRight", { shiftKey: true })).toBe(false);
    expect(grid.querySelectorAll("[aria-selected=true]")).toHaveLength(4);
    expect(grid.getAttribute("aria-activedescendant")).toBe(cell(1, 1).id);
    const copy = () => {
      let text = "";
      fireEvent.copy(grid, {
        clipboardData: {
          setData: (format: string, value: string) => {
            if (format === "text/plain") text = value;
          },
        },
      });
      return text.replaceAll("\r\n", "\n");
    };
    expect(copy()).toBe("Task a\t3\nTask b\t3");
    fireEvent.click(within(cell(1, 2)).getByRole("checkbox"), { shiftKey: true });
    expect(onCellChange).not.toHaveBeenCalled();
    expect(grid.querySelectorAll("[aria-selected=true]")).toHaveLength(6);
    const [a, b] = records();
    view.rerender(
      <TableView
        schema={schema}
        records={[b!, makeRecord("third", [indexedValue("title", "EXCLUDED")]), a!]}
        onCellChange={onCellChange}
      />,
    );
    expect(grid.querySelectorAll("[aria-selected=true]")).toHaveLength(6);
    expect(copy()).toBe("Task b\t3\tfalse\nTask a\t3\tfalse");
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("never exports hidden, host-only or unresolved values, and protects spreadsheet text", () => {
    const host = new Map([["estimate", { cell: () => <span>Unavailable</span> }]]);
    const fields = makeSchema([
      { name: "title", type: "text" },
      { name: "hidden", type: "text" },
      { name: "person", type: "person" },
      { name: "links", type: "relation", collection: "tasks", many: true },
      { name: "estimate", type: "number" },
    ]);
    const row = makeRecord("a", [
      indexedValue("title", "=1+1"),
      indexedValue("hidden", "private answer"),
      indexedValue("person", "opaque"),
      indexedValue("links", ["private-id"]),
      indexedValue("estimate", 2339),
    ]);
    const { cell, grid, press } = setup({
      schema: fields,
      records: [row],
      visibleFields: ["title", "person", "links", "estimate"],
      hostCells: host,
    });
    fireEvent.click(cell(0, 0), { detail: 1 });
    press("End", { shiftKey: true });
    const setData = vi.fn();
    fireEvent.copy(grid, { clipboardData: { setData } });
    expect(setData.mock.calls).toEqual([["text/plain", "'=1+1\t\t\t"]]);
  });

  it("pastes quotation marks in one cell literally", () => {
    const { cell, grid, editor, press, onCellChange } = setup({
      records: [makeRecord("a", [indexedValue("title", 'Sam "Ice" Lee')]), makeRecord("b", [])],
    });
    const copy = () => {
      let text = "";
      fireEvent.copy(grid, {
        clipboardData: {
          setData: (_format: string, value: string) => {
            text = value;
          },
        },
      });
      return text;
    };
    const paste = (text: string) =>
      fireEvent.paste(grid, { clipboardData: { getData: () => text } });
    fireEvent.click(cell(0, 0), { detail: 1 });
    const single = copy();
    press("ArrowDown");
    paste(single);
    const input = editor()!.querySelector("input")!;
    expect(input.value).toBe('Sam "Ice" Lee');
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("never replaces a read-only value from the clipboard", () => {
    const { cell, grid, editor } = setup({ onCellChange: undefined });
    fireEvent.click(cell(0, 0));
    for (const text of ["Linh", "a\tb"]) {
      fireEvent.paste(grid, { clipboardData: { getData: () => text } });
      expect(editor()).toBeNull();
      expect(cell(0, 0).textContent).toBe("Task a");
    }
  });

  it("gives a cell the host refuses no edit path, by click or by key", () => {
    const canEditCell = (record: CollectionRecord, field: { name: string }) =>
      record.id === "rec-b" && field.name !== "estimate";
    const { cell, press, editor, onCellChange } = setup({ canEditCell });
    expect(within(cell(0, 0)).queryByRole("button")).toBeNull();
    expect(within(cell(0, 2)).getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);

    fireEvent.click(cell(0, 0));
    expect(cell(0, 0).getAttribute("aria-selected")).toBe("true");
    for (const key of ["Enter", "x", "Delete", "Backspace"]) press(key);
    expect(editor()).toBeNull();
    fireEvent.click(cell(0, 2));
    press(" ");
    press("Enter");
    fireEvent.click(cell(1, 1));
    press("Enter");
    press("7");
    expect(editor()).toBeNull();
    expect(onCellChange).not.toHaveBeenCalled();

    fireEvent.click(cell(1, 2));
    press(" ");
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-b", field: "done", value: true }),
    );
    fireEvent.click(cell(1, 0));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    expect(editor()).not.toBeNull();
  });

  it("shows a pending change on its cell alone, with the value the person gave", () => {
    const drawn = vi.fn();
    const { store, set } = statusStore();
    const hostCells = new Map<string, TableHostCell>([
      [
        "estimate",
        {
          cell: (record) => {
            drawn(record.id);
            return <span>host</span>;
          },
        },
      ],
    ]);
    const { cell } = setup({ cellStatuses: store, hostCells });
    expect(cell(0, 0).querySelector("[data-cell-status]")).toBeNull();
    drawn.mockClear();

    set({ "rec-a:title": { state: "pending", value: "Renamed" } });
    expect(cell(0, 0).textContent).toBe("RenamedSaving");
    expect(cell(0, 0).querySelector('[data-cell-status="pending"]')).not.toBeNull();
    expect(cell(1, 0).textContent).toBe("Task b");
    expect(drawn).not.toHaveBeenCalled();

    set({});
    expect(cell(0, 0).textContent).toBe("Task a");
    expect(drawn).not.toHaveBeenCalled();
  });

  it("offers Try again on a cell the host could not confirm, by pointer and by Tab, without opening its editor", () => {
    const retry = vi.fn();
    const reason = "dohc could not confirm this change.";
    const { store } = statusStore({
      "rec-a:title": { state: "unconfirmed", value: "Renamed", reason, retry },
    });
    const { grid, cell, press, editor } = setup({ cellStatuses: store });
    expect(cell(0, 0).textContent).toContain("Renamed");
    expect(cell(0, 0).querySelector("[data-cell-status]")?.textContent).toBe(reason);

    fireEvent.click(within(cell(0, 0)).getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(editor()).toBeNull();
    expect(cell(0, 0).hasAttribute("aria-selected")).toBe(false);

    grid.focus();
    press("ArrowDown");
    const note = screen.getByRole("note");
    expect(note.textContent).toBe(`${reason}Try again`);
    expect(cell(0, 0).getAttribute("aria-describedby")).toBe(note.id);
    expect(press("Tab")).toBe(false);
    const action = within(note).getByRole("button", { name: "Try again" });
    expect(document.activeElement).toBe(action);
    fireEvent.click(action);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(grid);

    press("Tab");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(grid);
    expect(cell(0, 0).getAttribute("aria-selected")).toBe("true");
    press("Tab");
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(cell(0, 1).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("tells its host the text of an edit that goes with its record, its field, or the table, and nothing of one saved, cancelled, or not typed in", () => {
    const onDraftAbandoned = vi.fn();
    const { view, cell, editor, onCellChange } = setup({ onDraftAbandoned });
    const rerender = (props: Partial<TableViewProps>) =>
      view.rerender(
        <TableView
          schema={schema}
          records={records()}
          onCellChange={onCellChange}
          onDraftAbandoned={onDraftAbandoned}
          {...props}
        />,
      );
    const typeInto = (row: number, column: number, text: string) => {
      fireEvent.click(cell(row, column));
      fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
      fireEvent.change(editor()!.querySelector("input")!, { target: { value: text } });
    };

    typeInto(0, 0, "Saved");
    fireEvent.keyDown(editor()!.querySelector("input")!, { key: "Enter" });
    typeInto(0, 0, "Cancelled");
    fireEvent.keyDown(editor()!.querySelector("input")!, { key: "Escape" });
    fireEvent.click(cell(0, 0));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    rerender({ records: records().slice(1) });
    expect(onDraftAbandoned).not.toHaveBeenCalled();

    rerender({});
    typeInto(0, 0, "Typed");
    rerender({ records: records().slice(1) });
    expect(onDraftAbandoned).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      field: "title",
      text: "Typed",
      value: "Typed",
      openedOn: "Task a",
    });
    typeInto(0, 1, "12");
    rerender({
      records: records().slice(1),
      schema: makeSchema([{ name: "title", type: "text" }]),
    });
    expect(onDraftAbandoned).toHaveBeenLastCalledWith({
      recordId: "rec-b",
      field: "estimate",
      text: "12",
      value: 12,
      openedOn: expect.anything(),
    });
    fireEvent.click(cell(0, 0));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    fireEvent.keyDown(editor()!.querySelector("input")!, { key: "Escape" });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "x" });
    view.unmount();
    expect(onDraftAbandoned).toHaveBeenLastCalledWith({
      recordId: "rec-b",
      field: "title",
      text: "x",
      value: "x",
      openedOn: "Task b",
    });
    expect(onDraftAbandoned).toHaveBeenCalledTimes(3);
    expect(onCellChange).toHaveBeenCalledOnce();
  });

  it("says why a change was refused, starts the next edit from what was typed, and dismisses it", () => {
    const dismiss = vi.fn();
    const { store, set } = statusStore({
      "rec-a:title": { state: "refused", value: "Typed", reason: "Enter a shorter name.", dismiss },
    });
    const { cell, press, editor } = setup({ cellStatuses: store });
    expect(cell(0, 0).querySelector('[data-cell-status="refused"]')?.getAttribute("title")).toBe(
      "Enter a shorter name.",
    );

    fireEvent.click(cell(0, 0));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    expect(editor()!.querySelector("input")!.value).toBe("Typed");
    fireEvent.keyDown(editor()!.querySelector("input")!, { key: "Escape" });
    expect(screen.getByRole("note").textContent).toBe("Enter a shorter name.Dismiss");

    fireEvent.click(within(cell(0, 0)).getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledOnce();
    set({
      "rec-a:title": {
        state: "waiting",
        value: "Typed",
        reason: "Waiting for an earlier change to this record.",
      },
    });
    expect(screen.getByRole("note").textContent).toBe(
      "Waiting for an earlier change to this record.",
    );
    expect(press("Tab")).toBe(false);
    expect(cell(0, 1).getAttribute("aria-selected")).toBe("true");
  });

  it("says a cleared value was not saved, and uses it again only over the value shown beside it", () => {
    const { store } = statusStore({
      "rec-a:title": {
        state: "refused",
        value: null,
        reason: "This record changed first.",
        stored: true,
        conflict: true,
        dismiss: vi.fn(),
      },
    });
    const { cell, onCellChange } = setup({ cellStatuses: store });
    expect(cell(0, 0).textContent).toMatch(/^Task aNot saved: Empty/);
    fireEvent.click(within(cell(0, 0)).getByRole("button", { name: "Use mine" }));
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ field: "title", value: null, openedOn: "Task a" }),
    );
  });

  it("lets the host draw a cell and its editor, and never opens its own editor there", () => {
    const hostEditor = vi.fn((record: CollectionRecord, close: () => void) => (
      <button type="button" onClick={close}>{`Attach to ${record.id}`}</button>
    ));
    const hostCells = new Map<string, TableHostCell>([
      ["title", { cell: (record) => <span>{`File of ${record.id}`}</span>, editor: hostEditor }],
      ["estimate", { cell: () => <span>Read only</span> }],
    ]);
    const { grid, cell, press, editor, onCellChange } = setup({ hostCells });
    expect(cell(0, 0).textContent).toBe("File of rec-a");
    expect(screen.queryByText("Task a")).toBeNull();

    fireEvent.click(cell(0, 1));
    press("ArrowLeft");
    expect(cell(0, 0).getAttribute("aria-selected")).toBe("true");
    press("x");
    press("Delete");
    expect(editor()).toBeNull();
    expect(onCellChange).not.toHaveBeenCalled();

    press("Enter");
    const attach = within(editor()!).getByRole("button", { name: "Attach to rec-a" });
    expect(editor()!.querySelector("input")).toBeNull();
    attach.focus();
    fireEvent.click(attach);
    expect(editor()).toBeNull();
    expect(document.activeElement).toBe(grid);

    fireEvent.click(cell(0, 1));
    press("Enter");
    expect(editor()).toBeNull();
  });

  it("lands a box once when the save of a tick made here is confirmed, and at no other time", () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { store, set } = statusStore({ "rec-b:done": { state: "pending", value: true } });
    const { grid, cell, press } = setup({ cellStatuses: store });
    const box = (row: number) => within(cell(row, 2)).getByRole("checkbox");
    const landed = () => grid.querySelectorAll(".dohc-landed").length;
    const pending = (value: boolean): TableCellStatus => ({ state: "pending", value });
    // A save nobody made here, such as one still out when the table opened.
    set({});
    expect(landed()).toBe(0);

    // A bulk save without any local tick.
    set({ "rec-a:done": pending(true), "rec-b:done": pending(true) });
    set({});
    expect(landed()).toBe(0);

    fireEvent.click(box(0));
    set({ "rec-a:done": pending(true) });
    expect(landed()).toBe(0);
    set({});
    expect(box(0).classList.contains("dohc-landed")).toBe(true);
    expect(landed()).toBe(1);
    vi.advanceTimersByTime(300);
    expect(landed()).toBe(0);

    // The same cell saving again, for an edit that was not a tick.
    set({ "rec-a:done": pending(true) });
    set({});
    expect(landed()).toBe(0);

    fireEvent.click(cell(1, 2));
    press(" ");
    set({ "rec-b:done": pending(true) });
    set({});
    expect(box(1).classList.contains("dohc-landed")).toBe(true);
    vi.advanceTimersByTime(300);
    expect(landed()).toBe(0);

    // A tick undone before the table read it back, and one that waited offline and was discarded.
    fireEvent.click(box(0));
    set({ "rec-a:done": pending(true) });
    set({ "rec-a:done": pending(false) });
    set({});
    fireEvent.click(box(0));
    set({ "rec-a:done": { state: "waiting", value: true, reason: "Offline" } });
    set({});
    set({ "rec-a:done": pending(true) });
    set({});
    expect(landed()).toBe(0);

    // A tick that failed, even once a retry saves it.
    fireEvent.click(box(0));
    set({ "rec-a:done": pending(true) });
    set({
      "rec-a:done": { state: "unconfirmed", value: true, reason: "Save failed", retry: vi.fn() },
    });
    set({ "rec-a:done": pending(true) });
    set({});
    expect(landed()).toBe(0);
  });
});
