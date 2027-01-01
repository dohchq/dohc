// @vitest-environment jsdom
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { PortalOverlays } from "../Overlay";
import { WidgetFrame } from "../canvas/WidgetSettings";
import { canvasContext } from "../canvas/canvasContext.testSupport";
import { setExtraToolsOn } from "../extraTools";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { MarkdownEditor } from "./MarkdownEditor";
import { CopyForProject } from "./copyForProject";
import { readReceipt } from "./copyReceipt";
import { stubEditorLayout } from "./editorLayout.testSupport";
import { liveNote } from "./liveNote.testSupport";

const source = { path: "canvas-a/Show.md", objectId: "page-1" };
const receiptPath = "canvas-a/Copies of Show.md";
const notes: ReturnType<typeof liveNote>[] = [];
beforeEach(() => setExtraToolsOn(true));
afterEach(() => {
  cleanup();
  setExtraToolsOn(false);
  for (const note of notes.splice(0)) note.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function showNote(
  markdown = "Private details\n\nDoors at four\n\nGuests\n\nDoors at four",
  selection = "Doors at four",
  offset = 0,
) {
  stubEditorLayout();
  userEvent.setup();
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const ydoc = liveNote(markdown);
  notes.push(ydoc);
  const saves = [{ text: markdown, origin: "ydoc" }];
  let pending: string | undefined;
  const moment = (i: number) => ({
    ...source,
    id: "save-" + i,
    operation: "write",
    versionId: "main",
    origin: saves[i]!.origin,
    momentOrder: i,
  });
  const ctx = canvasContext({ folder: "canvas-a", directOpen: true });
  const room = { id: "room", fileLinks: { kind: "any" }, roomShared: false };
  ctx.channel = { ...ctx.channel, id: room.id };
  const disk = { text: "", hash: "" };
  const createWorkspaceFile = vi.fn(async ({ initialText }: { initialText: string }) => {
    disk.text = initialText;
    disk.hash = "first";
    return { path: receiptPath };
  });
  const writeWorkspaceText = vi.fn(async ({ text }: { text: string }) => {
    disk.text = text;
    disk.hash += "-next";
    return { status: "written", contentHash: disk.hash };
  });
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    listChatChannels: async () => ({ channels: [room] }),
    listFileChats: async () => ({ fileObjectId: source.objectId }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    describeWorkReferences: async () => ({
      links: [{ reference: "page", open: { to: "file", path: source.path } }],
    }),
    listWorkspaceFiles: async () => ({
      files: disk.text ? [{ path: receiptPath, kind: "file" }] : [],
      visibility: { status: "ready", rules: [] },
    }),
    retryEngineYDocSave: async () => {
      if (pending) saves.push({ text: pending, origin: "ydoc" });
      pending = undefined;
      return "settled";
    },
    listEngineMoments: async () => ({
      activeVersionId: "main",
      moments: saves.map((_, i) => moment(i)).reverse(),
    }),
    readEngineMoment: async ({ momentId }: { momentId: string }) => {
      const i = saves.findIndex((_, index) => moment(index).id === momentId);
      return {
        moment: { ...moment(i), afterText: saves[i]!.text, beforeText: saves[i - 1]?.text ?? null },
      };
    },
    readWorkspaceText: async () => ({ contentHash: disk.hash, text: disk.text, truncated: false }),
    createWorkspaceFile,
    writeWorkspaceText,
  });
  function widget(folder: string, doc = ydoc) {
    return (
      <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
        <PortalOverlays.Provider value>
          <WidgetFrame title="Show" actions={[]}>
            <CopyForProject ctx={{ ...ctx, folder }} path={source.path} reference="page">
              <MarkdownEditor
                key={doc.guid}
                workspaceId={ctx.workspaceId}
                path={source.path}
                copySourceId={source.objectId}
                value={saves.at(-1)!.text}
                knownFiles={[]}
                onDirty={vi.fn()}
                collab={{ ydoc: doc, status: "disabled", peerCount: 0, synced: true }}
              />
            </CopyForProject>
          </WidgetFrame>
        </PortalOverlays.Provider>
      </WorkspaceSessionProvider>
    );
  }
  const view = render(widget(ctx.folder));
  const element = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  const editor = element.editor!;
  const from = editor.state.doc.child(0).nodeSize + 1 + offset;
  const to = from + selection.length;
  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
  async function open() {
    fireEvent.click(await screen.findByRole("button", { name: "Widget settings" }));
    fireEvent.click(await screen.findByTitle("Review copies and prepare corrections"));
    return within(await screen.findByRole("dialog", { name: "Copy for" }));
  }
  async function remount() {
    const fresh = liveNote(saves.at(-1)!.text);
    notes.push(fresh);
    view.rerender(widget(ctx.folder, fresh));
    const element = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
    return element.editor!;
  }
  const dialog = await open();
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Crew" } });
  const copy = dialog.getByRole("button", { name: "Copy" });
  await waitFor(() => expect(copy.matches(":disabled")).toBe(false));
  return {
    clipboard,
    copy,
    dialog,
    disk,
    open,
    editor,
    from,
    room,
    createWorkspaceFile,
    writeWorkspaceText,
    async markAndClose() {
      fireEvent.click(copy);
      fireEvent.click(await dialog.findByRole("button", { name: "I sent this" }));
      await dialog.findByRole("button", { name: "Undo sent mark" });
      fireEvent.click(dialog.getByRole("button", { name: "Close" }));
      return disk.text;
    },
    async reopenAfterFiles(...updates: string[]) {
      for (const text of updates) saves.push({ text, origin: "local-file" });
      await remount();
      return open();
    },
    async restart(select = false) {
      const reopened = await remount();
      act(() => {
        reopened.view.dispatch(reopened.state.tr.insertText("six", to - 4, to));
        if (select) reopened.commands.setTextSelection({ from, to: to - 1 });
      });
      // Open inside the debounce. History still ends with "four" until the
      // editor asks Main to settle the edit.
      pending = markdown.replace("Doors at four", "Doors at six");
      return open();
    },
    edit: () => act(() => editor.view.dispatch(editor.state.tr.insertText("six", to - 4, to))),
    switchProject: () => view.rerender(widget("canvas-b")),
  };
}

it.each([
  ["Doors at four. Pay Sam.", "Doors at four.", "Doors at four.", " Alarm code 4412."],
  ["Crew: Doors at four.", "Doors at four", "Doors at four", " PIN 1234"],
  ["Crew: Doors at four.", "Doors at four.", "", "PIN 1234 "],
  ["Crew: “Doors at four.”", "“Doors at four.”", "“Doors at four", " PIN 1234"],
  ["Crew: “Doors at four.”", "“Doors at four.”", "“", "PIN 1234 "],
])(
  "keeps text typed beside a live selection out of corrections in %s (case %#)",
  async (line, selection, before, extra) => {
    const note = await showNote("Show\n\n" + line, selection, line.indexOf(selection));
    const receipt = await note.markAndClose();
    const at = note.from + before.length;
    act(() => note.editor.view.dispatch(note.editor.state.tr.insertText(extra, at)));
    const reopened = await note.open();
    const row = await reopened.findByRole("article", { name: "Crew" });
    expect(row.textContent).not.toContain(extra.trim());
    expect(within(row).getByText("Choose passage")).toBeTruthy();
    expect(reopened.queryByRole("button", { name: "Copy correction" })).toBeNull();
    expect(note.clipboard.mock.calls).toEqual([[selection]]);
    expect(note.disk.text).toBe(receipt);
  },
);

it.each([
  ["Doors at four. Pay Sam.", "Doors at four.", "Doors at four.", " Alarm code 4412."],
  ["Crew: Doors at four.", "Doors at four", "Doors at four", " PIN 1234"],
  ["Crew: “Doors at four.”", "“Doors at four.”", "“Doors at four", " PIN 1234"],
  ["Crew: “Doors at four.”", "“Doors at four.”", "“", "PIN 1234 "],
  ["Crew: “Doors at four.”", "“Doors at four.”", "“Doors at four", "1234"],
])(
  "does not widen a live copy when a second edit changes its words (case %#)",
  async (line, selection, before, extra) => {
    const note = await showNote("Show\n\n" + line, selection, line.indexOf(selection));
    const receipt = await note.markAndClose();
    const at = note.from + before.length;
    const word = note.from + selection.indexOf("four");
    const change = (from: number) =>
      act(() => note.editor.view.dispatch(note.editor.state.tr.insertText("five", from, from + 4)));
    const insert = () =>
      act(() => note.editor.view.dispatch(note.editor.state.tr.insertText(extra, at)));
    if (before.endsWith(".")) {
      change(word);
      insert();
    } else {
      insert();
      change(at <= word ? word + extra.length : word);
    }
    expect(note.editor.getText()).toContain("five");
    expect(note.editor.getText()).toContain(extra.trim());
    const reopened = await note.open();
    const row = await reopened.findByRole("article", { name: "Crew" });
    expect(row.textContent).not.toContain(extra.trim());
    expect(within(row).getByText("Choose passage")).toBeTruthy();
    expect(reopened.queryByRole("button", { name: "Copy correction" })).toBeNull();
    expect(note.clipboard.mock.calls).toEqual([[selection]]);
    expect(note.disk.text).toBe(receipt);
  },
);

it.each([
  ["“Room 1204. Call 1700.”", "Room 1204. ", "", " PIN 4412.", "”"],
  ["“Load in at 1900.”", "in at 1900", "at noon", " 4412", ".”"],
])(
  "asks again even when a deletion masks a new private detail in %s",
  async (selection, removed, replacement, extra, end) => {
    const prefix = "Crew: ";
    const note = await showNote("Show\n\n" + prefix + selection, selection, prefix.length);
    const receipt = await note.markAndClose();
    const at = note.from + selection.indexOf(removed);
    act(() =>
      note.editor.view.dispatch(
        note.editor.state.tr.insertText(replacement, at, at + removed.length),
      ),
    );
    const shorter = selection.replace(removed, replacement);
    const insertAt = note.from + shorter.length - end.length;
    act(() => note.editor.view.dispatch(note.editor.state.tr.insertText(extra, insertAt)));
    expect(note.editor.getText()).toContain(shorter.slice(0, -end.length) + extra + end);
    const reopened = await note.open();
    const row = await reopened.findByRole("article", { name: "Crew" });
    expect(row.textContent).not.toContain("4412");
    expect(within(row).getByText("Choose passage")).toBeTruthy();
    expect(reopened.queryByRole("button", { name: "Copy correction" })).toBeNull();
    expect(note.clipboard.mock.calls).toEqual([[selection]]);
    expect(note.disk.text).toBe(receipt);
  },
);

it("does not assign the remaining guest time to Crew after two external saves", async () => {
  const line = "Calls: 7 pm for Crew, 7 pm for Guests, 9 pm for Hosts.";
  const note = await showNote("Show\n\n" + line, "7 pm", line.indexOf("7 pm"));
  const receipt = await note.markAndClose();
  expect(readReceipt(source, receipt)[0]?.saved).toEqual({ moment: "save-0", block: 1 });
  const reopened = await note.reopenAfterFiles(
    "Show\n\nCalls: 7 pm for Guests.",
    "Show\n\nCalls: 8 pm for Guests.",
  );
  await reopened.findByText("Choose passage");
  expect(reopened.queryByRole("button", { name: "Copy correction" })).toBeNull();
  expect(note.clipboard.mock.calls).toEqual([["7 pm"]]);
  expect(note.disk.text).toBe(receipt);
});

it("recovers both edits to the selected paragraph under its heading", async () => {
  const line = "Meet us at Clover Gate by 16:20. Bring a small towel for the carrier.";
  const markdown = "## Crew\n\n" + line + "\n\n## Guests\n\n" + line;
  const note = await showNote(markdown, line);
  await note.markAndClose();
  const moved = markdown.replace("Clover Gate", "Lantern Yard");
  const later = moved.replace("16:20", "17:05");
  const reopened = await note.reopenAfterFiles(moved, later);
  fireEvent.click(await reopened.findByRole("button", { name: "Copy correction" }));
  await reopened.findByText("Correction prepared");
  const revised = line.replace("Clover Gate", "Lantern Yard").replace("16:20", "17:05");
  expect(note.clipboard.mock.calls).toEqual([[line], [revised]]);
  const [first, correction] = readReceipt(source, note.disk.text);
  expect(first?.sent).toBeTruthy();
  expect(correction?.original).toBe(1);
  expect(correction?.saved).toEqual({ moment: "save-2", block: 1 });
});

it("reviews a live edit after reopening and keeps the earlier marked copy in one plain note", async () => {
  const note = await showNote();
  fireEvent.click(note.copy);
  const mark = await note.dialog.findByRole("button", { name: "I sent this" });
  expect(note.createWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({
      relativePath: receiptPath,
      expectedVersionId: "main",
      exclusive: true,
    }),
  );
  expect(note.disk.text).not.toContain("Private details");
  expect(note.clipboard).toHaveBeenCalledWith("Doors at four");
  fireEvent.click(mark);
  await note.dialog.findByRole("button", { name: "Undo sent mark" });
  expect(note.writeWorkspaceText).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedContentHash: "first",
      localMainOnly: true,
      expectedVersionId: "main",
    }),
  );
  fireEvent.click(note.dialog.getByRole("button", { name: "Close" }));
  expect(note.editor.state.selection.empty).toBe(true);
  note.edit();
  const reopened = await note.open();
  const row = within(await reopened.findByRole("article", { name: "Crew" }));
  expect(row.getByText("four", { selector: "mark" })).toBeTruthy();
  expect(row.getByText("six", { selector: "mark" })).toBeTruthy();
  fireEvent.click(row.getByRole("button", { name: "Copy correction" }));
  await row.findByText("Correction prepared");
  expect(note.clipboard.mock.calls).toEqual([["Doors at four"], ["Doors at six"]]);
  const entries = readReceipt(source, note.disk.text);
  expect(entries[0]!.sent).toBeTruthy();
  expect(entries[1]!.sent).toBeUndefined();
  expect(entries.map((copy) => copy.text)).toEqual(["Doors at four", "Doors at six"]);
});

it("reviews a saved occurrence with a freshly seeded editor and no selection", async () => {
  const note = await showNote();
  const before = await note.markAndClose();
  expect(readReceipt(source, before)[0]?.saved).toEqual({ moment: "save-0", block: 1 });
  const reopened = await note.restart();
  await reopened.findByText("Marked sent with older text");
  expect(reopened.queryByRole("textbox")).toBeNull();
  expect(note.disk.text).toBe(before);
  expect(note.clipboard).toHaveBeenCalledTimes(1);
  fireEvent.click(reopened.getByRole("button", { name: "Copy correction" }));
  await reopened.findByText("Correction prepared");
  const [initial, corrected] = readReceipt(source, note.disk.text);
  expect(corrected?.place).toBe(initial?.place);
  expect(corrected?.saved).toEqual({ moment: "save-1", block: 1 });
  expect(note.clipboard).toHaveBeenLastCalledWith("Doors at six");
});

it("keeps a quick selection after restart in the original audience’s thread", async () => {
  const note = await showNote();
  await note.markAndClose();
  const reopened = await note.restart(true);
  const input = await reopened.findByRole("textbox", { name: "Copy for" });
  fireEvent.change(input, { target: { value: "Crew" } });
  const form = within(input.closest("form")!);
  fireEvent.click(await form.findByRole("button", { name: "Copy correction" }));
  await reopened.findByText("Correction prepared");
  const entries = readReceipt(source, note.disk.text);
  expect(entries).toHaveLength(2);
  expect(entries[1]?.original).toBe(1);
  expect(note.clipboard.mock.calls).toEqual([["Doors at four"], ["Doors at six"]]);
});

it("rechecks privacy even before the canvas repaints and refuses an edit during review", async () => {
  const note = await showNote();
  note.room.roomShared = true;
  fireEvent.click(note.copy);
  await note.dialog.findByText(/Reopen this note on its private canvas/);
  note.room.roomShared = false;
  note.edit();
  await note.dialog.findByText(/note changed during review/);
  expect(note.copy.matches(":disabled")).toBe(true);
  expect(note.createWorkspaceFile).not.toHaveBeenCalled();
  expect(note.clipboard).not.toHaveBeenCalled();
});

it("retires clipboard and feedback when another project replaces a pending write", async () => {
  const note = await showNote();
  const late = deferred<{ path: string }>();
  note.createWorkspaceFile.mockReturnValueOnce(late.promise);
  fireEvent.click(note.copy);
  await waitFor(() => expect(note.createWorkspaceFile).toHaveBeenCalledOnce());
  note.switchProject();
  await act(async () => late.resolve({ path: receiptPath }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(note.clipboard).not.toHaveBeenCalled();
});

it("is offered only with Extra tools on, and an open one finishes", async () => {
  const note = await showNote("Show\n\nMeet at dawn.", "dawn", 8);
  await note.open();
  act(() => setExtraToolsOn(false));
  expect(screen.getByRole("dialog", { name: "Copy for" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Copy for" })).toBeNull());
  expect(screen.queryByTitle("Review copies and prepare corrections")).toBeNull();
});
