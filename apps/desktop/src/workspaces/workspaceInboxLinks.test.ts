import { describe, expect, it } from "vitest";
import { formatInboxRecordMarkdown } from "@dohc/workspace-contracts/inbox";
import {
  extractInboxAttachmentLinks,
  rewriteInboxMovedNoteMarkdown,
  rewriteInboxRestoredNoteMarkdown,
} from "./workspaceInboxLinks";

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

    const editedAfterMove = `${moved}\nFollow-up edit after filing.\n`;
    const restored = rewriteInboxRestoredNoteMarkdown(editedAfterMove, moves);
    expect(restored).toContain("Attachment: Incoming/files/my receipt.txt");
    expect(restored).toContain("[my receipt.txt](files/my%20receipt.txt)");
    expect(restored).toContain("![back \\[2\\].png](files/back-2.png)");
    expect(restored).toContain('[line 1\nline 2](files/multiline.pdf "Quarterly report")');
    expect(restored).toContain("![spaced](files/with%20space.png)");
    expect(restored).toContain("[r1]: files/referenced.txt");
    expect(restored).toContain("Follow-up edit after filing.");
  });

  it("ignores attachment-like text inside multiline inline code, blockquoted fences, indented code blocks, and fenced blocks", () => {
    const markdown = [
      "---",
      "id: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb",
      "Title: Code examples",
      "Status: New",
      "---",
      "",
      "Example `sample",
      "[example](files/multiline-code.png)`",
      "",
      "> ~~~md",
      "> ![quoted fence](files/quoted-fence.png)",
      "> ~~~",
      "",
      "    [indented code](files/indented.png)",
      "",
      "```md",
      "[fenced](files/fenced.png)",
      "```",
      "",
      "Real attachment: ![real](files/real.png)",
      "",
    ].join("\n");

    expect(extractInboxAttachmentLinks(markdown)).toEqual(["Incoming/files/real.png"]);

    const moved = rewriteInboxMovedNoteMarkdown(markdown, [
      { fromPath: "Incoming/files/multiline-code.png", toPath: "Projects/multiline-code.png" },
      { fromPath: "Incoming/files/quoted-fence.png", toPath: "Projects/quoted-fence.png" },
      { fromPath: "Incoming/files/indented.png", toPath: "Projects/indented.png" },
      { fromPath: "Incoming/files/fenced.png", toPath: "Projects/fenced.png" },
      { fromPath: "Incoming/files/real.png", toPath: "Projects/real.png" },
    ]);
    expect(moved).toContain("[example](files/multiline-code.png)`");
    expect(moved).toContain("> ![quoted fence](files/quoted-fence.png)");
    expect(moved).toContain("    [indented code](files/indented.png)");
    expect(moved).toContain("[fenced](files/fenced.png)");
    expect(moved).toContain("Real attachment: ![real](real.png)");
  });

  it("rebases ordinary relative Markdown links and images across folder depths and restores them on Undo", () => {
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

    const restoredFromRoot = rewriteInboxRestoredNoteMarkdown(movedToRoot, [], {
      fromPath: "Incoming/2026-11-23-rel.md",
      toPath: "2026-11-23-rel.md",
    });
    expect(restoredFromRoot).toBe(markdown);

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

    const restoredFromDeep = rewriteInboxRestoredNoteMarkdown(movedDeep, [], {
      fromPath: "Incoming/2026-11-23-rel.md",
      toPath: "Projects/Q4/2026-11-23-rel.md",
    });
    expect(restoredFromDeep).toBe(markdown);
  });
});
