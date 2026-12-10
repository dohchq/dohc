// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { createRef } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";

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
  return sequenceDoc(Y.encodeStateAsUpdate(markdownToYDoc(markdown)));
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

  function noteWithPeer(markdown: string): { ydoc: Y.Doc; peer: Y.Doc } {
    const ydoc = note(markdown);
    return { ydoc, peer: withPeer(ydoc) };
  }

  function appendToFirstLine(peer: Y.Doc, inserted: string): void {
    insertAfter(peer.getText("sequence"), "Alpha line", inserted);
  }

  it("keeps a caret the browser moved just before the change arrived", async () => {
    const { ydoc, peer } = noteWithPeer("Alpha line\n\nBravo line\n\nCharlie line");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    expect(editor.view.dom.getAttribute("data-note-format")).toBe("2");
    const [, bravo, charlie] = editor.view.dom.querySelectorAll("p");
    act(() => {
      editor.view.focus();
      window.getSelection()!.collapse(charlie!.firstChild!, 12);
      document.dispatchEvent(new Event("selectionchange"));
    });

    act(() => {
      window.getSelection()!.collapse(bravo!.firstChild!, 0);
      appendToFirstLine(peer, " Z");
      document.dispatchEvent(new Event("selectionchange"));
    });
    key(editor, { key: "Backspace", keyCode: 8, ctrlKey: false });

    expect(yDocToMarkdown(ydoc)).toBe("Alpha line ZBravo line\n\nCharlie line\n");
  });
});
