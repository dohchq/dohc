import { createElement, type Ref } from "react";
import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import * as Y from "yjs";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";

// A live note as the engine hands it to the editor.
export function liveNote(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  declareBodySequence(doc);
  const seed = markdownToYDoc(markdown);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
  seed.destroy();
  return doc;
}

export async function openLiveNote(
  markdown: string,
  path: string,
  ref?: Ref<MarkdownEditorHandle>,
) {
  const ydoc = liveNote(markdown);
  render(
    createElement(MarkdownEditor, {
      ref,
      value: markdown,
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path,
      knownFiles: [],
      collab: { ydoc, status: "connected", peerCount: 0, synced: true },
    }),
  );
  const { editor } = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor surface has no Tiptap editor mounted.");
  return { editor, ydoc };
}
