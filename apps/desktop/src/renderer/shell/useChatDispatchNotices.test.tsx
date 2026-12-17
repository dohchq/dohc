// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatDispatchNotice, ChatDispatchNoticesEvent } from "../../ipc/bridgeContract";
import { createChatDispatchNotices } from "../../agents/chatDispatchNotices";
import { useChatDispatchNotices } from "./useChatDispatchNotices";
import { useShellError } from "./useShellError";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup() {
  const listeners = new Set<(event: ChatDispatchNoticesEvent) => void>();
  const removed: Array<(event: ChatDispatchNoticesEvent) => void> = [];
  const store = createChatDispatchNotices((event) => {
    for (const listener of listeners) listener(event);
  });
  const register = vi.fn(async ({ workspaceId }: { workspaceId: string }) =>
    store.register(workspaceId),
  );
  const dismiss = vi.fn(async ({ workspaceId, id }: { workspaceId: string; id: string }) =>
    store.dismiss(workspaceId, id),
  );
  const retryWakes = vi.fn(async (_input: { workspaceId: string }) => {});
  vi.stubGlobal("dohcDesktop", {
    onChatDispatchNotices: (listener: (event: ChatDispatchNoticesEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        removed.push(listener);
      };
    },
    registerChatDispatchNotices: register,
    dismissChatDispatchNotice: dismiss,
    retryChatWakes: retryWakes,
    listChatChannels: async () => ({ channels: [AGENT_DM, GROUP], fileThreads: [] }),
    listChannelThreads: async ({
      channelId,
      lane,
    }: {
      channelId: string;
      lane: "posts" | "chat";
    }) => ({
      threads: [WAKE_POST, GROUP_CHAT, GROUP_POST].filter(
        (thread) => thread.channelId === channelId && thread.lane === lane,
      ),
    }),
  });
  const trust = vi.fn();
  const openChat = vi.fn();
  const mount = (workspaceId = "a", ready = true) =>
    renderHook(
      (props) => {
        const errors = useShellError(props.workspaceId);
        useChatDispatchNotices(
          props.workspaceId,
          props.ready,
          errors.reportShellFailure,
          errors.clearKind,
          errors.clearIdentity,
          trust,
          openChat,
        );
        return errors;
      },
      { initialProps: { workspaceId, ready } },
    );
  return { store, register, dismiss, retryWakes, mount, listeners, removed, trust, openChat };
}
const AGENT_DM = {
  id: "agent-dm",
  name: "My agent",
  slug: "my-agent",
  kind: "agent" as const,
  createdAtMs: 1,
  updatedAtMs: 1,
  threadCount: 1,
  unreadCount: 0,
};
const WAKE_POST = {
  id: "wake",
  channelId: AGENT_DM.id,
  lane: "posts" as const,
  title: "",
  createdAtMs: 2,
  updatedAtMs: 2,
  messageCount: 11,
  lastReadSequence: 11,
  unreadCount: 0,
};
const GROUP = {
  ...AGENT_DM,
  id: "group",
  name: "Planning",
  slug: "planning",
  kind: "channel" as const,
};
const GROUP_CHAT = { ...WAKE_POST, id: "group-chat", channelId: GROUP.id, lane: "chat" as const };
const GROUP_POST = {
  ...WAKE_POST,
  id: "group-post",
  channelId: GROUP.id,
  lane: "posts" as const,
};
const notice = (
  reason: ChatDispatchNotice["reason"],
  message: string = `Agent dispatch notice: ${reason}.`,
) => ({ reason, threadId: "thread", message });

it("waits for workspace admission and ignores late registration, events, and errors after switching", async () => {
  const h = setup();
  const pending = Promise.withResolvers<ChatDispatchNoticesEvent>();
  h.register.mockReturnValueOnce(pending.promise);
  const hook = h.mount("a", false);
  expect(h.register).not.toHaveBeenCalled();
  hook.rerender({ workspaceId: "a", ready: true });
  expect(h.register).toHaveBeenCalledWith({ workspaceId: "a" });
  act(() => h.store.report("a", notice("no-runner")));
  const old = h.store.register("a");
  hook.rerender({ workspaceId: "b", ready: true });
  await act(async () => {
    pending.resolve(old);
  });
  act(() => {
    h.removed[0]!(old);
    for (const listener of h.listeners) listener(old);
  });
  expect(hook.result.current.shellErrors).toEqual([]);
  act(() => h.store.report("b", notice("budget-paused")));
  expect(hook.result.current.shellErrors).toHaveLength(1);
  hook.unmount();
  act(() => h.removed.at(-1)!(h.store.register("b")));
});

it("does not open the trust dialog from a row left by another workspace", async () => {
  const h = setup();
  h.store.report("a", notice("restricted"));
  const hook = h.mount();
  await act(async () => {});
  const row = hook.result.current.shellErrors[0]!;
  hook.rerender({ workspaceId: "b", ready: true });
  act(() => row.action!.run());
  expect(h.trust).not.toHaveBeenCalled();
});

it("includes both channel and thread in the budget-paused notice target and preserves focusThreadId when Open runs on a single-thread channel", async () => {
  const h = setup();
  h.store.report("a", {
    reason: "budget-paused",
    channelId: GROUP.id,
    threadId: GROUP_CHAT.id,
    message: "Paused.",
  });
  const hook = h.mount();
  await act(async () => {});
  const row = hook.result.current.shellErrors[0]!;
  expect(row.target).toEqual({
    to: "chat",
    channel: GROUP.id,
    thread: GROUP_CHAT.id,
  });
  await act(async () => {
    row.action!.run();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(h.openChat).toHaveBeenCalledWith({
    level: "channel",
    channel: GROUP,
    lane: "chat",
    focusThreadId: GROUP_CHAT.id,
  });
});
