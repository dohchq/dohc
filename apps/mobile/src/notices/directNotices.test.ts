import type { DirectConversation } from "@dohc/security-contract/direct-messages";
import { describe, expect, it, vi } from "vitest";
import { presentDirectNotices } from "./directNotices";

const conv = (overrides: Partial<DirectConversation> = {}): DirectConversation => ({
  conversationId: "c-1",
  person: { personId: "u-2", name: "Sam", blocked: false },
  last: {
    seq: 4,
    messageId: "m-4",
    authorId: "u-2",
    authorName: "Sam",
    body: "Are you free?\nLet's chat.",
    createdAtMs: 1_700_000_000_000,
  },
  unread: 2,
  ...overrides,
});

describe("presentDirectNotices", () => {
  it("returns no notices from offline cache (live === false)", () => {
    expect(presentDirectNotices("u-1", [conv()], false, vi.fn())).toEqual([]);
  });

  it("derives unread non-blocked incoming DMs and invokes onOpen with conversationId, seq, and name", () => {
    const onOpen = vi.fn();
    const rows = presentDirectNotices(
      "u-1",
      [
        conv(),
        conv({ conversationId: "c-read", unread: 0 }),
        conv({
          conversationId: "c-blocked",
          person: { personId: "u-3", name: "Pat", blocked: true },
        }),
        conv({
          conversationId: "c-self",
          last: { ...conv().last, authorId: "u-1" },
        }),
      ],
      true,
      onOpen,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "direct:c-1:4",
      direct: { conversationId: "c-1", seq: 4 },
      senderKind: "person",
      senderLabel: "Sam",
      title: "Sam messaged you",
      body: "Are you free? Let's chat.",
      read: false,
      open: "open",
      dismissible: true,
    });
    rows[0]!.onOpen?.();
    expect(onOpen).toHaveBeenCalledWith("c-1", 4, "Sam");
  });
});
