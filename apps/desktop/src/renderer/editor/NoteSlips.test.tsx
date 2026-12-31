// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { yDocToMarkdown } from "@dohc/ydoc-projection";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WidgetFrame } from "../canvas/WidgetSettings";
import { PortalOverlays } from "../Overlay";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { MarkdownEditor } from "./MarkdownEditor";
import { stubEditorLayout } from "./editorLayout.testSupport";
import { liveNote } from "./liveNote.testSupport";
import { editSlip, gather, moveSlip, pullApart } from "./slipDraft";
import { noteEditorDoc } from "./testDocs";
import { useSlipHost } from "./useSlipHost";

beforeEach(stubEditorLayout);
const notes: ReturnType<typeof liveNote>[] = [];
afterEach(() => {
  cleanup();
  for (const note of notes.splice(0)) note.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openNote(markdown: string) {
  const ydoc = liveNote(markdown);
  notes.push(ydoc);
  function Widget({
    visible = true,
    readOnly = false,
    doc = ydoc,
    workspaceId = "workspace-1",
    path = "Plan.md",
    opening = false,
  }) {
    const slips = useSlipHost(workspaceId, path);
    return (
      <PortalOverlays.Provider value>
        <CanvasVisible.Provider value={visible}>
          <WidgetFrame title="Plan" actions={[]}>
            {slips.desk}
            {!opening && (
              <MarkdownEditor
                pullApart={slips.open}
                readOnly={readOnly}
                value={markdown}
                onDirty={vi.fn()}
                workspaceId={workspaceId}
                path={path}
                knownFiles={[]}
                collab={{ ydoc: doc, status: "disabled", peerCount: 0, synced: true }}
              />
            )}
          </WidgetFrame>
        </CanvasVisible.Provider>
      </PortalOverlays.Provider>
    );
  }
  const view = render(<Widget />);
  const element = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  const editor = element.editor!;
  const open = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Widget settings" }));
    // jsdom still considers an open manual popover hidden.
    fireEvent.click(await screen.findByText("Pull apart"));
  };
  const show = (options: Parameters<typeof Widget>[0]) => view.rerender(<Widget {...options} />);
  return { ydoc, editor, open, show };
}

it("keeps a moved and split draft private and undoes the gather separately from earlier typing", async () => {
  const { ydoc, editor, open } = await openNote("Meet at **dawn**.\n\nPack");
  const before = editor.state.doc;
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText(" today", before.content.size - 1));
  });
  const typed = yDocToMarkdown(ydoc);
  await open();
  const field = screen.getByDisplayValue("Pack today");
  fireEvent.keyDown(field, { key: "ArrowUp", altKey: true });
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: "Pack\n*now*" } });
  expect(document.activeElement).toBe(screen.getByDisplayValue("*now*"));
  expect(yDocToMarkdown(ydoc)).toBe(typed);
  fireEvent.click(screen.getByRole("button", { name: "Gather" }));
  expect(yDocToMarkdown(ydoc)).toBe("Pack\n\n&#42;now&#42;\n\nMeet at **dawn**.\n");
  act(() => {
    editor.commands.undo();
  });
  expect(yDocToMarkdown(ydoc)).toBe(typed);
  act(() => {
    editor.commands.undo();
  });
  expect(editor.state.doc.eq(before)).toBe(true);
});

it("keeps the draft for copying when the canonical note changed, even back to identical text", async () => {
  const { ydoc, editor, open } = await openNote("One\n\nTwo");
  await open();
  const field = screen.getByDisplayValue("One");
  fireEvent.change(field, { target: { value: "Different" } });
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText("!", 4));
    editor.commands.undo();
  });
  expect(screen.getByRole("alert").textContent).toContain("changed elsewhere");
  expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  expect(screen.getByDisplayValue("Different")).toBe(field);
  fireEvent.keyDown(field, { key: "Escape" });
  const keep = screen.getByRole("button", { name: "Keep editing" });
  expect(document.activeElement).toBe(keep);
  fireEvent.keyDown(keep, { key: "Escape" });
  expect(screen.getByDisplayValue("Different")).toBe(field);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(yDocToMarkdown(ydoc)).toBe("One\n\nTwo\n");
});

it("keeps a copyable draft through a read-only pause and takes its action out of the menu", async () => {
  userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const { ydoc, open, show } = await openNote("One\n\nTwo");
  await open();
  fireEvent.change(screen.getByDisplayValue("Two"), { target: { value: "Two revised" } });
  show({ readOnly: true });
  expect(screen.queryByRole("button", { name: "Widget settings" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Gather" })).toBeNull();
  const field = screen.getByDisplayValue("Two revised");
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Copy draft" }));
  });
  expect(copy).toHaveBeenCalledWith("One\n\nTwo revised");
  expect(yDocToMarkdown(ydoc)).toBe("One\n\nTwo\n");
});

it("keeps the rewrite for copying across editor replacement without writing into either note", async () => {
  const { ydoc, open, show } = await openNote("One\n\nTwo");
  const replacement = liveNote("One\n\nTwo");
  notes.push(replacement);
  await open();
  fireEvent.change(screen.getByDisplayValue("One"), { target: { value: "My revision" } });
  show({ doc: replacement });
  const field = screen.getByDisplayValue("My revision");
  expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Gather" })).toBeNull();
  show({ opening: true });
  expect(screen.getByDisplayValue("My revision")).toBe(field);
  show({ doc: ydoc });
  expect(screen.queryByRole("button", { name: "Gather" })).toBeNull();
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  expect(yDocToMarkdown(ydoc)).toBe("One\n\nTwo\n");
  expect(yDocToMarkdown(replacement)).toBe("One\n\nTwo\n");
});

it("hides a warm canvas's draft and never carries it into another path or home", async () => {
  const { open, show } = await openNote("One\n\nTwo");
  await open();
  fireEvent.change(screen.getByDisplayValue("One"), { target: { value: "For here only" } });
  show({ visible: false });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue("For here only")).toBeNull();
  expect(screen.queryByRole("button", { name: "Widget settings" })).toBeNull();
  show({});
  expect(screen.getByDisplayValue("For here only")).toBeTruthy();
  show({ path: "Other.md" });
  expect(screen.queryByRole("dialog")).toBeNull();
  await open();
  fireEvent.change(screen.getByDisplayValue("One"), { target: { value: "Private" } });
  show({ path: "Other.md", workspaceId: "workspace-2" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue("Private")).toBeNull();
});

it("moves past a list without replacing it and keeps the marks around a changed emoji", () => {
  const doc = noteEditorDoc("A\n\n- One\n- Two\n\nFile **📎** now\n\nA");
  const slips = moveSlip(pullApart(doc), 0, 2);
  slips[1] = editSlip(slips[1]!, "File 📌 now", 7, doc.childCount)[0]!;
  const tr = gather(EditorState.create({ doc }), slips);
  expect(tr.doc.child(0)).toBe(doc.child(1));
  expect(tr.doc.child(1).child(1).text).toBe("📌");
  expect(tr.doc.child(1).child(1).marks[0]?.type.name).toBe("bold");
  expect(tr.doc.child(3)).toBe(doc.child(3));
  expect(tr.mapping.map(doc.child(0).nodeSize + 3)).toBe(3);
});
