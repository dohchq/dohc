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
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { CollectionPage, type CollectionPageProps } from "./CollectionPage";
import { FIND_RECORD_PAGE } from "./collections/findCollectionRecord";
import { resetAutomationButtonsForTests } from "./collections/useAutomationButtons";
import {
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
    engineMayEdit: true,
    readOnlyReason: null,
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
    fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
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
      fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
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
});

describe("Undo last edit in a Document Collection", () => {
  const offered = () => screen.queryByRole("button", { name: "Undo last edit" });
  it.each([
    [
      "Undo last edit",
      () => {
        const button = offered();
        if (!button) return false;
        fireEvent.click(button);
        return true;
      },
    ],
    ["Ctrl+Z", () => !fireEvent.keyDown(grid(), { key: "z", ctrlKey: true })],
    [
      "Edit > Undo",
      () => {
        const event = new Event(EDIT_HISTORY_EVENTS.undo, { bubbles: true, cancelable: true });
        act(() => void grid().dispatchEvent(event));
        return event.defaultPrevented;
      },
    ],
  ] as const)("puts the field's value back once with %s", async (_how, undo) => {
    const doc = liveDoc();
    doc.getMap("frontmatter").set("done", false);
    const view = renderPage(makeBridge([task("rec-1", "Plan")]));
    const saves = () => {
      for (const kind of ["saving", "saved-here"] as const) {
        docMock.current = engineDoc({ available: true, doc, saveState: { kind } });
        view.rerender(page());
      }
    };
    await screen.findByRole("button", { name: "Open Plan" });
    expect(undo()).toBe(false);

    fireEvent.click(within(rowAt(0)).getByRole("checkbox"));
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(true));
    saves();
    await waitFor(() => expect(offered()).not.toBeNull());

    expect(undo()).toBe(true);
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(false));
    saves();
    await waitFor(() => expect(offered()).toBeNull());
    expect(undo()).toBe(false);
    expect(doc.getMap("frontmatter").get("done")).toBe(false);
  });

  // The queue sends its next write once the live document has saved the one before.
  const saving = (view: ReturnType<typeof renderPage>, doc: Y.Doc) => () => {
    for (const kind of ["saving", "saved-here"] as const) {
      docMock.current = engineDoc({ available: true, doc, saveState: { kind } });
      view.rerender(page());
    }
  };
  const writeNotes = (text: string) => {
    fireEvent.click(propertyValue("notes"));
    fireEvent.change(propertyInput("notes"), { target: { value: text } });
    // Enter saves and is spent, so the value it leaves focus on does not open the box again.
    expect(fireEvent.keyDown(propertyInput("notes"), { key: "Enter" })).toBe(false);
  };

  it("offers Undo for a field the record did not have, and takes the field out again", async () => {
    const doc = liveDoc();
    const bare = task("rec-1", "Plan");
    bare.values = bare.values.filter((held) => held.field !== "done");
    const saves = saving(renderPage(makeBridge([bare])), doc);
    await screen.findByRole("button", { name: "Open Plan" });

    fireEvent.click(within(rowAt(0)).getByRole("checkbox"));
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(true));
    saves();
    fireEvent.click(await screen.findByRole("button", { name: "Undo last edit" }));
    await waitFor(() => expect(doc.getMap("frontmatter").has("done")).toBe(false));
  });

  it("lets the next edit through when Undo finds the field it would take out already gone", async () => {
    const doc = liveDoc();
    const bare = task("rec-1", "Plan");
    bare.values = bare.values.filter((held) => held.field !== "done");
    const saves = saving(renderPage(makeBridge([bare])), doc);
    await screen.findByRole("button", { name: "Open Plan" });

    fireEvent.click(within(rowAt(0)).getByRole("checkbox"));
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(true));
    saves();
    const undo = await screen.findByRole("button", { name: "Undo last edit" });
    doc.getMap("frontmatter").delete("done");
    fireEvent.click(undo);
    open("Plan");
    writeNotes("Buy wool");
    await waitFor(() => expect(doc.getMap("frontmatter").get("notes")).toBe("Buy wool"));
    expect(doc.getMap("frontmatter").has("done")).toBe(false);
  });

  it("puts back the value of the edit just before, when two edits land back to back", async () => {
    const doc = liveDoc();
    const saves = saving(renderPage(makeBridge([task("rec-1", "Plan")])), doc);
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");

    writeNotes("Buy wool");
    await waitFor(() => expect(doc.getMap("frontmatter").get("notes")).toBe("Buy wool"));
    writeNotes("Buy yarn");
    saves();
    expect(offered()).toBeNull();
    await waitFor(() => expect(doc.getMap("frontmatter").get("notes")).toBe("Buy yarn"));
    saves();
    fireEvent.click(await screen.findByRole("button", { name: "Undo last edit" }));
    await waitFor(() => expect(doc.getMap("frontmatter").get("notes")).toBe("Buy wool"));
  });

  it("leaves a field that changed after the edit, and keeps no unsaved change", async () => {
    const doc = liveDoc();
    const saves = saving(renderPage(makeBridge([task("rec-1", "Plan")])), doc);
    await screen.findByRole("button", { name: "Open Plan" });
    open("Plan");

    writeNotes("Buy wool");
    await waitFor(() => expect(doc.getMap("frontmatter").get("notes")).toBe("Buy wool"));
    saves();
    const undo = await screen.findByRole("button", { name: "Undo last edit" });
    doc.getMap("frontmatter").set("notes", "Buy yarn");
    fireEvent.click(undo);
    await screen.findByText("This field changed after your edit, so Undo left it as it is.");
    expect(doc.getMap("frontmatter").get("notes")).toBe("Buy yarn");
    expect(screen.queryByTestId("collection-write-failures")).toBeNull();
  });
});
