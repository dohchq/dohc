import { describe, expect, it, vi } from "vitest";
import {
  broadcastWorkspaceActivity,
  sendToWorkspaceWindows,
  type WorkspaceActivityScope,
} from "./workspaceActivityBroadcast";
import { CHANNELS } from "./channels";

function fakeWindow(id: number) {
  return { webContents: { id, send: vi.fn() } };
}

describe("sendToWorkspaceWindows", () => {
  it("sends only to live windows whose session shows the event's workspace", () => {
    const window = (workspaceId: string | undefined, destroyed = false) => ({
      webContents: { workspaceId, isDestroyed: () => destroyed, send: vi.fn() },
    });
    const showing = window("ws-a");
    const destroyed = window("ws-a", true);
    const other = window("ws-b");
    const noSession = window(undefined);
    const event = { workspaceId: "ws-a", revision: 3, active: true };
    sendToWorkspaceWindows({
      windows: [showing, destroyed, other, noSession],
      workspaceIdOf: (webContents) => webContents.workspaceId,
      channel: CHANNELS.agentRunState,
      event,
    });
    expect(showing.webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.agentRunState, event);
    expect(destroyed.webContents.send).not.toHaveBeenCalled();
    expect(other.webContents.send).not.toHaveBeenCalled();
    expect(noSession.webContents.send).not.toHaveBeenCalled();
  });
});

describe("broadcastWorkspaceActivity", () => {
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

  it("omits the paths hint when it is empty or exceeds the daemon's cap", () => {
    const win = fakeWindow(1);
    const activeWorkspaceIdOf = () => "ws";
    broadcastWorkspaceActivity({
      windows: [win],
      activeWorkspaceIdOf,
      scope: { workspaceId: "ws", paths: [] },
    });
    const oversized = Array.from({ length: 33 }, (_, index) => `file-${index}`);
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
