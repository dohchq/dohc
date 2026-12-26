// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionValue, FieldDefinition } from "@dohc/workspace-contracts";
import type { CollectionQueryExecutor } from "../store";
import type { CarriedSelection } from "../useAcknowledgedSelection";
import { CellEditor } from "./cells";
import { V1_FIELDS, indexedValue, makeQueryResult, makeRecord } from "../testSupport";

import { useOpenedOn } from "./TableView";
import { useTooltip } from "../tooltip";
import { useTableLayout } from "./useTableLayout";

afterEach(cleanup);
it("keeps an exact large integer as the edit base", () => {
  let seen: CollectionValue = 9007199254740993n;
  const { result } = renderHook(() => useOpenedOn("a", () => seen));
  expect(result.current.changed()).toEqual({});
  seen = "9007199254740993n";
  expect(result.current.changed()).toEqual({ openedOn: 9007199254740993n });
});
it("preserves a hidden field's place", () => {
  const { result, rerender } = renderHook((fields: FieldDefinition[]) => useTableLayout(fields), {
    initialProps: V1_FIELDS.slice(0, 4),
  });
  act(() => result.current.move("due", 0));
  rerender(V1_FIELDS.slice(0, 3));
  act(() => result.current.move("done", 0));
  rerender(V1_FIELDS.slice(0, 4));
  expect(result.current.fields.map((f) => f.name)).toEqual(["due", "done", "title", "estimate"]);
});
it("shows the tooltip on keyboard refocus after dragging away", () => {
  function Button() {
    const { focusProps, tooltipProps } = useTooltip();
    return <button {...focusProps}>{String(tooltipProps.open)}</button>;
  }
  render(<Button />);
  const button = screen.getByRole("button");
  fireEvent.focus(button);
  fireEvent.pointerDown(button);
  fireEvent.pointerUp(document.body);
  fireEvent.blur(button);
  fireEvent.focus(button);
  expect(button.textContent).toBe("true");
});
it.each(["Tab", "outside"])("saves a typed date on %s", (exit) => {
  const emit = vi.fn(() => 1);
  render(
    <CellEditor
      field={{ name: "due", type: "date" }}
      indexed={indexedValue("due", "2026-12-21")}
      acknowledgedWriteId={0}
      emit={emit}
      close={vi.fn()}
    />,
  );
  const input = screen.getByLabelText("Date");
  fireEvent.change(input, { target: { value: "2026-12-25" } });
  if (exit === "Tab") fireEvent.keyDown(input, { key: "Tab" });
  else fireEvent.pointerDown(document.body);
  expect(emit).toHaveBeenCalledExactlyOnceWith("2026-12-25");
});
it.each(["Tab", "outside"])("keeps an invalid date open on %s", (exit) => {
  const emit = writeEmitter(),
    close = vi.fn();
  renderEditor({ fieldName: "due", value: null, emit, close });
  const input = screen.getByLabelText("Date");
  fireEvent.change(input, { target: { value: "2026-02-30" } });
  if (exit === "Tab") fireEvent.keyDown(input, { key: "Tab" });
  else fireEvent.pointerDown(document.body);
  expect(close).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(emit).not.toHaveBeenCalled();
});
it("leaves untouched dates alone on Tab", () => {
  const emit = writeEmitter(),
    close = vi.fn();
  renderEditor({ fieldName: "due", value: "2026-12-21", emit, close });
  fireEvent.keyDown(screen.getByLabelText("Date"), { key: "Tab" });
  expect(close).toHaveBeenCalledOnce();
  expect(emit).not.toHaveBeenCalled();
});
it("opens on today for a malformed date", () => {
  render(
    <CellEditor
      field={{ name: "due", type: "date" }}
      indexed={indexedValue("due", "26-12-05")}
      acknowledgedWriteId={0}
      emit={() => 1}
      close={vi.fn()}
    />,
  );
  expect(screen.getByLabelText<HTMLInputElement>("Date").value).toBe("");
});
it.each(["status", "owner"])("retries a refused %s", (name) => {
  const emit = vi.fn(() => 1);
  render(
    <CellEditor
      field={V1_FIELDS.find((f) => f.name === name)!}
      indexed={indexedValue(name, "todo")}
      people={[{ id: "todo", name: "todo" }]}
      refused
      acknowledgedWriteId={0}
      emit={emit}
      close={vi.fn()}
    />,
  );
  fireEvent.click(option(/todo/));
  expect(emit).toHaveBeenCalledExactlyOnceWith("todo");
});
it("carries a newly created tag into the next change", () => {
  const emit = vi.fn((_value: CollectionValue) => 2),
    create = vi.fn((_name: string, _value: CollectionValue) => 1);
  render(
    <CellEditor
      field={V1_FIELDS.find((f) => f.name === "tags")!}
      indexed={indexedValue("tags", ["alpha"])}
      onCreateOption={create}
      acknowledgedWriteId={0}
      emit={emit}
      close={vi.fn()}
    />,
  );
  fireEvent.change(search(), { target: { value: "fourth" } });
  fireEvent.click(option(/fourth/));
  expect(create.mock.calls[0]?.[1]).toEqual(["alpha", "fourth"]);
  setTag("beta");
  expect(emit.mock.calls[0]?.[0]).toEqual(["alpha", "fourth", "beta"]);
});

const option = (name: string | RegExp) => screen.getByRole("option", { name });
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

it("keeps a later relation write intact when an earlier write is discarded", async () => {
  let nextId = 0;
  let discard!: (writeId: number) => void;
  const emit = vi.fn((_value: CollectionValue, _previous?: readonly CollectionValue[]) => ++nextId);
  const selectionField: FieldDefinition = {
    name: "links",
    type: "relation",
    collection: "tasks",
    many: true,
  };
  const names = ["a", "b", "c"];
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
    fireEvent.click(await screen.findByRole("checkbox", { name }));
  const chosen = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name }).checked;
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
});

function field(name: string): FieldDefinition {
  const match = V1_FIELDS.find((entry) => entry.name === name);
  if (!match) throw new Error(`no test field named ${name}`);
  return match;
}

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
  onCreateOption?: (option: string, nextValue: CollectionValue) => number;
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
    const onCreateOption = vi.fn(() => 1);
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
});
