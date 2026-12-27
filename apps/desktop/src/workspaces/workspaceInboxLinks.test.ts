import { describe, expect, it } from "vitest";
import { formatInboxRecordMarkdown } from "@dohc/workspace-contracts/inbox";
import { extractInboxAttachmentLinks, rewriteInboxMovedNoteMarkdown } from "./workspaceInboxLinks";

describe("workspaceInboxLinks (CommonMark AST)", () => {
  it("extracts and rewrites multi-attachment links including escaped brackets, backticks, titles, angle brackets, and multiline labels", () => {
    const markdown = formatInboxRecordMarkdown({
      recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      title: "Complex links",
      source: "capture",
      kind: "file",
      receivedIso: "2026-11-23T12:00:00Z",
      attachments: [
        { path: "Incoming/files/my receipt.txt", isImage: false, label: "my receipt.txt" },
        { path: "Incoming/files/back-2.png", isImage: true, label: "back [2].png" },
        { path: "Incoming/files/notes.pdf", isImage: false, label: "notes `v1.pdf" },
      ],
      body: [
        '[line 1\nline 2](files/multiline.pdf "Quarterly report")',
        "",
        "![spaced](<files/with space.png>)",
        "",
        "[ref link][r1]",
        "",
        "[r1]: files/referenced.txt",
      ].join("\n"),
    });

    expect(extractInboxAttachmentLinks(markdown)).toEqual([
      "Incoming/files/my receipt.txt",
      "Incoming/files/back-2.png",
      "Incoming/files/notes.pdf",
      "Incoming/files/multiline.pdf",
      "Incoming/files/with space.png",
      "Incoming/files/referenced.txt",
    ]);

    const moves = [
      { fromPath: "Incoming/files/my receipt.txt", toPath: "Projects/my receipt.txt" },
      { fromPath: "Incoming/files/back-2.png", toPath: "Projects/back-2-renamed.png" },
      { fromPath: "Incoming/files/notes.pdf", toPath: "Projects/notes.pdf" },
      { fromPath: "Incoming/files/multiline.pdf", toPath: "Projects/multiline.pdf" },
      { fromPath: "Incoming/files/with space.png", toPath: "Projects/with space.png" },
      { fromPath: "Incoming/files/referenced.txt", toPath: "Projects/referenced.txt" },
    ];

    const moved = rewriteInboxMovedNoteMarkdown(markdown, moves);
    expect(moved).toContain("Attachment: Projects/my receipt.txt");
    expect(moved).toContain("[my receipt.txt](my%20receipt.txt)");
    expect(moved).toContain("![back \\[2\\].png](back-2-renamed.png)");
    expect(moved).toContain("[notes \\`v1.pdf](notes.pdf)");
    expect(moved).toContain('[line 1\nline 2](multiline.pdf "Quarterly report")');
    expect(moved).toContain("![spaced](with%20space.png)");
    expect(moved).toContain("[r1]: referenced.txt");
  });

  it("keeps CRLF and reads quoted Attachment values as YAML", () => {
    for (const value of [
      "'Incoming/files/Bob''s # notes.pdf'",
      '"Incoming/files/Bob\\u0027s # notes.pdf"',
    ]) {
      const markdown = [
        "---",
        "Status: New",
        "Attachment: " + value + "  # keep this",
        "---",
        "Body",
      ].join("\r\n");
      expect(
        rewriteInboxMovedNoteMarkdown(markdown, [
          { fromPath: "Incoming/files/Bob's # notes.pdf", toPath: "Filed/notes.pdf" },
        ]),
      ).toBe("---\r\nStatus: New\r\nAttachment: Filed/notes.pdf  # keep this\r\n---\r\nBody");
    }
  });

  it("preserves YAML properties and keeps query parentheses inside the destination", () => {
    const moves = [{ fromPath: "Incoming/files/a.pdf", toPath: "Filed/a.pdf" }];
    const header = '---\nAttachment: &doc !!str "Incoming/files/a.pdf"  # keep\nCopy: *doc\n---\n';
    expect(rewriteInboxMovedNoteMarkdown(header, moves)).toBe(
      "---\nAttachment: &doc !!str Filed/a.pdf  # keep\nCopy: *doc\n---\n",
    );
    expect(rewriteInboxMovedNoteMarkdown("[doc](<files/a.pdf?q=(draft>)", moves)).toBe(
      "[doc](a.pdf?q=%28draft)",
    );
  });

  it("distinguishes spaces from literal percent escapes when moving attachments", () => {
    const note = "[one](files/a%20b.pdf#one) [two](files/a%2520b.pdf) [three](files/a%20b.pdf)";
    expect(extractInboxAttachmentLinks(note)).toEqual([
      "Incoming/files/a b.pdf",
      "Incoming/files/a%20b.pdf",
    ]);
    const moved = rewriteInboxMovedNoteMarkdown(note, [
      { fromPath: "Incoming/files/a b.pdf", toPath: "Filed/space.pdf" },
      { fromPath: "Incoming/files/a%20b.pdf", toPath: "Filed/percent.pdf" },
    ]);
    expect(moved).toBe("[one](space.pdf#one) [two](percent.pdf) [three](space.pdf)");
  });

  it("rebases ordinary relative Markdown links and images across folder depths", () => {
    const markdown = [
      "---",
      "id: rec_dddddddddddddddddddddddddd",
      "Title: Relative links",
      "Status: New",
      "---",
      "",
      "See [Brief](../Docs/brief.md#budget) and ![Logo](../assets/logo.png).",
      "Also [Sibling](sibling.md) and [External](https://example.com) and [Top](#top) and [Outside](../../escape.md).",
      "",
      "[ref-brief]: ../Docs/spec.md?v=1",
      "",
    ].join("\n");

    const movedToRoot = rewriteInboxMovedNoteMarkdown(markdown, [], {
      fromPath: "Incoming/2026-11-23-rel.md",
      toPath: "2026-11-23-rel.md",
    });
    expect(movedToRoot).toContain(
      "See [Brief](Docs/brief.md#budget) and ![Logo](assets/logo.png).",
    );
    expect(movedToRoot).toContain(
      "Also [Sibling](Incoming/sibling.md) and [External](https://example.com) and [Top](#top) and [Outside](../escape.md).",
    );
    expect(movedToRoot).toContain("[ref-brief]: Docs/spec.md?v=1");

    const movedDeep = rewriteInboxMovedNoteMarkdown(markdown, [], {
      fromPath: "Incoming/2026-11-23-rel.md",
      toPath: "Projects/Q4/2026-11-23-rel.md",
    });
    expect(movedDeep).toContain(
      "See [Brief](../../Docs/brief.md#budget) and ![Logo](../../assets/logo.png).",
    );
    expect(movedDeep).toContain(
      "Also [Sibling](../../Incoming/sibling.md) and [External](https://example.com) and [Top](#top) and [Outside](../../../escape.md).",
    );
    expect(movedDeep).toContain("[ref-brief]: ../../Docs/spec.md?v=1");
  });
});
