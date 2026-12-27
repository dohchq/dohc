// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { openLiveNote } from "./liveNote.testSupport";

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

describe("plain text copied from a note", () => {
  const markdown = "Some **bold** and *em* and a [link](https://example.com).\n\n- one\n- two\n";

  it("is the Markdown of the blocks it holds", async () => {
    const { editor } = await openLiveNote(markdown, "notes/copy.md");
    const text = copiedText(editor, 1, editor.state.doc.content.size - 1);
    expect(text).toBe("Some **bold** and *em* and a [link](https://example.com).\n\n- one\n- two");
  });
});
