// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Fragment, type ReactNode } from "react";
import type { EngineMomentRecord, TimelineEntry } from "../../ipc/bridgeContract";
import { EngineHistoryView, type HistoryCollections } from "./EngineHistory";

// This suite checks what each row says and offers, not viewport measurement.
// The real virtualizer is covered by history-virtualization.spec.ts.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
    ListFooterComponent,
  }: {
    data: unknown[];
    renderItem: (props: { item: unknown; index: number }) => ReactNode;
    ListFooterComponent: ReactNode;
  }) => (
    <>
      {data.map((item, index) => (
        <Fragment key={index}>{renderItem({ item, index })}</Fragment>
      ))}
      {ListFooterComponent}
    </>
  ),
}));

afterEach(cleanup);

const BUDGET = "00000000-0000-4000-8000-000000000001";
const GUESTS = "00000000-0000-4000-8000-000000000002";
const DAY = new Date(2026, 9, 16, 12).getTime();

function file(id: string, overrides: Partial<EngineMomentRecord> = {}): TimelineEntry {
  return {
    kind: "file",
    moment: {
      id,
      versionId: "main",
      path: "notes/plan.md",
      recordedAtMs: DAY,
      operation: "write",
      origin: "local-file",
      momentOrder: 1,
      ...overrides,
    },
  };
}
const version: TimelineEntry = {
  kind: "version",
  version: {
    id: "draft",
    workspaceId: "workspace",
    kind: "named",
    name: "Draft",
    createdAtMs: DAY - 1_000,
  },
};
function change(
  revision: number,
  recordedAtMs: number | null,
  datasetId = BUDGET,
  name = "Budget",
  options: { sortAtMs?: number | null; rulesApprovedBy?: string | null } = {},
): TimelineEntry {
  // A rules change has the engine's fixed operation and a schema; only it
  // can carry the agent that approved it.
  const rules = options.rulesApprovedBy !== undefined;
  return {
    kind: "collection",
    datasetId,
    name,
    sortAtMs: options.sortAtMs !== undefined ? options.sortAtMs : (recordedAtMs ?? DAY - 5_000),
    change: {
      revision,
      operation: rules ? "Fields and rules" : "addRow",
      callerReference: null,
      recordedAtMs,
      approvedRevisionHash: "a".repeat(64),
      changesetBytes: 10,
      attachmentCount: 0,
      ...(rules
        ? {
            schema: { previousRevisionHash: "b".repeat(64), revisionHash: "a".repeat(64) },
            approvalAgent: {
              kind: "agent" as const,
              label: options.rulesApprovedBy ?? null,
              labelSource: "agent-declared" as const,
            },
          }
        : {
            automation: {
              automationId: "automations.yaml#stamp",
              depth: 1,
              name: "Stamp the date",
            },
          }),
    },
  };
}

function view(props: Partial<Parameters<typeof EngineHistoryView>[0]> = {}) {
  const calls = { open: vi.fn(), retry: vi.fn(), openHistory: vi.fn() };
  const collections: HistoryCollections = new Map([
    [
      BUDGET,
      {
        name: "Budget",
        operationLabels: new Map([["addRow", "Add row"]]),
        openHistory: calls.openHistory,
      },
    ],
    [GUESTS, { name: "Guests" }],
  ]);
  render(
    <EngineHistoryView
      entries={[]}
      hasMore={false}
      loadingMore={false}
      onLoadMore={() => {}}
      onOpenMoment={calls.open}
      collections={collections}
      onRetry={calls.retry}
      {...props}
    />,
  );
  return calls;
}

describe("History timeline rows", () => {
  it("shows the person and app credited with a change and lets you find them", () => {
    const record = change(1, DAY, GUESTS, "Guests");
    if (record.kind !== "collection") throw Error("Expected a Collection change");
    delete record.change.automation;
    record.change.by = { kind: "person", name: "You", app: "Trip planner" };
    view({ entries: [record] });
    const row = screen.getByTestId("history-collection-line");
    expect(row.textContent).toContain("You");
    expect(row.textContent).toContain("Trip planner");
    const search = screen.getByPlaceholderText("Search");
    fireEvent.change(search, { target: { value: "trip planner" } });
    expect(screen.getByTestId("history-collection-line").textContent).toContain("Guests");
    fireEvent.change(search, { target: { value: "unrelated app" } });
    expect(screen.queryByTestId("history-collection-line")).toBeNull();
  });

  it("shows files, versions and Collection changes as one list, each with its own way in", () => {
    const calls = view({ entries: [file("m-1"), version, change(4, DAY - 2_000)] });
    const rows = screen.getAllByRole("listitem").filter((row) => row.dataset.historyKey);
    expect(rows.map((row) => row.dataset.testid)).toEqual([
      "engine-moment",
      "history-version",
      "history-collection-change",
    ]);

    fireEvent.click(screen.getByTestId("engine-moment-open"));
    expect(calls.open).toHaveBeenCalledWith("m-1", "notes/plan.md");
    expect(rows[1]!.textContent).toContain("Created version Draft");
    expect(rows[1]!.querySelector("button")).toBeNull();
    const collection = screen.getByRole("button", { name: "Open Collection History for Budget" });
    expect(collection.textContent).toContain("Automation Stamp the date");
    fireEvent.click(collection);
    expect(calls.openHistory).toHaveBeenCalledOnce();
    // The Undo is in that History, so the timeline offers none.
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });
});

describe("History timeline changes", () => {
  const nova = { kind: "agent" as const, agentId: "nova", agentRunId: "run" };
  const agentEdit = (id: string, minutes: number): TimelineEntry =>
    file(id, {
      recordedAtMs: DAY - minutes * 60_000,
      agentAuthorName: "Nova",
      summary: "Updated plan.md",
      authors: [nova],
      authorPresentations: [{ group: "nova", hue: null, self: false }],
    });

  it("folds an agent's edits to one file into one row that opens the newest and lists the rest", () => {
    const calls = view({
      entries: [agentEdit("m-3", 0), agentEdit("m-2", 5), agentEdit("m-1", 9)],
    });
    expect(screen.getAllByTestId("engine-moment-open")).toHaveLength(1);
    const head = screen.getByTestId("engine-moment-open");
    expect(head.querySelector("time")?.dateTime).toBeTruthy();
    expect(head.textContent).toMatch(/plan.*Nova.*notes/);
    const toggle = screen.getByTestId("engine-moment-run-toggle");
    expect(toggle.textContent).toBe("3 changes");
    expect(toggle.getAttribute("aria-label")).toBe("3 changes");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByTestId("engine-moment-open"));
    expect(calls.open).toHaveBeenCalledWith("m-3", "notes/plan.md");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const rows = screen.getAllByTestId("engine-moment-open");
    expect(rows.map((row) => row.dataset.momentId)).toEqual(["m-3", "m-2", "m-1"]);
    fireEvent.click(rows[2]!);
    expect(calls.open).toHaveBeenLastCalledWith("m-1", "notes/plan.md");
  });
});

describe("History timeline sources", () => {
  it("names the Collections a partial page is missing, and Try again reads again", () => {
    const calls = view({
      entries: [file("m-1")],
      unavailableSources: [
        { datasetId: BUDGET },
        { datasetId: "00000000-0000-4000-8000-000000000009" },
      ],
    });
    expect(screen.getByTestId("history-sources-unavailable").textContent).toBe(
      "dohc could not load changes from Budget and 1 more.",
    );
    fireEvent.click(screen.getByTestId("history-sources-retry"));
    expect(calls.retry).toHaveBeenCalledOnce();
    expect(screen.getByTestId("engine-moment-open")).toBeTruthy();
  });

  it("groups consecutive multi-file edits from one agent run and offers Undo run when expanded", () => {
    const onUndoAgentRun = vi.fn();
    const runAuthor = (agentRunId: string) => ({
      kind: "agent" as const,
      agentId: "rover",
      onBehalfOf: "user-1",
      agentRunId,
    });
    view({
      onUndoAgentRun,
      entries: [
        file("m-4", {
          path: "notes/checklist.md",
          recordedAtMs: DAY,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-3", {
          path: "notes/budget.md",
          recordedAtMs: DAY - 60_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-2", {
          path: "notes/plan.md",
          recordedAtMs: DAY - 120_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-1", {
          path: "notes/other.md",
          recordedAtMs: DAY - 180_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-0")],
        }),
      ],
    });

    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.textContent).toContain("Rover");
    expect(toggle.textContent).toContain("Agent run");
    expect(toggle.textContent).toContain("3 files");
    expect(screen.queryByTestId("engine-moment-undo-run")).toBeNull();

    fireEvent.click(toggle);
    const undo = screen.getByTestId("engine-moment-undo-run");
    expect(undo.textContent).toContain("Undo run…");
    fireEvent.click(undo);
    expect(onUndoAgentRun).toHaveBeenCalledWith("run-1", "Rover");
  });

  it("offers Undo restore batch on expanded multi-file Undid agent run and Undid restore groups, and hides it when omitted", () => {
    const onUndoRestoreBatch = vi.fn();
    view({
      onUndoRestoreBatch,
      entries: [
        file("rev-2", {
          path: "notes/b.md",
          origin: "restore",
          correlationId: "reverse-agent-run-undo-batch-1",
          recordedAtMs: DAY,
        }),
        file("rev-1", {
          path: "notes/a.md",
          origin: "restore",
          correlationId: "reverse-agent-run-undo-batch-1",
          recordedAtMs: DAY - 500,
        }),
        file("undo-2", {
          path: "notes/b.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY - 5_000,
        }),
        file("undo-1", {
          path: "notes/a.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY - 5_500,
        }),
      ],
    });
    const toggles = screen.getAllByTestId("engine-moment-group-toggle");
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!.textContent).toContain("Undid restore");
    expect(toggles[1]!.textContent).toContain("Undid agent run");

    fireEvent.click(toggles[0]!);
    fireEvent.click(screen.getByTestId("engine-moment-undo-restore-batch"));
    expect(onUndoRestoreBatch).toHaveBeenCalledWith("reverse-agent-run-undo-batch-1");

    fireEvent.click(toggles[1]!);
    const reverseButtons = screen.getAllByTestId("engine-moment-undo-restore-batch");
    fireEvent.click(reverseButtons[1]!);
    expect(onUndoRestoreBatch).toHaveBeenLastCalledWith("restore-agent-run-batch-1");
    cleanup();

    // Omitting onUndoRestoreBatch (e.g. received share) hides the button.
    view({
      entries: [
        file("undo-2", {
          path: "notes/b.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY,
        }),
        file("undo-1", {
          path: "notes/a.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY - 500,
        }),
      ],
    });
    fireEvent.click(screen.getByTestId("engine-moment-group-toggle"));
    expect(screen.queryByTestId("engine-moment-undo-restore-batch")).toBeNull();
  });
});
