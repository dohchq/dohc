import { describe, expect, it } from "vitest";
import { PHONE_READS } from "./phoneReads";

const message = {
  id: "message-1",
  threadId: "thread-1",
  authorKind: "human",
  authorDisplayName: "Ana",
  body: "",
  createdAtMs: 1,
  attachments: [],
  needsDecision: false,
};
const thread = (messages: unknown[]) =>
  PHONE_READS.chatThread.parse({
    ok: true,
    thread: { id: "thread-1", title: "Plan", access: "read-write" },
    messages,
  });

describe("phone reads", () => {
  it("reads a message's deletion, and a malformed one as no deletion", () => {
    expect(thread([{ ...message, deletedAtMs: 5 }])).toMatchObject({
      messages: [{ deletedAtMs: 5 }],
    });
    for (const deletedAtMs of [undefined, -1, "soon"]) {
      const [read] = (thread([{ ...message, deletedAtMs }]) as { messages: object[] }).messages;
      expect(read, String(deletedAtMs)).not.toHaveProperty("deletedAtMs", expect.anything());
    }
  });

  it("reads a work link it doesn't know as one that opens nothing", () => {
    const ref = (letter: string) => letter.repeat(43);
    expect(
      PHONE_READS.workReferences.parse({
        ok: true,
        references: {
          [ref("A")]: { kind: "file", path: "docs/plan.md" },
          [ref("B")]: { kind: "collection", datasetId: "dataset-1", tableId: "table-1" },
          [ref("C")]: { kind: "app", appId: "later" },
          [ref("D")]: null,
        },
      }).references,
    ).toEqual({
      [ref("A")]: { kind: "file", path: "docs/plan.md" },
      [ref("B")]: { kind: "collection", datasetId: "dataset-1", tableId: "table-1" },
      [ref("C")]: null,
      [ref("D")]: null,
    });
    expect(() =>
      PHONE_READS.workReferences.parse({ ok: true, references: { short: null } }),
    ).toThrow();
  });
});
