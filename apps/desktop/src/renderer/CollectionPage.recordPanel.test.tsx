// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render as renderBare,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type {
  CollectionRecord,
  CollectionRecordGroup,
  CollectionSchema,
  CollectionValue,
} from "@dohc/workspace-contracts";
import type {
  GetCollectionResult,
  QueryCollectionRecordsPayload,
  QueryCollectionRecordsResult,
  WorkspaceActivityEvent,
} from "../ipc/bridgeContract";
import { CollectionPage, type CollectionPageProps } from "./CollectionPage";
import { FIND_RECORD_LIMIT, FIND_RECORD_PAGE } from "./collections/findCollectionRecord";
import { resetAutomationButtonsForTests } from "./collections/useAutomationButtons";
import {
  beginCollectionWriteOperation,
  CollectionFieldWriteHost,
  collectionWriteFailures,
  resetCollectionFieldWritesForTests,
  retainedCollectionFieldWritePaths,
} from "./collections/recordFieldWrites";
import {
  closeCollectionChangeShellsForTests,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import type { CollectionCellChange } from "@dohc/collection-views";
import type { UseEngineDoc } from "./collab/useEngineDoc";
import { deferred } from "../testing/deferred";
import { TextNotSavedError } from "./shell/copyDetails";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="test">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

// A document Collection's record, open in the panel beside its view. The
// page, the panel, the fields and the write queue are real. The record's
// body is the shell's to draw, so a stand-in shows which file it was asked for.

// The board's drag library and the table's virtualizer need what jsdom lacks (CollectionPage.test.tsx).
vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});

const docMock = vi.hoisted(() => ({ current: null as UseEngineDoc | null }));
vi.mock("./collab/useEngineDoc", () => ({
  useEngineDoc: (): unknown => {
    if (docMock.current === null) throw new Error("docMock.current unset");
    return docMock.current;
  },
}));
const enqueued = vi.hoisted(() => ({ changes: [] as CollectionCellChange[] }));
vi.mock("./collections/recordFieldWrites", async (original) => {
  const actual = await original<typeof import("./collections/recordFieldWrites")>();
  return {
    ...actual,
    enqueueCollectionFieldWrite: (
      ...args: Parameters<typeof actual.enqueueCollectionFieldWrite>
    ) => {
      enqueued.changes.push(args[2]);
      return actual.enqueueCollectionFieldWrite(...args);
    },
  };
});
vi.mock("./collections/recordSourceCheck", () => ({
  useRecordSourceCheck: () => ({ state: "clear", contentHash: "c".repeat(64) }),
}));
// The ⚡ panel stands aside. It answers a close ask as the real one does: it closes, or, while it
// holds a draft the person keeps, it stays and says so.
vi.mock("./collections/AutomationsPanel", async (original) => {
  const actual = await original<typeof import("./collections/AutomationsPanel")>();
  const { useEffect, useRef, useState } = await import("react");
  return {
    ...actual,
    AutomationsPanel: (props: {
      closeAsk?: number;
      onClose: () => void;
      onStayed?: () => void;
    }) => {
      const [draft, setDraft] = useState(false);
      const answered = useRef(props.closeAsk ?? 0);
      useEffect(() => {
        const ask = props.closeAsk ?? 0;
        if (ask <= answered.current) return;
        answered.current = ask;
        if (draft) props.onStayed?.();
        else props.onClose();
      }, [props.closeAsk]);
      return (
        <aside aria-label="Automations">
          <label>
            <input
              type="checkbox"
              checked={draft}
              onChange={(event) => setDraft(event.target.checked)}
            />
            Holds a draft
          </label>
        </aside>
      );
    },
  };
});

function engineDoc(partial: Partial<UseEngineDoc>): UseEngineDoc {
  return {
    available: false,
    opening: false,
    doc: null,
    saveState: { kind: "saved-here" },
    saveError: null,
    readOnlyWhileEditing: false,
    deletedWhileEditing: false,
    ...partial,
  } as UseEngineDoc;
}
function liveDoc(id = "rec-1"): Y.Doc {
  const doc = new Y.Doc();
  doc.getMap("frontmatter").set("id", id);
  docMock.current = engineDoc({ available: true, doc });
  return doc;
}

const offsets = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 600 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 900 });
});
afterEach(() => {
  cleanup();
  resetAutomationButtonsForTests();
  vi.unstubAllGlobals();
  docMock.current = null;
  resetCollectionFieldWritesForTests();
  enqueued.changes = [];
  for (const [name, descriptor] of Object.entries(offsets)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
});

const TASKS: CollectionSchema = {
  name: "Tasks",
  description: null,
  fields: [
    { name: "title", type: "text" },
    { name: "done", type: "checkbox" },
    { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
    { name: "notes", type: "text" },
  ],
  views: [],
};
const value = (field: string, held: CollectionValue) => ({
  field,
  value: held,
  validation: { status: "valid" as const },
  resolvedRelations: [],
});
function task(
  id: string,
  title: string | null,
  path = `tasks/${title ?? id}.md`,
): CollectionRecord {
  return {
    id,
    path,
    conflicted: false,
    values: [
      value("title", title),
      value("done", false),
      value("tags", ["alpha"]),
      value("notes", null),
    ],
  };
}

const SUMMARY = { path: "tasks", objectId: "object-test", status: "valid" as const, reasons: [] };
function makeBridge(
  records: CollectionRecord[],
  schema: CollectionSchema = TASKS,
  groups?: () => CollectionRecordGroup[],
) {
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  return {
    records,
    changed: () => {
      for (const listener of [...listeners])
        listener({ workspaceId: "ws-1", paths: ["tasks/Plan.md"] });
    },
    getCollection: vi.fn(async (): Promise<GetCollectionResult> => ({
      ...SUMMARY,
      schema,
      recordCount: records.length,
    })),
    // Pages as the engine does: `limit` records after the cursor's record, and a cursor while more remain.
    queryCollectionRecords: vi.fn(
      async (params: QueryCollectionRecordsPayload): Promise<QueryCollectionRecordsResult> => {
        const limit = params.limit ?? 100;
        const from = params.cursor
          ? records.findIndex((record) => record.id === params.cursor?.recordId) + 1
          : 0;
        const page = records.slice(from, from + limit),
          last = page.at(-1);
        return {
          collection: SUMMARY,
          records: page,
          groups: params.groupBy && groups ? groups() : null,
          nextCursor:
            last && from + limit < records.length
              ? { sortValues: [], recordPath: last.path, recordId: last.id }
              : null,
        };
      },
    ),
    onWorkspaceActivity: vi.fn((listener: (event: WorkspaceActivityEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    listCollections: vi.fn(async () => ({ collections: [SUMMARY] })),
    listCollectionAutomations: vi.fn(async () => ({ status: "missing" as const })),
    listAutomationPeople: vi.fn(async () => ({ status: "unavailable" as const })),
    listAutomationButtons: vi.fn(async () => ({ buttons: [] })),
    listAutomationHolds: vi.fn(async () => ({ holds: [], unreadable: false })),
    onCollectionAutomationsChanged: vi.fn(() => () => undefined),
    onAutomationRunSettled: vi.fn(() => () => undefined),
    onAutomationRunWaiting: vi.fn(() => () => undefined),
    openExternalUrl: vi.fn(async () => undefined),
  };
}
/** The queries that looked for the open record by its id, and not the view's own. */
const searches = (bridge: ReturnType<typeof makeBridge>) =>
  bridge.queryCollectionRecords.mock.calls.filter(([params]) => params.limit === FIND_RECORD_PAGE);
/** How many records each read for the open record asked for, in order. The view's own queries name no number. */
const lookups = (bridge: ReturnType<typeof makeBridge>) =>
  bridge.queryCollectionRecords.mock.calls.flatMap(([params]) =>
    params.limit === undefined ? [] : [params.limit],
  );

const body = (path: string) => (
  <div data-testid="record-body" data-path={path}>
    <div data-testid="body-text" contentEditable suppressContentEditableWarning tabIndex={0} />
    <button type="button">Source</button>
  </div>
);

function page(props: Partial<CollectionPageProps> = {}) {
  return (
    <>
      <CollectionPage
        workspaceId="ws-1"
        collectionPath="tasks"
        activeViewName={null}
        onActiveViewChange={() => undefined}
        onNewRecord={() => undefined}
        onOpenRecord={() => undefined}
        onOpenFile={() => undefined}
        onOpenScheduleSettings={() => undefined}
        onError={() => undefined}
        onNotice={() => undefined}
        automationFocus={null}
        onAutomationFocused={() => undefined}
        renderRecordBody={body}
        {...props}
      />
      <CollectionFieldWriteHost />
    </>
  );
}
function renderPage(
  bridge: ReturnType<typeof makeBridge>,
  props: Partial<CollectionPageProps> = {},
) {
  vi.stubGlobal("dohcDesktop", bridge);
  return render(page(props));
}

const grid = () => screen.getByRole("grid");
const rowAt = (row: number) =>
  grid().querySelector<HTMLElement>(`[role="row"][data-index="${row}"]`)!;
function cell(field: string, row = 0): HTMLElement {
  const column = within(grid())
    .getAllByRole("columnheader")
    .findIndex((header) => header.textContent === field);
  const found =
    column < 0 ? undefined : rowAt(row).querySelectorAll<HTMLElement>('[role="gridcell"]')[column];
  if (!found) throw new Error(`no ${field} cell in row ${row}`);
  return found;
}
const marked = () =>
  [...grid().querySelectorAll('[role="row"][aria-current="true"]')].map((row) =>
    row.getAttribute("data-index"),
  );
const panel = () => screen.getByRole("complementary");
const sides = () =>
  screen.queryAllByRole("complementary").map((side) => side.getAttribute("aria-label"));
function open(name: string): HTMLElement {
  const control = screen.getByRole("button", { name: `Open ${name}` });
  control.focus();
  fireEvent.click(control);
  return control;
}
const property = (field: string) => within(panel()).getByRole("group", { name: field });
const propertyValue = (field: string) => within(property(field)).getAllByRole("button")[0]!;
const propertyEditor = (field: string) =>
  property(field).querySelector<HTMLElement>("[data-cell-editor]");
const propertyInput = (field: string) =>
  propertyEditor(field)!.querySelector<HTMLInputElement>("input")!;
const nameButton = () => within(within(panel()).getByRole("heading")).getByRole("button");
const nameInput = () => within(panel()).getByRole<HTMLInputElement>("textbox", { name: "title" });
const cellInput = () => grid().querySelector<HTMLInputElement>("[data-cell-editor] input")!;
/** Takes the Collection's page off the screen with no press, as closing its tab from the keyboard does. The write host stays. */
const closePage = (view: ReturnType<typeof renderPage>) =>
  view.rerender(
    <>
      {null}
      <CollectionFieldWriteHost />
    </>,
  );
const shownBody = () => within(panel()).getByTestId("record-body");

describe("a document record's panel", () => {
  it("opens a record beside the table from its row and from Ctrl+Enter on a selected cell, marks its row, and leaves the table in use and its rows as they were", async () => {
    const doc = liveDoc();
    const onOpenRecord = vi.fn(),
      onOpenRecordChange = vi.fn();
    renderPage(makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]), {
      onOpenRecord,
      onOpenRecordChange,
    });
    await screen.findByRole("button", { name: "Open Plan" });
    const row = rowAt(0),
      tick = within(row).getByRole("checkbox");

    open("Plan");
    const record = screen.getByRole("complementary", { name: "Plan" });
    expect(document.activeElement).toBe(record);
    expect(within(record).getByRole("heading", { name: "Plan" })).toBeTruthy();
    expect(onOpenRecord).not.toHaveBeenCalled();
    expect(onOpenRecordChange).toHaveBeenLastCalledWith("rec-1");
    expect(marked()).toEqual(["0"]);

    fireEvent.keyDown(within(record).getByRole("separator", { name: "Resize record" }), {
      key: "ArrowLeft",
    });
    expect(rowAt(0)).toBe(row);
    expect(within(rowAt(0)).getByRole("checkbox")).toBe(tick);

    fireEvent.click(cell("done", 1));
    fireEvent.keyDown(grid(), { key: "Enter", ctrlKey: true });
    expect(sides()).toEqual(["Socks"]);
    expect(onOpenRecordChange).toHaveBeenLastCalledWith("rec-2");
    expect(marked()).toEqual(["1"]);
    fireEvent.click(within(rowAt(0)).getByRole("checkbox"));
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(true));

    fireEvent.click(within(panel()).getByRole("button", { name: "Close record" }));
    expect(sides()).toEqual([]);
    expect(onOpenRecordChange).toHaveBeenLastCalledWith(null);
    expect(marked()).toEqual([]);
    expect(rowAt(0)).toBe(row);
  });

  it("opens a board card's record in the panel and marks the card", async () => {
    const schema: CollectionSchema = {
      ...TASKS,
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "select", options: ["Todo"] },
      ],
      views: [
        {
          name: "Board",
          kind: "board",
          groupBy: "status",
          sort: [],
          visibleFields: null,
          dateField: null,
        },
      ],
    };
    const plan: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [value("title", "Plan"), value("status", "Todo")],
    };
    const onOpenRecord = vi.fn();
    renderPage(
      makeBridge([plan], schema, () => [{ value: "Todo", records: [plan] }]),
      { onOpenRecord },
    );
    fireEvent.click(await screen.findByRole("listitem", { name: "Plan" }));
    expect(sides()).toEqual(["Plan"]);
    expect(screen.getByRole("listitem", { name: "Plan" }).getAttribute("aria-current")).toBe(
      "true",
    );
    expect(shownBody().dataset.path).toBe("tasks/Plan.md");
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("opens a calendar entry's record in the panel and marks the entry", async () => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const schema: CollectionSchema = {
      ...TASKS,
      fields: [
        { name: "title", type: "text" },
        { name: "due", type: "date" },
      ],
      views: [
        {
          name: "Calendar",
          kind: "calendar",
          groupBy: null,
          sort: [],
          visibleFields: null,
          dateField: "due",
        },
      ],
    };
    const plan: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [value("title", "Plan"), value("due", today)],
    };
    const onOpenRecord = vi.fn();
    renderPage(makeBridge([plan], schema), { onOpenRecord });
    fireEvent.click(await screen.findByText("Plan"));
    expect(sides()).toEqual(["Plan"]);
    expect(document.querySelector(".rbc-event")?.className).toContain("ring-2");
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("shows the record's name, a row for each other field of the Collection, then the page of the record's own file", async () => {
    renderPage(makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]));
    await screen.findByRole("button", { name: "Open Plan" });
    open("Socks");
    expect(within(panel()).getByRole("heading", { name: "Socks" })).toBeTruthy();
    // The name is the heading, so its field has no row.
    expect(
      within(panel())
        .getAllByRole("group")
        .map((row) => row.getAttribute("data-property")),
    ).toEqual(["done", "tags", "notes"]);
    expect(shownBody().dataset.path).toBe("tasks/Socks.md");
    expect(
      property("notes").compareDocumentPosition(shownBody()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("writes a field changed in the panel as the table's cell does, with a pick the index has not shown yet", async () => {
    const doc = liveDoc();
    doc.getMap("frontmatter").set("tags", ["alpha"]);
    const view = renderPage(makeBridge([task("rec-1", "Plan")]));
    // The queue sends its next write once the live document has saved the one before.
    const saves = () => {
      for (const kind of ["saving", "saved-here"] as const) {
        docMock.current = engineDoc({ available: true, doc, saveState: { kind } });
        view.rerender(page());
      }
    };
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");

    fireEvent.click(within(property("done")).getByRole("checkbox"));
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(true));
    saves();

    fireEvent.click(propertyValue("notes"));
    fireEvent.change(propertyInput("notes"), { target: { value: "Buy wool" } });
    fireEvent.keyDown(propertyInput("notes"), { key: "Enter" });
    await waitFor(() => expect(doc.getMap("frontmatter").get("notes")).toBe("Buy wool"));
    saves();

    // A picker saves its picks on a press away. The second pick adds to the first, which the Collection's index has not shown yet.
    for (const tag of ["beta", "gamma"]) {
      fireEvent.click(propertyValue("tags"));
      fireEvent.click(screen.getByRole("option", { name: tag }));
      fireEvent.pointerDown(document.body);
      saves();
    }
    await waitFor(() =>
      expect(doc.getMap("frontmatter").get("tags")).toEqual(["alpha", "beta", "gamma"]),
    );
  });

  it("shows a change from the panel that dohc did not save where the table's cell shows it", async () => {
    docMock.current = engineDoc({ available: false });
    renderPage(makeBridge([task("rec-1", "Plan")]));
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");
    fireEvent.click(within(property("done")).getByRole("checkbox"));
    expect((await screen.findByTestId("collection-write-error")).textContent).toBe(
      "dohc did not save this change.",
    );
    expect(sides()).toEqual(["Plan"]);
  });

  it("renames a record in its heading where its name is a text field, through the cell's write", async () => {
    const doc = liveDoc();
    renderPage(makeBridge([task("rec-1", "Plan")]));
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");
    fireEvent.click(nameButton());
    const input = within(panel()).getByRole("textbox", { name: "title" });
    fireEvent.change(input, { target: { value: "Plan B" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(doc.getMap("frontmatter").get("title")).toBe("Plan B"));
  });

  it("opens the heading of a record with no name yet for typing, empty over Untitled, and saves to the title field", async () => {
    const doc = liveDoc();
    renderPage(makeBridge([task("rec-1", null, "tasks/Draft.md")]));
    await screen.findByRole("button", { name: "Open Draft" });
    open("Draft");
    const draft = screen.getByRole("complementary", { name: "Draft" });
    fireEvent.click(
      within(within(draft).getByRole("heading", { name: "Untitled" })).getByRole("button"),
    );
    const empty = within(draft).getByRole<HTMLInputElement>("textbox", { name: "title" });
    expect(empty.value).toBe("");
    expect(empty.placeholder).toBe("Untitled");
    expect(document.querySelector('[data-property="title"]')).toBeNull();
    fireEvent.change(empty, { target: { value: "Drafted" } });
    fireEvent.keyDown(empty, { key: "Enter" });
    await waitFor(() => expect(doc.getMap("frontmatter").get("title")).toBe("Drafted"));
  });

  it("keeps the plain heading for a record of a Collection with no title or name field", async () => {
    const schema = { ...TASKS, fields: TASKS.fields.filter((field) => field.name !== "title") };
    const untitled = {
      ...task("rec-2", null, "tasks/Draft.md"),
      values: task("rec-2", null, "tasks/Draft.md").values.filter(
        (entry) => entry.field !== "title",
      ),
    };
    renderPage(makeBridge([untitled], schema));
    await screen.findByRole("button", { name: "Open Draft" });
    open("Draft");
    const heading = within(screen.getByRole("complementary", { name: "Draft" })).getByRole(
      "heading",
      { name: "Draft" },
    );
    expect(within(heading).queryByRole("button")).toBeNull();
  });

  it("closes the innermost thing on Escape, leaves Escape to text typed in the body, and returns focus to what opened the record", async () => {
    renderPage(makeBridge([task("rec-1", "Plan")]));
    await screen.findByRole("button", { name: "Open Plan" });
    const opener = open("Plan");
    const record = panel();

    fireEvent.click(propertyValue("notes"));
    fireEvent.keyDown(propertyInput("notes"), { key: "Escape" });
    expect(propertyEditor("notes")).toBeNull();
    expect(panel()).toBe(record);

    fireEvent.click(nameButton());
    fireEvent.keyDown(within(record).getByRole("textbox", { name: "title" }), { key: "Escape" });
    expect(within(record).queryByRole("textbox")).toBeNull();
    expect(panel()).toBe(record);

    const text = within(record).getByTestId("body-text");
    text.focus();
    fireEvent.keyDown(text, { key: "Escape" });
    fireEvent.keyDown(text, { key: "Escape" });
    expect(panel()).toBe(record);
    expect(document.activeElement).toBe(text);

    // An input method's Escape belongs to its composition.
    fireEvent.keyDown(record, { key: "Escape", keyCode: 229 });
    expect(panel()).toBe(record);

    fireEvent.keyDown(within(record).getByRole("button", { name: "Source" }), { key: "Escape" });
    expect(sides()).toEqual([]);
    expect(document.activeElement).toBe(opener);
  });

  it("closes the open record before the table clears its selection", async () => {
    renderPage(makeBridge([task("rec-1", "Plan")]));
    await screen.findByRole("button", { name: "Open Plan" });
    fireEvent.click(cell("done"));
    fireEvent.keyDown(grid(), { key: "Enter", ctrlKey: true });
    expect(document.activeElement).toBe(panel());
    grid().focus();
    fireEvent.keyDown(grid(), { key: "Escape" });
    expect(sides()).toEqual([]);
    expect(cell("done").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(grid());
    fireEvent.keyDown(grid(), { key: "Escape" });
    expect(cell("done").getAttribute("aria-selected")).toBeNull();
  });

  it("opens the record the shell kept by its id without taking focus, and keeps it through a rename of its file", async () => {
    const onOpenRecordChange = vi.fn();
    const bridge = makeBridge([task("rec-1", "Plan")]);
    renderPage(bridge, { initialOpenRecord: "rec-1", onOpenRecordChange });
    const record = await screen.findByRole("complementary", { name: "Plan" });
    expect(record.contains(document.activeElement)).toBe(false);
    expect(marked()).toEqual(["0"]);
    expect(shownBody().dataset.path).toBe("tasks/Plan.md");

    bridge.records[0] = task("rec-1", "Plan", "tasks/archive/Plan 2026.md");
    act(() => bridge.changed());
    await waitFor(() => expect(shownBody().dataset.path).toBe("tasks/archive/Plan 2026.md"));
    expect(panel()).toBe(record);
    expect(record.contains(document.activeElement)).toBe(false);
    expect(onOpenRecordChange).not.toHaveBeenCalled();
  });

  it("says in one line that a kept record is gone or could not be read, offers Close, and shows no other record", async () => {
    const onOpenRecordChange = vi.fn();
    renderPage(makeBridge([task("rec-1", "Plan")]), {
      initialOpenRecord: "rec-9",
      onOpenRecordChange,
    });
    const gone = await within(
      await screen.findByRole("complementary", { name: "Record" }),
    ).findByText("This record is no longer in this Collection.");
    expect(gone.getAttribute("role")).toBe("status");
    expect(within(panel()).queryByRole("heading")).toBeNull();
    expect(within(panel()).queryByTestId("record-body")).toBeNull();
    fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    expect(sides()).toEqual([]);
    expect(onOpenRecordChange).toHaveBeenLastCalledWith(null);
    cleanup();

    const failing = makeBridge([task("rec-1", "Plan")]);
    const read = failing.queryCollectionRecords.getMockImplementation()!;
    failing.queryCollectionRecords.mockImplementation(async (params) => {
      if (params.limit === FIND_RECORD_PAGE) throw new Error("Lost reply");
      return read(params);
    });
    renderPage(failing, { initialOpenRecord: "rec-9" });
    expect(
      await screen.findByText("dohc could not read this record. Close it, then open it again."),
    ).toBeTruthy();
    expect(within(panel()).queryByRole("heading")).toBeNull();
  });

  it("finds a kept record the table has not loaded by its id, and reads only that record again when the Collection changes", async () => {
    const records = Array.from({ length: 600 }, (_, index) =>
      task(`rec-${index}`, `Task ${index}`),
    );
    const bridge = makeBridge(records);
    renderPage(bridge, { initialOpenRecord: "rec-550" });
    const record = await screen.findByRole("complementary", { name: "Task 550" });
    expect(shownBody().dataset.path).toBe("tasks/Task 550.md");
    expect(screen.queryByRole("button", { name: "Open Task 550" })).toBeNull();
    expect(lookups(bridge)).toEqual([FIND_RECORD_PAGE, FIND_RECORD_PAGE]);

    records[550] = task("rec-550", "Task 550, done", "tasks/Task 550.md");
    act(() => bridge.changed());
    await screen.findByRole("complementary", { name: "Task 550, done" });
    expect(panel()).toBe(record);
    expect(lookups(bridge)).toEqual([FIND_RECORD_PAGE, FIND_RECORD_PAGE, 1]);
    expect(bridge.queryCollectionRecords).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      collectionPath: "tasks",
      resolveRelations: true,
      limit: 1,
      cursor: { sortValues: [], recordPath: "tasks/Task 549.md", recordId: "rec-549" },
    });

    records.splice(550, 0, task("rec-new", "Task 549a"));
    act(() => bridge.changed());
    await waitFor(() =>
      expect(lookups(bridge)).toEqual([
        FIND_RECORD_PAGE,
        FIND_RECORD_PAGE,
        1,
        1,
        FIND_RECORD_PAGE,
        FIND_RECORD_PAGE,
      ]),
    );
    records[551] = task("rec-550", "Task 550, shipped", "tasks/Task 550.md");
    act(() => bridge.changed());
    await screen.findByRole("complementary", { name: "Task 550, shipped" });
    expect(lookups(bridge).slice(6)).toEqual([1]);
    expect(bridge.queryCollectionRecords.mock.lastCall?.[0].cursor?.recordId).toBe("rec-new");
  });

  it("keeps where a record was while the table holds it, so a refresh that drops its row reads one record", async () => {
    const records = Array.from({ length: 150 }, (_, index) =>
      task(`rec-${index}`, `Task ${index}`),
    );
    const bridge = makeBridge(records);
    renderPage(bridge, { initialOpenRecord: "rec-120" });
    await screen.findByRole("complementary", { name: "Task 120" });
    expect(lookups(bridge)).toEqual([FIND_RECORD_PAGE]);
    grid().scrollTop = 2800;
    fireEvent.scroll(grid());
    await waitFor(() => expect(grid().getAttribute("aria-rowcount")).toBe("151"));

    records[120] = task("rec-120", "Task 120, done", "tasks/Task 120.md");
    act(() => bridge.changed());
    await screen.findByRole("complementary", { name: "Task 120, done" });
    expect(lookups(bridge).filter((limit) => limit === FIND_RECORD_PAGE)).toHaveLength(1);
  });

  it("stops reading pages for a record the panel no longer shows", async () => {
    const records = Array.from({ length: 1200 }, (_, index) =>
      task(`rec-${index}`, `Task ${index}`),
    );
    const bridge = makeBridge(records);
    const read = bridge.queryCollectionRecords.getMockImplementation()!;
    const firstPage = deferred<void>();
    bridge.queryCollectionRecords.mockImplementation(async (params) => {
      if (params.limit === FIND_RECORD_PAGE && !params.cursor) await firstPage.promise;
      return read(params);
    });
    renderPage(bridge, { initialOpenRecord: "rec-1100" });
    await waitFor(() => expect(searches(bridge)).toHaveLength(1));
    fireEvent.click(within(panel()).getByRole("button", { name: "Close record" }));
    expect(sides()).toEqual([]);
    await act(async () => {
      firstPage.resolve();
      await firstPage.promise;
    });
    records[0] = task("rec-0", "Task 0, done", "tasks/Task 0.md");
    act(() => bridge.changed());
    await screen.findByRole("button", { name: "Open Task 0, done" });
    expect(searches(bridge)).toHaveLength(1);
  });

  it("looks once for a record that is gone, and again only for another record", async () => {
    const records = Array.from({ length: 600 }, (_, index) =>
      task(`rec-${index}`, `Task ${index}`),
    );
    const bridge = makeBridge(records);
    renderPage(bridge, { initialOpenRecord: "rec-gone" });
    await screen.findByText("This record is no longer in this Collection.");
    expect(searches(bridge)).toHaveLength(2);

    records[0] = task("rec-0", "Task 0, done", "tasks/Task 0.md");
    act(() => bridge.changed());
    await screen.findByRole("button", { name: "Open Task 0, done" });
    expect(screen.getByText("This record is no longer in this Collection.")).toBeTruthy();
    expect(lookups(bridge)).toEqual([FIND_RECORD_PAGE, FIND_RECORD_PAGE]);

    open("Task 3");
    records.push(...records.splice(3, 1));
    act(() => bridge.changed());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open Task 3" })).toBeNull());
    await waitFor(() => expect(searches(bridge)).toHaveLength(4));
    expect(sides()).toEqual(["Task 3"]);
  });

  it("never shows one record's fields or body under another record's name when the first is still being looked for", async () => {
    const records = Array.from({ length: 600 }, (_, index) =>
      task(`rec-${index}`, `Task ${index}`),
    );
    records[550] = {
      ...task("rec-550", "Task 550"),
      values: [
        value("title", "Task 550"),
        value("done", true),
        value("tags", ["beta"]),
        value("notes", "Only on Task 550"),
      ],
    };
    const bridge = makeBridge(records);
    const read = bridge.queryCollectionRecords.getMockImplementation()!;
    const lastPage = deferred<void>();
    bridge.queryCollectionRecords.mockImplementation(async (params) => {
      if (params.limit === FIND_RECORD_PAGE && params.cursor) await lastPage.promise;
      return read(params);
    });
    renderPage(bridge, { initialOpenRecord: "rec-550" });
    await waitFor(() => expect(searches(bridge)).toHaveLength(2));
    open("Task 3");
    const shown = () => ({
      name: within(panel()).getByRole("heading").textContent,
      body: shownBody().dataset.path,
      notes: property("notes").textContent,
      done: within(property("done")).getByRole<HTMLInputElement>("checkbox").checked,
    });
    const third = { name: "Task 3", body: "tasks/Task 3.md", notes: "notesEmpty", done: false };
    expect(shown()).toEqual(third);
    await act(async () => {
      lastPage.resolve();
      await lastPage.promise;
    });
    records[0] = task("rec-0", "Task 0, done", "tasks/Task 0.md");
    act(() => bridge.changed());
    await screen.findByRole("button", { name: "Open Task 0, done" });
    expect(shown()).toEqual(third);
    expect(sides()).toEqual(["Task 3"]);
  });

  it("stops looking for a kept record after the search's limit, and says so", async () => {
    const bridge = makeBridge([task("rec-1", "Plan")]);
    const read = bridge.queryCollectionRecords.getMockImplementation()!;
    bridge.queryCollectionRecords.mockImplementation(async (params) =>
      params.limit === FIND_RECORD_PAGE
        ? {
            collection: SUMMARY,
            records: [],
            groups: null,
            nextCursor: { sortValues: [], recordPath: "tasks/Plan.md", recordId: "rec-1" },
          }
        : read(params),
    );
    renderPage(bridge, { initialOpenRecord: "rec-9" });
    expect(
      await screen.findByText(
        "dohc could not find this record in the first 5,000 records. Close it, then open it from its view.",
      ),
    ).toBeTruthy();
    expect(searches(bridge)).toHaveLength(FIND_RECORD_LIMIT / FIND_RECORD_PAGE);

    bridge.records[0] = task("rec-1", "Plan, done", "tasks/Plan.md");
    act(() => bridge.changed());
    await screen.findByRole("button", { name: "Open Plan, done" });
    expect(searches(bridge)).toHaveLength(FIND_RECORD_LIMIT / FIND_RECORD_PAGE);
  });

  it("keeps the record one copy of a tab still shows in the tab's saved entry when another copy closes its own, and never makes one copy follow the other", async () => {
    vi.stubGlobal("dohcDesktop", makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]));
    function TwoCopies() {
      const [kept, setKept] = useState<string | null>(null);
      return (
        <>
          {["Left", "Right"].map((group) => (
            <div key={group} data-testid={group}>
              {page({ initialOpenRecord: kept, onOpenRecordChange: setKept })}
            </div>
          ))}
          <output aria-label="Kept record">{kept ?? "none"}</output>
        </>
      );
    }
    render(<TwoCopies />);
    const copy = (group: string) => within(screen.getByTestId(group));
    const kept = () => screen.getByRole("status", { name: "Kept record" }).textContent;
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Open Plan" })).toHaveLength(2),
    );
    fireEvent.click(copy("Left").getByRole("button", { name: "Open Plan" }));
    expect(kept()).toBe("rec-1");
    expect(copy("Right").queryByRole("complementary")).toBeNull();
    fireEvent.click(copy("Right").getByRole("button", { name: "Open Socks" }));
    expect(kept()).toBe("rec-2");
    expect(copy("Left").getByRole("complementary", { name: "Plan" })).toBeTruthy();
    fireEvent.click(
      within(copy("Right").getByRole("complementary")).getByRole("button", {
        name: "Close record",
      }),
    );
    expect(kept()).toBe("rec-1");
    expect(copy("Right").queryByRole("complementary")).toBeNull();
    fireEvent.click(
      within(copy("Left").getByRole("complementary")).getByRole("button", { name: "Close record" }),
    );
    expect(kept()).toBe("none");
  });

  it("shows one side panel at a time: a record asks the ⚡ panel to close first, opens nothing while that panel keeps a draft, and closes when the ⚡ panel opens", async () => {
    const onOpenRecordChange = vi.fn();
    renderPage(makeBridge([task("rec-1", "Plan")]), { onOpenRecordChange });
    await screen.findByRole("button", { name: "Open Plan" });
    const automations = () => {
      fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Automations" }));
    };
    automations();
    expect(sides()).toEqual(["Automations"]);

    fireEvent.click(screen.getByRole("checkbox", { name: "Holds a draft" }));
    open("Plan");
    expect(sides()).toEqual(["Automations"]);
    expect(onOpenRecordChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Holds a draft" }));
    automations();
    expect(sides()).toEqual([]);
    expect(onOpenRecordChange).not.toHaveBeenCalled();

    automations();
    open("Plan");
    expect(sides()).toEqual(["Plan"]);
    expect(onOpenRecordChange).toHaveBeenLastCalledWith("rec-1");
    automations();
    expect(sides()).toEqual(["Automations"]);
    expect(onOpenRecordChange).toHaveBeenLastCalledWith(null);
  });

  it.each([{ accessEnded: false }, { accessEnded: true }])(
    "offers no edit in the panel of a read-only Collection, with access ended: $accessEnded",
    async ({ accessEnded }) => {
      const doc = liveDoc();
      renderPage(makeBridge([task("rec-1", "Plan")]), { readOnly: true, accessEnded });
      await screen.findByRole("button", { name: "Open Plan" });
      open("Plan");
      expect(
        within(within(panel()).getByRole("heading", { name: "Plan" })).queryByRole("button"),
      ).toBeNull();
      fireEvent.click(property("notes").querySelector("[data-property-value]")!);
      expect(propertyEditor("notes")).toBeNull();
      fireEvent.click(within(property("done")).getByRole("checkbox"));
      expect(doc.getMap("frontmatter").get("done")).toBeUndefined();
      // The shell draws the body, read-only by its own rule for the file.
      expect(shownBody().dataset.path).toBe("tasks/Plan.md");
    },
  );

  it("opens the record's file from Open as page, and its History from the panel's menu where the record has one", async () => {
    const onOpenRecord = vi.fn(),
      onOpenRecordHistory = vi.fn();
    const view = renderPage(makeBridge([task("rec-1", "Plan")]), {
      onOpenRecord,
      onOpenRecordHistory,
    });
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");
    fireEvent.click(within(panel()).getByRole("button", { name: "Open as page" }));
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith("tasks/Plan.md");
    fireEvent.click(within(panel()).getByRole("button", { name: "Record actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "History" }));
    expect(onOpenRecordHistory).toHaveBeenCalledExactlyOnceWith({
      collectionPath: "tasks",
      recordId: "rec-1",
      recordName: "Plan",
    });

    // A record with no History, as under shared-with-me, has no menu.
    view.rerender(page({ onOpenRecord }));
    expect(within(panel()).queryByRole("button", { name: "Record actions" })).toBeNull();
  });

  it("saves what the body holds before the record leaves the panel, and keeps the record when that save does not end", async () => {
    const waiting: Array<() => void> = [];
    const settleRecordBody = (then: () => void) => {
      waiting.push(then);
    };
    const saved = () => act(() => waiting.shift()!());
    const onOpenRecord = vi.fn();
    renderPage(makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]), {
      settleRecordBody,
      onOpenRecord,
    });
    await screen.findByRole("button", { name: "Open Plan" });
    const opener = open("Plan");
    expect(sides()).toEqual(["Plan"]);
    expect(waiting).toHaveLength(0);

    open("Socks");
    expect(sides()).toEqual(["Plan"]);
    expect(waiting).toHaveLength(1);
    waiting.shift();
    expect(sides()).toEqual(["Plan"]);
    open("Socks");
    saved();
    expect(sides()).toEqual(["Socks"]);

    fireEvent.click(within(panel()).getByRole("button", { name: "Close record" }));
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(sides()).toEqual(["Socks"]);
    expect(waiting).toHaveLength(2);
    saved();
    expect(sides()).toEqual([]);

    opener.focus();
    open("Plan");
    fireEvent.click(within(panel()).getByRole("button", { name: "Open as page" }));
    expect(onOpenRecord).not.toHaveBeenCalled();
    act(() => waiting.pop()!());
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith("tasks/Plan.md");
    fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Automations" }));
    expect(sides()).toEqual(["Plan"]);
    act(() => waiting.pop()!());
    expect(sides()).toEqual(["Automations"]);
  });

  it("opens no file for Open as page once the Collection's tab closed while the body was being saved", async () => {
    const waiting: Array<() => void> = [];
    const onOpenRecord = vi.fn();
    const view = renderPage(makeBridge([task("rec-1", "Plan")]), {
      settleRecordBody: (then) => {
        waiting.push(then);
      },
      onOpenRecord,
    });
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");
    fireEvent.click(within(panel()).getByRole("button", { name: "Open as page" }));
    expect(waiting).toHaveLength(1);
    closePage(view);
    act(() => waiting.shift()!());
    expect(onOpenRecord).not.toHaveBeenCalled();
  });
});

// About beside the page has the right of it, as the shell gives it. A person's open of a side panel gives it back.
function AboutBeside(
  props: Partial<CollectionPageProps> & { tookBack: () => void; about?: boolean },
) {
  const { tookBack, about: shownAtFirst = false, ...rest } = props;
  const [about, setAbout] = useState(shownAtFirst);
  return (
    <>
      <button type="button" onClick={() => setAbout((shown) => !shown)}>
        About
      </button>
      {page({
        ...rest,
        suppressRightPanel: about,
        onOpenRightPanel: () => {
          tookBack();
          setAbout(false);
        },
      })}
    </>
  );
}
function renderBesideAbout(
  bridge: ReturnType<typeof makeBridge>,
  props: Partial<CollectionPageProps> & { about?: boolean } = {},
) {
  vi.stubGlobal("dohcDesktop", bridge);
  const tookBack = vi.fn();
  render(<AboutBeside tookBack={tookBack} {...props} />);
  return tookBack;
}
const about = () => fireEvent.click(screen.getByRole("button", { name: "About" }));
/** Side panels on the page, shown or not. */
const keptSides = () =>
  screen
    .queryAllByRole("complementary", { hidden: true })
    .map((side) => [side.getAttribute("aria-label"), side.hidden]);

describe("a side panel beside About", () => {
  it("keeps the open record and what is typed in its name out of sight while About shows, leaves it to Escape, and shows it again as it was", async () => {
    liveDoc();
    const onOpenRecordChange = vi.fn();
    const tookBack = renderBesideAbout(makeBridge([task("rec-1", "Plan")]), {
      onOpenRecordChange,
    });
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");
    expect(tookBack).toHaveBeenCalledTimes(1);
    fireEvent.click(nameButton());
    fireEvent.change(nameInput(), { target: { value: "Plan B" } });
    const typed = nameInput();

    about();
    expect(sides()).toEqual([]);
    expect(keptSides()).toEqual([["Plan", true]]);
    fireEvent.keyDown(grid(), { key: "Escape" });
    expect(keptSides()).toEqual([["Plan", true]]);
    expect(onOpenRecordChange).toHaveBeenLastCalledWith("rec-1");

    about();
    expect(sides()).toEqual(["Plan"]);
    expect(nameInput()).toBe(typed);
    expect(typed.value).toBe("Plan B");
    expect(tookBack).toHaveBeenCalledTimes(1);
  });

  it("shows the record out of sight again when its row is opened, and gives it focus", async () => {
    const tookBack = renderBesideAbout(makeBridge([task("rec-1", "Plan")]));
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");
    about();
    expect(sides()).toEqual([]);

    open("Plan");
    expect(tookBack).toHaveBeenCalledTimes(2);
    expect(sides()).toEqual(["Plan"]);
    expect(document.activeElement).toBe(panel());
  });

  it("leaves About as it is for the record the shell kept, and for an open the ⚡ panel's draft or the body's save holds back", async () => {
    const waiting: Array<() => void> = [];
    const tookBack = renderBesideAbout(
      makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]),
      {
        initialOpenRecord: "rec-1",
        about: true,
        settleRecordBody: (then) => {
          waiting.push(then);
        },
      },
    );
    await waitFor(() => expect(keptSides()).toEqual([["Plan", true]]));
    expect(tookBack).not.toHaveBeenCalled();

    open("Socks");
    expect(tookBack).not.toHaveBeenCalled();
    expect(keptSides()).toEqual([["Plan", true]]);
    act(() => waiting.shift()!());
    expect(tookBack).toHaveBeenCalledTimes(1);
    expect(sides()).toEqual(["Socks"]);

    // The ⚡ panel opens once the body is saved, and keeps the place while it holds a draft.
    fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Automations" }));
    expect(tookBack).toHaveBeenCalledTimes(1);
    act(() => waiting.shift()!());
    expect(tookBack).toHaveBeenCalledTimes(2);
    expect(sides()).toEqual(["Automations"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Holds a draft" }));
    about();
    open("Plan");
    expect(tookBack).toHaveBeenCalledTimes(2);

    // The ⚡ button shows the panel out of sight again, draft and all, rather than closing it.
    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    expect(tookBack).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("checkbox", { name: "Holds a draft" })).toHaveProperty("checked", true);
  });
});

describe("text left in an editor that goes away with no press", () => {
  beforeEach(() => void openCollectionChangeShell("ws-1", { onError: () => undefined }));
  afterEach(() => closeCollectionChangeShellsForTests());
  it("keeps text its field cannot take in the list of unsaved changes when the window shows another workspace by then, since no shell is left to take a notice", async () => {
    liveDoc();
    const onError = vi.fn();
    const view = renderPage(
      makeBridge([task("rec-1", "Plan")], {
        ...TASKS,
        fields: [...TASKS.fields, { name: "estimate", type: "number" }],
      }),
      { onError },
    );
    await screen.findByRole("button", { name: "Open Plan" });
    fireEvent.click(cell("estimate"));
    fireEvent.change(cellInput(), { target: { value: "12 apples" } });
    closeCollectionChangeShellsForTests();
    closePage(view);
    expect(onError).not.toHaveBeenCalled();
    expect(enqueued.changes).toEqual([]);
    expect(
      collectionWriteFailures().map((failure) => ({
        workspaceId: failure.workspaceId,
        path: failure.change.recordPath,
        field: failure.change.field,
        value: failure.change.value,
        recoveryOnly: failure.recoveryOnly,
      })),
    ).toEqual([
      {
        workspaceId: "ws-1",
        path: "tasks/Plan.md",
        field: "estimate",
        value: "12 apples",
        recoveryOnly: true,
      },
    ]);
    expect(collectionWriteFailures()[0]!.message).toBe(
      "dohc did not save what you typed in the estimate field of Plan. Enter a value estimate can take. Copy what you typed before discarding it.",
    );
    // It belongs to the record's file, so Stop and restore knows of it.
    expect(retainedCollectionFieldWritePaths("ws-1")).toEqual(["tasks/Plan.md"]);
  });

  const typeInto = (input: HTMLInputElement, text: string) =>
    fireEvent.change(input, { target: { value: text } });
  const editors = {
    "the table's cell": () => {
      fireEvent.click(cell("notes"));
      return cellInput();
    },
    "a field's row in the panel": () => {
      open("Plan");
      fireEvent.click(propertyValue("notes"));
      return propertyInput("notes");
    },
    "the heading's name": () => {
      open("Plan");
      fireEvent.click(nameButton());
      return nameInput();
    },
  };
  type Editor = keyof typeof editors;
  const each = Object.keys(editors) as Editor[];
  const field = (editor: Editor) => (editor === "the heading's name" ? "title" : "notes");
  const NUMBERED: CollectionSchema = {
    ...TASKS,
    fields: [...TASKS.fields, { name: "estimate", type: "number" }],
  };

  it.each(each)(
    "saves what was typed in %s when the page closes, once, to the record and field the editor opened on, and the write lands after the page is gone",
    async (editor) => {
      const doc = liveDoc();
      const view = renderPage(makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]));
      await screen.findByRole("button", { name: "Open Plan" });
      typeInto(editors[editor](), "Buy wool");
      expect(enqueued.changes).toEqual([]);

      closePage(view);
      expect(screen.queryByRole("grid")).toBeNull();
      expect(enqueued.changes).toEqual([
        { recordId: "rec-1", recordPath: "tasks/Plan.md", field: field(editor), value: "Buy wool" },
      ]);
      await waitFor(() => expect(doc.getMap("frontmatter").get(field(editor))).toBe("Buy wool"));
    },
  );

  it.each(each)(
    "saves an edit of %s that a key saved once only, and nothing of one Escape cancelled",
    async (editor) => {
      liveDoc();
      const view = renderPage(makeBridge([task("rec-1", "Plan")]));
      await screen.findByRole("button", { name: "Open Plan" });
      const saved = editors[editor]();
      typeInto(saved, "Buy wool");
      fireEvent.keyDown(saved, { key: "Enter" });
      expect(enqueued.changes).toHaveLength(1);

      // The same editor again, on the same record. Its panel is open by now, so only the editor opens.
      if (editor === "the table's cell") fireEvent.click(cell("notes"));
      else fireEvent.click(editor === "the heading's name" ? nameButton() : propertyValue("notes"));
      const cancelled =
        editor === "the table's cell"
          ? cellInput()
          : editor === "the heading's name"
            ? nameInput()
            : propertyInput("notes");
      typeInto(cancelled, "Never mind");
      fireEvent.keyDown(cancelled, { key: "Escape" });
      closePage(view);
      expect(enqueued.changes).toEqual([
        { recordId: "rec-1", recordPath: "tasks/Plan.md", field: field(editor), value: "Buy wool" },
      ]);
    },
  );

  it("saves what was typed in a cell whose record a refresh took from the table, to that record's own file", async () => {
    liveDoc("rec-2");
    const bridge = makeBridge([task("rec-1", "Plan"), task("rec-2", "Socks")]);
    renderPage(bridge);
    await screen.findByRole("button", { name: "Open Socks" });
    fireEvent.click(cell("notes", 1));
    typeInto(cellInput(), "Darn them");
    bridge.records.pop();
    act(() => bridge.changed());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open Socks" })).toBeNull());
    expect(enqueued.changes).toEqual([
      { recordId: "rec-2", recordPath: "tasks/Socks.md", field: "notes", value: "Darn them" },
    ]);
  });

  it("reports text its field cannot take with the record, the field and the text, once, and sends nothing", async () => {
    liveDoc();
    const onError = vi.fn();
    const view = renderPage(makeBridge([task("rec-1", "Plan")], NUMBERED), { onError });
    await screen.findByRole("button", { name: "Open Plan" });
    fireEvent.click(cell("estimate"));
    typeInto(cellInput(), "12x");
    closePage(view);
    const words =
      "dohc did not save what you typed in the estimate field of Plan. Enter a value estimate can take. You typed: 12x";
    expect(onError).toHaveBeenCalledExactlyOnceWith(words, expect.any(TextNotSavedError));
    expect((onError.mock.calls[0]![1] as TextNotSavedError).typed).toBe(
      words.slice(words.indexOf("You typed: ") + "You typed: ".length),
    );
    expect(enqueued.changes).toEqual([]);
  });

  it.each(each)(
    "reports what was typed in %s when the page may no longer write, once, and sends nothing",
    async (editor) => {
      liveDoc();
      const onError = vi.fn();
      const view = renderPage(makeBridge([task("rec-1", "Plan")]), { onError });
      await screen.findByRole("button", { name: "Open Plan" });
      typeInto(editors[editor](), "Half typed");
      view.rerender(page({ onError, readOnly: true, accessEnded: true }));
      const words = `dohc did not save what you typed in the ${field(editor)} field of Plan. Your access to this share ended. You typed: Half typed`;
      expect(onError).toHaveBeenCalledExactlyOnceWith(words, expect.any(TextNotSavedError));
      expect((onError.mock.calls[0]![1] as TextNotSavedError).typed).toBe(
        words.slice(words.indexOf("You typed: ") + "You typed: ".length),
      );
      closePage(view);
      expect(onError).toHaveBeenCalledOnce();
      expect(enqueued.changes).toEqual([]);
    },
  );

  it("reports what was typed in an editor that goes with the page while dohc changes files, and sends nothing", async () => {
    liveDoc();
    const onError = vi.fn();
    const view = renderPage(makeBridge([task("rec-1", "Plan")]), { onError });
    await screen.findByRole("button", { name: "Open Plan" });
    typeInto(editors["the table's cell"](), "Half typed");
    const operation = beginCollectionWriteOperation("ws-1");
    await screen.findByTestId("collection-writes-paused");
    closePage(view);
    operation.release();
    const words =
      "dohc did not save what you typed in the notes field of Plan. Editing was paused while dohc changed files in this workspace. Type it again. You typed: Half typed";
    expect(onError).toHaveBeenCalledExactlyOnceWith(words, expect.any(TextNotSavedError));
    expect((onError.mock.calls[0]![1] as TextNotSavedError).typed).toBe(
      words.slice(words.indexOf("You typed: ") + "You typed: ".length),
    );
    expect(enqueued.changes).toEqual([]);
  });
});
