import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import { createServerClient } from "../server/client";
import { testServer, type Answer } from "../server/testServer";
import { createChatWakes, type ChatWakes } from "./chatWakeState";

// Which agents run in a workspace, on the one wait its conversations' wakes also use.

const digest = (letter: string) => letter.repeat(32);
const run = (runId: string, leaseMs = 30_000): PhoneAgentRun => ({
  runId,
  threadId: "thread-1",
  messageId: "m-1",
  agentId: "nova",
  agentName: "Nova",
  leaseMs,
});

interface Wait {
  readonly query: Record<string, string>;
  readonly open: () => boolean;
  answer(body: Record<string, unknown>, status?: number): Promise<void>;
}

const settle = () => vi.advanceTimersByTimeAsync(0);
let stopping: ChatWakes | null = null;
beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => {
  stopping?.stop();
  vi.useRealTimers();
});

function setup() {
  const server = testServer();
  const waits: Wait[] = [];
  const client = createServerClient({
    origin: server.origin,
    token: "tok",
    signal: new AbortController().signal,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/ops/wakeChanges")) return server.fetch(input, init);
      return await new Promise<Response>((resolve, reject) => {
        let open = true;
        init?.signal?.addEventListener("abort", () => {
          open = false;
          reject(init.signal!.reason);
        });
        waits.push({
          query: Object.fromEntries(url.searchParams),
          open: () => open,
          async answer(body, status = 200) {
            open = false;
            resolve(
              new Response(JSON.stringify(status === 200 ? { ok: true, ...body } : body), {
                status,
                headers: { "content-type": "application/json" },
              }),
            );
            await settle();
          },
        });
      });
    },
  });
  const wakes = createChatWakes({ signIn: { client, isCurrent: () => true }, holdMs: 25_000 });
  stopping = wakes;
  return {
    server,
    wakes,
    waits,
    ids: () => wakes.runs("w1").map((each) => each.runId),
    open: () => waits.filter((wait) => wait.open()).length,
  };
}

const answered = (cursor: string, letter: string, ...active: PhoneAgentRun[]) => ({
  cursor,
  threads: [],
  runs: { digest: digest(letter), active },
});

it("asks for runs from the head, goes on from the last answer, and asks again before a lease ends", async () => {
  const { wakes, waits, ids, open } = setup();
  wakes.wantRuns("w1");
  await settle();
  expect(waits[0]!.query).toEqual({ hold: "25000", runs: "" });
  await waits[0]!.answer(answered("7", "a"));
  expect([ids(), waits[1]!.query]).toEqual([[], { since: "7", hold: "25000", runs: digest("a") }]);
  await waits[1]!.answer(answered("7", "b", run("r-1", 22_000)));
  expect([ids(), waits[2]!.query.hold]).toEqual([["r-1"], "17000"]);

  // Renewed, it stays past its first lease, as the same object.
  const shown = wakes.runs("w1");
  await vi.advanceTimersByTimeAsync(17_000);
  await waits[2]!.answer(answered("7", "b", run("r-1", 25_000)));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(wakes.runs("w1")).toBe(shown);
  expect(open()).toBe(1);
});

it("lets a run go when its lease ends offline, and hears of it again from the start", async () => {
  const { wakes, waits, ids } = setup();
  wakes.wantRuns("w1");
  await settle();
  await waits[0]!.answer(answered("7", "b", run("r-1", 10_000)));
  await waits[1]!.answer({ ok: false, error: "busy", code: "server_busy" }, 503);
  expect(ids(), "a failed wait says nothing of the run").toEqual(["r-1"]);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(ids()).toEqual(["r-1"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(ids()).toEqual([]);
  const failed = waits.length;
  for (const wait of waits.filter((each) => each.open()))
    await wait.answer({ ok: false, error: "busy", code: "server_busy" }, 503);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(waits.length).toBeGreaterThan(failed);
  expect(waits.at(-1)!.query.runs, "not the digest of what it let go").toBe("");
  await waits.at(-1)!.answer(answered("7", "b", run("r-1")));
  expect(ids()).toEqual(["r-1"]);
});

it("stops asking a server older than runs, whichever way that server answers", async () => {
  const alone = setup();
  alone.wakes.wantRuns("w1");
  await settle();
  await alone.waits[0]!.answer({ ok: false, error: "since", code: "invalid_request" }, 400);
  await vi.advanceTimersByTimeAsync(120_000);
  expect([alone.waits.length, alone.ids()]).toEqual([1, []]);
  alone.wakes.stop();

  // Beside a conversation it ignores `runs`, and the conversation's wait goes on without it.
  const beside = setup();
  const context: Answer = {
    status: 200,
    body: {
      ok: true,
      cursor: "0.1.1",
      result: {
        ok: true,
        conversation: {
          kind: "stream",
          groupId: "g-1",
          groupKind: "group",
          canPost: true,
          canSend: true,
        },
        mentions: [],
        wakes: [],
        wakeCursor: "5",
      },
    },
  };
  beside.server.on("POST", "/sync/w1/ops/chatContext", context);
  const leave = beside.wakes.want("w1", { kind: "stream", groupId: "g-1" }, new Set(["thread-1"]));
  await settle();
  await vi.waitFor(() => expect(beside.waits).toHaveLength(1));
  expect(beside.waits[0]!.query).toEqual({ since: "5", hold: "25000" });
  beside.wakes.wantRuns("w1");
  await settle();
  expect(beside.open(), "never a second wait").toBe(1);
  expect(beside.waits.at(-1)!.query).toEqual({ since: "5", hold: "25000", runs: "" });
  await beside.waits.at(-1)!.answer({ cursor: "5", threads: [] });
  expect(beside.waits.at(-1)!.query).toEqual({ since: "5", hold: "25000" });
  expect(beside.open()).toBe(1);
  leave();
  expect(beside.open(), "nobody wants a wait that server can't use").toBe(0);
});

it("forgets runs in the background and once no screen wants them, but not between two screens", async () => {
  const { wakes, waits, ids, open } = setup();
  const leaveCanvas = wakes.wantRuns("w1");
  await settle();
  await waits[0]!.answer(answered("7", "b", run("r-1")));
  leaveCanvas();
  await vi.advanceTimersByTimeAsync(500);
  const leaveChats = wakes.wantRuns("w1");
  await vi.advanceTimersByTimeAsync(5_000);
  expect([ids(), open(), waits.length]).toEqual([["r-1"], 1, 3]);

  wakes.pause();
  expect([ids(), open()]).toEqual([[], 0]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(open()).toBe(0);
  wakes.resume();
  await settle();
  expect([open(), waits.at(-1)!.query]).toEqual([1, { hold: "25000", runs: "" }]);
  await waits.at(-1)!.answer(answered("7", "b", run("r-1")));

  leaveChats();
  expect([ids(), open()], "the wait goes at once, for another workspace's").toEqual([["r-1"], 0]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect([ids(), open()]).toEqual([[], 0]);
});

it("forgets at once a screen left in the background, and asks nothing for it on return", async () => {
  const { wakes, waits, open } = setup();
  const leave = wakes.wantRuns("w1");
  await settle();
  wakes.pause();
  leave();
  wakes.resume();
  await vi.advanceTimersByTimeAsync(5_000);
  expect([waits.length, open()]).toEqual([1, 0]);
});

it("counts a lease from the earliest the server can have answered, on a clock nobody can set", async () => {
  const { wakes, waits, ids } = setup();
  wakes.wantRuns("w1");
  await settle();
  await vi.advanceTimersByTimeAsync(12_000);
  await waits[0]!.answer(answered("7", "b", run("r-1", 10_000)));
  expect(ids(), "it may have ended on the way").toEqual([]);
  expect(waits[1]!.query.runs, "so it asks again at once").toBe("");
  await waits[1]!.answer(answered("7", "b", run("r-1", 10_000)));
  expect(ids()).toEqual(["r-1"]);
  vi.setSystemTime(Date.now() - 60 * 60 * 1000);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(ids()).toEqual(["r-1"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(ids()).toEqual([]);
});

it("knows what runs only once the server says, and gives up on one without this read", async () => {
  const { wakes, waits } = setup();
  wakes.wantRuns("w1");
  await settle();
  expect(wakes.runsKnown("w1")).toBe(false);
  await waits[0]!.answer(answered("7", "a"));
  expect(wakes.runsKnown("w1")).toBe(true);
  wakes.pause();
  expect(wakes.runsKnown("w1")).toBe(false);
  wakes.stop();

  const older = setup();
  older.wakes.wantRuns("w1");
  await settle();
  await older.waits[0]!.answer({ ok: false, error: "not found", code: "not_found" }, 404);
  await vi.advanceTimersByTimeAsync(120_000);
  expect([older.waits.length, older.wakes.runsKnown("w1")]).toEqual([1, true]);
});

it("counts a wait a wake change ended early from when it was sent, though the runs are the same", async () => {
  const { wakes, waits, ids } = setup();
  wakes.wantRuns("w1");
  await settle();
  await waits[0]!.answer(answered("7", "b", run("r-1", 30_000)));
  expect(waits[1]!.query.hold).toBe("25000");
  // The server answered after a second, with 20 s left, and the answer took 22 s to come.
  await vi.advanceTimersByTimeAsync(23_000);
  await waits[1]!.answer({ ...answered("8", "b", run("r-1", 20_000)), threads: ["thread-9"] });
  expect(ids(), "its first lease still holds").toEqual(["r-1"]);
  await vi.advanceTimersByTimeAsync(6_999);
  expect(ids()).toEqual(["r-1"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(ids()).toEqual([]);
});

it("keeps a run whose lease already proved longer when another run's end answers a wait", async () => {
  const { wakes, waits, ids } = setup();
  wakes.wantRuns("w1");
  await settle();
  await waits[0]!.answer(answered("7", "b", run("r-1"), run("r-2")));
  await vi.advanceTimersByTimeAsync(24_000);
  await waits[1]!.answer(answered("7", "c", run("r-1", 21_000)));
  expect(ids()).toEqual(["r-1"]);
});

it("says nothing is known, once, of an answer whose runs may have lapsed on the way", async () => {
  const { wakes, waits, ids } = setup();
  wakes.wantRuns("w1");
  await settle();
  const told: [boolean, number, number][] = [];
  wakes.subscribe(() =>
    told.push([wakes.runsKnown("w1"), ids().length, wakes.runsHeard("w1").length]),
  );
  await vi.advanceTimersByTimeAsync(12_000);
  await waits[0]!.answer(answered("7", "b", run("r-1", 10_000)));
  expect(told).toEqual([[false, 0, 1]]);
  await waits[1]!.answer(answered("7", "b", run("r-1", 10_000)));
  expect(told, "known and shown together").toEqual([
    [false, 0, 1],
    [true, 1, 1],
  ]);
});
