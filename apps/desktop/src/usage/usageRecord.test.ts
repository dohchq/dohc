import { CLI_CAPABILITIES } from "@dohc/cli/protocol";
import { CLI_COMMANDS } from "@dohc/cli/args";
import { MCP_TOOL_CAPABILITIES } from "@dohc/mcp/tools";
import { CAPABILITIES } from "@dohc/workspace-contracts/capabilities";
import { USAGE_ACTION_IDS } from "@dohc/workspace-contracts/usage";
import { describe, expect, it } from "vitest";
import { usageRecordOperations } from "../ipc/bridgeContract";

describe("usage record bridge", () => {
  it("offers no CLI verb, MCP tool or other door for the record", () => {
    const ids = [
      "usage.read",
      "usage.clear",
      "usage.switch",
      "usage.start",
      "usage.restore",
    ] as const;
    for (const id of ids) {
      const meta = CAPABILITIES[id];
      for (const level of ["owner", "view", "comment", "edit"] as const)
        expect(meta.mcp[level]).toEqual([]);
      expect(USAGE_ACTION_IDS).not.toContain(id);
    }
    const publicCapabilityIds = Object.values(CLI_COMMANDS).flatMap((command) =>
      Object.values(command.verbs).map((verb) => verb.capabilityId),
    );
    const doors = JSON.stringify([CLI_CAPABILITIES, publicCapabilityIds, MCP_TOOL_CAPABILITIES]);
    for (const id of ids) expect(doors).not.toContain(`"${id}"`);
    expect(
      Object.values(usageRecordOperations).map((row) => [row.capabilityId, row.scope, row.guard]),
    ).toEqual(ids.map((id) => [id, "device", "trusted-sender"]));
  });
});
