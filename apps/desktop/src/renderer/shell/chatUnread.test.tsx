// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import type { ChatUnreadRow } from "../../ipc/bridgeContract";
import { countActiveChatUnreads } from "../workbench/agentChat";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ChatUnreadWatcher } from "./chatUnread";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderWatcher(props: {
  workspaceId: string;
  enabled: boolean;
  triggerRef: { current: () => void };
  onUnread: (state: { workspaceId: string; chats: readonly ChatUnreadRow[] }) => void;
}) {
  return render(
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <ChatUnreadWatcher {...props} />
    </WorkspaceSessionProvider>,
  );
}

describe("ChatUnreadWatcher", () => {
  it("keeps one read in flight across bursts and drops answers from an earlier workspace", async () => {
    const answers: Array<ReturnType<typeof deferred<{ chats: ChatUnreadRow[] }>>> = [];
    const listChatUnread = vi.fn(() => {
      const next = deferred<{ chats: ChatUnreadRow[] }>();
      answers.push(next);
      return next.promise;
    });
    vi.stubGlobal("dohcDesktop", { listChatUnread });
    const triggerRef = { current: () => undefined };
    const onUnread = vi.fn();
    const view = renderWatcher({
      workspaceId: "first",
      enabled: true,
      triggerRef,
      onUnread,
    });
    expect(listChatUnread).toHaveBeenCalledTimes(1);

    await act(async () =>
      answers[0]!.resolve({
        chats: [{ channelId: "general", kind: "channel", unreadCount: 2 }],
      }),
    );
    expect(onUnread).toHaveBeenLastCalledWith({
      workspaceId: "first",
      chats: [{ channelId: "general", kind: "channel", unreadCount: 2 }],
    });

    // A burst of triggers coalesces into one read in flight + one trailing read.
    act(() => {
      triggerRef.current();
      triggerRef.current();
      triggerRef.current();
    });
    expect(listChatUnread).toHaveBeenCalledTimes(2);
    await act(async () =>
      answers[1]!.resolve({
        chats: [{ channelId: "general", kind: "channel", unreadCount: 2 }],
      }),
    );
    expect(onUnread).toHaveBeenCalledTimes(1);
    expect(listChatUnread).toHaveBeenCalledTimes(3);
    await act(async () =>
      answers[2]!.resolve({
        chats: [{ channelId: "general", kind: "channel", unreadCount: 0 }],
      }),
    );
    expect(onUnread).toHaveBeenCalledTimes(2);
    expect(onUnread).toHaveBeenLastCalledWith({
      workspaceId: "first",
      chats: [{ channelId: "general", kind: "channel", unreadCount: 0 }],
    });

    // Switching workspaces drops a slow answer from the previous workspace.
    onUnread.mockClear();
    act(() => triggerRef.current());
    expect(answers).toHaveLength(4);
    view.rerender(
      <WorkspaceSessionProvider workspaceId="second">
        <ChatUnreadWatcher
          workspaceId="second"
          enabled
          triggerRef={triggerRef}
          onUnread={onUnread}
        />
      </WorkspaceSessionProvider>,
    );
    expect(answers).toHaveLength(5);
    await act(async () =>
      answers[3]!.resolve({
        chats: [{ channelId: "general", kind: "channel", unreadCount: 9 }],
      }),
    );
    expect(onUnread).not.toHaveBeenCalled();
    await act(async () =>
      answers[4]!.resolve({
        chats: [{ channelId: "general", kind: "channel", unreadCount: 4 }],
      }),
    );
    await waitFor(() =>
      expect(onUnread).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "second",
        chats: [{ channelId: "general", kind: "channel", unreadCount: 4 }],
      }),
    );
  });

  it("reads nothing while disabled and reports once re-enabled", async () => {
    const listChatUnread = vi.fn(async () => ({
      chats: [{ channelId: "general", kind: "channel" as const, unreadCount: 1 }],
    }));
    vi.stubGlobal("dohcDesktop", { listChatUnread });
    const triggerRef = { current: () => undefined };
    const onUnread = vi.fn();
    const view = renderWatcher({
      workspaceId: "ws",
      enabled: false,
      triggerRef,
      onUnread,
    });
    expect(listChatUnread).not.toHaveBeenCalled();
    expect(onUnread).not.toHaveBeenCalled();

    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws">
        <ChatUnreadWatcher workspaceId="ws" enabled triggerRef={triggerRef} onUnread={onUnread} />
      </WorkspaceSessionProvider>,
    );
    await waitFor(() =>
      expect(onUnread).toHaveBeenCalledWith({
        workspaceId: "ws",
        chats: [{ channelId: "general", kind: "channel", unreadCount: 1 }],
      }),
    );
  });

  it("keeps one read in flight across rapid disable/enable toggles and queues one trailing refresh", async () => {
    const answers: Array<ReturnType<typeof deferred<{ chats: ChatUnreadRow[] }>>> = [];
    const listChatUnread = vi.fn(() => {
      const next = deferred<{ chats: ChatUnreadRow[] }>();
      answers.push(next);
      return next.promise;
    });
    vi.stubGlobal("dohcDesktop", { listChatUnread });
    const triggerRef = { current: () => undefined };
    const onUnread = vi.fn();
    const view = renderWatcher({ workspaceId: "ws", enabled: true, triggerRef, onUnread });
    expect(listChatUnread).toHaveBeenCalledTimes(1);

    // Toggling off and back on while request #1 is unresolved must NOT start request #2 concurrently.
    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws">
        <ChatUnreadWatcher
          workspaceId="ws"
          enabled={false}
          triggerRef={triggerRef}
          onUnread={onUnread}
        />
      </WorkspaceSessionProvider>,
    );
    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws">
        <ChatUnreadWatcher workspaceId="ws" enabled triggerRef={triggerRef} onUnread={onUnread} />
      </WorkspaceSessionProvider>,
    );
    expect(listChatUnread).toHaveBeenCalledTimes(1);

    // Once request #1 finishes, its stale answer drops and one fresh read starts.
    await act(async () =>
      answers[0]!.resolve({ chats: [{ channelId: "general", kind: "channel", unreadCount: 9 }] }),
    );
    expect(onUnread).not.toHaveBeenCalled();
    expect(listChatUnread).toHaveBeenCalledTimes(2);
    await act(async () =>
      answers[1]!.resolve({ chats: [{ channelId: "general", kind: "channel", unreadCount: 2 }] }),
    );
    expect(onUnread).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws",
      chats: [{ channelId: "general", kind: "channel", unreadCount: 2 }],
    });
  });
});

describe("countActiveChatUnreads", () => {
  const chats: ChatUnreadRow[] = [
    { channelId: "g-active", kind: "channel", unreadCount: 2 },
    { channelId: "g-archived", kind: "channel", unreadCount: 5 },
    { channelId: "a-active", kind: "agent", agentId: "nova", unreadCount: 3 },
    { channelId: "a-removed", kind: "agent", agentId: "gone", unreadCount: 4 },
    { channelId: "a-personal-active", kind: "agent", agentId: "p-1", unreadCount: 1 },
    { channelId: "a-personal-removed", kind: "agent", agentId: "p-2", unreadCount: 6 },
  ];

  it("counts active Groups and active Settings/personal agents, excluding archived and removed agents", () => {
    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(["g-archived"]),
        inJoinedWorkspace: false,
        joinedEnded: false,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: (id) => id === "p-1",
      }),
    ).toBe(6);
  });

  it("keeps personal agent unreads while the personal roster has not loaded yet", () => {
    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(["g-archived"]),
        inJoinedWorkspace: false,
        joinedEnded: false,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: () => null,
      }),
    ).toBe(12);
  });

  it("excludes agent chats in a joined workspace and zeros everything once membership ends", () => {
    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(["g-archived"]),
        inJoinedWorkspace: true,
        joinedEnded: false,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: () => true,
      }),
    ).toBe(2);

    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(),
        inJoinedWorkspace: true,
        joinedEnded: true,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: () => true,
      }),
    ).toBe(0);
  });
});
