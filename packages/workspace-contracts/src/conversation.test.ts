import { describe, expect, it } from "vitest";
import { continuesRun, sameChatDay, type RunMessage } from "./conversation";

const noon = new Date(2026, 10, 5, 12, 0).getTime();
const sam: RunMessage = {
  createdAtMs: noon,
  authorKind: "human",
  authorDisplayName: "Sam",
  authorGroup: "Sam",
  authorUserId: "account-a",
};
const later = (ms: number, changes: Partial<RunMessage> = {}): RunMessage => ({
  ...sam,
  createdAtMs: noon + ms,
  ...changes,
});

describe("a conversation's runs", () => {
  it.each<[string, RunMessage | undefined, RunMessage, boolean]>([
    ["starts with the first message", undefined, sam, false],
    ["joins the same author a minute later", sam, later(60_000), true],
    ["joins up to just under 5 minutes", sam, later(5 * 60_000 - 1), true],
    ["splits at 5 minutes", sam, later(5 * 60_000), false],
    [
      "splits two people with the same name by their accounts",
      sam,
      later(60_000, { authorUserId: "account-b" }),
      false,
    ],
    [
      "joins when one of the two names no account",
      sam,
      later(60_000, { authorUserId: undefined }),
      true,
    ],
    ["treats a null account as none", sam, later(60_000, { authorUserId: null }), true],
    [
      "joins a person renamed within one group",
      sam,
      later(60_000, { authorDisplayName: "Samuel" }),
      true,
    ],
    ["splits two groups", sam, later(60_000, { authorGroup: "Sam B" }), false],
    ["splits a person and an agent", sam, later(60_000, { authorKind: "agent" }), false],
    [
      "splits two agents that share a group by their names",
      { ...sam, authorKind: "agent", authorDisplayName: "Nova" },
      later(60_000, { authorKind: "agent", authorDisplayName: "Orbit" }),
      false,
    ],
    [
      "joins an agent's follow-up",
      { ...sam, authorKind: "agent", authorDisplayName: "Nova" },
      later(60_000, { authorKind: "agent", authorDisplayName: "Nova" }),
      true,
    ],
  ])("%s", (_case, previous, message, joins) => {
    expect(continuesRun(previous, message)).toBe(joins);
  });

  it("splits across local midnight even within 5 minutes", () => {
    const before = { ...sam, createdAtMs: new Date(2026, 10, 4, 23, 59).getTime() };
    const after = { ...sam, createdAtMs: new Date(2026, 10, 5, 0, 1).getTime() };
    expect(sameChatDay(before.createdAtMs, after.createdAtMs)).toBe(false);
    expect(continuesRun(before, after)).toBe(false);
  });
});
