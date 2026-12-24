// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionValue, FieldDefinition } from "@dohc/workspace-contracts";
import type { CollectionQueryExecutor } from "../store";
import type { CarriedSelection } from "../useAcknowledgedSelection";
import { CellEditor, FieldCell } from "./cells";
import { V1_FIELDS, deferred, indexedValue, makeQueryResult, makeRecord } from "../testSupport";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const option = (name: string | RegExp) => screen.getByRole("option", { name });
const picked = (name: string) => option(name).getAttribute("aria-selected") === "true";
const search = () => screen.getByRole<HTMLInputElement>("combobox");
/**
 * Picks or removes a tag, then saves as closing the picker does. These tests
 * mock `close`, so the picker stays mounted the way a second edit finds the
 * cell: the first save is not in the index yet.
 */
function setTag(name: string) {
  fireEvent.click(option(name));
  fireEvent.keyDown(search(), { key: "Tab" });
}

it.each(["relation", "multi-select"] as const)(
  "keeps a later %s write intact when an earlier write is discarded",
  async (kind) => {
    let nextId = 0;
    let discard!: (writeId: number) => void;
    const emit = vi.fn(
      (_value: CollectionValue, _previous?: readonly CollectionValue[]) => ++nextId,
    );
    const selectionField: FieldDefinition =
      kind === "relation"
        ? { name: "links", type: "relation", collection: "tasks", many: true }
        : field("tags");
    const names = kind === "relation" ? ["a", "b", "c"] : ["alpha", "beta", "gamma"];
    const executor = vi.fn(async () =>
      makeQueryResult(names.map((id) => makeRecord(id, [indexedValue("title", id)]))),
    );
    const editor = (value: string[], acknowledgedWriteId = 0) => (
      <CellEditor
        field={selectionField}
        indexed={indexedValue(selectionField.name, value)}
        acknowledgedWriteId={acknowledgedWriteId}
        subscribeToDiscardedWrites={(listener) => {
          discard = listener;
          return () => {};
        }}
        emit={emit}
        close={() => {}}
        relationExecutor={executor}
      />
    );
    const toggle = async (name: string) =>
      kind === "relation"
        ? fireEvent.click(await screen.findByRole("checkbox", { name }))
        : setTag(name);
    const chosen = (name: string) =>
      kind === "relation"
        ? screen.getByRole<HTMLInputElement>("checkbox", { name }).checked
        : picked(name);
    const view = render(editor([]));
    await toggle(names[0]!);
    await toggle(names[1]!);
    expect(emit.mock.calls[1]?.[0]).toEqual(names.slice(0, 2));
    act(() => discard(1));
    expect(chosen(names[0]!)).toBe(true);
    view.rerender(editor([names[2]!]));
    expect(chosen(names[2]!)).toBe(true);
    await toggle(names[2]!);
    expect(emit.mock.calls.at(-1)?.[0]).toEqual(names.slice(0, 2));
    view.rerender(editor(names.slice(0, 2), 2));
    expect(chosen(names[0]!)).toBe(true);
    expect(chosen(names[1]!)).toBe(true);
  },
);

function field(name: string): FieldDefinition {
  const match = V1_FIELDS.find((entry) => entry.name === name);
  if (!match) throw new Error(`no test field named ${name}`);
  return match;
}

describe("FieldCell display", () => {
  it("renders a checkbox, disabled when read-only", () => {
    render(<FieldCell field={field("done")} indexed={indexedValue("done", true)} />);
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox");
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(true);
  });

  it("renders a select value with a dot in its chosen color, gray included so the words line up", () => {
    const status: FieldDefinition = {
      name: "status",
      type: "select",
      options: ["todo", "doing"],
      colors: { doing: "amber" },
    };
    render(<FieldCell field={status} indexed={indexedValue("status", "doing")} />);
    expect(screen.getByText("doing").parentElement?.dataset.optionColor).toBe("amber");
    cleanup();
    render(<FieldCell field={status} indexed={indexedValue("status", "todo")} />);
    expect(screen.getByText("todo").previousElementSibling?.className).toContain("bg-muted");
  });
});

function writeEmitter() {
  let writeId = 0;
  return vi.fn(
    (_value: CollectionValue, _previousValues?: readonly CollectionValue[]) => ++writeId,
  );
}

interface EditorCase {
  fieldName: string;
  value: CollectionValue;
  typed?: string;
  emit?: (value: CollectionValue, previousValues?: readonly CollectionValue[]) => number;
  close?: (to?: string) => void;
  onCreateOption?: (option: string, nextValue: CollectionValue) => void;
  onOptionColorChange?: (option: string, color: string) => void;
  people?: ReadonlyArray<{ id: string; name: string }>;
  relationExecutor?: CollectionQueryExecutor;
  carried?: CarriedSelection;
}

function renderEditor({ fieldName, value, emit, close, ...rest }: EditorCase) {
  return render(
    <CellEditor
      acknowledgedWriteId={0}
      field={field(fieldName)}
      indexed={value === null ? undefined : indexedValue(fieldName, value)}
      emit={emit ?? writeEmitter()}
      close={close ?? vi.fn()}
      {...rest}
    />,
  );
}

describe("CellEditor", () => {
  it("commits a text edit on Enter and closes", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    renderEditor({ fieldName: "title", value: "Old", emit, close });
    const input = screen.getByDisplayValue<HTMLInputElement>("Old");
    fireEvent.change(input, { target: { value: "New title" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(emit).toHaveBeenCalledExactlyOnceWith("New title");
    expect(close).toHaveBeenCalledOnce();
  });

  it("cancels a text edit on Escape without an event", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    renderEditor({ fieldName: "title", value: "Old", emit, close });
    const input = screen.getByDisplayValue<HTMLInputElement>("Old");
    fireEvent.change(input, { target: { value: "abandoned" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(emit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps a number that does not parse open, says what to do, and saves nothing", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    renderEditor({ fieldName: "estimate", value: 1, emit, close });
    const input = screen.getByDisplayValue<HTMLInputElement>("1");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(input, { target: { value: "twelve" } });
    for (const leave of [
      () => fireEvent.keyDown(input, { key: "Enter" }),
      () => fireEvent.keyDown(input, { key: "Tab" }),
      () => fireEvent.blur(input),
    ]) {
      leave();
      expect(emit).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    }
    const error = screen.getByRole("alert");
    expect(error.textContent).toBe("Enter a number.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(input.hasAttribute("data-unsaved")).toBe(true);

    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(emit).toHaveBeenCalledExactlyOnceWith(12);
    expect(close).toHaveBeenCalledExactlyOnceWith("down");
  });

  it("compounds multi-select saves before any refresh lands", () => {
    // Starting at ["alpha"], adding beta then removing alpha must retain beta.
    // The indexed prop still says ["alpha"] (the host's re-query has not
    // landed), so deriving the second edit from props would save [] and erase beta.
    const emit = writeEmitter();
    renderEditor({ fieldName: "tags", value: ["alpha"], emit });
    setTag("beta");
    expect(emit.mock.calls.at(-1)?.[0]).toEqual(["alpha", "beta"]);
    setTag("alpha");
    expect(emit.mock.calls.at(-1)?.[0]).toEqual(["beta"]);
  });
});

describe("option picker", () => {
  const options = () => screen.getAllByRole("option").map((row) => row.textContent);

  it("offers to create a typed name the options do not have, and creates it with Enter or a click", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    const onCreateOption = vi.fn();
    const view = renderEditor({ fieldName: "status", value: "todo", emit, close, onCreateOption });
    fireEvent.change(search(), { target: { value: " later " } });
    expect(options()).toEqual(["Create later"]);
    expect(option("Create later").querySelector("[data-option-color]")?.textContent).toBe("later");
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onCreateOption).toHaveBeenCalledExactlyOnceWith("later", "later");
    expect(emit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    view.unmount();

    renderEditor({ fieldName: "status", value: "todo", onCreateOption });
    fireEvent.change(search(), { target: { value: "ship" } });
    expect(options()).toEqual(["shipped", "Create ship"]);
    fireEvent.click(option("Create ship"));
    expect(onCreateOption).toHaveBeenLastCalledWith("ship", "ship");
  });
});

describe("relation picker on a Collection past its first 500 records", () => {
  const record = (id: string, title: string, note = "") =>
    makeRecord(id, [indexedValue("title", title), indexedValue("note", note)]);
  const first = Array.from({ length: 500 }, (_, index) => record(`task-${index}`, `Task ${index}`));
  const later = [
    record("trip", "Plan the trip", "ask about budget"),
    record("budget", "Budget review"),
  ];
  /** Answers as the engine does: pages of the whole Collection, or the records a search finds. */
  const executor = () =>
    vi.fn<CollectionQueryExecutor>(async ({ cursor, limit = 100, search: words }) => {
      const found = [...first, ...later].filter(
        ({ values }) =>
          !words ||
          values.some(({ value }) => String(value).toLowerCase().includes(words.toLowerCase())),
      );
      const start = Number(cursor?.recordId ?? 0);
      const end = start + limit;
      return makeQueryResult(found.slice(start, end), {
        nextCursor:
          end < found.length ? { sortValues: [], recordPath: "", recordId: String(end) } : null,
      });
    });
  const pickerSearch = () => screen.getByRole("textbox", { name: "Search records" });
  const type = (value: string) => fireEvent.change(pickerSearch(), { target: { value } });
  const names = () =>
    screen.getAllByRole("checkbox").map((box) => box.closest("label")!.textContent);

  async function open(relationExecutor: CollectionQueryExecutor, emit = writeEmitter()) {
    renderEditor({ fieldName: "blocks", value: ["task-1"], emit, relationExecutor });
    await screen.findByText("The list shows only the first 500 records.");
    return emit;
  }

  it("finds a record the list left out, and keeps it and the earlier links once picked", async () => {
    const emit = await open(executor());
    type(" Budget ");
    // It has not looked everywhere yet, so it can't say that nothing matches.
    expect(screen.queryByText(/No records match/)).toBeNull();
    await screen.findByRole("checkbox", { name: "Budget review" });
    // A name that has the words comes before a record with them in another field.
    expect(names()).toEqual(["Budget review", "Plan the trip"]);
    expect(screen.queryByText(/shows only the first/)).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Budget review" }));
    expect(emit.mock.calls.at(-1)?.[0]).toEqual(["task-1", "budget"]);
    type("");
    fireEvent.click(screen.getByRole("checkbox", { name: "Budget review" }));
    expect(emit.mock.calls.at(-1)?.[0]).toEqual(["task-1"]);
  });

  it("keeps rows in place as found records are picked and removed", async () => {
    await open(executor());
    const click = (name: string) => fireEvent.click(screen.getByLabelText(name));
    type("budget");
    await screen.findByText("Budget review");
    click("Plan the trip");
    click("Budget review");
    expect(names()).toEqual(["Budget review", "Plan the trip"]);
    type("");
    expect(names().slice(0, 3)).toEqual(["Plan the trip", "Budget review", "Task 0"]);
    click("Plan the trip");
    expect(names().slice(0, 3)).toEqual(["Plan the trip", "Budget review", "Task 0"]);
  });

  it("says nothing matches only after looking through every record", async () => {
    const query = executor();
    await open(query);
    type("nowhere");
    expect(screen.queryByText(/No records match/)).toBeNull();
    expect(screen.getByText("Loading records…")).toBeTruthy();
    expect(await screen.findByText('No records match "nowhere".')).toBeTruthy();
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ search: "nowhere" }));
  });

  it("asks once for words typed quickly, and drops a late answer to earlier ones", async () => {
    const answer = executor();
    const late = deferred<void>();
    const slow = vi.fn<CollectionQueryExecutor>(async (params) => {
      const result = await answer(params);
      if (params.search === "trip") await late.promise;
      return result;
    });
    await open(slow);
    vi.useFakeTimers();
    for (const typed of ["t", "tr", "trip"]) type(typed);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    type("budget");
    await act(() => vi.advanceTimersByTimeAsync(1000));
    late.resolve();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(names()).toEqual(["Budget review", "Plan the trip"]);
    expect(slow.mock.calls.flatMap(([params]) => params.search ?? [])).toEqual(["trip", "budget"]);
  });

  it("shows the list again when a search that failed is cleared", async () => {
    const answer = executor();
    await open(async (params) => {
      if (params.search) throw new Error("The search stopped.");
      return await answer(params);
    });
    type("budget");
    expect(await screen.findByText(/The search stopped\./)).toBeTruthy();
    type("");
    expect(names()).toHaveLength(500);
  });

  it("filters a list that holds every record without asking again", async () => {
    const query = vi.fn<CollectionQueryExecutor>(async () => makeQueryResult(later));
    renderEditor({ fieldName: "blocks", value: [], relationExecutor: query });
    await screen.findByText("Budget review");
    type("budget");
    expect(screen.queryByText("Plan the trip")).toBeNull();
    type("nowhere");
    expect(screen.getByText('No records match "nowhere".')).toBeTruthy();
    expect(query).toHaveBeenCalledOnce();
  });
});
