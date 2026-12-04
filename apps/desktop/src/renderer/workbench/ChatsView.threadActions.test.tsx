import "../../testing/legendListMock";
// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  NOW,
  thread,
  message,
  openingPreview,
  bridgeMock,
  renderView,
} from "./ChatsView.testHarness";
import { tellWindowFocused } from "../../testing/windowFocus";
import { messageOnScreen } from "./chatsOnScreen";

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

  it("marks the question answered from Try again on a reply that posted while it stayed open, and never sends again", async () => {
    const user = userEvent.setup();
    const words = "Sent your reply. dohc could not mark the question answered.";
    const opening = message();
    const openDecision = {
      threadId: "thread-1",
      messageId: opening.id,
      state: "open" as const,
      atMs: NOW,
    };
    const resolved = {
      ...openDecision,
      state: "resolved" as const,
      resolvedByMessageId: "resolution-message",
      atMs: NOW + 1,
    };
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ openDecisionCount: 1 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [openDecision] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({
        id: "resolution-message",
        parentMessageId: opening.id,
        body: "Resolved ✓",
      }),
      resolveFailures: [
        { messageId: opening.id, failure: "Error: Your server session changed. Try again." },
      ],
    });
    const refusal = new Error("Your server session changed. Try again.");
    bridgeMock.resolveChatDecision
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce({ resolved });
    const { onError } = renderView();
    const notices = () => onError.mock.calls.filter(([said]) => said === words);

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.click(await screen.findByTestId("chats-message-decision-resolve"));
    await user.click(screen.getByTestId("chats-send"));

    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]?.[1]).toBe("Error: Your server session changed. Try again.");
    expect(notices()[0]?.[2], "Try again on the reply's toast").toEqual(expect.any(Function));
    expect(screen.getByTestId("chats-message-decision-open")).toBeTruthy();

    await act(async () => {
      notices()[0]?.[2]?.();
    });
    await waitFor(() => expect(notices()).toHaveLength(2));
    expect(notices()[1]?.[1]).toBe(refusal);
    expect(notices()[1]?.[2], "Try again after a failed try").toEqual(expect.any(Function));
    expect(screen.getByTestId("chats-message-decision-open")).toBeTruthy();

    // The engine holds the answer once a try succeeds, so the reload after it reads it too.
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [resolved] });
    await act(async () => {
      notices()[1]?.[2]?.();
    });
    expect(await screen.findByTestId("chats-message-decision-resolved")).toBeTruthy();
    expect(bridgeMock.resolveChatDecision.mock.calls).toEqual([
      [
        {
          workspaceId: "workspace-a",
          threadId: "thread-1",
          messageId: opening.id,
          resolvedByMessageId: "resolution-message",
        },
      ],
      [
        {
          workspaceId: "workspace-a",
          threadId: "thread-1",
          messageId: opening.id,
          resolvedByMessageId: "resolution-message",
        },
      ],
    ]);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(notices()).toHaveLength(2);
  });

  it.each(["click", "number key"] as const)(
    "answers a poll by picking a choice by %s, and the choice travels with the answer",
    async (pick) => {
      const user = userEvent.setup();
      const opening = message({
        presentation: { group: "fixture", hue: null, self: false },
        authorKind: "agent",
        authorDisplayName: "You",
        body: "Ship on which day?",
      });
      const poll = {
        threadId: "thread-1",
        messageId: opening.id,
        state: "open" as const,
        atMs: NOW,
        options: ["Friday", "Monday"],
        optionDetails: [null, "After the release check"],
      };
      bridgeMock.listChannelThreads.mockResolvedValue({
        threads: [thread({ openDecisionCount: 1 })],
      });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [poll] });
      bridgeMock.sendChatMessage.mockResolvedValue({
        message: message({ id: "answer", parentMessageId: opening.id, body: "Monday" }),
        resolved: [
          {
            ...poll,
            state: "resolved",
            resolvedByMessageId: "answer",
            chosenOption: "Monday",
            atMs: NOW + 1,
          },
        ],
      });
      renderView();

      await user.click(await screen.findByTestId("chats-channel"));
      await user.click(await screen.findByTestId("chats-thread"));
      const options = await screen.findAllByTestId("chats-message-poll-option");
      expect(options.map((node) => node.textContent)).toEqual([
        "Friday",
        "MondayAfter the release check",
      ]);
      expect(screen.getByRole("button", { name: "Friday" })).toBe(options[0]);
      expect(
        screen.getByRole("button", { name: "Monday", description: "After the release check" }),
      ).toBe(options[1]);
      expect(screen.queryByTestId("chats-message-decision-resolve")).toBeNull();
      const sendButton = screen.getByTestId("chats-message-poll-send") as HTMLButtonElement;
      expect(sendButton.disabled).toBe(true);
      if (pick === "click") {
        await user.click(options[1]!);
      } else {
        options[0]!.focus();
        await user.keyboard("2");
      }
      expect(options[1]!.dataset.chosen).toBe("true");
      expect(screen.queryByTestId("chats-resolving-mode")).toBeNull();
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
      expect(sendButton.disabled).toBe(false);
      await user.click(sendButton);

      await waitFor(() =>
        expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
          workspaceId: "workspace-a",
          threadId: "thread-1",
          parentMessageId: "message-1",
          body: "Monday",
          resolves: [{ messageId: "message-1", chosenOption: "Monday" }],
        }),
      );
      expect(await screen.findByTestId("chats-message-decision-resolved")).toBeTruthy();
      const answered = screen.getAllByTestId("chats-message-poll-option");
      expect(answered.map((node) => node.dataset.chosen)).toEqual(["false", "true"]);
      expect(answered.every((node) => (node as HTMLButtonElement).disabled)).toBe(true);
    },
  );

  it("answers a post poll with Your own answer inline without leaving the thread on Escape or touching the composer", async () => {
    const user = userEvent.setup();
    const opening = message({
      presentation: { group: "fixture", hue: null, self: false },
      authorKind: "agent",
      authorDisplayName: "Nova",
      body: "Ship on which day?",
    });
    const poll = {
      threadId: "thread-1",
      messageId: opening.id,
      state: "open" as const,
      atMs: NOW,
      options: ["Friday", "Monday"],
    };
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ openDecisionCount: 1 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [poll] });
    const answerMsg = message({
      id: "answer-custom",
      parentMessageId: opening.id,
      body: "Wednesday after QA",
    });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: answerMsg,
      resolved: [
        {
          ...poll,
          state: "resolved",
          resolvedByMessageId: answerMsg.id,
          atMs: NOW + 1,
        },
      ],
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.type(screen.getByTestId("chats-composer"), "Unrelated comment draft");

    await user.click(await screen.findByTestId("chats-message-poll-other"));
    const otherInput = screen.getByTestId("chats-message-poll-other-input") as HTMLTextAreaElement;
    await user.type(otherInput, "Wednesday after QA");
    // Escape closes the inline input locally without leaving the thread.
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("chats-thread-view")).toBeTruthy();
    expect(screen.queryByTestId("chats-message-poll-other-input")).toBeNull();
    expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe(
      "Unrelated comment draft",
    );

    await user.click(screen.getByTestId("chats-message-poll-other"));
    expect(
      (screen.getByTestId("chats-message-poll-other-input") as HTMLTextAreaElement).value,
    ).toBe("Wednesday after QA");
    await user.click(screen.getByTestId("chats-message-poll-send"));

    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        parentMessageId: "message-1",
        body: "Wednesday after QA",
        resolves: [{ messageId: "message-1" }],
      }),
    );
    expect((await screen.findByTestId("chats-message-decision-resolved")).textContent).toBe(
      "Answered",
    );
    expect(await screen.findByText("Wednesday after QA")).toBeTruthy();
    expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe(
      "Unrelated comment draft",
    );
  });

  it("declines a post poll inline and shows Declined", async () => {
    const user = userEvent.setup();
    const opening = message({
      presentation: { group: "fixture", hue: null, self: false },
      authorKind: "agent",
      authorDisplayName: "Nova",
      body: "Ship on which day?",
    });
    const poll = {
      threadId: "thread-1",
      messageId: opening.id,
      state: "open" as const,
      atMs: NOW,
      options: ["Friday", "Monday"],
    };
    const declinedMsg = message({
      id: "answer-declined",
      parentMessageId: opening.id,
      body: "Declined.",
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ openDecisionCount: 1 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [poll] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: declinedMsg,
      resolved: [
        {
          ...poll,
          state: "resolved",
          resolvedByMessageId: declinedMsg.id,
          atMs: NOW + 1,
        },
      ],
    });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.click(await screen.findByTestId("chats-message-poll-decline"));

    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        parentMessageId: "message-1",
        body: "Declined.",
        resolves: [{ messageId: "message-1" }],
      }),
    );
    expect((await screen.findByTestId("chats-message-decision-resolved")).textContent).toBe(
      "Declined",
    );
    expect(screen.queryByTestId("chats-message-poll-other-answer")).toBeNull();
  });
});

describe("ChatsView work and run links", () => {
  it("renders a redacted shared attachment as an opaque attachment chip", async () => {
    const user = userEvent.setup();
    const onOpenPath = vi.fn();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.listChatThreadAttachments.mockResolvedValue({
      attachments: [
        {
          attachmentId: "attachment-redacted",
          threadId: "thread-1",
          messageId: "message-1",
          targetKind: "file",
          createdAtMs: NOW,
        },
      ],
    });
    renderView(vi.fn(), vi.fn(), { onOpenPath });

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    const chip = await screen.findByTestId("chats-attachment-chip");
    expect(chip.textContent).toBe("Attachment");
    expect(chip.tagName).toBe("SPAN");
    expect(chip.getAttribute("title")).toBeNull();
    expect(onOpenPath).not.toHaveBeenCalled();
  });

  it("opens attachment paths and shows linked agent-run details", async () => {
    const user = userEvent.setup();
    const onOpenPath = vi.fn();
    const opening = message();
    const agentComment = message({
      presentation: { group: "fixture", hue: null, self: false },
      id: "agent-report",
      parentMessageId: opening.id,
      authorKind: "agent",
      authorDisplayName: "You",
      body: "I finished the review.",
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 2 })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [opening, agentComment] });
    bridgeMock.listChatThreadAttachments.mockResolvedValue({
      attachments: [
        {
          attachmentId: "attachment-1",
          threadId: "thread-1",
          messageId: opening.id,
          targetKind: "file",
          objectId: "object-1",
          pathHint: "projects/launch/brief.md",
          createdAtMs: NOW,
        },
      ],
    });
    bridgeMock.chatRunRecordsForThread.mockResolvedValue({
      runs: {
        [agentComment.id]: {
          runId: "run-123456789",
          threadId: "thread-1",
          triggerMessageId: opening.id,
          command: "dohc agent run review",
          startedAtMs: NOW,
          endedAtMs: NOW + 84_000,
          exitCode: 0,
          logPath: "logs/run-123456789.log",
        },
      },
    });
    renderView(vi.fn(), vi.fn(), { onOpenPath });

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    const attachment = await screen.findByTestId("chats-attachment-chip");
    expect(bridgeMock.chatRunRecordsForThread).toHaveBeenCalledTimes(1);
    expect(bridgeMock.chatRunRecordsForThread).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      threadId: "thread-1",
    });
    expect(attachment.textContent).toContain("brief");
    expect(attachment.getAttribute("title")).toBe("projects/launch/brief.md");
    expect(screen.getByRole("button", { name: "brief.md" })).toBe(attachment);
    await user.click(attachment);
    expect(onOpenPath).toHaveBeenCalledWith("projects/launch/brief.md");

    const runLine = screen.getByTestId("chats-run-line");
    expect(runLine.getAttribute("data-state")).toBe("done");
    expect(runLine.textContent).toBe("Finished in 1m 24sDetails");
    const runChip = screen.getByRole("button", { name: "Details of run run-123456789" });
    expect(runChip).toBe(screen.getByTestId("chats-run-chip"));
    await user.click(runChip);
    expect(screen.getByTestId("chats-run-command").textContent).toBe("dohc agent run review");
    expect(screen.getByTestId("chats-run-id").textContent).toBe("run-123456789");
    await user.click(screen.getByTestId("chats-run-copy-id"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe("run-123456789"));
    expect(screen.getByTestId("chats-run-exit-code").textContent).toBe("0");
    expect(screen.getByTestId("chats-run-log-path").textContent).toBe("logs/run-123456789.log");
    await user.click(screen.getByTestId("chats-run-copy-log"));
    await waitFor(async () =>
      expect(await navigator.clipboard.readText()).toBe("logs/run-123456789.log"),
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

  const scoutWorking = {
    liveRunId: "run-1",
    liveTriggerMessageId: null,
    liveAgent: { agentId: "scout", name: "Scout" },
    pendingCount: 2,
  };

  it("keeps Resume above the run while replies are paused, and holds the queue count", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...scoutWorking, paused: true });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));

    const strip = await screen.findByTestId("chats-run-strip");
    expect(strip.textContent).toBe("ScoutWorkingStop");
    const paused = screen.getByTestId("chats-dispatch-status");
    expect(paused.textContent).toContain("Resume");
    expect(paused.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the run without Stop in a post that is read-only for you", async () => {
    const user = userEvent.setup();
    bridgeMock.listChatChannelShares.mockRejectedValue(new Error("signed out"));
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.chatDispatchStateForThread.mockResolvedValue({ ...scoutWorking, paused: false });
    renderView();

    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));

    expect((await screen.findByTestId("chats-run-strip")).textContent).toBe("ScoutWorking2 queued");
    expect(screen.queryByTestId("chats-stop-agent-run")).toBeNull();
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

  it("keeps the words without Try again once the request has had its second attempt", async () => {
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.chatDispatchStateForThread.mockResolvedValue(failedRun(false));
    renderView();
    await openThread();

    expect((await screen.findByTestId("chats-run-failed")).textContent).toBe(QUIT);
    expect(screen.queryByTestId("chats-run-try-again")).toBeNull();
  });
  // A mention or reply Notice reads when its own message shows. In the feed
  // a post shows its own message; its comments show once it is open.
  it("counts a post's message as on screen in the feed, and a comment only in the open post", async () => {
    const comment = message({
      id: "message-2",
      parentMessageId: "message-1",
      body: "Yes, Friday works.",
      createdAtMs: NOW + 1,
    });
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread({ messageCount: 2, openingMessage: openingPreview() })],
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message(), comment] });
    renderView();
    tellWindowFocused(true);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("chats-channel"));
    await screen.findByTestId("chats-post-card");
    await waitFor(() => expect(messageOnScreen("message-1")).toBe(true));
    expect(messageOnScreen("message-2")).toBe(false);
    await user.click(screen.getByTestId("chats-thread"));
    await screen.findByTestId("chats-thread-view");
    await waitFor(() => expect(messageOnScreen("message-2")).toBe(true));
    expect(messageOnScreen("message-1")).toBe(true);

    await user.click(screen.getByTestId("chats-thread-back"));
    await screen.findByTestId("chats-channel-view");
    await waitFor(() => expect(messageOnScreen("message-2")).toBe(false));
  });
});
