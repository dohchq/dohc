// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";
import * as Y from "yjs";
import { getDohcProseMirrorSchema, parseRichdocMarkdown } from "@dohc/ydoc-projection";
import rawHtml from "../../../../../packages/ydoc-projection/src/fixtures/raw-html.json";
import { receivedYDoc } from "../markdown/frontmatter.edge-fixture";
import { MarkdownEditor } from "./MarkdownEditor";

// The desktop editor binds the documents the projection writes, so its schema
// has to read every node, mark, and attribute the projection writes. These
// tests compare the schema the mounted editor actually builds with the
// projection's, on edge content that reached the editor through the Yjs wire.

const canonical = getDohcProseMirrorSchema();

const boundToNote = (editor: Editor) =>
  editor.extensionManager.extensions.some((extension) => extension.name === "dohcBodySequence");

function mountedEditor(): Editor {
  const { editor } = screen.getByTestId("markdown-editor") as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor surface has no Tiptap editor mounted.");
  return editor;
}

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
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 16)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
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

  it.each([["that matches the restore", "Shared."]])(
    "keeps a pending undo out of a shared document from loading through recovery, with local text %s",
    async (_name, value) => {
      const first = receivedYDoc("Shared.");
      const recovered = receivedYDoc("Shared.");
      const updates: Uint8Array[] = [];
      const recordUpdate = (update: Uint8Array) => updates.push(update);
      first.on("update", recordUpdate);
      recovered.on("update", recordUpdate);
      const onDirty = vi.fn();
      const onPendingUndoConsumed = vi.fn();
      const props = (
        ydoc: Y.Doc,
        status: "connecting" | "connected" | "disconnected",
        synced: boolean,
      ) =>
        createElement(MarkdownEditor, {
          value,
          onDirty,
          workspaceId: "workspace-1",
          path: "notes/raw.md",
          knownFiles: [],
          collab: { ydoc, status, peerCount: 0, synced },
          pendingUndo: { token: 1, undoText: rawHtml.markdown, restoredText: "Shared." },
          onPendingUndoConsumed,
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
        expect(onPendingUndoConsumed).not.toHaveBeenCalled();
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
    },
  );
});
