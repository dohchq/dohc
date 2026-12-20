import { describe, expect, it } from "vitest";
import { runsDohcMcp } from "./ownerDohcServers";

describe("runsDohcMcp", () => {
  it("finds the person's own dohc MCP entries as each tool spells them", () => {
    for (const entry of [
      { command: "C:\\Program Files\\dohc\\node.exe", args: ["C:\\dohc\\cli-bin\\dohc-mcp.mjs"] },
      { command: "/usr/local/bin/dohc-mcp", args: ["--agent-id", "terminal"] },
      { command: "dohc.cmd", args: ["mcp"] },
      { type: "local", command: ["npx", "dohc", "mcp"] },
      { command: "wrapper", env: { DOHC_AGENT_SECRET: "a".repeat(64) } },
      { type: "local", command: ["wrapper"], environment: { DOHC_AGENT_SECRET: "x" } },
      { command: "wrapper", env_vars: ["DOHC_AGENT_SECRET"] },
    ])
      expect(runsDohcMcp(entry), JSON.stringify(entry)).toBe(true);
    for (const entry of [
      { command: "gh", args: ["mcp"] },
      { command: "dohc", args: ["share", "level"] },
      { type: "http", url: "https://example.com/dohc-mcp" },
      { type: "local", command: ["docs"], environment: { DOHC_RUN_SECRET: "x" } },
      null,
      "dohc-mcp",
    ])
      expect(runsDohcMcp(entry), JSON.stringify(entry)).toBe(false);
  });
});
