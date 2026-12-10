// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { NodeSelection } from "@tiptap/pm/state";
import type { Dispatch, SetStateAction } from "react";
import { DohcTaskItem } from "@dohc/ydoc-projection/markdown-extensions";
import { desktopMarkdownExtensions } from "./extensions";
import { makeBlockExitPlugin } from "./blockExit";
import { makeCodeBlockContinuationPlugin } from "./codeBlockChrome";
import { makeCalloutChromePlugin } from "./calloutChrome";
import {
  CLOSED_SLASH_COMMAND_STATE,
  makeSlashCommandPlugin,
  type SlashCommandState,
} from "./slashCommands";

// Shared across editors; reset per makeEditor (tests build one editor each).
const slashStateRef: { current: SlashCommandState } = {
  current: CLOSED_SLASH_COMMAND_STATE,
};
const applySlashState: Dispatch<SetStateAction<SlashCommandState>> = (next) => {
  slashStateRef.current = typeof next === "function" ? next(slashStateRef.current) : next;
};

// Mirrors MarkdownEditor's dohcDecorations plugin order: the slash-command
// plugin sees keys before block exit (menu navigation wins), while block exit
// sees nested code-block exits before continuation. The whole set runs before
// StarterKit's keymaps (Mod-Enter beats HardBreak).
const testChrome = Extension.create({
  name: "testBlockExitChrome",
  addProseMirrorPlugins() {
    return [
      makeSlashCommandPlugin({
        stateRef: slashStateRef,
        setState: applySlashState,
        runCommandRef: { current: () => {} },
      }),
      makeBlockExitPlugin(),
      makeCodeBlockContinuationPlugin(),
      makeCalloutChromePlugin(),
    ];
  },
});

const editors: Editor[] = [];
const mounts: HTMLElement[] = [];

function makeEditor(markdown: string): Editor {
  slashStateRef.current = CLOSED_SLASH_COMMAND_STATE;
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
      TableKit.configure({ table: { resizable: true } }),
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
      testChrome,
    ],
    content: markdown,
    contentType: "markdown",
  });
  editors.push(editor);
  return editor;
}

beforeEach(() => {
  // Unhandled arrows fall through to gapcursor, whose vertical-motion probe
  // needs client rects jsdom does not implement.
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
});

afterEach(() => {
  while (editors.length) editors.pop()?.destroy();
  while (mounts.length) mounts.pop()?.remove();
  vi.restoreAllMocks();
});

function press(editor: Editor, init: KeyboardEventInit): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
  );
}

function textblockPos(editor: Editor, text: string): { pos: number; size: number } {
  let found: { pos: number; size: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) {
      found = { pos, size: node.content.size };
    }
  });
  if (!found) throw new Error(`no textblock with text "${text}"`);
  return found;
}

function caretAtEndOf(editor: Editor, text: string): void {
  const { pos, size } = textblockPos(editor, text);
  editor.commands.setTextSelection(pos + 1 + size);
}

function selectedNodeName(editor: Editor): string | null {
  const selection = editor.state.selection;
  return selection instanceof NodeSelection ? selection.node.type.name : null;
}

describe("blockExit ArrowDown at document end", () => {
  it("does not mutate a doc-terminal blockquote", () => {
    const editor = makeEditor("> just a quote");
    editor.commands.focus("end");
    const before = editor.getJSON();

    press(editor, { key: "ArrowDown" });

    expect(editor.getJSON()).toEqual(before);
  });
});

describe("blockExit folded callout (toggle) guards", () => {
  it("Delete before a folded callout selects it instead of pulling hidden content up", () => {
    const editor = makeEditor("before\n\n> [!note]- Title\n> hidden");
    caretAtEndOf(editor, "before");
    const before = editor.getJSON();

    press(editor, { key: "Delete" });

    expect(editor.getJSON()).toEqual(before);
    expect(selectedNodeName(editor)).toBe("callout");
  });
});
