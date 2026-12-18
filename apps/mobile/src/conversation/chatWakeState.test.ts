import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerClient } from "../server/client";
import { deferred, testServer, type Answer } from "../server/testServer";
import { createChatWakes, wakeLine, type ChatWakes } from "./chatWakeState";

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

/** A route that never answers until its request aborts. */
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
    client,
    wakes,
    endSignIn() {
      current = false;
      ending.abort();
    },
    callsTo: (path: string) => server.calls.filter((call) => call.path === path),
  };
}

describe("createChatWakes", () => {
  it("hides previous agent choices during refresh, pause and re-entry without losing wake history", async () => {
    const { server, wakes } = setup();
    const runner = { kind: "agent", handle: "nova", label: "Nova", computers: ["Studio"] };
    const roster: Answer = {
      status: 200,
      body: {
        ok: true,
        cursor: "0.1.1",
        result: {
          ok: true,
          conversation: stream,
          mentions: [runner],
          wakes: [wake(1)],
          wakeCursor: "7",
        },
      },
    };
    const fresh = deferred<Answer>();
    server.on("POST", CONTEXT, roster, () => fresh.promise, roster, context(stream, [], "8"));
    server.on("GET", waitPath("7"), never);
    server.on("GET", waitPath("8"), never);
    const leave = wakes.want("w1", STREAM, SHOWN);
    const view = () => wakes.view("w1", STREAM);
    await vi.waitFor(() => expect(view()?.mentions).toEqual([runner]));
    wakes.refresh("w1");
    expect(view()?.stale).toBe(true);
    expect(view()?.byMessage.get("m-1")).toEqual([wake(1)]);
    fresh.resolve(roster);
    await vi.waitFor(() => expect(view()?.stale).toBeUndefined());
    expect(view()).toMatchObject({ failed: false, mentions: [runner] });
    wakes.pause();
    expect(view()?.stale).toBe(true);
    wakes.resume();
    await vi.waitFor(() => expect(view()?.stale).toBeUndefined());
    leave();
    wakes.want("w1", STREAM, SHOWN);
    expect(view()?.stale).toBe(true);
    await vi.waitFor(() => expect(view()?.mentions).toEqual([]));
    expect(view()?.stale).toBeUndefined();
  });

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

  it("aborts in the background, drops the late answer, and reads again on return", async () => {
    const { server, wakes, callsTo } = setup();
    const first = deferred<Answer>();
    server.on("POST", CONTEXT, () => first.promise, context(thread("thread-1"), [wake(2)], "8"));
    server.on("GET", waitPath("8"), never);
    wakes.want("w1", THREAD, SHOWN);
    await vi.waitFor(() => expect(callsTo(CONTEXT)).toHaveLength(1));
    wakes.pause();
    expect(callsTo(CONTEXT)[0]?.signal.aborted).toBe(true);
    first.resolve(context(thread("thread-1"), [wake(1)], "7"));
    wakes.resume();
    await vi.waitFor(() =>
      expect(wakes.view("w1", THREAD)?.byMessage.get("m-1")).toEqual([wake(2)]),
    );
    expect(callsTo(waitPath("7"))).toHaveLength(0);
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

describe("wakeLine", () => {
  it.each<[string, Partial<PhoneChatWake>, string, string | null]>([
    ["waiting", { state: "waiting" }, "Nova is waiting for a computer", null],
    [
      "claimed",
      { state: "claimed", winnerLabel: "Ice's Mac" },
      "Nova is starting on Ice's Mac",
      null,
    ],
    ["claimed with no computer", { state: "claimed" }, "Nova is starting on a computer", null],
    ["unclaimed", { state: "unclaimed", canRetry: true }, "Nova didn't start", null],
    [
      "unclaimed with no other computer",
      { state: "unclaimed" },
      "Nova didn't start",
      "No other computer can run this agent.",
    ],
    [
      "unconfirmed",
      { state: "unconfirmed", winnerLabel: "Studio Mac", canRetry: true },
      "Nova isn't confirmed on Studio Mac. It may have started.",
      null,
    ],
    [
      "unconfirmed with no computer or name",
      { state: "unconfirmed", agentName: null },
      "An agent isn't confirmed on a computer. It may have started.",
      "No other computer can run this agent.",
    ],
    ["an agent with no name", { agentName: null }, "An agent is waiting for a computer", null],
  ])("says %s", (_case, fields, text, note) => {
    expect(wakeLine(wake(1, fields))).toMatchObject({ text, note });
  });
});
