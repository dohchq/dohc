// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as Y from "yjs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { MarkdownEditor } from "./MarkdownEditor";

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 0)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(mode: "local" | "collaboration", markdown: string): Promise<Editor> {
  let ydoc: Y.Doc | undefined;
  if (mode === "collaboration") {
    ydoc = new Y.Doc();
    declareBodySequence(ydoc);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(markdownToYDoc(markdown)));
  }
  render(
    createElement(MarkdownEditor, {
      value: markdown,
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path: "notes/copy.md",
      knownFiles: [],
      collab: ydoc ? { ydoc, status: "connected", peerCount: 0, synced: true } : undefined,
    }),
  );
  const { editor } = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor surface has no Tiptap editor mounted.");
  return editor;
}

// The text/plain a copy of `from`..`to` puts on the clipboard.
function copiedText(editor: Editor, from: number, to: number): string {
  const { view } = editor;
  act(() =>
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))),
  );
  const copied = new Map<string, string>();
  const event = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      clearData: () => copied.clear(),
      setData: (type: string, data: string) => copied.set(type, data),
    },
  });
  act(() => view.dom.dispatchEvent(event));
  return copied.get("text/plain") ?? "";
}

function positionOf(editor: Editor, text: string, end = false): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1 || !node.isText) return found === -1;
    const at = node.text!.indexOf(text);
    if (at !== -1) found = pos + at + (end ? text.length : 0);
    return false;
  });
  if (found === -1) throw new Error(`no text ${text}`);
  return found;
}

describe.each(["local", "collaboration"] as const)("plain text copied from a %s note", (mode) => {
  const markdown = "Some **bold** and *em* and a [link](https://example.com).\n\n- one\n- two\n";

  it("is the Markdown of the blocks it holds", async () => {
    const editor = await open(mode, markdown);
    const text = copiedText(editor, 1, editor.state.doc.content.size - 1);
    expect(text).toBe("Some **bold** and *em* and a [link](https://example.com).\n\n- one\n- two");
  });

  it("keeps the markers of items copied from inside one list", async () => {
    const editor = await open(mode, markdown);
    expect(copiedText(editor, positionOf(editor, "one"), positionOf(editor, "two", true))).toBe(
      "- one\n- two",
    );
  });

  it("is just the text when it comes from inside one paragraph", async () => {
    const editor = await open(mode, markdown);
    expect(copiedText(editor, positionOf(editor, "bold"), positionOf(editor, "em", true))).toBe(
      "bold and em",
    );
  });

  it.each([
    ["a list item", "- one item\n- two\n", "one item"],
    ["a quote", "> quoted words here\n", "quoted words"],
    ["a table cell", "| cell words | b |\n| --- | --- |\n| c | d |\n", "cell words"],
  ])("is just the text when it comes from inside %s", async (_, source, words) => {
    const editor = await open(mode, source);
    expect(copiedText(editor, positionOf(editor, words), positionOf(editor, words, true))).toBe(
      words,
    );
  });

  it("keeps inline HTML the page holds as written", async () => {
    const editor = await open(mode, "Press <kbd>Ctrl</kbd> now.\n");
    expect(copiedText(editor, positionOf(editor, "Press"), positionOf(editor, "now", true))).toBe(
      "Press <kbd>Ctrl</kbd> now",
    );
  });
});
