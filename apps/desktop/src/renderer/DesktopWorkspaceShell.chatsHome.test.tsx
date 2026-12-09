// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { makeBridge, renderShell } from "./DesktopWorkspaceShell.testHarness";

type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready" };

function homePost(body: string, id: string) {
  return {
    message: {
      presentation: { group: "fixture", hue: null, self: false },
      id,
      threadId: "thread-1",
      authorKind: "human",
      authorDisplayName: "Ada",
      body,
      createdAtMs: 1,
    },
    thread: {
      id: "thread-1",
      title: body,
      createdAtMs: 1,
      updatedAtMs: 1,
      channelId: "channel-1",
      messageCount: 1,
      lastReadSequence: 1,
      unreadCount: 0,
    },
    channel: { id: "channel-1", name: "general", slug: "general", kind: "channel" },
    reactions: [],
    matchedBy: ["channel"],
  };
}

describe("Home across a sign-in", () => {
  it("never reopens a Home page read while the same account signed in again", async () => {
    const listeners = new Set<(event: SessionEvent) => void>();
    const announce = (sessionKey: string, phase: SessionEvent["phase"]) =>
      act(() => {
        for (const listener of [...listeners]) listener({ sessionKey, phase });
      });
    const reopened = deferred<unknown>();
    const bridge = makeBridge(Promise.resolve(null));
    bridge.onCloudSessionChanged = vi.fn((listener: (event: SessionEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
    bridge.listPersonalChatFeed
      .mockResolvedValueOnce({
        items: [homePost("This computer's post", "message-1")],
        nextCursor: null,
      } as never)
      .mockImplementationOnce(() => reopened.promise as never);
    renderShell(bridge);
    const user = userEvent.setup();
    const openChats = async () => {
      const chatsButton = await screen.findByTestId("activity-chats");
      if (chatsButton.getAttribute("aria-pressed") !== "true") await user.click(chatsButton);
      await user.click(await screen.findByTestId("chats-open-tab"));
    };
    await screen.findByTestId("side-panel");
    announce("session-a", "changing");
    announce("session-a", "ready");

    announce("session-a", "changing");
    await openChats();
    expect(await screen.findByText("This computer's post")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Close Chats" }));
    await waitFor(() => expect(screen.queryByTestId("chats-personal-feed")).toBeNull());
    announce("session-a", "ready");

    await openChats();
    await screen.findByTestId("chats-personal-feed");
    expect(screen.queryByText("This computer's post")).toBeNull();
    await act(async () => {
      reopened.resolve({ items: [homePost("The account's post", "message-2")] });
      await reopened.promise;
    });
    expect(await screen.findByText("The account's post")).toBeTruthy();
    expect(screen.queryByText("This computer's post")).toBeNull();
  });
});
