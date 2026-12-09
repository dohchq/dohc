import "../../testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { bridgeMock, emitCloudSessionChanged, renderView } from "./ChatsView.testHarness";
import { DirectConversationView } from "./DirectMessages";
import { chatTabPath } from "./workbenchState";
import { directStore } from "./directConversations";
import { initWindowFocus } from "../windowFocus";
import { DIRECT_START_INACTIVE_MESSAGE } from "../../ipc/errorWords";

// Direct messages live on the account's server, so every workspace lists the
// same People. Each conversation is between two people. Nothing is kept on
// this computer: while the server is away, the views say so with Try again.

const VIEWER = "me";
// Main gives each list a scope for its account and server. The window only passes it back.
const SCOPE = "a".repeat(64);

function directStoreViewer(): string | null {
  const state = directStore().snapshot();
  return state.status === "ready" ? state.viewerId : null;
}
const sam = { personId: "sam", name: "Sam Rivera", blocked: false };
const ana = { personId: "ana", name: "Ana Diaz", blocked: false };

function sent(seq: number, authorId: string, body: string): DirectMessage {
  return {
    seq,
    messageId: `message-${seq}`,
    authorId,
    authorName: authorId === VIEWER ? null : authorId === "sam" ? sam.name : ana.name,
    body,
    createdAtMs: 1_000 + seq,
  };
}

function conversation(overrides: Partial<DirectConversation> = {}): DirectConversation {
  return {
    conversationId: "conversation-sam",
    person: sam,
    last: sent(2, "sam", "See you at nine"),
    unread: 0,
    ...overrides,
  };
}

function signedIn(conversations: DirectConversation[]) {
  bridgeMock.directConversations.mockResolvedValue({
    available: true,
    viewerId: VIEWER,
    scope: SCOPE,
    conversations,
  });
}

function history(messages: DirectMessage[], conversationId = "conversation-sam") {
  bridgeMock.directHistory.mockResolvedValue({ conversationId, messages, more: false });
}

const UNREACHABLE = (channel: string) =>
  new Error(
    `Error invoking remote method 'desktop:${channel}': DirectMessageError [direct-retry]: dohc could not reach your server. Check your connection.`,
  );

function members(
  people: Array<{
    memberId: string;
    name: string | null;
    state?: "active" | "invited" | "removed";
  }>,
) {
  bridgeMock.workspaceMembers.mockResolvedValue({
    status: "ready",
    view: {
      workspaceId: "workspace-a",
      workspaceName: "Work",
      viewer: { memberId: VIEWER, role: "owner" },
      memberLevel: "edit",
      inviteLink: null,
      groupRules: null,
      people: [
        {
          memberId: VIEWER,
          role: "owner",
          state: "active",
          name: "Me",
          paletteSlot: 0,
          email: "me@example.com",
          invitedAtMs: null,
          joinedAtMs: 1,
          removedAtMs: null,
        },
        ...people.map((person) => ({
          memberId: person.memberId,
          role: "member" as const,
          state: person.state ?? "active",
          name: person.name,
          paletteSlot: 0,
          email: `${person.memberId}@example.com`,
          invitedAtMs: null,
          joinedAtMs: 1,
          removedAtMs: null,
        })),
      ],
    },
  });
}

// Main's focus events for this window, on the bridge the direct store already holds.
function windowFocus(): (focused: boolean) => void {
  let tell: (event: { focused: boolean }) => void = () => {};
  window.dohcDesktop!.onWindowFocused = (listener) => {
    tell = listener;
    return () => undefined;
  };
  initWindowFocus();
  return (focused) => act(() => tell({ focused }));
}

async function openSam() {
  fireEvent.click(await screen.findByTestId("chats-dm-item"));
  return screen.findByTestId("chats-dm-view");
}

describe("ChatsView direct messages", () => {
  beforeEach(() => {
    bridgeMock.directMarkRead.mockResolvedValue(undefined);
    windowFocus()(true);
  });

  it("opens a live direct message beside a file without workspace chat reads or reference chips", async () => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    const initialNav = { level: "direct" as const, conversationId: "conversation-sam" };
    const pane = renderView(vi.fn(), vi.fn(), {
      variant: "panel",
      sidePane: true,
      initialNav,
      currentTabReference: { path: "docs/plan.md", label: "Plan" },
    });
    const view = await screen.findByTestId("chats-dm-view");
    expect(view.dataset.variant).toBe("panel");
    expect(await within(view).findByText("See you at nine")).toBeTruthy();
    const composer = await within(view).findByTestId("chats-dm-composer");
    expect(screen.queryByTestId("chats-view")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reference Plan" })).toBeNull();
    expect(bridgeMock.listChatChannels).not.toHaveBeenCalled();

    fireEvent.change(composer, { target: { value: "Unsent direct message" } });
    pane.unmount();
    renderView(vi.fn(), vi.fn(), { variant: "page", initialNav });
    expect(((await screen.findByTestId("chats-dm-composer")) as HTMLTextAreaElement).value).toBe(
      "Unsent direct message",
    );
    expect(bridgeMock.directSend).not.toHaveBeenCalled();
  });

  it("hides People while signed out of the server", async () => {
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await screen.findByTestId("chats-view");
    await waitFor(() => expect(bridgeMock.directConversations).toHaveBeenCalled());
    expect(screen.queryByTestId("chats-dms-section")).toBeNull();
  });

  it("puts one muted line under an empty People, with New message only in its header", async () => {
    signedIn([]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    expect((await screen.findByTestId("chats-dms-empty")).textContent).toBe(
      "No direct messages yet.",
    );
    expect(screen.getAllByRole("button", { name: "New message" })).toHaveLength(1);
  });

  it("offers no New message once the membership ended, and keeps the conversations and their composer", async () => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), {
      variant: "panel",
      joinedWorkspace: { createsGroups: false, ended: true },
    });
    const row = await screen.findByTestId("chats-dm-item");
    expect(screen.queryByTestId("chats-new-dm-action")).toBeNull();
    fireEvent.click(row);
    expect(await screen.findByTestId("chats-dm-composer")).toBeTruthy();
  });

  it("keeps toasts above the blocked line, so Unblock stays in reach", async () => {
    signedIn([conversation({ person: { ...sam, blocked: true } })]);
    history([sent(2, "sam", "See you at nine")]);
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      return this.getAttribute("data-testid") === "chats-dm-blocked-line"
        ? new DOMRect(0, window.innerHeight - 40, 600, 40)
        : new DOMRect();
    });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct", conversationId: "conversation-sam" },
    });
    await screen.findByTestId("chats-dm-blocked-line");
    expect(document.documentElement.style.getPropertyValue("--dohc-composer-room")).toBe("40px");
    rect.mockRestore();
  });

  it("lists each conversation by the other person's name, with unread, preview, and blocked marks, and no email, and shows a blocked person's unread nowhere", async () => {
    signedIn([
      conversation({ unread: 2 }),
      conversation({
        conversationId: "conversation-ana",
        person: ana,
        last: sent(5, "ana", "Booked the table"),
        unread: 0,
      }),
      conversation({
        conversationId: "conversation-lee",
        person: { personId: "lee", name: null, blocked: true },
        last: sent(1, VIEWER, "Hi"),
        unread: 3,
      }),
    ]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const rows = await screen.findAllByTestId("chats-dm-item");
    expect(rows.map((row) => within(row).getByTestId("chats-dm-name").textContent)).toEqual([
      "Sam Rivera",
      "Ana Diaz",
      "Someone",
    ]);
    // Only the unread row shows its last message and a count.
    expect(within(rows[0]!).getByTestId("chats-dm-unread").textContent).toBe("2");
    expect(rows[0]!.textContent).toContain("See you at nine");
    expect(rows[1]!.textContent).not.toContain("Booked the table");
    expect(within(rows[1]!).queryByTestId("chats-dm-unread")).toBeNull();
    expect(rows[2]!.dataset.blocked).toBe("true");
    expect(within(rows[2]!).getByTestId("chats-dm-blocked")).toBeTruthy();
    expect(screen.getByTestId("chats-dms-section").textContent).not.toContain("@");
    expect(within(rows[0]!).getByTestId("chats-dm-name").className).toContain("font-semibold");
    expect(within(rows[2]!).getByTestId("chats-dm-name").className).not.toContain("font-semibold");
    expect(within(rows[2]!).queryByTestId("chats-dm-unread")).toBeNull();
    expect(rows[2]!.textContent).not.toContain("Hi");
    fireEvent.contextMenu(rows[2]!, { clientX: 40, clientY: 60 });
    expect(await screen.findByTestId("chat-row-menu-mark-read")).toBeTruthy();
    expect(screen.getByTestId("chat-row-menu-unblock")).toBeTruthy();
  });

  it("reads the list again when the server says something changed, and when the session settles", async () => {
    let changed: () => void = () => {};
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      changed = listener;
      return () => undefined;
    });
    signedIn([conversation()]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await screen.findByTestId("chats-dm-item");
    signedIn([conversation({ unread: 1, last: sent(3, "sam", "Running late") })]);
    act(() => changed());
    expect((await screen.findByTestId("chats-dm-unread")).textContent).toBe("1");

    signedIn([conversation({ unread: 4, last: sent(6, "sam", "Here now") })]);
    act(() => emitCloudSessionChanged("session-a", "ready"));
    await waitFor(() => expect(screen.getByTestId("chats-dm-unread").textContent).toBe("4"));
  });

  it("says when the list can't be read, as a notice with Try again", async () => {
    bridgeMock.directConversations.mockRejectedValue(new Error("relay unreachable"));
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    const retry = await screen.findByTestId("chats-dms-retry");
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const [, , tryAgain, , options] = onError.mock.calls.at(-1)!;
    expect(options).toEqual({ identity: expect.stringContaining("direct") });
    signedIn([conversation()]);
    act(() => (tryAgain as () => void)());
    expect(await screen.findByTestId("chats-dm-item")).toBeTruthy();
    expect(retry.isConnected).toBe(false);
  });

  it("files no list notice while the title bar names the server, and files it once the title bar stops", async () => {
    bridgeMock.directConversations.mockRejectedValue(UNREACHABLE("direct-conversations"));
    const onError = vi.fn();
    const onClearError = vi.fn();
    const listReports = () =>
      onError.mock.calls.filter(
        (call) => (call[4] as { identity?: string } | undefined)?.identity === "direct-list",
      );
    const view = renderView(vi.fn(), onError, {
      variant: "panel",
      onClearError,
      serverNamed: true,
    });
    // The People section still says so in place, with Try again.
    await screen.findByTestId("chats-dms-retry");
    expect(listReports()).toEqual([]);
    await waitFor(() => expect(onClearError).toHaveBeenCalledWith("direct-list"));

    view.rerender({ variant: "panel", onClearError, serverNamed: false });
    await waitFor(() => expect(listReports()).toHaveLength(1));
    onClearError.mockClear();
    view.rerender({ variant: "panel", onClearError, serverNamed: true });
    await waitFor(() => expect(onClearError).toHaveBeenCalledWith("direct-list"));
    expect(listReports()).toHaveLength(1);
  });

  it("files no members notice in New message while the title bar names the server, and files it once the title bar stops", async () => {
    signedIn([]);
    bridgeMock.workspaceMembers.mockRejectedValue(UNREACHABLE("workspace-members"));
    const onError = vi.fn();
    const onClearError = vi.fn();
    const memberReports = () =>
      onError.mock.calls.filter(
        (call) =>
          (call[4] as { identity?: string } | undefined)?.identity === "direct-members:workspace-a",
      );
    const view = renderView(vi.fn(), onError, {
      variant: "panel",
      onClearError,
      serverNamed: true,
      initialNav: { level: "direct-new" },
    });
    // New message still says so in place, with Try again.
    await screen.findByTestId("chats-dm-new-retry");
    expect(memberReports()).toEqual([]);
    await waitFor(() => expect(onClearError).toHaveBeenCalledWith("direct-members:workspace-a"));

    view.rerender({
      variant: "panel",
      onClearError,
      serverNamed: false,
      initialNav: { level: "direct-new" },
    });
    await waitFor(() => expect(memberReports()).toHaveLength(1));
  });

  it("shows a conversation opened while the server is away as failed, with Try again that reads it once the server answers", async () => {
    bridgeMock.directConversations.mockRejectedValue(UNREACHABLE("direct-conversations"));
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct", conversationId: "conversation-sam" },
    });
    const failed = await screen.findByTestId("chats-dm-history-retry");
    expect(failed.textContent).toContain("dohc could not reach your server.");
    expect(screen.queryByTestId("chats-dm-composer")).toBeNull();
    expect(bridgeMock.directHistory).not.toHaveBeenCalled();

    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByTestId("chats-dm-message")).toHaveLength(1));
    expect(await screen.findByTestId("chats-dm-composer")).toBeTruthy();
  });

  it("heads a conversation with the name saved with its tab while the server is away, and the server's name once it answers", async () => {
    bridgeMock.directConversations.mockRejectedValue(UNREACHABLE("direct-conversations"));
    const savedDirectName = (conversationId: string) =>
      conversationId === "conversation-sam" ? "Sam" : undefined;
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      savedDirectName,
      initialNav: { level: "direct", conversationId: "conversation-sam" },
    });
    const failed = await screen.findByTestId("chats-dm-history-retry");
    expect(screen.getByTestId("chats-dm-title").textContent).toBe("Sam");

    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(screen.getByTestId("chats-dm-title").textContent).toBe("Sam Rivera"),
    );
  });

  it("shows a history read that fails with Try again", async () => {
    signedIn([conversation()]);
    bridgeMock.directHistory.mockRejectedValueOnce(UNREACHABLE("direct-history"));
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    await openSam();
    const failed = await screen.findByTestId("chats-dm-history-retry");
    expect(failed.textContent).toContain("dohc could not reach your server.");
    history([sent(2, "sam", "See you at nine")]);
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByTestId("chats-dm-message")).toHaveLength(1));
  });

  it("opens a conversation with its messages and marks it read once the newest is in view", async () => {
    signedIn([conversation({ unread: 1 })]);
    history([sent(1, VIEWER, "Dinner Friday?"), sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    expect(within(view).getByTestId("chats-dm-title").textContent).toBe("Sam Rivera");
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
    expect(bridgeMock.directHistory).toHaveBeenCalledWith({
      viewerId: VIEWER,
      scope: SCOPE,
      conversationId: "conversation-sam",
    });
    await waitFor(() =>
      expect(bridgeMock.directMarkRead).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        seq: 2,
      }),
    );
    expect(screen.queryByTestId("chats-dm-unread")).toBeNull();
    // No one else is in a conversation of two, so its composer offers no Mention.
    expect(within(view).queryByRole("button", { name: "Mention" })).toBeNull();
  });

  it("offers Jump to latest while scrolled up, and only over the conversation's messages", async () => {
    // jsdom has no layout: every element reports this much history, scrolled this far.
    let scrollTop = 0;
    const metrics = { scrollHeight: 1_000, clientHeight: 200 };
    const restore = ["scrollHeight", "clientHeight", "scrollTop"].map((key) => {
      const before = Object.getOwnPropertyDescriptor(Element.prototype, key);
      Object.defineProperty(Element.prototype, key, {
        configurable: true,
        get: () => (key === "scrollTop" ? scrollTop : metrics[key as keyof typeof metrics]),
        set() {},
      });
      return () => before && Object.defineProperty(Element.prototype, key, before);
    });
    try {
      let changed: () => void = () => {};
      bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
        changed = listener;
        return () => undefined;
      });
      signedIn([conversation()]);
      history([sent(1, VIEWER, "Dinner Friday?"), sent(2, "sam", "See you at nine")]);
      renderView(vi.fn(), vi.fn(), { variant: "panel" });
      const view = await openSam();
      const scrollTo = async (top: number) => {
        scrollTop = top;
        // Scroll events don't bubble: tell the message's scroller and the rows around it.
        await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        const row = within(view).getAllByTestId("chats-dm-message")[0]!;
        act(() => {
          for (let node: Element | null = row; node && node !== view; node = node.parentElement) {
            node.dispatchEvent(new Event("scroll"));
          }
        });
      };
      await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
      await scrollTo(800);
      expect(within(view).queryByTestId("chats-dm-scroll-to-end")).toBeNull();
      await scrollTo(100);
      expect(within(view).getByRole("button", { name: "Jump to latest" })).toBeTruthy();
      await scrollTo(800);
      expect(within(view).queryByTestId("chats-dm-scroll-to-end")).toBeNull();
      await scrollTo(100);
      expect(within(view).getByTestId("chats-dm-scroll-to-end")).toBeTruthy();

      // Signed out, the conversation shows no messages, so nothing to jump through.
      bridgeMock.directConversations.mockResolvedValue({ available: false });
      act(() => changed());
      await waitFor(() =>
        expect(within(view).queryAllByTestId("chats-dm-message")).toHaveLength(0),
      );
      expect(within(view).queryByTestId("chats-dm-scroll-to-end")).toBeNull();

      // Back again, the messages' scroller is new, and scrolling it up still offers the button.
      signedIn([conversation()]);
      act(() => changed());
      await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
      await scrollTo(100);
      expect(within(view).getByTestId("chats-dm-scroll-to-end")).toBeTruthy();
    } finally {
      for (const undo of restore) undo();
    }
  });

  it("marks nothing read while the window is in the background, and marks it once the window has focus", async () => {
    const focus = windowFocus();
    focus(false);
    signedIn([conversation({ unread: 1 })]);
    history([sent(1, VIEWER, "Dinner Friday?"), sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
    // The list mounts its scroller after a frame; give it that frame.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(bridgeMock.directMarkRead).not.toHaveBeenCalled();
    focus(true);
    await waitFor(() =>
      expect(bridgeMock.directMarkRead).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        seq: 2,
      }),
    );
  });

  it("drops a list read for the account signed in before, even on the first session event", async () => {
    let resolveBefore: (value: unknown) => void = () => {};
    bridgeMock.directConversations.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveBefore = resolve;
      }),
    );
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await waitFor(() => expect(bridgeMock.directConversations).toHaveBeenCalled());
    act(() => emitCloudSessionChanged("session-b", "changing"));
    await act(async () =>
      resolveBefore({
        available: true,
        viewerId: VIEWER,
        scope: SCOPE,
        conversations: [conversation()],
      }),
    );
    expect(screen.queryByTestId("chats-dm-item")).toBeNull();
    signedIn([
      conversation({ conversationId: "conversation-ana", person: ana, last: sent(4, "ana", "Hi") }),
    ]);
    act(() => emitCloudSessionChanged("session-b", "ready"));
    const row = await screen.findByTestId("chats-dm-item");
    expect(within(row).getByTestId("chats-dm-name").textContent).toBe("Ana Diaz");
  });

  it("marks read only through the newest message on screen", async () => {
    signedIn([conversation({ unread: 1, last: sent(3, "sam", "Running late") })]);
    bridgeMock.directHistory
      .mockResolvedValueOnce({
        conversationId: "conversation-sam",
        messages: [sent(2, "sam", "See you at nine")],
        more: false,
      })
      .mockReturnValue(new Promise(() => {}));
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();
    await waitFor(() =>
      expect(bridgeMock.directMarkRead).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        seq: 2,
      }),
    );
    expect(bridgeMock.directMarkRead).not.toHaveBeenCalledWith(expect.objectContaining({ seq: 3 }));
  });

  it("shows the newest page when a send skips past more than a page of messages, with the earlier ones still there to show", async () => {
    const user = userEvent.setup();
    let changed: () => void = () => {};
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      changed = listener;
      return () => undefined;
    });
    signedIn([conversation({ last: sent(1, VIEWER, "Dinner Friday?"), unread: 0 })]);
    // Sam sent 200 messages before this send's answer came back. A page holds 200.
    const sams = Array.from({ length: 200 }, (_, index) => sent(index + 2, "sam", `Sam ${index}`));
    let newest = 0;
    bridgeMock.directHistory.mockImplementation(async (input: { before?: number }) => {
      if (input.before !== undefined)
        return {
          conversationId: "conversation-sam",
          messages: [sent(1, VIEWER, "Dinner Friday?"), sams[0]!],
          more: false,
        };
      newest += 1;
      return newest === 1
        ? {
            conversationId: "conversation-sam",
            messages: [sent(1, VIEWER, "Dinner Friday?")],
            more: false,
          }
        : {
            conversationId: "conversation-sam",
            messages: [...sams.slice(1), sent(202, VIEWER, "On my way")],
            more: true,
          };
    });
    bridgeMock.directSend.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 202 });
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(1));
    await user.type(await screen.findByTestId("chats-dm-composer"), "On my way{Enter}");
    await waitFor(() => expect(bridgeMock.directSend).toHaveBeenCalledTimes(1));
    signedIn([conversation({ last: sent(202, VIEWER, "On my way"), unread: 200 })]);
    act(() => changed());
    // The newest page can't join what showed, so it shows on its own and the read mark moves to its end.
    await waitFor(() =>
      expect(bridgeMock.directMarkRead).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        seq: 202,
      }),
    );
    expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(200);
    await user.click(within(view).getByTestId("chats-dm-older"));
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(202));
    expect(bridgeMock.directHistory).toHaveBeenLastCalledWith({
      viewerId: VIEWER,
      scope: SCOPE,
      conversationId: "conversation-sam",
      before: 3,
    });
  });

  it("keeps reading the newest page when Show earlier messages loads while it is still reading", async () => {
    const user = userEvent.setup();
    signedIn([conversation({ last: sent(3, "sam", "Sam 3"), unread: 0 })]);
    let reread: (page: unknown) => void = () => {};
    let newest = 0;
    bridgeMock.directHistory.mockImplementation((input: { before?: number }) => {
      if (input.before !== undefined)
        return Promise.resolve({
          conversationId: "conversation-sam",
          messages: [sent(1, VIEWER, "Dinner Friday?")],
          more: false,
        });
      newest += 1;
      if (newest === 1)
        return Promise.resolve({
          conversationId: "conversation-sam",
          messages: [sent(2, "sam", "Sam 2"), sent(3, "sam", "Sam 3")],
          more: true,
        });
      return new Promise((resolve) => {
        reread = resolve;
      });
    });
    // Sam's message took seq 4 on the server before this send's answer came back.
    bridgeMock.directSend.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 5 });
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
    await user.type(await screen.findByTestId("chats-dm-composer"), "On my way{Enter}");
    // The send skipped seq 4, so the view reads the newest page again.
    await waitFor(() => expect(newest).toBe(2));
    await user.click(within(view).getByTestId("chats-dm-older"));
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(4));
    act(() =>
      reread({
        conversationId: "conversation-sam",
        messages: [
          sent(2, "sam", "Sam 2"),
          sent(3, "sam", "Sam 3"),
          sent(4, "sam", "Sam 4"),
          sent(5, VIEWER, "On my way"),
        ],
        more: true,
      }),
    );
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(5));
    expect(within(view).getByText("Sam 4")).toBeTruthy();
  });

  it("reads the history again when a send skips past the other person's message, and marks nothing read past the gap", async () => {
    const user = userEvent.setup();
    let changed: () => void = () => {};
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      changed = listener;
      return () => undefined;
    });
    signedIn([conversation({ last: sent(1, VIEWER, "Dinner Friday?"), unread: 0 })]);
    let reread: (page: unknown) => void = () => {};
    // Every later read answers once Sam's message is in, whichever read the view keeps.
    bridgeMock.directHistory
      .mockResolvedValueOnce({
        conversationId: "conversation-sam",
        messages: [sent(1, VIEWER, "Dinner Friday?")],
        more: false,
      })
      .mockReturnValue(
        new Promise((resolve) => {
          reread = resolve;
        }),
      );
    // Sam's message took seq 2 on the server before this send's answer came back.
    bridgeMock.directSend.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 3 });
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(1));
    await user.type(await screen.findByTestId("chats-dm-composer"), "On my way{Enter}");
    await waitFor(() => expect(bridgeMock.directSend).toHaveBeenCalledTimes(1));
    signedIn([conversation({ last: sent(3, VIEWER, "On my way"), unread: 1 })]);
    act(() => changed());
    await waitFor(() =>
      expect(bridgeMock.directHistory.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    // Sam's message is not on screen yet, so nothing past it is marked read.
    expect(bridgeMock.directMarkRead).not.toHaveBeenCalledWith(expect.objectContaining({ seq: 3 }));
    await act(async () =>
      reread({
        conversationId: "conversation-sam",
        messages: [
          sent(1, VIEWER, "Dinner Friday?"),
          sent(2, "sam", "Booked for eight"),
          sent(3, VIEWER, "On my way"),
        ],
        more: false,
      }),
    );
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(3));
    expect(within(view).getAllByTestId("chats-dm-message")[1]!.textContent).toContain(
      "Booked for eight",
    );
    await waitFor(() =>
      expect(bridgeMock.directMarkRead).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        seq: 3,
      }),
    );
  });

  it("names the account that wrote a message when Try again outlives a change of account, so main refuses it", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    bridgeMock.directSend.mockRejectedValueOnce(new Error("relay unreachable"));
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    await openSam();
    await user.type(
      await screen.findByTestId("chats-dm-composer"),
      "From the first account{Enter}",
    );
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const [, , tryAgain] = onError.mock.calls.at(-1)!;
    bridgeMock.directConversations.mockResolvedValue({
      available: true,
      viewerId: "someone-else",
      scope: "b".repeat(64),
      conversations: [],
    });
    act(() => emitCloudSessionChanged("session-other", "ready"));
    await act(async () => (tryAgain as () => void)());
    expect(
      bridgeMock.directSend.mock.calls.map(([input]) => [input.viewerId, input.scope]),
    ).toEqual([
      [VIEWER, SCOPE],
      [VIEWER, SCOPE],
    ]);
  });

  it("closes the New message tab once its conversation opens in a tab of its own", async () => {
    signedIn([conversation()]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: "conversation-sam", person: sam });
    const onOpenInTab = vi.fn();
    const onCloseTab = vi.fn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      editorTabPath: chatTabPath({ kind: "new" }),
      onOpenInTab,
      onCloseTab,
      initialNav: { level: "direct-new", memberId: "sam" },
    });
    await waitFor(() =>
      expect(onOpenInTab).toHaveBeenCalledWith(
        expect.objectContaining({ level: "direct", conversationId: "conversation-sam" }),
      ),
    );
    expect(onCloseTab).toHaveBeenCalledOnce();
    // The conversation opens before New message's tab closes, so a group holding only New message keeps it.
    expect(onOpenInTab.mock.invocationCallOrder[0]).toBeLessThan(
      onCloseTab.mock.invocationCallOrder[0]!,
    );
  });

  it("files no notice when a conversation can't be read because nobody is signed in", async () => {
    // The session ended between reading the list and reading the conversation.
    bridgeMock.directConversations
      .mockResolvedValueOnce({
        available: true,
        viewerId: VIEWER,
        scope: SCOPE,
        conversations: [conversation()],
      })
      .mockResolvedValue({ available: false });
    bridgeMock.directHistory.mockRejectedValue(
      new Error(
        "Error invoking remote method 'desktop:direct-history': DirectMessageError [direct-signed-out]: Sign in to your server to send direct messages.",
      ),
    );
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    await openSam();
    await screen.findByTestId("chats-dm-signed-out");
    expect(onError).not.toHaveBeenCalled();
  });

  it("hides the other person's name on a conversation after signing out", async () => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() =>
      expect(within(view).getByTestId("chats-dm-title").textContent).toBe("Sam Rivera"),
    );
    bridgeMock.directConversations.mockResolvedValue({ available: false });
    act(() => emitCloudSessionChanged("session-signed-out", "ready"));
    await screen.findByTestId("chats-dm-signed-out");
    expect(screen.getByTestId("chats-dm-title").textContent).toBe("Direct message");
  });

  it("clears an open conversation when the account changes", async () => {
    signedIn([conversation()]);
    history([sent(1, VIEWER, "Dinner Friday?"), sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
    bridgeMock.directConversations.mockReturnValue(new Promise(() => {}));
    bridgeMock.directHistory.mockReturnValue(new Promise(() => {}));
    act(() => emitCloudSessionChanged("session-other", "ready"));
    expect(screen.queryAllByTestId("chats-dm-message")).toHaveLength(0);
  });

  it("opens a conversation again with what it showed while the newest page reads, but not after the account changes", async () => {
    signedIn([conversation()]);
    history([sent(1, VIEWER, "Dinner Friday?"), sent(2, "sam", "See you at nine")]);
    const first = renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const view = await openSam();
    await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(2));
    first.unmount();

    bridgeMock.directHistory.mockReturnValue(new Promise(() => {}));
    const second = renderView(vi.fn(), vi.fn(), { variant: "panel" });
    const again = await openSam();
    expect(within(again).getAllByTestId("chats-dm-message")).toHaveLength(2);
    expect(screen.queryByTestId("chats-dm-loading")).toBeNull();
    second.unmount();

    act(() => emitCloudSessionChanged("session-other", "ready"));
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();
    expect(await screen.findByTestId("chats-dm-loading")).toBeTruthy();
    expect(screen.queryAllByTestId("chats-dm-message")).toHaveLength(0);
  });

  it("clears New message's pick and words when the account changes", async () => {
    const user = userEvent.setup();
    signedIn([]);
    members([
      { memberId: "sam", name: "Sam Rivera" },
      { memberId: "ana", name: "Ana Diaz" },
    ]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: null, person: ana });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct-new", memberId: "ana" },
    });
    await waitFor(() => expect(screen.getAllByTestId("chats-dm-new-pick")).toHaveLength(1));
    await user.type(screen.getByTestId("chats-dm-new-composer"), "Written as the first account");
    act(() => emitCloudSessionChanged("session-other", "ready"));
    await waitFor(() =>
      expect((screen.getByTestId("chats-dm-new-composer") as HTMLTextAreaElement).value).toBe(""),
    );
    expect(screen.queryAllByTestId("chats-dm-new-pick")).toHaveLength(0);
  });

  it.each([
    ["direct-final", false],
    ["direct-retry", true],
  ] as const)(
    "reports a %s send failure with Try again only where it can help",
    async (code, offered) => {
      const user = userEvent.setup();
      signedIn([conversation()]);
      history([sent(2, "sam", "See you at nine")]);
      bridgeMock.directSend.mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'desktop:direct-send': DirectMessageError [${code}]: You can't message this person.`,
        ),
      );
      const onError = vi.fn();
      renderView(vi.fn(), onError, { variant: "panel" });
      await openSam();
      await user.type(await screen.findByTestId("chats-dm-composer"), "Still on?{Enter}");
      await waitFor(() => expect(onError).toHaveBeenCalled());
      expect(typeof onError.mock.calls.at(-1)![2]).toBe(offered ? "function" : "undefined");
    },
  );

  it("files one notice for one outage: a send that fails as the list's read did takes that notice's place", async () => {
    let changed: () => void = () => {};
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      changed = listener;
      return () => undefined;
    });
    const user = userEvent.setup();
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    const onError = vi.fn();
    const onClearError = vi.fn();
    const listReports = () =>
      onError.mock.calls.filter(
        (call) => (call[4] as { identity?: string } | undefined)?.identity === "direct-list",
      );
    renderView(vi.fn(), onError, { variant: "panel", onClearError });
    await openSam();
    // The list's read fails first and files its notice.
    bridgeMock.directConversations.mockRejectedValue(UNREACHABLE("direct-conversations"));
    await act(async () => changed());
    await waitFor(() => expect(listReports()).toHaveLength(1));
    // The send fails the same way. Its notice keeps the words and says the rest.
    onClearError.mockClear();
    bridgeMock.directSend.mockRejectedValueOnce(UNREACHABLE("direct-send"));
    await user.type(await screen.findByTestId("chats-dm-composer"), "On my way{Enter}");
    await waitFor(() => expect(onClearError).toHaveBeenCalledWith("direct-list"));
    expect(onError.mock.calls.at(-1)![4]).toMatchObject({
      title: "Your message to Sam Rivera wasn't sent",
    });
    // While the message stays unsent, a list read that fails again files nothing.
    signedIn([conversation()]);
    await act(async () => changed());
    bridgeMock.directConversations.mockRejectedValue(UNREACHABLE("direct-conversations"));
    await act(async () => changed());
    expect(listReports()).toHaveLength(1);
  });

  it("names every message from your account You, the ones the server named and the one just sent", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    history([{ ...sent(1, VIEWER, "Hi Sam"), authorName: "Ana" }, sent(2, "sam", "Hi Ana")]);
    bridgeMock.directSend.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 3 });
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();
    await user.type(await screen.findByTestId("chats-dm-composer"), "On my way{Enter}");
    await waitFor(() => expect(screen.getAllByTestId("chats-dm-message")).toHaveLength(3));
    const [first, , last] = screen.getAllByTestId("chats-dm-message").map((row) => row.textContent);
    expect(first).toContain("You");
    expect(first).not.toContain("Ana");
    expect(last).toContain("You");
  });

  it("keeps the words of a send that failed, and Try again resends them with the same message id", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    bridgeMock.directSend.mockRejectedValueOnce(UNREACHABLE("direct-send"));
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    await openSam();
    const composer = (await screen.findByTestId("chats-dm-composer")) as HTMLTextAreaElement;
    expect(composer.placeholder).toBe("Message Sam Rivera");
    await user.type(composer, "On my way{Enter}");
    await waitFor(() => expect(onError).toHaveBeenCalled());
    // The notice says whose message failed, since the history shows nothing for it.
    expect(onError.mock.calls.at(-1)![4]).toMatchObject({
      title: "Your message to Sam Rivera wasn't sent",
    });
    const first = bridgeMock.directSend.mock.calls[0]![0] as {
      conversationId: string;
      messageId: string;
      body: string;
    };
    expect(first).toMatchObject({
      viewerId: VIEWER,
      scope: SCOPE,
      conversationId: "conversation-sam",
      body: "On my way",
    });
    // The words stay, and so does the composer, so nothing typed is lost.
    expect(composer.value).toBe("On my way");
    expect(screen.getByTestId("chats-dm-composer")).toBe(composer);

    bridgeMock.directSend.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 3 });
    const [, , tryAgain] = onError.mock.calls.at(-1)!;
    await act(async () => (tryAgain as () => void)());
    expect(bridgeMock.directSend).toHaveBeenCalledTimes(2);
    expect(bridgeMock.directSend.mock.calls[1]![0]).toEqual(first);
    await waitFor(() => expect(composer.value).toBe(""));
    expect(screen.getAllByTestId("chats-dm-message").at(-1)!.textContent).toContain("On my way");

    // Sending the same words again after they went is a new message.
    bridgeMock.directSend.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 4 });
    await user.type(composer, "On my way{Enter}");
    await waitFor(() => expect(bridgeMock.directSend).toHaveBeenCalledTimes(3));
    expect((bridgeMock.directSend.mock.calls[2]![0] as { messageId: string }).messageId).not.toBe(
      first.messageId,
    );
  });

  it("blocks from the row menu and unblocks from the conversation", async () => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    bridgeMock.directBlock.mockResolvedValue(undefined);
    const onNotice = vi.fn();
    renderView(vi.fn(), vi.fn(), { variant: "panel", onNotice });
    fireEvent.contextMenu(await screen.findByTestId("chats-dm-item"), { clientX: 40, clientY: 60 });
    // The server lists the block once it holds it.
    signedIn([conversation({ person: { ...sam, blocked: true } })]);
    fireEvent.click(await screen.findByTestId("chat-row-menu-block"));
    await waitFor(() =>
      expect(bridgeMock.directBlock).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        blocked: true,
      }),
    );
    await waitFor(() => expect(screen.getByTestId("chats-dm-item").dataset.blocked).toBe("true"));
    await openSam();
    const line = await screen.findByTestId("chats-dm-blocked-line");
    expect(line.textContent).toContain("You blocked Sam Rivera. They can't message you.");
    expect(screen.queryByTestId("chats-dm-composer")).toBeNull();
    // The line shows the block where it happened, so no notice repeats it.
    expect(onNotice).not.toHaveBeenCalled();
    signedIn([conversation()]);
    fireEvent.click(within(line).getByTestId("chats-dm-blocked-line-action"));
    await waitFor(() =>
      expect(bridgeMock.directBlock).toHaveBeenLastCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        blocked: false,
      }),
    );
    expect(await screen.findByTestId("chats-dm-composer")).toBeTruthy();
  });

  it("offers Block and Unblock for the other person from the conversation's options", async () => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    bridgeMock.directBlock.mockResolvedValue(undefined);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();
    fireEvent.click(await screen.findByTestId("chats-dm-options"));
    signedIn([conversation({ person: { ...sam, blocked: true } })]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Block Sam Rivera" }));
    await waitFor(() =>
      expect(bridgeMock.directBlock).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        blocked: true,
      }),
    );
    fireEvent.click(await screen.findByTestId("chats-dm-options"));
    expect(await screen.findByRole("menuitem", { name: "Unblock Sam Rivera" })).toBeTruthy();
  });

  it("names the account that asked for a block when Try again outlives a change of account, so main refuses it", async () => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    bridgeMock.directBlock.mockRejectedValueOnce(new Error("relay unreachable"));
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    await openSam();
    fireEvent.click(await screen.findByTestId("chats-dm-options"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Block Sam Rivera" }));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const [, , tryAgain] = onError.mock.calls.at(-1)!;
    // Sam signs in on this computer; their list has the same conversation.
    bridgeMock.directConversations.mockResolvedValue({
      available: true,
      viewerId: "sam",
      scope: "b".repeat(64),
      conversations: [conversation()],
    });
    act(() => emitCloudSessionChanged("session-sam", "ready"));
    await waitFor(() => expect(directStoreViewer()).toBe("sam"));
    await act(async () => (tryAgain as () => void)());
    expect(
      bridgeMock.directBlock.mock.calls.map(([input]) => [input.viewerId, input.scope]),
    ).toEqual([
      [VIEWER, SCOPE],
      [VIEWER, SCOPE],
    ]);
  });

  it("picks no one with the Enter that ends an IME composition in To", async () => {
    signedIn([]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: null, person: sam });
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    await screen.findAllByTestId("chats-dm-new-member");
    const to = screen.getByTestId("chats-dm-recipients");
    fireEvent.keyDown(to, { key: "Enter", isComposing: true });
    fireEvent.keyDown(to, { key: "Enter", keyCode: 229 });
    expect(screen.queryAllByTestId("chats-dm-new-pick")).toEqual([]);
    fireEvent.keyDown(to, { key: "Enter" });
    expect(screen.getAllByTestId("chats-dm-new-pick").map((pick) => pick.dataset.memberId)).toEqual(
      ["sam"],
    );
  });

  it("keeps words written after a first message failed when its Try again goes through", async () => {
    const user = userEvent.setup();
    signedIn([]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: null, person: sam });
    bridgeMock.directStart.mockRejectedValueOnce(UNREACHABLE("direct-start"));
    history([sent(1, VIEWER, "First")]);
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    await user.click((await screen.findAllByTestId("chats-dm-new-member"))[0]!);
    const composer = screen.getByTestId("chats-dm-new-composer") as HTMLTextAreaElement;
    await user.type(composer, "First{Enter}");
    await waitFor(() => expect(onError).toHaveBeenCalled());
    await user.clear(composer);
    await user.type(composer, "Second");
    bridgeMock.directStart.mockResolvedValueOnce({ conversationId: "conversation-sam", seq: 1 });
    const [, , tryAgain] = onError.mock.calls.at(-1)!;
    await act(async () => (tryAgain as () => void)());
    expect(bridgeMock.directStart.mock.calls[1]![0]).toMatchObject({ body: "First" });
    expect(directStore().draft("new")).toBe("Second");
  });

  it("says a first message may not have been sent when its window changed workspaces while it sent", async () => {
    const user = userEvent.setup();
    signedIn([]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: null, person: sam });
    bridgeMock.directStart.mockRejectedValueOnce(new Error(DIRECT_START_INACTIVE_MESSAGE));
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    await user.click((await screen.findAllByTestId("chats-dm-new-member"))[0]!);
    await user.type(screen.getByTestId("chats-dm-new-composer"), "First{Enter}");
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const call = onError.mock.calls.at(-1)!;
    expect(call[0]).toBe(DIRECT_START_INACTIVE_MESSAGE);
    expect(call[4]).toMatchObject({ title: "Your message to Sam Rivera may not have been sent" });
  });

  it("starts a new message with one person picked from the workspace's members", async () => {
    const user = userEvent.setup();
    signedIn([]);
    members([
      { memberId: "sam", name: "Sam Rivera" },
      { memberId: "ana", name: "Ana Diaz" },
      { memberId: "gone", name: "Gone Person", state: "removed" },
    ]);
    bridgeMock.directResolve.mockImplementation(async ({ memberId }: { memberId: string }) => ({
      conversationId: null,
      person: memberId === "sam" ? sam : ana,
    }));
    bridgeMock.directStart.mockResolvedValue({ conversationId: "conversation-sam", seq: 1 });
    history([sent(1, VIEWER, "Lunch?")]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    await screen.findByTestId("chats-dm-new");
    const options = await screen.findAllByTestId("chats-dm-new-member");
    // Active members other than the viewer, by name, never by email.
    expect(options.map((option) => option.dataset.memberId)).toEqual(["ana", "sam"]);
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining("Ana Diaz"),
      expect.stringContaining("Sam Rivera"),
    ]);
    expect(screen.getByTestId("chats-dm-new").textContent).not.toContain("@");
    expect(
      screen.getByRole("listbox", { name: "Members" }).getAttribute("aria-multiselectable"),
    ).toBeNull();
    // To holds no example, so it never reads as a name already typed.
    expect((screen.getByTestId("chats-dm-recipients") as HTMLInputElement).placeholder).toBe("");

    // A message without anyone picked asks who it is for.
    const composer = screen.getByTestId("chats-dm-new-composer") as HTMLTextAreaElement;
    await user.type(composer, "Lunch?{Enter}");
    expect(screen.getByText("Choose who to message.")).toBeTruthy();
    expect(bridgeMock.directStart).not.toHaveBeenCalled();

    // Focus stays in To, so the arrow keys scroll the list to keep the active member in view.
    const scrolled: string[] = [];
    const scrollIntoView = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this.getAttribute("data-member-id") ?? "");
      });
    fireEvent.keyDown(screen.getByTestId("chats-dm-recipients"), { key: "ArrowDown" });
    expect(scrolled).toEqual(["sam"]);
    scrollIntoView.mockRestore();
    fireEvent.keyDown(screen.getByTestId("chats-dm-recipients"), { key: "ArrowUp" });

    // A row that slides under a still pointer doesn't take the active row; moving the pointer does.
    fireEvent.mouseEnter(options[1]!);
    expect(screen.getByTestId("chats-dm-recipients").getAttribute("aria-activedescendant")).toMatch(
      /-ana$/,
    );
    fireEvent.mouseMove(options[1]!);
    expect(screen.getByTestId("chats-dm-recipients").getAttribute("aria-activedescendant")).toMatch(
      /-sam$/,
    );

    // Picking another person replaces the pick: a conversation is two people.
    await user.click(options[0]!);
    expect(screen.getAllByTestId("chats-dm-new-pick").map((pick) => pick.dataset.memberId)).toEqual(
      ["ana"],
    );
    // With a pick, To shows no example beside it.
    expect((screen.getByTestId("chats-dm-recipients") as HTMLInputElement).placeholder).toBe("");
    // One person is picked, so the list closes, and Enter in To picks no hidden row.
    expect(screen.queryByTestId("chats-dm-new-members")).toBeNull();
    expect(screen.getByTestId("chats-dm-recipients").getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(screen.getByTestId("chats-dm-recipients"), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByTestId("chats-dm-recipients"), { key: "Enter" });
    expect(screen.getAllByTestId("chats-dm-new-pick").map((pick) => pick.dataset.memberId)).toEqual(
      ["ana"],
    );
    // Keyboard: type to filter, Enter picks.
    await user.type(screen.getByTestId("chats-dm-recipients"), "sam{Enter}");
    expect(screen.getAllByTestId("chats-dm-new-pick").map((pick) => pick.dataset.memberId)).toEqual(
      ["sam"],
    );
    // The new pick closes the list again.
    expect(screen.queryByTestId("chats-dm-new-members")).toBeNull();
    await waitFor(() =>
      expect(bridgeMock.directResolve).toHaveBeenLastCalledWith({
        viewerId: VIEWER,
        workspaceId: "workspace-a",
        memberId: "sam",
      }),
    );
    expect(screen.queryByText("Choose who to message.")).toBeNull();
    expect(composer.placeholder).toBe("Message Sam Rivera");

    await user.click(composer);
    await user.type(composer, "{Enter}");
    await waitFor(() => expect(bridgeMock.directStart).toHaveBeenCalledTimes(1));
    expect(bridgeMock.directStart.mock.calls[0]![0]).toMatchObject({
      viewerId: VIEWER,
      workspaceId: "workspace-a",
      memberId: "sam",
      body: "Lunch?",
    });
    const view = await screen.findByTestId("chats-dm-view");
    expect(view.dataset.conversationId).toBe("conversation-sam");
  });

  it("offers no composer to a person the viewer blocked, as their conversation does, until Unblock", async () => {
    const user = userEvent.setup();
    signedIn([
      conversation({ conversationId: "conversation-ana", person: { ...ana, blocked: true } }),
    ]);
    members([{ memberId: "membership-ana", name: "Ana Diaz" }]);
    // Membership ids differ from account ids; only the resolution knows who is blocked.
    bridgeMock.directResolve
      .mockResolvedValueOnce({
        conversationId: "conversation-ana",
        person: { ...ana, blocked: true },
      })
      .mockResolvedValue({ conversationId: "conversation-ana", person: ana });
    bridgeMock.directBlock.mockResolvedValue(undefined);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    expect(await screen.findByTestId("chats-dm-new-composer")).toBeTruthy();
    await user.click(await screen.findByTestId("chats-dm-new-member"));
    const line = await screen.findByTestId("chats-dm-new-blocked-line");
    expect(line.textContent).toContain("You blocked Ana Diaz. They can't message you.");
    expect(screen.queryByTestId("chats-dm-new-composer")).toBeNull();
    await user.click(screen.getByTestId("chats-dm-new-blocked-line-action"));
    expect(bridgeMock.directBlock).toHaveBeenCalledWith({
      viewerId: VIEWER,
      scope: SCOPE,
      conversationId: "conversation-ana",
      blocked: false,
    });
    await waitFor(() => expect(screen.queryByTestId("chats-dm-new-blocked-line")).toBeNull());
    expect(screen.getByTestId("chats-dm-new-composer")).toBeTruthy();
  });

  it("clears New message's blocked line when Unblock works on Try again", async () => {
    const user = userEvent.setup();
    signedIn([
      conversation({ conversationId: "conversation-ana", person: { ...ana, blocked: true } }),
    ]);
    members([{ memberId: "membership-ana", name: "Ana Diaz" }]);
    let unblocked = false;
    bridgeMock.directResolve.mockImplementation(async () => ({
      conversationId: "conversation-ana",
      person: { ...ana, blocked: !unblocked },
    }));
    bridgeMock.directBlock
      .mockRejectedValueOnce(UNREACHABLE("direct-block"))
      .mockImplementation(async () => {
        unblocked = true;
      });
    const onError = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    await user.click(await screen.findByTestId("chats-dm-new-member"));
    await user.click(await screen.findByTestId("chats-dm-new-blocked-line-action"));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(screen.getByTestId("chats-dm-new-blocked-line")).toBeTruthy();
    await act(async () => (onError.mock.calls.at(-1)![2] as () => void)());
    await waitFor(() => expect(screen.queryByTestId("chats-dm-new-blocked-line")).toBeNull());
  });

  it("stays in New message when the person starts typing a name before Members' pick resolves", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    members([
      { memberId: "sam", name: "Sam Rivera" },
      { memberId: "ana", name: "Ana Diaz" },
    ]);
    let resolveSam: (value: unknown) => void = () => {};
    bridgeMock.directResolve.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSam = resolve;
      }),
    );
    history([sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct-new", memberId: "sam" },
    });
    await waitFor(() => expect(bridgeMock.directResolve).toHaveBeenCalled());
    await user.type(screen.getByTestId("chats-dm-recipients"), "Ana");
    await act(async () => resolveSam({ conversationId: "conversation-sam", person: sam }));
    expect(screen.getByTestId("chats-dm-new")).toBeTruthy();
    expect(screen.queryByTestId("chats-dm-view")).toBeNull();
  });

  it("asks to sync a workspace that is only on this computer, without a failure notice", async () => {
    signedIn([]);
    bridgeMock.workspaceMembers.mockRejectedValue(
      new Error(
        "Error invoking remote method 'desktop:workspace-members': Error [workspace-not-synced]: Sync this workspace before sharing.",
      ),
    );
    const onError = vi.fn();
    const onOpenSettings = vi.fn();
    renderView(vi.fn(), onError, { variant: "panel", onOpenSettings });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    expect((await screen.findByTestId("chats-dm-new-unsynced")).textContent).toContain(
      "Sync this workspace to message its members.",
    );
    expect(onError).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("chats-dm-new-unsynced-action"));
    expect(onOpenSettings).toHaveBeenCalledWith("cloud");
  });

  it("offers the conversation the two of you already have", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: "conversation-sam", person: sam });
    history([sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    fireEvent.click(await screen.findByTestId("chats-new-dm-action"));
    await user.click(await screen.findByTestId("chats-dm-new-member"));
    const existing = await screen.findByTestId("chats-dm-new-existing");
    expect(existing.textContent).toContain(
      "You already have a conversation with Sam Rivera. Sending adds your message to it.",
    );
    // The pick closed the list.
    expect(screen.queryByTestId("chats-dm-new-members")).toBeNull();
    expect(screen.queryByRole("button", { name: "Mention" })).toBeNull();
    await user.type(screen.getByTestId("chats-dm-new-composer"), "Lunch?");
    fireEvent.click(within(existing).getByTestId("chats-dm-new-open-existing"));
    const view = await screen.findByTestId("chats-dm-view");
    expect(view.dataset.conversationId).toBe("conversation-sam");
    // The words written in New message go along to the conversation.
    await waitFor(() =>
      expect((within(view).getByTestId("chats-dm-composer") as HTMLTextAreaElement).value).toBe(
        "Lunch?",
      ),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(within(view).getByTestId("chats-dm-composer")),
    );
    // The caret sits after the words, so typing carries on writing them.
    expect((document.activeElement as HTMLTextAreaElement).selectionStart).toBe("Lunch?".length);
    expect(bridgeMock.directStart).not.toHaveBeenCalled();
  });

  it("hands New message's words to the conversation when it already shows elsewhere", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: "conversation-sam", person: sam });
    history([sent(2, "sam", "See you at nine")]);
    // The conversation shows in one group the whole time; New message opens in another.
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct", conversationId: "conversation-sam" },
    });
    const shown = await screen.findByTestId("chats-dm-view");
    renderView(vi.fn(), vi.fn(), { variant: "page", initialNav: { level: "direct-new" } });
    const newMessage = await screen.findByTestId("chats-dm-new");
    await user.click(await within(newMessage).findByTestId("chats-dm-new-member"));
    await user.type(within(newMessage).getByTestId("chats-dm-new-composer"), "Lunch?");
    fireEvent.click(await within(newMessage).findByTestId("chats-dm-new-open-existing"));
    await waitFor(() =>
      expect((within(shown).getByTestId("chats-dm-composer") as HTMLTextAreaElement).value).toBe(
        "Lunch?",
      ),
    );
    // The conversation's composer takes focus, so the person carries on where the words went.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(shown).getByTestId("chats-dm-composer")),
    );
  });

  it("focuses the conversation's composer once its send finishes, when Open conversation came while it sent", async () => {
    const user = userEvent.setup();
    signedIn([conversation()]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: "conversation-sam", person: sam });
    history([sent(2, "sam", "See you at nine")]);
    let finishSend: (value: { conversationId: string; seq: number }) => void = () => {};
    bridgeMock.directSend.mockReturnValueOnce(new Promise((resolve) => (finishSend = resolve)));
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct", conversationId: "conversation-sam" },
    });
    const shown = await screen.findByTestId("chats-dm-view");
    const composer = (await within(shown).findByTestId("chats-dm-composer")) as HTMLTextAreaElement;
    await user.type(composer, "On my way{Enter}");
    await waitFor(() => expect(composer.disabled).toBe(true));
    // New message sits in a tab of its own, so Open conversation goes to the tab already showing Sam.
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      editorTabPath: chatTabPath({ kind: "new" }),
      onOpenInTab: vi.fn(),
      onCloseTab: vi.fn(),
      initialNav: { level: "direct-new" },
    });
    const newMessage = await screen.findByTestId("chats-dm-new");
    await user.click(await within(newMessage).findByTestId("chats-dm-new-member"));
    await user.type(within(newMessage).getByTestId("chats-dm-new-composer"), "Lunch?");
    fireEvent.click(await within(newMessage).findByTestId("chats-dm-new-open-existing"));
    await act(async () => finishSend({ conversationId: "conversation-sam", seq: 3 }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(shown).getByTestId("chats-dm-composer")),
    );
  });

  it("opens the existing conversation when Members' Message names someone already in one", async () => {
    signedIn([conversation()]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: "conversation-sam", person: sam });
    history([sent(2, "sam", "See you at nine")]);
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct-new", memberId: "sam" },
    });
    expect((await screen.findByTestId("chats-dm-view")).dataset.conversationId).toBe(
      "conversation-sam",
    );
    expect(screen.queryByTestId("chats-dm-new")).toBeNull();
  });

  // Direct messages live on the account's server, so a workspace whose Chats
  // main refuses (no history recording) still opens them, from a notice or
  // from Members' Message, and reads none of its own chats to do it.
  it.each([
    { level: "direct" as const, tab: chatTabPath({ kind: "dm", id: "conversation-sam" }) },
    { level: "direct-new" as const, tab: chatTabPath({ kind: "new" }) },
  ])("opens a $level tab where the workspace's Chats are refused", async ({ level, tab }) => {
    signedIn([conversation()]);
    history([sent(2, "sam", "See you at nine")]);
    members([{ memberId: "sam", name: "Sam Rivera" }]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: null, person: sam });
    bridgeMock.listChatChannels.mockRejectedValue(
      new Error("Chats is not available in this workspace."),
    );
    const onError = vi.fn();
    renderView(vi.fn(), onError, {
      variant: "page",
      editorTabPath: tab,
      onOpenInTab: vi.fn(),
      initialNav:
        level === "direct"
          ? { level, conversationId: "conversation-sam" }
          : { level, memberId: "sam" },
    });
    if (level === "direct") {
      const view = await screen.findByTestId("chats-dm-view");
      await waitFor(() => expect(within(view).getAllByTestId("chats-dm-message")).toHaveLength(1));
      expect(await within(view).findByTestId("chats-dm-composer")).toBeTruthy();
    } else {
      expect(
        (await screen.findAllByTestId("chats-dm-new-pick")).map((pick) => pick.dataset.memberId),
      ).toEqual(["sam"]);
    }
    expect(bridgeMock.listChatChannels).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("opens New message with a member already picked, as Members' Message does", async () => {
    signedIn([]);
    members([
      { memberId: "sam", name: "Sam Rivera" },
      { memberId: "ana", name: "Ana Diaz" },
    ]);
    bridgeMock.directResolve.mockResolvedValue({ conversationId: null, person: ana });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct-new", memberId: "ana" },
    });
    await waitFor(() =>
      expect(
        screen.getAllByTestId("chats-dm-new-pick").map((pick) => pick.dataset.memberId),
      ).toEqual(["ana"]),
    );
    expect((screen.getByTestId("chats-dm-new-composer") as HTMLTextAreaElement).placeholder).toBe(
      "Message Ana Diaz",
    );
  });

  it("shows cached conversations and messages offline, reloads on reconnect with unchanged seq, and fires mark-read (B5)", async () => {
    let directChanged = () => {};
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      directChanged = listener;
      return () => undefined;
    });
    bridgeMock.directConversations.mockResolvedValue({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      conversations: [conversation({ unread: 2 })],
      offline: true,
    });
    bridgeMock.directHistory.mockResolvedValue({
      conversationId: "conversation-sam",
      messages: [sent(2, "sam", "Saved offline message")],
      more: true,
      offline: true,
    });
    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    expect(await screen.findByTestId("chats-dms-offline")).toBeTruthy();
    await openSam();
    expect(await screen.findByTestId("chats-dm-offline")).toBeTruthy();
    expect(await screen.findByText("Saved offline message")).toBeTruthy();
    expect(screen.queryByTestId("chats-dm-older")).toBeNull();
    expect(bridgeMock.directMarkRead).not.toHaveBeenCalled();

    // Reconnect with NO new messages (same seq 2): history reloads automatically, banner clears, and mark-read fires.
    bridgeMock.directConversations.mockResolvedValue({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      conversations: [conversation({ unread: 2 })],
    });
    bridgeMock.directHistory.mockResolvedValue({
      conversationId: "conversation-sam",
      messages: [sent(2, "sam", "Saved offline message")],
      more: true,
    });
    act(() => directChanged());
    await waitFor(() => expect(screen.queryByTestId("chats-dm-offline")).toBeNull());
    expect(await screen.findByTestId("chats-dm-older")).toBeTruthy();
    await waitFor(() =>
      expect(bridgeMock.directMarkRead).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        seq: 2,
      }),
    );
  });

  it("uploads and sends DM attachments, renders CSP-safe data previews without duplicate fallback summary, deletes own attachments, and refreshes on revision change", async () => {
    const user = userEvent.setup();
    const photo = {
      attachmentId: "att_photo",
      filename: "cat.png",
      mimeType: "image/png",
      byteLength: 1024,
      sha256: "a".repeat(64),
      previewable: true,
    };
    const doc = {
      attachmentId: "att_doc",
      filename: "spec.pdf",
      mimeType: "application/pdf",
      byteLength: 2048,
      sha256: "b".repeat(64),
      previewable: false,
    };
    let directChanged!: () => void;
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      directChanged = listener;
      return () => undefined;
    });
    bridgeMock.directConversations.mockResolvedValue({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      revision: 1,
      conversations: [
        conversation({ last: { ...sent(2, "sam", "Photo: cat.png"), attachments: [photo] } }),
      ],
    });
    bridgeMock.directHistory.mockResolvedValue({
      conversationId: "conversation-sam",
      messages: [
        { ...sent(1, VIEWER, "Attachment: spec.pdf"), attachments: [doc] },
        { ...sent(2, "sam", "Photo: cat.png"), attachments: [photo] },
      ],
      more: false,
    });
    bridgeMock.directDownloadAttachment.mockImplementation(
      async (input: { mode: "save" | "preview" }) =>
        input.mode === "preview"
          ? { mode: "preview", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }
          : { mode: "save", saved: true },
    );
    bridgeMock.directUploadAttachment.mockResolvedValue({
      attachmentId: "att_staged",
      filename: "notes.txt",
      mimeType: "text/plain",
      byteLength: 5,
      sha256: "c".repeat(64),
      previewable: false,
    });
    bridgeMock.directDeleteStagedAttachment.mockResolvedValue(undefined);
    bridgeMock.directDeleteAttachment.mockResolvedValue(undefined);
    bridgeMock.directSend.mockResolvedValue({ conversationId: "conversation-sam", seq: 3 });

    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();

    // Inline CSP-safe data URL preview loads (never blob:), and duplicate fallback summaries are suppressed.
    const previewBtn = await screen.findByTestId("chats-dm-attachment-preview");
    const img = within(previewBtn).getByRole("img");
    expect(img.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(screen.queryByText("Photo: cat.png")).toBeNull();
    expect(screen.queryByText("Attachment: spec.pdf")).toBeNull();

    // Only own attachment has Delete; other person's attachment does not.
    const deleteButtons = screen.getAllByTestId("chats-dm-attachment-delete");
    expect(deleteButtons).toHaveLength(1);
    expect(deleteButtons[0]!.getAttribute("aria-label")).toBe("Delete spec.pdf");

    // Download button calls directDownloadAttachment in save mode.
    await user.click(previewBtn);
    expect(bridgeMock.directDownloadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conversation-sam",
        attachmentId: "att_photo",
        mode: "save",
        filename: "cat.png",
      }),
    );

    // Stage a file via file input, verify staged chip appears, then send attachment-only message.
    const fileInput = screen.getByTestId("chats-dm-file-input") as HTMLInputElement;
    const file = new File([new Uint8Array([104, 101, 108, 108, 111])], "notes.txt", {
      type: "text/plain",
    });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new Uint8Array([104, 101, 108, 108, 111]).buffer,
    });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByTestId("chats-dm-staged-attachment")).toBeTruthy();

    await user.click(screen.getByTestId("chats-dm-send"));
    await waitFor(() =>
      expect(bridgeMock.directSend).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: "conversation-sam",
          body: "",
          attachmentIds: ["att_staged"],
        }),
      ),
    );

    // Deleting own attachment opens ConfirmDialog and removes it.
    await user.click(screen.getByLabelText("Delete spec.pdf"));
    await user.click(await screen.findByTestId("chats-dm-attachment-delete-confirm"));
    await waitFor(() =>
      expect(bridgeMock.directDeleteAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        conversationId: "conversation-sam",
        attachmentId: "att_doc",
      }),
    );

    // Remote delete bumps revision without advancing seq: open conversation refreshes history.
    const historyCallsBefore = bridgeMock.directHistory.mock.calls.length;
    bridgeMock.directConversations.mockResolvedValue({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      revision: 2,
      conversations: [conversation({ last: sent(2, "sam", "Attachment removed") })],
    });
    bridgeMock.directHistory.mockResolvedValue({
      conversationId: "conversation-sam",
      messages: [sent(1, VIEWER, "Attachment removed"), sent(2, "sam", "Attachment removed")],
      more: false,
    });
    act(() => directChanged());
    await waitFor(() =>
      expect(bridgeMock.directHistory.mock.calls.length).toBeGreaterThan(historyCallsBefore),
    );
  });

  it("does not re-fetch raster previews when typing in the composer", async () => {
    const user = userEvent.setup();
    const photo = {
      attachmentId: "att_stable",
      filename: "stable.png",
      mimeType: "image/png",
      byteLength: 512,
      sha256: "d".repeat(64),
      previewable: true,
    };
    signedIn([
      conversation({ last: { ...sent(1, "sam", "Photo: stable.png"), attachments: [photo] } }),
    ]);
    history([{ ...sent(1, "sam", "Photo: stable.png"), attachments: [photo] }]);
    bridgeMock.directDownloadAttachment.mockResolvedValue({
      mode: "preview",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();
    await screen.findByTestId("chats-dm-attachment-preview");
    const previewCallsBefore = bridgeMock.directDownloadAttachment.mock.calls.filter(
      (call) => (call[0] as { mode?: string } | undefined)?.mode === "preview",
    ).length;
    expect(previewCallsBefore).toBe(1);

    const composer = screen.getByTestId("chats-dm-composer");
    await user.type(composer, "Hello there Sam!");
    const previewCallsAfter = bridgeMock.directDownloadAttachment.mock.calls.filter(
      (call) => (call[0] as { mode?: string } | undefined)?.mode === "preview",
    ).length;
    expect(previewCallsAfter).toBe(1);
  });

  it("disables Send while uploading via file picker, enforces combined 10-file limit across overlapping selections, and isolates staged uploads across DM switches", async () => {
    const user = userEvent.setup();
    const convSam = conversation({ conversationId: "conversation-sam", person: sam });
    const convAna = conversation({
      conversationId: "conversation-ana",
      person: ana,
      last: sent(1, "ana", "Hi from Ana"),
    });
    signedIn([convSam, convAna]);
    bridgeMock.directHistory.mockImplementation(
      async ({ conversationId }: { conversationId: string }) => ({
        conversationId,
        messages: [sent(1, conversationId === "conversation-sam" ? "sam" : "ana", "Hi")],
        more: false,
      }),
    );
    const pendingResolvers: Array<(att: unknown) => void> = [];
    let uploadCounter = 0;
    bridgeMock.directUploadAttachment.mockImplementation(
      (input: { filename: string }) =>
        new Promise((resolve) => {
          const id = `att_${++uploadCounter}`;
          pendingResolvers.push(() =>
            resolve({
              attachmentId: id,
              filename: input.filename,
              mimeType: "text/plain",
              byteLength: 4,
              sha256: "e".repeat(64),
              previewable: false,
            }),
          );
        }),
    );
    bridgeMock.directDeleteStagedAttachment.mockResolvedValue(undefined);

    const onError = vi.fn();
    const { rerender } = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={onError} />,
    );
    await screen.findByTestId("chats-dm-view");
    await screen.findByTestId("chats-dm-composer");

    const makeFile = (name: string) => {
      const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type: "text/plain" });
      Object.defineProperty(file, "arrayBuffer", {
        value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return file;
    };

    // Start upload via file picker and type caption: Send must stay disabled until upload settles.
    await user.type(screen.getByTestId("chats-dm-composer"), "With file");
    const fileInput = screen.getByTestId("chats-dm-file-input") as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [makeFile("first.txt")] } });

    expect(await screen.findByTestId("chats-dm-uploading-attachments")).toBeTruthy();
    expect((screen.getByTestId("chats-dm-send") as HTMLButtonElement).disabled).toBe(true);

    // Switch ConversationForAccount in-place to Ana while Sam's upload is still in flight:
    // Sam's attachment must be discarded & deleted, never shown in Ana.
    rerender(
      <DirectConversationView conversationId="conversation-ana" variant="page" onError={onError} />,
    );
    await waitFor(() => expect(screen.getByTestId("chats-dm-title").textContent).toBe("Ana Diaz"));
    expect(screen.queryByTestId("chats-dm-staged-attachment")).toBeNull();

    // Resolve Sam's stale upload now.
    await waitFor(() => expect(pendingResolvers.length).toBe(1));
    act(() => pendingResolvers.shift()!(undefined));
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_1",
      }),
    );
    expect(screen.queryByTestId("chats-dm-staged-attachment")).toBeNull();

    // Overlapping selections of 6 + 6 files on Ana must cap combined uploads at 10.
    const anaInput = screen.getByTestId("chats-dm-file-input") as HTMLInputElement;
    fireEvent.change(anaInput, {
      target: { files: Array.from({ length: 6 }, (_, i) => makeFile(`a${i}.txt`)) },
    });
    fireEvent.change(anaInput, {
      target: { files: Array.from({ length: 6 }, (_, i) => makeFile(`b${i}.txt`)) },
    });
    // Resolve all queued uploads one by one.
    for (let i = 0; i < 10; i += 1) {
      await waitFor(() => expect(pendingResolvers.length).toBeGreaterThan(0));
      act(() => pendingResolvers.shift()!(undefined));
    }
    await waitFor(() =>
      expect(screen.getAllByTestId("chats-dm-staged-attachment")).toHaveLength(10),
    );
    expect(bridgeMock.directUploadAttachment).toHaveBeenCalledTimes(11); // 1 from Sam + 10 from Ana
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/up to 10/i), undefined);
  });

  it("refreshes already-loaded older pages on revision bump so deleted attachments on earlier pages disappear", async () => {
    const user = userEvent.setup();
    const oldDoc = {
      attachmentId: "att_old",
      filename: "old.pdf",
      mimeType: "application/pdf",
      byteLength: 500,
      sha256: "f".repeat(64),
      previewable: false,
    };
    let directChanged!: () => void;
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      directChanged = listener;
      return () => undefined;
    });
    let rev = 1;
    let deleted = false;
    bridgeMock.directConversations.mockImplementation(async () => ({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      revision: rev,
      conversations: [conversation({ last: sent(2, "sam", "Newest") })],
    }));
    bridgeMock.directHistory.mockImplementation(async ({ before }: { before?: number }) => {
      if (before === 2) {
        return {
          conversationId: "conversation-sam",
          messages: [
            deleted
              ? sent(1, "sam", "Attachment removed")
              : { ...sent(1, "sam", "Attachment: old.pdf"), attachments: [oldDoc] },
          ],
          more: false,
        };
      }
      return {
        conversationId: "conversation-sam",
        messages: [sent(2, "sam", "Newest")],
        more: true,
      };
    });

    renderView(vi.fn(), vi.fn(), { variant: "panel" });
    await openSam();
    await user.click(await screen.findByTestId("chats-dm-older"));
    expect(await screen.findByText("old.pdf")).toBeTruthy();

    // Remote delete on earlier page bumps revision without advancing seq.
    rev = 2;
    deleted = true;
    act(() => directChanged());
    await waitFor(() => expect(screen.queryByText("old.pdf")).toBeNull());
    expect(await screen.findByText("Attachment removed")).toBeTruthy();
  });

  it("binds New message staging to the selected recipient and deletes abandoned/late uploads on recipient change", async () => {
    const user = userEvent.setup();
    signedIn([]);
    members([
      { memberId: "sam", name: "Sam Rivera" },
      { memberId: "ana", name: "Ana Diaz" },
    ]);
    bridgeMock.directResolve.mockImplementation(async ({ memberId }: { memberId: string }) => ({
      conversationId: null,
      person: memberId === "sam" ? sam : ana,
    }));
    bridgeMock.directDeleteStagedAttachment.mockResolvedValue(undefined);
    let resolveLate!: () => void;
    let uploadNum = 0;
    bridgeMock.directUploadAttachment.mockImplementation((input: { filename: string }) => {
      const id = `att_new_${++uploadNum}`;
      const record = {
        attachmentId: id,
        filename: input.filename,
        mimeType: "text/plain",
        byteLength: 4,
        sha256: "d".repeat(64),
        previewable: false,
      };
      if (uploadNum === 1) return Promise.resolve(record);
      return new Promise((resolve) => {
        resolveLate = () => resolve(record);
      });
    });

    const makeFile = (name: string) => {
      const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type: "text/plain" });
      Object.defineProperty(file, "arrayBuffer", {
        value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return file;
    };

    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "direct-new", memberId: "sam" },
    });
    const fileInput = (await screen.findByTestId("chats-dm-new-file-input")) as HTMLInputElement;

    // Complete first upload and leave a second upload pending for Sam.
    fireEvent.change(fileInput, { target: { files: [makeFile("done-for-sam.txt")] } });
    expect(await screen.findByText("done-for-sam.txt")).toBeTruthy();
    fireEvent.change(fileInput, { target: { files: [makeFile("late-for-sam.txt")] } });
    await waitFor(() => expect(resolveLate).toBeDefined());

    // Change recipient from Sam to Ana: completed upload must be cleared & deleted immediately.
    await user.click(screen.getByRole("button", { name: "Remove Sam Rivera" }));
    await user.click(await screen.findByText("Ana Diaz"));
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_new_1",
      }),
    );
    expect(screen.queryByTestId("chats-dm-new-staged-attachment")).toBeNull();

    // Late upload from Sam resolves after switching to Ana: discarded & deleted, never shown for Ana.
    act(() => resolveLate());
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_new_2",
      }),
    );
    expect(screen.queryByTestId("chats-dm-new-staged-attachment")).toBeNull();
  });

  it("refreshes restored cached older pages when reopening a conversation after listRevision changed while away", async () => {
    const user = userEvent.setup();
    const oldDoc = {
      attachmentId: "att_old_reopen",
      filename: "reopen-old.pdf",
      mimeType: "application/pdf",
      byteLength: 500,
      sha256: "c".repeat(64),
      previewable: false,
    };
    let directChanged!: () => void;
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      directChanged = listener;
      return () => undefined;
    });
    let rev = 1;
    let deleted = false;
    bridgeMock.directConversations.mockImplementation(async () => ({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      revision: rev,
      conversations: [conversation({ last: sent(2, "sam", "Newest") })],
    }));
    bridgeMock.directHistory.mockImplementation(async ({ before }: { before?: number }) => {
      if (before === 2) {
        return {
          conversationId: "conversation-sam",
          messages: [
            deleted
              ? sent(1, "sam", "Attachment removed")
              : { ...sent(1, "sam", "Attachment: reopen-old.pdf"), attachments: [oldDoc] },
          ],
          more: false,
        };
      }
      return {
        conversationId: "conversation-sam",
        messages: [sent(2, "sam", "Newest")],
        more: true,
      };
    });

    // Open Sam at rev 1, load older page, then unmount (navigate away).
    const first = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    await user.click(await screen.findByTestId("chats-dm-older"));
    expect(await screen.findByText("reopen-old.pdf")).toBeTruthy();
    first.unmount();

    // Reopen while revision is STILL 1: only page 1 should be fetched (no redundant older walk).
    bridgeMock.directHistory.mockClear();
    const sameRev = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    await waitFor(() => expect(bridgeMock.directHistory).toHaveBeenCalledTimes(1));
    expect(bridgeMock.directHistory).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conversation-sam" }),
    );
    expect(screen.getByText("reopen-old.pdf")).toBeTruthy();
    sameRev.unmount();

    // While away, remote attachment delete on older page bumps revision to 2.
    rev = 2;
    deleted = true;
    await act(async () => {
      directChanged();
      await directStore().refresh();
    });

    // Reopen Sam at rev 2: restores cached older pages AND walks back to refresh seq 1 so reopen-old.pdf disappears.
    bridgeMock.directHistory.mockClear();
    render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    await waitFor(() => expect(screen.queryByText("reopen-old.pdf")).toBeNull());
    expect(await screen.findByText("Attachment removed")).toBeTruthy();
    expect(
      bridgeMock.directHistory.mock.calls.some(
        (call) => (call[0] as { before?: number } | undefined)?.before === 2,
      ),
    ).toBe(true);
  });

  it("cleans up abandoned completed staged uploads on switch/unmount, guards A->B->A races, and protects IDs owned by an in-flight send", async () => {
    const user = userEvent.setup();
    const convSam = conversation({
      conversationId: "conversation-sam",
      person: sam,
      last: sent(1, "sam", "Hi"),
    });
    const convAna = conversation({
      conversationId: "conversation-ana",
      person: ana,
      last: sent(1, "ana", "Hey"),
    });
    signedIn([convSam, convAna]);
    bridgeMock.directHistory.mockImplementation(
      async ({ conversationId }: { conversationId: string }) => ({
        conversationId,
        messages: [sent(1, conversationId === "conversation-sam" ? "sam" : "ana", "Hi")],
        more: false,
      }),
    );
    bridgeMock.directDeleteStagedAttachment.mockResolvedValue(undefined);
    let uploadNum = 0;
    const pendingUploads: Array<() => void> = [];
    let deferNextUpload = false;
    bridgeMock.directUploadAttachment.mockImplementation((input: { filename: string }) => {
      const record = {
        attachmentId: `att_life_${++uploadNum}`,
        filename: input.filename,
        mimeType: "text/plain",
        byteLength: 4,
        sha256: "b".repeat(64),
        previewable: false,
      };
      if (!deferNextUpload) return Promise.resolve(record);
      return new Promise((resolve) => {
        pendingUploads.push(() => resolve(record));
      });
    });

    const makeFile = (name: string) => {
      const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type: "text/plain" });
      Object.defineProperty(file, "arrayBuffer", {
        value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return file;
    };

    const view = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    await screen.findByTestId("chats-dm-composer");

    // (a) Completed unsent attachment is deleted when switching from Sam to Ana.
    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("abandoned.txt")] },
    });
    expect(await screen.findByText("abandoned.txt")).toBeTruthy();

    // Start a deferred upload on Sam, then switch Sam -> Ana -> Sam (A->B->A):
    // completed abandoned.txt is deleted on Sam->Ana, and late upload from first Sam visit
    // must NOT re-stage into the second Sam visit.
    deferNextUpload = true;
    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("late-aba.txt")] },
    });
    await waitFor(() => expect(pendingUploads).toHaveLength(1));

    view.rerender(
      <DirectConversationView conversationId="conversation-ana" variant="page" onError={vi.fn()} />,
    );
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_life_1",
      }),
    );

    view.rerender(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    act(() => pendingUploads.shift()!());
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_life_2",
      }),
    );
    expect(screen.queryByTestId("chats-dm-staged-attachment")).toBeNull();

    // (b) Switching away while directSend is in flight must NOT delete the in-flight attachment ID.
    deferNextUpload = false;
    bridgeMock.directDeleteStagedAttachment.mockClear();
    let resolveSend!: (val: { seq: number }) => void;
    bridgeMock.directSend.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("in-flight-commit.txt")] },
    });
    expect(await screen.findByText("in-flight-commit.txt")).toBeTruthy();
    await user.click(screen.getByTestId("chats-dm-send"));
    await waitFor(() => expect(resolveSend).toBeDefined());

    view.rerender(
      <DirectConversationView conversationId="conversation-ana" variant="page" onError={vi.fn()} />,
    );
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    // Once directSend commits, the attachment is still never deleted.
    await act(async () => {
      resolveSend({ seq: 2 });
    });
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    // (c) Unmounting while directSend is in flight protects the ID until a definitive refusal cleans it up.
    let rejectSend!: (err: Error) => void;
    bridgeMock.directSend.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("in-flight-refused.txt")] },
    });
    expect(await screen.findByText("in-flight-refused.txt")).toBeTruthy();
    await user.click(screen.getByTestId("chats-dm-send"));
    await waitFor(() => expect(rejectSend).toBeDefined());

    view.unmount();
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    await act(async () => {
      rejectSend(
        new Error(
          "Error invoking remote method 'desktop:direct-send': DirectMessageError [direct-final]: You can't message this person.",
        ),
      );
    });
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_life_4",
      }),
    );
  });

  it("preserves refreshOlder when reopening after both new messages and older-page attachment deletes, and across Try again", async () => {
    const user = userEvent.setup();
    const oldDoc = {
      attachmentId: "att_old_both",
      filename: "both-old.pdf",
      mimeType: "application/pdf",
      byteLength: 500,
      sha256: "a".repeat(64),
      previewable: false,
    };
    let directChanged!: () => void;
    bridgeMock.onDirectChanged.mockImplementation((listener: () => void) => {
      directChanged = listener;
      return () => undefined;
    });
    let rev = 1;
    let lastSeq = 2;
    let deleted = false;
    let failNextHistory = false;
    bridgeMock.directConversations.mockImplementation(async () => ({
      available: true,
      viewerId: VIEWER,
      scope: SCOPE,
      revision: rev,
      conversations: [conversation({ last: sent(lastSeq, "sam", `Msg ${lastSeq}`) })],
    }));
    bridgeMock.directHistory.mockImplementation(async ({ before }: { before?: number }) => {
      if (failNextHistory) {
        failNextHistory = false;
        throw UNREACHABLE("direct-history");
      }
      if (before !== undefined && before >= 2) {
        return {
          conversationId: "conversation-sam",
          messages: [
            deleted
              ? sent(1, "sam", "Attachment removed")
              : { ...sent(1, "sam", "Attachment: both-old.pdf"), attachments: [oldDoc] },
          ],
          more: false,
        };
      }
      return {
        conversationId: "conversation-sam",
        messages: [sent(lastSeq, "sam", `Msg ${lastSeq}`)],
        more: true,
      };
    });

    // Open Sam at rev 1, load older page (seq 1 with both-old.pdf), then unmount.
    const first = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    await user.click(await screen.findByTestId("chats-dm-older"));
    expect(await screen.findByText("both-old.pdf")).toBeTruthy();
    first.unmount();

    // While away, BOTH a new message (seq 3) arrives AND seq 1's attachment is deleted (rev 2).
    rev = 2;
    lastSeq = 3;
    deleted = true;
    await act(async () => {
      directChanged();
      await directStore().refresh();
    });

    // Reopen Sam: new-message refresh must NOT cancel/drop refreshOlder, so seq 1 is re-fetched and both-old.pdf disappears.
    const reopened = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={vi.fn()} />,
    );
    expect(await screen.findByText("Msg 3")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("both-old.pdf")).toBeNull());
    expect(await screen.findByText("Attachment removed")).toBeTruthy();
    reopened.unmount();

    // Now test transient failure during an older-page refresh + clicking Try again.
    deleted = false;
    rev = 3;
    await act(async () => {
      directChanged();
      await directStore().refresh();
    });
    const onError = vi.fn();
    render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={onError} />,
    );
    expect(await screen.findByText("both-old.pdf")).toBeTruthy();

    // Bump revision with a transient failure on the refresh; Try again must preserve refreshOlder=true.
    rev = 4;
    deleted = true;
    failNextHistory = true;
    act(() => directChanged());
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        expect.any(Function),
        undefined,
        expect.objectContaining({ identity: "direct-history:conversation-sam" }),
      ),
    );
    // Deleted attachment is still shown because the refresh failed.
    expect(screen.getByText("both-old.pdf")).toBeTruthy();

    const retryHistory = onError.mock.calls.at(-1)![2] as () => void;
    act(() => retryHistory());
    await waitFor(() => expect(screen.queryByText("both-old.pdf")).toBeNull());
    expect(await screen.findByText("Attachment removed")).toBeTruthy();
  });

  it("keeps staged attachment IDs alive across composer switches while a retryable send notice is active, and deletes them on notice dismiss or definitive failure", async () => {
    const user = userEvent.setup();
    const convSam = conversation({
      conversationId: "conversation-sam",
      person: sam,
      last: sent(1, "sam", "Hi"),
    });
    const convAna = conversation({
      conversationId: "conversation-ana",
      person: ana,
      last: sent(1, "ana", "Hey"),
    });
    signedIn([convSam, convAna]);
    bridgeMock.directHistory.mockImplementation(
      async ({ conversationId }: { conversationId: string }) => ({
        conversationId,
        messages: [sent(1, conversationId === "conversation-sam" ? "sam" : "ana", "Hi")],
        more: false,
      }),
    );
    bridgeMock.directDeleteStagedAttachment.mockResolvedValue(undefined);
    let uploadNum = 0;
    bridgeMock.directUploadAttachment.mockImplementation(async (input: { filename: string }) => ({
      attachmentId: `att_retry_${++uploadNum}`,
      filename: input.filename,
      mimeType: "text/plain",
      byteLength: 4,
      sha256: "e".repeat(64),
      previewable: false,
    }));

    const makeFile = (name: string) => {
      const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type: "text/plain" });
      Object.defineProperty(file, "arrayBuffer", {
        value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return file;
    };

    const onError = vi.fn();
    const view = render(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={onError} />,
    );
    await screen.findByTestId("chats-dm-composer");

    // (1) Send with attachment hits retryable error -> switch to Ana -> ID must NOT be deleted -> Try again succeeds!
    bridgeMock.directSend
      .mockRejectedValueOnce(UNREACHABLE("direct-send"))
      .mockResolvedValueOnce({ seq: 2 });

    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("retry-ok.txt")] },
    });
    expect(await screen.findByText("retry-ok.txt")).toBeTruthy();
    await user.click(screen.getByTestId("chats-dm-send"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    const retryOk = onError.mock.calls[0]![2] as () => void;

    view.rerender(
      <DirectConversationView conversationId="conversation-ana" variant="page" onError={onError} />,
    );
    await waitFor(() => expect(screen.getByTestId("chats-dm-title").textContent).toBe("Ana Diaz"));
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    await act(async () => {
      retryOk();
    });
    await waitFor(() => expect(bridgeMock.directSend).toHaveBeenCalledTimes(2));
    expect(bridgeMock.directSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationId: "conversation-sam",
        attachmentIds: ["att_retry_1"],
      }),
    );
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    // (2) Retryable error -> navigate away -> dismissing the notice deletes the abandoned staged ID.
    bridgeMock.directSend.mockRejectedValueOnce(UNREACHABLE("direct-send"));
    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("retry-dismiss.txt")] },
    });
    expect(await screen.findByText("retry-dismiss.txt")).toBeTruthy();
    await user.click(screen.getByTestId("chats-dm-send"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    const dismissNotice = (onError.mock.calls[1]![4] as { onDismiss?: () => void } | undefined)
      ?.onDismiss;
    expect(dismissNotice).toBeTypeOf("function");

    view.rerender(
      <DirectConversationView conversationId="conversation-sam" variant="page" onError={onError} />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("chats-dm-title").textContent).toBe("Sam Rivera"),
    );
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    act(() => dismissNotice!());
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_retry_2",
      }),
    );

    // (3) Retryable error -> navigate away -> Try again hits definitive refusal -> staged ID is deleted.
    bridgeMock.directDeleteStagedAttachment.mockClear();
    bridgeMock.directSend
      .mockRejectedValueOnce(UNREACHABLE("direct-send"))
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:direct-send': DirectMessageError [direct-final]: You can't message this person.",
        ),
      );
    fireEvent.change(screen.getByTestId("chats-dm-file-input"), {
      target: { files: [makeFile("retry-final.txt")] },
    });
    expect(await screen.findByText("retry-final.txt")).toBeTruthy();
    await user.click(screen.getByTestId("chats-dm-send"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(3));
    const retryFinal = onError.mock.calls[2]![2] as () => void;

    view.unmount();
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    await act(async () => {
      retryFinal();
    });
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_retry_3",
      }),
    );
  });

  it("protects New message retryable staged IDs across recipient switches and cleans them up when superseded by a new send", async () => {
    const user = userEvent.setup();
    signedIn([]);
    members([
      { memberId: "sam", name: "Sam Rivera" },
      { memberId: "ana", name: "Ana Diaz" },
    ]);
    bridgeMock.directResolve.mockImplementation(async ({ memberId }: { memberId: string }) => ({
      conversationId: null,
      person: memberId === "sam" ? sam : ana,
    }));
    bridgeMock.directDeleteStagedAttachment.mockResolvedValue(undefined);
    bridgeMock.directUploadAttachment.mockResolvedValue({
      attachmentId: "att_new_retry_1",
      filename: "sam-retry.txt",
      mimeType: "text/plain",
      byteLength: 4,
      sha256: "f".repeat(64),
      previewable: false,
    });
    bridgeMock.directStart
      .mockRejectedValueOnce(UNREACHABLE("direct-start"))
      .mockResolvedValueOnce({ conversationId: "conversation-ana", seq: 1 });

    const makeFile = (name: string) => {
      const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type: "text/plain" });
      Object.defineProperty(file, "arrayBuffer", {
        value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return file;
    };

    const onError = vi.fn();
    renderView(vi.fn(), onError, {
      variant: "page",
      initialNav: { level: "direct-new", memberId: "sam" },
    });
    const fileInput = (await screen.findByTestId("chats-dm-new-file-input")) as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [makeFile("sam-retry.txt")] } });
    expect(await screen.findByText("sam-retry.txt")).toBeTruthy();

    await user.click(screen.getByTestId("chats-dm-new-send"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    // Switch recipient from Sam to Ana while the retryable notice is active: staged ID stays protected.
    await user.click(screen.getByRole("button", { name: "Remove Sam Rivera" }));
    await user.click(await screen.findByText("Ana Diaz"));
    expect(screen.queryByTestId("chats-dm-new-staged-attachment")).toBeNull();
    expect(bridgeMock.directDeleteStagedAttachment).not.toHaveBeenCalled();

    // Sending a new message to Ana supersedes `direct-start:workspace-a` and deletes Sam's abandoned staged ID.
    await user.type(screen.getByTestId("chats-dm-new-composer"), "Hello Ana");
    await user.click(screen.getByTestId("chats-dm-new-send"));
    await waitFor(() =>
      expect(bridgeMock.directDeleteStagedAttachment).toHaveBeenCalledWith({
        viewerId: VIEWER,
        scope: SCOPE,
        attachmentId: "att_new_retry_1",
      }),
    );
  });
});
