// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BoardViewProps, CalendarViewProps } from "@dohc/collection-views";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { WidgetFrame } from "./canvas/WidgetSettings";
import {
  resetKeptCollectionEditsForTests,
  TransactionalCollectionPage,
  type TransactionalInvoke,
  type TransactionalDatasetDescription,
} from "./TransactionalCollectionPage";
import type { CollectionTableView } from "./collectionTableViews";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
vi.mock("@dohc/collection-views", () => ({
  BoardView: (props: BoardViewProps) => (
    <div
      data-testid="board"
      data-open-record={props.openRecordId ?? ""}
      data-field-names={props.schema.fields
        .map((field) => props.fieldLabel?.(field.name) ?? field.name)
        .join("|")}
    >
      {props.groups.map((group, index) => (
        <section key={index} aria-label={String(group.value)}>
          {group.records.map((record) => (
            <div key={record.id}>
              {record.values.find((value) => value.field === "name")?.value as string}
              <button
                disabled={!props.onCellChange}
                onClick={() =>
                  props.onCellChange?.({
                    recordId: record.id,
                    recordPath: "",
                    field: props.groupBy,
                    value: "Done",
                  })
                }
              >
                Move {record.id}
              </button>
              <button onClick={() => props.onOpenRecord?.(record)}>Show {record.id}</button>
            </div>
          ))}
          {props.groupFooter?.(group, index)}
        </section>
      ))}
      {props.onNewRecord ? (
        <>
          <button onClick={() => props.onNewRecord?.("Done")}>New in Done</button>
          <button onClick={() => props.onNewRecord?.(null)}>New with no value</button>
        </>
      ) : null}
    </div>
  ),
  CalendarView: (props: CalendarViewProps) => (
    <div
      data-testid="calendar"
      data-open-record={props.openRecordId ?? ""}
      data-view-mode={props.viewMode ?? ""}
      data-month={props.date ? `${props.date.getFullYear()}-${props.date.getMonth() + 1}` : ""}
    >
      <button onClick={() => props.onViewModeChange?.("week")}>Week</button>
      <button onClick={() => props.onNavigate?.(new Date(2027, 0, 1))}>January</button>
      {props.nearbyDates?.length ? <span>Nearby {props.nearbyDates.join(" ")}</span> : null}
      {props.records.map((record) => (
        <span key={record.id}>
          {record.id}
          <button onClick={() => props.onOpenRecord?.(record)}>Show {record.id}</button>
        </span>
      ))}
      {props.onNewRecord ? (
        <button onClick={() => props.onNewRecord?.("2026-11-20")}>New on November 20</button>
      ) : null}
    </div>
  ),
}));
const dataset: TransactionalDatasetDescription = {
  datasetId: "dataset",
  name: "Work",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: "table",
      name: "Tasks",
      fields: [
        { fieldId: "name", name: "Name", type: "text", required: true, unique: false },
        {
          fieldId: "status",
          name: "Status",
          type: "select",
          options: ["Todo", "Done"],
          required: true,
          unique: false,
        },
        { fieldId: "date", name: "Date", type: "date", required: false, unique: false },
      ],
    },
  ],
  operations: [
    {
      operationId: "read",
      name: "read",
      label: "Read",
      kind: "read",
      tableId: "table",
      readOnly: true,
      access: "owner",
      fieldIds: ["name", "status", "date"],
    },
    {
      operationId: "edit",
      name: "edit",
      label: "Edit",
      kind: "edit",
      tableId: "table",
      readOnly: false,
      reversible: true,
      access: "owner",
      fieldIds: ["status", "date"],
    },
  ],
};
const board: CollectionTableView = {
  viewId: "board",
  name: "Board",
  kind: "board",
  groupBy: "status",
  search: "",
  filters: [],
  sort: null,
};
const empty = { rows: [], nextCursor: null };
function setup(
  invoke: (
    request: TransactionalInvoke,
    signal: AbortSignal,
  ) => Promise<{ result: AppBackendJson }>,
  view = board,
) {
  const props = {
    workspaceId: "w",
    dataset,
    tableId: "table",
    invoke,
    onError: vi.fn(),
    onSettled: vi.fn(),
    onNotice: vi.fn(),
    activeView: view,
  };
  // The window shows the page's workspace and main has admitted it, so its changes send.
  openCollectionChangeShell(props.workspaceId, props);
  admitCollectionChanges(props.workspaceId);
  return { ...render(<TransactionalCollectionPage {...props} />), props };
}
// A view ignores clicks while it reads, and it can show its records a render before its read ends.
// A test waits for the view to finish reading before it clicks a control that does not show it is disabled.
const viewIdle = (view: "board" | "calendar") =>
  waitFor(() =>
    expect(screen.getByTestId(view).closest("[aria-busy]")?.getAttribute("aria-busy")).toBe(
      "false",
    ),
  );
const enabled = (name: string) =>
  waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(false),
  );
// The table's virtualizer reads offsetWidth and offsetHeight, which jsdom reports as 0, so every element
// gets a nonzero box and a table view's rows render.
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
  resetKeptCollectionEditsForTests();
  for (const [key, descriptor] of Object.entries(offsetDescriptors))
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
});
function writableBoard(requireDate = false, save?: Promise<void>, groups = ["Todo", "Done"]) {
  const writes: AppBackendJson[] = [];
  const invoke = async ({
    operationId,
    input,
  }: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    if (operationId === "add") {
      writes.push(input);
      await save;
      return { result: { id: writes.length, version: 1 } };
    }
    return { result: { ...empty, group: (input as Record<string, AppBackendJson>).group! } };
  };
  const source: TransactionalDatasetDescription = {
    ...dataset,
    tables: dataset.tables.map((table) => ({
      ...table,
      fields: table.fields.map((field) =>
        field.type === "date"
          ? { ...field, required: requireDate }
          : field.type === "select"
            ? { ...field, options: groups }
            : field,
      ),
    })),
    operations: [
      ...dataset.operations,
      {
        ...dataset.operations[1]!,
        operationId: "add",
        kind: "create",
        label: "Add",
        name: "add",
        fieldIds: ["name", "status", "date"],
      },
    ],
  };
  const props = {
    workspaceId: "w",
    dataset: source,
    tableId: "table",
    invoke,
    onError: vi.fn(),
    placementView: { value: board, change: vi.fn() },
  };
  openCollectionChangeShell("w", props);
  admitCollectionChanges("w");
  const show = (dataset: TransactionalDatasetDescription) => (
    <WidgetFrame title="Orders" actions={[]}>
      <TransactionalCollectionPage {...props} dataset={dataset} />
    </WidgetFrame>
  );
  const { rerender } = render(show(source));
  return {
    writes,
    addGroup: () =>
      rerender(
        show({
          ...source,
          revision: 2,
          revisionSha256: "b".repeat(64),
          tables: source.tables.map((table) => ({
            ...table,
            fields: table.fields.map((field) =>
              field.type === "select" ? { ...field, options: [...groups, "Later"] } : field,
            ),
          })),
        }),
      ),
  };
}

it("locks card entry until Add is confirmed", async () => {
  const pending = Promise.withResolvers<void>();
  const { writes } = writableBoard(false, pending.promise);
  await viewIdle("board");
  fireEvent.click(await screen.findByRole("button", { name: "New in Done" }));
  const column = within(screen.getByRole("region", { name: "Done" }));
  const input = column.getByRole<HTMLInputElement>("textbox", { name: "Card name" });
  fireEvent.change(input, { target: { value: "Roses" } });
  fireEvent.click(column.getByRole("button", { name: "Add card" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  try {
    expect(input.disabled).toBe(true);
    for (const name of ["More fields", "Cancel", "Add card"])
      expect(column.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true);
  } finally {
    pending.resolve();
  }
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Card name" })).toBeNull());
});

it("keeps a draft accessible when new rules reset the board to its first eight groups", async () => {
  const { addGroup } = writableBoard(false, undefined, [
    ...Array.from({ length: 8 }, (_, i) => String(i)),
    "Done",
  ]);
  await viewIdle("board");
  fireEvent.click(screen.getByRole("button", { name: "Next groups" }));
  await screen.findByRole("region", { name: "Done" });
  await viewIdle("board");
  fireEvent.click(screen.getByRole("button", { name: "New in Done" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Card name" }), {
    target: { value: "Roses" },
  });
  addGroup();
  await viewIdle("board");
  const panel = within(screen.getByRole("complementary", { name: "New record" }));
  expect(panel.getByText("Roses")).toBeTruthy();
  expect(panel.getByText("Done")).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: "Cancel" }));
  await enabled("Next groups");
});

it("keeps the full form when a board card needs another value", async () => {
  const { writes } = writableBoard(true);
  await viewIdle("board");
  fireEvent.click(await screen.findByRole("button", { name: "New in Done" }));
  expect(screen.queryByRole("textbox", { name: "Card name" })).toBeNull();
  expect(await screen.findByRole("complementary", { name: "New record" })).toBeTruthy();
  expect(writes).toHaveLength(0);
});

it("creates successive board cards in the chosen group and hands a draft to the full editor", async () => {
  const { writes } = writableBoard();
  await viewIdle("board");
  fireEvent.click(await screen.findByRole("button", { name: "New in Done" }));
  const column = within(screen.getByRole("region", { name: "Done" }));
  const input = column.getByRole<HTMLInputElement>("textbox", { name: "Card name" });
  expect(document.activeElement).toBe(input);
  for (const name of ["Tulips", "Daffodils"]) {
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(input.value).toBe(name);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
  }
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes).toMatchObject(
    ["Tulips", "Daffodils"].map((name) => ({ values: { name, status: "Done" } })),
  );
  fireEvent.change(input, { target: { value: "Marigolds" } });
  fireEvent.click(column.getByRole("button", { name: "More fields" }));
  expect(await screen.findByText("Marigolds")).toBeTruthy();
  expect(writes).toHaveLength(2);
});

it("routes board moves through approved edits with the real version, then offers Undo", async () => {
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (request.operationId === "edit")
        return { result: { id: 4, version: 8, priorValues: { status: "Todo" } } };
      const group = (request.input as Record<string, AppBackendJson>).group as {
        fieldId: string;
        value: string;
      };
      return {
        result: {
          ...empty,
          group,
          rows:
            group.value === "Todo"
              ? [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }]
              : [],
        },
      };
    },
  );
  setup(invoke);
  await enabled("Move 4");
  fireEvent.click(screen.getByRole("button", { name: "Move 4" }));
  await screen.findByRole("button", { name: "Undo last edit" });
  expect(invoke.mock.calls.find(([request]) => request.operationId === "edit")?.[0]).toMatchObject({
    workspaceId: "w",
    datasetId: "dataset",
    revision: 1,
    operationId: "edit",
    input: { id: 4, expectedVersion: 7, values: { status: "Done" } },
  });
});
it("does not move offline records and refuses an authored read that ignores board filtering", async () => {
  const invoke = vi.fn(async () => ({
    result: { ...empty, rows: [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }] },
  }));
  const result = setup(invoke);
  await waitFor(() => expect(result.props.onError).toHaveBeenCalled());
  expect(screen.queryByText("Task")).toBeNull();
  invoke.mockImplementation(async (request?: TransactionalInvoke) => ({
    result: {
      ...empty,
      group: (request!.input as Record<string, AppBackendJson>).group!,
      rows: [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }],
    },
  }));
  result.rerender(
    <TransactionalCollectionPage
      {...result.props}
      dataset={{
        ...dataset,
        tables: [
          {
            ...dataset.tables[0]!,
            fields: dataset.tables[0]!.fields.map((field) =>
              field.fieldId === "status" ? { ...field, options: ["Todo"] } : field,
            ),
          },
        ],
      }}
      copy={{ offline: true, savedAtMs: 1 }}
    />,
  );
  expect((await screen.findByRole("button", { name: "Move 4" })).hasAttribute("disabled")).toBe(
    true,
  );
});
it("keeps layout, search and grouping independent for two placements of the same records", async () => {
  const invoke = async ({ input }: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    const { range, group } = input as Record<string, AppBackendJson>;
    return { result: { ...empty, ...(range ? { range } : {}), ...(group ? { group } : {}) } };
  };
  const views: CollectionTableView[] = [
    {
      ...board,
      viewId: "one",
      kind: "table",
      groupBy: undefined,
      filters: [{ fieldId: "status", value: "Todo" }],
      sort: { fieldId: "name", direction: "asc" },
    },
    { ...board, viewId: "two", kind: "table", groupBy: undefined, search: "other" },
  ];
  const show = () => (
    <>
      {views.map((value, i) => (
        <WidgetFrame key={value.viewId} title={value.name} actions={[]}>
          <TransactionalCollectionPage
            workspaceId="w"
            dataset={dataset}
            tableId="table"
            invoke={invoke}
            onError={vi.fn()}
            placementView={{
              value,
              change(next) {
                views[i] = next;
                rerender(show());
              },
            }}
          />
        </WidgetFrame>
      ))}
    </>
  );
  const { rerender } = render(show());
  const first = within(screen.getAllByTestId("collection-page")[0]!);
  const second = within(screen.getAllByTestId("collection-page")[1]!);
  const search = first.getByRole<HTMLInputElement>("searchbox");
  await waitFor(() => expect(search.disabled).toBe(false));
  fireEvent.change(search, { target: { value: "River" } });
  fireEvent.submit(first.getByRole("search"));
  await waitFor(() => expect(search.disabled).toBe(false));
  const settings = screen.getAllByRole("button", { name: "Widget settings" });
  expect(first.queryByRole("button", { name: "Calendar" })).toBeNull();
  fireEvent.click(settings[0]!);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Calendar", hidden: true }));
  await first.findByTestId("calendar");
  expect(views[0]).toMatchObject({
    kind: "calendar",
    dateField: "date",
    search: "River",
    filters: [{ fieldId: "status", value: "Todo" }],
    sort: { fieldId: "name", direction: "asc" },
  });
  await viewIdle("calendar");
  fireEvent.click(settings[0]!);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Board", hidden: true }));
  await first.findByTestId("board");
  expect(views[0]).toMatchObject({ kind: "board", groupBy: "status", search: "River" });
  await viewIdle("board");
  fireEvent.click(first.getByRole("button", { name: "Group by Status" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Date" }));
  expect(views[0]).toMatchObject({ kind: "board", groupBy: "date", search: "River" });
  expect(second.getByRole<HTMLInputElement>("searchbox").value).toBe("other");
  fireEvent.click(settings[1]!);
  expect(
    screen.getByRole("menuitemradio", { name: "Table", hidden: true }).getAttribute("aria-checked"),
  ).toBe("true");
});
it("offers layout changes to readers without owner view-source controls", async () => {
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      const input = request.input as Record<string, AppBackendJson>;
      return {
        result: {
          ...empty,
          ...(input.range ? { range: input.range } : {}),
          ...(input.group ? { group: input.group } : {}),
        },
      };
    },
  );
  setup(invoke, { ...board, kind: "table" });
  const tabs = () =>
    within(screen.getByTestId("collection-view-switcher")).getAllByRole<HTMLButtonElement>(
      "button",
    );
  const tab = (name: string) => tabs().find((tab) => tab.textContent === name)!;
  await waitFor(() => expect(tab("Calendar").disabled).toBe(false));
  expect(tabs().map((tab) => [tab.textContent, tab.getAttribute("aria-pressed")])).toEqual([
    ["Table", "true"],
    ["Board", "false"],
    ["Calendar", "false"],
  ]);
  fireEvent.click(tab("Calendar"));
  await screen.findByRole("button", { name: "January" });
  expect(tab("Calendar").getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: "Add a view" })).toBeNull();
  expect(screen.queryByRole("button", { name: "View actions" })).toBeNull();
  fireEvent.contextMenu(tab("Calendar"));
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Manage Collection" }));
  expect(screen.queryByRole("menuitem", { name: "Views" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.getByRole("button", { name: "Date Date" }).title).toBe("Calendar date");
  // A board groups by the first select field, and its field changes here only.
  await waitFor(() => expect(tab("Board").disabled).toBe(false));
  fireEvent.click(tab("Board"));
  await enabled("Group by Status");
  fireEvent.click(screen.getByRole("button", { name: "Group by Status" }));
  expect(
    within(screen.getByRole("menu", { name: "Group board by" }))
      .getAllByRole("menuitemradio")
      .map((row) => [row.textContent, row.getAttribute("aria-checked")]),
  ).toEqual([
    ["Name", "false"],
    ["Status", "true"],
    ["Date", "false"],
  ]);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Name" }));
  expect(await screen.findByRole("button", { name: "Group by Name" })).toBeTruthy();
  expect(
    invoke.mock.calls.some(([request]) => JSON.stringify(request.input).includes('"name"')),
  ).toBe(true);
});
