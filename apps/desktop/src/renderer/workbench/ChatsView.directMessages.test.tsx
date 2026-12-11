import "../../testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { bridgeMock, renderView } from "./ChatsView.testHarness";
import { chatTabPath } from "./workbenchState";
import { initWindowFocus } from "../windowFocus";

// Direct messages live on the account's server, so every workspace lists the
// same People. Each conversation is between two people. Nothing is kept on
// this computer: while the server is away, the views say so with Try again.

const VIEWER = "me";
// Main gives each list a scope for its account and server. The window only passes it back.
const SCOPE = "a".repeat(64);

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

  it("refreshes already-loaded older pages on a revision bump, so an attachment deleted on an earlier page goes", async () => {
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

    // A delete on the earlier page bumps the revision without a new seq.
    rev = 2;
    deleted = true;
    act(() => directChanged());
    await waitFor(() => expect(screen.queryByText("old.pdf")).toBeNull());
    expect(await screen.findByText("Attachment removed")).toBeTruthy();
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
});
