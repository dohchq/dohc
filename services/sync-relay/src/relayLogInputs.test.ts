import { describe, expect, it, vi } from "vitest";
import { parseAuthenticatedLogOps, parseNamedShareLogOps } from "./relayLogInputs";
import { stableJsonStringify } from "./canonicalJson";
import { ACCOUNT_NAME_LOOKUP_DEADLINE_MS } from "./accountDisplayName";

it.each([false, true])(
  "bounds a hung account-name lookup and preserves the authenticated principal (named share=%s)",
  async (named) => {
    vi.useFakeTimers();
    try {
      const agent = {
        agentId: "writer",
        agentName: "Writer",
        onBehalfOf: "forged-owner",
        depth: 1,
      };
      const edit = {
        originSeq: 0,
        recordedAtMs: 1,
        opKind: "ydoc.update",
        payload: {
          authorContext: { kind: "account", accountId: "recipient", agent },
        },
      };
      const lookup = vi.fn(() => new Promise<string | null>(() => {}));
      let result: Awaited<ReturnType<typeof parseAuthenticatedLogOps>> | undefined;
      const parse = named ? parseNamedShareLogOps : parseAuthenticatedLogOps;
      const admission = parse(
        named ? [edit, { ...message("human"), originSeq: 1 }] : [edit],
        "recipient",
        lookup,
      ).then((ops) => {
        result = ops;
      });
      await vi.advanceTimersByTimeAsync(ACCOUNT_NAME_LOOKUP_DEADLINE_MS - 1);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBeDefined();
      const human = { kind: "human", humanId: "recipient", humanName: "Unnamed" };
      expect(result?.[0]?.admittedAuthorSnapshot).toEqual([
        human,
        { kind: "agent", ...agent, onBehalfOf: "recipient" },
      ]);
      if (named) expect(result?.[1]?.admittedAuthorSnapshot).toEqual([human]);
      expect(lookup).toHaveBeenCalledExactlyOnceWith("recipient");
      expect(vi.getTimerCount()).toBe(0);
      await admission;
    } finally {
      vi.useRealTimers();
    }
  },
);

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

  it.each(["agent", "automation"])("requires a bounded, well-formed %s name", async (kind) => {
    for (const name of [null, 5, {}, [], "", " ", "x".repeat(201), "\ud800"]) {
      await expect(
        parseNamedShareLogOps([message(kind, name)], "recipient", () => "Recipient"),
      ).rejects.toThrow("invalid display name");
    }
    const missing = message(kind);
    const { authorDisplayName: _name, ...payload } = missing.payload;
    await expect(
      parseNamedShareLogOps([{ ...missing, payload }], "recipient", () => "Recipient"),
    ).rejects.toThrow("invalid display name");
    const op = message(kind, "w".repeat(200));
    expect(
      (await parseNamedShareLogOps([op], "recipient", () => "Recipient"))[0]?.payloadJson,
    ).toBe(stableJsonStringify(op.payload));
  });

  it("leaves other ops and ordinary workspace chat unnamed", async () => {
    const lookup = vi.fn(() => "Recipient");
    const other = { ...message("human"), opKind: "chat.thread.create" };
    expect(
      (await parseNamedShareLogOps([other], "recipient", lookup))[0]?.admittedAuthorSnapshot,
    ).toBeUndefined();
    expect(
      (await parseAuthenticatedLogOps([message("human")], "recipient", lookup))[0]
        ?.admittedAuthorSnapshot,
    ).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
});
