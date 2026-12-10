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
import type { LiveDocumentEditOrigin } from "../workspaces/engineYDocSessionIpc";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";

// Who asks. Main builds it for each request, never from a payload: a window
// is the local person at that window, and an agent is one the socket admitted.
export type AgentRunUndoCaller<Sender> =
  | { door: "window"; sender: Sender }
  | { door: "agent"; origin: LiveDocumentEditOrigin };
// A plan writes nothing, so an agent's plan needs no origin.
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
  writeRefusal(workspaceId: string): string | null;
  localPerson(): Promise<Extract<MomentWriteAuthor, { kind: "human" }>>;
  agentAuthor(origin: LiveDocumentEditOrigin): MomentWriteAuthor;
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

// History's undo of an agent's run, as the window's dialog and an agent's CLI
// both run it. The doors keep their own admission; this owns the refusals,
// the engine call, and what follows a restore.
export function createAgentRunUndoActions<Sender>(deps: AgentRunUndoActionDependencies<Sender>) {
  // A window leaves its own editors to the undo; an agent has none.
  const hasOtherWindow =
    (workspaceId: string, by: AgentRunPlanCaller<Sender>) => () =>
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
      const refusal = deps.writeRefusal(workspaceId);
      if (refusal) throw new Error(refusal);
      const author = by.door === "window" ? await deps.localPerson() : deps.agentAuthor(by.origin);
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
      // The engine wrote, so the rest runs whether or not the caller still
      // looks at this workspace. It names the workspace, never a window.
      if (result.restored.length > 0) {
        deps.queueCloudSync(workspaceId);
        deps.notifyRenderer({ workspaceId });
        deps.refreshPendingShare(workspaceId);
      }
      return result;
    },
  };
}
