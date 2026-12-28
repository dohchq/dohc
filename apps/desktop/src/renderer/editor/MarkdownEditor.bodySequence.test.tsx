// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";
import { stubEditorLayout } from "./editorLayout.testSupport";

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

function LiveEditor(props: {
  ydoc: Y.Doc;
  pane?: string;
  readOnly?: boolean;
  handle?: React.Ref<MarkdownEditorHandle>;
}) {
  return (
    <div data-pane={props.pane ?? "one"}>
      <MarkdownEditor
        ref={props.handle}
        value=""
        readOnly={props.readOnly}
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

function tryRewrite(editor: Editor, from: number, to: number) {
  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
  key(editor, { key: "r", code: "KeyR", altKey: true });
}

beforeEach(stubEditorLayout);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const doc of docs.splice(0)) doc.destroy();
});

describe("MarkdownEditor on a format-2 note", () => {
  it("previews privately, applies plain text once, and undoes just the rewrite", async () => {
    const ydoc = note("Pack bags");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    typeAtEnd(editor, " today");
    act(() => {
      editor.commands.setTextSelection({ from: 6, to: 10 });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Try rewrite" }));
    const after = screen.getByRole("textbox", { name: "After" });
    expect(document.activeElement).toBe(after);
    expect(screen.getByText("bags")).toBeTruthy();
    fireEvent.change(after, { target: { value: "*lunch*" } });
    expect(yDocToMarkdown(ydoc)).toBe("Pack bags today\n");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(yDocToMarkdown(ydoc)).toBe("Pack &#42;lunch&#42; today\n");
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(yDocToMarkdown(ydoc)).toBe("Pack bags today\n");
    key(editor, { key: "z", keyCode: 90 });
    expect(yDocToMarkdown(ydoc)).toBe("Pack bags\n");
  });

  it("keeps a draft available to copy when another pane changes the page", async () => {
    const ydoc = note("Pack bags");
    render(
      <>
        <LiveEditor ydoc={ydoc} />
        <LiveEditor ydoc={ydoc} pane="two" />
      </>,
    );
    const editor = await editorIn();
    const other = await editorIn("two");
    tryRewrite(editor, 1, 5);
    const after = screen.getByRole("textbox", { name: "After" });
    fireEvent.change(after, { target: { value: "Bring" } });
    typeAtEnd(other, " tomorrow");
    expect(screen.getByDisplayValue("Bring")).toBe(after);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled).toBe(true);
    fireEvent.keyDown(after, { key: "Enter", ctrlKey: true });
    expect(yDocToMarkdown(ydoc)).toBe("Pack bags tomorrow\n");
    fireEvent.keyDown(after, { key: "Escape" });
    expect(screen.queryByDisplayValue("Bring")).toBeNull();
  });

  it("never transfers a draft to another selection or through a read-only switch", async () => {
    const ydoc = note("Pack Pack");
    const pane = render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    tryRewrite(editor, 1, 5);
    const after = screen.getByRole("textbox", { name: "After" });
    fireEvent.change(after, { target: { value: "Bring" } });
    tryRewrite(editor, 6, 10);
    fireEvent.keyDown(after, { key: "Enter", ctrlKey: true });
    expect(yDocToMarkdown(ydoc)).toBe("Pack Pack\n");
    pane.rerender(<LiveEditor ydoc={ydoc} readOnly />);
    tryRewrite(editor, 1, 5);
    expect(screen.queryByRole("textbox", { name: "After" })).toBeNull();
    pane.rerender(<LiveEditor ydoc={ydoc} />);
    expect(screen.queryByDisplayValue("Bring")).toBeNull();
  });

  it("applies by keyboard and retires its Undo button before a later edit", async () => {
    const ydoc = note("Pack");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    tryRewrite(editor, 1, 5);
    const after = screen.getByRole("textbox", { name: "After" });
    fireEvent.change(after, { target: { value: "Bring" } });
    fireEvent.keyDown(after, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(yDocToMarkdown(ydoc)).toBe("Pack\n");
    fireEvent.keyDown(after, { key: "Enter", ctrlKey: true });
    expect(yDocToMarkdown(ydoc)).toBe("Bring\n");
    typeAtEnd(editor, " bags");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    key(editor, { key: "z", keyCode: 90 });
    expect(yDocToMarkdown(ydoc)).toBe("Bring\n");
  });

  it("leaves rich selections, multiple paragraphs, and multiline drafts alone", async () => {
    const ydoc = note("**Pack** bags\n\nLunch");
    render(<LiveEditor ydoc={ydoc} />);
    const editor = await editorIn();
    tryRewrite(editor, 1, 6);
    tryRewrite(editor, 6, 15);
    expect(screen.queryByRole("textbox", { name: "After" })).toBeNull();
    tryRewrite(editor, 6, 10);
    const after = screen.getByRole("textbox", { name: "After" });
    fireEvent.change(after, { target: { value: "two\nlines" } });
    fireEvent.keyDown(after, { key: "Enter", ctrlKey: true });
    expect(yDocToMarkdown(ydoc)).toBe("**Pack** bags\n\nLunch\n");
  });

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
