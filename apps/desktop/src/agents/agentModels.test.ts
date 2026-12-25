import { describe, expect, it } from "vitest";
import { withRunModel } from "./agentModels";
import { ownFlagsProblem } from "./agentToolCatalog";

describe("agent models", () => {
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
