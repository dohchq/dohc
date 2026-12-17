// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import * as Y from "yjs";
import { bodySequencePositions } from "./collabPositions";
import { TableKit } from "@tiptap/extension-table";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import {
  DohcMarkdownTable,
  DohcTaskItem,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import * as bodySequenceEditor from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { desktopMarkdownExtensions } from "./extensions";
import {
  CLOSED_SLASH_COMMAND_STATE,
  dismissSlashCommand,
  makeSlashCommandPlugin,
  openGutterSlashCommand,
  runSlashCommand,
  SlashCommandMenu,
  type SlashCommandId,
  type SlashCommandState,
} from "./slashCommands";
import { insertBlockAfter } from "./blockControls";
import { CANVAS_MOVED } from "./floatingMenuPosition";

// Same Range stubs the other picker tests use — the plugin calls
// view.coordsAtPos, which reaches into DOM Range measurement under jsdom.
beforeEach(() => {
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("filterSlashCommands tiered scoring & code suppression", () => {
  it("keeps gutter '+' in pure UI state with zero Y.Doc mutation until typing or picking a block", () => {
    const { editor, ydoc, stateRef, press, peerText, run, destroy } =
      makeSequenceSlashEditor("Hello");
    const syncUpdates: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array) => syncUpdates.push(update));

    // Clicking gutter '+' opens the slash menu without touching the document or emitting any Y.Doc update.
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe("Hello");
    expect(syncUpdates).toHaveLength(0);

    // A remote peer edit while the gutter menu is open followed by Escape leaves zero stray '/'.
    peerText.insert(
      sequenceIndexWhere(peerText, (insert) =>
        typeof insert === "string" && insert.includes("Hello") ? insert.indexOf("Hello") + 5 : -1,
      ),
      " peer",
    );
    press("Escape");
    expect(stateRef.current.open).toBe(false);
    expect(editor.state.doc.textContent).toBe("Hello peer");
    expect(editor.state.doc.textContent).not.toContain("/");

    // Clicking gutter '+' and running a command inserts the new block cleanly after the target block.
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    run("heading-1");
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("Hello peer");
    expect(editor.state.doc.child(1).type.name).toBe("heading");
    expect(editor.state.doc.child(1).attrs.level).toBe(1);

    // Clicking gutter '+' then typing 'h' materializes '/h' so filtering works seamlessly.
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    press("h");
    expect(stateRef.current).toMatchObject({ open: true, query: "h" });
    expect(editor.state.doc.child(1).textContent).toBe("/h");

    // Outside-click dismiss on a fresh gutter open leaves zero doc edit.
    const before = editor.state.doc;
    press("Escape");
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    dismissSlashCommand(editor.view);
    expect(stateRef.current.open).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);

    destroy();
  });
});

function sequenceDoc(seed: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  declareBodySequence(doc);
  Y.applyUpdate(doc, seed);
  return doc;
}

function sequenceIndexWhere(text: Y.Text, found: (insert: string | object) => number): number {
  let index = 0;
  for (const { insert } of text.toDelta() as Array<{ insert: string | object }>) {
    const at = found(insert);
    if (at >= 0) return index + at;
    index += typeof insert === "string" ? insert.length : 1;
  }
  throw new Error("The sequence holds nothing like that.");
}

function makeSequenceSlashEditor(markdown: string) {
  const seed = Y.encodeStateAsUpdate(markdownToYDoc(markdown));
  const ydoc = sequenceDoc(seed);
  const peer = sequenceDoc(seed);
  ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "relay") Y.applyUpdate(peer, update, "relay");
  });
  peer.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "relay") Y.applyUpdate(ydoc, update, "relay");
  });
  const stateRef: { current: SlashCommandState } = { current: CLOSED_SLASH_COMMAND_STATE };
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      ...desktopMarkdownExtensions,
      StarterKit.configure({
        trailingNode: false,
        undoRedo: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
      }),
      MarkdownBulletList,
      MarkdownListItem,
      MarkdownOrderedList,
      MarkdownTaskList,
      DohcTaskItem,
      TableKit.configure({ table: false }),
      DohcMarkdownTable,
      BodySequence.configure({
        sequence: ydoc.getText("sequence"),
        containers: ydoc.getMap("containers"),
      }),
      Extension.create({
        name: "dohcTestSlash",
        addProseMirrorPlugins() {
          return [
            makeSlashCommandPlugin({
              stateRef,
              setState: (next) => {
                stateRef.current = typeof next === "function" ? next(stateRef.current) : next;
              },
              runCommandRef: { current: () => {} },
              positions: bodySequencePositions(ydoc, { BodySequence, editor: bodySequenceEditor }),
            }),
          ];
        },
      }),
    ],
  });
  const peerText = peer.getText("sequence");
  const editLead = () =>
    peerText.insert(
      sequenceIndexWhere(peerText, (insert) =>
        typeof insert === "string" && insert.includes("Lead") ? insert.indexOf("Lead") + 4 : -1,
      ),
      " edited",
    );
  const run = (id: SlashCommandId) =>
    runSlashCommand(editor, id, stateRef.current, (next) => {
      stateRef.current = typeof next === "function" ? next(stateRef.current) : next;
    });
  const press = (key: string): KeyboardEvent => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    editor.view.dom.dispatchEvent(event);
    return event;
  };
  const destroy = () => {
    editor.destroy();
    ydoc.destroy();
    peer.destroy();
  };
  return { editor, ydoc, stateRef, peerText, editLead, run, press, destroy };
}

describe("SlashCommandMenu — a scroll around the caret", () => {
  const at = (top: number) => ({ left: 40, right: 40, top, bottom: top + 16 });

  function mountMenu(content = "<p>Notes</p>") {
    const stateRef = { current: CLOSED_SLASH_COMMAND_STATE as SlashCommandState };
    const shown: { set?: (state: SlashCommandState) => void } = {};
    const mounted = { caret: at(300), afterMeasure: () => {} };
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: [
        StarterKit,
        Extension.create({
          name: "dohcTestSlash",
          addProseMirrorPlugins: () => [
            makeSlashCommandPlugin({
              stateRef,
              setState: (next) => {
                stateRef.current = typeof next === "function" ? next(stateRef.current) : next;
                mounted.afterMeasure();
                shown.set?.(stateRef.current);
              },
              runCommandRef: { current: () => {} },
            }),
          ],
        }),
      ],
      content,
    });
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation(() => mounted.caret);
    const onDismiss = vi.fn();
    function Menu() {
      const [state, setState] = useState(stateRef.current);
      useLayoutEffect(() => {
        shown.set = setState;
      }, []);
      return (
        <SlashCommandMenu
          state={state}
          view={editor.view}
          onSelect={() => {}}
          onHover={() => {}}
          onDismiss={onDismiss}
        />
      );
    }
    render(<Menu />);
    const menu = () => screen.getByRole("listbox", { name: "Slash commands" });
    return { mounted, editor, onDismiss, menu };
  }

  it("moves with the caret when the note scrolls it into view after the menu opened", () => {
    const { mounted, editor, onDismiss, menu } = mountMenu();
    act(() => void editor.commands.insertContent(" /"));
    const before = menu().style.top;

    mounted.caret = at(200);
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(menu().style.top).not.toBe(before);
    editor.destroy();
  });

  it("opens beside the caret when the note scrolls to it before the menu draws", () => {
    const { mounted, editor, onDismiss, menu } = mountMenu();
    // ProseMirror scrolls to the caret after the plugin measures the menu.
    mounted.afterMeasure = () => (mounted.caret = at(200));
    act(() => void editor.commands.insertContent(" /"));

    expect(menu().style.top).toBe("222px");
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(menu().style.top).toBe("222px");
    editor.destroy();
  });

  it("from the gutter +, stays open while its line shows and closes once the line leaves", () => {
    const { editor, onDismiss } = mountMenu("<p>Notes</p><p>Next</p>");
    // The line starts at 0, and the next one at 7.
    const tops = { line: 300, next: 322 };
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos) =>
      at(pos < 7 ? tops.line : tops.next),
    );
    act(() => openGutterSlashCommand(editor.view, { blockPos: 0, reuseEmpty: false }));

    // The window is 768 px tall. The next line goes below it, and this one stays.
    tops.line = 740;
    tops.next = 770;
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).not.toHaveBeenCalled();

    // This line goes above the window, and the next one shows.
    tops.line = -10;
    tops.next = 12;
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    editor.destroy();
  });

  it("from the gutter +, opens under the block's first line, even when the block is taller than the view", () => {
    const { editor, menu } = mountMenu("<p>Notes</p><p>Next</p>");
    // A 1200 px block whose first line, where the + sits, is at 100.
    const block = editor.view.nodeDOM(0) as HTMLElement;
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 100, 600, 1200));
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos) => at(pos < 7 ? 100 : 1310));
    act(() => openGutterSlashCommand(editor.view, { blockPos: 0, reuseEmpty: false }));

    expect(menu().style.top).toBe("122px");
    editor.destroy();
  });

  it("follows the caret when the canvas pans the note, and closes when it pans away", () => {
    const { mounted, editor, onDismiss, menu } = mountMenu();
    act(() => void editor.commands.insertContent(" /"));

    mounted.caret = at(200);
    act(() => void window.dispatchEvent(new Event(CANVAS_MOVED)));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(menu().style.top).toBe("222px");

    mounted.caret = at(-100);
    act(() => void window.dispatchEvent(new Event(CANVAS_MOVED)));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    editor.destroy();
  });
});
