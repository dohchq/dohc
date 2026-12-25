import { describe, expect, it } from "vitest";
import {
  AgentLaunchProfile,
  agentProfileArguments,
  launchCommand,
  launchFromCommand,
  tokenizeRunnerCommand,
} from "./agentToolCatalog";

describe("agent launch profiles", () => {
  it("allows workspace edits and chat replies while denying unattended prompts", () => {
    const profile = { tool: "claude", executable: "/usr/local/bin/claude" } as const;
    expect(agentProfileArguments(profile)).toEqual([
      "-p",
      "--permission-prompts",
      "none",
      "--no-session-persistence",
      "--setting-sources",
      "user",
      "--allowedTools",
      "Edit(/**)",
      "mcp__dohc",
      "--disallowedTools",
      "Edit(/.dohc/**)",
      "Edit(/.codex/**)",
    ]);
    expect(agentProfileArguments(profile, [], true)).toEqual([
      "-p",
      "--permission-prompts",
      "none",
      "--no-session-persistence",
      "--setting-sources",
      "user",
      "--strict-mcp-config",
      "--restricted",
      "--disable-slash-commands",
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "mcp__dohc",
    ]);
    expect(launchCommand(profile)).toBe("/usr/local/bin/claude");
  });
  it("lets Claude Code work in its workspace's private copies, but not in what dohc keeps there", () => {
    const claude = { tool: "claude", executable: "/usr/local/bin/claude" } as const;
    // Each rule about the copies, under the flag it follows.
    const rules = (folder: string, readOnly = false) => {
      const found: Record<string, string[]> = {};
      let flag = "";
      for (const argument of agentProfileArguments(
        claude,
        ...([[], readOnly, false, undefined, undefined, false, folder] as const),
      ))
        if (argument.startsWith("--")) flag = argument;
        else if (argument.includes("(//")) (found[flag] ??= []).push(argument);
      return found;
    };
    const inCopies = "//c/Users/Sam Lee/dohc-copies/Shop-1a2b3c4d/*";
    expect(rules("C:\\Users\\Sam Lee\\dohc-copies\\Shop-1a2b3c4d")).toEqual({
      "--allowedTools": [`Read(${inCopies}/**)`, `Edit(${inCopies}/**)`],
      "--disallowedTools": [`Edit(${inCopies}/.dohc/**)`, `Edit(${inCopies}/.codex/**)`],
    });
    expect(rules("/home/sam/dohc-copies/Shop-1a2b3c4d")).toMatchObject({
      "--allowedTools": [
        "Read(//home/sam/dohc-copies/Shop-1a2b3c4d/*/**)",
        "Edit(//home/sam/dohc-copies/Shop-1a2b3c4d/*/**)",
      ],
    });
    expect(rules("/home/sam/dohc-copies/Shop-1a2b3c4d", true)).toEqual({});
  });
  it("adds command tools only to a Claude Code run that may write and has them allowed", () => {
    const claude = { tool: "claude", executable: "/usr/local/bin/claude" } as const;
    expect(agentProfileArguments(claude, [], false, true).slice(6, 12)).toEqual([
      "--allowedTools",
      "Edit(/**)",
      "mcp__dohc",
      "Bash",
      "PowerShell",
      "--disallowedTools",
    ]);
    expect(agentProfileArguments(claude, [], true, true)).toEqual(
      agentProfileArguments(claude, [], true),
    );
    const codex = { tool: "codex", executable: "/usr/local/bin/codex" } as const;
    expect(agentProfileArguments(codex, [], false, true)).toEqual(agentProfileArguments(codex));
  });
  it("leaves the person's own flags out of a reply-only run, and keeps them in the owner's", () => {
    const run = ["--config", "mcp_servers.dohc.required=true"];
    const codexFlags = [
      "--dangerously-bypass-approvals-and-sandbox",
      "--sandbox",
      "danger-full-access",
      "--enable",
      "shell_tool",
    ];
    const codex = { tool: "codex", executable: "/bin/codex", arguments: codexFlags } as const;
    expect(agentProfileArguments(codex, run, true)).toEqual(
      agentProfileArguments({ tool: "codex", executable: "/bin/codex" }, run, true),
    );
    expect(agentProfileArguments(codex, run)).toEqual([
      "exec",
      ...codexFlags,
      "--config=approval_policy=never",
      ...agentProfileArguments({ tool: "codex", executable: "/bin/codex" }, run).slice(1),
    ]);
    const claudeFlags = ["--allowedTools", "Bash", "--model", "opus"];
    const claude = { tool: "claude", executable: "/bin/claude", arguments: claudeFlags } as const;
    const mcp = ["--mcp-config", "/x.json"];
    expect(agentProfileArguments(claude, mcp, true)).toEqual(
      agentProfileArguments({ tool: "claude", executable: "/bin/claude" }, mcp, true),
    );
    expect(agentProfileArguments(claude, mcp)).toEqual([
      "-p",
      ...claudeFlags,
      "--setting-sources=user",
      ...agentProfileArguments({ tool: "claude", executable: "/bin/claude" }, mcp).slice(1),
    ]);
  });
  it("rejects unsupported tools, relative executable paths and flags with line breaks", () => {
    for (const profile of [
      { tool: "cursor", executable: "/bin/agent" },
      { tool: "codex", executable: "./codex" },
      { tool: "claude", executable: "C:\\claude\n.exe" },
      { tool: "claude", executable: "/bin/claude", arguments: ["--model\nopus"] },
      { tool: "claude", executable: "/bin/claude", arguments: [`--${"x".repeat(4095)}`] },
    ]) {
      expect(AgentLaunchProfile.safeParse(profile).success).toBe(false);
    }
  });
  it("rejects Claude Code flags that end with a flag that reads a path", () => {
    for (const last of ["--settings", "--add-dir"]) {
      expect(
        AgentLaunchProfile.safeParse({
          tool: "claude",
          executable: "/bin/claude",
          arguments: ["--model", "opus", last],
        }).success,
      ).toBe(false);
      expect(
        launchFromCommand(`/bin/claude --model opus ${last}`, {
          tool: "claude",
          executable: "/bin/claude",
        }),
      ).toEqual({ command: `/bin/claude --model opus ${last}` });
      expect(
        AgentLaunchProfile.safeParse({
          tool: "claude",
          executable: "/bin/claude",
          arguments: [last, "settings.json"],
        }).success,
      ).toBe(true);
    }
    expect(
      AgentLaunchProfile.safeParse({
        tool: "codex",
        executable: "/bin/codex",
        arguments: ["--add-dir"],
      }).success,
    ).toBe(true);
  });
  it("preserves the raw command and round-trips spaces, quotes and backslashes", () => {
    expect(launchCommand({ command: ' node "agent script.mjs" ' })).toBe('node "agent script.mjs"');
    const flags = ["--add-dir", "C:\\My Work\\", 'a\\"b', "", "D:\\"];
    for (const executable of [
      "\\\\server\\tools\\claude.exe",
      '/tools/a"b/claude',
      "C:\\Program Files\\claude.exe",
      "C:\\Tools\\claude.exe",
    ]) {
      expect(
        tokenizeRunnerCommand(launchCommand({ tool: "claude", executable, arguments: flags })),
      ).toEqual([executable, ...flags]);
    }
  });
});
