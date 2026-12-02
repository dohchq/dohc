import { describe, expect, it } from "vitest";
import {
  AgentLaunch,
  AgentLaunchProfile,
  agentProfileArguments,
  launchCommand,
  launchCommandHint,
  launchFromCommand,
  ownFlagsProblem,
  supportsAgentProfile,
  tokenizeRunnerCommand,
} from "./agentToolCatalog";

describe("agent launch profiles", () => {
  it("requires Claude Code 2.1.316 or later", () => {
    for (const version of [
      null,
      "2.1.315",
      "2.1.295",
      "2.1.259",
      "2.0.999",
      "1.9.999",
      "2.1.316-beta",
      "unknown",
    ]) {
      expect(supportsAgentProfile("claude", version)).toBe(false);
    }
    for (const version of ["2.1.316", "2.1.317", "2.2.0", "3.0.0"]) {
      expect(supportsAgentProfile("claude", version)).toBe(true);
    }
    expect(supportsAgentProfile("codex", "0.155.1")).toBe(true);
    expect(supportsAgentProfile("opencode", "1.18.31")).toBe(false);
    expect(supportsAgentProfile("opencode", "1.19.5")).toBe(false);
    expect(supportsAgentProfile("opencode", "1.19.6")).toBe(true);
    expect(supportsAgentProfile("opencode", null)).toBe(false);
  });
  it("runs OpenCode as dohc's own agent, and continues an OpenCode session by its id", () => {
    const own = ["--model", "anthropic/claude-sonnet-5-5"];
    const profile: AgentLaunchProfile = {
      tool: "opencode",
      executable: "/usr/local/bin/opencode",
      arguments: own,
    };
    const session = "ses_0123456789abcdefghijABCDEF";
    const tail = ["--format", "json", "--agent", "dohc-run"];
    expect(agentProfileArguments(profile)).toEqual(["run", ...own, ...tail]);
    // A reply-only run leaves the person's own flags out.
    expect(agentProfileArguments(profile, [], true)).toEqual(["run", ...tail]);
    expect(
      agentProfileArguments(profile, [], false, false, { sessionId: session, resume: false }),
    ).toEqual(["run", ...own, ...tail]);
    expect(
      agentProfileArguments(profile, [], false, false, { sessionId: session, resume: true }),
    ).toEqual(["run", ...own, ...tail, "--session", session]);
    expect(AgentLaunch.parse(profile)).toEqual(profile);
  });
  it("lets an OpenCode agent's own flags choose only its model", () => {
    for (const flags of [
      ["--model", "openai/gpt-5"],
      ["-m", "openai/gpt-5", "--variant", "high", "--thinking"],
      ["--model=openai/gpt-5", "--variant=high"],
    ])
      expect(ownFlagsProblem({ tool: "opencode", arguments: flags })).toBeNull();
    // yargs keeps a repeated flag as a list, so a later --agent of dohc's would not win.
    for (const flags of [
      ["--agent", "build"],
      ["-m", "--agent", "build"],
      ["--model", "x", "--dangerously-skip-permissions"],
      ["--session=ses_0123456789abcdefghijABCDEF"],
      ["--format", "default"],
      ["--modelx", "y"],
    ])
      expect(ownFlagsProblem({ tool: "opencode", arguments: flags })).toBe(
        "Its flags can only be --model, --variant, and --thinking.",
      );
    expect(ownFlagsProblem({ tool: "opencode", arguments: ["--thinking", "--model"] })).toBe(
      "Its last flag needs a value after it.",
    );
    for (const flags of [
      ["--model", "a/b", "--model", "c/d"],
      ["-m", "a/b", "--model=c/d"],
    ])
      expect(ownFlagsProblem({ tool: "opencode", arguments: flags })).toBe(
        "Each of its flags can appear only once.",
      );
    expect(
      AgentLaunchProfile.safeParse({
        tool: "opencode",
        executable: "/bin/opencode",
        arguments: ["--agent", "build"],
      }).success,
    ).toBe(false);
  });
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
  it("keeps a Codex session that remembers, and resumes it by its thread id", () => {
    const profile = { tool: "codex", executable: "/usr/local/bin/codex" } as const;
    const thread = "01a21c8a-fe95-7b20-ae5b-b869bed0ee78";
    expect(
      agentProfileArguments(profile, ["--config", "x=1"], false, false, {
        sessionId: thread,
        resume: false,
      }),
    ).toEqual([
      "exec",
      "--config",
      "approval_policy=never",
      "--config",
      "x=1",
      "--skip-git-repo-check",
      "--config",
      "features.memories=false",
      "--json",
      "-",
    ]);
    expect(
      agentProfileArguments(profile, ["--config", "x=1"], false, false, {
        sessionId: thread,
        resume: true,
      }),
    ).toEqual([
      "exec",
      "--config",
      "approval_policy=never",
      "--cd",
      ".",
      "resume",
      thread,
      "--config",
      "x=1",
      "--skip-git-repo-check",
      "--config",
      "features.memories=false",
      "--json",
      "-",
    ]);
    // Codex refuses a second --cd, so a folder of the person's own stands.
    for (const own of [["-C", "/work"], ["--cd=/work"], ["-C/work"]])
      expect(
        agentProfileArguments({ ...profile, arguments: own }, [], false, false, {
          sessionId: thread,
          resume: true,
        }).filter((arg) => arg === "--cd" || arg === "-C"),
      ).toEqual(own[0] === "-C" ? ["-C"] : []);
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
  it("puts the person's own flags once, after the subcommand and before dohc's", () => {
    const run = ["--config", "mcp_servers.dohc.required=true"];
    expect(
      agentProfileArguments(
        { tool: "codex", executable: "/bin/codex", arguments: ["--model", "o3"] },
        run,
      ),
    ).toEqual([
      "exec",
      "--model",
      "o3",
      "--config=approval_policy=never",
      "--config",
      "approval_policy=never",
      ...run,
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "-",
    ]);
    const claude = agentProfileArguments(
      { tool: "claude", executable: "/bin/claude", arguments: ["--model", "opus"] },
      ["--mcp-config", "/x.json"],
    );
    expect(claude.slice(0, 5)).toEqual([
      "-p",
      "--model",
      "opus",
      "--setting-sources=user",
      "--permission-prompts",
    ]);
    expect(claude.filter((arg) => arg === "opus")).toHaveLength(1);
    expect(claude.indexOf("--model")).toBeLessThan(claude.indexOf("--mcp-config"));
  });
  it("lets a last flag that needs a value take only a repeat of what dohc sets later", () => {
    const codex = agentProfileArguments({
      tool: "codex",
      executable: "/bin/codex",
      arguments: ["--model"],
    });
    expect(codex.slice(0, 5)).toEqual([
      "exec",
      "--model",
      "--config=approval_policy=never",
      "--config",
      "approval_policy=never",
    ]);
    const claude = agentProfileArguments({
      tool: "claude",
      executable: "/bin/claude",
      arguments: ["--model"],
    });
    expect(claude.slice(0, 3)).toEqual(["-p", "--model", "--setting-sources=user"]);
    expect(claude.slice(3, 8)).toEqual([
      "--permission-prompts",
      "none",
      "--no-session-persistence",
      "--setting-sources",
      "user",
    ]);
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
  it("saves a typed command trimmed, and needs one", () => {
    expect(launchFromCommand(" node agent.mjs ")).toEqual({ command: "node agent.mjs" });
    expect(launchFromCommand("  ")).toBeNull();
    expect(AgentLaunch.safeParse({ command: "  " }).success).toBe(false);
    expect(AgentLaunch.safeParse({ command: "node agent.mjs", tool: "claude" }).success).toBe(
      false,
    );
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
  it("rejects own flags that don't start with a flag or that hold a bare --", () => {
    for (const [tool, flags] of [
      ["codex", ["resume", "--last"]],
      ["codex", ["-"]],
      ["claude", ["--"]],
      ["claude", ["--model", "opus", "--", "hi"]],
      ["codex", ["--model", "o3", "--"]],
    ] as const) {
      expect(
        AgentLaunchProfile.safeParse({ tool, executable: `/bin/${tool}`, arguments: flags })
          .success,
      ).toBe(false);
      expect(
        launchFromCommand(`/bin/${tool} ${flags.join(" ")}`, { tool, executable: `/bin/${tool}` }),
      ).toEqual({ command: `/bin/${tool} ${flags.join(" ")}` });
    }
    for (const flags of [["-c", "x=1"], ["--model", "-"], ["--full-auto"]]) {
      expect(
        AgentLaunchProfile.safeParse({ tool: "codex", executable: "/bin/codex", arguments: flags })
          .success,
      ).toBe(true);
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
  it("names the first rule the person's own flags break", () => {
    expect(ownFlagsProblem({ tool: "codex", arguments: ["resume", "--"] })).toBe(
      "The first word after the program must be a flag, such as --model.",
    );
    expect(
      ownFlagsProblem({ tool: "claude", arguments: ["--model", "opus", "--", "--settings"] }),
    ).toBe("Its flags cannot include a bare --.");
    expect(ownFlagsProblem({ tool: "claude", arguments: ["--model", "opus", "--settings"] })).toBe(
      "Its last flag needs a file or folder after it.",
    );
    expect(ownFlagsProblem({ tool: "codex", arguments: ["--model", "o3"] })).toBeNull();
    expect(ownFlagsProblem({ tool: "claude" })).toBeNull();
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
  it("shows a Windows path with single backslashes", () => {
    expect(
      launchCommand({
        tool: "claude",
        executable: "C:\\Users\\me\\.local\\bin\\claude.exe",
        arguments: ["--add-dir", "D:\\Notes\\"],
      }),
    ).toBe("C:\\Users\\me\\.local\\bin\\claude.exe --add-dir D:\\Notes\\\\");
    expect(
      launchCommand({ tool: "codex", executable: "C:\\Program Files\\Codex\\codex.exe" }),
    ).toBe('"C:\\Program Files\\Codex\\codex.exe"');
  });

  it("tokenizes quoted runner arguments and rejects an unterminated command", () => {
    expect(
      tokenizeRunnerCommand('claude -p --allowedTools "Bash(dohc chat:*)" --label "two words"'),
    ).toEqual(["claude", "-p", "--allowedTools", "Bash(dohc chat:*)", "--label", "two words"]);
    expect(() => tokenizeRunnerCommand('claude -p "unterminated')).toThrow(
      "Runner command has an unterminated double quote.",
    );
  });
});

describe("a typed command", () => {
  it("keeps the profile when the shown command is saved as it is", () => {
    const profiles: AgentLaunchProfile[] = [
      { tool: "claude", executable: "C:\\Program Files\\Claude\\claude.exe" },
      { tool: "codex", executable: "\\\\server\\tools\\codex.cmd", arguments: ["--model", "o3"] },
      {
        tool: "claude",
        executable: "/usr/local/bin/claude",
        arguments: ["--add-dir", "/my notes/"],
      },
    ];
    for (const profile of profiles) {
      expect(launchFromCommand(launchCommand(profile), profile)).toEqual(profile);
    }
  });
  it("adds the person's flags to the profile", () => {
    const claude = { tool: "claude", executable: "C:\\Tools\\claude.exe" } as const;
    expect(launchFromCommand("C:\\Tools\\claude.exe --model opus", claude)).toEqual({
      ...claude,
      arguments: ["--model", "opus"],
    });
    const codex: AgentLaunchProfile = {
      tool: "codex",
      executable: "C:\\npm\\codex.CMD",
      arguments: ["--model", "o3"],
    };
    expect(launchFromCommand('"C:\\npm\\codex.CMD" -c', codex)).toEqual({
      tool: "codex",
      executable: "C:\\npm\\codex.CMD",
      arguments: ["-c"],
    });
    expect(launchFromCommand('"C:\\npm\\codex.CMD"', codex)).toEqual({
      tool: "codex",
      executable: "C:\\npm\\codex.CMD",
    });
  });
  it("runs any other command as typed", () => {
    for (const command of [
      "claude --model opus",
      "node agent.mjs",
      "/usr/bin/claude-wrapper -p",
      "C:\\Tools\\codex.ps1",
      '"C:\\Tools\\claude.exe',
      "C:\\claude\\agent.exe",
    ]) {
      expect(launchFromCommand(` ${command} `)).toEqual({ command });
    }
    expect(launchFromCommand("  ")).toBeNull();
  });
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
  it("says what dohc adds for each kind of launch", () => {
    expect(launchCommandHint({ tool: "claude", executable: "/bin/claude" })).toBe(
      "dohc adds its reply tool. The conversation arrives through stdin. Flags you add apply only to runs you start, and can change what dohc adds.",
    );
    expect(launchCommandHint({ tool: "codex", executable: "/bin/codex" })).toBe(
      "dohc adds its reply tool and sandbox. The conversation arrives through stdin. Flags you add apply only to runs you start, and can change what dohc adds.",
    );
    expect(launchCommandHint({ tool: "opencode", executable: "/bin/opencode" })).toBe(
      "dohc adds its reply tool and permissions. The conversation arrives through stdin. Flags you add apply only to runs you start.",
    );
    expect(launchCommandHint({ command: "node agent.mjs" })).toBe(
      "dohc runs this command as typed. The conversation arrives through stdin.",
    );
    expect(launchCommandHint(null)).toBe(
      "dohc runs this command as typed. The conversation arrives through stdin.",
    );
  });
});
