import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { describe, expect, it, vi } from "vitest";
import {
  wake,
  thread,
  context as answer,
  CONTEXT,
  waitPath,
  THREAD,
  SHOWN,
  never,
  setup as launch,
} from "./testWakes";
import { deferred, type Answer } from "../server/testServer";
import type { RetryGate } from "./chatWakeState";

// Try again on a wake line: one request per press, its operation ID minted once and sent again for the same wake. The
// answer shows nothing of its own: the conversation's context is read again, and Try again waits for that read.

const SOURCE = wake(1, { state: "unclaimed", canRetry: true });
/** The next generation as the reread shows it. */
const NEXT = wake(2, { generation: 2, state: "waiting", canRetry: false });

const context = (wakes: PhoneChatWake[], cursor = "7") =>
  answer(thread(THREAD.threadId), wakes, cursor);
/** The route's generation: its computer's label is one the reread never shows. */
const RETRIED: Answer = {
  status: 200,
  body: {
    ok: true,
    cursor: "0.1.1",
    result: {
      ok: true,
      wake: {
        wakeId: NEXT.wakeId,
        workspaceId: "w1",
        messageId: "m-1",
        threadId: "thread-1",
        generation: 2,
        state: "claimed",
        prerequisiteMessageId: null,
        winnerLabel: "Reply Mac",
      },
    },
  },
};

const RETRY = "/sync/w1/ops/retryWake";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const GATE: RetryGate = { allowed: () => true, confirm: async () => true };

function setup(...answers: (Answer | (() => Promise<Answer>))[]) {
  const { server, wakes, callsTo } = launch();
  server.on("POST", CONTEXT, ...answers);
  for (const cursor of ["7", "8"]) server.on("GET", waitPath(cursor), never);
  const view = () => wakes.view("w1", THREAD);
  return {
    server,
    wakes,
    callsTo,
    /** Wants the thread, and waits for its first read. */
    async open() {
      wakes.want("w1", THREAD, SHOWN);
      await vi.waitFor(() => expect(view()).not.toBeNull());
    },
    lines: () => view()?.byMessage.get("m-1"),
    phase: () => wakes.retries("w1", THREAD).get(SOURCE.wakeId)?.phase,
  };
}

describe("Try again on a wake", () => {
  it("sends the operation ID and wake only, shows nothing of the answer, and reads the context again", async () => {
    const reread = deferred<Answer>();
    const { server, wakes, callsTo, open, lines, phase } = setup(
      context([SOURCE]),
      () => reread.promise,
    );
    server.on("POST", RETRY, RETRIED);
    await open();
    const done = wakes.retry("w1", THREAD, SOURCE, GATE);
    expect(phase()).toBe("sending");
    await done;
    await vi.waitFor(() => expect(callsTo(CONTEXT)).toHaveLength(2));
    expect(callsTo(RETRY)[0]?.body).toEqual({
      operationId: expect.stringMatching(UUID),
      wakeId: SOURCE.wakeId,
    });
    // Until the read lands, the line stays as read, busy.
    expect(lines()).toEqual([SOURCE]);
    expect(phase()).toBe("sending");
    reread.resolve(context([NEXT], "8"));
    await vi.waitFor(() => expect(lines()).toEqual([NEXT]));
    expect(wakes.retries("w1", THREAD).size).toBe(0);
    expect(JSON.stringify(lines())).not.toContain("Reply Mac");
    // Nothing went to the outbox, or anywhere else.
    expect(new Set(server.paths().map((path) => path.split("?")[0]))).toEqual(
      new Set(["POST /sync/w1/ops/chatContext", "GET /sync/w1/ops/wakeChanges", `POST ${RETRY}`]),
    );
  });

  it("sends one request for a double tap, and the same ID and wake after a lost answer", async () => {
    const { server, wakes, callsTo, open, phase } = setup(context([SOURCE]));
    server.on("POST", RETRY, "offline", RETRIED);
    await open();
    const done = wakes.retry("w1", THREAD, SOURCE, GATE);
    await wakes.retry("w1", THREAD, SOURCE, GATE);
    await done;
    expect(callsTo(RETRY)).toHaveLength(1);
    await vi.waitFor(() => expect(phase()).toBe("failed"));
    await wakes.retry("w1", THREAD, SOURCE, GATE);
    expect(callsTo(RETRY)).toHaveLength(2);
    expect(callsTo(RETRY)[1]?.body).toEqual(callsTo(RETRY)[0]?.body);
  });
});
