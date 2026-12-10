// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import { type DecorationSet } from "@tiptap/pm/view";
import { makeCodeBlockChromePlugin, makeCodeBlockContinuationPlugin } from "./codeBlockChrome";
import { codeBlock, doc, paragraph, randomEdit, seededRandom } from "./testDocs";

function toolbars(state: EditorState, plugin: Plugin) {
  const pluginState = plugin.getState(state) as DecorationSet | { decorations: DecorationSet };
  const set = "decorations" in pluginState ? pluginState.decorations : pluginState;
  return set
    .find()
    .map((toolbar) => ({
      pos: toolbar.from,
      key: String(toolbar.spec.key),
      owner: String(toolbar.spec.ownerKey),
    }))
    .sort((a, b) => a.pos - b.pos);
}

function expected(document: PMNode) {
  const plugin = makeCodeBlockChromePlugin();
  return shown(EditorState.create({ doc: document, plugins: [plugin] }), plugin);
}

function shown(state: EditorState, plugin: Plugin) {
  return toolbars(state, plugin).map(({ pos, key, owner }) => ({
    pos,
    language: key.slice(`code-lang-${owner}-`.length),
  }));
}

describe("makeCodeBlockChromePlugin — edits", () => {
  it("matches a full rebuild after every edit", () => {
    const random = seededRandom(2260);
    const plugin = makeCodeBlockChromePlugin();
    let state = EditorState.create({
      doc: doc(
        codeBlock("const x = 1;", "typescript"),
        paragraph("plain text"),
        codeBlock("print(1)", "python"),
        codeBlock("no language"),
        paragraph("after"),
      ),
      plugins: [plugin],
    });
    for (let step = 0; step < 400; step += 1) {
      state = state.apply(randomEdit(state, random, ["a", " ", "\n", "x = 2", "``"]));
      expect(shown(state, plugin), `step ${step}`).toEqual(expected(state.doc));
    }
  });

  it("keeps a toolbar's owner through one edit on both sides of it, and through a remote update", () => {
    const plugin = makeCodeBlockChromePlugin();
    let state = EditorState.create({
      doc: doc(paragraph("lead"), codeBlock("x", "go"), paragraph("after")),
      plugins: [plugin],
    });
    const owners = toolbars(state, plugin).map(({ owner }) => owner);

    const tr = state.tr.insertText("x", 1);
    state = state.apply(tr.insertText("y", tr.doc.content.size - 1));
    expect(toolbars(state, plugin).map(({ owner }) => owner)).toEqual(owners);

    const remote = doc(paragraph("lead, edited"), codeBlock("x", "go"), paragraph("after, edited"));
    state = state.apply(state.tr.replaceWith(0, state.doc.content.size, remote.content));
    expect(toolbars(state, plugin).map(({ owner }) => owner)).toEqual(owners);
    expect(shown(state, plugin)).toEqual(expected(state.doc));
  });
});

describe("codeBlockChrome — Tab indent/outdent and word wrap", () => {
  function makeCodeEditor(content: string): Editor {
    const ext = Extension.create({
      name: "testCodeChrome",
      addProseMirrorPlugins() {
        return [makeCodeBlockChromePlugin(), makeCodeBlockContinuationPlugin()];
      },
    });
    return new Editor({
      extensions: [StarterKit, ext],
      content,
    });
  }

  it("indents with Tab and outdents with Shift+Tab inside a code block", () => {
    const editor = makeCodeEditor("<pre><code>alpha\nbeta</code></pre>");
    try {
      // Caret at start of "alpha" (pos 1)
      editor.commands.setTextSelection(1);
      const tabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        cancelable: true,
        bubbles: true,
      });
      editor.view.dom.dispatchEvent(tabEvent);
      expect(tabEvent.defaultPrevented).toBe(true);
      expect(editor.state.doc.child(0).textContent).toBe("  alpha\nbeta");

      // Shift+Tab outdents the two spaces
      const shiftTab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        cancelable: true,
        bubbles: true,
      });
      editor.view.dom.dispatchEvent(shiftTab);
      expect(shiftTab.defaultPrevented).toBe(true);
      expect(editor.state.doc.child(0).textContent).toBe("alpha\nbeta");

      // Multi-line selection indents and outdents every selected line
      editor.commands.setTextSelection({ from: 2, to: 10 });
      const multiTab = new KeyboardEvent("keydown", {
        key: "Tab",
        cancelable: true,
        bubbles: true,
      });
      editor.view.dom.dispatchEvent(multiTab);
      expect(editor.state.doc.child(0).textContent).toBe("  alpha\n  beta");

      const multiShiftTab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        cancelable: true,
        bubbles: true,
      });
      editor.view.dom.dispatchEvent(multiShiftTab);
      expect(editor.state.doc.child(0).textContent).toBe("alpha\nbeta");
    } finally {
      editor.destroy();
    }
  });

  it("toggles word wrap on the code block toolbar and preserves it across language change", () => {
    const editor = makeCodeEditor('<pre><code class="language-ts">const x = 1;</code></pre>');
    try {
      const toolbar = editor.view.dom.querySelector(
        ".dohc-code-block-toolbar",
      ) as HTMLElement | null;
      expect(toolbar).not.toBeNull();
      const wrapBtn = toolbar!.querySelector(
        'button[aria-label="Wrap lines"]',
      ) as HTMLButtonElement | null;
      expect(wrapBtn).not.toBeNull();
      expect(wrapBtn!.getAttribute("aria-pressed")).toBe("false");
      expect(toolbar!.classList.contains("is-wrapped")).toBe(false);

      wrapBtn!.click();
      expect(wrapBtn!.getAttribute("aria-pressed")).toBe("true");
      expect(toolbar!.classList.contains("is-wrapped")).toBe(true);

      // Change language -> toolbar rebuilds for same owner and restores wrapped state
      const select = toolbar!.querySelector(
        'select[aria-label="Code language"]',
      ) as HTMLSelectElement;
      select.value = "python";
      select.dispatchEvent(new Event("change", { bubbles: true }));

      const rebuiltToolbar = editor.view.dom.querySelector(
        ".dohc-code-block-toolbar",
      ) as HTMLElement;
      const rebuiltWrapBtn = rebuiltToolbar.querySelector(
        'button[aria-label="Wrap lines"]',
      ) as HTMLButtonElement;
      expect(rebuiltWrapBtn.getAttribute("aria-pressed")).toBe("true");
      expect(rebuiltToolbar.classList.contains("is-wrapped")).toBe(true);
    } finally {
      editor.destroy();
    }
  });
});
