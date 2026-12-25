// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import { RecordProperties, type RecordPropertiesProps } from "./RecordProperties";
import type { CollectionCellChange, TableCellStatus, TableCellStatuses } from "../table/TableView";
import { indexedValue, makeRecord, makeSchema } from "../testSupport";

afterEach(cleanup);

const schema = makeSchema([
  { name: "title", type: "text" },
  { name: "estimate", type: "number" },
  { name: "done", type: "checkbox" },
  { name: "due", type: "date" },
  { name: "status", type: "select", options: ["todo", "doing"] },
  { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
  { name: "owner", type: "person" },
  { name: "link", type: "url" },
  { name: "notes", type: "text" },
]);
const record = (id = "rec-a", title = "Task a"): CollectionRecord =>
  makeRecord(id, [
    indexedValue("title", title),
    indexedValue("estimate", 3),
    indexedValue("done", false),
    indexedValue("due", "2026-11-08"),
    indexedValue("status", "todo"),
    indexedValue("tags", ["alpha"]),
    indexedValue("owner", "user-1"),
    indexedValue("link", "https://example.com"),
    indexedValue("notes", null),
  ]);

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

function renderProperties(props: Partial<RecordPropertiesProps> = {}) {
  const changes: CollectionCellChange[] = [];
  const onCellChange = (change: CollectionCellChange) => changes.push(change);
  const all: RecordPropertiesProps = { schema, record: record(), onCellChange, ...props };
  const view = render(<RecordProperties {...all} />);
  return {
    changes,
    rerender: (next: Partial<RecordPropertiesProps>) =>
      view.rerender(<RecordProperties {...all} {...next} />),
  };
}

const row = (name: string) => screen.getByRole("group", { name });
const value = (name: string) => within(row(name)).getAllByRole("button")[0]!;
const editor = (name: string) => row(name).querySelector<HTMLElement>("[data-cell-editor]");
const openEditor = (name: string) => {
  fireEvent.click(value(name));
  return editor(name)!;
};

describe("a record's properties", () => {
  it("saves text on Enter, on a press away, and not on Escape, and returns focus to the value", () => {
    const { changes } = renderProperties();
    const input = within(openEditor("title")).getByRole<HTMLInputElement>("textbox");
    expect(input.value).toBe("Task a");
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(changes).toEqual([
      { recordId: "rec-a", recordPath: "tasks/rec-a.md", field: "title", value: "Renamed" },
    ]);
    expect(editor("title")).toBeNull();
    expect(document.activeElement).toBe(value("title"));

    const away = within(openEditor("notes")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(away, { target: { value: "Kept" } });
    fireEvent.blur(away);
    expect(changes[1]).toMatchObject({ field: "notes", value: "Kept" });
    expect(editor("notes")).toBeNull();

    const cancelled = within(openEditor("title")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(cancelled, { target: { value: "Dropped" } });
    fireEvent.keyDown(cancelled, { key: "Escape" });
    expect(editor("title")).toBeNull();
    expect(changes).toHaveLength(2);
    expect(document.activeElement).toBe(value("title"));
  });

  it("keeps a number that does not parse open and says why", () => {
    const { changes } = renderProperties();
    const input = within(openEditor("estimate")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "many" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(within(editor("estimate")!).getByRole("alert").textContent).toBe("Enter a number.");
    expect(changes).toEqual([]);
    fireEvent.click(value("title"));
    expect(editor("title")).toBeNull();
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(changes).toEqual([expect.objectContaining({ field: "estimate", value: 8 })]);
  });

  it("offers no editor and no toggle where canEditCell refuses, or with no onCellChange, and pauses with editingDisabled", () => {
    const view = renderProperties({ canEditCell: (_record, field) => field.name === "title" });
    expect(within(row("title")).getAllByRole("button")).toHaveLength(1);
    for (const name of ["estimate", "due", "status", "tags", "owner", "notes"])
      expect(within(row(name)).queryByRole("button")).toBeNull();
    expect(within(row("done")).getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
    fireEvent.click(row("estimate").querySelector("[data-property-value]")!);
    expect(editor("estimate")).toBeNull();

    const input = within(openEditor("title")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "Held" } });
    view.rerender({
      canEditCell: (_record, field) => field.name === "title",
      editingDisabled: true,
    });
    expect(within(editor("title")!).getByRole<HTMLInputElement>("textbox").value).toBe("Held");
    expect(editor("title")!.matches(":disabled")).toBe(true);
    expect(view.changes).toEqual([]);

    cleanup();
    render(<RecordProperties schema={schema} record={record()} />);
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
  });

  it("saves nothing from a value still being saved, closed untouched after that value was undone", () => {
    const { store, set } = statusStore({ "rec-a:title": { state: "pending", value: "Sending" } });
    const { changes } = renderProperties({ cellStatuses: store });
    const input = openEditor("title").querySelector("input")!;
    expect(input.value).toBe("Sending");
    set({ "rec-a:title": { state: "pending", value: "Task a" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(changes).toEqual([]);
  });

  it.each([
    ["saves nothing from the date a cell has, typed again", {}, []],
    ["saves the date an Undo is taking back, typed again", { undone: true }, ["2026-12-25"]],
  ] as const)("%s", (_what, undoing, saved) => {
    const { store } = statusStore({
      "rec-a:due": { state: "pending", value: "2026-12-25", ...undoing },
    });
    const { changes } = renderProperties({ cellStatuses: store });
    const input = openEditor("due").querySelector("input")!;
    for (const value of ["", "2026-12-25"]) fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(changes.map((change) => change.value)).toEqual(saved);
  });

  it("shows a change the host has not confirmed in each state, with its actions", () => {
    const retry = vi.fn(),
      discard = vi.fn(),
      dismiss = vi.fn();
    const { store, set } = statusStore({ "rec-a:title": { state: "pending", value: "Sending" } });
    renderProperties({ cellStatuses: store });
    expect(value("title").textContent).toBe("Sending");
    expect(row("title").querySelector('[data-cell-status="pending"]')?.textContent).toBe("Saving");
    expect(within(openEditor("title")).getByRole<HTMLInputElement>("textbox").value).toBe(
      "Sending",
    );
    fireEvent.keyDown(within(editor("title")!).getByRole("textbox"), { key: "Escape" });

    set({
      "rec-a:title": {
        state: "waiting",
        value: "Sending",
        reason: "Waiting for an earlier change to this record.",
      },
    });
    expect(within(row("title")).getByRole("note").textContent).toBe(
      "Waiting for an earlier change to this record.",
    );
    expect(within(within(row("title")).getByRole("note")).queryByRole("button")).toBeNull();

    set({
      "rec-a:title": {
        state: "unconfirmed",
        value: "Sending",
        reason: "dohc could not confirm this change.",
        retry,
        discard,
      },
    });
    const note = within(within(row("title")).getByRole("note"));
    expect(row("title").querySelector('[data-cell-status="unconfirmed"]')?.textContent).toContain(
      "dohc could not confirm this change.",
    );
    fireEvent.click(note.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(value("title"));
    fireEvent.click(note.getByRole("button", { name: "Discard" }));
    expect(discard).toHaveBeenCalledOnce();

    set({
      "rec-a:estimate": {
        state: "refused",
        value: "many",
        reason: "Enter a value estimate can take.",
        dismiss,
      },
    });
    expect(within(row("title")).queryByRole("note")).toBeNull();
    expect(value("title").textContent).toBe("Task a");
    const refused = within(within(row("estimate")).getByRole("note"));
    expect(row("estimate").textContent).toContain("Enter a value estimate can take.");
    fireEvent.click(refused.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("shows the stored value on a change the Collection refused, and starts the next edit from what was typed", () => {
    const { store } = statusStore({
      "rec-a:title": {
        state: "refused",
        value: "Typed",
        reason: "Enter a shorter name.",
        dismiss: vi.fn(),
        stored: true,
      },
    });
    renderProperties({ cellStatuses: store });
    expect(value("title").textContent).toBe("Task a");
    expect(within(openEditor("title")).getByRole<HTMLInputElement>("textbox").value).toBe("Typed");
  });

  it("is reached and worked by keyboard: each value is a Tab stop, a typed character starts an edit, and Tab saves and moves on", () => {
    const { changes } = renderProperties({
      canEditCell: (_record, field) => field.name !== "estimate",
      onOpenLink: () => undefined,
    });
    expect(value("title").tabIndex).toBe(0);
    expect(within(row("done")).getByRole<HTMLInputElement>("checkbox").tabIndex).toBe(0);
    expect(within(row("link")).getByRole("link").tabIndex).toBe(0);
    expect(within(row("estimate")).queryByRole("button")).toBeNull();

    fireEvent.keyDown(value("title"), { key: "N" });
    const input = within(editor("title")!).getByRole<HTMLInputElement>("textbox");
    expect(input.value).toBe("N");
    fireEvent.change(input, { target: { value: "New" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(changes).toEqual([expect.objectContaining({ field: "title", value: "New" })]);
    expect(editor("title")).toBeNull();
    expect(document.activeElement).toBe(within(row("done")).getByRole("checkbox"));

    const due = openEditor("due");
    fireEvent.keyDown(within(due).getByRole("grid"), { key: "Tab", shiftKey: true });
    expect(editor("due")).toBeNull();
    expect(document.activeElement).toBe(within(row("done")).getByRole("checkbox"));

    fireEvent.keyDown(value("title"), { key: "a", ctrlKey: true });
    fireEvent.keyDown(value("title"), { key: " " });
    expect(editor("title")).toBeNull();
  });

  it("keeps what is typed through a new read of the same record, and hands it to the host when the record changes", () => {
    const onDraftAbandoned = vi.fn();
    const view = renderProperties({ onDraftAbandoned });
    const input = within(openEditor("title")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(input, { target: { value: "Half typed" } });
    view.rerender({ onDraftAbandoned, record: record("rec-a", "Changed elsewhere") });
    expect(within(editor("title")!).getByRole<HTMLInputElement>("textbox")).toBe(input);
    expect(input.value).toBe("Half typed");
    view.rerender({ onDraftAbandoned, record: record("rec-b", "Task b") });
    expect(editor("title")).toBeNull();
    expect(onDraftAbandoned).toHaveBeenCalledExactlyOnceWith({
      recordId: "rec-a",
      field: "title",
      text: "Half typed",
      value: "Half typed",
      openedOn: expect.any(String),
    });
    expect(view.changes).toEqual([]);
  });

  it("lands a ticked box when its save is confirmed, and not for another record", () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { store, set } = statusStore();
    const view = renderProperties({ cellStatuses: store });
    const box = () => within(row("done")).getByRole("checkbox");
    fireEvent.click(box());
    set({ "rec-a:done": { state: "pending", value: true } });
    expect(box().classList.contains("dohc-landed")).toBe(false);
    set({});
    expect(box().classList.contains("dohc-landed")).toBe(true);
    vi.advanceTimersByTime(300);
    expect(box().classList.contains("dohc-landed")).toBe(false);

    fireEvent.click(box());
    set({ "rec-a:done": { state: "pending", value: true } });
    view.rerender({ cellStatuses: store, record: record("rec-b", "Task b") });
    expect(box().classList.contains("dohc-landed")).toBe(false);
  });
});
