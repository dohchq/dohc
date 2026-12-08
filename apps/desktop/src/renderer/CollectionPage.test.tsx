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
import {
  parseCollectionSchema,
  type CollectionRecord,
  type CollectionRecordGroup,
  type CollectionSchema,
} from "@dohc/workspace-contracts";
import { serializeCollectionSchema } from "./collections/schemaAuthoring";
import type {
  AutomationRunSettledEvent,
  AutomationRunWaitingEvent,
  GetCollectionResult,
  ListAutomationPeopleResult,
  PressAutomationButtonPayload,
  PressAutomationButtonResult,
  QueryCollectionRecordsResult,
  WorkspaceActivityEvent,
} from "../ipc/bridgeContract";
import type { AutomationButtonState } from "@dohc/automation-executor/automation-buttons";
import { CollectionPage, type CollectionPageProps } from "./CollectionPage";
import {
  disposeAutomationButtons,
  resetAutomationButtonsForTests,
} from "./collections/useAutomationButtons";
import { deferred } from "../testing/deferred";
import { TextNotSavedError } from "./shell/copyDetails";
import {
  closeCollectionChangeShellsForTests,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import {
  advanceCollectionWriteLineage,
  beginCollectionWriteOperation,
  CollectionFieldWriteHost,
  collectionWriteFailures,
  hasPendingCollectionFieldWrites,
  resetCollectionFieldWritesForTests,
  retainedCollectionFieldWritePaths,
  retainUnsavedFieldText,
  retryCollectionFieldWrite,
  setCollectionFieldWriteAccess,
} from "./collections/recordFieldWrites";
import { beginCollectionLineageOperation } from "./collections/collectionLineageGate";
import type { UseEngineDoc } from "./collab/useEngineDoc";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="test">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });
function localToday(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

// @dnd-kit/dom (BoardView's dependency) references ResizeObserver while its
// module evaluates and tracks droppable geometry with IntersectionObserver.
// jsdom implements neither, so the stubs must exist before the imports run
// (BoardView.test.tsx precedent in @dohc/collection-views).
vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, {
    ResizeObserver: ObserverStub,
    IntersectionObserver: ObserverStub,
  });
});

const docMock = vi.hoisted(() => ({
  current: null as UseEngineDoc | ((input: unknown) => UseEngineDoc) | null,
  inputs: [] as unknown[],
}));
vi.mock("./collab/useEngineDoc", () => ({
  useEngineDoc: (input: unknown): unknown => {
    docMock.inputs.push(input);
    const current = docMock.current;
    if (current === null) throw new Error("docMock.current unset");
    return typeof current === "function" ? current(input) : current;
  },
}));
// The record's file check runs in a worker and has its own tests
// (recordFieldWrites.test.tsx); here every record is clear.
vi.mock("./collections/recordSourceCheck", () => ({
  useRecordSourceCheck: () => ({ state: "clear", contentHash: "c".repeat(64) }),
}));

function engineDocState(
  partial: Partial<
    Pick<
      UseEngineDoc,
      | "available"
      | "opening"
      | "doc"
      | "saveState"
      | "saveError"
      | "sharedWaiting"
      | "readOnlyWhileEditing"
      | "deletedWhileEditing"
    >
  >,
): UseEngineDoc {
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

// The table virtualizer reads offsetWidth/offsetHeight, which jsdom reports
// as 0. Give every element a nonzero box so rows render.
const offsetDescriptors = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
};

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    value: 900,
  });
});

afterEach(() => {
  cleanup();
  resetAutomationButtonsForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  docMock.current = null;
  docMock.inputs = [];
  // The write queue is module state on purpose (it outlives the page);
  // tests must not leak a pending head into each other.
  resetCollectionFieldWritesForTests();
  for (const [name, descriptor] of Object.entries(offsetDescriptors)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
});

const SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
  fields: [{ name: "title", type: "text" }],
  views: [],
};

function record(id: string, title: string): CollectionRecord {
  return {
    id,
    path: `tasks/${title}.md`,
    conflicted: false,
    values: [
      {
        field: "title",
        value: title,
        validation: { status: "valid" },
        resolvedRelations: [],
      },
    ],
  };
}

// A content hash the stub can advance per write; main's real hashes are
// SHA-256, but the renderer only round-trips the value.
const hashFor = (writes: number) => String(writes).padStart(64, "0");

function makeBridge(
  records: CollectionRecord[],
  schema: CollectionSchema = SCHEMA,
  extra?: {
    groups?: CollectionRecordGroup[];
    related?: Record<string, CollectionRecord[]>;
    buttons?: Array<{ field: string; state: AutomationButtonState }>;
    press?: (payload: PressAutomationButtonPayload) => Promise<PressAutomationButtonResult>;
  },
) {
  const activityCallbacks = new Set<(event: WorkspaceActivityEvent) => void>();
  const settledCallbacks = new Set<(event: AutomationRunSettledEvent) => void>();
  const waitingCallbacks = new Set<(event: AutomationRunWaitingEvent) => void>();
  const automationsCallbacks = new Set<(event: { workspaceId: string }) => void>();
  // The schema round-trips through the stub the way it does through the
  // engine: reads serve the last written text's parse, writes conflict on a
  // stale expected identity.
  let currentSchema = schema;
  let contentHash = hashFor(0);
  let writes = 0;
  return {
    emitAutomationsChanged: (workspaceId: string) => {
      for (const callback of [...automationsCallbacks]) callback({ workspaceId });
    },
    onCollectionAutomationsChanged: (callback: (event: { workspaceId: string }) => void) => {
      automationsCallbacks.add(callback);
      return () => {
        automationsCallbacks.delete(callback);
      };
    },
    emitWorkspaceActivity: (event: WorkspaceActivityEvent) => {
      for (const callback of [...activityCallbacks]) callback(event);
    },
    emitRunSettled: (event: AutomationRunSettledEvent) => {
      for (const callback of [...settledCallbacks]) callback(event);
    },
    emitRunWaiting: (event: AutomationRunWaitingEvent) => {
      for (const callback of [...waitingCallbacks]) callback(event);
    },
    listAutomationButtons: vi.fn(async () => ({ buttons: extra?.buttons ?? [] })),
    pressAutomationButton: vi.fn(
      extra?.press ??
        (async (): Promise<PressAutomationButtonResult> => ({
          busy: false,
          claimId: "atc_press",
          settled: null,
        })),
    ),
    retryCollectionAutomation: vi.fn(async () => ({ status: "queued" as const, press: true })),
    onAutomationRunSettled: vi.fn((callback: (event: AutomationRunSettledEvent) => void) => {
      settledCallbacks.add(callback);
      return () => {
        settledCallbacks.delete(callback);
      };
    }),
    onAutomationRunWaiting: vi.fn((callback: (event: AutomationRunWaitingEvent) => void) => {
      waitingCallbacks.add(callback);
      return () => {
        waitingCallbacks.delete(callback);
      };
    }),
    getCollection: vi.fn(async (): Promise<GetCollectionResult> => ({
      path: "tasks",
      objectId: "object-test",
      status: "valid",
      reasons: [],
      schema: currentSchema,
      recordCount: records.length,
    })),
    listCollections: vi.fn(async () => ({
      collections: [{ path: "tasks", objectId: "object-test", status: "valid", reasons: [] }],
    })),
    readWorkspaceText: vi.fn(async () => ({
      text: serializeCollectionSchema(currentSchema),
      truncated: false as const,
      contentHash,
    })),
    writeWorkspaceText: vi.fn(async (payload: { text: string; expectedContentHash: string }) => {
      if (payload.expectedContentHash !== contentHash) {
        return { status: "conflict" as const, currentContentHash: contentHash };
      }
      currentSchema = parseCollectionSchema(payload.text).schema;
      writes += 1;
      contentHash = hashFor(writes);
      return { status: "written" as const, contentHash };
    }),
    queryCollectionRecords: vi.fn(
      async (params: { collectionPath: string }): Promise<QueryCollectionRecordsResult> => {
        const related = extra?.related?.[params.collectionPath];
        if (related) {
          return {
            collection: {
              path: params.collectionPath,
              objectId: "object-test",
              status: "valid",
              reasons: [],
            },
            records: related,
            groups: null,
            nextCursor: null,
          };
        }
        return {
          collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
          records,
          groups: extra?.groups ?? null,
          nextCursor: null,
        };
      },
    ),
    onWorkspaceActivity: vi.fn((callback: (event: WorkspaceActivityEvent) => void) => {
      activityCallbacks.add(callback);
      return () => {
        activityCallbacks.delete(callback);
      };
    }),
    listCollectionAutomations: vi.fn(async () => ({ status: "missing" as const })),
    // The people a person field can name. A Collection main cannot list them for keeps the typed id.
    listAutomationPeople: vi.fn(
      async (_payload: {
        workspaceId: string;
        collectionPath: string;
      }): Promise<ListAutomationPeopleResult> => ({ status: "unavailable" }),
    ),
    openExternalUrl: vi.fn(async (_payload: { url: string }) => undefined),
    listAutomationHolds: vi.fn(async () => ({ holds: [], unreadable: false })),
  };
}

const SHELL_PROPS = {
  onOpenFile: () => undefined,
  onOpenScheduleSettings: () => undefined,
  onError: () => undefined,
  onNotice: () => undefined,
  automationFocus: null,
  onAutomationFocused: () => undefined,
};

// The page plus the ONE writer host the shell mounts; rerenders reuse this
// element so the host is never doubled or dropped.
function pageWithHost(
  onNewRecord: CollectionPageProps["onNewRecord"] = () => undefined,
  onOpenRecord: (recordPath: string) => void = () => undefined,
  view?: {
    readOnly?: boolean;
    accessEnded?: boolean;
    writeRefusal?: string;
    activeViewName?: string | null;
    onActiveViewChange?: (viewName: string | null) => void;
    onError?: CollectionPageProps["onError"];
    onNotice?: CollectionPageProps["onNotice"];
    onOpenFile?: CollectionPageProps["onOpenFile"];
    onOpenRelatedRecord?: CollectionPageProps["onOpenRelatedRecord"];
    recordFocus?: CollectionPageProps["recordFocus"];
    onRecordFocused?: CollectionPageProps["onRecordFocused"];
    initialBackTrail?: CollectionPageProps["initialBackTrail"];
    onBackTrailChange?: CollectionPageProps["onBackTrailChange"];
    initialOpenRecord?: CollectionPageProps["initialOpenRecord"];
  },
) {
  return (
    <>
      <CollectionPage
        workspaceId="ws-1"
        collectionPath="tasks"
        readOnly={view?.readOnly}
        accessEnded={view?.accessEnded}
        writeRefusal={view?.writeRefusal}
        activeViewName={view?.activeViewName ?? null}
        onActiveViewChange={view?.onActiveViewChange ?? (() => undefined)}
        onNewRecord={onNewRecord}
        onOpenRecord={onOpenRecord}
        {...SHELL_PROPS}
        onError={view?.onError ?? SHELL_PROPS.onError}
        onNotice={view?.onNotice ?? SHELL_PROPS.onNotice}
        onOpenFile={view?.onOpenFile ?? SHELL_PROPS.onOpenFile}
        onOpenRelatedRecord={view?.onOpenRelatedRecord}
        recordFocus={view?.recordFocus}
        onRecordFocused={view?.onRecordFocused}
        initialBackTrail={view?.initialBackTrail}
        onBackTrailChange={view?.onBackTrailChange}
        initialOpenRecord={view?.initialOpenRecord}
      />
      <CollectionFieldWriteHost />
    </>
  );
}

function renderPage(
  bridge: ReturnType<typeof makeBridge>,
  onNewRecord: CollectionPageProps["onNewRecord"] = () => undefined,
  onOpenRecord: (recordPath: string) => void = () => undefined,
  view?: {
    readOnly?: boolean;
    accessEnded?: boolean;
    writeRefusal?: string;
    activeViewName?: string | null;
    onActiveViewChange?: (viewName: string | null) => void;
    onError?: CollectionPageProps["onError"];
    onNotice?: CollectionPageProps["onNotice"];
    onOpenRelatedRecord?: CollectionPageProps["onOpenRelatedRecord"];
    recordFocus?: CollectionPageProps["recordFocus"];
    onRecordFocused?: CollectionPageProps["onRecordFocused"];
    initialBackTrail?: CollectionPageProps["initialBackTrail"];
    onBackTrailChange?: CollectionPageProps["onBackTrailChange"];
    initialOpenRecord?: CollectionPageProps["initialOpenRecord"];
  },
) {
  vi.stubGlobal("dohcDesktop", bridge);
  return render(pageWithHost(onNewRecord, onOpenRecord, view));
}

function openActions() {
  fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
}
function runAction(testId: string) {
  openActions();
  fireEvent.click(screen.getByTestId(testId));
}
const viewTab = (name: string) =>
  within(screen.getByTestId("collection-view-switcher")).getByRole("button", { name });

// The first record's cell in the table: the Open gutter is cell 0, then one cell per field.
function fieldCell(fieldIndex: number): HTMLElement {
  const cell = screen
    .getByRole("grid")
    .querySelectorAll<HTMLElement>('[role="row"][data-index="0"] [role="gridcell"]')[
    fieldIndex + 1
  ];
  if (!cell) throw new Error(`no cell for field ${fieldIndex}`);
  return cell;
}

function editTags(...tags: string[]) {
  fireEvent.click(fieldCell(1));
  for (const tag of tags) fireEvent.click(screen.getByRole("option", { name: tag }));
  fireEvent.pointerDown(document.body);
}

const tagPicked = (name: string) =>
  screen.getByRole("option", { name }).getAttribute("aria-selected") === "true";

describe("CollectionPage", () => {
  it("keeps draft delivery separate from owner application, retries, and reverses local discard", async () => {
    const draft = {
      ...record("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa", "Socks"),
      creationDelivery: "pending" as const,
      creationCanDiscard: true,
    };
    const records = [draft];
    const api = {
      ...makeBridge(records),
      pushShareDirectWrites: vi.fn(async () => undefined),
      deleteWorkspacePath: vi.fn(async () => {
        records.splice(0);
      }),
      createWorkspaceFile: vi.fn(async () => {
        records.push(draft);
      }),
    };
    const text = `---\nid: ${draft.id}\nTitle: Socks\n---\nKeep the entire draft.\n`;
    api.readWorkspaceText.mockResolvedValue({ text, truncated: false, contentHash: hashFor(0) });
    const onNotice = vi.fn();
    vi.stubGlobal("dohcDesktop", api);
    render(pageWithHost(undefined, undefined, { onNotice }));
    await screen.findByText("Saved on this computer, waiting to send");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(api.pushShareDirectWrites).toHaveBeenCalledWith({ workspaceId: "ws-1" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalled());
    expect(api.deleteWorkspacePath).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: draft.path,
    });
    act(() => onNotice.mock.calls[0]![1]());
    await waitFor(() =>
      expect(api.createWorkspaceFile).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        relativePath: draft.path,
        initialText: text,
      }),
    );
  });

  it("does not offer Discard while the submission outcome is unknown", async () => {
    renderPage(
      makeBridge([
        { ...record("rec-1", "Socks"), creationDelivery: "pending", creationCanDiscard: false },
      ]),
    );
    await screen.findByText("Saved on this computer, waiting to send");
    expect(screen.queryByRole("button", { name: "Discard draft" })).toBeNull();
  });

  it("shows the race winner without a creation strip when creation status clears", async () => {
    const records: CollectionRecord[] = [
      {
        ...record("loser", "Socks"),
        creationDelivery: "refused",
        creationRefusal: "This record name is taken.",
      },
    ];
    const api = makeBridge(records);
    const onOpenRecord = vi.fn();
    renderPage(api, undefined, onOpenRecord);
    await screen.findByText("This record name is taken.");
    records.splice(0, 1, record("winner", "Socks"));
    act(() => api.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/Socks.md"] }));
    await waitFor(() => expect(screen.queryByTestId("collection-record-drafts")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Open Socks" }));
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Socks" })).getByRole("button", {
        name: "Open as page",
      }),
    );
    expect(onOpenRecord).toHaveBeenCalledWith("tasks/Socks.md");
    expect(screen.queryByTestId("collection-record-drafts")).toBeNull();
  });

  it("reads its records again for a broad change, not for a chat post", async () => {
    const api = makeBridge([record("rec-1", "Socks")]);
    renderPage(api);
    await screen.findByText("Socks");
    const reads = api.queryCollectionRecords.mock.calls.length;
    vi.useFakeTimers();
    try {
      act(() => api.emitWorkspaceActivity({ workspaceId: "ws-1", chatChanged: true, paths: [] }));
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(api.queryCollectionRecords).toHaveBeenCalledTimes(reads);
      act(() => api.emitWorkspaceActivity({ workspaceId: "ws-1", chatChanged: true }));
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(api.queryCollectionRecords.mock.calls.length).toBeGreaterThan(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps ended drafts visible and discards a retry response after unmount", async () => {
    const api = {
      ...makeBridge([{ ...record("rec-1", "Socks"), creationDelivery: "pending" as const }]),
      pushShareDirectWrites: vi.fn(),
    };
    const pending = deferred<void>();
    api.pushShareDirectWrites.mockReturnValue(pending.promise);
    const onError = vi.fn();
    const view = renderPage(api, undefined, undefined, { onError });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    view.unmount();
    await act(async () => pending.reject(new Error("old workspace")));
    expect(onError).not.toHaveBeenCalled();
    renderPage(api, undefined, undefined, { readOnly: true, accessEnded: true });
    expect(
      await screen.findByText(
        "Access ended. This draft cannot be sent. It is kept on this computer.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each([{ accessEnded: true, writeRefusal: undefined }])(
    "refuses an old draft retry after read-only access: $accessEnded, $writeRefusal",
    async ({ accessEnded, writeRefusal }) => {
      const api = {
        ...makeBridge([{ ...record("rec-1", "Socks"), creationDelivery: "pending" as const }]),
        pushShareDirectWrites: vi.fn().mockRejectedValueOnce(new Error("offline")),
      };
      const onError = vi.fn();
      const view = renderPage(api, undefined, undefined, { onError });
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(onError).toHaveBeenCalledOnce());
      const retry = onError.mock.calls[0]![2];
      view.rerender(
        pageWithHost(undefined, undefined, { onError, readOnly: true, accessEnded, writeRefusal }),
      );
      await act(async () => retry());
      expect(api.pushShareDirectWrites).toHaveBeenCalledOnce();
      const message =
        writeRefusal ??
        (accessEnded
          ? "Your access to this share ended."
          : "Your access to this share changed. Ask for Edit access, then return to this window.");
      expect(onError).toHaveBeenLastCalledWith(message, expect.any(Error));
    },
  );

  it("keeps View tables readable without record or definition writes", async () => {
    const bridge = makeBridge([record("rec-1", "Shared task")]);
    renderPage(bridge, undefined, undefined, { readOnly: true });
    await screen.findByText("Shared task");
    expect(screen.queryByTestId("collection-new-record")).toBeNull();
    expect(viewTab("Table").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Add a view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View actions" })).toBeNull();
    openActions();
    expect(screen.queryByTestId("collection-fields-button")).toBeNull();
    expect(screen.queryByTestId("collection-views-button")).toBeNull();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Automations",
      "Customize…",
    ]);
    expect(bridge.listAutomationButtons).not.toHaveBeenCalled();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });
  it("shows an ended share's saved views as tabs that switch, with no + and no tab menu", async () => {
    const onActiveViewChange = vi.fn();
    renderPage(
      makeBridge([record("rec-1", "Shared task")], TWO_VIEW_SCHEMA),
      undefined,
      undefined,
      { readOnly: true, accessEnded: true, activeViewName: "Sorted", onActiveViewChange },
    );
    await screen.findByText("Shared task");
    expect(viewTab("Sorted").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Add a view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View actions" })).toBeNull();
    fireEvent.contextMenu(viewTab("Sorted"));
    fireEvent.keyDown(viewTab("All"), { key: "ContextMenu" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(viewTab("All"));
    expect(onActiveViewChange).toHaveBeenCalledExactlyOnceWith("All");
  });

  it("shows the columns for an empty collection, and New record starts a row under them", async () => {
    const bridge = makeBridge([]);
    const onNewRecord = vi.fn();
    renderPage(bridge, onNewRecord);

    const grid = await screen.findByRole("grid");
    expect(within(grid).getAllByRole("columnheader").length).toBeGreaterThan(0);
    // The table shows before the records arrive; the count and New record wait for them.
    await screen.findByTestId("collection-new-record");
    expect(screen.queryByText("No records in this collection yet.")).toBeNull();
    // Fields and Views set up a Collection, so its menu has them before it has records.
    openActions();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Fields",
      "Views",
      "Automations",
      "Customize…",
    ]);
    expect(screen.getByTestId("collection-fields-button")).toBe(
      screen.getByRole("menuitem", { name: "Fields" }),
    );
    expect(screen.getByTestId("collection-views-button")).toBe(
      screen.getByRole("menuitem", { name: "Views" }),
    );
    openActions();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByTestId("collection-record-count").textContent).toBe("0 records");

    fireEvent.click(screen.getByTestId("collection-new-record"));
    expect(document.querySelectorAll("[data-new-record]")).toHaveLength(1);
    expect(onNewRecord).not.toHaveBeenCalled();
  });

  it("keeps a remote selection after a coalesced refresh acknowledges a local round trip", async () => {
    const schema: CollectionSchema = {
      ...SCHEMA,
      fields: [
        ...SCHEMA.fields,
        { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
      ],
    };
    const records: CollectionRecord[] = [
      {
        ...record("rec-1", "Plan"),
        values: [
          {
            field: "tags",
            value: ["alpha"],
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      },
    ];
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    doc.getMap("frontmatter").set("tags", ["alpha"]);
    docMock.current = engineDocState({ available: true, doc });
    const bridge = makeBridge(records, schema);
    const page = renderPage(bridge);
    await screen.findByRole("button", { name: "alpha" });
    vi.useFakeTimers();
    const indexReadsBeforeEdits = bridge.queryCollectionRecords.mock.calls.length;
    editTags("beta");
    editTags("beta");
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(indexReadsBeforeEdits);
    for (let index = 0; index < 2; index += 1) {
      docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
      page.rerender(pageWithHost());
      docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
      page.rerender(pageWithHost());
    }
    expect(hasPendingCollectionFieldWrites()).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2);

    doc.getMap("frontmatter").set("tags", ["alpha", "beta"]);
    records[0] = {
      ...records[0]!,
      values: [
        {
          field: "tags",
          value: ["alpha", "beta"],
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    };
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/Plan.md"] });
    await act(() => vi.advanceTimersByTimeAsync(250));
    editTags("gamma");
    expect(doc.getMap("frontmatter").get("tags")).toEqual(["alpha", "beta", "gamma"]);
  });

  it("keeps Automations in the actions menu, and shows its button only with automations or an open panel", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    Object.assign(bridge, {
      onAutomationRunsChanged: () => () => undefined,
      onAutomationHoldsChanged: () => () => undefined,
    });
    renderPage(bridge);
    await screen.findByText("Plan");
    expect(screen.queryByTestId("collection-automations-button")).toBeNull();
    openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Automations" }));
    expect(await screen.findByTestId("collection-automations-panel")).toBeTruthy();
    const button = screen.getByTestId("collection-automations-button");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId("collection-automations-panel")).toBeNull());
    expect(screen.queryByTestId("collection-automations-button")).toBeNull();
  });

  it.each([2, 3])(
    "retries the latest of %i rapid tags edits after earlier progress without an index refresh",
    async (count) => {
      const schema: CollectionSchema = {
        ...SCHEMA,
        fields: [
          ...SCHEMA.fields,
          { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma", "delta"] },
        ],
      };
      const records: CollectionRecord[] = [
        {
          ...record("rec-1", "Plan"),
          values: [
            {
              field: "tags",
              value: ["alpha"],
              validation: { status: "valid" },
              resolvedRelations: [],
            },
          ],
        },
      ];
      const doc = new Y.Doc();
      doc.getMap("frontmatter").set("id", "rec-1");
      doc.getMap("frontmatter").set("tags", ["alpha"]);
      docMock.current = engineDocState({ available: true, doc });
      const bridge = makeBridge(records, schema);
      const page = renderPage(bridge);
      await screen.findByRole("button", { name: "alpha" });
      vi.useFakeTimers();
      editTags("beta");
      editTags("gamma");
      docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
      page.rerender(pageWithHost());
      docMock.current = engineDocState({
        available: false,
        doc,
        saveState: { kind: "saved-here" },
      });
      page.rerender(pageWithHost());
      expect(doc.getMap("frontmatter").get("tags")).toEqual(["alpha", "beta"]);
      expect(collectionWriteFailures()).toHaveLength(1);
      if (count === 3) editTags("delta");
      const latest = collectionWriteFailures().at(-1)!;
      const desired =
        count === 3 ? ["alpha", "beta", "gamma", "delta"] : ["alpha", "beta", "gamma"];
      expect(latest.change.value).toEqual(desired);
      docMock.current = engineDocState({ available: true, doc });
      act(() => retryCollectionFieldWrite(latest.id));
      expect(doc.getMap("frontmatter").get("tags")).toEqual(desired);
      expect(collectionWriteFailures()).toHaveLength(count === 3 ? 1 : 0);
      expect(collectionWriteFailures().every((failure) => failure.superseded)).toBe(true);
      expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["retry", "discard"] as const)(
    "keeps a reopened tags picker consistent after %s of retained input",
    async (action) => {
      const schema: CollectionSchema = {
        ...SCHEMA,
        fields: [
          ...SCHEMA.fields,
          { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
        ],
      };
      const records: CollectionRecord[] = [
        {
          ...record("rec-1", "Plan"),
          values: [
            {
              field: "tags",
              value: ["alpha"],
              validation: { status: "valid" },
              resolvedRelations: [],
            },
          ],
        },
      ];
      docMock.current = engineDocState({ available: false });
      const bridge = makeBridge(records, schema);
      renderPage(bridge);
      await screen.findByRole("button", { name: "alpha" });
      vi.useFakeTimers();
      editTags("gamma");
      expect(collectionWriteFailures()[0]?.change.value).toEqual(["alpha", "gamma"]);

      const doc = new Y.Doc();
      doc.getMap("frontmatter").set("id", "rec-1");
      doc.getMap("frontmatter").set("tags", ["alpha", "beta"]);
      docMock.current = engineDocState({ available: true, doc });
      records[0] = {
        ...records[0]!,
        values: [
          {
            field: "tags",
            value: ["alpha", "beta"],
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      };
      bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/Plan.md"] });
      await act(() => vi.advanceTimersByTimeAsync(250));
      fireEvent.click(fieldCell(1));
      expect([tagPicked("beta"), tagPicked("gamma")]).toEqual([true, true]);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });

      fireEvent.click(screen.getByTestId(`collection-write-${action}`));
      expect(doc.getMap("frontmatter").get("tags")).toEqual(["alpha", "beta"]);
      if (action === "retry") {
        expect(collectionWriteFailures()[0]).toMatchObject({
          recoveryOnly: true,
          change: { value: ["alpha", "gamma"] },
        });
        expect(screen.getByTestId("collection-write-retry")).toHaveProperty("disabled", true);
      } else {
        expect(collectionWriteFailures()).toEqual([]);
        fireEvent.click(fieldCell(1));
        expect(tagPicked("gamma")).toBe(false);
        fireEvent.click(screen.getByRole("option", { name: "alpha" }));
        fireEvent.pointerDown(document.body);
        expect(doc.getMap("frontmatter").get("tags")).toEqual(["beta"]);
      }
    },
  );

  it("does not acknowledge a save through an index query that started before it", async () => {
    const schema: CollectionSchema = {
      ...SCHEMA,
      fields: [
        ...SCHEMA.fields,
        { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
      ],
    };
    const records: CollectionRecord[] = [
      {
        ...record("rec-1", "Plan"),
        values: [
          {
            field: "tags",
            value: ["alpha"],
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      },
    ];
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    doc.getMap("frontmatter").set("tags", ["alpha"]);
    docMock.current = engineDocState({ available: true, doc });
    const bridge = makeBridge(records, schema);
    const page = renderPage(bridge);
    await screen.findByRole("button", { name: "alpha" });
    vi.useFakeTimers();
    editTags("beta");

    let resolveQuery!: (result: QueryCollectionRecordsResult) => void;
    bridge.queryCollectionRecords.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveQuery = resolve;
      }),
    );
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/Plan.md"] });
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2);

    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
    page.rerender(pageWithHost());
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
    page.rerender(pageWithHost());
    expect(hasPendingCollectionFieldWrites()).toBe(false);
    await act(async () =>
      resolveQuery({
        collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
        records,
        groups: null,
        nextCursor: null,
      }),
    );

    // That query read the index before the save, so the reopened picker still replays beta.
    fireEvent.click(fieldCell(1));
    expect(tagPicked("beta")).toBe(true);
    fireEvent.click(screen.getByRole("option", { name: "gamma" }));
    fireEvent.pointerDown(document.body);
    expect(doc.getMap("frontmatter").get("tags")).toEqual(["alpha", "beta", "gamma"]);
  });

  it("retries a failed record query", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    bridge.queryCollectionRecords.mockRejectedValueOnce(new Error("temporary failure"));
    renderPage(bridge);

    expect(
      await screen.findByText("dohc could not read this Collection's records. temporary failure"),
    ).toBeDefined();
    expect(screen.queryByTestId("collection-record-count")).toBeNull();
    expect(screen.queryByTestId("collection-new-record")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Plan")).toBeDefined();
    expect(screen.getByTestId("collection-record-count").textContent).toBe("1 record");
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2);
  });

  it("draws the columns while the first read of records is pending", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    let resolveRecords!: (value: QueryCollectionRecordsResult) => void;
    bridge.queryCollectionRecords.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRecords = resolve;
        }),
    );
    renderPage(bridge);

    const grid = await screen.findByRole("grid");
    expect(within(grid).getAllByRole("columnheader").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("collection-record-count")).toBeNull();
    await act(async () =>
      resolveRecords({
        collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
        records: [record("rec-1", "Plan")],
        groups: null,
        nextCursor: null,
      }),
    );
    expect(await within(grid).findByText("Plan")).toBeDefined();
  });
});

const TWO_VIEW_SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
  fields: [{ name: "title", type: "text" }],
  views: [
    {
      name: "All",
      kind: "table",
      groupBy: null,
      sort: [],
      visibleFields: null,
      dateField: null,
    },
    {
      name: "Sorted",
      kind: "table",
      groupBy: null,
      sort: [{ field: "title", direction: "desc" }],
      visibleFields: null,
      dateField: null,
    },
  ],
};

describe("records read alongside the schema", () => {
  const result = (title: string): QueryCollectionRecordsResult => ({
    collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
    records: [record(`rec-${title}`, title)],
    groups: null,
    nextCursor: null,
  });
  // The read that starts with the schema answers Early; any later read answers Late.
  function earlyThenLate(schema: CollectionSchema = SCHEMA) {
    const bridge = makeBridge([], schema);
    bridge.queryCollectionRecords.mockResolvedValue(result("Late"));
    bridge.queryCollectionRecords.mockResolvedValueOnce(result("Early"));
    return bridge;
  }
  const loaded: GetCollectionResult = {
    path: "tasks",
    objectId: "object-test",
    status: "valid",
    reasons: [],
    schema: SCHEMA,
    recordCount: 1,
  };

  it("starts the default view's read with the schema's and uses it, with no second read", async () => {
    const bridge = earlyThenLate();
    const schema = deferred<GetCollectionResult>();
    bridge.getCollection.mockReturnValueOnce(schema.promise);
    renderPage(bridge);

    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(1);
    expect(bridge.queryCollectionRecords).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      collectionPath: "tasks",
      resolveRelations: true,
    });
    await act(async () => schema.resolve(loaded));
    expect(await screen.findByText("Early")).toBeDefined();
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(1);
  });

  it("reads again when the open view asks for other records", async () => {
    const bridge = earlyThenLate(TWO_VIEW_SCHEMA);
    renderPage(bridge, undefined, undefined, { activeViewName: "Sorted" });

    expect(await screen.findByText("Late")).toBeDefined();
    expect(screen.queryByText("Early")).toBeNull();
    expect(bridge.queryCollectionRecords).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      collectionPath: "tasks",
      sort: [{ field: "title", direction: "desc" }],
      resolveRelations: true,
    });
  });

  it("reads again after a schema from a newer version, once Try again loads it", async () => {
    const bridge = earlyThenLate();
    bridge.getCollection.mockResolvedValueOnce({
      ...loaded,
      reasons: [{ code: "unsupported-version", path: "version" }],
    });
    renderPage(bridge);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Late")).toBeDefined();
    expect(screen.queryByText("Early")).toBeNull();
    // The early read, then Try again's read of records, then the view's.
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(3);
  });

  it("reads again after the schema fails to load, once Try again loads it", async () => {
    const bridge = earlyThenLate();
    bridge.getCollection.mockRejectedValueOnce(new Error("engine stopped"));
    renderPage(bridge);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Late")).toBeDefined();
    expect(screen.queryByText("Early")).toBeNull();
    // The early read, then Try again's read of records, then the view's.
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(3);
  });

  it("reads again when anything in the workspace changes before the schema arrives", async () => {
    const bridge = earlyThenLate();
    const schema = deferred<GetCollectionResult>();
    bridge.getCollection.mockReturnValueOnce(schema.promise);
    renderPage(bridge);

    // Outside this Collection, so the page schedules no refresh of its own.
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["notes/today.md"] });
    await act(async () => schema.resolve(loaded));
    expect(await screen.findByText("Late")).toBeDefined();
    expect(screen.queryByText("Early")).toBeNull();
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2);
  });

  it("does not wait on an early read that changes made out of date before the schema arrived", async () => {
    const bridge = makeBridge([]);
    const schema = deferred<GetCollectionResult>();
    bridge.getCollection.mockReturnValueOnce(schema.promise);
    bridge.queryCollectionRecords.mockResolvedValue(result("Late"));
    bridge.queryCollectionRecords.mockReturnValueOnce(new Promise(() => {}));
    renderPage(bridge);

    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["notes/today.md"] });
    await act(async () => schema.resolve(loaded));
    expect(await screen.findByText("Late")).toBeDefined();
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2);
  });

  it("reads again when anything in the workspace changes while the view waits on the early read", async () => {
    const bridge = makeBridge([]);
    const early = deferred<QueryCollectionRecordsResult>();
    bridge.queryCollectionRecords.mockResolvedValue(result("Late"));
    bridge.queryCollectionRecords.mockReturnValueOnce(early.promise);
    renderPage(bridge);

    // The columns are drawn, so the view's first query has taken the early read.
    await screen.findByRole("grid");
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(1);
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["people/Ana.md"] });
    await act(async () => early.resolve(result("Early")));
    expect(await screen.findByText("Late")).toBeDefined();
    expect(screen.queryByText("Early")).toBeNull();
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2);
  });

  it("never shows records read for the workspace the page showed before", async () => {
    const bridge = makeBridge([]);
    const first = deferred<QueryCollectionRecordsResult>();
    bridge.queryCollectionRecords.mockReturnValueOnce(first.promise);
    bridge.queryCollectionRecords.mockResolvedValue(result("Second"));
    vi.stubGlobal("dohcDesktop", bridge);
    const props = {
      collectionPath: "tasks",
      activeViewName: null,
      onActiveViewChange: () => undefined,
      onNewRecord: () => undefined,
      onOpenRecord: () => undefined,
      ...SHELL_PROPS,
    };
    const page = render(<CollectionPage workspaceId="ws-1" {...props} />);
    page.rerender(<CollectionPage workspaceId="ws-2" {...props} />);

    expect(await screen.findByText("Second")).toBeDefined();
    await act(async () => first.resolve(result("First")));
    expect(screen.queryByText("First")).toBeNull();
    expect(bridge.queryCollectionRecords).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: "ws-2" }),
    );
  });
});

describe("view persistence", () => {
  it("shows every saved view as a tab, the open one pressed, and counts the records beside the name", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
    renderPage(bridge, undefined, undefined, { activeViewName: "Sorted" });
    await screen.findByText("Plan");
    // The open tab also holds its menu's button, which is not a tab.
    expect(
      within(screen.getByTestId("collection-view-switcher"))
        .getAllByRole("button")
        .filter((tab) => tab.hasAttribute("aria-pressed"))
        .map((tab) => [tab.textContent, tab.getAttribute("aria-pressed")]),
    ).toEqual([
      ["All", "false"],
      ["Sorted", "true"],
    ]);
    expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
    expect(screen.getByTestId("collection-record-count").textContent).toBe("1 record");
  });

  it("shows one Table tab for a Collection with no saved view", async () => {
    const onActiveViewChange = vi.fn();
    renderPage(makeBridge([record("rec-1", "Plan")]), undefined, undefined, { onActiveViewChange });
    await screen.findByText("Plan");
    const tabs = within(screen.getByTestId("collection-view-switcher")).getAllByRole("button");
    expect(tabs.map((tab) => [tab.textContent, tab.getAttribute("aria-pressed")])).toEqual([
      ["Table", "true"],
    ]);
    expect(screen.queryByRole("button", { name: "View actions" })).toBeNull();
    fireEvent.click(tabs[0]!);
    expect(onActiveViewChange).not.toHaveBeenCalled();
  });
});

const SELECT_SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
  fields: [
    { name: "title", type: "text" },
    { name: "status", type: "select", options: ["Todo"] },
  ],
  views: [],
};

function selectRecord(): CollectionRecord {
  return {
    id: "rec-1",
    path: "tasks/Plan.md",
    conflicted: false,
    values: [
      {
        field: "title",
        value: "Plan",
        validation: { status: "valid" },
        resolvedRelations: [],
      },
      {
        field: "status",
        value: "Todo",
        validation: { status: "valid" },
        resolvedRelations: [],
      },
    ],
  };
}

function lastWrittenSchema(bridge: ReturnType<typeof makeBridge>) {
  const call = bridge.writeWorkspaceText.mock.calls.at(-1);
  if (!call) throw new Error("no schema write");
  return parseCollectionSchema(call[0].text);
}

describe("collection authoring", () => {
  it("adds a field through one schema rewrite with the file's expected identity", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    renderPage(bridge);
    await screen.findByText("Plan");

    runAction("collection-fields-button");
    fireEvent.change(screen.getByLabelText("Field name"), {
      target: { value: "Status" },
    });
    fireEvent.change(screen.getByLabelText("Field type"), {
      target: { value: "select" },
    });
    fireEvent.change(screen.getByLabelText("Options"), {
      target: { value: "Todo, Done" },
    });
    fireEvent.click(screen.getByTestId("collection-add-field"));

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    const payload = bridge.writeWorkspaceText.mock.calls[0]?.[0] as {
      workspaceId: string;
      relativePath: string;
      expectedContentHash: string;
      text: string;
    };
    expect(payload.workspaceId).toBe("ws-1");
    expect(payload.relativePath).toBe("tasks/collection.yaml");
    expect(payload.expectedContentHash).toBe(hashFor(0));
    const written = parseCollectionSchema(payload.text);
    expect(written.status).toBe("valid");
    expect(written.schema.fields).toEqual([
      { name: "title", type: "text" },
      { name: "Status", type: "select", options: ["Todo", "Done"] },
    ]);
    expect((await screen.findAllByText("Status")).length).toBeGreaterThan(0);
  });

  it("changes a select field's options without touching its name", async () => {
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    renderPage(bridge);
    await screen.findByText("Plan");

    runAction("collection-fields-button");
    // Renaming ships with the record-key rewrite: no edit affordance on
    // non-select fields, and the name input stays disabled.
    expect(screen.queryByLabelText("Edit field title")).toBeNull();
    fireEvent.click(screen.getByLabelText("Edit field status"));
    const name = screen.getByDisplayValue<HTMLInputElement>("status");
    expect(name.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Options"), {
      target: { value: "Todo, Done, Later" },
    });
    fireEvent.click(screen.getByText("Save field"));

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    expect(lastWrittenSchema(bridge).schema.fields).toEqual([
      { name: "title", type: "text" },
      { name: "status", type: "select", options: ["Todo", "Done", "Later"] },
    ]);
  });

  it("writes a created select option to the schema before the cell write", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const write = bridge.writeWorkspaceText.getMockImplementation();
    if (!write) throw new Error("write stub missing");
    bridge.writeWorkspaceText.mockImplementationOnce(async (payload) => {
      await gate;
      return write(payload);
    });
    renderPage(bridge);
    await screen.findByText("Plan");

    fireEvent.click(screen.getByText("Todo"));
    const search = screen.getByRole("combobox", { name: "Search options" });
    fireEvent.change(search, { target: { value: "Later" } });
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    expect(doc.getMap("frontmatter").get("status")).toBeUndefined();

    releaseWrite();
    await waitFor(() => expect(doc.getMap("frontmatter").get("status")).toBe("Later"));
    const written = lastWrittenSchema(bridge).schema;
    expect(written.fields[1]).toEqual({
      name: "status",
      type: "select",
      options: ["Todo", "Later"],
    });
  });

  it("owns an accepted option edit before its schema write, so a lineage gate waits it out", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const write = bridge.writeWorkspaceText.getMockImplementation();
    if (!write) throw new Error("write stub missing");
    bridge.writeWorkspaceText.mockImplementationOnce(async (payload) => {
      await gate;
      return write(payload);
    });
    const page = renderPage(bridge);
    await screen.findByText("Plan");

    fireEvent.click(screen.getByText("Todo"));
    const search = screen.getByRole("combobox", { name: "Search options" });
    fireEvent.change(search, { target: { value: "Later" } });
    fireEvent.keyDown(search, { key: "Enter" });

    // The accepted edit is in the global queue before any schema IPC
    // settles — the whole point: a version or path operation now sees it.
    expect(hasPendingCollectionFieldWrites()).toBe(true);

    let release: (() => void) | null = null;
    let operation!: Promise<unknown>;
    act(() => {
      operation = beginCollectionLineageOperation("ws-1").then((r) => (release = r));
    });
    // Navigation unmounts the page (the host stays, as in the shell); the
    // gate must keep waiting while the schema write is in flight, so the
    // next lineage can never see this edit land on it.
    page.rerender(
      <>
        {null}
        <CollectionFieldWriteHost />
      </>,
    );
    await act(async () => {});
    expect(release).toBeNull();
    expect(doc.getMap("frontmatter").get("status")).toBeUndefined();

    await act(async () => {
      releaseWrite();
    });
    await waitFor(() => expect(doc.getMap("frontmatter").get("status")).toBe("Later"));
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
    page.rerender(
      <>
        {null}
        <CollectionFieldWriteHost />
      </>,
    );
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
    page.rerender(
      <>
        {null}
        <CollectionFieldWriteHost />
      </>,
    );
    await act(async () => {
      await operation;
    });
    expect(release).not.toBeNull();
    act(() => release!());
    expect(hasPendingCollectionFieldWrites()).toBe(false);
  });

  it("retains a rejected option edit after the page unmounts and retries it whole", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    bridge.writeWorkspaceText.mockImplementationOnce(async () => {
      throw new Error("Write stopped because this window changed workspaces.");
    });
    const page = renderPage(bridge);
    await screen.findByText("Plan");

    fireEvent.click(screen.getByText("Todo"));
    const search = screen.getByRole("combobox", { name: "Search options" });
    fireEvent.change(search, { target: { value: "Later" } });
    fireEvent.keyDown(search, { key: "Enter" });
    page.rerender(
      <>
        {null}
        <CollectionFieldWriteHost />
      </>,
    );

    await waitFor(() => expect(collectionWriteFailures()).toHaveLength(1));
    const failure = collectionWriteFailures()[0]!;
    expect(failure.change.value).toBe("Later");
    expect(failure.createOption).toBe("Later");
    expect(hasPendingCollectionFieldWrites()).toBe(false);

    // Retry replays the whole edit: the schema write did not land, so the
    // option is recreated first, then the value reaches the record.
    docMock.current = engineDocState({ available: true, doc });
    act(() => retryCollectionFieldWrite(failure.id));
    await waitFor(() => expect(doc.getMap("frontmatter").get("status")).toBe("Later"));
    expect(lastWrittenSchema(bridge).schema.fields[1]).toEqual({
      name: "status",
      type: "select",
      options: ["Todo", "Later"],
    });
    expect(collectionWriteFailures()).toHaveLength(0);
  });

  it("creates, renames, and deletes a view through schema rewrites", async () => {
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    renderPage(bridge);
    await screen.findByText("Plan");

    runAction("collection-views-button");
    fireEvent.change(screen.getByLabelText("View name"), {
      target: { value: "Board" },
    });
    fireEvent.change(screen.getByLabelText("View kind"), {
      target: { value: "board" },
    });
    fireEvent.change(await screen.findByLabelText("Group by"), {
      target: { value: "status" },
    });
    fireEvent.click(screen.getByTestId("collection-add-view"));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    expect(lastWrittenSchema(bridge).schema.views).toEqual([
      {
        name: "Table",
        kind: "table",
        groupBy: null,
        sort: [],
        visibleFields: null,
        dateField: null,
      },
      {
        name: "Board",
        kind: "board",
        groupBy: "status",
        sort: [],
        visibleFields: null,
        dateField: null,
      },
    ]);

    fireEvent.click(await screen.findByLabelText("Rename view Board"));
    // The create form stays mounted through the refresh, so scope to the
    // rename input rather than the ambiguous display value.
    fireEvent.change(screen.getByLabelText("New view name"), {
      target: { value: "My board" },
    });
    fireEvent.click(screen.getByText("Save view"));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual([
      "Table",
      "My board",
    ]);

    fireEvent.click(await screen.findByLabelText("Delete view My board"));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(3));
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual(["Table"]);
  });

  it("adds a view from the + beside the tabs through one schema rewrite, and opens it", async () => {
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    const onActiveViewChange = vi.fn();
    const view = renderPage(bridge, undefined, undefined, { onActiveViewChange });
    await screen.findByText("Plan");

    fireEvent.click(screen.getByRole("button", { name: "Add a view" }));
    const popover = within(screen.getByRole("dialog", { name: "Add a view" }));
    fireEvent.click(popover.getByRole("radio", { name: "Board" }));
    expect(
      within(popover.getByLabelText("Group by"))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["status", "title"]);
    expect((popover.getByLabelText("Group by") as HTMLSelectElement).value).toBe("status");
    fireEvent.change(popover.getByLabelText("Name"), { target: { value: "By status" } });
    fireEvent.click(popover.getByRole("button", { name: "Create view" }));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    expect(bridge.writeWorkspaceText.mock.calls[0]![0]).toMatchObject({
      relativePath: "tasks/collection.yaml",
      expectedContentHash: hashFor(0),
    });
    expect(lastWrittenSchema(bridge).schema.views).toEqual([
      {
        name: "Table",
        kind: "table",
        groupBy: null,
        sort: [],
        visibleFields: null,
        dateField: null,
      },
      {
        name: "By status",
        kind: "board",
        groupBy: "status",
        sort: [],
        visibleFields: null,
        dateField: null,
      },
    ]);
    await waitFor(() => expect(onActiveViewChange).toHaveBeenCalledExactlyOnceWith("By status"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a view" })).toBeNull());
    view.rerender(
      pageWithHost(undefined, undefined, { activeViewName: "By status", onActiveViewChange }),
    );
    expect(await screen.findByRole("button", { name: "Table" })).toBeTruthy();
    expect(
      (await screen.findByRole("button", { name: "By status" })).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("adds a calendar on the Collection's date field, and opens Fields on a new Date field when it has none", async () => {
    const dated: CollectionSchema = {
      ...SELECT_SCHEMA,
      fields: [...SELECT_SCHEMA.fields, { name: "due", type: "date" }],
    };
    const bridge = makeBridge([selectRecord()], dated);
    const first = renderPage(bridge);
    await screen.findByText("Plan");
    fireEvent.click(screen.getByRole("button", { name: "Add a view" }));
    fireEvent.click(screen.getByRole("radio", { name: "Calendar" }));
    expect((screen.getByLabelText("Date field") as HTMLSelectElement).value).toBe("due");
    fireEvent.click(screen.getByRole("button", { name: "Create view" }));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    expect(lastWrittenSchema(bridge).schema.views).toEqual([
      {
        name: "Table",
        kind: "table",
        groupBy: null,
        sort: [],
        visibleFields: null,
        dateField: null,
      },
      {
        name: "Calendar",
        kind: "calendar",
        groupBy: null,
        sort: [],
        visibleFields: null,
        dateField: "due",
      },
    ]);
    first.unmount();

    const undated = makeBridge([selectRecord()], SELECT_SCHEMA);
    renderPage(undated);
    await screen.findByText("Plan");
    fireEvent.click(screen.getByRole("button", { name: "Add a view" }));
    fireEvent.click(screen.getByRole("radio", { name: "Calendar" }));
    expect(screen.getByText("This Collection has no date field.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create view" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "A calendar needs a date field. Add one first.",
    );
    expect(undated.writeWorkspaceText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add a date field" }));
    const fields = await screen.findByTestId("collection-fields-dialog");
    expect((within(fields).getByLabelText("Field type") as HTMLSelectElement).value).toBe("date");
  });

  it("renames and deletes a view from its tab's menu through schema rewrites, follows the open view, and puts it back from Undo", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
    const onActiveViewChange = vi.fn(),
      onNotice = vi.fn();
    const page = renderPage(bridge, undefined, undefined, {
      activeViewName: "Sorted",
      onActiveViewChange,
      onNotice,
    });
    await screen.findByText("Plan");

    fireEvent.click(screen.getByRole("button", { name: "View actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const rename = within(screen.getByRole("dialog", { name: "Rename Sorted" }));
    fireEvent.change(rename.getByLabelText("Name"), { target: { value: "Newest" } });
    fireEvent.click(rename.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual([
      "All",
      "Newest",
    ]);
    expect(lastWrittenSchema(bridge).schema.views[1]!.sort).toEqual([
      { field: "title", direction: "desc" },
    ]);
    await waitFor(() => expect(onActiveViewChange).toHaveBeenCalledExactlyOnceWith("Newest"));
    page.rerender(
      pageWithHost(undefined, undefined, {
        activeViewName: "Newest",
        onActiveViewChange,
        onNotice,
      }),
    );
    expect(
      (await screen.findByRole("button", { name: "Newest" })).getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "View actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual(["All"]);
    await waitFor(() => expect(onActiveViewChange).toHaveBeenLastCalledWith(null));
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(
      "Deleted the view Newest",
      expect.any(Function),
    );

    act(() => onNotice.mock.calls[0]![1]());
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(3));
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual([
      "All",
      "Newest",
    ]);
    expect(lastWrittenSchema(bridge).schema.views[1]!.sort).toEqual([
      { field: "title", direction: "desc" },
    ]);
    await waitFor(() => expect(onActiveViewChange).toHaveBeenLastCalledWith("Newest"));
  });

  it("puts a view deleted in the Views dialog back in its place, and says why when its name was taken meanwhile", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
    const onNotice = vi.fn(),
      onError = vi.fn();
    renderPage(bridge, undefined, undefined, { onNotice, onError });
    await screen.findByText("Plan");
    openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Views" }));
    const dialog = within(screen.getByTestId("collection-views-dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Delete view All" }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledExactlyOnceWith(
        "Deleted the view All",
        expect.any(Function),
      ),
    );
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual(["Sorted"]);
    act(() => onNotice.mock.calls[0]![1]());
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual([
      "All",
      "Sorted",
    ]);

    fireEvent.click(await dialog.findByRole("button", { name: "Delete view All" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(2));
    fireEvent.click(await dialog.findByRole("button", { name: "Rename view Sorted" }));
    fireEvent.change(dialog.getByLabelText("New view name"), { target: { value: "All" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(4));
    act(() => onNotice.mock.calls[1]![1]());
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0]![0]).toBe(
      "dohc could not update this Collection. Another view is named All now.",
    );
    expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(4);
  });

  it("puts a deleted view back from Undo after the page closed, and leaves the shell as it is", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
    const onNotice = vi.fn(),
      onActiveViewChange = vi.fn(),
      onError = vi.fn();
    const page = renderPage(bridge, undefined, undefined, {
      activeViewName: "Sorted",
      onActiveViewChange,
      onNotice,
      onError,
    });
    await screen.findByText("Plan");
    fireEvent.click(screen.getByRole("button", { name: "View actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledOnce());
    expect(onActiveViewChange).toHaveBeenCalledExactlyOnceWith(null);
    page.unmount();
    act(() => onNotice.mock.calls[0]![1]());
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(lastWrittenSchema(bridge).schema.views.map((view) => view.name)).toEqual([
      "All",
      "Sorted",
    ]);
    expect(onActiveViewChange).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    { change: "a new view", result: { status: "conflict" as const } },
    { change: "a new view", result: { status: "written" as const, contentHash: hashFor(1) } },
    { change: "a rename", result: { status: "conflict" as const } },
    { change: "a rename", result: { status: "written" as const, contentHash: hashFor(1) } },
    { change: "a deletion", result: { status: "conflict" as const } },
    { change: "a deletion", result: { status: "written" as const, contentHash: hashFor(1) } },
  ])(
    "changes nothing in the shell when the write of $change ends after the page closed ($result.status)",
    async ({ change, result }) => {
      const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
      const onActiveViewChange = vi.fn(),
        onError = vi.fn();
      const page = renderPage(bridge, undefined, undefined, {
        activeViewName: "Sorted",
        onActiveViewChange,
        onError,
      });
      await screen.findByText("Plan");
      const write = deferred<typeof result>();
      bridge.writeWorkspaceText.mockReturnValue(write.promise as never);
      if (change === "a new view") {
        fireEvent.click(screen.getByRole("button", { name: "Add a view" }));
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Late view" } });
        fireEvent.click(screen.getByRole("button", { name: "Create view" }));
      } else {
        fireEvent.click(screen.getByRole("button", { name: "View actions" }));
        if (change === "a rename") {
          fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
          fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Late view" } });
          fireEvent.click(screen.getByRole("button", { name: "Rename" }));
        } else {
          fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
        }
      }
      await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
      page.unmount();
      await act(async () => write.resolve(result));
      expect(onActiveViewChange).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it.each(["a rename", "a deletion"])(
    "changes nothing in the shell when the Views dialog's write of %s ends after the page closed",
    async (change) => {
      const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
      const onActiveViewChange = vi.fn();
      const page = renderPage(bridge, undefined, undefined, {
        activeViewName: "Sorted",
        onActiveViewChange,
      });
      await screen.findByText("Plan");
      const write = deferred<{ status: "written"; contentHash: string }>();
      bridge.writeWorkspaceText.mockReturnValue(write.promise as never);
      fireEvent.click(screen.getByRole("button", { name: "Collection actions" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Views" }));
      const dialog = within(screen.getByTestId("collection-views-dialog"));
      if (change === "a rename") {
        fireEvent.click(dialog.getByRole("button", { name: "Rename view Sorted" }));
        fireEvent.change(dialog.getByLabelText("New view name"), {
          target: { value: "Late view" },
        });
        fireEvent.click(dialog.getByRole("button", { name: "Save view" }));
      } else {
        fireEvent.click(dialog.getByRole("button", { name: "Delete view Sorted" }));
      }
      await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
      page.unmount();
      await act(async () => write.resolve({ status: "written", contentHash: hashFor(1) }));
      expect(onActiveViewChange).not.toHaveBeenCalled();
    },
  );

  it("says in the popover why a view could not be added, and reports a delete that failed", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_VIEW_SCHEMA);
    const onError = vi.fn();
    renderPage(bridge, undefined, undefined, { onError });
    await screen.findByText("Plan");
    bridge.writeWorkspaceText.mockResolvedValue({ status: "conflict" } as never);

    fireEvent.click(screen.getByRole("button", { name: "Add a view" }));
    fireEvent.click(screen.getByRole("button", { name: "Create view" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This Collection changed while you were editing. Try again.",
    );
    expect(screen.getByRole("dialog", { name: "Add a view" })).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Add a view" }), { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "View actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0]![0]).toBe(
      "This Collection changed while you were editing. Try again.",
    );
    expect(onError.mock.calls[0]![2]).toBeTypeOf("function");
  });

  it("lists a button field, offers Button as a new field, and never as a board group", async () => {
    const bridge = makeBridge([selectRecord()], {
      ...SELECT_SCHEMA,
      fields: [...SELECT_SCHEMA.fields, { name: "Mark paid", type: "button" }],
    });
    renderPage(bridge);
    await screen.findByText("Plan");

    runAction("collection-fields-button");
    const fields = screen.getByTestId("collection-fields-dialog");
    expect(within(fields).getByText("Mark paid")).toBeDefined();
    expect(within(fields).getAllByText("Button").length).toBeGreaterThan(0);
    const types = within(screen.getByLabelText<HTMLSelectElement>("Field type")).getAllByRole(
      "option",
    );
    expect(types.map((option) => option.getAttribute("value"))).toContain("button");
    fireEvent.keyDown(document, { key: "Escape" });

    runAction("collection-views-button");
    fireEvent.change(screen.getByLabelText("View kind"), {
      target: { value: "board" },
    });
    const groups = within(await screen.findByLabelText("Group by")).getAllByRole("option");
    expect(groups.map((option) => option.getAttribute("value"))).toEqual(["", "status", "title"]);
  });
});

const CHECKBOX_SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
  fields: [
    { name: "title", type: "text" },
    { name: "done", type: "checkbox" },
  ],
  views: [],
};

describe("cell write queue", () => {
  it("keeps a queued edit and finishes it after the page unmounts", async () => {
    const withCheckbox = (id: string, title: string): CollectionRecord => {
      const base = record(id, title);
      return {
        ...base,
        values: [
          ...base.values,
          {
            field: "done",
            value: false,
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      };
    };
    const firstDoc = new Y.Doc();
    firstDoc.getMap("frontmatter").set("id", "rec-1");
    const nextDoc = new Y.Doc();
    nextDoc.getMap("frontmatter").set("id", "rec-2");
    const docFor = (saveState: UseEngineDoc["saveState"]) => (input: unknown) =>
      (input as { path: string }).path === "tasks/Plan.md"
        ? engineDocState({ available: true, doc: firstDoc, saveState })
        : engineDocState({ available: true, doc: nextDoc });
    docMock.current = docFor({ kind: "saved-here" });
    const bridge = makeBridge(
      [withCheckbox("rec-1", "Plan"), withCheckbox("rec-2", "Ship")],
      CHECKBOX_SCHEMA,
    );
    vi.stubGlobal("dohcDesktop", bridge);
    // The host in its own root, standing in for the shell: it must outlive
    // the page below exactly as the shell outlives a closed tab.
    const host = render(<CollectionFieldWriteHost />);
    const page = render(
      <CollectionPage
        workspaceId="ws-1"
        collectionPath="tasks"
        activeViewName={null}
        onActiveViewChange={() => undefined}
        onNewRecord={() => undefined}
        onOpenRecord={() => undefined}
        {...SHELL_PROPS}
      />,
    );
    await screen.findByText("Plan");

    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    expect(firstDoc.getMap("frontmatter").get("done")).toBe(true);
    expect(nextDoc.getMap("frontmatter").has("done")).toBe(false);

    page.unmount();

    docMock.current = docFor({ kind: "saving" });
    host.rerender(<CollectionFieldWriteHost />);
    docMock.current = docFor({ kind: "saved-here" });
    host.rerender(<CollectionFieldWriteHost />);

    await waitFor(() => expect(nextDoc.getMap("frontmatter").get("done")).toBe(true));
  });

  it("disables cell editing and says so while a write operation is in progress", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const base = record("rec-1", "Plan");
    const checkboxRecord: CollectionRecord = {
      ...base,
      values: [
        ...base.values,
        {
          field: "done",
          value: false,
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    };
    const bridge = makeBridge([checkboxRecord], CHECKBOX_SCHEMA);
    renderPage(bridge);
    await screen.findByText("Plan");

    let guard!: ReturnType<typeof beginCollectionWriteOperation>;
    act(() => {
      guard = beginCollectionWriteOperation("ws-1");
    });
    await screen.findByTestId("collection-writes-paused");
    expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);

    act(() => guard.release());
    await waitFor(() => expect(screen.queryByTestId("collection-writes-paused")).toBeNull());
    fireEvent.click(screen.getByRole("checkbox"));
    expect(doc.getMap("frontmatter").get("done")).toBe(true);
  });

  it("ticks a checkbox at once and keeps it ticked until a read that started after the save shows it", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const withDone = (done: boolean): CollectionRecord => {
      const base = record("rec-1", "Plan");
      const value = { field: "done", value: done, validation: { status: "valid" as const } };
      return { ...base, values: [...base.values, { ...value, resolvedRelations: [] }] };
    };
    const bridge = makeBridge([withDone(false)], CHECKBOX_SCHEMA);
    const page = renderPage(bridge);
    await screen.findByText("Plan");
    const ticked = () => (screen.getByRole("checkbox") as HTMLInputElement).checked;
    const marks = () => document.querySelectorAll("[data-cell-status]").length;
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole("checkbox"));
    expect(ticked()).toBe(true);
    expect(marks()).toBe(1);
    const result = (done: boolean): QueryCollectionRecordsResult => ({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [withDone(done)],
      groups: null,
      nextCursor: null,
    });
    let resolveEarly!: (value: QueryCollectionRecordsResult) => void;
    bridge.queryCollectionRecords.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveEarly = resolve;
      }),
    );
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/Plan.md"] });
    await act(() => vi.advanceTimersByTimeAsync(250));

    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
    page.rerender(pageWithHost());
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
    page.rerender(pageWithHost());
    expect(hasPendingCollectionFieldWrites()).toBe(false);
    await act(async () => resolveEarly(result(false)));
    expect(ticked()).toBe(true);
    expect(marks()).toBe(1);

    bridge.queryCollectionRecords.mockResolvedValueOnce(result(true));
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/Plan.md"] });
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(ticked()).toBe(true);
    expect(marks()).toBe(0);
  });

  it("keeps a tick on a reopened page when the save lands after its first read started", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const base = record("rec-1", "Plan");
    const unticked: CollectionRecord = {
      ...base,
      values: [
        ...base.values,
        { field: "done", value: false, validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    const bridge = makeBridge([unticked], CHECKBOX_SCHEMA);
    vi.stubGlobal("dohcDesktop", bridge);
    const host = render(<CollectionFieldWriteHost />);
    const page = () => (
      <CollectionPage
        workspaceId="ws-1"
        collectionPath="tasks"
        activeViewName={null}
        onActiveViewChange={() => undefined}
        onNewRecord={() => undefined}
        onOpenRecord={() => undefined}
        {...SHELL_PROPS}
      />
    );
    const first = render(page());
    await screen.findByText("Plan");
    fireEvent.click(screen.getByRole("checkbox"));
    first.unmount();

    let resolveFirstRead!: (value: QueryCollectionRecordsResult) => void;
    bridge.queryCollectionRecords.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirstRead = resolve;
      }),
    );
    render(page());
    await waitFor(() => expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(2));
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
    host.rerender(<CollectionFieldWriteHost />);
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
    host.rerender(<CollectionFieldWriteHost />);
    expect(hasPendingCollectionFieldWrites()).toBe(false);
    await act(async () =>
      resolveFirstRead({
        collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
        records: [unticked],
        groups: null,
        nextCursor: null,
      }),
    );
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    expect(document.querySelector('[data-cell-status="pending"]')).not.toBeNull();
  });

  it("shows a held change's receipt on its cell, and on a board's header and card", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const withDone = (done: boolean): CollectionRecord => {
      const base = selectRecord();
      const value = { field: "done", value: done, validation: { status: "valid" as const } };
      return { ...base, values: [...base.values, { ...value, resolvedRelations: [] }] };
    };
    const schema: CollectionSchema = {
      ...SELECT_SCHEMA,
      fields: [...SELECT_SCHEMA.fields, { name: "done", type: "checkbox" }],
      views: [
        {
          name: "Table",
          kind: "table",
          groupBy: null,
          sort: [],
          visibleFields: null,
          dateField: null,
        },
        ...BOARD_SCHEMA.views,
      ],
    };
    const bridge = makeBridge([withDone(false)], schema);
    const page = renderPage(bridge);
    await screen.findByText("Plan");
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [withDone(true)],
      groups: [{ value: "Todo", records: [withDone(true)] }],
      nextCursor: null,
    });
    fireEvent.click(screen.getByRole("checkbox"));
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
    page.rerender(pageWithHost());
    docMock.current = engineDocState({
      available: true,
      doc,
      saveState: { kind: "saved-to-host" },
    });
    page.rerender(pageWithHost());
    const receipt = "The host has this change. This device's file may still be updating.";
    await waitFor(() =>
      expect(document.querySelector('[data-cell-status="held"]')?.textContent).toBe(receipt),
    );
    const grid = screen.getByRole("grid");
    expect(screen.getAllByText(receipt).every((node) => grid.contains(node))).toBe(true);

    page.rerender(pageWithHost(undefined, undefined, { activeViewName: "Board" }));
    await waitFor(() => expect(screen.queryByRole("grid")).toBeNull());
    expect(document.querySelector('[data-cell-status="held"]')?.textContent).toBe(receipt);
    expect(screen.getAllByText(receipt)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(receipt)).toBeNull();
  });

  it("names a record by its stored title while title text that was never saved waits in its panel", async () => {
    retainUnsavedFieldText(
      "ws-1",
      "tasks",
      { recordId: "rec-1", recordPath: "tasks/Plan.md", field: "title" },
      "Unsaved plan",
      "Edits are paused.",
    );
    renderPage(makeBridge([record("rec-1", "Plan")]));
    fireEvent.click(await screen.findByRole("button", { name: "Open Plan" }));
    const panel = await screen.findByRole("complementary", { name: "Plan" });
    expect(within(panel).getByRole("heading", { name: "Plan" })).toBeTruthy();
  });
});

const BOARD_SCHEMA: CollectionSchema = {
  ...SELECT_SCHEMA,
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

const CALENDAR_SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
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

describe("record click-through", () => {
  it("opens the record's file from a table row's record", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    const onOpenRecord = vi.fn();
    renderPage(bridge, undefined, onOpenRecord);

    fireEvent.click(await screen.findByRole("button", { name: "Open Plan" }));
    expect(onOpenRecord).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Plan" })).getByRole("button", {
        name: "Open as page",
      }),
    );
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith("tasks/Plan.md");
  });

  it("opens the record's file from a board card's record", async () => {
    const bridge = makeBridge([selectRecord()], BOARD_SCHEMA, {
      groups: [{ value: "Todo", records: [selectRecord()] }],
    });
    const onOpenRecord = vi.fn();
    renderPage(bridge, undefined, onOpenRecord);

    fireEvent.click(await screen.findByRole("listitem", { name: "Plan" }));
    expect(onOpenRecord).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Plan" })).getByRole("button", {
        name: "Open as page",
      }),
    );
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith("tasks/Plan.md");
  });

  it("starts a record from a board column with the column's value", async () => {
    const schema: CollectionSchema = {
      ...BOARD_SCHEMA,
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "select", options: ["Todo", "Doing"] },
      ],
    };
    const bridge = makeBridge([selectRecord()], schema, {
      groups: [{ value: "Todo", records: [selectRecord()] }],
    });
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-new");
    docMock.current = engineDocState({ available: true, doc });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onOpenRecord = vi.fn();
    renderPage(bridge, onNewRecord, onOpenRecord);

    fireEvent.click(await screen.findByRole("button", { name: "New record in Doing" }));
    expect(onNewRecord).toHaveBeenCalledOnce();
    const [path, created, options] = onNewRecord.mock.calls[0]!;
    expect(path).toBe("tasks");
    expect(options).toEqual({ open: false });
    const made: CollectionRecord = {
      id: "rec-new",
      path: "tasks/Untitled.md",
      conflicted: false,
      values: [
        { field: "title", value: null, validation: { status: "valid" }, resolvedRelations: [] },
        { field: "status", value: "Doing", validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [selectRecord(), made],
      groups: [
        { value: "Todo", records: [selectRecord()] },
        { value: "Doing", records: [made] },
      ],
      nextCursor: null,
    });
    act(() => created!({ path: "tasks/Untitled.md", recordId: "rec-new" }));
    await waitFor(() => expect(doc.getMap("frontmatter").get("status")).toBe("Doing"));
    const record = await screen.findByRole("complementary", { name: "Untitled" });
    const heading = await within(record).findByRole<HTMLInputElement>("textbox", { name: "title" });
    expect(document.activeElement).toBe(heading);
    expect(heading.value).toBe("");
    expect(heading.placeholder).toBe("Untitled");
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("leaves the panel on a record the person opened while a board's new record was being made, and opens the new record's name for typing only once", async () => {
    const schema: CollectionSchema = {
      ...BOARD_SCHEMA,
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "select", options: ["Todo", "Doing"] },
      ],
    };
    const bridge = makeBridge([selectRecord()], schema, {
      groups: [{ value: "Todo", records: [selectRecord()] }],
    });
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-new");
    docMock.current = engineDocState({ available: true, doc });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    renderPage(bridge, onNewRecord);
    const made: CollectionRecord = {
      id: "rec-new",
      path: "tasks/Untitled.md",
      conflicted: false,
      values: [
        { field: "title", value: null, validation: { status: "valid" }, resolvedRelations: [] },
        { field: "status", value: "Doing", validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    const withMade = () =>
      bridge.queryCollectionRecords.mockResolvedValue({
        collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
        records: [selectRecord(), made],
        groups: [
          { value: "Todo", records: [selectRecord()] },
          { value: "Doing", records: [made] },
        ],
        nextCursor: null,
      });

    fireEvent.click(await screen.findByRole("button", { name: "New record in Doing" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Plan" }));
    const plan = await screen.findByRole("complementary", { name: "Plan" });
    withMade();
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Untitled.md", recordId: "rec-new" }));
    await screen.findByRole("button", { name: "Open Untitled" });
    expect(screen.getByRole("complementary")).toBe(plan);
    expect(within(plan).queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Untitled" }));
    const later = await screen.findByRole("complementary", { name: "Untitled" });
    await within(later).findByRole("heading", { name: "Untitled" });
    expect(within(later).queryByRole("textbox")).toBeNull();
    fireEvent.click(within(later).getByRole("button", { name: "Close record" }));

    fireEvent.click(screen.getByRole("button", { name: "New record in Doing" }));
    act(() => onNewRecord.mock.calls[1]![1]!({ path: "tasks/Untitled.md", recordId: "rec-new" }));
    const record = await screen.findByRole("complementary", { name: "Untitled" });
    const heading = await within(record).findByRole("textbox", { name: "title" });
    fireEvent.keyDown(heading, { key: "Escape" });
    fireEvent.click(within(record).getByRole("button", { name: "Close record" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Untitled" }));
    const again = await screen.findByRole("complementary", { name: "Untitled" });
    await within(again).findByRole("heading", { name: "Untitled" });
    expect(within(again).queryByRole("textbox")).toBeNull();
  });

  it("makes a record with no value filled in from New record beside a board, and opens it in the panel", async () => {
    const schema: CollectionSchema = {
      ...BOARD_SCHEMA,
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "select", options: ["Todo", "Doing"] },
      ],
    };
    const bridge = makeBridge([selectRecord()], schema, {
      groups: [{ value: "Todo", records: [selectRecord()] }],
    });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onOpenRecord = vi.fn();
    renderPage(bridge, onNewRecord, onOpenRecord);
    await screen.findByRole("button", { name: "New record in Doing" });
    fireEvent.click(screen.getByTestId("collection-new-record"));
    expect(onNewRecord).toHaveBeenCalledOnce();
    expect(onNewRecord.mock.calls[0]![2]).toEqual({ open: false });
    const made: CollectionRecord = {
      id: "rec-new",
      path: "tasks/Untitled.md",
      conflicted: false,
      values: [
        { field: "title", value: null, validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [selectRecord(), made],
      groups: [
        { value: "Todo", records: [selectRecord()] },
        { value: null, records: [made] },
      ],
      nextCursor: null,
    });
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Untitled.md", recordId: "rec-new" }));
    const record = await screen.findByRole("complementary", { name: "Untitled" });
    expect(document.activeElement).toBe(
      await within(record).findByRole("textbox", { name: "title" }),
    );
    expect(onOpenRecord).not.toHaveBeenCalled();
    // No field is written: the record has no column's value.
    expect(hasPendingCollectionFieldWrites()).toBe(false);
  });

  it("opens no panel for a record made after the page closed, and still writes its column's value", async () => {
    const schema: CollectionSchema = {
      ...BOARD_SCHEMA,
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "select", options: ["Todo", "Doing"] },
      ],
    };
    const bridge = makeBridge([selectRecord()], schema, {
      groups: [{ value: "Todo", records: [selectRecord()] }],
    });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const view = renderPage(bridge, onNewRecord);
    fireEvent.click(await screen.findByRole("button", { name: "New record in Doing" }));
    view.unmount();
    const queries = bridge.queryCollectionRecords.mock.calls.length;
    onNewRecord.mock.calls[0]![1]!({ path: "tasks/Untitled.md", recordId: "rec-new" });
    await Promise.resolve();
    expect(hasPendingCollectionFieldWrites()).toBe(true);
    expect(bridge.queryCollectionRecords.mock.calls.length).toBe(queries);
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("starts a record on a calendar day with the day in the calendar's date field, and opens it in the panel", async () => {
    const today = new Date();
    const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-15`;
    const dated: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        { field: "title", value: "Plan", validation: { status: "valid" }, resolvedRelations: [] },
        { field: "due", value: iso, validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    const bridge = makeBridge([dated], CALENDAR_SCHEMA);
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-new");
    docMock.current = engineDocState({ available: true, doc });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onOpenRecord = vi.fn();
    renderPage(bridge, onNewRecord, onOpenRecord);
    await screen.findByText("Plan");
    const month = today.toLocaleString("en-US", { month: "long" });
    fireEvent.click(
      screen.getByRole("button", { name: `New record on ${month} 20, ${today.getFullYear()}` }),
    );
    expect(onNewRecord).toHaveBeenCalledOnce();
    expect(onNewRecord.mock.calls[0]![2]).toEqual({ open: false });
    const day = iso.replace(/-15$/, "-20");
    const made: CollectionRecord = {
      id: "rec-new",
      path: "tasks/Untitled.md",
      conflicted: false,
      values: [
        { field: "title", value: null, validation: { status: "valid" }, resolvedRelations: [] },
        { field: "due", value: day, validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [dated, made],
      groups: null,
      nextCursor: null,
    });
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Untitled.md", recordId: "rec-new" }));
    await waitFor(() => expect(doc.getMap("frontmatter").get("due")).toBe(day));
    const record = await screen.findByRole("complementary", { name: "Untitled" });
    expect(document.activeElement).toBe(
      await within(record).findByRole("textbox", { name: "title" }),
    );
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("offers no New record on a calendar's days to someone who cannot change the Collection", async () => {
    const today = new Date();
    const dated: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        { field: "title", value: "Plan", validation: { status: "valid" }, resolvedRelations: [] },
        {
          field: "due",
          value: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-15`,
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    };
    renderPage(makeBridge([dated], CALENDAR_SCHEMA), undefined, undefined, { readOnly: true });
    await screen.findByText("Plan");
    expect(screen.queryAllByRole("button", { name: /^New record on / })).toEqual([]);
  });

  it("reports a board column color that could not be saved, with a retry", async () => {
    const bridge = makeBridge([selectRecord()], BOARD_SCHEMA, {
      groups: [{ value: "Todo", records: [selectRecord()] }],
    });
    bridge.writeWorkspaceText.mockRejectedValueOnce(new Error("disk full"));
    const onError = vi.fn<CollectionPageProps["onError"]>();
    renderPage(bridge, undefined, undefined, { onError });

    fireEvent.click(await screen.findByRole("button", { name: "Todo options" }));
    fireEvent.click(screen.getByRole("radio", { name: "Plum" }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const [message, , retry] = onError.mock.calls[0]!;
    expect(message).toMatch(/^dohc could not update this Collection\./);
    retry!();
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(lastWrittenSchema(bridge).schema.fields[1]).toMatchObject({ colors: { Todo: "plum" } });
  });

  it("opens the record's file from a calendar entry's record", async () => {
    const dated: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        {
          field: "title",
          value: "Plan",
          validation: { status: "valid" },
          resolvedRelations: [],
        },
        {
          field: "due",
          value: localToday(),
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    };
    const bridge = makeBridge([dated], CALENDAR_SCHEMA);
    const onOpenRecord = vi.fn();
    renderPage(bridge, undefined, onOpenRecord);

    fireEvent.click(await screen.findByText("Plan"));
    expect(onOpenRecord).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Plan" })).getByRole("button", {
        name: "Open as page",
      }),
    );
    expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith("tasks/Plan.md");
  });
});

describe("pagination", () => {
  it("retries a near-end page after observation refresh replaces a pending page", async () => {
    const bridge = makeBridge([]);
    const firstRecords = Array.from({ length: 100 }, (_, n) => record(`rec-${n}`, `Task ${n}`));
    const cursor = { sortValues: [], recordPath: "tasks/99.md", recordId: "rec-99" };
    const second = deferred<QueryCollectionRecordsResult>();
    const result = (
      records: CollectionRecord[],
      nextCursor: typeof cursor | null,
    ): QueryCollectionRecordsResult => ({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records,
      groups: null,
      nextCursor,
    });
    let pages = 0;
    bridge.queryCollectionRecords.mockImplementation(async (params) => {
      if (!("cursor" in params)) return result(firstRecords, cursor);
      if (++pages === 1) return second.promise;
      return result([record("last", "Last record")], null);
    });
    const { container } = renderPage(bridge);
    await waitFor(() => expect(screen.getByRole("grid").getAttribute("aria-rowcount")).toBe("101"));
    const scroller = container.querySelector<HTMLElement>("[role=grid]")!;
    scroller.scrollTop = 2800;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(pages).toBe(1));
    bridge.emitWorkspaceActivity({
      workspaceId: "ws-1",
      paths: ["tasks/changed.md"],
      pathSetChanged: false,
    });
    await waitFor(() => expect(pages).toBe(2));
    await act(async () => {
      second.resolve(result([record("stale", "Stale record")], null));
      await second.promise;
    });
    await waitFor(() => expect(screen.getByRole("grid").getAttribute("aria-rowcount")).toBe("102"));
    expect(screen.queryByText("Stale record")).toBeNull();
  });

  // Serves the engine's paged shape: each page but the last carries a
  // cursor, and a request with `cursor` serves the page after it.
  function servePages(
    bridge: ReturnType<typeof makeBridge>,
    pages: { records: CollectionRecord[]; groups: CollectionRecordGroup[] | null }[],
  ) {
    const cursorFor = (page: number) => ({
      sortValues: [{ present: true, value: String(page) }],
      recordPath: `tasks/page-${page}.md`,
      recordId: `page-${page}`,
    });
    bridge.queryCollectionRecords.mockImplementation(async (params) => {
      const { cursor } = params as { cursor?: { recordId: string } };
      const index = cursor ? Number(cursor.recordId.slice("page-".length)) + 1 : 0;
      const page = pages[index];
      if (!page) throw new Error(`no page ${index}`);
      return {
        collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
        records: page.records,
        groups: page.groups,
        nextCursor: index + 1 < pages.length ? cursorFor(index) : null,
      };
    });
  }

  function statusRecord(id: string, title: string): CollectionRecord {
    return {
      ...record(id, title),
      values: [
        ...record(id, title).values,
        {
          field: "status",
          value: "Todo",
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    };
  }

  it("drains every page so a board view places all cards", async () => {
    const bridge = makeBridge([], BOARD_SCHEMA);
    const pageOne = statusRecord("rec-1", "Plan");
    const pageTwo = statusRecord("rec-2", "Ship");
    servePages(bridge, [
      { records: [pageOne], groups: [{ value: "Todo", records: [pageOne] }] },
      { records: [pageTwo], groups: [{ value: "Todo", records: [pageTwo] }] },
    ]);
    renderPage(bridge);

    expect(await screen.findByText("Plan")).toBeDefined();
    expect(await screen.findByText("Ship")).toBeDefined();
    // The ungrouped read started with the schema, which the board does not use, then both pages.
    expect(bridge.queryCollectionRecords).toHaveBeenCalledTimes(3);
    expect(bridge.queryCollectionRecords).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: expect.objectContaining({ recordId: "page-0" }),
      }),
    );
  });
});

const RELATION_SCHEMA: CollectionSchema = {
  name: "Tasks",
  description: null,
  fields: [
    { name: "title", type: "text" },
    { name: "owner", type: "relation", collection: "people", many: false },
  ],
  views: [],
};

function person(id: string, name: string): CollectionRecord {
  return {
    id,
    path: `people/${name}.md`,
    conflicted: false,
    values: [
      {
        field: "name",
        value: name,
        validation: { status: "valid" },
        resolvedRelations: [],
      },
    ],
  };
}

describe("relation picking", () => {
  it("queries the related collection and writes the picked id through the record's doc", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const relationRecord: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        {
          field: "title",
          value: "Plan",
          validation: { status: "valid" },
          resolvedRelations: [],
        },
        {
          field: "owner",
          value: "rec-p1",
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-p1", label: "Ada" }],
        },
      ],
    };
    const bridge = makeBridge([relationRecord], RELATION_SCHEMA, {
      related: { people: [person("rec-p1", "Ada"), person("rec-p2", "Grace")] },
    });
    renderPage(bridge);
    await screen.findByText("Plan");

    fireEvent.click(screen.getByRole("button", { name: "Edit owner" }));
    fireEvent.click(await screen.findByRole("option", { name: "Grace" }));

    expect(bridge.queryCollectionRecords).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      collectionPath: "people",
      limit: 100,
    });
    await waitFor(() => expect(doc.getMap("frontmatter").get("owner")).toBe("rec-p2"));
  });

  it("opens a cross-Collection relation chip from a table row with that row as Back origin", async () => {
    const first: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        {
          field: "title",
          value: "Plan",
          validation: { status: "valid" },
          resolvedRelations: [],
        },
        {
          field: "owner",
          value: "rec-p1",
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-p1", label: "Ada" }],
        },
      ],
    };
    const other: CollectionRecord = {
      id: "rec-2",
      path: "tasks/Other.md",
      conflicted: false,
      values: [
        {
          field: "title",
          value: "Other",
          validation: { status: "valid" },
          resolvedRelations: [],
        },
        {
          field: "owner",
          value: "rec-p2",
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-p2", label: "Grace" }],
        },
      ],
    };
    const onOpenRelatedRecord = vi.fn();
    const bridge = makeBridge([first, other], RELATION_SCHEMA, {
      related: { people: [person("rec-p1", "Ada"), person("rec-p2", "Grace")] },
    });
    // Panel closed: table chip still sends the clicked row as Back origin.
    renderPage(bridge, undefined, undefined, { onOpenRelatedRecord });
    await screen.findByText("Plan");

    fireEvent.click(screen.getByRole("link", { name: "Ada" }));
    expect(onOpenRelatedRecord).toHaveBeenCalledWith({
      collectionPath: "people",
      recordId: "rec-p1",
      returnTrail: [{ collectionPath: "tasks", recordId: "rec-1", label: "Plan" }],
    });
    expect(screen.queryByRole("listbox")).toBeNull();

    // Panel open on a different row: table chip returns to the clicked row, not the open panel row.
    cleanup();
    onOpenRelatedRecord.mockClear();
    renderPage(bridge, undefined, undefined, {
      onOpenRelatedRecord,
      initialOpenRecord: "rec-2",
    });
    await screen.findByTestId("collection-record-panel");
    fireEvent.click(screen.getByRole("link", { name: "Ada" }));
    expect(onOpenRelatedRecord).toHaveBeenCalledWith({
      collectionPath: "people",
      recordId: "rec-p1",
      returnTrail: [{ collectionPath: "tasks", recordId: "rec-1", label: "Plan" }],
    });
  });

  it("carries the full Back trail across Collections and restores remaining steps on Back", async () => {
    const multiSchema: CollectionSchema = {
      name: "Tasks",
      description: null,
      fields: [
        { name: "title", type: "text" },
        { name: "blocks", type: "relation", collection: "tasks", many: true },
        { name: "owner", type: "relation", collection: "people", many: false },
      ],
      views: [],
    };
    const first: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        { field: "title", value: "Plan", validation: { status: "valid" }, resolvedRelations: [] },
        {
          field: "blocks",
          value: ["rec-2"],
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-2", label: "Ship" }],
        },
      ],
    };
    const second: CollectionRecord = {
      id: "rec-2",
      path: "tasks/Ship.md",
      conflicted: false,
      values: [
        { field: "title", value: "Ship", validation: { status: "valid" }, resolvedRelations: [] },
        {
          field: "owner",
          value: "rec-p1",
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-p1", label: "Ada" }],
        },
      ],
    };
    const onOpenRelatedRecord = vi.fn();
    const bridge = makeBridge([first, second], multiSchema, {
      related: { people: [person("rec-p1", "Ada")] },
    });
    renderPage(bridge, undefined, undefined, {
      onOpenRelatedRecord,
      initialOpenRecord: "rec-1",
    });
    const panel = await screen.findByTestId("collection-record-panel");
    fireEvent.click(within(panel).getByRole("link", { name: "Ship" }));
    await waitFor(() =>
      expect(screen.getByTestId("collection-record-panel").getAttribute("aria-label")).toBe("Ship"),
    );
    fireEvent.click(
      within(screen.getByTestId("collection-record-panel")).getByRole("link", { name: "Ada" }),
    );
    expect(onOpenRelatedRecord).toHaveBeenCalledWith({
      collectionPath: "people",
      recordId: "rec-p1",
      returnTrail: [
        { collectionPath: "tasks", recordId: "rec-1", label: "Plan" },
        { collectionPath: "tasks", recordId: "rec-2", label: "Ship" },
      ],
    });

    // Returning via recordFocus with a multi-step trail passes the remaining trail when popping Back.
    cleanup();
    onOpenRelatedRecord.mockClear();
    renderPage(bridge, undefined, undefined, {
      onOpenRelatedRecord,
      recordFocus: {
        recordId: "rec-2",
        seq: 1,
        returnTrail: [
          { collectionPath: "projects", recordId: "rec-p0", label: "Launch" },
          { collectionPath: "people", recordId: "rec-p1", label: "Ada" },
        ],
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId("collection-record-panel").getAttribute("aria-label")).toBe("Ship"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to Ada" }));
    expect(onOpenRelatedRecord).toHaveBeenCalledWith({
      collectionPath: "people",
      recordId: "rec-p1",
      returnTrail: [{ collectionPath: "projects", recordId: "rec-p0", label: "Launch" }],
    });
  });

  it("keeps Back trail across remount, preserves Back on refused navigation, and focuses panel after initial query load", async () => {
    const first = record("rec-1", "Plan");
    const bridge = makeBridge([first], RELATION_SCHEMA);
    let resolveDetails!: (value: Awaited<ReturnType<typeof bridge.getCollection>>) => void;
    let resolveRecords!: (value: Awaited<ReturnType<typeof bridge.queryCollectionRecords>>) => void;
    bridge.getCollection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDetails = resolve;
        }),
    );
    bridge.queryCollectionRecords.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRecords = resolve;
        }),
    );
    const onOpenRelatedRecord = vi.fn(() => false);
    const onBackTrailChange = vi.fn();
    const onRecordFocused = vi.fn();
    renderPage(bridge, undefined, undefined, {
      onOpenRelatedRecord,
      onBackTrailChange,
      onRecordFocused,
      initialOpenRecord: "rec-1",
      initialBackTrail: [{ collectionPath: "projects", recordId: "rec-p0", label: "Launch" }],
      recordFocus: {
        recordId: "rec-1",
        seq: 1,
        returnTrail: [{ collectionPath: "projects", recordId: "rec-p0", label: "Launch" }],
      },
    });
    // Schema arrives while records query is still pending: skeleton stays up and focus waits.
    await act(async () => {
      resolveDetails({
        path: "tasks",
        objectId: "col-tasks",
        status: "valid",
        reasons: [],
        schema: RELATION_SCHEMA,
        recordCount: 1,
      });
    });
    expect(screen.queryByTestId("collection-record-panel")).toBeNull();
    expect(onRecordFocused).not.toHaveBeenCalled();

    // Once the first records query settles, RecordPanel mounts and takes focus.
    await act(async () => {
      resolveRecords({
        collection: { path: "tasks", objectId: "col-tasks", status: "valid", reasons: [] },
        records: [first],
        groups: null,
        nextCursor: null,
      });
    });
    const panel = await screen.findByTestId("collection-record-panel");
    await waitFor(() => expect(document.activeElement).toBe(panel));
    expect(onRecordFocused).toHaveBeenCalledWith(1);
    const back = screen.getByRole("button", { name: "Back to Launch" });

    // Refused cross-Collection Back keeps the step available to retry.
    fireEvent.click(back);
    expect(onOpenRelatedRecord).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Back to Launch" })).toBeTruthy();

    // Accepted cross-Collection Back clears this tab's trail.
    onOpenRelatedRecord.mockReturnValueOnce(true);
    fireEvent.click(back);
    expect(onBackTrailChange).toHaveBeenLastCalledWith([], null);
  });

  it("opens a same-Collection relation in the record panel with Back navigation and shows a contextual peek on focus", async () => {
    const selfSchema: CollectionSchema = {
      name: "Tasks",
      description: null,
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "select", options: ["Todo", "Done"] },
        { name: "blocks", type: "relation", collection: "tasks", many: true },
      ],
      views: [],
    };
    const first: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        { field: "title", value: "Plan", validation: { status: "valid" }, resolvedRelations: [] },
        { field: "status", value: "Todo", validation: { status: "valid" }, resolvedRelations: [] },
        {
          field: "blocks",
          value: ["rec-2"],
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-2", label: "Ship" }],
        },
      ],
    };
    const second: CollectionRecord = {
      id: "rec-2",
      path: "tasks/Ship.md",
      conflicted: false,
      values: [
        { field: "title", value: "Ship", validation: { status: "valid" }, resolvedRelations: [] },
        { field: "status", value: "Done", validation: { status: "valid" }, resolvedRelations: [] },
      ],
    };
    const bridge = makeBridge([first, second], selfSchema);
    bridge.readWorkspaceText = vi.fn(async () => ({
      text: "---\nid: rec-2\ntitle: Ship\n---\n\nReady for release.",
      truncated: false,
      contentHash: "c".repeat(64),
    }));
    renderPage(bridge, undefined, undefined, { initialOpenRecord: "rec-1" });
    const panel = await screen.findByTestId("collection-record-panel");
    const chip = within(panel).getByRole("link", { name: "Ship" });
    expect(chip.parentElement?.className).toContain("max-w-full");
    expect(chip.parentElement?.className).toContain("min-w-0");

    fireEvent.focus(chip);
    const peek = await screen.findByTestId("relation-peek-card");
    await waitFor(() => expect(peek.textContent).toContain("Ready for release."));
    expect(peek.textContent).toContain("Tasks");
    expect(peek.textContent).toContain("Done");

    fireEvent.click(chip);
    await waitFor(() =>
      expect(screen.getByTestId("collection-record-panel").getAttribute("aria-label")).toBe("Ship"),
    );
    const back = screen.getByRole("button", { name: "Back to Plan" });
    fireEvent.click(back);
    await waitFor(() =>
      expect(screen.getByTestId("collection-record-panel").getAttribute("aria-label")).toBe("Plan"),
    );
    expect(screen.queryByRole("button", { name: /Back to/ })).toBeNull();
  });

  it("shows Unavailable in the relation peek when the target Collection is inaccessible", async () => {
    const relationRecord: CollectionRecord = {
      id: "rec-1",
      path: "tasks/Plan.md",
      conflicted: false,
      values: [
        { field: "title", value: "Plan", validation: { status: "valid" }, resolvedRelations: [] },
        {
          field: "owner",
          value: "rec-p1",
          validation: { status: "valid" },
          resolvedRelations: [{ recordId: "rec-p1", label: "Ada" }],
        },
      ],
    };
    const bridge = makeBridge([relationRecord], RELATION_SCHEMA);
    bridge.getCollection.mockImplementation(async (payload?: { collectionPath?: string }) => {
      const targetPath = payload?.collectionPath ?? "tasks";
      if (targetPath === "people") throw new Error("Outside shared scope");
      return {
        path: targetPath,
        objectId: "col-tasks",
        status: "valid" as const,
        reasons: [],
        schema: RELATION_SCHEMA,
        recordCount: 1,
      };
    });
    renderPage(bridge, undefined, undefined, { initialOpenRecord: "rec-1" });
    const panel = await screen.findByTestId("collection-record-panel");
    fireEvent.focus(within(panel).getByRole("link", { name: "Ada" }));
    const peek = await screen.findByTestId("relation-peek-card");
    await waitFor(() => expect(peek.textContent).toContain("Unavailable"));
    expect(peek.textContent).not.toContain("Outside shared scope");
  });
});

describe("Button fields", () => {
  const BUTTON_SCHEMA: CollectionSchema = {
    ...SCHEMA,
    fields: [
      ...SCHEMA.fields,
      { name: "Mark paid", type: "button" },
      { name: "Archive", type: "button" },
    ],
  };
  const READY: AutomationButtonState = { kind: "ready", automationId: "collection:tasks#paid" };
  const buttonsWith = (extra: Parameters<typeof makeBridge>[2] = {}) =>
    makeBridge([record("rec-1", "Invoice 12")], BUTTON_SCHEMA, {
      buttons: [
        { field: "Mark paid", state: READY },
        {
          field: "Archive",
          state: { kind: "no-automation", reason: "No automation uses this button." },
        },
      ],
      ...extra,
    });

  it("presses a button for its record, stays busy until the run settles, and shows the result", async () => {
    const bridge = buttonsWith();
    vi.stubGlobal("dohcDesktop", bridge);
    const onNotice = vi.fn();
    render(pageWithHost(undefined, undefined, { onNotice }));
    const button = await screen.findByRole("button", { name: "Mark paid for Invoice 12" });
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Mark paid for Invoice 12" })).toBe(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    await waitFor(() => expect(bridge.pressAutomationButton).toHaveBeenCalledTimes(1));
    const pressed = bridge.pressAutomationButton.mock.calls[0]![0];
    expect(pressed).toEqual({
      workspaceId: "ws-1",
      collectionPath: "tasks",
      field: "Mark paid",
      recordId: "rec-1",
      pressId: expect.any(String),
      confirmed: [],
    });
    expect(pressed.pressId).toMatch(/^[0-9a-f-]{36}$/);
    act(() =>
      bridge.emitRunWaiting({ workspaceId: "ws-1", claimId: "atc_press", reason: "roster" }),
    );
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Waiting to check who can edit this Collection.",
    );
    act(() =>
      bridge.emitRunSettled({
        workspaceId: "ws-1",
        claimId: "atc_press",
        outcome: "done",
        error: null,
      }),
    );
    expect(onNotice).toHaveBeenCalledWith("Ran Mark paid on Invoice 12");
    expect(button.getAttribute("aria-busy")).toBeNull();
  });

  it("says why a button cannot run, and does not press it", async () => {
    const bridge = buttonsWith();
    vi.stubGlobal("dohcDesktop", bridge);
    render(pageWithHost());
    const button = await screen.findByRole("button", { name: "Archive for Invoice 12" });
    await waitFor(() => expect(button.getAttribute("aria-describedby")).not.toBeNull());
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const words = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(words.textContent).toBe("No automation uses this button.");
    expect(words.hidden).toBe(true);
    fireEvent.focus(button);
    expect(words.hidden).toBe(false);
    fireEvent.keyDown(button, { key: "Escape" });
    expect(words.hidden).toBe(true);
    fireEvent.click(button);
    expect(bridge.pressAutomationButton).not.toHaveBeenCalled();
  });

  it("drops a closed workspace's runs, so their end does not report", async () => {
    const bridge = buttonsWith();
    vi.stubGlobal("dohcDesktop", bridge);
    const onNotice = vi.fn(),
      onError = vi.fn();
    const page = render(pageWithHost(undefined, undefined, { onNotice, onError }));
    const button = await screen.findByRole("button", { name: "Mark paid for Invoice 12" });
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button);
    await waitFor(() => expect(bridge.pressAutomationButton).toHaveBeenCalled());
    await act(async () => undefined);
    page.unmount();
    disposeAutomationButtons("ws-1");
    act(() =>
      bridge.emitRunSettled({
        workspaceId: "ws-1",
        claimId: "atc_press",
        outcome: "done",
        error: null,
      }),
    );
    expect(onNotice).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("offers Button in Fields, and Choose what it does opens the builder on a button nothing uses", async () => {
    const bridge = Object.assign(buttonsWith(), {
      onAutomationRunsChanged: () => () => undefined,
      onAutomationHoldsChanged: () => () => undefined,
      listAutomationTargets: async () => ({ collections: [] }),
      checkCollectionAutomation: async () => ({
        diagnostics: [],
        formulaProblems: [],
        findProblems: [],
        cannotRun: null,
        missingFiles: [],
      }),
      listAutomationGroups: async () => ({ groups: [] }),
      listAutomationPeople: async () => ({ status: "listed", people: [] }),
      readScheduleHost: async () => ({ kind: "this-computer" }),
      onScheduleHostChanged: () => () => undefined,
      onCloudSessionChanged: () => () => undefined,
    });
    vi.stubGlobal("dohcDesktop", bridge);
    render(pageWithHost());
    await screen.findByRole("button", { name: "Collection actions" });
    runAction("collection-fields-button");
    const dialog = await screen.findByTestId("collection-fields-dialog");
    expect(within(dialog).getByRole("option", { name: "Button" })).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: "Choose what it does: Mark paid" }),
    ).toBeNull();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Choose action: Archive" }));
    await waitFor(() => expect(screen.queryByTestId("collection-fields-dialog")).toBeNull());
    const panel = await screen.findByTestId("collection-automations-panel");
    expect((within(panel).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Archive",
    );
    expect(
      (within(panel).getByRole("combobox", { name: "Trigger" }) as HTMLSelectElement).value,
    ).toBe("button");
    expect(
      (within(panel).getByRole("combobox", { name: "Button" }) as HTMLSelectElement).value,
    ).toBe("Archive");
  });
});

describe("a calendar view without a date field", () => {
  const schema: CollectionSchema = {
    ...CALENDAR_SCHEMA,
    fields: [{ name: "title", type: "text" }],
    views: [{ ...CALENDAR_SCHEMA.views[0]!, dateField: null }],
  };

  it("asks for one and opens Fields on a new Date field", async () => {
    renderPage(makeBridge([record("rec-1", "Plan")], schema));

    expect(await screen.findByText("A calendar needs a date field.")).toBeDefined();
    expect(screen.queryByRole("grid")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add a date field" }));
    const dialog = await screen.findByTestId("collection-fields-dialog");
    expect((within(dialog).getByLabelText("Field type") as HTMLSelectElement).value).toBe("date");
    expect(document.activeElement).toBe(within(dialog).getByLabelText("Field name"));
  });

  it("leaves the button out for someone who cannot change fields", async () => {
    renderPage(makeBridge([record("rec-1", "Plan")], schema), undefined, undefined, {
      readOnly: true,
    });

    expect(await screen.findByText("A calendar needs a date field.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Add a date field" })).toBeNull();
  });
});

describe("table pickers", () => {
  const valid = { validation: { status: "valid" as const }, resolvedRelations: [] };
  const PEOPLE_SCHEMA: CollectionSchema = {
    ...SCHEMA,
    fields: [...SCHEMA.fields, { name: "owner", type: "person" }, { name: "site", type: "url" }],
  };
  const ownedRecord = (): CollectionRecord => ({
    ...record("rec-1", "Plan"),
    values: [
      ...record("rec-1", "Plan").values,
      { field: "owner", value: "user-7", ...valid },
      { field: "site", value: "website.example", ...valid },
    ],
  });
  const LISTED: ListAutomationPeopleResult = {
    status: "listed",
    people: [
      {
        userId: "user-7",
        name: "Ada",
        you: true,
        noticeStopped: null,
      },
      {
        userId: "user-9",
        name: "Grace",
        you: false,
        noticeStopped: "Grace cannot open Tasks.",
      },
    ],
  };
  const page = (collectionPath: string) => (
    <>
      <CollectionPage
        workspaceId="ws-1"
        collectionPath={collectionPath}
        activeViewName={null}
        onActiveViewChange={() => undefined}
        onNewRecord={() => undefined}
        onOpenRecord={() => undefined}
        {...SHELL_PROPS}
      />
      <CollectionFieldWriteHost />
    </>
  );

  it("shows people by name and picks one from the people main lists for this Collection", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    const bridge = makeBridge([ownedRecord()], PEOPLE_SCHEMA);
    bridge.listAutomationPeople.mockResolvedValue(LISTED);
    renderPage(bridge);

    expect(await screen.findByText("Ada")).toBeDefined();
    expect(screen.queryByText("user-7")).toBeNull();
    expect(bridge.listAutomationPeople).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      collectionPath: "tasks",
    });

    fireEvent.click(fieldCell(1));
    expect(screen.getByRole("combobox", { name: "Search people" })).toBeDefined();
    fireEvent.click(screen.getByRole("option", { name: "Grace" }));
    expect(doc.getMap("frontmatter").get("owner")).toBe("user-9");
  });

  it.each([
    [
      "main cannot list people here",
      async (): Promise<ListAutomationPeopleResult> => ({ status: "unavailable" }),
    ],
    [
      "main cannot check who has access yet",
      async (): Promise<ListAutomationPeopleResult> => ({
        status: "waiting",
        reason: "dohc cannot check who can edit Tasks yet.",
      }),
    ],
    [
      "the list is empty",
      async (): Promise<ListAutomationPeopleResult> => ({ status: "listed", people: [] }),
    ],
    [
      "the read fails",
      async (): Promise<ListAutomationPeopleResult> => {
        throw new Error("offline");
      },
    ],
  ])("keeps the typed id for a person when %s", async (_why, answer) => {
    const bridge = makeBridge([ownedRecord()], PEOPLE_SCHEMA);
    bridge.listAutomationPeople.mockImplementation(answer);
    const onError = vi.fn<CollectionPageProps["onError"]>();
    renderPage(bridge, undefined, undefined, { onError });

    expect(await screen.findByText("user-7")).toBeDefined();
    await waitFor(() => expect(bridge.listAutomationPeople).toHaveBeenCalledOnce());
    await act(async () => {});
    fireEvent.click(fieldCell(1));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("user-7");
    // The typed id still works, so there is nothing to report.
    expect(onError).not.toHaveBeenCalled();
  });

  it("reads no people for a Collection without a person field", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    renderPage(bridge);
    await screen.findByText("Plan");
    await act(async () => {});
    expect(bridge.listAutomationPeople).not.toHaveBeenCalled();
  });

  it("ignores a list of people that answers after the page moved to another Collection", async () => {
    const bridge = makeBridge([ownedRecord()], PEOPLE_SCHEMA);
    const late = deferred<ListAutomationPeopleResult>();
    bridge.listAutomationPeople.mockImplementation(({ collectionPath }) =>
      collectionPath === "tasks" ? late.promise : Promise.resolve({ status: "unavailable" }),
    );
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(page("tasks"));
    await screen.findByText("user-7");
    await waitFor(() =>
      expect(bridge.listAutomationPeople).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        collectionPath: "tasks",
      }),
    );

    view.rerender(page("projects"));
    await waitFor(() =>
      expect(bridge.listAutomationPeople).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        collectionPath: "projects",
      }),
    );
    await act(async () => late.resolve(LISTED));

    expect(await screen.findByText("user-7")).toBeDefined();
    expect(screen.queryByText("Ada")).toBeNull();
    fireEvent.click(fieldCell(1));
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it.each([
    ["select", "Todo"],
    ["multi-select", ["Todo"]],
  ] as const)(
    "saves a %s option's color from the table's picker to the schema",
    async (type, value) => {
      const schema: CollectionSchema = {
        ...SCHEMA,
        fields: [...SCHEMA.fields, { name: "status", type, options: ["Todo", "Doing"] }],
      };
      const bridge = makeBridge(
        [
          {
            ...record("rec-1", "Plan"),
            values: [
              ...record("rec-1", "Plan").values,
              { field: "status", value: typeof value === "string" ? value : [...value], ...valid },
            ],
          },
        ],
        schema,
      );
      renderPage(bridge);
      await screen.findByText("Plan");

      fireEvent.click(fieldCell(1));
      fireEvent.click(screen.getByRole("button", { name: "Options for Doing" }));
      fireEvent.click(
        within(screen.getByRole("radiogroup", { name: "Color for Doing" })).getByRole("radio", {
          name: "Plum",
        }),
      );
      await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
      expect(lastWrittenSchema(bridge).schema.fields[1]).toEqual({
        name: "status",
        type,
        options: ["Todo", "Doing"],
        colors: { Doing: "plum" },
      });
      await waitFor(() =>
        expect(
          screen
            .getByRole("option", { name: "Doing" })
            .querySelector("[data-option-color]")
            ?.getAttribute("data-option-color"),
        ).toBe("plum"),
      );
    },
  );

  it("reports an option color the table's picker could not save, with a retry", async () => {
    const bridge = makeBridge([selectRecord()], SELECT_SCHEMA);
    bridge.writeWorkspaceText.mockRejectedValueOnce(new Error("disk full"));
    const onError = vi.fn<CollectionPageProps["onError"]>();
    renderPage(bridge, undefined, undefined, { onError });
    await screen.findByText("Plan");

    fireEvent.click(fieldCell(1));
    fireEvent.click(screen.getByRole("button", { name: "Options for Todo" }));
    fireEvent.click(screen.getByRole("radio", { name: "Plum" }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const [message, , retry] = onError.mock.calls[0]!;
    expect(message).toMatch(/^dohc could not update this Collection\./);
    retry!();
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledTimes(2));
    expect(lastWrittenSchema(bridge).schema.fields[1]).toMatchObject({ colors: { Todo: "plum" } });
  });

  it("opens a url cell's link the way the shell opens any link, and does not edit the cell", async () => {
    const bridge = makeBridge([ownedRecord()], PEOPLE_SCHEMA);
    renderPage(bridge);
    fireEvent.click(await screen.findByRole("link", { name: "website.example" }));
    await waitFor(() =>
      expect(bridge.openExternalUrl).toHaveBeenCalledExactlyOnceWith({
        url: "https://website.example/",
      }),
    );
    expect(document.querySelector("[data-cell-editor]")).toBeNull();

    fireEvent.click(within(fieldCell(2)).getByRole("button", { name: "Edit site" }));
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("website.example");
  });
});

describe("a new record in the table", () => {
  // The window shows the page's workspace: its shell is open, so a row that goes unsaved reports there.
  beforeEach(() => void openCollectionChangeShell("ws-1", { onError: () => undefined }));
  afterEach(() => closeCollectionChangeShellsForTests());
  const TWO_FIELDS: CollectionSchema = {
    ...SCHEMA,
    fields: [
      { name: "title", type: "text" },
      { name: "status", type: "select", options: ["Todo", "Doing"] },
    ],
  };
  const grid = () => screen.getByRole("grid");
  const newRow = () => document.querySelector<HTMLElement>("[data-new-record]");
  const editorInput = () => document.querySelector<HTMLInputElement>("[data-cell-editor] input")!;
  async function startRow(title: string, leave: "Enter" | "Tab") {
    // The table shows before the records arrive, and New record only once they have.
    fireEvent.click(await screen.findByTestId("collection-new-record"));
    fireEvent.change(editorInput(), { target: { value: title } });
    fireEvent.keyDown(editorInput(), { key: leave });
  }
  it("offers New record once the records arrive, though the table shows before them", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    let resolveRecords!: () => void;
    const arrived = new Promise<void>((resolve) => {
      resolveRecords = resolve;
    });
    const records = bridge.queryCollectionRecords.getMockImplementation()!;
    bridge.queryCollectionRecords.mockImplementationOnce(async (params) => {
      await arrived;
      return records(params);
    });
    renderPage(bridge);
    await screen.findByRole("grid");
    expect(screen.queryByTestId("collection-new-record")).toBeNull();

    resolveRecords();
    fireEvent.click(await screen.findByTestId("collection-new-record"));
    expect(document.querySelectorAll("[data-new-record]")).toHaveLength(1);
    expect(document.activeElement).toBe(editorInput());
  });
  function typeNext(title: string) {
    fireEvent.change(editorInput(), { target: { value: title } });
    fireEvent.keyDown(editorInput(), { key: "Enter" });
  }
  function expectFreshRow() {
    expect(document.querySelectorAll("[data-new-record]")).toHaveLength(1);
    expect(newRow()!.textContent).toBe("");
    expect(document.activeElement).toBe(editorInput());
    expect(document.querySelector("[data-new-record-status]")).toBeNull();
  }
  const keptWrites = () =>
    collectionWriteFailures().map((failure) => [
      failure.change.recordId,
      failure.change.recordPath,
      failure.change.field,
      failure.change.value,
    ]);

  it.each([
    ["in the order typed", [0, 1, 2]],
    ["out of order", [2, 0, 1]],
  ] as const)(
    "takes three records typed with no pause, and writes each one's values to its own file when the creations answer %s",
    async (_order, order) => {
      const bridge = makeBridge([], TWO_FIELDS);
      const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
      const onError = vi.fn();
      renderPage(bridge, onNewRecord, undefined, { onError });
      await startRow("One", "Enter");
      typeNext("Two");
      typeNext("Three");
      expectFreshRow();
      expect(onNewRecord.mock.calls.map((call) => call[2])).toMatchObject([
        { title: "One", open: false },
        { title: "Two", open: false },
        { title: "Three", open: false },
      ]);
      // This workspace takes no field write, so each typed value is kept by the file it was for.
      setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
      const names = ["One", "Two", "Three"];
      for (const index of order)
        act(() =>
          onNewRecord.mock.calls[index]![1]!({
            path: `tasks/${names[index]}.md`,
            recordId: `rec-${names[index]}`,
          }),
        );
      expect(keptWrites()).toEqual(
        order.map((index) => [
          `rec-${names[index]}`,
          `tasks/${names[index]}.md`,
          "title",
          names[index],
        ]),
      );
      expect(onNewRecord).toHaveBeenCalledTimes(3);
      expect(onError).not.toHaveBeenCalled();
      expectFreshRow();
    },
  );

  it("makes the other two when one of three records is not made, and reports that one in a notice with what was typed", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onError = vi.fn();
    renderPage(bridge, onNewRecord, undefined, { onError });
    await startRow("One", "Enter");
    typeNext("Two");
    typeNext("Three");
    setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/One.md", recordId: "rec-One" }));
    let taken = false;
    act(() => {
      taken = onNewRecord.mock.calls[1]![2]!.onFailure!({
        reason: "The sync relay did not accept this record.",
        retry: null,
      });
    });
    act(() => onNewRecord.mock.calls[2]![1]!({ path: "tasks/Three.md", recordId: "rec-Three" }));
    // The page keeps what the failed row held, so the shell reports nothing more of it.
    expect(taken).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    const [message, error] = onError.mock.calls[0]!;
    expect(message).toBe(
      "dohc did not create a record in Tasks. The sync relay did not accept this record. You typed: title: Two",
    );
    expect((error as TextNotSavedError).typed).toBe("title: Two");
    expect(keptWrites()).toEqual([
      ["rec-One", "tasks/One.md", "title", "One"],
      ["rec-Three", "tasks/Three.md", "title", "Three"],
    ]);
    expect(onNewRecord).toHaveBeenCalledTimes(3);
    expectFreshRow();
  });

  it("starts a row in place, then creates the file and writes each typed value when the row is saved", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-new");
    docMock.current = engineDocState({ available: true, doc });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onOpenRecord = vi.fn();
    const page = renderPage(bridge, onNewRecord, onOpenRecord);
    await screen.findByText("Plan");

    await startRow("Milk", "Tab");
    expect(onNewRecord).not.toHaveBeenCalled();
    fireEvent.keyDown(grid(), { key: "F2" });
    fireEvent.click(
      within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("Doing"),
    );
    fireEvent.keyDown(grid(), { key: "Tab" });

    expect(onNewRecord).toHaveBeenCalledOnce();
    const [path, created, options] = onNewRecord.mock.calls[0]!;
    expect(path).toBe("tasks");
    expect(options).toMatchObject({ title: "Milk", open: false });
    expect(newRow()).toBeNull();

    act(() => created!({ path: "tasks/Milk.md", recordId: "rec-new" }));
    await waitFor(() => expect(doc.getMap("frontmatter").get("title")).toBe("Milk"));
    const settle = () => {
      docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
      page.rerender(pageWithHost(onNewRecord, onOpenRecord));
      docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
      page.rerender(pageWithHost(onNewRecord, onOpenRecord));
    };
    settle();
    await waitFor(() => expect(doc.getMap("frontmatter").get("status")).toBe("Doing"));
    await Promise.resolve();
    expect(newRow()).toBeNull();
    fireEvent.keyDown(grid(), { key: "Enter" });
    fireEvent.pointerDown(document.body);
    expect(onNewRecord).toHaveBeenCalledOnce();
    settle();
    expect(onNewRecord).toHaveBeenCalledOnce();
    expect(onOpenRecord).not.toHaveBeenCalled();
    expect(screen.queryByTestId("collection-record-panel")).toBeNull();
  });

  it("says a typed value waits for the owner's dohc until the new record opens, then writes it", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    docMock.current = engineDocState({
      sharedWaiting: {
        state: "failed",
        message: "dohc could not open this file for editing.",
        reason: "The server did not start live editing for this page.",
        relayNotReady: true,
      },
    });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const page = renderPage(bridge, onNewRecord);
    await startRow("Milk", "Enter");
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Milk.md", recordId: "rec-new" }));
    expect((await screen.findByTestId("collection-write-waiting")).textContent).toBe(
      "Waiting for the owner's dohc",
    );
    expect(collectionWriteFailures()).toEqual([]);
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-new");
    docMock.current = engineDocState({ available: true, doc });
    page.rerender(pageWithHost(onNewRecord));
    await waitFor(() => expect(doc.getMap("frontmatter").get("title")).toBe("Milk"));
    expect(screen.queryByTestId("collection-write-waiting")).toBeNull();
  });

  it("says a later new record waits for the owner's dohc beside an earlier new record's error", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    docMock.current = (input: unknown) =>
      engineDocState({
        sharedWaiting:
          (input as { path: string }).path === "tasks/Milk.md"
            ? {
                state: "failed",
                message: "dohc could not connect. Check your connection.",
                reason: "dohc could not connect to the server. Check your connection.",
              }
            : {
                state: "failed",
                message: "dohc could not open this file for editing.",
                reason: "The server did not start live editing for this page.",
                relayNotReady: true,
              },
      });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    renderPage(bridge, onNewRecord);
    await startRow("Milk", "Enter");
    typeNext("Bread");
    await waitFor(() => expect(onNewRecord).toHaveBeenCalledTimes(2));
    act(() => {
      onNewRecord.mock.calls[0]![1]!({ path: "tasks/Milk.md", recordId: "rec-milk" });
      onNewRecord.mock.calls[1]![1]!({ path: "tasks/Bread.md", recordId: "rec-bread" });
    });
    expect((await screen.findByTestId("collection-write-waiting")).textContent).toBe(
      "Waiting for the owner's dohc",
    );
    expect(screen.getByTestId("collection-write-error").textContent).toBe(
      "dohc could not connect. Check your connection.",
    );
    expect(collectionWriteFailures().map((failure) => failure.change.recordId)).toEqual([
      "rec-milk",
    ]);
  });

  it("keeps a field write the workspace does not take in the list of unsaved changes, and makes no second file for it", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    renderPage(bridge, onNewRecord);
    await startRow("Milk", "Enter");
    // The file is made, and then this workspace takes no field write: each typed value is kept with its Try again and its copy.
    setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Milk.md", recordId: "rec-new" }));
    expectFreshRow();
    expect(
      collectionWriteFailures().map((failure) => [
        failure.change.recordPath,
        failure.change.field,
        failure.change.value,
      ]),
    ).toEqual([["tasks/Milk.md", "title", "Milk"]]);
    expect(onNewRecord).toHaveBeenCalledOnce();
  });

  it.each([
    ["with a typed title", "Milk", { title: "Milk", estimate: "abc" }],
    ["alone", null, { estimate: "abc" }],
  ] as const)(
    "keeps text its field cannot take in the kept row, under its field, %s",
    async (_with, title, kept) => {
      const schema: CollectionSchema = {
        ...SCHEMA,
        fields: [
          { name: "title", type: "text" },
          { name: "estimate", type: "number" },
        ],
      };
      const bridge = makeBridge([], schema);
      const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
      const onError = vi.fn();
      const view = renderPage(bridge, onNewRecord, undefined, { onError });
      fireEvent.click(await screen.findByTestId("collection-new-record"));
      if (title !== null) fireEvent.change(editorInput(), { target: { value: title } });
      fireEvent.keyDown(editorInput(), { key: "Tab" });
      fireEvent.keyDown(grid(), { key: "a" });
      fireEvent.change(editorInput(), { target: { value: "abc" } });
      closeCollectionChangeShellsForTests();
      view.unmount();
      await Promise.resolve();
      expect(onNewRecord).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(
        collectionWriteFailures().map((failure) => [
          failure.change.field,
          failure.change.value,
          failure.message,
        ]),
      ).toEqual([
        [
          "New record",
          kept,
          "dohc did not create this record. Enter a value estimate can take. Copy what you typed before discarding it.",
        ],
      ]);
    },
  );

  it("names the file Untitled when the row has no title or name", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    renderPage(bridge, onNewRecord);
    fireEvent.click(await screen.findByTestId("collection-new-record"));
    fireEvent.keyDown(editorInput(), { key: "Tab" });
    fireEvent.keyDown(grid(), { key: "F2" });
    fireEvent.click(
      within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("Todo"),
    );
    fireEvent.keyDown(grid(), { key: "Enter" });
    expect(onNewRecord).toHaveBeenCalledOnce();
    expect(onNewRecord.mock.calls[0]![2]).not.toHaveProperty("title");
  });

  it("reports a record that is not made in a notice with what was typed, and makes it once from the notice's Try again", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onError = vi.fn();
    renderPage(bridge, onNewRecord, undefined, { onError });
    await startRow("Milk", "Enter");
    let taken = false;
    act(() => {
      taken = onNewRecord.mock.calls[0]![2]!.onFailure!({
        reason: "The sync relay did not accept this record.",
        retry: null,
      });
    });

    // The page keeps what the row held, so the shell reports nothing more. No row comes back for it.
    expect(taken).toBe(true);
    expect(within(grid()).queryByRole("note")).toBeNull();
    expectFreshRow();
    expect(onError).toHaveBeenCalledOnce();
    const [message, error, retry] = onError.mock.calls[0]!;
    expect(message).toBe(
      "dohc did not create a record in Tasks. The sync relay did not accept this record. You typed: title: Milk",
    );
    expect(error).toBeInstanceOf(TextNotSavedError);
    expect((error as TextNotSavedError).typed).toBe("title: Milk");
    act(() => (retry as () => void)());
    expect(onNewRecord).toHaveBeenCalledTimes(2);
    expect(onNewRecord.mock.calls[1]![2]).toMatchObject({ title: "Milk", open: false });
  });

  it("keeps what was typed with the shell's resume when a creation stops part way, and writes the typed values when the resume finishes", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onError = vi.fn();
    renderPage(bridge, onNewRecord, undefined, { onError });
    await startRow("Milk", "Enter");
    const resume = vi.fn();
    act(
      () =>
        void onNewRecord.mock.calls[0]![2]!.onFailure!({
          reason: "dohc created the record file but could not finish the record.",
          retry: resume,
          partial: true,
        }),
    );
    // The file exists, so nothing is typed for it again: no row came back, and the one notice has what was typed
    // and the shell's own resume, which finishes the same creation.
    expectFreshRow();
    expect(onError).toHaveBeenCalledOnce();
    const [message, error, retry] = onError.mock.calls[0]!;
    expect(message).toBe(
      "dohc created the record file but could not finish the record. You typed: title: Milk",
    );
    expect(error).toBeInstanceOf(TextNotSavedError);
    expect(retry).toBe(resume);
    expect(resume).not.toHaveBeenCalled();
    setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Milk.md", recordId: "rec-new" }));
    expect(keptWrites()).toEqual([["rec-new", "tasks/Milk.md", "title", "Milk"]]);
    expect(onNewRecord).toHaveBeenCalledOnce();
  });

  it("starts no resume when the page closes before a creation stops part way, and keeps what was typed with the resume", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onError = vi.fn();
    const view = renderPage(bridge, onNewRecord, undefined, { onError });
    await startRow("Milk", "Enter");
    const resume = vi.fn();
    view.unmount();
    await Promise.resolve();
    act(
      () =>
        void onNewRecord.mock.calls[0]![2]!.onFailure!({
          reason: "dohc created the record file but could not finish the record.",
          retry: resume,
          partial: true,
        }),
    );
    expect(resume).not.toHaveBeenCalled();
    expect(onNewRecord).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    const [message, error, retry] = onError.mock.calls[0]!;
    expect(message).toBe(
      "dohc created the record file but could not finish the record. You typed: title: Milk",
    );
    expect(error).toBeInstanceOf(TextNotSavedError);
    expect(retry).toBe(resume);
  });

  it.each([
    [
      "editing is paused",
      () => void beginCollectionWriteOperation("ws-1"),
      "Editing was paused while dohc changed files in this workspace.",
    ],
    [
      "the workspace changed versions",
      () => advanceCollectionWriteLineage("ws-1"),
      "This workspace changed versions or restored earlier work.",
    ],
  ])(
    "creates nothing when the table closes while %s, and reports all the row held once",
    async (_when, change, why) => {
      const bridge = makeBridge([], TWO_FIELDS);
      const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
      const onError = vi.fn();
      const view = renderPage(bridge, onNewRecord, undefined, { onError });
      await startRow("Milk", "Tab");
      fireEvent.keyDown(grid(), { key: "F2" });
      fireEvent.click(
        within(document.querySelector<HTMLElement>("[data-cell-editor]")!).getByText("Doing"),
      );
      act(() => change());
      view.unmount();
      await Promise.resolve();
      // A file made now would be a named record with empty fields: its values would be refused.
      expect(onNewRecord).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledOnce();
      const [message, error] = onError.mock.calls[0]!;
      expect(message).toBe(
        `dohc did not create a record in Tasks. ${why} You typed: title: Milk, status: Doing`,
      );
      expect(error).toBeInstanceOf(TextNotSavedError);
      expect((error as TextNotSavedError).typed).toBe("title: Milk, status: Doing");
    },
  );

  it("keeps a row dohc could not create in the list of unsaved changes once the window shows another workspace", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onError = vi.fn();
    const view = renderPage(bridge, onNewRecord, undefined, { onError });
    await startRow("Milk", "Enter");
    closeCollectionChangeShellsForTests();
    view.unmount();
    expect(
      onNewRecord.mock.calls[0]![2]!.onFailure!({
        reason: "This window changed workspaces before dohc created the record.",
        retry: null,
      }),
    ).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    expect(
      collectionWriteFailures().map((failure) => ({
        workspaceId: failure.workspaceId,
        collectionPath: failure.collectionPath,
        field: failure.change.field,
        value: failure.change.value,
        message: failure.message,
      })),
    ).toEqual([
      {
        workspaceId: "ws-1",
        collectionPath: "tasks",
        field: "New record",
        value: { title: "Milk" },
        message:
          "dohc did not create this record. This window changed workspaces before dohc created the record. Copy what you typed before discarding it.",
      },
    ]);
    expect(retainedCollectionFieldWritePaths("ws-1")).toEqual([]);
    render(<CollectionFieldWriteHost />);
    const kept = screen.getByTestId("collection-write-failure");
    expect(kept.textContent).toContain("New record in tasks");
    expect(
      within(kept).getByLabelText<HTMLTextAreaElement>("Unsaved Collection value").value,
    ).toContain('"title": "Milk"');
    expect(within(kept).getByTestId<HTMLButtonElement>("collection-write-retry").disabled).toBe(
      true,
    );
  });

  it("reports what was typed in a notice when the page closed before the record could not be made", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onError = vi.fn();
    const view = renderPage(bridge, onNewRecord, undefined, { onError });
    await startRow("Milk", "Enter");
    view.unmount();
    expect(
      onNewRecord.mock.calls[0]![2]!.onFailure!({
        reason: "The sync relay did not accept this record.",
        retry: null,
      }),
    ).toBe(true);

    expect(onError).toHaveBeenCalledOnce();
    const [message, error, retry] = onError.mock.calls[0]!;
    expect(message).toBe(
      "dohc did not create a record in Tasks. The sync relay did not accept this record. You typed: title: Milk",
    );
    expect(error).toBeInstanceOf(TextNotSavedError);
    expect((error as TextNotSavedError).typed).toBe("title: Milk");
    (retry as () => void)();
    expect(onNewRecord).toHaveBeenCalledTimes(2);
    expect(onNewRecord.mock.calls[1]![2]).toMatchObject({ title: "Milk", open: false });
  });

  it("saves a typed row when the table closes, and changes nothing on screen once the page has closed", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onNotice = vi.fn();
    vi.stubGlobal("dohcDesktop", bridge);
    const view = render(pageWithHost(onNewRecord, undefined, { onNotice }));
    await startRow("Milk", "Tab");
    expect(onNewRecord).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(onNewRecord).toHaveBeenCalledOnce());
    const queries = bridge.queryCollectionRecords.mock.calls.length;
    onNewRecord.mock.calls[0]![1]!({ path: "tasks/Milk.md", recordId: "rec-new" });
    await Promise.resolve();
    expect(bridge.queryCollectionRecords.mock.calls.length).toBe(queries);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("says once that records were created when no row on screen shows them, after the read that follows the last of a burst", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [record("rec-1", "Plan")],
      groups: null,
      nextCursor: { sortValues: [], recordPath: "tasks/Plan.md", recordId: "rec-1" },
    });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onNotice = vi.fn();
    vi.stubGlobal("dohcDesktop", bridge);
    render(pageWithHost(onNewRecord, undefined, { onNotice }));
    await screen.findByText("Plan");
    await startRow("Yak", "Enter");
    typeNext("Zebra");
    setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
    const queries = bridge.queryCollectionRecords.mock.calls.length;
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Yak.md", recordId: "rec-yak" }));
    await Promise.resolve();
    expect(bridge.queryCollectionRecords.mock.calls.length).toBe(queries);
    expect(onNotice).not.toHaveBeenCalled();
    act(() => onNewRecord.mock.calls[1]![1]!({ path: "tasks/Zebra.md", recordId: "rec-zebra" }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("Created 2 records. They are not shown in this view."),
    );
    expect(onNotice).toHaveBeenCalledOnce();
    expect(bridge.queryCollectionRecords.mock.calls.length).toBeGreaterThan(queries);
    expectFreshRow();
  });

  it("says a created record is out of view only once its typed values are written, since they decide where the view puts it", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [record("rec-1", "Plan")],
      groups: null,
      nextCursor: { sortValues: [], recordPath: "tasks/Plan.md", recordId: "rec-1" },
    });
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-zebra");
    docMock.current = engineDocState({ available: true, doc });
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onNotice = vi.fn();
    vi.stubGlobal("dohcDesktop", bridge);
    const page = render(pageWithHost(onNewRecord, undefined, { onNotice }));
    await screen.findByText("Plan");
    await startRow("Zebra", "Enter");
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Zebra.md", recordId: "rec-zebra" }));
    // The title is still being written. A read now finds a record with no name yet.
    await act(async () => {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    });
    expect(onNotice).not.toHaveBeenCalled();
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
    page.rerender(pageWithHost(onNewRecord, undefined, { onNotice }));
    docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
    page.rerender(pageWithHost(onNewRecord, undefined, { onNotice }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("Created 1 record. It is not shown in this view."),
    );
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it("keeps a record made from the new row where it was typed, with its arrival beat, though the read puts it first", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    vi.stubGlobal("dohcDesktop", bridge);
    render(pageWithHost(onNewRecord));
    await screen.findByText("Plan");
    setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
    await startRow("Apple", "Enter");
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [record("rec-apple", "Apple"), record("rec-1", "Plan")],
      groups: null,
      nextCursor: null,
    });
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Apple.md", recordId: "rec-apple" }));
    await screen.findByText("Apple");
    const rows = within(grid())
      .getAllByRole("row")
      .filter((row) => row.hasAttribute("data-index") && !row.hasAttribute("data-new-record"));
    expect(rows.map((row) => row.textContent?.includes("Apple"))).toEqual([false, true]);
    expect(rows[1]!.classList.contains("dohc-arrive")).toBe(true);
  });

  it("says nothing of a created record that a row on screen shows, and says one record where one is out of view", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    const onNewRecord = vi.fn<CollectionPageProps["onNewRecord"]>();
    const onNotice = vi.fn();
    vi.stubGlobal("dohcDesktop", bridge);
    render(pageWithHost(onNewRecord, undefined, { onNotice }));
    await screen.findByText("Plan");
    setCollectionFieldWriteAccess("ws-1", "Your access to this share ended.");
    await startRow("Milk", "Enter");
    bridge.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [record("rec-1", "Plan"), record("rec-milk", "Milk")],
      groups: null,
      nextCursor: null,
    });
    act(() => onNewRecord.mock.calls[0]![1]!({ path: "tasks/Milk.md", recordId: "rec-milk" }));
    await screen.findByText("Milk");
    expect(onNotice).not.toHaveBeenCalled();
    typeNext("Zebra");
    act(() => onNewRecord.mock.calls[1]![1]!({ path: "tasks/Zebra.md", recordId: "rec-zebra" }));
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("Created 1 record. It is not shown in this view."),
    );
    expect(onNotice).toHaveBeenCalledOnce();
  });

  it("offers no new row to someone who cannot change the Collection", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    renderPage(bridge, undefined, undefined, { readOnly: true });
    await screen.findByText("Plan");
    expect(screen.queryByRole("button", { name: "New record" })).toBeNull();
  });
});
