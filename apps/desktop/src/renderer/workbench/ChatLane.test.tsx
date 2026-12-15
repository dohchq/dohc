// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel, message, thread } from "./ChatsView.testHarness";
import { ChatLane } from "./ChatLane";
import { emptyChatViewCache } from "./chatViewCache";
import { ipcErrorMessage } from "../ipcError";
import { ReactionStoreProvider } from "./reactionStore";
import { PendingSendsProvider } from "./pendingSends";
import { MessageDeleteRole } from "./messageDelete";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { initWindowFocus } from "../windowFocus";
import { chatOnScreen } from "./chatsOnScreen";
import type { MembersResult } from "@dohc/cli/members";
import type {
  ChatDispatchFailedRun,
  SendChatMessagePayload,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { COLLECTION_CHANGE_FILE } from "../collections/collectionChangeFlow";
import {
  ask,
  asked,
  id,
  proposalPath,
  world,
} from "../collections/collectionChangeFlow.testHarness";

let activity: (event: WorkspaceActivityEvent) => void;
const onError = vi.fn();
const onThreadRead = vi.fn();
const onAgentWaitsForTrust = vi.fn();
const onOpenAgentSettings = vi.fn();
function lane(
  id = "channel-1",
  workspaceId = "workspace-a",
  kind: "channel" | "agent" = "channel",
  agentId?: string,
  mentionCandidates: MentionCandidate[] = [],
  dispatchPaused = false,
  extra: Partial<ComponentProps<typeof ChatLane>> = {},
) {
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <ReactionStoreProvider workspaceId={workspaceId}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <ChatLane
            workspaceId={workspaceId}
            channel={channel({ id, type: "chat", kind, ...(agentId ? { agentId } : {}) })}
            locked={false}
            mentionCandidates={mentionCandidates}
            onError={onError}
            onThreadRead={onThreadRead}
            revision={0}
            dispatchPaused={dispatchPaused}
            onAgentWaitsForTrust={onAgentWaitsForTrust}
            onOpenAgentSettings={onOpenAgentSettings}
            {...extra}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}
function send(body: string) {
  const composer = screen.getByTestId("chats-lane-composer");
  fireEvent.change(composer, { target: { value: body } });
  fireEvent.keyDown(composer, { key: "Enter" });
}
beforeEach(() => {
  onError.mockReset();
  onThreadRead.mockReset();
  onAgentWaitsForTrust.mockReset();
  onOpenAgentSettings.mockReset();
  bridgeMock.onWorkspaceActivity.mockImplementation((callback) => {
    activity = callback;
    return vi.fn();
  });
  // An agent DM also lists its earlier posts; these tests have none.
  bridgeMock.listChannelThreads.mockImplementation(async ({ lane }) => ({
    threads: lane === "posts" ? [] : [thread()],
  }));
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "Old message" })] });
  bridgeMock.markChatThreadRead.mockResolvedValue(undefined);
});

describe("ChatLane", () => {
  it("keeps a thread reply with its own agent when switching away and back", async () => {
    const viewCache = emptyChatViewCache("workspace-a");
    const open = async (id: string) => {
      const chat = render(lane(id, "workspace-a", "agent", id, [], false, { viewCache }));
      fireEvent.click(await screen.findByTestId("chats-lane-reply-in-thread"));
      const reply = (await screen.findByTestId(
        "chats-lane-thread-composer",
      )) as HTMLTextAreaElement;
      return { reply, close: chat.unmount };
    };
    const nova = await open("nova");
    fireEvent.change(nova.reply, { target: { value: "Only for Nova" } });
    fireEvent.click(screen.getByRole("button", { name: "Close thread" }));
    nova.close();
    const atlas = await open("atlas");
    expect(atlas.reply.value).toBe("");
    atlas.close();
    expect((await open("nova")).reply.value).toBe("Only for Nova");
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("does not cache a newer revision over an older content snapshot", async () => {
    const snapshot = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValueOnce(snapshot.promise);
    render(lane());
    await waitFor(() => expect(bridgeMock.listChatMessages).toHaveBeenCalledOnce());
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    await act(async () => snapshot.resolve({ messages: [message({ body: "Old message" })] }));
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "New revision" })],
    });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    expect(await screen.findByText("New revision")).toBeTruthy();
  });

  it("shows an agent's post made through the CLI, which changes no file", async () => {
    render(lane());
    await screen.findByText("Old message");
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "From the CLI" })],
    });
    await act(async () => activity({ workspaceId: "workspace-a", chatChanged: true, paths: [] }));
    expect(await screen.findByText("From the CLI")).toBeTruthy();
  });

  it("retries a failed content read without treating its revision as painted", async () => {
    render(lane());
    await screen.findByText("Old message");
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    bridgeMock.listChatMessages.mockRejectedValueOnce(new Error("Offline"));
    await act(async () => activity({ workspaceId: "workspace-a" }));
    expect(onError).toHaveBeenCalledOnce();
    expect(screen.getByText("Old message")).toBeTruthy();
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "After retry" })] });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    expect(await screen.findByText("After retry")).toBeTruthy();
  });

  it("keeps the composer usable while a send is out, and shows a send only in its own channel", async () => {
    const view = render(lane());
    await screen.findByText("Old message");
    const oldSend = deferred<{ message: ReturnType<typeof message> }>();
    const newSend = deferred<{ message: ReturnType<typeof message> }>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(oldSend.promise)
      .mockReturnValueOnce(newSend.promise);
    send("Old send");
    const composer = () => screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement;
    expect(composer().disabled).toBe(false);
    expect(composer().value).toBe("");
    expect(screen.getByTestId("chats-lane-pending-row").textContent).toContain("Old send");
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ id: "thread-2", channelId: "channel-2" })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ id: "m2", threadId: "thread-2", body: "Second channel" })],
    });
    view.rerender(lane("channel-2"));
    await screen.findByText("Second channel");
    expect(screen.queryByText("Old send")).toBeNull();
    send("New send");
    expect(composer().disabled).toBe(false);
    await act(async () =>
      oldSend.resolve({ message: message({ id: "old-send", body: "Old send" }) }),
    );
    expect(screen.queryByText("Old send")).toBeNull();
    expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-2",
      body: "New send",
      messageId: expect.stringMatching(/^message-/),
      sessionKey: null,
    });
    await act(async () =>
      newSend.resolve({
        message: message({ id: "new-send", threadId: "thread-2", body: "New send" }),
      }),
    );
    expect(screen.queryByTestId("chats-lane-pending")).toBeNull();
  });

  it("does not let an older activity snapshot erase a completed send", async () => {
    render(lane());
    await screen.findByText("Old message");
    const snapshot = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    bridgeMock.listChatMessages.mockReturnValueOnce(snapshot.promise);
    await act(async () => activity({ workspaceId: "workspace-a" }));
    bridgeMock.sendChatMessage.mockImplementationOnce(async () => {
      bridgeMock.listChatMessages.mockResolvedValue({
        messages: [
          message({ body: "Old message" }),
          message({ id: "remote", body: "Remote reply" }),
          message({ id: "reply", body: "Reply" }),
        ],
      });
      return { message: message({ id: "reply", body: "Reply" }) };
    });
    send("Reply");
    await screen.findByText("Reply");
    await act(async () =>
      snapshot.resolve({
        messages: [
          message({ body: "Old message" }),
          message({ id: "remote", body: "Remote reply" }),
        ],
      }),
    );
    expect(screen.getByText("Reply")).toBeTruthy();
    expect(screen.getByText("Remote reply")).toBeTruthy();
  });

  it("reads the lane again when a send's reread overtakes an activity read", async () => {
    const idleNow = { liveRunId: null, liveTriggerMessageId: null, pendingCount: 0, paused: false };
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(idleNow);
    render(lane("agent-dm", "workspace-a", "agent"));
    await screen.findByText("Old message");
    const dispatch = deferred<typeof idleNow>();
    bridgeMock.chatDispatchStateForThread.mockReturnValueOnce(dispatch.promise);
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...idleNow, liveRunId: "run-1" });
    bridgeMock.sendChatMessage.mockResolvedValueOnce({
      message: message({ id: "reply", body: "Reply" }),
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "Old message" }), message({ id: "reply", body: "Reply" })],
    });
    send("Reply");
    await screen.findByText("Reply");
    await act(async () => dispatch.resolve(idleNow));
    await waitFor(() =>
      expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe(
        "Agent working",
      ),
    );
    expect(screen.getByText("Reply")).toBeTruthy();
  });

  it("reads only its thread again after a send, and its own activity reads nothing more", async () => {
    render(lane());
    await screen.findByText("Old message");
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
    bridgeMock.sendChatMessage.mockResolvedValueOnce({
      message: message({ id: "reply", body: "Reply" }),
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "Old message" }), message({ id: "reply", body: "Reply" })],
    });
    const lists = bridgeMock.listChannelThreads.mock.calls.length;
    const reads = bridgeMock.listChatMessages.mock.calls.length;
    send("Reply");
    await waitFor(() => expect(bridgeMock.listChatMessages).toHaveBeenCalledTimes(reads + 1));
    expect(bridgeMock.listChatMessages).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
    });
    expect(bridgeMock.listChannelThreads).toHaveBeenCalledTimes(lists);
    await act(async () => activity({ workspaceId: "workspace-a" }));
    expect(bridgeMock.listChatMessages).toHaveBeenCalledTimes(reads + 1);
    expect(screen.getByText("Reply")).toBeTruthy();
  });

  it("reads its conversation again when a message saved but could not show", async () => {
    render(lane());
    await screen.findByText("Old message");
    bridgeMock.sendChatMessage.mockResolvedValueOnce({
      message: { id: "reply", threadId: "thread-1" },
      failure: "Error: The bookmark projection stopped.",
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "Old message" }), message({ id: "reply", body: "Reply" })],
    });
    send("Reply");
    await waitFor(() => expect(screen.queryByTestId("chats-lane-pending")).toBeNull());
    expect(await screen.findByText("Reply")).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(["message", "post"] as const)(
    "keeps a %s that saved nothing on its own row, out of the composer",
    async (kind) => {
      if (kind === "post") bridgeMock.listChannelThreads.mockResolvedValueOnce({ threads: [] });
      render(lane());
      await screen.findByText(kind === "post" ? "No messages in #general yet." : "Old message");
      const refusal = new Error("Chats stopped because this window changed workspaces.");
      (kind === "post"
        ? bridgeMock.startChannelThread
        : bridgeMock.sendChatMessage
      ).mockRejectedValueOnce(refusal);
      send("Reply");
      await waitFor(() =>
        expect(screen.getByTestId("chats-lane-pending-row").dataset.state).toBe("failed"),
      );
      const row = screen.getByTestId("chats-lane-pending-row");
      expect(row.textContent).toContain("Reply");
      expect(row.textContent).toContain(
        ipcErrorMessage(refusal, "dohc could not send this message."),
      );
      expect(screen.getByTestId("chats-lane-pending-retry")).toBeTruthy();
      expect(screen.getByTestId("chats-lane-pending-discard")).toBeTruthy();
      expect((screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement).value).toBe("");
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it("does not report an old read after switching workspaces", async () => {
    const read = deferred<void>();
    bridgeMock.markChatThreadRead.mockReturnValueOnce(read.promise);
    const view = render(lane());
    await screen.findByText("Old message");
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    view.rerender(lane("channel-2", "workspace-b"));
    await act(async () => read.resolve());
    expect(onThreadRead).not.toHaveBeenCalled();
  });

  it("shows a conversation switched back to while it reads, and sends while an empty one reads", async () => {
    const viewCache = emptyChatViewCache("workspace-a");
    const withCache = (id: string) => (
      <WorkspaceSessionProvider workspaceId="workspace-a">
        <ReactionStoreProvider workspaceId="workspace-a">
          <PendingSendsProvider workspaceId="workspace-a">
            <ChatLane
              workspaceId="workspace-a"
              channel={channel({ id, type: "chat", kind: "channel" })}
              locked={false}
              mentionCandidates={[]}
              onError={onError}
              onThreadRead={onThreadRead}
              revision={0}
              viewCache={viewCache}
            />
          </PendingSendsProvider>
        </ReactionStoreProvider>
      </WorkspaceSessionProvider>
    );
    const first = render(withCache("channel-1"));
    await screen.findByText("Old message");
    first.unmount();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
    const empty = render(withCache("channel-2"));
    await waitFor(() => expect(empty.container.querySelector("[data-pending-state]")).toBeNull());
    empty.unmount();

    const stalled = deferred<{ threads: never[] }>();
    bridgeMock.listChannelThreads.mockReturnValue(stalled.promise);
    const again = render(withCache("channel-1"));
    expect(screen.getByText("Old message")).toBeTruthy();
    again.unmount();
    render(withCache("channel-2"));
    send("Hello");
    expect(bridgeMock.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "channel-2", lane: "chat", body: "Hello" }),
    );
  });

  it("marks the first unread message with a New divider when the lane opens", async () => {
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 3, lastReadSequence: 1, unreadCount: 2 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "m1", body: "Seen" }),
        message({ id: "m2", body: "First unread" }),
        message({ id: "m3", body: "Second unread" }),
      ],
    });
    render(lane());
    const divider = await screen.findByTestId("chats-lane-new-divider");
    expect(divider.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("m2");
    // The read cursor moves after the paint; the divider stays for this visit.
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 3, lastReadSequence: 3, unreadCount: 0 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "m1", body: "Seen" }),
        message({ id: "m2", body: "First unread after refresh" }),
        message({ id: "m3", body: "Second unread" }),
      ],
    });
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    await screen.findByText("First unread after refresh");
    expect(screen.getByTestId("chats-lane-new-divider")).toBeTruthy();
  });

  it("puts the New divider above the message the read place names, past a deleted one", async () => {
    // The engine's place skips the deleted message; the unread count leaves it out.
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 3, lastReadSequence: 2, unreadCount: 1 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "m1", body: "Seen" }),
        message({ id: "m2", body: "", deletedAtMs: 50 }),
        message({ id: "m3", body: "Unread" }),
      ],
    });
    render(lane());
    const divider = await screen.findByTestId("chats-lane-new-divider");
    expect(divider.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("m3");
  });

  it("orders equal-time messages by ID, so the New divider sits above every unread one", async () => {
    // Arrival is a, z, b at one time. The account read a; the engine's first
    // unread by (time, ID) is b, two messages in arrival order.
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 3, lastReadSequence: 2, unreadCount: 2 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "a", body: "Read" }),
        message({ id: "z", body: "Unread z" }),
        message({ id: "b", body: "Unread b" }),
      ],
    });
    render(lane());
    const divider = await screen.findByTestId("chats-lane-new-divider");
    expect(divider.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("b");
    const shown = [
      ...new Set(
        [...document.querySelectorAll("[data-message-id]")].map((row) =>
          row.getAttribute("data-message-id"),
        ),
      ),
    ];
    expect(shown).toEqual(["a", "b", "z"]);
  });

  it("counts arrivals while reading history and returns to the end on click", async () => {
    render(lane());
    await screen.findByText("Old message");
    const list = screen.getByRole("list");
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 500 });
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(screen.getByRole("button", { name: "Jump to latest" }).textContent).toBe("Latest");
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ body: "Old message" }),
        message({ id: "m2", body: "Arrived" }),
        message({ id: "m3", body: "Arrived too" }),
      ],
    });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    await screen.findByText("Arrived too");
    const pill = screen.getByTestId("chats-lane-scroll-to-end");
    expect(screen.getByRole("button", { name: "2 new messages" })).toBe(pill);
    expect(screen.getAllByRole("status").map((status) => status.textContent)).toContain(
      "2 new messages",
    );
    const scrollIntoView = vi.fn();
    list.lastElementChild!.scrollIntoView = scrollIntoView;
    fireEvent.click(pill);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "end" });
    list.scrollTop = 1500;
    fireEvent.scroll(list);
    expect(screen.queryByTestId("chats-lane-scroll-to-end")).toBeNull();
  });

  it("marks the poll answered from Try again on a choice that posted while it stayed open, and never sends again", async () => {
    const words = "Sent your choice. dohc could not mark the question answered.";
    const decision = {
      threadId: "thread-1",
      messageId: "message-1",
      state: "open",
      atMs: 1,
      options: ["Friday", "Monday"],
    };
    const resolved = {
      ...decision,
      state: "resolved",
      chosenOption: "Monday",
      resolvedByMessageId: "answer",
    };
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "answer", body: "Monday" }),
      resolveFailures: [
        { messageId: "message-1", failure: "Error: Your server session changed. Try again." },
      ],
    });
    const refusal = new Error("Your server session changed. Try again.");
    bridgeMock.resolveChatDecision
      .mockRejectedValueOnce(refusal)
      .mockImplementationOnce(async () => {
        // The engine holds the answer now, so the reload after it reads it too.
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [resolved] });
        return { resolved };
      });
    const notices = () => onError.mock.calls.filter(([said]) => said === words);
    render(lane());
    const sendButton = (await screen.findByTestId("chats-lane-poll-send")) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Monday" }));
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]?.[1]).toBe("Error: Your server session changed. Try again.");
    expect(notices()[0]?.[2], "Try again on the choice's toast").toEqual(expect.any(Function));
    expect(screen.queryByTestId("chats-lane-decision-resolved")).toBeNull();

    // A try that fails says so again, with Try again again.
    await act(async () => {
      notices()[0]?.[2]?.();
    });
    await waitFor(() => expect(notices()).toHaveLength(2));
    expect(notices()[1]?.[1]).toBe(refusal);
    expect(notices()[1]?.[2], "Try again after a failed try").toEqual(expect.any(Function));
    expect(screen.queryByTestId("chats-lane-decision-resolved")).toBeNull();

    await act(async () => {
      notices()[1]?.[2]?.();
    });
    await screen.findByTestId("chats-lane-decision-resolved");
    const answer = {
      workspaceId: "workspace-a",
      threadId: "thread-1",
      messageId: "message-1",
      resolvedByMessageId: "answer",
      chosenOption: "Monday",
    };
    expect(bridgeMock.resolveChatDecision.mock.calls).toEqual([[answer], [answer]]);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
    expect(notices()).toHaveLength(2);
  });

  function openPoll() {
    fireEvent.click(screen.getByTestId("chats-lane-add"));
    fireEvent.click(screen.getByTestId("chats-lane-poll-toggle"));
  }
  function draftPoll(question: string, choices: string[]) {
    const composer = screen.getByTestId("chats-lane-composer");
    fireEvent.change(composer, { target: { value: question } });
    openPoll();
    choices.forEach((choice, index) => {
      if (index >= 2) fireEvent.click(screen.getByTestId("chats-lane-poll-add"));
      fireEvent.change(screen.getAllByTestId("chats-lane-poll-choice")[index]!, {
        target: { value: choice },
      });
    });
    return composer as HTMLTextAreaElement;
  }
  it.each(["sent", "failed"] as const)(
    "asks a poll with its trimmed choices and clears it at the press when the send %s",
    async (outcome) => {
      render(lane());
      await screen.findByText("Old message");
      const composer = draftPoll("Lunch?", [" Soup ", "", "Salad"]);
      if (outcome === "sent")
        bridgeMock.sendChatMessage.mockResolvedValueOnce({
          message: message({ id: "poll", body: "Lunch?" }),
        });
      else bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Engine busy"));
      fireEvent.keyDown(composer, { key: "Enter" });
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "Lunch?",
        needsDecision: true,
        options: ["Soup", "Salad"],
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      });
      expect(screen.queryByTestId("chats-lane-poll")).toBeNull();
      expect(composer.value).toBe("");
      if (outcome === "sent")
        await waitFor(() => expect(screen.queryByTestId("chats-lane-pending")).toBeNull());
      else
        await waitFor(() =>
          expect(screen.getByTestId("chats-lane-pending-row").dataset.state).toBe("failed"),
        );
    },
  );

  it("does not send a poll the engine would refuse", async () => {
    render(lane());
    await screen.findByText("Old message");
    const composer = draftPoll("Lunch?", ["Soup", "Soup "]);
    expect((screen.getByTestId("chats-lane-send") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  const working = {
    liveRunId: "run-1",
    liveTriggerMessageId: null,
    pendingCount: 0,
    paused: false,
  };
  const idle = { liveRunId: null, liveTriggerMessageId: null, pendingCount: 0, paused: false };

  it("says why a run didn't reply under the message that asked, with Try again only when it can run again", async () => {
    const failedRun = {
      runId: "run-1",
      triggerMessageId: "message-1",
      words: "Nova didn't reply. dohc quit during its run.",
      retryable: true,
    };
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...idle, failedRun });
    render(lane("agent-dm", "workspace-a", "agent", "nova"));
    const line = await screen.findByTestId("chats-lane-run-failed");
    expect(line.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("message-1");
    expect(line.textContent).toBe(`${failedRun.words}Try again`);
    expect(screen.queryByTestId("chats-lane-run-next-step")).toBeNull();

    bridgeMock.retryStoppedRun.mockImplementationOnce(async () => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...idle, pendingCount: 1 });
      return { queued: true };
    });
    fireEvent.click(screen.getByTestId("chats-lane-run-try-again"));
    expect(bridgeMock.retryStoppedRun).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
      runId: "run-1",
    });
    await waitFor(() => expect(screen.queryByTestId("chats-lane-run-failed")).toBeNull());

    bridgeMock.chatDispatchStateForThread.mockResolvedValue({
      ...idle,
      failedRun: {
        ...failedRun,
        words: "Nova didn't reply. Its run ended with an error.",
        nextStep: { kind: "message", agentId: "nova", name: "Nova", handle: "Nova" },
        retryable: false,
      },
    });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    const failed = await screen.findByTestId("chats-lane-run-failed");
    expect(
      within(failed)
        .getAllByRole("status")
        .map((node) => node.textContent),
    ).toEqual(["Nova didn't reply. Its run ended with an error."]);
    expect(screen.queryByTestId("chats-lane-run-try-again")).toBeNull();
    expect(screen.queryByTestId("chats-lane-run-next-step")).toBeNull();
    const composer = screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement;
    await waitFor(() => expect(composer.disabled).toBe(false));
    const sends = bridgeMock.sendChatMessage.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Message Nova" }));
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("");
    expect(bridgeMock.sendChatMessage.mock.calls.length).toBe(sends);

    // Another agent's run with no @handle: its own chat, in words, since no
    // button can ready that message here.
    const failedWith = async (nextStep: NonNullable<ChatDispatchFailedRun["nextStep"]>) => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        ...idle,
        failedRun: {
          ...failedRun,
          words: "Nova didn't reply. Its run ended with an error.",
          nextStep,
          retryable: false,
        },
      });
      await act(async () => activity({ workspaceId: "workspace-a" }));
    };
    await failedWith({ kind: "message", agentId: "fox", name: "\u{1F98A}" });
    await waitFor(() =>
      expect(screen.getByTestId("chats-lane-run-next-step").textContent).toBe(
        "Message \u{1F98A} in its own chat to ask again.",
      ),
    );
    expect(screen.queryByTestId("chats-lane-run-actions")).toBeNull();
    for (const [nextStep, label] of [
      [{ kind: "add-agent" }, "Add an agent in Settings"],
      [{ kind: "turn-on", name: "Nova" }, "Turn Nova on in Settings"],
    ] as const) {
      await failedWith(nextStep);
      await waitFor(() =>
        expect(screen.getByTestId("chats-lane-run-open-settings").textContent).toBe(label),
      );
      expect(screen.queryByTestId("chats-lane-run-next-step")).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: "Turn Nova on in Settings" }));
    expect(onOpenAgentSettings).toHaveBeenCalledTimes(1);
  });

  it("stops the agent's run from its DM", async () => {
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(working);
    render(lane("agent-dm", "workspace-a", "agent"));
    await screen.findByText("Old message");
    expect(bridgeMock.chatDispatchStateForThread).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
    });
    bridgeMock.stopAgentRun.mockImplementationOnce(async () => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue(idle);
    });
    expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe(
      "Agent working",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    await waitFor(() => expect(screen.queryByTestId("chats-lane-working")).toBeNull());
    expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe("");
    expect(bridgeMock.stopAgentRun).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      runId: "run-1",
    });
  });

  it("shows every conversation two devices started before they synced, and goes on in the oldest", async () => {
    // Each device started the group's conversation, so sync kept two chat-lane threads.
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [
        thread({ id: "thread-later", createdAtMs: 2_000, messageCount: 2 }),
        thread({ id: "thread-first", createdAtMs: 1_000, messageCount: 1 }),
      ],
    });
    bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
      messages:
        threadId === "thread-first"
          ? [message({ id: "a", threadId, body: "From the laptop", createdAtMs: 1_000 })]
          : [
              message({ id: "b", threadId, body: "From the phone", createdAtMs: 2_000 }),
              message({
                id: "b-reply",
                threadId,
                body: "Booked",
                parentMessageId: "b",
                createdAtMs: 3_000,
              }),
            ],
    }));
    render(lane());
    await screen.findByText("From the laptop");
    expect(screen.getByText("From the phone")).toBeTruthy();
    // A run in either thread is the conversation's.
    expect(bridgeMock.chatDispatchStateForThread).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-first",
      laneThreadIds: ["thread-later"],
    });
    bridgeMock.sendChatMessage.mockResolvedValueOnce({
      message: message({ id: "c", threadId: "thread-first", body: "Next" }),
    });
    send("Next");
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-first",
        body: "Next",
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      }),
    );
    // Both threads are marked read up to what showed.
    await waitFor(() =>
      expect(bridgeMock.markChatThreadRead).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-later",
        upToSequence: 2,
      }),
    );
    // A reply to the phone's message goes on in the phone's thread.
    fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));
    const reply = await screen.findByTestId("chats-lane-thread-composer");
    bridgeMock.sendChatMessage.mockResolvedValueOnce({
      message: message({ id: "d", threadId: "thread-later", body: "Thanks", parentMessageId: "b" }),
    });
    fireEvent.change(reply, { target: { value: "Thanks" } });
    fireEvent.keyDown(reply, { key: "Enter" });
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-later",
        body: "Thanks",
        parentMessageId: "b",
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      }),
    );
  });

  it("stops an agent's run from a group's chat and goes on in the composer", async () => {
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({
      ...working,
      liveStartedAtMs: Date.now() - 65_000,
      liveAgent: { agentId: "nova", name: "Nova" },
    });
    render(lane());
    expect((await screen.findByTestId("chats-lane-working")).textContent).toMatch(
      /^NovaWorking1m \d+sStop$/,
    );
    expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe(
      "Agent working",
    );
    bridgeMock.stopAgentRun.mockImplementationOnce(async () => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue(idle);
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    await waitFor(() => expect(screen.queryByTestId("chats-lane-working")).toBeNull());
    expect(bridgeMock.stopAgentRun).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      runId: "run-1",
    });
    expect(document.activeElement).toBe(screen.getByTestId("chats-lane-composer"));
  });

  it("hides the waiting line while this computer pauses agent replies, and reads it again on resume", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "ask", body: "Plan day 1" }),
        message({ id: "later", body: "Add the ferry times" }),
      ],
    });
    const queued = { ...working, liveTriggerMessageId: "ask", pendingCount: 1 };
    const waiting = {
      ...queued,
      waiting: { agentId: "nova", name: "Nova", triggerMessageIds: ["later"] },
    };
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(waiting);
    const view = render(lane("agent-dm", "workspace-a", "agent", "nova"));
    await screen.findByTestId("chats-lane-waiting");

    view.rerender(lane("agent-dm", "workspace-a", "agent", "nova", [], true));
    expect(screen.queryByTestId("chats-lane-waiting")).toBeNull();
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...queued, pendingCount: 2 });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    await waitFor(() =>
      expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe(
        "Agent working, 2 queued",
      ),
    );

    // No activity follows the resume, so the lane reads its dispatch itself.
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...waiting, pendingCount: 2 });
    view.rerender(lane("agent-dm", "workspace-a", "agent", "nova", [], false));
    expect((await screen.findByTestId("chats-lane-waiting")).textContent).toBe(
      "Waiting for Nova to finish its current run.",
    );
  });

  it("finishes a stop after the reader left the workspace without painting the new one", async () => {
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(working);
    const stop = deferred<void>();
    bridgeMock.stopAgentRun.mockReturnValueOnce(stop.promise);
    const view = render(lane("agent-dm", "workspace-a", "agent"));
    fireEvent.click(await screen.findByRole("button", { name: "Stop agent run" }));
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({
      ...working,
      liveRunId: "run-b",
      liveTriggerMessageId: null,
    });
    bridgeMock.stopAgentRun.mockReturnValueOnce(new Promise(() => undefined));
    view.rerender(lane("agent-dm", "workspace-b", "agent"));
    fireEvent.click(await screen.findByRole("button", { name: "Stop agent run" }));
    const reads = bridgeMock.chatDispatchStateForThread.mock.calls.length;
    await act(async () => stop.resolve());
    expect(bridgeMock.chatDispatchStateForThread).toHaveBeenCalledTimes(reads);
    expect(
      (screen.getByRole("button", { name: "Stop agent run" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows a run's exit code once it ends, with no new message", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "ask", body: "Plan the trip" }),
        message({
          id: "reply",
          body: "Here is a plan",
          authorKind: "agent",
          authorDisplayName: "Nova",
        }),
      ],
    });
    const run = {
      runId: "run-1",
      threadId: "thread-1",
      triggerMessageId: "ask",
      command: "nova reply",
      startedAtMs: 1_000,
    };
    bridgeMock.chatRunRecordsForThread.mockResolvedValue({ runs: { reply: run } });
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(working);
    render(lane("agent-dm", "workspace-a", "agent"));
    await screen.findByText("Here is a plan");
    fireEvent.click(screen.getByTestId("chats-lane-more"));
    fireEvent.click(await screen.findByTestId("chats-lane-more-run-details"));
    expect((await screen.findByTestId("chats-run-exit-code")).textContent).toBe("-");
    bridgeMock.chatRunRecordsForThread.mockResolvedValue({
      runs: { reply: { ...run, exitCode: 0 } },
    });
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(idle);
    await act(async () => activity({ workspaceId: "workspace-a" }));
    await waitFor(() => expect(screen.getByTestId("chats-run-exit-code").textContent).toBe("0"));
  });

  it("attaches the change a review applied to its reply, and the asking message shows that change applied", async () => {
    const place = world();
    ask(place);
    // Ada adds a field after the message, so the review applies another change than the one asked.
    const phone = structuredClone(asked);
    phone.tables[0]!.fields.push({
      fieldId: id(10),
      name: "Phone",
      sqlColumn: "phone",
      type: "text",
      required: false,
      unique: false,
    });
    place.files["volunteers/dataset.json"] = JSON.stringify(phone, null, 2);
    place.moments.push(
      place.moment(
        5,
        "volunteers/dataset.json",
        3_500,
        { personAuthorName: "Ada" },
        JSON.stringify(phone),
      ),
    );
    vi.stubGlobal("dohcDesktop", { ...window.dohcDesktop, ...place.api });
    const attachment = (messageId: string, pathHint: string, createdAtMs: number) => ({
      attachmentId: `attachment-${messageId}`,
      threadId: "thread-1",
      messageId,
      targetKind: "file" as const,
      pathHint,
      createdAtMs,
    });
    const asks = message({
      id: "asks",
      body: "Here's the due date.",
      authorKind: "agent",
      authorDisplayName: "Claude Code",
      createdAtMs: 3_000,
      attachments: [attachment("asks", proposalPath, 3_000)],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [asks] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({
      decisions: [{ threadId: "thread-1", messageId: "asks", state: "open", atMs: 1 }],
    });
    bridgeMock.sendChatMessage.mockImplementation(async (input: SendChatMessagePayload) => {
      const reply = message({
        id: "applied",
        body: input.body,
        createdAtMs: 4_000,
        attachments: (input.fileReferences ?? []).map((reference) =>
          attachment("applied", reference.path, 4_000),
        ),
      });
      const resolved = {
        threadId: "thread-1",
        messageId: "asks",
        state: "resolved" as const,
        resolvedByMessageId: "applied",
        atMs: 4_000,
      };
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [asks, reply] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [resolved] });
      return { message: reply, resolved: [resolved] };
    });
    render(lane("agent-dm", "workspace-a", "agent"));
    fireEvent.click(await screen.findByTestId("chats-lane-change-review-button"));
    const dialog = await screen.findByTestId("chats-lane-change-review-dialog");
    const apply = within(dialog).getByTestId("chats-lane-change-review-apply");
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(apply);
    await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce());
    const sent = bridgeMock.sendChatMessage.mock.calls[0]![0];
    expect(sent.resolves).toEqual([{ messageId: "asks" }]);
    const recorded = sent.fileReferences?.[0]?.path ?? "";
    expect(recorded).toMatch(COLLECTION_CHANGE_FILE);
    expect(recorded).not.toBe(proposalPath);
    expect(JSON.parse(place.files[recorded]!).revisionSha256).toBe(place.head().revisionSha256);
    expect(await screen.findByText("Applied")).toBeTruthy();
    expect(
      within(screen.getByText("Added the field Phone").closest("li")!).getByText(/^Ada · /u),
    ).toBeTruthy();
    expect(screen.queryByTestId("chats-lane-change-edited")).toBeNull();
    expect(screen.queryByText("Undone")).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it("asks to trust the workspace when a change card's Apply answers an agent that Restricted Mode holds", async () => {
    const place = world();
    ask(place);
    vi.stubGlobal("dohcDesktop", { ...window.dohcDesktop, ...place.api });
    const asks = message({
      id: "asks",
      body: "Here's the due date.",
      authorKind: "agent",
      authorDisplayName: "Claude Code",
      createdAtMs: 3_000,
      attachments: [
        {
          attachmentId: "attachment-asks",
          threadId: "thread-1",
          messageId: "asks",
          targetKind: "file",
          pathHint: proposalPath,
          createdAtMs: 3_000,
        },
      ],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [asks] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({
      decisions: [{ threadId: "thread-1", messageId: "asks", state: "open", atMs: 1 }],
    });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "applied", body: "Applied the change to Volunteers." }),
      resolved: [
        {
          threadId: "thread-1",
          messageId: "asks",
          state: "resolved",
          resolvedByMessageId: "applied",
          atMs: 4_000,
        },
      ],
      waitsForTrust: true,
    });
    render(lane("agent-dm", "workspace-a", "agent"));
    fireEvent.click(await screen.findByTestId("chats-lane-change-apply"));
    await waitFor(() => expect(onAgentWaitsForTrust).toHaveBeenCalledWith("workspace-a"));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("marks the question answered from Try again on a reply that posted while it stayed open, and never sends again", async () => {
    const words = "Sent your reply. dohc could not mark the question answered.";
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({
          id: "question",
          body: "What should I call the file?",
          authorKind: "agent",
          authorDisplayName: "Nova",
        }),
      ],
    });
    const decision = { threadId: "thread-1", messageId: "question", state: "open", atMs: 1 };
    const resolved = { ...decision, state: "resolved", resolvedByMessageId: "answer" };
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "answer", body: "notes.md", parentMessageId: "question" }),
      resolveFailures: [
        { messageId: "question", failure: "Error: Your server session changed. Try again." },
      ],
    });
    const refusal = new Error("Your server session changed. Try again.");
    bridgeMock.resolveChatDecision
      .mockRejectedValueOnce(refusal)
      .mockImplementationOnce(async () => {
        // The engine holds the answer now, so the reload after it reads it too.
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [resolved] });
        return { resolved };
      });
    const notices = () => onError.mock.calls.filter(([said]) => said === words);
    render(lane("agent-dm", "workspace-a", "agent"));
    fireEvent.click(await screen.findByRole("button", { name: "Answer" }));
    const reply = await screen.findByTestId("chats-lane-thread-composer");
    fireEvent.change(reply, { target: { value: "notes.md" } });
    fireEvent.keyDown(reply, { key: "Enter" });
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]?.[1]).toBe("Error: Your server session changed. Try again.");
    expect(notices()[0]?.[2], "Try again on the reply's toast").toEqual(expect.any(Function));
    expect(screen.queryByTestId("chats-lane-decision-resolved")).toBeNull();

    // A try that fails says so again, with Try again again.
    await act(async () => {
      notices()[0]?.[2]?.();
    });
    await waitFor(() => expect(notices()).toHaveLength(2));
    expect(notices()[1]?.[1]).toBe(refusal);
    expect(notices()[1]?.[2], "Try again after a failed try").toEqual(expect.any(Function));
    expect(screen.queryByTestId("chats-lane-decision-resolved")).toBeNull();

    await act(async () => {
      notices()[1]?.[2]?.();
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("chats-lane-decision-resolved")[0]!.textContent).toBe(
        "Answered",
      ),
    );
    const answer = {
      workspaceId: "workspace-a",
      threadId: "thread-1",
      messageId: "question",
      resolvedByMessageId: "answer",
    };
    expect(bridgeMock.resolveChatDecision.mock.calls).toEqual([[answer], [answer]]);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
    expect(notices()).toHaveLength(2);
  });

  it("keeps the reply box usable while a reply sends, so Answer puts the cursor there at once", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "ask", body: "Write the summary" }),
        message({
          id: "question",
          body: "Which file?",
          parentMessageId: "ask",
          authorKind: "agent",
          authorDisplayName: "Nova",
        }),
      ],
    });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({
      decisions: [{ threadId: "thread-1", messageId: "question", state: "open", atMs: 1 }],
    });
    const sent = deferred<{ message: ReturnType<typeof message> }>();
    bridgeMock.sendChatMessage.mockReturnValueOnce(sent.promise);
    render(lane("agent-dm", "workspace-a", "agent"));
    fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));
    const reply = (await screen.findByTestId("chats-lane-thread-composer")) as HTMLTextAreaElement;
    fireEvent.change(reply, { target: { value: "One moment" } });
    fireEvent.keyDown(reply, { key: "Enter" });
    expect(reply.disabled).toBe(false);
    expect(reply.value).toBe("");
    // Pressing Answer moves focus to it, as a click does in a browser.
    const answer = screen.getByRole("button", { name: "Answer" });
    answer.focus();
    fireEvent.click(answer);
    await waitFor(() => expect(document.activeElement).toBe(reply));
    await act(async () =>
      sent.resolve({
        message: message({ id: "plain", body: "One moment", parentMessageId: "ask" }),
      }),
    );
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "answer", body: "notes.md", parentMessageId: "ask" }),
    });
    fireEvent.change(reply, { target: { value: "notes.md" } });
    fireEvent.keyDown(reply, { key: "Enter" });
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "notes.md",
        parentMessageId: "ask",
        resolves: [{ messageId: "question" }],
      }),
    );
  });

  it("answers an open question asked in a thread from that thread", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "ask", body: "Write the summary" }),
        message({
          id: "question",
          body: "Which file?",
          parentMessageId: "ask",
          authorKind: "agent",
          authorDisplayName: "Nova",
        }),
      ],
    });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({
      decisions: [{ threadId: "thread-1", messageId: "question", state: "open", atMs: 1 }],
    });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "answer", body: "notes.md", parentMessageId: "ask" }),
    });
    render(lane("agent-dm", "workspace-a", "agent"));
    fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));
    const reply = await screen.findByTestId("chats-lane-thread-composer");
    reply.blur();
    fireEvent.click(await screen.findByRole("button", { name: "Answer" }));
    await waitFor(() => expect(document.activeElement).toBe(reply));
    fireEvent.change(reply, { target: { value: "notes.md" } });
    fireEvent.keyDown(reply, { key: "Enter" });
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "notes.md",
        parentMessageId: "ask",
        resolves: [{ messageId: "question" }],
      }),
    );
    await waitFor(() => expect((reply as HTMLTextAreaElement).value).toBe(""));
    fireEvent.change(reply, { target: { value: "Thanks" } });
    fireEvent.keyDown(reply, { key: "Enter" });
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "Thanks",
        parentMessageId: "ask",
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      }),
    );
  });

  describe("multi-poll batch box, free-form answers, and decline", () => {
    function threePolls() {
      const q1 = message({
        id: "q1",
        body: "1. How much of Wallet should Money match?",
        authorKind: "agent",
        authorDisplayName: "Nova",
        createdAtMs: 10,
      });
      const q2 = message({
        id: "q2",
        body: "2. How should Money look?",
        authorKind: "agent",
        authorDisplayName: "Nova",
        createdAtMs: 20,
      });
      const q3 = message({
        id: "q3",
        body: "3. Where should your real money data live?\nAlso, what feels unpleasant?",
        authorKind: "agent",
        authorDisplayName: "Nova",
        createdAtMs: 30,
      });
      const decisions = [
        {
          threadId: "thread-1",
          messageId: "q1",
          state: "open" as const,
          atMs: 10,
          options: ["A", "B"],
        },
        {
          threadId: "thread-1",
          messageId: "q2",
          state: "open" as const,
          atMs: 20,
          options: ["Wallet", "Fresh"],
        },
        {
          threadId: "thread-1",
          messageId: "q3",
          state: "open" as const,
          atMs: 30,
          options: ["Synced", "Local"],
        },
      ];
      return { messages: [q1, q2, q3], decisions };
    }

    it("stages inline and docked picks across multiple polls and submits one message resolving all of them", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      const resolved = [
        {
          ...decisions[0]!,
          state: "resolved" as const,
          resolvedByMessageId: "ans",
          chosenOption: "A",
        },
        { ...decisions[1]!, state: "resolved" as const, resolvedByMessageId: "ans" },
        {
          ...decisions[2]!,
          state: "resolved" as const,
          resolvedByMessageId: "ans",
          chosenOption: "Synced",
        },
      ];
      bridgeMock.sendChatMessage.mockImplementation(async (input: SendChatMessagePayload) => {
        const reply = message({ id: "ans", body: input.body, createdAtMs: 40 });
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [...messages, reply] });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: resolved });
        return { message: reply, resolved };
      });

      render(lane("agent-dm", "workspace-a", "agent"));
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      expect(within(dock).getByTestId("chats-lane-multi-poll-step").textContent).toBe("1 of 3");

      // Clicking an inline option on poll 1 stages it without instant-sending and advances the dock.
      const q1Row = document.querySelector('[data-message-id="q1"]') as HTMLElement;
      fireEvent.click(within(q1Row).getByRole("button", { name: "A" }));
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
      expect(within(q1Row).getByRole("button", { name: "A" }).dataset.chosen).toBe("true");
      expect(within(dock).getByTestId("chats-lane-multi-poll-step").textContent).toBe("2 of 3");

      // Answer Q2 with a free-form custom answer, then advance to Q3.
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-other"));
      fireEvent.change(within(dock).getByTestId("chats-lane-multi-poll-note"), {
        target: { value: "Warm paper theme" },
      });
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-next"));
      expect(within(dock).getByTestId("chats-lane-multi-poll-step").textContent).toBe("3 of 3");

      // Answer Q3 with preset choice + feedback note, then submit all 3 at once.
      fireEvent.click(within(dock).getByRole("button", { name: "Synced" }));
      fireEvent.change(within(dock).getByTestId("chats-lane-multi-poll-note"), {
        target: { value: "Tab switching lags" },
      });
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-submit"));

      await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce());
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "1. A\n\n2. Warm paper theme\n\n3. Synced\n   Tab switching lags",
        resolves: [
          { messageId: "q1", chosenOption: "A" },
          { messageId: "q2" },
          { messageId: "q3", chosenOption: "Synced" },
        ],
      });
      await waitFor(() => expect(screen.queryByTestId("chats-lane-multi-poll")).toBeNull());
      expect(screen.getAllByTestId("chats-lane-decision-resolved")).toHaveLength(3);
    });

    it("declines all open polls in the batch with one message", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      const resolved = decisions.map((decision) => ({
        ...decision,
        state: "resolved" as const,
        resolvedByMessageId: "declined",
      }));
      bridgeMock.sendChatMessage.mockImplementation(async (input: SendChatMessagePayload) => {
        const reply = message({ id: "declined", body: input.body, createdAtMs: 40 });
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [...messages, reply] });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: resolved });
        return { message: reply, resolved };
      });

      render(lane("agent-dm", "workspace-a", "agent"));
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-decline"));

      await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce());
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "Declined.",
        resolves: [{ messageId: "q1" }, { messageId: "q2" }, { messageId: "q3" }],
      });
      await waitFor(() => expect(screen.queryByTestId("chats-lane-multi-poll")).toBeNull());
    });

    it("keeps the dock open if external resolution drops open polls from two to one mid-draft", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages: messages.slice(0, 2) });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: decisions.slice(0, 2) });

      render(lane("agent-dm", "workspace-a", "agent"));
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      expect(within(dock).getByTestId("chats-lane-multi-poll-step").textContent).toBe("1 of 2");

      // Poll 1 resolves externally; dock stays open on poll 2 instead of reverting to instant-send.
      bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({
        decisions: [
          { ...decisions[0]!, state: "resolved", resolvedByMessageId: "other", chosenOption: "A" },
          decisions[1]!,
        ],
      });
      await act(async () => activity({ workspaceId: "workspace-a" }));
      await waitFor(() =>
        expect(within(dock).getByTestId("chats-lane-multi-poll-prompt").textContent).toBe(
          "2. How should Money look?",
        ),
      );
      const q2Row = document.querySelector('[data-message-id="q2"]') as HTMLElement;
      fireEvent.click(within(q2Row).getByRole("button", { name: "Fresh" }));
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    });

    it("drops a poll its reader deleted from the dock before the next read", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      const owner: MembersResult = {
        status: "ready",
        view: {
          workspaceId: "workspace-a",
          workspaceName: "Trip",
          viewer: { memberId: "owner", role: "owner" },
          memberLevel: "edit",
          inviteLink: { enabled: false, url: null },
          groupRules: [],
          folderRules: [],
          people: [],
        },
      };
      bridgeMock.workspaceMembers.mockImplementation(
        async (input: { request: { action: string } }) =>
          input.request.action === "list" ? owner : { status: "done" },
      );
      render(
        <WorkspaceSessionProvider workspaceId="workspace-a">
          <MessageDeleteRole workspaceId="workspace-a" refreshKey="online" admitted>
            {lane()}
          </MessageDeleteRole>
        </WorkspaceSessionProvider>,
      );
      const prompt = () => screen.getByTestId("chats-lane-multi-poll-prompt").textContent;
      await screen.findByTestId("chats-lane-multi-poll");
      expect(prompt()).toBe("1. How much of Wallet should Money match?");

      const q1Row = document.querySelector('[data-message-id="q1"]') as HTMLElement;
      fireEvent.click(await within(q1Row).findByTestId("chats-lane-delete"));
      fireEvent.click(screen.getByTestId("message-delete-confirm"));
      await waitFor(() => expect(prompt()).toBe("2. How should Money look?"));
    });

    it("stages choices clicked inside the thread panel while the batch dock is open", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages: messages.slice(0, 2) });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: decisions.slice(0, 2) });

      render(lane("agent-dm", "workspace-a", "agent"));
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      const q1Row = document.querySelector('[data-message-id="q1"]') as HTMLElement;
      fireEvent.click(within(q1Row).getByTestId("chats-lane-reply-in-thread"));

      const panel = await screen.findByTestId("chats-lane-thread-panel");
      fireEvent.click(within(panel).getByRole("button", { name: "A" }));
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
      expect(within(dock).getByTestId("chats-lane-multi-poll-progress").textContent).toBe(
        "1 of 2 answered",
      );
      expect(within(dock).getByTestId("chats-lane-multi-poll-step").textContent).toBe("2 of 2");
    });

    it("retries all failed targets through one Try again action and retains any still failing", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      const resolvedQ1 = {
        ...decisions[0]!,
        state: "resolved" as const,
        resolvedByMessageId: "ans",
        chosenOption: "A",
      };
      const resolvedQ2 = {
        ...decisions[1]!,
        state: "resolved" as const,
        resolvedByMessageId: "ans",
        chosenOption: "Wallet",
      };
      const resolvedQ3 = {
        ...decisions[2]!,
        state: "resolved" as const,
        resolvedByMessageId: "ans",
        chosenOption: "Synced",
      };
      bridgeMock.sendChatMessage.mockResolvedValue({
        message: message({ id: "ans", body: "1. A\n2. Wallet\n3. Synced", createdAtMs: 40 }),
        resolved: [resolvedQ1],
        resolveFailures: [
          { messageId: "q2", failure: "Error: Session changed" },
          { messageId: "q3", failure: "Error: Session changed" },
        ],
      });
      bridgeMock.resolveChatDecision
        .mockResolvedValueOnce({ resolved: resolvedQ2 })
        .mockRejectedValueOnce(new Error("Still busy"))
        .mockImplementationOnce(async () => {
          bridgeMock.listChatThreadDecisions.mockResolvedValue({
            decisions: [resolvedQ1, resolvedQ2, resolvedQ3],
          });
          return { resolved: resolvedQ3 };
        });

      render(lane("agent-dm", "workspace-a", "agent"));
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      fireEvent.click(within(dock).getByRole("button", { name: "A" }));
      fireEvent.click(within(dock).getByRole("button", { name: "Wallet" }));
      fireEvent.click(within(dock).getByRole("button", { name: "Synced" }));
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-submit"));

      await waitFor(() => expect(onError).toHaveBeenCalledOnce());
      const firstRetry = onError.mock.calls[0]?.[2] as (() => void) | undefined;
      expect(firstRetry).toEqual(expect.any(Function));
      await act(async () => firstRetry?.());

      await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
      expect(bridgeMock.resolveChatDecision).toHaveBeenNthCalledWith(1, {
        workspaceId: "workspace-a",
        threadId: "thread-1",
        messageId: "q2",
        resolvedByMessageId: "ans",
        chosenOption: "Wallet",
      });
      expect(bridgeMock.resolveChatDecision).toHaveBeenNthCalledWith(2, {
        workspaceId: "workspace-a",
        threadId: "thread-1",
        messageId: "q3",
        resolvedByMessageId: "ans",
        chosenOption: "Synced",
      });

      const secondRetry = onError.mock.calls[1]?.[2] as (() => void) | undefined;
      await act(async () => secondRetry?.());

      expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
      expect(bridgeMock.resolveChatDecision).toHaveBeenCalledTimes(3);
      expect(bridgeMock.resolveChatDecision).toHaveBeenNthCalledWith(3, {
        workspaceId: "workspace-a",
        threadId: "thread-1",
        messageId: "q3",
        resolvedByMessageId: "ans",
        chosenOption: "Synced",
      });
    });

    it("supports free-form answers and decline on a single open poll", async () => {
      const q = message({
        id: "q1",
        body: "Which day?",
        authorKind: "agent",
        authorDisplayName: "Nova",
        createdAtMs: 10,
      });
      const decision = {
        threadId: "thread-1",
        messageId: "q1",
        state: "open" as const,
        atMs: 10,
        options: ["Friday", "Monday"],
      };
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [q] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
      const freeFormMsg = message({
        id: "ans",
        body: "Wednesday works better",
        createdAtMs: 20,
      });
      const freeFormResolved = {
        ...decision,
        state: "resolved" as const,
        resolvedByMessageId: "ans",
      };
      bridgeMock.sendChatMessage
        .mockRejectedValueOnce(new Error("Offline"))
        .mockImplementationOnce(async () => {
          bridgeMock.listChatMessages.mockResolvedValue({ messages: [q, freeFormMsg] });
          bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [freeFormResolved] });
          return { message: freeFormMsg, resolved: [freeFormResolved] };
        });

      const view = render(
        lane("agent-dm", "workspace-a", "agent", "nova", [], false, {
          agentSwitcher: {
            path: "nova",
            focusDraft: { current: null },
            choices: () => [],
            refresh: vi.fn(),
            connect: vi.fn(),
            block: vi.fn(),
          },
        }),
      );
      const picker = screen.getByRole("button", { name: /Switch agent/ }) as HTMLButtonElement;
      expect(screen.queryByTestId("chats-lane-multi-poll")).toBeNull();
      fireEvent.click(await screen.findByTestId("chats-lane-poll-other"));
      fireEvent.change(screen.getByTestId("chats-lane-poll-other-input"), {
        target: { value: "Wednesday works better" },
      });
      expect(picker.disabled).toBe(true);
      fireEvent.click(screen.getByTestId("chats-lane-poll-send"));
      await waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect((screen.getByTestId("chats-lane-poll-other-input") as HTMLTextAreaElement).value).toBe(
        "Wednesday works better",
      );

      fireEvent.click(screen.getByTestId("chats-lane-poll-send"));
      await waitFor(() =>
        expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith({
          workspaceId: "workspace-a",
          threadId: "thread-1",
          body: "Wednesday works better",
          resolves: [{ messageId: "q1" }],
        }),
      );
      expect((await screen.findByTestId("chats-lane-decision-resolved")).textContent).toBe(
        "Answered",
      );
      expect(await screen.findByText("Wednesday works better")).toBeTruthy();
      await waitFor(() => expect(picker.disabled).toBe(false));

      view.unmount();
      bridgeMock.sendChatMessage.mockClear();
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
      const declinedMsg = message({ id: "dec", body: "Declined.", createdAtMs: 21 });
      const declinedDecision = {
        ...decision,
        state: "resolved" as const,
        resolvedByMessageId: "dec",
      };
      bridgeMock.sendChatMessage.mockImplementationOnce(async () => {
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [q, declinedMsg] });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [declinedDecision] });
        return { message: declinedMsg, resolved: [declinedDecision] };
      });
      render(lane("agent-dm", "workspace-a", "agent"));
      fireEvent.click(await screen.findByTestId("chats-lane-poll-decline"));
      await waitFor(() =>
        expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
          workspaceId: "workspace-a",
          threadId: "thread-1",
          body: "Declined.",
          resolves: [{ messageId: "q1" }],
        }),
      );
      await waitFor(() =>
        expect(screen.getByTestId("chats-lane-decision-resolved").textContent).toBe("Declined"),
      );
    });

    it("carries an in-progress single-poll free-form draft into the dock when a second poll arrives", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [messages[0]!] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decisions[0]!] });

      render(lane("agent-dm", "workspace-a", "agent"));
      fireEvent.click(await screen.findByTestId("chats-lane-poll-other"));
      fireEvent.change(screen.getByTestId("chats-lane-poll-other-input"), {
        target: { value: "Only accounts and budgets" },
      });

      bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: messages.slice(0, 2) });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: decisions.slice(0, 2) });
      await act(async () => activity({ workspaceId: "workspace-a" }));

      const dock = await screen.findByTestId("chats-lane-multi-poll");
      expect(within(dock).getByTestId("chats-lane-multi-poll-other").dataset.chosen).toBe("true");
      expect(
        (within(dock).getByTestId("chats-lane-multi-poll-note") as HTMLTextAreaElement).value,
      ).toBe("Only accounts and budgets");
    });

    it("stages a single-poll preset until Send answer, supports deselect/cancel, and carries it into the dock", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [messages[0]!] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decisions[0]!] });

      render(lane("agent-dm", "workspace-a", "agent"));
      const options = await screen.findAllByTestId("chats-lane-poll-option");
      const send = screen.getByTestId("chats-lane-poll-send") as HTMLButtonElement;
      expect(send.disabled).toBe(true);

      fireEvent.click(options[1]!);
      expect(options[1]!.dataset.chosen).toBe("true");
      expect(send.disabled).toBe(false);
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();

      // Clicking the picked choice again deselects it.
      fireEvent.click(options[1]!);
      expect(options[1]!.dataset.chosen).toBe("false");
      expect(send.disabled).toBe(true);

      // Cancel clears a staged pick.
      fireEvent.click(options[0]!);
      expect(options[0]!.dataset.chosen).toBe("true");
      fireEvent.click(screen.getByTestId("chats-lane-poll-cancel"));
      expect(options[0]!.dataset.chosen).toBe("false");
      expect(send.disabled).toBe(true);

      // A staged preset carries into the multi-poll dock when a second poll arrives.
      fireEvent.click(options[1]!);
      bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: messages.slice(0, 2) });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: decisions.slice(0, 2) });
      await act(async () => activity({ workspaceId: "workspace-a" }));

      const dock = await screen.findByTestId("chats-lane-multi-poll");
      expect(within(dock).getAllByTestId("chats-lane-multi-poll-option")[1]!.dataset.chosen).toBe(
        "true",
      );
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    });

    it("does not echo a multi-poll batch reply as an individual poll's custom answer, while still showing batch Decline", async () => {
      const { messages, decisions } = threePolls();
      const batchReply = message({
        id: "batch-ans",
        body: "1. Monthly\n2. Only accounts and budgets",
        createdAtMs: 50,
      });
      bridgeMock.listChatMessages.mockResolvedValue({
        messages: [messages[0]!, messages[1]!, batchReply],
      });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({
        decisions: [
          {
            ...decisions[0]!,
            state: "resolved",
            chosenOption: "Monthly",
            resolvedByMessageId: "batch-ans",
          },
          { ...decisions[1]!, state: "resolved", resolvedByMessageId: "batch-ans" },
        ],
      });

      const view = render(lane("agent-dm", "workspace-a", "agent"));
      await waitFor(() =>
        expect(screen.getAllByTestId("chats-lane-decision-resolved")).toHaveLength(2),
      );
      expect(screen.queryByTestId("chats-lane-poll-other-answer")).toBeNull();
      view.unmount();

      const declineReply = message({ id: "batch-decline", body: "Declined.", createdAtMs: 51 });
      bridgeMock.listChatMessages.mockResolvedValue({
        messages: [messages[0]!, messages[1]!, declineReply],
      });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({
        decisions: [
          { ...decisions[0]!, state: "resolved", resolvedByMessageId: "batch-decline" },
          { ...decisions[1]!, state: "resolved", resolvedByMessageId: "batch-decline" },
        ],
      });

      render(lane("agent-dm", "workspace-a", "agent"));
      await waitFor(() =>
        expect(
          screen.getAllByTestId("chats-lane-decision-resolved").map((node) => node.textContent),
        ).toEqual(["Declined", "Declined"]),
      );
      expect(screen.queryByTestId("chats-lane-poll-other-answer")).toBeNull();
    });
  });

  describe("paused dispatch recovery", () => {
    it("shows Resume for a budget-paused chat thread and hides Resume when read-only", async () => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 1,
        paused: true,
      });
      bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);

      const view = render(lane("agent-dm", "workspace-a", "agent"));
      const strip = await screen.findByTestId("chats-lane-dispatch-status");
      expect(strip.textContent).toContain("Agent replies paused");
      expect(screen.getByTestId("chats-lane-dispatch-announcement").textContent).toBe(
        "Agent replies paused",
      );

      bridgeMock.chatDispatchStateForThread.mockResolvedValueOnce({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 0,
        paused: false,
      });
      fireEvent.click(screen.getByTestId("chats-lane-resume-dispatch"));
      await waitFor(() =>
        expect(bridgeMock.resumeThreadDispatch).toHaveBeenCalledWith({
          workspaceId: "workspace-a",
          threadId: "thread-1",
        }),
      );
      await waitFor(() => expect(screen.queryByTestId("chats-lane-dispatch-status")).toBeNull());
      view.unmount();

      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 1,
        paused: true,
      });
      render(
        <WorkspaceSessionProvider workspaceId="workspace-a">
          <ReactionStoreProvider workspaceId="workspace-a">
            <PendingSendsProvider workspaceId="workspace-a">
              <ChatLane
                workspaceId="workspace-a"
                channel={channel({ id: "agent-dm", type: "chat", kind: "agent" })}
                locked
                mentionCandidates={[]}
                onError={onError}
                onThreadRead={onThreadRead}
                revision={0}
              />
            </PendingSendsProvider>
          </ReactionStoreProvider>
        </WorkspaceSessionProvider>,
      );
      const lockedStrip = await screen.findByTestId("chats-lane-dispatch-status");
      expect(lockedStrip.textContent).toContain("Read-only");
      expect(screen.queryByTestId("chats-lane-resume-dispatch")).toBeNull();
    });

    it("resumes only the specific folded post when one paused post sits beside another", async () => {
      bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
        threads:
          laneName === "posts"
            ? [
                thread({ id: "post-paused", title: "Paused wake" }),
                thread({ id: "post-ok", title: "Other post" }),
              ]
            : [thread({ id: "chat-main" })],
      }));
      bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
        messages:
          threadId === "post-paused"
            ? [
                message({
                  id: "p1",
                  threadId: "post-paused",
                  body: "Paused post root",
                  createdAtMs: 1,
                }),
                message({
                  id: "p2",
                  threadId: "post-paused",
                  body: "Paused post reply",
                  createdAtMs: 2,
                }),
              ]
            : threadId === "post-ok"
              ? [
                  message({
                    id: "o1",
                    threadId: "post-ok",
                    body: "Other post root",
                    createdAtMs: 3,
                  }),
                ]
              : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 4 })],
      }));
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 0,
        paused: false,
        pausedOtherThreadIds: ["post-paused"],
      });
      bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);

      render(lane("agent-dm", "workspace-a", "agent"));
      const inlineLines = await screen.findAllByTestId("chats-lane-post-paused");
      expect(inlineLines).toHaveLength(1);
      expect(screen.queryByTestId("chats-lane-dispatch-status")).toBeNull();

      fireEvent.click(screen.getByTestId("chats-lane-resume-post"));
      await waitFor(() =>
        expect(bridgeMock.resumeThreadDispatch).toHaveBeenCalledExactlyOnceWith({
          workspaceId: "workspace-a",
          threadId: "post-paused",
        }),
      );
    });

    it("shows the run at work with Stop beside the Resume of a paused post", async () => {
      bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
        threads:
          laneName === "posts"
            ? [thread({ id: "post-paused", title: "Paused wake" })]
            : [thread({ id: "chat-main" })],
      }));
      bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
        messages:
          threadId === "post-paused"
            ? [message({ id: "p1", threadId, body: "Paused post root", createdAtMs: 1 })]
            : [message({ id: "c1", threadId, body: "Main chat", createdAtMs: 4 })],
      }));
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: "run-1",
        liveTriggerMessageId: "c1",
        liveStartedAtMs: Date.now() - 5_000,
        liveAgent: { agentId: "nova", name: "Nova" },
        pendingCount: 0,
        paused: false,
        pausedOtherThreadIds: ["post-paused"],
      });

      render(lane("agent-dm", "workspace-a", "agent"));
      const working = await screen.findByTestId("chats-lane-working");
      expect(working.textContent).toMatch(/^NovaWorking[5-9]sStop$/);
      expect(screen.getByTestId("chats-lane-resume-post")).toBeTruthy();
    });

    it("shows computer-wide Resume when dispatchPaused is set and messages or folded posts are queued", async () => {
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 0,
        postPending: true,
        paused: false,
      });
      bridgeMock.setChatDispatchPaused.mockResolvedValue({ paused: false });

      render(lane("agent-dm", "workspace-a", "agent", undefined, [], true));
      const strip = await screen.findByTestId("chats-lane-dispatch-status");
      expect(strip.textContent).toContain("Agent replies paused on this computer");

      fireEvent.click(screen.getByTestId("chats-lane-resume-computer-dispatch"));
      await waitFor(() =>
        expect(bridgeMock.setChatDispatchPaused).toHaveBeenCalledWith({ paused: false }),
      );
    });

    it("targets Resume at the focused chat-lane thread when two multi-device threads are both paused", async () => {
      bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
        threads:
          laneName === "posts"
            ? []
            : [
                thread({ id: "lane-old", createdAtMs: 1 }),
                thread({ id: "lane-new", createdAtMs: 2 }),
              ],
      }));
      bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
        messages: [message({ id: `m-${threadId}`, threadId, body: `Message in ${threadId}` })],
      }));
      bridgeMock.chatDispatchStateForThread.mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 2,
        paused: true,
        pausedOtherThreadIds: ["lane-new"],
      });
      bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);

      render(
        <WorkspaceSessionProvider workspaceId="workspace-a">
          <ReactionStoreProvider workspaceId="workspace-a">
            <PendingSendsProvider workspaceId="workspace-a">
              <ChatLane
                workspaceId="workspace-a"
                channel={channel({ id: "channel-1", type: "chat", kind: "channel" })}
                locked={false}
                mentionCandidates={[]}
                onError={onError}
                onThreadRead={onThreadRead}
                revision={0}
                focusThreadId="lane-new"
              />
            </PendingSendsProvider>
          </ReactionStoreProvider>
        </WorkspaceSessionProvider>,
      );

      await screen.findByTestId("chats-lane-dispatch-status");
      fireEvent.click(screen.getByTestId("chats-lane-resume-dispatch"));
      await waitFor(() =>
        expect(bridgeMock.resumeThreadDispatch).toHaveBeenCalledExactlyOnceWith({
          workspaceId: "workspace-a",
          threadId: "lane-new",
        }),
      );
    });
    it("keeps computer-wide Resume visible when a narrow thread replaces the stream and never duplicates it wide", async () => {
      let notifyWidth: ((width: number) => void) | null = null;
      const OriginalResizeObserver = globalThis.ResizeObserver;
      class FakeResizeObserver {
        callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          if (target.getAttribute("data-testid") === "chats-lane") {
            notifyWidth = (width: number) =>
              this.callback(
                [{ contentRect: { width } } as ResizeObserverEntry],
                this as unknown as ResizeObserver,
              );
          }
        }
        unobserve() {}
        disconnect() {}
      }
      globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
      try {
        bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
          threads:
            laneName === "posts"
              ? [thread({ id: "post-1", title: "Folded post" })]
              : [thread({ id: "chat-main" })],
        }));
        bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
          messages:
            threadId === "post-1"
              ? [
                  message({ id: "p1", threadId: "post-1", body: "Folded root", createdAtMs: 1 }),
                  message({ id: "p2", threadId: "post-1", body: "Folded reply", createdAtMs: 2 }),
                ]
              : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 3 })],
        }));
        bridgeMock.chatDispatchStateForThread.mockResolvedValue({
          liveRunId: null,
          liveTriggerMessageId: null,
          pendingCount: 0,
          postPending: true,
          paused: false,
        });
        bridgeMock.setChatDispatchPaused.mockResolvedValue({ paused: false });

        render(lane("agent-dm", "workspace-a", "agent", undefined, [], true));
        await screen.findByTestId("chats-lane-dispatch-status");
        act(() => notifyWidth?.(480));
        fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));

        const panel = await screen.findByTestId("chats-lane-thread-panel");
        expect(screen.getAllByTestId("chats-lane-dispatch-status")).toHaveLength(1);
        const resume = within(panel).getByTestId("chats-lane-resume-computer-dispatch");
        fireEvent.click(resume);
        await waitFor(() =>
          expect(bridgeMock.setChatDispatchPaused).toHaveBeenCalledWith({ paused: false }),
        );

        act(() => notifyWidth?.(1000));
        expect(screen.getAllByTestId("chats-lane-dispatch-status")).toHaveLength(1);
      } finally {
        globalThis.ResizeObserver = OriginalResizeObserver;
      }
    });

    it("keeps the lane's chats on screen while a narrow thread replaces the stream", async () => {
      let notifyWidth: ((width: number) => void) | null = null;
      let focus: ((event: { focused: boolean }) => void) | null = null;
      const OriginalResizeObserver = globalThis.ResizeObserver;
      class FakeResizeObserver {
        callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          if (target.getAttribute("data-testid") === "chats-lane") {
            notifyWidth = (width: number) =>
              this.callback(
                [{ contentRect: { width } } as ResizeObserverEntry],
                this as unknown as ResizeObserver,
              );
          }
        }
        unobserve() {}
        disconnect() {}
      }
      globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
      Object.assign(window.dohcDesktop as object, {
        onWindowFocused: (listener: typeof focus) => {
          focus = listener;
          return () => undefined;
        },
      });
      initWindowFocus();
      act(() => focus?.({ focused: true }));
      try {
        bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
          threads:
            laneName === "posts"
              ? [thread({ id: "post-1", title: "Folded post" })]
              : [thread({ id: "chat-main" })],
        }));
        bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
          messages:
            threadId === "post-1"
              ? [
                  message({ id: "p1", threadId: "post-1", body: "Folded root", createdAtMs: 1 }),
                  message({ id: "p2", threadId: "post-1", body: "Folded reply", createdAtMs: 2 }),
                ]
              : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 3 })],
        }));

        render(lane("agent-dm", "workspace-a", "agent"));
        await screen.findByTestId("chats-lane-thread-summary");
        expect([chatOnScreen("chat-main"), chatOnScreen("post-1")]).toEqual([true, true]);

        act(() => notifyWidth?.(480));
        fireEvent.click(screen.getByTestId("chats-lane-thread-summary"));
        await screen.findByTestId("chats-lane-thread-panel");
        expect([chatOnScreen("chat-main"), chatOnScreen("post-1")]).toEqual([true, true]);
      } finally {
        act(() => focus?.({ focused: false }));
        globalThis.ResizeObserver = OriginalResizeObserver;
      }
    });

    it("keeps lane-specific Resume out of the narrow thread panel when both the lane and folded post are paused", async () => {
      let notifyWidth: ((width: number) => void) | null = null;
      const OriginalResizeObserver = globalThis.ResizeObserver;
      class FakeResizeObserver {
        callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          if (target.getAttribute("data-testid") === "chats-lane") {
            notifyWidth = (width: number) =>
              this.callback(
                [{ contentRect: { width } } as ResizeObserverEntry],
                this as unknown as ResizeObserver,
              );
          }
        }
        unobserve() {}
        disconnect() {}
      }
      globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
      try {
        bridgeMock.listChannelThreads.mockImplementation(async ({ lane: laneName }) => ({
          threads:
            laneName === "posts"
              ? [thread({ id: "post-paused", title: "Paused post" })]
              : [thread({ id: "chat-main" })],
        }));
        bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
          messages:
            threadId === "post-paused"
              ? [
                  message({
                    id: "p1",
                    threadId: "post-paused",
                    body: "Paused root",
                    createdAtMs: 1,
                  }),
                  message({
                    id: "p2",
                    threadId: "post-paused",
                    body: "Paused reply",
                    createdAtMs: 2,
                  }),
                ]
              : [message({ id: "c1", threadId: "chat-main", body: "Main chat", createdAtMs: 3 })],
        }));
        bridgeMock.chatDispatchStateForThread.mockResolvedValue({
          liveRunId: null,
          liveTriggerMessageId: null,
          pendingCount: 1,
          postPending: true,
          paused: true,
          pausedOtherThreadIds: ["post-paused"],
        });
        bridgeMock.resumeThreadDispatch.mockResolvedValue(undefined);

        render(lane("agent-dm", "workspace-a", "agent"));
        await screen.findByTestId("chats-lane-dispatch-status");
        act(() => notifyWidth?.(480));
        fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));

        const panel = await screen.findByTestId("chats-lane-thread-panel");
        expect(screen.queryByTestId("chats-lane-dispatch-status")).toBeNull();
        expect(within(panel).getAllByRole("button", { name: "Resume" })).toHaveLength(1);
        fireEvent.click(within(panel).getByTestId("chats-lane-resume-post"));
        await waitFor(() =>
          expect(bridgeMock.resumeThreadDispatch).toHaveBeenCalledExactlyOnceWith({
            workspaceId: "workspace-a",
            threadId: "post-paused",
          }),
        );
      } finally {
        globalThis.ResizeObserver = OriginalResizeObserver;
      }
    });
  });
});

describe("ChatLane reads that fail", () => {
  const withExtra = (extra: Partial<ComponentProps<typeof ChatLane>>) =>
    lane("channel-1", "workspace-a", "channel", undefined, [], false, extra);

  it("shows Try again in place of a lane whose first read failed, and Try again reads it", async () => {
    bridgeMock.listChatMessages.mockRejectedValueOnce(new Error("Offline"));
    render(lane());

    const retry = await screen.findByTestId("chats-lane-retry");
    expect(screen.queryByText("No messages in #general yet.")).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.any(Function),
    );

    fireEvent.click(within(retry).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Old message")).toBeTruthy();
    expect(screen.queryByTestId("chats-lane-retry")).toBeNull();
  });

  it("reports again when Try again fails again", async () => {
    bridgeMock.listChatMessages.mockRejectedValue(new Error("Offline"));
    render(lane());
    await screen.findByTestId("chats-lane-retry");
    expect(onError).toHaveBeenCalledOnce();

    await act(async () => (onError.mock.calls[0]![2] as () => void)());
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    fireEvent.click(
      within(screen.getByTestId("chats-lane-retry")).getByRole("button", { name: "Try again" }),
    );
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(3));
  });

  it("keeps a lane's messages when a later read fails, adds Try again, and lets it go on the next read", async () => {
    render(lane());
    await screen.findByText("Old message");
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    bridgeMock.listChatMessages.mockRejectedValueOnce(new Error("Offline"));
    await act(async () => activity({ workspaceId: "workspace-a" }));

    expect(await screen.findByTestId("chats-lane-retry")).toBeTruthy();
    expect(screen.getByText("Old message")).toBeTruthy();

    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    await waitFor(() => expect(screen.queryByTestId("chats-lane-retry")).toBeNull());
  });

  it("says a linked message is gone once its read answers, and lets go of the link", async () => {
    const onFocusLanded = vi.fn();
    render(withExtra({ focusMessageId: "message-gone", onFocusLanded }));

    expect((await screen.findByTestId("chats-lane-gone")).textContent).toBe(
      "That message is no longer in this chat.",
    );
    expect(onFocusLanded).toHaveBeenCalledWith("message-gone");
  });

  it("waits for a read before it says a message from a cached view is gone", async () => {
    const read = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValueOnce(read.promise);
    const viewCache = emptyChatViewCache("workspace-a");
    viewCache.lanes.set("channel-1", {
      laneIds: ["thread-1"],
      postThreadIds: [],
      messages: [message({ body: "Old message" })],
      decisions: [],
      attachments: [],
      runs: {},
    });
    render(withExtra({ focusMessageId: "message-new", viewCache }));
    await screen.findByText("Old message");
    expect(screen.queryByTestId("chats-lane-gone")).toBeNull();

    await act(async () =>
      read.resolve({
        messages: [
          message({ body: "Old message" }),
          message({ id: "message-new", body: "New one" }),
        ],
      }),
    );
    expect(await screen.findByText("New one")).toBeTruthy();
    expect(screen.queryByTestId("chats-lane-gone")).toBeNull();
  });

  it("lands a link to the same message again after it landed once", async () => {
    const onFocusLanded = vi.fn();
    const view = render(withExtra({ focusMessageId: "message-1", onFocusLanded }));
    await waitFor(() => expect(onFocusLanded).toHaveBeenCalledOnce());

    view.rerender(withExtra({ onFocusLanded }));
    view.rerender(withExtra({ focusMessageId: "message-1", onFocusLanded }));
    await waitFor(() => expect(onFocusLanded).toHaveBeenCalledTimes(2));
  });

  it("reads again before it judges a link into a lane already open", async () => {
    const view = render(lane());
    await screen.findByText("Old message");
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "Old message" }), message({ id: "message-new", body: "New one" })],
    });

    view.rerender(withExtra({ focusMessageId: "message-new" }));
    expect(await screen.findByText("New one")).toBeTruthy();
    expect(screen.queryByTestId("chats-lane-gone")).toBeNull();
  });
});
