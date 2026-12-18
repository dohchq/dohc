import { describe, expect, it, vi } from "vitest";
import type { UndoAgentRunResult } from "@dohc/workspace-contracts/agent-run-undo";
import {
  createAgentRunUndoActions,
  type AgentRunUndoActionDependencies,
  type AgentRunUndoCaller,
} from "./agentRunUndoActions";

const ATTACHMENT = Symbol("attachment");
const AGENT_AUTHOR = { kind: "agent", agentId: "codex", onBehalfOf: "person-local" } as const;
const PERSON = { kind: "human", humanId: "person-local" } as const;
const RESTORED: UndoAgentRunResult = {
  agentRunId: "run-1",
  correlationId: null,
  truncated: false,
  restored: [{ path: "a.md", restored: "text", restoredMomentId: "m3" }],
  skipped: [],
  failed: [],
};

function setup(
  options: { shareView?: unknown; restored?: boolean; current?: () => void; readOnly?: true } = {},
) {
  const effects: string[] = [];
  const capture = {
    planUndoAgentRun: vi.fn(async (agentRunId: string) => ({ agentRunId }) as never),
    undoAgentRun: vi.fn(async (_agentRunId: string, _author: unknown, _options: unknown) =>
      options.restored === false ? { ...RESTORED, restored: [] } : RESTORED,
    ),
  };
  const deps: AgentRunUndoActionDependencies<string> = {
    requireEngineCapture: vi.fn(async () => ({ capture })),
    assertWritable: () => {
      if (options.readOnly) throw new Error("This workspace is read-only.");
    },
    localPerson: async () => PERSON,
    localPersonId: () => "person-local",
    savedAgentName: (agentId) => (agentId === "codex" ? "Codex" : undefined),
    // Two windows show the workspace: "window-1" and "window-2".
    windowShows: (_workspaceId, except) => ["window-1", "window-2"].some((w) => w !== except),
    isCleanWindowSession: (sender, attachmentId, path) =>
      sender === "window-1" && attachmentId === ATTACHMENT && path === "clean.md",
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

const window = { door: "window", sender: "window-1" } as const;
const agent = { door: "agent", author: AGENT_AUTHOR } as const;
const doors: Array<[string, AgentRunUndoCaller<string>]> = [
  ["window", window],
  ["agent", agent],
];

describe("agent run undo actions", () => {
  it.each(doors)("refuses a shared view at the %s door before the engine", async (_name, by) => {
    const f = setup({ shareView: { kind: "standalone" } });
    await expect(f.actions.plan(f.operation, { agentRunId: "run-1" }, by)).rejects.toThrow(
      "Only the original workspace can plan an agent run undo.",
    );
    await expect(
      f.actions.undo(f.operation, { agentRunId: "run-1", planToken: "t" }, by),
    ).rejects.toThrow("Only the original workspace can undo an agent run.");
    expect(f.deps.requireEngineCapture).not.toHaveBeenCalled();
  });

  it.each(doors)("refuses an undo the workspace cannot write at the %s door", async (_name, by) => {
    const f = setup({ readOnly: true });
    await expect(
      f.actions.undo(f.operation, { agentRunId: "run-1", planToken: "t" }, by),
    ).rejects.toThrow("This workspace is read-only.");
    expect(f.deps.requireEngineCapture).not.toHaveBeenCalled();
  });

  it.each(doors)("stops a stale %s undo before the engine writes", async (_name, by) => {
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
