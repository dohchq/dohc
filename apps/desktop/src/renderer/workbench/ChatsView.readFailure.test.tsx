// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import {
  bridgeMock,
  channel,
  emitWorkspaceActivity,
  message,
  personalFeedItem,
  renderView,
  thread,
} from "./ChatsView.testHarness";
import { emptyChatViewCache } from "./chatViewCache";

const offline = () => new Error("The workspace engine is not running.");
const tryAgain = (testId: string) =>
  within(screen.getByTestId(testId)).getByRole("button", { name: "Try again" });

describe("ChatsView reads that fail", () => {
  it("shows Try again in place of an empty post whose read failed, and Try again reads it", async () => {
    bridgeMock.listChatMessages.mockRejectedValueOnce(offline());
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "Ship it" })] });
    const { onError } = renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "thread", channel: channel(), thread: thread() },
    });

    expect(await screen.findByTestId("chats-thread-retry")).toBeTruthy();
    expect(screen.queryByText("No messages yet.")).toBeNull();
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        "The workspace engine is not running.",
        expect.anything(),
        expect.any(Function),
      ),
    );

    fireEvent.click(tryAgain("chats-thread-retry"));
    expect(await screen.findByText("Ship it")).toBeTruthy();
    expect(screen.queryByTestId("chats-thread-retry")).toBeNull();
  });

  it("keeps a post's messages when a later read fails, adds Try again, and lets it go on the next read", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "Ship it" })] });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "thread", channel: channel(), thread: thread() },
    });
    await screen.findByText("Ship it");

    bridgeMock.listChatMessages.mockRejectedValueOnce(offline());
    await act(async () => emitWorkspaceActivity());
    expect(await screen.findByTestId("chats-thread-retry")).toBeTruthy();
    expect(screen.getByText("Ship it")).toBeTruthy();

    await act(async () => emitWorkspaceActivity());
    await waitFor(() => expect(screen.queryByTestId("chats-thread-retry")).toBeNull());
    expect(screen.getByText("Ship it")).toBeTruthy();
  });

  it("shows Try again in place of a Group whose posts failed to read", async () => {
    bridgeMock.listChannelThreads.mockRejectedValueOnce(offline());
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "channel", channel: channel({ type: "posts" }) },
    });

    expect(await screen.findByTestId("chats-channel-retry")).toBeTruthy();
    expect(screen.queryByTestId("chats-channel-empty")).toBeNull();

    fireEvent.click(tryAgain("chats-channel-retry"));
    expect(await screen.findByTestId("chats-post-card")).toBeTruthy();
    expect(screen.queryByTestId("chats-channel-retry")).toBeNull();
  });

  it("reports a chat Group's failed read once", async () => {
    const chat = channel({ type: "chat" });
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [chat], fileThreads: [] });
    bridgeMock.listChannelThreads.mockRejectedValue(offline());
    const { onError } = renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "channel", channel: chat },
    });

    expect(await screen.findByTestId("chats-lane-retry")).toBeTruthy();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("shows Try again on Home when its first read fails, not the empty Home", async () => {
    bridgeMock.listPersonalChatFeed.mockRejectedValueOnce(offline());
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [personalFeedItem("A post", "message-1")],
    });
    renderView(vi.fn(), vi.fn(), { variant: "page" });

    expect(await screen.findByTestId("chats-feed-retry")).toBeTruthy();
    expect(screen.queryByTestId("chats-feed-empty-groups")).toBeNull();

    fireEvent.click(tryAgain("chats-feed-retry"));
    expect(await screen.findByText("A post")).toBeTruthy();
    expect(screen.queryByTestId("chats-feed-retry")).toBeNull();
  });

  it("keeps Home's posts when a later read fails, adds Try again, and lets it go on the next read", async () => {
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [personalFeedItem("A post", "message-1")],
    });
    renderView(vi.fn(), vi.fn(), { variant: "page" });
    await screen.findByText("A post");

    bridgeMock.listPersonalChatFeed.mockRejectedValueOnce(offline());
    await act(async () => emitWorkspaceActivity());
    expect(await screen.findByTestId("chats-feed-retry")).toBeTruthy();
    expect(screen.getByText("A post")).toBeTruthy();

    await act(async () => emitWorkspaceActivity());
    await waitFor(() => expect(screen.queryByTestId("chats-feed-retry")).toBeNull());
  });

  it("reports a reaction a chat lane refused after the person switched to Posts", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ type: "both" })],
      fileThreads: [],
    });
    bridgeMock.listChannelThreads.mockImplementation(async (input) => ({
      threads: input.lane === "chat" ? [thread()] : [],
    }));
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const write = deferred<never>();
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    const { onError } = renderView();
    fireEvent.click(await screen.findByTestId("chats-channel"));
    fireEvent.click(await screen.findByTestId("chats-group-lane-chat"));
    fireEvent.click((await screen.findAllByTestId("chats-lane-quick-reaction"))[0]!);
    fireEvent.click(screen.getByTestId("chats-group-lane-posts"));

    await act(async () => write.reject(offline()));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        "The workspace engine is not running.",
        expect.anything(),
        expect.any(Function),
      ),
    );
  });

  it("reports again when Try again fails again", async () => {
    bridgeMock.listChatMessages.mockRejectedValue(offline());
    const { onError } = renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "thread", channel: channel(), thread: thread() },
    });
    await screen.findByTestId("chats-thread-retry");
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());

    await act(async () => (onError.mock.calls[0]![2] as () => void)());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    fireEvent.click(tryAgain("chats-thread-retry"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(3));
  });

  async function hiddenPostsFail() {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ type: "both" })],
      fileThreads: [],
    });
    let postsFail = false;
    let postsFailed = 0;
    bridgeMock.listChannelThreads.mockImplementation(async (input) => {
      if (input.lane !== "chat" && postsFail && ++postsFailed) throw offline();
      return { threads: input.lane === "chat" ? [thread()] : [] };
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const { onError } = renderView();
    fireEvent.click(await screen.findByTestId("chats-channel"));
    fireEvent.click(await screen.findByTestId("chats-group-lane-chat"));
    await screen.findByTestId("chats-lane-message-body");

    postsFail = true;
    await act(async () => emitWorkspaceActivity());
    await waitFor(() => expect(postsFailed).toBeGreaterThan(0));
    await act(async () => {});
    expect(onError).not.toHaveBeenCalled();
    return onError;
  }

  it("reports a Group's failed posts read when Posts shows", async () => {
    const onError = await hiddenPostsFail();
    fireEvent.click(screen.getByTestId("chats-group-lane-posts"));
    expect(await screen.findByTestId("chats-channel-retry")).toBeTruthy();
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  });

  it("keeps a Group's posts notice while the chat lane shows, for when Posts shows again", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ type: "both" })],
      fileThreads: [],
    });
    let postsReads = 0;
    bridgeMock.listChannelThreads.mockImplementation(async (input) => {
      if (input.lane === "chat") return { threads: [thread()] };
      postsReads += 1;
      throw offline();
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const { onError } = renderView();
    fireEvent.click(await screen.findByTestId("chats-channel"));
    await screen.findByTestId("chats-channel-retry");
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const retry = onError.mock.calls[0]![2] as () => unknown;
    fireEvent.click(screen.getByTestId("chats-group-lane-chat"));
    await screen.findByTestId("chats-lane-message-body");
    await act(async () => {});

    const hidden = postsReads;
    expect(retry()).toBe(false);
    await act(async () => {});
    expect(postsReads).toBe(hidden);

    fireEvent.click(screen.getByTestId("chats-group-lane-posts"));
    await screen.findByTestId("chats-channel-retry");
    await act(async () => {});
    const shown = postsReads;
    await act(async () => void retry());
    await waitFor(() => expect(postsReads).toBeGreaterThan(shown));
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("lets a Group's posts notice go once Posts recovered and the chat lane shows", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ type: "both" })],
      fileThreads: [],
    });
    let postsFail = true;
    bridgeMock.listChannelThreads.mockImplementation(async (input) => {
      if (input.lane !== "chat" && postsFail) throw offline();
      return { threads: [thread()] };
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const { onError } = renderView();
    fireEvent.click(await screen.findByTestId("chats-channel"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const retry = onError.mock.calls[0]![2] as () => unknown;
    postsFail = false;
    await screen.findByTestId("chats-channel-retry");
    fireEvent.click(tryAgain("chats-channel-retry"));
    await waitFor(() => expect(screen.queryByTestId("chats-channel-retry")).toBeNull());
    fireEvent.click(screen.getByTestId("chats-group-lane-chat"));
    await screen.findByTestId("chats-lane-message-body");

    let result: unknown;
    act(() => {
      result = retry();
    });
    expect(result).not.toBe(false);
  });

  it("says nothing of a Group's hidden posts failure once the person leaves the Group", async () => {
    const onError = await hiddenPostsFail();
    fireEvent.click(screen.getByTestId("chats-channel-back"));
    await waitFor(() => expect(screen.queryByTestId("chats-channel-view")).toBeNull());
    await act(async () => {});
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("ChatsView links to a message", () => {
  const tops = new WeakMap<Element, number>();
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => 1000,
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get(this: Element) {
        return tops.get(this) ?? 0;
      },
      set(this: Element, value: number) {
        tops.set(this, value);
      },
    });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
  });

  it("says a linked message is gone and opens the post at its newest message", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const onNavChange = vi.fn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: {
        level: "thread",
        channel: channel(),
        thread: thread(),
        focusMessageId: "message-gone",
      },
      onNavChange,
    });

    expect((await screen.findByTestId("chats-thread-gone")).textContent).toBe(
      "That message is no longer in this chat.",
    );
    expect(screen.getByTestId("chats-thread-scroller").scrollTop).toBe(1000);
    expect(onNavChange).toHaveBeenLastCalledWith({
      level: "thread",
      channel: expect.objectContaining({ id: "channel-1" }),
      thread: expect.objectContaining({ id: "thread-1" }),
    });
  });

  it("waits for the post's read before it says a message from a cached view is gone", async () => {
    const read = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValueOnce(read.promise);
    const viewCache = emptyChatViewCache("workspace-a");
    viewCache.threads.set("thread-1", {
      laneIds: ["thread-1"],
      postThreadIds: [],
      messages: [message({ body: "Cached one" })],
      decisions: [],
      attachments: [],
      runs: {},
    });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: {
        level: "thread",
        channel: channel(),
        thread: thread(),
        focusMessageId: "message-new",
      },
      viewCache,
    });
    await screen.findByText("Cached one");
    expect(screen.queryByTestId("chats-thread-gone")).toBeNull();

    await act(async () =>
      read.resolve({
        messages: [
          message({ body: "Cached one" }),
          message({ id: "message-new", body: "New one" }),
        ],
      }),
    );
    expect(await screen.findByText("New one")).toBeTruthy();
    expect(screen.queryByTestId("chats-thread-gone")).toBeNull();
  });

  it("keeps the place a linked message that is there puts the post", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const onNavChange = vi.fn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: {
        level: "thread",
        channel: channel(),
        thread: thread(),
        focusMessageId: "message-1",
      },
      onNavChange,
    });
    await waitFor(() =>
      expect(onNavChange).toHaveBeenLastCalledWith({
        level: "thread",
        channel: expect.objectContaining({ id: "channel-1" }),
        thread: expect.objectContaining({ id: "thread-1" }),
      }),
    );
    expect(screen.queryByTestId("chats-thread-gone")).toBeNull();
    expect(screen.getByTestId("chats-thread-scroller").scrollTop).toBe(0);
  });
});
