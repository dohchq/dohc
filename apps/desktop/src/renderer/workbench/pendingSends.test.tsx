// @vitest-environment jsdom
import { chatWords } from "@dohc/interface-words/notices";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { CHAT_SESSION_HELD } from "../../ipc/errorWords";
import { deferred } from "../../testing/deferred";
import { ShellErrorReporter, ShellNoticeClear } from "../shell/useShellError";
import {
  groupRows,
  PendingSendNotices,
  PendingSendRows,
  PendingSendsProvider,
  pausePendingSends,
  pendingSendsAtRisk,
  sessionAtPress,
  sessionMovedSince,
  usePendingSaved,
  usePendingSends,
  type PendingSaved,
  type PendingSendInput,
  type PendingSendStore,
} from "./pendingSends";

type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready"; settled: boolean };

const message = (id: string, threadId = "thread-a") =>
  ({ id, threadId, body: "Hi" }) as unknown as ChatMessageRecord;

let sessionListener: ((event: SessionEvent) => void) | null = null;
const bridgeMock = {
  cloudStatus: vi.fn(),
  onCloudSessionChanged: vi.fn((listener: (event: SessionEvent) => void) => {
    sessionListener = listener;
    return () => {
      sessionListener = null;
    };
  }),
  sendChatMessage: vi.fn(),
  startChannelThread: vi.fn(),
  listChatMessages: vi.fn(),
  listChannelThreads: vi.fn(),
};

let store: PendingSendStore;
let savedEvents: PendingSaved[];
const report = vi.fn();
const clear = vi.fn();

function Probe() {
  store = usePendingSends();
  usePendingSaved((saved) => savedEvents.push(saved));
  return <PendingSendRows show={() => true} testIdPrefix="t" />;
}

function tree(workspaceId: string) {
  return (
    <ShellErrorReporter.Provider value={report}>
      <ShellNoticeClear.Provider value={clear}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <PendingSendNotices key={workspaceId} />
          <Probe />
        </PendingSendsProvider>
      </ShellNoticeClear.Provider>
    </ShellErrorReporter.Provider>
  );
}

async function mount(workspaceId = "w1") {
  const view = render(tree(workspaceId));
  await act(async () => {});
  return { switchTo: (id: string) => act(() => view.rerender(tree(id))) };
}

const event = (next: SessionEvent) => act(() => sessionListener?.(next));
const ready = (sessionKey: string | null) => event({ sessionKey, phase: "ready", settled: true });
const changing = () => event({ sessionKey: null, phase: "changing", settled: false });

function send(conversation = "thread:a", body = "Hi", extra: Partial<PendingSendInput> = {}) {
  act(() =>
    store.send({
      conversation,
      threadId: "thread-a",
      body,
      target: { to: "chat", thread: "thread-a" },
      ...extra,
    }),
  );
  return store.rows().at(-1)!;
}

const rowState = () => screen.getByTestId("t-pending-row").dataset.state;
const sentBodies = () => bridgeMock.sendChatMessage.mock.calls.map(([payload]) => payload.body);
const refusal = (code: string) => Object.assign(new Error("Refused."), { code });

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", bridgeMock);
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.onCloudSessionChanged.mockImplementation((listener) => {
    sessionListener = listener;
    return () => {
      sessionListener = null;
    };
  });
  bridgeMock.cloudStatus.mockResolvedValue({
    connected: true,
    settled: true,
    sessionKey: "user-1",
  });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
  report.mockReset();
  clear.mockReset();
  savedEvents = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("pending sends", () => {
  it("sends one at a time in a conversation, and a failed send does not hold the next", async () => {
    await mount();
    const first = deferred<unknown>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ message: message("x") })
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    const a1 = send("thread:a", "A1");
    send("thread:a", "A2");
    send("thread:b", "B1", { threadId: "thread-b" });
    expect(sentBodies()).toEqual(["A1", "B1"]);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: a1.id, sessionKey: "user-1", threadId: "thread-a" }),
    );

    await act(async () => first.reject(new Error("Server said no.")));
    await waitFor(() => expect(sentBodies()).toEqual(["A1", "B1", "A2"]));
    expect(store.rows()).toMatchObject([{ id: a1.id, state: "failed", reason: "Server said no." }]);
    expect(screen.getByRole("button", { name: chatWords.copyMessage })).toBeTruthy();
    expect(savedEvents.map((saved) => saved.conversation)).toEqual(["thread:b", "thread:a"]);
  });

  it("counts a send whose id was already used as saved once the lookup finds it", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValue(refusal("idempotency-key-reuse-mismatch"));
    bridgeMock.listChatMessages.mockImplementation(async () => ({
      messages: [message(store.rows()[0]?.id ?? "none")],
    }));
    const row = send();
    await waitFor(() => expect(store.rows()).toEqual([]));
    expect(savedEvents).toMatchObject([{ id: row.id, threadId: "thread-a" }]);
    expect(savedEvents[0]).not.toHaveProperty("message");
    expect(report).not.toHaveBeenCalled();
  });

  it("looks a start up in every thread of its chat lane", async () => {
    await mount();
    bridgeMock.startChannelThread.mockRejectedValue(new Error("Timed out."));
    bridgeMock.listChannelThreads.mockResolvedValue({
      threads: [{ id: "lane-1" }, { id: "lane-2" }],
    });
    let id = "";
    bridgeMock.listChatMessages.mockImplementation(async ({ threadId }) => ({
      messages: threadId === "lane-2" ? [message(id, "lane-2")] : [],
    }));
    id = send("group:c", "Hi", { threadId: undefined, start: { channelId: "c", lane: "chat" } }).id;
    await waitFor(() => expect(savedEvents).toMatchObject([{ id, threadId: "lane-2" }]));
    expect(bridgeMock.listChannelThreads).toHaveBeenCalledWith({
      workspaceId: "w1",
      channelId: "c",
      lane: "chat",
    });
    expect(bridgeMock.listChatMessages.mock.calls.map(([read]) => read.threadId)).toEqual([
      "lane-1",
      "lane-2",
    ]);
  });

  it("looks before Try again, says a failed lookup may have sent, and resends under the same id", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const row = send();
    await waitFor(() => expect(rowState()).toBe("failed"));

    bridgeMock.listChatMessages.mockRejectedValueOnce(new Error("Offline."));
    act(() => store.retry(row.id));
    await waitFor(() => expect(store.rows()[0]?.maySent).toBe(true));
    expect(screen.getByTestId("t-pending-row").textContent).toContain(chatWords.maySend);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);

    bridgeMock.sendChatMessage.mockResolvedValueOnce({ message: message(row.id) });
    act(() => store.retry(row.id));
    await waitFor(() => expect(store.rows()).toEqual([]));
    expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: row.id }),
    );
  });

  it("lets the next send in a chat go once Try again finds its message", async () => {
    await mount();
    bridgeMock.sendChatMessage
      .mockRejectedValueOnce(new Error("Server said no."))
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    const first = send("thread:a", "A1");
    await waitFor(() => expect(store.rows()[0]?.state).toBe("failed"));
    const look = deferred<unknown>();
    bridgeMock.listChatMessages.mockReturnValueOnce(look.promise);
    act(() => store.retry(first.id));
    send("thread:a", "A2");
    expect(sentBodies()).toEqual(["A1"]);
    await act(async () => look.resolve({ messages: [message(first.id)] }));
    await waitFor(() => expect(sentBodies()).toEqual(["A1", "A2"]));
    await waitFor(() => expect(store.rows()).toEqual([]));
  });

  it("sends nothing for a message discarded while Try again looks for it", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const row = send();
    await waitFor(() => expect(rowState()).toBe("failed"));
    const look = deferred<unknown>();
    bridgeMock.listChatMessages.mockReturnValueOnce(look.promise);
    act(() => store.retry(row.id));
    act(() => store.discard(row.id));
    await act(async () => look.resolve({ messages: [] }));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(store.rows()).toEqual([]);
  });

  it("keeps a chat's next send waiting while a discarded send is still going", async () => {
    await mount();
    const first = deferred<unknown>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    const a1 = send("thread:a", "A1");
    send("thread:a", "A2");
    act(() => store.discard(a1.id));
    act(() => pausePendingSends(false));
    expect(sentBodies()).toEqual(["A1"]);
    await act(async () => first.resolve({ message: message(a1.id) }));
    await waitFor(() => expect(sentBodies()).toEqual(["A1", "A2"]));
  });

  it("keeps Try again for the account the message was written in", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const row = send();
    await waitFor(() => expect(rowState()).toBe("failed"));
    const look = deferred<unknown>();
    bridgeMock.listChatMessages.mockReturnValueOnce(look.promise);
    act(() => store.retry(row.id));
    await changing();
    await ready(null);
    bridgeMock.sendChatMessage.mockRejectedValueOnce(refusal(CHAT_SESSION_HELD));
    await act(async () => look.resolve({ messages: [] }));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(store.rows()[0]).toMatchObject({ state: "failed", stamp: "user-1" }),
    );
    expect(screen.queryByTestId("t-pending-row")).toBeNull();
  });

  it("waits to send a Try again whose lookup ends while sends are paused", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const row = send();
    await waitFor(() => expect(rowState()).toBe("failed"));
    const look = deferred<unknown>();
    bridgeMock.listChatMessages.mockReturnValueOnce(look.promise);
    act(() => store.retry(row.id));
    act(() => pausePendingSends(true));
    bridgeMock.sendChatMessage.mockResolvedValueOnce({ message: message(row.id) });
    await act(async () => look.resolve({ messages: [] }));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(rowState()).toBe("queued");
    act(() => pausePendingSends(false));
    await waitFor(() => expect(store.rows()).toEqual([]));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(2);
  });

  it("does nothing on Try again while another account is current", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const row = send();
    await waitFor(() => expect(rowState()).toBe("failed"));
    await ready("user-2");
    act(() => store.retry(row.id));
    await ready("user-1");
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(store.rows()[0]?.state).toBe("failed");
  });

  it("queues a reply behind its Group's send to the same chat", async () => {
    await mount();
    const first = deferred<unknown>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    send("group:c", "Lane");
    send("reply:r", "Reply", { queue: "group:c", parentMessageId: "r" });
    expect(sentBodies()).toEqual(["Lane"]);
    await act(async () => first.resolve({ message: message("x") }));
    await waitFor(() => expect(sentBodies()).toEqual(["Lane", "Reply"]));
  });

  it("shows a Group's failed start in both of its views, and a sending one only in its own", async () => {
    await mount();
    bridgeMock.startChannelThread.mockRejectedValueOnce(new Error("Server said no."));
    send("group:c", "Lane", { threadId: undefined, start: { channelId: "c", lane: "chat" } });
    const start = store.rows()[0]!;
    const inPosts = groupRows("posts:c", "c");
    expect(inPosts(start)).toBe(false);
    await waitFor(() => expect(store.rows()[0]?.state).toBe("failed"));
    expect(inPosts(store.rows()[0]!)).toBe(true);
    expect(groupRows("posts:d", "d")(store.rows()[0]!)).toBe(false);
  });

  it.each([
    ["sends it under the same account", "user-1", 1],
    ["keeps it for the account it was written in", "user-2", 0],
  ])("holds a press during an account change, then %s", async (_name, next, sends) => {
    await mount();
    bridgeMock.sendChatMessage.mockImplementation(async (payload) => ({
      message: message(payload.messageId),
    }));
    await changing();
    send();
    expect(rowState()).toBe("held");
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    await ready(next);
    await waitFor(() => expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(sends));
    if (sends === 1) {
      expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "user-1" }),
      );
      await waitFor(() => expect(store.rows()).toEqual([]));
    } else {
      expect(screen.queryByTestId("t-pending-row")).toBeNull();
      expect(pendingSendsAtRisk()).toMatchObject([
        { label: "1 message for another account", reason: "Not sent." },
      ]);
    }
  });

  it("fails a press made before the first read, once the read names the account", async () => {
    const read = deferred<unknown>();
    bridgeMock.cloudStatus.mockReturnValue(read.promise);
    await mount();
    send();
    expect(rowState()).toBe("held");
    await act(async () => read.resolve({ connected: true, settled: true, sessionKey: "user-1" }));
    expect(rowState()).toBe("failed");
    expect(store.rows()[0]).toMatchObject({ stamp: "user-1", reason: chatWords.notSent });
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("loses a press made before the first read when an account event comes first", async () => {
    bridgeMock.cloudStatus.mockReturnValue(new Promise(() => {}));
    await mount();
    send();
    await ready("user-1");
    expect(screen.queryByTestId("t-pending-row")).toBeNull();
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    expect(pendingSendsAtRisk()).toMatchObject([{ label: "1 message for another account" }]);
  });

  it("offers Try again on a held press when the account read fails, and reads again", async () => {
    bridgeMock.cloudStatus.mockRejectedValueOnce(new Error("Offline."));
    await mount();
    send();
    expect(screen.getByTestId("t-pending-row").textContent).toContain(
      "dohc could not check who is signed in.",
    );
    await act(async () => screen.getByTestId("t-pending-retry").click());
    expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(2);
    expect(rowState()).toBe("failed");
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it("holds a send main refused as held, and resends it at the next settled ready", async () => {
    await mount();
    bridgeMock.sendChatMessage
      .mockRejectedValueOnce(refusal(CHAT_SESSION_HELD))
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    const row = send();
    await waitFor(() => expect(rowState()).toBe("held"));
    await changing();
    await ready("user-1");
    await waitFor(() => expect(store.rows()).toEqual([]));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(2);
    expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: row.id, sessionKey: "user-1" }),
    );
  });

  it("queues a send refused as held while paused after the account settled, and sends it after", async () => {
    await mount();
    const first = deferred<unknown>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    send();
    act(() => pausePendingSends(true));
    await changing();
    await ready("user-1");
    await act(async () => first.reject(refusal(CHAT_SESSION_HELD)));
    expect(rowState()).toBe("queued");
    act(() => pausePendingSends(false));
    await waitFor(() => expect(store.rows()).toEqual([]));
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(2);
  });

  it("sends only while its workspace is open, keeping two queued sends across a switch", async () => {
    const view = await mount("w1");
    const first = deferred<unknown>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    send("thread:a", "A1");
    send("thread:a", "A2");
    await view.switchTo("w2");
    await act(async () => first.resolve({ message: message("whatever") }));
    expect(sentBodies()).toEqual(["A1"]);
    expect(pendingSendsAtRisk()).toMatchObject([{ label: "A2" }]);

    await view.switchTo("w1");
    await waitFor(() => expect(sentBodies()).toEqual(["A1", "A2"]));
    expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: "w1" }),
    );
  });

  it("files a failed send in Notices with Try again, and takes it back once it sends", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const row = send();
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Server said no.",
          target: { to: "chat", thread: "thread-a" },
          identity: `chat-send:${row.id}`,
          action: expect.objectContaining({ label: chatWords.discard }),
        }),
      ),
    );
    bridgeMock.sendChatMessage.mockResolvedValueOnce({ message: message(row.id) });
    act(() => report.mock.lastCall?.[0].retry());
    await waitFor(() => expect(clear).toHaveBeenCalledWith(`chat-send:${row.id}`));
    expect(store.rows()).toEqual([]);
  });

  it("files a failed send again quietly when its workspace opens again", async () => {
    const view = await mount("w1");
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    send();
    await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(report.mock.lastCall?.[0].quiet).toBe(false);
    await view.switchTo("w2");
    await view.switchTo("w1");
    await waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    expect(report.mock.lastCall?.[0].quiet).toBe(true);
  });

  it("says a send saved but could not show, and Try again reads its chat without sending", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockResolvedValueOnce({
      message: { id: "m", threadId: "thread-a" },
      failure: "Read failed.",
    });
    const row = send();
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith({
        message: "Sent your message. dohc could not show it yet.",
        cause: "Read failed.",
        retry: expect.any(Function),
        identity: `chat-send:${row.id}`,
      }),
    );
    act(() => report.mock.lastCall?.[0].retry());
    expect(savedEvents).toEqual([
      { id: row.id, conversation: "thread:a", threadId: "thread-a", failure: "Read failed." },
      { id: row.id, conversation: "thread:a", threadId: "thread-a" },
    ]);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("pauses while the exit warning is open, and a late save leaves the list", async () => {
    await mount();
    const first = deferred<unknown>();
    bridgeMock.sendChatMessage
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (payload) => ({ message: message(payload.messageId) }));
    send("thread:a", "A1");
    act(() => pausePendingSends(true));
    send("thread:b", "B1", { threadId: "thread-b" });
    expect(sentBodies()).toEqual(["A1"]);
    expect(pendingSendsAtRisk()).toMatchObject([
      { label: "A1", reason: chatWords.maySend, settling: true },
      { label: "B1", reason: chatWords.notSent, settling: false },
    ]);

    await act(async () => first.resolve({ message: message("whatever") }));
    expect(pendingSendsAtRisk()).toMatchObject([{ label: "B1" }]);
    expect(sentBodies()).toEqual(["A1"]);

    act(() => pausePendingSends(false));
    await waitFor(() => expect(pendingSendsAtRisk()).toEqual([]));
    expect(sentBodies()).toEqual(["A1", "B1"]);
  });

  it("does not wait on a queued send while the account is changing", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockReturnValueOnce(new Promise(() => {}));
    send("thread:a", "A1");
    send("thread:a", "A2");
    await changing();
    expect(pendingSendsAtRisk()).toMatchObject([
      { label: "A1", settling: true },
      { label: "A2", settling: false },
    ]);
  });
});

describe("sessionAtPress", () => {
  it("names the account at once when it is known", async () => {
    await mount();
    await expect(sessionAtPress().stamp).resolves.toBe("user-1");
  });

  it("waits for the first read", async () => {
    const read = deferred<unknown>();
    bridgeMock.cloudStatus.mockReturnValue(read.promise);
    await mount();
    const waits = sessionAtPress();
    await act(async () => read.resolve({ connected: false, settled: true }));
    await expect(waits.stamp).resolves.toBeNull();
    expect(sessionMovedSince(waits.epoch)).toBe(false);
  });

  it.each([
    ["an account event comes first", async () => ready("user-2")],
    ["the read fails", async () => {}],
  ])("gives no account when %s", async (name, after) => {
    bridgeMock.cloudStatus.mockImplementation(() =>
      name === "the read fails" ? Promise.reject(new Error("Offline.")) : new Promise(() => {}),
    );
    await mount();
    const waits = sessionAtPress();
    await after();
    await expect(waits.stamp).resolves.toBeUndefined();
  });
});
