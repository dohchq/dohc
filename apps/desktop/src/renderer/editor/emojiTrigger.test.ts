// @vitest-environment jsdom
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, it, expect } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import {
  detectEmojiAutocomplete,
  detectCompleteEmojiShortcode,
  makeEmojiPlugin,
} from "./emojiTrigger";
import { codeBlock, doc, paragraph } from "./testDocs";

// `:shortcode:` emoji trigger tests over real ProseMirror documents
// (testDocs.ts). Cursor position convention (matches mentionTrigger.test.ts):
// a block's text starts at pos 1, so `1 + text.length` puts the cursor
// right after the full text (i.e. the whole string is "typed so far").

describe("detectEmojiAutocomplete — :shortcode: picker trigger", () => {
  it('opens once the query reaches two characters (e.g. ":sm")', () => {
    expect(detectEmojiAutocomplete(doc(paragraph(":sm")), 4)).toEqual({
      active: true,
      from: 1,
      query: "sm",
    });
  });

  it('does not open mid-word / mid-timestamp (e.g. "12:30")', () => {
    expect(detectEmojiAutocomplete(doc(paragraph("12:30")), 6)).toEqual({
      active: false,
    });
  });

  it("does not open inside fenced code blocks", () => {
    expect(detectEmojiAutocomplete(doc(codeBlock(":nope")), 6)).toEqual({
      active: false,
    });
  });
});

describe("detectCompleteEmojiShortcode — immediate-insert trigger", () => {
  it("detects a just-closed shortcode at the cursor", () => {
    expect(detectCompleteEmojiShortcode(doc(paragraph(":smile:")), 8)).toEqual({
      from: 1,
      to: 8,
      shortcode: "smile",
    });
  });

  it("returns null for a single-character shortcode (below the 2-char minimum)", () => {
    expect(detectCompleteEmojiShortcode(doc(paragraph(":s:")), 4)).toBeNull();
  });
});

// --- appendTransaction gating: the Slack-style auto-insert must fire only on
// local typing that completes the shortcode, never on other doc-changing
// transactions (remote collab edits, edits elsewhere) that merely leave the
// cursor after a pre-existing literal `:shortcode:`. Uses a real editor so the
// transactions carry real ReplaceSteps. ---

describe("makeEmojiPlugin — appendTransaction auto-insert gating", () => {
  const editors: Editor[] = [];
  const mounts: HTMLElement[] = [];

  afterEach(() => {
    while (editors.length) editors.pop()?.destroy();
    while (mounts.length) mounts.pop()?.remove();
  });

  function makeEditor(html: string): Editor {
    const element = document.createElement("div");
    document.body.appendChild(element);
    mounts.push(element);
    const emoji = Extension.create({
      name: "testEmoji",
      addProseMirrorPlugins() {
        return [makeEmojiPlugin(() => {})];
      },
    });
    const editor = new Editor({
      element,
      extensions: [StarterKit.configure({ trailingNode: false }), emoji],
      content: html,
    });
    editors.push(editor);
    return editor;
  }

  it("does not replace a pre-existing literal shortcode on an unrelated doc change with the cursor after it", () => {
    const editor = makeEditor("<p>hi :smile: yo</p>");

    // Cursor sits right after the literal ':smile:' (absolute pos 11: para
    // start offset 1 + text index 10).
    const cursor = 11;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, cursor)),
    );

    // A doc-changing transaction elsewhere (mimicking a remote/collab edit or
    // an edit further along) that keeps the collapsed cursor parked after the
    // literal. Without the step-gate, any docChanged with the cursor after a
    // complete shortcode would trigger the auto-insert.
    const endPos = editor.state.doc.content.size - 1;
    const tr = editor.state.tr.insertText("Z", endPos);
    tr.setSelection(TextSelection.create(tr.doc, cursor));
    editor.view.dispatch(tr);

    expect(editor.state.doc.textContent).toContain(":smile:");
    expect(editor.state.doc.textContent).not.toContain("😄");
  });
});
