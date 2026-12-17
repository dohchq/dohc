import "../../../../desktop/src/testing/legendListMock";
// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { NOW, thread, message, bridgeMock, renderView } from "./ChatsView.testHarness";

describe("ChatsView decisions", () => {
  it("cancels the answer and its reply together, so the next comment is neither", async () => {
    const user = userEvent.setup();
    const opening = message({ authorDisplayName: "Nova" });
    const openDecision = {
      threadId: "thread-1",
      messageId: opening.id,
      state: "open" as const,
      atMs: NOW,
    };
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ openDecisionCount: 1 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [openDecision] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "comment-2", body: "Plain comment" }),
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.click(await screen.findByTestId("chats-message-decision-resolve"));
    await user.click(screen.getByRole("button", { name: "Cancel answer" }));
    expect(screen.queryByTestId("chats-resolving-mode")).toBeNull();
    expect(screen.queryByTestId("chats-replying-mode")).toBeNull();
    await user.type(screen.getByTestId("chats-composer"), "Plain comment");
    await user.click(screen.getByTestId("chats-send"));

    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        body: "Plain comment",
        messageId: expect.stringMatching(/^message-/),
        sessionKey: null,
      }),
    );
  });
});

describe("ChatsView dispatch state", () => {
  it("shows working and queued state for this thread and stops its live run", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.chatDispatchStateForThread
      .mockResolvedValueOnce({
        liveRunId: "run-1",
        liveTriggerMessageId: null,
        liveStartedAtMs: Date.now() - 65_000,
        liveAgent: { agentId: "scout", name: "Scout" },
        pendingCount: 2,
        paused: false,
        waiting: { agentId: "nova", name: "Nova", triggerMessageIds: ["message-1"] },
      })
      .mockResolvedValue({
        liveRunId: null,
        liveTriggerMessageId: null,
        pendingCount: 0,
        paused: false,
      });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));

    const strip = await screen.findByTestId("chats-run-strip");
    expect(strip.textContent).toMatch(/^ScoutWorking1m \d+sStop2 queued$/);
    expect(
      strip.compareDocumentPosition(screen.getByTestId("chats-thread-scroller")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByTestId("chats-dispatch-status")).toBeNull();
    expect((await screen.findByTestId("chats-waiting")).textContent).toBe(
      "Waiting for Nova to finish its current run.",
    );
    const announcement = screen.getByTestId("chats-dispatch-announcement");
    expect(announcement.getAttribute("role")).toBe("status");
    expect(announcement.textContent).toBe("Agent working, 2 queued");
    await user.click(screen.getByTestId("chats-stop-agent-run"));
    expect(bridgeMock.stopAgentRun).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      runId: "run-1",
    });
    await waitFor(() => expect(screen.queryByTestId("chats-run-strip")).toBeNull());
    expect(screen.queryByTestId("chats-waiting")).toBeNull();
    expect(screen.getByTestId("chats-dispatch-announcement")).toBe(announcement);
    expect(announcement.textContent).toBe("");
  });
});

describe("ChatsView runs that didn't reply", () => {
  const STOPPED = { liveRunId: null, liveTriggerMessageId: null, pendingCount: 0, paused: false };
  const QUIT = "Nova didn't reply. dohc quit during its run.";
  const failedRun = (retryable = true, words = QUIT) => ({
    ...STOPPED,
    failedRun: { runId: "run-1", triggerMessageId: "message-1", words, retryable },
  });

  async function openThread() {
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    return user;
  }

  it("says so under the request when the run posted nothing, and Try again puts it back in line", async () => {
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.chatDispatchStateForThread
      .mockResolvedValueOnce(failedRun())
      .mockResolvedValue({ ...STOPPED, liveRunId: "run-2", liveTriggerMessageId: null });
    renderView();
    const user = await openThread();

    const line = await screen.findByTestId("chats-run-failed");
    expect(line.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("message-1");
    expect(line.textContent).toBe(`${QUIT}Try again`);
    await user.click(screen.getByTestId("chats-run-try-again"));
    expect(bridgeMock.retryStoppedRun).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
      runId: "run-1",
    });
    await waitFor(() => expect(screen.queryByTestId("chats-run-failed")).toBeNull());
    expect((await screen.findByTestId("chats-run-strip")).textContent).toBe(
      "Your agentWorkingStop",
    );
  });
});
