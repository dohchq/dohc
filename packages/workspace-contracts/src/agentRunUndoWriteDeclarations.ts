import {
  UndoAgentRunIpcInput,
  UndoAgentRunResult,
  UndoAgentRunSocketInput,
  UndoAgentRunSocketResult,
} from "./agentRunUndo";
import type { WriteFamily } from "./writeDeclaration";

export const AGENT_RUN_UNDO_WRITE_DECLARATIONS = {
  undoAgentRun: {
    access: "write",
    capabilityId: "history.agent.run.undo",
    ipc: {
      channel: "desktop:undo-agent-run",
      input: UndoAgentRunIpcInput,
      result: UndoAgentRunResult,
      inactiveMessage: "History stopped because this window changed workspaces.",
    },
    socket: {
      verb: "undoAgentRun",
      wait: 90_000,
      input: UndoAgentRunSocketInput,
      result: UndoAgentRunSocketResult,
      admission: {
        receivedShare: "owner",
        readOnlyWorkspace: "refuse-file",
        run: "never-a-run",
        paths: "none",
      },
    },
    cli: {
      command: ["history", "undo-agent-run"],
      summary: "Undo safe file changes saved during an agent run or restore batch.",
      operands: "<agent-run-id> <plan-token>",
      flags: [
        {
          name: "--restore-batch",
          text: "Reverse an earlier agent-run undo batch by its correlation ID.",
        },
      ],
      notes: [
        "Pass the planToken returned by `dohc history agent-run-plan <agent-run-id>` (with `--restore-batch` to reverse an undo batch).",
        "Recorded in History as an agent undo on behalf of the local owner; refused for connected agents, dohc-managed or active runs, automation chains, received shares, and read-only workspaces.",
        "Skips files with later edits, renames, path collisions, live editors, open desktop windows, Collections (except removed app responses), created drawings, or protection.",
      ],
      example: ["run-1", "plan-token"],
    },
    mcp: {
      none: "Undoing an entire agent run is kept off MCP; use desktop History or `dohc history undo-agent-run` with a reviewed plan token.",
    },
  },
} as const satisfies WriteFamily;
