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

function topLevelBlocks(editor: Editor): { type: string; pos: number }[] {
  const blocks: { type: string; pos: number }[] = [];
  editor.state.doc.forEach((node, offset) => {
    blocks.push({ type: node.type.name, pos: offset });
  });
  return blocks;
}

/** The controls of the top-level block at `index`, shown by the pointer. */
function blockControls(editor: Editor, index: number): HTMLElement {
  const block = topLevelBlocks(editor)[index];
  if (!block) throw new Error(`block ${index} missing`);
  const [controls] = hover(editor, editor.view.nodeDOM(block.pos) as Element);
  if (!controls) throw new Error(`block ${index} shows no controls`);
  return controls;
}

function hover(editor: Editor, target: Element): HTMLElement[] {
  target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  return visibleControls(editor);
}

function visibleControls(editor: Editor): HTMLElement[] {
  return Array.from(
    editor.view.dom.querySelectorAll<HTMLElement>(".dohc-block-affordance.is-visible"),
  );
}

type RecordingDataTransfer = {
  data: Map<string, string>;
  effectAllowed: string;
};

// jsdom has no DataTransfer. The dragstart handler only writes to it, so a
// recording stub is enough to read the payload back.
function dragStart(handle: HTMLElement): RecordingDataTransfer {
  const data = new Map<string, string>();
  const dataTransfer = {
    data,
    effectAllowed: "none",
    clearData: () => data.clear(),
    setData: (type: string, value: string) => data.set(type, value),
    setDragImage: () => {},
  };
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  handle.dispatchEvent(event);
  return dataTransfer;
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

describe("blockControls drag ghost", () => {
  function parkedGhosts(): HTMLElement[] {
    return Array.from(document.body.querySelectorAll<HTMLElement>(".dohc-block-drag-ghost"));
  }

  function twoBlockEditor(): Editor {
    return makeEditorWithControls({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Readable block text" }],
        },
        { type: "paragraph", content: [{ type: "text", text: "Second block" }] },
      ],
    });
  }

  /** Both blocks' handles: the caret is in the first block, and the pointer
   * shows the second block's controls. */
  function blockHandles(editor: Editor): HTMLElement[] {
    blockControls(editor, 1);
    const handles = Array.from(editor.view.dom.querySelectorAll<HTMLElement>(".dohc-block-handle"));
    if (handles.length < 2) throw new Error("block handles missing");
    return handles;
  }

  it("strands no clone when a second drag starts before the first ends", () => {
    const editor = twoBlockEditor();
    const [first, second] = blockHandles(editor);

    // A dragstart the browser never paired with a dragend — a dropped drag on
    // a non-target, say — leaves its ghost parked. The next dragstart has to
    // clear the slot, or that ghost becomes unreachable by every later
    // dragend and by destroy.
    dragStart(first);
    dragStart(second);
    expect(parkedGhosts()).toHaveLength(1);

    first.dispatchEvent(new Event("dragend", { bubbles: true }));
    second.dispatchEvent(new Event("dragend", { bubbles: true }));
    editor.destroy();

    expect(parkedGhosts()).toHaveLength(0);
  });
});
