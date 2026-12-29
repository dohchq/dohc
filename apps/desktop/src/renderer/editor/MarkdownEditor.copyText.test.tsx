// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ResizeObserverStub, stubEditorFrames } from "../layout.testSupport";
import { stubRangeRects } from "./editorLayout.testSupport";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { openLiveNote } from "./liveNote.testSupport";

beforeAll(stubRangeRects);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  stubEditorFrames(0);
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
  it("keeps the visible page name in a sentence or on its own", async () => {
    const { editor } = await openLiveNote(
      "**Refer to** [[plans/Launch.md|Launch plan]] before Friday.  \n[[Agenda]]",
      "notes/copy.md",
    );
    const end = editor.state.doc.content.size - 1;
    expect(copiedText(editor, 1, end)).toBe("Refer to Launch plan before Friday.\nAgenda");
    expect(copiedText(editor, end - 1, end)).toBe("Agenda");
  });

  it("is the Markdown of the blocks it holds", async () => {
    const markdown =
      "Some **bold** and *em* and a [link](https://example.com).\n\n- [[plans/Launch.md|Launch plan]]\n- two";
    const { editor } = await openLiveNote(markdown, "notes/copy.md");
    const text = copiedText(editor, 1, editor.state.doc.content.size - 1);
    expect(text).toBe(markdown);
  });
});
