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
  it("delivers a successful agent Stop's object ID only to its workspace", () => {
    const onA = fakeWindow(1),
      onB = fakeWindow(2);
    const scope = { workspaceId: "ws-a", liveDocumentStopped: "object-a" };
    broadcastWorkspaceActivity({
      windows: [onA, onB],
      activeWorkspaceIdOf: (id) => (id === 1 ? "ws-a" : "ws-b"),
      scope,
    });
    expect(onA.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, scope);
    expect(onB.webContents.send).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "preserves a summary change beside file activity (summary first: %s)",
    async (summaryFirst) => {
      vi.useFakeTimers();
      try {
        const send = vi.fn();
        const notify = coalesceWorkspaceActivity(send);
        const summary = { workspaceId: "ws-a", summaryChanged: true as const };
        const file = { workspaceId: "ws-a", paths: ["note.md"] };
        notify(summaryFirst ? summary : file);
        notify(summaryFirst ? file : summary);
        await vi.advanceTimersByTimeAsync(100);
        expect(send).toHaveBeenCalledExactlyOnceWith({ ...summary, namedPaths: ["note.md"] });
        const win = fakeWindow(1);
        broadcastWorkspaceActivity({
          windows: [win],
          activeWorkspaceIdOf: () => "ws-a",
          scope: summary,
        });
        expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(
          CHANNELS.workspaceActivity,
          summary,
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([true, false])(
    "preserves chatChanged beside file activity and keeps sync-only activity free of chatChanged (chat first: %s)",
    async (chatFirst) => {
      vi.useFakeTimers();
      try {
        const send = vi.fn();
        const notify = coalesceWorkspaceActivity(send);
        const chat = { workspaceId: "ws-a", chatChanged: true as const };
        const file = { workspaceId: "ws-a", paths: ["note.md"] };
        notify(chatFirst ? chat : file);
        notify(chatFirst ? file : chat);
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
    },
  );
  it.each([true, false])(
    "keeps pathless activity broad in either order (broad first: %s)",
    async (captureFirst) => {
      vi.useFakeTimers();
      try {
        const send = vi.fn();
        const notify = coalesceWorkspaceActivity(send);
        const capture = { workspaceId: "ws-a", pathSetChanged: false };
        const observation = { ...capture, paths: ["note.md"] };
        notify(captureFirst ? capture : observation);
        notify(captureFirst ? observation : capture);
        await vi.advanceTimersByTimeAsync(100);
        expect(send).toHaveBeenCalledExactlyOnceWith({ ...capture, namedPaths: ["note.md"] });
        // Past the cap the batch names nothing.
        notify({
          ...capture,
          paths: Array.from({ length: MAX_ACTIVITY_EVENT_PATHS + 1 }, (_, n) => `${n}.md`),
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(send).toHaveBeenLastCalledWith(capture);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([true, false])(
    "coalesces capture path hints in either order (capture first: %s)",
    async (captureFirst) => {
      vi.useFakeTimers();
      try {
        const send = vi.fn();
        const notify = coalesceWorkspaceActivity(send);
        const capture = { workspaceId: "ws-a", pathSetChanged: false, paths: ["captured.md"] };
        const observation = { ...capture, paths: ["observed.md"] };
        notify(captureFirst ? capture : observation);
        notify(captureFirst ? observation : capture);
        await vi.advanceTimersByTimeAsync(100);
        expect(send).toHaveBeenCalledExactlyOnceWith({
          workspaceId: "ws-a",
          pathSetChanged: false,
          paths: captureFirst ? ["captured.md", "observed.md"] : ["observed.md", "captured.md"],
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );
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
  it("delivers a 40-file hint whole instead of refreshing broadly", () => {
    const win = fakeWindow(1);
    const paths = Array.from({ length: 40 }, (_, n) => `notes/${n}.md`);
    broadcastWorkspaceActivity({
      windows: [win],
      activeWorkspaceIdOf: () => "ws-a",
      scope: { workspaceId: "ws-a", paths, namedPaths: paths },
    });
    const sent = { workspaceId: "ws-a", paths, namedPaths: paths };
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, sent);
    expect(parseWorkspaceActivityEventForIpc(sent)).toEqual(sent);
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

  it("delivers summaryChanged to all open windows while keeping regular activity scoped", () => {
    const onA = fakeWindow(1);
    const onB = fakeWindow(2);
    const onNone = fakeWindow(3);
    const active = new Map([
      [1, "ws-a"],
      [2, "ws-b"],
    ]);
    const summary = { workspaceId: "ws-a", summaryChanged: true as const };

    broadcastWorkspaceActivity({
      windows: [onA, onB, onNone],
      activeWorkspaceIdOf: (id) => active.get(id),
      scope: summary,
    });

    expect(onA.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.workspaceActivity,
      summary,
    );
    expect(onB.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.workspaceActivity,
      summary,
    );
    expect(onNone.webContents.send).toHaveBeenCalledExactlyOnceWith(
      CHANNELS.workspaceActivity,
      summary,
    );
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

  it("delivers a global event to every window, workspace or not", () => {
    const onA = fakeWindow(1);
    const onNone = fakeWindow(2);

    broadcastWorkspaceActivity({
      windows: [onA, onNone],
      activeWorkspaceIdOf: (id) => (id === 1 ? "ws-a" : undefined),
    });

    expect(onA.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, {});
    expect(onNone.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, {});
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
  it("delivers the files a broad batch named", () => {
    const win = fakeWindow(1);
    broadcastWorkspaceActivity({
      windows: [win],
      activeWorkspaceIdOf: () => "ws",
      scope: { workspaceId: "ws", namedPaths: ["Flyer.pdf"] },
    });
    const sent = { workspaceId: "ws", namedPaths: ["Flyer.pdf"] };
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, sent);
    expect(parseWorkspaceActivityEventForIpc(sent)).toEqual(sent);
  });
});

describe("chat-only activity", () => {
  const chat = { workspaceId: "ws-a", chatChanged: true, paths: [] } as const;
  async function merged(first: WorkspaceActivityScope, second: WorkspaceActivityScope) {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      const notify = coalesceWorkspaceActivity(send);
      notify(first);
      notify(second);
      await vi.advanceTimersByTimeAsync(100);
      expect(send).toHaveBeenCalledOnce();
      return send.mock.calls[0]![0] as WorkspaceActivityScope;
    } finally {
      vi.useRealTimers();
    }
  }

  it("travels as an empty path list, also when merged", async () => {
    expect(await merged(chat, chat)).toEqual({ workspaceId: "ws-a", paths: [], chatChanged: true });
    const win = fakeWindow(1);
    broadcastWorkspaceActivity({ windows: [win], activeWorkspaceIdOf: () => "ws-a", scope: chat });
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, {
      workspaceId: "ws-a",
      paths: [],
      chatChanged: true,
    });
  });

  it.each([true, false])(
    "keeps a content-only edit's path set unchanged (chat first: %s)",
    async (chatFirst) => {
      const edit = { workspaceId: "ws-a", paths: ["note.md"], pathSetChanged: false };
      expect(await merged(chatFirst ? chat : edit, chatFirst ? edit : chat)).toEqual({
        ...edit,
        chatChanged: true,
      });
    },
  );

  it.each([true, false])("keeps a file event's paths (chat first: %s)", async (chatFirst) => {
    const file = { workspaceId: "ws-a", paths: ["note.md"] };
    expect(await merged(chatFirst ? chat : file, chatFirst ? file : chat)).toEqual({
      ...file,
      chatChanged: true,
    });
  });

  it.each([true, false])("stays broad beside a broad event (chat first: %s)", async (chatFirst) => {
    const broad = { workspaceId: "ws-a", chatChanged: true } as const;
    expect(await merged(chatFirst ? chat : broad, chatFirst ? broad : chat)).toEqual(broad);
  });

  it.each([true, false])(
    "preserves pathSetChanged: true when coalesced with broad activity in either order (broad first: %s)",
    async (broadFirst) => {
      const broad = { workspaceId: "ws-a" } as const;
      const changed = { workspaceId: "ws-a", pathSetChanged: true } as const;
      expect(await merged(broadFirst ? broad : changed, broadFirst ? changed : broad)).toEqual({
        workspaceId: "ws-a",
        pathSetChanged: true,
      });
    },
  );
});
