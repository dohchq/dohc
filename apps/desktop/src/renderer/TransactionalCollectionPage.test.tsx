// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { deferred } from "../testing/deferred";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import {
  collectionWriteFailures,
  resetCollectionFieldWritesForTests,
} from "./collections/recordFieldWrites";
import type { OfflineCollectionWritesRead } from "../ipc/offlineCollectionWritesContract";
import { handleOfflineWriteSessionChange } from "./transactionalWriteQueue";
import {
  hasKeptRecordDraft,
  resetKeptCollectionEditsForTests,
  TransactionalCollectionPage,
  type TransactionalDatasetDescription,
  type TransactionalInvoke,
} from "./TransactionalCollectionPage";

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

  const typeRow = async (text: string) => {
    fireEvent.click(screen.getByRole("button", { name: "New record" }));
    await waitFor(() => expect(editor()).not.toBeNull());
    fireEvent.change(editorInput(), { target: { value: text } });
  };
  const inputs = () => [...document.querySelectorAll("input")].map((input) => input.value);
  const noNewRecords = () => {
    const rules = dataset();
    return {
      ...rules,
      revision: 2,
      operations: rules.operations.filter(({ kind }) => kind !== "create"),
    };
  };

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

  it.each([true, false])(
    "takes back what was typed when another account signs in, with a page that settles its notices: %s",
    async (settles) => {
      handleOfflineWriteSessionChange("one");
      const left = new Map<string, string>();
      const report = vi.fn(
        (message: string, _error: unknown, _retry: unknown, identity?: string) => {
          if (identity) left.set(identity, message);
        },
      );
      const settle = (identity: string) => void left.delete(identity);
      const { props, rerender } = setup({
        ...onServer([]),
        onError: report,
        ...(settles ? { onSettled: settle } : {}),
      });
      openCollectionChangeShell("workspace-A", { onError: report, onSettled: settle });
      await screen.findByText("Alice");
      fireEvent.click(screen.getByRole("button", { name: "New record" }));
      await waitFor(() => expect(editor()).not.toBeNull());
      fireEvent.change(editorInput(), { target: { value: "Secret town" } });
      // New records are no longer allowed, so the page hands back what the row held.
      const rules = dataset();
      const operations = rules.operations.filter(({ kind }) => kind !== "create");
      rerender(
        <TransactionalCollectionPage {...props} dataset={{ ...rules, revision: 2, operations }} />,
      );
      await waitFor(() => expect([...left.values()].join()).toContain("Secret town"));
      act(() => handleOfflineWriteSessionChange("two"));
      expect([...left.values()].join()).not.toContain("Secret town");
    },
  );

  it("takes back what was typed though the shell it was said in closed first", async () => {
    handleOfflineWriteSessionChange("one");
    const left = new Map<string, string>();
    const { props, rerender } = setup(onServer([]));
    const close = openCollectionChangeShell("workspace-A", {
      onError: vi.fn(),
      onSettled: (identity) => void left.delete(identity),
    });
    const report = vi.fn((message: string, _error: unknown, _retry: unknown, identity?: string) => {
      if (identity) left.set(identity, message);
    });
    rerender(<TransactionalCollectionPage {...props} onError={report} />);
    await screen.findByText("Alice");
    await typeRow("Secret town");
    rerender(<TransactionalCollectionPage {...props} onError={report} dataset={noNewRecords()} />);
    await waitFor(() => expect([...left.values()].join()).toContain("Secret town"));
    close();
    act(() => handleOfflineWriteSessionChange("two"));
    expect([...left.values()]).toEqual([]);
  });

  it.each([
    ["Notices", true],
    ["the list of unsaved changes", false],
  ])(
    "takes back what the account before typed from %s once the list is found on a server",
    async (_, shell) => {
      handleOfflineWriteSessionChange("one");
      const left = new Map<string, string>();
      const report = vi.fn(
        (message: string, _error: unknown, _retry: unknown, identity?: string) => {
          if (identity) left.set(identity, message);
        },
      );
      const settle = (identity: string) => void left.delete(identity);
      const { props, rerender } = setup({ owner: true, onError: report, onSettled: settle });
      const close = openCollectionChangeShell("workspace-A", {
        onError: report,
        onSettled: settle,
      });
      const said = () => JSON.stringify([[...left.values()], collectionWriteFailures()]);
      await screen.findByText("Alice");
      await typeRow("Secret town");
      if (!shell) close();
      rerender(<TransactionalCollectionPage {...props} dataset={noNewRecords()} />);
      await waitFor(() => expect(said()).toContain("Secret town"));
      expect(left.size).toBe(shell ? 1 : 0);
      act(() => handleOfflineWriteSessionChange("two"));
      // On this computer alone, a list belongs to no account.
      expect(said()).toContain("Secret town");
      rerender(
        <TransactionalCollectionPage {...props} {...onServer([])} dataset={noNewRecords()} />,
      );
      await waitFor(() => expect(said()).not.toContain("Secret town"));
    },
  );

  it("stops showing what the account before typed once another page of the list finds it on a server", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, invoke, container } = setup({ owner: true });
    await screen.findByText("Alice");
    await typeRow("Secret town");
    act(() => handleOfflineWriteSessionChange("two"));
    expect(inputs()).toContain("Secret town");
    render(<TransactionalCollectionPage {...props} {...onServer([])} />);
    await waitFor(() => expect(inputs()).not.toContain("Secret town"));
    await within(container).findByText("Alice");
    expect(document.body.textContent).not.toContain("Secret town");
    expect(sent(invoke, create)).toHaveLength(0);
  });

  it.each([
    ["the first account", undefined],
    ["another account", "one"],
  ])(
    "hands back what is typed in a list that moved to a server after %s signed in",
    async (_, earlier) => {
      if (earlier) handleOfflineWriteSessionChange(earlier);
      const { props, rerender, onError } = setup({ owner: true });
      await screen.findByText("Alice");
      act(() => handleOfflineWriteSessionChange("two"));
      rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
      await screen.findByText("Alice");
      await typeRow("Porto");
      rerender(
        <TransactionalCollectionPage {...props} {...onServer([])} dataset={noNewRecords()} />,
      );
      await waitFor(() => expect(JSON.stringify(onError.mock.calls)).toContain("Porto"));
    },
  );

  // A create that needs a value the table can't show opens in the panel, not in a row.
  const panelled = () => {
    const rules = dataset();
    return {
      ...rules,
      tables: rules.tables.map((table) => ({
        ...table,
        fields: table.fields.map((field) =>
          field.fieldId === secret ? { ...field, required: true } : field,
        ),
      })),
      operations: rules.operations.map((entry) =>
        entry.kind === "create" ? { ...entry, fieldIds: [name, amount, status, secret] } : entry,
      ),
    };
  };
  const typeInPanel = async (text: string) => {
    fireEvent.click(screen.getByRole("button", { name: "New record" }));
    await screen.findByRole("complementary");
    fireEvent.click(panel().querySelector("[data-property-value]")!);
    const input = await waitFor(() => {
      const found = panel().querySelector<HTMLInputElement>("[data-cell-editor] input");
      expect(found).not.toBeNull();
      return found!;
    });
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
  };

  it("drops a draft the account before left in a list, once the list is found on a server", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, unmount } = setup({ owner: true, dataset: panelled() });
    await screen.findByText("Alice");
    await typeInPanel("Secret town");
    unmount();
    expect(hasKeptRecordDraft("workspace-A")).toBe(true);
    handleOfflineWriteSessionChange("two");
    const shown = render(<TransactionalCollectionPage {...props} />);
    // On this computer alone, a list belongs to no account.
    await waitFor(() => expect(document.body.textContent).toContain("Secret town"));
    shown.rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
    await screen.findByText("Alice");
    expect(document.body.textContent).not.toContain("Secret town");
    expect(inputs()).not.toContain("Secret town");
    shown.unmount();
    expect(hasKeptRecordDraft("workspace-A")).toBe(false);
  });

  it("sends nothing the account before typed once a list is found on a server", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, rerender, invoke, onError } = setup({ owner: true });
    await screen.findByText("Alice");
    await typeRow("Secret town");
    act(() => handleOfflineWriteSessionChange("two"));
    // What this computer kept for the account signed in now shows at once.
    rerender(
      <TransactionalCollectionPage {...props} {...onServer([kept(1, { uncertain: true })])} />,
    );
    await screen.findByText(/City 1/);
    expect(
      [...document.querySelectorAll("input")].some((input) => input.value === "Secret town"),
    ).toBe(false);
    expect(document.body.textContent).not.toContain("Secret town");
    expect(sent(invoke, create)).toHaveLength(0);
    expect(collectionWriteFailures()).toEqual([]);
    expect(JSON.stringify(onError.mock.calls)).not.toContain("Secret town");
  });

  /** The list is on a server by now, which main says of the first new row. The page asks for no other once it knows. */
  const movedAnswer = (invoke: ReturnType<typeof setup>["invoke"]) => {
    let told = false;
    invoke.mockImplementation(async (request: TransactionalInvoke) => {
      if (request.operationId !== create) return { result: page() };
      if (told) return { result: { id: 9, version: 1 } };
      told = true;
      throw Object.assign(new Error("moved"), {
        code: "operation_refused",
        refusal: { code: "moved", message: "moved" },
      });
    });
  };

  it("never sends a row typed before the switch as the next account's, in a list that had moved", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, rerender, invoke } = setup({ owner: true });
    await screen.findByText("Alice");
    movedAnswer(invoke);
    await typeRow("Secret town");
    act(() => handleOfflineWriteSessionChange("two"));
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
    rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
    await screen.findByText("Alice");
    await waitFor(() => expect(document.body.textContent).not.toContain("Secret town"));
    expect(sent(invoke, create)).toHaveLength(1);
  });

  it.each(["before it signs out", "while nobody is signed in", "after the next one signed in"])(
    "neither shows nor sends the first account's row to the next one, in a list that just moved, when it is entered %s",
    async (entered) => {
      handleOfflineWriteSessionChange("one");
      const { props, rerender, invoke, onError } = setup({ owner: true });
      await screen.findByText("Alice");
      movedAnswer(invoke);
      await typeRow("Secret town");
      const enter = async (at: string) => {
        if (at !== entered) return;
        fireEvent.keyDown(editorInput(), { key: "Enter" });
        // Main refuses it unsent, as the list is on a server by now.
        await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
      };
      await enter("before it signs out");
      act(() => handleOfflineWriteSessionChange(null));
      await enter("while nobody is signed in");
      act(() => handleOfflineWriteSessionChange("two"));
      await enter("after the next one signed in");
      const onSaveChanges = vi.fn(async () => ({ notKept: [], gone: [] }));
      rerender(
        <TransactionalCollectionPage {...props} {...onServer([])} onSaveChanges={onSaveChanges} />,
      );
      await screen.findByText("Alice");
      await waitFor(() => expect(document.body.textContent).not.toContain("Secret town"));
      expect(inputs()).not.toContain("Secret town");
      // The next account's page works, and its own row is the only one that goes or is kept.
      await typeRow("Porto");
      fireEvent.keyDown(editorInput(), { key: "Enter" });
      await waitFor(() => expect(sent(invoke, create)).toHaveLength(2));
      expect(JSON.stringify(sent(invoke, create)[1])).toContain("Porto");
      expect(JSON.stringify(onSaveChanges.mock.calls)).toContain("Porto");
      expect(JSON.stringify(onSaveChanges.mock.calls)).not.toContain("Secret town");
      expect(JSON.stringify(onError.mock.calls)).not.toContain("Secret town");
      expect(collectionWriteFailures()).toEqual([]);
    },
  );

  it("keeps the next account's own row in a list that moved, on a page the account before opened", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, rerender, invoke } = setup({ owner: true });
    await screen.findByText("Alice");
    movedAnswer(invoke);
    act(() => handleOfflineWriteSessionChange("two"));
    await typeRow("Porto");
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
    rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(2));
    expect(sent(invoke, create)[1]!.idempotencyKey).toBe(sent(invoke, create)[0]!.idempotencyKey);
  });

  /** The row just typed went to a list that had moved. It goes again under its own key once the page reads the list there. */
  const staysTheirs = async (
    { props, rerender, invoke }: Pick<ReturnType<typeof setup>, "props" | "rerender" | "invoke">,
    before = 0,
  ) => {
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(before + 1));
    rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(before + 2));
    const [first, again] = sent(invoke, create).slice(before);
    expect(JSON.stringify(first)).toContain("Porto");
    expect(again!.idempotencyKey).toBe(first!.idempotencyKey);
  };

  it("drops a draft the account before left, though the list was still loading as the next one signed in", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, unmount, invoke } = setup({ owner: true, dataset: panelled() });
    await screen.findByText("Alice");
    await typeInPanel("Secret town");
    unmount();
    const reads: Array<() => void> = [];
    invoke.mockImplementation(
      () => new Promise((resolve) => reads.push(() => resolve({ result: page() }))),
    );
    const shown = render(<TransactionalCollectionPage {...props} />);
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    act(() => handleOfflineWriteSessionChange(null));
    act(() => handleOfflineWriteSessionChange("two"));
    fireEvent.click(document.body);
    invoke.mockImplementation(async () => ({ result: page() }));
    await act(async () => reads.forEach((answer) => answer()));
    await waitFor(() => expect(document.body.textContent).toContain("Secret town"));
    shown.rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
    await screen.findByText("Alice");
    await waitFor(() => expect(document.body.textContent).not.toContain("Secret town"));
    expect(inputs()).not.toContain("Secret town");
    expect(sent(invoke, create)).toHaveLength(0);
    shown.unmount();
    expect(hasKeptRecordDraft("workspace-A")).toBe(false);
  });

  it("keeps the next account's own row after it cancels a draft the one before left", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, unmount, invoke } = setup({ owner: true, dataset: panelled() });
    await screen.findByText("Alice");
    await typeInPanel("Secret town");
    unmount();
    handleOfflineWriteSessionChange("two");
    const shown = render(<TransactionalCollectionPage {...props} />);
    await waitFor(() => expect(document.body.textContent).toContain("Secret town"));
    fireEvent.click(within(panel()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.body.textContent).not.toContain("Secret town"));
    // The rules now let the table make the record in a row.
    shown.rerender(<TransactionalCollectionPage {...props} dataset={dataset()} />);
    movedAnswer(invoke);
    await typeRow("Porto");
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await staysTheirs({
      props: { ...props, dataset: dataset() },
      rerender: shown.rerender,
      invoke,
    });
  });

  it("keeps the next account's own row though a cell was open in the list as it signed in", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, rerender, invoke } = setup({ owner: true });
    await screen.findByText("Alice");
    movedAnswer(invoke);
    fireEvent.click(cell("Name"));
    press("F2");
    await waitFor(() => expect(editor()).not.toBeNull());
    act(() => handleOfflineWriteSessionChange(null));
    act(() => handleOfflineWriteSessionChange("two"));
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    await waitFor(() => expect(editor()).toBeNull());
    await typeRow("Porto");
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await staysTheirs({ props, rerender, invoke });
  });

  it("keeps the next account's own row though a cell was open in another list as it signed in", async () => {
    handleOfflineWriteSessionChange("one");
    const other = setup({ owner: true, dataset: { ...dataset(), datasetId: id(50) } });
    await screen.findByText("Alice");
    fireEvent.click(cell("Name"));
    press("F2");
    await waitFor(() => expect(editor()).not.toBeNull());
    const { props, rerender, invoke, container } = setup({ owner: true });
    await within(container).findByText("Alice");
    movedAnswer(invoke);
    act(() => handleOfflineWriteSessionChange(null));
    act(() => handleOfflineWriteSessionChange("two"));
    expect(other.container.querySelector("[data-cell-editor]")).not.toBeNull();
    fireEvent.click(within(container).getByRole("button", { name: "New record" }));
    const input = await waitFor(() => {
      const found = container.querySelector<HTMLInputElement>("[data-cell-editor] input");
      expect(found).not.toBeNull();
      return found!;
    });
    fireEvent.change(input, { target: { value: "Porto" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await staysTheirs({ props, rerender, invoke });
  });

  it("keeps the next account's own row when it follows one the account before had typed", async () => {
    handleOfflineWriteSessionChange("one");
    const { props, rerender, invoke } = setup({ owner: true });
    await screen.findByText("Alice");
    await typeRow("Secret town");
    act(() => handleOfflineWriteSessionChange("two"));
    // Enter saves the open row, and opens the next one in its place.
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
    await waitFor(() => expect(editorInput().value).toBe(""));
    movedAnswer(invoke);
    fireEvent.change(editorInput(), { target: { value: "Porto" } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await staysTheirs({ props, rerender, invoke }, 1);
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

  it("shows another account nothing of a list that moved to a server while it was open", async () => {
    handleOfflineWriteSessionChange("one");
    const { invoke } = setup({ owner: true });
    await screen.findByText("Alice");
    invoke.mockImplementation(async (request: TransactionalInvoke) => {
      if (request.operationId === create)
        throw Object.assign(new Error("moved"), {
          code: "operation_refused",
          refusal: { code: "moved", message: "moved" },
        });
      return { result: { rows: [], nextCursor: null } };
    });
    fireEvent.click(screen.getByRole("button", { name: "New record" }));
    await waitFor(() => expect(editor()).not.toBeNull());
    fireEvent.change(editorInput(), { target: { value: "Secret town" } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(1));
    await screen.findByText(/Secret town/);
    act(() => handleOfflineWriteSessionChange("two"));
    await waitFor(() => expect(document.body.textContent).not.toContain("Secret town"));
    expect(sent(invoke, create)).toHaveLength(1);
    // The page still takes what the next account types.
    await waitFor(() => expect(screen.getByRole("button", { name: "New record" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "New record" }));
    await waitFor(() => expect(editor()).not.toBeNull());
    fireEvent.change(editorInput(), { target: { value: "Porto" } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
    await waitFor(() => expect(sent(invoke, create)).toHaveLength(2));
  });

  it("shows another account nothing of them, nor what was typed before it signed in", async () => {
    handleOfflineWriteSessionChange("one");
    const { rerender, props, invoke, onError } = setup(onServer([kept(1, { uncertain: true })]));
    await screen.findByText(/City 1/);
    fireEvent.click(screen.getByRole("button", { name: "New record" }));
    await waitFor(() => expect(editor()).not.toBeNull());
    fireEvent.change(editorInput(), { target: { value: "Secret town" } });
    act(() => handleOfflineWriteSessionChange("two"));
    await screen.findByText("Alice");
    expect(document.body.textContent).not.toMatch(/City 1/);
    rerender(<TransactionalCollectionPage {...props} {...onServer([])} />);
    expect(document.body.textContent).not.toMatch(/City 1/);
    expect(
      [...document.querySelectorAll("input")].some((input) => input.value === "Secret town"),
    ).toBe(false);
    // The table hands over an unfinished row as it closes, which goes nowhere now.
    expect(collectionWriteFailures()).toEqual([]);
    expect(sent(invoke, create)).toHaveLength(0);
    expect(JSON.stringify(onError.mock.calls)).not.toContain("Secret town");
  });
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
