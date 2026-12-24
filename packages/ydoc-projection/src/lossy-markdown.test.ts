import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import * as Y from "yjs";
import commonmark from "./fixtures/commonmark-edit-meaning.json";
import {
  CURRENT_READING,
  markdownToYDoc,
  NoteDoesNotFitError,
  yDocToMarkdown,
} from "./import-export.js";
import {
  isLossyDocument,
  isLossyMarkdown,
  markdownVerdict,
  sameMarkdownMeaning,
  witnessKeepsMeaning,
} from "./lossy-markdown.js";

// The 646 CommonMark 0.31.2 examples the desktop can open, each with the
// Markdown dohc writes for it after an edit. Regenerate it when the reader or
// the writer learns a form.
it("flags every CommonMark example whose meaning an edit would change", () => {
  const changed = commonmark.examples.filter(
    (example) => !sameMarkdownMeaning(example.markdown, example.written),
  );
  const misses = changed
    .filter((example) => !isLossyMarkdown(example.markdown))
    .map((example) => example.example);
  const extra = commonmark.examples
    .filter((example) => !changed.includes(example) && isLossyMarkdown(example.markdown))
    .filter((example) => {
      try {
        markdownToYDoc(example.markdown).destroy();
        return true;
      } catch (error) {
        if (error instanceof NoteDoesNotFitError) return false;
        throw error;
      }
    })
    .map((example) => example.example);
  expect(commonmark.examples).toHaveLength(646);
  // A character reference shows as its character, so `&#32;` or `&#42;`
  // where the file had a space or `*` keeps the meaning.
  expect(changed).toHaveLength(67);
  expect(misses).toEqual([]);
  // Example 353, `` `foo`bar` ``, differs only in a code span marked reads
  // two ways. Flagging more would open ordinary notes read-only.
  expect(extra.length).toBeLessThanOrEqual(1);
});

const lossySource = "![logo](/docs/logo.png)\n";

it("flags Markdown dohc cannot write back as spelled", () => {
  for (const [_, markdown] of [
    ["inline code under a link", "[`code`](/reference)\n"],
    ["an image with a root-relative path", lossySource],
    ["a comment that never closes", "<!-- draft\n\nNotes\n"],
    ["preformatted text that never closes", "<pre>\nfoo\n"],
    ["preformatted text closed by another tag", "<pre>\n</script>\n"],
    ["CDATA in lower case that never closes", "<![cdata[ x\n"],
  ] as const) {
    expect(isLossyMarkdown(markdown)).toBe(true);
  }
});

it("does not flag a note dohc wrote, with or without its final newline", () => {
  const written = yDocToMarkdown(
    markdownToYDoc("# Plan\n\n- [ ] Book flights\n- [x] Pick dates\n\n**Budget:** $1,200\n"),
  );
  expect(isLossyMarkdown(written)).toBe(false);
  expect(isLossyMarkdown(`${written}\n`)).toBe(false);
  expect(isLossyMarkdown(`${written.replaceAll("\n", "\r\n")}\r\n`)).toBe(false);
});

it("keeps the blank lines of a list spaced with them", () => {
  for (const [markdown] of [
    ["- buy milk\n\n- [ ] call mum\n"],
    ["- a\n\n- b\n"],
    ["- [ ] a\n\n- [x] b\n"],
    ["1. a\n\n2. b\n"],
    ["- a\n\n  more about a\n\n- b\n"],
    ["- trip\n  - buy milk\n\n  - [ ] call mum\n"],
    ["> - buy milk\n>\n> - [ ] call mum\n"],
    ["- a\n\n  - b\n  - [ ] c\n\n  d\n"],
  ]) {
    expect(yDocToMarkdown(markdownToYDoc(markdown, CURRENT_READING))).toBe(markdown);
    expect(isLossyMarkdown(markdown)).toBe(false);
  }
});

it("tells a note its format cannot hold from one a save would change", () => {
  expect(markdownVerdict("A **`flag`** here.\n")).toBe("unfit");
  expect(isLossyMarkdown("A **`flag`** here.\n")).toBe(true);
  expect(markdownVerdict("- a\n - b\n  - c\n   - d\n    - e\n")).toBe("lossy");
  expect(markdownVerdict("# Plan\n\nPack the tent.\n")).toBe("clear");
});

// A note's live document as the desktop seeds it: the import, and a witness
// of the file's bytes when they differ from its canonical Markdown.
function seeded(source: string): Y.Doc {
  const doc = markdownToYDoc(source);
  const canonical = yDocToMarkdown(doc);
  if (canonical !== source) {
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    doc.getMap("meta").set("dohcMarkdownSource", source);
    doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(source));
    doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha(canonical));
  }
  return doc;
}

it("judges a live note by the file its witness records", () => {
  expect(isLossyDocument(seeded(lossySource), null)).toBe(true);
  expect(isLossyDocument(seeded("Title\n=====\n\n* one\n"), null)).toBe(false);
  expect(isLossyDocument(seeded("# Plan\n\nText."), null)).toBe(false);
});

it("still needs consent after an edit while the head holds the unsafe source", () => {
  const doc = seeded(lossySource);
  const source = doc.getMap("meta").get("dohcMarkdownSourceSha256") as string;
  expect(isLossyDocument(doc, source)).toBe(true);
  doc.getMap("frontmatter").set("status", "done");
  expect(isLossyDocument(doc, source)).toBe(true);
  expect(isLossyDocument(doc, null)).toBe(true);
  expect(isLossyDocument(doc, "converted-head")).toBe(false);
});

it("keeps a note editable after an update changes how dohc writes it, while its file keeps its meaning", () => {
  // A hand-padded table, first opened by a build whose writer padded each
  // column wider than today's writer does.
  const source = "| name |\n|---|\n| snake_case |\n";
  const today = yDocToMarkdown(markdownToYDoc(source));
  const older = today.replaceAll(" |", "    |");
  expect(older).not.toBe(today);
  expect(sameMarkdownMeaning(source, older)).toBe(true);
  const doc = seeded(source);
  const meta = doc.getMap("meta");
  meta.set("dohcMarkdownSourceProjectionSha256", createHash("sha256").update(older).digest("hex"));

  expect(witnessKeepsMeaning(doc)).toBe(true);
  expect(isLossyDocument(doc, meta.get("dohcMarkdownSourceSha256") as string)).toBe(false);
  // The meaning check still holds a source today's writer would change.
  const lossy = seeded(lossySource);
  lossy.getMap("meta").set("dohcMarkdownSourceProjectionSha256", "0".repeat(64));
  expect(witnessKeepsMeaning(lossy)).toBe(false);
});

it("holds a note an older build read before dohc kept its raw HTML as the file spells it", () => {
  const source = "* one\n\n<details>\n<summary>More</summary>\n\nHidden.\n\n</details>\n";
  const doc = seeded(source);
  const meta = doc.getMap("meta");
  expect(witnessKeepsMeaning(doc)).toBe(true);
  const older =
    "- one\n\n&lt;details&gt;\n&lt;summary&gt;More&lt;/summary&gt;\n\nHidden.\n\n&lt;/details&gt;\n";
  meta.set("dohcMarkdownSourceProjectionSha256", createHash("sha256").update(older).digest("hex"));
  expect(witnessKeepsMeaning(doc)).toBe(false);
  expect(isLossyDocument(doc, meta.get("dohcMarkdownSourceSha256") as string)).toBe(true);
});
