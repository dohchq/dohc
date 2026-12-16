// @vitest-environment jsdom
import { chatWords } from "@dohc/interface-words/notices";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { CHAT_SESSION_HELD } from "../../ipc/errorWords";
import { deferred } from "../../testing/deferred";
import { ShellErrorReporter, ShellNoticeClear } from "../shell/useShellError";
import {
  PendingSendNotices,
  PendingSendsProvider,
  pendingSendsAtRisk,
  usePendingSaved,
  usePendingSends,
  type PendingSaved,
  type PendingSendInput,
  type PendingSendStore,
} from "./pendingSends";
import { PendingSendRows } from "./PendingSendRows";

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

  it("looks before Try again, says a failed lookup may have sent, and resends under the same id", async () => {
    await mount();
    bridgeMock.sendChatMessage.mockRejectedValueOnce(new Error("Server said no."));
    const reference = "R".repeat(43);
    const body = `Check the shift\n@[work:${reference}]`;
    const row = send("thread:a", body, {
      targetAgentId: "nova",
      agentModel: { tool: "claude", id: "opus" },
    });
    const pendingText = () => screen.getByTestId("t-pending-row").textContent;
    expect(pendingText()).toContain("Check the shift");
    expect(pendingText()).not.toContain(reference);
    await waitFor(() => expect(rowState()).toBe("failed"));
    expect(pendingText()).toContain("Link");
    expect(pendingText()).not.toContain(reference);

    bridgeMock.listChatMessages.mockRejectedValueOnce(new Error("Offline."));
    act(() => store.retry(row.id));
    await waitFor(() => expect(store.rows()[0]?.maySent).toBe(true));
    expect(screen.getByTestId("t-pending-row").textContent).toContain(chatWords.maySend);
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledTimes(1);

    bridgeMock.sendChatMessage.mockResolvedValueOnce({ message: message(row.id) });
    act(() => store.retry(row.id));
    await waitFor(() => expect(store.rows()).toEqual([]));
    expect(bridgeMock.sendChatMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        messageId: row.id,
        body,
        targetAgentId: "nova",
        agentModel: { tool: "claude", id: "opus" },
      }),
    );
    // The model picked at Send goes with every attempt.
    expect(bridgeMock.sendChatMessage.mock.calls.map(([payload]) => payload.agentModel)).toEqual([
      { tool: "claude", id: "opus" },
      { tool: "claude", id: "opus" },
    ]);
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
});
