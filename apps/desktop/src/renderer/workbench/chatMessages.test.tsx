import "../../testing/legendListMock";
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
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
