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
const madeTitles = () =>
  screen
    .getAllByRole("row")
    .filter((row) => row.hasAttribute("data-index") && !row.hasAttribute("data-new-record"))
    .map((row) => within(row).getAllByRole("gridcell")[1]!.textContent);
function pressOutside() {
  const outside = document.body.appendChild(document.createElement("button"));
  press(outside);
  outside.remove();
}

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
    expect(grid().scrollTop).toBe(2 * 32 + 32 + 32);
    expect(grid().getAttribute("aria-rowcount")).toBe("4");
    expect(saves).toHaveLength(0);
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("starts from the host's own control, in an empty table too", () => {
    const { start } = setup({ records: [] });
    start();
    expect(newRows()).toHaveLength(1);
    expect(document.activeElement).toBe(editorInput());
  });

  it("works as a row does: Tab, Shift+Tab, arrows, typing to replace, Delete, and Space on a checkbox", () => {
    const { saves, onCellChange } = setup();
    press(addRow());
    type("Milk", "Tab");
    expect(cells()[0]!.textContent).toBe("Milk");
    expect(selected()).toBe(cells()[1]);
    expect(document.activeElement).toBe(grid());

    key("5");
    expect(editorInput().value).toBe("5");
    type("58", "Tab");
    expect(cells()[1]!.textContent).toBe("58");
    expect(selected()).toBe(cells()[2]);

    key(" ");
    expect(within(cells()[2]!).getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
    key("ArrowLeft");
    expect(selected()).toBe(cells()[1]);
    key("Delete");
    expect(cells()[1]!.textContent).toBe("");
    key("Tab", { shiftKey: true });
    expect(selected()).toBe(cells()[0]);
    key("ArrowRight");
    key("ArrowRight");
    key("ArrowRight");
    expect(selected()).toBe(cells()[3]);

    key("F2");
    fireEvent.click(
      within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("doing"),
    );
    expect(cells()[3]!.textContent).toBe("doing");

    key("ArrowLeft");
    key("ArrowLeft");
    key("ArrowLeft");
    key("B");
    type("Bread", "Tab");
    expect(cells()[0]!.textContent).toBe("Bread");
    expect(saves).toHaveLength(0);
    expect(onCellChange).not.toHaveBeenCalled();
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
    ["a press on another row", () => press(screen.getByText("Task a"))],
    [
      "a press on a header, which sorts",
      () => press(screen.getByRole("button", { name: /estimate/ })),
    ],
    ["a press outside the table", () => press(document.body)],
    [
      "Tab past its last cell",
      () => {
        key("ArrowRight");
        key("ArrowRight");
        key("Tab");
      },
    ],
    ["Escape with no editor open", () => key("Escape")],
    ["the arrow up", () => key("ArrowUp")],
  ])("saves the row once when it is left by %s, and starts no new row", (_way, leave) => {
    const { saves } = setup();
    press(addRow());
    type("Milk", "Tab");
    leave();
    expect(saves).toEqual([{ title: "Milk" }]);
    expect(newRows()).toHaveLength(0);
    press(document.body);
    key("Enter");
    expect(saves).toHaveLength(1);
  });

  it("saves the text of an editor still open when a press leaves the row", () => {
    const { saves } = setup();
    press(addRow());
    fireEvent.change(editorInput(), { target: { value: "Milk" } });
    pressOutside();
    expect(saves).toEqual([{ title: "Milk" }]);
    expect(newRows()).toHaveLength(0);
  });

  it("saves the row once when the table closes, with the text of an editor still open", async () => {
    const { saves, unmount } = setup();
    press(addRow());
    type("Milk", "Tab");
    key("5");
    fireEvent.change(editorInput(), { target: { value: "58" } });
    unmount();
    await Promise.resolve();
    expect(saves).toEqual([{ title: "Milk", estimate: 58 }]);
  });

  it("makes one record of a row saved with Enter, whatever happens to the table after", async () => {
    const { saves, unmount } = setup();
    press(addRow());
    type("Milk", "Enter");
    unmount();
    await Promise.resolve();
    expect(saves).toEqual([{ title: "Milk" }]);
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

  it("moves the cursor to a value that stops the save, and says why on that cell", () => {
    const { saves } = setup({}, {}, (values) =>
      values.estimate === undefined ? { field: "estimate", reason: "Enter estimate." } : undefined,
    );
    press(addRow());
    type("Milk", "Enter");

    expect(saves).toHaveLength(0);
    expect(selected()).toBe(cells()[1]);
    expect(cells()[1]!.getAttribute("aria-invalid")).toBe("true");
    const note = screen.getByRole("note");
    expect(note.textContent).toBe("Enter estimate.");
    expect(cells()[1]!.getAttribute("aria-describedby")).toBe(note.id);
    expect(cells()[0]!.textContent).toBe("Milk");

    press(screen.getByText("Task a"));
    expect(selected()).toBe(cells()[1]);
    expect(saves).toHaveLength(0);
    key("5");
    type("5", "Tab");
    expect(cells()[1]!.getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("hands the host a row that a value stops when the table closes, and creates nothing", async () => {
    const { saves, unsaved, unmount } = setup({}, {}, (values) =>
      values.estimate === undefined ? { field: "estimate", reason: "Enter estimate." } : undefined,
    );
    press(addRow());
    type("Milk", "Tab");
    unmount();
    await Promise.resolve();
    // No row is left to say why, so the host keeps what the row held, with what stopped it.
    expect(saves).toHaveLength(0);
    expect(unsaved.mock.calls).toEqual([
      [
        {
          values: { title: "Milk" },
          stopped: { field: "estimate", reason: "Enter estimate." },
          why: "closed",
        },
      ],
    ]);
  });

  it("keeps one new row: New record moves the cursor to the row that is open", () => {
    const { saves, start } = setup();
    press(addRow());
    type("Milk", "Tab");
    expect(selected()).toBe(cells()[1]);

    press(addRow());
    expect(newRows()).toHaveLength(1);
    expect(selected()).toBe(cells()[0]);
    expect(editorInput().value).toBe("Milk");
    fireEvent.keyDown(editorInput(), { key: "Tab" });

    start();
    expect(newRows()).toHaveLength(1);
    expect(document.activeElement).toBe(editorInput());
    expect(saves).toHaveLength(0);
  });

  it("keeps the row, its values and an open edit through a refresh and a sort", () => {
    const { again, saves } = setup();
    press(addRow());
    type("Milk", "Tab");
    key("5");
    const input = editorInput();
    fireEvent.change(input, { target: { value: "58" } });

    again({ records: records() });
    again({ records: records(["b", "c", "a"]), sort: [{ field: "title", direction: "desc" }] });

    expect(screen.getAllByRole("row").at(-1)).toBe(newRow());
    expect(cells()[0]!.textContent).toBe("Milk");
    expect(editorInput()).toBe(input);
    expect(input.value).toBe("58");
    expect(document.activeElement).toBe(input);
    expect(saves).toHaveLength(0);
  });

  it("keeps records made here where and in the order they were typed, each arriving once, until focus leaves the table or the sort changes", () => {
    const makes: ((recordId: string) => void)[] = [];
    const sort = [{ field: "title", direction: "asc" as const }];
    const { again } = setup({ sort }, { save: (_values, made) => void makes.push(made) });
    const titled = (id: string, title: string) => makeRecord(id, [indexedValue("title", title)]);
    const sorted = [titled("rec-ann", "Ann"), ...records(), titled("rec-zed", "Zed")];
    const titles = () =>
      screen
        .getAllByRole("row")
        .filter((row) => row.hasAttribute("data-index") && !row.hasAttribute("data-new-record"))
        .map((row) => within(row).getAllByRole("gridcell")[1]!.textContent);
    const rowOf = (title: string) =>
      screen.getAllByRole("row").find((row) => row.textContent?.includes(title))!;

    press(addRow());
    type("Zed", "Enter");
    type("Ann", "Enter");
    act(() => {
      makes[1]!("rec-ann");
      makes[0]!("rec-zed");
    });
    again({ sort, records: sorted });
    expect(titles()).toEqual(["Task a", "Task b", "Zed", "Ann"]);
    expect(rowOf("Zed").classList.contains("dohc-arrive")).toBe(true);
    expect(rowOf("Task a").classList.contains("dohc-arrive")).toBe(false);
    // jsdom has no AnimationEvent, so React listens for the prefixed name.
    fireEvent(rowOf("Zed"), new Event("webkitAnimationEnd", { bubbles: true }));
    again({ sort, records: [...sorted] });
    expect(rowOf("Zed").classList.contains("dohc-arrive")).toBe(false);
    expect(rowOf("Ann").classList.contains("dohc-arrive")).toBe(true);

    press(within(grid()).getAllByRole("gridcell")[1]!);
    expect(titles()).toEqual(["Task a", "Task b", "Zed", "Ann"]);
    const outside = document.body.appendChild(document.createElement("button"));
    fireEvent.blur(grid(), { relatedTarget: outside });
    outside.remove();
    expect(titles()).toEqual(["Ann", "Task a", "Task b", "Zed"]);

    press(addRow());
    type("Bob", "Enter");
    const desc = [{ field: "title", direction: "desc" as const }];
    again({ sort: desc, records: [...sorted].reverse() });
    act(() => makes[2]!("rec-bob"));
    again({
      sort: desc,
      records: [
        titled("rec-zed", "Zed"),
        ...records(["b", "a"]),
        titled("rec-bob", "Bob"),
        titled("rec-ann", "Ann"),
      ],
    });
    expect(titles()).toEqual(["Zed", "Task b", "Task a", "Bob", "Ann"]);
  });

  it("sorts a row that focus leaving the table saved", () => {
    const makes: ((recordId: string) => void)[] = [];
    const sort = [{ field: "title", direction: "asc" as const }];
    const { again } = setup({ sort }, { save: (_values, made) => void makes.push(made) });
    press(addRow());
    type("Ann", "Tab");
    const outside = document.body.appendChild(document.createElement("button"));
    fireEvent.blur(grid(), { relatedTarget: outside });
    outside.remove();
    act(() => makes[0]!("rec-ann"));
    again({ sort, records: [makeRecord("rec-ann", [indexedValue("title", "Ann")]), ...records()] });
    expect(
      screen
        .getAllByRole("row")
        .filter((row) => row.hasAttribute("data-index") && !row.hasAttribute("data-new-record"))
        .map((row) => within(row).getAllByRole("gridcell")[1]!.textContent),
    ).toEqual(["Ann", "Task a", "Task b"]);
  });

  it("sorts made rows once a press outside the table lands where focus cannot go", () => {
    const makes: ((recordId: string) => void)[] = [];
    const sort = [{ field: "title", direction: "asc" as const }];
    const { again } = setup({ sort }, { save: (_values, made) => void makes.push(made) });
    const ann = makeRecord("rec-ann", [indexedValue("title", "Ann")]);
    press(addRow());
    type("Ann", "Enter");
    act(() => makes[0]!("rec-ann"));
    again({ sort, records: [ann, ...records()] });
    expect(madeTitles()).toEqual(["Task a", "Task b", "Ann"]);

    const heading = document.body.appendChild(document.createElement("h1"));
    press(heading);
    heading.remove();
    again({ sort, records: [ann, ...records()] });
    expect(madeTitles()).toEqual(["Ann", "Task a", "Task b"]);

    press(addRow());
    type("Bob", "Enter");
    act(() => (document.activeElement as HTMLElement).blur());
    act(() => makes[1]!("rec-bob"));
    const bob = makeRecord("rec-bob", [indexedValue("title", "Bob")]);
    again({ sort, records: [ann, bob, ...records()] });
    expect(madeTitles()).toEqual(["Ann", "Task a", "Task b", "Bob"]);
  });

  it("keeps made rows where they were typed while a value that stops the save keeps the new row", () => {
    const makes: ((recordId: string) => void)[] = [];
    const sort = [{ field: "title", direction: "asc" as const }];
    const { again } = setup(
      { sort },
      {
        save: (values, made) =>
          values.title === "Bob" ? { field: "title", reason: "Not Bob." } : void makes.push(made),
      },
    );
    press(addRow());
    type("Ann", "Enter");
    act(() => makes[0]!("rec-ann"));
    const ann = makeRecord("rec-ann", [indexedValue("title", "Ann")]);
    again({ sort, records: [ann, ...records()] });
    type("Bob", "Tab");
    const outside = document.body.appendChild(document.createElement("button"));
    fireEvent.blur(grid(), { relatedTarget: outside });
    outside.remove();
    again({ sort, records: [ann, ...records()] });
    expect(madeTitles()).toEqual(["Task a", "Task b", "Ann"]);
    expect(newRow().textContent).toContain("Bob");
  });

  it("keeps the row and text its field cannot take through a press outside where focus cannot go", () => {
    const { saves } = setup();
    press(addRow());
    type("Milk", "Tab");
    key("a");
    fireEvent.change(editorInput(), { target: { value: "abc" } });
    const heading = document.body.appendChild(document.createElement("h1"));
    press(heading);
    heading.remove();
    expect(saves).toHaveLength(0);
    expect(editorInput().value).toBe("abc");
    expect(screen.getByRole("alert")).toBeDefined();
  });

  it("sorts made rows, and the row it saves, once a press outside the table closes a picker", () => {
    const makes: ((recordId: string) => void)[] = [];
    const sort = [{ field: "title", direction: "asc" as const }];
    const { again } = setup({ sort }, { save: (_values, made) => void makes.push(made) });
    const ann = makeRecord("rec-ann", [indexedValue("title", "Ann")]);
    const bob = makeRecord("rec-bob", [indexedValue("title", "Bob")]);
    const pressHeading = () => {
      const heading = document.body.appendChild(document.createElement("h1"));
      press(heading);
      heading.remove();
    };
    press(addRow());
    type("Ann", "Enter");
    act(() => makes[0]!("rec-ann"));
    again({ sort, records: [ann, ...records()] });
    const taskA = screen.getAllByRole("row").find((row) => row.textContent?.includes("Task a"))!;
    press(within(taskA).getAllByRole("gridcell")[4]!);
    within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("doing");
    pressHeading();
    again({ sort, records: [ann, ...records()] });
    expect(madeTitles()).toEqual(["Ann", "Task a", "Task b"]);

    press(addRow());
    type("Bob", "Tab");
    key("ArrowRight");
    key("ArrowRight");
    key("F2");
    pressHeading();
    act(() => makes[1]!("rec-bob"));
    again({ sort, records: [ann, bob, ...records()] });
    expect(madeTitles()).toEqual(["Ann", "Bob", "Task a", "Task b"]);
  });

  it("gives the host a value whose field went away, and keeps the rest", () => {
    const { again, unsaved } = setup();
    press(addRow());
    type("Milk", "Tab");
    key("5");
    type("5", "Tab");

    again({
      schema: makeSchema([
        FIELDS[0]!,
        FIELDS[2]!,
        { name: "status", type: "select", options: ["todo"] },
      ]),
    });
    expect(unsaved.mock.calls).toEqual([[{ values: { estimate: 5 }, why: "field" }]]);
    expect(cells().map((cell) => cell.textContent)).toEqual(["Milk", "", ""]);
  });

  it("gives back a value whose field stops taking one, says so on the row, and keeps the rest", () => {
    const first = host();
    const view = render(
      hosted(
        first,
        <TableView
          schema={schema}
          records={records()}
          onCellChange={vi.fn(() => 1)}
          onOpenRecord={vi.fn()}
          newRecord={first.newRecord}
        />,
      ),
    );
    press(addRow());
    type("Milk", "Tab");
    key("5");
    type("5", "Tab");
    const next = host({ canEdit: (field) => field.name !== "estimate" });
    next.unsaved.mockReturnValue("A new record no longer takes estimate. dohc kept 5 in a notice.");
    view.rerender(
      hosted(
        next,
        <TableView
          schema={schema}
          records={records()}
          onCellChange={vi.fn(() => 1)}
          onOpenRecord={vi.fn()}
          newRecord={next.newRecord}
        />,
      ),
    );
    expect(next.unsaved.mock.calls).toEqual([[{ values: { estimate: 5 }, why: "field" }]]);
    expect(cells().map((cell) => cell.textContent)).toEqual(["Milk", "", "", ""]);
    expect(screen.getByRole("note").textContent).toContain(
      "A new record no longer takes estimate. dohc kept 5 in a notice.",
    );
    press(cells()[0]!);
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    expect(next.saves).toEqual([{ title: "Milk" }]);
  });

  it("types only in the fields the host takes, and never in a button or a relation", () => {
    const made = host({ canEdit: (field) => field.name !== "title" });
    render(
      hosted(
        made,
        <TableView
          schema={makeSchema([
            ...FIELDS,
            { name: "blocks", type: "relation", collection: "tasks", many: true },
            { name: "Run", type: "button" },
          ])}
          records={records()}
          onCellChange={vi.fn(() => 1)}
          relationExecutor={vi.fn()}
          renderButton={() => <button type="button">Run</button>}
          newRecord={made.newRecord}
        />,
      ),
    );
    press(addRow());
    const fieldCells = within(newRow()).getAllByRole("gridcell");
    expect(selected()).toBe(fieldCells[1]);
    expect(editorInput()).toBeDefined();
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    press(fieldCells[0]!);
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
    press(fieldCells[4]!);
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
    expect(within(newRow()).queryByRole("button", { name: "Run" })).toBeNull();
  });

  it("has the host make the record at once where the table has no field to type in", () => {
    const made = host();
    render(
      hosted(
        made,
        <TableView
          schema={makeSchema([{ name: "Run", type: "button" }])}
          records={[]}
          newRecord={made.newRecord}
        />,
      ),
    );
    fireEvent.click(addRow());
    expect(newRows()).toHaveLength(0);
    expect(made.saves).toEqual([{}]);
  });

  it("builds no column again and remounts no row, and typing draws no other row", () => {
    const renderButton = vi.fn(() => <button type="button">Run</button>);
    const made = host();
    render(
      hosted(
        made,
        <TableView
          schema={makeSchema([...FIELDS, { name: "Run", type: "button" }])}
          records={records()}
          onCellChange={vi.fn(() => 1)}
          renderButton={renderButton}
          newRecord={made.newRecord}
        />,
      ),
    );
    const row = screen.getByText("Task a").closest("[role='row']");
    const cell = screen.getByText("Task a").closest("button");
    press(addRow());
    // A column built again would draw each of its cells as a new element.
    expect(screen.getByText("Task a").closest("[role='row']")).toBe(row);
    expect(screen.getByText("Task a").closest("button")).toBe(cell);

    const drawn = renderButton.mock.calls.length;
    fireEvent.change(editorInput(), { target: { value: "Milk" } });
    fireEvent.change(editorInput(), { target: { value: "Milk and bread" } });
    expect(renderButton.mock.calls.length).toBe(drawn);
  });

  it("removes the row and gives the host its values to save when the host stops taking new records", () => {
    const { again, saves } = setup();
    press(addRow());
    type("Milk", "Tab");
    again({ newRecord: undefined });
    expect(newRows()).toHaveLength(0);
    expect(saves).toEqual([{ title: "Milk" }]);
  });

  it("creates nothing when the table closes over text its field cannot take, and hands the host all the row held", async () => {
    const { saves, unsaved, unmount } = setup();
    press(addRow());
    type("Milk", "Tab");
    key("a");
    fireEvent.change(editorInput(), { target: { value: "abc" } });
    unmount();
    await Promise.resolve();
    expect(saves).toHaveLength(0);
    expect(unsaved.mock.calls).toEqual([
      [{ values: { title: "Milk" }, text: { field: "estimate", text: "abc" }, why: "closed" }],
    ]);
  });

  it("hands the host text its field cannot take when that is all the row holds", async () => {
    const { saves, unsaved, again } = setup();
    press(addRow());
    fireEvent.keyDown(editorInput(), { key: "Tab" });
    key("a");
    fireEvent.change(editorInput(), { target: { value: "abc" } });
    again({ newRecord: undefined });
    await Promise.resolve();
    expect(saves).toHaveLength(0);
    expect(unsaved.mock.calls).toEqual([
      [{ values: {}, text: { field: "estimate", text: "abc" }, why: "closed" }],
    ]);
  });

  it("saves the row on Enter with no editor open: a checkbox is not ticked, and a picker is not opened again", () => {
    const { saves } = setup();
    press(addRow());
    type("Milk", "Tab");
    key("ArrowRight");
    key(" ");
    key(" ");
    key("Enter");
    expect(saves).toEqual([{ title: "Milk" }]);
    expect(within(cells()[2]!).getByRole<HTMLInputElement>("checkbox").checked).toBe(false);

    type("Bread", "Tab");
    key("ArrowRight");
    key("ArrowRight");
    key("F2");
    fireEvent.click(
      within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("doing"),
    );
    expect(document.querySelector("[data-cell-editor]")).toBeNull();
    key("Enter");
    expect(saves).toEqual([{ title: "Milk" }, { title: "Bread", status: "doing" }]);
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    key("Enter");
    expect(saves).toHaveLength(2);
    expect(newRows()).toHaveLength(0);
  });

  it("answers the host whether a record's row is among the rows on screen", () => {
    const many = records(Array.from({ length: 60 }, (_, index) => String(index)));
    const { shows } = setup({ records: many });
    expect(shows("rec-0")).toBe(true);
    expect(shows("rec-59")).toBe(false);
    expect(shows("rec-elsewhere")).toBe(false);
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

  it("counts a field the person typed in as typed, whatever value it holds: text that equals the default makes a record", () => {
    const { saves } = setup({}, { defaults: { title: "Draft", status: "todo" } });
    press(addRow());
    expect(editorInput().value).toBe("Draft");
    pressOutside();
    expect(newRows()).toHaveLength(0);
    expect(saves).toHaveLength(0);

    press(addRow());
    fireEvent.change(editorInput(), { target: { value: "Draf" } });
    fireEvent.change(editorInput(), { target: { value: "Draft" } });
    fireEvent.keyDown(editorInput(), { key: "Tab" });
    press(document.body);
    expect(saves).toEqual([{ title: "Draft", status: "todo" }]);

    press(addRow());
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    key("ArrowRight");
    key("ArrowRight");
    key("ArrowRight");
    key("Delete");
    key("F2");
    fireEvent.click(
      within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("todo"),
    );
    expect(cells()[3]!.textContent).toBe("todo");
    press(document.body);
    expect(saves).toEqual([
      { title: "Draft", status: "todo" },
      { title: "Draft", status: "todo" },
    ]);
  });
});
