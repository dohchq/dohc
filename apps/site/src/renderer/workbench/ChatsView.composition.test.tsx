import "../../../../desktop/src/testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../desktop/src/testing/deferred";
import {
  channel,
  thread,
  message,
  bridgeMock,
  renderView,
  navigatorView,
} from "./ChatsView.testHarness";

describe("ChatsView composer-first threads (anti-forum)", () => {
  it("starts a thread from the channel composer with Enter and NO title prompt", async () => {
    const user = userEvent.setup();
    const onThreadStarted = vi.fn();
    const startedThread = thread();
    bridgeMock.startChannelThread.mockResolvedValue({
      thread: startedThread,
      message: message(),
      viewerAuthorId: "you@example.com",
    });
    // The post reads as it opens, once its first message saved.
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    renderView(vi.fn(), vi.fn(), { onThreadStarted });

    await user.click(await screen.findByTestId("chats-channel"));
    const composer = await screen.findByTestId("chats-new-thread-composer");
    expect(document.querySelectorAll("input")).toHaveLength(0);
    await user.type(composer, "Should we ship on Friday?{Enter}");

    await waitFor(() =>
      expect(bridgeMock.startChannelThread).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        channelId: "channel-1",
        lane: "posts",
        body: "Should we ship on Friday?",
        threadId: expect.stringMatching(/^thread-/),
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      }),
    );
    expect((await screen.findByTestId("chats-thread-title")).textContent).toBe(
      "Should we ship on Friday?",
    );
    expect(screen.getByTestId("chats-message-body").textContent).toBe("Should we ship on Friday?");
    expect(onThreadStarted).toHaveBeenCalledTimes(1);
  });

  it("keeps the Group's Chat lane and its draft when a post saves after switching to it", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ type: "both" })],
      fileThreads: [],
    });
    bridgeMock.listChannelThreads.mockImplementation(async (input) => ({
      threads: input.lane === "chat" ? [thread({ id: "lane-1" })] : [],
    }));
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
    const start = deferred<{
      thread: ReturnType<typeof thread>;
      message: ReturnType<typeof message>;
      viewerAuthorId: string;
    }>();
    bridgeMock.startChannelThread.mockReturnValueOnce(start.promise);
    renderView();
    fireEvent.click(await screen.findByTestId("chats-channel"));
    const composer = await screen.findByTestId("chats-new-thread-composer");
    fireEvent.change(composer, { target: { value: "Ship on Friday?" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(bridgeMock.startChannelThread).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("chats-group-lane-chat"));
    const draft = await screen.findByTestId("chats-lane-composer");
    fireEvent.change(draft, { target: { value: "A draft in the chat" } });
    await act(async () =>
      start.resolve({ thread: thread(), message: message(), viewerAuthorId: "you@example.com" }),
    );
    expect((screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement).value).toBe(
      "A draft in the chat",
    );
    expect(screen.queryByTestId("chats-thread-title")).toBeNull();
  });

  it("opens a new post when an older post of the Group failed", async () => {
    bridgeMock.startChannelThread
      .mockRejectedValueOnce(new Error("Server said no."))
      .mockResolvedValueOnce({
        thread: thread(),
        message: message(),
        viewerAuthorId: "you@example.com",
      });
    renderView();
    fireEvent.click(await screen.findByTestId("chats-channel"));
    const composer = await screen.findByTestId("chats-new-thread-composer");
    fireEvent.change(composer, { target: { value: "One" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("chats-new-thread-pending-row").dataset.state).toBe("failed"),
    );
    fireEvent.change(composer, { target: { value: "Two" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByTestId("chats-thread-title")).toBeTruthy();
  });
});

describe("ChatsView document thread", () => {
  it("enters reply mode and sends the true parent message id", async () => {
    const user = userEvent.setup();
    const opening = message();
    const comment = message({
      id: "comment-parent",
      parentMessageId: opening.id,
      authorDisplayName: "Ana",
      body: "What about Monday?",
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 2 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening, comment] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({
        id: "comment-reply",
        parentMessageId: comment.id,
        body: "Monday works.",
      }),
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.click(await screen.findByTestId("chats-comment-reply"));
    expect(screen.getByTestId("chats-replying-mode").textContent).toContain("Replying to Ana");
    await user.type(screen.getByTestId("chats-composer"), "Monday works.{Enter}");
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        parentMessageId: "comment-parent",
        body: "Monday works.",
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      }),
    );
    const postedReply = document.querySelector(
      '[data-testid="chats-message"][data-message-id="comment-reply"]',
    ) as HTMLElement | null;
    expect(postedReply?.dataset.threadDepth).toBe("1");
    expect(postedReply?.closest('[data-testid="chats-replies"]')).toBeTruthy();
  });
});

describe("group details", () => {
  it("resets group name and purpose after a workspace switch", async () => {
    const view = render(navigatorView(0));
    fireEvent.click(await screen.findByTestId("chats-new-channel"));
    fireEvent.change(screen.getByTestId("chats-new-channel-name"), {
      target: { value: "Old group" },
    });
    fireEvent.change(screen.getByTestId("chats-new-channel-purpose"), {
      target: { value: "Old purpose" },
    });
    view.rerender(navigatorView(0, { workspaceId: "workspace-b" }));
    fireEvent.click(await screen.findByTestId("chats-new-channel"));
    expect((screen.getByTestId("chats-new-channel-name") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("chats-new-channel-purpose") as HTMLInputElement).value).toBe("");
  });
});
