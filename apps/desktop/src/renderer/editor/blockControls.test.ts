// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { NodeSelection, Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { GapCursor } from "@tiptap/pm/gapcursor";
import { inListView, mockListLayout } from "../ui/listLayout.testSupport";
import { DohcTaskItem } from "@dohc/ydoc-projection/markdown-extensions";
import { desktopMarkdownExtensions } from "./extensions";
import { makeMermaidPreviewPlugin } from "./mermaidRender";
import {
  BlockMenu,
  CLOSED_BLOCK_MENU_STATE,
  copyBlockAsMarkdown,
  deleteBlock,
  deleteSelectedTopLevelBlock,
  duplicateBlock,
  insertBlockAfter,
  makeBlockControlsPlugin,
  resolveBlockMenuState,
  resolveTurnIntoDropdown,
  serializeBlockToMarkdown,
  topLevelBlockPos,
  TurnIntoMenu,
  turnBlockInto,
  turnIntoIdAt,
  turnSelectionInto,
  TURN_INTO_ENTRIES,
} from "./blockControls";

function makeEditor(markdown: string): Editor {
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      TaskList,
      DohcTaskItem,
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
    ],
    content: markdown,
    contentType: "markdown",
  });
}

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

function blockHandle(editor: Editor, index: number): HTMLElement {
  return blockControls(editor, index).querySelector<HTMLElement>(".dohc-block-handle")!;
}

/** The top-level block that controls belong to: the next element that is no widget. */
function blockAfter(controls: Element): Element | null {
  let next = controls.nextElementSibling;
  while (next?.classList.contains("ProseMirror-widget")) next = next.nextElementSibling;
  return next;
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

function deepestElement(editor: Editor, pos: number): Element {
  let element = editor.view.nodeDOM(pos) as Element;
  while (element.lastElementChild) element = element.lastElementChild;
  return element;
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

describe("blockControls menu keyboard deletion", () => {
  it.each(["Backspace", "Delete"])("routes %s to the selected block's delete action", (key) => {
    const onSelect = vi.fn();
    render(
      createElement(BlockMenu, {
        state: {
          open: true,
          pos: 0,
          x: 20,
          y: 20,
          maxHeight: 400,
          placement: "below",
          current: null,
        },
        onSelect,
        onClose: vi.fn(),
      }),
    );

    fireEvent.keyDown(screen.getByRole("menu", { name: "Block actions" }), {
      key,
    });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "action", id: "delete" }),
    );
  });
});

describe("BlockMenu on the Menu part's recipe and rule", () => {
  function openMenu(onSelect = vi.fn(), onClose = vi.fn()) {
    const handle = document.createElement("button");
    handle.setAttribute("aria-label", "Block actions");
    document.body.append(handle);
    const outside = document.createElement("button");
    document.body.append(outside);
    handle.focus();
    render(
      createElement(BlockMenu, {
        state: {
          open: true,
          pos: 0,
          x: 20,
          y: 20,
          maxHeight: 400,
          placement: "below",
          current: null,
          trigger: handle,
        },
        onSelect,
        onClose,
      }),
    );
    const menu = screen.getByRole("menu", { name: "Block actions" });
    const rows = [...menu.querySelectorAll<HTMLElement>("[role^=menuitem]")];
    return { handle, outside, menu, rows, onSelect, onClose };
  }
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("keeps focus on its frame and names the active row, which the keys and a moving pointer move", () => {
    const { handle, menu, rows } = openMenu();
    expect(document.activeElement).toBe(menu);
    expect(handle.getAttribute("aria-expanded")).toBe("true");
    expect(menu.getAttribute("aria-activedescendant")).toBe(rows[0]?.id);
    expect(rows[0]?.hasAttribute("data-active")).toBe(true);

    fireEvent.keyDown(menu, { key: "End" });
    expect(menu.getAttribute("aria-activedescendant")).toBe(rows.at(-1)?.id);
    fireEvent.keyDown(menu, { key: "h" });
    expect(menu.getAttribute("aria-activedescendant")).toBe(rows[1]?.id);

    fireEvent.mouseMove(rows[4]!, { movementX: 0, movementY: 0 });
    expect(rows[1]?.hasAttribute("data-active")).toBe(true);
    fireEvent.mouseMove(rows[4]!, { movementX: 0, movementY: 2 });
    expect(rows[4]?.hasAttribute("data-active")).toBe(true);
    expect(rows[1]?.hasAttribute("data-active")).toBe(false);
  });

  it("returns focus to the handle before the pick runs, so an action that edits can take it", () => {
    let focusedAtPick: Element | null = null;
    const { handle, menu, rows } = openMenu(
      vi.fn(() => {
        focusedAtPick = document.activeElement;
      }),
    );
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: " " });
    expect(focusedAtPick).toBe(handle);
    fireEvent.click(rows[2]!);
    expect(focusedAtPick).toBe(handle);
  });

  it("closes on Escape without passing it on, on Tab, and on a press outside, but not on a press on its handle", () => {
    const parentEscape = vi.fn();
    document.addEventListener("keydown", parentEscape);
    const { handle, outside, menu, onClose } = openMenu();
    fireEvent.pointerDown(handle);
    fireEvent.focusOut(menu, { relatedTarget: handle });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(parentEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(menu, { key: "Tab" });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.pointerDown(outside);
    expect(onClose).toHaveBeenCalledTimes(3);
    document.removeEventListener("keydown", parentEscape);
  });

  it("closes when the page or a pane scrolls, but not when its own list scrolls", () => {
    const { menu, onClose } = openMenu();
    fireEvent.scroll(menu);
    expect(onClose).not.toHaveBeenCalled();
    const pane = document.body.appendChild(document.createElement("div"));
    fireEvent.scroll(pane);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.scroll(document);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("closes when a pane in its own shadow root scrolls", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const shadow = host.attachShadow({ mode: "open" });
    const container = shadow.appendChild(document.createElement("div"));
    const pane = shadow.appendChild(document.createElement("div"));
    const onClose = vi.fn();
    render(
      createElement(BlockMenu, {
        state: {
          open: true,
          pos: 0,
          x: 20,
          y: 20,
          maxHeight: 400,
          placement: "below",
          current: null,
        },
        onSelect: vi.fn(),
        onClose,
      }),
      { container },
    );
    fireEvent.scroll(pane);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("returns focus to the handle when a press on blank space that closed it ends", () => {
    const handle = document.createElement("button");
    document.body.append(handle);
    handle.focus();
    const open = {
      open: true,
      pos: 0,
      x: 20,
      y: 20,
      maxHeight: 400,
      placement: "below",
      current: null,
      trigger: handle,
    } as const;
    const onClose = vi.fn();
    const { rerender } = render(
      createElement(BlockMenu, { state: open, onSelect: vi.fn(), onClose }),
    );
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledOnce();
    // The owner closes it; the browser's press puts focus on the page.
    rerender(
      createElement(BlockMenu, { state: CLOSED_BLOCK_MENU_STATE, onSelect: vi.fn(), onClose }),
    );
    handle.blur();
    fireEvent.pointerUp(document.body);
    expect(document.activeElement).toBe(handle);
  });

  // The list is taller than its cap. jsdom has no layout: a 320px list over
  // 28px rows, with the Actions label 22px tall before the ninth row.
  it("keeps the active row inside the list's view as the keys move it past either end", () => {
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      const index = Number(/-row-(\d+)$/.exec(this.id)?.[1] ?? Number.NaN);
      if (!Number.isNaN(index)) return 26 + index * 28 + (index >= 10 ? 22 : 0);
      if (this.getAttribute("role") === "group") return this.previousElementSibling ? 306 : 4;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(28);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(320);
    const { menu, rows } = openMenu();
    const inView = (row: HTMLElement) =>
      row.offsetTop >= menu.scrollTop &&
      row.offsetTop + row.offsetHeight <= menu.scrollTop + menu.clientHeight;
    const remove = rows.at(-1)!;
    expect(inView(remove)).toBe(false);

    fireEvent.keyDown(menu, { key: "End" });
    expect(inView(remove)).toBe(true);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(inView(rows[0]!)).toBe(true);
    expect(rows[0]!.parentElement!.offsetTop).toBeGreaterThanOrEqual(menu.scrollTop);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(inView(remove)).toBe(true);
  });

  // The site's demo mounts the editor in a shadow root, where a document
  // lookup by id finds nothing.
  it("keeps the active row in view inside an embedded editor's shadow root", () => {
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      const index = Number(/-row-(\d+)$/.exec(this.id)?.[1] ?? Number.NaN);
      if (!Number.isNaN(index)) return 26 + index * 28 + (index >= 10 ? 22 : 0);
      if (this.getAttribute("role") === "group") return this.previousElementSibling ? 306 : 4;
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(28);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(320);
    const host = document.createElement("div");
    document.body.append(host);
    const container = document.createElement("div");
    host.attachShadow({ mode: "open" }).append(container);
    render(
      createElement(BlockMenu, {
        state: {
          open: true,
          pos: 0,
          x: 20,
          y: 20,
          maxHeight: 400,
          placement: "below",
          current: null,
        },
        onSelect: vi.fn(),
        onClose: vi.fn(),
      }),
      { container },
    );
    const menu = container.querySelector<HTMLElement>("[role='menu']")!;
    const remove = [...menu.querySelectorAll<HTMLElement>("[role='menuitem']")].at(-1)!;
    fireEvent.keyDown(menu, { key: "End" });
    expect(menu.getAttribute("aria-activedescendant")).toBe(remove.id);
    expect(remove.offsetTop).toBeGreaterThanOrEqual(menu.scrollTop);
    expect(remove.offsetTop + remove.offsetHeight).toBeLessThanOrEqual(
      menu.scrollTop + menu.clientHeight,
    );
  });

  it("returns focus to the handle when the window loses focus", async () => {
    const handle = document.createElement("button");
    document.body.append(handle);
    handle.focus();
    const open = {
      open: true,
      pos: 0,
      x: 20,
      y: 20,
      maxHeight: 400,
      placement: "below",
      current: null,
      trigger: handle,
    } as const;
    const onClose = vi.fn();
    const { rerender } = render(
      createElement(BlockMenu, { state: open, onSelect: vi.fn(), onClose }),
    );
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    fireEvent.blur(window);
    expect(onClose).toHaveBeenCalledOnce();
    rerender(
      createElement(BlockMenu, { state: CLOSED_BLOCK_MENU_STATE, onSelect: vi.fn(), onClose }),
    );
    await waitFor(() => expect(document.activeElement).toBe(handle));
  });

  it("shows Del beside the destructive row without adding it to the row's name", () => {
    const { rows } = openMenu();
    const remove = screen.getByRole("menuitem", { name: "Delete" });
    expect(remove).toBe(rows.at(-1));
    expect(remove.getAttribute("aria-keyshortcuts")).toBe("Delete");
    expect(within(remove).getByText("Del").getAttribute("aria-hidden")).toBe("true");
    expect(remove.className).toContain("text-danger");
    expect(remove.querySelector(".lucide-trash-2")).not.toBeNull();
  });

  it("checks the block's own type and opens on it", () => {
    render(
      createElement(BlockMenu, {
        state: {
          open: true,
          pos: 0,
          x: 20,
          y: 20,
          maxHeight: 400,
          placement: "below",
          current: "heading-2",
        },
        onSelect: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const menu = screen.getByRole("menu", { name: "Block actions" });
    const heading = screen.getByRole("menuitemradio", { name: /^Heading 2/ });
    expect(screen.getAllByRole("menuitemradio", { checked: true })).toEqual([heading]);
    expect(menu.getAttribute("aria-activedescendant")).toBe(heading.id);
  });
});

describe("block menu current type", () => {
  it.each([
    ["Text", "paragraph"],
    ["## Heading", "heading-2"],
    ["- Item", "bulleted-list"],
    ["> Quote", "quote"],
    ["#### Deep heading", null],
    ["---", null],
  ])("reads %s as %s", (markdown, current) => {
    const editor = track(makeEditor(markdown));
    const state = resolveBlockMenuState(0, document.createElement("button"), editor.state.doc);
    expect(state.open && state.current).toBe(current);
  });
});

describe("blockControls duplicate", () => {
  it("inserts a copy of a paragraph directly after itself", () => {
    const editor = track(makeEditor("Hello"));
    duplicateBlock(editor, 0);
    const blocks = topLevelBlocks(editor);
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
    expect(editor.state.doc.child(0).textContent).toBe("Hello");
    expect(editor.state.doc.child(1).textContent).toBe("Hello");
  });

  it("duplicates a heading while preserving its level", () => {
    const editor = track(makeEditor("## Title"));
    duplicateBlock(editor, 0);
    const json = editor.getJSON();
    expect(json.content?.map((n) => n.type)).toEqual(["heading", "heading"]);
    expect(json.content?.[0]?.attrs?.level).toBe(2);
    expect(json.content?.[1]?.attrs?.level).toBe(2);
  });

  it("duplicates a whole bulleted list block", () => {
    const editor = track(makeEditor("- one\n- two"));
    const [list] = topLevelBlocks(editor);
    expect(list.type).toBe("bulletList");
    duplicateBlock(editor, list.pos);
    expect(topLevelBlocks(editor).map((b) => b.type)).toEqual(["bulletList", "bulletList"]);
  });
});

describe("blockControls delete", () => {
  it("removes the targeted top-level block", () => {
    const editor = track(makeEditor("First\n\nSecond"));
    const blocks = topLevelBlocks(editor);
    expect(blocks).toHaveLength(2);
    deleteBlock(editor, blocks[1].pos);
    const remaining = topLevelBlocks(editor);
    expect(remaining).toHaveLength(1);
    expect(editor.state.doc.child(0).textContent).toBe("First");
  });

  const deletableBlocks = [
    ["code block", { type: "codeBlock", content: [{ type: "text", text: "code" }] }],
    ["divider", { type: "horizontalRule" }],
    [
      "table",
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [{ type: "paragraph", content: [{ type: "text", text: "cell" }] }],
              },
            ],
          },
        ],
      },
    ],
    ["math block", { type: "mathBlock", attrs: { tex: "1+1=2" } }],
  ] as const;

  it.each(
    (["Backspace", "Delete"] as const).flatMap((key) =>
      deletableBlocks.map(([label, target]) => [label, key, target] as const),
    ),
  )("deletes a selected %s with %s", (_label, key, target) => {
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Before" }] },
          target,
          { type: "paragraph", content: [{ type: "text", text: "After" }] },
        ],
      }),
    );
    const [, selected] = topLevelBlocks(editor);
    fireEvent.click(blockHandle(editor, 1));
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(editor.state.selection.from).toBe(selected.pos);

    const event = new KeyboardEvent("keydown", { key, bubbles: true });
    editor.view.dom.dispatchEvent(event);

    expect(topLevelBlocks(editor).map((block) => block.type)).toEqual(["paragraph", "paragraph"]);
    expect(editor.state.doc.textContent).toBe("BeforeAfter");
  });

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

describe("blockControls gutter coverage", () => {
  it("shows the controls of any structural block under the pointer, and keeps no others", () => {
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Text" }] },
          { type: "codeBlock", content: [{ type: "text", text: "code" }] },
          { type: "horizontalRule" },
          {
            type: "table",
            content: [
              {
                type: "tableRow",
                content: [{ type: "tableCell", content: [{ type: "paragraph" }] }],
              },
            ],
          },
          {
            type: "taskList",
            content: [
              {
                type: "taskItem",
                attrs: { checked: false },
                content: [{ type: "paragraph", content: [{ type: "text", text: "Task" }] }],
              },
            ],
          },
          {
            type: "callout",
            attrs: { calloutType: "note", title: "", fold: "" },
            content: [{ type: "paragraph" }],
          },
          { type: "mathBlock", attrs: { tex: "x" } },
        ],
      }),
    );

    const all = () => editor.view.dom.querySelectorAll(".dohc-block-affordance");
    editor.state.doc.forEach((_node, pos) => {
      const shown = hover(editor, deepestElement(editor, pos));
      expect(shown).toHaveLength(1);
      expect(shown[0]!.parentElement).toBe(editor.view.dom);
      expect(blockAfter(shown[0]!)).toBe(editor.view.nodeDOM(pos));
      // The pointer's block and the caret's block have controls, and no other.
      expect(all().length).toBeLessThanOrEqual(2);
    });
    // The pointer on the controls themselves keeps them.
    const shown = blockControls(editor, 2);
    expect(hover(editor, shown)).toEqual([shown]);

    editor.view.dom.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(visibleControls(editor)).toEqual([]);
    // The caret's block keeps its controls, hidden, so the keyboard reaches them.
    expect(all()).toHaveLength(1);
    expect(blockAfter(all()[0]!)).toBe(editor.view.nodeDOM(0));
  });

  it("marks each gutter with what its block hangs left of its text, and replaces it when the block changes kind or digits", () => {
    const text = (value: string) => [{ type: "text", text: value }];
    const items = (type: string, attrs: Record<string, unknown> = {}) => ({
      type: type === "taskList" ? "taskItem" : "listItem",
      attrs,
      content: [{ type: "paragraph", content: text("Item") }],
    });
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [
          { type: "paragraph", content: text("Text") },
          { type: "bulletList", content: [items("bulletList")] },
          { type: "orderedList", content: [items("orderedList")] },
          { type: "orderedList", attrs: { start: 9 }, content: [items("orderedList")] },
          { type: "orderedList", attrs: { start: 10 }, content: [items("orderedList")] },
          { type: "taskList", content: [items("taskList", { checked: false })] },
          { type: "blockquote", content: [{ type: "paragraph", content: text("Quote") }] },
          { type: "codeBlock", content: text("code") },
          { type: "callout", content: [{ type: "paragraph", content: text("Note") }] },
          {
            type: "table",
            content: [
              {
                type: "tableRow",
                content: [
                  { type: "tableCell", content: [{ type: "paragraph", content: text("Cell") }] },
                ],
              },
            ],
          },
          { type: "horizontalRule" },
        ],
      }),
    );
    const gutter = (index: number) => blockControls(editor, index);
    // A task list's checkbox starts on the text edge, so it hangs nothing.
    expect(topLevelBlocks(editor).map((_block, index) => gutter(index).dataset.hang)).toEqual([
      undefined,
      "bullet",
      "number",
      "number",
      "number",
      undefined,
      "bar",
      "frame",
      "frame",
      "table",
      undefined,
    ]);
    const digits = () =>
      [2, 3, 4].map((index) => gutter(index).style.getPropertyValue("--dohc-block-digits"));
    expect(digits()).toEqual(["1", "1", "2"]);

    // An edit elsewhere keeps the shown controls.
    const list = gutter(1);
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: "paragraph",
      content: text("Last"),
    });
    expect(gutter(1)).toBe(list);
    const nine = gutter(3);
    let ninePos = 0;
    editor.state.doc.forEach((node, offset) => {
      if (node.attrs.start === 9) ninePos = offset;
    });
    editor.view.dispatch(editor.state.tr.setNodeAttribute(ninePos, "start", 10));
    expect(gutter(3)).not.toBe(nine);
    expect(digits()).toEqual(["1", "2", "2"]);
    const paragraph = gutter(0);
    turnBlockInto(editor, 0, "bulleted-list");
    expect(gutter(0)).not.toBe(paragraph);
    expect(gutter(0).dataset.hang).toBe("bullet");
  });

  it("shows the gutter of the block under the pointer, first to last, nested, and across edits", () => {
    const text = (value: string) => [{ type: "text", text: value }];
    const item = (value: string, nested?: Record<string, unknown>) => ({
      type: "listItem",
      content: [{ type: "paragraph", content: text(value) }, ...(nested ? [nested] : [])],
    });
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [
          { type: "paragraph", content: text("First") },
          {
            type: "bulletList",
            content: [item("Outer", { type: "bulletList", content: [item("Inner")] })],
          },
          {
            type: "table",
            content: [
              {
                type: "tableRow",
                content: [
                  { type: "tableCell", content: [{ type: "paragraph", content: text("Cell") }] },
                ],
              },
            ],
          },
          { type: "codeBlock", content: text("code") },
          { type: "paragraph", content: text("Last") },
        ],
      }),
    );
    // The block whose controls show with the pointer over `target`.
    const shownFor = (target: Element) => hover(editor, target).map(blockAfter);
    const block = (index: number) => editor.view.nodeDOM(topLevelBlocks(editor)[index]!.pos);
    const inner = () => editor.view.dom.querySelector("ul ul p")!;
    const first = () => editor.view.dom.querySelector("p")!;
    const cell = () => editor.view.dom.querySelector("td p")!;

    expect(shownFor(first())).toEqual([block(0)]);
    expect(shownFor(inner())).toEqual([block(1)]);
    expect(shownFor(cell())).toEqual([block(2)]);
    expect(shownFor(editor.view.dom.querySelector("pre code")!)).toEqual([block(3)]);
    expect(shownFor(editor.view.dom.lastElementChild!)).toEqual([block(4)]);
    expect(hover(editor, editor.view.dom)).toEqual([]);

    const tablePos = topLevelBlocks(editor)[2]!.pos;
    editor.view.dispatch(
      editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(tablePos))),
    );
    const [table] = hover(editor, cell());
    expect(table!.nextElementSibling?.className).toContain("ProseMirror-gapcursor");
    expect(blockAfter(table!)).toBe(block(2));

    editor.commands.insertContentAt(0, { type: "paragraph", content: text("Above") });
    expect(shownFor(inner())).toEqual([block(2)]);
    expect(shownFor(editor.view.dom.lastElementChild!)).toEqual([block(5)]);
    editor.commands.undo();
    expect(shownFor(inner())).toEqual([block(1)]);
    expect(shownFor(first())).toEqual([block(0)]);
    editor.commands.redo();
    expect(shownFor(first())).toEqual([block(0)]);
    expect(shownFor(inner())).toEqual([block(2)]);
  });

  const paragraphs = (count: number) =>
    makeEditorWithControls({
      type: "doc",
      content: Array.from({ length: count }, (_, index) => ({
        type: "paragraph",
        content: [{ type: "text", text: `Paragraph ${index}` }],
      })),
    });

  it("keeps two sets of controls at most in a long note, through pointer moves and typing", () => {
    const editor = track(paragraphs(300));
    const all = () => editor.view.dom.querySelectorAll(".dohc-block-affordance");
    expect(all()).toHaveLength(1);
    for (const index of [0, 150, 299, 7]) {
      blockControls(editor, index);
      expect(all().length).toBeLessThanOrEqual(2);
    }
    editor.commands.setTextSelection(topLevelBlocks(editor)[200]!.pos + 2);
    editor.commands.insertContent("typed");
    expect(all()).toHaveLength(2);
    expect(Array.from(all(), blockAfter)).toEqual([
      editor.view.nodeDOM(topLevelBlocks(editor)[7]!.pos),
      editor.view.nodeDOM(topLevelBlocks(editor)[200]!.pos),
    ]);
  });

  it("leaves the controls where they are while a mouse button is down", () => {
    const editor = track(paragraphs(3));
    const first = blockControls(editor, 0);
    const second = editor.view.nodeDOM(topLevelBlocks(editor)[1]!.pos) as Element;
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
    expect(visibleControls(editor)).toEqual([first]);
    // A selection dragged out past the editor's edge leaves with the button down.
    editor.view.dom.dispatchEvent(new MouseEvent("mouseleave", { buttons: 1 }));
    expect(visibleControls(editor)).toEqual([first]);
    expect(hover(editor, second).map(blockAfter)).toEqual([second]);
  });

  it("leaves Enter and Space on a focused control to the control", () => {
    const editor = track(paragraphs(3));
    editor.commands.setTextSelection(topLevelBlocks(editor)[1]!.pos + 3);
    const before = editor.getJSON();
    const handle = blockHandle(editor, 1);
    for (const key of ["Enter", " "]) {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    }
    // The editor did not split the paragraph the caret is in.
    expect(editor.getJSON()).toEqual(before);
  });

  it("hides the controls when a held button is let go outside the editor", () => {
    const editor = track(paragraphs(3));
    blockControls(editor, 0);
    editor.view.dom.dispatchEvent(new MouseEvent("mouseleave", { buttons: 1 }));
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(visibleControls(editor)).toEqual([]);
  });

  it("keeps the handle whose menu is open while the pointer moves away", () => {
    const editor = track(paragraphs(3));
    const controls = blockControls(editor, 1);
    const handle = controls.querySelector(".dohc-block-handle")!;
    // The open menu marks the handle that opened it.
    handle.setAttribute("aria-expanded", "true");
    const first = editor.view.nodeDOM(0) as Element;
    expect(hover(editor, first)).toEqual([controls]);
    editor.view.dom.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(visibleControls(editor)).toEqual([controls]);

    handle.setAttribute("aria-expanded", "false");
    expect(hover(editor, first).map(blockAfter)).toEqual([first]);
    expect(controls.isConnected).toBe(false);
  });

  it("shows no gutter over a Mermaid preview, which sits between the next block's gutter and that block", () => {
    const editor = track(
      makeEditorWithControls(
        {
          type: "doc",
          content: [
            {
              type: "codeBlock",
              attrs: { language: "mermaid" },
              content: [{ type: "text", text: "graph TD; A-->B" }],
            },
            { type: "paragraph", content: [{ type: "text", text: "After" }] },
          ],
        },
        [makeMermaidPreviewPlugin(async () => ({ svg: "<svg></svg>" }))],
      ),
    );
    const preview = editor.view.dom.querySelector<HTMLElement>(".dohc-mermaid-preview")!;
    const fence = editor.view.dom.querySelector("pre")!;
    const paragraph = editor.view.dom.lastElementChild!;

    expect(hover(editor, fence).map(blockAfter)).toEqual([fence]);
    expect(hover(editor, preview)).toEqual([]);
    const [paragraphGutter] = hover(editor, paragraph);
    expect(paragraphGutter!.nextElementSibling).toBe(preview);
    expect(blockAfter(paragraphGutter!)).toBe(paragraph);
    expect(hover(editor, preview)).toEqual([]);
  });

  it("finds a block's gutter past another plugin's widget, and shows none over that widget", () => {
    const other = new Plugin({
      props: {
        decorations: (state) => {
          const widgets: Decoration[] = [];
          state.doc.forEach((_node, pos) => {
            widgets.push(
              Decoration.widget(
                pos,
                () => {
                  const span = document.createElement("span");
                  span.className = "test-widget";
                  span.textContent = "widget";
                  return span;
                },
                { side: 0, key: "test-widget" },
              ),
            );
          });
          return DecorationSet.create(state.doc, widgets);
        },
      },
    });
    const text = (value: string) => [{ type: "text", text: value }];
    const editor = track(
      makeEditorWithControls(
        {
          type: "doc",
          content: [
            { type: "paragraph", content: text("First") },
            { type: "paragraph", content: text("Last") },
          ],
        },
        [other],
      ),
    );
    const widgets = Array.from(editor.view.dom.querySelectorAll<HTMLElement>(".test-widget"));

    editor.state.doc.forEach((_node, pos, index) => {
      const block = editor.view.nodeDOM(pos) as Element;
      const shown = hover(editor, block);
      expect(shown.map(blockAfter)).toEqual([block]);
      expect(shown[0]!.nextElementSibling).toBe(widgets[index]);
      expect(hover(editor, widgets[index]!)).toEqual([]);
    });
  });
});

describe("blockControls turn into", () => {
  it("turns a paragraph into a heading 1", () => {
    const editor = track(makeEditor("Note"));
    turnBlockInto(editor, 0, "heading-1");
    const first = editor.getJSON().content?.[0];
    expect(first?.type).toBe("heading");
    expect(first?.attrs?.level).toBe(1);
    expect(editor.state.doc.child(0).textContent).toBe("Note");
  });

  it("turns a heading back into a paragraph", () => {
    const editor = track(makeEditor("# Heading"));
    turnBlockInto(editor, 0, "paragraph");
    expect(editor.getJSON().content?.[0]?.type).toBe("paragraph");
    expect(editor.state.doc.child(0).textContent).toBe("Heading");
  });

  it("turns a paragraph into a bulleted list (list item)", () => {
    const editor = track(makeEditor("Item"));
    turnBlockInto(editor, 0, "bulleted-list");
    const list = editor.getJSON().content?.[0];
    expect(list?.type).toBe("bulletList");
    expect(list?.content?.[0]?.type).toBe("listItem");
    expect(editor.state.doc.textContent).toBe("Item");
  });

  it("turns a paragraph into a todo list", () => {
    const editor = track(makeEditor("Task"));
    turnBlockInto(editor, 0, "task-list");
    const list = editor.getJSON().content?.[0];
    expect(list?.type).toBe("taskList");
    expect(list?.content?.[0]?.type).toBe("taskItem");
  });

  it.each([
    ["Text", "paragraph"],
    ["## Heading", "heading-2"],
    ["- Item", "bulleted-list"],
    ["```\ncode\n```", "code-block"],
    ["> [!note] Title\n> hello", "callout"],
    ["- [ ] Task", "task-list"],
    ["> Quote", "quote"],
  ] as const)("leaves %s alone when its own type is picked", (markdown, id) => {
    const editor = track(makeEditor(markdown));
    const before = editor.state.doc;
    turnBlockInto(editor, 0, id);
    expect(editor.state.doc.eq(before)).toBe(true);
  });
});

describe("blockControls turn-into dropdown (bubble menu) command path", () => {
  it("keeps option clicks inside a shadow-root dropdown", () => {
    const editor = track(makeEditor("Some text"));
    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    const view = render(
      createElement(TurnIntoMenu, { editor, activeId: turnIntoIdAt(editor.state.selection.$from) }),
      {
        container: shadow as unknown as HTMLElement,
      },
    );

    fireEvent.click(view.getByTitle("Turn into"));
    const heading = view.getByRole("option", { name: /Heading 1/ });
    heading.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
    heading.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));

    expect(editor.getJSON().content?.[0]?.type).toBe("heading");
    expect(editor.getJSON().content?.[0]?.attrs?.level).toBe(1);
    host.remove();
  });

  it("resolves the top-level block position from a selection nested in its text", () => {
    const editor = track(makeEditor("Hello world"));
    editor.commands.setTextSelection(5);
    expect(topLevelBlockPos(editor)).toBe(0);
  });

  it("resolves the top-level block position from the second block in the doc", () => {
    const editor = track(makeEditor("First\n\nSecond"));
    const [, second] = topLevelBlocks(editor);
    editor.commands.setTextSelection(second.pos + 2);
    expect(topLevelBlockPos(editor)).toBe(second.pos);
  });

  it("reports the active turn-into entry for the block the selection sits in", () => {
    const editor = track(makeEditor("# Heading"));
    editor.commands.setTextSelection(3);
    expect(turnIntoIdAt(editor.state.selection.$from)).toBe("heading-1");
  });

  it("reports paragraph as the default active entry for plain text", () => {
    const editor = track(makeEditor("Just text"));
    editor.commands.setTextSelection(3);
    expect(turnIntoIdAt(editor.state.selection.$from)).toBe("paragraph");
  });

  it("converts paragraph -> heading using the position resolved from selection", () => {
    const editor = track(makeEditor("Some text"));
    editor.commands.setTextSelection(5);
    const pos = topLevelBlockPos(editor);
    expect(pos).not.toBeNull();
    turnBlockInto(editor, pos!, "heading-2");
    const first = editor.getJSON().content?.[0];
    expect(first?.type).toBe("heading");
    expect(first?.attrs?.level).toBe(2);
    expect(turnIntoIdAt(editor.state.selection.$from)).toBe("heading-2");
  });

  it("converts heading -> todo list using the position resolved from selection", () => {
    const editor = track(makeEditor("## Section"));
    editor.commands.setTextSelection(4);
    const pos = topLevelBlockPos(editor);
    expect(pos).not.toBeNull();
    turnBlockInto(editor, pos!, "task-list");
    const list = editor.getJSON().content?.[0];
    expect(list?.type).toBe("taskList");
    expect(turnIntoIdAt(editor.state.selection.$from)).toBe("task-list");
  });

  it("keeps TURN_INTO_ENTRIES' labels/order identical to the block menu's turn-into section", () => {
    expect(TURN_INTO_ENTRIES.map((entry) => entry.label)).toEqual([
      "Text",
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Bulleted list",
      "Numbered list",
      "Todo list",
      "Quote",
      "Code block",
      "Callout",
    ]);
  });

  it("converts multi-block selections, supports code block and callout, and stays idempotent", () => {
    const editor = track(makeEditor("First\n\nSecond"));
    editor.commands.setTextSelection({ from: 2, to: 12 });
    turnSelectionInto(editor, "heading-2");
    expect(editor.getJSON().content?.map((n) => [n.type, n.attrs?.level])).toEqual([
      ["heading", 2],
      ["heading", 2],
    ]);

    // Idempotent: re-selecting Heading 2 keeps Heading 2.
    turnSelectionInto(editor, "heading-2");
    expect(editor.getJSON().content?.map((n) => [n.type, n.attrs?.level])).toEqual([
      ["heading", 2],
      ["heading", 2],
    ]);

    // Code block + idempotency.
    editor.commands.setTextSelection(2);
    turnSelectionInto(editor, "code-block");
    expect(editor.getJSON().content?.[0]?.type).toBe("codeBlock");
    expect(turnIntoIdAt(editor.state.selection.$from)).toBe("code-block");
    turnSelectionInto(editor, "code-block");
    expect(editor.getJSON().content?.[0]?.type).toBe("codeBlock");

    // Turn back to paragraph, then wrap in callout, then lift out to paragraph.
    turnSelectionInto(editor, "paragraph");
    expect(editor.getJSON().content?.[0]?.type).toBe("paragraph");
    turnSelectionInto(editor, "callout");
    expect(editor.getJSON().content?.[0]?.type).toBe("callout");
    expect(turnIntoIdAt(editor.state.selection.$from)).toBe("callout");
    turnSelectionInto(editor, "callout");
    expect(editor.getJSON().content?.[0]?.type).toBe("callout");
    turnSelectionInto(editor, "paragraph");
    expect(editor.getJSON().content?.[0]?.type).toBe("paragraph");
  });

  it("opens the gutter slash menu without mutating the document until typing or picking a block", () => {
    const editor = track(makeEditor("Hello"));
    const opened = vi.fn();
    insertBlockAfter(editor, 0, opened);
    expect(topLevelBlocks(editor).map((b) => b.type)).toEqual(["paragraph"]);
    expect(editor.state.doc.textContent).toBe("Hello");
    expect(opened).toHaveBeenCalledOnce();
  });

  it("renders crisp SVG icons inside gutter + and drag handle buttons", () => {
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Item" }] }],
      }),
    );
    const controls = blockControls(editor, 0);
    expect(controls.querySelector(".dohc-block-plus svg")).not.toBeNull();
    expect(controls.querySelector(".dohc-block-handle svg")).not.toBeNull();
  });
});

describe("resolveTurnIntoDropdown", () => {
  it("opens below the trigger when the viewport has room", () => {
    expect(
      resolveTurnIntoDropdown({ left: 100, top: 100, bottom: 126 }, { width: 1024, height: 768 }),
    ).toEqual({ placement: "below", maxHeight: 320 });
  });

  it("flips above with a fitted max height near the viewport bottom", () => {
    expect(
      resolveTurnIntoDropdown({ left: 100, top: 300, bottom: 326 }, { width: 1024, height: 400 }),
    ).toEqual({ placement: "above", maxHeight: 282 });
  });
});

describe("TurnIntoMenu dropdown rendering", () => {
  it("opens a listbox with every turn-into option and the resolved placement/max height", () => {
    const editor = track(makeEditor("Hello world"));
    editor.commands.setTextSelection(3);
    render(
      createElement(TurnIntoMenu, { editor, activeId: turnIntoIdAt(editor.state.selection.$from) }),
    );

    fireEvent.click(screen.getByTitle("Turn into"));
    const listbox = screen.getByRole("listbox", { name: "Turn into" });
    // jsdom rects are all-zero -> plenty of room below at the default
    // viewport, so the dropdown gets its full height, uncapped by the bar.
    expect(listbox.getAttribute("data-placement")).toBe("below");
    expect(listbox.style.maxHeight).toBe("320px");
    for (const entry of TURN_INTO_ENTRIES) {
      expect(within(listbox).getByText(entry.label)).toBeTruthy();
    }
  });

  it("converts the selection's block when an option is clicked", () => {
    const editor = track(makeEditor("Some text"));
    editor.commands.setTextSelection(3);
    render(
      createElement(TurnIntoMenu, { editor, activeId: turnIntoIdAt(editor.state.selection.$from) }),
    );

    fireEvent.click(screen.getByTitle("Turn into"));
    const listbox = screen.getByRole("listbox", { name: "Turn into" });
    fireEvent.click(within(listbox).getByText("Heading 1"));

    expect(screen.queryByRole("listbox")).toBeNull();
    const first = editor.getJSON().content?.[0];
    expect(first?.type).toBe("heading");
    expect(first?.attrs?.level).toBe(1);
  });

  it("closes on Escape", async () => {
    const editor = track(makeEditor("Hello"));
    editor.commands.setTextSelection(3);
    const { container } = render(
      createElement(TurnIntoMenu, { editor, activeId: turnIntoIdAt(editor.state.selection.$from) }),
    );
    container.append(editor.view.dom);
    // jsdom has no Range geometry for TipTap's post-focus scrolling.
    editor.view.setProps({ handleScrollToSelection: () => true });

    fireEvent.click(screen.getByTitle("Turn into"));
    const listbox = screen.getByRole("listbox", { name: "Turn into" });
    expect(editor.view.hasFocus()).toBe(false);
    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    await waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  });
});

describe("TurnIntoMenu on the Menu part's recipe", () => {
  it("names its active option, moves by the Menu keys, keeps it in view, and keeps the current type's fill", () => {
    const restore = mockListLayout(150);
    const editor = track(makeEditor("Hello world"));
    editor.commands.setTextSelection(3);
    try {
      render(
        createElement(TurnIntoMenu, {
          editor,
          activeId: turnIntoIdAt(editor.state.selection.$from),
        }),
      );
      fireEvent.click(screen.getByTitle("Turn into"));
      const listbox = screen.getByRole("listbox", { name: "Turn into" });
      const options = within(listbox).getAllByRole("option");
      const text = options[0]!;
      expect(document.activeElement).toBe(listbox);
      expect(listbox.getAttribute("aria-activedescendant")).toBe(text.id);
      expect(text.className.split(" ")).toContain("bg-selected");

      fireEvent.keyDown(listbox, { key: "End" });
      const quote = options.at(-1)!;
      expect(listbox.getAttribute("aria-activedescendant")).toBe(quote.id);
      expect(quote.hasAttribute("data-active")).toBe(true);
      expect(inListView(listbox, quote)).toBe(true);
      expect(text.className.split(" ")).toContain("bg-selected");
      fireEvent.keyDown(listbox, { key: "h" });
      expect(listbox.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
      expect(inListView(listbox, options[1]!)).toBe(true);

      fireEvent.mouseMove(options[3]!, { movementX: 0, movementY: 0 });
      expect(listbox.getAttribute("aria-activedescendant")).toBe(options[1]!.id);

      // Ctrl+N is New page and Ctrl+B the files panel. They reach the shell,
      // which skips a prevented key, and leave the active option alone.
      const shell = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
      window.addEventListener("keydown", shell);
      try {
        for (const letter of ["n", "b"]) {
          expect(fireEvent.keyDown(listbox, { key: letter, ctrlKey: true })).toBe(true);
          expect(fireEvent.keyDown(listbox, { key: letter, metaKey: true })).toBe(true);
        }
      } finally {
        window.removeEventListener("keydown", shell);
      }
      expect(shell).toHaveBeenCalledTimes(4);
      expect(shell.mock.results.every((result) => result.value === false)).toBe(true);
      expect(listbox.getAttribute("aria-activedescendant")).toBe(options[1]!.id);

      fireEvent.keyDown(listbox, { key: " " });
      expect(editor.getJSON().content?.[0]?.attrs?.level).toBe(1);
    } finally {
      restore();
    }
  });
});

describe("blockControls copy as markdown", () => {
  it("serializes a heading block to markdown", () => {
    const editor = track(makeEditor("## Section"));
    const node = editor.state.doc.child(0);
    expect(serializeBlockToMarkdown(node)).toBe("## Section");
  });

  it("serializes a paragraph block to markdown", () => {
    const editor = track(makeEditor("Just text"));
    const node = editor.state.doc.child(0);
    expect(serializeBlockToMarkdown(node)).toBe("Just text");
  });

  it("serializes a bulleted list block to markdown", () => {
    const editor = track(makeEditor("- alpha\n- beta"));
    const node = editor.state.doc.child(0);
    const md = serializeBlockToMarkdown(node);
    expect(md).toMatch(/^[-*]\s+alpha$/m);
    expect(md).toMatch(/^[-*]\s+beta$/m);
  });

  it("writes the block markdown to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const editor = track(makeEditor("# Copy me"));
    await copyBlockAsMarkdown(editor, 0);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("# Copy me");
  });
});

describe("blockControls drag payload", () => {
  it("hands the dragged block to DataTransfer and view.dragging as a move", () => {
    const editor = track(
      makeEditorWithControls({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "First" }] },
          {
            type: "heading",
            attrs: { level: 2 },
            content: [{ type: "text", text: "Second" }],
          },
        ],
      }),
    );
    const [, second] = topLevelBlocks(editor);

    const dataTransfer = dragStart(blockHandle(editor, 1));

    // ProseMirror's drop deletes the selection for a move, so the dragged
    // block must be the selection.
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(editor.state.selection.from).toBe(second.pos);
    const dragging = editor.view.dragging;
    expect(dragging?.move).toBe(true);
    expect(dragging?.slice.openStart).toBe(0);
    expect(dragging?.slice.openEnd).toBe(0);
    expect(dragging?.slice.content.childCount).toBe(1);
    expect(dragging?.slice.content.firstChild?.eq(editor.state.doc.child(1))).toBe(true);
    expect(dataTransfer.data.get("text/plain")).toBe("Second");
    expect(dataTransfer.data.get("text/html")).toMatch(/<h2[^>]*>Second<\/h2>/);
    expect(dataTransfer.effectAllowed).toBe("copyMove");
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

  it("hides the parked clone and takes it down with the editor", () => {
    const editor = twoBlockEditor();
    const [handle] = blockHandles(editor);

    dragStart(handle);

    const [ghost] = parkedGhosts();
    expect(ghost?.textContent).toContain("Readable block text");
    expect(ghost?.getAttribute("aria-hidden")).toBe("true");

    // A workspace switch destroys the editor mid-drag, so `dragend` never
    // fires. The clone carries document text into the next workspace's
    // accessibility tree unless the plugin removes it itself.
    editor.destroy();

    expect(parkedGhosts()).toHaveLength(0);
  });

  it("removes the parked clone when the drag ends normally", () => {
    const editor = track(twoBlockEditor());
    const [handle] = blockHandles(editor);

    dragStart(handle);
    expect(parkedGhosts()).toHaveLength(1);

    handle.dispatchEvent(new Event("dragend", { bubbles: true }));

    expect(parkedGhosts()).toHaveLength(0);
  });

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
