import { describe, expect, it } from "vitest";
import {
  chatMentionTokens,
  extractChatFileReferences,
  formatChatFileReferenceToken,
} from "./chatMentions";

describe("chat file reference tokens", () => {
  it("round-trips reserved delimiters, percent signs, and Unicode paths", () => {
    const reference = {
      path: "notes/C# plan] 100% — 進捗.md",
      headingAnchor: "risks]#50%",
    };
    const token = formatChatFileReferenceToken(reference);

    expect(token).toBe("@[notes/C%23 plan%5D 100%25 — 進捗.md#risks%5D%2350%25]");
    expect(extractChatFileReferences(token)).toEqual([reference]);
    expect(
      extractChatFileReferences(formatChatFileReferenceToken({ path: "notes/literal%23.md" })),
    ).toEqual([{ path: "notes/literal%23.md" }]);
  });

  it("treats inline and fenced code references as inert", () => {
    const body = [
      "Use `@[docs/inline.md]` as an example.",
      "```md",
      "@[docs/fenced.md#scope]",
      "```",
      "Read @[docs/live.md#scope].",
    ].join("\n");

    expect(extractChatFileReferences(body)).toEqual([
      { path: "docs/live.md", headingAnchor: "scope" },
    ]);
  });
});

describe("the linear reference scanner", () => {
  it("reads no name inside a file link", () => {
    const handles = (body: string) => chatMentionTokens(body).map((token) => token.handle);
    expect(handles("@Nova, see @[trip @Nova notes.md]")).toEqual(["Nova"]);
    expect(handles("@[notes @agent draft.md#plan @agent]")).toEqual([]);
    expect(handles("@Nova@[trip.md]")).toEqual(["Nova"]);
    expect(handles("`@[trip @Nova notes.md]` and @Nova")).toEqual(["Nova"]);
  });
});
