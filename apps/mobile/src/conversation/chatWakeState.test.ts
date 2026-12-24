import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { deferred, testServer, type Answer } from "../server/testServer";
import { createChatWakes, type ChatWakes } from "./chatWakeState";

// The wakes of the conversations on screen: each wanted conversation reads its context, then one wait per workspace
// follows the account's wake changes from the earliest cursor read. Background, release, a sign-in change and stop
// abort what they started, and a late answer never lands.

const wake = (sequence: number, fields: Partial<PhoneChatWake> = {}): PhoneChatWake => ({
  wakeId: `wake-${String(sequence).padStart(32, "0")}`,
  messageId: "m-1",
  threadId: "thread-1",
  generation: 1,
  state: "waiting",
  winnerLabel: null,
  agentName: "Nova",
  canRetry: false,
  ...fields,
});

const stream = { kind: "stream", groupId: "g-1", groupKind: "group", canPost: true, canSend: true };
const thread = (threadId: string) => ({
  kind: "thread",
  threadId,
  groupKind: "group",
  nextBefore: null,
});
const context = (conversation: unknown, wakes: PhoneChatWake[], wakeCursor: string): Answer => ({
  status: 200,
  body: {
    ok: true,
    cursor: "0.1.1",
    result: { ok: true, conversation, mentions: [], wakes, wakeCursor },
  },
});
const changes = (body: Record<string, unknown>): Answer => ({
  status: 200,
  body: { ok: true, ...body },
});

const CONTEXT = "/sync/w1/ops/chatContext";
const waitPath = (since: string) => `/sync/w1/ops/wakeChanges?since=${since}&hold=1000`;
const STREAM = { kind: "stream", groupId: "g-1" } as const;
const THREAD = { kind: "thread", threadId: "thread-1" } as const;
const SHOWN = new Set(["thread-1"]);

/** A route that never answers. */
const never = () => new Promise<Answer>(() => undefined);

let stopping: ChatWakes | null = null;
afterEach(() => stopping?.stop());

function setup() {
  const server = testServer();
  const ending = new AbortController();
  let current = true;
  const client = createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: ending.signal,
  });
  const wakes = createChatWakes({ signIn: { client, isCurrent: () => current }, holdMs: 1000 });
  stopping = wakes;
  return {
    server,
    wakes,
    endSignIn() {
      current = false;
      ending.abort();
    },
    callsTo: (path: string) => server.calls.filter((call) => call.path === path),
  };
}

describe("createChatWakes", () => {
  it("reads a wanted stream's wakes, waits from its cursor, and reads it again when a shown thread changes", async () => {
    const { server, wakes, callsTo } = setup();
    const change = deferred<Answer>();
    server.on(
      "POST",
      CONTEXT,
      context(stream, [wake(1), wake(2, { agentName: "Nova" })], "7"),
      context(stream, [wake(1, { state: "claimed", winnerLabel: "Ice's Mac" })], "8"),
    );
    server.on("GET", waitPath("7"), () => change.promise);
    server.on("GET", waitPath("8"), never);
    wakes.want("w1", STREAM, SHOWN);
    await vi.waitFor(() => expect(callsTo(waitPath("7"))).toHaveLength(1));
    // Two wakes of one message with one name stay two.
    expect(wakes.view("w1", STREAM)?.byMessage.get("m-1")).toEqual([wake(1), wake(2)]);
    change.resolve(changes({ cursor: "8", threads: ["thread-1"] }));
    await vi.waitFor(() =>
      expect(wakes.view("w1", STREAM)?.byMessage.get("m-1")?.[0]?.state).toBe("claimed"),
    );
    await vi.waitFor(() => expect(callsTo(waitPath("8"))).toHaveLength(1));
    expect(callsTo(CONTEXT)).toHaveLength(2);
  });

  it("keeps the last wakes through a failed read, marked failed, until Try again reads them", async () => {
    const { server, wakes, callsTo } = setup();
    server.on(
      "POST",
      CONTEXT,
      context(thread("thread-1"), [wake(1)], "7"),
      { status: 503 },
      context(thread("thread-1"), [wake(1, { state: "unclaimed", canRetry: true })], "8"),
    );
    server.on("GET", waitPath("7"), changes({ cursor: "8", threads: ["thread-1"] }));
    server.on("GET", waitPath("8"), never);
    wakes.want("w1", THREAD, SHOWN);
    await vi.waitFor(() => expect(wakes.view("w1", THREAD)?.failed).toBe(true));
    expect(wakes.view("w1", THREAD)?.byMessage.get("m-1")).toEqual([wake(1)]);
    wakes.refresh("w1");
    await vi.waitFor(() => expect(wakes.view("w1", THREAD)?.failed).toBe(false));
    expect(wakes.view("w1", THREAD)?.byMessage.get("m-1")?.[0]?.state).toBe("unclaimed");
    expect(callsTo(CONTEXT)).toHaveLength(3);
  });

  it("drops a late answer once the sign-in ends", async () => {
    const { server, wakes, endSignIn, callsTo } = setup();
    const late = deferred<Answer>();
    server.on("POST", CONTEXT, () => late.promise);
    wakes.want("w1", THREAD, SHOWN);
    await vi.waitFor(() => expect(callsTo(CONTEXT)).toHaveLength(1));
    endSignIn();
    expect(callsTo(CONTEXT)[0]?.signal.aborted).toBe(true);
    late.resolve(context(thread("thread-1"), [wake(1)], "7"));
    await late.promise;
    expect(wakes.view("w1", THREAD)).toBeNull();
  });

  it("keeps each workspace's wait apart", async () => {
    const { server, wakes, callsTo } = setup();
    server.on("POST", CONTEXT, context(thread("thread-1"), [], "7"));
    server.on("POST", "/sync/w2/ops/chatContext", context(thread("thread-1"), [wake(1)], "4"));
    server.on("GET", waitPath("7"), never);
    server.on("GET", "/sync/w2/ops/wakeChanges?since=4&hold=1000", never);
    wakes.want("w1", THREAD, SHOWN);
    wakes.want("w2", THREAD, SHOWN);
    await vi.waitFor(() =>
      expect(callsTo("/sync/w2/ops/wakeChanges?since=4&hold=1000")).toHaveLength(1),
    );
    await vi.waitFor(() => expect(callsTo(waitPath("7"))).toHaveLength(1));
    expect(wakes.view("w1", THREAD)?.byMessage.size).toBe(0);
    expect(wakes.view("w2", THREAD)?.byMessage.get("m-1")).toEqual([wake(1)]);
  });
});
