// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { desktopMarkdownExtensions } from "./extensions";
import { EmojiPicker, type EmojiPickerState } from "./EmojiPicker";
import { EMOJI_DATA } from "./emojiData";
import { makeEmojiPlugin } from "./emojiTrigger";

// Same ResizeObserver / Range stubs WikilinkPicker.test.tsx uses — needed
// because the picker calls `view.coordsAtPos`, which under real
// ProseMirror/jsdom reaches into DOM Range measurement.
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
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
  cleanup();
  vi.unstubAllGlobals();
});

function makeEditor(markdown: string): Editor {
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
    ],
    content: markdown,
    contentType: "markdown",
  });
}

function makeEditorWithEmojiPlugin(markdown: string): Editor {
  const TestEmojiExtension = Extension.create({
    name: "testEmojiTrigger",
    addProseMirrorPlugins() {
      return [makeEmojiPlugin(() => {})];
    },
  });
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
      TestEmojiExtension,
    ],
    content: markdown,
    contentType: "markdown",
  });
}

const smile = EMOJI_DATA.find((e) => e.shortcode === "smile")!;

describe("makeEmojiPlugin — typing the closing colon inserts immediately", () => {
  it("replaces a completed :shortcode: with the emoji as the colon is typed", () => {
    const editor = makeEditorWithEmojiPlugin("hi :smile");
    editor.commands.focus("end");
    editor.commands.insertContent(":");

    expect(editor.getText()).toBe(`hi ${smile.emoji}`);
    editor.destroy();
  });
});

describe("EmojiPicker — dismiss leaves text intact", () => {
  it("Escape closes the picker without touching the document", async () => {
    const editor = makeEditor(":smi");
    const state: EmojiPickerState = { open: true, from: 1, query: "smi" };
    const view = editor.view;
    const onDismiss = vi.fn();

    render(createElement(EmojiPicker, { state, view, onDismiss }));

    expect(screen.getByRole("option", { name: /:smile:/ })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe(":smi");
    editor.destroy();
  });
});
