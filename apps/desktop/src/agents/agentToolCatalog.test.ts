import { describe, expect, it } from "vitest";
import {
  AgentLaunch,
  AgentLaunchProfile,
  agentProfileArguments,
  launchCommand,
  launchFromCommand,
  tokenizeRunnerCommand,
} from "./agentToolCatalog";

describe("agent launch profiles", () => {
  it("uses stdin, the run's own sandbox, no Git requirement, and no persistent Codex session", () => {
    const profile = { tool: "codex", executable: "C:\\Program Files\\Codex\\codex.exe" } as const;
    expect(agentProfileArguments(profile)).toEqual([
      "exec",
      "--config",
      "approval_policy=never",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "-",
    ]);
    expect(agentProfileArguments(profile, ["--config", "x=1"])).toEqual([
      "exec",
      "--config",
      "approval_policy=never",
      "--config",
      "x=1",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "-",
    ]);
    expect(agentProfileArguments(profile, ["--config", "x=1"], true)).toEqual([
      "exec",
      "--config",
      "approval_policy=never",
      "--config",
      "x=1",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "-",
    ]);
    expect(launchCommand(profile)).toBe('"C:\\Program Files\\Codex\\codex.exe"');
    expect(AgentLaunch.parse(profile)).toEqual(profile);
  });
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
    for (const last of [
      "--settings",
      "--mcp-config",
      "--plugin-dir",
      "--add-dir",
      "--system-prompt-file",
      "--append-system-prompt-file",
      "--agents",
      "--debug-file",
    ]) {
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

describe("a typed command", () => {
  it("runs a command as typed when it starts another program, even one with the tool's name", () => {
    const current = { tool: "codex", executable: "C:\\Tools\\codex.exe" } as const;
    for (const command of [
      "C:\\work\\tools\\codex.cmd --model o3",
      "C:\\Tools\\Codex.exe",
      "C:\\Tools\\claude.exe",
      "/usr/local/bin/codex",
    ]) {
      expect(launchFromCommand(command, current)).toEqual({ command });
    }
    expect(launchFromCommand("C:\\Tools\\codex.exe exec --full-auto")).toEqual({
      command: "C:\\Tools\\codex.exe exec --full-auto",
    });
  });
});
