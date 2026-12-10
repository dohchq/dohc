import { describe, expect, it, vi } from "vitest";
import {
  resolveChatFileMentionPath,
  resolveTrackedChatFilePath,
} from "./chatFileReferenceResolution";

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

  it("resolves an object-owned mention through its authoritative current path", () => {
    expect(
      resolveChatFileMentionPath({
        requestedObjectId: "object_plan",
        attachmentObjectId: "object_plan",
        attachmentPathHint: "docs/old-plan.md",
        pathByObjectId: new Map([["object_plan", "docs/plan.md"]]),
      }),
    ).toBe("docs/plan.md");
  });
});

describe("resolveTrackedChatFilePath", () => {
  it("does not invent a fallback when neither exact nor trimmed paths exist", async () => {
    const lookup = vi.fn(async () => null);

    await expect(resolveTrackedChatFilePath(" missing.md ", lookup)).resolves.toBeNull();
    expect(lookup.mock.calls).toEqual([[" missing.md "], ["missing.md"]]);
  });
});
