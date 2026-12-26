// @vitest-environment jsdom
import { AccountGate } from "./AccountGate";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import { resetListPages } from "../testing/listPage";
import { hearListAccount } from "./listAccount";
import {
  act,
  cleanup,
  fireEvent,
  render as renderBare,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { CanvasVisible } from "./ui/CanvasTopLayer";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { deferred } from "../testing/deferred";
import { type ReactElement, type ReactNode } from "react";
import type { FindDatasetCollectionResult } from "../ipc/bridgeContract";
import { ConnectedTransactionalCollection } from "./ConnectedTransactionalCollection";
import { useCanvasFieldRemoval } from "./fieldRemoval";
import { base as savedList } from "./collections/collectionChangeFlow.testHarness";
import { useWorkspaceSession, WorkspaceSessionProvider } from "./workspace/workspaceSession";
import { resetAutomationButtonsForTests } from "./collections/useAutomationButtons";
import type {
  TransactionalButtons,
  TransactionalViewControls,
} from "./TransactionalCollectionPage";
import type { CollectionTableView } from "./collectionTableViews";
import type { TransactionalCollectionPageProps } from "./TransactionalCollectionPage";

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
  readOfflineCollectionWrites: vi.fn(async () => ({
    writes: [],
    serverOnline: false,
    otherEpoch: [],
    gone: [],
  })),
  saveOfflineCollectionWrites: vi.fn(async (_input: unknown) => ({ notKept: [], gone: [] })),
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
  onAutomationRunSettled: () => () => undefined,
  onAutomationRunWaiting: vi.fn(() => () => undefined),
  onCloudSessionChanged: vi.fn(() => () => undefined),
  onWorkspaceActivity: vi.fn(() => () => undefined),
}));
vi.mock("./bridge", () => ({ bridge: () => backend }));
const page = vi.hoisted(() => ({
  props: null as TransactionalCollectionPageProps | null,
  real: false,
}));
const formDialog = vi.hoisted(() => ({
  create: null as
    | import("./CreateDatasetFormDialog").CreateDatasetFormDialogProps["onCreate"]
    | null,
}));
vi.mock("./CreateDatasetFormDialog", () => ({
  CreateDatasetFormDialog: (
    props: import("./CreateDatasetFormDialog").CreateDatasetFormDialogProps,
  ) => {
    formDialog.create = props.onCreate;
    return <p>New form dialog</p>;
  },
}));
const { TransactionalCollectionPage: RealPage } = await vi.importActual<
  typeof import("./TransactionalCollectionPage")
>("./TransactionalCollectionPage");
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
    page.props = props as TransactionalCollectionPageProps;
    if (page.real) return <RealPage {...(props as TransactionalCollectionPageProps)} />;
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
afterEach(async () => {
  cleanup();
  await resetListPages();
  resetAutomationButtonsForTests();
  vi.clearAllMocks();
  formDialog.create = null;
  page.real = false;
});

it.each([
  { remounted: false, outcome: "success" },
  { remounted: true, outcome: "success" },
  { remounted: true, outcome: "partial" },
  { remounted: true, outcome: "error" },
])(
  "reports a form after refresh (remounted: $remounted, outcome: $outcome)",
  async ({ remounted, outcome }) => {
    const response = deferred<unknown>();
    const onFormCreated = vi.fn(),
      onNotice = vi.fn(),
      onError = vi.fn();
    backend.dataset.mockImplementation(async (input) =>
      input.action === "createForm"
        ? response.promise
        : input.action === "describe"
          ? { kind: "description", dataset }
          : {
              kind: "approval",
              revisionSha256: dataset.revisionSha256,
              approvedBy: null,
              needsOwnerConfirmation: false,
            },
    );
    render(
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onFormCreated={onFormCreated}
        onNotice={onNotice}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Create form" }));
    const controller = new AbortController();
    const creation = formDialog.create!(
      {
        datasetId: id(1),
        revision: 1,
        revisionSha256: dataset.revisionSha256,
        tableId: id(2),
        createOperationId: id(4),
        title: "Sign up",
        appRoot: "sign-up",
        fieldIds: [id(3)],
      },
      controller.signal,
    );
    await act(async () => page.props!.onRefresh?.());
    if (remounted) controller.abort();
    await act(async () => {
      if (outcome === "error") response.reject(new Error("Could not write the form."));
      else
        response.resolve(
          outcome === "partial"
            ? {
                kind: "partial",
                created: ["sign-up/app.json"],
                failedStage: "revision",
                reason: "Rules changed",
                retry: { mode: "remove-and-retry", instruction: "Review the files." },
              }
            : { kind: "form-created", appRoot: "sign-up" },
        );
      await creation;
    });
    if (outcome === "error") {
      expect(onError.mock.calls.at(-1)?.[1].message).toContain("Could not write the form.");
      expect(onError.mock.calls.at(-1)?.[2]).toBeNull();
    } else if (outcome === "partial") {
      expect(onError.mock.calls.at(-1)?.[1].message).toContain("sign-up/app.json");
      expect(onError.mock.calls.at(-1)?.[2]).toBeNull();
    } else expect(onNotice.mock.calls[0]?.[0]).toContain("sign-up");
    if (!remounted) expect(screen.queryByText("New form dialog")).toBeNull();
    expect(onFormCreated).not.toHaveBeenCalled();
  },
);
describe("History recovery", () => {
  function Canvas({ historyFocus }: { historyFocus?: { datasetId: string; onHandled(): void } }) {
    useCanvasFieldRemoval(
      useWorkspaceSession(),
      () => true,
      async () => {},
    );
    return (
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={vi.fn()}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
        {...(historyFocus && { historyFocus })}
      />
    );
  }
  it.each([true, false])(
    "only opens History for the Collection named by the timeline (match %s)",
    async (matches) => {
      backend.dataset.mockImplementation(async (input) =>
        input.action === "describe"
          ? { kind: "description", dataset }
          : {
              kind: "history",
              datasetId: id(1),
              headRevision: 6,
              nextBeforeRevision: null,
              entries: [],
            },
      );
      const onHandled = vi.fn();
      render(<Canvas historyFocus={{ datasetId: id(matches ? 1 : 10), onHandled }} />);
      await waitFor(() => expect(onHandled).toHaveBeenCalledOnce());
      const asked = () => backend.dataset.mock.calls.some(([input]) => input.action === "history");
      if (matches) await waitFor(() => expect(asked()).toBe(true));
      else expect(asked()).toBe(false);
    },
  );
  it.each(["close", "refresh", "draft during preparation", "draft during review", "exact undo"])(
    "handles %s",
    async (mode) => {
      const reply = deferred();
      const previousRevision = structuredClone(savedList);
      previousRevision.definition.tables[0]!.fields.pop();
      previousRevision.revisionSha256 = dataset.revisionSha256;
      const expected = {
        workspaceId: "workspace-a",
        datasetId: id(1),
        hostEpoch: "epoch",
        approvedRevisionHash: dataset.revisionSha256,
        revision: 6,
        digest: "b".repeat(64),
      };
      const expiresAtMs = Date.now() + 60_000;
      backend.dataset.mockImplementation(async (input) => {
        switch (input.action) {
          case "describe":
            return { kind: "description", dataset };
          case "history":
            return {
              kind: "history",
              datasetId: id(1),
              headRevision: 6,
              nextBeforeRevision: null,
              entries: [
                {
                  revision: 5,
                  operation: "Fields and rules",
                  callerReference: null,
                  recordedAtMs: null,
                  changesetBytes: 0,
                  attachmentCount: 0,
                  approvedRevisionHash: dataset.revisionSha256,
                  schema: {
                    previousRevisionHash: savedList.revisionSha256,
                    revisionHash: dataset.revisionSha256,
                  },
                },
              ],
            };
          case "historyRevision":
            return {
              kind: "history-revision",
              revision:
                input.revisionSha256 === dataset.revisionSha256 ? previousRevision : savedList,
            };
          case "prepareHistoryRestore":
            await reply.promise;
            return {
              kind: "migration-prepared",
              preparationId: id(20),
              previousRevision,
              revision: savedList,
              expected,
              expiresAtMs,
              preservesAccess: true,
              approvalDigest: "d".repeat(64),
              candidate: {
                candidateId: id(21),
                expected,
                expiresAtMs,
                approvedRevisionHash: savedList.revisionSha256,
                checkpointSha256: "e".repeat(64),
                changeSha256: "f".repeat(64),
                preview: { tables: [], firstPage: { changes: [], nextCursor: null } },
                ...(mode === "exact undo"
                  ? { restore: { revision: 4 } }
                  : { restoredField: id(6) }),
              },
            };
          case "discardMigration":
            return { kind: "migration-discarded" };
          case "approveMigration":
            return { kind: "migrated" };
        }
      });
      render(<Canvas />);
      const click = async (name: string) =>
        fireEvent.click(await screen.findByRole("button", { name }));
      await click("History");
      fireEvent.click(await screen.findByText("Fields and rules"));
      await click("Compare change");
      await click("Review reversal");
      expect(backend.dataset).toHaveBeenCalledWith(
        expect.objectContaining({ action: "prepareHistoryRestore", reviewRemovedField: true }),
      );
      const draft = () =>
        renderBare(<input data-new-record="" aria-label="Other placement draft" />);
      if (mode === "close") await click("Close history");
      if (mode === "refresh") await click("Refresh records");
      if (mode === "draft during preparation" || mode === "exact undo") draft();
      await act(async () => reply.resolve());
      if (mode === "exact undo") {
        await click("Undo change");
        expect(backend.dataset).toHaveBeenCalledWith(
          expect.objectContaining({ action: "approveMigration" }),
        );
        return;
      }
      if (mode === "draft during review") {
        await screen.findByRole("dialog", { name: "Restore Notes" });
        draft();
        await click("Restore Notes");
      }
      expect(backend.dataset).toHaveBeenCalledWith({
        action: "discardMigration",
        workspaceId: "workspace-a",
        preparationId: id(20),
      });
      expect(backend.dataset).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "approveMigration" }),
      );
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Restore Notes" })).toBeNull(),
      );
    },
  );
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

it("drops a signed-out copy when an account signs in, shows none meanwhile, and shows nothing of it if the next read fails", async () => {
  let answers = 0;
  const hear = (account: string | null, settled: boolean) =>
    act(async () =>
      hearListAccount(
        { account, expired: false, relay: null, changes: account ? 1 : 0, answer: ++answers },
        settled,
      ),
    );
  await hear(null, true);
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
    <AccountGate>
      <ConnectedTransactionalCollection
        workspaceId="workspace-a"
        datasetPath="data/dataset.json"
        tableId={id(2)}
        onError={onError}
        onFormCreated={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenScheduleSettings={vi.fn()}
      />
    </AccountGate>,
  );
  await screen.findByLabelText("Collection view state");
  await hear(null, false);
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
  // While the session changes, what a read brings is not shown.
  act(() => {
    for (const listener of copyChanged)
      listener({ workspaceId: "workspace-a", datasetId: dataset.datasetId });
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
  backend.dataset.mockRejectedValue(new Error("The other account can't read this."));
  await hear("b", true);
  await waitFor(() => expect(onError).toHaveBeenCalled());
  expect(screen.queryByLabelText("Collection view state")).toBeNull();
});

it("reads a table's automations once they open in a new home, without a failure", async () => {
  backend.dataset.mockResolvedValue({ kind: "description", dataset });
  const listeners = new Set<(event: { workspaceId: string }) => void>();
  backend.onCollectionAutomationsChanged.mockImplementation((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  backend.findDatasetCollection
    .mockRejectedValueOnce(
      new Error("DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again."),
    )
    .mockResolvedValue({ status: "found", collectionPath: "data" });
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
  await screen.findByLabelText("Collection view state");
  await waitFor(() => expect(backend.findDatasetCollection).toHaveBeenCalledOnce());
  expect(backend.listCollectionAutomations).not.toHaveBeenCalled();
  act(() => {
    for (const listener of [...listeners]) listener({ workspaceId: "workspace-a" });
  });
  await waitFor(() => expect(backend.listCollectionAutomations).toHaveBeenCalledOnce());
  expect(onError).not.toHaveBeenCalled();
});

/** A page whose "Draw winner" action was run and may have finished. */
async function loseAnAction() {
  const heard = new Set<(event: { workspaceId: string; datasetId: string }) => void>();
  backend.onCollectionRulesChanged.mockImplementation((listener) => {
    heard.add(listener);
    return () => void heard.delete(listener);
  });
  const [create] = dataset.operations,
    draw = { ...create!, operationId: id(5), name: "draw", label: "Draw winner" };
  const withAction = {
    ...dataset,
    operations: [create!, { ...draw, kind: "action" as const, fieldIds: [] }],
  };
  let described = async (): Promise<unknown> => ({ kind: "description", dataset: withAction });
  const invoked: unknown[] = [];
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe") return described();
    if (input.action === "invoke") invoked.push(input);
    throw new Error("lost");
  });
  const readAgain = () =>
    act(async () => {
      for (const listener of heard) listener({ workspaceId: "workspace-a", datasetId: id(1) });
    });
  const onNotice = vi.fn();
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      onError={vi.fn()}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
      onNotice={onNotice}
    />,
  );
  await screen.findByLabelText("Collection view state");
  act(() => page.props!.onCustomAction!(id(5)));
  fireEvent.click(screen.getByRole("button", { name: "Run action" }));
  await screen.findByText("Action not confirmed");
  return {
    withAction,
    invoked,
    onNotice,
    /** The page reads its Collection again, and this is what it finds. */
    find: async (now: () => Promise<unknown>) => {
      described = now;
      await readAgain();
    },
  };
}

it.each(["archived", "out of reach"])(
  "closes the window of an action that may have run once its Collection is %s, and says so",
  async (how) => {
    const { withAction, invoked, onNotice, find } = await loseAnAction();
    await find(
      how === "archived"
        ? async () => ({ kind: "description", dataset: { ...withAction, archived: true } })
        : async () => {
            throw new Error(
              "Error invoking remote method 'desktop:dataset': CollectionsRefusalError [collections-replaced]: Not now",
            );
          },
    );
    await waitFor(() => expect(screen.queryByLabelText("Collection view state")).toBe(null));
    expect(onNotice.mock.calls.map(([words]) => words)).toEqual([
      "This Collection closed while an action was open. If you ran the action, check the records before running it again.",
    ]);
    await find(async () => ({ kind: "description", dataset: withAction }));
    await screen.findByLabelText("Collection view state");
    // Nothing offers it under a new key before the person opens it again.
    expect(screen.queryByRole("button", { name: "Run action" })).toBe(null);
    expect(invoked).toHaveLength(1);
  },
);

it.each(["removed", "made one that only reads"])(
  "tries an action again for the account that ran it after it was %s",
  async (how) => {
    const { withAction, invoked, find } = await loseAnAction();
    const [create, draw] = withAction.operations;
    const operations = how === "removed" ? [create!] : [create!, { ...draw!, readOnly: true }];
    await find(async () => ({
      kind: "description",
      dataset: { ...withAction, revision: 2, revisionSha256: "b".repeat(64), operations },
    }));
    await waitFor(() => expect(page.props!.dataset.revision).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(invoked).toHaveLength(2));
    const { invocationId: _, ...first } = invoked[0] as { invocationId: string };
    expect(first).toHaveProperty("account");
    expect(invoked[1]).toMatchObject(first);
  },
);

it.each(["window", "canvas"] as const)(
  "reads nothing for another computer's edits while its %s is hidden, and reads once it shows again",
  async (hides) => {
    let changed!: (event: { workspaceId: string; datasetId?: string }) => void;
    backend.onCollectionCopyChanged.mockImplementation((listener) => {
      changed = listener;
      return () => undefined;
    });
    let copy = { offline: false, host: "sync.example.test" };
    backend.dataset.mockImplementation((async () => ({
      kind: "description",
      dataset,
      copy,
    })) as never);
    const describes = () =>
      backend.dataset.mock.calls.filter(([input]) => input.action === "describe").length;
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    onTestFinished(() => visibility.mockRestore());
    const [onError, unused] = [vi.fn(), vi.fn()];
    const page = (shown: boolean) => (
      <CanvasVisible.Provider value={shown}>
        <ConnectedTransactionalCollection
          workspaceId="workspace-a"
          datasetPath="data/dataset.json"
          tableId={id(2)}
          onError={onError}
          onFormCreated={unused}
          onOpenFile={unused}
          onOpenScheduleSettings={unused}
        />
      </CanvasVisible.Provider>
    );
    const view = render(page(true));
    await screen.findByLabelText("Collection view state");
    const show = (shown: boolean) => {
      if (hides === "canvas") view.rerender(page(shown));
      else {
        visibility.mockReturnValue(shown ? "visible" : "hidden");
        act(() => void document.dispatchEvent(new Event("visibilitychange")));
      }
    };
    const edit = async () => {
      act(() => changed({ workspaceId: "workspace-a", datasetId: dataset.datasetId }));
      await act(async () => undefined);
    };
    show(false);
    const before = describes();
    await edit();
    await edit();
    expect(describes()).toBe(before);
    show(true);
    await waitFor(() => expect(describes()).toBe(before + 1));

    // A page that knows its server is away still hears it come back, since changes may wait for that.
    copy = { ...copy, offline: true };
    await edit();
    show(false);
    const away = describes();
    await edit();
    expect(describes()).toBe(away + 1);
  },
);

async function setup() {
  backend.listCollections.mockResolvedValue({ collections: [] });
  backend.listWorkspaceFiles.mockResolvedValue({ files: [] });
  backend.dataset.mockImplementation(async (input) =>
    input.action === "describe"
      ? { kind: "description", dataset }
      : input.action === "invokeMany"
        ? {
            kind: "invoked-many",
            rows: input.rows.map(() => ({
              kind: "saved",
              result: { id: "created", version: 1 },
              revision: 1,
              replayed: false,
            })),
          }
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
describe("keeping the owner's changes on this computer", () => {
  const show = async (described: object) => {
    backend.readOfflineCollectionWrites.mockClear();
    backend.dataset.mockImplementation(async (input) =>
      input.action === "describe"
        ? { kind: "description", dataset, ...described }
        : { kind: "invoked", result: { id: "created", version: 1 } },
    );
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
  };
  const create = () =>
    act(async () => {
      await page.props!.invoke(
        {
          workspaceId: "workspace-a",
          datasetId: id(1),
          revision: 1,
          revisionSha256: "a".repeat(64),
          operationId: id(4),
          input: { values: {} },
          idempotencyKey: id(9),
        },
        new AbortController().signal,
      );
    });
  const sent = () =>
    backend.dataset.mock.calls.map(([input]) => input).filter(({ action }) => action === "invoke");
  const place = { kind: "server", host: "relay.example" };

  it("sends a change to a Collection on this computer only for as long as it is there", async () => {
    await show({});
    expect(page.props).toMatchObject({ onServer: false });
    expect(page.props!.onSaveChanges).toBeUndefined();
    expect(backend.readOfflineCollectionWrites).not.toHaveBeenCalled();
    await create();
    expect(sent()).toMatchObject([{ onlyHere: true }]);
  });

  it("keeps them for a Collection on a server, with or without a copy of its records", async () => {
    await show({ place });
    await waitFor(() => expect(backend.readOfflineCollectionWrites).toHaveBeenCalledOnce());
    expect(page.props).toMatchObject({ onServer: true });
    // Without a copy main can't ask the server, and a change that may have run then waits for the person.
    await expect(page.props!.onCheckChanges!([id(9)])).resolves.toMatchObject({
      serverOnline: false,
    });
    await create();
    expect(sent()[0]).not.toHaveProperty("onlyHere");
    const change = { put: [], remove: [id(9)] };
    await page.props!.onSaveChanges!(change);
    // For the account the page opened for. Without one, main keeps nothing and says so.
    expect(backend.saveOfflineCollectionWrites).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      datasetId: id(1),
      tableId: id(2),
      account: null,
      copyToken: undefined,
      change,
    });
  });

  it("sends a change for its account after the Collection stops taking changes of its kind", async () => {
    let answers = 0;
    const hear = (expired: boolean) =>
      act(async () =>
        hearListAccount(
          { account: "A", expired, relay: "relay.example", changes: 1, answer: ++answers },
          true,
        ),
      );
    await hear(false);
    await show({ place, dataset: { ...dataset, operations: [] } });
    await create();
    expect(sent()).toMatchObject([{ account: "A" }]);
    // With the session out main answers at once. A read would wait here for the next sign-in.
    await hear(true);
    await create();
    expect(sent()).toMatchObject([{ account: "A" }, { account: "A" }]);
  });

  it("still queues while offline after a change, whose answer says nothing of the copy", async () => {
    const copy = { offline: false, savedAtMs: 1, host: "relay.example" };
    await show({ place, copy });
    await create();
    expect(page.props!.copy).toEqual(copy);
    expect(page.props!.onCheckChanges).toBeDefined();
  });
});

it("shows a joined list's newer value once online after an offline copy answered the read of a saved change", async () => {
  for (const size of ["offsetHeight", "offsetWidth"] as const)
    vi.spyOn(HTMLElement.prototype, size, "get").mockReturnValue(800);
  onTestFinished(() => void vi.restoreAllMocks());
  onTestFinished(
    openCollectionChangeShell("workspace-a", {
      onError: vi.fn(),
      onSettled: vi.fn(),
      onNotice: vi.fn(),
    }),
  );
  admitCollectionChanges("workspace-a");
  page.real = true;
  const operation = (n: number, kind: "read" | "edit") => ({
    ...dataset.operations[0]!,
    operationId: id(n),
    name: kind,
    label: kind,
    kind,
    readOnly: kind === "read",
  });
  const joined = { ...dataset, operations: [operation(5, "read"), operation(6, "edit")] };
  const server = { name: "Alice", version: 1, offline: false };
  backend.dataset.mockImplementation(async (input) => {
    if (input.action === "describe") return { kind: "description", dataset: joined };
    const answer = { kind: "invoked", revision: 1, replayed: false };
    if (input.operationId === id(6)) {
      Object.assign(server, { name: input.input.values[id(3)], offline: true });
      return { ...answer, result: { id: 1, version: ++server.version } };
    }
    const { name, version } = server.offline ? { name: "Alice", version: 1 } : server;
    return {
      ...answer,
      result: { rows: [{ id: 1, version, values: { [id(3)]: name } }], nextCursor: null },
      ...(server.offline && { copy: { offline: true, savedAtMs: 5 } }),
    };
  });
  render(
    <ConnectedTransactionalCollection
      workspaceId="workspace-a"
      datasetPath="data/dataset.json"
      tableId={id(2)}
      role="member"
      onError={vi.fn()}
      onFormCreated={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenScheduleSettings={vi.fn()}
    />,
  );
  await screen.findByText("Alice");
  const grid = screen.getByRole("grid");
  const cell = () => {
    const heads = within(grid).getAllByRole("columnheader");
    const at = heads.findIndex((head) => head.textContent === "Name");
    return grid.querySelectorAll<HTMLElement>('[data-index="0"] [role="gridcell"]')[at]!;
  };
  fireEvent.click(cell());
  fireEvent.keyDown(grid, { key: "F2" });
  const input = grid.querySelector<HTMLInputElement>("[data-cell-editor] input")!;
  fireEvent.change(input, { target: { value: "Alicia" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(page.props!.copy?.offline).toBe(true));
  expect(cell().textContent).toContain("Alicia");

  // Online again, this person's agent changes the name, and main tells the page.
  Object.assign(server, { name: "Alison", version: 3, offline: false });
  const heard = { workspaceId: "workspace-a", datasetId: id(1) };
  act(() => backend.onCollectionRecordsChanged.mock.calls.forEach(([listener]) => listener(heard)));
  await waitFor(() => expect(cell().textContent).toBe("Alison"));
});

describe("connected CSV transfers", () => {
  it("saves a scoped durable report before invoking its approved create operation", async () => {
    const saved = deferred<{ path: string }>();
    backend.createWorkspaceFile.mockImplementation(() => saved.promise);
    await setup();
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await waitFor(() => expect(backend.createWorkspaceFile).toHaveBeenCalledOnce());
    expect(
      backend.dataset.mock.calls.filter(([input]) => input.action === "invokeMany"),
    ).toHaveLength(0);
    const request = backend.createWorkspaceFile.mock.calls[0]![0];
    expect(request.workspaceId).toBe("workspace-a");
    expect(request.relativePath).toMatch(/^Registrations-import-[0-9a-f-]+\.json$/);
    const report = JSON.parse(request.initialText);
    await act(async () => saved.resolve({ path: request.relativePath }));
    await waitFor(() =>
      expect(
        backend.dataset.mock.calls.filter(([input]) => input.action === "invokeMany"),
      ).toHaveLength(1),
    );
    expect(
      backend.dataset.mock.calls.find(([input]) => input.action === "invokeMany")![0],
    ).toMatchObject({
      workspaceId: "workspace-a",
      operationId: id(4),
      rows: [{ idempotencyKey: report.rows[0].idempotencyKey }],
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
  expect(onNotice.mock.calls.map(([message]) => message)).toEqual(["Collection deleted"]);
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
