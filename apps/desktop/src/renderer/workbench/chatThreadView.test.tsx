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
const onAgentWaitsForTrust = vi.fn();
const onResolved = vi.fn();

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

// A conversation that answers, which can move to another lane or workspace.
type AnsweringProps = { workspaceId: string; lane: string };
function answering(withPosts = false) {
  return renderHook(
    (props: AnsweringProps) =>
      useChatThreadView({
        workspaceId: props.workspaceId,
        scope: { lane: props.lane, withPosts },
        retryWords: "dohc could not start your agent's run again.",
        onError,
        onAgentWaitsForTrust,
        onResolved,
      }),
    { wrapper, initialProps: { workspaceId: open, lane: "channel-1" } },
  );
}
const words = {
  stillOpen: "Sent your reply. dohc could not mark the question answered.",
  unshown: "Sent your reply. dohc could not show it yet.",
  failed: "dohc could not send that reply.",
};

// A second workspace, B, behind the same bridge. Each call goes to the
// workspace it names.
function withWorkspaceB() {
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
    sendChatMessage: (input) => pick(input).sendChatMessage(input),
    resolveChatDecision: (input) => pick(input).resolveChatDecision(input),
  } satisfies ChatThreadPort);
  return other;
}

const ids = (shown: { messages: readonly { id: string }[] } | null) =>
  shown?.messages.map((message) => message.id);
const states = (shown: { decisions: readonly { messageId: string; state: string }[] } | null) =>
  Object.fromEntries(shown?.decisions.map((each) => [each.messageId, each.state]) ?? []);

beforeEach(() => {
  open = "workspace-a";
  chat = inMemoryChat();
  vi.stubGlobal("dohcDesktop", chat.port);
  onError.mockReset();
  onThreadRead.mockReset();
  onAgentWaitsForTrust.mockReset();
  onResolved.mockReset();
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
    withWorkspaceB();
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

describe("useChatThreadView answer", () => {
  const reply = { threadId: "thread-1", body: "Yes", resolves: [{ messageId: "first" }] };

  it("shows the reply and its question answered, asks for trust, and reads again", async () => {
    chat.ask("thread-1", "first");
    chat.nextSend({ waitsForTrust: true });
    const { result } = answering();
    await waitFor(() => expect(states(result.current.shown)).toEqual({ first: "open" }));
    const reads = chat.calls("listChannelThreads").length;
    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.answer(reply, words);
    });
    expect(saved).toBe(true);
    expect(chat.calls("sendChatMessage")).toEqual([{ workspaceId: "workspace-a", ...reply }]);
    expect(ids(result.current.shown)).toEqual(["first", "sent-1"]);
    expect(states(result.current.shown)).toEqual({ first: "resolved" });
    expect(onAgentWaitsForTrust).toHaveBeenCalledExactlyOnceWith("workspace-a");
    expect(onResolved).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "first", resolvedByMessageId: "sent-1" }),
    );
    await waitFor(() => expect(chat.calls("listChannelThreads").length).toBeGreaterThan(reads));
    expect(onError).not.toHaveBeenCalled();
  });

  it("marks the questions still open answered from Try again, and never sends the reply again", async () => {
    chat.post("thread-1", "second");
    chat.ask("thread-1", "first", ["Yes", "No"]);
    chat.ask("thread-1", "second");
    chat.nextSend({ stillOpen: ["first", "second"] });
    const { result } = answering();
    await waitFor(() =>
      expect(states(result.current.shown)).toEqual({ first: "open", second: "open" }),
    );
    const both = {
      ...reply,
      resolves: [{ messageId: "first", chosenOption: "Yes" }, { messageId: "second" }],
    };
    await act(async () => {
      await result.current.answer(both, words);
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(words.stillOpen, "Busy", expect.any(Function));
    expect(onResolved).not.toHaveBeenCalled();
    // One question is marked answered; the other fails again and is reported alone.
    chat.fail("resolveChatDecision");
    await act(async () => onError.mock.calls[0]![2]());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(chat.calls("resolveChatDecision")).toEqual([
      {
        workspaceId: "workspace-a",
        threadId: "thread-1",
        messageId: "first",
        resolvedByMessageId: "sent-1",
        chosenOption: "Yes",
      },
      {
        workspaceId: "workspace-a",
        threadId: "thread-1",
        messageId: "second",
        resolvedByMessageId: "sent-1",
      },
    ]);
    expect(onError.mock.calls[1]?.slice(0, 2)).toEqual([words.stillOpen, new Error("Offline")]);
    await waitFor(() =>
      expect(states(result.current.shown)).toEqual({ first: "open", second: "resolved" }),
    );
    expect(onResolved).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "second" }),
    );
    await act(async () => onError.mock.calls[1]![2]());
    await waitFor(() =>
      expect(states(result.current.shown)).toEqual({ first: "resolved", second: "resolved" }),
    );
    expect(chat.calls("resolveChatDecision")).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(chat.calls("sendChatMessage")).toHaveLength(1);
  });

  it("reads again from Try again when the reply saved but cannot show yet", async () => {
    chat.nextSend({ failure: "The read after the save failed." });
    const { result } = answering();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.answer({ threadId: "thread-1", body: "Later" }, words);
    });
    expect(saved).toBe(true);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      words.unshown,
      "The read after the save failed.",
      expect.any(Function),
    );
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "sent-1"]));
    const reads = chat.calls("listChannelThreads").length;
    await act(async () => onError.mock.calls[0]![2]());
    await waitFor(() => expect(chat.calls("listChannelThreads").length).toBeGreaterThan(reads));
    expect(chat.calls("sendChatMessage")).toHaveLength(1);
  });

  it("says why a send saved nothing, or rejects for a caller with its own Try again", async () => {
    const { result } = answering();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    chat.fail("sendChatMessage");
    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.answer(reply, words);
    });
    expect(saved).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    const [said, cause] = onError.mock.calls[0] ?? [];
    expect(said).toBe(ipcErrorMessage(cause, words.failed));
    chat.fail("sendChatMessage");
    const { stillOpen, unshown } = words;
    await expect(result.current.answer(reply, { stillOpen, unshown })).rejects.toThrow("Offline");
    expect(onError).toHaveBeenCalledOnce();
  });

  it("never shows an answer that lands after the view moved to another workspace", async () => {
    withWorkspaceB();
    chat.ask("thread-1", "first");
    chat.nextSend({ waitsForTrust: true, stillOpen: ["first"] });
    const { result, rerender } = answering();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    const release = chat.hold("sendChatMessage");
    let answered: Promise<boolean> = Promise.resolve(false);
    act(() => {
      answered = result.current.answer(reply, words);
    });
    open = "workspace-b";
    rerender({ workspaceId: "workspace-b", lane: "channel-1" });
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["from-b"]));
    await act(async () => release());
    expect(await answered).toBe(true);
    expect(ids(result.current.shown)).toEqual(["from-b"]);
    expect(onError).not.toHaveBeenCalled();
    expect(onAgentWaitsForTrust).not.toHaveBeenCalled();
  });

  it("acts on an answer that lands after the conversation switched away and back", async () => {
    chat.addThread("thread-2", "channel-2");
    chat.post("thread-2", "elsewhere");
    chat.nextSend({ waitsForTrust: true });
    const { result, rerender } = answering();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    const release = chat.hold("sendChatMessage");
    let answered: Promise<boolean> = Promise.resolve(false);
    act(() => {
      answered = result.current.answer({ threadId: "thread-1", body: "Back soon" }, words);
    });
    rerender({ workspaceId: "workspace-a", lane: "channel-2" });
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["elsewhere"]));
    // The reply saved before its answer came back, so the read on return shows it.
    rerender({ workspaceId: "workspace-a", lane: "channel-1" });
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "sent-1"]));
    expect(onAgentWaitsForTrust).not.toHaveBeenCalled();
    await act(async () => release());
    expect(await answered).toBe(true);
    expect(onAgentWaitsForTrust).toHaveBeenCalledExactlyOnceWith("workspace-a");
    expect(ids(result.current.shown)).toEqual(["first", "sent-1"]);
  });

  it("does nothing once the view closed, whatever the answer", async () => {
    chat.ask("thread-1", "first");
    chat.nextSend({ waitsForTrust: true, stillOpen: ["first"] });
    const { result, unmount } = answering();
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first"]));
    const release = chat.hold("sendChatMessage");
    let saved: Promise<boolean> = Promise.resolve(false);
    let failed: Promise<boolean> = Promise.resolve(true);
    act(() => {
      saved = result.current.answer(reply, words);
    });
    chat.fail("sendChatMessage");
    act(() => {
      failed = result.current.answer(reply, words);
    });
    const reads = chat.calls("listChannelThreads").length;
    unmount();
    release();
    expect(await saved).toBe(true);
    expect(await failed).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(onAgentWaitsForTrust).not.toHaveBeenCalled();
    expect(onResolved).not.toHaveBeenCalled();
    expect(chat.calls("listChannelThreads")).toHaveLength(reads);
  });

  it("hangs a reply in an earlier post from the post's first message as soon as it saves", async () => {
    chat.addThread("post-1", "channel-1", "posts");
    chat.post("post-1", "post-opening");
    chat.ask("post-1", "post-opening");
    const { result } = answering(true);
    await waitFor(() => expect(ids(result.current.shown)).toEqual(["first", "post-opening"]));
    const release = chat.hold("listChatMessages");
    await act(async () => {
      await result.current.answer(
        { threadId: "post-1", body: "Done", resolves: [{ messageId: "post-opening" }] },
        words,
      );
    });
    // The read after the answer is held, so only the saved send shows it.
    const sent = result.current.shown?.messages.find((message) => message.id === "sent-1");
    expect(sent?.parentMessageId).toBe("post-opening");
    expect(states(result.current.shown)).toEqual({ "post-opening": "resolved" });
    await act(async () => release());
  });
});
