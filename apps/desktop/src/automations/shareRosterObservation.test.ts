import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRegistryStore } from "../workspaces/registryStore";
import { createTestScratch } from "../workspaces/testTemp";
import { deferred } from "../testing/deferred";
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
  const make = (saveRoster = store.setShareRoster, onUnanswered?: (id: string) => void) =>
    createShareRosters({
      onUnanswered,
      findWorkspace: store.find,
      saveRoster,
      markRosterPulled: store.markShareRosterPulled,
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
  await h.advance(SHARE_ROSTER_REFRESH_MS);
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

  await r.pulled("w", true);
  expect(h.list).toHaveBeenCalledTimes(3);
  await waiting;
  expect(settled).toBe("joined");
  expect(r.observation("w").freshness).toBe("fresh");

  // A listing still under way when sync recovers lists once more after it.
  await h.advance(SHARE_ROSTER_FRESH_MS);
  const underWay = deferred<RosterAnswer>();
  h.list.mockImplementationOnce(() => underWay.promise);
  const first = r.requestRefresh("w");
  const recovered = r.pulled("w", true);
  underWay.resolve({ kind: "unanswered", next: "timeout", partial: false });
  await Promise.all([first, recovered]);
  expect(h.list).toHaveBeenCalledTimes(5);
  expect(r.observation("w").freshness).toBe("fresh");

  // A listing that worked seconds before the outage may have missed a change made during it.
  await h.advance(1_000);
  await r.pulled("w", true);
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
