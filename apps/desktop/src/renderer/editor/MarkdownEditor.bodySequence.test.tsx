// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { Slice } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { createRef } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";
import { urlPasteOfferKey } from "./urlPaste";

type EditorElement = HTMLElement & { editor: Editor };

const docs: Y.Doc[] = [];

function sequenceDoc(seed: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  declareBodySequence(doc);
  Y.applyUpdate(doc, seed);
  docs.push(doc);
  return doc;
}

function note(markdown: string): Y.Doc {
  return sequenceDoc(Y.encodeStateAsUpdate(markdownToYDoc(markdown, { bodySequence: true })));
}

function withPeer(doc: Y.Doc): Y.Doc {
  const peer = sequenceDoc(Y.encodeStateAsUpdate(doc));
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "relay") Y.applyUpdate(peer, update, "relay");
  });
  peer.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "relay") Y.applyUpdate(doc, update, "relay");
  });
  return peer;
}

function insertAfter(text: Y.Text, needle: string, inserted: string) {
  let index = 0;
  for (const { insert } of text.toDelta() as Array<{ insert: string | object }>) {
    if (typeof insert === "string" && insert.includes(needle)) {
      text.insert(index + insert.indexOf(needle) + needle.length, inserted);
      return;
    }
    index += typeof insert === "string" ? insert.length : 1;
  }
  throw new Error(`The sequence holds no ${needle}.`);
}

function LiveEditor(props: {
  ydoc: Y.Doc;
  pane?: string;
  handle?: React.Ref<MarkdownEditorHandle>;
}) {
  return (
    <div data-pane={props.pane ?? "one"}>
      <MarkdownEditor
        ref={props.handle}
        value=""
        onDirty={vi.fn()}
        workspaceId="workspace-1"
        path="plan.md"
        knownFiles={[]}
        collab={{ ydoc: props.ydoc, status: "connected", peerCount: 0, synced: true }}
      />
    </div>
  );
}

async function editorIn(pane = "one"): Promise<Editor> {
  const element = await waitFor(() => {
    const found = document.querySelector<EditorElement>(
      `[data-pane="${pane}"] [data-testid="markdown-editor"]`,
    );
    if (!found?.editor) throw new Error("The editor is not mounted yet.");
    return found;
  });
  return element.editor;
}

function input(editor: Editor, inputType: string) {
  act(() => {
    editor.view.dom.dispatchEvent(
      new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true }),
    );
  });
}

function key(editor: Editor, init: KeyboardEventInit) {
  act(() => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, ...init }),
    );
  });
}

function typeAtEnd(editor: Editor, text: string) {
  act(() => {
    const end = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.insertText(text, end));
  });
}

afterEach(() => {
  cleanup();
  for (const doc of docs.splice(0)) doc.destroy();
});

describe("MarkdownEditor on a format-2 note", () => {
  it("writes edits to the sequence, and undoes them by key and from the Edit menu", async () => {
    const ydoc = note("# Plan\n\nPack");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    expect(editor.view.dom.getAttribute("data-note-format")).toBe("2");

    typeAtEnd(editor, " bags");
    expect(yDocToMarkdown(ydoc)).toBe("# Plan\n\nPack bags\n");
    expect(ydoc.getXmlFragment("body").length).toBe(0);

    key(editor, { key: "z", keyCode: 90 });
    expect(yDocToMarkdown(ydoc)).toBe("# Plan\n\nPack\n");
    key(editor, { key: "Z", keyCode: 90, shiftKey: true });
    expect(yDocToMarkdown(ydoc)).toBe("# Plan\n\nPack bags\n");
    key(editor, { key: "z", keyCode: 90 });
    key(editor, { key: "y", keyCode: 89 });
    expect(yDocToMarkdown(ydoc)).toBe("# Plan\n\nPack bags\n");

    input(editor, "historyUndo");
    expect(editor.state.doc.textContent).toBe("PlanPack");
    input(editor, "historyRedo");
    expect(editor.state.doc.textContent).toBe("PlanPack bags");
  });

  it("shares one history between two panes, and shows a peer's change in both", async () => {
    const ydoc = note("Pack");
    const peer = withPeer(ydoc);
    render(
      <>
        <LiveEditor ydoc={ydoc} pane="one" />
        <LiveEditor ydoc={ydoc} pane="two" />
      </>,
    );
    const one = await editorIn("one");
    const two = await editorIn("two");

    typeAtEnd(one, " bags");
    expect(two.state.doc.textContent).toBe("Pack bags");
    input(two, "historyUndo");
    expect(one.state.doc.textContent).toBe("Pack");
    expect(two.state.doc.textContent).toBe("Pack");

    act(() => insertAfter(peer.getText("sequence"), "Pack", " light"));
    expect(one.state.doc.textContent).toBe("Pack light");
    expect(two.state.doc.textContent).toBe("Pack light");
    expect(yDocToMarkdown(ydoc)).toBe("Pack light\n");
  });

  it("mounts again with the note's format when its document is replaced", async () => {
    const first = markdownToYDoc("Old body");
    docs.push(first);
    const view = render(<LiveEditor ydoc={first} />);
    expect((await editorIn()).view.dom.getAttribute("data-note-format")).toBe("1");

    view.rerender(<LiveEditor ydoc={note("New body")} />);
    await waitFor(async () => {
      const editor = await editorIn();
      expect(editor.view.dom.getAttribute("data-note-format")).toBe("2");
      expect(editor.state.doc.textContent).toBe("New body");
    });
  });

  it("puts the first caret at the start of a note that opens with a to-do list", async () => {
    render(<LiveEditor ydoc={note("- [ ] Milk\n- [ ] Eggs")} />);
    const { $from } = (await editorIn()).state.selection;
    expect($from.parent.textContent).toBe("Milk");
    expect($from.parentOffset).toBe(0);
  });

  it("writes a list made from a paragraph, and a ticked to-do", async () => {
    const ydoc = note("Milk\n\n- [ ] Eggs");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    act(() => {
      editor.chain().setTextSelection(1).toggleBulletList().run();
    });
    expect(yDocToMarkdown(ydoc)).toBe("- Milk\n\n- [ ] Eggs\n");

    act(() => {
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name !== "taskItem") return true;
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: true }),
        );
        return false;
      });
    });
    expect(yDocToMarkdown(ydoc)).toBe("- Milk\n\n- [x] Eggs\n");
  });

  it("plays the landed beat only on a to-do the person ticks", async () => {
    const ydoc = note("- [ ] Milk\n- [x] Eggs\n- [ ] Tea");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    const boxes = () => [...editor.view.dom.querySelectorAll<HTMLInputElement>("li input")];
    const landed = () => boxes().map((box) => box.classList.contains("dohc-landed"));
    expect(landed()).toEqual([false, false, false]);

    const ticked = boxes()[0]!;
    await act(async () => ticked.click());
    expect(yDocToMarkdown(ydoc)).toBe("- [x] Milk\n- [x] Eggs\n- [ ] Tea\n");
    expect(boxes()[0]).toBe(ticked);
    expect(landed()).toEqual([true, false, false]);

    act(() => boxes()[1]!.click());
    expect(yDocToMarkdown(ydoc)).toBe("- [x] Milk\n- [ ] Eggs\n- [ ] Tea\n");
    expect(landed()).toEqual([true, false, false]);

    act(() => {
      const pos = editor.state.doc.resolve(editor.state.doc.content.size - 3).before(2);
      const item = editor.state.doc.nodeAt(pos)!;
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(pos, undefined, { ...item.attrs, checked: true }),
      );
    });
    expect(boxes()[2]!.checked).toBe(true);
    expect(landed()).toEqual([true, false, false]);

    act(() => editor.setEditable(false));
    act(() => boxes()[1]!.click());
    expect(boxes()[1]!.checked).toBe(false);
    expect(landed()).toEqual([true, false, false]);
  });

  it("plays no landed beat on a tick the editor does not take", async () => {
    render(<LiveEditor ydoc={note("- [ ] Milk")} />);
    const editor = await editorIn();
    act(() => editor.registerPlugin(new Plugin({ filterTransaction: (tr) => !tr.docChanged })));
    const box = editor.view.dom.querySelector<HTMLInputElement>("li input")!;

    act(() => box.click());
    expect(editor.state.doc.firstChild?.firstChild?.attrs.checked).toBe(false);
    expect(box.classList.contains("dohc-landed")).toBe(false);
  });

  it("refuses typed text it cannot write, puts the note back, and files one notice", async () => {
    const ydoc = note("Pack");
    const report = vi.fn<ReportShellFailure>();
    const handle = createRef<MarkdownEditorHandle>();
    render(
      <ShellErrorReporter.Provider value={report}>
        <LiveEditor ydoc={ydoc} handle={handle} />
      </ShellErrorReporter.Provider>,
    );
    const editor = await editorIn();

    const huge = "x".repeat(3 * 1024 * 1024);
    let taken: boolean | undefined;
    act(() => {
      taken = handle.current!.insertTypedText(huge, huge.length);
    });
    expect(taken).toBe(false);
    expect(editor.state.doc.textContent).toBe("Pack");
    expect(yDocToMarkdown(ydoc)).toBe("Pack\n");
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0]).toMatchObject({
      retry: null,
      identity: "unwritten-note-change:plan.md",
    });

    act(() => {
      taken = handle.current!.insertTypedText("Lunch", 5);
    });
    expect(taken).toBe(true);
    expect(yDocToMarkdown(ydoc)).toBe("Lunch\n\nPack\n");
  });

  it("adds text typed while a note opened after what the note holds, caret last", async () => {
    const ydoc = note("Pack\n\nLunch");
    const handle = createRef<MarkdownEditorHandle>();
    render(<LiveEditor ydoc={ydoc} handle={handle} />);
    const editor = await editorIn();

    let taken: boolean | undefined;
    act(() => {
      taken = handle.current!.insertTypedText("Tent\nStove", 10, "end");
    });

    expect(taken).toBe(true);
    expect(yDocToMarkdown(ydoc)).toBe("Pack\n\nLunch\n\nTent\n\nStove\n");
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  });

  it("keeps a note's only block, an empty code fence, when typed text arrives", async () => {
    const ydoc = note("```ts\n```");
    const handle = createRef<MarkdownEditorHandle>();
    render(<LiveEditor ydoc={ydoc} handle={handle} />);
    await editorIn();
    const before = yDocToMarkdown(ydoc);
    expect(before).toContain("```ts");

    act(() => {
      handle.current!.insertTypedText("Remember", 8, "end");
    });

    expect(yDocToMarkdown(ydoc)).toBe(`${before}\nRemember\n`);
  });

  it("keeps a pasted URL's offer through a peer's change that arrives straight after", async () => {
    const url = "https://example.com/trip";
    const ydoc = note("Before\n\nAfter");
    const peer = withPeer(ydoc);
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    act(() => {
      editor.chain().setTextSelection(7).splitBlock().run();
    });
    act(() => {
      const event = {
        clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? url : "") },
      } as unknown as ClipboardEvent;
      editor.view.someProp("handlePaste", (handle) => handle(editor.view, event, Slice.empty));
      const tr = editor.state.tr.insertText(url, editor.state.selection.from);
      editor.view.dispatch(tr.setMeta("paste", true).setMeta("uiEvent", "paste"));
      insertAfter(peer.getText("sequence"), "Before", ", edited");
    });

    expect(editor.state.doc.child(0).textContent).toBe("Before, edited");
    expect(editor.state.doc.child(1).textContent).toBe(url);
    const offer = urlPasteOfferKey.getState(editor.state);
    expect(offer?.anchors).not.toBeNull();
    expect(offer).toMatchObject({ from: 17, to: 17 + url.length });
  });
});

describe("MarkdownEditor with a peer's change", () => {
  beforeAll(() => {
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
  });

  function noteWithPeer(markdown: string, format: number): { ydoc: Y.Doc; peer: Y.Doc } {
    if (format === 2) {
      const ydoc = note(markdown);
      return { ydoc, peer: withPeer(ydoc) };
    }
    const ydoc = markdownToYDoc(markdown);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    docs.push(ydoc, peer);
    peer.on("update", (update: Uint8Array) => Y.applyUpdate(ydoc, update, "relay"));
    return { ydoc, peer };
  }

  function appendToFirstLine(peer: Y.Doc, format: number, inserted: string): void {
    if (format === 2) insertAfter(peer.getText("sequence"), "Alpha line", inserted);
    else {
      const paragraph = peer.getXmlFragment("body").get(0) as Y.XmlElement;
      const text = paragraph.get(0) as Y.XmlText;
      text.insert(text.length, inserted);
    }
  }

  it.each([1, 2])(
    "keeps a caret the browser moved just before the change arrived, in format %i",
    async (format) => {
      const { ydoc, peer } = noteWithPeer("Alpha line\n\nBravo line\n\nCharlie line", format);
      render(<LiveEditor ydoc={ydoc} />);
      const editor = await editorIn();
      await waitFor(() =>
        expect(editor.view.dom.getAttribute("data-note-format")).toBe(String(format)),
      );
      const [, bravo, charlie] = editor.view.dom.querySelectorAll("p");
      act(() => {
        editor.view.focus();
        window.getSelection()!.collapse(charlie!.firstChild!, 12);
        document.dispatchEvent(new Event("selectionchange"));
      });

      act(() => {
        window.getSelection()!.collapse(bravo!.firstChild!, 0);
        appendToFirstLine(peer, format, " Z");
        document.dispatchEvent(new Event("selectionchange"));
      });
      key(editor, { key: "Backspace", keyCode: 8, ctrlKey: false });

      expect(yDocToMarkdown(ydoc)).toBe("Alpha line ZBravo line\n\nCharlie line\n");
    },
  );

  it.each([1, 2])(
    "keeps a caret the browser moved away from a selected rule just before the change arrived, in format %i",
    async (format) => {
      const { ydoc, peer } = noteWithPeer(
        "Alpha line\n\n---\n\nBravo line\n\nCharlie line",
        format,
      );
      render(<LiveEditor ydoc={ydoc} />);
      const editor = await editorIn();
      await waitFor(() =>
        expect(editor.view.dom.getAttribute("data-note-format")).toBe(String(format)),
      );
      let rule = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "horizontalRule") rule = pos;
      });
      act(() => {
        editor.view.focus();
        editor.commands.setNodeSelection(rule);
      });
      const charlie = editor.view.dom.querySelectorAll("p")[2]!;

      act(() => {
        window.getSelection()!.collapse(charlie.firstChild!, 0);
        appendToFirstLine(peer, format, " Z");
        document.dispatchEvent(new Event("selectionchange"));
      });
      key(editor, { key: "Backspace", keyCode: 8, ctrlKey: false });

      expect(yDocToMarkdown(ydoc)).toBe("Alpha line Z\n\n---\n\nBravo lineCharlie line\n");
    },
  );

  it.each([1, 2])(
    "keeps a math source someone is editing open when the change arrives, in format %i",
    async (format) => {
      const { ydoc, peer } = noteWithPeer("Alpha line\n\nBravo $x$ line", format);
      render(<LiveEditor ydoc={ydoc} />);
      const editor = await editorIn();
      await waitFor(() =>
        expect(editor.view.dom.getAttribute("data-note-format")).toBe(String(format)),
      );
      let math = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "mathInline") math = pos;
      });
      act(() => {
        editor.view.focus();
        editor.commands.setNodeSelection(math);
      });
      const field = editor.view.dom.querySelector<HTMLInputElement>(".dohc-math__source")!;
      field.value = "edited";
      window.getSelection()!.collapse(field.parentNode!, 0);

      act(() => appendToFirstLine(peer, format, " Z"));

      expect(field.isConnected).toBe(true);
      expect(yDocToMarkdown(ydoc)).toBe("Alpha line Z\n\nBravo $x$ line\n");
      act(() => field.blur());
      expect(yDocToMarkdown(ydoc)).toBe("Alpha line Z\n\nBravo $edited$ line\n");
    },
  );
});
