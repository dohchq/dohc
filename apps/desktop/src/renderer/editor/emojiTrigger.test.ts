// @vitest-environment jsdom
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, it, expect } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { EMOJI_DATA } from "./emojiData";
import { makeEmojiPlugin } from "./emojiTrigger";

// The Slack-style auto-insert must fire only on local typing that completes the
// shortcode, never on other doc-changing transactions (remote collab edits,
// edits elsewhere) that merely leave the cursor after a pre-existing literal
// `:shortcode:`. Uses a real editor so the transactions carry real ReplaceSteps.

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

  it.each([
    ["x", "❌"],
    ["v", "✌️"],
    ["+1", "👍"],
    ["-1", "👎"],
    ["flame", "🔥"],
    ["target", "🎯"],
  ])("completes :%s: on typing its final colon", (code, emoji) => {
    const editor = makeEditor(`<p>:${code}</p>`);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.dispatch(editor.state.tr.insertText(":"));
    expect(editor.state.doc.textContent).toBe(emoji);
  });

  it("gives each reaction one canonical name", () => {
    expect(new Set(EMOJI_DATA.map((entry) => entry.emoji)).size).toBe(EMOJI_DATA.length);
  });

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
