// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PlanUndoAgentRunResult,
  UndoAgentRunResult,
} from "@dohc/workspace-contracts/agent-run-undo";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { AgentRunUndoDialog, type AgentRunUndoDialogProps } from "./AgentRunUndoDialog";

const planUndoAgentRun = vi.fn();
const undoAgentRun = vi.fn();

vi.mock("../bridge", () => ({
  bridge: () => ({
    planUndoAgentRun,
    undoAgentRun,
  }),
}));

afterEach(() => {
  cleanup();
  planUndoAgentRun.mockReset();
  undoAgentRun.mockReset();
});

function renderDialog(overrides: Partial<AgentRunUndoDialogProps> = {}) {
  const props: AgentRunUndoDialogProps = {
    workspaceId: "ws-1",
    agentRunId: "run-1",
    agentName: "Rover",
    onBeforeRestore: vi.fn(async () => vi.fn()),
    onRestored: vi.fn(),
    onSuccessNotice: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  render(
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <AgentRunUndoDialog {...props} />
    </WorkspaceSessionProvider>,
  );
  return props;
}

describe("AgentRunUndoDialog", () => {
  it("shows honest copy, restorable and skipped files, DangerButton for deletions, and confirms with expectedTargets", async () => {
    const plan: PlanUndoAgentRunResult = {
      agentRunId: "run-1",
      agentName: "Rover",
      planToken: "plan-token-1",
      truncated: false,
      scannedChanges: 4,
      restorable: [
        {
          objectId: "obj-plan",
          path: "notes/plan.md",
          earliestMomentId: "m-1",
          latestMomentId: "m-2",
          momentCount: 2,
          action: "restore",
        },
        {
          objectId: "obj-check",
          path: "notes/checklist.md",
          earliestMomentId: "m-3",
          latestMomentId: "m-3",
          momentCount: 1,
          action: "delete",
        },
      ],
      skipped: [
        {
          path: "notes/budget.md",
          reason: "later-edits",
          detail: "Changed again after this agent run.",
        },
      ],
    };
    const release = vi.fn();
    const onBeforeRestore = vi.fn(async () => release);
    planUndoAgentRun.mockResolvedValueOnce(plan);
    undoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      correlationId: "restore-agent-run-1",
      truncated: false,
      restored: [
        { path: "notes/plan.md", restored: "text", restoredMomentId: "r-1" },
        { path: "notes/checklist.md", restored: "deleted", restoredMomentId: "r-2" },
      ],
      skipped: [
        {
          path: "notes/budget.md",
          reason: "later-edits",
          detail: "Changed again after this agent run.",
        },
      ],
      failed: [],
    } satisfies UndoAgentRunResult);

    const props = renderDialog({ onBeforeRestore });

    await screen.findByTestId("agent-run-undo-restorable");
    expect(screen.getByText("Undo changes from Rover")).toBeTruthy();
    expect(
      screen.getByText("Files saved while Rover was running on the active version."),
    ).toBeTruthy();
    expect(screen.getByText(/not changed here, except removed app responses/)).toBeTruthy();
    expect(screen.getByText("Restore earlier version (2 edits)")).toBeTruthy();
    expect(screen.getByText("Remove created file")).toBeTruthy();
    expect(screen.getByText("Changed again after this agent run.")).toBeTruthy();

    const confirm = screen.getByTestId("agent-run-undo-confirm");
    expect(confirm.textContent).toBe("Undo 2 files");
    expect(confirm.className).toContain("bg-danger-fill");

    fireEvent.click(confirm);
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));

    expect(onBeforeRestore).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(undoAgentRun).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      agentRunId: "run-1",
      expectedTargets: [
        {
          objectId: "obj-plan",
          path: "notes/plan.md",
          earliestMomentId: "m-1",
          latestMomentId: "m-2",
          action: "restore",
        },
        {
          objectId: "obj-check",
          path: "notes/checklist.md",
          earliestMomentId: "m-3",
          latestMomentId: "m-3",
          action: "delete",
        },
      ],
    });
    expect(props.onRestored).toHaveBeenCalledTimes(1);
    expect(props.onSuccessNotice).toHaveBeenCalledWith("Undid 2 files (1 skipped).");
  });

  it.each([
    ["Shop", "ShopcanvasRestore earlier layout"],
    ["Canvas", "CanvasRestore earlier layout"],
    ["Canvas 2", "Canvas 2Restore earlier layout"],
  ])("shows a canvas layout by the canvas's name, %s", async (title, shown) => {
    const folder = "canvas-263c3c5b-1111-4222-8333-444455556666";
    planUndoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      agentName: "Rover",
      planToken: "plan-token-1",
      truncated: false,
      scannedChanges: 1,
      restorable: [
        {
          objectId: "obj-layout",
          path: `${folder}/canvas.dohc.json`,
          earliestMomentId: "m-1",
          latestMomentId: "m-1",
          momentCount: 1,
          action: "restore",
        },
      ],
      skipped: [],
    } satisfies PlanUndoAgentRunResult);

    renderDialog({ canvasTitles: new Map([[folder, title]]) });

    const item = await screen.findByTestId("agent-run-undo-restorable-item");
    expect(item.textContent).toBe(shown);
  });

  it("reports partial per-file failures to Notices and keeps details visible in the dialog", async () => {
    planUndoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      agentName: "Rover",
      planToken: "plan-token-3",
      truncated: false,
      scannedChanges: 2,
      restorable: [
        {
          objectId: "obj-a",
          path: "notes/a.md",
          earliestMomentId: "m-1",
          latestMomentId: "m-1",
          momentCount: 1,
          action: "restore",
        },
        {
          objectId: "obj-b",
          path: "notes/b.md",
          earliestMomentId: "m-2",
          latestMomentId: "m-2",
          momentCount: 1,
          action: "restore",
        },
      ],
      skipped: [],
    } satisfies PlanUndoAgentRunResult);
    undoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      correlationId: "restore-agent-run-2",
      truncated: false,
      restored: [{ path: "notes/b.md", restored: "text", restoredMomentId: "r-b" }],
      skipped: [],
      failed: [{ path: "notes/a.md", detail: "File is open in another app." }],
    } satisfies UndoAgentRunResult);

    const props = renderDialog();
    fireEvent.click(await screen.findByTestId("agent-run-undo-confirm"));

    await screen.findByTestId("agent-run-undo-partial");
    expect(screen.getByText("File is open in another app.")).toBeTruthy();
    expect(props.onRestored).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onError).toHaveBeenCalledWith(
      "Undid 1 file, but 1 file could not be restored.",
      expect.any(Error),
      expect.any(Function),
      expect.stringContaining("agent-run-undo:"),
    );
  });

  it("offers a visible reverse path via toast undo on success and via button on partial failure", async () => {
    planUndoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      agentName: "Rover",
      planToken: "plan-token-8",
      truncated: false,
      scannedChanges: 2,
      restorable: [
        {
          objectId: "obj-a",
          path: "notes/a.md",
          earliestMomentId: "m-1",
          latestMomentId: "m-1",
          momentCount: 1,
          action: "restore",
        },
      ],
      skipped: [],
    } satisfies PlanUndoAgentRunResult);
    undoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      correlationId: "restore-agent-run-toast",
      truncated: false,
      restored: [{ path: "notes/a.md", restored: "text", restoredMomentId: "r-1" }],
      skipped: [],
      failed: [],
    } satisfies UndoAgentRunResult);

    const onUndoRestore = vi.fn();
    const props = renderDialog({ onUndoRestore });
    fireEvent.click(await screen.findByTestId("agent-run-undo-confirm"));

    await waitFor(() => expect(props.onSuccessNotice).toHaveBeenCalledTimes(1));
    const [notice, undoCb] = vi.mocked(props.onSuccessNotice).mock.calls[0]!;
    expect(notice).toBe("Undid 1 file.");
    expect(typeof undoCb).toBe("function");
    undoCb!();
    expect(onUndoRestore).toHaveBeenCalledWith("restore-agent-run-toast");
    cleanup();

    // Partial rollback: dialog stays open with an explicit reverse button for restored files.
    planUndoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      agentName: "Rover",
      planToken: "plan-token-9",
      truncated: false,
      scannedChanges: 2,
      restorable: [
        {
          objectId: "obj-a",
          path: "notes/a.md",
          earliestMomentId: "m-1",
          latestMomentId: "m-1",
          momentCount: 1,
          action: "restore",
        },
        {
          objectId: "obj-b",
          path: "notes/b.md",
          earliestMomentId: "m-2",
          latestMomentId: "m-2",
          momentCount: 1,
          action: "restore",
        },
      ],
      skipped: [],
    } satisfies PlanUndoAgentRunResult);
    undoAgentRun.mockResolvedValueOnce({
      agentRunId: "run-1",
      correlationId: "restore-agent-run-partial",
      truncated: false,
      restored: [{ path: "notes/a.md", restored: "text", restoredMomentId: "r-1" }],
      skipped: [],
      failed: [{ path: "notes/b.md", detail: "File is locked." }],
    } satisfies UndoAgentRunResult);

    const onUndoRestorePartial = vi.fn();
    renderDialog({ onUndoRestore: onUndoRestorePartial });
    fireEvent.click(await screen.findByTestId("agent-run-undo-confirm"));
    const reverseButton = await screen.findByTestId("agent-run-undo-partial-reverse");
    expect(reverseButton.textContent).toBe("Undo 1 file…");
    fireEvent.click(reverseButton);
    expect(onUndoRestorePartial).toHaveBeenCalledWith("restore-agent-run-partial");
  });
});
