// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bridgeMock,
  channel,
  emitWorkspaceActivity,
  message,
  personalFeedItem,
  renderView,
  thread,
} from "./ChatsView.testHarness";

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
});
