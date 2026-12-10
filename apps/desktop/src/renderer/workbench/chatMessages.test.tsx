import "../../testing/legendListMock";
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord, ChatReactionRecord } from "../../ipc/bridgeContract";
import {
  ChatComposer,
  ChatMessageList,
  type ChatMessageListHandle,
  continuesRun,
} from "./chatMessages";
import { scanChatLinks } from "@dohc/workspace-contracts/chat-mentions";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { AgentSettingsProvider } from "./AgentBadge";

import { setChosenColors } from "./chosenColors";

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
  it("does not send on Enter during IME composition", () => {
    const { onSend } = renderComposer();
    const composer = screen.getByTestId("test-chat-composer");
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(composer, { key: "Enter", isComposing: false });
    expect(onSend).toHaveBeenCalledTimes(1);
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
});
