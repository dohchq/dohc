// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionValue, FieldDefinition } from "@dohc/workspace-contracts";
import type { CollectionQueryExecutor } from "../store";
import type { CarriedSelection } from "../useAcknowledgedSelection";
import { CellEditor, FieldCell } from "./cells";
import { V1_FIELDS, indexedValue, makeQueryResult, makeRecord } from "../testSupport";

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
  it("renders a text value", () => {
    render(<FieldCell field={field("title")} indexed={indexedValue("title", "Ship it")} />);
    expect(screen.getByText("Ship it")).toBeDefined();
  });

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

  it("marks a flagged value and leaves valid and untyped values unmarked", () => {
    const { container, rerender } = render(
      <FieldCell
        field={field("estimate")}
        indexed={indexedValue("estimate", "not a number", {
          validation: { status: "flagged", reason: { code: "expected-number", path: "estimate" } },
        })}
      />,
    );
    const flagged = container.querySelector("[data-flagged='true']");
    expect(flagged).not.toBeNull();
    expect(flagged?.getAttribute("title")).toBe(
      "This value is not a number. Edit the value to replace it.",
    );

    rerender(<FieldCell field={field("estimate")} indexed={indexedValue("estimate", 2)} />);
    expect(container.querySelector("[data-flagged='true']")).toBeNull();
    rerender(
      <FieldCell
        field={field("estimate")}
        indexed={indexedValue("estimate", 2, { validation: { status: "untyped" } })}
      />,
    );
    expect(container.querySelector("[data-flagged='true']")).toBeNull();
  });
});

describe("FieldCell editing", () => {
  it("renders no edit button unless editable", () => {
    render(<FieldCell field={field("title")} indexed={indexedValue("title", "Ship it")} />);
    expect(screen.queryByRole("button")).toBeNull();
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

  it("refuses a number a stored value would round, and names the limit", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    renderEditor({ fieldName: "estimate", value: 1, emit, close });
    const input = screen.getByDisplayValue<HTMLInputElement>("1");
    fireEvent.change(input, { target: { value: "12345678901234567890" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(emit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(
      "This number has 19 significant digits. dohc stores numbers exactly up to 15 significant digits, so round it or use a text field.",
    );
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

  it("includes an observed remote selection in the next multi-select edit", () => {
    const emit = writeEmitter();
    const editor = (value: string[]) => (
      <CellEditor
        acknowledgedWriteId={0}
        field={field("tags")}
        indexed={indexedValue("tags", value)}
        emit={emit}
        close={vi.fn()}
      />
    );
    const view = render(editor(["alpha"]));

    view.rerender(editor(["alpha", "beta"]));
    expect(picked("beta")).toBe(true);
    setTag("gamma");
    expect(emit.mock.calls.at(-1)?.[0]).toEqual(["alpha", "beta", "gamma"]);
  });
});

describe("option picker", () => {
  const options = () => screen.getAllByRole("option").map((row) => row.textContent);

  it("saves a picked option and closes, keeping the selection where it is", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    renderEditor({ fieldName: "status", value: "todo", emit, close });
    fireEvent.click(option("shipped"));
    expect(emit).toHaveBeenCalledExactlyOnceWith("shipped");
    expect(close).toHaveBeenCalledExactlyOnceWith();
  });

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

  it("offers no Create row when the host cannot add options", () => {
    renderEditor({ fieldName: "status", value: "todo" });
    fireEvent.change(search(), { target: { value: "later" } });
    expect(screen.queryByRole("option")).toBeNull();
  });
});

describe("tags picker", () => {
  const tags = (value: string[], extra: Partial<EditorCase> = {}) =>
    renderEditor({ fieldName: "tags", value, ...extra });

  it("drops the picks on Escape", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    tags(["alpha"], { emit, close });
    fireEvent.click(option("beta"));
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(emit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("date picker", () => {
  const day = (name: string) => screen.getByRole("gridcell", { name });
  const due = (value: string | null, extra: Partial<EditorCase> = {}) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 11, 12));
    return renderEditor({ fieldName: "due", value, ...extra });
  };

  it("saves a picked day as YYYY-MM-DD and closes", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    due("2026-11-20", { emit, close });
    fireEvent.click(day("November 3, 2026"));
    expect(emit).toHaveBeenCalledExactlyOnceWith("2026-11-03");
    expect(close).toHaveBeenCalledExactlyOnceWith();
  });

  it("shows strict invalid feedback when an unparseable date is submitted and clears when emptied", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    due("2026-11-20", { emit, close });
    const input = screen.getByRole("textbox", { name: "Date" }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "not a date" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(emit).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const alert = screen.getByRole("alert");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);
    expect(alert.textContent).toContain("2026-12-05");

    fireEvent.change(input, { target: { value: "" } });
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(emit).toHaveBeenCalledExactlyOnceWith(null);
    expect(close).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("people picker", () => {
  const people = [
    { id: "user-7", name: "Ada" },
    { id: "user-9", name: "Grace" },
  ];

  it("saves the picked person's id, and empty from No one", () => {
    const emit = writeEmitter();
    const close = vi.fn();
    const view = renderEditor({ fieldName: "owner", value: "user-9", people, emit, close });
    fireEvent.click(option("Ada"));
    expect(emit).toHaveBeenCalledExactlyOnceWith("user-7");
    expect(close).toHaveBeenCalledExactlyOnceWith();
    view.unmount();

    renderEditor({ fieldName: "owner", value: "user-9", people, emit });
    fireEvent.click(option("No one"));
    expect(emit).toHaveBeenLastCalledWith(null);
  });
});
