// @vitest-environment jsdom
import { sizeListTable, resetListPages } from "../testing/listPage";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BoardViewProps, CalendarViewProps } from "@dohc/collection-views";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { SeenWidgetContext, type SeenWidget } from "./canvas/seen";
import { WidgetFrame } from "./canvas/WidgetSettings";
import {
  TransactionalCollectionPage,
  type TransactionalInvoke,
  type TransactionalDatasetDescription,
} from "./TransactionalCollectionPage";
import type { CollectionTableView } from "./collectionTableViews";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import { deferred } from "../testing/deferred";
// What the board draws over its records' values, as for a change the queue saved.
const drawn = vi.hoisted(() => ({ statuses: undefined as BoardViewProps["cellStatuses"] }));
vi.mock("@dohc/collection-views", () => ({
  BoardView: (props: BoardViewProps) => (
    <div
      ref={() => void (drawn.statuses = props.cellStatuses)}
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
      <button onClick={() => props.onNavigate?.(new Date(new Date().getFullYear() + 1, 0, 1))}>
        January
      </button>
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
const adding: TransactionalDatasetDescription = {
  ...dataset,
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
beforeEach(() => sizeListTable(900));
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await resetListPages();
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
    operations: adding.operations,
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

/** Picks a row of a widget's … menu once its list has read. jsdom hides the menu's popover from roles. */
async function pick(name: string, role: "menuitem" | "menuitemradio" = "menuitem", widget = 0) {
  fireEvent.click(screen.getAllByRole("button", { name: "Widget settings" })[widget]!);
  const row = () => screen.getByRole(role, { name, hidden: true });
  await waitFor(() => expect(row().getAttribute("aria-disabled")).not.toBe("true"));
  fireEvent.click(row());
}
/** A list in a canvas widget, holding one record. It is on the calendar when `dated`, and also found without a date when `undated`. */
function widgetList(
  view: CollectionTableView,
  more: Partial<ComponentProps<typeof TransactionalCollectionPage>> & {
    dated?: boolean;
    undated?: boolean;
    compact?: boolean;
    seen?: SeenWidget;
  } = {},
) {
  const { dated = false, undated = false, compact, seen = null, ...props } = more;
  const rows = [{ id: 1, version: 1, values: { name: "Rose", status: "Todo", note: "Red" } }];
  const invoke = async ({
    operationId,
    input,
  }: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    if (operationId === "edit")
      return { result: { id: 1, version: 2, priorValues: { status: "Todo" } } };
    const { range, group, filters } = input as Record<string, AppBackendJson>;
    // As the real read does.
    if (Array.isArray(filters) && filters.length > 20) throw new Error("Too many filters.");
    if (range) {
      const { start } = range as { start: string };
      const inMonth = rows.map((row) => ({ ...row, values: { ...row.values, date: start } }));
      return { result: { ...empty, range, rows: dated ? inMonth : [] } };
    }
    if (group) {
      const { fieldId, value } = group as { fieldId: string; value: AppBackendJson };
      const matches = fieldId === "date" ? undated : value === "Todo";
      return { result: { ...empty, group, rows: matches ? rows : [] } };
    }
    return { result: { ...empty, rows } };
  };
  const change = vi.fn((next: CollectionTableView) => {
    view = next;
    rerender(show());
  });
  const page = { workspaceId: "w", dataset, tableId: "table", invoke, onError: vi.fn(), ...props };
  openCollectionChangeShell("w", page);
  admitCollectionChanges("w");
  const show = () => (
    <SeenWidgetContext value={seen}>
      <WidgetFrame title="Orders" actions={[]}>
        <TransactionalCollectionPage {...page} placementView={{ value: view, compact, change }} />
      </WidgetFrame>
    </SeenWidgetContext>
  );
  const { rerender } = render(show());
  return { change };
}
const table: CollectionTableView = {
  ...board,
  viewId: "table",
  kind: "table",
  groupBy: undefined,
};

it("shows only records in a widget and keeps every other control in its one menu", async () => {
  const onReviewSchema = vi.fn();
  widgetList(table, { onReviewSchema, onCustomize: vi.fn() });
  await screen.findByText("Rose");
  for (const name of ["New record", "Undo last edit", "Manage list", "Filter", "Add field"])
    expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.queryByRole("button", { name: /shortcuts/i })).toBeNull();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByTestId("collection-record-count")).toBeNull();
  await pick("Fields and names");
  expect(onReviewSchema).toHaveBeenCalledOnce();
  await pick("Search and filter");
  expect(document.activeElement).toBe(screen.getByRole("searchbox"));
  expect(screen.getByRole("button", { name: "Filter" })).toBeTruthy();
  await pick("Hide search and filter");
  expect(screen.queryByRole("searchbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
  expect(screen.queryByRole("menuitem", { name: "Refresh", hidden: true })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "More", hidden: true }));
  expect(screen.getByRole("menuitem", { name: "Refresh", hidden: true })).toBeTruthy();
  cleanup();
  // More never holds a single row.
  widgetList(table);
  await screen.findByText("Rose");
  fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
  expect(screen.getByRole("menuitem", { name: "Refresh", hidden: true })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "More", hidden: true })).toBeNull();
});

it("shows saved search, filters and sort on a widget, each with its own remove button", async () => {
  const saved: CollectionTableView = {
    ...table,
    search: "Ro",
    filters: [{ fieldId: "status", value: "Todo" }],
    sort: { fieldId: "name", direction: "asc" },
  };
  const { change } = widgetList(saved);
  const remove = async (name: string) => {
    await enabled(name);
    fireEvent.click(screen.getByRole("button", { name }));
  };
  await enabled("Remove Sorted by Name, ascending");
  await remove("Remove “Ro”");
  expect(change).toHaveBeenLastCalledWith({ ...saved, search: "" });
  await waitFor(() => expect(screen.queryByText("“Ro”")).toBeNull());
  await remove("Remove Status is Todo");
  expect(change).toHaveBeenLastCalledWith({ ...saved, search: "", filters: [] });
  await waitFor(() => expect(screen.queryByText("Status is Todo")).toBeNull());
  await remove("Remove Sorted by Name, ascending");
  expect(change).toHaveBeenLastCalledWith({ ...saved, search: "", filters: [], sort: null });
});

it("moves a card between related records where the page offers no picker for them", async () => {
  const moved: AppBackendJson[] = [];
  const invoke = async ({
    operationId,
    input,
  }: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    if (operationId === "edit") moved.push(input);
    const { group, groupBy } = input as Record<string, AppBackendJson>;
    if (groupBy) return { result: { groupBy, groups: ["Todo", "Done"], nextGroupCursor: null } };
    const todo = (group as { value: AppBackendJson }).value === "Todo";
    const rows = [{ id: 1, version: 1, values: { name: "Rose", status: "Todo" } }];
    return { result: { ...empty, group: group!, rows: todo ? rows : [] } };
  };
  const [tasks] = dataset.tables;
  const related = {
    ...tasks!.fields[1]!,
    type: "relation" as const,
    options: undefined,
    relation: { tableId: "table", labelField: "name", many: false },
  } as unknown as (typeof tasks)["fields"][number];
  widgetList(board, {
    dataset: { ...dataset, tables: [{ ...tasks!, fields: [tasks!.fields[0]!, related] }] },
    invoke,
  });
  await enabled("Move 1");
  fireEvent.click(screen.getByRole("button", { name: "Move 1" }));
  await waitFor(() => expect(moved).toMatchObject([{ id: 1, values: { status: "Done" } }]));
});

const text = { type: "text", required: false, unique: false } as const;
const notes = {
  owner: true,
  compact: true,
  dataset: {
    ...adding,
    tables: [
      {
        ...adding.tables[0]!,
        fields: [
          { ...text, fieldId: "name", name: "Name", required: true },
          { ...text, fieldId: "note", name: "Note" },
        ],
      },
    ],
    operations: adding.operations.map((operation) => ({
      ...operation,
      fieldIds: ["name", "note"],
    })),
  },
};
it("opens no old note while a search sent as its box was hidden reads", async () => {
  const rows = [{ id: 1, version: 1, values: { name: "Rose", note: "Red" } }];
  const invoke = ({ input }: TransactionalInvoke) =>
    (input as Record<string, AppBackendJson>).search
      ? new Promise<{ result: AppBackendJson }>(() => {})
      : Promise.resolve({ result: { ...empty, rows } as AppBackendJson });
  widgetList(table, { ...notes, invoke });
  const open = () => screen.findByRole<HTMLButtonElement>("button", { name: "Open Rose" });
  expect((await open()).disabled).toBe(false);
  await pick("Search and filter");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Ri" } });
  await pick("Hide search and filter");
  await waitFor(async () => expect((await open()).disabled).toBe(true));
});
it("adds a record from a narrow list of notes", async () => {
  widgetList(table, notes);
  await screen.findByText("Rose");
  expect(screen.queryByRole("grid")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New record" }));
  expect(await screen.findByRole("complementary", { name: "New record" })).toBeTruthy();
});

it("offers the date fields when a widget's calendar has none chosen", async () => {
  const { change } = widgetList(
    { ...table, kind: "calendar" },
    {
      dataset: {
        ...dataset,
        tables: dataset.tables.map((entry) => ({
          ...entry,
          fields: [
            ...entry.fields,
            { fieldId: "due", name: "Due", type: "date", required: false, unique: false },
          ],
        })),
        operations: dataset.operations.map((operation) => ({
          ...operation,
          fieldIds: [...operation.fieldIds, "due"],
        })),
      },
    },
  );
  await enabled("Due");
  expect(screen.getByRole("button", { name: "Date" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Due" }));
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ dateField: "due" }));
  expect(await screen.findByTestId("calendar")).toBeTruthy();
});

it("mentions records without a date only when a widget's calendar leaves some out", async () => {
  const calendar: CollectionTableView = { ...table, kind: "calendar", dateField: "date" };
  const words = "See undated records in Table.";
  const full = Array.from({ length: 20 }, () => ({ fieldId: "status", value: "Todo" }));
  for (const [dated, filters] of [
    [false, []],
    [true, []],
    [true, full],
  ] as const) {
    widgetList({ ...calendar, filters: [...filters] }, { dated, undated: true });
    expect(await screen.findByText(words)).toBeTruthy();
    cleanup();
  }
  widgetList(calendar);
  await screen.findByTestId("calendar");
  await viewIdle("calendar");
  expect(screen.queryByText(words)).toBeNull();
});

it("says when a widget's list is offline, and nothing while its copy is current", async () => {
  widgetList(table, { copy: { offline: false, savedAtMs: 1 } });
  await screen.findByText("Rose");
  expect(screen.queryByText(/on this device/)).toBeNull();
  cleanup();
  widgetList(table, { copy: { offline: true, savedAtMs: 1 } });
  expect(await screen.findByText(/^Offline/)).toBeTruthy();
});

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
  expect(screen.queryByText(/Card counts/)).toBeNull();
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
it.each([
  ["a read in place", false],
  ["a Refresh", true],
])(
  "shows where someone else moved a card since, once online after the connection dropped, while %s is out",
  async (_what, refreshes) => {
    const never = new Promise<void>(() => {});
    const server = { status: "Todo", version: 7, reads: 0, hold: Promise.resolve() };
    const result = setup(async ({ operationId, input }): Promise<{ result: AppBackendJson }> => {
      if (operationId === "edit") {
        const priorValues = { status: server.status };
        server.status = (input as { values: { status: string } }).values.status;
        return { result: { id: 4, version: ++server.version, priorValues } };
      }
      server.reads += 1;
      const { status, version, hold } = server;
      await hold;
      const group = (input as Record<string, AppBackendJson>).group as { value: string };
      const rows = [{ id: 4, version, values: { name: "Task", status } }];
      return { result: { ...empty, group, rows: group.value === status ? rows : [] } };
    });
    const show = (offline: boolean, recordsVersion?: number) =>
      result.rerender(
        <TransactionalCollectionPage
          {...result.props}
          copy={offline ? { offline: true, savedAtMs: 1 } : undefined}
          recordsVersion={recordsVersion}
        />,
      );
    await enabled("Move 4");
    // The move saves, and the read that would show it is still out as the connection drops. So is the next one.
    server.hold = never;
    const opened = server.reads;
    fireEvent.click(screen.getByRole("button", { name: "Move 4" }));
    await waitFor(() => expect(server.reads).toBe(opened + 1));
    expect(drawn.statuses!.get("4", "status")?.value).toBe("Done");
    show(true);
    await waitFor(() => expect(server.reads).toBe(opened + 2));
    const refresh = deferred<void>();
    if (refreshes) {
      server.hold = refresh.promise;
      show(true, 1);
      await waitFor(() => expect(server.reads).toBe(opened + 3));
    }

    Object.assign(server, { status: "Todo", version: 9, hold: Promise.resolve(), reads: 0 });
    show(false, refreshes ? 1 : undefined);
    await act(async () => refresh.resolve());
    await waitFor(() => expect(drawn.statuses!.get("4", "status")).toBeUndefined());
    await viewIdle("board");
    // At most a whole read of the two columns and one more.
    expect(server.reads).toBeLessThanOrEqual(4);
  },
);
it("keeps a saved move on a board when the connection drops while a Refresh is out", async () => {
  const saved = deferred<void>(),
    refresh = deferred<void>();
  // The reads never show the move, as an offline copy from before it does not.
  const server = { reads: 0, hold: Promise.resolve() };
  const result = setup(async ({ operationId, input }): Promise<{ result: AppBackendJson }> => {
    if (operationId === "edit") {
      await saved.promise;
      return { result: { id: 4, version: 8, priorValues: { status: "Todo" } } };
    }
    server.reads += 1;
    await server.hold;
    const group = (input as Record<string, AppBackendJson>).group as { value: string };
    const rows = [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }];
    return { result: { ...empty, group, rows: group.value === "Todo" ? rows : [] } };
  });
  const show = (offline: boolean, recordsVersion?: number) =>
    result.rerender(
      <TransactionalCollectionPage
        {...result.props}
        copy={offline ? { offline: true, savedAtMs: 1 } : undefined}
        recordsVersion={recordsVersion}
      />,
    );
  await enabled("Move 4");
  const opened = server.reads;
  show(true);
  await waitFor(() => expect(server.reads).toBe(opened + 2));
  await act(async () => {});
  // Online again, the read in place gives way to a Refresh, and the move saves while that is out.
  server.hold = refresh.promise;
  show(false);
  await enabled("Move 4");
  fireEvent.click(screen.getByRole("button", { name: "Move 4" }));
  show(false, 1);
  await waitFor(() => expect(server.reads).toBe(opened + 4));
  await act(async () => saved.resolve());
  show(true, 1);
  await act(async () => refresh.resolve());
  // The Refresh still ends with its second column, and the copy is read after it.
  await waitFor(() => expect(server.reads).toBe(opened + 8));
  await viewIdle("board");
  await act(async () => {});
  expect(drawn.statuses!.get("4", "status")?.value).toBe("Done");
});
it("moves a card back once its move has saved, when Undo is pressed before that", async () => {
  const edits: { request: TransactionalInvoke; answer: (result: AppBackendJson) => void }[] = [];
  setup((request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    if (request.operationId === "edit")
      return new Promise((resolve) =>
        edits.push({ request, answer: (result) => resolve({ result }) }),
      );
    const group = (request.input as Record<string, AppBackendJson>).group as { value: string };
    const rows =
      group.value === "Todo"
        ? [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }]
        : [];
    return Promise.resolve({ result: { ...empty, group, rows } });
  });
  await enabled("Move 4");
  const move = screen.getByRole("button", { name: "Move 4" });
  fireEvent.click(move);
  expect(fireEvent.keyDown(move, { key: "z", ctrlKey: true })).toBe(false);
  expect(edits).toHaveLength(1);
  await act(async () => edits[0]!.answer({ id: 4, version: 8, priorValues: { status: "Todo" } }));
  expect(edits).toHaveLength(2);
  expect(edits[1]!.request).toMatchObject({
    undoOf: edits[0]!.request.idempotencyKey,
    input: { id: 4, expectedVersion: 8, values: { status: "Todo" } },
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
  await pick("Search and filter");
  const search = first.getByRole<HTMLInputElement>("searchbox");
  await waitFor(() => expect(search.disabled).toBe(false));
  fireEvent.change(search, { target: { value: "River" } });
  fireEvent.submit(first.getByRole("search"));
  await waitFor(() => expect(search.disabled).toBe(false));
  expect(first.queryByRole("button", { name: "Calendar" })).toBeNull();
  await pick("Calendar", "menuitemradio");
  await first.findByTestId("calendar");
  expect(views[0]).toMatchObject({
    kind: "calendar",
    dateField: "date",
    search: "River",
    filters: [{ fieldId: "status", value: "Todo" }],
    sort: { fieldId: "name", direction: "asc" },
  });
  await viewIdle("calendar");
  await pick("Board", "menuitemradio");
  await first.findByTestId("board");
  expect(views[0]).toMatchObject({ kind: "board", groupBy: "status", search: "River" });
  await viewIdle("board");
  await pick("Date", "menuitemradio");
  expect(views[0]).toMatchObject({ kind: "board", groupBy: "date", search: "River" });
  expect(second.getByText("“other”")).toBeTruthy();
  fireEvent.click(screen.getAllByRole("button", { name: "Widget settings" })[1]!);
  expect(
    screen.getByRole("menuitemradio", { name: "Table", hidden: true }).getAttribute("aria-checked"),
  ).toBe("true");
});
it.each(["widget", "page"])(
  "keeps letters typed in a %s's search while it reads, and its table until the new rows arrive",
  async (place) => {
    const reads: Array<{ search: unknown; answer(...names: string[]): void }> = [];
    const invoke = ({ input }: TransactionalInvoke) =>
      new Promise<{ result: AppBackendJson }>((resolve) => {
        reads.push({
          search: (input as Record<string, AppBackendJson>).search,
          answer: (...names) =>
            resolve({
              result: {
                ...empty,
                rows: names.map((name) => ({
                  id: name,
                  version: 1,
                  values: { name, status: "Todo" },
                })),
              },
            }),
        });
      });
    if (place === "widget") widgetList(table, { invoke });
    else setup(invoke, table);
    await waitFor(() => expect(reads).toHaveLength(1));
    reads[0]!.answer("Rose", "Rice", "River");
    await screen.findByText("Rose");
    const grid = screen.getByRole("grid");
    if (place === "widget") await pick("Search and filter");
    const box = screen.getByRole<HTMLInputElement>("searchbox");
    await waitFor(() => expect(box.disabled).toBe(false));

    // Let user-event's zero-delay steps run without counting a slow render as a pause in typing.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.setTimerTickMode("nextTimerAsync");
    const pause = () => act(() => vi.advanceTimersByTime(300));
    const user = userEvent.setup();
    await user.click(box);
    await user.keyboard("Ri");
    expect(reads).toHaveLength(1);
    pause();
    expect(reads).toHaveLength(2);

    // The pause sent "Ri". The rest is typed before its rows arrive, and waits for them.
    await user.keyboard("ver");
    expect(box.value).toBe("River");
    expect(document.activeElement).toBe(box);
    pause();
    expect(reads.map((read) => read.search)).toEqual([undefined, "Ri"]);
    expect(screen.getByRole("grid")).toBe(grid);
    expect(screen.getByText("Rose")).toBeTruthy();

    await act(async () => reads[1]!.answer("Rice", "River"));
    expect(reads).toHaveLength(3);
    expect(reads[2]!.search).toBe("River");
    expect(box.value).toBe("River");
    expect(screen.queryByText("Rose")).toBeNull();

    await act(async () => reads[2]!.answer("River"));
    expect(screen.queryByText("Rice")).toBeNull();
    expect(screen.getByRole("grid")).toBe(grid);
    expect(box.value).toBe("River");
    expect(document.activeElement).toBe(box);

    // Removing the search takes letters typed just before with it.
    if (place === "page") return;
    await user.keyboard("s");
    expect(box.value).toBe("Rivers");
    await user.click(screen.getByRole("button", { name: "Remove “River”" }));
    expect(box.value).toBe("");
    pause();
    await act(async () => reads[3]!.answer("Rose", "Rice", "River"));
    expect(box.value).toBe("");
    expect(reads.slice(3).map((read) => read.search)).toEqual([undefined]);
  },
);
it("sends the letters left in a widget's search as its box is hidden", async () => {
  const { change } = widgetList(table);
  await screen.findByText("Rose");
  await pick("Search and filter");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Ro" } });
  await pick("Hide search and filter");
  await waitFor(() =>
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ search: "Ro" })),
  );
});
it("keeps a widget's new filter when its rules change before a held search is sent", async () => {
  const filters = [{ fieldId: "status", value: "Todo" }];
  let view: CollectionTableView = table;
  const change = vi.fn((next: CollectionTableView) => {
    view = next;
    rerender(show());
  });
  const invoke = ({ input }: TransactionalInvoke) =>
    (input as Record<string, AppBackendJson>).filters
      ? new Promise<{ result: AppBackendJson }>(() => {})
      : Promise.resolve({ result: { ...empty, rows: [] } as AppBackendJson });
  let current = dataset;
  const show = () => (
    <WidgetFrame title="Orders" actions={[]}>
      <TransactionalCollectionPage
        workspaceId="w"
        dataset={current}
        tableId="table"
        invoke={invoke}
        onError={vi.fn()}
        placementView={{ value: view, change }}
      />
    </WidgetFrame>
  );
  const { rerender } = render(show());
  const page = () => screen.getByTestId("collection-page");
  await screen.findByRole("grid");
  await pick("Search and filter");
  view = { ...view, filters };
  rerender(show());
  await waitFor(() => expect(page().getAttribute("aria-busy")).toBe("true"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Ro" } });
  fireEvent.submit(screen.getByRole("search"));
  expect(change).not.toHaveBeenCalled();
  current = { ...dataset, revision: dataset.revision + 1 };
  rerender(show());
  await waitFor(() =>
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ search: "Ro", filters })),
  );
});
it("takes no edit on a widget's old rows while a search reads", async () => {
  let answer = () => {};
  const rows = [{ id: 1, version: 1, values: { name: "Rose", status: "Todo" } }];
  const invoke = async ({ input }: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    if ((input as Record<string, AppBackendJson>).search)
      await new Promise<void>((resolve) => (answer = resolve));
    return { result: { ...empty, rows } };
  };
  widgetList(table, { invoke });
  await screen.findByText("Rose");
  await pick("Search and filter");
  const page = () => screen.getByTestId("collection-page");
  const edit = () => {
    fireEvent.click(screen.getByText("Todo"));
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
    return page().querySelector<HTMLFieldSetElement>("[data-cell-editor]");
  };
  const searching = async (text: string) => {
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: text } });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() => expect(page().getAttribute("aria-busy")).toBe("true"));
  };
  const found = async () => {
    answer();
    await waitFor(() => expect(page().getAttribute("aria-busy")).toBe("false"));
  };
  await searching("Ro");
  expect(edit()).toBeNull();
  await found();
  expect(edit()!.disabled).toBe(false);
  // One already open waits too, and keeps its place.
  await searching("Ros");
  expect(page().querySelector<HTMLFieldSetElement>("[data-cell-editor]")!.disabled).toBe(true);
  await found();
  expect(page().querySelector<HTMLFieldSetElement>("[data-cell-editor]")!.disabled).toBe(false);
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

/** What a widget's list says it shows. */
function telling(view: CollectionTableView, answer: (input: AppBackendJson) => Promise<unknown>) {
  const list = vi.fn();
  const seen = { list, fields: vi.fn(), show: vi.fn() } as unknown as SeenWidget;
  const invoke = async ({ input }: TransactionalInvoke) => ({
    result: (await answer(input)) as AppBackendJson,
    revision: 4,
  });
  widgetList(view, { seen, invoke });
  return list;
}
const rose = { id: 1, version: 1, values: { name: "Rose", status: "Todo", note: "Red" } };

it.each(["0050-05-06", "0202-05-06", "0001-01-01"])(
  "opens the calendar at the nearest date %s",
  async (date) => {
    const { props } = setup(
      async ({ input }): Promise<{ result: AppBackendJson }> => {
        const { range } = input as { range?: { fieldId: string; start: string; end: string } };
        if (!range) throw Error("This host supports only ranges");
        const { start, end } = range;
        if (start.length !== 10 || end.length !== 10 || start >= end)
          throw Error("Invalid calendar range");
        return {
          result: {
            ...empty,
            range,
            rows: start <= date && date < end ? [{ ...rose, values: { date } }] : [],
          },
        };
      },
      { ...table, kind: "calendar", dateField: "date" },
    );
    expect(await screen.findByRole("button", { name: "Show 1" })).toBeTruthy();
    expect(props.onError).not.toHaveBeenCalled();
  },
);
it("finds a lone record on the last date an exclusive range cannot include", async () => {
  const date = "9999-12-31";
  setup(
    async ({ input }) => {
      const { range, group } = input as { range?: AppBackendJson; group?: { value: string } };
      if (range) return { result: { ...empty, range } as AppBackendJson };
      return {
        result: {
          ...empty,
          group,
          rows: group?.value === date ? [{ ...rose, values: { date } }] : [],
        } as AppBackendJson,
      };
    },
    { ...table, kind: "calendar", dateField: "date" },
  );
  await screen.findByRole("button", { name: "Show 1" });
  expect(screen.getByTestId("calendar").dataset.month).toBe("9999-12");
});
it("pages through December 9999 including its last day with the host's exclusive date ranges", async () => {
  const last = "9999-12-31",
    date = "9999-12-14";
  const groupReads: unknown[] = [];
  const { props } = setup(
    async ({ input }): Promise<{ result: AppBackendJson }> => {
      const { range, group, after, limit } = input as {
        range?: { fieldId: string; start: string; end: string };
        group?: { fieldId: string; value: string };
        after?: { id: number };
        limit: number;
      };
      if (group) {
        groupReads.push(input);
        if (group.value !== last || group.fieldId !== "date") throw Error("Wrong day");
        const rows = [51, 52]
          .filter((id) => id > (after?.id ?? 0))
          .slice(0, limit)
          .map((id) => ({ id, version: 1, values: { date: last } }));
        return {
          result: {
            rows,
            group,
            nextCursor: rows.at(-1)?.id === 51 ? { id: 51, value: 51 } : null,
          },
        };
      }
      if (!range) return { result: empty };
      if (range.end.length !== 10 || range.end > last || range.start >= range.end)
        throw Error("Invalid calendar range");
      const rows =
        range.start <= date && range.end > date
          ? Array.from({ length: Math.min(49, limit) }, (_, index) => ({
              id: index + 1,
              version: 1,
              values: { date },
            }))
          : [];
      return { result: { ...empty, range, rows } };
    },
    { ...table, kind: "calendar", dateField: "date" },
  );
  await screen.findByRole("button", { name: "Show 51" });
  expect(screen.queryByRole("button", { name: "Show 52" })).toBeNull();
  expect(groupReads[0]).toMatchObject({ limit: 1 });
  await viewIdle("calendar");
  fireEvent.click(screen.getByRole("button", { name: "Next records in this calendar" }));
  await screen.findByRole("button", { name: "Show 52" });
  expect(groupReads[1]).toMatchObject({ limit: 50, after: { id: 51, value: 51 } });
  await viewIdle("calendar");
  fireEvent.click(screen.getByRole("button", { name: "Previous records in this calendar" }));
  await screen.findByRole("button", { name: "Show 51" });
  expect(props.onError).not.toHaveBeenCalled();
});
it("reports only whether another page exists when December's last day is beyond this page", async () => {
  const day = "9999-12-02",
    last = "9999-12-31";
  const list = telling({ ...table, kind: "calendar", dateField: "date" }, async (input) => {
    const { group, range, limit } = input as {
      group?: { value: unknown };
      range?: { start: string; end: string };
      limit: number;
    };
    if (group)
      return {
        ...empty,
        group,
        rows:
          group.value === last
            ? [{ id: 51, version: 1, values: { name: "Unseen", date: last } }]
            : [],
      };
    if (!range) throw Error("Expected a date range");
    const rows =
      range.start <= day && day < range.end
        ? Array.from({ length: limit }, (_, index) => ({
            id: index + 1,
            version: 1,
            values: { date: day },
          }))
        : [];
    return { ...empty, range, rows };
  });
  await screen.findByRole("button", { name: "Show 50" });
  await waitFor(() =>
    expect(JSON.stringify(list.mock.calls.map(([, reply]) => reply))).toContain('"more":true'),
  );
  expect(JSON.stringify(list.mock.calls)).not.toContain("Unseen");
  await viewIdle("calendar");
  fireEvent.click(screen.getByRole("button", { name: "Next records in this calendar" }));
  await screen.findByRole("button", { name: "Show 51" });
});
it("tells a widget only the part of a read that its calendar shows", async () => {
  const list = telling({ ...table, kind: "calendar", dateField: "date" }, async (input) => {
    const { range, group } = input as Record<string, AppBackendJson>;
    if (group) return { ...empty, group, rows: [rose] };
    const { start } = range as { start: string };
    const rows = [{ ...rose, id: 2, values: { ...rose.values, name: "Iris", date: start } }];
    return { ...empty, range, rows };
  });
  await screen.findByText("See undated records in Table.");
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  const told = JSON.stringify(list.mock.calls.map(([, answer]) => answer));
  expect(told).toContain('"undated":true');
  expect(told).toContain("Iris");
  expect(told).not.toContain("Rose");
});

it("tells a widget when it shows another month or search, and not when it only reads again", async () => {
  const looks = (list: ReturnType<typeof telling>) =>
    new Set(list.mock.calls.map(([ask]) => (ask as { look?: string }).look));
  const month = telling({ ...table, kind: "calendar", dateField: "date" }, async (input) => {
    const { range, group } = input as Record<string, AppBackendJson>;
    return { ...empty, ...(range ? { range } : { group }), rows: [] };
  });
  await waitFor(() => expect(month).toHaveBeenCalled());
  const calls = month.mock.calls.length;
  await viewIdle("calendar");
  await pick("Refresh");
  await waitFor(() => expect(month.mock.calls.length).toBeGreaterThan(calls));
  expect(looks(month).size).toBe(1);
  expect(looks(month)).not.toContain(undefined);
  await viewIdle("calendar");
  fireEvent.click(screen.getByRole("button", { name: "January" }));
  await waitFor(() => expect(looks(month).size).toBe(2));
  cleanup();
  const search = telling(table, async () => ({ ...empty, rows: [rose] }));
  await screen.findByText("Rose");
  await pick("Search and filter");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Ro" } });
  await waitFor(() => expect(looks(search).size).toBe(2));
  expect(looks(search)).not.toContain(undefined);
});

it("tells a widget nothing about an answer it could not show", async () => {
  const asked = vi.fn();
  const list = telling(table, async (input) => {
    if (!(input as { search?: string }).search) return { ...empty, rows: [rose] };
    asked();
    return { rows: [{ name: "Rita" }] };
  });
  await screen.findByText("Rose");
  await pick("Search and filter");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Ri" } });
  await waitFor(() => expect(asked).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText("Rose")).toBeNull());
  expect(JSON.stringify(list.mock.calls)).toContain("Rose");
  expect(JSON.stringify(list.mock.calls)).not.toContain("Rita");
});

it("tells a widget nothing about a nearest record it could not offer", async () => {
  let failed = false;
  const list = telling({ ...table, kind: "calendar", dateField: "date" }, async (input) => {
    const { range, group } = input as Record<string, AppBackendJson>;
    if (group) return { ...empty, group };
    const { start, end } = range as { start: string; end: string };
    if (end === "9999-12-31") {
      failed = true;
      throw new Error("offline");
    }
    const far = start === "0001-01-01";
    const rows = far ? [{ ...rose, values: { ...rose.values, date: "2020-01-05" } }] : [];
    return { ...empty, range, rows };
  });
  await waitFor(() => expect(list).toHaveBeenCalled());
  expect(failed).toBe(true);
  expect(JSON.stringify(list.mock.calls)).not.toContain("2020-01-05");
});
