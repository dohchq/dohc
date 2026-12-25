import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Answer } from "../server/testServer";
import { answer, facts, liveServer, OPEN, pageSide, ready } from "./liveFixtures";
import { createPageLive } from "./pageLive";
import { createPageReconnect, SHORT_CONNECTIONS, STEADY_MS } from "./usePageReconnect";

// The rule for asking again, over the real session and a server the test scripts.

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const failed = (status: number): Answer => ({ status, body: { ok: false } });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A page in front that has asked to open. */
async function opening(...answers: Answer[]) {
  const t = liveServer(...answers);
  const live = createPageLive({
    client: t.client,
    workspaceId: "ws-1",
    accountId: "user-1",
    path: "plan.md",
    post: () => undefined,
  });
  const reconnect = createPageReconnect(live);
  const fromPage = pageSide(live);
  /** The next connection opens, and its page is live. */
  const open = (pendingUpdates = 0) => {
    t.latest().open();
    fromPage(t.sockets.length)({ type: "state", facts: facts("live", pendingUpdates) });
  };
  const end = reconnect.start();
  reconnect.front(true);
  live.start();
  await wait(0);
  const asks = () => t.server.paths().filter((path) => path === OPEN).length;
  expect(asks()).toBe(1);
  return { ...t, live, reconnect, end, asks, open, drop: () => t.latest().close() };
}

/** A page in front that was live for a minute. */
async function steady(...later: Answer[]) {
  const t = await opening(ready(), ...later);
  t.open();
  await wait(60_000);
  return t;
}

/** Every later connection goes live and closes `after` ms on, `pending` edits unconfirmed, for ten minutes. */
async function closing(t: Awaited<ReturnType<typeof steady>>, after: number, pending = 0) {
  let seen = t.sockets.length;
  for (let ms = 0; ms < 10 * 60_000; ms += 250) {
    await wait(250);
    if (t.sockets.length === seen) continue;
    seen = t.sockets.length;
    t.open(pending);
    await wait(after);
    t.latest().close();
  }
}

describe("a page that lost its connection", () => {
  it("waits longer after each failure, and connects once the server is ready", async () => {
    const t = await steady(...Array<Answer>(5).fill(failed(503)), ready());
    t.drop();
    for (const [index, seconds] of [1, 2, 4, 8, 16, 30].entries()) {
      await wait(seconds * 1_000 - 1);
      expect(t.asks()).toBe(index + 1);
      await wait(1);
      expect(t.asks()).toBe(index + 2);
    }
    t.latest().open();
    expect(t.live.state().phase).toBe("open");
    expect(t.asks()).toBe(7);
  });

  it("asks at most every 30 s of a server that stays busy", async () => {
    const t = await steady(failed(503));
    t.drop();
    await wait(10 * 60_000);
    expect(t.live.state()).toMatchObject({ phase: "lost", reason: "server-busy" });
    expect(t.asks()).toBeLessThanOrEqual(25);
  });

  it.each([
    [404, "not-found"],
    [403, "refused"],
  ])("does not repeat a %i", async (status, reason) => {
    const t = await steady(failed(status));
    t.drop();
    await wait(10 * 60_000);
    expect(t.live.state()).toMatchObject({ phase: "lost", reason });
    expect(t.asks()).toBe(2);
  });

  it("does not reopen a page the session refused", async () => {
    const t = await steady(ready());
    t.latest().onmessage?.({ data: "not bytes" });
    expect(t.live.state().phase).toBe("refused");
    await wait(10 * 60_000);
    expect(t.asks()).toBe(1);
  });

  // A server over its open-page limit accepts each connection and closes it with 4409, which reads as a drop.
  it.each([
    ["at once", 0, 0],
    ["just short of steady", STEADY_MS - 1, 0],
    ["later but never confirms an edit", 2 * STEADY_MS, 1],
  ])(
    "stops when each connection closes %s, and then connects once for each tap or return",
    async (_when, after, pending) => {
      const t = await steady(ready());
      t.drop();
      await closing(t, after, pending);
      expect(t.live.state()).toMatchObject({ phase: "lost", reason: "connection" });
      expect(t.asks()).toBe(1 + SHORT_CONNECTIONS);

      // The server answering again doesn't lift the stop.
      t.reconnect.answering();
      await wait(60_000);
      expect(t.asks()).toBe(1 + SHORT_CONNECTIONS);

      t.reconnect.tryAgain();
      expect(t.asks()).toBe(2 + SHORT_CONNECTIONS);
      await closing(t, after, pending);
      expect(t.asks()).toBe(2 + SHORT_CONNECTIONS);

      t.reconnect.front(false);
      t.reconnect.front(true);
      await closing(t, after, pending);
      expect(t.asks()).toBe(3 + SHORT_CONNECTIONS);
    },
  );

  it("starts over after a steady connection", async () => {
    const t = await steady(ready());
    t.drop();
    for (let drops = 0; drops < 2 * SHORT_CONNECTIONS; drops++) {
      await wait(1_000);
      expect(t.asks()).toBe(drops + 2);
      t.open();
      await wait(STEADY_MS);
      t.drop();
    }
  });

  it("asks nothing once its screen ends", async () => {
    const t = await steady(ready());
    t.drop();
    t.end();
    await wait(60_000);
    expect(t.asks()).toBe(1);
  });

  it("counts a connection whose page never went live as short", async () => {
    const t = await steady(ready());
    t.drop();
    for (let ms = 0, seen = 1; ms < 5 * 60_000; ms += 1_000) {
      await wait(1_000);
      if (t.sockets.length === seen) continue;
      seen = t.sockets.length;
      t.latest().open();
      await wait(2 * STEADY_MS);
      t.drop();
    }
    expect(t.asks()).toBe(1 + SHORT_CONNECTIONS);
  });

  const preparing = answer({ status: "preparing" });
  it("gives up its own try when the page is hidden, and tries again on return", async () => {
    const t = await steady(preparing);
    t.drop();
    await wait(5_000);
    const asked = t.asks();
    expect(asked).toBeGreaterThan(2);
    t.reconnect.front(false);
    await wait(10 * 60_000);
    expect(t.asks()).toBe(asked);
    expect(t.live.state()).toMatchObject({ phase: "lost", reason: "connection" });
    t.reconnect.front(true);
    await wait(1_000);
    expect(t.asks()).toBe(asked + 1);
  });

  it("lets the first open go on while hidden", async () => {
    const t = await opening(preparing);
    t.reconnect.front(false);
    await wait(60_000);
    expect(t.asks()).toBeGreaterThan(5);
    t.end();
    await t.live.end();
  });

  it("lets a tapped Try again go on while hidden, also one tapped during its own try", async () => {
    for (const before of [0, 1_000]) {
      const t = await steady(preparing);
      t.drop();
      await wait(before);
      t.reconnect.tryAgain();
      t.reconnect.front(false);
      const asked = t.asks();
      await wait(60_000);
      expect(t.asks()).toBeGreaterThan(asked + 5);
      t.end();
      await t.live.end();
    }
  });
});
