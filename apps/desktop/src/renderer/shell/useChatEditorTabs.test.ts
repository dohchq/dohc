// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatEditorTabs } from "./useChatEditorTabs";
import { chatEditorPath } from "./chatsNav";
import { chatTabPath } from "../workbench/workbenchState";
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
const scoutChat = {
  ...general.channel,
  id: "scout-chat",
  name: "Scout",
  kind: "agent" as const,
  agentId: "scout",
};
const NO_AGENTS: SettingsAgent[] = [];
const AGENTS: SettingsAgent[] = [
  { id: "default", name: "Nova", hue: "olive" },
  { id: "scout", name: "Scout", hue: "teal" },
];
const dm: ChatsNav = { level: "direct", conversationId: "conversation-1", title: "Alice" };
const draft: ChatsDrafts = {
  composer: "Unsent reply",
  newThreadBody: "",
  replyTarget: null,
  resolveTargetMessageId: null,
  poll: null,
  newThreadPoll: null,
};
const thread: ChatsNav = {
  level: "thread",
  channel: general.channel,
  thread: {
    id: "thread",
    channelId: general.channel.id,
    title: "Discussion",
    createdAtMs: 0,
    updatedAtMs: 0,
    messageCount: 1,
    lastReadSequence: 0,
    unreadCount: 1,
  },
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
  it("hands the canonical conversation and its reply draft from tab to pane and back", () => {
    const onOpen = vi.fn();
    const path = chatEditorPath(general);
    const replyDraft: ChatsDrafts = {
      ...draft,
      replyTarget: { messageId: "question", authorLabel: "Sam" },
      resolveTargetMessageId: "question",
      poll: { threadId: thread.thread.id, choices: ["Monday", "Friday"], open: true },
    };
    const { result, rerender } = renderHook(
      (surface: "tab" | "pane") =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen,
          paths: surface === "tab" ? [path] : [],
          sidePanePath: surface === "pane" ? path : null,
          activePaths: [path],
          enabled: true,
        }),
      { initialProps: "tab" as "tab" | "pane" },
    );
    act(() => result.current.open(thread));
    act(() => result.current.get(path).onDraftsChange(replyDraft));
    act(() => expect(result.current.prepare(general)).toBe(path));
    rerender("pane");

    expect(onOpen).toHaveBeenCalledExactlyOnceWith(path);
    expect(result.current.titles.get(path)).toBe(thread.thread.title);
    expect(result.current.get(path)).toMatchObject({ nav: thread, drafts: replyDraft });
    const edited = { ...replyDraft, composer: "Edited beside the file" };
    act(() => result.current.get(path).onDraftsChange(edited));
    act(() => result.current.open(general));
    rerender("tab");
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(result.current.get(path)).toMatchObject({ nav: thread, drafts: edited });
  });

  it("restores a side-pane Group and closes a missing side-pane destination", async () => {
    const onGone = vi.fn();
    const onSidePaneGone = vi.fn();
    const listChatChannels = vi.fn().mockResolvedValue({ channels: [general.channel] });
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels,
    });
    const path = chatEditorPath(general);
    const missing = chatTabPath({ kind: "channel", id: "gone" });
    const { result, rerender } = renderHook(
      (sidePanePath: string) =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths: [],
          sidePanePath,
          onGone,
          onSidePaneGone,
          enabled: true,
        }),
      { initialProps: path },
    );
    await waitFor(() => expect(result.current.titles.get(path)).toBe("General"));
    rerender(missing);
    await waitFor(() => expect(onSidePaneGone).toHaveBeenCalledExactlyOnceWith(missing));
    expect(onGone).not.toHaveBeenCalled();
  });

  // Direct messages live on the account's server, so their tabs restore while
  // the workspace's own chats cannot be read, as where nothing records.
  it.each([true, false])(
    "restores a hidden direct message tab from its path, without a read, when workspace chats are %s",
    (enabled) => {
      const listChatChannels = vi.fn().mockResolvedValue({ channels: [], fileThreads: [] });
      vi.stubGlobal("dohcDesktop", {
        ...UNREAD_BRIDGE,
        onCloudSessionChanged: () => () => {},
        listChatChannels,
      });
      const path = chatEditorPath(dm);
      const home = chatEditorPath({ level: "feed" });
      const channel = chatEditorPath(general);
      const { result } = renderHook(() =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths: [path, channel, home],
          activePaths: [home],
          enabled,
        }),
      );
      expect(result.current.get(path).nav).toEqual({
        level: "direct",
        conversationId: "conversation-1",
      });
      expect(result.current.titles.get(path)).toBe("Direct message");
      expect(listChatChannels).toHaveBeenCalledTimes(enabled ? 1 : 0);
    },
  );

  it.each([true, false])(
    "names a hidden direct message tab once the list reads, such as when the server comes back, when workspace chats are %s",
    async (enabled) => {
      const list = deferred<unknown>();
      vi.stubGlobal("dohcDesktop", {
        ...UNREAD_BRIDGE,
        onCloudSessionChanged: () => () => {},
        directConversations: () => list.promise,
      });
      const path = chatEditorPath(dm);
      const home = chatEditorPath({ level: "feed" });
      const { result } = renderHook(() =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths: [path, home],
          activePaths: [home],
          enabled,
        }),
      );
      expect(result.current.titles.get(path)).toBe("Direct message");
      await act(async () =>
        list.resolve({
          available: true,
          viewerId: "viewer",
          scope: "a".repeat(64),
          conversations: [
            {
              conversationId: "conversation-1",
              person: { personId: "alice", name: "Alice Moreno", blocked: false },
              last: {
                seq: 1,
                messageId: "m1",
                authorId: "alice",
                authorName: "Alice Moreno",
                body: "Hi",
                createdAtMs: 0,
              },
              unread: 0,
            },
          ],
        }),
      );
      await waitFor(() => expect(result.current.titles.get(path)).toBe("Alice Moreno"));
    },
  );

  it("does not retry failed hidden restores when the active tab changes", async () => {
    const listChatChannels = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels,
    });
    const path = chatEditorPath(general);
    const home = chatEditorPath({ level: "feed" });
    const { rerender } = renderHook(
      ({ activePaths }) =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths: [path, home],
          activePaths,
          enabled: true,
        }),
      { initialProps: { activePaths: [home] } },
    );
    await act(async () => {});
    rerender({ activePaths: [path] });
    rerender({ activePaths: [home] });
    expect(listChatChannels).toHaveBeenCalledTimes(1);
  });

  it("leaves active destinations to their mounted pages", () => {
    const listChatChannels = vi.fn();
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels,
    });
    const paths = [chatEditorPath(dm), chatEditorPath(general)];
    renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        paths,
        activePaths: paths,
        enabled: true,
      }),
    );
    expect(listChatChannels).not.toHaveBeenCalled();
  });

  it("purges account state while disabled and restores titles only after the session is ready", async () => {
    type SessionEvent = { sessionKey: string; phase: "changing" | "ready" };
    // The tabs and the direct store each follow the session.
    const sessionListeners = new Set<(event: SessionEvent) => void>();
    const changeSession = (event: SessionEvent) => {
      for (const listener of sessionListeners) listener(event);
    };
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: (listener: (event: SessionEvent) => void) => {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
    });
    const path = chatEditorPath(dm);
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths: [path],
          enabled,
        }),
      { initialProps: { enabled: false } },
    );
    act(() => result.current.open(dm));
    const stale = result.current.get(path);
    act(() => stale.onDraftsChange(draft));
    act(() => changeSession({ sessionKey: "next", phase: "changing" }));
    rerender({ enabled: true });
    expect(result.current.get(path).drafts).toBeUndefined();
    expect(result.current.get(path).nav).toBeUndefined();
    act(() => changeSession({ sessionKey: "next", phase: "ready" }));
    await waitFor(() => expect(result.current.titles.get(path)).toBe("Direct message"));
    expect(result.current.get(path).drafts).toBeUndefined();
  });

  // Such as a Group the owner set to No access while the tab sat behind another.
  it("closes a hidden Group's tab once Chats lists without that Group, and keeps it while the list fails", async () => {
    const list = deferred<unknown>();
    const listChatChannels = vi.fn(() => list.promise);
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels,
    });
    const gone = chatTabPath({ kind: "channel", id: "garden" });
    const kept = chatEditorPath(general);
    const home = chatEditorPath({ level: "feed" });
    const onGone = vi.fn();
    const { result } = renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        onGone,
        paths: [gone, kept, home],
        activePaths: [home],
        enabled: true,
      }),
    );
    await act(async () => {});
    expect(onGone).not.toHaveBeenCalled();
    await act(async () => list.resolve({ channels: [general.channel], fileThreads: [] }));
    expect(onGone.mock.calls).toEqual([[gone]]);
    expect(result.current.titles.get(kept)).toBe("General");

    const failed = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels: failed,
    });
    const onGoneOffline = vi.fn();
    renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        onGone: onGoneOffline,
        paths: [gone, home],
        activePaths: [home],
        enabled: true,
      }),
    );
    await act(async () => {});
    expect(failed).toHaveBeenCalledOnce();
    expect(onGoneOffline).not.toHaveBeenCalled();
  });

  it("does not repeatedly hydrate missing chats when tabs change", async () => {
    const listChatChannels = vi.fn().mockResolvedValue({ channels: [], fileThreads: [] });
    vi.stubGlobal("dohcDesktop", {
      ...UNREAD_BRIDGE,
      onCloudSessionChanged: () => () => {},
      listChatChannels,
    });
    const paths = [chatEditorPath(general), chatEditorPath(agent)];
    const { result, rerender } = renderHook(
      ({ paths }) =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths,
          enabled: true,
        }),
      { initialProps: { paths } },
    );
    await act(async () => {});
    expect(result.current.get(paths[0]!).restoreAttempted).toBe(true);
    rerender({ paths: [...paths] });
    rerender({ paths: [...paths, chatEditorPath({ level: "feed" })] });
    await act(async () => {});
    expect(listChatChannels).toHaveBeenCalledTimes(1);
  });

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
        paths: [],
        enabled: true,
      }),
    );
    act(() => result.current.open(dm));
    const old = result.current.get(chatEditorPath(dm));
    act(() => old.onDraftsChange(draft));
    act(() => changeSession({ sessionKey: "new-account", phase: "changing" }));
    act(() => {
      old.onNavChange(dm);
      old.onDraftsChange(draft);
    });
    const current = result.current.get(chatEditorPath(dm));
    expect(current).not.toBe(old);
    expect(current.nav).toBeUndefined();
    expect(current.drafts).toBeUndefined();
    expect(result.current.titles.has(chatEditorPath(dm))).toBe(false);
    vi.unstubAllGlobals();
  });

  it("keeps Home, channels, agents and direct messages independent and reuses a channel's current thread", () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen,
        paths: [],
        enabled: false,
      }),
    );
    act(() => result.current.open(general));
    const generalEditor = result.current.get(chatEditorPath(general));
    act(() => {
      generalEditor.onNavChange(thread);
      generalEditor.onDraftsChange(draft);
    });
    act(() => {
      result.current.open({ level: "feed" });
      result.current.open(agent);
      result.current.open(dm);
    });
    expect(new Set(onOpen.mock.calls.map(([path]) => path)).size).toBe(4);
    act(() => result.current.open(general));
    expect(result.current.get(chatEditorPath(general))).toBe(generalEditor);
    expect(generalEditor.nav).toBe(thread);
    expect(generalEditor.drafts).toBe(draft);
    expect(result.current.get(chatEditorPath(dm)).drafts).toBeUndefined();
    expect(result.current.titles.get(chatEditorPath(general))).toBe("Discussion");
    expect(result.current.glyphs.get(chatEditorPath(general))).toBe("chat");
    expect(result.current.titles.get(chatEditorPath(agent))).toBe("Your agent");
    expect(result.current.glyphs.get(chatEditorPath(agent))).toBe("agent");
    expect(result.current.titles.get(chatEditorPath(dm))).toBe("Alice");
    act(() => generalEditor.onNavChange(general));
    expect(result.current.titles.get(chatEditorPath(general))).toBe("General");
    expect(result.current.glyphs.has(chatEditorPath(general))).toBe(false);
  });

  it("repeats a message jump without discarding that conversation's draft", () => {
    const { result } = renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        paths: [],
        enabled: false,
      }),
    );
    act(() => result.current.open(thread));
    const editor = result.current.get(chatEditorPath(thread));
    act(() => editor.onDraftsChange(draft));
    const before = editor.revision;
    act(() => result.current.open({ ...thread, focusMessageId: "message" }));
    expect(editor.revision).toBe(before + 1);
    expect(editor.drafts).toBe(draft);
  });

  it("takes a jump to a message in an open agent conversation, keeping its draft", () => {
    const { result } = renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        paths: [],
        enabled: false,
      }),
    );
    act(() => result.current.open(agent));
    const editor = result.current.get(chatEditorPath(agent));
    act(() => editor.onDraftsChange(draft));
    const before = editor.revision;
    const jump = { ...agent, focusMessageId: "reply" } as ChatsNav;
    act(() => result.current.open(jump));
    expect(editor.nav).toEqual(jump);
    expect(editor.revision).toBe(before + 1);
    expect(editor.drafts).toBe(draft);

    const lane = { ...agent, lane: "chat" } as ChatsNav;
    act(() => result.current.open(lane));
    expect(editor.nav).toEqual(lane);
    expect(editor.revision).toBe(before + 2);
    act(() => result.current.open(agent));
    expect(editor.revision).toBe(before + 2);
  });

  it("takes a direct message's newer names without remounting it or losing its draft", () => {
    const { result } = renderHook(() =>
      useChatEditorTabs({
        ...UNUSED_INPUT,
        workspaceId: "workspace",
        agents: NO_AGENTS,
        onOpen: vi.fn(),
        paths: [],
        enabled: false,
      }),
    );
    act(() => result.current.open(dm));
    const editor = result.current.get(chatEditorPath(dm));
    act(() => editor.onDraftsChange(draft));
    const before = editor.revision;
    act(() =>
      result.current.open({
        level: "direct",
        conversationId: "conversation-1",
        title: "Alice, Sam",
      }),
    );
    expect(result.current.get(chatEditorPath(dm))).toBe(editor);
    expect(editor.nav).toEqual({
      level: "direct",
      conversationId: "conversation-1",
      title: "Alice, Sam",
    });
    expect(editor.drafts).toBe(draft);
    expect(editor.revision).toBe(before);
    expect(result.current.titles.get(chatEditorPath(dm))).toBe("Alice, Sam");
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
  it("names each agent's chat tab and its thread after that agent, and follows a rename", () => {
    const scoutThread: ChatsNav = {
      level: "thread",
      channel: scoutChat,
      thread: { ...thread.thread, id: "scout-thread", channelId: scoutChat.id },
    };
    const { result, rerender } = renderHook(
      ({ agents }) =>
        useChatEditorTabs({
          ...UNUSED_INPUT,
          workspaceId: "workspace",
          agents,
          onOpen: vi.fn(),
          paths: [],
          enabled: false,
        }),
      { initialProps: { agents: AGENTS } },
    );
    act(() => {
      result.current.open(agent);
      result.current.open(scoutThread);
    });
    expect(result.current.get(chatEditorPath(scoutThread)).nav).toEqual({
      level: "channel",
      channel: scoutChat,
      lane: "chat",
    });
    expect(result.current.titles.get(chatEditorPath(agent))).toBe("Nova");
    expect(result.current.titles.get(chatEditorPath(scoutThread))).toBe("Scout");
    rerender({ agents: [AGENTS[0]!, { ...AGENTS[1]!, name: "Ranger" }] });
    expect(result.current.titles.get(chatEditorPath(scoutThread))).toBe("Ranger");
    rerender({ agents: [] });
    expect(result.current.titles.get(chatEditorPath(scoutThread))).toBe("Scout");
    expect(result.current.titles.get(chatEditorPath(agent))).toBe("Your agent");
  });

  it("projects unread counts onto hidden workspace chat tabs only", () => {
    const paths = [
      chatEditorPath(general),
      chatEditorPath(dm),
      chatEditorPath(agent),
      chatEditorPath({ level: "feed" }),
    ];
    const channelUnread = [
      { channelId: general.channel.id, kind: "channel" as const, unreadCount: 2 },
      { channelId: "conversation-1", kind: "channel" as const, unreadCount: 1 },
      { channelId: agent.channel.id, kind: "agent" as const, agentId: "default", unreadCount: 4 },
      { channelId: "no-tab", kind: "channel" as const, unreadCount: 9 },
    ];
    const { result, rerender } = renderHook(
      ({ activePaths, enabled, unread }) =>
        useChatEditorTabs({
          workspaceId: "workspace",
          agents: NO_AGENTS,
          onOpen: vi.fn(),
          paths,
          activePaths,
          enabled,
          ...UNUSED_INPUT,
          channelUnread: unread,
        }),
      {
        initialProps: {
          activePaths: [chatEditorPath(agent)],
          enabled: true,
          unread: channelUnread,
        },
      },
    );
    // The open agent chat reads its own messages, and direct messages are not workspace chats.
    expect(result.current.unread).toEqual(new Map([[chatEditorPath(general), 2]]));

    rerender({
      activePaths: [chatEditorPath(general)],
      enabled: true,
      unread: channelUnread,
    });
    expect(result.current.unread).toEqual(new Map([[chatEditorPath(agent), 4]]));

    rerender({
      activePaths: [chatEditorPath(general)],
      enabled: false,
      unread: channelUnread,
    });
    expect(result.current.unread.size).toBe(0);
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

    it("names a restored tab and its header before the list reads", async () => {
      stubOffline();
      const { result } = renderTabs({ "conversation-1": { account: ann, name: "Alice Moreno" } });
      await waitFor(() => expect(result.current.titles.get(path)).toBe("Alice Moreno"));
      expect(result.current.savedDirectName("conversation-1")).toBe("Alice Moreno");
    });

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

    it("takes the server's name once the list reads, and saves it for the account", async () => {
      const list = deferred<unknown>();
      stubOffline(() => list.promise);
      const onDirectName = vi.fn();
      const { result } = renderTabs(
        { "conversation-1": { account: ann, name: "Alice" } },
        onDirectName,
      );
      await waitFor(() => expect(result.current.titles.get(path)).toBe("Alice"));
      await act(async () =>
        list.resolve({
          available: true,
          viewerId: "ann",
          scope: "a".repeat(64),
          conversations: [
            {
              conversationId: "conversation-1",
              person: { personId: "alice", name: "Alice Moreno", blocked: false },
              last: {
                seq: 1,
                messageId: "m1",
                authorId: "alice",
                authorName: "Alice Moreno",
                body: "Hi",
                createdAtMs: 0,
              },
              unread: 0,
            },
          ],
        }),
      );
      await waitFor(() => expect(result.current.titles.get(path)).toBe("Alice Moreno"));
      expect(result.current.savedDirectName("conversation-1")).toBeUndefined();
      expect(onDirectName).toHaveBeenCalledWith("conversation-1", ann, "Alice Moreno");
    });
  });
});
