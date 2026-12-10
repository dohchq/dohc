import { shownAgentName } from "@dohc/workspace-contracts/actor-presentation";
import type {
  AgentRunUndoKind,
  PlanUndoAgentRunInput,
  PlanUndoAgentRunResult,
  UndoAgentRunResult,
  UndoAgentRunTarget,
} from "@dohc/workspace-contracts/agent-run-undo";
import type { MomentAuthor, MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";

// Who asks, built by the door and never from a payload: a window is the local
// person at that window, and an agent writes as the author the socket admitted.
export type AgentRunUndoCaller<Sender> =
  | { door: "window"; sender: Sender }
  | { door: "agent"; author: MomentWriteAuthor };
// A plan writes nothing, so an agent's plan needs no author.
export type AgentRunPlanCaller<Sender> = { door: "window"; sender: Sender } | { door: "agent" };

type UndoOperation = {
  workspace: { workspaceId: string; attachmentId: symbol; shareView?: unknown };
  assertCurrent(): void;
};

export type UndoAgentRunInput = { agentRunId: string; kind?: AgentRunUndoKind } & (
  | { expectedTargets: readonly UndoAgentRunTarget[]; reviewPaths?: readonly string[] }
  | { planToken: string }
);

export interface AgentRunUndoActionDependencies<Sender> {
  requireEngineCapture(
    workspaceId: string,
    feature: "History",
  ): Promise<{ capture: Pick<WorkspaceEngineCapture, "planUndoAgentRun" | "undoAgentRun"> }>;
  assertWritable(workspaceId: string): void;
  localPerson(): Promise<Extract<MomentWriteAuthor, { kind: "human" }>>;
  localPersonId(): string;
  savedAgentName(agentId: string): string | undefined;
  // Whether a live window shows the workspace, not counting `except`.
  windowShows(workspaceId: string, except?: Sender): boolean;
  isCleanWindowSession(sender: Sender, attachmentId: symbol, path: string): boolean;
  queueCloudSync(workspaceId: string): void;
  notifyRenderer(target: { workspaceId: string }): void;
  refreshPendingShare(workspaceId: string): void;
}

export type AgentRunUndoActions<Sender> = ReturnType<typeof createAgentRunUndoActions<Sender>>;

// History's undo of an agent's run for the window and agents alike: the refusals,
// the engine call, and what follows a restore. Each door keeps its admission.
export function createAgentRunUndoActions<Sender>(deps: AgentRunUndoActionDependencies<Sender>) {
  // A window leaves its own editors to the undo; an agent has none.
  const hasOtherWindow = (workspaceId: string, by: AgentRunPlanCaller<Sender>) => () =>
    deps.windowShows(workspaceId, by.door === "window" ? by.sender : undefined);
  const agentName = (author: Extract<MomentAuthor, { kind: "agent" }>) =>
    shownAgentName(author.agentName) ??
    (author.onBehalfOf === deps.localPersonId() && author.agentId !== "dohc-mcp"
      ? (deps.savedAgentName(author.agentId) ?? author.agentId)
      : "Agent");

  return {
    async plan(
      operation: UndoOperation,
      input: PlanUndoAgentRunInput,
      by: AgentRunPlanCaller<Sender>,
    ): Promise<PlanUndoAgentRunResult> {
      const { workspaceId, attachmentId } = operation.workspace;
      if (shareViewIsPresent(operation.workspace.shareView))
        throw new Error("Only the original workspace can plan an agent run undo.");
      const { capture } = await deps.requireEngineCapture(workspaceId, "History");
      operation.assertCurrent();
      return capture.planUndoAgentRun(input.agentRunId, {
        ...(input.kind ? { kind: input.kind } : {}),
        hasOtherWindow: hasOtherWindow(workspaceId, by),
        ...(by.door === "window"
          ? {
              isClosableLiveSession: (path: string) =>
                deps.isCleanWindowSession(by.sender, attachmentId, path),
            }
          : {}),
        resolveAgentName: agentName,
      });
    },

    async undo(
      operation: UndoOperation,
      input: UndoAgentRunInput,
      by: AgentRunUndoCaller<Sender>,
    ): Promise<UndoAgentRunResult> {
      const { workspaceId } = operation.workspace;
      if (shareViewIsPresent(operation.workspace.shareView))
        throw new Error("Only the original workspace can undo an agent run.");
      deps.assertWritable(workspaceId);
      const author = by.door === "window" ? await deps.localPerson() : by.author;
      operation.assertCurrent();
      const { capture } = await deps.requireEngineCapture(workspaceId, "History");
      operation.assertCurrent();
      const result = await capture.undoAgentRun(input.agentRunId, author, {
        ...(input.kind ? { kind: input.kind } : {}),
        hasOtherWindow: hasOtherWindow(workspaceId, by),
        ...("planToken" in input
          ? { expectedPlanToken: input.planToken }
          : {
              expectedTargets: input.expectedTargets,
              ...(input.reviewPaths ? { reviewPaths: input.reviewPaths } : {}),
            }),
      });
      // The engine wrote, so this runs even if the caller has moved on.
      if (result.restored.length > 0) {
        deps.queueCloudSync(workspaceId);
        deps.notifyRenderer({ workspaceId });
        deps.refreshPendingShare(workspaceId);
      }
      return result;
    },
  };
}
