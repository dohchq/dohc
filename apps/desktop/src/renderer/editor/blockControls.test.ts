// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { NodeSelection } from "@tiptap/pm/state";
import { desktopMarkdownExtensions } from "./extensions";
import { deleteSelectedTopLevelBlock, makeBlockControlsPlugin } from "./blockControls";

function makeEditorWithControls(content: Record<string, unknown>): Editor {
  const controls = Extension.create({
    name: "testBlockControls",
    addProseMirrorPlugins() {
      return [
        makeBlockControlsPlugin({
          onInsertRef: { current: vi.fn() },
          onOpenMenuRef: { current: vi.fn() },
        }),
      ];
    },
  });
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      controls,
    ],
    content,
  });
}

describe("blockControls delete", () => {
  it("does not delete a parent block for a nested node selection", () => {
    const editor = makeEditorWithControls({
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
    });
    try {
      editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 1)));

      expect(deleteSelectedTopLevelBlock(editor.view)).toBe(false);
      expect(editor.state.doc.child(0).type.name).toBe("paragraph");
      expect(editor.state.doc.child(0).child(0).type.name).toBe("image");
    } finally {
      editor.destroy();
    }
  });
});
