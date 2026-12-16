// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "../pendingEditorDrafts";
import { canvasFolder, newCanvas, type CanvasRecord, type Layout } from "./canvasStore";
import { useCanvasLayouts } from "./useCanvasLayouts";

afterEach(() => {
  cleanup();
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
  const desk = {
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
  const open = () =>
    renderHook(
      () =>
        useCanvasLayouts(
          "home",
          "home",
          [{ layout: desk.disk, hash: JSON.stringify(desk.disk), channel }],
          report,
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
  return { desk, report, id, marker, key, open, card, layout };
}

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
  const { desk, key, id, card, open } = fixture();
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
  const captured = localStorage.getItem(
    Object.keys(localStorage).find((k) => k.startsWith(key)) ?? key,
  );
  first.unmount();
  await act(async () => gate.resolve());
  expect(captured).toContain("Final");
  desk.disk = { ...desk.disk, cards: [card] };
  const { result } = open();
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "restore"));
  await waitFor(() => expect(result.current.saving).toBe(0));
  expect(desk.disk).toMatchObject({ title: "Final", cards: [card] });
  expect(Object.keys(localStorage).filter((k) => k.startsWith(key))).toEqual([]);
});

it("keeps exit blocked when disk and recovery storage fail, then drains on retry", async () => {
  const { desk, id, open } = fixture();
  const { result } = open();
  const writes = vi.spyOn(desk, "writeWorkspaceText").mockRejectedValue(Error("disk full"));
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error("quota");
  });
  try {
    act(() => result.current.edit(id, (l) => ({ ...l, title: "In memory" })));
    await waitFor(() => expect(result.current.saving).toBe(0));
    expect(await settlePendingEditorDrafts()).toBe(false);
    expect(hasPendingEditorDrafts()).toBe(true);
  } finally {
    writes.mockRestore();
    storage.mockRestore();
    await act(async () => {
      await settlePendingEditorDrafts();
    });
  }
  expect(hasPendingEditorDrafts()).toBe(false);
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
  await waitFor(() => expect(result.current.saving).toBe(0));
  expect(desk.disk.title).toBe("Third");
  await waitFor(() => expect(result.current.recoveries).toHaveLength(1));
  act(() => result.current.resolveDraft(result.current.recoveries[0]!, "discard"));
  expect(result.current.records[0]!.layout.title).toBe("Third");
});
