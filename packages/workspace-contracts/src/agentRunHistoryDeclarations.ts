import { PlanUndoAgentRunInput, PlanUndoAgentRunResult } from "./agentRunUndo";
import type { OperationFamily } from "./operationDeclaration";

export const AGENT_RUN_HISTORY_DECLARATIONS = {
  planUndoAgentRun: {
    access: "read",
    admission: { receivedShare: "owner", readOnlyWorkspace: "handler-decides" },
    capabilityId: "history.agent.run.plan",
    input: PlanUndoAgentRunInput,
    result: PlanUndoAgentRunResult,
    ipc: {
      channel: "desktop:plan-undo-agent-run",
      inactiveMessage: "History stopped because this window changed workspaces.",
    },
    cli: {
      verb: "planUndoAgentRun",
      command: ["history", "agent-run-plan"],
      summary: "List which files saved during an agent run or restore batch can be safely undone.",
      operands: "<agent-run-id>",
      flags: [
        {
          name: "--restore-batch",
          text: "Plan reversing an earlier agent-run undo batch by its correlation ID.",
        },
      ],
      unavailable: "Agent run undo planning is unavailable.",
      example: ["run-1"],
    },
    mcp: {
      tool: "dohc_plan_agent_run_undo",
      levels: ["owner"],
      group: "versions-and-history",
      notShared:
        "Only the original workspace plans an agent run undo. Shared profiles do not offer this read.",
      description:
        'Inspect which files saved during one agent run (or one agent-run undo batch when kind is "restore-batch") can be safely restored to before it, and which files would be skipped because of later edits, renames, path collisions, live editing, or protection.',
    },
  },
} as const satisfies OperationFamily;
