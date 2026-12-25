import { describe, expect, it } from "vitest";
import { resolveChatFileMentionPath } from "./chatFileReferenceResolution";

describe("resolveChatFileMentionPath", () => {
  it("rejects an object-owned row returned by an untracked path-hint fallback", () => {
    expect(
      resolveChatFileMentionPath({
        requestedObjectId: null,
        attachmentObjectId: "object_moved",
        attachmentPathHint: "docs/old-name.md",
        pathByObjectId: new Map([["object_moved", "docs/new-name.md"]]),
      }),
    ).toBeNull();
  });
});
