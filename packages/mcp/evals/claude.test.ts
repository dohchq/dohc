import { describe, expect, it } from "vitest";
import { claudeArguments } from "./claude";

describe("eval samples", () => {
  // Claude Code keeps a sample inside its workspace, and away from the person's own MCP
  // servers, only while it gets these flags. A sample that loses one runs a real agent on
  // the developer's machine without that limit.
  it("starts every sample restricted to its workspace, with only dohc's MCP server and no shell", () => {
    const args = claudeArguments({
      prompt: "Do the task.",
      model: "claude-haiku-5-5",
      mcpConfigPath: "/sample/mcp.json",
    });
    expect(args).toContain("--restricted");
    expect(args).toContain("--strict-mcp-config");
    expect(args.slice(args.indexOf("--mcp-config"), args.indexOf("--mcp-config") + 2)).toEqual([
      "--mcp-config",
      "/sample/mcp.json",
    ]);
    const tools = "Read,Glob,Grep,Edit,Write,ToolSearch,ListMcpResourcesTool,ReadMcpResourceTool";
    expect(args[args.indexOf("--tools") + 1]).toBe(tools);
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(`mcp__dohc,${tools}`);
    expect(args.join(" ")).not.toMatch(/bypassPermissions|dangerously/);
  });
});
