// @vitest-environment jsdom
import { createRef } from "react";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { serializeRichdocBody, yDocToMarkdown } from "@dohc/ydoc-projection";
import { openLiveNote } from "./liveNote.testSupport";
import type { MarkdownEditorHandle } from "./MarkdownEditor";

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

const literal = (editor: Editor) => {
  const marked: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === "literalPunctuation"))
      marked.push(node.text!);
  });
  return marked.join("");
};

describe("punctuation typed in a note", () => {
  it("takes punctuation typed before it loaded as text, and says it took it", async () => {
    const handle = createRef<MarkdownEditorHandle>();
    const { editor, ydoc } = await openLiveNote("Pack\n", "notes/punctuation.md", handle);
    let taken: boolean | undefined;
    act(() => {
      taken = handle.current!.insertTypedText("Say *so* C:\\Users", 8, "end");
    });
    expect(taken).toBe(true);
    expect(literal(editor)).toBe("**\\");
    const markdown = "Pack\n\nSay &#42;so&#42; C:\\Users\n";
    expect(`${serializeRichdocBody(editor.getJSON())}\n`).toBe(markdown);
    expect(yDocToMarkdown(ydoc)).toBe(markdown);
  });
});
