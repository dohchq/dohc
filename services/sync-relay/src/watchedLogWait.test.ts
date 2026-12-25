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

async function fixture() {
  const storage = await testStorage();
  const activity = new DiscussionActivityHub();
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
    { user = "owner", kind = "desktop" }: { user?: string; kind?: SessionKind } = {},
  ) => {
    const started: { response?: Response } = {};
    void h(request(user, path, { headers: { "x-sign-in": signIn, "x-kind": kind } })).then(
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
});
