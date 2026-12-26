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
import { resetAutomationButtonsForTests } from "./collections/useAutomationButtons";
import { useCreateCollectionRecord } from "./collections/useCreateCollectionRecord";
import { deferred } from "../testing/deferred";
import { TextNotSavedError } from "./shell/copyDetails";
import {
  closeCollectionChangeShellsForTests,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import {
  CollectionFieldWriteHost,
  collectionWriteFailures,
  hasPendingCollectionFieldWrites,
  resetCollectionFieldWritesForTests,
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
  it("opens by itself once a new home's files are recorded, without a failure", async () => {
    const api = makeBridge([record("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa", "Socks")]);
    const refused = new Error(
      "DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
    );
    api.getCollection.mockRejectedValueOnce(refused);
    api.queryCollectionRecords.mockRejectedValueOnce(refused);
    api.listCollectionAutomations.mockRejectedValueOnce(refused);
    const onError = vi.fn();
    renderPage(api, undefined, undefined, { onError });
    expect(
      await screen.findByText(/This Collection opens by itself when it finishes\./),
    ).toBeTruthy();
    act(() => api.emitWorkspaceActivity({ workspaceId: "ws-1" }));
    expect(await screen.findByText("Socks")).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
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
        records.splice(0, 1, { ...draft, id: "rec-b", path: "tasks/Other.md" });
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
    const cursor = { sortValues: [], recordPath: "tasks/Plan.md", recordId: "rec-1" };
    api.queryCollectionRecords.mockResolvedValueOnce({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [],
      groups: null,
      nextCursor: cursor,
    });
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    await waitFor(() =>
      expect(api.queryCollectionRecords).toHaveBeenCalledWith(
        expect.objectContaining({ cursor, limit: 500 }),
      ),
    );
    await waitFor(() => expect(onNotice).toHaveBeenCalled());
    expect(api.deleteWorkspacePath).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: draft.path,
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.pushShareDirectWrites).toHaveBeenCalledTimes(2));
    act(() => onNotice.mock.calls[0]![1]());
    await waitFor(() =>
      expect(api.createWorkspaceFile).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        relativePath: draft.path,
        initialText: text,
      }),
    );
  });

  it("refreshes a draft that disappeared before discard without retrying delivery", async () => {
    const records = [
      {
        ...record("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa", "Socks"),
        creationDelivery: "pending" as const,
        creationCanDiscard: true,
      },
    ];
    const api = {
      ...makeBridge([...records]),
      pushShareDirectWrites: vi.fn(),
      deleteWorkspacePath: vi.fn(),
    };
    const onError = vi.fn();
    renderPage(api, undefined, undefined, { onError });
    const discard = await screen.findByRole("button", { name: "Discard draft" });
    api.queryCollectionRecords.mockResolvedValue({
      collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
      records: [],
      groups: null,
      nextCursor: null,
    });
    fireEvent.click(discard);
    await waitFor(() => expect(onError).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard draft" })).toBeNull());
    expect(api.pushShareDirectWrites).not.toHaveBeenCalled();
    expect(api.deleteWorkspacePath).not.toHaveBeenCalled();
  });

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
});

describe("records read alongside the schema", () => {
  const result = (title: string): QueryCollectionRecordsResult => ({
    collection: { path: "tasks", objectId: "object-test", status: "valid", reasons: [] },
    records: [record(`rec-${title}`, title)],
    groups: null,
    nextCursor: null,
  });

  it("keeps a pending record refresh when the file window rerenders", async () => {
    const bridge = makeBridge([record("rec-1", "Plan")]);
    const page = renderPage(bridge);
    await screen.findByText("Plan");
    vi.useFakeTimers();
    bridge.queryCollectionRecords.mockResolvedValue(result("Updated"));
    bridge.emitWorkspaceActivity({ workspaceId: "ws-1", namedPaths: ["tasks/Plan.md"] });
    // CanvasFileModal supplies a new error reporter when the shell renders after sync.
    page.rerender(pageWithHost(undefined, undefined, { onError: vi.fn() }));
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(screen.queryByText("Updated")).toBeTruthy();
    expect(screen.queryByText("Plan")).toBeNull();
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

describe("collection authoring", () => {
  const statusSchema = (options: string[]): CollectionSchema => ({
    ...SCHEMA,
    fields: [...SCHEMA.fields, { name: "Status", type: "select", options }],
  });
  async function editStatus() {
    const bridge = makeBridge([record("rec-1", "Plan")], statusSchema(["Ready, set", "Done"]));
    renderPage(bridge);
    await screen.findByText("Plan");
    runAction("collection-fields-button");
    fireEvent.click(screen.getByRole("button", { name: "Edit field Status" }));
    return bridge;
  }
  it("keeps commas inside existing options when adding another option", async () => {
    const bridge = await editStatus();
    const options = screen.getByLabelText("Options") as HTMLInputElement;
    fireEvent.change(options, { target: { value: options.value + ", Later" } });
    fireEvent.click(screen.getByRole("button", { name: "Save field" }));
    await waitFor(() => expect(bridge.writeWorkspaceText).toHaveBeenCalledOnce());
    const written = parseCollectionSchema(bridge.writeWorkspaceText.mock.calls[0]![0].text);
    expect(written.schema.fields).toEqual(statusSchema(["Ready, set", "Done", "Later"]).fields);
  });

  it("does not overwrite options another editor added while Fields was open", async () => {
    const bridge = await editStatus();
    bridge.readWorkspaceText.mockResolvedValueOnce({
      text: serializeCollectionSchema(statusSchema(["Ready, set", "Done", "Added elsewhere"])),
      truncated: false,
      contentHash: hashFor(0),
    });
    fireEvent.click(screen.getByRole("button", { name: "Save field" }));
    expect(await screen.findByText(/changed while you were editing/)).toBeTruthy();
    expect(bridge.writeWorkspaceText).not.toHaveBeenCalled();
  });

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
  it("settles a checkbox repair even when the previous value was a large integer", async () => {
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    doc.getMap("frontmatter").set("done", 9007199254740993n);
    docMock.current = engineDocState({ available: true, doc });
    const page = renderPage(makeBridge([record("rec-1", "Plan")], CHECKBOX_SCHEMA));
    fireEvent.click(await screen.findByRole("checkbox"));
    await waitFor(() => expect(doc.getMap("frontmatter").get("done")).toBe(true));
    for (const kind of ["saving", "saved-here"] as const) {
      docMock.current = engineDocState({ available: true, doc, saveState: { kind } });
      page.rerender(pageWithHost());
    }
    expect(hasPendingCollectionFieldWrites()).toBe(false);
  });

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
});

describe("a relation to another Collection", () => {
  const task = (owner: string, label: string): CollectionRecord => ({
    id: "rec-1",
    path: "tasks/Plan.md",
    conflicted: false,
    values: [
      { field: "title", value: "Plan", validation: { status: "valid" }, resolvedRelations: [] },
      {
        field: "owner",
        value: owner,
        validation: { status: "valid" },
        resolvedRelations: [{ recordId: owner, label }],
      },
    ],
  });

  it("opens the related record as its own Page from its chip", async () => {
    const bridge = makeBridge([task("rec-p1", "Ada")], RELATION_SCHEMA, {
      related: { people: [person("rec-p2", "Grace"), person("rec-p1", "Ada")] },
    });
    const onOpenRecord = vi.fn();
    renderPage(bridge, undefined, onOpenRecord);
    await screen.findByText("Plan");

    fireEvent.click(within(screen.getByRole("grid")).getByRole("link", { name: "Ada" }));

    await waitFor(() => expect(onOpenRecord).toHaveBeenCalledWith("people/Ada.md"));
    expect(onOpenRecord).toHaveBeenCalledTimes(1);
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
});

describe("a new record in the table", () => {
  // The window shows the page's workspace: its shell is open, so a row that goes unsaved reports there.
  const onError = vi.fn();
  beforeEach(() => {
    onError.mockClear();
    openCollectionChangeShell("ws-1", { onError });
  });
  afterEach(() => closeCollectionChangeShellsForTests());
  const NO_FILES: never[] = [];
  const TWO_FIELDS: CollectionSchema = {
    ...SCHEMA,
    fields: [
      { name: "title", type: "text" },
      { name: "status", type: "select", options: ["Todo", "Doing"] },
    ],
  };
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
    renderPage(bridge, onNewRecord);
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

  it("reports each row that was not made to the shell open by then, in a notice no other one replaces", async () => {
    const creations: Array<(error: Error) => void> = [];
    vi.stubGlobal("dohcDesktop", {
      ...makeBridge([], TWO_FIELDS),
      createCollectionRecord: () => new Promise((_, reject) => creations.push(reject)),
    });
    const closed = vi.fn();
    function Shell() {
      const create = useCreateCollectionRecord({
        workspaceId: "ws-1",
        files: NO_FILES,
        onOpenPath: closed,
        report: closed,
      });
      return pageWithHost(create, undefined, { onError: closed });
    }
    const view = render(<Shell />);
    await startRow("One", "Enter");
    typeNext("Two");
    expect(creations).toHaveLength(2);
    // The person leaves the workspace and comes back, so its shell is a new one.
    view.unmount();
    onError.mockClear();
    const reopened = vi.fn();
    openCollectionChangeShell("ws-1", { onError: reopened });
    await act(async () => {
      for (const fail of creations) fail(new Error("The window changed workspaces."));
    });

    expect(reopened.mock.calls.map(([, error]) => (error as TextNotSavedError).typed)).toEqual([
      "title: One",
      "title: Two",
    ]);
    // What makes a record went with the page, so neither offers Try again.
    expect(reopened.mock.calls.map(([, , retry]) => retry)).toEqual([null, null]);
    // Notices show the start of a long message, so two can read the same.
    const identities = reopened.mock.calls.map(([, , , identity]) => identity);
    expect(identities).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(identities).size).toBe(2);
    expect(closed).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports what a row held to the shell when its field goes away", async () => {
    const bridge = makeBridge([], TWO_FIELDS);
    const own = vi.fn();
    renderPage(bridge, undefined, undefined, { onError: own });
    await startRow("One", "Tab");
    bridge.getCollection.mockResolvedValue({
      path: "tasks",
      objectId: "object-test",
      status: "valid",
      reasons: [],
      schema: { ...TWO_FIELDS, fields: TWO_FIELDS.fields.slice(1) },
      recordCount: 0,
    });
    act(() =>
      bridge.emitWorkspaceActivity({ workspaceId: "ws-1", paths: ["tasks/collection.yaml"] }),
    );
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect((onError.mock.calls[0]![1] as TextNotSavedError).typed).toBe("title: One");
    expect(own).not.toHaveBeenCalled();
  });
});

describe("CollectionPage on a received share", () => {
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
