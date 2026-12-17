// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { deferred } from "../../testing/deferred";
import { draftFilesForTests } from "../orphanedDraftFiles.testHarness";
import { clearStoredDrafts, loadDraftFiles } from "../orphanedDraftStorage";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "../pendingEditorDrafts";
import { canvasFolder, newCanvas, type CanvasRecord, type Layout } from "./canvasStore";
import { useCanvasLayouts } from "./useCanvasLayouts";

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
    async listChatChannels() {
      return { channels: [channel] };
    },
    async readWorkspaceText() {
      const text = JSON.stringify(this.disk);
      return { text, contentHash: text, truncated: false };
    },
    async writeWorkspaceText(input: { text: string; expectedContentHash: string }) {
      if (JSON.stringify(this.disk) !== input.expectedContentHash) return { status: "conflict" };
      this.disk = JSON.parse(input.text);
      return { status: "written", contentHash: JSON.stringify(this.disk) };
    },
  };
  vi.stubGlobal("dohcDesktop", desk);
  const report = vi.fn();
  const clear = vi.fn();
  const open = (running: { key: string }[] = [], missing = false) =>
    renderHook(
      () =>
        useCanvasLayouts(
          "home",
          "home",
          missing ? [] : [{ layout: desk.disk, hash: JSON.stringify(desk.disk), channel }],
          report,
          missing ? [id] : [],
          running,
          clear,
        ),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <WorkspaceSessionProvider workspaceId="home">{children}</WorkspaceSessionProvider>
        ),
      },
    );
  const card = {
    id: crypto.randomUUID(),
    reference: "room" as const,
    z: 1,
    bounds: { x: 0, y: 0, width: 400, height: 350 },
  };
  return { desk, report, clear, id, marker, key, open, card, layout, store };
}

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

it("retires a matching recovery copy when a deleted canvas is restored after restart", async () => {
  const { desk, id, card, open, store } = fixture();
  const app = { ...card, reference: "a".repeat(43) };
  desk.disk = { ...desk.disk, cards: [app] };
  const first = open([{ key: id + "/" + app.id }]);
  desk.disk = { ...desk.disk, deleted: true };
  act(() => first.result.current.refreshLayouts());
  await waitFor(() => expect(store.files.size).toBe(1));
  first.unmount();
  await loadDraftFiles();
  const { result } = open();
  await act(async () => {
    await result.current.setDeleted(result.current.records[0]!, false);
  });
  await waitFor(() => expect(store.files.size).toBe(0));
  expect(result.current.recoveries).toHaveLength(0);
  expect(desk.disk.cards).toEqual([app]);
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

it("adopts a live placement, rejects a room substitution and recovers on a broad refresh without echo writes", async () => {
  const { desk, report, marker, open, card } = fixture();
  const write = vi.spyOn(desk, "writeWorkspaceText");
  const { result } = open();
  desk.disk = { ...desk.disk, cards: [card] };
  act(() => result.current.refreshLayouts([marker]));
  await waitFor(() => expect(result.current.records[0]!.layout.cards).toEqual([card]));
  desk.disk = { ...desk.disk, title: "Other", roomId: "another-room" };
  act(() => result.current.refreshLayouts([marker]));
  await waitFor(() => expect(report).toHaveBeenCalled());
  expect(result.current.records[0]!.layout.title).toBe("Fair");
  desk.disk = { ...desk.disk, title: "Fixed", roomId: "room-1" };
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.records[0]!.layout.title).toBe("Fixed"));
  expect(write).not.toHaveBeenCalled();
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
    await act(async () => {
      await settlePendingEditorDrafts();
    });
  }
  expect(hasPendingEditorDrafts()).toBe(false);
  expect(store.rows()).toMatchObject([{ draft: { title: "In memory" } }]);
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

it("keeps legacy drafts separate from other homes and rooms and forgets only a reviewed copy", async () => {
  const { key, layout, store, open, marker } = fixture();
  const abandoned = { ...layout, title: "Abandoned" };
  localStorage.setItem(key, JSON.stringify(abandoned));
  const copy = {
    workspaceId: "home",
    version: "canvas-layout-1",
    path: marker,
    base: layout,
    draft: { ...layout, title: "Newer" },
  };
  store.set(crypto.randomUUID(), JSON.stringify({ ...copy, workspaceId: "other" }));
  store.set(
    crypto.randomUUID(),
    JSON.stringify({ ...copy, draft: { ...abandoned, roomId: "other" } }),
  );
  store.set(crypto.randomUUID(), JSON.stringify({ ...copy, draft: layout }));
  await loadDraftFiles();
  const { result } = open();
  expect(result.current.recoveries).toMatchObject([{ draft: abandoned }]);
  const newer = JSON.stringify(copy.draft);
  localStorage.setItem(key, newer);
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.recoveries).toHaveLength(0));
  expect(localStorage.getItem(key)).toBe(newer);
  expect(store.files.size).toBe(3);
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
    `Couldn’t read the canvas in ${canvasFolder(id)}. Check the layout file and its Room, then try again.`,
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

it("takes back an unreadable canvas's notice from an earlier desk once the canvas reads", async () => {
  const { layout, id, open, clear } = fixture();
  const { result } = open();
  await waitFor(() => expect(result.current.records[0]?.layout).toEqual(layout));
  expect(clear).toHaveBeenCalledWith("canvas-unreadable:" + id);
});

it("takes back Couldn't refresh the canvases once a refresh works", async () => {
  const { desk, open, report, clear } = fixture();
  const list = vi.spyOn(desk, "listChatChannels").mockRejectedValueOnce(Error("engine stopped"));
  const { result } = open();
  await waitFor(() =>
    expect(report).toHaveBeenCalledWith(
      "Couldn't refresh the canvases.",
      expect.anything(),
      expect.any(Function),
      "canvas-refresh",
    ),
  );
  expect(clear).not.toHaveBeenCalledWith("canvas-refresh");
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(clear).toHaveBeenCalledWith("canvas-refresh"));
});

it("combines a failed live edit with an independent placement when the marker is repaired", async () => {
  const { desk, id, card, open } = fixture();
  vi.spyOn(desk, "writeWorkspaceText").mockRejectedValueOnce(Error("unreadable"));
  const { result } = open();
  act(() => result.current.edit(id, (l) => ({ ...l, title: "June" })));
  await waitFor(() => expect(result.current.saving).toBe(0));
  desk.disk = { ...desk.disk, cards: [card] };
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(desk.disk.title).toBe("June"));
  expect(desk.disk.cards).toEqual([card]);
});

it("keeps a deferred app removal and later edits reviewable together after restart", async () => {
  const { desk, id, card, open, store } = fixture();
  const app = { ...card, reference: "a".repeat(43) };
  desk.disk = { ...desk.disk, cards: [app] };
  const first = open([{ key: id + "/" + app.id }]);
  desk.disk = { ...desk.disk, cards: [] };
  act(() => first.result.current.refreshLayouts());
  await waitFor(() => expect(first.result.current.recoveries).toHaveLength(1));
  act(() => first.result.current.edit(id, (l) => ({ ...l, title: "Orders for May" })));
  await waitFor(() => expect(store.rows()).toMatchObject([{ draft: { title: "Orders for May" } }]));
  first.unmount();
  await loadDraftFiles();
  const { result } = open();
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(desk.disk.title).toBe("Orders for May"));
  expect(desk.disk.cards).toEqual([app]);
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

it("retires the original recovery after a restore conflicts then Keep saved wins", async () => {
  const { desk, marker, layout, store, open } = fixture();
  const draft = { ...layout, title: "May" };
  store.set(
    crypto.randomUUID(),
    JSON.stringify({
      workspaceId: "home",
      version: "canvas-layout-1",
      path: marker,
      base: layout,
      draft,
    }),
  );
  await loadDraftFiles();
  const { result } = open();
  vi.spyOn(desk, "writeWorkspaceText").mockImplementationOnce(async () => {
    desk.disk = { ...layout, title: "June" };
    return { status: "conflict" };
  });
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(result.current.recoveries[0]?.active).toBe(true));
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  await waitFor(() => expect(result.current.recoveries).toHaveLength(0));
  await waitFor(() => expect(store.files.size).toBe(0));
  expect(desk.disk.title).toBe("June");
});

it("retires a legacy draft after a failed restore succeeds on Retry", async () => {
  const { desk, layout, open, key, card, report } = fixture();
  localStorage.setItem(key, JSON.stringify({ ...layout, title: "May", cards: [card] }));
  vi.spyOn(desk, "writeWorkspaceText").mockRejectedValueOnce(Error("busy"));
  const { result } = open();
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(report).toHaveBeenCalled());
  act(() => report.mock.calls.at(-1)![2]());
  await waitFor(() => expect(desk.disk.title).toBe("May"));
  expect(localStorage.getItem(key)).toBeNull();
});

it("unpauses when a conflicting layout converges and saves the next edit", async () => {
  const { desk, id, layout, open, store } = fixture();
  const { result } = open();
  desk.disk = { ...layout, title: "Theirs" };
  act(() => result.current.edit(id, (l) => ({ ...l, title: "Mine" })));
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  desk.disk = { ...layout, title: "Mine" };
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.recoveries).toHaveLength(0));
  await waitFor(() => expect(store.files.size).toBe(0));
  act(() => result.current.edit(id, (l) => ({ ...l, title: "Later" })));
  await waitFor(() => expect(desk.disk.title).toBe("Later"));
});

it("retires a deferred startup draft when another writer saves the same layout", async () => {
  const { desk, key, open, layout } = fixture();
  const draft = { ...layout, title: "May" };
  localStorage.setItem(key, JSON.stringify(draft));
  const { result } = open();
  expect(result.current.recoveries).toHaveLength(1);
  desk.disk = draft;
  act(() => result.current.refreshLayouts());
  await waitFor(() => expect(result.current.records[0]!.layout).toEqual(draft));
  expect(result.current.recoveries).toHaveLength(0);
  expect(localStorage.getItem(key)).toBeNull();
});

it.each(["live", "restart"])(
  "preserves a locally added running app and a repaired Room during %s recovery",
  async (mode) => {
    const { desk, id, open, store, card, layout } = fixture();
    const app = { ...card, id: crypto.randomUUID(), reference: "a".repeat(43) };
    const read = vi.spyOn(desk, "readWorkspaceText").mockRejectedValue(Error("damaged"));
    vi.spyOn(desk, "writeWorkspaceText").mockRejectedValueOnce(Error("damaged"));
    let session = open([{ key: id + "/" + app.id }]);
    await waitFor(() => expect(session.result.current.unavailable).toContain(id));
    act(() => session.result.current.edit(id, (l) => ({ ...l, cards: [app] })));
    await waitFor(() => expect(session.result.current.saving).toBe(0));
    await waitFor(() => expect(store.rows()).toMatchObject([{ draft: { cards: [app] } }]));
    read.mockRestore();
    desk.disk = { ...layout, title: "Night market", cards: [card] };
    if (mode === "restart") {
      session.unmount();
      await loadDraftFiles();
      session = open();
    } else act(() => session.result.current.refreshLayouts());
    const { result } = session;
    await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
    act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
    await waitFor(() => expect(result.current.recoveries).toHaveLength(0));
    await waitFor(() => expect(store.files.size).toBe(0));
    expect(desk.disk).toMatchObject({ title: "Night market", cards: [app, card] });
  },
);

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
