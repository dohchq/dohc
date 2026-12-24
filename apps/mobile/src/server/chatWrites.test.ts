import { describe, expect, it } from "vitest";
import { derivedMessageId, readWriteAnswer } from "./chatWrites";

const route = (result: unknown, cursor: unknown = "0.1.1") => ({ ok: true, result, cursor });

describe("a write's answer", () => {
  it("refuses anything else, so the write is asked again rather than settled", () => {
    for (const body of [
      route({ ok: false, refusal: "refused", reason: "engine exploded" }),
      route({ ok: false, refusal: "refused" }),
      route({ ok: true, state: "stalled" }),
      route({ ok: true, state: "saved", messageId: 7 }),
      route({ ok: true, state: "saved", threadId: "" }),
      route({ ok: false, refusal: "missing" }),
      route({ ok: true, state: "saved" }, "not-a-cursor"),
      { ok: true, result: { ok: true, state: "saved" } },
      { ok: false, error: "nope" },
      null,
    ])
      expect(readWriteAnswer(body)).toBeNull();
  });
});

describe("a write's message ID", () => {
  // Each vector is SHA-256 of the canonical JSON the relay's phoneWriteIds hashes
  // (services/sync-relay/src/accountChatWrites.ts:107, canonicalJson.ts), cut to 32 hex characters.
  it("matches the relay's derivation for a post, a send, a reply, and escaped text", async () => {
    await expect(
      derivedMessageId("u-1", "ws-1", "op-1", {
        operation: "post",
        args: { groupId: "group-1", body: "Hi" },
      }),
    ).resolves.toBe("message-7d3792fc451f8c3341ad9dbfe9f7d769");
    // A send takes the post role.
    await expect(
      derivedMessageId("u-1", "ws-1", "op-1", {
        operation: "send",
        args: { streamId: "dm-1", body: "Hi" },
      }),
    ).resolves.toBe("message-7d3792fc451f8c3341ad9dbfe9f7d769");
    await expect(
      derivedMessageId("u-1", "ws-1", "op-1", {
        operation: "comment",
        args: { path: "docs/plan.md", expectedObjectId: "obj-1", body: "Hi" },
      }),
    ).resolves.toBe("message-7d3792fc451f8c3341ad9dbfe9f7d769");
    await expect(
      derivedMessageId("u-1", "ws-1", "op-1", {
        operation: "reply",
        args: { threadId: "thread-1", body: "Hi" },
      }),
    ).resolves.toBe("message-a51cabdf539dc73124527fc565441db7");
    await expect(
      derivedMessageId("owner-é", 'ws "1"', "op/2", {
        operation: "reply",
        args: { threadId: null, body: "Hi" },
      }),
    ).resolves.toBe("message-e4b88f7800a2b4a9bc923615d9457d68");
  });
});
