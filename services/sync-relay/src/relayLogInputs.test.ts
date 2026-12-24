import { describe, expect, it, vi } from "vitest";
import { parseNamedShareLogOps } from "./relayLogInputs";
import { stableJsonStringify } from "./canonicalJson";

function message(authorKind: unknown, authorDisplayName: unknown = "Writer") {
  return {
    originSeq: 0,
    recordedAtMs: 1,
    opKind: "chat.message.append",
    payload: {
      ...(authorKind === undefined ? {} : { authorKind }),
      authorDisplayName,
      authorUserId: "recipient",
      authorOwnerDisplayName: "Forged owner",
    },
  };
}

describe("named share log author admission", () => {
  it("uses one account lookup across document edits, posts, and reactions", async () => {
    const lookup = vi
      .fn()
      .mockResolvedValueOnce("Recipient")
      .mockResolvedValue("Renamed recipient");
    const agent = {
      agentId: "document-writer",
      agentName: "Document writer",
      onBehalfOf: "owner",
      depth: 1,
    };
    const document = {
      originSeq: 0,
      recordedAtMs: 1,
      opKind: "ydoc.update",
      payload: {
        authorContext: { kind: "account", accountId: "recipient", agent },
      },
    };
    const reaction = {
      originSeq: 2,
      recordedAtMs: 3,
      opKind: "chat.reaction.set",
      payload: {
        reactionId: "reaction",
        messageId: "message",
        threadId: "thread",
        emoji: "👍",
        authorId: "recipient",
        authorKind: "agent",
        authorDisplayName: "Owner",
        state: "added",
        atMs: 3,
      },
    };
    const ops = await parseNamedShareLogOps(
      [document, { ...message("human"), originSeq: 1 }, reaction],
      "recipient",
      lookup,
    );
    const human = { kind: "human", humanId: "recipient", humanName: "Recipient" };
    expect(ops[0]?.admittedAuthorSnapshot).toEqual([
      human,
      { kind: "agent", ...agent, onBehalfOf: "recipient" },
    ]);
    expect(ops.slice(1).map((op) => op.admittedAuthorSnapshot)).toEqual([[human], [human]]);
    expect(ops[0]?.payloadJson).toBe(stableJsonStringify(document.payload));
    expect(lookup).toHaveBeenCalledExactlyOnceWith("recipient");
  });
});
