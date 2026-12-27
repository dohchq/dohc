import { CAPABILITIES } from "@dohc/workspace-contracts/capabilities";
import {
  EVERY_MCP_LEVEL,
  type McpAccessLevel,
} from "@dohc/workspace-contracts/operation-declaration";
import { MCP_TOOL_CAPABILITIES, type McpToolName } from "./tools";

function deriveMcpToolLevels() {
  const levels = {} as Record<McpToolName, readonly McpAccessLevel[]>;
  for (const name of Object.keys(MCP_TOOL_CAPABILITIES) as McpToolName[]) {
    levels[name] = EVERY_MCP_LEVEL.filter((level) => {
      const offered = MCP_TOOL_CAPABILITIES[name].map((id) =>
        CAPABILITIES[id].mcp[level].includes(name),
      );
      if (offered.some((value) => value !== offered[0])) {
        throw new Error(`MCP capability ids disagree for ${name} at ${level}`);
      }
      return offered[0] === true;
    });
  }
  return levels;
}

// Validate every level at module load, before any server can advertise a tool.
export const MCP_TOOL_LEVELS = deriveMcpToolLevels();
