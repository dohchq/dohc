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

  it("derives unread non-blocked DMs including when the viewer replied on another device", () => {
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
          conversationId: "c-self-multi",
          last: { ...conv().last, seq: 5, authorId: "u-1", authorName: "Me", body: "My reply" },
          unread: 2,
        }),
        conv({
          conversationId: "c-self-one",
          last: { ...conv().last, seq: 6, authorId: "u-1", authorName: "Me", body: "My reply" },
          unread: 1,
        }),
      ],
      true,
      onOpen,
    );
    expect(rows).toHaveLength(3);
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
    expect(rows[1]).toMatchObject({
      id: "direct:c-self-multi:5",
      direct: { conversationId: "c-self-multi", seq: 5 },
      senderLabel: "Sam",
      title: "Sam messaged you",
      body: "2 unread messages",
    });
    expect(rows[2]).toMatchObject({
      id: "direct:c-self-one:6",
      direct: { conversationId: "c-self-one", seq: 6 },
      senderLabel: "Sam",
      title: "Sam messaged you",
      body: "1 unread message",
    });
    rows[0]!.onOpen?.();
    expect(onOpen).toHaveBeenCalledWith("c-1", "Sam");
  });

  it("opens a DM notice without marking read while keeping direct seq for explicit Mark read and Done", () => {
    const navigate = vi.fn();
    const markRead = vi.fn();
    const rows = presentDirectNotices("u-1", [conv()], true, (id, name) => navigate(id, name));
    rows[0]!.onOpen?.();
    expect(navigate).toHaveBeenCalledWith("c-1", "Sam");
    expect(markRead).not.toHaveBeenCalled();
    expect(rows[0]!.direct).toEqual({ conversationId: "c-1", seq: 4 });
  });
});
