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
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetDescription, DatasetRevision } from "@dohc/security-contract/dataset";
import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import { deferred } from "../testing/deferred";
import { type ReactElement, type ReactNode } from "react";
import type { AutomationRunSettledEvent, FindDatasetCollectionResult } from "../ipc/bridgeContract";
import { ConnectedTransactionalCollection } from "./ConnectedTransactionalCollection";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { resetAutomationButtonsForTests } from "./collections/useAutomationButtons";
import { resetKeptAutomationDraftsForTests } from "./collections/AutomationsPanel";
import type {
  TransactionalButtons,
  TransactionalViewControls,
} from "./TransactionalCollectionPage";
import type { CollectionTableView } from "./collectionTableViews";
import type { TransactionalCollectionPageProps } from "./TransactionalCollectionPage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openPersistentAppBackend } from "../../../../packages/app-backend-runtime/src/persistent";

// The page reads inside the shell's workspace session.
const render = (ui: ReactElement) =>
  renderBare(ui, {
    wrapper: ({ children }) => (
      <WorkspaceSessionProvider workspaceId="workspace-a">{children}</WorkspaceSessionProvider>
    ),
  });

const backend = vi.hoisted(() => ({
  dataset: vi.fn(),
  createWorkspaceFile: vi.fn(),
  deleteWorkspacePath: vi.fn(async (_input: { workspaceId: string; relativePath: string }) => ({
    trashed: true,
  })),
  listCollections: vi.fn(),
  // The owner's page reads the table's saved views. Unless a test saves some, the workspace has no views file.
  readWorkspaceText: vi.fn(
    async (_input: {
      relativePath: string;
    }): Promise<{ text: string; contentHash: string; truncated: boolean }> => {
      throw Error("missing");
    },
  ),
  listWorkspaceFiles: vi.fn(async (_input: unknown) => ({ files: [] as Array<{ path: string }> })),
  writeWorkspaceText: vi.fn(),
  listAutomationButtons: vi.fn(),
  pressAutomationButton: vi.fn(),
  onCollectionAutomationsChanged: vi.fn(
    (_listener: (event: { workspaceId: string }) => void) => () => undefined,
  ),
  findDatasetCollection: vi.fn(async (): Promise<FindDatasetCollectionResult> => ({
    status: "unavailable",
  })),
  listCollectionAutomations: vi.fn(),
  listAutomationHolds: vi.fn(async () => ({ holds: [], stops: [], unreadable: false })),
  onAutomationRunsChanged: vi.fn(
    (_listener: (event: { workspaceId: string }) => void) => () => undefined,
  ),
  onAutomationHoldsChanged: vi.fn(() => () => undefined),
  onCollectionRulesChanged: vi.fn(
    (_listener: (event: { workspaceId: string; datasetId: string }) => void) => () => undefined,
  ),
  onCollectionCopyChanged: vi.fn(
    (_listener: (event: { workspaceId: string; datasetId?: string }) => void) => () => undefined,
  ),
  onCollectionRecordsChanged: vi.fn(
    (_listener: (event: { workspaceId: string; datasetId: string }) => void) => () => undefined,
  ),
  settled: [] as Array<(event: AutomationRunSettledEvent) => void>,
  onAutomationRunSettled: vi.fn(),
  onAutomationRunWaiting: vi.fn(() => () => undefined),
  checkCollectionAutomation: vi.fn(async () => ({
    diagnostics: [],
    formulaProblems: [],
    findProblems: [],
    cannotRun: null,
    missingFiles: [],
  })),
  listAutomationGroups: vi.fn(async () => ({ groups: [] })),
  listAutomationTargets: vi.fn(async () => ({ collections: [] })),
  listAutomationPeople: vi.fn(async () => ({ status: "listed", people: [] })),
  readScheduleHost: vi.fn(async () => ({ kind: "this-computer" })),
  onScheduleHostChanged: vi.fn(() => () => undefined),
  onCloudSessionChanged: vi.fn(() => () => undefined),
  writeCollectionAutomations: vi.fn(),
  listRelayShares: vi.fn(),
  // A notice's ask opens an automation's runs.
  listCollectionAutomationRuns: vi.fn(async () => ({ status: "listed", runs: [], next: null })),
  listServerAutomationRuns: vi.fn(async () => ({ runs: null, next: null })),
  onWorkspaceActivity: vi.fn(() => () => undefined),
}));
vi.mock("./bridge", () => ({ bridge: () => backend }));
const pageInvoke = vi.hoisted(() => ({
  current: null as TransactionalCollectionPageProps["invoke"] | null,
}));
const pageResolveRelation = vi.hoisted(() => ({
  current: null as TransactionalCollectionPageProps["resolveRelation"] | null,
}));
const formDialog = vi.hoisted(() => ({ outcomes: [] as string[] }));
const handoff = vi.hoisted(() => ({ opened: 0 }));
vi.mock("./CreateDatasetFormDialog", () => ({
  CreateDatasetFormDialog: (props: {
    onApproveChoices?(
      input: {
        workspaceId: string;
        preparationId: string;
        revisionSha256: string;
        approvalDigest: string;
      },
      signal: AbortSignal,
    ): Promise<void>;
  }) => (
    <button
      onClick={() =>
        void props.onApproveChoices!(
          {
            workspaceId: "workspace-a",
            preparationId: "choices",
            revisionSha256: "a".repeat(64),
            approvalDigest: "d".repeat(64),
          },
          new AbortController().signal,
        ).then(
          () => formDialog.outcomes.push("approved"),
          (error: Error) => formDialog.outcomes.push(error.message),
        )
      }
    >
      Approve public choices
    </button>
  ),
}));
vi.mock("./TransactionalCollectionPage", () => ({
  TransactionalCollectionPage: (props: {
    invoke: TransactionalCollectionPageProps["invoke"];
    automations?: { open: boolean; count: number; onToggle(): void; close(then: () => void): void };
    panel?: TransactionalCollectionPageProps["panel"];
    views?: TransactionalViewControls;
    activeView?: CollectionTableView | null;
    onOpenSource?(): void;
    dataset?: DatasetDescription;
    recordsVersion?: number;
    recordsChanged?: number;
    buttons?: TransactionalButtons;
    rulesStatus?: ReactNode;
    rulesNotice?: ReactNode;
    onRefresh?(): void;
    onCreateForm?(): void;
    history?: { open: boolean; onOpen(): void; close(then: () => void): void };
    onNewRecordDraftOpenChange?(open: boolean): void;
    onReviewSchema?(): void;
    onTransferCsv?(): void;
    onPasteRows?: TransactionalCollectionPageProps["onPasteRows"];
    onPendingResponses?(): void;
    onExportRecovery?(): void;
    onCustomize?(): void;
    onManageAccess?(): void;
    onCustomAction?(operationId: string): void;
    resolveRelation?: TransactionalCollectionPageProps["resolveRelation"];
  }) => {
    pageInvoke.current = props.invoke;
    pageResolveRelation.current = props.resolveRelation ?? null;
    return (
      <>
        {props.automations && (
          <button
            data-testid="collection-automations-button"
            aria-pressed={props.automations.open}
            onClick={props.automations.onToggle}
          >
            Automations{props.automations.count > 0 ? props.automations.count : null}
          </button>
        )}
        {props.automations && (
          <button
            onClick={() =>
              // The page's hand-over: whichever of History and the ⚡ panel is open closes first.
              (props.history?.open ? props.history : props.automations!).close(() => {
                handoff.opened += 1;
              })
            }
          >
            Open a record
          </button>
        )}
        {props.onNewRecordDraftOpenChange && (
          <>
            <button onClick={() => props.onNewRecordDraftOpenChange?.(true)}>
              Start draft record
            </button>
            <button onClick={() => props.onNewRecordDraftOpenChange?.(false)}>
              End draft record
            </button>
          </>
        )}
        {props.panel?.({ tableId: "guests", fields: [], rows: new Map() })}
        {props.rulesStatus}
        {props.rulesNotice}
        {props.onOpenSource && <button onClick={props.onOpenSource}>Open source</button>}
        {props.views && (
          <section aria-label="View tabs">
            <output aria-label="Open view">{props.activeView?.name ?? "All records"}</output>
            {props.views.list.map((view) => (
              <span key={view.viewId}>
                <button onClick={() => props.views!.select(view.viewId)}>Open {view.name}</button>
                <button onClick={() => props.views!.edit(view.viewId)}>Edit {view.name}</button>
              </span>
            ))}
            <button disabled={props.views.busy} onClick={props.views.manage}>
              Views
            </button>
            <button
              onClick={() => {
                void props.views!.create({ name: "Everything", kind: "table" });
              }}
            >
              Add view
            </button>
          </section>
        )}
        {props.buttons?.fields.map((field) => (
          <span key={field}>
            {props.buttons!.render(field, { id: 12, version: 1, values: {} })}
          </span>
        ))}
        <input
          aria-label="Collection view state"
          data-fields={props.dataset?.tables[0]?.fields.map((field) => field.name).join(",")}
          data-records-version={props.recordsVersion}
          data-records-changed={props.recordsChanged}
          defaultValue=""
        />
        <button onClick={props.onRefresh}>Refresh records</button>
        {props.onCreateForm && <button onClick={props.onCreateForm}>Create form</button>}
        {props.history && <button onClick={props.history.onOpen}>History</button>}
        {props.onReviewSchema && <button onClick={props.onReviewSchema}>Fields and names</button>}
        {props.onTransferCsv && <button onClick={props.onTransferCsv}>Import or export CSV</button>}
        {props.onPasteRows && (
          <button onClick={() => props.onPasteRows?.("Linh\nZoë", ["Name"])}>Paste rows</button>
        )}
        {props.onPendingResponses && (
          <button onClick={props.onPendingResponses}>Pending responses</button>
        )}
        {props.onExportRecovery && (
          <button onClick={props.onExportRecovery}>Export recovery</button>
        )}
        {props.onCustomize && <button onClick={props.onCustomize}>Customize…</button>}
        {props.onManageAccess && <button onClick={props.onManageAccess}>Manage access</button>}
        {props.dataset?.operations
          .filter((operation) => operation.kind === "action")
          .map((operation) => (
            <button
              key={operation.operationId}
              onClick={() => props.onCustomAction?.(operation.operationId)}
            >
              {operation.label}
            </button>
          ))}
      </>
    );
  },
}));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dataset: DatasetDescription = {
  datasetId: id(1),
  name: "Fundraiser",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: "Registrations",
      fields: [{ fieldId: id(3), name: "Name", type: "text", required: true, unique: false }],
    },
  ],
  operations: [
    {
      operationId: id(4),
      tableId: id(2),
      name: "create",
      label: "Create",
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(3)],
    },
  ],
};
const ownerApproval = {
  kind: "approval",
  revisionSha256: dataset.revisionSha256,
  approvedBy: null,
  needsOwnerConfirmation: false,
};
// A builder left with changes keeps its draft for the next panel, so each test starts with none.
afterEach(() => {
  cleanup();
  resetAutomationButtonsForTests();
  resetKeptAutomationDraftsForTests();
  vi.clearAllMocks();
  backend.settled.length = 0;
  handoff.opened = 0;
});

describe("a dataset table's saved views", () => {
  const readable: DatasetDescription = {
    ...dataset,
    operations: [
      ...dataset.operations,
      {
        operationId: id(5),
        tableId: id(2),
        name: "read",
        label: "Read",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3)],
      },
    ],
  };
  const unpaid: CollectionTableView = {
    viewId: id(20),
    name: "Unpaid",
    kind: "table",
    search: "Pending",
    filters: [],
    sort: null,
  };
  const saved = (views: CollectionTableView[]) => ({
    text: JSON.stringify({ formatVersion: 1, datasetId: id(1), tableId: id(2), views }),
    contentHash: "c".repeat(64),
    truncated: false,
  });
  afterEach(() => {
    backend.readWorkspaceText.mockImplementation(async () => {
      throw Error("missing");
    });
    localStorage.clear();
  });
  const renderPage = (owner: boolean, onError = vi.fn()) =>
    render(
      <ConnectedTransactionalCollection
        role={owner ? "owner" : "member"}
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onNotice={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );

  it("gives someone who does not own the Collection no saved views, and reads no views file", async () => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset: readable });
    backend.readWorkspaceText.mockResolvedValue(saved([unpaid]));
    renderPage(false);
    await screen.findByLabelText("Collection view state");
    expect(screen.queryByRole("region", { name: "View tabs" })).toBeNull();
    expect(backend.readWorkspaceText).not.toHaveBeenCalled();
  });

  it("never reads or writes shared view settings for an owner's canvas placement", async () => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset: readable });
    backend.readWorkspaceText.mockResolvedValue(saved([unpaid]));
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        placementView={{ value: unpaid, change: vi.fn() }}
        onError={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    await screen.findByLabelText("Collection view state");
    expect(backend.readWorkspaceText).not.toHaveBeenCalled();
    expect(backend.writeWorkspaceText).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "View tabs" })).toBeNull();
  });
});

it("keeps the worker usable after a read is aborted", async () => {
  const root = await mkdtemp(join(tmpdir(), "dohc-read-abort-"));
  // Child IPC supplies Node typed arrays, including its prepared changeset.
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer.prototype).constructor);
  const cursor = { revision: 0, digest: createHash("sha256").update("initial").digest("hex") };
  const worker = await openPersistentAppBackend({
    directory: root,
    schemaSql: "CREATE TABLE items(id TEXT NOT NULL PRIMARY KEY, value INTEGER NOT NULL);",
    tables: ["items"],
    scope: {
      workspaceId: "workspace-a",
      datasetId: id(1),
      hostEpoch: "host",
      approvedRevisionHash: dataset.revisionSha256,
    },
    cursor,
  });
  const prepared = deferred<void>(),
    release = deferred<void>();
  let first = true;
  backend.dataset.mockImplementation(async (request) => {
    if (request.action === "describe") return { kind: "description", dataset };
    if (request.action === "cancelInvoke") {
      await worker.abort();
      return { kind: "invoke-cancel-requested", outcome: "unknown" };
    }
    const response = await worker.prepare({
      expected: cursor,
      source: "globalThis.operations={read(){return [{value:42}]}}",
      operation: "read",
      input: {},
      caller: { kind: "owner" },
      nowMs: 0,
      requestId: crypto.randomUUID(),
      readOnly: true,
    });
    if (first) {
      first = false;
      prepared.resolve();
      await release.promise;
    }
    return { kind: "invoked", result: response.result, revision: 0, replayed: false };
  });
  try {
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    await screen.findByLabelText("Collection view state");
    const request = {
      workspaceId: "workspace-a",
      datasetId: id(1),
      revision: 1,
      revisionSha256: dataset.revisionSha256,
      operationId: id(4),
      input: {},
      idempotencyKey: "read",
    };
    const controller = new AbortController();
    const reading = pageInvoke.current!(request, controller.signal).catch((error) => error);
    await prepared.promise;
    controller.abort();
    release.resolve();
    expect(await reading).toBe(controller.signal.reason);
    // A second real query must reuse the surviving worker, not need a cold start.
    expect(
      (
        await pageInvoke.current!(
          { ...request, idempotencyKey: "next-read" },
          new AbortController().signal,
        )
      ).result,
    ).toEqual([{ value: 42 }]);
    expect(
      backend.dataset.mock.calls
        .filter(([request]) => request.action === "invoke")
        .every(([request]) => request.invocationId === undefined),
    ).toBe(true);
  } finally {
    cleanup();
    await worker.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true, maxRetries: 8 });
  }
});

describe("a dataset table's buttons", () => {
  const withButton: DatasetDescription = {
    ...dataset,
    tables: [
      {
        ...dataset.tables[0]!,
        fields: [...dataset.tables[0]!.fields, { fieldId: id(6), name: "Confirm", type: "button" }],
      },
    ],
  };

  it("asks before a button runs an action that can't be undone, and presses naming the actions it agreed to", async () => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset: withButton });
    backend.onAutomationRunSettled.mockImplementation(
      (listener: (event: AutomationRunSettledEvent) => void) => {
        backend.settled.push(listener);
        return () => undefined;
      },
    );
    backend.listAutomationButtons.mockResolvedValue({
      buttons: [
        {
          field: "Confirm",
          table: "Registrations",
          state: {
            kind: "ready",
            automationId: "collection:Fundraiser#confirm",
            irreversible: [{ name: "registrations.receipt", label: "Send receipt" }],
          },
        },
      ],
    });
    backend.pressAutomationButton.mockResolvedValue({
      busy: false,
      claimId: "claim-2",
      settled: null,
    });
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={vi.fn()}
        onNotice={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    const button = await screen.findByRole("button", { name: "Confirm for record 12" });
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() =>
      expect(backend.pressAutomationButton).toHaveBeenCalledWith(
        expect.objectContaining({ field: "Confirm", confirmed: ["registrations.receipt"] }),
      ),
    );
  });
});
it("opens wrapped history in the real panel and reverses the saved edit", async () => {
  let undone = false;
  const current: DatasetDescription = {
    ...dataset,
    operations: [
      ...dataset.operations,
      {
        operationId: id(5),
        tableId: id(2),
        name: "edit",
        label: "Edit",
        kind: "edit",
        reversible: true,
        access: "owner",
        readOnly: false,
        fieldIds: [id(3)],
      },
    ],
  };
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe") return { kind: "description", dataset: current };
    if (input.action === "history")
      return {
        kind: "history",
        place: { kind: "server", host: "relay.test" },
        datasetId: id(1),
        headRevision: undone ? 3 : 2,
        nextBeforeRevision: null,
        entries: undone
          ? []
          : [
              {
                revision: 2,
                operation: "edit",
                callerReference: "b".repeat(64),
                recordedAtMs: 1000,
                approvedRevisionHash: current.revisionSha256,
                changesetBytes: 80,
                attachmentCount: 0,
                undo: {
                  operationId: id(5),
                  revision: 1,
                  revisionSha256: current.revisionSha256,
                  recordId: "record",
                  expectedVersion: 2,
                  fields: [{ fieldId: id(3), name: "Name", value: "Original name" }],
                },
              },
            ],
      };
    if (input.action === "invoke") {
      undone = true;
      return {
        kind: "invoked",
        result: { id: "record", version: 3 },
        revision: 3,
        replayed: false,
      };
    }
    throw Error("Unexpected request");
  });
  const onError = vi.fn(),
    onNotice = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={onError}
      onNotice={onNotice}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "History" }));
  const history = within(screen.getByTestId("collection-history-panel"));
  fireEvent.click(await history.findByText("edit", { exact: true }));
  expect(history.getByText('"Original name"')).toBeTruthy();
  fireEvent.click(history.getByRole("button", { name: "Undo edit" }));
  await history.findByText("No saved actions on this page. Refresh to check for changes.");
  expect(backend.dataset).toHaveBeenCalledWith({
    action: "invoke",
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    expectedDatasetId: id(1),
    revision: 1,
    revisionSha256: current.revisionSha256,
    operationId: id(5),
    idempotencyKey: expect.any(String),
    input: { id: "record", expectedVersion: 2, values: { [id(3)]: "Original name" } },
  });
  expect(onNotice).toHaveBeenCalledWith("Reversed the edit");
  expect(onError).not.toHaveBeenCalled();
});
it("reads the Collection again when a change to its fields applies elsewhere, and not for another Collection or workspace", async () => {
  const rulesChanged: Array<(event: { workspaceId: string; datasetId: string }) => void> = [];
  backend.onCollectionRulesChanged.mockImplementation((listener) => {
    rulesChanged.push(listener);
    return () => undefined;
  });
  backend.dataset.mockResolvedValue({ kind: "description", dataset });
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  const input = await screen.findByLabelText("Collection view state");
  await waitFor(() => expect(input.getAttribute("data-records-version")).toBe("1"));
  expect(input.getAttribute("data-fields")).toBe("Name");
  const describes = () =>
    backend.dataset.mock.calls
      .map(([request]) => request)
      .filter((request) => request.action === "describe");
  expect(describes()).toHaveLength(1);
  const changed = (workspaceId: string, datasetId: string) =>
    act(() => {
      for (const listener of rulesChanged) listener({ workspaceId, datasetId });
    });
  changed("workspace-b", id(1));
  changed("workspace-a", id(9));
  expect(describes()).toHaveLength(1);
  const withDueDate: DatasetDescription = {
    ...dataset,
    revision: 2,
    tables: [
      {
        ...dataset.tables[0]!,
        fields: [
          ...dataset.tables[0]!.fields,
          { fieldId: id(7), name: "Due date", type: "date", required: false, unique: false },
        ],
      },
    ],
  };
  backend.dataset.mockResolvedValue({ kind: "description", dataset: withDueDate });
  changed("workspace-a", id(1));
  await waitFor(() => expect(input.getAttribute("data-fields")).toBe("Name,Due date"));
  expect(describes()).toHaveLength(2);
  expect(describes()[1]).toMatchObject({
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    expectedDatasetId: id(1),
  });
  expect(input.getAttribute("data-records-version")).toBe("2");
});

it("drops a signed-out copy when an account signs in, reads nothing meanwhile, and shows nothing of it if the next read fails", async () => {
  const session: Array<
    (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void
  > = [];
  backend.onCloudSessionChanged.mockImplementation(((listener: (typeof session)[number]) => {
    session.push(listener);
    return () => session.splice(session.indexOf(listener), 1);
  }) as never);
  const copyChanged: Array<(event: { workspaceId: string; datasetId?: string }) => void> = [];
  backend.onCollectionCopyChanged.mockImplementation((listener) => {
    copyChanged.push(listener);
    return () => undefined;
  });
  backend.dataset.mockResolvedValue({
    kind: "description",
    dataset,
    copy: { offline: true, signedOut: true, host: "sync.example.test" },
  });
  const onError = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={onError}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  await screen.findByLabelText("Collection view state");
  act(() => {
    for (const listener of [...session]) listener({ sessionKey: "b", phase: "changing" });
  });
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
  // While the session changes, the page reads nothing: not on a copy change, nor on Try again.
  const reads = backend.dataset.mock.calls.length;
  act(() => {
    for (const listener of copyChanged)
      listener({ workspaceId: "workspace-a", datasetId: dataset.datasetId });
  });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(backend.dataset.mock.calls.length).toBe(reads);
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
  backend.dataset.mockRejectedValue(new Error("The other account can't read this."));
  act(() => {
    for (const listener of [...session]) listener({ sessionKey: "b", phase: "ready" });
  });
  await waitFor(() => expect(onError).toHaveBeenCalled());
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
});
it("shows no signed-out copy from a first read that answers after a session starts", async () => {
  const session: Array<
    (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void
  > = [];
  backend.onCloudSessionChanged.mockImplementation(((listener: (typeof session)[number]) => {
    session.push(listener);
    return () => session.splice(session.indexOf(listener), 1);
  }) as never);
  let answer!: (value: unknown) => void;
  backend.dataset.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)) as never,
  );
  const onError = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={onError}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  await waitFor(() => expect(backend.dataset).toHaveBeenCalledTimes(1));
  act(() => {
    for (const listener of [...session]) listener({ sessionKey: "b", phase: "changing" });
  });
  // The first read, which main answered from the account signed in last, arrives now.
  await act(async () => {
    answer({
      kind: "description",
      dataset,
      copy: { offline: true, signedOut: true, host: "sync.example.test" },
    });
    await Promise.resolve();
  });
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
  backend.dataset.mockRejectedValue(new Error("The other account can't read this."));
  act(() => {
    for (const listener of [...session]) listener({ sessionKey: "b", phase: "ready" });
  });
  await waitFor(() => expect(onError).toHaveBeenCalled());
  expect(backend.dataset).toHaveBeenCalledTimes(2);
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
});

describe("a quiet read beside one the page started", () => {
  const copyChanged: Array<(event: { workspaceId: string; datasetId?: string }) => void> = [];
  const changed = () =>
    act(() => {
      for (const listener of copyChanged)
        listener({ workspaceId: "workspace-a", datasetId: id(1) });
    });
  async function open(props: { onError?: () => void; onSettled?: (row: string) => void } = {}) {
    copyChanged.length = 0;
    backend.onCollectionCopyChanged.mockImplementation((listener) => {
      copyChanged.push(listener);
      return () => undefined;
    });
    backend.dataset.mockResolvedValue({
      kind: "description",
      dataset,
      copy: { offline: true, host: "sync.example.test" },
    });
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={props.onError ?? vi.fn()}
        onSettled={props.onSettled}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    const input = await screen.findByLabelText("Collection view state");
    await waitFor(() => expect(input.getAttribute("data-records-version")).toBe("1"));
    return input;
  }

  it("takes back the page's failed-read row when a quiet read then succeeds", async () => {
    const onError = vi.fn(),
      onSettled = vi.fn();
    await open({ onError, onSettled });
    backend.dataset.mockRejectedValueOnce(Error("Disk busy"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh records" }));
    const row = "collection-open:data/dataset.json";
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        "dohc could not open this Collection.",
        expect.anything(),
        expect.any(Function),
        row,
      ),
    );
    onSettled.mockClear();
    changed();
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith(row));
  });
});

async function setup() {
  backend.listCollections.mockResolvedValue({ collections: [] });
  backend.listWorkspaceFiles.mockResolvedValue({ files: [] });
  backend.dataset.mockImplementation(async (input) =>
    input.action === "describe"
      ? { kind: "description", dataset }
      : { kind: "invoked", result: { id: "created", version: 1 } },
  );
  const props = {
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    tableId: id(2),
    onError: vi.fn(),
    onFormCreated: vi.fn(),
    onOpenFile: vi.fn(),
    onOpenScheduleSettings: vi.fn(),
  };
  const rendered = render(<ConnectedTransactionalCollection {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Import or export CSV" }));
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "CSV or saved import report" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "CSV or saved import report" }));
  fireEvent.change(screen.getByLabelText("CSV text"), { target: { value: "Name\nAlice" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
  return { ...rendered, props };
}
describe("connected CSV transfers", () => {
  it("saves a scoped durable report before invoking its approved create operation", async () => {
    const saved = deferred<{ path: string }>();
    backend.createWorkspaceFile.mockImplementation(() => saved.promise);
    await setup();
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await waitFor(() => expect(backend.createWorkspaceFile).toHaveBeenCalledOnce());
    expect(backend.dataset.mock.calls.filter(([input]) => input.action === "invoke")).toHaveLength(
      0,
    );
    const request = backend.createWorkspaceFile.mock.calls[0]![0];
    expect(request.workspaceId).toBe("workspace-a");
    expect(request.relativePath).toMatch(/^Registrations-import-[0-9a-f-]+\.json$/);
    const report = JSON.parse(request.initialText);
    await act(async () => saved.resolve({ path: request.relativePath }));
    await waitFor(() =>
      expect(
        backend.dataset.mock.calls.filter(([input]) => input.action === "invoke"),
      ).toHaveLength(1),
    );
    expect(
      backend.dataset.mock.calls.find(([input]) => input.action === "invoke")![0],
    ).toMatchObject({
      workspaceId: "workspace-a",
      operationId: id(4),
      idempotencyKey: report.rows[0].idempotencyKey,
    });
    await waitFor(() =>
      expect(backend.deleteWorkspacePath).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        relativePath: request.relativePath,
      }),
    );
    expect(screen.getByText("1 saved")).toBeTruthy();
    expect(screen.queryByText(`Saved in this workspace: ${request.relativePath}`)).toBeNull();
  });
  it("does not offer pasted rows again after the approved rules change", async () => {
    backend.createWorkspaceFile.mockImplementation(async ({ relativePath }) => ({
      path: relativePath,
    }));
    const { props } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Paste rows" }));
    fireEvent.click(screen.getByRole("button", { name: "Add 2 records" }));
    await screen.findByText("2 saved");
    const refreshed = {
      ...dataset,
      revision: 2,
      revisionSha256: "b".repeat(64),
      tables: [
        {
          ...dataset.tables[0]!,
          fields: [
            ...dataset.tables[0]!.fields,
            { fieldId: id(7), name: "Role", type: "text", required: false, unique: false },
          ],
        },
      ],
    };
    backend.dataset.mockResolvedValue({ kind: "description", dataset: refreshed });
    act(() =>
      backend.onCollectionRulesChanged.mock.calls.at(-1)![0]({
        workspaceId: props.workspaceId,
        datasetId: dataset.datasetId,
      }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Collection view state").getAttribute("data-fields")).toBe(
        "Name,Role",
      ),
    );
    expect(screen.queryByRole("dialog", { name: "Paste as new records" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add 2 records" })).toBeNull();
    expect(backend.dataset.mock.calls.filter(([input]) => input.action === "invoke")).toHaveLength(
      2,
    );
  });

  it("drops a paste preview when the person loses owner access", async () => {
    const { rerender, props } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Paste rows" }));
    expect(screen.getByRole("cell", { name: "Zoë" })).toBeTruthy();
    rerender(<ConnectedTransactionalCollection {...props} role="member" />);
    expect(screen.queryByRole("dialog", { name: "Paste as new records" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Paste rows" })).toBeNull();
    rerender(<ConnectedTransactionalCollection {...props} />);
    await screen.findByRole("button", { name: "Paste rows" });
    expect(screen.queryByRole("dialog", { name: "Paste as new records" })).toBeNull();
    expect(backend.createWorkspaceFile).not.toHaveBeenCalled();
  });

  it("does not begin import or repaint after the workspace changes during report save", async () => {
    const saved = deferred<{ path: string }>();
    backend.createWorkspaceFile.mockImplementation(() => saved.promise);
    const { rerender, props } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await waitFor(() => expect(backend.createWorkspaceFile).toHaveBeenCalledOnce());
    rerender(<ConnectedTransactionalCollection {...props} workspaceId="workspace-b" />);
    await act(async () => saved.resolve({ path: "old-report.json" }));
    expect(backend.dataset.mock.calls.filter(([input]) => input.action === "invoke")).toHaveLength(
      0,
    );
    expect(screen.queryByText("Saved in this workspace: old-report.json")).toBeNull();
    expect(props.onError).not.toHaveBeenCalled();
  });
});

it("loads owner pending responses and requires confirmation before clearing a saved retry", async () => {
  let cleared = false;
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe") return { kind: "description", dataset };
    if (input.action === "approval") return ownerApproval;
    if (input.action === "pendingAttempts")
      return {
        kind: "pending-attempts",
        datasetId: dataset.datasetId,
        entries: cleared
          ? []
          : [
              {
                reference: "b".repeat(64),
                operation: "Submit",
                recordedAtMs: 1000,
                revision: 2,
                outcome: "committed",
                attachmentCount: 0,
              },
            ],
        nextAfter: null,
      };
    cleared = true;
    return { kind: "attempt-reconciled", cleared: true };
  });
  const onNotice = vi.fn(),
    onError = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={onError}
      onNotice={onNotice}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Pending responses" }));
  fireEvent.click(await screen.findByRole("button", { name: "Clear retry" }));
  expect(backend.dataset.mock.calls.some(([input]) => input.action === "reconcileAttempt")).toBe(
    false,
  );
  fireEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", { name: "Clear retry" }),
  );
  await screen.findByText("No pending responses.");
  expect(backend.dataset).toHaveBeenCalledWith({
    action: "pendingAttempts",
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    expectedDatasetId: id(1),
    limit: 50,
  });
  expect(backend.dataset).toHaveBeenCalledWith({
    action: "reconcileAttempt",
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    expectedDatasetId: id(1),
    reference: "b".repeat(64),
    acknowledge: true,
  });
  expect(onNotice).toHaveBeenCalledWith("Cleared the saved response's retry");
  expect(onError).not.toHaveBeenCalled();
});

it.each([
  { owner: false, offline: false },
  { owner: true, offline: true },
])(
  "hides pending review and recovery export for $owner owner and $offline offline",
  async ({ owner, offline }) => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset, copy: { offline } });
    render(
      <ConnectedTransactionalCollection
        role={owner ? "owner" : "member"}
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    await screen.findByLabelText("Collection view state");
    expect(screen.queryByText("Opening Collection…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pending responses" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Export recovery" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Paste rows" })).toBeNull();
  },
);

it("keeps archived offline Collections read-only until refresh reaches the host", async () => {
  backend.dataset
    .mockResolvedValueOnce({
      kind: "description",
      dataset: { ...dataset, archived: true },
      copy: { offline: true, host: "sync.example.test" },
    })
    .mockResolvedValue({ kind: "description", dataset: { ...dataset, archived: true } });
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  const restore = await screen.findByRole("button", { name: "Restore Collection" });
  expect(restore.hasAttribute("disabled")).toBe(true);
  fireEvent.click(restore);
  expect(backend.dataset.mock.calls.some(([input]) => input.action === "restore")).toBe(false);
  expect(screen.getByRole("status").textContent).toBe(
    "Offline copy. Restoring needs sync.example.test.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Restore Collection" }).hasAttribute("disabled"),
    ).toBe(false),
  );
});

it("names its tab after an archived Collection's table, which no list names", async () => {
  backend.dataset.mockResolvedValue({
    kind: "description",
    dataset: { ...dataset, archived: true },
  });
  const onTitle = vi.fn();
  render(
    <ConnectedTransactionalCollection
      role="owner"
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onTitle={onTitle}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  await screen.findByRole("button", { name: "Restore Collection" });
  expect(onTitle).toHaveBeenLastCalledWith(
    dataset.tables.find((table) => table.tableId === id(2))!.name,
  );
});

it("ends Restoring… when the restore's own change reads the Collection again first", async () => {
  const restored = deferred<{ kind: "lifecycle-updated"; archived: boolean }>();
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "restore") return restored.promise;
    return { kind: "description", dataset: { ...dataset, archived: true } };
  });
  const rulesChanged: Array<(event: { workspaceId: string; datasetId: string }) => void> = [];
  backend.onCollectionRulesChanged.mockImplementation((listener) => {
    rulesChanged.push(listener);
    return () => undefined;
  });
  const onLifecycleChanged = vi.fn();
  render(
    <ConnectedTransactionalCollection
      role="owner"
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onLifecycleChanged={onLifecycleChanged}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Restore Collection" }));
  await screen.findByRole("button", { name: "Restoring…" });
  // The restore changes the Collection, and the page reads it before the restore answers.
  // By then someone has archived it again, so the page offers Restore once more.
  await act(async () => {
    for (const listener of rulesChanged)
      listener({ workspaceId: "workspace-a", datasetId: dataset.datasetId });
  });
  await act(async () => restored.resolve({ kind: "lifecycle-updated", archived: false }));
  const restore = await screen.findByRole("button", { name: "Restore Collection" });
  expect(restore.hasAttribute("disabled")).toBe(false);
  // The sidebar lists the restored Collection.
  expect(onLifecycleChanged).toHaveBeenCalledTimes(1);
});

it("cancels an unconfirmed response only after owner acknowledgement and reports confirmation", async () => {
  let cancelled = false;
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe") return { kind: "description", dataset };
    if (input.action === "approval") return ownerApproval;
    if (input.action === "pendingAttempts")
      return {
        kind: "pending-attempts",
        datasetId: dataset.datasetId,
        entries: cancelled
          ? []
          : [
              {
                reference: "c".repeat(64),
                operation: "Submit",
                recordedAtMs: null,
                revision: null,
                outcome: "unconfirmed",
                attachmentCount: 0,
              },
            ],
        nextAfter: null,
      };
    cancelled = true;
    return { kind: "attempt-cancelled", cancelled: true };
  });
  const onNotice = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onNotice={onNotice}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Pending responses" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel response" }));
  expect(backend.dataset.mock.calls.some(([input]) => input.action === "cancelAttempt")).toBe(
    false,
  );
  fireEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel response" }),
  );
  await screen.findByText("No pending responses.");
  expect(backend.dataset).toHaveBeenCalledWith({
    action: "cancelAttempt",
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    expectedDatasetId: id(1),
    reference: "c".repeat(64),
    acknowledge: true,
  });
  expect(onNotice).toHaveBeenCalledWith("Cancelled the pending response");
});

const deletionPreview = () => ({
  kind: "delete-preview",
  cursor: {
    workspaceId: "workspace-a",
    datasetId: id(1),
    hostEpoch: "host",
    approvedRevisionHash: "a".repeat(64),
    revision: 3,
    digest: "b".repeat(64),
  },
  reviewToken: "c".repeat(64),
  name: "Fundraiser",
  archived: true,
  generation: 2,
  reason: "done",
  apps: [{ appId: "form", binding: { operationIds: [id(4)] } }],
  nextCursor: null,
  irreversible: true,
});
it("deletes an archived Collection with its reviewed cursor and updates the shell", async () => {
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe")
      return { kind: "description", dataset: { ...dataset, archived: true } };
    if (input.action === "deletePreview") return deletionPreview();
    return { kind: "deleted", deleted: true, datasetId: id(1) };
  });
  const onNotice = vi.fn(),
    onLifecycleChanged = vi.fn(),
    onError = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={onError}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
      onNotice={onNotice}
      onLifecycleChanged={onLifecycleChanged}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Delete permanently…" }));
  await screen.findByText("form");
  expect(backend.dataset.mock.calls.some(([input]) => input.action === "delete")).toBe(false);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
  await screen.findByText("Collection deleted");
  expect(backend.dataset).toHaveBeenCalledWith({
    action: "delete",
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    expectedDatasetId: id(1),
    expected: deletionPreview().cursor,
    reviewToken: "c".repeat(64),
    acknowledge: true,
  });
  expect(onLifecycleChanged).toHaveBeenCalledOnce();
  expect(onNotice).toHaveBeenCalledWith("Collection deleted");
  expect(onError).not.toHaveBeenCalled();
});
it.each([
  { owner: false, offline: false },
  { owner: true, offline: true },
])("hides permanent delete for $owner owner and $offline offline", async ({ owner, offline }) => {
  backend.dataset.mockResolvedValue({
    kind: "description",
    dataset: { ...dataset, archived: true },
    copy: { offline },
  });
  render(
    <ConnectedTransactionalCollection
      role={owner ? "owner" : "member"}
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  await screen.findByText("The Collection Fundraiser is archived");
  expect(screen.queryByRole("button", { name: "Delete permanently…" })).toBeNull();
});
it("calls an archived list on a canvas a list", async () => {
  backend.dataset.mockResolvedValue({
    kind: "description",
    dataset: { ...dataset, archived: true },
  });
  render(
    <ConnectedTransactionalCollection
      role="owner"
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      placementView={{
        value: { viewId: id(20), name: "All", kind: "table", search: "", filters: [], sort: null },
        change: vi.fn(),
      }}
      onError={vi.fn()}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  await screen.findByText("The list Fundraiser is archived");
  expect(
    screen.getByText("Records and files are saved. Restore the list to use them."),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Restore list" })).toBeTruthy();
});
it("does not report permanent deletion in a different workspace", async () => {
  const pending = deferred<{ kind: string; deleted: true; datasetId: string }>();
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe")
      return { kind: "description", dataset: { ...dataset, archived: true } };
    if (input.action === "deletePreview") return deletionPreview();
    return pending.promise;
  });
  const props = {
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    tableId: id(2),
    onError: vi.fn(),
    onFormCreated: vi.fn(),
    onOpenFile: vi.fn(),
    onOpenScheduleSettings: vi.fn(),
    onNotice: vi.fn(),
    onLifecycleChanged: vi.fn(),
  };
  const view = render(<ConnectedTransactionalCollection {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete permanently…" }));
  await screen.findByText("form");
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
  view.rerender(<ConnectedTransactionalCollection {...props} workspaceId="workspace-b" />);
  await act(async () => pending.resolve({ kind: "deleted", deleted: true, datasetId: id(1) }));
  expect(props.onNotice).not.toHaveBeenCalled();
  expect(props.onLifecycleChanged).not.toHaveBeenCalled();
  expect(props.onError).not.toHaveBeenCalled();
  expect(screen.queryByText("Collection deleted")).toBeNull();
});

describe("a dataset table's ⚡ panel", () => {
  it("says when dohc could not find the automations, through the error hook and in the panel, and tries again", async () => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset });
    backend.findDatasetCollection
      .mockRejectedValueOnce(new Error("engine stopped"))
      .mockResolvedValue({ status: "found", collectionPath: "Fundraiser" });
    backend.listCollectionAutomations.mockResolvedValue({ status: "missing" });
    const onError = vi.fn();
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByTestId("collection-automations-button"));
    const panel = await screen.findByTestId("collection-automations-panel");
    await waitFor(() => expect(panel.getAttribute("aria-busy")).toBe("false"));
    expect(panel.textContent).toContain("dohc could not read this Collection's automations.");
    expect(onError).toHaveBeenCalledWith(
      "dohc could not read this Collection's automations.",
      expect.any(Error),
      expect.any(Function),
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No automations in this Collection yet.")).toBeTruthy();
  });

  it("opens on a notice's ask, once, and the asker clears it", async () => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset });
    backend.findDatasetCollection.mockResolvedValue({
      status: "found",
      collectionPath: "Fundraiser",
    });
    backend.listCollectionAutomations.mockResolvedValue({ status: "missing" });
    const onAutomationFocused = vi.fn();
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
        automationFocus={{
          automationId: `collection:${id(1)}#close-paid`,
          run: null,
          controls: false,
          name: "Close paid",
          seq: 1,
        }}
        onAutomationFocused={onAutomationFocused}
      />,
    );
    // The panel opens on the automation's runs, past the note shown while dohc finds the folder.
    expect(await screen.findByRole("button", { name: "Back to automations" })).toBeTruthy();
    const panel = screen.getByTestId("collection-automations-panel");
    expect(within(panel).getByText("Close paid")).toBeTruthy();
    expect(onAutomationFocused).toHaveBeenCalledOnce();
  });

  it("leaves a notice's ask unseen while a new-record draft holds the panel, as History does", async () => {
    backend.dataset.mockResolvedValue({ kind: "description", dataset });
    backend.findDatasetCollection.mockResolvedValue({
      status: "found",
      collectionPath: "Fundraiser",
    });
    backend.listCollectionAutomations.mockResolvedValue({ status: "missing" });
    const onAutomationFocused = vi.fn();
    const page = (seq: number) => (
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
        automationFocus={
          seq === 0
            ? null
            : {
                automationId: `collection:${id(1)}#close-paid`,
                run: null,
                controls: false,
                name: "Close paid",
                seq,
              }
        }
        onAutomationFocused={onAutomationFocused}
      />
    );
    const view = render(page(0));
    fireEvent.click(await screen.findByRole("button", { name: "Start draft record" }));
    view.rerender(page(1));
    await waitFor(() => expect(onAutomationFocused).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "End draft record" }));
    expect(screen.getByTestId("collection-automations-button").getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.queryByTestId("collection-automations-panel")).toBeNull();
  });
});

describe("a Collection this computer cannot use", () => {
  const refused = (code: string, words: string, computer?: string) =>
    new Error(
      `Error invoking remote method 'desktop:dataset': CollectionsRefusalError [${code}]${computer ? ` [computer=${computer}]` : ""}: ${words}`,
    );
  const props = {
    workspaceId: "workspace-a",
    datasetPath: "data/dataset.json",
    tableId: id(2),
    onFormCreated: vi.fn(),
    onOpenFile: vi.fn(),
    onOpenScheduleSettings: vi.fn(),
  };

  it("says which computer keeps it in place, without a toast, and reads again on Try again", async () => {
    const words =
      "These Collections are on Laptop. Open this workspace there to use them, or to move them to a server.";
    backend.dataset.mockRejectedValueOnce(refused("collections-elsewhere", words, "Laptop"));
    const onError = vi.fn(),
      onKeepCollections = vi.fn();
    render(
      <ConnectedTransactionalCollection
        {...props}
        onError={onError}
        onKeepCollections={onKeepCollections}
      />,
    );
    expect((await screen.findByTestId("collection-refusal")).textContent).toContain(words);
    expect(screen.getByRole("button", { name: "Use this computer" })).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
    backend.dataset.mockResolvedValueOnce({ kind: "description", dataset });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByLabelText("Collection view state");
    expect(screen.queryByTestId("collection-refusal")).toBeNull();
  });

  it("offers no way to keep Collections here on a computer that joined, where that would make a second store", async () => {
    const words =
      "Another computer keeps this workspace's Collections. Open this workspace there to use them.";
    backend.dataset.mockRejectedValueOnce(refused("collections-joined", words));
    render(
      <ConnectedTransactionalCollection {...props} onError={vi.fn()} onKeepCollections={vi.fn()} />,
    );
    expect((await screen.findByTestId("collection-refusal")).textContent).toBe(words);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("stops showing records once a later read is refused", async () => {
    backend.dataset.mockResolvedValueOnce({ kind: "description", dataset });
    render(<ConnectedTransactionalCollection {...props} onError={vi.fn()} />);
    await screen.findByLabelText("Collection view state");
    backend.dataset.mockRejectedValueOnce(
      refused(
        "collections-replaced",
        "This computer keeps this workspace's Collections, but another copy replaced .dohc/local/datasets/state.sqlite.",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh records" }));
    expect((await screen.findByTestId("collection-refusal")).textContent).toContain(
      "another copy replaced",
    );
    expect(screen.queryByLabelText("Collection view state")).toBeNull();
  });
});

describe("who approved a Collection's rules", () => {
  const approval = (
    approvedBy: object | null,
    needsOwnerConfirmation = false,
    revisionSha256 = dataset.revisionSha256,
  ) => ({ kind: "approval", revisionSha256, approvedBy, needsOwnerConfirmation });
  const renderPage = (owner: boolean | "admin", onError = vi.fn(), onSettled = vi.fn()) =>
    render(
      <ConnectedTransactionalCollection
        role={owner === "admin" ? "admin" : owner ? "owner" : "member"}
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onSettled={onSettled}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
  const answer = (
    approved: ReturnType<typeof approval> | (() => never),
    confirmed?: ReturnType<typeof approval> | (() => never),
    described: DatasetDescription = dataset,
  ) =>
    backend.dataset.mockImplementation(async (input: { action: string }) => {
      const result =
        input.action === "approval"
          ? approved
          : input.action === "confirmApproval"
            ? confirmed
            : { kind: "description", dataset: { ...described } };
      return typeof result === "function" ? result() : result;
    });
  const formerAda = { role: "admin", name: "Ada", former: true, approvedAtMs: 1 };

  it("names the approver to an Admin, and leaves confirming to the Owner", async () => {
    answer(approval(formerAda, true));
    renderPage("admin");
    expect((await screen.findByTestId("collection-approved-by")).textContent).toBe(
      "Approved by Ada · former Admin",
    );
    expect(screen.queryByTestId("collection-confirm-approval")).toBeNull();
  });

  it("lets the Owner confirm rules a former Admin approved, and refreshes the Collection when that fails", async () => {
    const former = approval(formerAda, true);
    const confirmed = approval({ role: "owner", name: "Owner", former: false, approvedAtMs: 2 });
    answer(former, () => {
      throw Error("conflict");
    });
    const onError = vi.fn();
    renderPage(true, onError);
    const notice = await screen.findByTestId("collection-confirm-approval");
    expect(screen.getByTestId("collection-approved-by").textContent).toBe(
      "Approved by Ada · former Admin",
    );
    expect(notice.textContent).toBe(
      "Ada approved these rules and is no longer an Admin. They keep running. Confirm to approve them as yourself.Confirm approval",
    );
    fireEvent.click(within(notice).getByRole("button", { name: "Confirm approval" }));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const [words, , retry, identity] = onError.mock.calls[0]! as [
      string,
      unknown,
      () => void,
      string,
    ];
    expect(words).toBe("dohc could not confirm this approval.");
    expect(identity).toBe("collection-approval:data/dataset.json");
    backend.dataset.mockClear();
    answer(former, confirmed);
    act(() => retry());
    await waitFor(() =>
      expect(backend.dataset).toHaveBeenCalledWith(expect.objectContaining({ action: "describe" })),
    );
    expect(backend.dataset).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "confirmApproval" }),
    );
    fireEvent.click(
      within(await screen.findByTestId("collection-confirm-approval")).getByRole("button", {
        name: "Confirm approval",
      }),
    );
    answer(confirmed, confirmed);
    await waitFor(() => expect(screen.queryByTestId("collection-confirm-approval")).toBeNull());
    expect(backend.dataset).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "confirmApproval",
        revisionSha256: dataset.revisionSha256,
      }),
    );
  });
});

describe("direct-applying safe field changes", () => {
  const revision1Hash = dataset.revisionSha256;
  const revision2Hash = "b".repeat(64);
  const previousRevision: DatasetRevision = {
    datasetId: dataset.datasetId,
    revision: 1,
    revisionSha256: revision1Hash,
    definitionSha256: "c".repeat(64),
    schemaSha256: "d".repeat(64),
    operationsSha256: "e".repeat(64),
    definition: {
      formatVersion: 1,
      datasetId: dataset.datasetId,
      name: dataset.name,
      schemaPath: "data/schema.sql",
      operationsPath: "data/operations.js",
      tables: [
        {
          tableId: id(2),
          name: "Registrations",
          sqlName: "registrations",
          primaryKey: "name",
          fields: [
            {
              fieldId: id(3),
              name: "Name",
              sqlColumn: "name",
              type: "text",
              required: true,
              unique: true,
            },
          ],
        },
      ],
      operations: [
        {
          operationId: id(4),
          tableId: id(2),
          name: "create",
          label: "Create",
          kind: "create",
          access: "owner",
          readOnly: false,
          fieldIds: [id(3)],
        },
      ],
    },
  };
  const nextRevision: DatasetRevision = structuredClone(previousRevision);
  nextRevision.revision = 2;
  nextRevision.revisionSha256 = revision2Hash;
  nextRevision.definitionSha256 = "f".repeat(64);
  nextRevision.schemaSha256 = "1".repeat(64);
  nextRevision.operationsSha256 = "2".repeat(64);
  nextRevision.definition.tables[0]!.fields.push({
    fieldId: id(9),
    name: "Note",
    sqlColumn: "note",
    type: "text",
    required: false,
    unique: false,
  });
  nextRevision.definition.operations[0]!.fieldIds.push(id(9));
  const expected = {
    workspaceId: "workspace-a",
    datasetId: dataset.datasetId,
    hostEpoch: "epoch",
    revision: 1,
    digest: "3".repeat(64),
    approvedRevisionHash: revision1Hash,
  };
  const safePreparation: DatasetMigrationPreparation & { kind: "migration-prepared" } = {
    kind: "migration-prepared",
    preparationId: "prep-safe-add",
    previousRevision,
    revision: nextRevision,
    expected,
    sourceDigest: "4".repeat(64),
    approvalDigest: "5".repeat(64),
    schemaSql: "CREATE TABLE registrations (name TEXT PRIMARY KEY, note TEXT);",
    operationSource: "export const operations = {};",
    migrationSql: "ALTER TABLE registrations ADD COLUMN note TEXT;",
    preservesAccess: true,
    expiresAtMs: Date.now() + 600_000,
    boundApps: [],
    warnings: [],
    candidate: {
      candidateId: id(10),
      expected,
      approvedRevisionHash: revision2Hash,
      checkpointSha256: "6".repeat(64),
      changeSha256: "7".repeat(64),
      expiresAtMs: Date.now() + 600_000,
      preview: {
        tables: [
          {
            table: "registrations",
            beforeRows: 2,
            afterRows: 2,
            changedRows: 0,
            deletedRows: 0,
            beforeValues: {},
            afterValues: {},
            clearedValues: {},
          },
        ],
        firstPage: { changes: [], nextCursor: null },
      },
    },
  };
  const datasetRevision2: DatasetDescription = {
    ...dataset,
    revision: 2,
    revisionSha256: revision2Hash,
    tables: [
      {
        ...dataset.tables[0]!,
        fields: [
          ...dataset.tables[0]!.fields,
          { fieldId: id(9), name: "Note", type: "text", required: false, unique: false },
        ],
      },
    ],
  };

  it("keeps the dialog and draft open and calls onError when delayed direct approval fails", async () => {
    const approve = deferred<unknown>();
    const onError = vi.fn();
    const onNotice = vi.fn();
    backend.dataset.mockImplementation(async (input: { action: string }) => {
      if (input.action === "describe") return { kind: "description", dataset };
      if (input.action === "approval") return ownerApproval;
      if (input.action === "prepareSchemaChange") return safePreparation;
      if (input.action === "approveMigration") return approve.promise;
      if (input.action === "discardMigration") return { kind: "migration-discarded" };
      throw Error(`unexpected action ${input.action}`);
    });

    render(
      <ConnectedTransactionalCollection
        role="owner"
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onNotice={onNotice}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Fields and names" }));
    const dialog = await screen.findByRole("dialog", { name: "Fields and names" });
    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Note" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add field" }));

    await waitFor(() =>
      expect(backend.dataset).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "approveMigration",
          preparationId: "prep-safe-add",
        }),
      ),
    );
    // Dialog stays mounted while approval is in flight.
    expect(screen.getByRole("dialog", { name: "Fields and names" })).toBeTruthy();

    await act(async () => {
      approve.reject(new Error("disk busy"));
      await Promise.resolve();
    });

    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0]?.[0]).toBe("dohc could not apply this field change.");
    const openDialog = screen.getByRole("dialog", { name: "Fields and names" });
    expect((within(openDialog).getByLabelText("Name") as HTMLInputElement).value).toBe("Note");
    expect(backend.dataset).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "discardMigration",
        preparationId: "prep-safe-add",
      }),
    );
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("closes once after approval and blocks reopening Fields until the refresh settles", async () => {
    const refreshDescribe = deferred<{ kind: "description"; dataset: DatasetDescription }>();
    const onError = vi.fn();
    const onNotice = vi.fn();
    let describeCalls = 0;
    backend.dataset.mockImplementation(async (input: { action: string }) => {
      if (input.action === "describe") {
        describeCalls += 1;
        return describeCalls === 1 ? { kind: "description", dataset } : refreshDescribe.promise;
      }
      if (input.action === "approval") return ownerApproval;
      if (input.action === "prepareSchemaChange") return safePreparation;
      if (input.action === "approveMigration") {
        return {
          kind: "migrated",
          datasetId: dataset.datasetId,
          revision: 2,
          revisionSha256: revision2Hash,
        };
      }
      throw Error(`unexpected action ${input.action}`);
    });

    render(
      <ConnectedTransactionalCollection
        role="owner"
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onNotice={onNotice}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Fields and names" }));
    const dialog = await screen.findByRole("dialog", { name: "Fields and names" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Note" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add field" }));

    // Once approval finishes, the dialog closes and Fields cannot be reopened against the stale revision while refresh is pending.
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Fields and names" })).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Fields and names" })).toBeNull();

    await act(async () => {
      refreshDescribe.resolve({ kind: "description", dataset: datasetRevision2 });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Fields and names" })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        "Added Note. Undo from History until a record is saved.",
      ),
    );
    expect(onError).not.toHaveBeenCalled();
  });
});
