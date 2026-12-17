// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { NodeSelection, Plugin } from "@tiptap/pm/state";
import { DohcTaskItem } from "@dohc/ydoc-projection/markdown-extensions";
import { desktopMarkdownExtensions } from "./extensions";
import { deleteSelectedTopLevelBlock, makeBlockControlsPlugin } from "./blockControls";

function makeEditorWithControls(content: Record<string, unknown>, plugins: Plugin[] = []): Editor {
  const controls = Extension.create({
    name: "testBlockControls",
    addProseMirrorPlugins() {
      return [
        makeBlockControlsPlugin({
          onInsertRef: { current: vi.fn() },
          onOpenMenuRef: { current: vi.fn() },
        }),
        ...plugins,
      ];
    },
  });
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      TaskList,
      DohcTaskItem,
      // MarkdownEditor's table option: the gutter selects a whole table.
      TableKit.configure({ table: { allowTableNodeSelection: true } }),
      controls,
    ],
    content,
  });
}

const editors: Editor[] = [];
function track(editor: Editor): Editor {
  editors.push(editor);
  return editor;
}

afterEach(() => {
  cleanup();
  while (editors.length) editors.pop()?.destroy();
  vi.restoreAllMocks();
});

describe("blockControls delete", () => {
  it("does not delete a block for an ordinary text selection", () => {
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [{ type: "codeBlock", content: [{ type: "text", text: "code" }] }],
      }),
    );
    editor.commands.setTextSelection(2);
    expect(deleteSelectedTopLevelBlock(editor.view)).toBe(false);
    expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
  });

  it("does not delete a parent block for a nested node selection", () => {
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "image",
                attrs: { src: "asset.png", alt: "asset", title: null },
              },
            ],
          },
        ],
      }),
    );
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 1)));

    expect(deleteSelectedTopLevelBlock(editor.view)).toBe(false);
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
    expect(editor.state.doc.child(0).child(0).type.name).toBe("image");
  });
});
