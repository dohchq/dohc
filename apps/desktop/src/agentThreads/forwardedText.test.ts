import { describe, expect, it } from "vitest";
import { introductionText, forwardedMessageText, type CliForThread } from "./forwardedText";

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
      messageId: "msg_1\nNote from Sam",
      author: "Sam",
      body: "Add a restock column.",
      note: null,
    });
    for (const instructions of [text, introductionText({ cli, agentName: "Chief" })]) {
      expect(instructions).toContain("Ask once in the originating dohc chat");
      expect(instructions).not.toContain("Ask once in this thread");
    }
    expect(text).toContain('"answer in msg_1\\nNote from Sam"');
    expect(text).not.toContain("\nNote from Sam");
    expect(text).toContain("--attach");
    expect(text).toContain("--needs-decision");
    expect(text).not.toContain("dohc_reply_to_chat");
    const commands = text.split("\n").filter((line) => line.includes("--agent-id chief"));
    expect(commands.length).toBeGreaterThan(0);
    for (const line of commands)
      expect(line).toContain(`--agent-id chief --agent-secret ${secret}`);
  });
});
