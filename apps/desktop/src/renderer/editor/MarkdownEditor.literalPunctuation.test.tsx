// @vitest-environment jsdom
import { createElement, createRef } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";
import { markdownToYDoc, serializeRichdocBody, yDocToMarkdown } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";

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

async function open(
  mode: "local" | "collaboration",
  markdown: string,
  ref = createRef<MarkdownEditorHandle>(),
) {
  let ydoc: Y.Doc | undefined;
  if (mode === "collaboration") {
    ydoc = new Y.Doc();
    declareBodySequence(ydoc);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(markdownToYDoc(markdown)));
  }
  render(
    createElement(MarkdownEditor, {
      ref,
      value: markdown,
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path: "notes/punctuation.md",
      knownFiles: [],
      collab: ydoc ? { ydoc, status: "connected", peerCount: 0, synced: true } : undefined,
    }),
  );
  const { editor } = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor surface has no Tiptap editor mounted.");
  return { editor, ydoc };
}

const literal = (editor: Editor) => {
  const marked: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === "literalPunctuation"))
      marked.push(node.text!);
  });
  return marked.join("");
};

describe.each(["local", "collaboration"] as const)("punctuation typed in a %s note", (mode) => {
  it("takes punctuation typed before it loaded as text, and says it took it", async () => {
    const handle = createRef<MarkdownEditorHandle>();
    const { editor, ydoc } = await open(mode, "Pack\n", handle);
    let taken: boolean | undefined;
    act(() => {
      taken = handle.current!.insertTypedText("Say *so* C:\\Users", 8, "end");
    });
    expect(taken).toBe(true);
    expect(literal(editor)).toBe("**\\");
    const markdown = "Pack\n\nSay &#42;so&#42; C:\\Users\n";
    expect(`${serializeRichdocBody(editor.getJSON())}\n`).toBe(markdown);
    if (ydoc) expect(yDocToMarkdown(ydoc)).toBe(markdown);
  });
});
