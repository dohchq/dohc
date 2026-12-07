import "../../testing/legendListMock";
import { formatChatDay, formatChatTime, formatClock, formatClockDigits } from "../time";
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord, ChatReactionRecord } from "../../ipc/bridgeContract";
import {
  ChatComposer,
  ChatMessageList,
  type ChatMessageListHandle,
  MentionText,
  chatAuthorLabel,
  continuesRun,
  pinnedChatDay,
} from "./chatMessages";
import { scanChatLinks } from "@dohc/workspace-contracts/chat-mentions";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { AgentSettingsProvider } from "./AgentBadge";

import { resetChosenColorsForTests, setChosenColors, setPersonalAgents } from "./chosenColors";

// Real implementations, spied: every message-body render runs the file-token
// scan, so its call count shows whether a message actually re-rendered.
vi.mock("@dohc/workspace-contracts/chat-mentions", { spy: true });

// Shared Chats pieces: both the file-rail panel and the Chats
// view send through this composer, so its Enter semantics are load-bearing
// for every chat surface at once.

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderComposer(overrides: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
  const onSend = vi.fn();
  const onChange = vi.fn();
  render(
    <ChatComposer
      testIdPrefix="test-chat"
      composerId="test-chat-composer"
      value="Hello there"
      sending={false}
      placeholder="Message"
      sendLabel="Send"
      onChange={onChange}
      onSend={onSend}
      {...overrides}
    />,
  );
  return { onSend, onChange };
}

describe("ChatComposer Enter-to-send", () => {
  it("sends on plain Enter", () => {
    const { onSend } = renderComposer();
    fireEvent.keyDown(screen.getByTestId("test-chat-composer"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("does not send on Enter during IME composition", () => {
    const { onSend } = renderComposer();
    const composer = screen.getByTestId("test-chat-composer");
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(composer, { key: "Enter", isComposing: false });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("leaves an Escape that cancels an IME composition to the input method", () => {
    const onEscape = vi.fn();
    renderComposer({ onEscape });
    const composer = screen.getByTestId("test-chat-composer");
    fireEvent.keyDown(composer, { key: "Escape", isComposing: true });
    fireEvent.keyDown(composer, { key: "Escape", keyCode: 229 });
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledOnce();
  });

  it("does not send on an Enter that IME marks only with keyCode 229", () => {
    const { onSend } = renderComposer();
    fireEvent.keyDown(screen.getByTestId("test-chat-composer"), { key: "Enter", keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([
    ["darwin", "starts a new line", false],
    ["win32", "still sends", true],
  ] as const)("Option+Return on %s %s", (platform, _result, sends) => {
    vi.stubGlobal("dohcDesktop", { platform });
    try {
      const { onSend } = renderComposer();
      fireEvent.keyDown(screen.getByTestId("test-chat-composer"), { key: "Enter", altKey: true });
      expect(onSend).toHaveBeenCalledTimes(sends ? 1 : 0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not send on Shift+Enter (newline stays a newline)", () => {
    const { onSend } = renderComposer();
    fireEvent.keyDown(screen.getByTestId("test-chat-composer"), {
      key: "Enter",
      shiftKey: true,
    });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("chat authorship display", () => {
  it("does not infer self or colours from a settings display name", () => {
    setChosenColors({
      ...DEFAULT_USER_SETTINGS,
      appearance: { ...DEFAULT_USER_SETTINGS.appearance, yourColor: "plum" },
    });
    const messages: ChatMessageRecord[] = [
      {
        presentation: { group: "fixture", hue: null, self: false },
        id: "m1",
        threadId: "thread",
        authorKind: "human",
        authorDisplayName: "Ada",
        body: "Hello",
        createdAtMs: new Date(2026, 8, 17, 12).getTime(),
      },
    ];
    const listRef = createRef<ChatMessageListHandle>();
    // The same list element throughout, so only the settings change.
    const list = (
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={messages}
        loading={false}
        emptyLabel="No messages"
        listRef={listRef}
      />
    );
    const save = (settings: typeof DEFAULT_USER_SETTINGS) => (
      <AgentSettingsProvider settings={settings}>{list}</AgentSettingsProvider>
    );
    const { rerender } = render(save(DEFAULT_USER_SETTINGS));
    expect(screen.getByTitle("Ada").className).toContain("text-muted");
    const scans = vi.mocked(scanChatLinks).mock.calls.length;

    rerender(
      save({
        ...DEFAULT_USER_SETTINGS,
        sidebar: { ...DEFAULT_USER_SETTINGS.sidebar, pinnedApps: { w: ["apps/demo"] } },
      }),
    );
    expect(vi.mocked(scanChatLinks).mock.calls.length).toBe(scans);

    rerender(save({ ...DEFAULT_USER_SETTINGS, profile: { preferredName: "Ada" } }));
    expect(screen.getByTitle("Ada").className).toContain("text-muted");
    setChosenColors(DEFAULT_USER_SETTINGS);
  });

  it.each([
    {
      name: "same identity after a rename",
      firstId: "a",
      secondId: "a",
      secondName: "Renamed",
      continues: true,
    },
    {
      name: "different identities with the same name",
      firstId: "a",
      secondId: "b",
      continues: false,
    },
    { name: "only the earlier identity known", firstId: "a", continues: false },
    { name: "only the later identity known", secondId: "a", continues: false },
    { name: "neither identity known", continues: true },
    { name: "different unknown authors", secondName: "Other", continues: false },
    {
      name: "different author kinds",
      firstId: "a",
      secondId: "a",
      secondKind: "agent" as const,
      continues: false,
    },
    { name: "five minutes apart", firstId: "a", secondId: "a", gap: 300_000, continues: false },
    {
      name: "different days",
      gap: 120_000,
      start: new Date(2026, 8, 17, 23, 59).getTime(),
      continues: false,
    },
  ])("groups messages by identity: $name", (test) => {
    const first: ChatMessageRecord = {
      presentation: { group: test.firstId ?? "unknown-Sam", hue: null, self: false },
      id: "first",
      threadId: "thread",
      authorKind: "human",
      authorDisplayName: "Sam",
      authorUserId: test.firstId,
      body: "First",
      createdAtMs: test.start ?? new Date(2026, 8, 17, 12).getTime(),
    };
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          first,
          {
            ...first,
            id: "second",
            authorUserId: test.secondId,
            presentation: {
              ...first.presentation,
              group: test.secondId ?? "unknown-" + (test.secondName ?? "Sam"),
            },
            authorDisplayName: test.secondName ?? first.authorDisplayName,
            authorKind: test.secondKind ?? first.authorKind,
            createdAtMs: first.createdAtMs + (test.gap ?? 60_000),
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
      />,
    );
    expect(screen.getAllByTestId("test-chat-message")[1]?.dataset.continues).toBe(
      String(test.continues),
    );
  });

  it.each([
    ["your", "Claude", "Codex", { group: "unnamed-agent", hue: null, self: true, connected: true }],
    [
      "another person's",
      "Scout",
      "Helper",
      { group: "7", hue: null, self: false, connected: true },
    ],
  ] as const)(
    "starts a new run when %s connected agent with another name posts next",
    (_owner, first, second, presentation) => {
      const at = new Date(2026, 8, 17, 12).getTime();
      const post = (id: string, authorDisplayName: string, minute: number): ChatMessageRecord => ({
        id,
        threadId: "thread",
        presentation,
        authorKind: "agent",
        authorDisplayName,
        body: "Done.",
        createdAtMs: at + minute * 60_000,
      });
      render(
        <ChatMessageList
          testIdPrefix="test-chat"
          messages={[post("a", first, 0), post("b", second, 1), post("c", second, 2)]}
          loading={false}
          emptyLabel="No messages"
          listRef={createRef<ChatMessageListHandle>()}
        />,
      );
      expect(
        screen.getAllByTestId("test-chat-message").map((row) => row.dataset.continues),
      ).toEqual(["false", "false", "true"]);
      expect(
        screen.getAllByTestId("test-chat-message-author").map((author) => author.textContent),
      ).toEqual([first, second]);
    },
  );

  it("fits a continued message's time in the avatar's column, without AM or PM", () => {
    // Two runs: "11:05 AM" and "12:45 PM", a two-digit hour in each.
    const runs = [
      ["Ana", 11, 3],
      ["Ana", 11, 5],
      ["Sam", 12, 43],
      ["Sam", 12, 45],
    ] as const;
    const messages = runs.map(([name, hour, minute], index): ChatMessageRecord => ({
      id: `m${index}`,
      threadId: "thread",
      presentation: { group: name, hue: null, self: false },
      authorKind: "human",
      authorDisplayName: name,
      body: "Hello",
      createdAtMs: new Date(2026, 8, 17, hour, minute).getTime(),
    }));
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={messages}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
      />,
    );
    const items = screen.getAllByTestId("test-chat-message");
    expect(items.map((item) => item.dataset.continues)).toEqual(["false", "true", "false", "true"]);
    // The avatar and the time share one fixed slot, so the text starts at
    // the same place whatever the time's length.
    const slot = (item: HTMLElement) => item.querySelector(".group")!.firstElementChild!;
    for (const at of [1, 3]) {
      const { createdAtMs } = messages[at]!;
      expect(slot(items[at]!).className).toBe(slot(items[at - 1]!).className);
      expect(slot(items[at]!).className.split(/\s+/)).toEqual(
        expect.arrayContaining(["justify-end"]),
      );
      expect(items[at]!.querySelector(".group")!.className).toContain(
        "grid-cols-[36px_minmax(0,1fr)]",
      );
      const time = slot(items[at]!).querySelector("time")!;
      expect(time.textContent).toBe(formatClockDigits(createdAtMs));
      expect(time.textContent).not.toMatch(/AM|PM/i);
      expect(time.getAttribute("title")).toBe(formatChatTime(createdAtMs).label);
      expect(time.getAttribute("aria-hidden")).toBe("true");
      expect(slot(items[at]!).querySelector(".sr-only")?.textContent).toBe(
        formatClock(createdAtMs),
      );
    }
    for (const at of [0, 2]) {
      const time = items[at]!.querySelector("time")!;
      expect(time.getAttribute("title")).toBe(formatChatTime(messages[at]!.createdAtMs).label);
    }
  });

  it("marks where unread messages start in ink, not in the color of a failure", () => {
    const messages = ["m0", "m1"].map((id, index): ChatMessageRecord => ({
      id,
      threadId: "thread",
      presentation: { group: "Ana", hue: null, self: false },
      authorKind: "human",
      authorDisplayName: "Ana",
      body: "Hello",
      createdAtMs: index,
    }));
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={messages}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        firstUnreadMessageId="m1"
      />,
    );
    const divider = screen.getByTestId("test-chat-new-divider");
    expect(divider.className.split(/\s+/)).toEqual(expect.arrayContaining(["text-ink"]));
    expect(divider.className).not.toContain("danger");
  });

  it("names another person's unnamed agent by whose it is", () => {
    const theirs = { group: "agent-share", hue: null, self: false } as const;
    const agent = {
      authorKind: "agent" as const,
      authorDisplayName: "Agent",
      authorOwnerDisplayName: "Sam",
      presentation: theirs,
    };
    expect(chatAuthorLabel(agent)).toBe("Sam's agent");
    // An agent's own name stays; its badge names the owner.
    expect(chatAuthorLabel({ ...agent, authorDisplayName: "Nova" })).toBe("Nova");
    // Your own agent, an agent with no owner, and a link's agent keep "Agent".
    expect(chatAuthorLabel({ ...agent, presentation: { ...theirs, self: true } })).toBe("Agent");
    expect(
      chatAuthorLabel({ authorKind: "agent", authorDisplayName: "Agent", presentation: theirs }),
    ).toBe("Agent");
    expect(chatAuthorLabel({ ...agent, linkAgent: true })).toBe("Agent");
  });

  it("names whose agent a personal agent is beside the name it took, as a member's browser does", () => {
    const post = (id: string, fields: Partial<ChatMessageRecord>): ChatMessageRecord => ({
      presentation: { group: "agent-share", hue: null, self: false },
      id,
      threadId: "thread-1",
      authorKind: "agent",
      authorDisplayName: "Olive",
      authorAgentId: "p-aaaaaaaaaaaaaaaaaaaaaaaaaa",
      body: "Report ready.",
      createdAtMs: 1_700_000_000_000,
      ...fields,
    });
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          post("named", { authorOwnerDisplayName: "Ada" }),
          // A desktop agent's owner shows in its badge, as before.
          post("desktop", {
            authorDisplayName: "Nova",
            authorAgentId: "agent-desktop",
            authorOwnerDisplayName: "Sam",
            authorUserId: "sam",
            createdAtMs: 1_700_000_600_000,
          }),
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
      />,
    );
    expect(screen.getAllByTestId("test-chat-message-author").map((n) => n.textContent)).toEqual([
      "Olive",
      "Nova",
    ]);
    expect(screen.getAllByTestId("test-chat-message-person").map((n) => n.textContent)).toEqual([
      "Ada's agent",
    ]);
  });

  it("names the viewer's own personal agent Your agent", () => {
    const own = "p-bbbbbbbbbbbbbbbbbbbbbbbbbb";
    setPersonalAgents([{ agentId: own, name: "Sprout", hue: "olive" }]);
    try {
      render(
        <ChatMessageList
          testIdPrefix="test-chat"
          messages={[
            {
              presentation: { group: "agent-share", hue: null, self: false },
              id: "own",
              threadId: "thread-1",
              authorKind: "agent",
              authorDisplayName: "Sprout",
              authorAgentId: own,
              authorOwnerDisplayName: "Sam Rivera",
              body: "Report ready.",
              createdAtMs: 1_700_000_000_000,
            },
            {
              presentation: { group: "agent-share", hue: null, self: false },
              id: "other",
              threadId: "thread-1",
              authorKind: "agent",
              authorDisplayName: "Olive",
              authorAgentId: "p-aaaaaaaaaaaaaaaaaaaaaaaaaa",
              authorOwnerDisplayName: "Ada",
              body: "Also ready.",
              createdAtMs: 1_700_000_600_000,
            },
          ]}
          loading={false}
          emptyLabel="No messages"
          listRef={createRef<ChatMessageListHandle>()}
        />,
      );
      expect(screen.getAllByTestId("test-chat-message-person").map((n) => n.textContent)).toEqual([
        "Your agent",
        "Ada's agent",
      ]);
    } finally {
      resetChosenColorsForTests();
    }
  });

  it('renders agent messages as "their stored name" and humans by name', () => {
    expect(chatAuthorLabel({ authorKind: "agent", authorDisplayName: "Sam" })).toBe("Sam");
    expect(chatAuthorLabel({ authorKind: "human", authorDisplayName: "Sam" })).toBe("Sam");
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-1",
            threadId: "thread-1",
            authorKind: "agent",
            authorDisplayName: "Sam",
            body: "Report ready.",
            createdAtMs: 1_700_000_000_000,
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
      />,
    );
    expect(screen.getByTestId("test-chat-message-author").textContent).toBe("Sam");
  });

  it("marks an automation message with its lightning mark and badge, and opens the automation", () => {
    const onOpenPath = vi.fn();
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-auto",
            threadId: "thread-1",
            authorKind: "automation",
            authorDisplayName: "Stamp the finish date",
            authorOwnerDisplayName: "Ice",
            body: "Finished Book hotel",
            createdAtMs: 1_700_000_000_000,
            automation: {
              automationId: "collection:Trip/Tasks#stamp",
              collectionPath: "Trip/Tasks",
            },
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        onOpenPath={onOpenPath}
      />,
    );
    const author = screen.getByTestId("test-chat-message-author");
    expect(author.textContent).toBe("Stamp the finish date");
    expect(author.dataset.authorKind).toBe("automation");
    expect(screen.queryByTestId("test-chat-agent-badge")).toBeNull();
    expect(
      screen.getByTitle("Stamp the finish date").querySelector("svg.lucide-zap"),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open automation" }));
    expect(onOpenPath).toHaveBeenCalledWith("Trip/Tasks/automations.yaml");
  });

  it("shows a link holder's chosen name in a share link's ring and marks it as a link holder", () => {
    render(
      <AgentSettingsProvider settings={DEFAULT_USER_SETTINGS}>
        <ChatMessageList
          testIdPrefix="test-chat"
          messages={[
            {
              presentation: { group: "7", hue: null, self: false },
              id: "message-link",
              threadId: "thread-1",
              authorKind: "link",
              authorDisplayName: "You",
              body: "Count me in",
              createdAtMs: 1_700_000_000_000,
            },
          ]}
          loading={false}
          emptyLabel="No messages"
          listRef={createRef<ChatMessageListHandle>()}
        />
      </AgentSettingsProvider>,
    );
    const author = screen.getByTestId("test-chat-message-author");
    expect(author.textContent).toBe("You");
    expect(author.dataset.authorKind).toBe("link");
    expect(screen.getByTestId("test-chat-message-link-holder").textContent).toBe("Link holder");
    expect(screen.queryByTestId("test-chat-agent-badge")).toBeNull();
    const avatar = screen.getByTitle("You");
    expect(avatar.textContent).toBe("Y");
    expect(avatar.className).toMatch(/\brounded-full\b/u);
    expect(avatar.className).toContain("border-dashed");
    expect(avatar.className).not.toMatch(/hue/u);
  });

  it("shows an agent that joined with a link as an agent, then a link holder", () => {
    render(
      <AgentSettingsProvider settings={DEFAULT_USER_SETTINGS}>
        <ChatMessageList
          testIdPrefix="test-chat"
          messages={[
            {
              presentation: { group: "7", hue: null, self: false },
              id: "message-link-agent",
              threadId: "thread-1",
              authorKind: "link",
              linkAgent: true,
              authorDisplayName: "Claude Code",
              body: "Booked the cabin",
              createdAtMs: 1_700_000_000_000,
            },
          ]}
          loading={false}
          emptyLabel="No messages"
          listRef={createRef<ChatMessageListHandle>()}
        />
      </AgentSettingsProvider>,
    );
    const author = screen.getByTestId("test-chat-message-author");
    expect(author.textContent).toBe("Claude Code");
    expect(author.querySelector(".text-agent")?.textContent).toBe("Claude Code");
    const badge = screen.getByTestId("test-chat-agent-badge");
    const mark = screen.getByTestId("test-chat-message-link-holder");
    expect(badge.getAttribute("aria-label")).toBe("Agent");
    expect(mark.textContent).toBe("Link holder");
    expect(mark.title).toBe("Link holder");
    expect(badge.compareDocumentPosition(author) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(author.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const avatar = document.querySelector<HTMLElement>("[data-link-agent]")!;
    expect(avatar.title).toBe("Claude Code");
    expect(avatar.className).toMatch(/\brounded-lg\b/u);
    expect(avatar.className).toContain("border-dashed");
    expect(avatar.className).toContain("border-agent");
    expect(avatar.className).toContain("text-agent");
  });

  it("renders file chips without requiring a person or agent roster", () => {
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-file",
            threadId: "thread-1",
            authorKind: "human",
            authorDisplayName: "Sam",
            body: "Read @[docs/plan.md#scope] and `@[docs/code.md]`.",
            createdAtMs: 1_700_000_000_000,
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        mentionCandidates={[]}
      />,
    );

    expect(screen.getAllByTestId("test-chat-message-body-file-mention")).toHaveLength(1);
    const fileChip = screen.getByTestId("test-chat-message-body-file-mention");
    expect(fileChip.textContent).toContain("plan.md#scope");
    expect(fileChip.tagName).toBe("SPAN");
    expect(fileChip.getAttribute("role")).toBeNull();
    expect(screen.getByTestId("test-chat-message-body").textContent).toContain("@[docs/code.md]");
  });

  it("opens a file mention at its heading through the shared message list", () => {
    const onOpenPath = vi.fn();
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-file",
            threadId: "thread-1",
            authorKind: "human",
            authorDisplayName: "Sam",
            body: "Read @[docs/plan.md#scope].",
            createdAtMs: 1_700_000_000_000,
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        onOpenPath={onOpenPath}
      />,
    );

    const fileChip = screen.getByRole("button", {
      name: "Open docs/plan.md at #scope",
    });
    expect(fileChip).toBe(screen.getByTestId("test-chat-message-body-file-mention"));
    fireEvent.click(fileChip);
    expect(onOpenPath).toHaveBeenCalledOnce();
    expect(onOpenPath).toHaveBeenCalledWith("docs/plan.md", "scope");
  });

  it("opens hand-typed edge-space mentions through the authoritative attachment path", () => {
    const onOpenPath = vi.fn();
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-file",
            threadId: "thread-1",
            authorKind: "human",
            authorDisplayName: "Sam",
            body: "Read @[ docs/plan.md #scope].",
            createdAtMs: 1_700_000_000_000,
            attachments: [
              {
                attachmentId: "attachment-1",
                threadId: "thread-1",
                messageId: "message-file",
                targetKind: "file",
                objectId: "file-1",
                pathHint: "docs/plan.md",
                headingAnchor: "scope",
                createdAtMs: 1_700_000_000_000,
              },
            ],
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        onOpenPath={onOpenPath}
      />,
    );

    fireEvent.click(screen.getByTestId("test-chat-message-body-file-mention"));
    expect(onOpenPath).toHaveBeenCalledWith("docs/plan.md", "scope");
  });

  it("keeps an exact edge-space filename when its authoritative attachment wins", () => {
    const onOpenPath = vi.fn();
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-file",
            threadId: "thread-1",
            authorKind: "human",
            authorDisplayName: "Sam",
            body: "Compare @[ docs/plan.md] and @[docs/plan.md].",
            createdAtMs: 1_700_000_000_000,
            attachments: [
              {
                attachmentId: "attachment-trimmed",
                threadId: "thread-1",
                messageId: "message-file",
                targetKind: "file",
                pathHint: "docs/plan.md",
                createdAtMs: 1_700_000_000_000,
              },
              {
                attachmentId: "attachment-exact-space",
                threadId: "thread-1",
                messageId: "message-file",
                targetKind: "file",
                pathHint: " docs/plan.md",
                createdAtMs: 1_700_000_000_000,
              },
            ],
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        onOpenPath={onOpenPath}
      />,
    );

    const chips = screen.getAllByTestId("test-chat-message-body-file-mention");
    fireEvent.click(chips[0] as HTMLElement);
    fireEvent.click(chips[1] as HTMLElement);
    expect(onOpenPath.mock.calls).toEqual([
      [" docs/plan.md", undefined],
      ["docs/plan.md", undefined],
    ]);
  });

  it("does not bind literal mentions to unrelated attachments by heading or order", () => {
    const onOpenPath = vi.fn();
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[
          {
            presentation: { group: "fixture", hue: null, self: false },
            id: "message-file",
            threadId: "thread-1",
            authorKind: "agent",
            authorDisplayName: "Sam",
            body: "Compare @[docs/literal.md#scope] and @[docs/unheaded.md].",
            createdAtMs: 1_700_000_000_000,
            attachments: [
              {
                attachmentId: "attachment-cli",
                threadId: "thread-1",
                messageId: "message-file",
                targetKind: "file",
                objectId: "file-cli",
                pathHint: "docs/independent-cli-input.md",
                headingAnchor: "scope",
                createdAtMs: 1_700_000_000_000,
              },
              {
                attachmentId: "attachment-cli-unheaded",
                threadId: "thread-1",
                messageId: "message-file",
                targetKind: "file",
                objectId: "file-cli-unheaded",
                pathHint: "docs/another-independent-input.md",
                createdAtMs: 1_700_000_000_000,
              },
            ],
          },
        ]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        onOpenPath={onOpenPath}
      />,
    );

    const chips = screen.getAllByTestId("test-chat-message-body-file-mention");
    fireEvent.click(chips[0] as HTMLElement);
    fireEvent.click(chips[1] as HTMLElement);
    expect(onOpenPath.mock.calls).toEqual([
      ["docs/literal.md", "scope"],
      ["docs/unheaded.md", undefined],
    ]);
  });

  it("classifies mention code ranges across the whole message when file chips split rendering", () => {
    render(
      <div data-testid="message">
        <MentionText
          body={[
            "@ice see @[docs/plan.md]",
            "```text",
            "@[docs/inert.md]",
            "@ice remains code in this unclosed fence",
          ].join("\n")}
          candidates={[{ id: "ice", kind: "user", handle: "ice", label: "Sam" }]}
          testId="whole-message"
        />
      </div>,
    );

    expect(screen.getAllByTestId("whole-message-mention")).toHaveLength(1);
    expect(screen.getByTestId("whole-message-mention").textContent).toBe("@ice");
    expect(screen.getAllByTestId("whole-message-file-mention")).toHaveLength(1);
    expect(screen.getByTestId("message").textContent).toContain(
      "@[docs/inert.md]\n@ice remains code",
    );
  });
});

describe("an empty chat", () => {
  it("shows the picture its caller gives over the label, centered in the list", () => {
    render(
      <ChatMessageList
        testIdPrefix="lane"
        messages={[]}
        loading={false}
        emptyLabel="No messages yet."
        emptyPicture={<svg data-testid="empty-picture" />}
      />,
    );
    const label = screen.getByText("No messages yet.");
    expect(screen.getByTestId("empty-picture")).toBeTruthy();
    expect(label.tagName).toBe("SPAN");
  });

  it("says it in one muted line, with no picture or glyph, when the caller gives none", () => {
    const { container } = render(
      <ChatMessageList
        testIdPrefix="linked-chat"
        messages={[]}
        loading={false}
        emptyLabel="No messages yet about notes.md."
      />,
    );
    const label = screen.getByText("No messages yet about notes.md.");
    expect(label.tagName).toBe("P");
    expect(label.className).toContain("text-muted");
    expect(container.querySelector("svg")).toBeNull();
  });
});

describe("formatChatTime", () => {
  it("includes the year only for day labels outside the current year", () => {
    const now = new Date(2026, 8, 17).getTime();
    for (const year of [2025, 2026, 2027]) {
      const day = new Date(year, 2, 4);
      expect(formatChatDay(day.getTime(), now)).toBe(
        day.toLocaleDateString(undefined, {
          weekday: "long",
          month: "long",
          day: "numeric",
          ...(year !== 2026 ? { year: "numeric" as const } : {}),
        }),
      );
    }
    expect(formatChatDay(now, now)).toBe("Today");
    expect(formatChatDay(new Date(2026, 8, 16).getTime(), now)).toBe("Yesterday");
  });

  it("matches the ambient-locale toLocaleString output exactly", () => {
    const at = 1_700_000_000_000;
    expect(formatChatTime(at)).toEqual({
      label: new Date(at).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
      iso: new Date(at).toISOString(),
    });
  });
});

describe("continuesRun", () => {
  const relayPerson = { group: "", hue: null, self: false };
  const record = (id: string, authorUserId: string, createdAtMs: number): ChatMessageRecord => ({
    id,
    threadId: "dm",
    presentation: relayPerson,
    authorKind: "human",
    authorDisplayName: authorUserId,
    authorUserId,
    body: id,
    createdAtMs,
  });

  it("joins one account's messages, never two accounts' that share a presentation group", () => {
    const at = new Date(2026, 10, 15, 9).getTime();
    expect(continuesRun(record("a", "ana", at), record("b", "ana", at + 1_000))).toBe(true);
    expect(continuesRun(record("a", "ana", at), record("b", "sam", at + 1_000))).toBe(false);
  });
});

describe("pinnedChatDay", () => {
  it("hides the label while the top row's day divider is fully visible", () => {
    expect(
      pinnedChatDay({ day: "Yesterday", startsDay: true, dividerFullyVisible: true }),
    ).toBeNull();
  });

  it("shows the day while the top row's divider crosses or sits above the top edge", () => {
    expect(pinnedChatDay({ day: "Today", startsDay: true, dividerFullyVisible: false })).toBe(
      "Today",
    );
  });

  it("shows the day for a top row whose divider is further up", () => {
    expect(pinnedChatDay({ day: "Today", startsDay: false, dividerFullyVisible: true })).toBe(
      "Today",
    );
  });

  it("hides the label when the conversation fits without scrolling", () => {
    expect(pinnedChatDay({ day: "Today", startsDay: true, dividerFullyVisible: true })).toBeNull();
    expect(pinnedChatDay(null)).toBeNull();
  });

  it("pins nothing while another day's divider passes under the pinned copy", () => {
    expect(
      pinnedChatDay({ day: "Yesterday", startsDay: true, dividerFullyVisible: false }, true),
    ).toBeNull();
    expect(
      pinnedChatDay({ day: "Yesterday", startsDay: false, dividerFullyVisible: true }, true),
    ).toBeNull();
  });
});

describe("ChatMessageList memo boundary", () => {
  it("skips re-rendering when the host re-renders with unchanged props", () => {
    const messages: ChatMessageRecord[] = [
      {
        presentation: { group: "fixture", hue: null, self: false },
        id: "message-1",
        threadId: "thread-1",
        authorKind: "human",
        authorDisplayName: "Sam",
        body: "Read @[docs/plan.md] before Friday.",
        createdAtMs: 1_700_000_000_000,
      },
    ];
    const endRef = createRef<ChatMessageListHandle>();
    function Host() {
      const [, setTick] = useState(0);
      return (
        <>
          <button data-testid="bump" onClick={() => setTick((tick) => tick + 1)} />
          <ChatMessageList
            testIdPrefix="test-chat"
            messages={messages}
            loading={false}
            emptyLabel="No messages"
            listRef={endRef}
          />
        </>
      );
    }
    render(<Host />);
    const scans = vi.mocked(scanChatLinks).mock.calls.length;
    expect(scans).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("bump"));
    expect(vi.mocked(scanChatLinks).mock.calls.length).toBe(scans);
  });
});

describe("message reactions (WS-MU-C2)", () => {
  const message: ChatMessageRecord = {
    presentation: { group: "fixture", hue: null, self: false },
    id: "message-1",
    threadId: "thread-1",
    authorKind: "agent",
    authorDisplayName: "Sam",
    body: "Deploy is green.",
    createdAtMs: 1_700_000_000_000,
  };

  function reaction(overrides: Partial<ChatReactionRecord> = {}): ChatReactionRecord {
    return {
      reactionId: "r1",
      messageId: "message-1",
      threadId: "thread-1",
      emoji: "👍",
      authorId: "alice@x",
      authorKind: "human",
      authorDisplayName: "Alice",
      ...overrides,
    };
  }

  function renderList(
    reactions: ChatReactionRecord[],
    viewerAuthorId: string,
    onToggle = vi.fn(),
    readOnly = false,
  ) {
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[message]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        reactionControls={{ reactions, viewerAuthorId, onToggle, readOnly }}
      />,
    );
    return { onToggle };
  }

  // jsdom measures every box as empty and the picker dismisses itself when
  // its trigger sits outside the viewport, so the trigger gets a size.
  function openPicker() {
    const trigger = screen.getByTestId("test-chat-add-reaction");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 20, 20));
    fireEvent.click(trigger);
    return screen.getByTestId("test-chat-reaction-picker");
  }

  function choiceEmojis(picker: HTMLElement) {
    return within(picker)
      .getAllByTestId("test-chat-reaction-choice")
      .map((button) => button.dataset.emoji);
  }

  it("groups reactions into a pill with a count and reactor tooltip", () => {
    renderList(
      [reaction(), reaction({ reactionId: "r2", authorId: "bob@x", authorDisplayName: "Bob" })],
      "you@x",
    );
    const pill = screen.getByTestId("test-chat-reaction-pill");
    expect(pill.getAttribute("data-emoji")).toBe("👍");
    expect(pill.textContent).toContain("2");
    expect(pill.getAttribute("title")).toBe("Alice, Bob reacted with 👍");
    // The glyph is aria-hidden, so the button's accessible name must come from
    // an aria-label that exposes the emoji + count + reactors — otherwise a
    // screen reader announces only the count. aria-label wins over content, so
    // getByRole's name match is the real accessible name.
    const accessibleName = pill.getAttribute("aria-label") ?? "";
    expect(accessibleName).toContain("👍");
    expect(accessibleName).toContain("2");
    expect(accessibleName).toContain("Alice");
    expect(accessibleName).toContain("Bob");
    expect(screen.getByRole("button", { name: "👍 2, Alice, Bob" })).toBe(pill);
    expect(pill.getAttribute("data-mine")).toBe("false");
    expect(pill.getAttribute("aria-pressed")).toBe("false");
  });

  it("marks the viewer's own reaction and removes it on click (toggle off)", () => {
    const { onToggle } = renderList(
      [reaction({ authorId: "you@x", authorDisplayName: "You" })],
      "you@x",
    );
    const pill = screen.getByTestId("test-chat-reaction-pill");
    expect(pill.getAttribute("data-mine")).toBe("true");
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pill);
    expect(onToggle).toHaveBeenCalledWith({
      messageId: "message-1",
      emoji: "👍",
      nextState: "removed",
    });
  });

  it("lands the viewer's own added reaction with the landed beat, each time, and no one else's", () => {
    const yours = (emoji: string) =>
      reaction({ reactionId: `you-${emoji}`, emoji, authorId: "you@x", authorDisplayName: "You" });
    function Live() {
      const [reactions, setReactions] = useState([reaction()]);
      return (
        <ChatMessageList
          testIdPrefix="test-chat"
          messages={[message]}
          loading={false}
          emptyLabel="No messages"
          listRef={createRef<ChatMessageListHandle>()}
          reactionControls={{
            reactions,
            viewerAuthorId: "you@x",
            onToggle: ({ emoji, nextState }) =>
              setReactions((current) =>
                nextState === "added"
                  ? [...current, yours(emoji)]
                  : current.filter((record) => record.reactionId !== `you-${emoji}`),
              ),
          }}
        />
      );
    }
    render(<Live />);
    const pill = () => screen.getByTestId("test-chat-reaction-pill");
    const face = () => pill().firstElementChild!;
    expect(face().className).not.toContain("dohc-landed");

    fireEvent.click(pill());
    expect(pill().textContent).toContain("2");
    expect(face().className).toContain("dohc-landed");
    const first = face();

    fireEvent.click(pill());
    expect(face().className).not.toContain("dohc-landed");

    fireEvent.click(pill());
    expect(face().className).toContain("dohc-landed");
    expect(face()).not.toBe(first);

    fireEvent(face(), new Event("webkitAnimationEnd", { bubbles: true }));
    expect(face().className).not.toContain("dohc-landed");
  });

  it("adds a reaction from the quick-pick (reacting to an agent message)", () => {
    const { onToggle } = renderList([], "you@x");
    const trigger = screen.getByTestId("test-chat-add-reaction");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 20, 20));
    fireEvent.click(trigger);
    const picker = screen.getByTestId("test-chat-reaction-picker");
    const choice = within(picker)
      .getAllByTestId("test-chat-reaction-choice")
      .find((button) => button.getAttribute("data-emoji") === "🎉");
    expect(choice).toBeDefined();
    fireEvent.click(choice as HTMLElement);
    expect(onToggle).toHaveBeenCalledWith({
      messageId: "message-1",
      emoji: "🎉",
      nextState: "added",
    });
    expect(screen.queryByTestId("test-chat-reaction-picker")).toBeNull();
  });

  it("closes the quick-pick on document-level Escape and returns focus to the trigger", () => {
    const { onToggle } = renderList([], "you@x");
    const trigger = screen.getByTestId("test-chat-add-reaction");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 20, 20));
    trigger.focus();
    fireEvent.click(trigger);
    // The picker is a lightweight quick-pick: role="group" + plain toggle
    // buttons (no menu semantics we don't implement).
    const picker = screen.getByTestId("test-chat-reaction-picker");
    expect(picker.getAttribute("role")).toBe("group");
    const choice = within(picker).getAllByTestId("test-chat-reaction-choice")[0] as HTMLElement;
    expect(choice.getAttribute("role")).toBeNull();
    expect(choice.getAttribute("aria-pressed")).toBe("false");
    // Move focus INTO the popup, then press Escape FROM the focused choice —
    // dispatching on the real event target (not `document`) exercises the
    // genuine propagation path the document-level handler relies on, so a parent
    // onKeyDownCapture that swallowed the event would be caught. The dismissal
    // must fire regardless of where focus sits, and return it to the trigger so
    // the tab order is preserved.
    choice.focus();
    fireEvent.keyDown(choice, { key: "Escape" });
    expect(screen.queryByTestId("test-chat-reaction-picker")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("finds an emoji by search and accepts a pasted emoji outside the catalog", async () => {
    const { onToggle } = renderList([], "you@x");
    const picker = openPicker();
    const search = within(picker).getByLabelText("Search emoji or paste any emoji");
    expect(document.activeElement).toBe(search);
    await userEvent.paste("rocket");
    expect(choiceEmojis(picker)).toEqual(["🚀"]);
    fireEvent.click(within(picker).getByTestId("test-chat-reaction-choice"));
    expect(onToggle).toHaveBeenCalledWith({
      messageId: "message-1",
      emoji: "🚀",
      nextState: "added",
    });
    expect(screen.queryByTestId("test-chat-reaction-picker")).toBeNull();

    // A multi-codepoint emoji the catalog does not list still reacts as
    // itself when pasted. Reopening starts from an empty search.
    const family = "👨‍👩‍👧‍👦";
    const reopened = openPicker();
    expect(choiceEmojis(reopened)).toContain("👍");
    await userEvent.paste(family);
    expect(choiceEmojis(reopened)).toEqual([family]);
    fireEvent.click(within(reopened).getByTestId("test-chat-reaction-choice"));
    expect(onToggle).toHaveBeenLastCalledWith({
      messageId: "message-1",
      emoji: family,
      nextState: "added",
    });
  });

  it("navigates the reaction grid with 2D arrow keys and clears search with the clear button", async () => {
    renderList([], "you@x");
    const picker = openPicker();
    const search = within(picker).getByLabelText("Search emoji or paste any emoji");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    const choices = within(picker).getAllByTestId("test-chat-reaction-choice");
    expect(document.activeElement).toBe(choices[0]);
    fireEvent.keyDown(choices[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(choices[1]);
    fireEvent.keyDown(choices[1]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(choices[9]);
    fireEvent.keyDown(choices[9]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(choices[1]);
    fireEvent.keyDown(choices[1]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);

    await userEvent.type(search, "rocket");
    fireEvent.click(within(picker).getByRole("button", { name: "Clear search", hidden: true }));
    expect((search as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(search);
  });

  it("toggles a quick reaction from the row toolbar and marks the viewer's own", () => {
    const { onToggle } = renderList(
      [reaction({ emoji: "🙌", authorId: "you@x", authorDisplayName: "You" })],
      "you@x",
    );
    const toolbar = screen.getByTestId("test-chat-message-toolbar");
    const quick = within(toolbar).getAllByTestId("test-chat-quick-reaction");
    expect(quick.map((button) => button.dataset.emoji)).toEqual(["👍", "🙌"]);
    expect(quick[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(quick[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(within(toolbar).getByTestId("test-chat-add-reaction")).toBeTruthy();
    expect(screen.getAllByTestId("test-chat-add-reaction")).toHaveLength(1);
    fireEvent.click(quick[0]!);
    expect(onToggle).toHaveBeenCalledWith({
      messageId: "message-1",
      emoji: "👍",
      nextState: "added",
    });
    fireEvent.click(quick[1]!);
    expect(onToggle).toHaveBeenCalledWith({
      messageId: "message-1",
      emoji: "🙌",
      nextState: "removed",
    });
  });

  it("keeps the add-reaction trigger visible but disabled when read-only", () => {
    const { onToggle } = renderList([reaction()], "you@x", vi.fn(), true);
    const trigger = screen.getByTestId("test-chat-add-reaction") as HTMLButtonElement;
    expect(trigger.getAttribute("aria-label")).toBe("Add reaction");
    expect(trigger.disabled).toBe(true);
    fireEvent.click(trigger);
    expect(screen.queryByTestId("test-chat-reaction-picker")).toBeNull();
    const pill = screen.getByTestId("test-chat-reaction-pill") as HTMLButtonElement;
    expect(pill.disabled).toBe(true);
    fireEvent.click(pill);
    for (const quick of screen.getAllByTestId("test-chat-quick-reaction")) {
      expect((quick as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(quick);
    }
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("renders no reaction row when reactionControls is absent", () => {
    render(
      <ChatMessageList
        testIdPrefix="test-chat"
        messages={[message]}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
      />,
    );
    expect(screen.queryByTestId("test-chat-message-reactions")).toBeNull();
  });
});
