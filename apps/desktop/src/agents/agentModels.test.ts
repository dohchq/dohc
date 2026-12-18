import { describe, expect, it } from "vitest";
import { AGENT_MODEL_PRESETS, AgentModelId, withRunModel } from "./agentModels";
import { ownFlagsProblem, PROFILE_TOOLS } from "./agentToolCatalog";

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
});
