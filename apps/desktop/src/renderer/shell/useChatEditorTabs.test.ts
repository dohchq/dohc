// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatEditorTabs } from "./useChatEditorTabs";
import { chatEditorPath } from "./chatsNav";
import { CHATS_TAB_PATH, chatTabPath } from "../workbench/workbenchState";
import type { ChatsDrafts, ChatsNav } from "../workbench/ChatsView";
import { deferred } from "../../testing/deferred";
import type { SettingsAgent } from "../workbench/agentChat";

const general: ChatsNav = {
  level: "channel",
  channel: {
    id: "general-id",
    name: "General",
    slug: "general",
    kind: "channel",
    createdAtMs: 0,
    updatedAtMs: 0,
    threadCount: 0,
    unreadCount: 0,
  },
};
const agent: ChatsNav = {
  level: "channel",
  channel: {
    ...general.channel,
    id: "agent-id",
    name: "My agent",
    kind: "agent",
    agentId: "default",
  },
};
const NO_AGENTS: SettingsAgent[] = [];
const dm: ChatsNav = { level: "direct", conversationId: "conversation-1", title: "Alice" };
const draft: ChatsDrafts = {
  composer: "Unsent reply",
  newThreadBody: "",
  replyTarget: null,
  resolveTargetMessageId: null,
  poll: null,
  newThreadPoll: null,
};

// What most tests leave alone: saved names, unread counts, and tabs whose Group is gone.
const UNUSED_INPUT = {
  channelUnread: [],
  directNames: {},
  onDirectName: () => {},
  accountKey: undefined,
  onGone: () => {},
};

// Direct tabs ask for the people's names; most tests ignore them.
const UNREAD_BRIDGE = {
  listChatChannels: () => new Promise(() => {}),
  directConversations: () => new Promise(() => {}),
  onDirectChanged: () => () => {},
};

beforeEach(() =>
  vi.stubGlobal("dohcDesktop", { ...UNREAD_BRIDGE, onCloudSessionChanged: () => () => {} }),
);
afterEach(() => vi.unstubAllGlobals());

describe("chat editor tabs", () => {
  it("clears hidden direct message drafts on account changes and ignores callbacks from the old editor", () => {
    let changeSession: (event: {
      sessionKey: string | null;
      phase: "changing" | "ready";
    }) => void = () => {};
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: (listener: typeof changeSession) => {
        changeSession = listener;
        return () => {};
      },
    });
    const { result } = renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        paths: [CHATS_TAB_PATH],
        enabled: true,
      }),
    );
    act(() => result.current.openInChats(dm));
    expect(result.current.selectedPath).toBe(chatEditorPath(dm));
    const old = result.current.get(chatEditorPath(dm));
    act(() => old.onDraftsChange(draft));
    act(() => changeSession({ sessionKey: "new-account", phase: "changing" }));
    act(() => {
      old.onNavChange(dm);
      old.onDraftsChange(draft);
    });
    const current = result.current.get(chatEditorPath(dm));
    expect(result.current.selectedPath).toBeNull();
    expect(current).not.toBe(old);
    expect(current.nav).toBeUndefined();
    expect(current.drafts).toBeUndefined();
    expect(result.current.titles.has(chatEditorPath(dm))).toBe(false);
    vi.unstubAllGlobals();
  });

  it("drops callbacks and restored titles from a previous workspace", async () => {
    const pending = deferred<{ channels: (typeof general.channel)[]; fileThreads: [] }>();
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels: vi.fn(() => pending.promise),
    });
    const path = chatTabPath({ kind: "channel", id: general.channel.id });
    const { result, rerender } = renderHook(
      ({ workspaceId }) =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId,
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths: [path],
          enabled: true,
        }),
      { initialProps: { workspaceId: "first" } },
    );
    const stale = result.current.get(path);
    rerender({ workspaceId: "second" });
    act(() => {
      stale.onNavChange(agent);
      stale.onDraftsChange(draft);
    });
    expect(result.current.get(path).nav).toBeUndefined();
    expect(result.current.get(path).drafts).toBeUndefined();
    await act(async () => pending.resolve({ channels: [general.channel], fileThreads: [] }));
    await waitFor(() => expect(result.current.titles.get(path)).toBe("General"));
    expect(stale.nav).toBeUndefined();
    vi.unstubAllGlobals();
  });

  describe("a direct tab's saved name", () => {
    type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready" };
    const ann = "server#relay#ann";
    const path = chatEditorPath({ level: "direct", conversationId: "conversation-1" });
    const home = chatEditorPath({ level: "feed" });
    const listeners = new Set<(event: SessionEvent) => void>();
    const changeSession = (event: SessionEvent) => {
      for (const listener of listeners) listener(event);
    };
    // The server is away: the list never answers.
    const stubOffline = (
      directConversations: () => Promise<unknown> = () => new Promise(() => {}),
    ) =>
      vi.stubGlobal("dohcDesktop", {
        ...UNREAD_BRIDGE,
        directConversations,
        onCloudSessionChanged: (listener: (event: SessionEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      });
    const renderTabs = (
      directNames: Record<string, { account: string; name: string }>,
      onDirectName = vi.fn(),
    ) =>
      renderHook(() =>
        useChatEditorTabs({
          channelUnread: [],
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          onGone: vi.fn(),
          paths: [path, home],
          activePaths: [home],
          enabled: true,
          // Signed in as Ann at start, by the shell's status read.
          directNames,
          onDirectName,
          accountKey: ann,
        }),
      );
    afterEach(() => listeners.clear());

    it("never shows a name saved for another account, including after a change of account", async () => {
      stubOffline();
      const other = renderTabs({
        "conversation-1": { account: "server#relay#bob", name: "Alice Moreno" },
      });
      await act(async () => {});
      expect(other.result.current.titles.get(path)).toBe("Direct message");
      expect(other.result.current.savedDirectName("conversation-1")).toBeUndefined();
      other.unmount();

      const { result } = renderTabs({ "conversation-1": { account: ann, name: "Alice Moreno" } });
      await waitFor(() => expect(result.current.titles.get(path)).toBe("Alice Moreno"));
      act(() => changeSession({ sessionKey: "server#relay#bob", phase: "ready" }));
      await waitFor(() => expect(result.current.titles.get(path)).toBe("Direct message"));
      expect(result.current.savedDirectName("conversation-1")).toBeUndefined();
      act(() => changeSession({ sessionKey: null, phase: "ready" }));
      await act(async () => {});
      expect(result.current.titles.get(path)).toBe("Direct message");
    });
  });
});
