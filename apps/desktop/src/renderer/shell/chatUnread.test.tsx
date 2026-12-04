// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import type { ChatUnreadRow } from "../../ipc/bridgeContract";
import { countActiveChatUnreads } from "../workbench/agentChat";
import { chatReadHolds } from "../workbench/chatReadHolds";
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

describe("ChatUnreadWatcher while Mark as read runs", () => {
  const general = (unreadCount: number) => ({
    workspaceId: "ws",
    chats: [{ channelId: "general", kind: "channel" as const, unreadCount }],
  });

  function setup() {
    const answers: Array<ReturnType<typeof deferred<{ chats: ChatUnreadRow[] }>>> = [];
    const listChatUnread = vi.fn(() => {
      const next = deferred<{ chats: ChatUnreadRow[] }>();
      answers.push(next);
      return next.promise;
    });
    vi.stubGlobal("dohcDesktop", { listChatUnread });
    const triggerRef = { current: () => undefined };
    const onUnread = vi.fn();
    renderWatcher({ workspaceId: "ws", enabled: true, triggerRef, onUnread });
    const answer = (index: number, unreadCount: number) =>
      act(async () => answers[index]!.resolve(general(unreadCount)));
    return { listChatUnread, triggerRef, onUnread, answer };
  }

  it("counts the chat 0 at the press, keeps a read from before landing at 0, then shows a newer message", async () => {
    const { listChatUnread, triggerRef, onUnread, answer } = setup();
    await answer(0, 2);
    expect(onUnread).toHaveBeenLastCalledWith(general(2));

    let read!: ReturnType<ReturnType<typeof chatReadHolds>["hold"]>;
    act(() => {
      read = chatReadHolds().hold("ws", "general");
    });
    expect(onUnread).toHaveBeenLastCalledWith(general(0));

    act(() => triggerRef.current());
    expect(listChatUnread).toHaveBeenCalledTimes(2);
    act(() => read.landed());
    await answer(1, 2);
    expect(onUnread).toHaveBeenLastCalledWith(general(0));

    expect(listChatUnread).toHaveBeenCalledTimes(3);
    await answer(2, 1);
    expect(onUnread).toHaveBeenLastCalledWith(general(1));
  });

  it("shows the last count again when Mark as read fails, and reads again", async () => {
    const { listChatUnread, onUnread, answer } = setup();
    await answer(0, 2);
    let read!: ReturnType<ReturnType<typeof chatReadHolds>["hold"]>;
    act(() => {
      read = chatReadHolds().hold("ws", "general");
    });
    expect(onUnread).toHaveBeenLastCalledWith(general(0));

    act(() => read.failed());
    expect(onUnread).toHaveBeenLastCalledWith(general(2));
    expect(listChatUnread).toHaveBeenCalledTimes(2);
    await answer(1, 3);
    expect(onUnread).toHaveBeenLastCalledWith(general(3));
  });

  it("ignores a press in another workspace", async () => {
    const { listChatUnread, onUnread, answer } = setup();
    await answer(0, 2);
    act(() => chatReadHolds().hold("other", "general").landed());
    expect(onUnread).toHaveBeenCalledExactlyOnceWith(general(2));
    expect(listChatUnread).toHaveBeenCalledTimes(1);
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

  it("counts active Settings/personal agents and marks active Group activity, excluding archived and removed chats", () => {
    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(["g-archived"]),
        inJoinedWorkspace: false,
        joinedEnded: false,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: (id) => id === "p-1",
      }),
    ).toEqual({ addressed: 4, activity: true });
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
    ).toEqual({ addressed: 10, activity: true });
  });

  it("counts no agent chats in a joined workspace and shows no activity once membership ends", () => {
    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(["g-archived"]),
        inJoinedWorkspace: true,
        joinedEnded: false,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: () => true,
      }),
    ).toEqual({ addressed: 0, activity: true });

    expect(
      countActiveChatUnreads(chats, {
        archivedIds: new Set(),
        inJoinedWorkspace: true,
        joinedEnded: true,
        hasSettings: true,
        settingsAgents: [{ id: "nova" }],
        personalRosterHolds: () => true,
      }),
    ).toEqual({ addressed: 0, activity: false });
  });
});
