import { describe, expect, it, vi } from "vitest";
import {
  broadcastWorkspaceActivity,
  coalesceWorkspaceActivity,
  type WorkspaceActivityScope,
} from "./workspaceActivityBroadcast";
import { MAX_ACTIVITY_EVENT_PATHS, parseWorkspaceActivityEventForIpc } from "./bridgeContract";
import { CHANNELS } from "./channels";

function fakeWindow(id: number) {
  return { webContents: { id, send: vi.fn() } };
}

describe("broadcastWorkspaceActivity", () => {
  it("preserves chatChanged beside file activity and keeps sync-only activity free of chatChanged", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      const notify = coalesceWorkspaceActivity(send);
      const chat = { workspaceId: "ws-a", chatChanged: true as const };
      const file = { workspaceId: "ws-a", paths: ["note.md"] };
      notify(chat);
      notify(file);
      await vi.advanceTimersByTimeAsync(100);
      expect(send).toHaveBeenCalledExactlyOnceWith({ ...chat, namedPaths: ["note.md"] });

      // A synced-workspace file save emits queueSync() pathless activity + paths, with no
      // chatChanged. The batch stays broad and still names the saved file.
      send.mockClear();
      notify({ workspaceId: "ws-a" });
      notify(file);
      await vi.advanceTimersByTimeAsync(100);
      expect(send).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "ws-a",
        namedPaths: ["note.md"],
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps every path of an agent burst that several capture passes report in one window", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      const notify = coalesceWorkspaceActivity(send);
      // Two daemon passes of 32 paths each and one of 8: 72 files in 100 ms.
      const burst = Array.from({ length: 72 }, (_, n) => `notes/${n}.md`);
      for (let start = 0; start < burst.length; start += 32) {
        notify({
          workspaceId: "ws-a",
          pathSetChanged: true,
          paths: burst.slice(start, start + 32),
        });
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(send).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "ws-a",
        pathSetChanged: true,
        paths: burst,
      });
      const win = fakeWindow(1);
      broadcastWorkspaceActivity({
        windows: [win],
        activeWorkspaceIdOf: () => "ws-a",
        scope: send.mock.calls[0]![0] as WorkspaceActivityScope,
      });
      const sent = { workspaceId: "ws-a", pathSetChanged: true, paths: burst };
      expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(
        CHANNELS.workspaceActivity,
        sent,
      );
      expect(parseWorkspaceActivityEventForIpc(sent)).toEqual(sent);
    } finally {
      vi.useRealTimers();
    }
  });
  it("delivers a scoped event only to windows with that workspace active", () => {
    const onA = fakeWindow(1);
    const onB = fakeWindow(2);
    const onNone = fakeWindow(3);
    const active = new Map([
      [1, "ws-a"],
      [2, "ws-b"],
    ]);

    broadcastWorkspaceActivity({
      windows: [onA, onB, onNone],
      activeWorkspaceIdOf: (id) => active.get(id),
      scope: { workspaceId: "ws-a", paths: ["notes/a.md"] },
    });

    expect(onA.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, {
      workspaceId: "ws-a",
      paths: ["notes/a.md"],
    });
    expect(onB.webContents.send).not.toHaveBeenCalled();
    expect(onNone.webContents.send).not.toHaveBeenCalled();
  });

  it("strips foreign paths, chatChanged, and liveDocumentStopped from summaryChanged sent to non-matching windows", () => {
    const onA = fakeWindow(1);
    const onB = fakeWindow(2);
    const onNone = fakeWindow(3);
    const active = new Map([
      [1, "ws-a"],
      [2, "ws-b"],
    ]);
    const coalesced: WorkspaceActivityScope = {
      workspaceId: "ws-a",
      summaryChanged: true,
      paths: ["private/notes.md"],
      chatChanged: true,
      liveDocumentStopped: "doc-secret",
    };

    broadcastWorkspaceActivity({
      windows: [onA, onB, onNone],
      activeWorkspaceIdOf: (id) => active.get(id),
      scope: coalesced,
    });

    expect(onA.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.workspaceActivity,
      coalesced,
    );
    const stripped = { workspaceId: "ws-a", summaryChanged: true };
    expect(onB.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.workspaceActivity,
      stripped,
    );
    expect(onNone.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.workspaceActivity,
      stripped,
    );
  });

  it("omits the paths hint when it is empty or exceeds the cap", () => {
    const win = fakeWindow(1);
    const activeWorkspaceIdOf = () => "ws";
    broadcastWorkspaceActivity({
      windows: [win],
      activeWorkspaceIdOf,
      scope: { workspaceId: "ws", paths: [] },
    });
    const oversized = Array.from(
      { length: MAX_ACTIVITY_EVENT_PATHS + 1 },
      (_, index) => `file-${index}`,
    );
    broadcastWorkspaceActivity({
      windows: [win],
      activeWorkspaceIdOf,
      scope: { workspaceId: "ws", paths: oversized },
    });

    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    expect(win.webContents.send).toHaveBeenNthCalledWith(1, CHANNELS.workspaceActivity, {
      workspaceId: "ws",
    });
    expect(win.webContents.send).toHaveBeenNthCalledWith(2, CHANNELS.workspaceActivity, {
      workspaceId: "ws",
    });
  });
});
