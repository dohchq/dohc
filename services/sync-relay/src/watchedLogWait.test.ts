import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import { UnauthorizedError, type SessionKind } from "@dohc/workspace-auth/session";
import { OwnerListeners } from "./ownerListeners";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  request,
  resolveTestActor,
  testHandler,
  testStorage,
} from "./testing";

afterEach(async () => {
  vi.useRealTimers();
  await closeTestStorages();
});

const HOLD = "/sync/a/log?since=0&hold=30000&listen=1";

async function fixture(maxTotalWaiters?: number) {
  const storage = await testStorage();
  const activity = new DiscussionActivityHub({ maxTotalWaiters });
  const listeners = new OwnerListeners(activity);
  const revoked = new Set<string>();
  const h = testHandler(storage, {
    discussionActivity: activity,
    ownerListeners: listeners,
    resolveActor: (incoming, workspaceId) => {
      const sessionId = incoming.headers.get("x-sign-in") ?? "laptop";
      if (revoked.has(sessionId)) throw new UnauthorizedError();
      const clientKind = (incoming.headers.get("x-kind") ?? "desktop") as SessionKind;
      return {
        ...resolveTestActor(incoming, workspaceId),
        signIn: { sessionId, clientKind },
      };
    },
  });
  await claimWorkspace(h, "owner", "a");
  // Starts a read, and lets it reach its wait or its answer.
  const read = async (
    signIn: string,
    path = HOLD,
    {
      user = "owner",
      kind = "desktop",
      signal,
    }: { user?: string; kind?: SessionKind; signal?: AbortSignal } = {},
  ) => {
    const started: { response?: Response } = {};
    void h(request(user, path, { headers: { "x-sign-in": signIn, "x-kind": kind }, signal })).then(
      (response) => {
        started.response = response;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    return started;
  };
  vi.useFakeTimers();
  return { h, activity, listeners, revoked, read };
}

describe("owner watched held read", () => {
  it("tells a waiting computer when another one starts and stops listening", async () => {
    const f = await fixture();
    const laptop = await f.read("laptop");
    expect(laptop.response).toBeUndefined();
    // The same sign-in again is not another computer.
    await f.read("laptop");
    expect(laptop.response).toBeUndefined();

    const desktop = await f.read("desktop");
    expect(await laptop.response!.json()).toMatchObject({ hasMore: false, watched: true });
    expect(await desktop.response!.json()).toMatchObject({ hasMore: false, watched: true });

    // Only the laptop asks again, so it hears once the desktop's time is up.
    await vi.advanceTimersByTimeAsync(20_000);
    const alone = await f.read("laptop", HOLD + "&watched=1");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(alone.response).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await alone.response!.json()).not.toHaveProperty("watched");
  });

  it("reads that both know of each other wait without waking each other", async () => {
    const f = await fixture();
    await f.read("laptop");
    await f.read("desktop");
    const laptop = await f.read("laptop", HOLD + "&watched=1");
    const desktop = await f.read("desktop", HOLD + "&watched=1");
    await vi.advanceTimersByTimeAsync(29_000);
    expect([laptop.response, desktop.response]).toEqual([undefined, undefined]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await laptop.response!.json()).toMatchObject({ watched: true });
    expect(await desktop.response!.json()).toMatchObject({ watched: true });
    expect(f.activity.stats().waiters).toBe(0);
  });

  it("does not count a read that never waits, or one that is not the owner's desktop app", async () => {
    const f = await fixture();
    const laptop = await f.read("laptop");
    await f.read("desktop", "/sync/a/log?since=0&hold=0&listen=1");
    // A released app that does not ask to be told.
    await f.read("older", "/sync/a/log?since=0&hold=30000");
    await f.read("desktop", "/sync/a/log?since=0");
    await f.read("browser", HOLD, { kind: "browser" });
    const stranger = await f.read("stranger", HOLD, { user: "stranger" });
    expect(stranger.response!.status).toBe(404);
    expect(laptop.response).toBeUndefined();
    expect(f.listeners.stats()).toEqual({ workspaces: 1, sessions: 1 });
  });

  it("does not count a read the relay has no room to hold", async () => {
    const f = await fixture(1);
    const laptop = await f.read("laptop");
    const desktop = await f.read("desktop");
    expect(await desktop.response!.json()).toMatchObject({ ok: true, hasMore: false });
    expect(laptop.response).toBeUndefined();
    expect(f.listeners.stats()).toEqual({ workspaces: 1, sessions: 1 });
  });

  it("stops counting a computer the relay has no room for any more", async () => {
    const f = await fixture(2);
    await f.read("laptop");
    await f.read("desktop");
    await f.read("other", "/sync/a/log?since=0&hold=30000");
    const laptop = await f.read("laptop", HOLD + "&watched=1");
    // The desktop finds no room, reports that it knows of no other computer, and asks again.
    for (let waited = 0; waited < 25_000; waited += 5_000) {
      const refused = await f.read("desktop", HOLD + "&watched=1");
      expect(await refused.response!.json()).toMatchObject({ hasMore: false, watched: true });
      await f.read("desktop");
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(laptop.response).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    const desktop = await f.read("desktop", HOLD + "&watched=1");
    expect(await desktop.response!.json()).not.toHaveProperty("watched");
    expect(f.listeners.stats()).toEqual({ workspaces: 1, sessions: 1 });
  });

  it("still counts a computer whose read was cut off, until its time is up", async () => {
    const f = await fixture();
    const cut = new AbortController();
    await f.read("laptop");
    await f.read("desktop");
    await f.read("desktop", HOLD + "&watched=1", { signal: cut.signal });
    const laptop = await f.read("laptop", HOLD + "&watched=1");
    cut.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(laptop.response).toBeUndefined();
  });

  it("a new row and another computer are told together without serving rows", async () => {
    const f = await fixture();
    await f.read("laptop");
    await f.read("desktop");
    await appendLog(f.h, "owner", "a", [
      { originSeq: 0, opKind: "workspace.init", payload: {}, recordedAtMs: 1000 },
    ]);
    const held = await f.read("laptop", HOLD + "&watched=1");
    expect(await held.response!.json()).toEqual({
      ok: true,
      ops: [],
      nextCursor: 0,
      hasMore: true,
      watched: true,
    });
    const page = await f.read("laptop", "/sync/a/log?since=0");
    expect(await page.response!.json()).not.toHaveProperty("watched");
  });

  it("a sign-in that ended learns nothing, and the other computer is told", async () => {
    const f = await fixture();
    await f.read("laptop");
    await f.read("desktop");
    const laptop = await f.read("laptop", HOLD + "&watched=1");
    const desktop = await f.read("desktop", HOLD + "&watched=1");
    f.revoked.add("desktop");
    f.listeners.endSession("owner", "desktop");
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop.response!.status).toBe(401);
    expect(await desktop.response!.text()).not.toContain("watched");
    expect(await laptop.response!.json()).not.toHaveProperty("watched");
    expect(f.listeners.stats()).toEqual({ workspaces: 1, sessions: 1 });
  });

  it("counts the rows the caller says it appended, and wakes for any row past them", async () => {
    const f = await fixture();
    await appendLog(
      f.h,
      "owner",
      "a",
      [0, 1].map((originSeq) => ({
        originSeq,
        opKind: "workspace.init",
        payload: {},
        recordedAtMs: 1000,
      })),
    );
    const settled = await f.h(request("owner", "/sync/a/log?since=0&hold=0&known=2"));
    expect(await settled.text()).toBe(
      '{"ok":true,"ops":[],"nextCursor":0,"hasMore":false,"known":2}',
    );
    vi.useFakeTimers();
    let response: Response | undefined;
    const held = f.h(request("owner", "/sync/a/log?since=0&hold=30000&known=2")).then((r) => {
      response = r;
      return r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(response).toBeUndefined();
    expect(f.activity.stats().waiters).toBe(1);
    await appendLog(
      f.h,
      "owner",
      "a",
      [{ originSeq: 0, opKind: "workspace.init", payload: {}, recordedAtMs: 1000 }],
      { originId: "origin-b" },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(await (await held).text()).toBe(
      '{"ok":true,"ops":[],"nextCursor":0,"hasMore":true,"known":2}',
    );
  });

  it.each(["-1"])("refuses a held read whose known count is %j", async (known) => {
    const f = await fixture();
    const response = await f.h(request("owner", `/sync/a/log?since=0&hold=0&known=${known}`));
    expect(response.status).toBe(400);
  });
});
