import "../../testing/legendListMock";
// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import type { ChatsDrafts, ChatsNav } from "./ChatsView";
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
const choiceValues = (prefix: string) =>
  screen.getAllByTestId(`${prefix}-poll-choice`).map((input) => (input as HTMLInputElement).value);

describe("ChatsView polls", () => {
  it.each(["sent", "failed"] as const)(
    "asks a poll in a comment and keeps it until it has %s",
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
        }),
      );
      if (outcome === "sent") {
        await waitFor(() => expect(screen.queryByTestId("chats-poll")).toBeNull());
        expect(
          (await screen.findAllByTestId("chats-comment-poll-option")).map(
            (option) => option.textContent,
          ),
        ).toEqual(["Soup", "Salad"]);
      } else {
        await waitFor(() => expect(onError).toHaveBeenCalledOnce());
        expect(choiceValues("chats")).toEqual(["Soup", "Salad"]);
        expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe("Lunch?");
      }
    },
  );

  // Answering an open question may send an empty message; a new poll still needs
  // its own question, not the answer's fallback.
  it("does not send a comment poll without a question of its own", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({
      decisions: [{ threadId: "thread-1", messageId: "message-1", state: "open", atMs: 1 }],
    });
    renderView();
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.click(await screen.findByTestId("chats-message-decision-resolve"));
    expect(screen.getByTestId("chats-resolving-mode")).toBeTruthy();
    fillPoll("chats", ["Soup", "Salad"]);
    expect((screen.getByTestId("chats-send") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByTestId("chats-composer"), { key: "Enter" });
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("keeps a comment's poll in its own thread and drops it in another", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread(), thread({ id: "thread-2", title: "Another chat" })],
    });
    bridgeMock.listChatMessages.mockImplementation(async ({ threadId }: { threadId: string }) => ({
      messages: [message({ id: `${threadId}-opening`, threadId })],
    }));
    renderView();
    const openThread = async (id: string) => {
      const card = (await screen.findAllByTestId("chats-thread")).find(
        (node) => node.dataset.threadId === id,
      )!;
      await user.click(card);
      await screen.findByTestId("chats-thread-view");
    };
    await user.click(await screen.findByTestId("chats-channel"));
    await openThread("thread-1");
    await user.type(screen.getByTestId("chats-composer"), "Lunch?");
    fillPoll("chats", ["Soup", "Salad"]);
    await user.click(screen.getByTestId("chats-thread-back"));
    await openThread("thread-1");
    expect(choiceValues("chats")).toEqual(["Soup", "Salad"]);
    await user.click(screen.getByTestId("chats-thread-back"));
    await openThread("thread-2");
    expect(screen.queryByTestId("chats-poll")).toBeNull();
  });

  it("shows a comment's poll when the person left and came back during the send", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const held = deferred<{ message: ReturnType<typeof message>; decision: typeof decision }>();
    bridgeMock.sendChatMessage.mockReturnValueOnce(held.promise);
    renderView();
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-thread"));
    await user.type(screen.getByTestId("chats-composer"), "Lunch?");
    fillPoll("chats", ["Soup", "Salad"]);
    fireEvent.keyDown(screen.getByTestId("chats-composer"), { key: "Enter" });
    await user.click(screen.getByTestId("chats-thread-back"));
    await user.click(await screen.findByTestId("chats-thread"));
    await screen.findByTestId("chats-message-body");

    await act(async () =>
      held.resolve({
        message: message({ id: "message-2", body: "Lunch?" }),
        decision: { ...decision, messageId: "message-2" },
      }),
    );
    expect(
      (await screen.findAllByTestId("chats-comment-poll-option")).map((node) => node.textContent),
    ).toEqual(["Soup", "Salad"]);
    expect(screen.queryByTestId("chats-poll")).toBeNull();
  });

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

  it("reports a Group whose post's poll choices could not be read", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [
        thread({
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
        }),
      ],
    });
    const failure = new Error("decisions unavailable");
    bridgeMock.listChatThreadDecisions.mockRejectedValue(failure);
    const { onError } = renderView();
    await user.click(await screen.findByTestId("chats-channel"));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.any(String), failure, expect.any(Function)),
    );
    bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
    (onError.mock.lastCall?.[2] as () => void)();
    expect(await screen.findAllByTestId("chats-post-poll-option")).toHaveLength(2);
  });

  it("keeps a staged poll choice and Your own answer draft across an editor tab unmount and remount", async () => {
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

    let savedNav: ChatsNav | undefined;
    let savedDrafts: ChatsDrafts | undefined;
    const first = renderView(undefined, undefined, {
      onNavChange: (nav) => {
        savedNav = nav;
      },
      onDraftsChange: (drafts) => {
        savedDrafts = drafts;
      },
    });
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click((await screen.findAllByTestId("chats-post-poll-option"))[1]!);
    await waitFor(() =>
      expect(screen.getAllByTestId("chats-message-poll-option")[1]!.dataset.chosen).toBe("true"),
    );
    await waitFor(() => expect(savedDrafts?.pollOptionsSelected).toEqual([["message-1", "Salad"]]));
    first.unmount();

    const second = renderView(undefined, undefined, {
      initialNav: savedNav,
      initialDrafts: savedDrafts,
      onNavChange: (nav) => {
        savedNav = nav;
      },
      onDraftsChange: (drafts) => {
        savedDrafts = drafts;
      },
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("chats-message-poll-option")[1]!.dataset.chosen).toBe("true"),
    );

    await user.click(screen.getByTestId("chats-message-poll-other"));
    await user.type(screen.getByTestId("chats-message-poll-other-input"), "Ramen nearby");
    await waitFor(() =>
      expect(savedDrafts?.pollOtherDrafts).toEqual([["message-1", "Ramen nearby"]]),
    );
    second.unmount();

    renderView(undefined, undefined, {
      initialNav: savedNav,
      initialDrafts: savedDrafts,
    });
    expect(
      ((await screen.findByTestId("chats-message-poll-other-input")) as HTMLTextAreaElement).value,
    ).toBe("Ramen nearby");
    expect((screen.getByTestId("chats-message-poll-send") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe("ChatsView sends that saved before a later step failed", () => {
  const failure = "Error: The bookmark projection stopped.";
  const bodies = () =>
    screen.queryAllByTestId("chats-message-body").map((node) => node.textContent);
  const groupReads = () =>
    bridgeMock.listChannelThreads.mock.calls.filter(([input]) => input.lane === undefined).length;
  const threadReads = (threadId: string) =>
    bridgeMock.listChatMessages.mock.calls.filter(([input]) => input.threadId === threadId).length;

  it("gives a comment that saved a Try again that reloads its thread, only while the window shows it", async () => {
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
    fireEvent.keyDown(screen.getByTestId("chats-composer"), { key: "Enter" });
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    const again = onError.mock.lastCall?.[2] as () => void;

    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message(), message({ id: "message-2", body: "Lunch?" })],
    });
    const before = threadReads("thread-1");
    act(() => again());
    expect(threadReads("thread-1")).toBe(before + 1);
    await waitFor(() => expect(bodies()).toContain("Lunch?"));

    await user.click(screen.getByTestId("chats-thread-back"));
    await screen.findByTestId("chats-channel-view");
    const left = threadReads("thread-1");
    act(() => again());
    expect(threadReads("thread-1")).toBe(left);
  });

  it("clears a saved post and its poll and reloads the Group to list it, without opening it", async () => {
    const user = userEvent.setup();
    const onThreadStarted = vi.fn();
    const onNavCommand = vi.fn();
    bridgeMock.startChannelThread.mockResolvedValue({
      message: { id: "message-1", threadId: "thread-1" },
      failure,
    });
    const { onError } = renderView(vi.fn(), vi.fn(), { onThreadStarted, onNavCommand });
    await user.click(await screen.findByTestId("chats-channel"));
    await user.type(await screen.findByTestId("chats-new-thread-composer"), "Lunch?");
    fillPoll("chats-new-thread", ["Soup", "Salad"]);
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread({ title: "Lunch?" })] });
    const before = groupReads();
    onNavCommand.mockClear();
    fireEvent.click(screen.getByTestId("chats-new-thread-send"));

    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError).toHaveBeenCalledWith(
      "Posted your message. dohc could not open it yet.",
      failure,
      expect.any(Function),
    );
    expect(onThreadStarted).toHaveBeenCalledOnce();
    expect((screen.getByTestId("chats-new-thread-composer") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByTestId("chats-new-thread-poll")).toBeNull();
    expect(groupReads()).toBe(before + 1);
    expect((await screen.findByTestId("chats-thread")).dataset.threadId).toBe("thread-1");
    expect(screen.getByTestId("chats-channel-view")).toBeTruthy();
    expect(screen.queryByTestId("chats-thread-view")).toBeNull();
    expect(onNavCommand).not.toHaveBeenCalled();
  });

  it("leaves another thread's draft alone when a comment saved after the person left its thread", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [thread(), thread({ id: "thread-2", title: "Another chat" })],
    });
    bridgeMock.listChatMessages.mockImplementation(async ({ threadId }: { threadId: string }) => ({
      messages: [message({ id: `${threadId}-opening`, threadId })],
    }));
    const held = deferred<{ message: { id: string; threadId: string }; failure: string }>();
    bridgeMock.sendChatMessage.mockReturnValueOnce(held.promise);
    const { onError } = renderView();
    const openThread = async (id: string) => {
      const card = (await screen.findAllByTestId("chats-thread")).find(
        (node) => node.dataset.threadId === id,
      )!;
      await user.click(card);
      await screen.findByTestId("chats-thread-view");
    };
    await user.click(await screen.findByTestId("chats-channel"));
    await openThread("thread-1");
    await user.type(screen.getByTestId("chats-composer"), "Lunch?");
    fireEvent.keyDown(screen.getByTestId("chats-composer"), { key: "Enter" });
    await user.click(screen.getByTestId("chats-thread-back"));
    await openThread("thread-2");
    fireEvent.change(screen.getByTestId("chats-composer"), { target: { value: "Other words" } });
    const before = [threadReads("thread-1"), threadReads("thread-2")];

    await act(async () =>
      held.resolve({ message: { id: "message-2", threadId: "thread-1" }, failure }),
    );
    expect(onError).not.toHaveBeenCalled();
    expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe("Other words");
    expect([threadReads("thread-1"), threadReads("thread-2")]).toEqual(before);
  });

  it.each(["post", "comment"] as const)(
    "keeps a %s's draft when its send saved nothing",
    async (kind) => {
      const user = userEvent.setup();
      const refusal = new Error("Engine busy");
      bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
      bridgeMock.startChannelThread.mockRejectedValue(refusal);
      bridgeMock.sendChatMessage.mockRejectedValue(refusal);
      const { onError } = renderView();
      await user.click(await screen.findByTestId("chats-channel"));
      if (kind === "comment") await user.click(await screen.findByTestId("chats-thread"));
      const composerId = kind === "post" ? "chats-new-thread-composer" : "chats-composer";
      await user.type(await screen.findByTestId(composerId), "Lunch?");
      fireEvent.keyDown(screen.getByTestId(composerId), { key: "Enter" });

      await waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect(onError).toHaveBeenCalledWith(expect.any(String), refusal);
      expect((screen.getByTestId(composerId) as HTMLTextAreaElement).value).toBe("Lunch?");
    },
  );
});
