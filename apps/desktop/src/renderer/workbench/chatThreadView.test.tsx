// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcErrorMessage } from "../ipcError";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ReactionStoreProvider } from "./reactionStore";
import { useChatThreadView, type ChatThreadPort, type ChatThreadScope } from "./chatThreadView";
import { inMemoryChat } from "./chatThreadView.testHarness";

let open = "workspace-a";
let chat = inMemoryChat();
const onError = vi.fn();
const onThreadRead = vi.fn();

function wrapper(props: { children: ReactNode }) {
  return (
    <WorkspaceSessionProvider workspaceId={open}>
      <ReactionStoreProvider workspaceId={open}>{props.children}</ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

function view(withPosts = false) {
  return renderHook(
    (props: { workspaceId: string; computerPaused: boolean }) =>
      useChatThreadView({
        workspaceId: props.workspaceId,
        scope: { lane: "channel-1", withPosts },
        computerPaused: props.computerPaused,
        retryWords: "dohc could not start your agent's run again.",
        onError,
        onThreadRead,
      }),
    { wrapper, initialProps: { workspaceId: open, computerPaused: false } },
  );
}

// One post, which its host reads again.
type PostProps = {
  scope: ChatThreadScope | null;
  markRead: boolean;
  focusMessageId?: string | undefined;
  accountKey?: string;
};
function post(scope: ChatThreadScope | null, markRead = true, focusMessageId?: string) {
  const initialProps: PostProps = { scope, markRead, focusMessageId };
  return renderHook(
    (props: PostProps) =>
      useChatThreadView({
        workspaceId: open,
        scope: props.scope,
        markRead: props.markRead,
        focusMessageId: props.focusMessageId,
        accountKey: props.accountKey,
        live: false,
        retryWords: "dohc could not start your agent's run again.",
        onError,
        onThreadRead,
      }),
    { wrapper, initialProps },
  );
}

const ids = (shown: { messages: readonly { id: string }[] } | null) =>
  shown?.messages.map((message) => message.id);

beforeEach(() => {
  open = "workspace-a";
  chat = inMemoryChat();
  vi.stubGlobal("dohcDesktop", chat.port);
  onError.mockReset();
  onThreadRead.mockReset();
  chat.addThread("thread-1", "channel-1");
  chat.post("thread-1", "first");
});

describe("useChatThreadView", () => {
  it("shows a conversation's threads and earlier posts in order, and marks them read", async () => {
    chat.addThread("post-1", "channel-1", "posts");
    chat.post("post-1", "post-opening");
    chat.addThread("thread-2", "channel-1");
    chat.post("thread-2", "second");
    chat.post("post-1", "post-reply");
    chat.post("thread-1", "third");
    const { result } = view(true);
    await waitFor(() =>
      expect(ids(result.current.shown)).toEqual([
        "first",
        "post-opening",
        "second",
        "post-reply",
        "third",
      ]),
    );
    expect(result.current.shown?.laneIds).toEqual(["thread-1", "thread-2"]);
    expect(result.current.shown?.postThreadIds).toEqual(["post-1"]);
    // An earlier post hangs as a thread from its first message.
    expect(result.current.shown?.messages[3]?.parentMessageId).toBe("post-opening");
    await waitFor(() =>
      expect(chat.calls("markChatThreadRead")).toEqual(
        expect.arrayContaining([
          { workspaceId: "workspace-a", threadId: "thread-1", upToSequence: 2 },
          { workspaceId: "workspace-a", threadId: "thread-2", upToSequence: 1 },
          { workspaceId: "workspace-a", threadId: "post-1", upToSequence: 2 },
        ]),
      ),
    );
    expect(onThreadRead).toHaveBeenCalled();
  });

  it("reads content again only when a thread's revision changes", async () => {
    const { result } = view();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    await act(async () => chat.emit());
    await waitFor(() => expect(chat.calls("chatDispatchStateForThread")).toHaveLength(2));
    expect(chat.calls("listChatMessages")).toHaveLength(1);
    chat.post("thread-1", "later");
    await act(async () => chat.emit());
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "later"]));
    expect(chat.calls("listChatMessages")).toHaveLength(2);
  });

  it("keeps a saved send until a read that began after it lands", async () => {
    const { result } = view();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    chat.post("thread-1", "other");
    const release = chat.hold("listChatMessages");
    await act(async () => chat.emit());
    await waitFor(() => expect(chat.calls("listChatMessages")).toHaveLength(2));
    // The read in flight began before the send saved.
    const sent = chat.post("thread-1", "sent");
    act(() => result.current.show({ message: sent }));
    expect(ids(result.current.shown)).toEqual(["first", "sent"]);
    await act(async () => release());
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "other", "sent"]));
    await act(async () => chat.emit());
    await waitFor(() => expect(chat.calls("listChatMessages")).toHaveLength(3));
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "other", "sent"]));
  });

  it("never shows a slow answer for a workspace the user left", async () => {
    const other = inMemoryChat("workspace-b");
    other.addThread("thread-b", "channel-1");
    other.post("thread-b", "from-b");
    const pick = (input: { workspaceId: string }) =>
      input.workspaceId === "workspace-b" ? other.port : chat.port;
    vi.stubGlobal("dohcDesktop", {
      ...chat.port,
      listChannelThreads: (input) => pick(input).listChannelThreads(input),
      getChatThreadRevision: (input) => pick(input).getChatThreadRevision(input),
      listChatMessages: (input) => pick(input).listChatMessages(input),
      listChatReactions: (input) => pick(input).listChatReactions(input),
      listChatThreadDecisions: (input) => pick(input).listChatThreadDecisions(input),
      chatRunRecordsForThread: (input) => pick(input).chatRunRecordsForThread(input),
      chatDispatchStateForThread: (input) => pick(input).chatDispatchStateForThread(input),
      markChatThreadRead: (input) => pick(input).markChatThreadRead(input),
    } satisfies ChatThreadPort);
    const release = chat.hold("listChatMessages");
    const { result, rerender } = view();
    await waitFor(() => expect(chat.calls("listChatMessages")).toHaveLength(1));
    open = "workspace-b";
    rerender({ workspaceId: "workspace-b", computerPaused: false });
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["from-b"]));
    await act(async () => release());
    expect(ids(result.current.shown)).toEqual(["from-b"]);
  });

  it("stops a live run and reads again, and says once when it cannot", async () => {
    chat.setDispatch({ liveRunId: "run-1", liveTriggerMessageId: "first" });
    const { result } = view();
    await waitFor(() => expect(result.current.dispatch?.liveRunId).toBe("run-1"));
    let stopped: boolean | undefined;
    await act(async () => {
      stopped = await result.current.stop();
    });
    expect(stopped).toBe(true);
    expect(chat.calls("stopAgentRun")).toEqual([{ workspaceId: "workspace-a", runId: "run-1" }]);
    await waitFor(() => expect(result.current.dispatch?.liveRunId).toBeNull());
    chat.setDispatch({ liveRunId: "run-2", liveTriggerMessageId: "first" });
    await act(async () => chat.emit());
    await waitFor(() => expect(result.current.dispatch?.liveRunId).toBe("run-2"));
    chat.fail("stopAgentRun");
    await act(async () => {
      stopped = await result.current.stop();
    });
    expect(stopped).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    const [words, cause] = onError.mock.calls[0] ?? [];
    expect(words).toBe(ipcErrorMessage(cause, "dohc could not stop this agent run."));
    expect(result.current.busy.stopping).toBe(false);
  });

  it("drops the answers that come back after the view closes", async () => {
    chat.setDispatch({ liveRunId: "run-1", liveTriggerMessageId: "first" });
    const marked = chat.hold("markChatThreadRead");
    const { result, unmount } = view();
    await waitFor(() => expect(result.current.dispatch?.liveRunId).toBe("run-1"));
    await waitFor(() => expect(chat.calls("markChatThreadRead")).toHaveLength(1));
    const stopAnswered = chat.hold("stopAgentRun");
    chat.fail("stopAgentRun");
    let stopped: Promise<boolean> = Promise.resolve(true);
    act(() => {
      stopped = result.current.stop();
    });
    unmount();
    stopAnswered();
    marked();
    expect(await stopped).toBe(false);
    // The read marks settle a few ticks after their answers.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onError).not.toHaveBeenCalled();
    expect(onThreadRead).not.toHaveBeenCalled();
  });

  it("reads a resumed thread again, and a computer's resume when its pause lifts", async () => {
    chat.setDispatch({ paused: true });
    const { result, rerender } = view();
    await waitFor(() => expect(result.current.dispatch?.paused).toBe(true));
    await act(async () => result.current.resume("thread-1"));
    await waitFor(() => expect(result.current.dispatch?.paused).toBe(false));
    rerender({ workspaceId: "workspace-a", computerPaused: true });
    const reads = chat.calls("chatDispatchStateForThread").length;
    await act(async () => result.current.resume());
    expect(chat.calls("setChatDispatchPaused")).toEqual([{ paused: false }]);
    expect(chat.calls("chatDispatchStateForThread")).toHaveLength(reads);
    rerender({ workspaceId: "workspace-a", computerPaused: false });
    await waitFor(() => expect(chat.calls("chatDispatchStateForThread")).toHaveLength(reads + 1));
  });

  it("reports a failed read once, keeps what it showed, and reports again after Try again", async () => {
    const { result } = view();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    chat.post("thread-1", "later");
    chat.fail("listChatMessages");
    await act(async () => chat.emit());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(ids(result.current.shown)).toEqual(["first"]);
    chat.fail("listChatMessages");
    await act(async () => chat.emit());
    await waitFor(() => expect(chat.calls("listChatMessages")).toHaveLength(3));
    expect(result.current.failed).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    const [words, cause] = onError.mock.calls[0] ?? [];
    expect(words).toBe(ipcErrorMessage(cause, "dohc could not load this chat."));
    chat.fail("listChatMessages");
    await act(async () => result.current.readAgain());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    await act(async () => result.current.readAgain());
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "later"]));
    expect(result.current.failed).toBe(false);
  });

  it("shows a post with its files, reads it again only when asked, and marks it read once per message while its read is open", async () => {
    chat.addThread("post-1", "channel-1", "posts");
    chat.post("post-1", "opening");
    chat.attach("post-1", "opening", "file-1");
    const { result, rerender } = post({ post: "post-1" }, false);
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["opening"]));
    expect(result.current.shown?.attachments.map((file) => file.attachmentId)).toEqual(["file-1"]);
    expect(result.current.dispatch?.liveRunId).toBeNull();
    await act(async () => chat.emit());
    expect(chat.calls("listChatMessages")).toHaveLength(1);
    expect(chat.calls("markChatThreadRead")).toEqual([]);
    rerender({ scope: { post: "post-1" }, markRead: true });
    await waitFor(() =>
      expect(chat.calls("markChatThreadRead")).toEqual([
        { workspaceId: "workspace-a", threadId: "post-1", upToSequence: 1 },
      ]),
    );
    await act(async () => result.current.refresh());
    expect(chat.calls("listChatMessages")).toHaveLength(2);
    expect(chat.calls("markChatThreadRead")).toHaveLength(1);
    chat.post("post-1", "reply");
    await act(async () => result.current.refresh());
    await waitFor(() => expect(chat.calls("markChatThreadRead")).toHaveLength(2));
    expect(chat.calls("markChatThreadRead")[1]).toEqual({
      workspaceId: "workspace-a",
      threadId: "post-1",
      upToSequence: 2,
    });
  });

  it("shows a just-started post's first message as it opens, until its read lands", async () => {
    chat.addThread("post-1", "channel-1", "posts");
    const first = chat.post("post-1", "opening");
    const release = chat.hold("listChatMessages");
    const { result, rerender } = post(null);
    act(() => result.current.show({ thread: "post-1", message: first }));
    rerender({ scope: { post: "post-1" }, markRead: true });
    expect(ids(result.current.shown)).toEqual(["opening"]);
    expect(result.current.shown?.laneIds).toEqual(["post-1"]);
    expect(result.current.loading).toBe(false);
    await waitFor(() => expect(chat.calls("listChatMessages")).toHaveLength(1));
    await act(async () => release());
    await waitFor(() => expect(result.current.dispatch).not.toBeNull());
    expect(ids(result.current.shown)).toEqual(["opening"]);
  });

  it("says a linked message is gone only until the post it opened closes", async () => {
    chat.addThread("post-1", "channel-1", "posts");
    chat.post("post-1", "opening");
    const { result, rerender } = post({ post: "post-1" }, true, "deleted");
    await waitFor(() => expect(result.current.gone).toBe("deleted"));
    rerender({ scope: null, markRead: true });
    rerender({ scope: { post: "post-1" }, markRead: true });
    expect(result.current.gone).toBeNull();
    await waitFor(() => expect(chat.calls("listChatMessages")).toHaveLength(2));
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["opening"]));
    expect(result.current.gone).toBeNull();
  });

  it("drops a post's saved send when another account signs in", async () => {
    chat.addThread("post-1", "channel-1", "posts");
    chat.post("post-1", "opening");
    const { result, rerender } = post({ post: "post-1" });
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["opening"]));
    const reply = chat.post("post-1", "reply");
    act(() => result.current.show({ threadId: "post-1", message: reply }));
    expect(ids(result.current.shown)).toEqual(["opening", "reply"]);
    chat.hold("listChatMessages");
    rerender({ scope: { post: "post-1" }, markRead: true, accountKey: "account-b" });
    expect(result.current.shown).toBeNull();
  });
});
