// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskList } from "@tiptap/extension-list";
import { DohcTaskItem } from "@dohc/ydoc-projection/markdown-extensions";
import { desktopMarkdownExtensions } from "./extensions";
import { makeCalloutChromePlugin } from "./calloutChrome";

const calloutChrome = Extension.create({
  name: "testCalloutChrome",
  addProseMirrorPlugins() {
    return [makeCalloutChromePlugin()];
  },
});

const editors: Editor[] = [];
const mounts: HTMLElement[] = [];

function makeEditor(markdown: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  mounts.push(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      TaskList,
      DohcTaskItem,
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
      calloutChrome,
    ],
    content: markdown,
    contentType: "markdown",
  });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  while (editors.length) editors.pop()?.destroy();
  while (mounts.length) mounts.pop()?.remove();
});

function calloutPos(editor: Editor): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found === -1 && node.type.name === "callout") found = pos;
  });
  if (found === -1) throw new Error("no callout in document");
  return found;
}

function externallySetTitle(editor: Editor, title: string): void {
  const pos = calloutPos(editor);
  const node = editor.state.doc.nodeAt(pos);
  if (!node) throw new Error("callout node missing");
  editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, title }));
}

function titleInput(editor: Editor): HTMLInputElement {
  const input = editor.view.dom.querySelector<HTMLInputElement>(".dohc-callout-title-input");
  if (!input) throw new Error("callout title input not rendered");
  return input;
}

function liveTitle(editor: Editor): string {
  const node = editor.state.doc.nodeAt(calloutPos(editor));
  return String(node?.attrs.title ?? "");
}

describe("callout header title staleness", () => {
  it.each(["Enter", "Escape"])("keeps a draft across a read-only pause until %s", (key) => {
    const editor = makeEditor("> [!note] Original\n> body");
    const input = titleInput(editor);
    input.focus();
    input.value = "Local draft";
    editor.setEditable(false);
    // Chromium blurs a focused control when it becomes disabled.
    input.blur();
    expect(liveTitle(editor)).toBe("Original");
    externallySetTitle(editor, "Remote title");
    editor.setEditable(true);
    expect(titleInput(editor).value).toBe("Local draft");
    expect(liveTitle(editor)).toBe("Remote title");
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key }));
    expect(liveTitle(editor)).toBe(key === "Enter" ? "Local draft" : "Remote title");
  });

  it("lets a reader open a folded callout locally and restores the saved fold when editing resumes", () => {
    const editor = makeEditor("> [!note]- Original\n> body");
    const saved = editor.state.doc;
    editor.setEditable(false);
    expect(titleInput(editor).disabled).toBe(true);
    const button = () => editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-fold")!;
    const type = () =>
      editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger")!;
    expect(type().disabled).toBe(true);
    expect(button().getAttribute("aria-expanded")).toBe("false");
    button().click();
    expect(button().getAttribute("aria-expanded")).toBe("true");
    expect(editor.state.doc.eq(saved)).toBe(true);
    editor.setEditable(true);
    expect(titleInput(editor).disabled).toBe(false);
    expect(type().disabled).toBe(false);
    expect(button().getAttribute("aria-expanded")).toBe("false");
    button().click();
    expect(editor.state.doc.nodeAt(calloutPos(editor))?.attrs.fold).toBe("");
  });

  it("does not clobber a newer external title on blur when the user did not edit", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const input = titleInput(editor);

    input.focus();
    externallySetTitle(editor, "Remote wins");

    input.blur();

    expect(liveTitle(editor)).toBe("Remote wins");
  });

  it("commits a real user edit on blur", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const input = titleInput(editor);

    input.focus();
    input.value = "User typed";
    input.blur();

    expect(liveTitle(editor)).toBe("User typed");
  });
});
