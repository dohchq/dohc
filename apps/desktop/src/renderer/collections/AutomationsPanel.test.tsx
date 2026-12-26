// @vitest-environment jsdom

import { type ReactElement, type ReactNode } from "react";
import {
  act,
  cleanup,
  render as renderBare,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GetCollectionAutomationRunResult,
  ListCollectionAutomationRunsResult,
  ListServerAutomationRunsResult,
  ListCollectionAutomationsResult,
  ListAutomationGroupsResult,
  ListAutomationPeopleResult,
  ListAutomationTargetsResult,
  RetryCollectionAutomationResult,
  ScheduleHostResult,
  UndoCollectionAutomationRunResult,
  WriteCollectionAutomationsPayload,
  WriteCollectionAutomationsResult,
} from "../../ipc/bridgeContract";
import type { FieldDefinition } from "@dohc/workspace-contracts";
import { parseAutomationsFile, writeAutomationsFile } from "@dohc/workspace-contracts/automations";
import { formulaProblems } from "@dohc/automation-executor/automation-plan";
import {
  AutomationsPanel,
  resetKeptAutomationDraftsForTests,
  useCollectionAutomations,
  type AutomationFocus,
} from "./AutomationsPanel";
import { deferred } from "../../testing/deferred";
import { AutomationRuns } from "./AutomationRuns";
import type { Automation, ValidAutomationSummary } from "./automationSentence";
import type { AutomationTable } from "./automationDraft";
import { AccountGate } from "../AccountGate";
import { resetAccountNoticesForTests, useListReports } from "../accountNotices";
import { hearListAccount, resetListAccountForTests, useListAccount } from "../listAccount";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>;
}
const render = (ui: ReactElement) => renderBare(ui, { wrapper: Session });

const HASH = "a".repeat(64);
const FIELDS: FieldDefinition[] = [
  { name: "Title", type: "text" },
  { name: "Status", type: "select", options: ["Doing", "Done"] },
  { name: "Finished on", type: "date" },
  { name: "Points", type: "number" },
  { name: "Tags", type: "multi-select", options: ["urgent", "later", "home"] },
];
const stamp: Automation = {
  id: "stamp",
  name: "Stamp the finish date",
  enabled: true,
  when: {
    kind: "field-changed",
    field: "Status",
    to: { kind: "literal", value: "Done" },
    table: null,
  },
  if: null,
  do: [
    {
      kind: "set",
      values: [{ field: "Finished on", value: { kind: "formula", expression: "today()" } }],
      records: null,
      operation: null,
    },
  ],
};
const nudge: Automation = {
  ...stamp,
  id: "nudge",
  name: "Nudge the owner",
  when: { kind: "record-added", table: null },
};

function summary(
  automation: Automation,
  overrides: Partial<ValidAutomationSummary> = {},
): ValidAutomationSummary {
  return {
    valid: true,
    automationId: `collection:Tasks#${automation.id}`,
    automation,
    definitionHash: "0123456789abcdef",
    cannotRun: null,
    reach: { kind: "checked", steps: automation.do.map(() => ({ verdict: "allowed" as const })) },
    lastRun: null,
    ...overrides,
  };
}

const NOTHING_UNDONE = {
  status: "undone" as const,
  reverted: 0,
  removed: 0,
  deleted: 0,
  kept: 0,
  keptChanged: 0,
  gone: 0,
  changedSince: 0,
  missing: 0,
  irreversible: 0,
  actions: 0,
  actionsReversed: 0,
};

function read(
  automations: ValidAutomationSummary[],
  onServer?: { runs: boolean | null },
): ListCollectionAutomationsResult {
  return {
    status: "read",
    contentHash: HASH,
    automations,
    addsStay: [],
    ...(onServer ? { onServer } : {}),
  };
}

type Run = Extract<ListCollectionAutomationRunsResult, { status: "listed" }>["runs"][number];

function makeBridge(
  file: ListCollectionAutomationsResult,
  runs: Run[] = [],
  options: {
    holdsUnreadable?: boolean;
    roundTripWrites?: boolean;
    /** The server's runs; null when it has no copy of the workspace. */
    serverRuns?: Run[] | null;
  } = {},
) {
  let current = file;
  let holdsUnreadable = options.holdsUnreadable ?? false;
  const failureListeners: Array<(event: { workspaceId: string }) => void> = [];
  const changeListeners = new Set<(event: { workspaceId: string }) => void>();
  const hostListeners = new Set<(workspaceId: string) => void>();
  const written: WriteCollectionAutomationsPayload[] = [];
  const writeResults: WriteCollectionAutomationsResult[] = [];
  const bridge = {
    listCollectionAutomations: vi.fn(async () => current),
    writeCollectionAutomations: vi.fn(async (payload: WriteCollectionAutomationsPayload) => {
      written.push(payload);
      const result = writeResults.shift() ?? {
        status: "written" as const,
        contentHash: "b".repeat(64),
      };
      if (result.status === "written") {
        let automations = payload.automations;
        if (options.roundTripWrites) {
          const written = writeAutomationsFile(
            automations.map((automation) => ({ status: "valid", automation })),
          );
          if (written.status !== "ok") throw new Error("Fixture automation could not be written");
          const parsed = parseAutomationsFile(written.text);
          if (parsed.status !== "read") throw new Error("Fixture automation could not be read");
          automations = parsed.entries.map((entry) => {
            if (entry.status !== "valid")
              throw new Error("Fixture automation is invalid after writing");
            return entry.automation;
          });
        }
        current = read(automations.map((automation) => summary(automation)));
      }
      return result;
    }),
    listCollectionAutomationRuns: vi.fn(
      async (_payload?: { before?: string }): Promise<ListCollectionAutomationRunsResult> => ({
        status: "listed",
        runs,
        next: null,
      }),
    ),
    getCollectionAutomationRun: vi.fn(async (): Promise<GetCollectionAutomationRunResult> => ({
      status: "missing",
    })),
    listServerAutomationRuns: vi.fn(
      async (_payload?: { before?: string }): Promise<ListServerAutomationRunsResult> => ({
        runs: options.serverRuns ?? null,
        next: null,
      }),
    ),
    listAutomationHolds: vi.fn(async () => ({ holds: [], unreadable: holdsUnreadable })),
    resetAutomationHolds: vi.fn(async () => {
      holdsUnreadable = false;
      return { status: "reset" as const };
    }),
    revealAutomationHolds: vi.fn(async () => undefined),
    retryCollectionAutomation: vi.fn(async (): Promise<RetryCollectionAutomationResult> => ({
      status: "queued",
      press: false,
    })),
    undoCollectionAutomationRun: vi.fn(async (): Promise<UndoCollectionAutomationRunResult> => ({
      ...NOTHING_UNDONE,
      reverted: 1,
      changedSince: 1,
    })),
    confirmCollectionAutomationStep: vi.fn(async () => ({ status: "confirmed" as const })),
    listAutomationTargets: vi.fn(async (): Promise<ListAutomationTargetsResult> => ({
      collections: [
        { kind: "document", path: "Tasks", name: "Tasks", stopped: null, findStopped: null },
        { kind: "document", path: "Log", name: "Log", stopped: null, findStopped: null },
        {
          kind: "document",
          path: "Budget",
          name: "Budget",
          stopped: "ana@dohc.test cannot edit Budget.",
          findStopped: null,
        },
      ],
    })),
    getCollection: vi.fn(async ({ collectionPath }: { collectionPath: string }) => ({
      path: collectionPath,
      status: "valid",
      reasons: [],
      recordCount: 0,
      schema: {
        name: null,
        description: null,
        views: [],
        fields: collectionPath === "Log" ? [{ name: "Entry", type: "text" }] : [],
      },
    })),
    checkCollectionAutomation: vi.fn(async ({ automation }: { automation: Automation }) => {
      const written = writeAutomationsFile([{ status: "valid", automation }]);
      return {
        diagnostics: written.status === "refused" ? written.diagnostics : [],
        formulaProblems: formulaProblems(automation),
        findProblems: [] as Array<{ path: string; problem: string }>,
        cannotRun: null as string | null,
        missingFiles: [] as string[],
      };
    }),
    onWorkspaceActivity: vi.fn(
      (_listener: (event: { workspaceId?: string }) => void) => () => undefined,
    ),
    onAutomationRunsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
      failureListeners.push(listener);
      return () => undefined;
    }),
    onAutomationHoldsChanged: vi.fn(
      (_listener: (event: { workspaceId: string }) => void) => () => undefined,
    ),
    onCollectionAutomationsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    }),
    readScheduleHost: vi.fn(
      async (_payload: { workspaceId: string }): Promise<ScheduleHostResult> => ({
        kind: "this-computer",
      }),
    ),
    onScheduleHostChanged: vi.fn((listener: (workspaceId: string) => void) => {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    }),
    onCloudSessionChanged: vi.fn(() => () => undefined),
    createWorkspaceFile: vi.fn(async ({ relativePath }: { relativePath: string }) => ({
      relativePath,
    })),
    listWorkspaceSecrets: vi.fn(async () => ({ kind: "ready" as const, limit: 10, secrets: [] })),
    listAutomationGroups: vi.fn(async (): Promise<ListAutomationGroupsResult> => ({ groups: [] })),
    listAutomationPeople: vi.fn(async (): Promise<ListAutomationPeopleResult> => ({
      status: "listed",
      people: [],
    })),
  };
  vi.stubGlobal("dohcDesktop", bridge);
  const replaceFile = (next: ListCollectionAutomationsResult) => {
    current = next;
    for (const listener of failureListeners) listener({ workspaceId: "ws-1" });
  };
  const automationsChanged = (workspaceId: string) => {
    for (const listener of changeListeners) listener({ workspaceId });
  };
  const hostChanged = (workspaceId: string) => {
    for (const listener of hostListeners) listener(workspaceId);
  };
  return { bridge, written, writeResults, replaceFile, hostChanged, automationsChanged };
}

const ignoreError = () => undefined;

function Panel(props: {
  workspaceId?: string;
  table?: AutomationTable;
  onRunChangedRecords?: () => void;
  fields?: FieldDefinition[];
  focus?: AutomationFocus | null;
  onNotice?: (message: string, undo?: () => void) => void;
  onError?: (fallback: string, error: unknown, retry?: (() => void) | null) => void;
  onOpenFile?: (path: string) => void;
  onOpenScheduleSettings?: () => void;
  onOpenFields?: () => void;
  closeAsk?: number;
  onClose?: () => void;
  onStayed?: () => void;
  start?: { automation: Automation; seq: number } | null;
  onStarted?: () => void;
}) {
  // The shell passes one handler for the page's life; a new one each render would read the file again each render.
  const onError = props.onError ?? ignoreError;
  const workspaceId = props.workspaceId ?? "ws-1";
  const automations = useCollectionAutomations(workspaceId, "Tasks", onError);
  return (
    <AutomationsPanel
      workspaceId={workspaceId}
      collectionPath="Tasks"
      table={props.table}
      onRunChangedRecords={props.onRunChangedRecords}
      automations={automations}
      fields={props.fields ?? FIELDS}
      focus={props.focus ?? null}
      start={props.start ?? null}
      onStarted={props.onStarted}
      closeAsk={props.closeAsk ?? 0}
      onClose={props.onClose ?? (() => undefined)}
      onStayed={props.onStayed}
      onOpenFile={props.onOpenFile ?? (() => undefined)}
      onOpenScheduleSettings={props.onOpenScheduleSettings ?? (() => undefined)}
      onOpenFields={props.onOpenFields}
      onError={onError}
      onNotice={props.onNotice ?? (() => undefined)}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // A test that ends with a changed draft leaves it kept, as a panel does.
  resetKeptAutomationDraftsForTests();
  resetAccountNoticesForTests();
  resetListAccountForTests();
});

describe("the ⚡ panel", () => {
  it("says nothing failed while a new home's files are recorded, and reads once automations open", async () => {
    const { bridge, automationsChanged } = makeBridge(read([summary(stamp)]));
    const onError = vi.fn();
    bridge.listAutomationHolds.mockRejectedValueOnce(
      new Error("DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again."),
    );
    render(<Panel onError={onError} />);
    await waitFor(() => expect(bridge.listAutomationHolds).toHaveBeenCalledOnce());
    await act(async () => undefined);
    act(() => automationsChanged("ws-1"));
    expect(await screen.findByTestId("automation-stamp")).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
  });

  it("says an automation waits to check who can edit, and lets a person allow a held step", async () => {
    const held = summary(nudge, {
      automationId: "collection:Tasks#nudge",
      reach: {
        kind: "checked",
        steps: [
          {
            verdict: "held",
            step: "operation:invoices.edit",
            stoppedFor: "bob@dohc.test",
            fileUnread: false,
            seq: 7,
            target: "Budget",
            action: "change",
          },
        ],
      },
    });
    const { bridge } = makeBridge(
      read([
        summary(stamp, {
          reach: {
            kind: "waiting",
            reason: "dohc could not check who can edit Tasks. Try again later.",
          },
        }),
        held,
      ]),
    );
    render(<Panel />);
    expect(await screen.findByText("Waiting to check who can edit Tasks.")).toBeTruthy();
    const row = screen.getByTestId("automation-nudge");
    expect(row.textContent).toContain(
      "A step can now change Budget. It stopped before because bob@dohc.test could not.",
    );
    await userEvent.click(within(row).getByRole("button", { name: "Allow" }));
    expect(bridge.confirmCollectionAutomationStep).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      automationId: "collection:Tasks#nudge",
      definitionHash: "0123456789abcdef",
      step: "operation:invoices.edit",
      seq: 7,
      onServer: false,
    });
  });
});

describe("automation run history", () => {
  const run = (claimId: string, at: number): Run => ({
    claimId,
    state: "done",
    error: null,
    createdAtMs: at,
    updatedAtMs: at,
    trigger: { kind: null, recordId: null, by: null, sharedAuthor: null, depth: 0 },
    writes: [],
    definitionChanged: false,
    neverStarted: false,
    chainStopped: false,
    undone: false,
    undoUnfinished: false,
  });
  const top = run("latest", 3);
  const older = run("older", 2);
  const history = (refreshKey: number, onError = ignoreError, opened: string | null = null) => (
    <AutomationRuns
      workspaceId="ws-1"
      automationId="collection:Tasks#stamp"
      run={opened}
      refreshKey={refreshKey}
      onRetry={ignoreError}
      onNotice={ignoreError}
      onError={onError}
    />
  );
  const more = async () => {
    await userEvent.setup().click(await screen.findByRole("button", { name: "Older runs" }));
  };

  it.each([false, true])(
    "refreshes an older pending reversal on workspace activity (server %s)",
    async (onServer) => {
      const { bridge } = makeBridge(read([summary(stamp)]));
      const page = (before?: string) =>
        before
          ? { runs: [{ ...older, undoSettlementPending: true }], next: null }
          : { runs: [top], next: "cursor" };
      if (onServer)
        bridge.listServerAutomationRuns.mockImplementation(async (input) => page(input?.before));
      else
        bridge.listCollectionAutomationRuns.mockImplementation(async (input) => ({
          status: "listed",
          ...page(input?.before),
        }));
      bridge.getCollectionAutomationRun.mockResolvedValue({ status: "found", run: older });
      render(history(1));
      await more();
      await screen.findByText("Reversal pending");
      await act(async () =>
        bridge.onWorkspaceActivity.mock.calls.at(-1)![0]({ workspaceId: "ws-1" }),
      );
      expect(bridge.getCollectionAutomationRun).toHaveBeenCalledWith(
        expect.objectContaining({ claimId: "older", onServer }),
      );
      expect(screen.queryByText("Reversal pending")).toBeNull();
      expect(
        screen.getByTestId(onServer ? "automation-run-server-older" : "automation-run-older")
          .textContent,
      ).toContain("Nothing changed");
    },
  );

  it("keeps the older server page when a refresh finishes reading a pending run", async () => {
    const { bridge } = makeBridge(read([summary(stamp)]));
    bridge.listServerAutomationRuns.mockImplementation(async (input) =>
      input?.before === "first"
        ? { runs: [{ ...older, sharedSettlementPending: true }], next: "second" }
        : input?.before === "second"
          ? { runs: [run("last", 1)], next: null }
          : { runs: [top], next: "first" },
    );
    const pending = deferred<GetCollectionAutomationRunResult>();
    bridge.getCollectionAutomationRun.mockReturnValue(pending.promise);
    const view = render(history(1));
    await more();
    await screen.findByText("Update pending");
    view.rerender(history(2));
    await waitFor(() => expect(bridge.getCollectionAutomationRun).toHaveBeenCalledOnce());
    await more();
    await screen.findByTestId("automation-run-server-last");
    await act(async () => pending.resolve({ status: "found", run: older }));
    expect(screen.queryByText("Update pending")).toBeNull();
    expect(screen.getByTestId("automation-run-server-last")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Older runs" })).toBeNull();
  });

  it.each(["before", "after"])(
    "rechecks an older opened run when reconnecting %s the offline reply",
    async (order) => {
      const { bridge } = makeBridge(read([summary(stamp)]));
      const onError = vi.fn();
      const first = deferred<ListServerAutomationRunsResult>();
      const offline = () =>
        act(async () => first.resolve({ runs: null, next: null, offline: true }));
      bridge.listServerAutomationRuns
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ runs: [top], next: "cursor" });
      bridge.getCollectionAutomationRun
        .mockResolvedValueOnce({ status: "missing" })
        .mockResolvedValue({ status: "found", run: older });
      render(history(1, onError, "older"));
      await screen.findByText("This automation has not run on this computer yet.");
      if (order === "after") await offline();
      expect(onError).not.toHaveBeenCalled();
      const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
      try {
        HTMLElement.prototype.scrollIntoView = vi.fn();
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
        if (order === "before") await offline();
        expect(bridge.listServerAutomationRuns).toHaveBeenCalledTimes(2);
        await screen.findByTestId("automation-run-server-older");
        expect(onError).not.toHaveBeenCalled();
      } finally {
        if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
        else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    },
  );

  it("reports a missing local run when the workspace has no server copy", async () => {
    makeBridge(read([summary(stamp)]));
    const onError = vi.fn();
    render(history(1, onError, "older"));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("no longer in run history"),
        expect.any(Error),
      ),
    );
  });

  it("keeps the server rows and cursor if the next page cannot load offline", async () => {
    const { bridge } = makeBridge(read([summary(stamp)]));
    bridge.listServerAutomationRuns
      .mockResolvedValueOnce({ runs: [top], next: "first" })
      .mockResolvedValueOnce({ runs: null, next: null, offline: true })
      .mockResolvedValueOnce({ runs: [older], next: null });
    render(history(1));
    await more();
    expect(screen.getByTestId("automation-run-server-latest")).toBeTruthy();
    await more();
    await screen.findByTestId("automation-run-server-older");
  });
});

describe("the builder", () => {
  const openBuilder = async (
    user: ReturnType<typeof userEvent.setup>,
    name = "Stamp the finish date",
  ) => await user.click(await screen.findByRole("button", { name }));

  it("retries reading another Collection's fields without reopening the builder", async () => {
    const { bridge } = makeBridge(read([summary(stamp)]));
    const unavailable = new Error("Unavailable");
    bridge.getCollection.mockRejectedValueOnce(unavailable);
    const onError = vi.fn();
    const user = userEvent.setup();
    render(<Panel onError={onError} />);
    await openBuilder(user);
    await user.click(screen.getByRole("button", { name: "Add a record" }));
    const target = screen.getByRole("combobox", { name: "Step 2, Collection" });
    await user.selectOptions(target, "Log");
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        "dohc could not read the fields of Log.",
        unavailable,
        expect.any(Function),
      ),
    );
    const retry = onError.mock.calls.at(-1)![2];
    await act(async () => retry());
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Step 2, field 1" }).textContent).toContain(
        "Entry",
      ),
    );
    expect(bridge.getCollection).toHaveBeenCalledTimes(2);
  });

  it("shows each saved verdict on its own step when checks were grouped by target", async () => {
    const set = stamp.do[0]!;
    const post = { kind: "post" as const, group: "Trip", text: "Hi" };
    const mixed = {
      ...stamp,
      do: [set, post, set, post, { kind: "run-file" as const, file: "step.js", as: null }],
    };
    makeBridge(
      read([
        summary(mixed, {
          reach: {
            kind: "checked",
            steps: [
              { verdict: "stopped", reason: "Cannot post in Trip." },
              { verdict: "allowed" },
              { verdict: "allowed" },
              { verdict: "stopped", reason: "Cannot change the record." },
            ],
            byStep: [[2, 3], [0], [2, 3], [1], [2, 3]],
          },
        }),
      ]),
    );
    const user = userEvent.setup();
    const panel = (
      <Panel
        table={{
          name: "Tasks",
          tables: new Map([["Tasks", { fields: FIELDS, operations: [] }]]),
          actions: [],
        }}
      />
    );
    const view = render(panel);
    await openBuilder(user);
    const step = (at: number) => screen.getByTestId("builder-step-" + at).textContent;
    expect(step(0)).toContain("Cannot change the record.");
    expect(step(1)).toContain("Cannot post in Trip.");
    expect(step(2)).toContain("Cannot change the record.");
    expect(step(3)).not.toContain("Does not run");
    expect(step(4)).toContain("Cannot change the record.");

    await user.click(screen.getByRole("button", { name: "Move step 2 up" }));
    expect(step(0)).toContain("Cannot post in Trip.");
    view.unmount();
    render(panel);
    await screen.findByTestId("builder-step-0");
    expect(step(0)).toContain("Cannot post in Trip.");
    expect(step(1)).toContain("Cannot change the record.");
  });

  it("keeps numbers, booleans and lists typed when editing a JSON body", async () => {
    const fields = [
      { key: "count", value: { kind: "literal" as const, value: 5 } },
      { key: "ready", value: { kind: "literal" as const, value: true } },
      { key: "tags", value: { kind: "literal" as const, value: ["a", "b", 3, false, null] } },
      { key: "code", value: { kind: "literal" as const, value: "001" } },
    ];
    const request: Automation["do"][number] = {
      kind: "http",
      method: "POST",
      url: { kind: "literal", url: "https://example.com/events" },
      as: null,
      headers: [],
      secretHeaders: [],
      body: { kind: "json", fields },
    };
    const { written } = makeBridge(read([summary({ ...stamp, do: [request] })]));
    const user = userEvent.setup();
    render(<Panel />);
    await openBuilder(user);
    const value = (index: number) => "Step 1, body field " + index + " value";
    const count = screen.getByLabelText(value(1));
    await user.clear(count);
    await user.type(count, "6");
    await user.selectOptions(screen.getByLabelText(value(2)), "false");
    await user.type(screen.getByLabelText(value(3) + ", item 2"), ", c");
    const numberItem = screen.getByLabelText(value(3) + ", item 3");
    await user.clear(numberItem);
    await user.type(numberItem, "-");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Enter a number.")).toBeTruthy();
    expect(written).toEqual([]);
    await user.type(numberItem, "4.25");
    await user.selectOptions(screen.getByLabelText(value(3) + ", item 4"), "true");
    // A text field can switch to a formula and back without losing its leading zeros.
    await user.selectOptions(screen.getByLabelText(value(4) + ", kind"), "formula");
    expect(screen.getByLabelText<HTMLInputElement>(value(4)).value).toBe("001");
    await user.selectOptions(screen.getByLabelText(value(4) + ", kind"), "text");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]!.automations[0]!.do).toEqual([
      {
        ...request,
        body: {
          kind: "json",
          fields: [
            { key: "count", value: { kind: "literal", value: 6 } },
            { key: "ready", value: { kind: "literal", value: false } },
            { key: "tags", value: { kind: "literal", value: ["a", "b, c", -4.25, true, null] } },
            fields[3],
          ],
        },
      },
    ]);
  });

  it.each([
    ["-", "2.5", -2.5],
    ["5.", "25", 5.25],
  ] as const)(
    "keeps an incomplete JSON number %s in a restored draft until it can be saved",
    async (partial, rest, expected) => {
      const request: Automation["do"][number] = {
        kind: "http",
        method: "POST",
        url: { kind: "literal", url: "https://example.com/events" },
        as: null,
        headers: [],
        secretHeaders: [],
        body: { kind: "json", fields: [{ key: "count", value: { kind: "literal", value: 5 } }] },
      };
      const { written } = makeBridge(read([summary({ ...stamp, do: [request] })]));
      const user = userEvent.setup();
      const { unmount } = render(<Panel />);
      await openBuilder(user);
      const label = "Step 1, body field 1 value";
      const count = screen.getByLabelText(label);
      await user.clear(count);
      await user.type(count, partial);
      unmount();
      render(<Panel />);
      const restored = await screen.findByLabelText<HTMLInputElement>(label);
      expect(restored.value).toBe(partial);
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(screen.getByText("Enter a number.")).toBeTruthy();
      expect(written).toEqual([]);
      await user.type(restored, rest);
      await user.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(written).toHaveLength(1));
      expect(written[0]!.automations[0]!.do).toEqual([
        {
          ...request,
          body: {
            kind: "json",
            fields: [{ key: "count", value: { kind: "literal", value: expected } }],
          },
        },
      ]);
    },
  );

  it("updates the fields offered by an Add step as this Collection changes", async () => {
    makeBridge(read([summary(stamp)]));
    const user = userEvent.setup();
    const view = render(<Panel />);
    await openBuilder(user);
    await user.click(screen.getByRole("button", { name: "Add a record" }));
    const field = screen.getByRole("combobox", { name: "Step 2, field 1" });
    expect(field.textContent).not.toContain("Priority");
    view.rerender(<Panel fields={[...FIELDS, { name: "Priority", type: "number" }]} />);
    expect(field.textContent).toContain("Priority");
  });

  it("focuses the named dialog when closing with unsaved changes", async () => {
    makeBridge(read([summary(stamp)]));
    const user = userEvent.setup();
    const view = render(<Panel />);
    await openBuilder(user);
    await user.type(screen.getByRole("textbox", { name: "Name" }), "!");
    view.rerender(<Panel closeAsk={1} />);
    const dialog = await screen.findByRole("dialog", { name: "Save your changes?" });
    expect(document.activeElement).toBe(dialog);
  });

  it("keeps an existing text trigger until edited and checks new numeric input", async () => {
    const when = {
      kind: "field-changed",
      field: "Points",
      table: null,
      to: { kind: "literal", value: "001" },
    } as const;
    const { written } = makeBridge(read([summary({ ...stamp, when })]));
    const user = userEvent.setup();
    render(<Panel />);
    await openBuilder(user);
    const save = screen.getByRole("button", { name: "Save" });
    const input = screen.getByLabelText("Changes to");
    await user.clear(input);
    await user.click(save);
    expect(screen.getByText("Enter a number.")).toBeTruthy();
    await user.type(input, "abc");
    await user.click(save);
    expect(screen.getByText("Enter a number.")).toBeTruthy();
    expect(written).toEqual([]);
    await user.clear(input);
    // Retyping the same digits should now save the typed number.
    await user.type(input, "001");
    await user.click(save);
    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]!.automations[0]!.when).toEqual({
      ...when,
      to: { kind: "literal", value: 1 },
    });
  });

  it("checks invalid number triggers again after reopening a retained draft", async () => {
    const when = {
      kind: "field-changed",
      field: "Points",
      table: null,
      to: { kind: "literal", value: 12 },
    } as const;
    const { written } = makeBridge(read([summary({ ...stamp, when })]));
    const user = userEvent.setup();
    const original = render(<Panel />);
    await openBuilder(user);
    const input = screen.getByLabelText("Changes to");
    await user.clear(input);
    await user.type(input, "abc");
    original.unmount();
    render(<Panel />);
    await screen.findByDisplayValue("abc");
    const save = await screen.findByRole("button", { name: "Save" });
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    await user.click(save);
    expect(screen.getByText("Enter a number.")).toBeTruthy();
    expect(written).toEqual([]);
  });

  it("preserves the exact saved trigger when only the name changes", async () => {
    const when = {
      kind: "field-changed",
      field: "Points",
      table: null,
      to: { kind: "literal", value: "001" },
    } as const;
    const { written } = makeBridge(read([summary({ ...stamp, when })]));
    const user = userEvent.setup();
    render(<Panel />);
    await openBuilder(user);
    await user.type(screen.getByRole("textbox", { name: "Name" }), "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]!.automations[0]!.when).toEqual(when);
  });

  it("rechecks and saves the current draft after a failed check", async () => {
    const { bridge, written } = makeBridge(read([summary(stamp)]));
    const onError = vi.fn();
    const user = userEvent.setup();
    render(<Panel onError={onError} />);
    await openBuilder(user);
    const check = bridge.checkCollectionAutomation.getMockImplementation()!;
    bridge.checkCollectionAutomation.mockRejectedValue(new Error("offline"));
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.type(name, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const retry = onError.mock.calls.at(-1)![2];
    await user.type(name, " revised");
    bridge.checkCollectionAutomation.mockImplementation(check);
    await act(async () => retry());
    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]!.automations[0]!.name).toBe(stamp.name + "! revised");
  });

  it("does not save over a change someone else made while editing, and replaces it on the next Save", async () => {
    const { written, replaceFile } = makeBridge(read([summary(stamp), summary(nudge)]));
    const onError = vi.fn();
    const user = userEvent.setup();
    render(<Panel onError={onError} />);
    await openBuilder(user);
    await user.type(screen.getByRole("textbox", { name: "Name" }), "!");

    replaceFile(read([summary({ ...stamp, enabled: false }), summary(nudge)]));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        'The automation "Stamp the finish date!" changed in automations.yaml while you were editing, so dohc did not save. Save again to replace it with yours.',
        null,
      ),
    );
    expect(written).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]!.automations.map((automation) => automation.name)).toEqual([
      "Stamp the finish date!",
      "Nudge the owner",
    ]);
  });
});

describe("a list's ⚡ panel, when another account signs in", () => {
  let answers = 0;
  const signIn = (account: string | null) =>
    act(async () =>
      hearListAccount(
        { account, expired: false, relay: null, changes: ++answers, answer: answers },
        true,
      ),
    );
  const onError = vi.fn();
  /** The panel as a list's page shows it. */
  function ListPanel() {
    const reports = useListReports("ws-1", useListAccount().account, { onError });
    return (
      <Panel onError={(words, error, retry) => reports.onError(words, error, retry ?? null)} />
    );
  }
  const open = () =>
    render(
      <AccountGate>
        <ListPanel />
      </AccountGate>,
    );
  const name = () => screen.queryByRole<HTMLInputElement>("textbox", { name: "Name" })?.value;
  const rename = async (user: ReturnType<typeof userEvent.setup>, to: string) => {
    await user.click(await screen.findByRole("button", { name: "Stamp the finish date" }));
    const input = screen.getByRole("textbox", { name: "Name" });
    await user.clear(input);
    await user.type(input, to);
  };
  afterEach(() => onError.mockReset());

  it("brings back one draft from each side of a sign-out, one after the other", async () => {
    const { written } = makeBridge(read([summary(stamp), summary(nudge)]), [], {
      roundTripWrites: true,
    });
    const user = userEvent.setup();
    await signIn("A");
    open();
    await rename(user, "Secret one");
    await signIn(null);
    await rename(user, "Secret two");
    await signIn("A");
    await waitFor(() => expect(name()).toMatch(/^Secret/));
    const first = name();
    // B sees neither.
    await signIn("B");
    await screen.findByRole("button", { name: "Stamp the finish date" });
    expect(document.body.textContent).not.toContain("Secret");
    expect(name()).toBeUndefined();
    await signIn("A");
    await waitFor(() => expect(name()).toBe(first));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(written).toHaveLength(1));
    await waitFor(() => expect(name()).toBe(first === "Secret one" ? "Secret two" : "Secret one"));
  });

  it("opens a kept draft when the table takes back the name it was kept under", async () => {
    makeBridge(read([summary(stamp), summary(nudge)]));
    const user = userEvent.setup();
    const table = (name: string): AutomationTable => ({ name, tables: new Map(), actions: [] });
    const { unmount } = render(<Panel table={table("Tasks")} />);
    await rename(user, "Secret one");
    unmount();
    const { rerender } = render(<Panel table={table("Jobs")} />);
    await screen.findByRole("button", { name: "Stamp the finish date" });
    expect(name()).toBeUndefined();
    rerender(<Panel table={table("Tasks")} />);
    await waitFor(() => expect(name()).toBe("Secret one"));
  });

  it("gives a kept draft to one of two builders that open together", async () => {
    makeBridge(read([summary(stamp), summary(nudge)]));
    const user = userEvent.setup();
    await signIn("A");
    open();
    await rename(user, "Secret one");
    cleanup();
    render(
      <AccountGate>
        <ListPanel />
        <ListPanel />
      </AccountGate>,
    );
    await screen.findByRole("button", { name: "Stamp the finish date" });
    expect(name()).toBe("Secret one");
    cleanup();
    open();
    await waitFor(() => expect(name()).toBe("Secret one"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Secret one" });
    expect(name()).toBeUndefined();
  });

  it("asks which computer runs schedules only while its account has a session", async () => {
    const { bridge, hostChanged } = makeBridge(read([summary(stamp), summary(nudge)]));
    const user = userEvent.setup();
    await signIn("A");
    const session = (expired: boolean) => {
      const account = { account: "A", expired, relay: null, changes: answers, answer: ++answers };
      return act(async () => {
        hearListAccount(account, true);
        for (const [listener] of bridge.onCloudSessionChanged.mock.calls as unknown as [
          (event: object) => void,
        ][])
          listener({ phase: "ready", account });
      });
    };
    await session(true);
    open();
    await user.click(await screen.findByRole("button", { name: "Stamp the finish date" }));
    await act(async () => hostChanged("ws-1"));
    expect(bridge.readScheduleHost).not.toHaveBeenCalled();
    await session(false);
    await waitFor(() => expect(bridge.readScheduleHost).toHaveBeenCalled());
  });

  it("does nothing on a Try again of the account that left", async () => {
    const { bridge } = makeBridge(read([summary(stamp), summary(nudge)]));
    const user = userEvent.setup();
    await signIn("A");
    open();
    await rename(user, "Secret one");
    bridge.writeCollectionAutomations.mockRejectedValueOnce(new Error("no connection"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const again = onError.mock.calls.at(-1)![2] as (() => void) | null;
    const asked = bridge.writeCollectionAutomations.mock.calls.length;
    await signIn("B");
    await act(async () => again?.());
    expect(bridge.writeCollectionAutomations).toHaveBeenCalledTimes(asked);
    await signIn("A");
    await waitFor(() => expect(name()).toBe("Secret one"));
  });
});
