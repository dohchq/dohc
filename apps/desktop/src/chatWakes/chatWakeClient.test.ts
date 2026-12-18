import { describe, expect, it } from "vitest";
import { CHAT_WAKE_MUTATION_MS, ChatWakeAnswerError, createChatWakeClient } from "./chatWakeClient";

const WAKE = `wake-${"a".repeat(32)}`;
const view = {
  wakeId: WAKE,
  workspaceId: "ws",
  messageId: "m1",
  threadId: "t1",
  generation: 1,
  state: "claimed",
  prerequisiteMessageId: null,
  winnerLabel: "Mac",
};
const waiting = {
  ...view,
  state: "waiting",
  winnerLabel: null,
  candidate: { installId: "mac", agentId: "default", label: "Mac", matched: { handle: "claude" } },
};

type Sent = { url: string; init: RequestInit };

function world(...answers: Array<{ status?: number; body: unknown } | "hang">) {
  const sent: Sent[] = [];
  const deadlines: number[] = [];
  const timeouts: AbortController[] = [];
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    sent.push({ url: String(input), init });
    const answer = answers.shift();
    if (answer === undefined || answer === "hang") {
      return await new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }
    return new Response(
      typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body),
      { status: answer.status ?? 200 },
    );
  };
  const client = createChatWakeClient({
    relay: { baseUrl: "https://relay.test/", token: "secret", fetch },
    timeout: (ms) => {
      deadlines.push(ms);
      const controller = new AbortController();
      timeouts.push(controller);
      return controller.signal;
    },
  });
  return { client, sent, deadlines, timeouts, signal: new AbortController().signal };
}

describe("the chat wake client", () => {
  it.each<[string, unknown]>([
    ["an extra field", { ok: true, cursor: "1", wakes: [], more: true }],
    ["a cursor that isn't a sequence", { ok: true, cursor: "01", wakes: [] }],
    [
      "a row that isn't waiting",
      { ok: true, cursor: "1", wakes: [{ ...waiting, state: "claimed" }] },
    ],
    [
      "another computer's candidate",
      {
        ok: true,
        cursor: "1",
        wakes: [{ ...waiting, candidate: { ...waiting.candidate, installId: "pc" } }],
      },
    ],
    [
      "a personal agent",
      {
        ok: true,
        cursor: "1",
        wakes: [{ ...waiting, candidate: { ...waiting.candidate, agentId: "p-ana" } }],
      },
    ],
    ["a malformed wake ID", { ok: true, cursor: "1", wakes: [{ ...waiting, wakeId: "wake-1" }] }],
    ["text that isn't JSON", "{"],
  ])("refuses a page with %s", async (_name, body) => {
    const w = world({ body });
    await expect(
      w.client.waitWakes({ installId: "mac", since: 0, holdMs: 0 }, w.signal),
    ).rejects.toBeInstanceOf(ChatWakeAnswerError);
  });

  it("claims with exactly the install ID and a short deadline", async () => {
    const w = world({ body: { ok: true, won: true, wake: view } });
    expect(await w.client.claimWake(WAKE, "mac", w.signal)).toEqual({ won: true, wake: view });
    expect(w.sent[0]!.url).toBe(`https://relay.test/sync/wakes/${WAKE}/claim`);
    expect(w.sent[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(w.sent[0]!.init.body))).toEqual({ installId: "mac" });
    expect(w.deadlines).toEqual([CHAT_WAKE_MUTATION_MS]);
  });

  it("confirms only an answer about the wake it named", async () => {
    const queued = { ...view, state: "queued" };
    const w = world(
      { body: { ok: true, wake: queued } },
      { body: { ok: true, wake: { ...queued, wakeId: `wake-${"b".repeat(32)}` } } },
    );
    expect(await w.client.confirmQueued(WAKE, "mac", w.signal)).toEqual(queued);
    await expect(w.client.confirmQueued(WAKE, "mac", w.signal)).rejects.toBeInstanceOf(
      ChatWakeAnswerError,
    );
    expect(w.sent[0]!.url).toBe(`https://relay.test/sync/wakes/${WAKE}/queued`);
  });
});
