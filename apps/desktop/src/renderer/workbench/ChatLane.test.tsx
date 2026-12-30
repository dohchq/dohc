// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel, message, thread } from "./chatBridgeMock.testHarness";
import { CollectionChangeCard } from "./CollectionChangeCard";
import { ThreadMessages } from "./ChatPosts";
import { RoomLane } from "./ChatLane.testHarness";
import { createTextDraft, type TextDraft } from "./textDraft";
import * as landing from "./landOnMessage";
import { emptyChatThreadReads } from "./chatThreadView";
import { ipcErrorMessage } from "../ipcError";
import { ReactionStoreProvider } from "./reactionStore";
import { PendingSendsProvider } from "./pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import type {
  ListWorkspaceHeadingsResult,
  SendChatMessagePayload,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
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
function lane(
  id = "channel-1",
  workspaceId = "workspace-a",
  reads?: ReturnType<typeof emptyChatThreadReads>,
  fileCandidates?: { path: string; label: string }[],
  readOnly?: string,
  focusMessageId?: string,
  onAnswering?: (send: unknown) => (result: unknown) => void,
  drafts?: { answers: TextDraft; reply?: TextDraft },
) {
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <ReactionStoreProvider workspaceId={workspaceId}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <RoomLane
            privateRoom
            workspaceId={workspaceId}
            channel={channel({ id, type: "chat" })}
            mentionCandidates={[]}
            fileCandidates={fileCandidates}
            readOnly={readOnly}
            focusMessageId={focusMessageId}
            onAnswering={onAnswering}
            answersDraft={drafts?.answers}
            room={drafts?.reply && { replyDraft: () => drafts.reply! }}
            onError={onError}
            revision={0}
            {...(reads ? { reads } : {})}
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

it.each([
  ["Run details", "chats-run-command"],
  ["Add reaction", "chats-reaction-picker"],
])("keeps Escape working after a click inside %s", async (name, inside) => {
  const user = userEvent.setup();
  const post = message();
  render(
    <ThreadMessages
      workspaceId="workspace-a"
      nav={{ level: "thread", channel: channel(), thread: thread() }}
      channelLabel="#general"
      messages={[post]}
      messagesLoading={false}
      threadLocked={false}
      flashMessageId={null}
      runRecords={{
        [post.id]: {
          runId: "run",
          threadId: post.threadId,
          triggerMessageId: post.id,
          command: "example",
          startedAtMs: post.createdAtMs,
        },
      }}
      failedRun={null}
      retryBusy={false}
      waiting={null}
      reactionsByMessage={new Map()}
      decisionsByMessage={new Map()}
      attachmentsByMessage={new Map()}
      reactionControls={{ reactions: [], viewerAuthorId: "me", onToggle: vi.fn() }}
      mentionCandidates={[]}
      bookmarkFor={() => undefined}
      bookmarkBusy={new Set()}
      toggleBookmark={vi.fn()}
      beginReply={vi.fn()}
      beginResolve={vi.fn()}
      scrollToMessage={vi.fn()}
      setMessageNode={vi.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name });
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 20, 20));
  await user.click(trigger);
  await user.click(screen.getByTestId(inside));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  await user.keyboard("{Escape}");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
});

describe("ChatLane", () => {
  const withFile = (workspace = "workspace-a", path = "plan.md") =>
    lane("channel-1", workspace, undefined, [{ path, label: "Plan" }]);

  it.each(["plan.md", "plan.markdown"])(
    "links a heading from %s in the current Room's workspace",
    async (path) => {
      bridgeMock.listWorkspaceHeadings.mockResolvedValueOnce({
        headings: [{ text: "Route", anchor: "route", line: 3, level: 2, occurrence: 0 }],
      });
      render(withFile("workspace-a", path));
      const input = screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement;
      await userEvent.type(input, "/heading");
      const file = await screen.findByTestId("chats-lane-catalog-option");
      expect(file.textContent).toBe("File or heading");
      await userEvent.click(file);
      await userEvent.click(await screen.findByTestId("chats-lane-file-mention-option"));
      expect(bridgeMock.listWorkspaceHeadings).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        path,
      });
      await userEvent.click(await screen.findByTestId("chats-lane-file-mention-heading"));
      expect(input.value).toContain(`@[${path}#route]`);
    },
  );

  it("retires a pending heading menu when its mention is deleted", async () => {
    const user = userEvent.setup();
    const pending = deferred<ListWorkspaceHeadingsResult>();
    bridgeMock.listWorkspaceHeadings.mockReturnValueOnce(pending.promise);
    render(withFile());
    const input = screen.getByTestId<HTMLTextAreaElement>("chats-lane-composer");
    await user.type(input, "/heading{Enter}{Enter}");
    await screen.findByTestId("chats-lane-file-mention-whole");
    await user.keyboard("{Backspace}");
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    await user.keyboard("@plan");
    await act(async () =>
      pending.resolve({
        headings: [{ text: "Old heading", anchor: "old", line: 1, level: 1, occurrence: 0 }],
      }),
    );
    expect(screen.queryByText("Old heading")).toBeNull();
    await screen.findByTestId("chats-lane-file-mention-option");
    await user.keyboard("{Enter}");
    expect(input.value).toBe("@[plan.md] ");
    expect(bridgeMock.listWorkspaceHeadings).toHaveBeenCalledOnce();
  });

  it("drops the previous workspace's pending heading menu", async () => {
    const pending = deferred<ListWorkspaceHeadingsResult>();
    bridgeMock.listWorkspaceHeadings.mockReturnValueOnce(pending.promise);
    const view = render(withFile());
    const input = screen.getByTestId("chats-lane-composer");
    await userEvent.type(input, "/heading{Enter}{Enter}");
    expect(bridgeMock.listWorkspaceHeadings).toHaveBeenCalledOnce();
    await screen.findByTestId("chats-lane-file-mention-whole");
    view.rerender(withFile("workspace-b"));
    await act(async () =>
      pending.resolve({
        headings: [{ text: "Old heading", anchor: "old", line: 1, level: 1, occurrence: 0 }],
      }),
    );
    expect(screen.queryByText("Old heading")).toBeNull();
    expect(screen.queryByTestId("chats-lane-file-mention-whole")).toBeNull();
    expect(bridgeMock.listWorkspaceHeadings).toHaveBeenCalledOnce();
  });

  it.each([{ authorDisplayName: "Agent" }, { authorDisplayName: "Nova", authorAgentId: "p-nova" }])(
    "shows the same owner for $authorDisplayName in the reply peek and open thread",
    async (agent) => {
      bridgeMock.listChatMessages.mockResolvedValue({
        messages: [
          message({ id: "parent", body: "Status?" }),
          message({
            id: "reply",
            body: "Done",
            parentMessageId: "parent",
            authorKind: "agent",
            ...agent,
            authorOwnerDisplayName: "Rei",
            createdAtMs: Date.now() + 1,
          }),
        ],
      });
      render(lane());
      const peek = await screen.findByTestId("chats-lane-thread-peek");
      if (agent.authorDisplayName === "Nova") expect(within(peek).getByText("Nova")).toBeTruthy();
      expect(within(peek).getByText("Rei's agent")).toBeTruthy();
      fireEvent.click(peek);
      await screen.findByTestId("chats-lane-thread-composer");
      expect(screen.getAllByText("Rei's agent").some((name) => !peek.contains(name))).toBe(true);
    },
  );

  it("leaves the keyboard alone when someone starts typing before the Room loads", async () => {
    const snapshot = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValue(snapshot.promise);
    const land = vi.spyOn(landing, "focusMessage");
    render(
      <>
        <input aria-label="Another widget" />
        {lane("room-chat", "workspace-a", undefined, undefined, undefined, "q1")}
      </>,
    );
    await waitFor(() => expect(bridgeMock.listChatMessages).toHaveBeenCalled());
    const field = screen.getByLabelText("Another widget");
    act(() => field.focus());
    await act(async () =>
      snapshot.resolve({ messages: [message({ id: "q1", body: "Late question" })] }),
    );
    await screen.findByText("Late question");
    for (let i = 0; i < 3; i++)
      await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(land).not.toHaveBeenCalled();
    land.mockRestore();
    expect(document.activeElement).toBe(field);
  });

  it("finishes the first history read through unrelated file edits", async () => {
    const snapshot = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValue(snapshot.promise);
    render(lane());
    await waitFor(() => expect(bridgeMock.listChatMessages).toHaveBeenCalledOnce());
    for (let index = 0; index < 3; index++) {
      await act(async () =>
        activity({ workspaceId: "workspace-a", paths: ["Notes.md"], pathSetChanged: false }),
      );
    }
    expect(bridgeMock.listChatMessages).toHaveBeenCalledOnce();
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
    const refresh = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValue(refresh.promise);
    await act(async () => snapshot.resolve({ messages: [message({ body: "First snapshot" })] }));
    expect(await screen.findByText("First snapshot")).toBeTruthy();
    await waitFor(() => expect(bridgeMock.listChatMessages).toHaveBeenCalledTimes(2));
    await act(async () => refresh.resolve({ messages: [message({ body: "New revision" })] }));
    expect(await screen.findByText("New revision")).toBeTruthy();
  });

  it("refreshes immediately when a file edit also reports a chat change", async () => {
    const snapshot = deferred<{ messages: ReturnType<typeof message>[] }>();
    bridgeMock.listChatMessages.mockReturnValueOnce(snapshot.promise);
    render(lane());
    await waitFor(() => expect(bridgeMock.listChatMessages).toHaveBeenCalledOnce());
    await act(async () =>
      activity({
        workspaceId: "workspace-a",
        paths: ["Notes.md"],
        pathSetChanged: false,
        chatChanged: true,
      }),
    );
    expect(await screen.findByText("Old message")).toBeTruthy();
    await act(async () => snapshot.resolve({ messages: [message({ body: "Retired snapshot" })] }));
    expect(screen.queryByText("Retired snapshot")).toBeNull();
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

  it.each(["read", "change"])("keeps the Room draft during the first account %s", async (kind) => {
    const status = deferred<{ settled: true; connected: false }>();
    const history = deferred<{ threads: ReturnType<typeof thread>[] }>();
    bridgeMock.cloudStatus.mockReturnValueOnce(status.promise);
    bridgeMock.listChannelThreads.mockReturnValueOnce(history.promise);
    render(lane());
    const composer = screen.getByTestId<HTMLTextAreaElement>("chats-lane-composer");
    await userEvent.type(composer, "Check my order{Enter}");
    if (kind === "change")
      act(() =>
        bridgeMock.onCloudSessionChanged.mock.calls[0]![0]({
          phase: "ready",
          settled: true,
          sessionKey: "other",
        }),
      );
    await act(async () => {
      status.resolve({ settled: true, connected: false });
      history.resolve({ threads: [] });
    });
    expect(composer.value).toBe("Check my order");
    expect(bridgeMock.startChannelThread).not.toHaveBeenCalled();
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("keeps a shared Room draft until history arrives", async () => {
    const history = deferred<{ threads: ReturnType<typeof thread>[] }>();
    bridgeMock.listChannelThreads.mockReturnValueOnce(history.promise);
    render(picturePoll("human")(false));
    const composer = screen.getByTestId<HTMLTextAreaElement>("chats-lane-composer");
    await userEvent.type(composer, "Check the address{Enter}");
    await act(async () => history.resolve({ threads: [thread()] }));
    expect(composer.value).toBe("Check the address");
    expect(bridgeMock.startChannelThread).not.toHaveBeenCalled();
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("keeps a thread reply while the private Room checks the account", async () => {
    const status = deferred<{ settled: true; connected: false }>();
    bridgeMock.cloudStatus.mockReturnValueOnce(status.promise);
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        message({ id: "parent", body: "When?" }),
        message({ id: "reply", parentMessageId: "parent", body: "Ten" }),
      ],
    });
    render(lane());
    fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));
    const reply = await screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer");
    await userEvent.type(reply, "Keep two for now{Enter}");
    await act(async () => status.resolve({ settled: true, connected: false }));
    expect(reply.value).toBe("Keep two for now");
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("can retry a failed account check without losing the private Room draft", async () => {
    bridgeMock.cloudStatus.mockRejectedValueOnce(new Error("account unavailable"));
    render(lane());
    await screen.findByText("Old message");
    const composer = screen.getByTestId<HTMLTextAreaElement>("chats-lane-composer");
    await userEvent.type(composer, "Check the order{Enter}");
    expect(composer.value).toBe("Check the order");
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(composer.value).toBe("Check the order");
    await userEvent.type(composer, "{Enter}");
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
  });

  it("takes the first Enter in a private Room while history is still arriving", async () => {
    const history = deferred<{ threads: ReturnType<typeof thread>[] }>();
    bridgeMock.listChannelThreads.mockReturnValueOnce(history.promise);
    bridgeMock.startChannelThread.mockResolvedValueOnce({
      thread: thread(),
      message: message({ id: "first", body: "Bring ice" }),
    });
    render(lane());
    await userEvent.type(screen.getByTestId("chats-lane-composer"), "Bring ice{Enter}");
    expect(screen.getByTestId<HTMLTextAreaElement>("chats-lane-composer").value).toBe("");
    await act(async () => history.resolve({ threads: [] }));
    expect(bridgeMock.startChannelThread).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channelId: "channel-1", lane: "chat", body: "Bring ice" }),
    );
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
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

  it.each(["message", "post"] as const)(
    "keeps a %s that saved nothing on its own row, out of the composer",
    async (kind) => {
      if (kind === "post") bridgeMock.listChannelThreads.mockResolvedValueOnce({ threads: [] });
      render(lane());
      if (kind === "post")
        await waitFor(() => expect(document.querySelector("[data-empty-chat]")).toBeTruthy());
      else await screen.findByText("Old message");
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

  it("jumps from history on Enter and follows a send that saves before the scroll event", async () => {
    const old = message({ body: "Old order" });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old] });
    bridgeMock.sendChatMessage.mockImplementationOnce(
      async ({ messageId }: SendChatMessagePayload) => {
        const reply = message({
          id: messageId,
          body: "Add a bag",
          createdAtMs: old.createdAtMs + 120_000,
        });
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [old, reply] });
        return { message: reply };
      },
    );
    render(lane());
    await screen.findByText("Old order");
    const list = screen.getByRole("list");
    Object.defineProperties(list, {
      scrollHeight: { value: 220 },
      clientHeight: { value: 90 },
    });
    list.scrollTop = 36;
    fireEvent.scroll(list);
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    send("Add a bag");
    expect(scroll).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getAllByTestId("chats-lane-message")).toHaveLength(2));
    const row = screen.getByText("Add a bag").closest("[data-message-id]");
    expect(scroll.mock.contexts).toContain(row);
  });

  it("follows the first saved row while a second send is still queued", async () => {
    const old = message({ body: "Old order" });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old] });
    const first = deferred<{ message: ReturnType<typeof message> }>();
    const second = deferred<{ message: ReturnType<typeof message> }>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    render(lane());
    await screen.findByText("Old order");
    send("Add a bag");
    send("Make it two");
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    const id = bridgeMock.sendChatMessage.mock.calls[0]![0].messageId;
    const reply = message({ id, body: "Add a bag", createdAtMs: old.createdAtMs + 120_000 });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old, reply] });
    await act(async () => first.resolve({ message: reply }));
    expect(screen.getByTestId("chats-lane-pending-row").textContent).toContain("Make it two");
    const firstRow = (await screen.findByText("Add a bag")).closest("[data-message-id]");
    expect(scroll.mock.contexts).toContain(firstRow);
    scroll.mockClear();
    const next = message({
      id: bridgeMock.sendChatMessage.mock.calls[1]![0].messageId,
      body: "Make it two",
      createdAtMs: reply.createdAtMs + 1000,
    });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old, reply, next] });
    await act(async () => second.resolve({ message: next }));
    expect(scroll.mock.contexts).toContain(
      (await screen.findByText("Make it two")).closest("[data-message-id]"),
    );
  });

  it("stays in history when the reader scrolls up before their own send saves", async () => {
    const old = message({ body: "Old order" });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old] });
    const sent = deferred<{ message: ReturnType<typeof message> }>();
    bridgeMock.sendChatMessage.mockReturnValueOnce(sent.promise);
    render(lane());
    await screen.findByText("Old order");
    const list = screen.getByRole("list");
    Object.defineProperties(list, {
      scrollHeight: { value: 220 },
      clientHeight: { value: 90 },
    });
    list.scrollTop = 130;
    fireEvent.scroll(list);
    send("Add a bag");
    await screen.findByTestId("chats-lane-pending-row");
    list.scrollTop = 36;
    fireEvent.scroll(list);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    const id = bridgeMock.sendChatMessage.mock.calls[0]![0].messageId;
    const reply = message({ id, body: "Add a bag", createdAtMs: old.createdAtMs + 120_000 });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old, reply] });
    await act(async () => sent.resolve({ message: reply }));
    const latest = await screen.findByRole("button", { name: "1 new message" });
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.click(latest);
    expect(scroll).toHaveBeenCalledOnce();
  });

  it("follows a saved next-day send in the list, but leaves a reader in history on arrival", async () => {
    const yesterday = new Date(2026, 0, 1, 23, 59).getTime();
    const old = message({ body: "Yesterday's order", createdAtMs: yesterday });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old] });
    const sent = deferred<{ message: ReturnType<typeof message> }>();
    bridgeMock.sendChatMessage.mockReturnValueOnce(sent.promise);
    render(lane());
    await screen.findByText("Yesterday's order");
    send("Add a bag");
    const id = bridgeMock.sendChatMessage.mock.calls[0]![0].messageId;
    const reply = message({ id, body: "Add a bag", createdAtMs: yesterday + 120_000 });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [old, reply] });
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    await act(async () => sent.resolve({ message: reply }));
    const row = (await screen.findByText("Add a bag")).closest("[data-message-id]");
    expect(screen.getAllByTestId("chats-lane-day")).toHaveLength(2);
    expect(scroll.mock.contexts).toContain(row);
    const list = screen.getByRole("list");
    Object.defineProperties(list, {
      scrollHeight: { value: 220 },
      clientHeight: { value: 90 },
    });
    list.scrollTop = 36;
    fireEvent.scroll(list);
    scroll.mockClear();
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        old,
        reply,
        message({ id: "next", body: "Packed", createdAtMs: yesterday + 130_000 }),
      ],
    });
    bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
    await act(async () => activity({ workspaceId: "workspace-a" }));
    await screen.findByText("Packed");
    expect(screen.getByRole("button", { name: "1 new message" })).toBeTruthy();
    expect(scroll).not.toHaveBeenCalled();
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

  it("retries an unreadable Collection source even when the message has a cached change", async () => {
    const place = world();
    ask(place);
    vi.stubGlobal("dohcDesktop", { ...window.dohcDesktop, ...place.api });
    const card = (
      <CollectionChangeCard
        workspaceId="workspace-a"
        path={proposalPath}
        message={message({ id: "cached-change", createdAtMs: 3000 })}
        locked={false}
        onReply={vi.fn()}
        onError={onError}
        chatName="#planning"
        testIdPrefix="cached"
      />
    );
    const first = render(card);
    await screen.findByTestId("cached-change-apply");
    first.unmount();

    const read = vi
      .spyOn(window.dohcDesktop!, "readWorkspaceText")
      .mockImplementation(async (input) => {
        if (input.relativePath === asked.schemaPath) throw new Error("File in use.");
        return place.api.readWorkspaceText(input);
      });
    render(card);
    const failure = await screen.findByTestId("cached-change-load-failed");
    expect(screen.queryByTestId("cached-change-apply")).toBeNull();
    expect(screen.queryByTestId("cached-change-edited")).toBeNull();
    read.mockRestore();
    fireEvent.click(within(failure).getByText("Try again"));
    expect(await screen.findByTestId("cached-change-apply")).toBeTruthy();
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
    render(lane("room-chat", "workspace-a"));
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

  it("shows a clipped day only once and restores its divider on scroll back", async ({
    onTestFinished,
  }) => {
    const list = vi.spyOn(await import("@legendapp/list/react"), "LegendList");
    onTestFinished(() => list.mockRestore());
    type Entry = Pick<IntersectionObserverEntry, "target" | "rootBounds" | "boundingClientRect">;
    let notify: (entries: Entry[]) => void;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private callback: typeof notify) {}
        observe(target: HTMLElement) {
          if (target.hasAttribute("data-day-divider")) notify = this.callback;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const start = new Date(2026, 0, 1, 12).getTime();
    const messages = [
      message({ id: "earlier", createdAtMs: start }),
      message({ id: "continued", createdAtMs: start + 1000 }),
      message({ id: "later", createdAtMs: start + 86_400_000 }),
    ];
    bridgeMock.listChatMessages.mockResolvedValue({ messages });
    render(lane());
    const days = await screen.findAllByTestId("chats-lane-day");
    const earlier = days[0]!;
    const later = days[1]!;
    const moveDivider = (target: HTMLElement, top: number) =>
      act(() =>
        notify([
          {
            target,
            rootBounds: new DOMRect(0, 0, 360, 110),
            boundingClientRect: new DOMRect(12, top, 336, 18),
          },
        ]),
      );
    const view = list.mock.calls.at(-1)![0].onFirstVisibleItemChanged!;
    const showTop = (index: number) => {
      const item = messages[index]!;
      act(() => view({ item, index, key: item.id }));
    };
    const pinned = () => screen.queryByTestId("chats-lane-sticky-day")?.textContent;
    showTop(0);
    moveDivider(earlier, -7);
    expect(pinned()).toBe(earlier.textContent);
    expect(getComputedStyle(earlier).opacity).toBe("0");
    expect(getComputedStyle(later).opacity).not.toBe("0");
    showTop(1);
    expect(pinned()).toBe(earlier.textContent);
    showTop(2);
    expect(pinned()).toBeUndefined();
    moveDivider(later, -7);
    expect(pinned()).toBe(later.textContent);
    moveDivider(later, 12);
    expect(pinned()).toBeUndefined();
    showTop(0);
    moveDivider(earlier, 12);
    expect(getComputedStyle(earlier).opacity).not.toBe("0");
  });

  function picturePoll(authorKind: "human" | "agent", compare = vi.fn()) {
    const poll = message({ id: "poll", body: "Which frame?", authorKind });
    poll.attachments = ["one", "two"].map((attachmentId) => ({
      attachmentId,
      objectId: attachmentId,
      threadId: poll.threadId,
      messageId: poll.id,
      pathHint: attachmentId + ".png",
      targetKind: "file",
      createdAtMs: 1,
    }));
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [poll] });
    bridgeMock.listChatThreadDecisions.mockResolvedValue({
      decisions: [
        {
          threadId: poll.threadId,
          messageId: poll.id,
          atMs: 1,
          state: "open",
          options: ["First", "Second"],
        },
      ],
    });
    const card = {
      id: crypto.randomUUID(),
      reference: "decision" as const,
      bounds: { x: 0, y: 0, width: 720, height: 470 },
      z: 1,
      decision: {
        threadId: poll.threadId,
        messageId: poll.id,
        images: [
          { option: "First", attachmentId: "one" },
          { option: "Second", attachmentId: "two" },
        ],
      },
    };
    return (paired: boolean) => (
      <WorkspaceSessionProvider workspaceId="workspace-a">
        <ReactionStoreProvider workspaceId="workspace-a">
          <PendingSendsProvider workspaceId="workspace-a">
            <RoomLane
              workspaceId="workspace-a"
              channel={channel({ id: "channel-1", type: "chat" })}
              mentionCandidates={[]}
              onError={onError}
              revision={0}
              compare={compare}
              comparisons={paired ? [card] : []}
              canCompare={() => authorKind === "agent"}
            />
          </PendingSendsProvider>
        </ReactionStoreProvider>
      </WorkspaceSessionProvider>
    );
  }
  it("keeps both linked comparison actions together and keyboard reachable in order", async () => {
    const user = userEvent.setup();
    const compare = vi.fn();
    render(picturePoll("agent", compare)(true));
    const canvas = await screen.findByRole("button", { name: "Compare on canvas" });
    const actions = screen.getByRole("group", { name: "Comparison actions" });
    expect(actions.contains(canvas)).toBe(true);
    const here = within(actions).getByRole("button", { name: "Answer here" });
    canvas.focus();
    await user.keyboard("{Enter}");
    await user.tab();
    expect(document.activeElement).toBe(here);
    await user.keyboard("{Enter}");
    const decision = expect.objectContaining({ threadId: "thread-1", messageId: "poll" });
    expect(compare.mock.calls).toEqual([[decision], [decision, true]]);
  });
  it("reaches both ends of a single overflowing Room question without covering its actions", async () => {
    render(picturePoll("agent")(true));
    const canvas = await screen.findByRole("button", { name: "Compare on canvas" });
    const viewport = screen.getByRole("list");
    const row = screen.getByTestId("chats-lane-message");
    row.scrollIntoView = vi.fn();
    Object.defineProperties(viewport, {
      scrollHeight: { value: 162 },
      clientHeight: { value: 90 },
    });
    viewport.scrollTop = 27;
    fireEvent.scroll(viewport);
    const latest = screen.getByRole("button", { name: "Jump to latest" });
    const navigation = latest.closest("[data-chat-navigation]");
    expect(navigation?.querySelector("[data-chat-day-header]")).toBeTruthy();
    expect(navigation?.contains(viewport)).toBe(false);
    fireEvent.keyDown(canvas, { key: "Home" });
    expect(row.scrollIntoView).toHaveBeenLastCalledWith({ block: "start" });
    fireEvent.keyDown(canvas, { key: "End" });
    expect(row.scrollIntoView).toHaveBeenLastCalledWith({ block: "end" });
    fireEvent.click(latest);
    expect(row.scrollIntoView).toHaveBeenCalledTimes(3);
    expect(row.scrollIntoView).toHaveBeenLastCalledWith({ block: "end" });
    viewport.scrollTop = 72;
    fireEvent.scroll(viewport);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });
  it("keeps a personal poll answerable when it is outside Needs You", async () => {
    const view = picturePoll("human");
    const { rerender } = render(view(false));
    await screen.findByText("First");
    expect(screen.queryByText("Pair pictures on canvas")).toBeNull();
    rerender(view(true));
    expect(screen.getAllByTestId("chats-lane-poll-option")).toHaveLength(2);
    expect(screen.queryByText("Answer here")).toBeNull();
  });
  it("keeps a deselected Room note reachable when the comparison cannot adopt it", async () => {
    const view = picturePoll("agent");
    const { rerender } = render(view(false));
    await screen.findByText("Second");
    const second = () => screen.getAllByTestId("chats-lane-poll-option")[1]!;
    fireEvent.click(second());
    fireEvent.click(screen.getByTestId("chats-lane-poll-add-note"));
    fireEvent.change(screen.getByTestId("chats-lane-poll-note"), {
      target: { value: "Keep the cover" },
    });
    fireEvent.click(second());
    expect(screen.queryByTestId("chats-lane-poll-note")).toBeNull();
    rerender(view(true));
    expect(screen.queryByText("Answer here")).toBeNull();
    fireEvent.click(second());
    expect(screen.getByDisplayValue("Keep the cover")).toBeTruthy();
  });

  describe("returning to a resolved poll's answer", () => {
    function resolvedPoll(body: string, chosenOption?: string, parentMessageId?: string) {
      const poll = message({ id: "poll", body: "Which layout?", createdAtMs: 1 });
      const answer = message({ id: "answer", body, parentMessageId, createdAtMs: 2 });
      const later = message({
        id: "later",
        body: "Another reply",
        parentMessageId,
        createdAtMs: 3,
      });
      const decision = {
        threadId: poll.threadId,
        messageId: poll.id,
        state: "resolved",
        atMs: 2,
        options: ["A", "B"],
        chosenOption,
        resolvedByMessageId: answer.id,
      };
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [poll, answer, later] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decision] });
      return { poll, answer, later, decision };
    }

    it("keeps a hidden note beside the resolved question until dismissed without posting it", async () => {
      const { poll, decision } = resolvedPoll("B\n\nUse the new title", "B");
      bridgeMock.listChatMessages.mockResolvedValueOnce({ messages: [poll] });
      bridgeMock.listChatThreadDecisions.mockResolvedValueOnce({
        decisions: [
          { ...decision, state: "open", chosenOption: undefined, resolvedByMessageId: undefined },
        ],
      });
      render(lane());
      const first = (await screen.findAllByTestId("chats-lane-poll-option"))[0]!;
      fireEvent.click(first);
      fireEvent.click(screen.getByTestId("chats-lane-poll-add-note"));
      fireEvent.change(screen.getByTestId("chats-lane-poll-note"), {
        target: { value: "Keep the cover" },
      });
      fireEvent.click(first);
      bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 1 });
      await act(async () => activity({ workspaceId: "workspace-a" }));
      await screen.findByTestId("chats-lane-decision-resolved");
      expect(screen.getByText(/Keep the cover/u)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss draft" }));
      expect(screen.queryByText(/Keep the cover/u)).toBeNull();
      expect(screen.getByRole("button", { name: "Show answer" })).toBeTruthy();
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    });

    it("opens the thread and focuses the qualifying reply, even after a later reply", async () => {
      resolvedPoll("A\n\nKeep the newer photos", "A", "poll");
      render(lane());
      const show = await screen.findByRole("button", { name: "Show answer" });
      expect(screen.queryByRole("complementary", { name: "Thread" })).toBeNull();
      show.focus();
      await userEvent.keyboard("{Enter}");
      const panel = await screen.findByRole("complementary", { name: "Thread" });
      const row = within(panel).getByText("Keep the newer photos").closest("[data-message-id]");
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(row?.classList.contains("dohc-target-flash")).toBe(true);
      expect(bridgeMock.listChatMessages).toHaveBeenCalledOnce();
      expect(bridgeMock.listChatThreadDecisions).toHaveBeenCalledOnce();
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    });

    it("returns from a narrow thread to the free-form reply in the conversation", async () => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private callback: (entries: { contentRect: DOMRect }[]) => void) {}
          observe(node: HTMLElement) {
            if (node.dataset.testid === "chats-lane")
              this.callback([{ contentRect: new DOMRect(0, 0, 400, 600) }]);
          }
          unobserve() {}
          disconnect() {}
        },
      );
      resolvedPoll("Use a new layout");
      render(lane());
      const poll = (await screen.findByText("Which layout?")).closest("li")!;
      fireEvent.click(within(poll).getByRole("button", { name: "Reply in thread" }));
      fireEvent.click(screen.getByRole("button", { name: "Show answer" }));
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("data-message-id")).toBe("answer"),
      );
    });

    it("points each poll in a batch at the same saved answer", async () => {
      const { poll, answer, decision } = resolvedPoll("1. A\n   Keep the caption\n\n2. B", "A");
      const second = message({ id: "second", body: "Which size?", createdAtMs: 1 });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [poll, second, answer] });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({
        decisions: [decision, { ...decision, messageId: second.id, chosenOption: "B" }],
      });
      render(lane());
      const actions = await screen.findAllByRole("button", { name: "Show answer" });
      expect(actions).toHaveLength(2);
      for (const action of actions) {
        action.focus();
        fireEvent.click(action);
        await waitFor(() =>
          expect(document.activeElement?.getAttribute("data-message-id")).toBe("answer"),
        );
      }
    });

    it.each([
      ["a bare choice", { body: " A " }, { chosenOption: "A" }],
      ["a decline", { body: "Declined." }, {}],
      ["an empty reply", { body: "  " }, {}],
      ["a deleted reply", { deletedAtMs: 4 }, {}],
      ["a missing reply", {}, { resolvedByMessageId: "missing" }],
      ["a different chat", { threadId: "elsewhere" }, {}],
      ["a bare question", {}, { options: [] }],
    ] as const)("omits the jump for %s", async (_, reply, poll) => {
      const { answer, decision } = resolvedPoll("An alternative");
      Object.assign(answer, reply);
      Object.assign(decision, poll);
      render(lane());
      await screen.findByTestId("chats-lane-decision-resolved");
      expect(screen.queryByRole("button", { name: "Show answer" })).toBeNull();
    });

    it("keeps the action out of a read-only Room", async () => {
      resolvedPoll("An alternative");
      render(lane("channel-1", "workspace-a", undefined, undefined, "View only"));
      await screen.findByTestId("chats-lane-decision-resolved");
      expect(screen.queryByRole("button", { name: "Show answer" })).toBeNull();
    });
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

    it("keeps a partial result even when the Room unmounts before the answer saves", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      const result = {
        message: message({ id: "sent" }),
        resolveFailures: [{ messageId: "q1", failure: "busy" }],
      };
      const snapshot = deferred<typeof result>();
      bridgeMock.sendChatMessage.mockReturnValueOnce(snapshot.promise);
      const complete = vi.fn();
      const { unmount } = render(
        lane(
          "room-chat",
          "workspace-a",
          undefined,
          undefined,
          undefined,
          undefined,
          () => complete,
        ),
      );
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      for (const name of ["A", "Wallet", "Synced"])
        fireEvent.click(within(dock).getByRole("button", { name }));
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-submit"));
      await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce());
      unmount();
      await act(async () => snapshot.resolve(result));
      expect(complete).toHaveBeenCalledExactlyOnceWith(result);
      expect(onError).not.toHaveBeenCalled();
    });

    const open = (answers: TextDraft, reply?: TextDraft) =>
      render(
        lane("room-chat", "workspace-a", undefined, undefined, undefined, undefined, undefined, {
          answers,
          reply,
        }),
      );

    it.each(["", "Also check the price"])(
      "recovers a saved thread answer and keeps any later words (%s)",
      async (later) => {
        const { messages, decisions } = threePolls();
        const question = messages[0]!;
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [question] });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({
          decisions: [{ ...decisions[0]!, options: undefined }],
        });
        bridgeMock.sendChatMessage.mockReturnValueOnce(new Promise(() => {}));
        const answers = createTextDraft();
        const reply = createTextDraft("Keep the same layout");
        const first = open(answers, reply);
        fireEvent.click(await screen.findByTestId("chats-lane-decision-resolve"));
        const box = await screen.findByTestId("chats-lane-thread-composer");
        fireEvent.keyDown(box, { key: "Enter" });
        await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce());
        const { messageId, body, parentMessageId } = bridgeMock.sendChatMessage.mock.calls[0]![0];
        expect(messageId).toMatch(/^message-/);
        expect(parentMessageId).toBe(question.id);
        first.unmount();
        bridgeMock.listChatMessages.mockResolvedValue({
          messages: [question, message({ id: messageId, body, parentMessageId, createdAtMs: 40 })],
        });
        const reopened = createTextDraft(later || reply.get());
        open(createTextDraft(answers.get()), reopened);
        expect(await screen.findByTestId("chats-lane-mark-again")).toBeTruthy();
        expect(reopened.get()).toBe(later);
        expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
      },
    );

    it.each(["decline", "send", "custom"])(
      "keeps a saved single-poll reply after %s if marking failed",
      async (action) => {
        const { messages, decisions } = threePolls();
        const question = messages[0]!;
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [question] });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decisions[0]!] });
        bridgeMock.sendChatMessage.mockImplementationOnce(async (input: SendChatMessagePayload) => {
          const reply = message({ id: input.messageId, body: input.body, createdAtMs: 20 });
          bridgeMock.listChatMessages.mockResolvedValue({ messages: [question, reply] });
          return { message: reply, resolveFailures: [{ messageId: question.id, failure: "busy" }] };
        });
        const answers = createTextDraft();
        const first = open(answers);
        if (action === "custom") {
          fireEvent.click(await screen.findByTestId("chats-lane-poll-other"));
          fireEvent.change(screen.getByTestId("chats-lane-poll-other-input"), {
            target: { value: "Only the total" },
          });
        } else if (action === "send") {
          fireEvent.click((await screen.findAllByTestId("chats-lane-poll-option"))[0]!);
        }
        fireEvent.click(
          await screen.findByTestId(
            action === "decline" ? "chats-lane-poll-decline" : "chats-lane-poll-send",
          ),
        );
        await waitFor(() => expect(onError).toHaveBeenCalled());
        first.unmount();
        open(createTextDraft(answers.get()));
        expect(await screen.findByTestId("chats-lane-mark-again")).toBeTruthy();
        expect(screen.queryByTestId("chats-lane-poll-decline")).toBeNull();
        expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
      },
    );

    it("finishes a saved batch after restart without posting it again", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      bridgeMock.sendChatMessage.mockReturnValueOnce(new Promise(() => {}));
      const answers = createTextDraft();
      const first = open(answers);
      const dock = await screen.findByTestId("chats-lane-multi-poll");
      for (const name of ["A", "Wallet", "Synced"])
        fireEvent.click(within(dock).getByRole("button", { name }));
      fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-submit"));
      await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce());
      const { messageId, body } = bridgeMock.sendChatMessage.mock.calls[0]![0];
      expect(messageId).toMatch(/^message-/);
      first.unmount();
      // Only the first decision made it to disk with the shared reply.
      bridgeMock.listChatMessages.mockResolvedValue({
        messages: [...messages, message({ id: messageId, body, createdAtMs: 40 })],
      });
      const resolved = (index: number, chosenOption: string) => ({
        ...decisions[index]!,
        state: "resolved" as const,
        resolvedByMessageId: messageId,
        chosenOption,
      });
      const after = [resolved(0, "A"), decisions[1]!, decisions[2]!];
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: after });
      bridgeMock.resolveChatDecision.mockImplementationOnce(async () => {
        bridgeMock.listChatThreadDecisions.mockResolvedValue({
          decisions: [after[0], resolved(1, "Wallet"), after[2]],
        });
        return { resolved: resolved(1, "Wallet") };
      });
      open(createTextDraft(answers.get()));
      const retry = await screen.findAllByRole("button", { name: "Try again" });
      expect(retry).toHaveLength(2);
      expect(screen.queryByTestId("chats-lane-multi-poll")).toBeNull();
      fireEvent.click(retry[0]!);
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1),
      );
      expect(bridgeMock.resolveChatDecision).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace-a",
        threadId: "thread-1",
        messageId: "q2",
        resolvedByMessageId: messageId,
        chosenOption: "Wallet",
      });
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledOnce();
    });

    it("opens the answer controls for the poll visited on the canvas", async () => {
      const { messages, decisions } = threePolls();
      bridgeMock.listChatMessages.mockResolvedValue({ messages });
      bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions });
      const go = (id: string) =>
        lane("room-chat", "workspace-a", undefined, undefined, undefined, id);
      const { rerender } = render(go("q2"));
      const prompt = await screen.findByTestId("chats-lane-multi-poll-prompt");
      await waitFor(() => expect(prompt.textContent).toContain("How should Money look?"));
      rerender(go("q1"));
      await waitFor(() => expect(prompt.textContent).toContain("How much of Wallet"));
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

      render(lane("room-chat", "workspace-a"));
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

    it.each(["choice", "custom"])(
      "carries a single %s answer into the dock when a second poll arrives",
      async (kind) => {
        const { messages, decisions } = threePolls();
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [messages[0]!] });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: [decisions[0]!] });

        render(lane("room-chat", "workspace-a"));
        if (kind === "choice") {
          fireEvent.click(await screen.findByRole("button", { name: "A" }));
          fireEvent.click(screen.getByRole("button", { name: "Add a note" }));
        } else {
          fireEvent.click(await screen.findByTestId("chats-lane-poll-other"));
        }
        fireEvent.change(
          screen.getByLabelText(kind === "choice" ? "Note for this choice" : "Your own answer"),
          {
            target: { value: "Only accounts and budgets" },
          },
        );

        bridgeMock.getChatThreadRevision.mockResolvedValue({ revision: 2 });
        bridgeMock.listChatMessages.mockResolvedValue({ messages: messages.slice(0, 2) });
        bridgeMock.listChatThreadDecisions.mockResolvedValue({ decisions: decisions.slice(0, 2) });
        await act(async () => activity({ workspaceId: "workspace-a" }));

        const dock = await screen.findByTestId("chats-lane-multi-poll");
        expect(
          within(dock).getByRole("button", { name: kind === "choice" ? "A" : "Your own answer" })
            .dataset.chosen,
        ).toBe("true");
        const pick = (name: string) => fireEvent.click(within(dock).getByRole("button", { name }));
        const field = () =>
          within(dock).getByTestId<HTMLTextAreaElement>("chats-lane-multi-poll-note");
        expect(field().value).toBe("Only accounts and budgets");
        pick("B");
        expect(field().value).toBe("");
        fireEvent.change(field(), { target: { value: "Keep the colours" } });
        pick("Your own answer");
        expect(field().value).toBe(kind === "custom" ? "Only accounts and budgets" : "");
        fireEvent.change(field(), { target: { value: "A different plan" } });
        pick("A");
        expect(field().value).toBe(kind === "choice" ? "Only accounts and budgets" : "");
        pick("B");
        expect(field().value).toBe("Keep the colours");
        pick("Next question");
        pick("Fresh");
        bridgeMock.sendChatMessage.mockResolvedValueOnce({
          message: message({ id: "answer", body: "1. B\n   Keep the colours\n\n2. Fresh" }),
        });
        fireEvent.click(within(dock).getByTestId("chats-lane-multi-poll-submit"));
        await waitFor(() =>
          expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith(
            expect.objectContaining({
              body: "1. B\n   Keep the colours\n\n2. Fresh",
              resolves: [
                { messageId: "q1", chosenOption: "B" },
                { messageId: "q2", chosenOption: "Fresh" },
              ],
            }),
          ),
        );
      },
    );
  });
});

describe("ChatLane reads that fail", () => {
  it("shows Try again in place of a lane whose first read failed, and Try again reads it", async () => {
    bridgeMock.listChatMessages.mockRejectedValueOnce(new Error("Offline"));
    render(lane());

    const retry = await screen.findByTestId("chats-lane-retry");
    expect(document.querySelector("[data-empty-chat]")).toBeNull();
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        expect.any(Function),
      ),
    );

    fireEvent.click(within(retry).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Old message")).toBeTruthy();
    expect(screen.queryByTestId("chats-lane-retry")).toBeNull();
  });

  it("never shows one home's kept read in another home", async () => {
    const reads = emptyChatThreadReads();
    const first = render(lane("channel-1", "workspace-a", reads));
    await screen.findByText("Old message");
    first.unmount();
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message({ body: "The other home's message" })],
    });
    render(lane("channel-1", "workspace-b", reads));
    expect(await screen.findByText("The other home's message")).toBeTruthy();
    expect(screen.queryByText("Old message")).toBeNull();
  });
});
