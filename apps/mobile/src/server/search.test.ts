import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServerClient } from "./client";
import { deriveSearchUiState, searchWorkspace } from "./search";
import { testServer, type Answer } from "./testServer";

// A large home's first search waits while the server gets its copy ready.

const PATH = "/sync/trip/ops/searchWorkspace?preparing=1";
const preparing: Answer = { status: 200, body: { ok: true, preparing: true } };
const busy: Answer = { status: 503, body: { ok: false, code: "server_busy" } };
const results = [{ path: "docs/plan.md", title: "Plan", snippet: "Alfama" }];
const ready = { ok: true, results, indexBuilding: false, truncated: false, complete: true };
const found: Answer = { status: 200, body: { ok: true, result: ready, cursor: "0.1.1" } };
const answer = { results, indexBuilding: false, truncated: false, complete: true };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function search(...answers: Answer[]) {
  const server = testServer();
  server.on("POST", PATH, ...answers);
  const client = createServerClient({
    origin: server.origin,
    token: "token",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
  const wait = { answers: 0 };
  const stop = new AbortController();
  const waiting = vi.fn();
  const run = () => {
    const asked = searchWorkspace(client, "trip", "plan", stop.signal, wait, waiting);
    asked.catch(() => undefined);
    return asked;
  };
  return { server, client, wait, stop, waiting, run };
}

it("keeps asking while the server gets the home ready, then answers by itself", async () => {
  const s = search(preparing, preparing, found);
  const asked = s.run();
  await vi.advanceTimersByTimeAsync(0);
  expect(s.waiting).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await asked).toEqual(answer);
  expect(s.server.calls).toHaveLength(3);
  expect(s.server.calls[0]!.body).toEqual({ query: "plan", limit: 20 });
  expect(s.wait.answers).toBe(0);
});

it("never takes the server's own wait for a slow connection", async () => {
  const s = search();
  s.server.on("POST", PATH, async () => {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return preparing;
  });
  s.run();
  await vi.advanceTimersByTimeAsync(5_500);
  expect(s.waiting).toHaveBeenCalledTimes(1);
  expect(s.client.slowLink?.()).toBe(false);
  s.stop.abort();
});

it("survives a lost network or one busy answer while it waits, but not two, and never retries a search that wasn't waiting", async () => {
  const lost = search(preparing, "offline", "offline", "offline", found);
  const asked = lost.run();
  await vi.advanceTimersByTimeAsync(7_000);
  expect(await asked).toEqual(answer);

  const twice = search(preparing, busy, busy, found);
  const failed = twice.run();
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(failed).rejects.toMatchObject({ problem: "server-busy" });
  expect(twice.wait.answers).toBe(0);

  const plain = search(busy, found);
  await expect(plain.run()).rejects.toMatchObject({ problem: "server-busy" });
  expect(plain.server.calls).toHaveLength(1);
});

it("stops asking when the search closes, and gives up after 150 answers across queries", async () => {
  const closed = search(preparing);
  const asked = closed.run();
  await vi.advanceTimersByTimeAsync(0);
  closed.stop.abort();
  await expect(asked).rejects.toMatchObject({ problem: "cancelled" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(closed.server.calls).toHaveLength(1);
  expect(closed.wait.answers, "the next query carries the wait on").toBe(1);

  const long = search(preparing);
  long.wait.answers = 140;
  const last = long.run();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await last).toBe("unprepared");
  expect(long.wait.answers).toBe(0);
});

it("shows the wait instead of a spinner or a failure, and an old answer over neither", () => {
  const input = {
    workspaceId: "trip",
    query: "plan",
    loading: true,
    matched: null,
    problem: null,
  } as const;
  expect(deriveSearchUiState({ ...input, preparing: null })).toEqual({ kind: "loading" });
  expect(deriveSearchUiState({ ...input, preparing: "waiting" })).toEqual({ kind: "preparing" });
  expect(deriveSearchUiState({ ...input, loading: false, preparing: "gave-up" })).toEqual({
    kind: "unprepared",
  });
  expect(
    deriveSearchUiState({
      ...input,
      matched: { workspaceId: "trip", query: "plan", answer },
      preparing: "waiting",
    }),
  ).toEqual({ kind: "preparing" });
});
