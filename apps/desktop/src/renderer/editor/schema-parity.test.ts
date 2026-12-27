// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubEditorFrames } from "../layout.testSupport";
import { stubEditorLayout } from "./editorLayout.testSupport";
import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";
import * as Y from "yjs";
import { getDohcProseMirrorSchema, parseRichdocMarkdown } from "@dohc/ydoc-projection";
import rawHtml from "../../../../../packages/ydoc-projection/src/fixtures/raw-html.json";
import { receivedYDoc } from "../markdown/frontmatter.edge-fixture";
import { MarkdownEditor } from "./MarkdownEditor";

// Exercise rich document edits and recovery through the mounted editor.
const canonical = getDohcProseMirrorSchema();

const boundToNote = (editor: Editor) =>
  editor.extensionManager.extensions.some((extension) => extension.name === "dohcBodySequence");

function mountedEditor(): Editor {
  const { editor } = screen.getByTestId("markdown-editor") as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor surface has no Tiptap editor mounted.");
  return editor;
}

beforeEach(() => {
  stubEditorLayout();
  stubEditorFrames(16);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Raw HTML is the text the file holds. Tiptap reads it through the DOM when one
// exists, so the projection's parser keeps it as text itself. The projection's
// own Node test reads the same fixture to the same document.
describe("raw HTML in a browser", () => {
  it("saves its comments and tags as text after an edit", async () => {
    const onDirty = vi.fn<(materialize?: () => string) => void>();
    render(
      createElement(MarkdownEditor, {
        value: rawHtml.markdown,
        onDirty,
        workspaceId: "workspace-1",
        path: "notes/raw.md",
        knownFiles: [],
      }),
    );
    await screen.findByTestId("markdown-editor");
    const editor = mountedEditor();
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    });
    const materialize = onDirty.mock.calls.at(-1)?.[0];
    expect(materialize).toBeTypeOf("function");
    const edited = {
      ...rawHtml.document,
      content: [
        ...rawHtml.document.content.slice(0, -1),
        { type: "paragraph", content: [{ type: "text", text: "After.!" }] },
      ],
    };
    expect(parseRichdocMarkdown(materialize!())).toEqual(edited);
  });

  it("loads a shared document through recovery without writing when local text matches", async () => {
    const first = receivedYDoc("Shared.");
    const recovered = receivedYDoc("Shared.");
    const updates: Uint8Array[] = [];
    const recordUpdate = (update: Uint8Array) => updates.push(update);
    first.on("update", recordUpdate);
    recovered.on("update", recordUpdate);
    const onDirty = vi.fn();
    const props = (
      ydoc: Y.Doc,
      status: "connecting" | "connected" | "disconnected",
      synced: boolean,
    ) =>
      createElement(MarkdownEditor, {
        value: "Shared.",
        onDirty,
        workspaceId: "workspace-1",
        path: "notes/raw.md",
        knownFiles: [],
        collab: { ydoc, status, peerCount: 0, synced },
      });
    const shared = canonical.nodeFromJSON(parseRichdocMarkdown("Shared.")).toJSON();
    const boundEditor = (previous?: Editor) =>
      waitFor(() => {
        const bound = mountedEditor();
        expect(bound).not.toBe(previous);
        expect(boundToNote(bound)).toBe(true);
        expect(bound.getJSON()).toEqual(shared);
        return bound;
      });
    const expectUntouched = (editor: Editor) => {
      expect(editor.getJSON()).toEqual(shared);
      expect(updates).toEqual([]);
      expect(onDirty).not.toHaveBeenCalled();
    };
    const view = render(props(first, "connecting", false));
    try {
      const editor = await boundEditor();
      expect(editor.can().undo()).toBe(false);
      expectUntouched(editor);

      view.rerender(props(first, "disconnected", false));
      expectUntouched(editor);
      view.rerender(props(first, "connected", true));
      expectUntouched(editor);

      view.rerender(props(recovered, "connected", true));
      const rebound = await boundEditor(editor);
      expect(rebound.can().undo()).toBe(false);
      expectUntouched(rebound);
    } finally {
      first.off("update", recordUpdate);
      recovered.off("update", recordUpdate);
      view.unmount();
      first.destroy();
      recovered.destroy();
    }
  });
});
