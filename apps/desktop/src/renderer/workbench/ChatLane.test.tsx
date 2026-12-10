// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel, message, thread } from "./ChatsView.testHarness";
import { ChatLane } from "./ChatLane";
import { ReactionStoreProvider } from "./reactionStore";
import { PendingSendsProvider } from "./pendingSends";
import type { ChatDispatchFailedRun, WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";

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
        </ReactionStoreProvider>,
      );
      const lockedStrip = await screen.findByTestId("chats-lane-dispatch-status");
      expect(lockedStrip.textContent).toContain("Read-only");
      expect(screen.queryByTestId("chats-lane-resume-dispatch")).toBeNull();
    });
  });
});
