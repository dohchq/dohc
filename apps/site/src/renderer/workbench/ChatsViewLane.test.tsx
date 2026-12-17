// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../desktop/src/testing/deferred";
import { bridgeMock, channel, message, thread } from "./ChatsView.testHarness";
import { ChatsViewLane as ChatLane } from "./ChatsViewLane";
import { emptyChatViewCache } from "../../../../desktop/src/renderer/workbench/chatViewCache";
import { ReactionStoreProvider } from "../../../../desktop/src/renderer/workbench/reactionStore";
import { PendingSendsProvider } from "../../../../desktop/src/renderer/workbench/pendingSends";
import { WorkspaceSessionProvider } from "../../../../desktop/src/renderer/workspace/workspaceSession";
import { initWindowFocus } from "../../../../desktop/src/renderer/windowFocus";
import { chatOnScreen } from "../../../../desktop/src/renderer/workbench/chatsOnScreen";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";

const onError = vi.fn();
const onThreadRead = vi.fn();
const onAgentWaitsForTrust = vi.fn();
const onOpenAgentSettings = vi.fn();
function lane(
  id = "channel-1",
  workspaceId = "workspace-a",
  kind: "channel" | "agent" = "channel",
  agentId?: string,
  mentionCandidates: MentionCandidate[] = [],
  dispatchPaused = false,
  extra: Partial<ComponentProps<typeof ChatLane>> = {},
) {
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <ReactionStoreProvider workspaceId={workspaceId}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <ChatLane
            workspaceId={workspaceId}
            channel={channel({ id, type: "chat", kind, ...(agentId ? { agentId } : {}) })}
            locked={false}
            mentionCandidates={mentionCandidates}
            onError={onError}
            onThreadRead={onThreadRead}
            revision={0}
            dispatchPaused={dispatchPaused}
            onAgentWaitsForTrust={onAgentWaitsForTrust}
            onOpenAgentSettings={onOpenAgentSettings}
            {...extra}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}
function send(body: string) {
  const composer = screen.getByTestId("chats-lane-composer");
  fireEvent.change(composer, { target: { value: body } });
  fireEvent.keyDown(composer, { key: "Enter" });
}
beforeEach(() => {
  onError.mockReset();
  onThreadRead.mockReset();
  onAgentWaitsForTrust.mockReset();
  onOpenAgentSettings.mockReset();
  bridgeMock.onWorkspaceActivity.mockImplementation(() => vi.fn());
  // An agent DM also lists its earlier posts; these tests have none.
  bridgeMock.listChannelThreads.mockImplementation(async ({ lane }) => ({
    threads: lane === "posts" ? [] : [thread()],
  }));
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "Old message" })] });
  bridgeMock.markChatThreadRead.mockResolvedValue(undefined);
});

// The old chat view's lane keeps what a Room's lane no longer has: an agent
// DM, a read-only Group, the tab's view cache and its read reports. The rest
// of its behaviour is the Room's, tested in ChatLane.test.tsx.
describe("ChatsViewLane", () => {
  const withExtra = (extra: Partial<ComponentProps<typeof ChatLane>>) =>
    lane("channel-1", "workspace-a", "channel", undefined, [], false, extra);

  const working = {
    liveRunId: "run-1",
    liveTriggerMessageId: null,
    pendingCount: 0,
    paused: false,
  };
  const idle = { liveRunId: null, liveTriggerMessageId: null, pendingCount: 0, paused: false };

  it("does not report an old read after switching workspaces", async () => {
    const read = deferred<void>();
    bridgeMock.markChatThreadRead.mockReturnValueOnce(read.promise);
    const view = render(lane());
    await screen.findByText("Old message");
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    view.rerender(lane("channel-2", "workspace-b"));
    await act(async () => read.resolve());
    expect(onThreadRead).not.toHaveBeenCalled();
  });

  it("shows a conversation switched back to while it reads, and sends while an empty one reads", async () => {
    const viewCache = emptyChatViewCache("workspace-a");
    const withCache = (id: string) => (
      <WorkspaceSessionProvider workspaceId="workspace-a">
        <ReactionStoreProvider workspaceId="workspace-a">
          <PendingSendsProvider workspaceId="workspace-a">
            <ChatLane
              workspaceId="workspace-a"
              channel={channel({ id, type: "chat", kind: "channel" })}
              locked={false}
              mentionCandidates={[]}
              onError={onError}
              onThreadRead={onThreadRead}
              revision={0}
              viewCache={viewCache}
            />
          </PendingSendsProvider>
        </ReactionStoreProvider>
      </WorkspaceSessionProvider>
    );
    const first = render(withCache("channel-1"));
    await screen.findByText("Old message");
    first.unmount();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    const empty = render(withCache("channel-2"));
    await waitFor(() => expect(empty.container.querySelector("[data-pending-state]")).toBeNull());
    empty.unmount();

    const stalled = deferred<{ threads: never[] }>();
    bridgeMock.listChannelThreads.mockReturnValue(stalled.promise);
    const again = render(withCache("channel-1"));
    expect(screen.getByText("Old message")).toBeTruthy();
    again.unmount();
    render(withCache("channel-2"));
    send("Hello");
    expect(bridgeMock.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "channel-2", lane: "chat", body: "Hello" }),
    );
  });

  it("stops the agent's run from its DM", async () => {
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(working);
    render(lane("agent-dm", "workspace-a", "agent"));
    await screen.findByText("Old message");
    expect(bridgeMock.chatDispatchStateForThread).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
    });
    bridgeMock.stopAgentRun.mockImplementationOnce(async () => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue(idle);
    });
    expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe(
      "Agent working",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    await waitFor(() => expect(screen.queryByTestId("chats-lane-working")).toBeNull());
    expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe("");
    expect(bridgeMock.stopAgentRun).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      runId: "run-1",
    });
  });

  it("waits for a read before it says a message from a cached view is gone", async () => {
    const read = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValueOnce(read.promise);
    const viewCache = emptyChatViewCache("workspace-a");
    viewCache.lanes.set("channel-1", {
      laneIds: ["thread-1"],
      postThreadIds: [],
      messages: [message({ body: "Old message" })],
      decisions: [],
      attachments: [],
      runs: {},
    });
    render(withExtra({ focusMessageId: "message-new", viewCache }));
    await screen.findByText("Old message");
    expect(screen.queryByTestId("chats-lane-gone")).toBeNull();

    await act(async () =>
      read.resolve({
        messages: [
          message({ body: "Old message" }),
          message({ id: "message-new", body: "New one" }),
        ],
      }),
    );
    expect(await screen.findByText("New one")).toBeTruthy();
    expect(screen.queryByTestId("chats-lane-gone")).toBeNull();
  });

  it("hides Resume when read-only", async () => {
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({
      liveRunId: null,
      liveTriggerMessageId: null,
      pendingCount: 1,
      paused: true,
    });
    render(
      <WorkspaceSessionProvider workspaceId="workspace-a">
        <ReactionStoreProvider workspaceId="workspace-a">
          <PendingSendsProvider workspaceId="workspace-a">
            <ChatLane
              workspaceId="workspace-a"
              channel={channel({ id: "agent-dm", type: "chat", kind: "agent" })}
              locked
              mentionCandidates={[]}
              onError={onError}
              onThreadRead={onThreadRead}
              revision={0}
            />
          </PendingSendsProvider>
        </ReactionStoreProvider>
      </WorkspaceSessionProvider>,
    );
    const lockedStrip = await screen.findByTestId("chats-lane-dispatch-status");
    expect(lockedStrip.textContent).toContain("Read-only");
    expect(screen.queryByTestId("chats-lane-resume-dispatch")).toBeNull();
  });
  it("resumes only the specific folded post when one paused post sits beside another", async () => {
    bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
      threads:
        laneName === "posts"
          ? [
              thread({ id: "post-paused", title: "Paused wake" }),
              thread({ id: "post-ok", title: "Other post" }),
            ]
          : [thread({ id: "chat-main" })],
    }));
    bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
      messages:
        threadId === "post-paused"
          ? [
              message({
                id: "p1",
                threadId: "post-paused",
                body: "Paused post root",
                createdAtMs: 1,
              }),
              message({
                id: "p2",
                threadId: "post-paused",
                body: "Paused post reply",
                createdAtMs: 2,
              }),
            ]
          : threadId === "post-ok"
            ? [
                message({
                  id: "o1",
                  threadId: "post-ok",
                  body: "Other post root",
                  createdAtMs: 3,
                }),
              ]
            : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 4 })],
    }));
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({
      liveRunId: null,
      liveTriggerMessageId: null,
      pendingCount: 0,
      paused: false,
      pausedOtherThreadIds: ["post-paused"],
    });
    bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);

    render(lane("agent-dm", "workspace-a", "agent"));
    const inlineLines = await screen.findAllByTestId("chats-lane-post-paused");
    expect(inlineLines).toHaveLength(1);
    expect(screen.queryByTestId("chats-lane-dispatch-status")).toBeNull();

    fireEvent.click(screen.getByTestId("chats-lane-resume-post"));
    await waitFor(() =>
      expect(bridgeMock.resumeThreadDispatch).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace-a",
        threadId: "post-paused",
      }),
    );
  });

  it("shows the run at work with Stop beside the Resume of a paused post", async () => {
    bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
      threads:
        laneName === "posts"
          ? [thread({ id: "post-paused", title: "Paused wake" })]
          : [thread({ id: "chat-main" })],
    }));
    bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
      messages:
        threadId === "post-paused"
          ? [message({ id: "p1", threadId, body: "Paused post root", createdAtMs: 1 })]
          : [message({ id: "c1", threadId, body: "Main chat", createdAtMs: 4 })],
    }));
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({
      liveRunId: "run-1",
      liveTriggerMessageId: "c1",
      liveStartedAtMs: Date.now() - 5_000,
      liveAgent: { agentId: "nova", name: "Nova" },
      pendingCount: 0,
      paused: false,
      pausedOtherThreadIds: ["post-paused"],
    });

    render(lane("agent-dm", "workspace-a", "agent"));
    const working = await screen.findByTestId("chats-lane-working");
    expect(working.textContent).toMatch(/^NovaWorking[5-9]sStop$/);
    expect(screen.getByTestId("chats-lane-resume-post")).toBeTruthy();
  });

  it("keeps computer-wide Resume visible when a narrow thread replaces the stream and never duplicates it wide", async () => {
    let notifyWidth: ((width: number) => void) | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target.getAttribute("data-testid") === "chats-lane") {
          notifyWidth = (width: number) =>
            this.callback(
              [{ contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
        }
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    try {
      bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
        threads:
          laneName === "posts"
            ? [thread({ id: "post-1", title: "Folded post" })]
            : [thread({ id: "chat-main" })],
      }));
      bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
        messages:
          threadId === "post-1"
            ? [
                message({ id: "p1", threadId: "post-1", body: "Folded root", createdAtMs: 1 }),
                message({ id: "p2", threadId: "post-1", body: "Folded reply", createdAtMs: 2 }),
              ]
            : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 3 })],
      }));
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 0,
        postPending: true,
        paused: false,
      });
      bridgeMock.setChatDispatchPaused.mockResolvedValue({ paused: false });

      render(lane("agent-dm", "workspace-a", "agent", undefined, [], true));
      await screen.findByTestId("chats-lane-dispatch-status");
      act(() => notifyWidth?.(480));
      fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));

      const panel = await screen.findByTestId("chats-lane-thread-panel");
      expect(screen.getAllByTestId("chats-lane-dispatch-status")).toHaveLength(1);
      const resume = within(panel).getByTestId("chats-lane-resume-computer-dispatch");
      fireEvent.click(resume);
      await waitFor(() =>
        expect(bridgeMock.setChatDispatchPaused).toHaveBeenCalledWith({ paused: false }),
      );

      act(() => notifyWidth?.(1000));
      expect(screen.getAllByTestId("chats-lane-dispatch-status")).toHaveLength(1);
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("keeps the lane's chats on screen while a narrow thread replaces the stream", async () => {
    let notifyWidth: ((width: number) => void) | null = null;
    let focus: ((event: { focused: boolean }) => void) | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target.getAttribute("data-testid") === "chats-lane") {
          notifyWidth = (width: number) =>
            this.callback(
              [{ contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
        }
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    Object.assign(window.dohcDesktop as object, {
      onWindowFocused: (listener: typeof focus) => {
        focus = listener;
        return () => undefined;
      },
    });
    initWindowFocus();
    act(() => focus?.({ focused: true }));
    try {
      bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
        threads:
          laneName === "posts"
            ? [thread({ id: "post-1", title: "Folded post" })]
            : [thread({ id: "chat-main" })],
      }));
      bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
        messages:
          threadId === "post-1"
            ? [
                message({ id: "p1", threadId: "post-1", body: "Folded root", createdAtMs: 1 }),
                message({ id: "p2", threadId: "post-1", body: "Folded reply", createdAtMs: 2 }),
              ]
            : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 3 })],
      }));

      render(lane("agent-dm", "workspace-a", "agent"));
      await screen.findByTestId("chats-lane-thread-summary");
      expect([chatOnScreen("chat-main"), chatOnScreen("post-1")]).toEqual([true, true]);

      act(() => notifyWidth?.(480));
      fireEvent.click(screen.getByTestId("chats-lane-thread-summary"));
      await screen.findByTestId("chats-lane-thread-panel");
      expect([chatOnScreen("chat-main"), chatOnScreen("post-1")]).toEqual([true, true]);
    } finally {
      act(() => focus?.({ focused: false }));
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("keeps lane-specific Resume out of the narrow thread panel when both the lane and folded post are paused", async () => {
    let notifyWidth: ((width: number) => void) | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target.getAttribute("data-testid") === "chats-lane") {
          notifyWidth = (width: number) =>
            this.callback(
              [{ contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
        }
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    try {
      bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
        threads:
          laneName === "posts"
            ? [thread({ id: "post-paused", title: "Paused post" })]
            : [thread({ id: "chat-main" })],
      }));
      bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
        messages:
          threadId === "post-paused"
            ? [
                message({
                  id: "p1",
                  threadId: "post-paused",
                  body: "Paused root",
                  createdAtMs: 1,
                }),
                message({
                  id: "p2",
                  threadId: "post-paused",
                  body: "Paused reply",
                  createdAtMs: 2,
                }),
              ]
            : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 3 })],
      }));
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 1,
        postPending: true,
        paused: true,
        pausedOtherThreadIds: ["post-paused"],
      });
      bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);

      render(lane("agent-dm", "workspace-a", "agent"));
      await screen.findByTestId("chats-lane-dispatch-status");
      act(() => notifyWidth?.(480));
      fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));

      const panel = await screen.findByTestId("chats-lane-thread-panel");
      expect(screen.queryByTestId("chats-lane-dispatch-status")).toBeNull();
      expect(within(panel).getAllByRole("button", { name: "Resume" })).toHaveLength(1);
      fireEvent.click(within(panel).getByTestId("chats-lane-resume-post"));
      await waitFor(() =>
        expect(bridgeMock.resumeThreadDispatch).toHaveBeenCalledExactlyOnceWith({
          workspaceId: "workspace-a",
          threadId: "post-paused",
        }),
      );
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });
});
