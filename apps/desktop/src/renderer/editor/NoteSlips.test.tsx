// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { File as NodeFile } from "node:buffer";
import { webcrypto } from "node:crypto";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { yDocToMarkdown } from "@dohc/ydoc-projection";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setExtraToolsOn } from "../extraTools";
import { WidgetFrame } from "../canvas/WidgetSettings";
import { noteOpenVersion } from "../documentVersionKey";
import { PortalOverlays } from "../Overlay";
import { draftFilesForTests } from "../orphanedDraftFiles.testHarness";
import { resetOrphanedDrafts, useAllOrphanedDrafts } from "../orphanedDrafts";
import {
  forgetPendingEditorDraftsForTests,
  hasPendingEditorDrafts,
  settlePendingEditorDrafts,
} from "../pendingEditorDrafts";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { MarkdownEditor } from "./MarkdownEditor";
import { stubEditorLayout } from "./editorLayout.testSupport";
import { liveNote } from "./liveNote.testSupport";
import { orderText } from "./paper/orderText.js";
import { returnId } from "./paragraphFile";
import { lendingProblem, matchReply, paragraphKey } from "./paragraphReply";
import { editSlip, gather, moveSlip, pullApart } from "./slipDraft";
import { noteEditorDoc } from "./testDocs";
import { PrivatePaper, type PaperSource, useSlipHost } from "./useSlipHost";

let disk = draftFilesForTests();
beforeEach(() => {
  setExtraToolsOn(true);
  stubEditorLayout();
  disk = draftFilesForTests();
  vi.stubGlobal("dohcDesktop", { platform: "linux", ...disk.calls });
  noteOpenVersion("workspace-1", "first");
});
const notes: ReturnType<typeof liveNote>[] = [];
afterEach(() => {
  cleanup();
  setExtraToolsOn(false);
  forgetPendingEditorDraftsForTests();
  resetOrphanedDrafts();
  for (const note of notes.splice(0)) note.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openNote(markdown: string, lending = false, paper?: PaperSource) {
  const ydoc = liveNote(markdown);
  notes.push(ydoc);
  function Widget({
    visible = true,
    readOnly = false,
    doc = ydoc,
    workspaceId = "workspace-1",
    path = "Plan.md",
    version = paper ? "main" : "first",
    objectId = "private-object",
    privateRoom = true,
    opening = false,
  }) {
    const slips = useSlipHost(
      workspaceId,
      path,
      lending ? version : undefined,
      lending ? objectId : null,
    );
    return (
      <PortalOverlays.Provider value>
        <CanvasVisible.Provider value={visible}>
          <WidgetFrame title="Plan" actions={[]}>
            <WorkspaceSessionProvider workspaceId={workspaceId}>
              <PrivatePaper.Provider value={privateRoom && paper ? paper : null}>
                {slips.desk}
              </PrivatePaper.Provider>
            </WorkspaceSessionProvider>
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
  return { ydoc, editor, open, show, unmount: view.unmount };
}

const button = (name: string) => screen.getByRole("button", { name });

function privatePaper() {
  return {
    workspaceId: "workspace-1",
    path: "Plan.md",
    folder: "canvas-folder",
    channelId: "private-room",
    check: vi.fn(async (_signal: AbortSignal) => "save-1"),
  };
}

async function printStory() {
  vi.stubGlobal("crypto", webcrypto);
  const paper = privatePaper();
  const exportDocumentFile = vi.fn(async (_input: { content: string }) => ({ path: "Paper.html" }));
  vi.stubGlobal("dohcDesktop", { ...window.dohcDesktop, exportDocumentFile });
  const note = await openNote(
    "---\ntitle: Secret title\n---\n\nI wound the **clock**.\n\nRing.\n\n[Dad](https://private.invalid/)\n\nRing.",
    true,
    paper,
  );
  await note.open();
  fireEvent.click(button("Paper slips"));
  fireEvent.click(button("Save HTML"));
  await screen.findByText(/Copy saved/);
  const payload = exportDocumentFile.mock.calls[0]![0];
  expect(payload).toMatchObject({
    kind: "html",
    playable: { channelId: paper.channelId, folder: paper.folder, paths: [paper.path] },
  });
  expect(payload.content).not.toMatch(
    /private-room|workspace-1|Plan\.md|private-object|Secret title|private\.invalid/,
  );
  const html = new DOMParser().parseFromString(payload.content, "text/html");
  const words = Array.from(html.querySelectorAll("#slips p"), (p) => p.textContent!);
  expect(words).toEqual(["I wound the clock.", "Ring.", "Dad", "Ring."]);
  const { format, id } = html.querySelector("main")!.dataset;
  async function bring(order = "4 3 1 2", replaceOrder?: string) {
    const data = await orderText(format!, id!, words, order.split(" ").map(Number));
    const file = new NodeFile(
      [replaceOrder ? data.replace(order, replaceOrder) : data],
      "Paper.order.txt",
    );
    fireEvent.change(screen.getByLabelText("Paper order file"), { target: { files: [file] } });
  }
  return { ...note, check: paper.check, bring, before: yDocToMarkdown(note.ydoc) };
}

it("keeps Paper slips and Lend a paragraph out of the way until Extra tools is on", async () => {
  setExtraToolsOn(false);
  const note = await openNote("Start\n\nMeet at dawn.", true, privatePaper());
  await note.open();
  for (const name of ["Paper slips", "Lend a paragraph", "Bring back"])
    expect(screen.queryByRole("button", { name })).toBeNull();
  fireEvent.keyDown(screen.getByDisplayValue("Meet at dawn."), { key: "Enter", altKey: true });
  expect(screen.queryByRole("dialog", { name: "Lend a paragraph" })).toBeNull();
  act(() => setExtraToolsOn(true));
  expect(button("Paper slips")).toBeTruthy();
  expect(button("Lend a paragraph")).toBeTruthy();
});

it("lets an open Lend a paragraph finish when Extra tools goes off", async () => {
  const note = await openNote("Start\n\nMeet at dawn.", true);
  await note.open();
  fireEvent.click(button("Lend a paragraph"));
  const dialog = await screen.findByRole("dialog", { name: "Lend a paragraph" });
  act(() => setExtraToolsOn(false));
  expect(dialog.isConnected).toBe(true);
  fireEvent.click(button("Back"));
  expect(screen.queryByRole("button", { name: "Lend a paragraph" })).toBeNull();
  act(() => setExtraToolsOn(true));
  expect(screen.queryByRole("dialog", { name: "Lend a paragraph" })).toBeNull();
  expect(button("Lend a paragraph")).toBeTruthy();
});

it("offers Paper slips only on private Main and explains why a structured slip can't print", async () => {
  const paper = privatePaper();
  const note = await openNote("# Heading\n\nText", true, paper);
  for (const props of [{ version: "draft" }, { privateRoom: false }, { path: "Other.md" }]) {
    note.show(props);
    await note.open();
    expect(screen.queryByRole("button", { name: "Paper slips" })).toBeNull();
    fireEvent.click(button("Cancel"));
  }
  note.show({});
  await note.open();
  expect(button("Paper slips")).toBeTruthy();
  note.unmount();
  const mixed = await openNote("Introduction\n\n- A list item", true, paper);
  await mixed.open();
  expect(screen.queryByRole("button", { name: "Paper slips" })).toBeNull();
  expect(screen.getByText(/Paper slips.*paragraphs or headings/)).toBeTruthy();
  expect(paper.check).not.toHaveBeenCalled();
});

it("reviews repeated slips by original number, retains rich nodes and undoes a paper gather once", async () => {
  const { ydoc, editor, before, bring, open } = await printStory();
  fireEvent.click(button("Back"));
  fireEvent.click(button("Cancel"));
  await open();
  fireEvent.click(button("Paper slips"));
  await bring();
  const proposed = await screen.findByRole("region", { name: "Paper order" });
  expect(Array.from(proposed.querySelectorAll("small"), (n) => n.textContent)).toEqual([
    "4 → 1",
    "3 → 2",
    "1 → 3",
    "2 → 4",
  ]);
  expect(proposed.querySelector('[data-marks~="bold"]')?.textContent).toBe("clock");
  expect(yDocToMarkdown(ydoc)).toBe(before);
  await bring("4 3 1 4");
  expect((await screen.findByRole("alert")).textContent).toContain("exactly once");
  expect(screen.queryByRole("button", { name: "Gather" })).toBeNull();
  // The numbers still form a complete permutation after two were transposed.
  await bring("4 3 1 2", "4 1 3 2");
  expect((await screen.findByRole("alert")).textContent).toContain("fresh copy");
  expect(screen.queryByRole("button", { name: "Gather" })).toBeNull();
  await bring();
  fireEvent.click(await screen.findByRole("button", { name: "Gather" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(yDocToMarkdown(ydoc)).toContain(
    "Ring.\n\n[Dad](https://private.invalid/)\n\nI wound the **clock**.\n\nRing.",
  );
  act(() => {
    editor.commands.undo();
  });
  expect(yDocToMarkdown(ydoc)).toBe(before);
});

it("moving only the opening slip to the end keeps the other Yjs block anchors", async () => {
  const { editor, bring } = await printStory();
  const source = {
    workspaceId: "workspace-1",
    path: "Plan.md",
    versionId: "main",
    objectId: "private-object",
  };
  const key = (index: number) => paragraphKey(editor.state, source, index);
  const before = [key(1), key(2), key(3)];
  expect(before).not.toContain(null);
  await bring("2 3 4 1");
  fireEvent.click(await screen.findByRole("button", { name: "Gather" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect([key(0), key(1), key(2)]).toEqual(before);
});

it("refuses a replacement file or an edit and undo even with identical words", async () => {
  const { open, editor, bring, ydoc, before, show } = await printStory();
  fireEvent.click(button("Back"));
  fireEvent.click(button("Cancel"));
  show({ objectId: "different-object" });
  await open();
  fireEvent.click(button("Paper slips"));
  await bring();
  expect((await screen.findByRole("alert")).textContent).toContain("fresh copy");
  fireEvent.click(button("Back"));
  fireEvent.click(button("Cancel"));
  show({});
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText("!", 2));
    editor.commands.undo();
  });
  expect(yDocToMarkdown(ydoc)).toBe(before);
  await open();
  fireEvent.click(button("Paper slips"));
  await bring();
  expect((await screen.findByRole("alert")).textContent).toContain("fresh copy");
  fireEvent.click(button("Back"));
  fireEvent.change(screen.getByLabelText("Slip 1"), { target: { value: "New words" } });
  expect(screen.queryByRole("button", { name: "Paper slips" })).toBeNull();
});

it("refuses a newer save even if the printed words and editor document match", async () => {
  const { bring, check, ydoc, before } = await printStory();
  await bring();
  const gather = await screen.findByRole("button", { name: "Gather" });
  check.mockResolvedValue("save-2");
  fireEvent.click(gather);
  expect((await screen.findByRole("alert")).textContent).toContain("fresh copy");
  await bring();
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("fresh copy"));
  expect(screen.queryByRole("button", { name: "Gather" })).toBeNull();
  expect(yDocToMarkdown(ydoc)).toBe(before);
});

it("drops a pending gather when the private Room goes away", async () => {
  const { bring, check, ydoc, before, show } = await printStory();
  // Successful permission checks from Save and Open can't stand in for a
  // failed Gather check, even when the bridge didn't provide an error.
  await bring();
  const first = await screen.findByRole("button", { name: "Gather" });
  check.mockRejectedValueOnce(undefined);
  fireEvent.click(first);
  expect((await screen.findByRole("alert")).textContent).toContain("private");
  expect(yDocToMarkdown(ydoc)).toBe(before);
  await bring();
  const gather = await screen.findByRole("button", { name: "Gather" });
  const pending = Promise.withResolvers<string>();
  check.mockImplementationOnce(() => pending.promise);
  fireEvent.click(gather);
  const [signal] = check.mock.calls.at(-1)!;
  show({ privateRoom: false });
  expect(signal.aborted).toBe(true);
  await act(async () => pending.resolve("save-1"));
  expect(screen.queryByRole("button", { name: "Paper slips" })).toBeNull();
  expect(gather.isConnected).toBe(false);
  expect(yDocToMarkdown(ydoc)).toBe(before);
});

async function lend() {
  vi.stubGlobal("crypto", webcrypto);
  const exportDocumentFile = vi.fn(async (_input: { content: string }) => ({
    path: "/tmp/Paragraph.html",
  }));
  vi.stubGlobal("dohcDesktop", { ...window.dohcDesktop, exportDocumentFile });
  const note = await openNote("Private start\n\nMeet at dawn.\n\nPrivate end", true);
  await note.open();
  act(() => screen.getByDisplayValue("Meet at dawn.").focus());
  fireEvent.click(button("Lend a paragraph"));
  fireEvent.click(button("Save HTML"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const input = exportDocumentFile.mock.calls[0]![0];
  expect(input).toMatchObject({ kind: "html", suggestedName: "Paragraph" });
  expect(input.content).not.toMatch(
    /Private start|Private end|workspace-1|private-object|Plan\.md/,
  );
  const html = new DOMParser().parseFromString(input.content, "text/html");
  const { id, format } = html.querySelector("main")!.dataset;
  const original = html.getElementById("original")!.textContent;
  expect(original).toBe("Meet at dawn.");
  function bring(reply: string) {
    const file = new NodeFile([JSON.stringify({ id, format, original, reply })], "reply.json");
    fireEvent.change(screen.getByLabelText("Paragraph reply"), { target: { files: [file] } });
  }
  return { ...note, bring };
}

it("lends the middle slip with the keyboard without tabbing through later paragraphs", async () => {
  const { open } = await openNote("Private start\n\nMeet at dawn.\n\nPrivate end", true);
  await open();
  const user = userEvent.setup();
  act(() => screen.getByDisplayValue("Meet at dawn.").focus());
  await user.keyboard("{Alt>}{Enter}{/Alt}");
  expect(screen.getByRole("article").textContent).toBe("Meet at dawn.");
});

it("keeps a reply attached when a new paragraph arrives above the original", async () => {
  const { editor, open, bring } = await lend();
  const { state } = editor;
  act(() =>
    editor.view.dispatch(
      state.tr.insert(
        0,
        state.schema.nodes.paragraph!.create(null, state.schema.text("New preface")),
      ),
    ),
  );
  await open();
  bring("Meet at noon.");
  fireEvent.click(await screen.findByRole("button", { name: "Keep reply" }));
  expect(editor.state.doc.child(0).textContent).toBe("New preface");
  expect(editor.state.doc.child(2).textContent).toBe("Meet at noon.");
  expect(editor.state.doc.child(3).textContent).toBe("Private end");
});

it("previews a literal reply after other writing and undoes only the approved paragraph", async () => {
  const { ydoc, editor, open, bring } = await lend();
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText("Longer ", 1));
  });
  const before = yDocToMarkdown(ydoc);
  await open();
  const reply = '<img src="https://example.invalid/"> *early* 🥐';
  bring(reply);
  const keep = await screen.findByRole("button", { name: "Keep reply" });
  const preview = screen.getByRole("region", { name: "Live preview" });
  expect(preview.querySelector("[data-active]")!.textContent).toBe(reply);
  expect(preview.querySelector("img, a, em")).toBeNull();
  fireEvent.click(button("Preview original"));
  expect(preview.querySelector("[data-active]")!.textContent).toBe("Meet at dawn.");
  expect(keep.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button("Preview reply"));
  expect(yDocToMarkdown(ydoc)).toBe(before);
  expect(hasPendingEditorDrafts()).toBe(false);
  fireEvent.click(keep);
  expect(editor.state.doc.child(1).textContent).toBe(reply);
  expect(editor.view.dom.querySelector("img, a, em")).toBeNull();
  expect(yDocToMarkdown(ydoc)).not.toContain("<img");
  act(() => {
    editor.commands.undo();
  });
  expect(yDocToMarkdown(ydoc)).toBe(before);
});

it("follows the slip through a private reorder but never writes after a version change", async () => {
  const { ydoc, open, bring, show } = await lend();
  const before = yDocToMarkdown(ydoc);
  await open();
  fireEvent.keyDown(screen.getByDisplayValue("Meet at dawn."), { key: "ArrowUp", altKey: true });
  bring("Meet at noon.");
  const keep = await screen.findByRole("button", { name: "Gather with reply" });
  const preview = screen.getByRole("region", { name: "Live preview" });
  expect(preview.querySelector("[data-active]")).toBe(
    preview.querySelector("[tabindex]")!.firstChild,
  );
  expect(preview.querySelector("[data-active]")!.textContent).toBe("Meet at noon.");
  show({ version: "other" });
  expect(keep.isConnected).toBe(false);
  expect(button("Copy reply")).toBeTruthy();
  fireEvent.click(button("Back"));
  expect(screen.getByLabelText("Slip 1")).toBe(screen.getByDisplayValue("Meet at dawn."));
  expect(yDocToMarkdown(ydoc)).toBe(before);
});

it("requires the same original, block and source even if the answer carries a valid id", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const { editor } = await openNote("A\n\nB\n\n**Bold**", true);
  const { state } = editor;
  const source = { workspaceId: "home", path: "Plan.md", versionId: "first", objectId: "page" };
  const draft = pullApart(state.doc);
  const id = await returnId(paragraphKey(state, source, 1)!);
  const data = { id, original: "B", reply: "A better B" };
  expect(lendingProblem(state, 2)).toContain("plain paragraph");
  expect((await matchReply(state, source, draft, data)).at).toBe(1);
  for (const field of ["workspaceId", "path", "versionId", "objectId"]) {
    const other = { ...source, [field]: "elsewhere" };
    expect((await matchReply(state, other, draft, data)).slips).toBeUndefined();
  }
  const edited = [...draft];
  edited[1] = editSlip(draft[1]!, "My B", 4, 3)[0]!;
  expect((await matchReply(state, source, edited, data)).problem).toContain("changed");
  act(() => editor.view.dispatch(gather(state, moveSlip(draft, 1, 0))));
  const moved = pullApart(editor.state.doc);
  expect((await matchReply(editor.state, source, moved, data)).slips).toBeUndefined();
  act(() =>
    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, draft[1]!.node)),
  );
  const repeated = pullApart(editor.state.doc);
  expect((await matchReply(editor.state, source, repeated, data)).problem).toContain(
    "More than one",
  );
});

it("sets the latest private draft aside on quit without gathering, then clears it on Gather", async () => {
  const { ydoc, open } = await openNote("---\ntitle: Travel\n---\n\nMeet at **dawn**.\n\nPack");
  const before = yDocToMarkdown(ydoc);
  await open();
  expect(hasPendingEditorDrafts()).toBe(false);
  const field = screen.getByDisplayValue("Pack");
  fireEvent.keyDown(field, { key: "ArrowUp", altKey: true });
  expect(hasPendingEditorDrafts()).toBe(true);
  fireEvent.change(field, { target: { value: "Pack first" } });
  expect(await settlePendingEditorDrafts()).toBe(true);
  expect(hasPendingEditorDrafts()).toBe(false);
  expect(disk.rows()).toMatchObject([
    {
      workspaceId: "workspace-1",
      path: "Plan.md",
      versionId: "first",
      text: "---\ntitle: Travel\n---\n\nPack first\n\nMeet at **dawn**.\n",
    },
  ]);
  // A different editor can cancel the quit. Continuing here must update just this copy.
  fireEvent.change(field, { target: { value: "Pack *now*" } });
  expect(hasPendingEditorDrafts()).toBe(true);
  expect(await settlePendingEditorDrafts()).toBe(true);
  expect(disk.rows()).toMatchObject([
    { text: "---\ntitle: Travel\n---\n\nPack &#42;now&#42;\n\nMeet at **dawn**.\n" },
  ]);
  expect(yDocToMarkdown(ydoc)).toBe(before);
  fireEvent.click(screen.getByRole("button", { name: "Gather" }));
  expect(yDocToMarkdown(ydoc)).toContain("Pack &#42;now&#42;");
  expect(hasPendingEditorDrafts()).toBe(false);
  expect(disk.rows()).toEqual([]);
});

it("keeps a deleted widget's draft in Recovery for the close warning if disk storage fails", async () => {
  const { ydoc, open, unmount } = await openNote("One\n\nTwo");
  await open();
  fireEvent.change(screen.getByDisplayValue("Two"), { target: { value: "Still here" } });
  disk.fail(new Error("Disk full"));
  unmount();
  expect(await settlePendingEditorDrafts()).toBe(true);
  expect(renderHook(useAllOrphanedDrafts).result.current).toMatchObject([
    {
      workspaceId: "workspace-1",
      path: "Plan.md",
      draft: { text: "One\n\nStill here\n", versionId: "first" },
      persisted: false,
    },
  ]);
  expect(yDocToMarkdown(ydoc)).toBe("One\n\nTwo\n");
});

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
  expect(disk.rows()).toEqual([]);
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
  expect(await settlePendingEditorDrafts()).toBe(true);
  expect(disk.rows()).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(disk.rows()).toEqual([]);
  expect(hasPendingEditorDrafts()).toBe(false);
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

it("hides a warm canvas's draft and recovers it under the original identity on rename or home switch", async () => {
  const { ydoc, open, show } = await openNote("One\n\nTwo");
  await open();
  fireEvent.change(screen.getByDisplayValue("One"), { target: { value: "For here only" } });
  show({ visible: false });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue("For here only")).toBeNull();
  expect(screen.queryByRole("button", { name: "Widget settings" })).toBeNull();
  show({});
  expect(screen.getByDisplayValue("For here only")).toBeTruthy();
  expect(disk.rows()).toEqual([]);
  noteOpenVersion("workspace-1", "second");
  show({ path: "Other.md" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(disk.rows()).toMatchObject([
    {
      workspaceId: "workspace-1",
      path: "Plan.md",
      versionId: "first",
      text: "For here only\n\nTwo\n",
    },
  ]);
  await open();
  fireEvent.change(screen.getByDisplayValue("One"), { target: { value: "Private" } });
  show({ path: "Other.md", workspaceId: "workspace-2" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue("Private")).toBeNull();
  expect(disk.rows()).toMatchObject([
    { path: "Plan.md", text: "For here only\n\nTwo\n" },
    { workspaceId: "workspace-1", path: "Other.md", versionId: "second", text: "Private\n\nTwo\n" },
  ]);
  expect(yDocToMarkdown(ydoc)).toBe("One\n\nTwo\n");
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
