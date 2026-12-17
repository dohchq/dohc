import "../../../../desktop/src/testing/legendListMock";
// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { bridgeMock, message, renderView, thread } from "./ChatsView.testHarness";

const decision = {
  threadId: "thread-1",
  messageId: "message-1",
  state: "open",
  atMs: 1,
  options: ["Soup", "Salad"],
};

function openPoll(prefix: string) {
  fireEvent.click(screen.getByTestId(`${prefix}-add`));
  fireEvent.click(screen.getByTestId(`${prefix}-poll-toggle`));
}
function fillPoll(prefix: string, choices: string[]) {
  openPoll(prefix);
  choices.forEach((choice, index) => {
    fireEvent.change(screen.getAllByTestId(`${prefix}-poll-choice`)[index]!, {
      target: { value: choice },
    });
  });
}

describe("ChatsView polls", () => {
  it.each(["sent", "failed"] as const)(
    "asks a poll in a comment and clears it at the press when the send %s",
    async (outcome) => {
      const user = userEvent.setup();
      bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
      if (outcome === "sent") {
        bridgeMock.sendChatMessage.mockResolvedValue({
          message: message({ id: "message-2", body: "Lunch?" }),
          decision: { ...decision, messageId: "message-2" },
        });
      } else {
        bridgeMock.sendChatMessage.mockRejectedValue(new Error("Engine busy"));
      }
      const { onError } = renderView();
      await user.click(await screen.findByTestId("chats-channel"));
      await user.click(await screen.findByTestId("chats-thread"));
      await user.type(screen.getByTestId("chats-composer"), "Lunch?");
      fillPoll("chats", ["Soup", "Salad"]);
      fireEvent.keyDown(screen.getByTestId("chats-composer"), { key: "Enter" });
      await waitFor(() =>
        expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
          workspaceId: "workspace-a",
          threadId: "thread-1",
          body: "Lunch?",
          needsDecision: true,
          options: ["Soup", "Salad"],
          messageId: expect.stringMatching(/^message-/),
          sessionKey: null,
        }),
      );
      expect(screen.queryByTestId("chats-poll")).toBeNull();
      expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe("");
      if (outcome === "sent") {
        expect(
          (await screen.findAllByTestId("chats-comment-poll-option")).map(
            (option) => option.textContent,
          ),
        ).toEqual(["Soup", "Salad"]);
      } else {
        await waitFor(() =>
          expect(screen.getByTestId("chats-pending-row").dataset.state).toBe("failed"),
        );
        expect(screen.getByTestId("chats-pending-row").textContent).toContain("Lunch?");
        expect(onError).not.toHaveBeenCalled();
      }
    },
  );

  it("shows a post's poll choices in its Group, and a choice opens the post ready to send it", async () => {
    const user = userEvent.setup();
    const asking = thread({
      openDecisionCount: 1,
      openingMessage: {
        id: "message-1",
        presentation: { group: "fixture", hue: null, self: false },
        authorKind: "human",
        authorDisplayName: "Ada",
        createdAtMs: 1,
        bodySnippet: "Lunch?",
        reactions: [],
      },
    });
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [asking] });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ authorDisplayName: "Ada", body: "Lunch?" })],
    });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: message({ id: "message-2", body: "Salad" }),
    });
    renderView();
    await user.click(await screen.findByTestId("chats-channel"));
    const choices = await screen.findAllByTestId("chats-post-poll-option");
    expect(choices.map((choice) => choice.textContent)).toEqual(["Soup", "Salad"]);
    expect(screen.queryByTestId("chats-post-decision-open")).toBeNull();

    await user.click(choices[1]!);
    await screen.findByTestId("chats-thread-view");
    await waitFor(() =>
      expect(screen.getAllByTestId("chats-message-poll-option")[1]!.dataset.chosen).toBe("true"),
    );
    expect(screen.queryByTestId("chats-resolving-mode")).toBeNull();
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    expect((screen.getByTestId("chats-message-poll-send") as HTMLButtonElement).disabled).toBe(
      false,
    );
    await user.click(screen.getByTestId("chats-message-poll-send"));
    await waitFor(() =>
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        parentMessageId: "message-1",
        body: "Salad",
        resolves: [{ messageId: "message-1", chosenOption: "Salad" }],
      }),
    );
  });
});

describe("ChatsView sends that saved before a later step failed", () => {
  const failure = "Error: The bookmark projection stopped.";
  const bodies = () =>
    screen.queryAllByTestId("chats-message-body").map((node) => node.textContent);
  const threadReads = (threadId: string) =>
    bridgeMock.listChatMessages.mock.calls.filter(([input]) => input.threadId === threadId).length;

  it("reads a comment's thread again when the comment saved but could not show", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.sendChatMessage.mockResolvedValue({
      message: { id: "message-2", threadId: "thread-1" },
      failure,
    });
    const { onError } = renderView();
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.type(screen.getByTestId("chats-composer"), "Lunch?");
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message(), message({ id: "message-2", body: "Lunch?" })],
    });
    const before = threadReads("thread-1");
    fireEvent.keyDown(screen.getByTestId("chats-composer"), { key: "Enter" });
    await waitFor(() => expect(threadReads("thread-1")).toBe(before + 1));
    await waitFor(() => expect(bodies()).toContain("Lunch?"));
    expect(screen.queryByTestId("chats-pending")).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });
});
