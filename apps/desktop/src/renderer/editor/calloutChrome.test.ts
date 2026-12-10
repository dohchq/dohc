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

function liveFold(editor: Editor): string {
  const node = editor.state.doc.nodeAt(calloutPos(editor));
  return String(node?.attrs.fold ?? "");
}

function liveType(editor: Editor): string {
  const node = editor.state.doc.nodeAt(calloutPos(editor));
  return String(node?.attrs.calloutType ?? "");
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

describe("callout header title staleness", () => {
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

  it("Escape restores the current node title, not a stale closure snapshot", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    let input = titleInput(editor);

    // Commit one edit so the closure-captured title ("Original") is now stale
    // relative to the committed value.
    input.focus();
    input.value = "First commit";
    input.blur();
    expect(liveTitle(editor)).toBe("First commit");

    input = titleInput(editor);
    input.focus();
    input.value = "Scratch edit";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

    expect(input.value).toBe("First commit");
    expect(liveTitle(editor)).toBe("First commit");
  });

  it("Enter commits title, expands a folded callout, and moves caret into the first body paragraph", () => {
    const editor = makeEditor("> [!note]- Toggle\n> body text");
    const input = titleInput(editor);

    input.focus();
    input.value = "Updated toggle";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    expect(liveTitle(editor)).toBe("Updated toggle");
    expect(liveFold(editor)).toBe("");
    expect(editor.state.selection.$from.parent.textContent).toBe("body text");
  });
});

describe("callout type menu", () => {
  it("changes the live callout type and renders the new selection", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const trigger = editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger");
    if (!trigger) throw new Error("callout type trigger not rendered");
    click(trigger);

    const tip = editor.view.dom.querySelector<HTMLButtonElement>(
      ".dohc-callout-type-option[data-callout-type='tip']",
    );
    if (!tip) throw new Error("tip option not rendered");
    click(tip);

    expect(liveType(editor)).toBe("tip");
    const nextTrigger = editor.view.dom.querySelector<HTMLButtonElement>(
      ".dohc-callout-type-trigger",
    );
    if (!nextTrigger) throw new Error("updated callout type trigger not rendered");
    expect(nextTrigger.textContent).toBe("Tip");
    click(nextTrigger);
    expect(
      editor.view.dom.querySelector(".dohc-callout-type-option[aria-selected='true']")?.textContent,
    ).toBe("Tip");
  });

  it("supports keyboard navigation and Escape from the type options", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const trigger = editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger");
    if (!trigger) throw new Error("callout type trigger not rendered");

    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const options = Array.from(
      editor.view.dom.querySelectorAll<HTMLButtonElement>(".dohc-callout-type-option"),
    );
    if (options.length === 0) throw new Error("callout type options not rendered");
    expect(document.activeElement).toBe(options[0]);
    options[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(options[1]);
    options[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(document.activeElement).toBe(options.at(-1));
    options.at(-1)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(options[0]);
    options[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(options.at(-1));
    options.at(-1)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });
});
