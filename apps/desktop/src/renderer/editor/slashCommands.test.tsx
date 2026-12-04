// @vitest-environment jsdom
import { createElement, useEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AnyExtension, Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Collaboration } from "@tiptap/extension-collaboration";
import * as yTiptap from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { bodySequencePositions, yTiptapPositions } from "./collabPositions";
import { TableKit } from "@tiptap/extension-table";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import {
  DohcMarkdownTable,
  DohcRawInline,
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
  filterSlashCommands,
  makeSlashCommandPlugin,
  runSlashCommand,
  SlashCommandMenu,
  type SlashCommandId,
  type SlashCommandState,
} from "./slashCommands";
import { insertBlockAfter } from "./blockControls";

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

import { inListView, mockListLayout } from "../ui/listLayout.testSupport";

const OPEN_STATE_BASE = {
  open: true as const,
  from: 1,
  to: 2,
  query: "",
  selected: 0,
  x: 100,
  y: 40,
  bottom: null,
  maxHeight: 320,
  placement: "below" as const,
};

function Harness({
  onEditor,
  onState,
}: {
  onEditor: (editor: Editor) => void;
  onState: (state: SlashCommandState) => void;
}) {
  const [slashState, setSlashState] = useState<SlashCommandState>(CLOSED_SLASH_COMMAND_STATE);
  const slashStateRef = useRef<SlashCommandState>(slashState);
  const runCommandRef = useRef<(id: SlashCommandId) => void>(() => {});
  const editorRef = useRef<Editor | null>(null);

  useEffect(() => {
    slashStateRef.current = slashState;
  }, [slashState]);

  useEffect(() => {
    onState(slashState);
  }, [slashState, onState]);

  if (!editorRef.current) {
    const extension = Extension.create({
      name: "dohcTestSlash",
      addProseMirrorPlugins() {
        return [
          makeSlashCommandPlugin({
            stateRef: slashStateRef,
            setState: setSlashState,
            runCommandRef,
          }),
        ];
      },
    });
    editorRef.current = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit.configure({ trailingNode: false }), extension],
      content: "<p></p>",
    });
    onEditor(editorRef.current);
  }

  return createElement(SlashCommandMenu, {
    state: slashState,
    onSelect: () => {},
    onHover: () => {},
  });
}

describe("slash menu render stability", () => {
  it("keeps the menu mounted (same DOM node) while the query is typed", () => {
    let editor: Editor | null = null;
    const states: SlashCommandState[] = [];

    const { container } = render(
      createElement(Harness, {
        onEditor: (instance) => {
          editor = instance;
        },
        onState: (state) => states.push(state),
      }),
    );

    const type = (text: string) => {
      act(() => {
        editor!.commands.insertContent(text);
      });
    };

    type("/");
    const menuAfterOpen = container.querySelector(".dohc-slash-menu");
    expect(menuAfterOpen).not.toBeNull();

    type("h");
    type("e");

    const menuAfterTyping = container.querySelector(".dohc-slash-menu");
    expect(menuAfterTyping).not.toBeNull();
    // Same element instance — the menu must update in place, not remount
    // (a remount replays the pop-in animation, which reads as flicker).
    expect(menuAfterTyping).toBe(menuAfterOpen);

    const openFlags = states.map((state) => state.open);
    const firstOpen = openFlags.indexOf(true);
    expect(firstOpen).toBeGreaterThanOrEqual(0);
    for (let i = firstOpen; i < openFlags.length; i++) {
      expect(openFlags[i]).toBe(true);
    }

    act(() => editor!.destroy());
  });
});

function makeSlashEditor(ydoc?: Y.Doc, extra: AnyExtension[] = []) {
  const stateRef: { current: SlashCommandState } = { current: CLOSED_SLASH_COMMAND_STATE };
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false, undoRedo: false }),
      ...extra,
      ...(ydoc ? [Collaboration.configure({ document: ydoc })] : []),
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
              positions: ydoc ? yTiptapPositions(yTiptap) : null,
            }),
          ];
        },
      }),
    ],
    ...(ydoc ? {} : { content: "<p></p>" }),
  });
  const press = (key: string): KeyboardEvent => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    editor.view.dom.dispatchEvent(event);
    return event;
  };
  return { editor, stateRef, press };
}

describe("Escape on the slash menu", () => {
  it("closes it, keeps the typed text, and keeps it closed while the query is typed", () => {
    const { editor, stateRef, press } = makeSlashEditor();
    editor.commands.insertContent("/he");
    expect(stateRef.current.open).toBe(true);

    expect(press("Escape").defaultPrevented).toBe(true);
    expect(stateRef.current.open).toBe(false);
    expect(editor.state.doc.textContent).toBe("/he");

    editor.commands.insertContent("a");
    editor.commands.insertContent("d");
    expect(editor.state.doc.textContent).toBe("/head");
    expect(stateRef.current.open).toBe(false);
    expect(press("Escape").defaultPrevented).toBe(false);
    editor.destroy();
  });

  it("opens again for a fresh /", () => {
    const { editor, stateRef, press } = makeSlashEditor();
    editor.commands.insertContent("/he");
    press("Escape");
    editor.commands.insertContent("x");
    expect(stateRef.current.open).toBe(false);

    editor.commands.insertContent(" /");
    expect(stateRef.current).toMatchObject({ open: true, from: 6, query: "" });
    editor.destroy();
  });

  it("opens again when the caret leaves the trigger and comes back", () => {
    const { editor, stateRef, press } = makeSlashEditor();
    editor.commands.insertContent("/head");
    press("Escape");
    editor.commands.setTextSelection(4);
    expect(stateRef.current.open).toBe(false);

    editor.commands.setTextSelection(1);
    expect(stateRef.current.open).toBe(false);
    editor.commands.setTextSelection(6);
    expect(stateRef.current).toMatchObject({ open: true, from: 1, query: "head" });
    editor.destroy();
  });
});

describe("the slash trigger after an inline atom", () => {
  // A sealed piece's text is its source, so text offsets and positions differ.
  it.each(["<kbd>", "&nbsp;"])("finds the / after a sealed %s", (source) => {
    const { editor, stateRef } = makeSlashEditor(undefined, [DohcRawInline]);
    editor.commands.insertContent([
      { type: "text", text: "Press " },
      { type: "rawInline", attrs: { source } },
      { type: "text", text: "K /he" },
    ]);
    // "Press " fills 1-6, the piece 7, "K " 8-9, so the / is at 10.
    expect(stateRef.current).toMatchObject({ open: true, from: 10, query: "he" });
    editor.destroy();
  });

  it("finds the / that starts a line after a hard break", () => {
    const { editor, stateRef } = makeSlashEditor();
    editor.commands.insertContent([
      { type: "text", text: "a" },
      { type: "hardBreak" },
      { type: "text", text: "/he" },
    ]);
    expect(stateRef.current).toMatchObject({ open: true, from: 3, query: "he" });
    editor.destroy();
  });
});

// A collaborator's edits arrive through Y.js, which replaces the whole
// document in the editor and restores the caret.
describe("Escape on the slash menu in a shared document", () => {
  const docs: Y.Doc[] = [];
  afterEach(() => {
    for (const doc of docs.splice(0)) doc.destroy();
  });

  function makeSharedSlashEditor() {
    const ydoc = new Y.Doc();
    const peer = new Y.Doc();
    docs.push(ydoc, peer);
    const relay = (from: Y.Doc, to: Y.Doc) =>
      from.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== "relay") Y.applyUpdate(to, update, "relay");
      });
    relay(ydoc, peer);
    relay(peer, ydoc);
    const peerText = (paragraph: number) =>
      (peer.getXmlFragment("default").get(paragraph) as Y.XmlElement).get(0) as Y.XmlText;
    return { ...makeSlashEditor(ydoc), peerText };
  }

  it("stays closed through a collaborator's edit elsewhere", () => {
    const { editor, stateRef, press, peerText } = makeSharedSlashEditor();
    editor.commands.setContent("<p>Intro</p><p>/he</p>");
    editor.commands.setTextSelection(11);
    expect(stateRef.current).toMatchObject({ open: true, from: 8 });
    press("Escape");

    peerText(0).insert(5, ", edited");
    expect(editor.state.doc.textContent).toBe("Intro, edited/he");
    expect(editor.state.selection.from).toBe(19);
    expect(stateRef.current.open).toBe(false);

    editor.commands.insertContent("a");
    expect(stateRef.current.open).toBe(false);
    editor.destroy();
  });

  it("stays closed when a collaborator edits the dismissed query", () => {
    const { editor, stateRef, press, peerText } = makeSharedSlashEditor();
    editor.commands.insertContent("/he");
    press("Escape");

    peerText(0).insert(2, "x");
    expect(editor.state.doc.textContent).toBe("/hxe");
    expect(editor.state.selection.from).toBe(5);
    expect(stateRef.current.open).toBe(false);
    editor.destroy();
  });

  it("opens for a different trigger a collaborator puts in its place", () => {
    const { editor, stateRef, press, peerText } = makeSharedSlashEditor();
    editor.commands.insertContent("/he");
    press("Escape");

    const text = peerText(0);
    text.doc!.transact(() => {
      text.delete(0, 3);
      text.insert(0, "/xx");
    });
    expect(editor.state.doc.textContent).toBe("/xx");
    expect(stateRef.current).toMatchObject({ open: true, from: 1, query: "xx" });
    editor.destroy();
  });

  it("opens for an identical trigger when a collaborator deletes the dismissed one", () => {
    const { editor, stateRef, press, peerText } = makeSharedSlashEditor();
    editor.commands.insertContent("/he /he");
    expect(stateRef.current).toMatchObject({ open: true, from: 5 });
    press("Escape");

    peerText(0).delete(3, 4);
    expect(editor.state.doc.textContent).toBe("/he");
    expect(stateRef.current).toMatchObject({ open: true, from: 1, query: "he" });
    editor.destroy();
  });
});

describe("SlashCommandMenu placement anchoring", () => {
  it("top-anchors below-placement menus at the cursor", () => {
    const { container } = render(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE },
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    const menu = container.querySelector<HTMLElement>(".dohc-slash-menu")!;
    expect(menu.style.top).toBe("40px");
    expect(menu.style.bottom).toBe("");
  });

  it("bottom-anchors above-placement menus so filtering cannot detach them from the cursor", () => {
    const { container } = render(
      createElement(SlashCommandMenu, {
        state: {
          ...OPEN_STATE_BASE,
          y: 174,
          bottom: 106,
          placement: "above",
        },
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    const menu = container.querySelector<HTMLElement>(".dohc-slash-menu")!;
    expect(menu.style.bottom).toBe("106px");
    expect(menu.style.top).toBe("");
  });
});

describe("SlashCommandMenu when something scrolls", () => {
  it("closes when a scroll moves its slash, and not for one that leaves it in place", () => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit.configure({ trailingNode: false })],
      content: "<p>/</p>",
    });
    let top = 200;
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation(() => ({
      left: 40,
      right: 40,
      top,
      bottom: top + 20,
    }));
    const onDismiss = vi.fn();
    render(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE },
        view: editor.view,
        onSelect: () => {},
        onHover: () => {},
        onDismiss,
      }),
    );
    const pane = document.body.appendChild(document.createElement("div"));
    fireEvent.scroll(pane);
    expect(onDismiss).not.toHaveBeenCalled();
    top = 150;
    fireEvent.scroll(screen.getByRole("listbox", { name: "Slash commands" }));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.scroll(pane);
    expect(onDismiss).toHaveBeenCalledOnce();
    editor.destroy();
    pane.remove();
  });
});

describe("SlashCommandMenu on the Menu part's recipe", () => {
  it("marks the active option and scrolls only the list to show it", () => {
    const restore = mockListLayout(200);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const props = { onSelect: () => {}, onHover: () => {} };
      const { rerender } = render(
        createElement(SlashCommandMenu, { state: { ...OPEN_STATE_BASE }, ...props }),
      );
      const list = screen.getByRole("listbox", { name: "Slash commands" });
      const options = screen.getAllByRole("option");
      const last = options.at(-1)!;
      expect(options[0]!.hasAttribute("data-active")).toBe(true);
      expect(inListView(list, last)).toBe(false);

      rerender(
        createElement(SlashCommandMenu, {
          state: { ...OPEN_STATE_BASE, selected: options.length - 1 },
          ...props,
        }),
      );
      expect(last.hasAttribute("data-active")).toBe(true);
      expect(options[0]!.hasAttribute("data-active")).toBe(false);
      expect(inListView(list, last)).toBe(true);
      rerender(
        createElement(SlashCommandMenu, { state: { ...OPEN_STATE_BASE, selected: 0 }, ...props }),
      );
      expect(inListView(list, options[0]!)).toBe(true);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("takes the active option only from a pointer that moves", () => {
    const onHover = vi.fn();
    render(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE },
        onSelect: () => {},
        onHover,
      }),
    );
    const second = screen.getAllByRole("option")[1]!;
    fireEvent.mouseMove(second, { movementX: 0, movementY: 0 });
    expect(onHover).not.toHaveBeenCalled();
    fireEvent.mouseMove(second, { movementX: 0, movementY: 3 });
    expect(onHover).toHaveBeenCalledWith(1);
  });

  it("shows section headers when query is empty and hides them when filtering", () => {
    const { rerender } = render(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE, query: "" },
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    expect(screen.getByText("Basic blocks")).toBeTruthy();
    expect(screen.getByText("Lists")).toBeTruthy();
    expect(screen.getByText("Blocks")).toBeTruthy();
    expect(screen.getByText("Media & links")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Basic blocks" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Lists" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Blocks" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Media & links" })).toBeTruthy();

    rerender(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE, query: "head" },
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    expect(screen.queryByText("Basic blocks")).toBeNull();
  });

  it("dismisses on outside mousedown", () => {
    const onDismiss = vi.fn();
    render(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE },
        onSelect: () => {},
        onHover: () => {},
        onDismiss,
      }),
    );
    fireEvent.mouseDown(screen.getByRole("listbox", { name: "Slash commands" }));
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("filterSlashCommands tiered scoring & code suppression", () => {
  it("ranks label prefixes ahead of alias matches", () => {
    expect(
      filterSlashCommands("t")
        .slice(0, 3)
        .map((c) => c.id),
    ).toEqual(["task-list", "toggle", "table"]);
    expect(filterSlashCommands("d")[0]?.id).toBe("divider");
    expect(filterSlashCommands("i")[0]?.id).toBe("image");
    expect(
      filterSlashCommands("m")
        .slice(0, 2)
        .map((c) => c.id),
    ).toEqual(["math", "mermaid"]);
  });

  it("forgives one slip in a command name, and leaves other words unmatched", () => {
    expect(filterSlashCommands("hedaing")[0]?.id).toBe("heading-1");
    expect(filterSlashCommands("tabel")[0]?.id).toBe("table");
    expect(filterSlashCommands("bulet")[0]?.id).toBe("bulleted-list");
    expect(filterSlashCommands("qoute")[0]?.id).toBe("quote");
    for (const word of ["test", "data", "date", "path", "node", "live", "bin", "users"]) {
      expect(filterSlashCommands(word), word).toEqual([]);
    }
  });

  it("does not trigger inside code blocks or inline code marks", () => {
    const { editor, stateRef } = makeSlashEditor();
    editor.commands.setContent("<pre><code>/he</code></pre>");
    editor.commands.setTextSelection(4);
    expect(stateRef.current.open).toBe(false);

    editor.commands.setContent("<p><code>/he</code></p>");
    editor.commands.setTextSelection(4);
    expect(stateRef.current.open).toBe(false);
    editor.destroy();
  });

  it("keeps gutter '+' in pure UI state with zero Y.Doc mutation until typing or picking a block", () => {
    const ydoc = new Y.Doc();
    const peerDoc = new Y.Doc();
    const syncUpdates: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array) => {
      syncUpdates.push(update);
      Y.applyUpdate(peerDoc, update);
    });
    const { editor, stateRef, press } = makeSlashEditor(ydoc);
    editor.commands.setContent("<p>Hello</p>");
    syncUpdates.length = 0;

    // Clicking gutter '+' opens the slash menu without touching the document or emitting any Y.Doc update.
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.textContent).toBe("Hello");
    expect(syncUpdates).toHaveLength(0);

    // A remote peer edit while the gutter menu is open followed by Escape leaves zero stray '/'.
    const peerBody = peerDoc.getXmlFragment("default");
    const peerParagraph = peerBody.get(0) as Y.XmlElement;
    (peerParagraph.get(0) as Y.XmlText).insert(5, " peer");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peerDoc));
    press("Escape");
    expect(stateRef.current.open).toBe(false);
    expect(editor.state.doc.textContent).toBe("Hello peer");
    expect(editor.state.doc.textContent).not.toContain("/");

    // Clicking gutter '+' and running a command inserts the new block cleanly after the target block.
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    runSlashCommand(editor, "heading-1", stateRef.current, (next) => {
      stateRef.current = typeof next === "function" ? next(stateRef.current) : next;
    });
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

    // Outside-click dismiss on a fresh gutter open leaves zero doc edit, while manually typed '/' stays on Escape.
    editor.commands.setContent("<p></p>");
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    dismissSlashCommand(editor.view);
    expect(stateRef.current.open).toBe(false);
    expect(editor.state.doc.textContent).toBe("");

    editor.commands.insertContent("/");
    expect(stateRef.current.open).toBe(true);
    press("Escape");
    expect(stateRef.current.open).toBe(false);
    expect(editor.state.doc.textContent).toBe("/");

    // Opening and escaping gutter '+' must preserve a previously dismissed typed '/' instead of reopening it.
    insertBlockAfter(editor, 0);
    expect(stateRef.current.open).toBe(true);
    press("Escape");
    expect(stateRef.current.open).toBe(false);

    // Leaf atoms (divider) track their exact Y.js block identity across peer edits and close if deleted by a peer.
    editor.commands.setContent("<p>Lead</p><hr><p>Tail</p>");
    const hrPos = editor.state.doc.child(0).nodeSize;
    insertBlockAfter(editor, hrPos);
    expect(stateRef.current).toMatchObject({ open: true, gutterTarget: { blockPos: hrPos } });
    const leadText = (peerBody.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    leadText.insert(4, " edited");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peerDoc));
    const movedHrPos = editor.state.doc.child(0).nodeSize;
    expect(stateRef.current).toMatchObject({ open: true, gutterTarget: { blockPos: movedHrPos } });
    runSlashCommand(editor, "heading-1", stateRef.current, (next) => {
      stateRef.current = typeof next === "function" ? next(stateRef.current) : next;
    });
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
    expect(editor.state.doc.child(1).type.name).toBe("horizontalRule");
    expect(editor.state.doc.child(2).type.name).toBe("heading");

    // If a remote peer deletes the targeted divider, the gutter menu closes cleanly.
    insertBlockAfter(editor, editor.state.doc.child(0).nodeSize);
    expect(stateRef.current.open).toBe(true);
    peerBody.delete(1, 1);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peerDoc));
    expect(stateRef.current.open).toBe(false);

    editor.destroy();
    ydoc.destroy();
    peerDoc.destroy();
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
  const seed = Y.encodeStateAsUpdate(markdownToYDoc(markdown, { bodySequence: true }));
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
  const destroy = () => {
    editor.destroy();
    ydoc.destroy();
    peer.destroy();
  };
  return { editor, stateRef, peerText, editLead, run, destroy };
}

describe("gutter '+' on a format-2 note", () => {
  it.each([
    ["a paragraph after the first", "Lead\n\nMiddle\n\nTail", "paragraph"],
    ["a list", "Lead\n\n- one\n- two\n\nTail", "bulletList"],
    ["a table", "Lead\n\n| a | b |\n| --- | --- |\n| c | d |\n\nTail", "table"],
    ["a rule", "Lead\n\n---\n\nTail", "horizontalRule"],
  ])("follows %s through a peer's edit before it", (_name, markdown, type) => {
    const { editor, stateRef, editLead, run, destroy } = makeSequenceSlashEditor(markdown);
    expect(editor.state.doc.child(1).type.name).toBe(type);
    const blockPos = editor.state.doc.child(0).nodeSize;
    insertBlockAfter(editor, blockPos);
    expect(stateRef.current).toMatchObject({ open: true, gutterTarget: { blockPos } });

    editLead();
    expect(editor.state.doc.child(0).textContent).toBe("Lead edited");
    const moved = editor.state.doc.child(0).nodeSize;
    expect(stateRef.current).toMatchObject({ open: true, gutterTarget: { blockPos: moved } });

    run("heading-1");
    expect(editor.state.doc.child(0).textContent).toBe("Lead edited");
    expect(editor.state.doc.child(1).type.name).toBe(type);
    expect(editor.state.doc.child(2).type.name).toBe("heading");
    destroy();
  });

  it("closes when a peer deletes the divider it was opened on", () => {
    const { editor, stateRef, peerText, editLead, destroy } =
      makeSequenceSlashEditor("Lead\n\n---\n\nTail");
    insertBlockAfter(editor, editor.state.doc.child(0).nodeSize);
    editLead();
    expect(stateRef.current.open).toBe(true);
    peerText.delete(
      sequenceIndexWhere(peerText, (insert) =>
        insert instanceof Y.XmlElement && insert.getAttribute("type") === "horizontalRule" ? 0 : -1,
      ),
      1,
    );
    expect(editor.state.doc.childCount).toBe(2);
    expect(stateRef.current.open).toBe(false);
    destroy();
  });

  it("closes when a peer lifts the first line of the list it was opened on out of the list", () => {
    const { editor, stateRef, peerText, destroy } = makeSequenceSlashEditor(
      "Lead\n\n- one\n- two\n\nTail",
    );
    insertBlockAfter(editor, editor.state.doc.child(0).nodeSize);
    expect(stateRef.current.open).toBe(true);
    const delta = peerText.toDelta() as Array<{ insert: string | object }>;
    const one = delta.findIndex(({ insert }) => insert === "one");
    (delta[one - 1]!.insert as Y.XmlElement).setAttribute("path", [] as never);
    expect(editor.state.doc.child(1).toJSON()).toMatchObject({ type: "paragraph" });
    expect(editor.state.doc.child(1).textContent).toBe("one");
    expect(editor.state.doc.child(2).type.name).toBe("bulletList");
    expect(stateRef.current.open).toBe(false);
    destroy();
  });

  it("keeps a dismissed '/' closed through a peer's edit before it", () => {
    const { editor, stateRef, editLead, destroy } = makeSequenceSlashEditor("Lead\n\nTail");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertContent(" /he");
    expect(stateRef.current.open).toBe(true);
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(stateRef.current.open).toBe(false);
    editLead();
    expect(editor.state.doc.child(0).textContent).toBe("Lead edited");
    expect(editor.state.doc.child(1).textContent).toBe("Tail /he");
    expect(stateRef.current.open).toBe(false);
    destroy();
  });
});

describe("SlashCommandMenu inside a shadow root", () => {
  it("stays open for a press on a command, and closes for one outside it", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const container = host
      .attachShadow({ mode: "open" })
      .appendChild(document.createElement("div"));
    const onDismiss = vi.fn();
    render(
      createElement(SlashCommandMenu, {
        state: { ...OPEN_STATE_BASE },
        onSelect: () => {},
        onHover: () => {},
        onDismiss,
      }),
      { container },
    );
    fireEvent.mouseDown(container.querySelector("[role='option']")!);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(onDismiss).toHaveBeenCalledOnce();
    cleanup();
    host.remove();
  });
});
