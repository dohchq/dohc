import { describe, expect, it } from "vitest";
import { executeCli } from "./index";

const agent = {
  connectionId: "connection",
  reportedName: "Claude",
  connectedAtMs: 0,
  lastActionAtMs: 1_000,
};

describe("share agents", () => {
  it("prints a reported name as its code points when it could move, recolor, or reorder the terminal", async () => {
    const reportedName = '\u001b[31mEvil\nOwner\u202e\u2028"\\';
    const { stdout } = await executeCli({
      argv: ["share", "agents", "share", "grant"],
      cwd: "/workspace",
      env: {},
      request: async () => ({ agents: [{ ...agent, reportedName }], nextCursor: null }),
    });
    expect(stdout).toContain(
      String.raw`reported name "\u{1b}[31mEvil\u{a}Owner\u{202e}\u{2028}\"\\"`,
    );
    expect(stdout).not.toMatch(/[\u001b\u202e\u2028]/);
    expect(stdout.split("\n")).toHaveLength(2);
  });
});
