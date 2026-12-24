import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRegistryStore } from "../workspaces/registryStore";
import { createTestScratch } from "../workspaces/testTemp";
import { deferred } from "../testing/deferred";
import { RELAY_FETCH_TIMEOUT_MS } from "../workspaces/sharedChannels";
import { createShareRosters, SHARE_ROSTER_FRESH_MS, SHARE_ROSTER_REFRESH_MS } from "./shareRoster";
import type { RosterAnswer } from "@dohc/automation-executor/roster-listing";

const listing = { grants: [], links: [], formerGrants: [], endedGrants: [] };
const answered: RosterAnswer = { kind: "answered", listing };
let directory: string;
let harnessId = 0;
beforeEach(async () => {
  directory = await createTestScratch("dohc-roster-observation-");
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

function harness() {
  const store = createRegistryStore(join(directory, String(harnessId++), "workspaces.json"));
  const entry = {
    workspaceId: "w",
    rootPath: "/work",
    kind: "personal" as const,
    mode: "local-first" as const,
    remote: { ownerUserId: "owner", serverUrl: "https://relay.test" },
  };
  store.register(entry);
  let mono = 0,
    wall = 100;
  let context: unknown = Symbol("attachment and credential session");
  const list = vi.fn(async (): Promise<RosterAnswer> => answered);
  const make = (
    saveRoster = store.setShareRoster,
    onUnanswered?: (id: string) => void,
    markRosterPulled = store.markShareRosterPulled,
  ) =>
    createShareRosters({
      onUnanswered,
      findWorkspace: store.find,
      saveRoster,
      markRosterPulled,
      listRoster: list,
      localUserId: async () => null,
      localPersonId: async () => null,
      syncHistory: async () => "never-synced",
      logError: vi.fn(),
      nowMs: () => mono,
      wallNowMs: () => wall,
      context: () => context,
    });
  return {
    store,
    entry,
    list,
    make,
    retire: () => {
      context = Symbol("new attachment or session");
    },
    advance: async (ms: number) => {
      mono += ms;
      wall += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
}

it("timestamps acquisition start, expires freshness and makes restart stale without changing reach", async () => {
  const h = harness();
  const r = h.make();
  const response = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => response.promise);
  const pending = r.requestRefresh("w");
  await h.advance(200);
  response.resolve(answered);
  await pending;
  expect(r.observation("w")).toEqual({ listing, checkedAtMs: 100, freshness: "fresh" });
  expect(h.store.find("w")?.shareRoster?.listedAtMs).toBe(100);
  const restart = h.make();
  expect(restart.observation("w").freshness).toBe("stale");
  expect(await restart.cached("w")).toMatchObject({ kind: "owner", grants: [] });
  // The timer lists again before a listing's freshness lapses.
  await h.advance(SHARE_ROSTER_REFRESH_MS);
  expect(r.observation("w").freshness).toBe("fresh");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  expect(r.observation("w").freshness).toBe("stale");
});

it("discards responses after credential or attachment replacement and workspace removal", async () => {
  for (const change of ["context", "removal"] as const) {
    const h = harness();
    const r = h.make();
    const response = deferred<RosterAnswer>();
    h.list.mockImplementationOnce(() => response.promise);
    const pending = r.requestRefresh("w");
    if (change === "context") h.retire();
    else h.store.remove("w");
    response.resolve(answered);
    await pending;
    expect(h.store.find("w")?.shareRoster).toBeUndefined();
    expect(r.observation("w").freshness).toBe("unknown");
  }
});

it("lists at once each time sync recovers, joining or following a check the outage held up", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  // The relay is down: the listing gets no answer, and a view waits on the next check.
  h.list.mockResolvedValueOnce({ kind: "unanswered", next: "timeout", partial: false });
  await r.requestRefresh("w");
  expect(r.observation("w").freshness).toBe("stale");
  await h.advance(1_000);
  let settled: string | null = null;
  const waiting = r.requestRefresh("w", { wait: true }).then((status) => {
    settled = status;
  });
  await h.advance(1_000);
  expect(settled).toBeNull();

  await r.pulled("w", true, false);
  expect(h.list).toHaveBeenCalledTimes(3);
  await waiting;
  expect(settled).toBe("joined");
  expect(r.observation("w").freshness).toBe("fresh");

  // A listing still under way when sync recovers lists once more after it.
  await h.advance(SHARE_ROSTER_FRESH_MS);
  const underWay = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => underWay.promise);
  const first = r.requestRefresh("w");
  const recovered = r.pulled("w", true, false);
  underWay.resolve({ kind: "unanswered", next: "timeout", partial: false });
  await Promise.all([first, recovered]);
  expect(h.list).toHaveBeenCalledTimes(5);
  expect(r.observation("w").freshness).toBe("fresh");

  // A listing that worked seconds before the outage may have missed a change made during it.
  await h.advance(1_000);
  await r.pulled("w", true, false);
  expect(h.list).toHaveBeenCalledTimes(6);
});

it("cannot publish a listing after its roster is retired, even before replacement", async () => {
  const h = harness();
  const r = h.make();
  const response = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => response.promise);
  const pending = r.requestRefresh("w");
  r.close("w");
  response.resolve(answered);
  await pending;
  expect(h.store.find("w")?.shareRoster).toBeUndefined();
});

it("tells its owner when a listing gets no answer, so a run that relied on it can stop", async () => {
  const h = harness();
  const unanswered = vi.fn();
  const r = h.make(undefined, unanswered);
  await r.requestRefresh("w");
  expect(unanswered).not.toHaveBeenCalled();
  await h.advance(SHARE_ROSTER_FRESH_MS);
  h.list.mockResolvedValueOnce({ kind: "unanswered", next: "timeout", partial: false });
  await r.requestRefresh("w");
  expect(unanswered).toHaveBeenCalledWith("w");
  expect(r.observation("w").freshness).toBe("stale");
});

it("lists again for a Room once the relay answers, after a listing that got none", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  h.list.mockResolvedValueOnce({ kind: "unanswered", next: "timeout", partial: false });
  await r.requestRefresh("w");
  expect(r.observation("w").freshness).toBe("stale");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  await r.forRoom("w");
  expect(h.list).toHaveBeenCalledTimes(3);
  expect(r.observation("w").freshness).toBe("fresh");
});

it("stays fresh through a pull that brought nothing, and a Room check lists again after it", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  const ended = r.pullStarting("w");
  expect(r.observation("w").freshness).toBe("fresh");
  ended();
  await r.pulled("w", false, false);
  expect(r.observation("w").freshness).toBe("fresh");
  expect(h.list).toHaveBeenCalledTimes(1);
  // A post or a run start still lists first: the pull may have brought a share.
  expect(await r.forRoom("w")).toMatchObject({ kind: "owner" });
  expect(h.list).toHaveBeenCalledTimes(2);
});

it("reads as stale when a pull mark can't be saved", async () => {
  const failing = harness();
  const unsaved = failing.make(undefined, undefined, () => {
    throw new Error("disk full");
  });
  await unsaved.requestRefresh("w");
  expect(() => unsaved.pullStarting("w")).toThrow("pull mark");
  expect(unsaved.observation("w").freshness).toBe("stale");
});

it("stays fresh until the timer's next listing answers, and a Room check waits for that listing", async () => {
  const h = harness();
  const r = h.make();
  r.open("w");
  await h.advance(0);
  expect(h.list).toHaveBeenCalledTimes(1);
  const next = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => next.promise);
  await h.advance(SHARE_ROSTER_REFRESH_MS);
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(r.observation("w").freshness).toBe("fresh");
  let checked = false;
  const check = r.forRoom("w").then(() => {
    checked = true;
  });
  await h.advance(1_000);
  expect(checked).toBe(false);
  next.resolve(answered);
  await check;
  expect(r.observation("w")).toMatchObject({
    freshness: "fresh",
    checkedAtMs: 100 + SHARE_ROSTER_REFRESH_MS,
  });
  r.close("w");
});

it("waits for a listing under way no longer than the relay's timeout, then can't tell", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(SHARE_ROSTER_REFRESH_MS + SHARE_ROSTER_FRESH_MS);
  h.list.mockImplementationOnce(() => new Promise(() => {}));
  void r.requestRefresh("w");
  let checked = false;
  const check = r.forRoom("w").then(() => {
    checked = true;
  });
  await h.advance(RELAY_FETCH_TIMEOUT_MS - 1);
  expect(checked).toBe(false);
  await h.advance(1);
  await check;
  expect(r.observation("w").freshness).toBe("stale");
});

it("stops waiting for a listing when the Room check is called off", async () => {
  const h = harness();
  const r = h.make();
  await h.advance(SHARE_ROSTER_FRESH_MS);
  h.list.mockImplementationOnce(() => new Promise(() => {}));
  const stop = new AbortController();
  const check = r.forRoom("w", stop.signal);
  stop.abort();
  await expect(check).rejects.toThrow();
});

it("checks a Room once more when a pull ran during its listing", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  r.pullStarting("w")();
  let ended = () => {};
  h.list.mockImplementationOnce(async () => {
    ended = r.pullStarting("w");
    return answered;
  });
  const check = r.forRoom("w");
  await h.advance(0);
  ended();
  expect(await check).toMatchObject({ kind: "owner" });
  expect(h.list).toHaveBeenCalledTimes(3);
});

it("lists again at once after a pull that applied changes, with one listing running and one queued", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  const first = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => first.promise);
  const pulls = [0, 1, 2].map(() => {
    r.pullStarting("w")();
    return r.pulled("w", false, true);
  });
  expect(h.list).toHaveBeenCalledTimes(2);
  first.resolve(answered);
  await Promise.all(pulls);
  expect(h.list).toHaveBeenCalledTimes(3);
  expect(r.observation("w").freshness).toBe("fresh");
  // The last listing followed every pull, so a Room check needs no other.
  await r.forRoom("w");
  expect(h.list).toHaveBeenCalledTimes(3);
});

it("lists again for a Room at most every 15 s while listings get no answer, telling its owner once", async () => {
  const h = harness();
  const unanswered = vi.fn();
  const r = h.make(undefined, unanswered);
  await r.requestRefresh("w");
  r.pullStarting("w")();
  h.list.mockResolvedValue({ kind: "unanswered", next: "timeout", partial: false });
  expect(await r.forRoom("w")).toMatchObject({ kind: "unknown" });
  await r.forRoom("w");
  await r.forRoom("w");
  expect(h.list).toHaveBeenCalledTimes(2);
  await h.advance(14_999);
  await r.forRoom("w");
  expect(h.list).toHaveBeenCalledTimes(2);
  await h.advance(1);
  await r.forRoom("w");
  expect(h.list).toHaveBeenCalledTimes(3);
  expect(unanswered).toHaveBeenCalledOnce();
});

it("lists again after pulls that applied changes at most every 15 s while listings get no answer", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  h.list.mockResolvedValue({ kind: "unanswered", next: "timeout", partial: false });
  await r.requestRefresh("w");
  for (const _ of [1, 2, 3]) {
    r.pullStarting("w")();
    await r.pulled("w", false, true);
  }
  expect(h.list).toHaveBeenCalledTimes(2);
  await h.advance(15_000);
  r.pullStarting("w")();
  await r.pulled("w", false, true);
  expect(h.list).toHaveBeenCalledTimes(3);
});

it("lists again a minute after a listing that got no answer, with no one posting", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  h.list.mockResolvedValueOnce({ kind: "unanswered", next: "timeout", partial: false });
  await r.requestRefresh("w");
  expect(r.observation("w").freshness).toBe("stale");
  await h.advance(SHARE_ROSTER_FRESH_MS - 1);
  expect(h.list).toHaveBeenCalledTimes(2);
  await h.advance(1);
  expect(h.list).toHaveBeenCalledTimes(3);
  expect(r.observation("w").freshness).toBe("fresh");
});

it("doesn't list again for a Room while the last listing is fresh", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(SHARE_ROSTER_FRESH_MS);
  expect(r.observation("w").freshness).toBe("fresh");
  await r.forRoom("w");
  expect(h.list).toHaveBeenCalledTimes(1);
});

it("answers who has a share from a listing that starts after it is asked, even within the paced minute", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  await h.advance(1_000);
  expect(await r.requestRefresh("w")).toBe("paced");
  expect(await r.sharesNow("w")).toEqual(listing);
  expect(h.list).toHaveBeenCalledTimes(2);

  // One under way may have been read before a share, so it asks again after it.
  const underWay = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => underWay.promise);
  const first = r.sharesNow("w");
  const second = r.sharesNow("w");
  underWay.resolve(answered);
  await Promise.all([first, second]);
  expect(h.list).toHaveBeenCalledTimes(4);

  // A running pull holds nothing up: it can need the lock the caller has.
  r.pullStarting("w");
  expect(await r.sharesNow("w")).toEqual(listing);
});

it("answers nothing when a fresh listing fails, is unreadable or takes too long", async () => {
  const h = harness();
  const r = h.make();
  await r.requestRefresh("w");
  h.list.mockResolvedValueOnce({ kind: "unanswered", next: "timeout", partial: false });
  expect(await r.sharesNow("w")).toBeNull();
  h.list.mockResolvedValueOnce({
    kind: "answered",
    listing: { grants: null, problem: { kind: "unusable-listing" } },
  });
  expect(await r.sharesNow("w")).toBeNull();
  h.list.mockImplementationOnce(() => new Promise(() => undefined));
  const slow = r.sharesNow("w");
  await h.advance(RELAY_FETCH_TIMEOUT_MS);
  expect(await slow).toBeNull();
});

it("never answers from a listing that ended just as it was asked", async () => {
  // Every point between the relay's answer and the listing's own clean-up.
  for (let ticks = 0; ticks < 12; ticks += 1) {
    const h = harness();
    const r = h.make();
    const response = deferred<RosterAnswer>();
    h.list.mockImplementationOnce(() => response.promise);
    const first = r.relist("w");
    response.resolve(answered);
    for (let n = 0; n < ticks; n += 1) await Promise.resolve();
    const listed = h.list.mock.calls.length;
    await r.sharesNow("w");
    await first;
    expect.soft(h.list.mock.calls.length, `after ${ticks} ticks`).toBeGreaterThan(listed);
  }
});
