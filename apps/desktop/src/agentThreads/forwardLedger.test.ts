import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import {
  ForwardLedgerUnreadableError,
  createForwardLedger,
  type ForwardRow,
} from "./forwardLedger";

const row: ForwardRow = {
  workspaceId: "ws-1",
  agentId: "chief",
  chatThreadId: "thread-a",
  toolThreadId: "t3-1",
  messageId: "m1",
  afterOrder: 3,
  forwardedAtMs: 1_000,
  runId: "run-1",
  reminder: { state: "none" },
};

describe("the ledger of forwarded messages", () => {
  it("refuses a file it cannot read as rows, and leaves the file as it is", async () => {
    const file = join(
      await createTestScratch("dohc-forward-ledger-"),
      "state",
      "agent-thread-forwards.json",
    );
    const ledger = createForwardLedger(file);
    await ledger.put(row);
    for (const damaged of [
      "{ not json",
      JSON.stringify([{ ...row, reminder: { state: "twice" } }]),
    ]) {
      await writeFile(file, damaged);

      await expect(ledger.list()).rejects.toBeInstanceOf(ForwardLedgerUnreadableError);
      await expect(ledger.put(row)).rejects.toBeInstanceOf(ForwardLedgerUnreadableError);
      expect(await readFile(file, "utf8")).toBe(damaged);
    }
  });
});
