import { describe, expect, it } from "vitest";
import {
  formatChatBookmarkProjection,
  isChatBookmarkProjectionFor,
} from "./chatBookmarkProjection";

describe("formatChatBookmarkProjection", () => {
  it("marks snapshots and stale copies honestly", () => {
    const snapshotAtMs = Date.UTC(2026, 6, 16, 5, 0, 0);
    const staleAtMs = Date.UTC(2026, 6, 17, 5, 0, 0);
    const text = formatChatBookmarkProjection({
      bookmarkId: "bookmark-2",
      threadId: "thread-2",
      messageId: "message-2",
      title: "Saved answer",
      mode: "snapshot",
      state: "stale",
      updatedAtMs: snapshotAtMs,
      snapshotAtMs,
      staleAtMs,
      messages: [],
    });

    expect(text).toContain("projection_state: stale");
    expect(text).toContain("source access is no longer available");
  });

  it("recognizes only the canonical bookmark-specific frontmatter identity", () => {
    const text = formatChatBookmarkProjection({
      bookmarkId: 'bookmark-"identity',
      threadId: "thread-identity",
      title: "Identity",
      mode: "live",
      updatedAtMs: 0,
      messages: [],
    });

    expect(isChatBookmarkProjectionFor(text, 'bookmark-"identity')).toBe(true);
    expect(isChatBookmarkProjectionFor(text, "bookmark-other")).toBe(false);
    expect(
      isChatBookmarkProjectionFor(
        `# Unrelated\n\nbookmark_id: ${JSON.stringify('bookmark-"identity')}\n`,
        'bookmark-"identity',
      ),
    ).toBe(false);
    expect(
      isChatBookmarkProjectionFor(
        text.replace(
          'bookmark_id: "bookmark-\\\"identity"',
          'bookmark_id: "bookmark-\\\"identity"\nbookmark_id: "bookmark-\\\"identity"',
        ),
        'bookmark-"identity',
      ),
    ).toBe(false);
  });
});
