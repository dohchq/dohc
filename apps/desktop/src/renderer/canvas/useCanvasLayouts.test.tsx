// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { deferred } from "../../testing/deferred";
import { draftFilesForTests } from "../orphanedDraftFiles.testHarness";
import { clearStoredDrafts, loadDraftFiles } from "../orphanedDraftStorage";
import { canRemoveField } from "../fieldRemoval";
import { WorkspaceSessionProvider, useWorkspaceSession } from "../workspace/workspaceSession";
import {
  hasPendingEditorDrafts,
  saveDraftsBeforeVersionChange,
  settlePendingEditorDrafts,
} from "../pendingEditorDrafts";
import { canvasFolder, newCanvas, type CanvasRecord, type Layout } from "./canvasStore";
import { useCanvasLayouts } from "./useCanvasLayouts";
import { changeView, restoreCard } from "./canvasPlacement";
import {
  deferCalendarDate,
  finishDate,
  removedCalendar,
  setCalendarDate,
  type DateChoice,
} from "../collections/calendarDateChoice";

afterEach(() => {
  cleanup();
  clearStoredDrafts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function fixture() {
  const layout = { ...newCanvas("Fair"), roomId: "room-1" };
  const id = layout.id;
  const folderPath = canvasFolder(id);
  const channel = {
    id: layout.roomId,
    name: layout.channelName,
    folderPath,
    kind: "channel",
    type: "chat",
  } as CanvasRecord["channel"];
  const marker = folderPath + "/canvas.dohc.json";
  const key = "home:recovery:" + id;
  const store = draftFilesForTests();
  const desk = {
    ...store.calls,
    platform: "win32",
    disk: layout as Layout,
    versionId: "main",
    async listWorkspaceVersions() {
      return { versions: [], activeVersionId: this.versionId };
    },
    async listChatChannels() {
      return { channels: [channel] };
    },
    async readWorkspaceText() {
      const text = JSON.stringify(this.disk);
      return { text, contentHash: text, truncated: false };
    },
    async writeWorkspaceText(input: {
      text: string;
      expectedContentHash: string;
      expectedVersionId?: string;
    }): Promise<{ status: string; contentHash?: string }> {
      if (JSON.stringify(this.disk) !== input.expectedContentHash) return { status: "conflict" };
      this.disk = JSON.parse(input.text);
      return { status: "written", contentHash: JSON.stringify(this.disk) };
    },
  };
  vi.stubGlobal("dohcDesktop", desk);
  const report = vi.fn();
  const clear = vi.fn();
  const open = (running: { key: string }[] = [], missing = false, versionId = "main") => {
    desk.versionId = versionId;
    return renderHook(
      () => ({
        session: useWorkspaceSession(),
        ...useCanvasLayouts(
          "home",
          "home",
          missing ? [] : [{ layout: desk.disk, hash: JSON.stringify(desk.disk), channel }],
          report,
          missing ? [id] : [],
          running,
          clear,
          versionId,
        ),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <WorkspaceSessionProvider workspaceId="home">{children}</WorkspaceSessionProvider>
        ),
      },
    );
  };
  const card = {
    id: crypto.randomUUID(),
    reference: "room" as const,
    z: 1,
    bounds: { x: 0, y: 0, width: 400, height: 350 },
  };
  return { desk, report, clear, id, marker, key, open, card, layout, store };
}

function withCalendar() {
  const { open, desk, card, layout, id } = fixture();
  const calendar = { ...card, reference: "x".repeat(43), view: { kind: "calendar" as const } };
  desk.disk = { ...layout, cards: [calendar] };
  const { result } = open();
  const { session, edit } = result.current;
  const choice: DateChoice = {
    fieldId: crypto.randomUUID(),
    tableId: crypto.randomUUID(),
    hash: "a".repeat(64),
    revision: 2,
    placements: new Map(),
  };
  setCalendarDate(session, "orders", choice);
  deferCalendarDate(choice, desk.disk, calendar.id, edit);
  return { desk, calendar, session, choice, id, edit };
}

it("saves the first date on a hidden calendar without replacing later search settings", async () => {
  const { desk, calendar, session, choice, id, edit } = withCalendar();
  act(() =>
    edit(id, (layout) => changeView(layout, calendar.id, { kind: "calendar", search: "Tea" })),
  );
  await act(async () => finishDate(session, "orders", choice));
  await waitFor(() =>
    expect(desk.disk.cards).toEqual([
      { ...calendar, view: { kind: "calendar", search: "Tea", field: choice.fieldId } },
    ]),
  );
});

it("does not choose Date again after switching away and back with a second field", async () => {
  const { desk, calendar, session, choice, id, edit } = withCalendar();
  act(() => {
    edit(id, (layout) => changeView(layout, calendar.id, { kind: "table" }));
    edit(id, (layout) => changeView(layout, calendar.id, { kind: "calendar" }));
  });
  await act(async () => finishDate(session, "orders", choice));
  await waitFor(() => expect(canRemoveField(session)).toBe(true));
  expect(desk.disk.cards).toEqual([calendar]);
});

it("matches a replacement widget on Undo only if its saved settings also match", async () => {
  const { desk, calendar, session, choice, id, edit } = withCalendar();
  const restore = removedCalendar(session, id, calendar);
  act(() => edit(id, (layout) => ({ ...layout, cards: [] })));
  await act(async () => finishDate(session, "orders", choice));
  const replacement = {
    ...calendar,
    id: crypto.randomUUID(),
    view: { ...calendar.view, field: choice.fieldId },
  };
  const layout = { ...desk.disk, cards: [replacement] };
  expect(restoreCard(layout, restore())).toBe(layout);
  const filtered = changeView(layout, replacement.id, { ...replacement.view, search: "Tea" });
  expect(restoreCard(filtered, restore()).cards).toHaveLength(2);
});

it("keeps field review for a legacy recovery, active writes, hidden editors and a retired home", async () => {
  const { open, layout, key, id } = fixture();
  localStorage.setItem(key, JSON.stringify({ ...layout, title: "Unpublished" }));
  const { result, unmount } = open();
  const session = result.current.session;
  expect(canRemoveField(session)).toBe(false);
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(canRemoveField(session)).toBe(true));
  act(() => result.current.edit(id, (l) => ({ ...l, title: "Updated" })));
  expect(canRemoveField(session)).toBe(false);
  await waitFor(() => expect(canRemoveField(session)).toBe(true));
  const editor = document.createElement("input");
  editor.hidden = true;
  editor.setAttribute("data-cell-editor", "");
  document.body.append(editor);
  try {
    expect(canRemoveField(session)).toBe(false);
  } finally {
    editor.remove();
  }
  expect(canRemoveField(session)).toBe(true);
  unmount();
  expect(canRemoveField(session)).toBe(false);
});

it("deletes and restores the exact saved layout and refuses a stale deletion", async () => {
  const { desk, open, card, layout, id } = fixture();
  desk.disk = { ...layout, cards: [card] };
  const original = desk.disk;
  const first = open();
  const target = first.result.current.records[0]!;
  await act(async () => {
    await first.result.current.setDeleted(target, true);
  });
  expect(desk.disk).toEqual({ ...original, deleted: true });
  act(() => first.result.current.edit(id, (l) => ({ ...l, title: "Late edit" })));
  first.unmount();
  const { result } = open();
  expect(result.current.records[0]!.layout).toEqual({ ...original, deleted: true });
  await act(async () => {
    await result.current.setDeleted(result.current.records[0]!, false);
  });
  expect(desk.disk).toEqual(original);
  desk.disk = { ...original, title: "Newer edit" };
  await act(async () => {
    await expect(result.current.setDeleted(result.current.records[0]!, true)).rejects.toThrow();
  });
  expect(desk.disk).toEqual({ ...original, title: "Newer edit" });
  await waitFor(() => expect(result.current.records[0]!.layout).toEqual(desk.disk));
});

it("picks up a Room's sharing and its removal when the layout hasn't changed", async () => {
  const { desk, open } = fixture();
  const { result } = open();
  const [listed] = (await desk.listChatChannels()).channels;
  vi.spyOn(desk, "listChatChannels").mockResolvedValueOnce({
    channels: [{ ...listed!, roomShared: true, fileLinks: { kind: "none" } }],
  });
  act(() => result.current.refreshLayouts());
  const channel = () => result.current.records[0]!.channel;
  await waitFor(() => expect(channel().roomShared).toBe(true));
  expect(channel().fileLinks?.kind).toBe("none");
  expect(result.current.records[0]!.layout).toEqual(desk.disk);

  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(channel().roomShared).toBeUndefined());
  expect(channel().fileLinks).toBeUndefined();
  expect(result.current.records[0]!.layout).toEqual(desk.disk);
});

it("picks up a Room's new sharing while the canvas waits for review", async () => {
  const { desk, id, card, open } = fixture();
  const app = { ...card, reference: "a".repeat(43) };
  desk.disk = { ...desk.disk, cards: [app] };
  const { result } = open([{ key: id + "/" + app.id }]);
  desk.disk = { ...desk.disk, deleted: true };
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  const [listed] = (await desk.listChatChannels()).channels;
  vi.spyOn(desk, "listChatChannels").mockResolvedValue({
    channels: [{ ...listed!, roomShared: true }],
  });
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.records[0]!.channel.roomShared).toBe(true));
  expect(result.current.recoveries).toHaveLength(1);
  expect(result.current.records[0]!.layout.deleted).toBeUndefined();
});

it("holds a remote deletion for review when it would close an open app", async () => {
  const { desk, id, card, open } = fixture();
  const app = { ...card, reference: "a".repeat(43) };
  desk.disk = { ...desk.disk, cards: [app] };
  const { result } = open([{ key: id + "/" + app.id }]);
  desk.disk = { ...desk.disk, deleted: true };
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.recoveries[0]?.disk.layout.deleted).toBe(true));
  expect(result.current.records[0]!.layout.deleted).toBeUndefined();
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.records[0]!.layout.deleted).toBe(true));
});

it("reconciles an event during a write and never rolls back the new save with a late read", async () => {
  const { desk, id, marker, open, card } = fixture();
  const barrier = deferred<void>();
  const read = desk.readWorkspaceText.bind(desk);
  const held = vi.spyOn(desk, "readWorkspaceText").mockImplementationOnce(async () => {
    const stale = await read();
    await barrier.promise;
    return stale;
  });
  const { result } = open();
  act(() => result.current.refreshLayouts([marker]));
  await waitFor(() => expect(held).toHaveBeenCalled());
  const written = deferred<void>();
  const write = desk.writeWorkspaceText.bind(desk);
  vi.spyOn(desk, "writeWorkspaceText").mockImplementationOnce(async (input) => {
    const result = await write(input);
    await written.promise;
    return result;
  });
  act(() => result.current.edit(id, (l) => ({ ...l, title: "Mine" })));
  desk.disk = { ...desk.disk, cards: [card] };
  act(() => result.current.refreshLayouts([marker]));
  await act(async () => barrier.resolve());
  await act(async () => written.resolve());
  await waitFor(() => expect(result.current.records[0]!.layout).toEqual(desk.disk));
  expect(desk.disk).toMatchObject({ title: "Mine", cards: [card] });
});

it("captures the newest edit before a crash, merges independent changes on restore and retires the copy", async () => {
  const { desk, store, id, card, open } = fixture();
  await loadDraftFiles();
  const gate = deferred<void>();
  vi.spyOn(desk, "writeWorkspaceText").mockImplementationOnce(async () => {
    await gate.promise;
    throw Error("interrupted");
  });
  const first = open();
  act(() => {
    first.result.current.edit(id, (l) => ({ ...l, title: "First" }));
    first.result.current.edit(id, (l) => ({ ...l, title: "Final" }));
  });
  try {
    await waitFor(() => expect(store.rows()).toMatchObject([{ draft: { title: "Final" } }]));
  } finally {
    first.unmount();
    await act(async () => gate.resolve());
  }
  localStorage.clear();
  clearStoredDrafts();
  await loadDraftFiles();
  desk.disk = { ...desk.disk, cards: [card] };
  const { result } = open();
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(desk.disk).toMatchObject({ title: "Final", cards: [card] }));
  await waitFor(() => expect(store.files.size).toBe(0));
});

it("keeps exit blocked when disk and recovery storage fail, then drains on retry", async () => {
  const { desk, store, id, open } = fixture();
  const { result } = open();
  const writes = vi.spyOn(desk, "writeWorkspaceText").mockRejectedValue(Error("disk full"));
  store.fail(Error("quota"));
  try {
    act(() => result.current.edit(id, (l) => ({ ...l, title: "In memory" })));
    await waitFor(() => expect(result.current.saving).toBe(0));
    expect(await settlePendingEditorDrafts()).toBe(false);
    expect(hasPendingEditorDrafts()).toBe(true);
  } finally {
    writes.mockRestore();
    store.fail(null);
    // Outside act: a test that times out inside one breaks every later render.
    await settlePendingEditorDrafts();
  }
  expect(hasPendingEditorDrafts()).toBe(false);
  expect(store.rows()).toMatchObject([{ draft: { title: "In memory" } }]);
});

/** A layout whose save failed a while ago: only its recovery copy is left, and nothing is pending. */
async function failedSave(versionId = "main") {
  const f = fixture();
  const view = f.open([], false, versionId);
  const writes = vi.spyOn(f.desk, "writeWorkspaceText").mockRejectedValue(Error("disk full"));
  act(() => void view.result.current.edit(f.id, (l) => ({ ...l, title: "Not saved" })));
  await waitFor(() => expect(f.store.rows()).toHaveLength(1));
  await waitFor(() => expect(hasPendingEditorDrafts()).toBe(false));
  return { ...f, ...view, writes };
}

it.each([
  ["", false],
  [", also of a canvas that can't be read any more", true],
])("lets the version change on a layout's recovery copy%s", async (_, unreadable) => {
  const { desk, writes, result, store, marker } = await failedSave("draft");
  if (unreadable) {
    vi.spyOn(desk, "listChatChannels").mockResolvedValue({ channels: [] });
    act(() => result.current.refreshLayouts([marker]));
    await waitFor(() => expect(result.current.unavailable).toHaveLength(1));
  }
  await act(async () => expect(await saveDraftsBeforeVersionChange("home")).toBeNull());
  expect(writes).toHaveBeenCalledOnce();
  expect(store.rows()).toMatchObject([{ versionId: "draft", draft: { title: "Not saved" } }]);
});

it("lets the version change while a save hangs, once its recovery copy is stored", async () => {
  vi.useFakeTimers();
  try {
    const { desk, id, open, store } = fixture();
    const { result } = open([], false, "draft");
    vi.spyOn(desk, "writeWorkspaceText").mockReturnValue(new Promise(() => {}));
    act(() => void result.current.edit(id, (l) => ({ ...l, title: "Hanging" })));
    const changing = saveDraftsBeforeVersionChange("home");
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
    expect(await changing).toBeNull();
    expect(store.rows()).toMatchObject([{ versionId: "draft", draft: { title: "Hanging" } }]);
  } finally {
    vi.useRealTimers();
  }
});

it("stays in the version while a layout is neither saved nor kept", async () => {
  const { desk, id, open, store } = fixture();
  const { result } = open();
  vi.spyOn(desk, "writeWorkspaceText").mockRejectedValue(Error("disk full"));
  store.fail(Error("disk full"));
  act(() => void result.current.edit(id, (l) => ({ ...l, title: "In memory" })));
  await act(async () =>
    expect(await saveDraftsBeforeVersionChange("home")).toContain("could not be saved"),
  );
  store.fail(null);
  await act(async () => expect(await saveDraftsBeforeVersionChange("home")).toBeNull());
});

it("never offers or drops a layout draft over another version's layout", async () => {
  const { desk, id, result, store, marker, writes } = await failedSave("draft");
  const kept = [{ versionId: "draft", draft: { title: "Not saved" } }];
  // Main opens and its layout is read before this desk is replaced.
  const read = vi.spyOn(desk, "listWorkspaceVersions");
  const other = async (act_: () => void) => {
    read.mockClear();
    act(act_);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve))));
  };
  const draftDisk = desk.disk;
  desk.disk = { ...draftDisk, title: "Main's" };
  desk.versionId = "main";
  await other(() => result.current.refreshLayouts([marker]));
  expect(result.current.recoveries).toEqual([]);

  // A review opened in the draft still names the draft's layout when Main opens.
  desk.versionId = "draft";
  desk.disk = { ...draftDisk, cards: [] };
  await other(() => result.current.refreshLayouts([marker]));
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  desk.versionId = "main";
  await other(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  expect(store.rows()).toMatchObject(kept);
  expect(result.current.records.find((r) => r.layout.id === id)!.layout.title).toBe("Not saved");
  expect(writes).toHaveBeenCalledOnce();
});

it("offers a layout draft only in the version it was made in", async () => {
  const { open, unmount } = await failedSave("draft");
  unmount();
  await loadDraftFiles();
  const main = open([], false, "main");
  expect(main.result.current.recoveries).toEqual([]);
  main.unmount();
  const draft = open([], false, "draft");
  expect(draft.result.current.recoveries).toMatchObject([{ draft: { title: "Not saved" } }]);
});

it("never saves a layout into another version, and keeps it for its own", async () => {
  const { desk, id, open, report, store } = fixture();
  const { result } = open([], false, "draft");
  const writes = vi
    .spyOn(desk, "writeWorkspaceText")
    .mockResolvedValue({ status: "version-changed" });
  act(() => void result.current.edit(id, (l) => ({ ...l, title: "Moved late" })));
  await waitFor(() =>
    expect(report).toHaveBeenCalledWith(expect.stringContaining("belongs to the version you left")),
  );
  expect(writes).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedVersionId: "draft" }),
  );
  expect(store.rows()).toMatchObject([{ versionId: "draft", draft: { title: "Moved late" } }]);
});

it("does not overwrite a conflicting title when a queued edit races an independent merge", async () => {
  const { desk, id, open, card } = fixture();
  const { result } = open();
  const gate = deferred<void>();
  const write = desk.writeWorkspaceText.bind(desk);
  vi.spyOn(desk, "writeWorkspaceText").mockImplementationOnce(async (input) => {
    await gate.promise;
    return write(input);
  });
  desk.disk = { ...desk.disk, title: "Other" };
  act(() => {
    result.current.edit(id, (l) => ({ ...l, cards: [card] }));
    result.current.edit(id, (l) => ({ ...l, title: "Mine" }));
  });
  await act(async () => gate.resolve());
  await waitFor(() => expect(result.current.saving).toBe(0));
  act(() => result.current.edit(id, (l) => ({ ...l, title: "Later" })));
  await waitFor(() => expect(result.current.saving).toBe(0));
  expect(desk.disk).toMatchObject({ title: "Other", cards: [card] });
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  desk.disk = { ...desk.disk, title: "Third" };
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(result.current.recoveries[0]?.disk.layout.title).toBe("Third"));
  expect(desk.disk.title).toBe("Third");
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.records[0]!.layout.title).toBe("Third"));
});

it("waits for confirmation before an external removal can unmount a running app", async () => {
  const { desk, id, card, open, marker } = fixture();
  const app = { ...card, reference: "a".repeat(43) };
  desk.disk = { ...desk.disk, cards: [app] };
  const { result } = open([{ key: id + "/" + app.id }]);
  desk.disk = { ...desk.disk, cards: [] };
  act(() => result.current.refreshLayouts([marker]));
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  expect(result.current.records[0]!.layout.cards).toEqual([app]);
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.records[0]!.layout.cards).toEqual([]));
});

it("does not promise a recovery copy while a blocked device write is still pending", async () => {
  const { desk, id, store, report, open } = fixture();
  vi.spyOn(desk, "writeWorkspaceText").mockRejectedValue(Error("disk full"));
  const release = store.hold();
  const { result } = open();
  try {
    act(() => result.current.edit(id, (l) => ({ ...l, title: "Orders" })));
    await waitFor(() => expect(result.current.saving).toBe(0));
    expect(hasPendingEditorDrafts()).toBe(true);
    expect(report).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await waitFor(() => expect(report.mock.calls[0]?.[0]).toContain("A draft is available"));
  expect(hasPendingEditorDrafts()).toBe(false);
});

it("rediscovers a repaired canvas without restarting and never rewrites a missing marker", async () => {
  const { desk, layout, id, marker, open } = fixture();
  const read = vi.spyOn(desk, "readWorkspaceText").mockRejectedValueOnce(Error("missing"));
  const write = vi.spyOn(desk, "writeWorkspaceText");
  const { result } = open([], true);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(result.current.unavailable).toEqual([id]);
  act(() => result.current.refreshLayouts(["notes.md", marker.toUpperCase().replace("/", "\\")]));
  await waitFor(() => expect(result.current.records[0]?.layout).toEqual(layout));
  expect(result.current.unavailable).toEqual([]);
  expect(write).not.toHaveBeenCalled();
});

it("reports a canvas unreadable at launch once, again on Try again, and takes it back once it reads", async () => {
  const { desk, layout, id, marker, open, report, clear } = fixture();
  const read = vi.spyOn(desk, "readWorkspaceText").mockRejectedValue(Error("broken"));
  const { result } = open([], true);
  await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
  const [message, , retry, identity] = report.mock.calls[0]!;
  expect(message).toBe(
    `Couldn’t read the canvas in ${canvasFolder(id)}. It may need a newer dohc. If dohc is up to date, check the layout file and its Room, then try again.`,
  );
  expect(identity).toBe("canvas-unreadable:" + id);
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => (retry as () => void)());
  await waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  expect(clear).not.toHaveBeenCalledWith(identity);
  read.mockRestore();
  act(() => result.current.refreshLayouts([marker]));
  await waitFor(() => expect(result.current.records[0]?.layout).toEqual(layout));
  expect(clear).toHaveBeenCalledWith(identity);
});

it("requires a new review when Keep saved races damage or a newer disk layout", async () => {
  const { desk, id, store, open } = fixture();
  const { result } = open();
  desk.disk = { ...desk.disk, title: "June" };
  act(() => result.current.edit(id, (l) => ({ ...l, title: "May" })));
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  const reviewed = desk.disk;
  desk.disk = { ...reviewed, roomId: "other" };
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.unavailable).toContain(id));
  expect(result.current.recoveries).toHaveLength(1);
  expect(store.files.size).toBe(1);
  desk.disk = reviewed;
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.unavailable).toHaveLength(0));
  desk.disk = { ...reviewed, title: "July" };
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.recoveries[0]?.disk.layout.title).toBe("July"));
  expect(result.current.records[0]!.layout.title).toBe("May");
  expect(store.files.size).toBe(1);
});

it("writes only the newest recovery copy after one pending write, however many edits queue", async () => {
  const { desk, store, id, open } = fixture();
  vi.spyOn(desk, "writeWorkspaceText").mockRejectedValue(Error("disk full"));
  const copies = vi.spyOn(desk, "writeSetAsideDraft");
  const release = store.hold();
  const { result } = open();
  try {
    act(() => result.current.edit(id, (l) => ({ ...l, title: "Edit 1" })));
    await waitFor(() => expect(copies).toHaveBeenCalledTimes(1));
    for (let n = 2; n <= 10; n += 1)
      act(() => result.current.edit(id, (l) => ({ ...l, title: `Edit ${n}` })));
  } finally {
    release();
  }
  await waitFor(() => expect(hasPendingEditorDrafts()).toBe(false));
  expect(copies).toHaveBeenCalledTimes(2);
  expect(store.rows()).toMatchObject([{ draft: { title: "Edit 10" } }]);
});

it("keeps a newer card type in recovery copies, restores and saves", async () => {
  const { desk, store, id, card, open } = fixture();
  const browser = {
    id: crypto.randomUUID(),
    reference: "browser",
    z: 2,
    bounds: { x: 500, y: 0, width: 540, height: 560 },
    browser: { url: "https://example.com", profile: "incognito" },
  };
  desk.disk = { ...desk.disk, cards: [] } as Layout;
  await loadDraftFiles();
  const gate = deferred<void>();
  vi.spyOn(desk, "writeWorkspaceText").mockImplementationOnce(async () => {
    await gate.promise;
    throw Error("interrupted");
  });
  const first = open();
  act(() =>
    first.result.current.edit(id, (l) => ({
      ...l,
      title: "Reading",
      cards: [...l.cards, browser] as Layout["cards"],
    })),
  );
  try {
    await waitFor(() =>
      expect(store.rows()).toMatchObject([{ draft: { title: "Reading", cards: [browser] } }]),
    );
  } finally {
    first.unmount();
    await act(async () => gate.resolve());
  }
  clearStoredDrafts();
  await loadDraftFiles();
  const syncedBrowser = { ...browser, id: crypto.randomUUID(), z: 3 };
  desk.disk = { ...desk.disk, cards: [syncedBrowser, card] } as Layout;
  const { result } = open();
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(desk.disk).toMatchObject({ title: "Reading" }));
  expect(desk.disk.cards).toEqual([browser, syncedBrowser, card]);
  act(() =>
    result.current.edit(id, (l) => ({
      ...l,
      cards: l.cards.filter((c) => c.id !== card.id),
    })),
  );
  await waitFor(() => expect(desk.disk.cards).toEqual([browser, syncedBrowser]));
});

it("defers startup reconciliation when initial canvases are healthy, then reconciles load-gap edits", async () => {
  const { desk, open } = fixture();
  const listChannels = vi.spyOn(desk, "listChatChannels");
  const readText = vi.spyOn(desk, "readWorkspaceText");
  // Simulate a disk edit landing between loadHome and mount subscription.
  desk.disk = { ...desk.disk, title: "Updated during launch" };
  const { result } = open();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(listChannels).not.toHaveBeenCalled();
  expect(readText).not.toHaveBeenCalled();
  await waitFor(
    () => expect(result.current.records[0]!.layout.title).toBe("Updated during launch"),
    {
      timeout: 3000,
    },
  );
});
