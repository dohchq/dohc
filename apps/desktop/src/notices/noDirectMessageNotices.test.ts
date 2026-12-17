import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ListNoticesResult, MarkNoticesPayload } from "../ipc/bridgeContract";
import { sentNoticePlace } from "./sentNoticePlace";

// The row an older dohc added to Notices for an unread Direct message.
const messagedYou = {
  store: "direct",
  noticeId: "direct:conv_1:3",
  kind: "direct-message",
  workspaceId: null,
  recipientShareId: null,
  senderKind: "person",
  senderLabel: "Bob",
  title: "Bob messaged you",
  body: "Lunch?",
  target: { thread: "conv_1" },
  createdAtMs: 3_000,
  readAtMs: null,
  postedHere: false,
} as const;

describe("Notices without Direct messages", () => {
  it("lists no messaged-you row and marks none read", () => {
    expect(ListNoticesResult.safeParse({ account: "ann", notices: [messagedYou] }).success).toBe(
      false,
    );
    // The same row from the account's notice list still passes, so only the Direct message store is refused.
    expect(
      ListNoticesResult.safeParse({
        account: "ann",
        notices: [{ ...messagedYou, store: "account" }],
      }).success,
    ).toBe(true);
    expect(
      MarkNoticesPayload.safeParse({
        account: "ann",
        mark: "read",
        notices: [{ store: "direct", noticeId: messagedYou.noticeId }],
      }).success,
    ).toBe(false);
    expect(existsSync(join(import.meta.dirname, "directNotices.ts"))).toBe(false);
  });

  it("opens no conversation for a row that still names one", () => {
    expect(sentNoticePlace(messagedYou, [], "workspace-1")).toEqual({ kind: "none" });
  });
});
