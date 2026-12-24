import { describe, expect, it } from "vitest";
import { forwardedMessageText, type CliForThread } from "./forwardedText";

const cli: CliForThread = { program: '"/opt/dohc/dohc"', notes: [] };

describe("what a forwarded thread is told", () => {
  it("puts the agent's secret in each command, so the thread proves it is the agent", () => {
    const secret = "c".repeat(64);
    const text = forwardedMessageText({
      cli: { ...cli, agentSecret: (agentId) => (agentId === "chief" ? secret : "") },
      workspace: { id: "ws-1", name: "Shop" },
      agentId: "chief",
      place: { kind: "own" },
      thread: { id: "thread-1", title: "Stock" },
      author: "Sam",
      body: "Add a restock column.",
      note: null,
    });
    const commands = text.split("\n").filter((line) => line.includes("--agent-id chief"));
    expect(commands.length).toBeGreaterThan(0);
    for (const line of commands)
      expect(line).toContain(`--agent-id chief --agent-secret ${secret}`);
  });
});
