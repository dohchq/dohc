import { expect, it } from "vitest";
import { PhoneWakeChanges } from "@dohc/workspace-contracts/chat-wakes";
import { phoneWakeChanges } from "./chatWakes";

// The phone checks these answers by hand, so the app doesn't carry zod. These hold the hand checks to the contract's.
it("takes the agents running now only as the contract has them, and an answer without them", () => {
  const run = {
    runId: "r-1",
    threadId: "t-1",
    messageId: "m-1",
    agentId: "nova",
    agentName: "Nova",
    leaseMs: 30_000,
  };
  const digest = "a".repeat(32);
  const answer = (runs: unknown) => ({ ok: true, cursor: "7", threads: ["t-1"], runs });
  const taken = [
    answer({ digest, active: [] }),
    answer({ digest, active: [run, { ...run, runId: "r-2", leaseMs: 1 }] }),
    { ok: true, cursor: "7", replace: true, runs: { digest, active: [run] } },
    { ok: true, cursor: "7", threads: [] },
  ];
  const refused = [
    answer(null),
    answer({ digest: "a", active: [] }),
    answer({ digest }),
    answer({ digest, active: [], more: true }),
    ...[
      { leaseMs: 0 },
      { leaseMs: 30_001 },
      { leaseMs: 1.5 },
      { agentId: "p-nova" },
      { agentId: "Nova" },
      { agentName: "" },
      { threadId: undefined },
      { startedAtMs: 1 },
    ].map((fields) => answer({ digest, active: [{ ...run, ...fields }] })),
  ];
  for (const body of taken) {
    expect(PhoneWakeChanges.safeParse(body).success, JSON.stringify(body)).toBe(true);
    const { ok: _ok, ...rest } = body;
    expect(phoneWakeChanges(body)).toEqual(rest);
  }
  for (const body of refused) {
    expect(PhoneWakeChanges.safeParse(body).success, JSON.stringify(body)).toBe(false);
    expect(phoneWakeChanges(body), JSON.stringify(body)).toBeNull();
  }
});
