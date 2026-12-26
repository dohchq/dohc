import { describe, expect, it, vi } from "vitest";
import {
  createAgentRunUndoActions,
  type AgentRunUndoActionDependencies,
} from "./agentRunUndoActions";

const ATTACHMENT = Symbol("attachment");
const PERSON = { kind: "human", humanId: "person-local" } as const;

function setup(options: { shareView?: unknown; current?: () => void; readOnly?: true } = {}) {
  const effects: string[] = [];
  const capture = {
    planUndoAgentRun: vi.fn(),
    undoAgentRun: vi.fn(),
  };
  const deps: AgentRunUndoActionDependencies<string> = {
    requireEngineCapture: vi.fn(async () => ({ capture })),
    assertWritable: () => {
      if (options.readOnly) throw new Error("This workspace is read-only.");
    },
    localPerson: async () => PERSON,
    localPersonId: () => "person-local",
    savedAgentName: () => undefined,
    windowShows: () => false,
    isCleanWindowSession: () => false,
    queueCloudSync: (id) => effects.push(`sync ${id}`),
    notifyRenderer: ({ workspaceId }) => effects.push(`repaint ${workspaceId}`),
    refreshPendingShare: (id) => effects.push(`pending ${id}`),
  };
  const operation = {
    workspace: { workspaceId: "ws-1", attachmentId: ATTACHMENT, shareView: options.shareView },
    assertCurrent: options.current ?? (() => undefined),
  };
  return { actions: createAgentRunUndoActions(deps), capture, effects, operation, deps };
}

const by = { door: "window", sender: "window-1" } as const;

describe("agent run undo actions", () => {
  it("refuses a shared view before the engine", async () => {
    const f = setup({ shareView: { kind: "standalone" } });
    await expect(f.actions.plan(f.operation, { agentRunId: "run-1" }, by)).rejects.toThrow(
      "Only the original workspace can plan an agent run undo.",
    );
    await expect(
      f.actions.undo(f.operation, { agentRunId: "run-1", planToken: "t" }, by),
    ).rejects.toThrow("Only the original workspace can undo an agent run.");
    expect(f.deps.requireEngineCapture).not.toHaveBeenCalled();
  });

  it("refuses an undo the workspace cannot write", async () => {
    const f = setup({ readOnly: true });
    await expect(
      f.actions.undo(f.operation, { agentRunId: "run-1", planToken: "t" }, by),
    ).rejects.toThrow("This workspace is read-only.");
    expect(f.deps.requireEngineCapture).not.toHaveBeenCalled();
  });

  it("stops a stale undo before the engine writes", async () => {
    const f = setup({
      current: () => {
        throw new Error("This workspace is no longer active.");
      },
    });
    await expect(
      f.actions.undo(f.operation, { agentRunId: "run-1", planToken: "t" }, by),
    ).rejects.toThrow("This workspace is no longer active.");
    expect(f.capture.undoAgentRun).not.toHaveBeenCalled();
    expect(f.effects).toEqual([]);
  });
});
