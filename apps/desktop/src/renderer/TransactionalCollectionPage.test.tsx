// @vitest-environment jsdom
import { sizeListTable, resetListPages } from "../testing/listPage";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import * as fileHost from "./fileViewHost";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";
import {
  requestTransactionalRecordFocus,
  consumeTransactionalRecordFocus,
  clearTransactionalRecordFocus,
} from "./collections/transactionalRecordFocus";
import { deferred, type Deferred } from "../testing/deferred";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { DATASET_RATE_LIMITED, ipcWireError } from "../ipc/errorWords";
import type { OfflineCollectionWritesRead } from "../ipc/offlineCollectionWritesContract";
import {
  TransactionalCollectionPage,
  type TransactionalDatasetDescription,
  type TransactionalInvoke,
} from "./TransactionalCollectionPage";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const name = id(3),
  amount = id(4),
  status = id(5),
  secret = id(6);
const read = id(10),
  edit = id(11),
  create = id(12),
  remove = id(13);
function dataset(): TransactionalDatasetDescription {
  return {
    datasetId: id(1),
    name: "Event",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [
      {
        tableId: id(2),
        name: "People",
        fields: [
          { fieldId: name, name: "Name", type: "text", required: true, unique: false },
          { fieldId: amount, name: "Amount", type: "number", required: false, unique: false },
          {
            fieldId: status,
            name: "Status",
            type: "select",
            options: ["New", "Reviewed"],
            required: true,
            unique: false,
            default: "New",
          },
          { fieldId: secret, name: "Private note", type: "text", required: false, unique: false },
        ],
      },
    ],
    operations: [
      {
        operationId: read,
        name: "list",
        label: "Read",
        kind: "read",
        access: "owner",
        readOnly: true,
        tableId: id(2),
        fieldIds: [name, amount, status],
      },
      {
        operationId: edit,
        name: "edit",
        label: "Edit",
        kind: "edit",
        access: "owner",
        readOnly: false,
        reversible: true,
        tableId: id(2),
        fieldIds: [name, amount],
      },
      {
        operationId: create,
        name: "create",
        label: "Create",
        kind: "create",
        access: "owner",
        readOnly: false,
        tableId: id(2),
        fieldIds: [name, amount, status],
      },
      {
        operationId: remove,
        name: "delete",
        label: "Delete",
        kind: "delete",
        access: "owner",
        readOnly: false,
        tableId: id(2),
        fieldIds: [],
      },
    ],
  };
}
const page = (text = "Alice", next = false): AppBackendJson => ({
  rows: [
    {
      id: 1,
      version: 2,
      values: { [name]: text, [amount]: 5, [status]: "New", [secret]: "Do not show" },
    },
  ],
  nextCursor: next ? { id: 1, value: "Alice" } : null,
});
const twoRecords = () => ({
  rows: [
    { id: 1, version: 2, values: { [name]: "Alice", [amount]: 5, [status]: "New" } },
    { id: 2, version: 4, values: { [name]: "Bea", [amount]: 7, [status]: "New" } },
  ],
  nextCursor: null,
});
const receipt = (version = 3, record = 1): AppBackendJson => ({
  id: record,
  version,
  priorValues: { [name]: "Alice" },
});
function setup(overrides: Partial<React.ComponentProps<typeof TransactionalCollectionPage>> = {}) {
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => ({
      result:
        request.operationId === read
          ? page()
          : request.operationId === edit
            ? receipt()
            : { id: 1, version: 1 },
    }),
  );
  const onError = vi.fn(),
    onNotice = vi.fn();
  const props = {
    workspaceId: "workspace-A",
    dataset: dataset(),
    tableId: id(2),
    invoke,
    onError,
    onNotice,
    ...overrides,
  };
  // The window shows the page's workspace and main has admitted it, so its changes send, and report to its shell once the page has closed.
  openCollectionChangeShell(props.workspaceId, {
    onError: props.onError,
    onSettled: props.onSettled,
    onNotice: props.onNotice,
  });
  admitCollectionChanges(props.workspaceId);
  return {
    invoke,
    onError,
    onNotice,
    props,
    ...render(<TransactionalCollectionPage {...props} />, {
      wrapper: ({ children }) => (
        <WorkspaceSessionProvider workspaceId={props.workspaceId}>
          {children}
        </WorkspaceSessionProvider>
      ),
    }),
  };
}
function command(name: string | RegExp): HTMLElement {
  if (!screen.queryByRole("menu", { name: "Manage Collection", hidden: true }))
    fireEvent.click(screen.getByRole("button", { name: "Manage Collection", hidden: true }));
  return screen.getByRole("menuitem", { name, hidden: true });
}
type Invoke = { mock: { calls: Array<[TransactionalInvoke, ...unknown[]]> } };
const sent = (invoke: Invoke, operationId: string) =>
  invoke.mock.calls
    .map(([request]) => request)
    .filter((request) => request.operationId === operationId);

beforeEach(() => sizeListTable(900));
afterEach(async () => {
  cleanup();
  await resetListPages();
});
const grid = () => screen.getByRole("grid");
function cell(field: string, row = 0): HTMLElement {
  const column = within(grid())
    .getAllByRole("columnheader")
    .findIndex((header) => header.textContent === field);
  const found =
    column < 0
      ? undefined
      : grid().querySelectorAll<HTMLElement>(`[role="row"][data-index="${row}"] [role="gridcell"]`)[
          column
        ];
  if (!found) throw new Error(`no ${field} cell in row ${row}`);
  return found;
}
const editor = () => grid().querySelector<HTMLElement>("[data-cell-editor]");
const editorInput = () => editor()!.querySelector<HTMLInputElement>("input")!;
function type(field: string, value: string, row = 0): void {
  fireEvent.click(cell(field, row));
  press("F2");
  const input = editorInput();
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
}
const mark = (field: string, row = 0) =>
  cell(field, row).querySelector("[data-cell-status]")?.getAttribute("data-cell-status") ?? null;
const why = (field: string, row = 0) =>
  cell(field, row).querySelector("[data-cell-status]")?.getAttribute("title") ?? null;
const press = (key: string) => fireEvent.keyDown(grid(), { key });
/** The record panel. A test that gives the page a ⚡ panel names the one it means. */
const panel = () => screen.getByRole("complementary");
const openPanel = () => {
  fireEvent.click(screen.getByRole("button", { name: "Open Alice" }));
  return panel();
};
function recordCommand(name: string): HTMLElement {
  fireEvent.click(within(panel()).getByRole("button", { name: "Record actions" }));
  return screen.getByRole("menuitem", { name });
}

describe("a Data Collection's table", () => {
  it("can lose and regain its read operation while open", async () => {
    const { props, rerender } = setup();
    await screen.findByText("Alice");
    rerender(
      <TransactionalCollectionPage {...props} dataset={{ ...props.dataset, operations: [] }} />,
    );
    expect(screen.getByText(/This Collection is unavailable/)).toBeTruthy();
    rerender(<TransactionalCollectionPage {...props} />);
    await screen.findByText("Alice");
  });

  it("filters a numeric field including zero and exposes only fields the reader can see", async () => {
    const { invoke } = setup();
    await screen.findByText("Alice");
    invoke.mockImplementation(async (request) => {
      const filter = (request.input as { filters?: { fieldId: string; value: unknown }[] })
        .filters?.[0];
      if (!filter) return { result: twoRecords() };
      if (filter.fieldId !== amount || typeof filter.value !== "number")
        throw new Error("Expected a numeric amount");
      return { result: filter.value === 5 ? page() : { rows: [], nextCursor: null } };
    });
    fireEvent.click(screen.getByRole("button", { name: "Options for Amount" }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /Filter by this field/, hidden: true }),
    );
    const form = within(screen.getByRole("dialog", { name: "Filter records" }));
    expect(form.queryByText("Private note")).toBeNull();
    const field = form.getByLabelText("Filter value");
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.click(form.getByRole("button", { name: "Apply filter" }));
    await screen.findByText(/No matching records/);
    fireEvent.click(screen.getByRole("button", { name: "Edit filter Amount is 0" }));
    fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    await screen.findByText("Alice");
    expect(screen.queryByText("Bea")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove Amount is 5" }));
    await screen.findByText("Bea");
  });

  it("shows only approved fields, and gives a field with no edit operation no way to change it, by click or by key", async () => {
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => ({
        result: page(
          request.input && typeof request.input === "object" && "after" in request.input
            ? "Bob"
            : "Alice",
          true,
        ),
      }),
    );
    setup({ invoke });
    await screen.findByText("Alice");
    expect(screen.queryByText("Private note")).toBeNull();
    expect(screen.queryByText("Do not show")).toBeNull();
    expect(invoke.mock.calls[0]![0]).toMatchObject({
      workspaceId: "workspace-A",
      datasetId: id(1),
      operationId: read,
      input: { limit: 50 },
      revision: 1,
      revisionSha256: "a".repeat(64),
    });
    // The owner may read Status and has no operation that edits it.
    expect(within(cell("Status")).queryByRole("button")).toBeNull();
    fireEvent.click(cell("Status"));
    expect(cell("Status").getAttribute("aria-selected")).toBe("true");
    for (const key of ["Enter", "R", "Delete", "Backspace", " "]) press(key);
    expect(editor()).toBeNull();
    expect(sent(invoke, edit)).toHaveLength(0);
    fireEvent.click(cell("Name"));
    press("F2");
    expect(editorInput().value).toBe("Alice");
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    // Without the shell's confirmation there is no delete.
    expect(within(openPanel()).queryByRole("button", { name: "Record actions" })).toBeNull();
  });

  it("saves a cell with the record's version: Enter saves, Escape cancels, and the keys go back to the table", async () => {
    const { invoke } = setup();
    await screen.findByText("Alice");
    fireEvent.click(cell("Name"));
    press("F2");
    const input = editorInput();
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Alicia" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(editor()).toBeNull();
    expect(cell("Name").textContent).toBe("Alice");
    expect(sent(invoke, edit)).toHaveLength(0);

    type("Name", "Alicia");
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(1));
    const request = sent(invoke, edit)[0]!;
    expect(request).toMatchObject({
      workspaceId: "workspace-A",
      datasetId: id(1),
      revision: 1,
      revisionSha256: "a".repeat(64),
      input: { id: 1, expectedVersion: 2, values: { [name]: "Alicia" } },
    });
    expect(request.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(request).not.toHaveProperty("undoOf");
    expect(document.activeElement).toBe(grid());
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(
      (screen.getAllByRole("button", { name: "New record" })[0] as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows the true value on a refused change's cell with the reason, and opens the next edit from what was typed", async () => {
    const refusal = Object.assign(new Error("This record changed. Refresh the table."), {
      code: "operation_refused",
    });
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (request.operationId === read) return { result: page() };
        throw refusal;
      },
    );
    const { onError } = setup({ invoke });
    await screen.findByText("Alice");
    const shaken = recordShakes();
    type("Name", "Alicia");
    await waitFor(() => expect(mark("Name")).toBe("refused"));
    expect(shaken).toEqual([cell("Name")]);
    expect(why("Name")).toBe(
      "The Collection refused this change. This record changed. Refresh the table.",
    );
    // The current value first, then what was typed, as not saved.
    expect(cell("Name").textContent).toMatch(/^AliceNot saved: Alicia/);
    expect(onError).toHaveBeenCalledWith("The Collection refused this change.", refusal, null);
    // A refusal is an answer, so nothing offers to send it again.
    expect(within(cell("Name")).queryByRole("button", { name: "Try again" })).toBeNull();
    await waitFor(() => expect(sent(invoke, read)).toHaveLength(2));
    fireEvent.click(cell("Name"));
    press("F2");
    expect(editorInput().value).toBe("Alicia");
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    expect(screen.getByRole("note").textContent).toBe(
      "The Collection refused this change. This record changed. Refresh the table.Dismiss",
    );
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Dismiss" }));
    expect(mark("Name")).toBeNull();
    expect(cell("Name").textContent).toBe("Alice");
  });

  it("keeps what was typed beside a value someone else saved first, and saves it over that value on Use mine", async () => {
    let rows = page();
    const stale = Object.assign(
      new Error("This record changed. Refresh the table before editing it."),
      {
        code: "operation_refused",
        refusal: { code: "stale_record", message: "This record changed." },
      },
    );
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (request.operationId === read) return { result: rows };
        const { expectedVersion } = request.input as { expectedVersion: number };
        if (expectedVersion !== 2) return { result: { id: 1, version: expectedVersion + 1 } };
        rows = {
          rows: [{ id: 1, version: 3, values: { [name]: "Ana", [amount]: 1, [status]: "New" } }],
          nextCursor: null,
        };
        throw stale;
      },
    );
    const { onError } = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    await waitFor(() => expect(cell("Name").textContent).toMatch(/^AnaNot saved: Alicia/));
    const words = "This record changed first, so dohc did not save this value.";
    expect(why("Name")).toBe(words);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      words,
      expect.objectContaining({ message: words }),
      null,
      expect.any(String),
    );
    expect(screen.getByRole("note").textContent).toBe(`${words}Use mineDismiss`);
    fireEvent.click(within(screen.getByRole("note")).getByRole("button", { name: "Use mine" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { [name]: "Alicia" },
    });
    await waitFor(() => expect(mark("Name")).not.toBe("refused"));
  });

  it("does not save over a value that arrived behind the open editor until the person says so", async () => {
    let rows = page();
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
        request.operationId === read ? { result: rows } : { result: { id: 1, version: 4 } },
    );
    const view = setup({ invoke });
    await screen.findByText("Alice");
    fireEvent.click(cell("Name"));
    press("F2");
    fireEvent.change(editorInput(), { target: { value: "Alicia" } });
    rows = { rows: [{ id: 1, version: 3, values: { [name]: "Ana" } }], nextCursor: null };
    view.rerender(<TransactionalCollectionPage {...view.props} recordsChanged={1} />);
    await waitFor(() => expect(cell("Name").textContent).toContain("Ana"));
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(cell("Name").textContent).toMatch(/^AnaNot saved: Alicia/));
    expect(sent(invoke, edit)).toHaveLength(0);
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Use mine" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(1));
    expect(sent(invoke, edit)[0]!.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { [name]: "Alicia" },
    });
  });

  it("reverses the last edit from its receipt's prior values and version", async () => {
    const { invoke } = setup();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    fireEvent.click(await screen.findByRole("button", { name: "Undo last edit" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    const [original, reversal] = sent(invoke, edit);
    expect(reversal!.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { [name]: "Alice" },
    });
    expect(reversal).toMatchObject({
      undoOf: original!.idempotencyKey,
    });
    expect(reversal!.idempotencyKey).not.toBe(original!.idempotencyKey);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull(),
    );
  });
});

describe("Undo pressed while an edit still saves", () => {
  const tags = id(7),
    due = id(8);
  type Row = { id: string | number; version: number; values: Record<string, AppBackendJson> };
  /** A Collection that takes each change only when the test says so, and reads back what it took. */
  function slow(overrides: Parameters<typeof setup>[0] = {}, rows: Row[] = twoRecords().rows) {
    const given = dataset(),
      [people] = given.tables;
    people!.fields.push(
      {
        fieldId: tags,
        name: "Tags",
        type: "multi-select",
        options: ["Red", "Blue"],
        required: false,
        unique: false,
      },
      { fieldId: due, name: "Due", type: "date", required: false, unique: false },
    );
    for (const operation of given.operations)
      if (operation.operationId === read || operation.operationId === edit)
        operation.fieldIds.push(tags, due);
    const saves: { request: TransactionalInvoke; answer: Deferred<{ result: AppBackendJson }> }[] =
      [];
    const reads = { fail: false };
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (request.operationId === read)
        return reads.fail
          ? Promise.reject(new Error("No records."))
          : Promise.resolve({ result: structuredClone({ rows, nextCursor: null }) });
      const answer = deferred<{ result: AppBackendJson }>();
      saves.push({ request, answer });
      return answer.promise;
    });
    // A version-checked stand-in. The write can finish before its answer reaches the grid.
    const commit = (index: number) => {
      const { request } = saves[index]!,
        input = request.input as Omit<Row, "version"> & { expectedVersion: number },
        row = rows.find((each) => each.id === input.id)!;
      expect(input.expectedVersion).toBe(row.version);
      const priorValues = Object.fromEntries(
        Object.keys(input.values).map((field) => [field, row.values[field] ?? null]),
      );
      row.version += 1;
      Object.assign(row.values, input.values);
      return { id: row.id, version: row.version, priorValues };
    };
    const saved = (index: number) =>
      act(async () => saves[index]!.answer.resolve({ result: commit(index) }));
    /** What each change asked for, in the order they were sent. */
    const asked = () =>
      saves.map(({ request }) => (request.input as { values?: Row["values"] }).values);
    return {
      ...setup({ invoke, dataset: given, ...overrides }),
      invoke,
      reads,
      rows,
      saves,
      commit,
      saved,
      asked,
    };
  }
  /** Whether the list took the press. */
  const undoKey = (target: Element = grid()) =>
    !fireEvent.keyDown(target, { key: "z", ctrlKey: true });
  const undoMenu = () => {
    const event = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
    act(() => void grid().dispatchEvent(event));
    return event.defaultPrevented;
  };

  const code = id(20),
    pickup = id(21);
  const item = (key: string, product: string, slot: string): Row => ({
    id: key,
    version: 1,
    values: { [code]: key, [name]: product, [pickup]: slot },
  });
  async function shop() {
    const rules = dataset();
    const table = rules.tables[0]!;
    table.primaryKeyFieldId = code;
    const text = table.fields[0]!;
    table.fields = [
      { ...text, fieldId: code, name: "Number", unique: true },
      { ...text, name: "Item" },
      { ...text, fieldId: pickup, name: "Pickup" },
    ];
    for (const op of rules.operations) {
      if (op.kind === "read" || op.kind === "create") op.fieldIds = [code, name, pickup];
      if (op.kind === "edit") op.fieldIds = [pickup];
    }
    const view = slow({ owner: true, dataset: rules }, [
      item("B19", "Blue mug", "Mon AM"),
      item("C20", "Teapot", "Tue AM"),
    ]);
    await screen.findByText("Blue mug");
    type("Pickup", "Mon PM");
    expect(view.saves[0]!.request.input).toEqual({
      id: "B19",
      expectedVersion: 1,
      values: { [pickup]: "Mon PM" },
    });
    return view;
  }

  it.each(["Ctrl+Z", "toolbar", "queued Ctrl+Z"])(
    "binds %s to Blue mug after Oak tray reuses B19, even at the same version",
    async (how) => {
      const { rows, saves, commit, rerender, props, onError, invoke } = await shop();
      const result = commit(0);
      const original = saves[0]!.request;
      const acknowledge = () => act(async () => saves[0]!.answer.resolve({ result }));
      if (how === "queued Ctrl+Z") expect(undoKey()).toBe(true);
      else await acknowledge();
      expect(saves).toHaveLength(1);
      rows[0] = { ...item("B19", "Oak tray", "Mon PM"), version: 2 };
      if (how === "queued Ctrl+Z") await acknowledge();
      else {
        rerender(<TransactionalCollectionPage {...props} recordsChanged={1} />);
        await screen.findByText("Oak tray");
        if (how === "Ctrl+Z") expect(undoKey()).toBe(true);
        else fireEvent.click(screen.getByRole("button", { name: "Undo last edit" }));
      }
      const reversal = saves[1]!;
      expect(reversal.request).toEqual({
        ...original,
        idempotencyKey: expect.any(String),
        undoOf: original.idempotencyKey,
        input: { id: "B19", expectedVersion: 2, values: { [pickup]: "Mon AM" } },
      });
      expect(reversal.request.idempotencyKey).not.toBe(original.idempotencyKey);
      // The host refuses the old receipt. A read must replace the pending value.
      const reads = sent(invoke, read).length;
      await act(async () =>
        reversal.answer.reject(
          Object.assign(Error("Changed"), {
            code: "operation_refused",
            refusal: { code: "stale_record" },
          }),
        ),
      );
      await screen.findByText("Oak tray");
      expect(sent(invoke, read).length).toBeGreaterThan(reads);
      expect(cell("Pickup").textContent).toBe("Mon PM");
      expect(onError).toHaveBeenCalledWith(expect.stringMatching(/undo/i), expect.any(Error), null);
      expect(
        screen.queryByRole("button", { name: /Use mine|Try again|Undo last edit/ }),
      ).toBeNull();
      expect(undoKey()).toBe(false);
      fireEvent.click(cell("Pickup"));
      press("F2");
      expect(editorInput().value).toBe("Mon PM");
      fireEvent.keyDown(editorInput(), { key: "Enter" });
      expect(saves).toHaveLength(2);
    },
  );

  it("still undoes B19 after a refresh changes only C20", async () => {
    const { rows, saves, saved, props, rerender } = await shop();
    await saved(0);
    rows[1]!.values[pickup] = "Tue PM";
    rows[1]!.version++;
    rerender(<TransactionalCollectionPage {...props} recordsChanged={1} />);
    await waitFor(() => expect(cell("Pickup", 1).textContent).toBe("Tue PM"));
    expect(undoKey()).toBe(true);
    expect(saves[1]!.request.undoOf).toBe(saves[0]!.request.idempotencyKey);
    expect(saves[1]!.request.input).toEqual({
      id: "B19",
      expectedVersion: 2,
      values: { [pickup]: "Mon AM" },
    });
    await saved(1);
    expect(rows.map((row) => [row.id, row.version, row.values[pickup]])).toEqual([
      ["B19", 3, "Mon AM"],
      ["C20", 2, "Tue PM"],
    ]);
  });

  it("retries only the same Undo after a lost answer and never offers its value after Discard", async () => {
    const { saves, saved } = await shop();
    await saved(0);
    expect(undoKey()).toBe(true);
    const undo = saves[1]!.request;
    expect(undo.undoOf).toBe(saves[0]!.request.idempotencyKey);
    await act(async () => saves[1]!.answer.reject(new Error("The connection closed.")));
    expect(undoKey()).toBe(false);
    fireEvent.click(within(cell("Pickup")).getByRole("button", { name: "Try again" }));
    expect(saves[2]!.request).toEqual(undo);
    await act(async () => saves[2]!.answer.reject(new Error("Unsupported request.")));
    fireEvent.click(within(cell("Pickup")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(cell("Pickup").textContent).toBe("Mon PM"));
    expect(undoKey()).toBe(false);
    expect(screen.queryByRole("button", { name: /Use mine|Try again|Undo last edit/ })).toBeNull();
    expect(saves).toHaveLength(3);
  });

  it("withdraws Undo even when a new revision keeps the same operation and fields", async () => {
    const { props, rerender, saves, saved } = await shop();
    await saved(0);
    await screen.findByRole("button", { name: "Undo last edit" });
    const next = { ...props.dataset, revision: 2, revisionSha256: "b".repeat(64) };
    rerender(<TransactionalCollectionPage {...props} dataset={next} />);
    await screen.findByText("Blue mug");
    expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull();
    expect(undoKey()).toBe(false);
    expect(saves).toHaveLength(1);
  });

  it("does not carry a pending Ctrl+Z across a rules change while the edit waits for disk", async () => {
    const gate = deferred<void>();
    const { props, rerender, saves, saved, onError } = slow({
      onServer: true,
      onSaveChanges: async () => {
        await gate.promise;
        return { notKept: [], gone: [] };
      },
    });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    expect(saves).toHaveLength(0);
    const next = { ...props.dataset, revision: 2, revisionSha256: "b".repeat(64) };
    rerender(<TransactionalCollectionPage {...props} dataset={next} />);
    await act(async () => gate.resolve());
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]!.request.revisionSha256).toBe(next.revisionSha256);
    await saved(0);
    expect(saves).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith(
      expect.stringMatching(/Undo did not run/),
      expect.any(Error),
      null,
    );
  });

  it.each([
    ["Ctrl+Z", undoKey],
    ["Edit > Undo", undoMenu],
  ] as const)("reverses that edit once it has saved, with %s", async (_how, undo) => {
    const { saves, saved, asked } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(saves).toHaveLength(1);
    // A key held down presses again, and asks for nothing more.
    expect([undo(), undo()]).toEqual([true, true]);
    expect(saves).toHaveLength(1);
    await saved(0);
    expect(asked()).toEqual([{ [name]: "Alicia" }, { [name]: "Alice" }]);
    expect(saves[1]!.request).toMatchObject({
      undoOf: saves[0]!.request.idempotencyKey,
    });
    expect(mark("Name")).toBe("pending");
    expect(cell("Name").textContent).toBe("AliceSaving");
    // An Undo that is itself saving has no Undo.
    expect(undo()).toBe(false);
    await saved(1);
    expect(cell("Name").textContent).toBe("Alice");
    expect(undo()).toBe(false);
    expect(saves).toHaveLength(2);
  });

  it("keeps what the person did after the press, in the same cell too", async () => {
    const { rows, saved, asked } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    undoKey();
    type("Name", "Alma");
    type("Amount", "9");
    await saved(0);
    expect(cell("Name").textContent).toBe("AlmaSaving");
    for (const next of [1, 2, 3]) await saved(next);
    expect(asked()).toEqual([
      { [name]: "Alicia" },
      { [name]: "Alice" },
      { [name]: "Alma" },
      { [amount]: 9 },
    ]);
    expect(rows[0]!.values).toMatchObject({ [name]: "Alma", [amount]: 9 });
    expect(cell("Name").textContent).toBe("Alma");
  });

  it("keeps a value the cell could not take, typed after the press", async () => {
    const { saved, asked } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    undoKey();
    type("Name", "");
    expect(mark("Name")).toBe("refused");
    await saved(0);
    expect(asked()).toEqual([{ [name]: "Alicia" }, { [name]: "Alice" }]);
    expect(mark("Name")).toBe("refused");
  });

  it("keeps the same value typed again after the press", async () => {
    const { rows, saved, asked } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    undoKey();
    fireEvent.click(cell("Name"));
    press("F2");
    for (const value of ["", "Alicia"]) fireEvent.change(editorInput(), { target: { value } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    for (const next of [0, 1, 2]) await saved(next);
    expect(asked()).toEqual([{ [name]: "Alicia" }, { [name]: "Alice" }, { [name]: "Alicia" }]);
    expect(rows[0]!.values[name]).toBe("Alicia");
  });

  it.each([
    ["a date typed again in its picker", due, "2026-12-25", null],
    ["a name typed again in the record's heading", name, "Alicia", "Alice"],
  ])("keeps %s after the press", async (_what, field, value, before) => {
    const { rows, saved, asked } = slow();
    await screen.findByText("Alice");
    if (field === name) openPanel();
    const typeIn = () => {
      let input: HTMLElement;
      if (field === name) {
        fireEvent.click(within(within(panel()).getByRole("heading")).getByRole("button"));
        input = within(panel()).getByRole("textbox", { name: "Name" });
      } else {
        const date = () => screen.queryByRole("textbox", { name: "Date" });
        fireEvent.click(cell("Due"));
        // A second click on the cell opens it.
        if (!date()) press("Enter");
        input = date()!;
      }
      for (const text of ["", value]) fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    };
    typeIn();
    expect(undoKey()).toBe(true);
    typeIn();
    for (const next of [0, 1, 2]) await saved(next);
    expect(asked()).toEqual([{ [field]: value }, { [field]: before }, { [field]: value }]);
    expect(rows[0]!.values[field]).toBe(value);
  });

  it("undoes no older edit once a newer value could not be saved", async () => {
    const { saves, saved } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    type("Name", "");
    expect(mark("Name")).toBe("refused");
    expect(undoKey()).toBe(false);
    await saved(0);
    expect(saves).toHaveLength(1);
    expect(mark("Name")).toBe("refused");
  });

  it("stays undone when an editor opened on the cell after the press closes untouched", async () => {
    const { saved, asked } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    undoKey();
    fireEvent.click(cell("Name"));
    press("F2");
    await saved(0);
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await saved(1);
    expect(asked()).toEqual([{ [name]: "Alicia" }, { [name]: "Alice" }]);
    expect(cell("Name").textContent).toBe("Alice");
  });

  it("saves what is typed in an editor that was open as the edit was undone", async () => {
    const { saved, asked } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    undoKey();
    fireEvent.click(cell("Name"));
    press("F2");
    await saved(0);
    await saved(1);
    fireEvent.change(editorInput(), { target: { value: "Alma" } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    expect(asked().slice(2)).toEqual([{ [name]: "Alma" }]);
  });

  it("opens the tags without the one it takes back", async () => {
    const { saved, asked } = slow();
    await screen.findByText("Alice");
    const pick = (tag: string) => {
      fireEvent.click(cell("Tags"));
      press("Enter");
      fireEvent.click(within(editor()!).getByRole("option", { name: tag }));
      fireEvent.keyDown(editorInput(), { key: "Tab" });
    };
    pick("Red");
    expect(undoKey()).toBe(true);
    await saved(0);
    expect(asked().slice(1)).toEqual([{ [tags]: null }]);
    pick("Blue");
    await saved(1);
    expect(asked().slice(2)).toEqual([{ [tags]: ["Blue"] }]);
  });

  it.each([
    ["refused", Object.assign(new Error("No."), { code: "operation_refused" })],
    ["not confirmed", new Error("The connection closed.")],
  ])("undoes nothing, and no older edit, when that edit is %s", async (how, failure) => {
    const { saves, saved } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    await saved(0);
    type("Name", "Beatrice", 1);
    expect(undoKey()).toBe(true);
    await act(async () => saves[1]!.answer.reject(failure));
    expect(saves).toHaveLength(2);
    if (how === "refused") return;
    fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]!);
    await saved(2);
    expect(saves).toHaveLength(3);
  });

  it("reverses a cleared cell, and an edit made in the record panel from inside it", async () => {
    const { saved, asked } = slow();
    await screen.findByText("Alice");
    fireEvent.click(cell("Amount"));
    press("Delete");
    expect(undoKey()).toBe(true);
    await saved(0);
    await saved(1);
    openPanel();
    const value = () => within(panel()).getByRole("group", { name: "Amount" });
    fireEvent.click(within(value()).getAllByRole("button")[0]!);
    const input = within(value()).getByRole("textbox");
    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(undoKey(within(value()).getAllByRole("button")[0])).toBe(true);
    await saved(2);
    await saved(3);
    expect(asked()).toEqual([
      { [amount]: null },
      { [amount]: 5 },
      { [amount]: 8 },
      { [amount]: 5 },
    ]);
  });

  it("forgets the press when the connection drops before the edit is confirmed", async () => {
    const { saves, saved, rerender, props } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    const offline = { offline: true, savedAtMs: 1_700_000_000_000, host: "relay.example" };
    rerender(<TransactionalCollectionPage {...props} copy={offline} />);
    expect(undoKey()).toBe(false);
    rerender(<TransactionalCollectionPage {...props} />);
    await saved(0);
    expect(saves).toHaveLength(1);
  });

  it("leaves a new record alone, and the edit before it", async () => {
    const { saves, saved } = slow();
    await screen.findByText("Alice");
    type("Name", "Beatrice", 1);
    await saved(0);
    fireEvent.click(screen.getAllByRole("button", { name: "New record" })[0]!);
    fireEvent.change(editorInput(), { target: { value: "Cara" } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(undoKey()).toBe(false);
    await act(async () => saves[1]!.answer.resolve({ result: { id: 3, version: 1 } }));
    expect(undoKey()).toBe(false);
    expect(saves).toHaveLength(2);
  });

  it("leaves a deletion alone, and the edit before it", async () => {
    const { saves, saved } = slow({ confirmDelete: async () => true });
    await screen.findByText("Alice");
    type("Name", "Beatrice", 1);
    await saved(0);
    openPanel();
    fireEvent.click(recordCommand("Delete record…"));
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(undoKey()).toBe(false);
    await act(async () => saves[1]!.answer.resolve({ result: { id: 1 } }));
    expect(undoKey()).toBe(false);
    expect(saves).toHaveLength(2);
  });

  it("leaves Ctrl+Z in an open editor to the editor", async () => {
    const { saves, saved } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    fireEvent.click(cell("Amount"));
    press("F2");
    expect(undoKey(editorInput())).toBe(false);
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    // The calendar has focus, and no text to undo.
    fireEvent.click(cell("Due"));
    press("Enter");
    expect(document.activeElement!.closest("[data-cell-editor]")).not.toBeNull();
    expect(undoKey(document.activeElement!)).toBe(false);
    await saved(0);
    expect(saves).toHaveLength(1);
  });

  it("retires a queued Undo in another view even if the reversal is refused", async () => {
    const { saves, saved, props } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    render(<TransactionalCollectionPage {...props} />);
    await waitFor(() => expect(screen.getAllByRole("grid")).toHaveLength(2));
    await saved(0);
    expect(saves).toHaveLength(2);
    await act(async () =>
      saves[1]!.answer.reject(
        Object.assign(Error("Changed"), {
          code: "operation_refused",
          refusal: { code: "stale_record" },
        }),
      ),
    );
    expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull();
    for (const list of screen.getAllByRole("grid")) expect(undoKey(list)).toBe(false);
    expect(saves).toHaveLength(2);
  });

  it("leaves a fresh Undo in the other view if this one failed to refresh", async () => {
    const { reads, saves, saved, props, container } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    reads.fail = true;
    fireEvent.click(command("Refresh"));
    await screen.findAllByText(/could not load/);
    reads.fail = false;
    const second = render(<TransactionalCollectionPage {...props} />);
    await within(second.container).findByRole("grid");
    await saved(0);
    expect(saves).toHaveLength(1);
    fireEvent.click(within(second.container).getByRole("button", { name: "Undo last edit" }));
    expect(saves[1]!.request.undoOf).toBe(saves[0]!.request.idempotencyKey);
    expect(within(container).queryByRole("button", { name: "Undo last edit" })).toBeNull();
    await saved(1);
    expect(saves).toHaveLength(2);
  });

  it("forgets the press when the records can no longer load", async () => {
    const { reads, saves, saved } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    reads.fail = true;
    fireEvent.click(command("Refresh"));
    await screen.findAllByText(/could not load/);
    await saved(0);
    expect(saves).toHaveLength(1);
    reads.fail = false;
    fireEvent.click(command("Refresh"));
    await waitFor(() => expect(screen.queryAllByText(/could not load/)).toHaveLength(0));
    expect(saves).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Undo last edit" }));
    expect(saves[1]!.request.undoOf).toBe(saves[0]!.request.idempotencyKey);
    await saved(1);
    expect(cell("Name").textContent).toBe("Alice");
  });

  it.each([
    ["forgets the press when the list closes", false],
    ["takes a new press once the list is open again", true],
  ])("%s", async (_what, again) => {
    const { saved, asked, unmount, props } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    unmount();
    render(<TransactionalCollectionPage {...props} />);
    await screen.findByText("Alicia");
    if (again) expect(undoKey()).toBe(true);
    await saved(0);
    expect(asked().slice(1)).toEqual(again ? [{ [name]: "Alice" }] : []);
  });

  it("saves nothing for the same value typed again once the list that took the press closed", async () => {
    const { saved, asked, unmount, props } = slow();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    expect(undoKey()).toBe(true);
    unmount();
    render(<TransactionalCollectionPage {...props} />);
    await screen.findByText("Alicia");
    fireEvent.click(cell("Name"));
    press("F2");
    for (const value of ["", "Alicia"]) fireEvent.change(editorInput(), { target: { value } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await saved(0);
    expect(asked()).toEqual([{ [name]: "Alicia" }]);
    // Undo still has the name from before.
    expect(undoKey()).toBe(true);
    expect(asked().slice(1)).toEqual([{ [name]: "Alice" }]);
  });
});

it.each([true, false])(
  "keeps page history when a failed read is retried (placement: %s)",
  async (placement) => {
    let refuse = placement;
    const invoke = vi.fn(async ({ input, operationId }: TransactionalInvoke) => {
      if (operationId === edit) return { result: receipt(3, 2) };
      if (!(input as { after?: unknown }).after) return { result: page("Alice", true) };
      if (refuse) throw Error("Did not read page two");
      return {
        result: {
          rows: [{ id: 2, version: 2, values: { [name]: "Bea", [amount]: 7, [status]: "New" } }],
          nextCursor: null,
        } as AppBackendJson,
      };
    });
    const view = setup({
      invoke,
      placementView: placement
        ? {
            value: {
              viewId: id(27),
              name: "Fair",
              kind: "table",
              filters: [],
              sort: null,
              search: "",
            },
            change: vi.fn(),
          }
        : undefined,
    });
    await screen.findByText("Alice");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    if (!placement) {
      await screen.findByText("Bea");
      refuse = true;
      type("Name", "Beatrice");
    }
    await waitFor(() => expect(view.onError).toHaveBeenCalled());
    refuse = false;
    if (placement)
      view.rerender(<TransactionalCollectionPage {...view.props} recordsVersion={1} />);
    else act(() => view.onError.mock.calls.at(-1)![2]());
    await screen.findByText("Bea");
    expect(screen.getByText("Page 2")).toBeTruthy();
    expect(screen.getByText("Rows 2–2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await screen.findByText("Alice");
  },
);
it.each([
  "failed refresh",
  "different rows",
  "older page first",
  "older page last",
  "older page after app edit",
  "older page started during app edit",
  "newer page before app edit",
  "newer page before failed lookup",
  "newer page before failed app edit",
  "newer page after lookup",
  "another record selected",
])("keeps an open record lookup independent of a background refresh (%s)", async (scenario) => {
  const lookupFirst =
    scenario === "failed refresh" ||
    scenario.startsWith("newer page before") ||
    scenario === "older page started during app edit";
  const newerPage = scenario.startsWith("newer page");
  const answer = deferred<{ result: AppBackendJson }>(),
    refresh = deferred<{ result: AppBackendJson }>();
  const data = dataset();
  data.tables[0]!.primaryKeyFieldId = amount;
  Object.assign(data.tables[0]!.fields[1]!, { required: true, unique: true });
  const path = "people/dataset.json";
  let initial = true;
  const invoke = vi.fn(async ({ input, operationId }: TransactionalInvoke) => {
    if (operationId === edit) return { result: receipt(4, 2) };
    if (initial) {
      initial = false;
      return {
        result: {
          rows: [{ id: 1, version: 2, values: { [name]: "Alice", [amount]: 1 } }],
          nextCursor: null,
        } as AppBackendJson,
      };
    }
    if ((input as { limit?: number }).limit === 1) return answer.promise;
    return refresh.promise;
  });
  const view = setup({ dataset: data, datasetPath: path, invoke });
  await screen.findByText("Alice");
  const open = (recordKey = "2") =>
    act(() =>
      requestTransactionalRecordFocus({
        workspaceId: view.props.workspaceId,
        datasetPath: path,
        tableId: id(2),
        lookup: { kind: "key", recordKey },
        edit: scenario.endsWith("app edit"),
      }),
    );
  const reload = () =>
    view.rerender(<TransactionalCollectionPage {...view.props} recordsChanged={1} />);
  if (lookupFirst) {
    open();
    reload();
  } else {
    reload();
    open();
  }
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  if (scenario === "another record selected") open("1");
  const completePage = () =>
    act(async () => {
      if (scenario === "failed refresh") refresh.reject(Error("Offline"));
      else
        refresh.resolve({
          result: {
            rows: [
              { id: 1, version: 3, values: { [name]: "Alicia", [amount]: 1 } },
              ...(scenario === "different rows"
                ? []
                : [
                    {
                      id: 2,
                      version: newerPage ? 4 : 2,
                      values: { [name]: newerPage ? "Beatrice" : "Older", [amount]: 2 },
                    },
                  ]),
            ],
            nextCursor: null,
          },
        });
    });
  const pageFirst =
    scenario === "older page first" ||
    scenario.startsWith("newer page before") ||
    scenario === "failed refresh";
  if (pageFirst) await completePage();
  await act(async () => {
    if (scenario.includes("before failed")) return answer.reject(Error("Offline"));
    answer.resolve({
      result: {
        rows: [{ id: 2, version: 3, values: { [name]: "Bea", [amount]: 2, [status]: "New" } }],
        nextCursor: null,
      },
    });
  });
  if (!pageFirst) await completePage();
  if (scenario === "another record selected") {
    await screen.findByRole("complementary", { name: "Alicia" });
    return;
  }
  if (scenario !== "failed refresh") await screen.findByText("Alicia");
  await screen.findByRole("complementary", { name: newerPage ? "Beatrice" : "Bea" });
  if (scenario.startsWith("older page") || newerPage) {
    fireEvent.click(within(within(panel()).getByRole("heading")).getByRole("button"));
    const input = within(panel()).getByRole("textbox", { name: "Name" });
    const updated = newerPage ? "Bea" : "Older";
    fireEvent.change(input, { target: { value: updated } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(
      () =>
        expect(sent(invoke, edit)[0]?.input).toEqual({
          id: 2,
          expectedVersion: newerPage ? 4 : 3,
          values: { [name]: updated },
        }),
      { timeout: 1200 },
    );
  }
});
function linkedTable(
  resolveRelation: NonNullable<
    React.ComponentProps<typeof TransactionalCollectionPage>["resolveRelation"]
  >,
) {
  const data = dataset(),
    company = id(30),
    key = id(31),
    title = id(32),
    employer = id(33);
  data.tables[0]!.fields.push({
    fieldId: employer,
    name: "Employer",
    type: "relation",
    required: false,
    unique: false,
    relation: { datasetId: data.datasetId, tableId: company, fieldId: key, many: false },
  });
  data.tables.push({
    tableId: company,
    name: "Companies",
    primaryKeyFieldId: key,
    fields: [
      { fieldId: key, name: "Number", type: "number", required: true, unique: true },
      { fieldId: title, name: "Company", type: "text", required: true, unique: false },
    ],
  });
  data.operations[0]!.fieldIds.push(employer);
  data.operations.push({
    ...data.operations[0]!,
    operationId: id(34),
    name: "companies",
    tableId: company,
    fieldIds: [key, title],
  });
  const invoke = vi.fn(async ({ operationId }: TransactionalInvoke) => {
    if (operationId === id(34))
      return {
        result: {
          rows: [{ id: 105, version: 1, values: { [key]: 105, [title]: "Oak" } }],
          nextCursor: null,
        } as AppBackendJson,
      };
    return {
      result: {
        rows: [{ id: 1, version: 1, values: { [name]: "Alice", [employer]: 105 } }],
        nextCursor: null,
      } as AppBackendJson,
    };
  });
  return {
    ...setup({
      invoke,
      dataset: data,
      datasetPath: "work/dataset.json",
      owner: true,
      resolveRelation,
    }),
    invoke,
    key,
    company,
  };
}
it("reserves cross-table focus for the owner's file dialog when a widget shows the same table", async () => {
  const openTable = vi.fn(() => true);
  const host = vi
    .spyOn(fileHost, "useFileViewHost")
    .mockReturnValue({ openTable } as unknown as fileHost.FileViewHost);
  onTestFinished(() => {
    host.mockRestore();
    clearTransactionalRecordFocus("workspace-A");
  });
  const { company } = linkedTable(async () => ({
    options: [{ value: 105, label: "Oak" }],
    hasMore: false,
  }));
  fireEvent.click(await screen.findByRole("link", { name: "Open Oak" }));
  expect(openTable).toHaveBeenCalledWith("work/dataset.json", company);
  const scope = {
    workspaceId: "workspace-A",
    datasetPath: "work/dataset.json",
    tableId: company,
    datasetId: id(1),
  };
  expect(consumeTransactionalRecordFocus(scope)).toBeNull();
  expect(consumeTransactionalRecordFocus({ ...scope, groupId: "file-table" })?.lookup).toEqual({
    kind: "key",
    recordKey: "105",
  });
});
it("retries a transient peek failure without closing the related record preview", async () => {
  const { invoke } = linkedTable(async () => ({
    options: [{ value: 105, label: "Oak" }],
    hasMore: false,
  }));
  const chip = await screen.findByText("Oak");
  invoke.mockRejectedValueOnce(Object.assign(new Error("Busy"), { code: "EBUSY" }));
  fireEvent.focus(chip);
  // jsdom treats the popover as hidden even after showPopover.
  const error = await screen.findByTestId("peek-read-error");
  fireEvent.click(within(error).getByText("Try again"));
  await waitFor(() =>
    expect(screen.getByTestId("relation-peek-card").textContent).toContain("Oak"),
  );
  expect(sent(invoke, id(34))).toHaveLength(2);
});
it("resolves a linked name beyond the initial page of choices by its exact key", async () => {
  const { invoke, key } = linkedTable(async () => ({
    options: [{ value: 1, label: "One" }],
    hasMore: true,
  }));
  await screen.findByText("Oak");
  expect(sent(invoke, id(34)).map((call) => call.input)).toEqual([
    { limit: 1, filters: [{ fieldId: key, value: 105 }] },
  ]);
});
it("opens an app edit waiting for the first page when the primary field is hidden", async () => {
  const path = "people/dataset.json";
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => clock.mockRestore());
  const first = deferred<{ result: AppBackendJson }>();
  const data = dataset();
  data.tables[0]!.primaryKeyFieldId = secret;
  Object.assign(data.tables[0]!.fields[3]!, { type: "number", required: true, unique: true });
  const { container, props } = setup({
    owner: true,
    dataset: data,
    datasetPath: path,
    invoke: () => first.promise,
  });
  container.dataset.editorGroupId = "file-table";
  act(() =>
    requestTransactionalRecordFocus({
      workspaceId: props.workspaceId,
      datasetPath: path,
      tableId: id(2),
      expectedDatasetId: id(1),
      targetGroupId: "file-table",
      lookup: { kind: "key", recordKey: "1" },
      edit: true,
    }),
  );
  clock.mockReturnValue(now + 15_000);
  await act(async () =>
    first.resolve({
      result: { rows: [{ id: 1, version: 1, values: { [name]: "Alice" } }], nextCursor: null },
    }),
  );
  expect(screen.getByRole("complementary", { name: "Alice" })).toBeTruthy();
});
it("opens History for the requested table in the file dialog", async () => {
  const onOpen = vi.fn();
  const path = "people/dataset.json";
  const { props, container } = setup({
    owner: true,
    datasetPath: path,
    invoke: () => new Promise(() => {}),
    history: { open: false, onOpen, close: vi.fn() },
  });
  container.dataset.editorGroupId = "file-table";
  act(() =>
    requestTransactionalRecordFocus({
      workspaceId: props.workspaceId,
      datasetPath: path,
      tableId: id(2),
      expectedDatasetId: id(1),
      targetGroupId: "file-table",
      lookup: { kind: "history" },
    }),
  );
  expect(onOpen).toHaveBeenCalledOnce();
});
describe("a read in place the server refuses", () => {
  const acrossIpc = (error: Error) =>
    new Error(`Error invoking remote method 'desktop:dataset': ${String(ipcWireError(error))}`);
  const busyWords = "The sharing server returned 429. Try again.";
  const tooMany = () =>
    acrossIpc(Object.assign(new Error(busyWords), { code: DATASET_RATE_LIMITED }));
  const savedCopy = { offline: true, savedAtMs: 1_700_000_000_000 };
  // The server holds Alice's record and Bea's. Set `refuse` to refuse the reads, or `offline` to answer them
  // from the copy saved before any change. An answer waits for the `hold` set when it was asked for.
  async function shared(overrides: Parameters<typeof setup>[0] = {}) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const server = {
      name: "Alice",
      version: 2,
      deleted: false,
      refuse: null as Error | null,
      offline: false,
      hold: Promise.resolve(),
    };
    const invoke = vi.fn(
      async (
        request: TransactionalInvoke,
      ): Promise<{ result: AppBackendJson; copy?: typeof savedCopy }> => {
        if (request.operationId === read) {
          if (server.refuse) throw server.refuse;
          if (server.offline) return { result: twoRecords(), copy: savedCopy };
          const values = { [name]: server.name, [amount]: 5, [status]: "New" };
          const bea = { [name]: "Bea", [amount]: 7, [status]: "New" };
          const alice = { id: 1, version: server.version, values };
          const rows = [...(server.deleted ? [] : [alice]), { id: 2, version: 4, values: bea }];
          await server.hold;
          return { result: { rows, nextCursor: null } };
        }
        if (request.operationId === remove) {
          await server.hold;
          server.deleted = true;
          return { result: { id: 1 } };
        }
        const { values } = request.input as { values: Record<string, string> };
        const priorValues = { [name]: server.name };
        server.name = values[name]!;
        return { result: { id: 1, version: ++server.version, priorValues } };
      },
    );
    const view = setup({ invoke, onServer: true, ...overrides });
    const reads = () => sent(invoke, read).length;
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    return { ...view, invoke, server, reads, pass };
  }
  const changedRules = () => ({ ...dataset(), revision: 2, revisionSha256: "b".repeat(64) });

  it("keeps the list after too many requests, and reads it again soon, one read at a time", async () => {
    const { server, reads, pass, onError } = await shared();
    await screen.findByText("Alice");
    server.refuse = tooMany();
    type("Name", "Alicia");
    await waitFor(() => expect(reads()).toBe(2));
    await pass(1_000);
    expect(cell("Name").textContent).toContain("Alicia");
    // Another change saves meanwhile, and the read that waits is the one that shows it.
    type("Name", "Alison");
    await pass(1_000);
    expect(server.name).toBe("Alison");
    expect(cell("Name").textContent).toContain("Alison");
    expect(reads()).toBe(2);
    // Refused again, it waits as long again.
    await pass(3_500);
    expect(reads()).toBe(3);
    await pass(4_000);
    expect(reads()).toBe(3);
    server.refuse = null;
    server.name = "Alison B";
    await pass(1_500);
    expect(reads()).toBe(4);
    expect(cell("Name").textContent).toBe("Alison B");
    await pass(60_000);
    expect(reads()).toBe(4);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ["lost access or changed rules", "Collection access or rules changed. Reconnect."],
    ["a server fault", "The sharing server returned 500. Try again."],
    // Only a share's reads carry the code, so the owner's own list does as it did.
    ["a 429 that carries no code", busyWords],
  ])("clears the list at once after %s", async (_what, words) => {
    const { server, reads, pass, onError } = await shared();
    await screen.findByText("Alice");
    server.refuse = acrossIpc(new Error(words));
    type("Name", "Alicia");
    await screen.findByText(/could not load People/);
    expect(screen.queryByRole("grid")).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
    await pass(30_000);
    expect(reads()).toBe(2);
  });

  it("leaves a read that waits in place when records change elsewhere, and still clears the list for lost access", async () => {
    const { server, reads, pass, rerender, props } = await shared();
    await screen.findByText("Alice");
    server.refuse = tooMany();
    type("Name", "Alicia");
    await pass(1_000);
    expect(reads()).toBe(2);
    rerender(<TransactionalCollectionPage {...props} recordsChanged={1} />);
    await pass(1_000);
    expect(reads()).toBe(2);
    server.refuse = acrossIpc(new Error("Collection access or rules changed. Reconnect."));
    await pass(4_000);
    expect(reads()).toBe(3);
    expect(screen.queryByRole("grid")).toBeNull();
    screen.getByText(/could not load People/);
  });

  // The new rules may hide records the old ones showed.
  it.each([
    ["with no read waiting", false],
    ["while a read waits", true],
  ])(
    "clears records read under old rules when too many requests refuse the new read, %s",
    async (_what, waits) => {
      const { server, invoke, pass, rerender, props } = await shared();
      await screen.findByText("Alice");
      server.refuse = tooMany();
      if (waits) type("Name", "Alicia");
      await pass(1_000);
      expect(screen.queryByRole("grid")).not.toBeNull();
      rerender(<TransactionalCollectionPage {...props} dataset={changedRules()} />);
      await pass(1_000);
      expect(sent(invoke, read).at(-1)!.revision).toBe(2);
      expect(screen.queryByRole("grid")).toBeNull();
      screen.getByText(/could not load People/);
    },
  );

  it("keeps the list again after a refusal once it was read under the new rules", async () => {
    const { server, pass, rerender, props } = await shared();
    await screen.findByText("Alice");
    rerender(<TransactionalCollectionPage {...props} dataset={changedRules()} />);
    await pass(1_000);
    server.refuse = tooMany();
    type("Name", "Alicia");
    await pass(1_000);
    expect(cell("Name").textContent).toContain("Alicia");
  });

  it("keeps a saved value when the read that waited is answered from an offline copy", async () => {
    const { server, reads, pass, rerender, props } = await shared();
    await screen.findByText("Alice");
    server.refuse = tooMany();
    type("Name", "Alicia");
    await pass(1_000);
    server.refuse = null;
    server.offline = true;
    await pass(5_000);
    expect(cell("Name").textContent).toContain("Alicia");
    expect(reads()).toBe(3);
    // The page hears that it shows a copy, and reads it as one.
    rerender(<TransactionalCollectionPage {...props} copy={savedCopy} />);
    await pass(10_000);
    expect(cell("Name").textContent).toContain("Alicia");
    expect(reads()).toBe(4);
    server.offline = false;
    rerender(<TransactionalCollectionPage {...props} copy={undefined} />);
    await pass(1_000);
    expect(cell("Name").textContent).toBe("Alicia");
  });

  it.each([
    ["a read in place", false],
    ["a full read", true],
  ])("keeps a deleted record away through an offline copy that %s gets", async (_what, full) => {
    const { server, reads, pass, rerender, props } = await shared({
      confirmDelete: async () => true,
    });
    await screen.findByText("Alice");
    server.refuse = tooMany();
    openPanel();
    fireEvent.click(recordCommand("Delete record…"));
    await pass(1_000);
    expect(server.deleted).toBe(true);
    expect(reads()).toBe(2);
    expect(cell("Name").textContent).toBe("Bea");
    expect(screen.queryByText("Alice")).toBeNull();
    server.refuse = null;
    server.offline = true;
    if (full) rerender(<TransactionalCollectionPage {...props} recordsVersion={9} />);
    await pass(5_000);
    expect(cell("Name").textContent).toBe("Bea");
    // The page hears that it shows a copy, and reads it as one.
    rerender(<TransactionalCollectionPage {...props} copy={savedCopy} />);
    await pass(1_000);
    expect(cell("Name").textContent).toBe("Bea");
    // Someone put the record back, and the server's word wins. So does a copy saved since.
    server.offline = false;
    server.deleted = false;
    rerender(<TransactionalCollectionPage {...props} copy={undefined} />);
    await pass(1_000);
    expect(cell("Name").textContent).toBe("Alice");
    server.offline = true;
    rerender(<TransactionalCollectionPage {...props} copy={savedCopy} />);
    await pass(1_000);
    expect(cell("Name").textContent).toBe("Alice");
  });

  it("keeps a deleted record away when a read sent before the deletion answers after it, and then an offline copy", async () => {
    const { server, reads, pass, rerender, props } = await shared({
      confirmDelete: async () => true,
    });
    await screen.findByText("Alice");
    const deletion = deferred<void>(),
      older = deferred<void>();
    server.hold = deletion.promise;
    openPanel();
    fireEvent.click(recordCommand("Delete record…"));
    await pass(1_000);
    server.hold = older.promise;
    rerender(<TransactionalCollectionPage {...props} recordsVersion={9} />);
    await pass(1_000);
    expect(reads()).toBe(2);
    deletion.resolve();
    await pass(1_000);
    expect(server.deleted).toBe(true);
    server.offline = true;
    older.resolve();
    await pass(1_000);
    expect(reads()).toBe(3);
    expect(cell("Name").textContent).toBe("Bea");
  });

  it("keeps the records a reconnect brought when too many requests refuse the next read, and reads again soon", async () => {
    const { server, reads, pass, rerender, props, onError } = await shared();
    await screen.findByText("Alice");
    server.offline = true;
    rerender(<TransactionalCollectionPage {...props} copy={savedCopy} />);
    await pass(1_000);
    server.offline = false;
    server.name = "Alison";
    rerender(<TransactionalCollectionPage {...props} copy={savedCopy} recordsChanged={1} />);
    await pass(1_000);
    expect(cell("Name").textContent).toBe("Alison");
    // The list's description answers too, so the page reads as an online one.
    server.refuse = tooMany();
    rerender(<TransactionalCollectionPage {...props} copy={undefined} recordsChanged={1} />);
    await pass(1_000);
    const before = reads();
    expect(cell("Name").textContent).toBe("Alison");
    server.refuse = null;
    server.name = "Alison B";
    await pass(5_000);
    expect(reads()).toBe(before + 1);
    expect(cell("Name").textContent).toBe("Alison B");
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports a first load that too many requests refused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const invoke = vi.fn(async (): Promise<{ result: AppBackendJson }> => {
      throw tooMany();
    });
    const { onError } = setup({ invoke, onServer: true });
    await screen.findByText(/could not load People/);
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each(["closes", "shows another workspace"])(
    "reads no more for a page that %s while its read waits",
    async (what) => {
      const { server, invoke, pass, unmount, rerender, props } = await shared();
      await screen.findByText("Alice");
      server.refuse = tooMany();
      type("Name", "Alicia");
      await pass(1_000);
      expect(sent(invoke, read)).toHaveLength(2);
      server.refuse = null;
      if (what === "closes") unmount();
      else rerender(<TransactionalCollectionPage {...props} workspaceId="workspace-B" />);
      await pass(30_000);
      const asked = sent(invoke, read).filter((request) => request.workspaceId === "workspace-A");
      expect(asked).toHaveLength(2);
    },
  );
});

describe("a value that arrives behind an open editor", () => {
  const ticket = id(7);
  // Alice's record, then the same record after someone else changed it.
  async function opened(overrides: Partial<Parameters<typeof setup>[0]> = {}) {
    let rows: AppBackendJson = {
      rows: [{ id: 1, version: 2, values: { [name]: "Alice", [amount]: 5, [ticket]: id(90) } }],
      nextCursor: null,
    };
    const base = dataset();
    const data = {
      ...base,
      tables: [
        {
          ...base.tables[0]!,
          fields: [
            ...base.tables[0]!.fields,
            {
              fieldId: ticket,
              name: "Ticket",
              type: "attachment" as const,
              required: false,
              unique: false,
            },
          ],
        },
      ],
      operations: base.operations.map((operation) => ({
        ...operation,
        fieldIds: [...operation.fieldIds, ticket],
      })),
    };
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
        request.operationId === read ? { result: rows } : { result: { id: 1, version: 4 } },
    );
    const onSettled = vi.fn();
    const view = setup({ dataset: data, invoke, onSettled, ...overrides });
    await screen.findByText("Alice");
    let changes = 0;
    const arrive = async (values: Record<string, AppBackendJson>, props = {}) => {
      rows = {
        rows: [
          {
            id: 1,
            version: 3,
            values: { [name]: "Alice", [amount]: 5, [ticket]: id(90), ...values },
          },
        ],
        nextCursor: null,
      };
      const reads = sent(invoke, read).length;
      view.rerender(
        <TransactionalCollectionPage {...view.props} recordsChanged={++changes} {...props} />,
      );
      await waitFor(() => expect(sent(invoke, read).length).toBeGreaterThan(reads));
      await act(async () => undefined);
    };
    const leave = async () => {
      rows = { rows: [], nextCursor: null };
      view.rerender(<TransactionalCollectionPage {...view.props} recordsChanged={++changes} />);
      await waitFor(() => expect(grid().querySelector('[role="row"][data-index="0"]')).toBeNull());
    };
    return { invoke, view, arrive, leave, onSettled };
  }

  it("keeps a new name typed in the record's panel beside it, and sends nothing", async () => {
    const { invoke, arrive } = await opened();
    fireEvent.click(within(openPanel()).getByRole("button", { name: "Alice" }));
    const input = within(panel()).getByRole("textbox", { name: "Name" });
    fireEvent.change(input, { target: { value: "Alicia" } });
    await arrive({ [name]: "Ana" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mark("Name")).toBe("refused"));
    expect(sent(invoke, edit)).toHaveLength(0);
    expect(cell("Name").textContent).toMatch(/^AnaNot saved: Alicia/);
  });

  it("keeps a file chosen in its cell beside it, and sends nothing", async () => {
    const { invoke, arrive } = await opened({
      uploadFile: async ({ file }) => ({
        fileId: id(91),
        name: file.name,
        contentType: "text/plain",
        byteLength: file.size,
        sha256: "b".repeat(64),
      }),
    });
    fireEvent.click(cell("Ticket"));
    press("F2");
    fireEvent.change(within(editor()!).getByLabelText("Ticket"), {
      target: { files: [new File(["mine"], "mine.txt", { type: "text/plain" })] },
    });
    const save = within(editor()!).getByRole("button", { name: "Save" });
    await waitFor(() => expect(save.hasAttribute("data-unsaved")).toBe(true));
    await arrive({ [ticket]: id(92) });
    fireEvent.click(save);
    await waitFor(() => expect(mark("Ticket")).toBe("refused"));
    expect(sent(invoke, edit)).toHaveLength(0);
  });

  it("says nothing is unsaved when the person typed the very value that arrived", async () => {
    const { invoke, arrive } = await opened();
    fireEvent.click(cell("Name"));
    press("F2");
    fireEvent.change(editorInput(), { target: { value: "Ana" } });
    await arrive({ [name]: "Ana" });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await act(async () => undefined);
    expect(mark("Name")).toBeNull();
    expect(sent(invoke, edit)).toHaveLength(0);
  });

  const stale = () =>
    Object.assign(new Error("This record changed."), {
      code: "operation_refused",
      refusal: { code: "stale_record", message: "This record changed." },
    });
  it("takes a refused change back once a read shows the very value it held", async () => {
    const { invoke, arrive, view, onSettled } = await opened();
    invoke.mockRejectedValueOnce(stale());
    type("Name", "Ana");
    await waitFor(() => expect(view.onError).toHaveBeenCalledOnce());
    const identity = view.onError.mock.calls[0]![3];
    expect(identity).toEqual(expect.any(String));
    await arrive({ [name]: "Ana" });
    await waitFor(() => expect(mark("Name")).toBeNull());
    expect(cell("Name").textContent).toBe("Ana");
    expect(onSettled).toHaveBeenCalledWith(identity);
  });

  // The first edit stays in flight until the test answers it.
  function holdFirstEdit(invoke: Awaited<ReturnType<typeof opened>>["invoke"]) {
    const first = deferred<{ result: AppBackendJson }>();
    const usual = invoke.getMockImplementation()!;
    let edits = 0;
    invoke.mockImplementation((request) =>
      request.operationId === edit && ++edits === 1 ? first.promise : usual(request),
    );
    return first;
  }

  it("never saves over a value hidden by the person's own edit still on its way", async () => {
    const { invoke, arrive } = await opened();
    const first = holdFirstEdit(invoke);
    type("Name", "Mine");
    await arrive({ [name]: "Theirs" });
    expect(cell("Name").textContent).toContain("Mine");
    type("Name", "Mine again");
    await act(async () => first.reject(stale()));
    await waitFor(() => expect(cell("Name").textContent).toMatch(/^TheirsNot saved: Mine again/));
    expect(sent(invoke, edit)).toHaveLength(1);
    // Use mine then replaces the value it is shown beside.
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Use mine" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toMatchObject({
      expectedVersion: 3,
      values: { [name]: "Mine again" },
    });
  });

  it("still saves a second edit when only another field changed under the first", async () => {
    const { invoke, arrive } = await opened();
    const first = holdFirstEdit(invoke);
    type("Name", "Mine");
    await arrive({ [amount]: 9 });
    type("Name", "Mine again");
    await act(async () => first.reject(stale()));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toMatchObject({
      expectedVersion: 3,
      values: { [name]: "Mine again" },
    });
  });

  it("says nothing changed first when a rule refused the edit under the open editor", async () => {
    const { invoke } = await opened();
    const first = holdFirstEdit(invoke);
    type("Name", "Taken");
    fireEvent.click(cell("Name"));
    press("F2");
    fireEvent.change(editorInput(), { target: { value: "Free" } });
    await act(async () =>
      first.reject(Object.assign(new Error("That name is taken."), { code: "operation_refused" })),
    );
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toMatchObject({
      expectedVersion: 2,
      values: { [name]: "Free" },
    });
  });

  it("never saves over a value hidden by one dohc did not send", async () => {
    const { invoke, arrive } = await opened();
    type("Name", "");
    await waitFor(() => expect(why("Name")).toBe("Enter Name."));
    await arrive({ [name]: "Theirs" });
    type("Name", "Mine");
    await waitFor(() => expect(cell("Name").textContent).toMatch(/^TheirsNot saved: Mine/));
    expect(sent(invoke, edit)).toHaveLength(0);
  });

  it("saves over a value dohc did not send when only another field changed", async () => {
    const { invoke, arrive } = await opened();
    type("Name", "");
    await waitFor(() => expect(why("Name")).toBe("Enter Name."));
    await arrive({ [amount]: 9 });
    type("Name", "Mine");
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(1));
    expect(sent(invoke, edit)[0]!.input).toMatchObject({ expectedVersion: 3 });
  });

  it("never saves a panel name over a value hidden by the person's own edit", async () => {
    const { invoke, arrive } = await opened();
    holdFirstEdit(invoke);
    type("Name", "Mine");
    fireEvent.click(screen.getByRole("button", { name: /^Open (Alice|Mine)$/ }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Mine" }));
    await arrive({ [name]: "Theirs" });
    const input = within(panel()).getByRole("textbox", { name: "Name" });
    fireEvent.change(input, { target: { value: "Mine again" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mark("Name")).toBe("refused"));
    expect(cell("Name").textContent).toMatch(/^TheirsNot saved: Mine again/);
    expect(sent(invoke, edit)).toHaveLength(1);
  });

  it("never saves over a value that came back behind text left in an open editor", async () => {
    const { invoke, arrive, leave } = await opened();
    fireEvent.click(cell("Name"));
    press("F2");
    fireEvent.change(editorInput(), { target: { value: "Half" } });
    await leave();
    await arrive({ [name]: "Theirs" });
    expect(cell("Name").textContent).toContain("Half");
    type("Name", "Mine");
    await waitFor(() => expect(cell("Name").textContent).toMatch(/^TheirsNot saved: Mine/));
    expect(sent(invoke, edit)).toHaveLength(0);
  });

  it("offers Use mine in the record's panel only while the Collection takes changes", async () => {
    const { arrive } = await opened();
    fireEvent.click(cell("Name"));
    press("F2");
    fireEvent.change(editorInput(), { target: { value: "Alicia" } });
    await arrive({ [name]: "Ana" });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(mark("Name")).toBe("refused"));
    fireEvent.click(screen.getByRole("button", { name: "Open Ana" }));
    expect(within(panel()).getByRole("button", { name: "Use mine" })).toBeTruthy();
    await arrive(
      { [name]: "Ana" },
      { copy: { offline: true, savedAtMs: Date.now(), host: "relay" } },
    );
    expect(within(panel()).queryByRole("button", { name: "Use mine" })).toBeNull();
  });
});

describe("a Data Collection's record panel and forms", () => {
  it("deletes a record from the panel's menu, after the shell's confirmation, with the approved operation and the record's version", async () => {
    let asked: (confirmed: boolean) => void = () => undefined;
    const confirmDelete = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          asked = resolve;
        }),
    );
    const { invoke } = setup({ confirmDelete });
    await screen.findByText("Alice");
    expect(within(grid()).queryByRole("button", { name: /Delete/ })).toBeNull();
    openPanel();
    fireEvent.click(recordCommand("Delete record…"));
    expect(confirmDelete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 1, version: 2 }),
    );
    fireEvent.click(recordCommand("Delete record…"));
    expect(confirmDelete).toHaveBeenCalledOnce();
    expect(sent(invoke, remove)).toHaveLength(0);
    expect(screen.getByRole("complementary", { name: "Alice" })).toBeTruthy();
    await act(async () => asked(true));
    await waitFor(() => expect(sent(invoke, remove)).toHaveLength(1));
    expect(sent(invoke, remove)[0]!.input).toEqual({ id: 1, expectedVersion: 2 });
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("deletes nothing when the shell's confirmation is cancelled, and a deletion follows the record's queued change", async () => {
    const answers: Array<(confirmed: boolean) => void> = [];
    const confirmDelete = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          answers.push(resolve);
        }),
    );
    const { invoke } = setup({ confirmDelete });
    await screen.findByText("Alice");
    openPanel();
    fireEvent.click(recordCommand("Delete record…"));
    await act(async () => answers[0]!(false));
    expect(screen.getByRole("complementary", { name: "Alice" })).toBeTruthy();
    fireEvent.click(within(panel()).getByRole("button", { name: "Close record" }));
    type("Name", "Alicia");
    openPanel();
    fireEvent.click(recordCommand("Delete record…"));
    await act(async () => answers[1]!(true));
    await waitFor(() => expect(sent(invoke, remove)).toHaveLength(1));
    expect(sent(invoke, remove)[0]!.input).toEqual({ id: 1, expectedVersion: 3 });
  });

  it("clears previously displayed records when a read loses access", async () => {
    const result = setup();
    await screen.findByText("Alice");
    result.invoke.mockRejectedValueOnce(Error("Access revoked"));
    fireEvent.click(command("Refresh"));
    await waitFor(() => expect(result.onError).toHaveBeenCalled());
    expect(screen.queryByText("Alice")).toBeNull();
  });
});

describe("a Data Collection's reads", () => {
  it("says why storage keeps the Collection closed, and reads again on Try again", async () => {
    const words = "There isn't enough storage to open this Collection.";
    let full = true;
    setup({
      invoke: async () => {
        if (full)
          throw new Error(
            `Error invoking remote method 'desktop:dataset': DatasetStorageFullError [dataset_storage_full]: ${words}`,
          );
        return { result: page() };
      },
    });
    await screen.findByText(words);
    full = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Alice");
  });

  it("reports malformed pages through Notices without rendering unapproved data", async () => {
    const { onError } = setup({
      invoke: async () => ({
        result: {
          rows: [{ id: 1, version: "bad", values: { [secret]: "Hidden" } }],
          nextCursor: null,
        },
      }),
    });
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("grid")).toBeNull();
    expect(screen.queryByText("Hidden")).toBeNull();
    expect(onError.mock.calls[0]![2]).toBeTypeOf("function");
  });
});

describe("when the Collection's fields change", () => {
  it("drops a request sent under the old rules, never sends a value typed under a field's old type, and saves the next change under the new rules", async () => {
    const old = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (request.operationId === read)
        return Promise.resolve({
          result:
            request.revision === 1
              ? twoRecords()
              : {
                  rows: [
                    { id: 1, version: 2, values: { [name]: 42, [amount]: 5, [status]: "New" } },
                    { id: 2, version: 4, values: { [name]: 7, [amount]: 7, [status]: "New" } },
                  ],
                  nextCursor: null,
                },
        });
      return request.revision === 1
        ? old.promise
        : Promise.resolve({ result: { id: 1, version: 3 } });
    });
    const result = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Beatrice", 1);
    type("Name", "Alicia");
    expect(sent(invoke, edit)).toHaveLength(1);
    const next = dataset();
    next.revision = 2;
    next.revisionSha256 = "2".repeat(64);
    next.tables[0]!.fields[0]!.type = "number";
    result.rerender(<TransactionalCollectionPage {...result.props} dataset={next} />);
    expect(result.onError.mock.calls.at(-1)![0]).toContain("Check the records");
    expect(result.onError.mock.calls.at(-1)![2]).toBeNull();
    expect(mark("Name", 1)).toBe("refused");
    expect(why("Name", 1)).toBe(
      "The Collection's rules changed before dohc confirmed this change. Check the record, then make the change again.",
    );
    expect(mark("Name")).toBe("refused");
    expect(why("Name")).toBe(
      "This field changed, so dohc did not save this value. Enter a value the field takes.",
    );
    expect([cell("Name").textContent, cell("Name", 1).textContent]).toEqual([
      expect.stringContaining("Alicia"),
      expect.stringContaining("Beatrice"),
    ]);
    await waitFor(() => expect(sent(invoke, read).at(-1)!.revision).toBe(2));
    await act(async () => old.resolve({ result: receipt(5, 2) }));
    expect(sent(invoke, edit)).toHaveLength(1);
    expect(result.onNotice).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull();
    expect(mark("Name", 1)).toBe("refused");
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(cell("Name").textContent).toBe("42"));
    type("Name", "43");
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]).toMatchObject({
      revision: 2,
      revisionSha256: "2".repeat(64),
      input: { id: 1, expectedVersion: 2, values: { [name]: 43 } },
    });
  });

  it("holds a change whose edit operation the rules took away, and gives its cell no way to change again", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
      request.operationId === read
        ? Promise.resolve({ result: twoRecords() })
        : sent(invoke, edit).length === 1
          ? first.promise
          : Promise.resolve({ result: receipt() }),
    );
    const result = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Beatrice", 1);
    type("Name", "Alicia");
    const readOnly = dataset();
    readOnly.operations.find((entry) => entry.operationId === edit)!.fieldIds = [amount];
    result.rerender(<TransactionalCollectionPage {...result.props} dataset={readOnly} />);
    await act(async () => first.resolve({ result: receipt(5, 2) }));
    await waitFor(() => expect(mark("Name")).toBe("refused"));
    expect(why("Name")).toBe(
      "The Collection's rules no longer allow this change, so dohc did not save it.",
    );
    expect(sent(invoke, edit)).toHaveLength(1);
    // The cell can't open an editor now, so the page lists the value with a copy of it.
    expect(
      within(
        screen.getByRole("group", { name: "Changes dohc did not confirm" }),
      ).getByLabelText<HTMLInputElement>("Name").value,
    ).toBe("Alicia");
    fireEvent.click(cell("Name", 1));
    press("Enter");
    expect(editor()).toBeNull();
  });
});

describe("what a change that did not save leaves for the person", () => {
  it("keeps signed-out and update-failed owner copies strictly read-only", async () => {
    setup({
      owner: true,
      copy: {
        offline: true,
        signedOut: true,
        savedAtMs: 1_700_000_000_000,
        host: "sync.example.test",
      },
    });
    await screen.findByText("Alice");
    expect(screen.getByRole("status").textContent).toContain(
      "Offline copy, read-only until you connect your server",
    );
    expect(screen.queryByRole("button", { name: "New record" })).toBeNull();
    fireEvent.click(cell("Name"));
    press("Enter");
    expect(editor()).toBeNull();
  });
});

describe("the changes this computer kept for the owner of a Collection on a server", () => {
  type Kept = OfflineCollectionWritesRead["writes"][number];
  const kept = (n: number, more: Partial<Kept> = {}): Kept => ({
    key: id(100 + n),
    order: n,
    kind: "create",
    record: null,
    operationId: create,
    values: { [name]: { value: `City ${n}`, under: dataset().tables[0]!.fields[0]! } },
    baseVersion: 0,
    label: "Created a record",
    undo: false,
    hostEpoch: "epoch",
    ...more,
  });
  const onServer = (
    writes: Kept[],
  ): Partial<React.ComponentProps<typeof TransactionalCollectionPage>> => ({
    owner: true,
    onServer: true,
    offlineWrites: { writes, serverOnline: false, otherEpoch: [], gone: [] },
    onSaveChanges: async () => ({ notKept: [], gone: [] }),
    onCheckChanges: async () => ({ serverOnline: true, otherEpoch: [], gone: [] }),
  });
  const offline = { offline: true, savedAtMs: 1_700_000_000_000, host: "relay.example" };
  const line = () =>
    screen
      .getAllByRole("status")
      .map((found) => found.textContent)
      .find((text) => text?.startsWith("Offline")) ?? "";

  it("shows a new row nobody confirmed by its name, and sends it only when the person says so", async () => {
    const { invoke } = setup(onServer([kept(1, { uncertain: true })]));
    await screen.findByText("Alice");
    expect(await screen.findByText(/could not confirm the new record “City 1”/)).toBeTruthy();
    expect(sent(invoke, create)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
    expect(sent(invoke, create)[0]!.idempotencyKey).toBe(id(101));
    await waitFor(() => expect(screen.queryByText(/could not confirm/)).toBeNull());
  });

  it("says changes sync by themselves only of those that do", async () => {
    const { rerender, props } = setup({ ...onServer([]), copy: offline });
    await screen.findByText("Alice");
    expect(line()).toContain("changes sync when relay.example is reachable");
    rerender(
      <TransactionalCollectionPage
        {...props}
        {...onServer([kept(1, { uncertain: true }), kept(2)])}
        copy={offline}
      />,
    );
    await waitFor(() =>
      expect(line()).toContain("1 change queued for relay.example, 1 change needs your attention"),
    );
    expect(line()).not.toContain("changes sync when");
    // The open record says the same.
    fireEvent.click(screen.getByRole("button", { name: "Open Alice" }));
    const panel = await screen.findByText(/^Offline — 1 change queued.*needs your attention$/);
    expect(panel).toBeTruthy();
    expect(document.body.textContent).not.toContain("changes sync when");
  });

  it("still shows a new row nobody confirmed when the connection drops during its Try again", async () => {
    const answers: Array<() => void> = [];
    const more = {
      ...onServer([kept(1, { uncertain: true })]),
      onCheckChanges: () =>
        new Promise<Omit<OfflineCollectionWritesRead, "writes">>((resolve) =>
          answers.push(() => resolve({ serverOnline: true, otherEpoch: [], gone: [] })),
        ),
    };
    const { props, rerender, invoke } = setup(more);
    await screen.findByText(/could not confirm the new record “City 1”/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(answers).toHaveLength(1));
    rerender(<TransactionalCollectionPage {...props} copy={offline} />);
    expect(await screen.findByText(/could not confirm the new record “City 1”/)).toBeTruthy();
    expect(line()).toContain("1 change needs your attention");
    expect(line()).not.toContain("changes sync when");
    rerender(<TransactionalCollectionPage {...props} copy={undefined} />);
    await act(async () => answers.forEach((answer) => answer()));
    expect(sent(invoke, create)).toHaveLength(0);
  });
});

it("adds just the saved decision from the row menu or open record with its original key", async () => {
  const data = dataset();
  data.tables[0]!.primaryKeyFieldId = amount;
  const addRecordToCanvas = vi.fn();
  const decisions = ["Keep the caption", "Use the wider crop", "Move the logo"];
  const invoke = vi.fn(async () => ({
    result: {
      rows: [0, 1, "1"].map((key, index) => ({
        id: key,
        version: 3,
        values: { [name]: decisions[index]!, [amount]: key, [status]: "New" },
      })),
      nextCursor: null,
    },
  }));
  const { props, rerender } = setup({
    owner: true,
    dataset: data,
    invoke,
    placementView: {
      value: { viewId: id(27), name: "Design", kind: "table", filters: [], sort: null, search: "" },
      change: vi.fn(),
      addRecordToCanvas,
    },
  });
  await screen.findByText("Keep the caption");
  const action = { name: "Add to canvas" };
  fireEvent.click(cell("Name"));
  fireEvent.keyDown(grid(), { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", action));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(grid());
  fireEvent.contextMenu(cell("Name", 1));
  fireEvent.click(screen.getByRole("menuitem", action));
  fireEvent.click(screen.getByRole("button", { name: "Open Move the logo" }));
  fireEvent.click(within(panel()).getByRole("button", action));
  expect(addRecordToCanvas.mock.calls).toEqual([
    [0, "Keep the caption"],
    [1, "Use the wider crop"],
    ["1", "Move the logo"],
  ]);
  expect(invoke).toHaveBeenCalledOnce();
  rerender(<TransactionalCollectionPage {...props} owner={false} />);
  expect(screen.queryByRole("button", action)).toBeNull();
  fireEvent.contextMenu(cell("Name"));
  expect(screen.queryByRole("menuitem", action)).toBeNull();
});

it("keeps records in the list when its read cannot look them up by primary key", async () => {
  const data = dataset();
  data.tables[0]!.primaryKeyFieldId = secret;
  setup({
    owner: true,
    dataset: data,
    placementView: {
      value: { viewId: id(27), name: "Design", kind: "table", filters: [], sort: null, search: "" },
      change: vi.fn(),
      addRecordToCanvas: vi.fn(),
    },
  });
  await screen.findByText("Alice");
  expect(within(openPanel()).queryByRole("button", { name: "Add to canvas" })).toBeNull();
  fireEvent.contextMenu(cell("Name"));
  expect(screen.queryByRole("menuitem", { name: "Add to canvas" })).toBeNull();
});

it("offers the current owner's exact table to canvas History until the widget loses access", async () => {
  const remove = vi.fn();
  const offerHistory = vi.fn((_id: string, _name: string, _open: () => void) => remove);
  const onOpen = vi.fn();
  const base = dataset();
  const data = {
    ...base,
    tables: [{ ...base.tables[0]!, tableId: id(30), name: "Wrong table" }, ...base.tables],
  };
  const { props, rerender } = setup({
    owner: true,
    dataset: data,
    placementView: {
      value: { viewId: id(27), name: "Fair", kind: "table", filters: [], sort: null, search: "" },
      change: vi.fn(),
      offerHistory,
    },
    history: { open: false, onOpen, close: vi.fn() },
  });
  await screen.findByText("Alice");
  expect(offerHistory).toHaveBeenCalledWith(id(27), "Event · People", expect.any(Function));
  const open = offerHistory.mock.lastCall?.[2];
  open?.();
  expect(onOpen).toHaveBeenCalledOnce();
  rerender(
    <TransactionalCollectionPage
      {...props}
      copy={{ offline: true, signedOut: true, savedAtMs: 1700000000000, host: "sync.example.test" }}
    />,
  );
  expect(remove).toHaveBeenCalled();
  offerHistory.mockClear();
  rerender(<TransactionalCollectionPage {...props} owner={false} history={undefined} />);
  expect(offerHistory).not.toHaveBeenCalled();
});
