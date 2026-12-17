// @vitest-environment jsdom
// Before ChatsView and LinkedChats load, so their message lists render rows.
import "../../../../desktop/src/testing/legendListMock";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  ChatsView,
  NOW,
  channel,
  personalFeedItem,
  bridgeMock,
  emitCloudSessionChanged,
  emitWorkspaceActivity,
  renderView,
  shareListing,
} from "./ChatsView.testHarness";
import { deferred } from "../../../../desktop/src/testing/deferred";

// Like opens the emoji picker; the reaction is written when a choice is
// picked. jsdom measures every box as empty and the picker dismisses itself
// when its trigger sits outside the viewport, so the trigger gets a size.
async function openPicker(like: HTMLElement) {
  vi.spyOn(like, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 32, 32));
  await userEvent.click(like);
  return screen.findByTestId("chats-feed-reaction-picker");
}

function choiceFor(picker: HTMLElement, emoji: string) {
  return within(picker)
    .getAllByTestId("chats-feed-reaction-choice")
    .find((button) => button.dataset.emoji === emoji)!;
}

async function pickReaction(like: HTMLElement, emoji: string) {
  await userEvent.click(choiceFor(await openPicker(like), emoji));
}

function homeItem(body: string, id: string) {
  return { ...personalFeedItem(body, id), viewerAuthorId: "author-you" };
}

function like(messageId: string, authorId = "author-you") {
  return {
    reactionId: `reaction-${messageId}-${authorId}`,
    messageId,
    threadId: "thread-1",
    emoji: "👍",
    authorId,
    authorKind: "human" as const,
    authorDisplayName: authorId,
  };
}

// A raw code carries no words of its own, so the caller's sentence is the
// whole message the test can pin.
const wireFailure = () => new Error("ECONNRESET");

function feedPill() {
  return screen.getByTestId("chats-feed-reaction-pill");
}

describe("ChatsView hybrid feed", () => {
  it.each([
    { access: "read-only", ended: false, locked: true },
    { access: "read-write", ended: true, locked: true },
    { access: "read-write", ended: false, locked: false },
  ])(
    "sets Home Like availability for joined $access groups, ended=$ended",
    async ({ access, ended, locked }) => {
      bridgeMock.listChatChannels.mockResolvedValue({
        channels: [channel({ wireId: "wire-joined" })],
        fileThreads: [],
      });
      bridgeMock.listChatChannelShares.mockResolvedValue(
        shareListing({
          joined: [{ channelWireId: "wire-joined", access, ended, shareId: "share-1" }],
        }),
      );
      const item = personalFeedItem("Shared post", "shared-message");
      bridgeMock.listPersonalChatFeed.mockResolvedValue({
        items: [{ ...item, channel: { ...item.channel, wireId: "wire-joined" } }],
      });
      renderView();
      await userEvent.click(await screen.findByTestId("chats-feed-link"));
      const like = await screen.findByTestId("chats-feed-like");
      expect(like.getAttribute("aria-label")).toBe("Add reaction");
      expect((like as HTMLButtonElement).disabled).toBe(locked);
      if (locked) {
        await userEvent.click(like);
        expect(screen.queryByTestId("chats-feed-reaction-picker")).toBeNull();
      } else {
        await pickReaction(like, "👍");
      }
      expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(locked ? 0 : 1);
    },
  );

  it("restores the prior reaction when a Home write fails", async () => {
    const write = deferred<unknown>();
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          ...homeItem("Liked by two", "message-1"),
          reactions: [like("message-1"), like("message-1", "author-peer")],
        },
      ],
    });
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    renderView(vi.fn(), onError);
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const pill = await screen.findByTestId("chats-feed-reaction-pill");
    expect(pill.textContent).toContain("2");
    await userEvent.click(pill);

    expect(bridgeMock.setChatReaction).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "message-1", emoji: "👍", state: "removed" }),
    );
    expect(feedPill().textContent).toContain("1");
    expect(feedPill().getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      write.reject(wireFailure());
      await write.promise.catch(() => undefined);
    });
    expect(feedPill().textContent).toContain("2");
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(onError).toHaveBeenCalledWith(
      "Could not update that reaction.",
      expect.any(Error),
      expect.any(Function),
    );
    expect(bridgeMock.listChatReactions).not.toHaveBeenCalled();
    // Home shows no row identity; reactionStore.test.tsx pins that the exact
    // read rows, not a rebuilt one, come back.
  });

  it("takes every press while a write is out, sends only the newest after it, and keeps other items usable", async () => {
    const write = deferred<unknown>();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [homeItem("First", "message-a"), homeItem("Second", "message-b")],
    });
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-a"), like("message-b")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const likes = await screen.findAllByTestId("chats-feed-like");
    await pickReaction(likes[0]!, "👍");
    const items = screen.getAllByTestId("chats-feed-item");
    const pillA = () => within(items[0]!).queryByTestId("chats-feed-reaction-pill");
    expect(pillA()?.getAttribute("aria-pressed")).toBe("true");
    expect(pillA()?.hasAttribute("aria-disabled")).toBe(false);
    expect(likes[0]!.hasAttribute("aria-disabled")).toBe(false);
    await userEvent.click(pillA()!);
    expect(pillA()).toBeNull();
    await pickReaction(likes[0]!, "👍");
    expect(pillA()?.getAttribute("aria-pressed")).toBe("true");
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(1);

    await pickReaction(likes[1]!, "👍");
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(2);
    expect(bridgeMock.setChatReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: "message-b", state: "added" }),
    );

    await act(async () => {
      write.resolve({
        reaction: { ...like("message-a"), state: "added" },
        viewerAuthorId: "author-you",
      });
      await write.promise;
    });
    await waitFor(() => expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(3));
    expect(bridgeMock.setChatReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: "message-a", state: "added" }),
    );
    expect(pillA()?.getAttribute("aria-pressed")).toBe("true");
  });

  it("drops a delayed Home reaction answer from another workspace", async () => {
    const write = deferred<unknown>();
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({ items: [homeItem("A post", "message-1")] });
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-1")],
      viewerAuthorId: "author-you",
    });
    const view = (workspaceId: string) => (
      <ChatsView workspaceId={workspaceId} onOpenFileChat={vi.fn()} onError={onError} />
    );
    const { rerender } = render(view("workspace-a"));
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await pickReaction(await screen.findByTestId("chats-feed-like"), "👍");
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");

    rerender(view("workspace-b"));
    await waitFor(() => expect(screen.queryByTestId("chats-personal-feed")).toBeNull());
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await screen.findByTestId("chats-feed-like");
    expect(screen.queryByTestId("chats-feed-reaction-pill")).toBeNull();

    await act(async () => {
      write.resolve({
        reaction: { ...like("message-1"), state: "added" },
        viewerAuthorId: "author-you",
      });
      await write.promise;
    });
    await waitFor(() =>
      expect(bridgeMock.listChatReactions).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
      }),
    );
    expect(screen.queryByTestId("chats-feed-reaction-pill")).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it("likes a post from Home and shows who reacted", async () => {
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [personalFeedItem("A post to like", "message-like")],
    });
    bridgeMock.setChatReaction.mockResolvedValue({
      reaction: {
        reactionId: "reaction-like",
        messageId: "message-like",
        threadId: "thread-1",
        emoji: "👍",
        authorId: "author-you",
        authorKind: "human",
        authorDisplayName: "You",
        state: "added",
      },
      viewerAuthorId: "author-you",
    });
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [
        {
          reactionId: "reaction-like",
          messageId: "message-like",
          threadId: "thread-1",
          emoji: "👍",
          authorId: "author-you",
          authorKind: "human",
          authorDisplayName: "You",
        },
      ],
      viewerAuthorId: "author-you",
    });
    renderView();

    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const like = await screen.findByTestId("chats-feed-like");
    expect(screen.queryByTestId("chats-feed-reaction-pill")).toBeNull();
    const picker = await openPicker(like);
    const thumbs = choiceFor(picker, "👍");
    expect(thumbs.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(thumbs);
    expect(screen.queryByTestId("chats-feed-reaction-picker")).toBeNull();

    expect(bridgeMock.setChatReaction).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
      messageId: "message-like",
      emoji: "👍",
      state: "added",
    });
    const pill = await screen.findByTestId("chats-feed-reaction-pill");
    expect(pill.dataset.emoji).toBe("👍");
    expect(pill.textContent).toContain("1");
    expect(choiceFor(await openPicker(like), "👍").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("Home keeps the reader's place", () => {
  function post(body: string, id: string, at: number) {
    const item = homeItem(body, id);
    return { ...item, message: { ...item.message, createdAtMs: at } };
  }

  async function openHome() {
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
  }

  it("keeps the older page when activity reads Home while it loads, with one Loading row", async () => {
    const older = deferred<unknown>();
    const head = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({
        items: [post("Newest", "message-2", NOW), post("Second", "message-1", NOW - 1)],
        nextCursor: "c1",
      })
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => head.promise);
    renderView();
    await openHome();
    await userEvent.click(await screen.findByTestId("chats-feed-more"));
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
    expect(screen.queryByTestId("chats-feed-more")).toBeNull();

    act(() => emitWorkspaceActivity());
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
    await act(async () => {
      head.resolve({
        items: [post("Just posted", "message-3", NOW + 1), post("Newest", "message-2", NOW)],
        nextCursor: "c2",
      });
      await head.promise;
    });
    expect(screen.getByText("Just posted")).toBeTruthy();
    expect(screen.getByText("Second")).toBeTruthy();

    await act(async () => {
      older.resolve({ items: [post("Oldest", "message-0", NOW - 2)] });
      await older.promise;
    });
    expect(screen.getByText("Oldest")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByTestId("chats-feed-more")).toBeNull();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenNthCalledWith(2, {
      workspaceId: "workspace-a",
      cursor: "c1",
      limit: 30,
    });
  });

  it("clears Home when the account changes, and reads it again once the switch settles", async () => {
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [post("First account's post", "message-1", NOW)] })
      .mockResolvedValueOnce({ items: [post("Second account's post", "message-2", NOW)] });
    renderView();
    await openHome();
    await screen.findByText("First account's post");
    bridgeMock.listChatChannelShares.mockResolvedValue(shareListing({ sessionKey: "session-b" }));

    act(() => emitCloudSessionChanged("session-b"));
    expect(screen.queryByText("First account's post")).toBeNull();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(1);

    act(() => emitCloudSessionChanged("session-b", "ready"));
    expect(await screen.findByText("Second account's post")).toBeTruthy();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(2);
  });
});
