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
import { ExternalLinkConfirm } from "./ExternalLinkConfirm";
import {
  disposeAutomationButtons,
  resetAutomationButtonsForTests,
} from "./collections/useAutomationButtons";
import { deferred } from "../testing/deferred";
import { TextNotSavedError } from "./shell/copyDetails";
import { ShellNoticeClear } from "./shell/useShellError";
import {
  closeCollectionChangeShellsForTests,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import {
  beginCollectionWriteOperation,
  CollectionFieldWriteHost,
  collectionWriteFailures,
  hasPendingCollectionFieldWrites,
  resetCollectionFieldWritesForTests,
  retainedCollectionFieldWritePaths,
  retryCollectionFieldWrite,
  setCollectionFieldWriteAccess,
} from "./collections/recordFieldWrites";
import type { UseEngineDoc } from "./collab/useEngineDoc";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="test">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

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
  fireEvent.keyDown(screen.getByRole("grid"), { key: "F2" });
  for (const tag of tags) fireEvent.click(screen.getByRole("option", { name: tag }));
  fireEvent.pointerDown(document.body);
}

const tagPicked = (name: string) =>
  screen.getByRole("option", { name }).getAttribute("aria-selected") === "true";

describe("CollectionPage", () => {
  it("searches the Collection's names and text ignoring capitalization, apart from any filter, and restores the table when cleared", async () => {
    const bridge = makeBridge([record("ab", "Léa West"), record("bc", "Léa East")]);
    const read = bridge.queryCollectionRecords.getMockImplementation()!;
    bridge.queryCollectionRecords.mockImplementation(
      async (params: { collectionPath: string; search?: string }) => {
        const result = await read(params);
        const search = params.search?.toLowerCase();
        if (!search) return result;
        return {
          ...result,
          records: result.records.filter((row) =>
            row.values.some(
              (item) => typeof item.value === "string" && item.value.toLowerCase().includes(search),
            ),
          ),
        };
      },
    );
    renderPage(bridge);
    await screen.findByText("Léa West");
    const search = screen.getByRole("searchbox", { name: "Search records" });
    fireEvent.change(search, { target: { value: " east " } });
    fireEvent.submit(search.closest("form")!);
    await waitFor(() => expect(screen.queryByText("Léa West")).toBeNull());
    expect(screen.getByText("Léa East")).toBeTruthy();
    const sent = bridge.queryCollectionRecords.mock.lastCall?.[0];
    expect(sent).toMatchObject({ search: "east" });
    expect(sent).not.toMatchObject({ filter: expect.anything() });
    fireEvent.change(search, { target: { value: "north" } });
    fireEvent.submit(search.closest("form")!);
    await screen.findByText("No records match your search.");
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await screen.findByText("Léa West");
    expect(screen.getByText("Léa East")).toBeTruthy();
  });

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

  it("says collection.yaml is broken when another program writes invalid YAML to it", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    const onError = vi.fn<CollectionPageProps["onError"]>(),
      clearNotice = vi.fn<(identity: string) => void>();
    vi.stubGlobal("dohcDesktop", bridge);
    renderBare(pageWithHost(undefined, undefined, { onError }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <Session>
          <ShellNoticeClear.Provider value={clearNotice}>{children}</ShellNoticeClear.Provider>
        </Session>
      ),
    });
    expect(await screen.findByText("Plan")).toBeDefined();
    // A read that works takes back a row an earlier mount of this tab left, such as before the file was fixed elsewhere.
    expect(clearNotice).toHaveBeenCalledWith("collection-read:tasks");
    clearNotice.mockClear();

    const valid = await bridge.getCollection();
    bridge.getCollection.mockResolvedValue({
      ...valid,
      status: "degraded",
      reasons: [{ code: "invalid-yaml", path: "" }],
      schema: { name: null, description: null, fields: [], views: [] },
    });
    vi.useFakeTimers();
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/collection.yaml"] });
    await act(() => vi.advanceTimersByTimeAsync(250));
    vi.useRealTimers();
    expect(
      await screen.findByText(
        "tasks/collection.yaml is not valid YAML, so dohc cannot read this Collection's fields. Fix the file, then choose Try again.",
      ),
    ).toBeDefined();
    expect(screen.queryByTestId("collection-record-count")).toBeNull();
    // The failure also goes to a toast and a Notices row with Try again, once while the file stays broken.
    const broken =
      "tasks/collection.yaml is not valid YAML, so dohc cannot read this Collection's fields. Fix the file, then choose Try again.";
    expect(onError).toHaveBeenCalledWith(
      broken,
      expect.any(Error),
      expect.any(Function),
      "collection-read:tasks",
    );
    vi.useFakeTimers();
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/collection.yaml"] });
    await act(() => vi.advanceTimersByTimeAsync(250));
    vi.useRealTimers();
    expect(onError).toHaveBeenCalledTimes(1);

    // The notice's Try again reads the file again. Notices drops that row, so a read that fails again reports again.
    act(() => onError.mock.calls[0]![2]!());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));

    bridge.getCollection.mockResolvedValue(valid);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Plan")).toBeDefined();
    expect(clearNotice).toHaveBeenCalledWith("collection-read:tasks");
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
});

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

  it("offers no new row to someone who cannot change the Collection", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")], TWO_FIELDS);
    renderPage(bridge, undefined, undefined, { readOnly: true });
    await screen.findByText("Plan");
    expect(screen.queryByRole("button", { name: "New record" })).toBeNull();
  });
});

describe("CollectionPage change marks on a received share", () => {
  // Someone else's edit, as main lists it: a relay-confirmed person who is not you.
  const othersEdit = {
    id: "m-owner",
    versionId: "main",
    path: "tasks/Plan.md",
    recordedAtMs: Date.now() - 60_000,
    operation: "write" as const,
    origin: "api" as const,
    momentOrder: 10,
    authors: [
      { kind: "human" as const, humanId: "u-owner", humanName: "Sam", relayConfirmed: true },
    ],
    authorPresentations: [{ group: "u-owner", hue: "teal" as const, self: false }],
  };

  function renderWithMoments(view: { readOnly: boolean; receivedShare: boolean }) {
    const bridge = {
      ...makeBridge([record("rec-1", "Plan")]),
      listEngineMoments: vi.fn(async () => ({ moments: [othersEdit] })),
      getCollectionRecordHistory: vi.fn(async () => ({ entries: [] })),
    };
    vi.stubGlobal("dohcDesktop", bridge);
    render(
      <>
        <CollectionPage
          workspaceId="ws-1"
          collectionPath="tasks"
          readOnly={view.readOnly}
          receivedShare={view.receivedShare}
          activeViewName={null}
          onActiveViewChange={() => undefined}
          onNewRecord={() => undefined}
          onOpenRecord={() => undefined}
          onOpenRecordHistory={() => undefined}
          {...SHELL_PROPS}
        />
        <CollectionFieldWriteHost />
      </>,
    );
    return bridge;
  }

  it("marks another person's edit in the workspace's own Collection", async () => {
    renderWithMoments({ readOnly: false, receivedShare: false });
    await screen.findByText("Plan");
    await waitFor(() =>
      expect(document.querySelector('[data-row-changed="collaborator"]')).not.toBeNull(),
    );
  });

  // A share view at Edit level is writable, yet still a received share: the
  // table marks authors as the record's own page does.
  it("marks no collaborator edit in a share view at Edit level, as the record's page does", async () => {
    const bridge = renderWithMoments({ readOnly: false, receivedShare: true });
    await screen.findByText("Plan");
    await waitFor(() => expect(bridge.listEngineMoments).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector("[data-row-changed]")).toBeNull();
  });

  it("forces external link confirmation for URL cells in a mounted received-share Collection", async () => {
    const linkSchema: CollectionSchema = {
      name: "Shared Links",
      description: null,
      fields: [
        { name: "title", type: "text" },
        { name: "site", type: "url" },
      ],
      views: [],
    };
    const linkRecord: CollectionRecord = {
      id: "rec-link",
      path: "shared-with-me/links/Item.md",
      conflicted: false,
      values: [
        { field: "title", value: "Item", validation: { status: "valid" }, resolvedRelations: [] },
        {
          field: "site",
          value: "https://example.com/shared-item",
          validation: { status: "valid" },
          resolvedRelations: [],
        },
      ],
    };
    const openExternalUrl = vi.fn(async () => {});
    const getWorkspaceSettings = vi.fn(async () => ({
      settings: { privacy: { confirmExternalLinks: false } },
      source: "default" as const,
    }));
    vi.stubGlobal("dohcDesktop", {
      ...makeBridge([linkRecord], linkSchema),
      openExternalUrl,
      getWorkspaceSettings,
    });

    render(
      <>
        <ExternalLinkConfirm workspaceId="ws-1" />
        <CollectionPage
          workspaceId="ws-1"
          collectionPath="shared-with-me/links"
          readOnly
          receivedShare
          activeViewName={null}
          onActiveViewChange={() => undefined}
          onNewRecord={() => undefined}
          onOpenRecord={() => undefined}
          onOpenRecordHistory={() => undefined}
          {...SHELL_PROPS}
        />
        <CollectionFieldWriteHost />
      </>,
    );

    const openLinkEl = await screen.findByRole("link", { name: /example\.com\/shared-item/ });
    fireEvent.click(openLinkEl);

    const dialog = await screen.findByTestId("external-link-confirm");
    expect(dialog.textContent).toContain("https://example.com/shared-item");
    expect(dialog.textContent).not.toContain("Settings");
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(getWorkspaceSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("external-link-confirm-open"));
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith({ url: "https://example.com/shared-item" }),
    );
  });
});
