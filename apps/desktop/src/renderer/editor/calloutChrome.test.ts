// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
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
  it("reflects an external title change in the rendered input, in place", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const input = titleInput(editor);
    expect(input.value).toBe("Original");

    externallySetTitle(editor, "Renamed remotely");

    // The widget DOM is reused (key omits title, so no caret-dropping remint);
    // reconcileTitleInputs re-seeds the value from the live node.
    expect(titleInput(editor)).toBe(input);
    expect(input.value).toBe("Renamed remotely");
    expect(liveTitle(editor)).toBe("Renamed remotely");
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

  it("keeps the focused title input across content inserted before the callout", () => {
    // A collaborator/agent inserting text before a callout shifts its document
    // position. The widget key must not key off absolute pos, or the
    // decoration remints — dropping the focused input and its
    // uncommitted title without a blur (the commit never fires).
    const editor = makeEditor("intro\n\n> [!note] Title\n> body");
    const input = titleInput(editor);
    input.focus();
    input.value = "Uncommitted edit";

    editor.view.dispatch(editor.state.tr.insertText("XYZ ", 1));

    const after = titleInput(editor);
    expect(after).toBe(input);
    expect(after.value).toBe("Uncommitted edit");

    after.blur();
    expect(liveTitle(editor)).toBe("Uncommitted edit");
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

describe("callout header fold control", () => {
  it("toggles the fold attribute on the live callout node", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    expect(liveFold(editor)).toBe("");

    const chevron = editor.view.dom.querySelector(".dohc-callout-fold");
    if (!chevron) throw new Error("fold chevron not rendered");
    click(chevron);

    expect(liveFold(editor)).toBe("-");
  });
});

describe("callout type menu", () => {
  it("defers building type menu options until the picker opens", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const trigger = editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger");
    const menu = editor.view.dom.querySelector<HTMLElement>(".dohc-callout-type-menu");
    if (!trigger || !menu) throw new Error("callout type menu not rendered");

    expect(menu.querySelectorAll(".dohc-callout-type-option")).toHaveLength(0);
    click(trigger);
    expect(menu.querySelectorAll(".dohc-callout-type-option")).toHaveLength(6);
  });

  it("opens a consistent menu with every supported callout type", () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const trigger = editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger");
    const menu = editor.view.dom.querySelector<HTMLElement>(".dohc-callout-type-menu");
    if (!trigger || !menu) throw new Error("callout type menu not rendered");

    expect(menu.hidden).toBe(true);
    click(trigger);

    expect(menu.hidden).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(
      Array.from(menu.querySelectorAll("[role='option']"), (option) => option.textContent),
    ).toEqual(["Note", "Tip", "Info", "Warning", "Danger", "Quote"]);
  });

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

  it("closes when focus leaves the type picker", async () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const trigger = editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger");
    const menu = editor.view.dom.querySelector<HTMLElement>(".dohc-callout-type-menu");
    if (!trigger || !menu) throw new Error("callout type menu not rendered");
    trigger.focus();
    click(trigger);

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    await Promise.resolve();

    expect(menu.hidden).toBe(true);
    outside.remove();
  });

  // A press on an option moves focus there from the trigger. Chromium sends
  // focusout with the option as relatedTarget while nothing has focus yet.
  it("stays open while focus moves from the trigger to a pressed option", async () => {
    const editor = makeEditor("> [!note] Original\n> body");
    const trigger = editor.view.dom.querySelector<HTMLButtonElement>(".dohc-callout-type-trigger");
    const menu = editor.view.dom.querySelector<HTMLElement>(".dohc-callout-type-menu");
    if (!trigger || !menu) throw new Error("callout type menu not rendered");
    trigger.focus();
    click(trigger);
    const tip = editor.view.dom.querySelector<HTMLButtonElement>(
      ".dohc-callout-type-option[data-callout-type='tip']",
    );
    if (!tip) throw new Error("tip option not rendered");

    const active = vi.spyOn(document, "activeElement", "get").mockReturnValue(document.body);
    trigger.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: tip }));
    await Promise.resolve();
    active.mockRestore();
    expect(menu.hidden).toBe(false);

    click(tip);
    expect(liveType(editor)).toBe("tip");
  });
});

describe("callout header selection", () => {
  function headerEl(editor: Editor): HTMLElement {
    const header = editor.view.dom.querySelector<HTMLElement>(".dohc-callout-header");
    if (!header) throw new Error("callout header not rendered");
    return header;
  }

  function selectedNodeName(editor: Editor): string | null {
    const selection = editor.state.selection;
    return selection instanceof NodeSelection ? selection.node.type.name : null;
  }

  it("clicking the header background selects the whole callout", () => {
    // This is the only mouse path to select a folded callout (its body is
    // hidden), which in turn is what makes it deletable via Backspace.
    const editor = makeEditor("> [!note]- Folded\n> hidden body");

    headerEl(editor).dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );

    expect(selectedNodeName(editor)).toBe("callout");
  });

  it("leaves clicks on the header's interactive controls alone", () => {
    const editor = makeEditor("> [!note] Titled\n> body");
    const input = editor.view.dom.querySelector(".dohc-callout-title-input");
    if (!input) throw new Error("title input not rendered");

    input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));

    expect(selectedNodeName(editor)).toBeNull();
  });
});
