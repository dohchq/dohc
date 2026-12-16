// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardViewProps, CalendarViewProps } from "@dohc/collection-views";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { shortDate } from "@dohc/collection-views/values";
import { WidgetFrame } from "./canvas/WidgetSettings";
import { deferred } from "../testing/deferred";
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
const calendar: CollectionTableView = {
  ...board,
  viewId: "calendar",
  name: "Calendar",
  kind: "calendar",
  dateField: "date",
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
it("shows a board's failed read in the page under the table's Notices row, and drops both when the board loads", async () => {
  const waiting = new Error(
    "Error invoking remote method 'desktop:dataset': DatasetReopenWaitError [dataset_reopen_wait] [retryAfterMs=5000]: This Collection is waiting to reopen. Try again in 5 seconds.",
  );
  let open = false;
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (!open) throw waiting;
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
  const result = setup(invoke);
  expect(
    await screen.findByText("This Collection is waiting to reopen. Try again in 5 seconds."),
  ).toBeTruthy();
  expect(result.props.onError).toHaveBeenCalledWith(
    "dohc could not open this view.",
    waiting,
    expect.any(Function),
    "collection-load:dataset:table",
  );
  expect(result.props.onSettled).not.toHaveBeenCalled();
  open = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Task")).toBeTruthy();
  expect(screen.queryByText(/waiting to reopen/)).toBeNull();
  expect(result.props.onSettled).toHaveBeenCalledWith("collection-load:dataset:table");
});
it("keeps a board's failure when a table read from before the switch answers late", async () => {
  const table: CollectionTableView = {
    viewId: "table",
    name: "Table",
    kind: "table",
    search: "",
    filters: [],
    sort: null,
  };
  const late = deferred<{ result: AppBackendJson }>();
  const tableReads: Array<() => Promise<{ result: AppBackendJson }>> = [
    async () => ({
      result: { ...empty, rows: [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }] },
    }),
    () => late.promise,
  ];
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if ((request.input as Record<string, AppBackendJson>).group)
        throw Error("The board read failed.");
      return tableReads.shift()!();
    },
  );
  const result = setup(invoke, table);
  await screen.findByText("Task");
  result.rerender(<TransactionalCollectionPage {...result.props} recordsChanged={1} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  result.rerender(
    <TransactionalCollectionPage {...result.props} recordsChanged={1} activeView={board} />,
  );
  expect(await screen.findByText("dohc could not open this view.")).toBeTruthy();
  const settled = result.props.onSettled.mock.calls.length;
  await act(async () =>
    late.resolve({
      result: { ...empty, rows: [{ id: 4, version: 7, values: { name: "Task", status: "Todo" } }] },
    }),
  );
  expect(screen.getByText("dohc could not open this view.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  expect(result.props.onSettled).toHaveBeenCalledTimes(settled);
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
it("lists a board move dohc could not confirm with Try again, which sends the exact request again", async () => {
  let fail = true;
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      if (request.operationId === "edit") {
        if (fail) throw new Error("Lost reply");
        return { result: { id: 4, version: 8 } };
      }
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
  const result = setup(invoke);
  await enabled("Move 4");
  fireEvent.click(screen.getByRole("button", { name: "Move 4" }));
  // A board has no cell to say so, so the page lists the change.
  const list = within(await screen.findByRole("group", { name: "Changes dohc did not confirm" }));
  expect(list.getByText('dohc could not confirm a change to "Task".')).toBeTruthy();
  expect(result.props.onError).toHaveBeenCalledWith(
    "dohc could not confirm this change.",
    expect.objectContaining({ message: "Lost reply" }),
    expect.any(Function),
    expect.any(String),
  );
  fail = false;
  fireEvent.click(list.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(screen.queryByRole("group", { name: "Changes dohc did not confirm" })).toBeNull(),
  );
  const edits = invoke.mock.calls
    .map(([request]) => request)
    .filter((request) => request.operationId === "edit");
  expect(edits).toHaveLength(2);
  expect(edits[1]).toEqual(edits[0]);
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
        <WidgetFrame key={value.viewId} title={value.name} expand={null} actions={[]}>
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
it("keeps field management on compact placements and offers an unset Calendar only to editors", async () => {
  const onReviewSchema = vi.fn();
  const onAddDateField = vi.fn();
  const change = vi.fn();
  const withoutDate = {
    ...dataset,
    tables: [
      {
        ...dataset.tables[0]!,
        fields: [
          dataset.tables[0]!.fields[0]!,
          {
            fieldId: "status",
            name: "Notes",
            type: "text" as const,
            required: false,
            unique: false,
          },
        ],
      },
    ],
  };
  const invoke = async ({ input }: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
    const { range } = input as Record<string, AppBackendJson>;
    return {
      result: range
        ? { ...empty, range }
        : { ...empty, rows: [{ id: 1, version: 1, values: { name: "Blue", status: "In stock" } }] },
    };
  };
  const show = (kind: "table" | "calendar", editor: boolean, dated = false, panel = false) => (
    <WidgetFrame title="Stock" expand={null} actions={[]}>
      <TransactionalCollectionPage
        workspaceId="w"
        dataset={dated ? dataset : withoutDate}
        tableId="table"
        invoke={invoke}
        onError={vi.fn()}
        owner
        onReviewSchema={editor ? onReviewSchema : undefined}
        onAddDateField={editor ? onAddDateField : undefined}
        automations={{ open: panel, count: 1, onToggle: vi.fn(), close: vi.fn() }}
        panel={panel ? () => <div>Automation editor</div> : undefined}
        placementView={{
          compact: true,
          value: { ...board, kind, groupBy: undefined },
          change,
        }}
      />
    </WidgetFrame>
  );
  const { rerender } = render(show("table", false));
  await screen.findByRole("button", { name: "Open Blue" });
  expect(screen.queryByRole("grid")).toBeNull();
  const menu = screen.getByRole("button", { name: "Widget settings" });
  fireEvent.click(menu);
  expect(screen.queryByRole("menuitem", { name: "Fields and names", hidden: true })).toBeNull();
  expect(screen.queryByRole("menuitemradio", { name: "Calendar", hidden: true })).toBeNull();
  rerender(show("table", true));
  fireEvent.click(screen.getByRole("menuitem", { name: "Fields and names", hidden: true }));
  expect(onReviewSchema).toHaveBeenCalledOnce();
  rerender(show("table", true, false, true));
  await screen.findByText("Automation editor");
  rerender(show("calendar", true));
  fireEvent.click(await screen.findByRole("button", { name: "Add a date field" }));
  expect(onAddDateField).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  rerender(show("calendar", true, true));
  await screen.findByTestId("calendar");
  expect(change).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "calendar", dateField: "date" }),
  );
  expect(screen.getByRole("button", { name: "Show by Date" }).title).toBe("Calendar date");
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
it.each(["local", "saved"])(
  "regroups a %s board with the filters currently shown",
  async (kind) => {
    const rows = ["River", "Forest"].map((name, id) => ({
      id: id + 1,
      version: 1,
      values: { name, status: "Todo" },
    }));
    const initial = { ...board, filters: [{ fieldId: "name", value: "River" }] };
    const { rerender, props } = setup(
      async (request): Promise<{ result: AppBackendJson }> => {
        const { groupBy, group, filters } = request.input as {
          groupBy?: string;
          group?: { fieldId: "status" | "name"; value: string };
          filters?: Array<{ value: string }>;
        };
        const matches = rows.filter(
          ({ values }) => !filters?.length || values.name === filters[0]!.value,
        );
        if (groupBy)
          return {
            result: {
              groupBy,
              groups: matches.map(({ values }) => values.name),
              nextGroupCursor: null,
            },
          };
        return {
          result: {
            ...empty,
            ...(group ? { group } : {}),
            rows: matches.filter(({ values }) => !group || values[group.fieldId] === group.value),
          },
        };
      },
      kind === "saved" ? initial : { ...initial, kind: "table" },
    );
    const click = async (name: string) => {
      await enabled(name);
      fireEvent.click(screen.getByRole("button", { name }));
    };
    if (kind === "saved") {
      function show(activeView: CollectionTableView) {
        rerender(
          <TransactionalCollectionPage
            {...props}
            activeView={activeView}
            views={{
              list: [activeView],
              busy: false,
              select: vi.fn(),
              create: vi.fn(),
              rename: vi.fn(),
              remove: vi.fn(),
              setField: (_id, field) => show({ ...activeView, ...field }),
              edit: vi.fn(),
              manage: vi.fn(),
            }}
          />,
        );
      }
      show(initial);
    } else await click("Board");
    await screen.findByText("River");
    expect(screen.queryByText("Forest")).toBeNull();
    await click("Clear");
    await screen.findByText("Forest");
    await click("Group by Status");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Name" }));
    await screen.findByRole("region", { name: "River" });
    expect(screen.getByRole("region", { name: "Forest" })).toBeTruthy();
    await click("Filter");
    fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "River" } });
    await click("Apply filter");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Forest" })).toBeNull());
    await click("Group by Name");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Status" }));
    await screen.findByRole("region", { name: "Todo" });
    expect(screen.getByText("River")).toBeTruthy();
    expect(screen.queryByText("Forest")).toBeNull();
  },
);

it("keeps the chosen week and restarts pagination when the calendar's filters change", async () => {
  const pages: Array<Record<string, AppBackendJson>> = [];
  setup(async (request) => {
    const input = request.input as Record<string, AppBackendJson>;
    const range = input.range as { fieldId: string; start: string; end: string };
    pages.push(input);
    const id = input.after ? 2 : 1;
    return {
      result: {
        rows: [{ id, version: 1, values: { date: range.start, name: "River" } }],
        range,
        nextCursor: input.after ? null : { id, value: range.start },
      },
    };
  }, calendar);
  const click = async (name: string) => {
    await enabled(name);
    fireEvent.click(screen.getByRole("button", { name }));
  };
  await click("January");
  await click("Week");
  await click("Next records in this calendar");
  await viewIdle("calendar");
  expect(pages.at(-1)?.after).toBeTruthy();
  const january = pages.at(-1)?.range;
  await click("Filter");
  fireEvent.change(screen.getByLabelText("Filter value"), { target: { value: "River" } });
  await click("Apply filter");
  const expectWeek = async () => {
    await viewIdle("calendar");
    const shown = screen.getByTestId("calendar");
    expect(shown.dataset.viewMode).toBe("week");
    expect(shown.dataset.month).toBe("2027-1");
    expect(pages.at(-1)?.range).toEqual(january);
    expect(pages.at(-1)?.after).toBeUndefined();
  };
  await expectWeek();
  expect(pages.at(-1)?.filters).toEqual([{ fieldId: "name", value: "River" }]);
  await click("Clear");
  await expectWeek();
  expect(pages.at(-1)?.filters).toBeUndefined();
});
it("ignores reads from a previous workspace", async () => {
  const pending = deferred<{ result: AppBackendJson }>();
  const invoke = vi.fn(async (request: TransactionalInvoke) =>
    request.workspaceId === "w"
      ? pending.promise
      : { result: { ...empty, range: (request.input as Record<string, AppBackendJson>).range! } },
  );
  const result = setup(invoke, calendar);
  await waitFor(() => expect(invoke).toHaveBeenCalled());
  result.rerender(<TransactionalCollectionPage {...result.props} workspaceId="next" />);
  await screen.findByRole("button", { name: "January" });
  await act(async () =>
    pending.resolve({
      result: {
        rows: [{ id: "private", version: 1, values: { name: "Private" } }],
        nextCursor: null,
      },
    }),
  );
  expect(result.props.onError).not.toHaveBeenCalled();
  expect(screen.queryByText("private")).toBeNull();
});
it("reads an open Calendar record by its id once an automation moves it out of the shown month, and says when it is gone", async () => {
  const table = dataset.tables[0]!;
  const keyed: TransactionalDatasetDescription = {
    ...dataset,
    tables: [
      {
        ...table,
        primaryKeyFieldId: "key",
        fields: [
          {
            fieldId: "key",
            name: "Record ID",
            type: "text",
            required: true,
            unique: true,
            generated: "record-id",
          },
          ...table.fields,
        ],
      },
    ],
    operations: dataset.operations.map((operation) =>
      operation.kind === "read"
        ? { ...operation, fieldIds: ["key", ...operation.fieldIds] }
        : operation,
    ),
  };
  const day = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const now = new Date(),
    inMonth = day(new Date(now.getFullYear(), now.getMonth(), 15)),
    later = day(new Date(now.getFullYear(), now.getMonth() + 3, 15));
  let date: string | null = inMonth;
  const invoke = vi.fn(
    async (request: TransactionalInvoke): Promise<{ result: AppBackendJson }> => {
      const input = request.input as Record<string, AppBackendJson>;
      const row = {
        id: 7,
        version: date === inMonth ? 1 : 2,
        values: { key: "7", name: "Pay rent", status: "Todo", date },
      };
      if (input.filters) return { result: { rows: date === null ? [] : [row], nextCursor: null } };
      const range = input.range as { start: string; end: string };
      return {
        result: {
          range: input.range!,
          rows: date !== null && date >= range.start && date < range.end ? [row] : [],
          nextCursor: null,
        },
      };
    },
  );
  const props = {
    workspaceId: "w",
    dataset: keyed,
    tableId: "table",
    invoke,
    onError: vi.fn(),
    onNotice: vi.fn(),
    activeView: calendar,
  };
  const { rerender } = render(<TransactionalCollectionPage {...props} />);
  await viewIdle("calendar");
  fireEvent.click(screen.getByRole("button", { name: "Show 7" }));
  const details = () => screen.getByRole("complementary");
  expect(screen.getByTestId("calendar").getAttribute("data-open-record")).toBe("7");
  expect(details().textContent).toContain(shortDate(inMonth));
  date = later;
  rerender(<TransactionalCollectionPage {...props} recordsChanged={1} />);
  await waitFor(() => expect(details().textContent).toContain(shortDate(later)));
  expect(
    invoke.mock.calls.some(
      ([request]) =>
        JSON.stringify((request.input as Record<string, AppBackendJson>).filters) ===
        JSON.stringify([{ fieldId: "key", value: 7 }]),
    ),
  ).toBe(true);
  date = null;
  rerender(<TransactionalCollectionPage {...props} recordsChanged={2} />);
  await waitFor(() =>
    expect(details().textContent).toContain("This record is no longer in this Collection."),
  );
  expect(details().textContent).not.toContain(shortDate(later));
  expect(props.onError).not.toHaveBeenCalled();
});
describe("when the Collection's rules change", () => {
  const revision = (n: number, fields = dataset.tables[0]!.fields) => ({
    ...dataset,
    revision: n,
    revisionSha256: String(n).repeat(64),
    tables: [{ ...dataset.tables[0]!, fields }],
  });
  const notes = {
    fieldId: "notes",
    name: "Notes",
    type: "text" as const,
    required: false,
    unique: false,
  };
  const answer = (request: TransactionalInvoke, name: string) => {
    const group = (request.input as Record<string, AppBackendJson>).group as {
      fieldId: string;
      value: string;
    };
    return {
      result: {
        ...empty,
        group,
        rows:
          group.value === "Todo" ? [{ id: 1, version: 1, values: { name, status: "Todo" } }] : [],
      },
    };
  };
  it("shows the refusal and Try again when the board's read under new rules fails", async () => {
    const refusal = Error("The read action changed.");
    const invoke = vi.fn(async (request: TransactionalInvoke) => {
      if (request.revision === 2) throw refusal;
      return answer(request, "First task");
    });
    const result = setup(invoke);
    await screen.findByText("First task");
    result.rerender(
      <TransactionalCollectionPage
        {...result.props}
        dataset={revision(2, [...dataset.tables[0]!.fields, notes])}
      />,
    );
    await waitFor(() =>
      expect(result.props.onError).toHaveBeenCalledWith(
        "dohc could not open this view.",
        refusal,
        expect.any(Function),
        expect.anything(),
      ),
    );
    expect(screen.queryByText("First task")).toBeNull();
  });
});
