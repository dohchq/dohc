// @vitest-environment jsdom
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { makeTableControlsPlugin } from "./tableControls";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createBodySequenceHistory } from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import {
  DohcMarkdownTable,
  DohcTaskItem,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import { desktopMarkdownExtensions } from "./extensions";

// ProseMirror's resize/drop plugins ask the browser for a hit-test while these
// tests dispatch synthetic pointer/drag events. jsdom has no layout engine, so
// provide the inert browser API those unrelated plugins expect.
let elementFromPointResult: Element | null = null;
Object.defineProperty(document, "execCommand", {
  configurable: true,
  // ProseMirror's Safari shadow-selection workaround calls this browser API;
  // jsdom does not implement it, and the return value is irrelevant here.
  value: () => false,
});

// jsdom has no elementFromPoint; prosemirror-tables' columnresizing plugin
// calls it (via posAtCoords) on every mousemove the hover-tracking tests
// dispatch. Tests can point it at a synthetic target during drag gestures.
beforeAll(() => {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => elementFromPointResult,
  });
});

const testTableControls = Extension.create({
  name: "testTableControls",
  addProseMirrorPlugins() {
    return [makeTableControlsPlugin()];
  },
});

// The note `labeledTableDoc("Intro")` shows, as Markdown.
const LABELED_TABLE_NOTE = [
  "Intro",
  "",
  "| A1 | A2 | A3 |",
  "| --- | --- | --- |",
  "| B1 | B2 | B3 |",
  "| C1 | C2 | C3 |",
].join("\n");

function liveEditor(seed: Uint8Array): { editor: Editor; doc: Y.Doc } {
  const doc = new Y.Doc();
  declareBodySequence(doc);
  Y.applyUpdate(doc, seed);
  const history = createBodySequenceHistory(doc);
  const editor = new Editor({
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
      DohcMarkdownTable.configure({ resizable: true }),
      testTableControls,
      BodySequence.configure({
        sequence: doc.getText(BODY_SEQUENCE_FIELD),
        containers: doc.getMap(BODY_CONTAINERS_FIELD),
        history,
      }),
    ],
  });
  editor.on("destroy", () => {
    history.destroy();
    doc.destroy();
  });
  return { editor, doc };
}

async function createSyncedEditors(): Promise<{ local: Editor; peer: Editor }> {
  const seed = Y.encodeStateAsUpdate(markdownToYDoc(LABELED_TABLE_NOTE));
  const { editor: local, doc: localDoc } = liveEditor(seed);
  const { editor: peer, doc: peerDoc } = liveEditor(seed);
  localDoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== peerDoc) Y.applyUpdate(peerDoc, update, localDoc);
  });
  peerDoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== localDoc) Y.applyUpdate(localDoc, update, peerDoc);
  });
  await vi.waitFor(() => {
    expect(local.view.dom.querySelector("table")).not.toBeNull();
    expect(peer.view.dom.querySelector("table")).not.toBeNull();
  });
  return { local, peer };
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function dispatchPointer(
  element: Element,
  type: string,
  { clientX = 0, clientY = 0, pointerId = 1 } = {},
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX,
    clientY,
  });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  element.dispatchEvent(event);
}

function drag(source: Element, target: Element): void {
  elementFromPointResult = source;
  dispatchPointer(source, "pointerdown");
  elementFromPointResult = target;
  dispatchPointer(source, "pointermove", { clientX: 10, clientY: 10 });
  dispatchPointer(source, "pointerup", { clientX: 10, clientY: 10 });
  elementFromPointResult = null;
}

// `editor.getJSON()`'s type is inferred from the registered extensions
// (a deep NodeType/TextType union) and is awkward to destructure generically
// in a test; a small structural type is simpler than fighting that union.
type JsonNode = {
  type: string;
  attrs?: {
    align?: string | null;
    colspan?: number;
    rowspan?: number;
    height?: number | null;
    colwidth?: number[] | null;
  };
  content?: JsonNode[];
  text?: string;
};

function tableNode(editor: Editor): JsonNode {
  const json = editor.getJSON() as unknown as { content?: JsonNode[] };
  const table = json.content?.find((node) => node.type === "table");
  if (!table) throw new Error("no table in doc");
  return table;
}

function tableTextGrid(editor: Editor): string[][] {
  return (tableNode(editor).content ?? []).map((row) =>
    (row.content ?? []).map((cell) =>
      (cell.content ?? [])
        .flatMap((paragraph) => paragraph.content ?? [])
        .map((text) => (text as JsonNode & { text?: string }).text ?? "")
        .join(""),
    ),
  );
}

async function createSyncedTableEditors() {
  const { local: editor, peer: collaborator } = await createSyncedEditors();
  const editors = [editor, collaborator];
  editors.forEach((each) => document.body.append(each.view.dom));
  const destroy = () => {
    editors.forEach((each) => {
      const dom = each.view.dom;
      each.destroy();
      dom.remove();
    });
  };
  return { editor, collaborator, destroy };
}

describe("table gestures while the note changes", () => {
  let pair: Awaited<ReturnType<typeof createSyncedTableEditors>> | undefined;
  const errors: unknown[] = [];
  const recordError = (event: ErrorEvent) => {
    errors.push(event.error);
    event.preventDefault();
  };

  afterEach(() => {
    window.dispatchEvent(new MouseEvent("mouseup"));
    window.removeEventListener("error", recordError);
    pair?.destroy();
    pair = undefined;
    elementFromPointResult = null;
    vi.restoreAllMocks();
    expect(errors.splice(0)).toEqual([]);
  });

  async function setup() {
    window.addEventListener("error", recordError);
    pair = await createSyncedTableEditors();
    return pair;
  }

  function editCell(editor: Editor, label: string) {
    let text = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === label) text = pos;
    });
    editor.view.dispatch(editor.state.tr.insertText("x", text));
  }

  function hoverTable(target: Editor): void {
    target.view.dom
      .querySelector("table")
      ?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  }

  function startRowResize(editor: Editor) {
    hoverTable(editor);
    const row = editor.view.dom.querySelector("tr")!;
    const handle = editor.view.dom.querySelector(".dohc-table-row-resize")!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 40));
    dispatchPointer(handle, "pointerdown", { clientY: 100 });
    dispatchPointer(handle, "pointermove", { clientY: 134 });
    expect(row.style.height).toBe("74px");
    return { row, handle };
  }

  it("cancels a row height resize after a synced edit in its table", async () => {
    const { editor, collaborator } = await setup();
    const { row, handle } = startRowResize(editor);

    editCell(collaborator, "C3");
    const before = tableNode(editor);
    dispatchPointer(editor.view.dom, "pointermove", { clientY: 150 });
    dispatchPointer(editor.view.dom, "pointerup", { clientY: 150 });

    expect(errors).toEqual([]);
    expect(tableNode(editor)).toEqual(before);
    expect(tableNode(collaborator)).toEqual(before);
    expect(row.style.height).toBe("");
    expect(handle.classList.contains("is-resizing")).toBe(false);
    expect(editor.view.dom.querySelector(".is-resizing, [aria-grabbed='true']")).toBeNull();
    expect(document.body.querySelector("[data-dohc-table-drag-status]")?.textContent).toBe(
      "Row 1 resize cancelled.",
    );
  });
});

describe("table controls grips", () => {
  let editor: Editor | undefined;
  let editorFrame: HTMLIFrameElement | undefined;

  afterEach(() => {
    elementFromPointResult = null;
    document.body.querySelector(".dohc-table-menu")?.remove();
    document.body.querySelector(".dohc-table-drag-preview")?.remove();
    document.body.querySelector(".dohc-table-drop-indicator")?.remove();
    editor?.destroy();
    editor = undefined;
    editorFrame?.remove();
    editorFrame = undefined;
  });

  // jsdom has no layout: a 100px list over 28px rows.

  // Text before a table moves every position in it. The controls keep their
  // elements through that, so each one must find its position when it's used.
  describe("after the table's positions move", () => {
    let peer: Editor | undefined;

    afterEach(() => {
      peer?.destroy();
      peer = undefined;
    });

    function control(target: Editor, selector: string, index = 0): HTMLElement {
      target.view.dom
        .querySelector("table")
        ?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      const element = target.view.dom.querySelectorAll(selector)[index];
      if (!(element instanceof HTMLElement)) throw new Error(`${selector} ${index} missing`);
      return element;
    }

    function rowHeights(target: Editor): (number | null)[] {
      return (tableNode(target).content ?? []).map((row) => row.attrs?.height ?? null);
    }

    it("adds, resizes and moves the right row and column after a collaborator's edit arrives through sync", async () => {
      ({ local: editor, peer } = await createSyncedEditors());
      const typeOnPeer = () => peer!.view.dispatch(peer!.state.tr.insertText("Synced ", 1));

      typeOnPeer();
      click(control(editor, ".dohc-table-append--col"));
      expect(tableTextGrid(editor)).toEqual([
        ["A1", "A2", "A3", ""],
        ["B1", "B2", "B3", ""],
        ["C1", "C2", "C3", ""],
      ]);
      typeOnPeer();
      click(control(editor, ".dohc-table-append--row"));
      expect(tableTextGrid(editor)).toEqual([
        ["A1", "A2", "A3", ""],
        ["B1", "B2", "B3", ""],
        ["C1", "C2", "C3", ""],
        ["", "", "", ""],
      ]);

      typeOnPeer();
      control(editor, ".dohc-table-row-resize", 2).dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      expect(rowHeights(editor)).toEqual([null, null, 38, null]);

      typeOnPeer();
      const rowGrips = editor.view.dom.querySelectorAll(".dohc-table-grip--row");
      drag(rowGrips[0] as HTMLElement, rowGrips[2] as HTMLElement);
      expect(tableTextGrid(editor)).toEqual([
        ["B1", "B2", "B3", ""],
        ["C1", "C2", "C3", ""],
        ["A1", "A2", "A3", ""],
        ["", "", "", ""],
      ]);
      expect(rowHeights(editor)).toEqual([null, 38, null, null]);
      typeOnPeer();
      const columnGrips = editor.view.dom.querySelectorAll(".dohc-table-grip--col");
      drag(columnGrips[0] as HTMLElement, columnGrips[2] as HTMLElement);
      expect(tableTextGrid(editor)).toEqual([
        ["B2", "B3", "B1", ""],
        ["C2", "C3", "C1", ""],
        ["A2", "A3", "A1", ""],
        ["", "", "", ""],
      ]);
      expect(rowHeights(editor)).toEqual([null, 38, null, null]);
      expect(tableTextGrid(peer)).toEqual(tableTextGrid(editor));
    });
  });

  it("skips append-strip layout reads on mousemove and resizes strips via ResizeObserver without mousemove", () => {
    const callbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const seedDoc = markdownToYDoc(LABELED_TABLE_NOTE);
    const created = liveEditor(Y.encodeStateAsUpdate(seedDoc));
    seedDoc.destroy();
    editor = created.editor;
    document.body.append(editor.view.dom);

    try {
      const cells = Array.from(editor.view.dom.querySelectorAll("td"));
      const table = editor.view.dom.querySelector("table")!;
      // First mousemove mounts table controls and registers ResizeObserver on the table
      cells[0]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      expect(observed).toContain(table);

      const origBcr = Element.prototype.getBoundingClientRect;
      let stripBcrCalls = 0;
      const bcrSpy = vi
        .spyOn(Element.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: Element) {
          if (this.matches("table, tr, .dohc-table-append")) stripBcrCalls += 1;
          return origBcr.call(this);
        });

      // Subsequent mousemoves across cells in the mounted table must not re-measure append strips
      stripBcrCalls = 0;
      for (const cell of cells) {
        cell.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      }
      expect(stripBcrCalls).toBe(0);

      // A ResizeObserver notification resizes strips without requiring mousemove
      const rafCallbacks: FrameRequestCallback[] = [];
      const origRaf = globalThis.requestAnimationFrame;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      }) as typeof requestAnimationFrame;
      try {
        callbacks.forEach((cb) => cb([], {} as ResizeObserver));
        while (rafCallbacks.length) rafCallbacks.shift()!(performance.now());
      } finally {
        globalThis.requestAnimationFrame = origRaf;
      }
      expect(stripBcrCalls).toBeGreaterThan(0);
      bcrSpy.mockRestore();
    } finally {
      editor.view.dom.remove();
      created.doc.destroy();
      globalThis.ResizeObserver = origRO;
    }
  });
});
