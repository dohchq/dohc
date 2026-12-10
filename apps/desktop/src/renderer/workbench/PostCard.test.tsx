// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelThreadRecord } from "../../ipc/bridgeContract";
import { formatChatTime } from "../time";
import { PostCard, type PostData } from "./PostCard";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

afterEach(cleanup);

const thread: ChannelThreadRecord = {
  id: "thread-1",
  title: "Finished Book hotel",
  createdAtMs: 1,
  updatedAtMs: 2,
  channelId: "channel-1",
  messageCount: 1,
  lastReadSequence: 0,
  unreadCount: 1,
};

function card(data: PostData, onOpenPath?: (path: string) => void, onOpen = vi.fn()) {
  render(
    <PostCard
      thread={thread}
      data={data}
      reactionControls={{ reactions: [], viewerAuthorId: "ice", onToggle: vi.fn() }}
      onOpen={onOpen}
      {...(onOpenPath ? { onOpenPath } : {})}
    />,
  );
  return onOpen;
}

const opening = {
  presentation: { group: "fixture", hue: null, self: false },
  id: "message-1",
  authorKind: "automation" as const,
  authorDisplayName: "Stamp the finish date",
  authorOwnerDisplayName: "Ice",
  createdAtMs: 1,
  bodySnippet: "Finished Book hotel",
};

describe("PostCard for an automation's post", () => {
  it("draws the automation's mark and opens the automation that ran here without opening the post", () => {
    const onOpenPath = vi.fn();
    const onOpen = card(
      {
        openingMessage: {
          ...opening,
          automation: { automationId: "collection:Trip/Tasks#stamp", collectionPath: "Trip/Tasks" },
        },
        reactions: [],
        viewerAuthorId: "ice",
      },
      onOpenPath,
    );
    expect(
      screen.getByTitle("Stamp the finish date").querySelector("svg.lucide-zap"),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open automation" }));
    expect(onOpenPath).toHaveBeenCalledWith("Trip/Tasks/automations.yaml");
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("PostCard as a feed row", () => {
  const at = new Date(2026, 6, 8, 14, 43).getTime();
  const sam = {
    presentation: { group: "fixture", hue: null, self: false },
    id: "message-sam",
    authorKind: "human" as const,
    authorDisplayName: "Sam",
    createdAtMs: at,
  };
  function row(
    overrides: Partial<ChannelThreadRecord>,
    bodySnippet: string,
    reactions: PostData["reactions"] = [],
  ) {
    render(
      <PostCard
        thread={{ ...thread, unreadCount: 0, ...overrides }}
        data={{ openingMessage: { ...sam, bodySnippet }, reactions, viewerAuthorId: "ice" }}
        reactionControls={{ reactions, viewerAuthorId: "ice", onToggle: vi.fn() }}
        onOpen={vi.fn()}
        onToggleBookmark={vi.fn()}
      />,
    );
  }

  it("shows the thread's Work card on the meta line, and names the agent when someone else posted", () => {
    row(
      {
        title: "Fix the login redirect",
        work: {
          status: "working",
          url: "https://example.com/threads/7",
          messageId: "message-nova",
          authorDisplayName: "Nova",
          authorOwnerDisplayName: "Ada",
          reportedAtMs: at,
        },
      },
      "Fix the login redirect",
    );
    const footer = screen.getByTestId("chats-post-footer");
    const status = screen.getByTestId("chats-post-work");
    expect(footer.contains(status)).toBe(true);
    expect(status.getAttribute("data-status")).toBe("working");
    expect(status.textContent).toContain("Working");
    expect(screen.getByTestId("chats-post-work-reporter").textContent).toBe("Nova");
    expect(
      screen.getByTitle(`As reported by Nova, Ada's agent, ${formatChatTime(at).label}`),
    ).not.toBeNull();
    expect(screen.getByRole("button", { name: "Open example.com, as reported" })).not.toBeNull();
  });

  it("keeps deleted posts keyboard-openable through the stretched open button", async () => {
    const user = userEvent.setup();
    const onOpenPost = vi.fn();
    render(
      <PostCard
        thread={thread}
        data={{
          openingMessage: { ...sam, bodySnippet: "", deletedAtMs: at + 1 },
          reactions: [],
          viewerAuthorId: "ice",
        }}
        reactionControls={{ reactions: [], viewerAuthorId: "ice", onToggle: vi.fn() }}
        onOpen={onOpenPost}
      />,
    );
    const openTarget = screen.getByTestId("chats-post-open");
    openTarget.focus();
    await user.keyboard("{Enter}");
    expect(onOpenPost).toHaveBeenCalledTimes(1);
  });
});
