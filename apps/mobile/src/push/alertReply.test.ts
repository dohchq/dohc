import { chatWords } from "@dohc/interface-words/notices";
import { describe, expect, it, vi } from "vitest";
import type { NotSentAlert } from "../../modules/alert-reply";
import type { AccountState, SignIn } from "../server/account";
import { createServerClient } from "../server/client";
import { createOutbox } from "../server/outbox";
import { keptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import { sendAlertReply } from "./alertReply";

const DATA = {
  generation: 4,
  workspaceId: "w1",
  threadId: "t1",
  messageId: "q1",
  deliveryId: "delivery-1",
};
const NOT_SENT = {
  title: chatWords.replyNotSent,
  body: "Tuesday",
  data: { ...DATA, reply: "Tuesday" },
};
const answered = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, cursor: "0.1.1", result },
});
const message = (id: string, extra: object = {}) => ({
  id,
  threadId: "t1",
  authorKind: "agent",
  authorDisplayName: "Nova",
  body: "Tuesday or Friday?",
  createdAtMs: 5,
  attachments: [],
  needsDecision: true,
  decisionState: "open",
  ...extra,
});
const thread = (...messages: unknown[]) =>
  answered({
    ok: true,
    thread: { id: "t1", title: "Trip", createdAtMs: 1, updatedAtMs: 1 },
    messages,
  });
const chats = answered({
  ok: true,
  groups: [{ id: "c1", name: "Trip", slug: "trip", kind: "group", threadCount: 0, threads: [] }],
});
const workspaces = (showOnPhone = true): Answer => ({
  status: 200,
  body: { ok: true, workspaces: [{ workspaceId: "w1", name: "Trip", canOpen: true, showOnPhone }] },
});
const saved = answered({ ok: true, state: "saved", threadId: "t1", messageId: "m1" });

async function phone(leftMs = 27_000) {
  const server = testServer();
  server.on("GET", "/sync/account/workspaces", workspaces());
  server.on("POST", "/sync/w1/ops/chat", thread(message("q1")));
  server.on("POST", "/sync/w1/ops/groupsFull", chats);
  server.on("POST", "/sync/w1/ops/reply", saved);
  const client = createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
  const signIn = {
    origin: server.origin,
    userId: "u-1",
    client,
    isCurrent: () => true,
  } as SignIn;
  const outbox = createOutbox({ store: keptDisk().launch(), sleep: () => new Promise(() => {}) });
  const state: AccountState = { status: "signed-in", signIn };
  outbox.follow({ state: () => state, subscribe: () => () => undefined });
  await vi.waitFor(() => expect(outbox.state().status).toBe("ready"));
  const until = Date.now() + leftMs;
  const finished: (NotSentAlert | null)[] = [];
  const native = {
    remaining: () => (finished.length > 0 ? 0 : Math.max(0, until - Date.now())),
    finish: async (_: string, instead: NotSentAlert | null) => void finished.push(instead),
  };
  return {
    server,
    outbox,
    finished,
    writes: () => server.calls.filter((call) => call.path === "/sync/w1/ops/reply"),
    send: (options: { data?: object; generation?: number; again?: true } = {}) =>
      sendAlertReply({
        signIn,
        outbox,
        native: options.again ? { ...native, remaining: () => 27_000 } : native,
        generation: async () => options.generation ?? 4,
        identifier: "push-1",
        data: options.data ?? DATA,
        body: "Tuesday",
      }),
  };
}

describe("a reply typed in a question's alert", () => {
  it("goes once as the exact question's answer, however often iOS delivers it", async () => {
    const f = await phone();
    f.server.on(
      "POST",
      "/sync/w1/ops/chat",
      thread(
        message("first", { needsDecision: false, decisionState: undefined }),
        message("q1", { parentMessageId: "first" }),
      ),
    );
    await Promise.all([f.send(), f.send({ again: true })]);
    await f.send({ again: true });
    expect(f.finished).toEqual([null, null, null]);
    expect(f.writes().map((call) => call.body)).toEqual([
      {
        operationId: "alert-reply-delivery-1",
        threadId: "t1",
        parentMessageId: "first",
        body: "Tuesday",
        resolves: { messageId: "q1" },
      },
    ]);
  });

  it.each<[string, (f: Awaited<ReturnType<typeof phone>>) => Parameters<typeof f.send>[0] | void]>([
    [
      "answered",
      (f) =>
        f.server.on(
          "POST",
          "/sync/w1/ops/chat",
          thread(message("q1", { decisionState: "resolved" })),
        ),
    ],
    [
      "a poll",
      (f) =>
        f.server.on(
          "POST",
          "/sync/w1/ops/chat",
          thread(message("q1", { options: ["Tue", "Fri"] })),
        ),
    ],
    [
      "a person's",
      (f) =>
        f.server.on("POST", "/sync/w1/ops/chat", thread(message("q1", { authorKind: "human" }))),
    ],
    ["gone", (f) => f.server.on("POST", "/sync/w1/ops/chat", thread(message("q2")))],
    [
      "in a workspace this phone no longer shows",
      (f) => f.server.on("GET", "/sync/account/workspaces", workspaces(false)),
    ],
    ["from an earlier sign-in's alerts", () => ({ generation: 5 })],
    ["unreadable", (f) => f.server.on("POST", "/sync/w1/ops/chat", "offline")],
    ["not named by the alert", () => ({ data: { ...DATA, deliveryId: undefined } })],
  ])("isn't sent when the question is %s, and the alert gives it back", async (_, change) => {
    const f = await phone();
    const options = change(f) ?? {};
    await f.send(options);
    expect(f.writes()).toEqual([]);
    expect(f.outbox.state().records).toEqual([]);
    expect(f.finished).toEqual([
      { ...NOT_SENT, data: { ...(options.data ?? DATA), reply: "Tuesday" } },
    ]);
  });

  it("is never kept for sending once its alert is about to say it wasn't", async () => {
    const f = await phone(3_100);
    const late = deferred<Answer>();
    f.server.on("POST", "/sync/w1/ops/chat", () => late.promise);
    await f.send();
    expect(f.finished).toEqual([NOT_SENT]);
    late.resolve(thread(message("q1")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.outbox.state().records).toEqual([]);

    const suspended = await phone(2_000);
    await suspended.send();
    expect(suspended.finished).toEqual([]);
    expect(suspended.server.calls).toEqual([]);
  });

  it("stays in the outbox, and says so, when the server doesn't take it in time", async () => {
    const f = await phone(3_300);
    f.server.on("POST", "/sync/w1/ops/reply", "offline");
    await f.send();
    expect(f.finished).toEqual([{ title: chatWords.replyWaiting, body: "Tuesday", data: DATA }]);
    expect(f.outbox.state().records).toMatchObject([
      { operationId: "alert-reply-delivery-1", stage: "sending" },
    ]);
  });
});
