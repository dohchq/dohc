// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@tiptap/pm/view";
import { boldText, codeBlock, codeMarkText, doc, hardBreak, paragraph, schema } from "./testDocs";
import { detectAutocomplete } from "./wikilinkPlugin";
import { detectMentionAutocomplete } from "./mentionTrigger";
import { detectCompleteEmojiShortcode, detectEmojiAutocomplete } from "./emojiTrigger";
import { isCodeBlock, isCodeMark } from "./pmHelpers";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) {
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("cursor-local trigger semantics", () => {
  const cases = [
    { detect: detectAutocomplete, pattern: /\\?\[\\?\[([^\]\n[]*)$/, complete: false },
    { detect: detectMentionAutocomplete, pattern: /(?<=^|\s)@([^\s@[]*)$/, complete: false },
    {
      detect: detectEmojiAutocomplete,
      pattern: /(?<=^|\s):([a-zA-Z0-9_+-]{2,})$/,
      complete: false,
    },
    {
      detect: detectCompleteEmojiShortcode,
      pattern: /(?<=^|\s):([a-zA-Z0-9_+-]{2,}):$/,
      complete: true,
    },
  ];

  it("matches the previous full scan at every cursor position across marks, atoms, and nested blocks", () => {
    const document = doc(
      paragraph(
        "prefix [[one @two :smile: ",
        boldText("[[bold @bold :fire:"),
        "[[plain",
        codeMarkText("@code :smile: [[code"),
      ),
      paragraph(
        "[[before",
        hardBreak(),
        "@after",
        schema.nodes.wikilink.create({ target: "a", label: "A" }),
        ":wave:",
      ),
      codeBlock("[[no @no :smile:"),
      schema.nodes.blockquote.create(null, paragraph("\\[\\[escaped @nested :heart:")),
      paragraph(),
      paragraph(codeMarkText("code"), boldText("@yes"), " [[yes"),
    );
    for (let cursor = 0; cursor <= document.content.size; cursor++) {
      for (const { detect, pattern, complete } of cases) {
        let expected: unknown = complete ? null : { active: false };
        document.descendants((node, pos, parent) => {
          if (!node.isText || !node.text || isCodeBlock(parent) || node.marks.some(isCodeMark))
            return;
          if (cursor < pos || cursor > pos + node.text.length) return;
          const before = node.text.slice(0, cursor - pos);
          const match = pattern.exec(before);
          if (!match) return;
          const from = pos + before.length - match[0].length;
          expected = complete
            ? { from, to: cursor, shortcode: match[1] }
            : { active: true, from, query: match[1] };
        });
        expect(detect(document, cursor), `${detect.name} at ${cursor}`).toEqual(expected);
      }
    }
  });
});
