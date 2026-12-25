// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { deferred } from "../testing/deferred";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import { resetCollectionFieldWritesForTests } from "./collections/recordFieldWrites";
import { requestTransactionalRecordFocus } from "./collections/transactionalRecordFocus";
import type { CollectionTableView } from "./collectionTableViews";
import { LastRows, LastRowsProvider } from "./lastRows";
import {
  resetKeptCollectionEditsForTests,
  TransactionalCollectionPage,
  type TransactionalDatasetDescription,
  type TransactionalInvoke,
} from "./TransactionalCollectionPage";
import type { TransactionalPage } from "./transactionalCollectionModel";

const dataset: TransactionalDatasetDescription = {
  datasetId: "work",
  name: "Work",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: "tasks",
      name: "Tasks",
      primaryKeyFieldId: "key",
      fields: [
        { fieldId: "key", name: "Key", type: "number", required: true, unique: true },
        { fieldId: "name", name: "Name", type: "text", required: true, unique: false },
        { fieldId: "note", name: "Note", type: "text", required: false, unique: false },
      ],
    },
  ],
  operations: [
    {
      operationId: "read",
      name: "list",
      label: "Read",
      kind: "read",
      access: "owner",
      readOnly: true,
      tableId: "tasks",
      fieldIds: ["key", "name", "note"],
    },
    {
      operationId: "edit",
      name: "edit",
      label: "Edit",
      kind: "edit",
      access: "owner",
      readOnly: false,
      reversible: true,
      tableId: "tasks",
      fieldIds: ["name", "note"],
    },
    {
      operationId: "create",
      name: "create",
      label: "Create",
      kind: "create",
      access: "owner",
      readOnly: false,
      tableId: "tasks",
      fieldIds: ["name", "note"],
    },
  ],
};
const view: CollectionTableView = {
  viewId: "card",
  name: "Tasks",
  kind: "table",
  search: "",
  filters: [],
  sort: null,
};
const found = (name: string, version = 1): AppBackendJson => ({
  rows: [{ id: 1, version, values: { key: 1, name, note: "Call back" } }],
  nextCursor: null,
});
type Answer = { result: AppBackendJson };

type Heard = { workspaceId: string; datasetId?: string };
const heard = {
  records: new Set<(event: Heard) => void>(),
  rules: new Set<(event: Heard) => void>(),
  copy: new Set<(event: Heard) => void>(),
  runs: new Set<(event: Heard) => void>(),
};
const say = (what: keyof typeof heard, event: Heard) =>
  act(async () => {
    for (const listener of heard[what]) listener(event);
  });

// The table's virtualizer reads offsetWidth and offsetHeight, which jsdom reports as 0, so every element
// gets a nonzero box and the rows render.
const boxes = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 600 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 900 });
  const listen = (to: keyof typeof heard) => (listener: (event: Heard) => void) => {
    heard[to].add(listener);
    return () => heard[to].delete(listener);
  };
  Object.defineProperty(window, "dohcDesktop", {
    configurable: true,
    value: {
      onCollectionRecordsChanged: listen("records"),
      onCollectionRulesChanged: listen("rules"),
      onCollectionCopyChanged: listen("copy"),
      onAutomationRunsChanged: listen("runs"),
    },
  });
});
afterEach(async () => {
  cleanup();
  await Promise.resolve();
  resetKeptCollectionEditsForTests();
  resetCollectionFieldWritesForTests();
  Reflect.deleteProperty(window, "dohcDesktop");
  for (const [key, descriptor] of Object.entries(boxes))
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
});

type PageProps = ComponentProps<typeof TransactionalCollectionPage>;
/** A home with one list on a canvas. Each read waits for the test to answer it. */
function home(first: Partial<PageProps> = {}) {
  const reads: Array<ReturnType<typeof deferred<Answer>>> = [];
  const writes: TransactionalInvoke[] = [];
  const saving = { until: Promise.resolve() };
  const invoke = vi.fn((request: TransactionalInvoke): Promise<Answer> => {
    if (request.operationId !== "read") {
      writes.push(request);
      return saving.until.then(() => ({ result: { id: 1, version: 9 } }));
    }
    const read = deferred<Answer>();
    reads.push(read);
    return read.promise;
  });
  const props: PageProps = {
    workspaceId: "w",
    owner: true,
    dataset,
    tableId: "tasks",
    datasetPath: "work/dataset.json",
    invoke,
    onError: vi.fn(),
    onSettled: vi.fn(),
    onNotice: vi.fn(),
    placementView: { value: view, change: vi.fn() },
    ...first,
  };
  openCollectionChangeShell("w", props);
  admitCollectionChanges("w");
  const show = (shown: Partial<PageProps> | null) => {
    const workspaceId = shown?.workspaceId ?? "w";
    return (
      <LastRowsProvider key={workspaceId} workspaceId={workspaceId}>
        {shown ? <TransactionalCollectionPage {...props} {...shown} /> : null}
      </LastRowsProvider>
    );
  };
  const { rerender } = render(show({}));
  return {
    props,
    reads,
    writes,
    saving,
    invoke,
    leave: () => rerender(show(null)),
    comeBack: (change: Partial<PageProps> = {}) => rerender(show(change)),
    /** Answers the newest read. */
    answer: (result: AppBackendJson) => act(async () => reads.at(-1)!.resolve({ result })),
    fail: (error: Error) => act(async () => reads.at(-1)!.reject(error)),
  };
}
/** The same home after the list showed Alice once and its canvas went. */
async function left(first: Partial<PageProps> = {}, result = found("Alice")) {
  const at = home(first);
  await at.answer(result);
  await screen.findByText("Alice");
  at.leave();
  expect(screen.queryByText("Alice")).toBeNull();
  return at;
}
const grid = () => screen.getByRole("grid");
const cell = (text: string) =>
  within(grid()).getByText(text).closest<HTMLElement>("[role=gridcell]")!;
const editor = () => grid().querySelector("[data-cell-editor]");
/** The lines that stand in for records not shown yet. */
const blank = () => document.querySelector("[data-pending-state]");
const nothingHeld = () => {
  expect(screen.queryByText("Alice")).toBeNull();
  expect(blank()).not.toBeNull();
};

describe("a list that comes back to a canvas", () => {
  it("draws what it last showed until its read ends, then takes changes to what the read found", async () => {
    const at = await left();
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
    expect(blank()).toBeNull();
    // The bar over the table still says it is reading.
    expect(screen.getByRole("status").textContent).toBe("Loading records…");
    expect(at.reads).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Open Alice" })).toBeTruthy();

    await at.answer(found("Alicia", 4));
    expect(screen.queryByText("Alice")).toBeNull();
    fireEvent.click(cell("Alicia"));
    fireEvent.keyDown(grid(), { key: "F2" });
    const input = editor()!.querySelector("input")!;
    fireEvent.change(input, { target: { value: "Ali" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(at.writes).toHaveLength(1));
    expect(at.writes[0]!.input).toEqual({ id: 1, expectedVersion: 4, values: { name: "Ali" } });
  });

  it("takes no typing, copy, paste, button or new record on the rows it last showed", async () => {
    const press = vi.fn();
    const buttons = {
      fields: ["Send"],
      render: () => <button onClick={press}>Send it</button>,
    };
    const at = await left({ buttons });
    at.comeBack();
    fireEvent.click(cell("Alice"));
    for (const key of ["F2", "Enter", "x", "Delete", "Backspace"])
      fireEvent.keyDown(grid(), { key });
    expect(editor()).toBeNull();
    fireEvent.doubleClick(cell("Alice"));
    expect(editor()).toBeNull();
    const setData = vi.fn();
    fireEvent.click(cell("Alice"));
    fireEvent.copy(grid(), { clipboardData: { setData } });
    expect(setData).not.toHaveBeenCalled();
    const clipboardData = { getData: () => "Bea", types: ["text/plain"] };
    fireEvent.paste(grid(), { clipboardData });
    expect(editor()).toBeNull();
    expect(screen.queryByRole("button", { name: "Send it" })).toBeNull();
    const add = () =>
      within(grid()).getByRole<HTMLButtonElement>("button", { name: "Add record" }).disabled;
    expect(add()).toBe(true);

    await at.answer(found("Alice"));
    expect(at.writes).toHaveLength(0);
    expect(add()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send it" }));
    expect(press).toHaveBeenCalledOnce();
    // The copy and the paste that did nothing then work now.
    fireEvent.click(cell("Alice"));
    fireEvent.copy(grid(), { clipboardData: { setData } });
    expect(setData.mock.calls).toEqual([["text/plain", "Alice"]]);
    fireEvent.paste(grid(), { clipboardData });
    expect(editor()!.querySelector("input")!.value).toBe("Bea");
  });

  it("starts the first record of a new table once its read ends, and not on rows it last showed", async () => {
    const at = await left();
    let claimed = false;
    const claimFirstRow = vi.fn(() => !claimed && (claimed = true));
    at.comeBack({ placementView: { value: view, change: vi.fn(), claimFirstRow } });
    expect(cell("Alice")).toBeTruthy();
    expect(claimFirstRow).not.toHaveBeenCalled();
    await at.answer(found("Alice"));
    expect(claimFirstRow).toHaveBeenCalled();
    await waitFor(() => expect(editor()).not.toBeNull());
  });

  it("opens a row it last showed with what the read finds", async () => {
    const at = await left();
    at.comeBack();
    fireEvent.click(screen.getByRole("button", { name: "Open Alice" }));
    const panel = screen.getByRole("complementary");
    expect(panel.textContent).not.toContain("Alice");
    expect(panel.textContent).not.toContain("Call back");
    await at.answer(found("Alicia", 4));
    expect(screen.getByRole("complementary", { name: "Alicia" })).toBeTruthy();
    expect(at.reads).toHaveLength(2);
  });

  it("opens a record from search with what the read finds, never with what it last showed", async () => {
    const at = await left();
    at.comeBack();
    act(() =>
      requestTransactionalRecordFocus({
        workspaceId: "w",
        datasetPath: "work/dataset.json",
        tableId: "tasks",
        lookup: { kind: "key", recordKey: "1" },
      }),
    );
    expect(screen.getByRole("complementary").textContent).not.toContain("Alice");
    await at.answer(found("Alicia", 4));
    expect(screen.getByRole("complementary", { name: "Alicia" })).toBeTruthy();
  });

  it("keeps where the person scrolled when the read ends", async () => {
    const at = await left();
    at.comeBack();
    grid().scrollTop = 120;
    await at.answer(found("Alicia", 4));
    expect(cell("Alicia")).toBeTruthy();
    expect(grid().scrollTop).toBe(120);
  });

  it("clears the rows and says why when the read fails", async () => {
    const at = await left();
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
    await at.fail(new Error("Access revoked"));
    expect(screen.queryByText("Alice")).toBeNull();
    expect(screen.queryByRole("grid")).toBeNull();
    expect(at.props.onError).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    nothingHeld();
    // Nor does the next visit show what the list no longer could.
    await at.fail(new Error("Access revoked"));
    at.leave();
    at.comeBack();
    nothingHeld();
    await at.answer(found("Alicia", 4));
    expect(cell("Alicia")).toBeTruthy();
  });

  it("keeps a new record the person had not saved until a read ends, through one that fails", async () => {
    const code = { fieldId: "code", name: "Code", type: "text", required: true, unique: false };
    const coded = {
      ...dataset,
      tables: [{ ...dataset.tables[0]!, fields: [...dataset.tables[0]!.fields, code] }],
      operations: dataset.operations.map((operation) =>
        operation.kind === "create"
          ? { ...operation, fieldIds: [...operation.fieldIds, "code"] }
          : operation,
      ),
    } as TransactionalDatasetDescription;
    const at = home({ dataset: coded });
    await at.answer(found("Alice"));
    fireEvent.click(screen.getAllByRole("button", { name: "New record" })[0]!);
    const note = within(
      within(screen.getByRole("complementary")).getByRole("group", { name: "Note" }),
    );
    fireEvent.click(note.getByRole("button"));
    const input = note.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Lisbon" } });
    fireEvent.keyDown(input, { key: "Enter" });
    at.leave();
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
    expect(screen.queryByRole("complementary")).toBeNull();
    await at.fail(new Error("Busy"));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await at.answer(found("Alice"));
    expect(screen.getByRole("complementary").textContent).toContain("Lisbon");
  });

  it("draws the first page again after a board, by its own numbers and with no button, though a later page and a record were open", async () => {
    const buttons = { fields: ["Send"], render: () => <button>Send it</button> };
    const more = {
      ...(found("Alice") as object),
      nextCursor: { id: 1, value: 1 },
    } as AppBackendJson;
    const at = await left({ buttons }, more);
    at.comeBack();
    await at.answer(more);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await at.answer(found("Bea"));
    fireEvent.click(screen.getByRole("button", { name: "Open Bea" }));
    expect(screen.getByRole("complementary", { name: "Bea" })).toBeTruthy();
    at.comeBack({ placementView: { value: { ...view, kind: "board" }, change: vi.fn() } });
    expect(screen.queryByRole("grid")).toBeNull();
    at.comeBack({ buttons });
    expect(cell("Alice")).toBeTruthy();
    expect(screen.getByText("Rows 1–1")).toBeTruthy();
    grid().scrollTop = 120;
    // Alice's row on the page is not the record open in the panel, and neither runs anything yet.
    expect(within(grid()).queryByRole("button", { name: "Send it" })).toBeNull();
    await at.answer(more);
    expect(grid().scrollTop).toBe(120);
    expect(within(grid()).getByRole("button", { name: "Send it" })).toBeTruthy();
  });

  it("runs no button on a row it last showed while that record is open in the panel", async () => {
    const buttons = { fields: ["Send"], render: () => <button>Send it</button> };
    const at = await left({ buttons });
    at.comeBack();
    await at.answer(found("Alice"));
    fireEvent.click(screen.getByRole("button", { name: "Open Alice" }));
    at.comeBack({ placementView: { value: { ...view, kind: "board" }, change: vi.fn() } });
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
    expect(within(grid()).queryByRole("button", { name: "Send it" })).toBeNull();
  });

  it("draws a small text list as notes from what it last showed, with nothing to edit or copy yet", async () => {
    const text: TransactionalDatasetDescription = {
      ...dataset,
      tables: [{ ...dataset.tables[0]!, fields: dataset.tables[0]!.fields.slice(1) }],
      operations: dataset.operations.map((operation) => ({
        ...operation,
        fieldIds: ["name", "note"],
      })),
    };
    const at = await left({
      dataset: text,
      placementView: { value: view, compact: true, change: vi.fn() },
    });
    at.comeBack();
    expect(screen.getByRole("article").textContent).toContain("Alice");
    const pencil = () => within(screen.getByRole("article")).getByRole<HTMLButtonElement>("button");
    expect(pencil().disabled).toBe(true);
    const notes = () => screen.getByRole("article").parentElement!;
    expect(notes().style.userSelect).toBe("none");
    // A side panel has no place beside the notes, so they give way to it.
    const automations = { open: true, count: 1, onToggle: vi.fn(), close: vi.fn() };
    const placementView = { value: view, compact: true, change: vi.fn() };
    at.comeBack({ placementView, automations, panel: () => <p>What runs here</p> });
    expect(screen.getByText("What runs here")).toBeTruthy();
    at.comeBack({ placementView });
    await at.answer(found("Alicia", 4));
    expect(screen.getByRole("article").textContent).toContain("Alicia");
    expect(pencil().disabled).toBe(false);
    expect(notes().style.userSelect).toBe("");
  });
});

describe("what a list may not show when it comes back", () => {
  it.each([
    ["its records changed", "records", "work"],
    ["its fields changed", "rules", "work"],
    ["its copy changed", "copy", "work"],
    ["records of a Collection main did not name changed", "records", undefined],
    ["an automation ran", "runs", undefined],
  ] as const)("rows from before %s while it was away", async (_, what, datasetId) => {
    const at = await left();
    await say(what, { workspaceId: "w", ...(datasetId ? { datasetId } : {}) });
    at.comeBack();
    nothingHeld();
    await at.answer(found("Alicia", 4));
    expect(cell("Alicia")).toBeTruthy();
  });

  it("rows a read found when its records changed before it ended", async () => {
    const at = home();
    await say("records", { workspaceId: "w", datasetId: "work" });
    await at.answer(found("Alice"));
    expect(cell("Alice")).toBeTruthy();
    at.leave();
    at.comeBack();
    nothingHeld();
  });

  const rename = () => {
    fireEvent.click(cell("Alice"));
    fireEvent.keyDown(grid(), { key: "F2" });
    const input = editor()!.querySelector("input")!;
    fireEvent.change(input, { target: { value: "Ali" } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  it("a value this list just changed, before main says it did", async () => {
    const at = home();
    await at.answer(found("Alice"));
    rename();
    await waitFor(() => expect(at.reads).toHaveLength(2));
    at.leave();
    at.comeBack();
    nothingHeld();
  });

  it("a value that saved after the list went, before main says it did", async () => {
    const at = home();
    await at.answer(found("Alice"));
    const saved = deferred<void>();
    at.saving.until = saved.promise;
    rename();
    await waitFor(() => expect(at.writes).toHaveLength(1));
    at.leave();
    await act(async () => saved.resolve());
    at.comeBack();
    nothingHeld();
  });

  it.each<[string, Partial<PageProps>]>([
    ["its fields change", { dataset: { ...dataset, revision: 2, revisionSha256: "b".repeat(64) } }],
    [
      "it gets another filter",
      {
        placementView: {
          value: { ...view, filters: [{ fieldId: "note", value: "Later" }] },
          change: vi.fn(),
        },
      },
    ],
    ["it moves to a server", { onServer: true }],
    ["it stops being this person's", { owner: false }],
  ])("the rows once %s during the read", async (_, change) => {
    const at = await left();
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
    at.comeBack(change);
    nothingHeld();
    await at.answer(found("Alicia", 4));
    expect(cell("Alicia")).toBeTruthy();
  });

  it("nothing is lost to a change in another Collection or another home", async () => {
    const at = await left();
    await say("records", { workspaceId: "w", datasetId: "other" });
    await say("rules", { workspaceId: "elsewhere", datasetId: "work" });
    await say("runs", { workspaceId: "elsewhere" });
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
  });

  it.each<[string, Partial<PageProps>]>([
    [
      "another filter",
      {
        placementView: {
          value: { ...view, filters: [{ fieldId: "note", value: "Later" }] },
          change: vi.fn(),
        },
      },
    ],
    ["another home", { workspaceId: "w2" }],
    ["other fields", { dataset: { ...dataset, revision: 2, revisionSha256: "b".repeat(64) } }],
    ["a list this person does not own", { owner: false }],
    ["a list on a server", { onServer: true }],
    ["an offline copy", { copy: { offline: true, savedAtMs: 1, host: "relay" } }],
    ["a list outside a canvas", { placementView: undefined }],
  ])("the rows in %s", async (_, change) => {
    const at = await left();
    at.comeBack(change);
    nothingHeld();
  });

  it.each<[string, Partial<PageProps>]>([
    ["someone else's", { owner: false }],
    ["on a server", { onServer: true }],
    ["an offline copy", { copy: { offline: true, savedAtMs: 1, host: "relay" } }],
  ])("the rows from before it was %s for a while", async (_, change) => {
    const at = await left();
    at.comeBack();
    expect(cell("Alice")).toBeTruthy();
    // It is the owner's own here again before the read ends, and again on a later visit.
    at.comeBack(change);
    at.comeBack();
    nothingHeld();
    at.leave();
    at.comeBack();
    nothingHeld();
  });

  it("the rows of the home before, after going back to it", async () => {
    const at = await left();
    at.comeBack({ workspaceId: "w2" });
    at.comeBack();
    nothingHeld();
  });

  it.each(["attachment", "relation"] as const)(
    "the rows of a list with a field that reads more, as a %s does",
    async (type) => {
      const linked: TransactionalDatasetDescription = {
        ...dataset,
        tables: [
          {
            ...dataset.tables[0]!,
            fields: [
              ...dataset.tables[0]!.fields,
              { fieldId: "link", name: "Link", type, required: false, unique: false },
            ],
          },
        ],
        operations: dataset.operations.map((operation) => ({
          ...operation,
          fieldIds: [...operation.fieldIds, "link"],
        })),
      };
      const at = await left({ dataset: linked });
      at.comeBack();
      nothingHeld();
    },
  );
});

describe("the rows a home keeps", () => {
  const page = (name: string): TransactionalPage => ({
    rows: [{ id: 1, version: 1, values: { name } }],
    nextCursor: null,
  });

  it("takes no older read over a newer one, nor one from before a change", () => {
    const rows = new LastRows();
    const [older, newer] = [rows.start(), rows.start()];
    rows.keep("list", "work", page("new"), newer);
    rows.keep("list", "work", page("old"), older);
    expect(rows.find("list")).toEqual(page("new"));
    const before = rows.start();
    rows.forget("work");
    rows.keep("list", "work", page("old"), before);
    expect(rows.find("list")).toBeNull();
    // A newer read that found nothing counts too.
    const [first, second] = [rows.start(), rows.start()];
    rows.keep("list", "work", { rows: [], nextCursor: null }, second);
    rows.keep("list", "work", page("old"), first);
    expect(rows.find("list")).toBeNull();
  });

  it("keeps eight lists, and drops the one shown longest ago", () => {
    const rows = new LastRows();
    for (let n = 0; n < 8; n++) rows.keep(`list ${n}`, "work", page(`${n}`), rows.start());
    rows.keep("list 0", "work", page("again"), rows.start());
    rows.keep("list 8", "work", page("8"), rows.start());
    expect(rows.find("list 0")).toEqual(page("again"));
    expect(rows.find("list 1")).toBeNull();
    expect(rows.find("list 8")).toEqual(page("8"));
  });

  it("takes no older read of a list that went to make room", () => {
    const rows = new LastRows();
    const older = rows.start();
    for (let n = 0; n <= 8; n++) rows.keep(`list ${n}`, "work", page(`${n}`), rows.start());
    rows.keep("list 0", "work", page("old"), older);
    expect(rows.find("list 0")).toBeNull();
  });

  it("takes a newer read of a list it still has, though a list read later went to make room", () => {
    const rows = new LastRows();
    const [older, newer] = [rows.start(), rows.start()];
    rows.keep("later", "work", page("later"), rows.start());
    rows.keep("list", "work", page("old"), older);
    for (let n = 0; n < 7; n++) rows.keep(`list ${n}`, "work", page(`${n}`), rows.start());
    expect(rows.find("later")).toBeNull();
    rows.keep("list", "work", { rows: [], nextCursor: null }, newer);
    expect(rows.find("list")).toBeNull();
  });

  it("keeps no page of long text and no empty page, nor what the list showed before", () => {
    const rows = new LastRows();
    for (const next of [page("x".repeat(250_001)), { rows: [], nextCursor: null }]) {
      rows.keep("list", "work", page("Alice"), rows.start());
      expect(rows.find("list")).toEqual(page("Alice"));
      rows.keep("list", "work", next, rows.start());
      expect(rows.find("list")).toBeNull();
    }
  });
});
