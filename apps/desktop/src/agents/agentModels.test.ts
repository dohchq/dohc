import { describe, expect, it } from "vitest";
import { AGENT_MODEL_PRESETS, AgentModelId, ownModel, withRunModel } from "./agentModels";
import { agentProfileArguments, ownFlagsProblem, PROFILE_TOOLS } from "./agentToolCatalog";

const session = "0b7f9c1e-3c55-4b8e-9a51-2f0d8f3b6a10";

describe("agent models", () => {
  it("takes only one argv word that can't read as a flag", () => {
    for (const id of ["opus", "sonnet[1m]", "gpt-6.2-sol", "anthropic/claude-opus-5-5", "a:b@c+d"])
      expect(AgentModelId.safeParse(id).success).toBe(true);
    for (const id of ["", "-m", "--yolo", "two words", "a\nb", "x".repeat(201)])
      expect(AgentModelId.safeParse(id).success).toBe(false);
    for (const tool of PROFILE_TOOLS)
      for (const preset of AGENT_MODEL_PRESETS[tool])
        expect(AgentModelId.parse(preset.id)).toBe(preset.id);
  });

  it("reads the model the agent's own flags pick", () => {
    expect(ownModel("claude", ["--model", "sonnet"])).toBe("sonnet");
    expect(ownModel("claude", ["--model=opus", "--verbose"])).toBe("opus");
    expect(ownModel("claude", ["-m", "opus"])).toBeNull();
    expect(ownModel("codex", ["-m", "gpt-6.1-terra", "--model=gpt-6.2-sol"])).toBe("gpt-6.2-sol");
    expect(ownModel("opencode", ["--variant", "high"])).toBeNull();
    expect(ownModel("codex")).toBeNull();
    expect(ownModel("claude", ["--model", "--verbose"])).toBeNull();
    expect(withRunModel("claude", ["--model", "--verbose"], "opus")).toEqual([
      "--verbose",
      "--model=opus",
    ]);
  });

  it("replaces the model the person's flags set and keeps their other flags", () => {
    expect(withRunModel("claude", ["--model", "sonnet", "--verbose"], "opus")).toEqual([
      "--verbose",
      "--model=opus",
    ]);
    expect(withRunModel("codex", ["-m", "a", "--model=b", "--oss"], "gpt-6.2-sol")).toEqual([
      "--oss",
      "--model=gpt-6.2-sol",
    ]);
    // OpenCode refuses a repeated flag, so the run's flags still pass its rules.
    const opencode = withRunModel("opencode", ["-m", "openai/a", "--variant", "high"], "x/y");
    expect(opencode).toEqual(["--variant", "high", "--model=x/y"]);
    expect(ownFlagsProblem({ tool: "opencode", arguments: opencode })).toBeNull();
    expect(() => withRunModel("claude", [], "--dangerously-skip-permissions")).toThrow();
  });

  it("reaches each tool's run, a reply-only one too, without moving its session", () => {
    const claude = { tool: "claude" as const, executable: "/bin/claude" };
    const resumed = agentProfileArguments(
      claude,
      [],
      false,
      false,
      { sessionId: session, resume: true },
      "opus",
    );
    expect(resumed.slice(0, 2)).toEqual(["-p", "--model=opus"]);
    expect(resumed).toContain("--resume");
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(session);
    const readOnly = agentProfileArguments(
      { ...claude, arguments: ["--verbose"] },
      [],
      true,
      false,
      undefined,
      "haiku",
    );
    expect(readOnly).toContain("--model=haiku");
    expect(readOnly).not.toContain("--verbose");
    expect(readOnly).toContain("--restricted");

    const codex = agentProfileArguments(
      { tool: "codex", executable: "/bin/codex", arguments: ["-m", "gpt-6.1-terra"] },
      [],
      false,
      false,
      { sessionId: session, resume: true },
      "gpt-6.2-sol",
    );
    // Codex reads exec's flags before `resume`.
    expect(codex.indexOf("--model=gpt-6.2-sol")).toBeLessThan(codex.indexOf("resume"));
    expect(codex).not.toContain("gpt-6.1-terra");

    const opencode = agentProfileArguments(
      { tool: "opencode", executable: "/bin/opencode" },
      [],
      false,
      false,
      undefined,
      "openai/x",
    );
    expect(opencode.slice(0, 2)).toEqual(["run", "--model=openai/x"]);
    // Without a pick, a run is as it was.
    expect(agentProfileArguments(claude)).not.toContain("--model=opus");
  });
});
