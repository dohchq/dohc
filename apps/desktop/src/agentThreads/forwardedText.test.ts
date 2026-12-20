import { describe, expect, it } from "vitest";
import { forwardedMessageText, introductionText, type CliForThread } from "./forwardedText";

const cli: CliForThread = { program: '"/opt/dohc/dohc"', notes: [] };

describe("what a forwarded thread is told", () => {
  it("asks a message's thread to finish on defaults and decide only when blocked", () => {
    const text = forwardedMessageText({
      cli,
      workspace: { id: "ws-1", name: "Shop" },
      agentId: "chief",
      place: { kind: "own" },
      thread: { id: "thread-1", title: "Stock" },
      author: "Sam",
      body: "Add a restock column.",
      note: null,
    });
    expect(text).toContain("Finish the request on sensible defaults");
    expect(text).toContain("never with your own question tool");
    expect(text).toContain('Skip routine progress updates and "what next?" endings.');
    expect(text).toContain(
      "Only when blocked on a choice only the person can make, add --needs-decision",
    );
    expect(text).not.toContain("Post progress");
  });

  it("tells a newly connected thread the same", () => {
    const text = introductionText({ cli, agentName: "Chief" });
    expect(text).toContain("- Finish what they ask on sensible defaults");
    expect(text).toContain('Skip routine progress updates and "what next?" endings.');
    expect(text).toContain("never with your own question tool");
    expect(text).toContain(
      "Only when blocked on a choice only the person can make, add --needs-decision",
    );
  });
});
