// @vitest-environment jsdom
// Before ChatsView and LinkedChats load, so their message lists render rows.
import "../../testing/legendListMock";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChatsView as ProductionChatsView, type ChatsNav } from "./ChatsView";
import { LinkedChatsPanel } from "./LinkedChats";
import { ReactionStoreProvider } from "./reactionStore";
import { PendingSendsProvider } from "./pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import type { AboutNotices } from "./About";
import type { AccessContext } from "./accessReason";
import {
  ChatsView,
  NOW,
  channel,
  thread,
  message,
  openingPreview,
  personalFeedItem,
  fileThread,
  bridgeMock,
  emitCloudSessionChanged,
  emitWorkspaceActivity,
  renderView,
  shareListing,
} from "./ChatsView.testHarness";
import { emptyChatViewCache } from "./chatViewCache";
import { deferred } from "../../testing/deferred";
import { settingsWithAgent } from "../../testing/agentSettings";

const ABOUT_NOTICES: AboutNotices = { report: vi.fn(), clear: vi.fn() };
const ACCESS_CONTEXT: AccessContext = {
  facts: { cloud: "checking", shareView: false },
  openSyncSettings: vi.fn(),
  connect: vi.fn(),
};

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
  it("keeps Home in the editor while Open Groups reveals the sidebar", async () => {
    const onOpenNavigator = vi.fn();
    renderView(vi.fn(), vi.fn(), { variant: "page", onOpenNavigator });
    const feed = await screen.findByTestId("chats-personal-feed");
    expect(screen.queryByTestId("chats-feed-back")).toBeNull();
    expect(screen.queryByTestId("chats-view")).toBeNull();
    await userEvent.click(screen.getByTestId("chats-feed-empty-groups"));
    expect(onOpenNavigator).toHaveBeenCalledOnce();
    expect(screen.getByTestId("chats-personal-feed")).toBe(feed);
  });

  it("does not render the sidebar catalogue for an editor destination cleared after leaving", async () => {
    const onOpenNavigator = vi.fn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "channels" },
      onOpenNavigator,
    });
    await screen.findByTestId("chats-page-empty");
    expect(screen.queryByTestId("chats-view")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open Chats" }));
    expect(onOpenNavigator).toHaveBeenCalledOnce();
  });

  it("opens Groups from an empty Home", async () => {
    const onNavCommand = vi.fn();
    renderView(vi.fn(), vi.fn(), { onNavCommand });
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await screen.findByText("No posts in your Groups yet.");
    await userEvent.click(screen.getByTestId("chats-feed-empty-groups"));
    expect(onNavCommand).toHaveBeenLastCalledWith({ level: "channels" });
    expect(await screen.findByTestId("chats-channel")).toBeTruthy();
  });

  it("centers an empty Home in the height below its header", async () => {
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const empty = (await screen.findByText("No posts in your Groups yet.")).parentElement!;
    const list = empty.closest<HTMLElement>('[role="list"]')!;
    for (let box = empty; box !== list; box = box.parentElement!) {
      expect(box.className.split(" ")).toContain("flex-1");
    }
  });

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

  it("shows a link holder's Home post in a share link's ring with the link holder mark", async () => {
    const item = personalFeedItem("Count me in", "message-link");
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        { ...item, message: { ...item.message, authorKind: "link", authorDisplayName: "Ada" } },
      ],
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const feedItem = await screen.findByTestId("chats-feed-item");
    expect(feedItem.dataset.authorKind).toBe("link");
    expect(within(feedItem).getByTestId("chats-feed-link-holder").textContent).toBe("Link holder");
    const avatar = within(feedItem).getByTitle("Ada");
    expect(avatar.dataset.authorKind).toBe("link");
    expect(avatar.className).toContain("border-dashed");
  });

  it("names an agent's chat on Home by the agent's Settings name, and opens it as that agent's chat", async () => {
    const agentChat = {
      id: "channel-agent",
      name: "My agent",
      slug: "my-agent",
      kind: "agent" as const,
    };
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ ...agentChat, agentId: "default" })],
      fileThreads: [],
    });
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [{ ...personalFeedItem("Done", "message-agent"), channel: agentChat }],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ id: "message-agent", body: "Done" })],
    });
    renderView(undefined, undefined, { userSettings: settingsWithAgent({ name: "Nova" }) });
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await waitFor(() =>
      expect(screen.getByTestId("chats-feed-item").textContent).toContain("Nova"),
    );
    expect(screen.getByTestId("chats-feed-item").textContent).not.toContain("My agent");
    await userEvent.click(within(screen.getByTestId("chats-feed-item")).getByText("Done"));
    expect((await screen.findByTestId("chats-channel-title")).textContent).toBe("Nova");
    expect(screen.queryByTestId("chats-thread-view")).toBeNull();
    expect(screen.getByTestId("chats-channel-agent-mark").firstElementChild!.className).toContain(
      "text-agent",
    );
  });

  it("shows a known viewer's Like before the write and its listing answer", async () => {
    const write = deferred<unknown>();
    const listing = deferred<unknown>();
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({ items: [homeItem("A post", "message-1")] });
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    bridgeMock.listChatReactions.mockImplementationOnce(() => listing.promise);
    renderView(vi.fn(), onError);
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await pickReaction(await screen.findByTestId("chats-feed-like"), "👍");

    expect(feedPill().dataset.emoji).toBe("👍");
    expect(feedPill().textContent).toContain("1");
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(bridgeMock.listChatReactions).not.toHaveBeenCalled();

    // The write names the reaction's own author, which after sign-in can be a
    // removed local alias. Only the listing may rename the viewer.
    await act(async () => {
      write.resolve({
        reaction: { ...like("message-1", "local-you"), state: "added" },
        viewerAuthorId: "local-you",
      });
      await write.promise;
    });
    expect(bridgeMock.listChatReactions).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
    });
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      listing.resolve({ reactions: [like("message-1")], viewerAuthorId: "author-you" });
      await listing.promise;
    });
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(feedPill().textContent).toContain("1");
    expect(onError).not.toHaveBeenCalled();
  });

  it("lands the viewer's Home reaction once, so a row that shows again does not replay it", async () => {
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          ...homeItem("Liked by a peer", "message-1"),
          reactions: [like("message-1", "author-peer")],
        },
      ],
    });
    bridgeMock.setChatReaction.mockResolvedValue({
      reaction: { ...like("message-1"), state: "added" },
      viewerAuthorId: "author-you",
    });
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-1", "author-peer"), like("message-1")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await userEvent.click(await screen.findByTestId("chats-feed-reaction-pill"));
    const face = () => feedPill().firstElementChild!;
    expect(face().className).toContain("dohc-landed");

    fireEvent(face(), new Event("webkitAnimationEnd", { bubbles: true }));
    expect(face().className).not.toContain("dohc-landed");
  });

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

  it("keeps an acknowledged Like when Home cannot reload reactions", async () => {
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({ items: [homeItem("A post", "message-1")] });
    bridgeMock.listChatReactions.mockRejectedValue(wireFailure());
    renderView(vi.fn(), onError);
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await pickReaction(await screen.findByTestId("chats-feed-like"), "👍");

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        "Your reaction was saved, but dohc could not reload reactions.",
        expect.any(Error),
        expect.any(Function),
      ),
    );
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(feedPill().textContent).toContain("1");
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

  it("shows a reopened Home the Like still in flight, and sends a second press after it", async () => {
    const write = deferred<unknown>();
    const listing = deferred<unknown>();
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({ items: [homeItem("A post", "message-1")] });
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    bridgeMock.listChatReactions.mockImplementationOnce(() => listing.promise);
    renderView(vi.fn(), onError);
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await pickReaction(await screen.findByTestId("chats-feed-like"), "👍");
    await userEvent.click(screen.getByTestId("chats-feed-back"));
    await userEvent.click(await screen.findByTestId("chats-feed-link"));

    await screen.findByTestId("chats-feed-like");
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(feedPill());
    expect(screen.queryByTestId("chats-feed-reaction-pill")).toBeNull();
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(1);

    await act(async () => {
      write.resolve({
        reaction: { ...like("message-1"), state: "added" },
        viewerAuthorId: "author-you",
      });
      await write.promise;
    });
    await waitFor(() => expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(2));
    expect(bridgeMock.setChatReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: "message-1", state: "removed" }),
    );
    await act(async () => {
      listing.resolve({
        reactions: [like("message-1", "author-peer")],
        viewerAuthorId: "author-you",
      });
      await listing.promise;
    });
    await waitFor(() => expect(feedPill().textContent).toContain("1"));
    expect(feedPill().getAttribute("aria-pressed")).toBe("false");
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus on the Like trigger through a write and never moves focus on completion", async () => {
    const writeA = deferred<unknown>();
    const writeB = deferred<unknown>();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [homeItem("First", "message-a"), homeItem("Second", "message-b")],
    });
    bridgeMock.setChatReaction
      .mockImplementationOnce(() => writeA.promise)
      .mockImplementationOnce(() => writeB.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-a"), like("message-b")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const [likeA, likeB] = await screen.findAllByTestId("chats-feed-like");

    await pickReaction(likeA!, "👍");
    expect(document.activeElement).toBe(likeA);
    expect(likeA!.hasAttribute("aria-disabled")).toBe(false);
    expect((likeA as HTMLButtonElement).disabled).toBe(false);
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(1);

    await act(async () => {
      writeA.resolve({
        reaction: { ...like("message-a"), state: "added" },
        viewerAuthorId: "author-you",
      });
      await writeA.promise;
    });
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(likeA);

    await pickReaction(likeB!, "👍");
    expect(document.activeElement).toBe(likeB);
    const [commentA] = screen.getAllByRole("button", { name: "Comment" });
    commentA!.focus();
    await act(async () => {
      writeB.resolve({
        reaction: { ...like("message-b"), state: "added" },
        viewerAuthorId: "author-you",
      });
      await writeB.promise;
    });
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toBe(commentA);
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(2);
  });

  it("moves keyboard focus from a vanishing sole pill to Add reaction and never steals it later", async () => {
    const writeA = deferred<unknown>();
    const writeB = deferred<unknown>();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        { ...homeItem("Only mine", "message-a"), reactions: [like("message-a")] },
        {
          ...homeItem("Mine and a peer", "message-b"),
          reactions: [like("message-b"), like("message-b", "author-peer")],
        },
      ],
    });
    bridgeMock.setChatReaction
      .mockImplementationOnce(() => writeA.promise)
      .mockImplementationOnce(() => writeB.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-b"), like("message-b", "author-peer")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const [itemA, itemB] = await screen.findAllByTestId("chats-feed-item");
    const likeA = screen.getAllByTestId("chats-feed-like")[0]!;

    const pillA = within(itemA!).getByTestId("chats-feed-reaction-pill");
    pillA.focus();
    await userEvent.keyboard("{Enter}");
    expect(within(itemA!).queryByTestId("chats-feed-reaction-pill")).toBeNull();
    expect(document.activeElement).toBe(likeA);
    await act(async () => {
      writeA.resolve({
        reaction: { ...like("message-a"), state: "removed" },
        viewerAuthorId: "author-you",
      });
      await writeA.promise;
    });
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(1));
    expect(within(itemA!).queryByTestId("chats-feed-reaction-pill")).toBeNull();
    expect(document.activeElement).toBe(likeA);

    const pillB = within(itemB!).getByTestId("chats-feed-reaction-pill");
    pillB.focus();
    await userEvent.keyboard("{Enter}");
    expect(pillB.textContent).toContain("1");
    expect(pillB.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(pillB);
    const commentB = within(itemB!).getByRole("button", { name: "Comment" });
    commentB.focus();
    await act(async () => {
      writeB.reject(wireFailure());
      await writeB.promise.catch(() => undefined);
    });
    await waitFor(() => expect(pillB.textContent).toContain("2"));
    expect(pillB.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(commentB);
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(2);
  });

  it("keeps an open picker working while a same-message pill writes, keeping the user's focus", async () => {
    const firstWrite = deferred<unknown>();
    const secondWrite = deferred<unknown>();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          ...homeItem("Mine and a peer", "message-1"),
          reactions: [like("message-1"), like("message-1", "author-peer")],
        },
      ],
    });
    bridgeMock.setChatReaction
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-1", "author-peer")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const trigger = await screen.findByTestId("chats-feed-like");
    const pill = feedPill();

    const picker = await openPicker(trigger);
    pill.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("chats-feed-reaction-picker")).toBe(picker);
    expect(document.activeElement).toBe(pill);
    expect(pill.textContent).toContain("1");
    expect(pill.getAttribute("aria-pressed")).toBe("false");

    await userEvent.click(choiceFor(picker, "👍"));
    expect(pill.textContent).toContain("2");
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(1);
    await act(async () => {
      firstWrite.resolve({
        reaction: { ...like("message-1"), state: "removed" },
        viewerAuthorId: "author-you",
      });
      await firstWrite.promise;
    });
    await waitFor(() => expect(bridgeMock.setChatReaction).toHaveBeenCalledTimes(2));
    expect(bridgeMock.setChatReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: "message-1", state: "added" }),
    );
    expect(pill.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps a saved Like when a Feed page read before the write lands late", async () => {
    const stale = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [homeItem("A post", "message-1")] })
      .mockImplementationOnce(() => stale.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-1")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await screen.findByTestId("chats-feed-like");

    act(() => emitWorkspaceActivity());
    expect(screen.queryByText("Loading…")).toBeNull();
    await pickReaction(screen.getByTestId("chats-feed-like"), "👍");
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(1));
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      stale.resolve({ items: [homeItem("A post", "message-1")] });
      await stale.promise;
    });
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(2);
  });

  it("reports a delayed Home reaction failure after leaving Home", async () => {
    const write = deferred<unknown>();
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({ items: [homeItem("A post", "message-1")] });
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    renderView(vi.fn(), onError);
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await pickReaction(await screen.findByTestId("chats-feed-like"), "👍");
    await userEvent.click(screen.getByTestId("chats-feed-back"));
    await waitFor(() => expect(screen.queryByTestId("chats-personal-feed")).toBeNull());

    await act(async () => {
      write.reject(wireFailure());
      await write.promise.catch(() => undefined);
    });
    expect(onError).toHaveBeenCalledWith(
      "Could not update that reaction.",
      expect.any(Error),
      expect.any(Function),
    );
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

  it("keeps a pending Home Like through a Feed refresh", async () => {
    const write = deferred<unknown>();
    const refresh = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [homeItem("A post", "message-1")] })
      .mockImplementationOnce(() => refresh.promise);
    bridgeMock.setChatReaction.mockImplementationOnce(() => write.promise);
    bridgeMock.listChatReactions.mockResolvedValue({
      reactions: [like("message-1")],
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await pickReaction(await screen.findByTestId("chats-feed-like"), "👍");
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");

    // The refresh read the thread before the write landed, so it has no like.
    act(() => emitWorkspaceActivity());
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(2);
    await act(async () => {
      refresh.resolve({ items: [homeItem("A post, edited", "message-1")] });
      await refresh.promise;
    });
    expect(screen.getByText("A post, edited")).toBeTruthy();
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      write.resolve({
        reaction: { ...like("message-1"), state: "added" },
        viewerAuthorId: "author-you",
      });
      await write.promise;
    });
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(1));
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    await pickReaction(screen.getByTestId("chats-feed-like"), "👍");
    expect(bridgeMock.setChatReaction).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: "message-1", state: "removed" }),
    );
  });

  it.each([
    { name: "opening post", openingId: "message-1", comment: false },
    { name: "ordinary comment", openingId: "opening", comment: true },
    { name: "reply without opening metadata", parentId: "opening", comment: true },
    { name: "post without opening metadata", comment: false },
  ])(
    "uses the right Home context and bookmark target for an $name",
    async ({ openingId, parentId, comment }) => {
      const item = personalFeedItem("Home message", "message-1");
      bridgeMock.listPersonalChatFeed.mockResolvedValue({
        items: [
          {
            ...item,
            message: { ...item.message, ...(parentId ? { parentMessageId: parentId } : {}) },
            ...(openingId ? { openingMessage: message({ id: openingId }) } : {}),
          },
        ],
      });
      renderView();
      await userEvent.click(await screen.findByTestId("chats-feed-link"));
      const card = within(await screen.findByTestId("chats-feed-item"));
      expect(card.queryByText(item.thread.title) !== null).toBe(comment);
      expect(card.getByRole("button", { name: comment ? "Reply" : "Comment" })).toBeTruthy();
      await userEvent.click(card.getByTestId("chats-feed-bookmark"));
      expect(bridgeMock.saveChatBookmark).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        target: comment
          ? { kind: "message", threadId: "thread-1", messageId: "message-1" }
          : { kind: "thread", threadId: "thread-1" },
        mode: "live",
      });
    },
  );

  it("shows an opening post saved in Groups as Saved on Home", async () => {
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [{ ...personalFeedItem("Opening post", "message-1"), openingMessage: message() }],
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-channel"));
    await userEvent.click(await screen.findByTestId("chats-post-bookmark"));
    await waitFor(() =>
      expect(screen.getByTestId("chats-post-bookmark").getAttribute("aria-pressed")).toBe("true"),
    );
    await userEvent.click(screen.getByTestId("chats-channel-back"));
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const saved = await screen.findByTestId("chats-feed-bookmark");
    expect(saved.getAttribute("aria-pressed")).toBe("true");
    expect(saved.textContent).toContain("Saved");
  });

  it("consumes a rejected best-effort Feed seen cursor", async () => {
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [],
      headCursor: "1700000000000:message-1",
    });
    bridgeMock.markPersonalChatFeedSeen.mockRejectedValue(new Error("cursor storage unavailable"));
    renderView(vi.fn(), onError);

    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    await screen.findByTestId("chats-personal-feed");
    await waitFor(() =>
      expect(bridgeMock.markPersonalChatFeedSeen).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        headCursor: "1700000000000:message-1",
      }),
    );
    await act(async () => Promise.resolve());
    expect(onError).not.toHaveBeenCalled();
  });

  // An in-place conversation click is a COMMAND, and the shell must
  // hear it synchronously in the click. The passive onNavChange report is an
  // effect: it flushes after the microtask queue, and on an exact repeat of
  // the current destination it changes nothing at all — a pending DM lookup
  // resolving in that window would remount the page over the message the
  // user just jumped to.
  it("reports a page feed click as a command, ahead of the passive nav report", async () => {
    const onNavChange = vi.fn();
    const onNavCommand = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [personalFeedItem("Feed update worth revisiting", "message-feed")],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ id: "message-feed", body: "Feed update worth revisiting" })],
    });
    renderView(vi.fn(), vi.fn(), { variant: "page", onNavChange, onNavCommand });

    await screen.findByTestId("chats-personal-feed");
    const post = await screen.findByText("Feed update worth revisiting");
    await userEvent.click(post.closest("button")!);

    expect(onNavCommand).toHaveBeenCalledWith(
      expect.objectContaining({ level: "thread", focusMessageId: "message-feed" }),
    );
    const commandOrder = onNavCommand.mock.invocationCallOrder[0]!;
    const reportIndex = onNavChange.mock.calls.findIndex(
      ([nav]) => (nav as ChatsNav).level === "thread",
    );
    expect(reportIndex).toBeGreaterThanOrEqual(0);
    expect(commandOrder).toBeLessThan(onNavChange.mock.invocationCallOrder[reportIndex]!);
  });

  it("focuses the selected non-opening message when a feed item opens its thread", async () => {
    const onNavChange = vi.fn();
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          message: message({
            id: "message-comment",
            body: "Selected comment",
          }),
          thread: thread(),
          channel: {
            id: "channel-1",
            name: "general",
            slug: "general",
            kind: "channel",
          },
          reactions: [],
          matchedBy: ["thread"],
        },
      ],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message(),
        message({
          id: "message-comment",
          parentMessageId: "message-1",
          body: "Selected comment",
        }),
      ],
    });
    renderView(vi.fn(), vi.fn(), { variant: "page", onNavChange });

    await screen.findByTestId("chats-personal-feed");
    const selected = await screen.findByText("Selected comment");
    await userEvent.click(selected.closest("button")!);

    await waitFor(() =>
      expect(onNavChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          level: "thread",
          focusMessageId: "message-comment",
        }),
      ),
    );
  });

  it("opens a channel-less file Chat in its file panel at the feed message", async () => {
    const onOpenFileChat = vi.fn();
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel()],
      fileThreads: [fileThread],
    });
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          message: message({
            id: "message-file-update",
            threadId: fileThread.id,
            body: "Updated the linked document",
          }),
          thread: {
            id: fileThread.id,
            title: fileThread.title,
            createdAtMs: fileThread.createdAtMs,
            updatedAtMs: fileThread.updatedAtMs,
          },
          reactions: [],
          matchedBy: ["thread"],
        },
      ],
    });
    renderView(onOpenFileChat);

    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const update = await screen.findByText("Updated the linked document");
    const openButton = update.closest("button") as HTMLButtonElement;
    expect(openButton.disabled).toBe(false);
    await userEvent.click(openButton);

    expect(onOpenFileChat).toHaveBeenCalledWith(fileThread, "message-file-update");
  });

  it("bookmarks a post into a live workspace Markdown projection", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ openingMessage: openingPreview() })],
      viewerAuthorId: "you@example.com",
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-post-bookmark"));

    await waitFor(() =>
      expect(bridgeMock.saveChatBookmark).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        target: { kind: "thread", threadId: "thread-1" },
        mode: "live",
      }),
    );
    expect(screen.getByTestId("chats-post-bookmark").getAttribute("aria-pressed")).toBe("true");
  });

  it("offers one icon bookmark action without a separate snapshot action", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ openingMessage: openingPreview() })],
      viewerAuthorId: "you@example.com",
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    const bookmark = await screen.findByRole("button", {
      name: "Save as file",
    });
    expect(screen.queryByRole("button", { name: "Bookmark chat as snapshot" })).toBeNull();
    await user.click(bookmark);

    expect(bridgeMock.saveChatBookmark).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      target: { kind: "thread", threadId: "thread-1" },
      mode: "live",
    });
  });

  it("shows what an agent reported on its post card's badge, read from the channel listing", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [
        thread({
          openingMessage: openingPreview({
            presentation: { group: "fixture", hue: null, self: false },
            authorKind: "agent",
            authorDisplayName: "Nova",
            authorReported: { product: "Claude Code", version: "2.1", model: "Claude Opus 5.5" },
          }),
        }),
      ],
      viewerAuthorId: "you@example.com",
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    fireEvent.focus(await screen.findByTestId("chats-post-agent-badge"));
    expect(screen.getByTestId("chats-post-agent-reported").textContent).toBe(
      "Claude Code 2.1 · Claude Opus 5.5 (as reported)",
    );
  });

  it("renders post cards with excerpts, reactions, decisions, comments, and agent treatment", async () => {
    const user = userEvent.setup();
    const reaction = {
      reactionId: "reaction-1",
      messageId: "message-1",
      threadId: "thread-1",
      emoji: "👍",
      authorId: "you@example.com",
      authorKind: "human" as const,
      authorDisplayName: "You",
    };
    const humanThread = thread({
      messageCount: 3,
      openDecisionCount: 1,
      openingMessage: openingPreview({
        bodySnippet: "Should we ship on Friday? The launch checklist is ready.",
        reactions: [reaction],
      }),
    });
    const agentThread = thread({
      id: "thread-agent",
      title: "Pipeline review complete",
      messageCount: 1,
      openingMessage: openingPreview({
        presentation: { group: "fixture", hue: null, self: false },
        id: "message-agent",
        authorKind: "agent",
        authorDisplayName: "You",
        bodySnippet: "The release pipeline is green across all checks.",
      }),
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [humanThread, agentThread],
      viewerAuthorId: "you@example.com",
    });
    bridgeMock.listChatMessages.mockImplementation(({ threadId }: { threadId: string }) =>
      Promise.resolve({
        messages: [
          threadId === "thread-agent"
            ? message({
                presentation: { group: "fixture", hue: null, self: false },
                id: "message-agent",
                threadId,
                authorKind: "agent",
                authorDisplayName: "You",
                body: "The release pipeline is green across all checks.",
              })
            : message({
                threadId,
                body: "Should we ship on Friday? The launch checklist is ready.",
              }),
        ],
      }),
    );
    bridgeMock.listChatReactions.mockImplementation(({ threadId }: { threadId: string }) =>
      Promise.resolve({
        reactions: threadId === "thread-1" ? [reaction] : [],
        viewerAuthorId: "you@example.com",
      }),
    );
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    const cards = await screen.findAllByTestId("chats-post-card");
    expect(cards).toHaveLength(2);
    expect(
      screen.getByText("Should we ship on Friday? The launch checklist is ready."),
    ).toBeTruthy();
    const commentCount = screen.getAllByTestId("chats-post-comment-count")[0];
    expect(commentCount?.textContent).toBe("2");
    expect(commentCount?.getAttribute("aria-label")).toBe("2 comments");
    const poll = screen.getByTestId("chats-post-decision-open");
    expect(poll.textContent).toBe("");
    expect(poll.getAttribute("aria-label")).toBe("Unanswered");
    expect(poll.getAttribute("title")).toBe("Unanswered");
    expect(screen.getByTestId("chats-post-reaction-pill").textContent).toContain("1");
    expect(screen.getByTestId("chats-post-agent-badge").textContent).toBe("Agent");
    expect(cards[1]?.getAttribute("data-author-kind")).toBe("agent");
    expect(screen.getAllByTestId("chats-post-author")[1]?.textContent).toBe("You");
    expect(bridgeMock.listChannelThreads).toHaveBeenCalledTimes(1);
    expect(bridgeMock.listChannelThreads).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      channelId: "channel-1",
    });
    expect(bridgeMock.listChatMessages).not.toHaveBeenCalled();
    expect(bridgeMock.listChatReactions).not.toHaveBeenCalled();

    await user.click(cards[0]!);
    expect(await screen.findByTestId("chats-thread-view")).toBeTruthy();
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

  it("opens Home with an already-liked post pressed, and unlikes it", async () => {
    const mine = {
      reactionId: "reaction-mine",
      messageId: "message-liked",
      threadId: "thread-1",
      emoji: "👍",
      authorId: "author-you",
      authorKind: "human" as const,
      authorDisplayName: "You",
    };
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          ...personalFeedItem("Already liked", "message-liked"),
          reactions: [mine],
          viewerAuthorId: "author-you",
        },
      ],
    });
    renderView();

    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const like = await screen.findByTestId("chats-feed-like");
    expect(screen.getByTestId("chats-feed-reaction-pill").dataset.emoji).toBe("👍");
    const thumbs = choiceFor(await openPicker(like), "👍");
    expect(thumbs.getAttribute("aria-pressed")).toBe("true");
    bridgeMock.listChatReactions.mockResolvedValue({ reactions: [], viewerAuthorId: "author-you" });
    await userEvent.click(thumbs);
    expect(bridgeMock.setChatReaction).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "message-liked", emoji: "👍", state: "removed" }),
    );
    await waitFor(() => expect(screen.queryByTestId("chats-feed-reaction-pill")).toBeNull());
  });

  it("keeps two Home items from one thread on their own answers", async () => {
    const reactionFor = (messageId: string) => ({
      reactionId: `reaction-${messageId}`,
      messageId,
      threadId: "thread-1",
      emoji: "👍",
      authorId: "author-you",
      authorKind: "human" as const,
      authorDisplayName: "You",
    });
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        { ...personalFeedItem("First in thread", "message-a"), viewerAuthorId: "author-you" },
        { ...personalFeedItem("Second in thread", "message-b"), viewerAuthorId: "author-you" },
      ],
    });
    bridgeMock.listChatReactions.mockResolvedValue({ reactions: [], viewerAuthorId: "author-you" });
    bridgeMock.setChatReaction.mockResolvedValue({
      reaction: { ...reactionFor("message-a"), state: "added" },
      viewerAuthorId: "author-you",
    });
    renderView();
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const likes = await screen.findAllByTestId("chats-feed-like");
    expect(likes).toHaveLength(2);

    let answerA!: (value: {
      reactions: ReturnType<typeof reactionFor>[];
      viewerAuthorId: string;
    }) => void;
    const lateA = new Promise<{
      reactions: ReturnType<typeof reactionFor>[];
      viewerAuthorId: string;
    }>((resolve) => {
      answerA = resolve;
    });
    bridgeMock.listChatReactions
      .mockImplementationOnce(() => lateA)
      .mockResolvedValueOnce({
        reactions: [reactionFor("message-a"), reactionFor("message-b")],
        viewerAuthorId: "author-you",
      });
    await pickReaction(likes[0]!, "👍");
    await pickReaction(likes[1]!, "👍");
    const items = screen.getAllByTestId("chats-feed-item");
    await waitFor(() =>
      expect(within(items[1]!).getByTestId("chats-feed-reaction-pill").dataset.emoji).toBe("👍"),
    );
    await act(async () => {
      answerA({ reactions: [reactionFor("message-a")], viewerAuthorId: "author-you" });
      await lateA;
    });
    expect(within(items[0]!).getByTestId("chats-feed-reaction-pill").dataset.emoji).toBe("👍");
    expect(within(items[1]!).getByTestId("chats-feed-reaction-pill").dataset.emoji).toBe("👍");
  });

  it("keeps Saved beside Open file once a post is saved", async () => {
    const onOpenPath = vi.fn();
    bridgeMock.listChatBookmarks.mockResolvedValue({
      bookmarks: [
        {
          bookmarkId: "bookmark-thread-1",
          targetKind: "thread",
          targetId: "thread-1",
          threadId: "thread-1",
          mode: "live",
          destinationPath: "Bookmarks/Chats/Friday--thread-1.md",
          state: "active",
          projectionState: "ready",
          generation: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      ],
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread()],
      viewerAuthorId: "author-you",
    });
    renderView(vi.fn(), vi.fn(), { onOpenPath });

    await userEvent.click(await screen.findByTestId("chats-channel"));
    const saved = await screen.findByTestId("chats-post-bookmark");
    await waitFor(() => expect(saved.getAttribute("aria-pressed")).toBe("true"));
    expect(saved.textContent).toContain("Saved");
    await userEvent.click(screen.getByTestId("chats-post-bookmark-open"));
    expect(onOpenPath).toHaveBeenCalledWith("Bookmarks/Chats/Friday--thread-1.md");
    await userEvent.click(saved);
    expect(bridgeMock.archiveChatBookmark).toHaveBeenCalled();
  });

  it("offers Try again when a saved post's page has live editing on", async () => {
    const onError = vi.fn();
    bridgeMock.listChatBookmarks.mockResolvedValue({
      bookmarks: [
        {
          bookmarkId: "bookmark-thread-1",
          targetKind: "thread",
          targetId: "thread-1",
          threadId: "thread-1",
          mode: "live",
          destinationPath: "Bookmarks/Chats/Friday--thread-1.md",
          state: "active",
          projectionState: "ready",
          generation: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      ],
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread()],
      viewerAuthorId: "author-you",
    });
    const refused = Object.assign(
      new Error(
        [
          `dohc can't archive "Bookmarks/Chats/Friday--thread-1.md" while it has live editing on`,
          "In Live documents, stop live editing for this page, then archive it again.",
        ].join(String.fromCharCode(10)),
      ),
      { name: "LivePageOwnedError" },
    );
    bridgeMock.archiveChatBookmark.mockRejectedValueOnce(refused);
    const onBookmarkArchived = vi.fn();
    renderView(vi.fn(), onError, { onBookmarkArchived });

    await userEvent.click(await screen.findByTestId("chats-channel"));
    const saved = await screen.findByTestId("chats-post-bookmark");
    await waitFor(() => expect(saved.getAttribute("aria-pressed")).toBe("true"));
    await userEvent.click(saved);
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.any(String),
        refused,
        expect.any(Function),
        "Bookmarks/Chats/Friday--thread-1.md",
      ),
    );
    expect(saved.getAttribute("aria-pressed")).toBe("true");
    expect(onBookmarkArchived).not.toHaveBeenCalled();
    await act(async () => {
      onError.mock.calls[0]![2]();
    });
    await waitFor(() => expect(bridgeMock.archiveChatBookmark).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(onBookmarkArchived).toHaveBeenCalledWith("Bookmarks/Chats/Friday--thread-1.md"),
    );
    expect(saved.getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps a post saved when its archive did not move the page, so its own control archives it", async () => {
    bridgeMock.listChatBookmarks.mockResolvedValue({
      bookmarks: [
        {
          bookmarkId: "bookmark-thread-1",
          targetKind: "thread",
          targetId: "thread-1",
          threadId: "thread-1",
          mode: "live",
          destinationPath: "Bookmarks/Chats/Friday--thread-1.md",
          state: "archived",
          projectionState: "failed",
          generation: 2,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      ],
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread()],
      viewerAuthorId: "author-you",
    });
    const onBookmarkArchived = vi.fn();
    renderView(vi.fn(), vi.fn(), { onBookmarkArchived });

    await userEvent.click(await screen.findByTestId("chats-channel"));
    const saved = await screen.findByTestId("chats-post-bookmark");
    await waitFor(() => expect(saved.getAttribute("aria-pressed")).toBe("true"));
    await userEvent.click(saved);
    expect(bridgeMock.archiveChatBookmark).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      bookmarkId: "bookmark-thread-1",
    });
    await waitFor(() =>
      expect(onBookmarkArchived).toHaveBeenCalledWith("Bookmarks/Chats/Friday--thread-1.md"),
    );
    expect(saved.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("Home and a file's chat share one reaction store", () => {
  it("shows one surface's toggle on the other, and rolls back to the newest read either took", async () => {
    const write = deferred<unknown>();
    const refused = deferred<unknown>();
    const onError = vi.fn();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [homeItem("A post", "message-1")] })
      .mockResolvedValueOnce({
        items: [
          {
            ...homeItem("A post", "message-1"),
            reactions: [like("message-1"), like("message-1", "author-peer")],
          },
        ],
      });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ id: "message-1", body: "A post" })],
    });
    bridgeMock.listChatReactions
      .mockResolvedValueOnce({ reactions: [], viewerAuthorId: "author-you" })
      .mockResolvedValue({ reactions: [like("message-1")], viewerAuthorId: "author-you" });
    bridgeMock.setChatReaction
      .mockImplementationOnce(() => write.promise)
      .mockImplementationOnce(() => refused.promise);
    render(
      <ReactionStoreProvider workspaceId="workspace-a">
        <PendingSendsProvider workspaceId="workspace-a">
          <WorkspaceSessionProvider workspaceId="workspace-a">
            <ProductionChatsView
              workspaceId="workspace-a"
              onOpenFileChat={vi.fn()}
              onError={onError}
            />
          </WorkspaceSessionProvider>
          <div data-testid="file-chat">
            <LinkedChatsPanel
              workspaceId="workspace-a"
              filePath="notes/topic.md"
              initialThread={{
                id: "thread-1",
                title: "Thread",
                createdAtMs: NOW,
                updatedAtMs: NOW,
              }}
              onError={onError}
              notices={ABOUT_NOTICES}
              accessContext={ACCESS_CONTEXT}
              links={{ revision: 0, onOpenLink: vi.fn() }}
            />
          </div>
        </PendingSendsProvider>
      </ReactionStoreProvider>,
    );
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const homeLike = await screen.findByTestId("chats-feed-like");
    const fileChat = within(screen.getByTestId("file-chat"));
    const fileThumbs = () =>
      fileChat
        .getAllByTestId("linked-chat-quick-reaction")
        .find((button) => button.dataset.emoji === "👍")!;
    const filePill = () => fileChat.getByTestId("linked-chat-reaction-pill");
    await waitFor(() => expect(fileThumbs()).toBeTruthy());

    await userEvent.click(fileThumbs());
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(homeLike.hasAttribute("aria-disabled")).toBe(false);
    await act(async () => {
      write.resolve({});
      await write.promise;
    });
    await waitFor(() => expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(2));
    expect(feedPill().textContent).toContain("1");

    act(() => emitWorkspaceActivity());
    await waitFor(() => expect(filePill().textContent).toContain("2"));
    expect(bridgeMock.listChatReactions).toHaveBeenCalledTimes(2);

    await userEvent.click(fileThumbs());
    expect(feedPill().textContent).toContain("1");
    expect(filePill().textContent).toContain("1");
    await act(async () => {
      refused.reject(new Error("ECONNRESET"));
      await refused.promise.catch(() => undefined);
    });
    await waitFor(() => expect(filePill().textContent).toContain("2"));
    expect(feedPill().textContent).toContain("2");
    expect(feedPill().getAttribute("aria-pressed")).toBe("true");
    expect(onError).toHaveBeenCalledWith(
      "Could not update that reaction.",
      expect.any(Error),
      expect.any(Function),
    );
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

  it("opens Home again at once from the last visit, and lays the new read over it", async () => {
    const reopened = deferred<unknown>();
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [post("Seen before", "message-1", NOW)] })
      .mockImplementationOnce(() => reopened.promise);
    renderView(vi.fn(), vi.fn(), { viewCache: emptyChatViewCache("workspace-a") });
    await openHome();
    await screen.findByText("Seen before");
    await userEvent.click(screen.getByTestId("chats-feed-back"));
    await waitFor(() => expect(screen.queryByTestId("chats-personal-feed")).toBeNull());

    await openHome();
    expect(screen.getByText("Seen before")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    await act(async () => {
      reopened.resolve({
        items: [post("Posted since", "message-2", NOW + 1), post("Seen before", "message-1", NOW)],
      });
      await reopened.promise;
    });
    expect(screen.getByText("Posted since")).toBeTruthy();
    expect(screen.getByText("Seen before")).toBeTruthy();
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

  it("reads nothing for Home while the account changes, and reads once it settles", async () => {
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [post("First account's post", "message-1", NOW)] })
      .mockResolvedValueOnce({ items: [post("Second account's post", "message-2", NOW)] });
    renderView();
    await openHome();
    await screen.findByText("First account's post");
    bridgeMock.listChatChannelShares.mockResolvedValue(shareListing({ sessionKey: null }));

    act(() => emitCloudSessionChanged("session-b"));
    act(() => emitWorkspaceActivity());
    await waitFor(() => expect(bridgeMock.listChatChannelShares).toHaveBeenCalledTimes(2));
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await userEvent.click(screen.getByTestId("chats-feed-back"));
    await openHome();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(1);

    bridgeMock.listChatChannelShares.mockResolvedValue(shareListing({ sessionKey: "session-b" }));
    act(() => emitCloudSessionChanged("session-b", "ready"));
    await screen.findByText("Second account's post");
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(2);
  });

  it("clears Home at Disconnect and reads it again from its one ready", async () => {
    bridgeMock.listPersonalChatFeed
      .mockResolvedValueOnce({ items: [post("Account post", "message-1", NOW)] })
      .mockResolvedValueOnce({ items: [post("This computer's post", "message-2", NOW)] });
    renderView();
    await openHome();
    await screen.findByText("Account post");
    bridgeMock.listChatChannelShares.mockResolvedValue(shareListing({ sessionKey: null }));

    act(() => emitCloudSessionChanged(null, "ready"));
    expect(screen.queryByText("Account post")).toBeNull();
    expect(await screen.findByText("This computer's post")).toBeTruthy();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("keeps Home's rows through the same account's sign-in, reads nothing during it, and reads once it settles", async () => {
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [post("A post", "message-1", NOW)],
    });
    renderView();
    await openHome();
    await screen.findByText("A post");

    act(() => emitCloudSessionChanged("session-a"));
    act(() => emitWorkspaceActivity());
    expect(screen.getByText("A post")).toBeTruthy();
    expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(1);
    act(() => emitCloudSessionChanged("session-a", "ready"));
    await waitFor(() => expect(bridgeMock.listPersonalChatFeed).toHaveBeenCalledTimes(2));
    expect(screen.getByText("A post")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
