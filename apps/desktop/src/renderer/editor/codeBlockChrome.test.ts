// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import { Decoration, type DecorationSet, EditorView } from "@tiptap/pm/view";
import { makeCodeBlockChromePlugin, makeCodeBlockContinuationPlugin } from "./codeBlockChrome";
import { makeMermaidPreviewPlugin } from "./mermaidRender";
import { codeBlock, doc, paragraph, randomEdit, schema, seededRandom } from "./testDocs";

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

  it("keeps a toolbar on its code block when a block is inserted right before it", () => {
    const plugin = makeCodeBlockChromePlugin();
    const lead = paragraph("lead");
    let state = EditorState.create({ doc: doc(lead, codeBlock("x", "go")), plugins: [plugin] });
    const [before] = toolbars(state, plugin);
    state = state.apply(state.tr.insert(lead.nodeSize, schema.nodes.horizontalRule.create()));
    state = state.apply(state.tr.insert(lead.nodeSize, paragraph("new")));
    expect(shown(state, plugin)).toEqual(expected(state.doc));
    // The toolbar keeps its owner, so the editor keeps its DOM.
    expect(toolbars(state, plugin)[0]!.owner).toBe(before!.owner);
  });

  it("keeps a toolbar on its code block when an identical code block is inserted right before it", () => {
    const plugin = makeCodeBlockChromePlugin();
    const lead = paragraph("lead");
    const block = codeBlock("x", "go");
    const start = EditorState.create({
      doc: doc(lead, block, paragraph("after")),
      plugins: [plugin],
    });
    const [before] = toolbars(start, plugin);
    const state = start.apply(start.tr.insert(lead.nodeSize, block));
    const [copy, original] = toolbars(state, plugin);
    expect(original!.owner).toBe(before!.owner);
    expect(copy!.owner).not.toBe(before!.owner);
    expect(shown(state, plugin)).toEqual(expected(state.doc));

    // The same insert at the note's start, with a paragraph added at its end.
    const first = EditorState.create({ doc: doc(block, paragraph("tail")), plugins: [plugin] });
    const [firstBefore] = toolbars(first, plugin);
    const tr = first.tr.insert(0, block);
    const both = first.apply(tr.insert(tr.doc.content.size, paragraph("end")));
    expect(toolbars(both, plugin).map(({ owner }) => owner === firstBefore!.owner)).toEqual([
      false,
      true,
    ]);
    expect(shown(both, plugin)).toEqual(expected(both.doc));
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

  it("makes no toolbar again when typing in a note with 2,000 code blocks", () => {
    const blocks = Array.from({ length: 2000 }, (_, i) => codeBlock(`value${i}`, "typescript"));
    const plugin = makeCodeBlockChromePlugin();
    let state = EditorState.create({ doc: doc(paragraph("lead"), ...blocks), plugins: [plugin] });
    const owners = toolbars(state, plugin).map(({ owner }) => owner);
    const widget = vi.spyOn(Decoration, "widget");
    try {
      state = state.apply(state.tr.insertText("x", 1));
      const middle =
        state.doc.child(0).nodeSize +
        blocks.slice(0, 1000).reduce((pos, block) => pos + block.nodeSize, 0);
      state = state.apply(state.tr.insertText("y", middle + 1));
      expect(widget).not.toHaveBeenCalled();
    } finally {
      widget.mockRestore();
    }
    expect(toolbars(state, plugin).map(({ owner }) => owner)).toEqual(owners);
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

  it("omits the toolbar on a collapsed mermaid fence until the caret enters it", () => {
    const editor = makeCodeEditor(
      '<p>lead</p><pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre><p>tail</p>',
    );
    try {
      expect(editor.view.dom.querySelectorAll(".dohc-code-block-toolbar")).toHaveLength(0);

      const mermaidPos = editor.state.doc.child(0).nodeSize;
      editor.commands.setTextSelection(mermaidPos + 2);
      expect(editor.view.dom.querySelectorAll(".dohc-code-block-toolbar")).toHaveLength(1);

      editor.commands.setTextSelection(1);
      expect(editor.view.dom.querySelectorAll(".dohc-code-block-toolbar")).toHaveLength(0);

      editor.commands.setTextSelection(mermaidPos + 2);
      const select = editor.view.dom.querySelector<HTMLSelectElement>(
        ".dohc-code-language-select",
      )!;
      select.value = "typescript";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      editor.commands.setTextSelection(1);
      expect(editor.view.dom.querySelectorAll(".dohc-code-block-toolbar")).toHaveLength(1);
    } finally {
      editor.destroy();
    }
  });

  it("places a following code block's toolbar after an adjacent mermaid preview", () => {
    const editor = new Editor({
      extensions: [
        StarterKit,
        Extension.create({
          name: "testAdjacentMermaidAndCode",
          addProseMirrorPlugins() {
            return [
              makeCodeBlockChromePlugin(),
              makeMermaidPreviewPlugin(async () => ({ svg: "<svg></svg>" })),
            ];
          },
        }),
      ],
      content:
        '<p>lead</p><pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre>' +
        '<pre><code class="language-typescript">const x = 1;</code></pre>',
    });
    try {
      const preview = editor.view.dom.querySelector<HTMLElement>(".dohc-mermaid-preview");
      const toolbar = editor.view.dom.querySelector<HTMLElement>(".dohc-code-block-toolbar");
      const pres = editor.view.dom.querySelectorAll<HTMLElement>("pre");
      expect(preview).not.toBeNull();
      expect(toolbar).not.toBeNull();
      expect(pres).toHaveLength(2);
      expect(preview!.nextElementSibling).toBe(toolbar);
      expect(toolbar!.nextElementSibling).toBe(pres[1]);

      const wrapBtn = toolbar!.querySelector<HTMLButtonElement>('button[aria-label="Wrap lines"]')!;
      wrapBtn.click();
      expect(pres[1]!.classList.contains("dohc-code-wrapped")).toBe(true);
    } finally {
      editor.destroy();
    }
  });

  it("preserves Wrap lines state on a mermaid fence across collapse and re-expand", () => {
    const editor = makeCodeEditor(
      '<p>lead</p><pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre><p>tail</p>',
    );
    try {
      const mermaidPos = editor.state.doc.child(0).nodeSize;
      editor.commands.setTextSelection(mermaidPos + 2);
      const wrapBtn = editor.view.dom.querySelector<HTMLButtonElement>(
        'button[aria-label="Wrap lines"]',
      )!;
      const pre = editor.view.dom.querySelector<HTMLElement>("pre")!;
      wrapBtn.click();
      expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
      expect(pre.classList.contains("dohc-code-wrapped")).toBe(true);

      editor.commands.setTextSelection(1);
      expect(editor.view.dom.querySelectorAll(".dohc-code-block-toolbar")).toHaveLength(0);
      const tailEnd =
        editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 1 + "tail".length;
      const replaceBothSides = editor.state.tr.insertText("more ", 1);
      replaceBothSides.insertText(" end", replaceBothSides.mapping.map(tailEnd));
      editor.view.dispatch(replaceBothSides);

      const shiftedMermaidPos = editor.state.doc.child(0).nodeSize;
      editor.commands.setTextSelection(shiftedMermaidPos + 2);
      const remountedToolbar = editor.view.dom.querySelector<HTMLElement>(
        ".dohc-code-block-toolbar",
      )!;
      const remountedWrapBtn = remountedToolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Wrap lines"]',
      )!;
      expect(remountedWrapBtn.getAttribute("aria-pressed")).toBe("true");
      expect(remountedToolbar.classList.contains("is-wrapped")).toBe(true);

      editor.commands.setTextSelection(1);
      const updatedDoc = editor.state.tr
        .insertText("remote ", 1)
        .insertText(" synced", editor.state.doc.content.size - 1 + "remote ".length).doc;
      editor.view.dispatch(
        editor.state.tr.replaceWith(0, editor.state.doc.content.size, updatedDoc.content),
      );
      const remoteMermaidPos = editor.state.doc.child(0).nodeSize;
      editor.commands.setTextSelection(remoteMermaidPos + 2);
      const remoteToolbar = editor.view.dom.querySelector<HTMLElement>(".dohc-code-block-toolbar")!;
      const remoteWrapBtn = remoteToolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Wrap lines"]',
      )!;
      expect(remoteWrapBtn.getAttribute("aria-pressed")).toBe("true");
      expect(remoteToolbar.classList.contains("is-wrapped")).toBe(true);

      remoteWrapBtn.click();
      expect(remoteWrapBtn.getAttribute("aria-pressed")).toBe("false");
      expect(remoteToolbar.classList.contains("is-wrapped")).toBe(false);
      expect(
        editor.view.dom.querySelector<HTMLElement>("pre")!.classList.contains("dohc-code-wrapped"),
      ).toBe(false);
    } finally {
      editor.destroy();
    }
  });
});

describe("the code block's copy tile", () => {
  it("plays the landed beat on its check once the code is copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const host = document.body.appendChild(document.createElement("div"));
    const view = new EditorView(host, {
      state: EditorState.create({
        doc: doc(codeBlock("const x = 1;", "typescript")),
        plugins: [makeCodeBlockChromePlugin()],
      }),
    });
    try {
      const copy = view.dom.querySelector<HTMLButtonElement>(".dohc-code-copy-btn")!;
      expect(copy.querySelector("svg")!.classList.contains("dohc-landed")).toBe(false);
      copy.click();
      await vi.waitFor(() => expect(copy.title).toBe("Copied"));
      expect(writeText).toHaveBeenCalledWith("const x = 1;");
      expect(copy.querySelector("svg")!.classList.contains("dohc-landed")).toBe(true);
    } finally {
      view.destroy();
      host.remove();
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
