import { describe, expect, it } from "vitest";
import { chatRunnerDeclaration } from "./chatRunnerDeclaration";

const launch = { command: "run-agent --secret-flag" };
const agent = (id: string, name: string, enabled = true) => ({ id, name, enabled, launch });

describe("a computer's runner declaration", () => {
  it("declares each agent dohc can start, on or off, with no command, and the others by name", () => {
    const answer = chatRunnerDeclaration({
      installId: "local:mac",
      computerLabel: "Ana's Mac",
      agents: [
        agent("default", "Claude"),
        agent("codex", "Codex", false),
        { id: "mine", name: "Mine", enabled: false, launch: undefined },
      ],
    });
    expect(answer).toEqual({
      ok: true,
      declaration: {
        installId: "local:mac",
        computerLabel: "Ana's Mac",
        runners: [
          { agentId: "default", displayName: "Claude", enabled: true },
          { agentId: "codex", displayName: "Codex", enabled: false },
        ],
        agents: [{ agentId: "mine", displayName: "Mine" }],
      },
    });
    expect(JSON.stringify(answer)).not.toContain("secret-flag");
  });
});
