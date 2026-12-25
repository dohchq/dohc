// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { continuesRun } from "./chatMessages";

describe("continuesRun", () => {
  const relayPerson = { group: "", hue: null, self: false };
  const record = (id: string, authorUserId: string, createdAtMs: number): ChatMessageRecord => ({
    id,
    threadId: "dm",
    presentation: relayPerson,
    authorKind: "human",
    authorDisplayName: authorUserId,
    authorUserId,
    body: id,
    createdAtMs,
  });

  it("joins one account's messages, never two accounts' that share a presentation group", () => {
    const at = new Date(2026, 10, 15, 9).getTime();
    expect(continuesRun(record("a", "ana", at), record("b", "ana", at + 1_000))).toBe(true);
    expect(continuesRun(record("a", "ana", at), record("b", "sam", at + 1_000))).toBe(false);
  });
});
