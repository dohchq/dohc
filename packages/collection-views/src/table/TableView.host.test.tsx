// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it("shows the loaded range total, keeps an empty cell out of the average and cancels without writing", () => {
    const { cell, grid, press, onCellChange } = setup({
      records: [...records(), makeRecord("empty", [])],
    });
    fireEvent.click(cell(0, 1), { detail: 1 });
    press("PageDown", { shiftKey: true });
    press("ArrowDown", { shiftKey: true });
    const summary = screen.getByRole("status");
    expect(summary.textContent).toContain("3 loaded rows");
    expect(summary.textContent).toContain("Sum 6 · Average 3");
    press("Delete");
    expect(onCellChange).not.toHaveBeenCalled();
    press("Escape");
    press("Escape");
    expect(grid.querySelectorAll("[aria-selected=true]")).toHaveLength(1);
    expect(grid.querySelector("[data-active]")).toBe(cell(2, 1));
    expect(screen.queryByText(/Average/)).toBeNull();
  });

  it("leaves tab switching to the desktop when a cell is selected", () => {
    const { cell, grid } = setup();
    fireEvent.click(cell(0, 0), { detail: 1 });
    for (const key of ["PageDown", "PageUp"]) {
      expect(fireEvent.keyDown(grid, { key, ctrlKey: true })).toBe(true);
      expect(grid.querySelector("[data-active]")).toBe(cell(0, 0));
    }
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
  it("keeps an empty final cell and maps a block starting in the leftmost selected field", () => {
    const preview = vi.fn();
    const { cell, grid, press, editor } = setup({
      records: [makeRecord("a", [indexedValue("title", "Artist")]), makeRecord("b", [])],
      onPasteRows: preview,
    });
    fireEvent.click(cell(0, 0), { detail: 1 });
    press("ArrowDown", { shiftKey: true });
    let text = "";
    fireEvent.copy(grid, {
      clipboardData: {
        setData: (_format: string, value: string) => {
          text = value;
        },
      },
    });
    press("Escape");
    const paste = (value: string) =>
      fireEvent.paste(grid, { clipboardData: { getData: () => value } });
    paste(text);
    expect(editor()).toBeNull();
    expect(preview.mock.calls[0]?.[0]).toBe('Artist\r\n""');
    fireEvent.keyDown(grid, { key: "a", ctrlKey: true });
    paste("Renée\t4\nAda\t6");
    expect(preview.mock.calls[1]?.[1]).toEqual(["title", "estimate", "done", "tags"]);
  });

  it("pastes one value into the editor, leaves native paste alone there and previews multiple rows", () => {
    const onPasteRows = vi.fn();
    const { cell, grid, editor, onCellChange } = setup({ onPasteRows });
    const paste = (element: HTMLElement, text: string) =>
      fireEvent.paste(element, { clipboardData: { getData: () => text } });
    fireEvent.click(cell(0, 0), { detail: 1 });
    expect(paste(grid, "Linh")).toBe(false);
    const input = editor()!.querySelector("input")!;
    expect(input.value).toBe("Linh");
    expect(paste(input, "Native")).toBe(true);
    expect(onCellChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-a", field: "title", value: "Linh" }),
    );
    fireEvent.click(cell(0, 1), { detail: 1 });
    paste(grid, "1\ttrue\n2\tfalse");
    expect(onPasteRows).toHaveBeenCalledExactlyOnceWith("1\ttrue\n2\tfalse", [
      "estimate",
      "done",
      "tags",
    ]);
    expect(onCellChange).toHaveBeenCalledTimes(1);
    expect(editor()).toBeNull();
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

  it("makes a header the host cannot sort by a label, and gives its mark focus for its words", () => {
    const onSortChange = vi.fn();
    const marks = new Map([["tags", { icon: <svg />, label: '"Stamp" sets this field' }]]);
    setup({
      onSortChange,
      fieldMarks: marks,
      canSortField: (field) => field.name !== "tags",
      sort: [{ field: "tags", direction: "asc" }],
    });
    expect(screen.queryByRole("button", { name: "tags" })).toBeNull();
    const header = screen.getAllByRole("columnheader")[3]!;
    expect(header.textContent).toContain("tags");
    expect(header.hasAttribute("aria-sort")).toBe(false);
    const mark = within(header).getByRole("img", { name: '"Stamp" sets this field' });
    expect(mark.tabIndex).toBe(0);
    fireEvent.focus(mark);
    expect(within(header).getByRole("tooltip").textContent).toBe('"Stamp" sets this field');
    fireEvent.click(screen.getByRole("button", { name: "title" }));
    expect(onSortChange).toHaveBeenCalledExactlyOnceWith([{ field: "title", direction: "asc" }]);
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

  it("opens a picker on the picks a failed change made elsewhere shows", () => {
    const { store } = statusStore({
      "rec-a:tags": {
        state: "unconfirmed",
        value: ["alpha", "beta"],
        reason: "dohc could not confirm this change.",
        retry: vi.fn(),
      },
    });
    const { cell } = setup({ cellStatuses: store });
    fireEvent.click(cell(0, 3));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    expect(
      screen.queryAllByRole("button", { name: /^Remove / }).map((chip) => chip.ariaLabel),
    ).toEqual(["Remove alpha", "Remove beta"]);
  });

  it("shows the stored value beside a held change's words, edits from it, and Dismiss clears the words without opening the editor", () => {
    const dismiss = vi.fn();
    const reason = "The host has this change. This device's file may still be updating.";
    const { store } = statusStore({
      "rec-a:title": { state: "held", value: "Renamed", reason, dismiss },
      "rec-a:done": { state: "held", value: true, reason, dismiss },
    });
    const { cell, press, editor, onCellChange } = setup({ cellStatuses: store });
    expect(cell(0, 0).textContent).toBe(`Task a${reason}`);
    expect(cell(0, 0).querySelector('[data-cell-status="held"]')).not.toBeNull();

    fireEvent.click(within(cell(0, 0)).getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledOnce();
    expect(editor()).toBeNull();

    fireEvent.click(cell(0, 2));
    press(" ");
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recordId: "rec-a", field: "done", value: true }),
    );
  });

  it("offers Discard beside Try again when the host gives it, on the cell and under the selected cell, with Tab through both", () => {
    const retry = vi.fn(),
      discard = vi.fn();
    const reason = "dohc could not confirm this change.";
    const { store } = statusStore({
      "rec-a:title": { state: "unconfirmed", value: "Renamed", reason, retry, discard },
    });
    const { grid, cell, press, editor } = setup({ cellStatuses: store });
    const onCell = within(cell(0, 0)).getByRole("button", { name: "Discard" });
    expect(onCell.title).toBe("Stop trying to save this change. It may already be saved.");
    fireEvent.click(onCell);
    expect(discard).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(editor()).toBeNull();

    grid.focus();
    press("ArrowDown");
    const note = screen.getByRole("note");
    expect(note.textContent).toBe(`${reason}Try againDiscard`);
    press("Tab");
    expect(document.activeElement).toBe(within(note).getByRole("button", { name: "Try again" }));
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    const inNote = within(note).getByRole("button", { name: "Discard" });
    expect(document.activeElement).toBe(inNote);
    fireEvent.keyDown(inNote, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(note).getByRole("button", { name: "Try again" }));
    fireEvent.click(inNote);
    expect(discard).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(grid);
    press("Tab");
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(cell(0, 1).getAttribute("aria-selected")).toBe("true");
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
    });
    expect(onDraftAbandoned).toHaveBeenCalledTimes(3);
    expect(onCellChange).toHaveBeenCalledOnce();
  });

  it("gives its host the value an edit left open saves as, beside its text, and no value for text its field cannot take", () => {
    const onDraftAbandoned = vi.fn();
    const { view, cell, editor, onCellChange } = setup({ onDraftAbandoned });
    const table = (shown: CollectionRecord[]) => (
      <TableView
        schema={schema}
        records={shown}
        onCellChange={onCellChange}
        onDraftAbandoned={onDraftAbandoned}
      />
    );
    const leave = (column: number, text: string) => {
      fireEvent.click(cell(0, column));
      fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
      fireEvent.change(editor()!.querySelector("input")!, { target: { value: text } });
      view.rerender(table(records().slice(1)));
      view.rerender(table(records()));
      return onDraftAbandoned.mock.lastCall?.[0] as object;
    };
    expect(leave(1, " 12 ")).toEqual({
      recordId: "rec-a",
      field: "estimate",
      text: " 12 ",
      value: 12,
    });
    expect(leave(0, "")).toEqual({ recordId: "rec-a", field: "title", text: "", value: null });
    const refused = leave(1, "12x");
    expect(refused).toEqual({ recordId: "rec-a", field: "estimate", text: "12x" });
    expect("value" in refused).toBe(false);
    expect(onDraftAbandoned).toHaveBeenCalledTimes(3);
    expect(onCellChange).not.toHaveBeenCalled();
  });

  it("saves nothing when the table closes under a focused editor, where the browser blurs an input as it removes it, and tells its host the text", () => {
    const onDraftAbandoned = vi.fn();
    const { view, cell, editor, onCellChange } = setup({ onDraftAbandoned });
    fireEvent.click(cell(0, 0));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    const input = editor()!.querySelector("input")!;
    fireEvent.change(input, { target: { value: "Typed" } });
    expect(document.activeElement).toBe(input);
    // Chromium has blurred a focused element as it left the page. jsdom does not, so the test does it for jsdom.
    const blurred = vi.fn();
    input.addEventListener("focusout", blurred);
    const removeChild = Node.prototype.removeChild;
    const removal = vi.spyOn(Node.prototype, "removeChild").mockImplementation(function (
      this: Node,
      child: Node,
    ) {
      if (input.isConnected && child.contains(input)) fireEvent.blur(input);
      return removeChild.call(this, child);
    } as typeof Node.prototype.removeChild);
    view.unmount();
    removal.mockRestore();
    // React hears no event while it changes the page, so that blur saves nothing. A blur while the table is open saves (cells.test.tsx).
    expect(blurred).toHaveBeenCalled();
    expect(onCellChange).not.toHaveBeenCalled();
    expect(onDraftAbandoned).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      field: "title",
      text: "Typed",
      value: "Typed",
    });
  });

  it("keeps its layers in a stacking context of its own, so its sticky header never covers its host's menus", () => {
    const { grid } = setup();
    expect(grid.classList.contains("isolate")).toBe(true);
    fireEvent.click(
      grid.querySelectorAll<HTMLElement>('[role="row"][data-index="0"] [role="gridcell"]')[0]!,
    );
    fireEvent.keyDown(grid, { key: "F2" });
    expect(grid.querySelector('[role="row"]')!.classList.contains("z-20")).toBe(true);
    expect(grid.querySelector("[data-cell-editor]")!.classList.contains("z-10")).toBe(true);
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

  it("shows the stored value on a change the Collection refused, with why, and starts the next edit from what was typed", () => {
    const { store } = statusStore({
      "rec-a:title": {
        state: "refused",
        value: "Typed",
        reason: "Enter a shorter name.",
        dismiss: vi.fn(),
        stored: true,
      },
    });
    const { cell, editor } = setup({ cellStatuses: store });
    expect(cell(0, 0).querySelector('[data-cell-status="refused"]')?.getAttribute("title")).toBe(
      "Enter a shorter name.",
    );
    expect(cell(0, 0).textContent).not.toContain("Typed");
    fireEvent.click(cell(0, 0));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    expect(editor()!.querySelector("input")!.value).toBe("Typed");
  });

  it("acts on the value the cell shows: Space ticks off a box whose tick is pending", () => {
    const { store } = statusStore({ "rec-a:done": { state: "pending", value: true } });
    const { cell, press, onCellChange } = setup({ cellStatuses: store });
    expect(within(cell(0, 2)).getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
    fireEvent.click(cell(0, 2));
    press(" ");
    expect(onCellChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ field: "done", value: false }),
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

  it("marks the row of the record the host shows open, and no other", () => {
    const { view, grid } = setup({ openRecordId: "rec-b" });
    const current = () =>
      [...grid.querySelectorAll('[role="row"][aria-current="true"]')].map((row) =>
        row.getAttribute("data-index"),
      );
    expect(current()).toEqual(["1"]);
    view.rerender(<TableView schema={schema} records={records()} openRecordId={null} />);
    expect(current()).toEqual([]);
  });

  it("keeps the Escape that cancels an edit, and leaves Escape to a host that shows a record open before it clears the selection", () => {
    const escapes = vi.fn();
    const table = (openRecordId: string | null, editingDisabled = false) => (
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") escapes();
        }}
      >
        <TableView
          schema={schema}
          records={records()}
          onCellChange={() => 1}
          openRecordId={openRecordId}
          editingDisabled={editingDisabled}
        />
      </div>
    );
    const view = render(table("rec-a"));
    const grid = screen.getByRole("grid");
    const title = () =>
      grid.querySelectorAll<HTMLElement>('[role="row"][data-index="0"] [role="gridcell"]')[0]!;
    const editor = () => grid.querySelector<HTMLElement>("[data-cell-editor]");
    fireEvent.click(title());
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    fireEvent.keyDown(editor()!.querySelector("input")!, { key: "Escape" });
    expect(editor()).toBeNull();
    expect(escapes).not.toHaveBeenCalled();
    fireEvent.click(title());
    fireEvent.keyDown(grid, { key: "Escape" });
    expect(editor()).toBeNull();
    expect(escapes).not.toHaveBeenCalled();
    fireEvent.click(title());
    fireEvent.change(editor()!.querySelector("input")!, { target: { value: "Typed" } });
    view.rerender(table("rec-a", true));
    fireEvent.keyDown(grid, { key: "Escape" });
    expect(editor()!.querySelector("input")!.value).toBe("Typed");
    expect(escapes).not.toHaveBeenCalled();
    view.rerender(table("rec-a"));
    fireEvent.keyDown(grid, { key: "Escape" });
    expect(editor()).toBeNull();
    expect(escapes).not.toHaveBeenCalled();
    fireEvent.keyDown(grid, { key: "Escape" });
    expect(escapes).toHaveBeenCalledOnce();
    expect(title().getAttribute("aria-selected")).toBe("true");
    view.rerender(table(null));
    fireEvent.keyDown(grid, { key: "Escape" });
    expect(title().getAttribute("aria-selected")).toBeNull();
    // Clearing the selection uses that Escape, so the host, as an expanded canvas card, keeps it.
    expect(escapes).toHaveBeenCalledOnce();
    // With nothing selected, the next Escape is the host's.
    fireEvent.keyDown(grid, { key: "Escape" });
    expect(escapes).toHaveBeenCalledTimes(2);
  });

  it("says what the host gives for a table with no records", () => {
    render(
      <TableView
        schema={schema}
        records={[]}
        emptyText="No records match. Try a shorter search."
      />,
    );
    expect(screen.getByText("No records match. Try a shorter search.")).toBeDefined();
  });
});
