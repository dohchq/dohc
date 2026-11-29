import { describe, expect, it } from "vitest";
import { extractChatFileReferences } from "./chatMentions";
import { joinComposerDraft } from "./chatDraft";

describe("joinComposerDraft", () => {
  it("puts the files' links on the words' last line, or alone with no words", () => {
    expect(joinComposerDraft("Here are the photos", ["@[a.png]", "@[b.pdf]"])).toBe(
      "Here are the photos\n@[a.png] @[b.pdf]",
    );
    expect(joinComposerDraft("", ["@[a.png]"])).toBe("@[a.png]");
    expect(joinComposerDraft("Hi", [])).toBe("Hi");
  });

  it("closes a fence the words leave open, so the links stay files", () => {
    const body = joinComposerDraft("  ```js\n  let x = 1;", ["@[a.png]"]);
    expect(body).toBe("  ```js\n  let x = 1;\n  ```` \n@[a.png]");
    expect(extractChatFileReferences(body)).toEqual([{ path: "a.png" }]);
    expect(joinComposerDraft("```\nx\n```", ["@[a.png]"])).toBe("```\nx\n```\n@[a.png]");
  });
});
