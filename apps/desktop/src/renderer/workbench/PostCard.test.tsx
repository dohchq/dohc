// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelThreadRecord, WorkReferenceView } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { formatChatTime, formatShortTime } from "../time";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { PostCard, type PostData } from "./PostCard";
import { createWorkReferenceLinks, WorkReferences } from "./workReferences";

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

  it("names an automation from another computer without offering to open it", () => {
    card(
      {
        openingMessage: { ...opening, authorUserId: "ana", authorOwnerDisplayName: "Ana" },
        reactions: [],
        viewerAuthorId: "ice",
      },
      vi.fn(),
    );
    expect(screen.queryByRole("button", { name: "Open automation" })).toBeNull();
    fireEvent.focus(screen.getByTestId("chats-post-automation-badge"));
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toContain(
      "Ran on Ana's computer",
    );
  });
});

describe("PostCard for another person's agent", () => {
  it("names an unnamed agent by whose it is", () => {
    card({
      openingMessage: {
        presentation: { group: "agent-share", hue: null, self: false, connected: "unknown" },
        id: "message-agent",
        authorKind: "agent",
        authorDisplayName: "Agent",
        authorOwnerDisplayName: "Sam",
        createdAtMs: 1,
        bodySnippet: "The 9:11 train has seats.",
      },
      reactions: [],
      viewerAuthorId: "ice",
    });
    expect(screen.getByTestId("chats-post-author").textContent).toBe("Sam's agent");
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

  it("names the reporter by the report's message, so a same-named agent's later report is still named", () => {
    row(
      {
        title: "Fix the login redirect",
        work: {
          status: "waiting",
          messageId: "message-later",
          authorDisplayName: "Sam",
          reportedAtMs: at,
        },
      },
      "Fix the login redirect",
    );
    expect(screen.getByTestId("chats-post-work-reporter").textContent).toBe("Sam");
  });

  it("leaves the agent's name off its own post's Work card", () => {
    row(
      {
        title: "Fix the login redirect",
        work: {
          status: "done",
          messageId: "message-sam",
          authorDisplayName: "Sam",
          reportedAtMs: at,
        },
      },
      "Fix the login redirect",
    );
    expect(screen.getByTestId("chats-post-work").textContent).toContain("Done");
    expect(screen.queryByTestId("chats-post-work-reporter")).toBeNull();
    expect(screen.queryByTestId("chats-post-work-open")).toBeNull();
  });

  it("draws an untitled post's text in ink, with a short time in tabular numbers and no meta line", () => {
    row({ title: "Can we ship on Friday?" }, "Can we ship on Friday?");
    const text = screen.getByTestId("chats-post-title");
    expect(text.className).toContain("text-[14px] leading-[21px]");
    expect(text.className).not.toContain("font-semibold");
    const time = screen.getByTestId("chats-post-time");
    expect(time.textContent).toBe(formatShortTime(at));
    expect(time.getAttribute("dateTime")).toBe(new Date(at).toISOString());
    expect(time.className).toContain("tabular-nums");
    expect(time.className).not.toContain("font-mono");
    expect(screen.queryByTestId("chats-post-footer")).toBeNull();
  });

  it("draws a titled post's title over a muted excerpt", () => {
    row({ title: "Pricing page copy" }, "Draft is ready.");
    expect(screen.getByTestId("chats-post-title").className).toContain("font-semibold");
    expect(screen.getByTestId("chats-post-excerpt").className).toContain("text-muted");
  });

  it("shows an unanswered question and the comment count as glyphs a screen reader names", () => {
    row({ messageCount: 5, openDecisionCount: 1 }, "Launch checklist");
    const meta = screen.getByTestId("chats-post-footer");
    expect(meta.querySelector('[role="img"][aria-label="Unanswered"]')).not.toBeNull();
    expect(screen.queryByText("Unanswered")).toBeNull();
    const comments = screen.getByRole("img", { name: "4 comments" });
    expect(comments.textContent).toBe("4");
  });

  it("shows reactions on the meta line and names one comment in the singular", () => {
    row({ messageCount: 2 }, "Launch checklist", [
      {
        reactionId: "reaction-1",
        messageId: "message-sam",
        threadId: "thread-1",
        emoji: "👍",
        authorId: "ana",
        authorKind: "human",
        authorDisplayName: "Ana",
      },
    ]);
    expect(
      screen
        .getByTestId("chats-post-footer")
        .contains(screen.getByTestId("chats-post-reaction-pill")),
    ).toBe(true);
    expect(screen.getByRole("img", { name: "1 comment" })).toBeTruthy();
  });

  it("styles the viewer's own reaction pill as active and strips raw markdown from heading and excerpt", () => {
    row(
      { title: "### **Release** plan" },
      "### **Release** plan\nCheck `notes.md` and **ship** @[work:" + "A".repeat(43) + "]",
      [
        {
          reactionId: "reaction-mine",
          messageId: "message-sam",
          threadId: "thread-1",
          emoji: "👍",
          authorId: "ice",
          authorKind: "human",
          authorDisplayName: "Ice",
        },
      ],
    );
    const pill = screen.getByTestId("chats-post-reaction-pill");
    expect(pill.className).toContain("border-accent/60");
    expect(pill.className).toContain("bg-accent/15");
    expect(pill.className).toContain("text-ink");
    expect(screen.getByTestId("chats-post-title").textContent).toBe("Release plan");
    const excerpt = screen.getByTestId("chats-post-excerpt");
    expect(excerpt.textContent).not.toContain("**");
    expect(excerpt.textContent).not.toContain("`");
    expect(excerpt.textContent).toContain("notes.md");
    expect(screen.getByTestId("chats-post-excerpt-work-link")).toBeTruthy();
  });

  it("keeps its toolbar in the Tab order, ending with Save as file", async () => {
    const user = userEvent.setup();
    row({}, "Launch checklist");
    const toolbar = screen.getByTestId("chats-post-message-toolbar");
    const classes = toolbar.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["opacity-0", "pointer-events-none"]));
    for (const shown of ["group-hover", "group-focus-within", "has-[[popover]]"]) {
      expect(classes).toEqual(
        expect.arrayContaining([`${shown}:opacity-100`, `${shown}:pointer-events-auto`]),
      );
    }
    // Inside the row's own box: the list paints each row in its own box.
    expect(classes).toEqual(expect.arrayContaining(["top-1", "right-9"]));
    // The row's keyboard focus is drawn inside it, for the same reason.
    expect(screen.getByTestId("chats-post-card").className.split(" ")).toContain("dohc-row-open");
    await user.tab();
    const openTarget = screen.getByTestId("chats-post-open");
    expect(openTarget.className.split(" ")).toContain("dohc-row-open-target");
    expect(document.activeElement).toBe(openTarget);
    for (const id of ["chats-post-like", "chats-post-comment", "chats-post-bookmark"]) {
      await user.tab();
      expect(document.activeElement).toBe(screen.getByTestId(id));
      expect(toolbar.contains(document.activeElement)).toBe(true);
    }
    await user.tab();
    expect(document.activeElement).toBe(document.body);
  });

  it("lets interactive WorkRef chips in title and excerpt peek and open without opening the post", async () => {
    const user = userEvent.setup();
    const pageRef = "P".repeat(43);
    const groupRef = "G".repeat(43);
    const missingRef = "M".repeat(43);
    const openWork = vi.fn();
    const onOpenPost = vi.fn();
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText: vi.fn(async () => ({
        text: "---\ntitle: Kyoto itinerary\n---\n\nMorning train at 08:30.\n",
        truncated: false,
      })),
    } as unknown as ReturnType<typeof bridge>);
    const views: Record<string, WorkReferenceView> = {
      [pageRef]: {
        reference: pageRef,
        kind: "file",
        label: "plans/trip.md",
        open: { to: "file", path: "plans/trip.md" },
      },
      [groupRef]: {
        reference: groupRef,
        kind: "chat",
        label: "Trip",
        open: { to: "chat-channel", channel: "c-trip" },
      },
      [missingRef]: {
        reference: missingRef,
        kind: null,
        label: "",
        open: null,
      },
    };
    const links = createWorkReferenceLinks(
      "ws-1",
      { open: openWork, failed: vi.fn() },
      async (refs) => refs.map((id) => views[id]!),
    );

    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <WorkReferences.Provider value={links}>
          <PostCard
            thread={{
              ...thread,
              unreadCount: 0,
              title: `Plans in @[work:${groupRef}]`,
            }}
            data={{
              openingMessage: {
                ...sam,
                bodySnippet: `Plans in @[work:${groupRef}]\nCheck @[work:${pageRef}] and @[work:${missingRef}]`,
              },
              reactions: [],
              viewerAuthorId: "ice",
            }}
            reactionControls={{ reactions: [], viewerAuthorId: "ice", onToggle: vi.fn() }}
            onOpen={onOpenPost}
            poll={<button type="button">Vote Friday</button>}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );

    const groupChip = await waitFor(() => screen.getByRole("button", { name: "Open Trip" }));
    const pageChip = await waitFor(() => screen.getByRole("button", { name: "Open trip.md" }));
    const unavailable = await waitFor(() => screen.getByText("Unavailable"));
    expect(unavailable.closest("button")).toBeNull();

    // Focusing the Page chip opens its peek card without opening the post.
    fireEvent.focus(pageChip);
    const peek = await waitFor(() => screen.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(peek.textContent).toContain("Kyoto itinerary"));
    expect(onOpenPost).not.toHaveBeenCalled();

    // Clicking either interactive chip opens the referenced work and never opens the post.
    await user.click(groupChip);
    await waitFor(() =>
      expect(openWork).toHaveBeenCalledWith({ to: "chat-channel", channel: "c-trip" }),
    );
    expect(onOpenPost).not.toHaveBeenCalled();

    await user.click(pageChip);
    await waitFor(() =>
      expect(openWork).toHaveBeenCalledWith({ to: "file", path: "plans/trip.md" }),
    );
    expect(onOpenPost).not.toHaveBeenCalled();

    // Poll stays above the stretch and clicking it does not open the post.
    expect(screen.getByTestId("chats-post-poll").hasAttribute("data-row-above")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Vote Friday" }));
    expect(onOpenPost).not.toHaveBeenCalled();

    // Clicking an unavailable chip or the post-open control opens the post once.
    await user.click(unavailable);
    expect(onOpenPost).toHaveBeenCalledTimes(1);

    // chats-post-open lives inside chats-thread so existing chats-thread click locators hit a descendant.
    expect(screen.getByTestId("chats-thread").contains(screen.getByTestId("chats-post-open"))).toBe(
      true,
    );
    await user.click(screen.getByTestId("chats-post-open"));
    expect(onOpenPost).toHaveBeenCalledTimes(2);

    // Title and excerpt stay above the stretch for drag-selection, and a click ending a selection does not open the post.
    const titleEl = screen.getByTestId("chats-post-title");
    const excerptEl = screen.getByTestId("chats-post-excerpt");
    expect(titleEl.hasAttribute("data-row-above")).toBe(true);
    expect(excerptEl.hasAttribute("data-row-above")).toBe(true);
    const range = document.createRange();
    range.selectNodeContents(titleEl.firstChild!);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.click(titleEl, { detail: 1 });
    expect(onOpenPost).toHaveBeenCalledTimes(2);
    sel.removeAllRanges();
    fireEvent.click(titleEl, { detail: 1 });
    expect(onOpenPost).toHaveBeenCalledTimes(3);
  });

  it("gives a post titled with a single WorkRef a distinct accessible name from its chip", async () => {
    const pageRef = "Q".repeat(43);
    const links = createWorkReferenceLinks("ws-1", { open: vi.fn(), failed: vi.fn() }, async () => [
      {
        reference: pageRef,
        kind: "file",
        label: "plans/trip.md",
        open: { to: "file", path: "plans/trip.md" },
      },
    ]);
    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <WorkReferences.Provider value={links}>
          <PostCard
            thread={{ ...thread, title: `@[work:${pageRef}]` }}
            data={{
              openingMessage: { ...sam, bodySnippet: `@[work:${pageRef}]` },
              reactions: [],
              viewerAuthorId: "ice",
            }}
            reactionControls={{ reactions: [], viewerAuthorId: "ice", onToggle: vi.fn() }}
            onOpen={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => screen.getByRole("button", { name: "Open trip.md" }));
    const openPost = screen.getByTestId("chats-post-open");
    expect(openPost.getAttribute("aria-label")).toBe("Open post");
    expect(screen.getAllByRole("button", { name: "Open trip.md" })).toEqual([chip]);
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
