// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { deferred } from "../testing/deferred";
import {
  admitCollectionChanges,
  closeCollectionChangeShellsForTests,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import {
  collectionWriteFailures,
  resetCollectionFieldWritesForTests,
} from "./collections/recordFieldWrites";
import {
  clearRememberedFieldLookupsForTests,
  resetKeptCollectionEditsForTests,
  TransactionalCollectionPage,
  type TransactionalDatasetDescription,
  type TransactionalInvoke,
} from "./TransactionalCollectionPage";
import { clearTransactionalRecordFocus } from "./collections/transactionalRecordFocus";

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
const twoRecords = (): AppBackendJson => ({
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
    ...render(<TransactionalCollectionPage {...props} />),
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

// The table's virtualizer reads offsetWidth and offsetHeight, which jsdom reports as 0, so every element
// gets a nonzero box and the rows render (CollectionPage.test.tsx precedent).
const offsetDescriptors = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 600 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 900 });
});
afterEach(async () => {
  cleanup();
  // A table that closes hands a new row it still holds to its queue, a moment after it closes. That is taken before the queues are cleared.
  await Promise.resolve();
  resetKeptCollectionEditsForTests();
  // The list of unsaved Collection changes outlives a page, and a test.
  resetCollectionFieldWritesForTests();
  for (const [key, descriptor] of Object.entries(offsetDescriptors))
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
});

const grid = () => screen.getByRole("grid");
const newRow = () => document.querySelector<HTMLElement>("[data-new-record]");
/** The new row's field cells, after the cell that holds Discard. */
const newRowCells = () => within(newRow()!).getAllByRole("gridcell").slice(1);
function expectFreshRow(): void {
  expect(document.querySelectorAll("[data-new-record]")).toHaveLength(1);
  expect(newRowCells().map((cell) => cell.textContent)).toEqual(["", "", "New"]);
  expect(document.activeElement).toBe(cellEditor());
  expect(document.querySelector("[data-new-record-status]")).toBeNull();
}
const cellEditor = (root: ParentNode = document) =>
  root.querySelector<HTMLInputElement>("[data-cell-editor] input")!;
function typeNewRow(
  text: string,
  leave: "Enter" | "Tab" = "Enter",
  root: HTMLElement = document.body,
): void {
  fireEvent.click(within(root).getByTestId("collection-new-record"));
  fireEvent.change(cellEditor(root), { target: { value: text } });
  fireEvent.keyDown(cellEditor(root), { key: leave });
}
const draftPanel = () => screen.getByRole("complementary", { name: "New record" });
const draftField = (field: string) => within(draftPanel()).getByRole("group", { name: field });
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
const property = (field: string) => within(panel()).getByRole("group", { name: field });
const nameButton = () => within(within(panel()).getByRole("heading")).getByRole("button");
function typeName(text: string): void {
  fireEvent.click(nameButton());
  fireEvent.change(within(panel()).getByRole("textbox", { name: "Name" }), {
    target: { value: text },
  });
}
const LEFT_OPEN = "This edit was still open, so dohc did not save it.";
function recordCommand(name: string): HTMLElement {
  fireEvent.click(within(panel()).getByRole("button", { name: "Record actions" }));
  return screen.getByRole("menuitem", { name });
}

it("shows offline attachments as unavailable and never asks the host for file bytes", async () => {
  const fileId = "private-file-12345678",
    attachment = id(40),
    description = dataset();
  description.tables[0]!.fields.push({
    fieldId: attachment,
    name: "Receipt",
    type: "attachment",
    required: false,
    unique: false,
  });
  description.operations
    .find((operation) => operation.operationId === read)!
    .fieldIds.push(attachment);
  const readFile = vi.fn();
  const invoke = vi.fn(async () => ({
    result: {
      rows: [{ id: 1, version: 2, values: { [name]: "Alice", [attachment]: fileId } }],
      nextCursor: null,
    },
  }));
  setup({ dataset: description, invoke, readFile, copy: { offline: true, savedAtMs: 1 } });
  expect(
    within(await screen.findByRole("grid")).getByText("File available when online"),
  ).toBeTruthy();
  expect(screen.queryByText(fileId)).toBeNull();
  expect(within(openPanel()).getByText("File available when online")).toBeTruthy();
  expect(readFile).not.toHaveBeenCalled();
});

describe("a Data Collection's table", () => {
  it("only offers an empty filter for optional fields", async () => {
    const description = dataset();
    const site = id(95);
    description.tables[0]!.fields.push({
      fieldId: site,
      name: "Site",
      type: "url",
      required: false,
      unique: false,
    });
    description.operations[0]!.fieldIds.push(site);
    const { invoke } = setup({ dataset: description });
    await screen.findByText("Alice");
    invoke.mockImplementation(async (request) => {
      const first = (request.input as { filters?: { fieldId: string; value: unknown }[] })
        .filters?.[0];
      return {
        result:
          first?.fieldId === amount && first.value === null
            ? { rows: [], nextCursor: null }
            : page(),
      };
    });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    const form = within(screen.getByRole("dialog", { name: "Filter records" }));
    const apply = form.getByRole<HTMLButtonElement>("button", { name: "Apply filter" });
    expect(apply.disabled).toBe(true);
    fireEvent.submit(apply.form!);
    expect(screen.getByText("Alice")).toBeTruthy();
    const field = form.getByLabelText("Filter field");
    fireEvent.change(field, { target: { value: status } });
    expect(form.queryByRole("option", { name: "Empty" })).toBeNull();
    expect(apply.disabled).toBe(true);
    fireEvent.change(form.getByLabelText("Filter value"), { target: { value: "New" } });
    expect(apply.disabled).toBe(false);
    fireEvent.change(field, { target: { value: site } });
    fireEvent.change(form.getByLabelText("Filter value"), {
      target: { value: "https:example.com" },
    });
    expect(form.getByText("Enter a web address.")).toBeTruthy();
    expect(apply.disabled).toBe(true);
    fireEvent.change(form.getByLabelText("Filter value"), {
      target: { value: "https://example.com" },
    });
    expect(apply.disabled).toBe(false);
    fireEvent.change(field, { target: { value: amount } });
    fireEvent.click(apply);
    await screen.findByText(/No matching records/);
    expect(screen.getByRole("button", { name: "Remove Amount is empty" })).toBeTruthy();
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

  it("edits the chosen filter when a saved view uses a field twice", async () => {
    setup({
      activeView: {
        viewId: id(85),
        name: "Review amounts",
        kind: "table",
        search: "",
        filters: [
          { fieldId: amount, value: 5 },
          { fieldId: amount, value: 7 },
        ],
        sort: null,
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit filter Amount is 7" }));
    const value = screen.getByLabelText("Filter value") as HTMLInputElement;
    expect(value.value).toBe("7");
    fireEvent.change(value, { target: { value: "9" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    await screen.findByRole("button", { name: "Edit filter Amount is 9" });
    expect(screen.getByRole("button", { name: "Edit filter Amount is 5" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit filter Amount is 7" })).toBeNull();
  });

  it("remembers a personal column order across a reopen and can restore the original layout", async () => {
    const columnNames = () =>
      within(grid())
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
        .filter(Boolean);
    async function choose(header: string, command: string) {
      fireEvent.click(screen.getByRole("button", { name: "Options for " + header }));
      fireEvent.click(await screen.findByRole("menuitem", { name: command, hidden: true }));
    }
    const { unmount } = setup();
    await screen.findByText("Alice");
    await choose("Status", "Move to first column");
    expect(columnNames().slice(0, 3)).toEqual(["Status", "Name", "Amount"]);
    expect(cell("Name").textContent).toContain("Alice");
    unmount();
    const elsewhere = setup({ workspaceId: "workspace-B" });
    await screen.findByText("Alice");
    expect(columnNames().slice(0, 3)).toEqual(["Name", "Amount", "Status"]);
    elsewhere.unmount();
    setup();
    await screen.findByText("Alice");
    expect(columnNames().slice(0, 3)).toEqual(["Status", "Name", "Amount"]);
    await choose("Name", "Reset column layout");
    expect(columnNames().slice(0, 3)).toEqual(["Name", "Amount", "Status"]);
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

  it("tells the owner a table without a read has no table view, and anyone else to ask for access", () => {
    const actionsOnly = {
      ...dataset(),
      operations: dataset().operations.filter((operation) => operation.kind !== "read"),
    };
    const owner = setup({ owner: true, dataset: actionsOnly });
    screen.getByText(
      /This table has no table view yet\. Ask the agent that built this Collection to add a read operation for it\./,
    );
    expect(screen.queryByText(/Ask its owner for access/)).toBeNull();
    expect(owner.invoke).not.toHaveBeenCalled();
    cleanup();
    setup({ dataset: actionsOnly });
    screen.getByText("This Collection is unavailable. Ask its owner for access.");
    cleanup();
    setup({ owner: true, tableId: id(99) });
    screen.getByText("This Collection is unavailable. Ask its owner for access.");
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
    expect(document.activeElement).toBe(grid());
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(
      (screen.getAllByRole("button", { name: "New record" })[0] as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("sends a record's changes in the order made, and the second with the version the first's receipt reports", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
      request.operationId === read
        ? Promise.resolve({ result: page() })
        : sent(invoke, edit).length === 1
          ? first.promise
          : Promise.resolve({ result: receipt(4) }),
    );
    setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    type("Amount", "9");
    expect(sent(invoke, edit)).toHaveLength(1);
    expect([mark("Name"), mark("Amount")]).toEqual(["pending", "pending"]);
    const reads = sent(invoke, read).length;
    await act(async () => first.resolve({ result: receipt(7) }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit).map((request) => request.input)).toEqual([
      { id: 1, expectedVersion: 2, values: { [name]: "Alicia" } },
      { id: 1, expectedVersion: 7, values: { [amount]: 9 } },
    ]);
    expect(
      invoke.mock.calls.findIndex(
        ([request]) =>
          request.operationId === edit && request.input !== sent(invoke, edit)[0]!.input,
      ),
    ).toBe(reads + 1);
    await waitFor(() => expect([mark("Name"), mark("Amount")]).toEqual([null, null]));
    expect(sent(invoke, read)).toHaveLength(reads + 1);
  });

  it("keeps a change dohc could not confirm on its cell with Try again, holds that record's later changes, and lets another record's go", async () => {
    let fail = true;
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (request.operationId === read) return { result: twoRecords() };
        if (fail && (request.input as { id: number }).id === 1)
          throw new Error("Connection ended after commit");
        return { result: receipt(9, (request.input as { id: number }).id) };
      },
    );
    const { onError } = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    await waitFor(() => expect(mark("Name")).toBe("unconfirmed"));
    expect(cell("Name").textContent).toContain("Alicia");
    expect(why("Name")).toBe("dohc could not confirm this change.");
    expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      "dohc could not confirm this change.",
      expect.objectContaining({ message: "Connection ended after commit" }),
      expect.any(Function),
      expect.any(String),
    );

    type("Amount", "9");
    expect(mark("Amount")).toBe("waiting");
    expect(why("Amount")).toBe("Waiting for an earlier change to this record");
    expect(cell("Amount").textContent).toContain("9");
    expect(
      (screen.getAllByRole("button", { name: "New record" })[0] as HTMLButtonElement).disabled,
    ).toBe(false);
    type("Name", "Beatrice", 1);
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toEqual({
      id: 2,
      expectedVersion: 4,
      values: { [name]: "Beatrice" },
    });
    expect(mark("Amount")).toBe("waiting");

    fail = false;
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(4));
    const writes = sent(invoke, edit);
    expect(writes[2]).toEqual(writes[0]);
    expect(writes[3]!.input).toEqual({ id: 1, expectedVersion: 9, values: { [amount]: 9 } });
    await act(async () => onError.mock.calls[0]![2]!());
    expect(sent(invoke, edit)).toHaveLength(4);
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
    type("Name", "Alicia");
    await waitFor(() => expect(mark("Name")).toBe("refused"));
    expect(why("Name")).toBe(
      "The Collection refused this change. This record changed. Refresh the table.",
    );
    expect(cell("Name").textContent).toContain("Alice");
    expect(cell("Name").textContent).not.toContain("Alicia");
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

  it("refuses a change not yet sent when the Collection goes offline, shows the true value with why, and keeps nothing to send later", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
      request.operationId === read
        ? Promise.resolve({ result: twoRecords() })
        : sent(invoke, edit).length === 1
          ? first.promise
          : Promise.resolve({ result: receipt(5, 2) }),
    );
    const { props, rerender, onError } = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    type("Name", "Beatrice", 1);
    expect(sent(invoke, edit)).toHaveLength(1);
    rerender(<TransactionalCollectionPage {...props} copy={{ offline: true, savedAtMs: 1 }} />);
    const offline =
      "dohc did not save this change. This Collection is read-only until it is back online.";
    expect(mark("Name", 1)).toBe("refused");
    expect(why("Name", 1)).toBe(offline);
    expect(cell("Name", 1).textContent).toContain("Bea");
    expect(cell("Name", 1).textContent).not.toContain("Beatrice");
    expect(onError).toHaveBeenCalledWith(offline, expect.any(Error), null);
    fireEvent.click(cell("Amount"));
    expect(editor()).toBeNull();
    // The change already sent still ends as the Collection answers.
    await act(async () => first.resolve({ result: receipt() }));
    rerender(<TransactionalCollectionPage {...props} copy={{ offline: false, savedAtMs: 2 }} />);
    await waitFor(() => expect(sent(invoke, read).length).toBeGreaterThan(1));
    expect(sent(invoke, edit)).toHaveLength(1);
  });

  it("keeps changes not sent or not confirmed when its page closes and opens again", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    let fail = true;
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (request.operationId === read) return Promise.resolve({ result: twoRecords() });
      if ((request.input as { id: number }).id === 2) return first.promise;
      return fail
        ? Promise.reject(new Error("Lost reply"))
        : Promise.resolve({ result: receipt() });
    });
    const view = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Beatrice", 1);
    type("Name", "Alicia");
    expect(sent(invoke, edit)).toHaveLength(1);
    view.unmount();
    render(<TransactionalCollectionPage {...view.props} />);
    await screen.findByText("Alicia");
    expect(cell("Name", 1).textContent).toContain("Beatrice");
    expect([mark("Name", 1), mark("Name")]).toEqual(["pending", "pending"]);
    expect(cell("Name").textContent).toContain("Alicia");
    // The request in flight ended in the open page, which shows it, so no notice says it saved.
    await act(async () => first.resolve({ result: receipt(5, 2) }));
    await waitFor(() => expect(mark("Name")).toBe("unconfirmed"));
    expect(view.onNotice).not.toHaveBeenCalled();
    expect(sent(invoke, edit)[1]!.input).toEqual({
      id: 1,
      expectedVersion: 2,
      values: { [name]: "Alicia" },
    });

    cleanup();
    render(<TransactionalCollectionPage {...view.props} />);
    await screen.findByText("Bea");
    expect(mark("Name")).toBe("unconfirmed");
    expect(cell("Name").textContent).toContain("Alicia");
    fail = false;
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(3));
    expect(sent(invoke, edit)[2]).toEqual(sent(invoke, edit)[1]);
    await waitFor(() => expect(mark("Name")).toBeNull());
  });

  it("reports a completed old change to its own workspace, and shows nothing of it in the next one", async () => {
    const pending = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke) =>
      request.operationId === read
        ? Promise.resolve({ result: page(request.workspaceId) })
        : pending.promise,
    );
    const { props, rerender, onNotice, onError } = setup({ invoke });
    await screen.findByText("workspace-A");
    type("Name", "changed");
    const nextNotice = vi.fn();
    openCollectionChangeShell("workspace-B", { onError: vi.fn(), onNotice: nextNotice });
    rerender(<TransactionalCollectionPage {...props} workspaceId="workspace-B" />);
    await screen.findByText("workspace-B");
    expect(mark("Name")).toBeNull();
    await act(async () => {
      pending.resolve({ result: { id: 1, version: 3, priorValues: { [name]: "workspace-A" } } });
    });
    expect(onNotice).toHaveBeenCalledWith("Saved the edit in People");
    expect(nextNotice).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull();
    expect(cell("Name").textContent).toBe("workspace-B");
    expect(sent(invoke, read)).toHaveLength(2);
  });

  it("reverses the last edit from its receipt's prior values and version", async () => {
    const { invoke } = setup();
    await screen.findByText("Alice");
    type("Name", "Alicia");
    fireEvent.click(await screen.findByRole("button", { name: "Undo last edit" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { [name]: "Alice" },
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull(),
    );
  });
  it.each([
    ["Ctrl+Z", (target: HTMLElement) => !fireEvent.keyDown(target, { key: "z", ctrlKey: true })],
    [
      "Edit > Undo",
      (target: HTMLElement) => {
        const event = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
        act(() => void target.dispatchEvent(event));
        return event.defaultPrevented;
      },
    ],
  ] as const)(
    "reverses the last edit with %s among the records, while Undo last edit is offered",
    async (_how, undo) => {
      const { invoke } = setup();
      await screen.findByText("Alice");
      expect(undo(grid())).toBe(false);
      type("Name", "Alicia");
      await screen.findByRole("button", { name: "Undo last edit" });
      expect(undo(cell("Name"))).toBe(true);
      await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
      expect(sent(invoke, edit)[1]!.input).toEqual({
        id: 1,
        expectedVersion: 3,
        values: { [name]: "Alice" },
      });
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Undo last edit" })).toBeNull(),
      );
      expect(undo(grid())).toBe(false);
      expect(sent(invoke, edit)).toHaveLength(2);
    },
  );
});

describe("a Data Collection's record panel and forms", () => {
  it("shows short text records on a narrow canvas and keeps the table when expanded", async () => {
    const data = dataset();
    data.operations[0].fieldIds = [name, secret];
    const placementView = {
      compact: true,
      value: {
        viewId: "card",
        name: "People",
        kind: "table" as const,
        search: "",
        filters: [],
        sort: null,
      },
      change: vi.fn(),
    };
    const view = setup({
      dataset: data,
      datasetPath: "People/dataset.json",
      owner: true,
      placementView,
    });
    await screen.findByRole("button", { name: "Open Alice" });
    expect(screen.queryByRole("button", { name: "Ask about Alice" })).toBeNull();
    expect(screen.queryByRole("grid")).toBeNull();
    view.rerender(
      <TransactionalCollectionPage
        {...view.props}
        placementView={{ ...placementView, compact: false }}
      />,
    );
    await screen.findByRole("grid");
    expect(cell("Name").textContent).toBe("Alice");
    view.rerender(<TransactionalCollectionPage {...view.props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Alice" }));
    expect(
      (await screen.findByTestId("collection-record-panel")).getAttribute("aria-label"),
    ).toContain("Alice");
  });

  it("follows the open record and returns the keyboard to its row after stepping through the panel", async () => {
    setup({
      invoke: async () => ({ result: twoRecords() }),
    });
    await screen.findByText("Alice");
    openPanel();
    expect(cell("Name").hasAttribute("data-active")).toBe(true);
    expect(
      (within(panel()).getByRole("button", { name: "Previous record" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(within(panel()).getByRole("button", { name: "Next record" }));
    expect(within(panel()).getByRole("heading").textContent).toBe("Bea");
    expect(cell("Name", 1).hasAttribute("data-active")).toBe(true);
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(document.activeElement).toBe(grid());
    expect(grid().querySelector("[data-active]")?.textContent).toContain("Bea");
  });
  it("saves a name being typed on its own record when a press on another record takes the panel, and keeps one unsent when the panel goes with no press", async () => {
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => ({
        result: request.operationId === read ? twoRecords() : receipt(),
      }),
    );
    const { props, rerender } = setup({ invoke });
    await screen.findByText("Alice");
    openPanel();
    typeName("Alicia");
    fireEvent.blur(within(panel()).getByRole("textbox", { name: "Name" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Bea" }));
    expect(within(panel()).getByRole("heading").textContent).toBe("Bea");
    await waitFor(() =>
      expect(sent(invoke, edit).map((request) => request.input)).toEqual([
        { id: 1, expectedVersion: 2, values: { [name]: "Alicia" } },
      ]),
    );
    typeName("Beatrice");
    // The ⚡ panel takes the record's place. No press landed away from the name, so nothing saved it.
    rerender(
      <TransactionalCollectionPage
        {...props}
        automations={{ open: true, count: 1, onToggle: vi.fn(), close: vi.fn() }}
        panel={() => <aside aria-label="Automations" />}
      />,
    );
    expect(
      screen.getAllByRole("complementary").map((side) => side.getAttribute("aria-label")),
    ).toEqual(["Automations"]);
    expect([mark("Name", 1), why("Name", 1)]).toEqual(["refused", LEFT_OPEN]);
    expect(cell("Name", 1).textContent).toContain("Beatrice");
    expect(sent(invoke, edit)).toHaveLength(1);
  });

  it("reverses an edit made in the record panel with Edit > Undo from the panel", async () => {
    const { invoke } = setup();
    await screen.findByText("Alice");
    openPanel();
    typeName("Alicia");
    fireEvent.blur(within(panel()).getByRole("textbox", { name: "Name" }));
    await screen.findByRole("button", { name: "Undo last edit" });
    const menu = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
    act(() => void within(panel()).getByRole("heading").dispatchEvent(menu));
    expect(menu.defaultPrevented).toBe(true);
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect((sent(invoke, edit)[1]!.input as { values: unknown }).values).toEqual({
      [name]: "Alice",
    });
  });

  describe("a record that is not among the table's", () => {
    const keyed = () => {
      const description = dataset();
      description.tables[0]!.primaryKeyFieldId = name;
      return description;
    };
    const bea: AppBackendJson = {
      rows: [{ id: 2, version: 4, values: { [name]: "Bea", [amount]: 7, [status]: "New" } }],
      nextCursor: null,
    };
    const byKey = (request: TransactionalInvoke) =>
      (request.input as { filters?: unknown[] }).filters !== undefined;

    it("ignores a by-key answer that comes after the panel shows another record, after it closed, and after the page left for another workspace, Collection or table", async () => {
      const answers: Array<ReturnType<typeof deferred<{ result: AppBackendJson }>>> = [];
      const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (!byKey(request)) return Promise.resolve({ result: page() });
        answers.push(deferred<{ result: AppBackendJson }>());
        return answers.at(-1)!.promise;
      });
      const view = setup({ dataset: keyed(), invoke, initialOpenRecord: "2" });
      await screen.findByText("Alice");
      await waitFor(() => expect(answers).toHaveLength(1));
      openPanel();
      expect(screen.getByRole("complementary", { name: "Alice" })).toBeTruthy();
      await act(async () => answers[0]!.resolve({ result: bea }));
      expect(screen.getByRole("complementary", { name: "Alice" })).toBeTruthy();
      expect(screen.queryByText("Bea")).toBeNull();
      view.unmount();
      resetKeptCollectionEditsForTests();
      const closed = setup({ dataset: keyed(), invoke, initialOpenRecord: "2" });
      await screen.findByText("Alice");
      await waitFor(() => expect(answers).toHaveLength(2));
      fireEvent.click(within(panel()).getByRole("button", { name: "Close record" }));
      await act(async () => answers[1]!.resolve({ result: bea }));
      expect(screen.queryByRole("complementary")).toBeNull();
      closed.unmount();
      resetKeptCollectionEditsForTests();
      const elsewhere: Array<Partial<React.ComponentProps<typeof TransactionalCollectionPage>>> = [
        { workspaceId: "workspace-B" },
        { dataset: { ...keyed(), datasetId: id(77) } },
        { tableId: id(78) },
      ];
      for (const [index, other] of elsewhere.entries()) {
        const left = setup({ dataset: keyed(), invoke, initialOpenRecord: "2" });
        await screen.findByRole("complementary", { name: "Record" });
        await waitFor(() => expect(answers).toHaveLength(3 + index));
        left.rerender(
          <TransactionalCollectionPage {...left.props} {...other} initialOpenRecord={null} />,
        );
        await act(async () => answers[2 + index]!.resolve({ result: bea }));
        expect(screen.queryByRole("complementary")).toBeNull();
        expect(screen.queryByText("Bea")).toBeNull();
        left.unmount();
        resetKeptCollectionEditsForTests();
      }
    });
  });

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
  it.each([
    [
      "with the server out of reach",
      {},
      "Offline copy, read-only until sync.example.test is reachable",
      "Offline copy, read-only",
    ],
  ])(
    "shows saved records %s with no way to change them, and refreshes the copy",
    async (_kind, why, line, footer) => {
      const onRefresh = vi.fn();
      const { invoke } = setup({
        copy: { offline: true, savedAtMs: 1_700_000_000_000, host: "sync.example.test", ...why },
        onRefresh,
        confirmDelete: async () => true,
      });
      await screen.findByText("Alice");
      expect(screen.getByRole("status").textContent).toBe(
        `${line}. Saved ${new Date(1_700_000_000_000).toLocaleString()}`,
      );
      expect(screen.queryByRole("button", { name: "New record" })).toBeNull();
      for (const field of ["Name", "Amount", "Status"]) {
        fireEvent.click(cell(field));
        for (const key of ["Enter", "x", "Delete"]) press(key);
        expect(editor()).toBeNull();
      }
      const record = openPanel();
      expect(within(record).queryByRole("button", { name: "Record actions" })).toBeNull();
      expect(within(within(record).getByRole("heading")).queryByRole("button")).toBeNull();
      for (const field of ["Amount", "Status"])
        expect(within(property(field)).queryByRole("button")).toBeNull();
      expect(within(record).getByText(footer)).toBeTruthy();
      fireEvent.click(within(record).getByRole("button", { name: "Close record" }));
      fireEvent.click(command("Refresh"));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledOnce();
    },
  );

  it("starts a new row from the table's last row, saves it with one create on Enter, and starts the next row", async () => {
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => ({
        result:
          request.operationId === read ? { rows: [], nextCursor: null } : { id: 1, version: 1 },
      }),
    );
    setup({ invoke });
    const table = await screen.findByRole("grid");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => header.textContent),
    ).toEqual(["", "Name", "Amount", "Status"]);
    expect(screen.queryByText(/on this page/)).toBeNull();
    const add = screen.getByTestId("collection-new-record");
    add.focus();
    fireEvent.click(add);
    expect(newRow()).not.toBeNull();
    expect(document.activeElement).toBe(cellEditor());
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.keyDown(cellEditor(), { key: "Escape" });
    expect(newRow()).not.toBeNull();
    fireEvent.keyDown(table, { key: "Escape" });
    expect(newRow()).toBeNull();
    expect(sent(invoke, create)).toHaveLength(0);

    typeNewRow("Bob");
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
    expect(sent(invoke, create)[0]!.input).toEqual({
      values: { [name]: "Bob", [amount]: null, [status]: "New" },
    });
    await waitFor(() => expect(sent(invoke, read)).toHaveLength(2));
    await waitFor(() => expect(newRow()?.textContent).toBe("New"));
    expect(document.activeElement).toBe(cellEditor());
    expect(sent(invoke, create)).toHaveLength(1);
  });

  it("lists a new row's create that dohc could not confirm, with Try again and Discard, and sends the exact request again", async () => {
    let writes = 0;
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (request.operationId === read) return { result: page() };
        if (++writes === 1) throw Error("Lost reply");
        return { result: { id: 1, version: 3 } };
      },
    );
    const result = setup({ invoke });
    await screen.findByText("Alice");
    typeNewRow("Bob");
    const list = within(await screen.findByRole("group", { name: "Changes dohc did not confirm" }));
    expect(list.getByText("dohc could not confirm the new record.")).toBeTruthy();
    expect(list.getByRole("button", { name: "Discard" })).toBeTruthy();
    expectFreshRow();
    fireEvent.click(list.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(2));
    const changes = sent(invoke, create);
    expect(changes[1]).toEqual(changes[0]);
    await waitFor(() => expect(strip()).toBeNull());
    await waitFor(() => expect(sent(invoke, read)).toHaveLength(2));
    expect(result.onNotice).not.toHaveBeenCalled();
  });

  it("leaves a vector out of a new record's panel", async () => {
    const description = dataset();
    const file = description.tables[0]!.fields.find((field) => field.fieldId === amount)!;
    file.type = "attachment";
    file.required = true;
    description.tables[0]!.fields.push({
      fieldId: id(40),
      name: "Embedding",
      type: "vector",
      dimensions: 3,
      required: false,
      unique: false,
    });
    description.operations
      .find((operation) => operation.operationId === create)!
      .fieldIds.push(id(40));
    setup({ dataset: description, uploadFile: vi.fn() });
    await screen.findByText("Alice");
    fireEvent.click(screen.getAllByRole("button", { name: "New record" })[0]!);
    expect(draftField("Amount")).toBeTruthy();
    expect(within(draftPanel()).queryByRole("group", { name: "Embedding" })).toBeNull();
  });

  it("aborts a pending upload for a new record before switching workspaces", async () => {
    const description = dataset();
    const file = description.tables[0]!.fields.find((field) => field.fieldId === amount)!;
    file.type = "attachment";
    file.required = true;
    const pendingUpload = deferred<import("@dohc/security-contract/app-backend").AppBackendFile>();
    const uploadFile = vi.fn<
      NonNullable<React.ComponentProps<typeof TransactionalCollectionPage>["uploadFile"]>
    >(() => pendingUpload.promise);
    const result = setup({ dataset: description, uploadFile });
    await screen.findByText("Alice");
    fireEvent.click(screen.getAllByRole("button", { name: "New record" })[0]!);
    fireEvent.click(within(draftField("Amount")).getByRole("button", { name: "Add Amount" }));
    fireEvent.change(
      within(draftField("Amount").querySelector<HTMLElement>("[data-cell-editor]")!).getByLabelText(
        "Amount",
      ),
      { target: { files: [new File(["abc"], "receipt.txt")] } },
    );
    result.rerender(<TransactionalCollectionPage {...result.props} workspaceId="workspace-b" />);
    expect(uploadFile.mock.calls[0]![1].aborted).toBe(true);
    await act(async () => pendingUpload.reject(new Error("Old workspace")));
    expect(result.onError).not.toHaveBeenCalled();
    await screen.findByText("Alice");
    expect(screen.queryByText("Uploading…")).toBeNull();
  });
});

describe("a Data Collection's reads", () => {
  it("shows a reopen wait in the page, says when it ends, and loads the records from its Try again", async () => {
    const waiting = new Error(
      "Error invoking remote method 'desktop:dataset': DatasetReopenWaitError [dataset_reopen_wait] [retryAfterMs=5000]: This Collection is waiting to reopen. Try again in 5 seconds.",
    );
    const answer = deferred<{ result: AppBackendJson }>();
    const invoke = vi
      .fn<(request: TransactionalInvoke) => Promise<{ result: AppBackendJson }>>()
      .mockRejectedValueOnce(waiting)
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue({ result: page() });
    const onSettled = vi.fn();
    const identity = `collection-load:${id(1)}:${id(2)}`;
    // Only the page's timers are fake; Testing Library's async helpers need real ones, so this test uses act alone.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let retryFromToast: () => void;
    try {
      const { onError } = setup({ invoke, onSettled });
      await act(async () => {});
      const region = screen.getByRole("region", { name: "People" });
      expect(
        within(region).getByText("This Collection is waiting to reopen. Try again in 5 seconds."),
      ).toBeTruthy();
      expect(onError).toHaveBeenCalledWith(
        "dohc could not load People.",
        waiting,
        expect.any(Function),
        identity,
      );
      expect(
        screen.getAllByRole<HTMLButtonElement>("button", { name: "New record" })[0]!.disabled,
      ).toBe(true);
      retryFromToast = onError.mock.calls[0]![2]!;
      await act(() => vi.advanceTimersByTimeAsync(4999));
      expect(
        within(region).getByText("This Collection is waiting to reopen. Try again in 5 seconds."),
      ).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(within(region).getByText("Ready to try again.")).toBeTruthy();
      fireEvent.click(within(region).getByRole("button", { name: "Try again" }));
      expect(within(region).queryByText("Ready to try again.")).toBeNull();
      expect(within(region).getByText("Loading records…")).toBeTruthy();
      expect(onSettled).not.toHaveBeenCalled();
      await act(async () => answer.resolve({ result: page() }));
      expect(within(region).getByText("Alice")).toBeTruthy();
      expect(within(region).queryByRole("button", { name: "Try again" })).toBeNull();
      expect(onSettled).toHaveBeenCalledWith(identity);
      expect(
        screen.getAllByRole<HTMLButtonElement>("button", { name: "New record" })[0]!.disabled,
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(invoke).toHaveBeenCalledTimes(2);
    act(() => retryFromToast());
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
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

  it("ignores a pending read when the workspace changes", async () => {
    const pending = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke) =>
      request.workspaceId === "workspace-A"
        ? pending.promise
        : Promise.resolve({ result: page("Workspace B") }),
    );
    const { props, rerender } = setup({ invoke });
    rerender(<TransactionalCollectionPage {...props} workspaceId="workspace-B" />);
    await screen.findByText("Workspace B");
    await act(async () => {
      pending.resolve({ result: page("Workspace A") });
    });
    expect(screen.queryByText("Workspace A")).toBeNull();
  });
});

describe("when the Collection's fields change", () => {
  const revised = (
    revision: number,
    change: (next: TransactionalDatasetDescription) => void = () => undefined,
  ) => {
    const next = dataset();
    next.revision = revision;
    next.revisionSha256 = String(revision % 10).repeat(64);
    change(next);
    return next;
  };
  const field = (description: TransactionalDatasetDescription, fieldId: string) =>
    description.tables[0]!.fields.find((entry) => entry.fieldId === fieldId)!;
  const operation = (description: TransactionalDatasetDescription, operationId: string) =>
    description.operations.find((entry) => entry.operationId === operationId)!;
  const retype =
    (fieldId: string, type: "text" | "number") => (next: TransactionalDatasetDescription) => {
      field(next, fieldId).type = type;
    };
  const reads = (invoke: Invoke) => sent(invoke, read);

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
    result.rerender(
      <TransactionalCollectionPage
        {...result.props}
        dataset={revised(2, retype(name, "number"))}
      />,
    );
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
    await waitFor(() => expect(reads(invoke).at(-1)!.revision).toBe(2));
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
    operation(readOnly, edit).fieldIds = [amount];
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

  it("sends no second create for a new row dohc could not confirm once the rules change: not on Enter, and not on close", async () => {
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (request.operationId === read) return { result: page() };
        throw new Error("Lost reply");
      },
    );
    const result = setup({ invoke });
    await screen.findByText("Alice");
    typeNewRow("Bob");
    expect(
      within(await screen.findByRole("group", { name: "Changes dohc did not confirm" })).getByRole(
        "button",
        { name: "Try again" },
      ),
    ).toBeTruthy();
    // The first try may have run. The rules change, so its request can never be confirmed, and the queue lets it go.
    result.rerender(<TransactionalCollectionPage {...result.props} dataset={revised(2)} />);
    await waitFor(() =>
      expect(within(strip()!).queryByRole("button", { name: "Try again" })).toBeNull(),
    );
    const list = within(strip()!);
    expect(list.getByLabelText<HTMLInputElement>("New record").value).toBe(
      "Name: Bob, Status: New",
    );
    expect(list.getByRole("alert").textContent).toBe(
      "The Collection's rules changed before dohc confirmed this change. Check the record, then make the change again.",
    );
    expect(newRowCells()[0]!.textContent).toBe("");
    fireEvent.keyDown(grid(), { key: "Enter" });
    result.unmount();
    await Promise.resolve();
    expect(sent(invoke, create)).toHaveLength(1);
  });

  it("pauses an open cell editor with what it holds while the Collection is offline, and saves it once it is back", async () => {
    const result = setup();
    await screen.findByText("Alice");
    fireEvent.click(cell("Name"));
    press("F2");
    const input = editorInput();
    fireEvent.change(input, { target: { value: "Alicia" } });
    result.rerender(
      <TransactionalCollectionPage {...result.props} copy={{ offline: true, savedAtMs: 1 }} />,
    );
    expect(editorInput()).toBe(input);
    expect([input.value, input.matches(":disabled")]).toEqual(["Alicia", true]);
    fireEvent.blur(input);
    expect(sent(result.invoke, edit)).toHaveLength(0);
    result.rerender(
      <TransactionalCollectionPage {...result.props} copy={{ offline: false, savedAtMs: 2 }} />,
    );
    expect(editorInput()).toBe(input);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sent(result.invoke, edit)).toHaveLength(1));
    expect(sent(result.invoke, edit)[0]!.input).toEqual({
      id: 1,
      expectedVersion: 2,
      values: { [name]: "Alicia" },
    });
  });
});

function tableIn(root: HTMLElement) {
  const table = () => within(root).getByRole("grid");
  const at = (field: string, row = 0): HTMLElement => {
    const column = within(table())
      .getAllByRole("columnheader")
      .findIndex((header) => header.textContent === field);
    const found =
      column < 0
        ? undefined
        : table().querySelectorAll<HTMLElement>(
            `[role="row"][data-index="${row}"] [role="gridcell"]`,
          )[column];
    if (!found) throw new Error(`no ${field} cell in row ${row}`);
    return found;
  };
  return {
    cell: at,
    mark: (field: string, row = 0) =>
      at(field, row).querySelector("[data-cell-status]")?.getAttribute("data-cell-status") ?? null,
    type(field: string, value: string, row = 0): void {
      fireEvent.click(at(field, row));
      fireEvent.keyDown(table(), { key: "F2" });
      const input = table().querySelector<HTMLInputElement>("[data-cell-editor] input")!;
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    },
  };
}
const strip = () => screen.queryByRole("group", { name: "Changes dohc did not confirm" });
const NOT_FINISHED = "This edit was still open, so dohc did not save it.";
const DISCARDED =
  "dohc could not confirm this change, and you discarded it. Check the record before you make the change again.";

describe("one queue for a table's changes", () => {
  it("sends the changes not sent yet after its page closes and never opens again", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
      request.operationId === read
        ? Promise.resolve({ result: page() })
        : sent(invoke, edit).length === 1
          ? first.promise
          : Promise.resolve({ result: receipt(4) }),
    );
    const view = setup({ invoke });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    type("Amount", "9");
    view.unmount();
    await act(async () => first.resolve({ result: receipt(3) }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { [amount]: 9 },
    });
    await waitFor(() =>
      expect(view.onNotice.mock.calls).toEqual([
        ["Saved the edit in People"],
        ["Saved the edit in People"],
      ]),
    );
    expect(sent(invoke, read)).toHaveLength(1);
  });

  it("gives two pages of a table that open together one queue, which keeps sending when one of them closes", async () => {
    const answers = [
      deferred<{ result: AppBackendJson }>(),
      deferred<{ result: AppBackendJson }>(),
    ];
    const invoke = vi.fn((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> =>
      request.operationId === read
        ? Promise.resolve({ result: page() })
        : answers[sent(invoke, edit).length - 1]!.promise,
    );
    const props = {
      workspaceId: "workspace-A",
      dataset: dataset(),
      tableId: id(2),
      invoke,
      onError: vi.fn(),
      onNotice: vi.fn(),
    };
    openCollectionChangeShell(props.workspaceId, props);
    admitCollectionChanges(props.workspaceId);
    const left = (
      <div key="left" data-testid="left">
        <TransactionalCollectionPage {...props} />
      </div>
    );
    const right = (
      <div key="right" data-testid="right">
        <TransactionalCollectionPage {...props} />
      </div>
    );
    const view = render(
      <>
        {left}
        {right}
      </>,
    );
    await waitFor(() => expect(screen.getAllByText("Alice")).toHaveLength(2));
    const a = tableIn(screen.getByTestId("left")),
      b = tableIn(screen.getByTestId("right"));
    a.type("Name", "Alicia");
    expect(b.mark("Name")).toBe("pending");
    b.type("Amount", "9");
    expect(a.mark("Amount")).toBe("pending");
    expect(sent(invoke, edit)).toHaveLength(1);
    view.rerender(<>{right}</>);
    await act(async () => answers[0]!.resolve({ result: receipt(3) }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    expect(sent(invoke, edit)[1]!.input).toEqual({
      id: 1,
      expectedVersion: 3,
      values: { [amount]: 9 },
    });
    await act(async () => answers[1]!.resolve({ result: receipt(4) }));
    await waitFor(() => expect([b.mark("Name"), b.mark("Amount")]).toEqual([null, null]));
    expect(props.onNotice).not.toHaveBeenCalled();
  });
});

describe("what a change that did not save leaves for the person", () => {
  it("keeps text typed in a cell and not saved when its page closes, shows it on its cell, and never sends it by itself", async () => {
    const view = setup();
    await screen.findByText("Alice");
    fireEvent.click(cell("Name"));
    press("F2");
    fireEvent.change(editorInput(), { target: { value: "Bob" } });
    view.unmount();
    render(<TransactionalCollectionPage {...view.props} />);
    await screen.findByText("Bob");
    expect(mark("Name")).toBe("refused");
    expect(why("Name")).toBe(NOT_FINISHED);
    expect(sent(view.invoke, edit)).toHaveLength(0);
    fireEvent.click(cell("Name"));
    press("F2");
    expect(editorInput().value).toBe("Bob");
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(view.invoke, edit)).toHaveLength(1));
    expect(sent(view.invoke, edit)[0]!.input).toEqual({
      id: 1,
      expectedVersion: 2,
      values: { [name]: "Bob" },
    });
  });

  it("discards a change dohc could not confirm after Try again fails, keeps what was typed, and sends the next change with the version a fresh read returns", async () => {
    let version = 2;
    const invoke = vi.fn(
      async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
        if (request.operationId === read)
          return {
            result: {
              rows: [{ id: 1, version, values: { [name]: "Alice", [amount]: 5, [status]: "New" } }],
              nextCursor: null,
            },
          };
        // The change to Name lands, and its answer never arrives.
        if (
          Object.hasOwn((request.input as { values: Record<string, AppBackendJson> }).values, name)
        ) {
          version = 5;
          throw new Error("Lost reply");
        }
        return { result: receipt(6) };
      },
    );
    const onSettled = vi.fn();
    const { onError } = setup({ invoke, onSettled });
    await screen.findByText("Alice");
    type("Name", "Alicia");
    await waitFor(() => expect(mark("Name")).toBe("unconfirmed"));
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(2));
    await waitFor(() => expect(mark("Name")).toBe("unconfirmed"));
    const reads = sent(invoke, read).length;
    fireEvent.click(within(cell("Name")).getByRole("button", { name: "Discard" }));
    expect(mark("Name")).toBe("refused");
    expect(why("Name")).toBe(DISCARDED);
    expect(cell("Name").textContent).toContain("Alicia");
    expect(onSettled).toHaveBeenCalledWith(onError.mock.calls[0]![3]);
    await act(async () => onError.mock.calls[0]![2]!());
    expect(sent(invoke, edit)).toHaveLength(2);
    type("Amount", "9");
    await waitFor(() => expect(sent(invoke, edit)).toHaveLength(3));
    expect(sent(invoke, read).length).toBeGreaterThan(reads);
    expect(sent(invoke, edit)[2]!.input).toEqual({
      id: 1,
      expectedVersion: 5,
      values: { [amount]: 9 },
    });
    expect(sent(invoke, edit)[2]!.idempotencyKey).not.toBe(sent(invoke, edit)[0]!.idempotencyKey);
  });

  it("keeps what a new row held in the list of unsaved changes when its table closes after the window showed another workspace", async () => {
    const view = setup();
    await screen.findByText("Alice");
    typeNewRow("Bob", "Tab");
    fireEvent.keyDown(grid(), { key: "a" });
    fireEvent.change(cellEditor(), { target: { value: "abc" } });
    // The window switches workspaces: this workspace's shell closes, and takes no notice.
    closeCollectionChangeShellsForTests();
    view.unmount();
    await Promise.resolve();
    expect(sent(view.invoke, create)).toHaveLength(0);
    expect(
      collectionWriteFailures().map((failure) => [
        failure.workspaceId,
        failure.collectionPath,
        failure.change.field,
        failure.change.value,
        failure.message,
      ]),
    ).toEqual([
      [
        "workspace-A",
        "People",
        "New record",
        { Name: "Bob", Status: "New", Amount: "abc" },
        "dohc did not create this record. Enter a value Amount can take. Copy what you typed before discarding it.",
      ],
    ]);
    expect(view.onError).not.toHaveBeenCalled();
  });

  it("does not discard an unsaved new-record draft when a same-table relation chip is clicked", async () => {
    clearTransactionalRecordFocus();
    const datasetWithCreate: TransactionalDatasetDescription = {
      datasetId: id(1),
      name: "Project Tracker",
      revision: 1,
      revisionSha256: "c".repeat(64),
      tables: [
        {
          tableId: id(2),
          name: "Tasks",
          primaryKeyFieldId: id(10),
          fields: [
            { fieldId: id(10), name: "ID", type: "number", required: true, unique: true },
            { fieldId: id(11), name: "Title", type: "text", required: true, unique: false },
            { fieldId: id(13), name: "Notes", type: "text", required: true, unique: false },
            {
              fieldId: id(12),
              name: "Parent",
              type: "relation",
              required: false,
              unique: false,
              relation: { datasetId: id(1), tableId: id(2), fieldId: id(10), many: false },
            },
          ],
        },
      ],
      operations: [
        {
          operationId: id(30),
          name: "listTasks",
          label: "List tasks",
          tableId: id(2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [id(10), id(11), id(12)],
        },
        {
          operationId: id(31),
          name: "createTask",
          label: "New record",
          tableId: id(2),
          kind: "create",
          access: "owner",
          readOnly: false,
          fieldIds: [id(11), id(13)],
        },
      ],
    };
    const invoke = vi.fn(async () => ({
      result: {
        rows: [
          { id: 1, version: 1, values: { [id(10)]: 1, [id(11)]: "Root", [id(12)]: null } },
          { id: 2, version: 1, values: { [id(10)]: 2, [id(11)]: "Child", [id(12)]: 1 } },
        ],
        nextCursor: null,
      },
    }));
    setup({ dataset: datasetWithCreate, invoke });
    await screen.findByText("Child");

    fireEvent.click(screen.getByRole("button", { name: "New record" }));
    const draftPanel = await screen.findByTestId("collection-record-panel");
    expect(draftPanel.getAttribute("aria-label")).toBe("New record");

    // Clicking a same-table relation chip in a saved row must not close the new-record draft.
    fireEvent.click(screen.getByRole("link", { name: "Open 1" }));
    expect(screen.getByTestId("collection-record-panel").getAttribute("aria-label")).toBe(
      "New record",
    );
  });

  it("refuses a narrower ID-only fallback read operation that omits displayed panel fields", async () => {
    clearTransactionalRecordFocus();
    clearRememberedFieldLookupsForTests();
    const narrowFallbackDataset: TransactionalDatasetDescription = {
      datasetId: id(1),
      name: "Notes",
      revision: 1,
      revisionSha256: "f".repeat(64),
      tables: [
        {
          tableId: id(2),
          name: "Notes",
          primaryKeyFieldId: id(10),
          fields: [
            { fieldId: id(10), name: "ID", type: "number", required: true, unique: true },
            { fieldId: id(11), name: "Name", type: "text", required: true, unique: false },
            { fieldId: id(12), name: "Notes", type: "text", required: false, unique: false },
          ],
        },
      ],
      operations: [
        {
          operationId: id(30),
          name: "listDisplay",
          label: "List display",
          tableId: id(2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [id(11), id(12)],
        },
        {
          operationId: id(31),
          name: "listIdsOnly",
          label: "List IDs only",
          tableId: id(2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [id(10)],
        },
      ],
    };
    const invoke = vi.fn(async (req: TransactionalInvoke) => {
      if (req.operationId === id(31)) {
        return {
          result: { rows: [{ id: 99, version: 1, values: { [id(10)]: 99 } }], nextCursor: null },
        };
      }
      return {
        result: {
          rows: [{ id: 1, version: 1, values: { [id(11)]: "Page note", [id(12)]: "Visible" } }],
          nextCursor: null,
        },
      };
    });

    render(
      <TransactionalCollectionPage
        workspaceId="workspace-narrow"
        dataset={narrowFallbackDataset}
        tableId={id(2)}
        datasetPath="Notes/dataset.json"
        initialOpenRecord="99"
        invoke={invoke}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("Page note");
    const panel = await screen.findByTestId("collection-record-panel");
    await waitFor(() =>
      expect(panel.textContent).toContain(
        "This record is no longer in this view. Close it, then search for it.",
      ),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      expect.objectContaining({ operationId: id(31) }),
      expect.anything(),
    );
  });

  it("lets owners edit, create, delete, and discard offline, keeps custom actions disabled, and syncs on reconnect", async () => {
    const saved = vi.fn();
    const invoke = vi.fn(async (req: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (req.operationId === read) return { result: twoRecords() };
      if (req.operationId === edit) return { result: { id: 1, version: 3 } };
      if (req.operationId === create) return { result: { id: 3, version: 1 } };
      return { result: { id: 2, version: 2 } };
    });
    const onCustomAction = vi.fn();
    const { props, rerender } = setup({
      owner: true,
      invoke,
      onCustomAction,
      confirmDelete: async () => true,
      copy: { offline: true, savedAtMs: 1_700_000_000_000, host: "sync.example.test" },
      offlineWrites: { writes: [], hostEpochMismatch: false, serverOnline: false },
      onSaveOfflineWrites: saved,
    });
    await screen.findByText("Alice");
    expect(screen.getByRole("status").textContent).toContain(
      "Offline — changes sync when sync.example.test is reachable",
    );
    // Custom actions stay hidden offline.
    expect(screen.queryByRole("button", { name: "Send reminder" })).toBeNull();

    // Owner can edit a cell offline; nothing is sent yet, and Discard is available on the queued edit.
    type("Name", "Alicia");
    expect(sent(invoke, edit)).toHaveLength(0);
    expect(mark("Name")).toBe("waiting");
    expect(screen.getByRole("status").textContent).toContain(
      "Offline — 1 change queued for sync.example.test",
    );
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
    expect(saved).toHaveBeenCalled();

    // Owner can queue a deletion offline from the record panel.
    const record = openPanel();
    fireEvent.click(within(record).getByRole("button", { name: "Record actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete record…" }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Offline — 2 changes queued for sync.example.test",
      ),
    );
    // Discard the queued edit; the queued deletion remains.
    fireEvent.click(screen.getAllByRole("button", { name: "Discard" })[0]!);
    expect(screen.getByRole("status").textContent).toContain(
      "Offline — 1 change queued for sync.example.test",
    );

    // Reconnect automatically drains the remaining queued deletion (and not the discarded edit).
    rerender(
      <TransactionalCollectionPage
        {...props}
        copy={{ offline: false, savedAtMs: 1_700_000_001_000, host: "sync.example.test" }}
      />,
    );
    await waitFor(() => expect(sent(invoke, remove)).toHaveLength(1));
    expect(sent(invoke, edit)).toHaveLength(0);
  });

  it("closes a waiting new-record panel and shows Discard when create hits an offline refusal", async () => {
    const invoke = vi.fn(async (req: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (req.operationId === read) return { result: twoRecords() };
      throw Object.assign(new Error("Offline"), {
        code: "operation_refused",
        refusal: { code: "offline", message: "Offline" },
      });
    });
    setup({
      owner: true,
      invoke,
      copy: { offline: false, savedAtMs: 1_700_000_000_000, host: "sync.example.test" },
      activeView: {
        viewId: "board",
        name: "Board",
        kind: "board",
        groupBy: status,
        search: "",
        filters: [],
        sort: null,
      },
    });
    const addButton = await screen.findByRole("button", { name: "New record" });
    fireEvent.click(addButton);
    const panel = await screen.findByTestId("collection-record-panel");
    fireEvent.click(within(property("Name")).getByRole("button"));
    fireEvent.change(within(panel).getByRole("textbox"), { target: { value: "OfflineRow" } });
    fireEvent.keyDown(within(panel).getByRole("textbox"), { key: "Enter" });
    fireEvent.click(within(panel).getByRole("button", { name: "Create record" }));
    await waitFor(() => expect(screen.queryByTestId("collection-record-panel")).toBeNull());
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
  });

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
