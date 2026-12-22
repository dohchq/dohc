import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createRegistryStore, type RegistryEntry } from "../workspaces/registryStore";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { checkAutomationReach, type ReachStep } from "@dohc/automation-executor/automation-reach";
import { readSyncHistory, recordNeverSynced, recordSynced } from "../workspaces/syncHistory";
import { createTestScratch } from "../workspaces/testTemp";
import { syncedLiveReloadRoster } from "../workspaces/liveReloadPolicy";
import {
  listRosterGrants,
  lookupHistoryAccounts,
  type ListedGrant,
  type RosterAnswer,
  type RosterListing,
} from "@dohc/automation-executor/roster-listing";
import {
  createShareRosters,
  roomWiring,
  createHistoryLabels,
  reachRosterFor,
  ROOM_CHECK_GAPS_MS,
  SHARE_ROSTER_FRESH_MS,
} from "./shareRoster";

const UNUSABLE_LISTING: RosterListing = { grants: null, problem: { kind: "unusable-listing" } };

const WORKSPACE = "ws-trip";

const remote = { serverUrl: "https://server.dohc.test", ownerUserId: "u-owner" };

const facts = {
  shareId: "s-1",
  generation: 1,
  status: "active" as const,
  granterUserId: "u-owner",
  granterEmail: null,
  subjectName: null,
  sharerName: null,
};
const { granterUserId, granterEmail } = facts;

function row(overrides: Record<string, unknown> = {}) {
  return {
    ...facts,
    status: overrides.revokedAtMs ? "revoked" : "active",
    shareId: "s-1",
    workspaceId: WORKSPACE,
    grantId: "g-1",
    principalKind: "user",
    generation: 1,
    recipientUserId: "u-ana",
    recipientEmail: "ana@dohc.test",
    createdAtMs: 1,
    revokedAtMs: null,
    selector: { paths: ["Trip"], versionId: null },
    access: "edit",
    automationsGeneration: null,
    ...overrides,
  };
}

const ana: ListedGrant = {
  ...facts,
  grantId: "g-1",
  recipientUserId: "u-ana",
  recipientEmail: "ana@dohc.test",
  selector: { paths: ["Trip"], versionId: null },
  access: "edit",
};

type Page = { status: number; body: unknown } | Error;

function relay(pages: Record<string, Page>) {
  return vi.fn(async (path: string) => {
    const page = pages[path];
    if (page === undefined) throw new Error(`unexpected ${path}`);
    if (page instanceof Error) throw page;
    return page.body !== null && typeof page.body === "object" && "granted" in page.body
      ? { ...page, body: { granterUserId, granterEmail, ...page.body } }
      : page;
  });
}

async function listed(shares: unknown, links: unknown[] = []): Promise<RosterListing> {
  const answer = await listRosterGrants(
    WORKSPACE,
    relay({
      "/sync/shares?workspaceId=ws-trip": { status: 200, body: shares },
      "/sync/ws-trip/shares/links": { status: 200, body: { ok: true, links } },
      // A server that doesn't list canvas list folders, as an older one.
      "/sync/ws-trip/webhooks": { status: 404, body: {} },
    }),
  );
  if (answer.kind !== "answered") throw new Error("the relay answered every request");
  return answer.listing;
}

describe("roster from the relay's listings", () => {
  it("isolates History caches and discards responses after account or attachment changes", async () => {
    const roster = await listed({ granted: [] });
    const hold = deferred<Awaited<ReturnType<typeof lookupHistoryAccounts>>>();
    let context = "first-account";
    const lookupAccounts = vi.fn(() => hold.promise);
    const names = createHistoryLabels({
      snapshot: () => ({ roster, owner: true, context, inventory: 1 }),
      lookupAccounts,
    });
    const author = { userId: "u-ben", grantId: "g-dep" };
    const pending = names.prepare(WORKSPACE, [author]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    context = "next-account";
    hold.resolve([
      { ...author, recipientUserId: author.userId, recipientEmail: "Ben", parentGrantId: "g-link" },
    ]);
    await pending;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(names.author(WORKSPACE, author)).toBe("Someone you shared with");
    await names.prepare("another-workspace", [author]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(names.author("another-workspace", author)).toBe("Ben (via share link)");
    expect(names.author(WORKSPACE, author)).toBe("Someone you shared with");
  });

  it("keeps holder data owner-only and retries unavailable History lookups", async () => {
    const roster = await listed({ granted: [] });
    let owner = false;
    const lookupAccounts = vi.fn(async () => null);
    const names = createHistoryLabels({
      snapshot: () => ({ roster, owner, context: "window", inventory: 1 }),
      lookupAccounts,
    });
    const author = { userId: "u-ben", grantId: "g-dep" };
    await names.prepare(WORKSPACE, [author]);
    expect(lookupAccounts).not.toHaveBeenCalled();
    owner = true;
    names.prepare(WORKSPACE, [author]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    names.prepare(WORKSPACE, [author]);
    expect(lookupAccounts).toHaveBeenCalledTimes(1);
    expect(names.author(WORKSPACE, author)).toBe("Someone you shared with");
  });

  it("refuses a row with another workspace or no workspace", async () => {
    expect(
      await listed({
        granted: [
          row({ grantId: "g-2", selector: null, damaged: true, revokedAtMs: 5 }),
          row({
            grantId: "g-3",
            workspaceId: "ws-other",
            selector: null,
            damaged: true,
            access: 7,
            principalKind: 3,
            revokedAtMs: "no",
          }),
          row(),
        ],
      }),
    ).toEqual({ grants: null, problem: { kind: "unusable-listing" } });
    expect(await listed({ granted: [row({ workspaceId: undefined })] })).toEqual({
      grants: null,
      problem: { kind: "unusable-listing" },
    });
  });

  it("finds the evidence to hold a step after the owner revoked, from another computer, a recipient who wrote it", async () => {
    const listing = await listed({ granted: [row({ revokedAtMs: 9, automationsGeneration: 1 })] });
    const entry: RegistryEntry = {
      workspaceId: WORKSPACE,
      rootPath: "/trip",
      kind: "personal",
      mode: "local-first",
      remote,
    };
    const roster = reachRosterFor({
      entry,
      localUserId: null,
      localPersonId: null,
      history: null,
      latest: listing,
      next: "",
    });
    expect(roster).toEqual({
      kind: "owner",
      ownerUserId: "u-owner",
      grants: [],
      formerEditors: [
        {
          grantId: "g-1",
          generation: 1,
          holder: "person",
          recipientEmail: "ana@dohc.test",
          files: { paths: ["Trip"], versionId: null },
        },
      ],
    });
    const [reach] = checkAutomationReach(roster, {
      id: "spend",
      collection: { path: "Trip", name: "Trip" },
      codeFiles: [],
      steps: [{ kind: "change-records", collection: { path: "Budget", name: "Budget" } }],
    });
    expect(reach).toEqual({
      allowed: true,
      formerStops: [{ evidence: "g-1#1", name: "ana@dohc.test" }],
    });
  });
});

describe("keeping the roster current", () => {
  let store: ReturnType<typeof createRegistryStore>;
  let now: number;

  beforeEach(async () => {
    vi.useFakeTimers();
    store = createRegistryStore(join(await createTestScratch("dohc-roster-"), "workspaces.json"));
    store.register({
      workspaceId: WORKSPACE,
      rootPath: "/trip",
      kind: "personal",
      mode: "local-first",
      remote,
    });
    now = 1_000_000;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const failing: RosterAnswer = {
    kind: "unanswered",
    next: "Your server is not answering. Try again later.",
    partial: false,
  };

  const unchecked = (next: string) => ({ kind: "unknown", problem: { kind: "unchecked", next } });

  function seed(): void {
    store.setShareRoster(
      WORKSPACE,
      { grants: [ana], links: [], formerGrants: [], endedGrants: [] },
      false,
    );
  }

  function rosters(
    listRoster: (workspace: RegistryEntry) => Promise<RosterAnswer>,
    save = store.setShareRoster,
    markRosterPulled = store.markShareRosterPulled,
    context = (): unknown => null,
  ) {
    const logError = vi.fn();
    const list = vi.fn(listRoster);
    const saveRoster = vi.fn(save);
    return {
      list,
      logError,
      saveRoster,
      rosters: createShareRosters({
        findWorkspace: store.find,
        context,
        saveRoster,
        markRosterPulled,
        listRoster: list,
        localUserId: async () => null,
        localPersonId: async () => null,
        syncHistory: async () => "never-synced",
        logError,
        nowMs: () => now,
      }),
    };
  }

  it("lets live reload wait for a current listing without accepting an answer for another attachment", async () => {
    let generation = 1;
    const context = () => generation;
    const listing = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };
    const { rosters: r, list } = rosters(
      async () => ({ kind: "answered", listing }),
      undefined,
      undefined,
      context,
    );
    const read = () => syncedLiveReloadRoster(WORKSPACE, r, context);
    expect(await read()).toMatchObject({ kind: "owner" });
    expect(await read()).toMatchObject({ kind: "owner" });
    expect(list).toHaveBeenCalledTimes(1);
    const finish = r.pullStarting(WORKSPACE);
    const waiting = read();
    await vi.advanceTimersByTimeAsync(1);
    finish();
    expect(await waiting).toMatchObject({ kind: "owner", grants: [{ grantId: ana.grantId }] });
    expect(r.observation(WORKSPACE).freshness).toBe("fresh");

    const end = r.pullStarting(WORKSPACE);
    const retired = read();
    await vi.advanceTimersByTimeAsync(1);
    generation++;
    end();
    expect(await retired).toBeNull();
    generation++;
    expect(r.observation(WORKSPACE).freshness).toBe("stale");
    expect(await read()).toMatchObject({ kind: "owner" });
    expect(r.observation(WORKSPACE).freshness).toBe("fresh");

    r.pullStarting(WORKSPACE);
    const closing = read();
    await vi.advanceTimersByTimeAsync(1);
    r.close(WORKSPACE);
    expect(await closing).toMatchObject({ kind: "unknown" });
  });

  // A listing whose canvas list folders couldn't be read knows none, even
  // when the saved roster named some: a folder the server records later,
  // such as the canvas folder itself, can give back what the old ones left out.
  it.each([
    ["the server recorded the canvas folder itself and the folders couldn't be read", {}],
    ["the server's folders grew past what it lists", { canvasListFolders: undefined }],
  ])("stops a canvas list's webhook again when %s", async (_why, read) => {
    const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
    const stock = { path: `${CANVAS}/Stock`, name: "Stock" };
    const canvasShare = { ...ana, selector: { paths: [CANVAS], versionId: null } };
    const listing = { grants: [canvasShare], links: [], formerGrants: [], endedGrants: [] };
    store.setShareRoster(WORKSPACE, { ...listing, canvasListFolders: [stock.path] }, false);
    const { rosters: r, list } = rosters(async () => ({
      kind: "answered",
      listing: { ...listing, ...read },
    }));
    const http: ReachStep = { kind: "http", target: "hooks.example.com", stepOrdinal: 0 };
    const runs = async () =>
      checkAutomationReach(await r.cached(WORKSPACE), {
        id: "a",
        collection: stock,
        codeFiles: [],
        steps: [http],
      })[0];
    expect(await runs()).toEqual({ allowed: true });
    const roster = await r.forRun(WORKSPACE);
    expect(list).toHaveBeenCalledTimes(1);
    expect(roster).toMatchObject({ kind: "owner" });
    expect(roster).not.toHaveProperty("canvasListFolders");
    expect(await runs()).toMatchObject({ allowed: false });
  });

  // A home's roster as agents waiting on its Rooms check it. `onRoomListed`
  // is how they are woken.
  function roomRosters(
    listRoster: () => Promise<RosterAnswer>,
    save = store.setShareRoster,
    markRosterPulled = store.markShareRosterPulled,
  ) {
    const list = vi.fn(listRoster);
    const onRoomListed = vi.fn();
    const r = createShareRosters({
      findWorkspace: store.find,
      saveRoster: save,
      markRosterPulled,
      listRoster: list,
      localUserId: async () => null,
      localPersonId: async () => null,
      syncHistory: async () => "never-synced",
      logError: vi.fn(),
      onRoomListed: (workspaceId) => onRoomListed(workspaceId),
      nowMs: () => Date.now(),
    });
    return { r, list, onRoomListed };
  }
  const usable = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };

  // main's wiring: `wake` stands in for the agents' wait, `woken` for what each wake does.
  function wiredRooms(woken: () => void = () => {}) {
    const wake = vi.fn((_workspaceId: string) => woken());
    let r: ReturnType<typeof createShareRosters> | undefined;
    const wiring = roomWiring(() => r!, wake);
    const made = roomRosters(async () => ({ kind: "answered", listing: usable }));
    made.onRoomListed.mockImplementation(wiring.onRoomListed);
    r = made.r;
    return { ...made, wiring, wake };
  }

  it("starts no second Room check while one waits for a pull to end, then lists once", async () => {
    seed();
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing: usable }));
    await r.forRun(WORKSPACE);
    const pullEnds = r.pullStarting(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0]);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    pullEnds();
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("checks a Room a caller asks to, and wakes the agents waiting once the listing lets it in", async () => {
    seed();
    const { r, list, wiring, wake } = wiredRooms();
    await r.forRun(WORKSPACE);
    r.pullStarting(WORKSPACE)();
    wiring.relistRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledExactlyOnceWith(WORKSPACE);
  });

  it("lists once for a pull that brought changes, though each agent it wakes asks for its Room's check at once", async () => {
    seed();
    let wiring: ReturnType<typeof roomWiring> | undefined;
    // Each woken agent asks again, a bounded number of times.
    let asks = 0;
    const made = wiredRooms(() => {
      if (++asks < 50) wiring!.relistRoom(WORKSPACE);
    });
    ({ wiring } = made);
    await made.r.forRun(WORKSPACE);
    made.r.pullStarting(WORKSPACE)();
    await wiring.pulled(WORKSPACE, false, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(made.list).toHaveBeenCalledTimes(2);
    expect(made.r.observation(WORKSPACE).pulled).toBeUndefined();
    // A pull that brought nothing wakes no one.
    made.wake.mockClear();
    await wiring.pulled(WORKSPACE, false, false);
    expect(made.wake).not.toHaveBeenCalled();
  });

  it("checks a Room again without pacing, one check at a time and each 2 s after the last, and wakes on a usable listing", async () => {
    seed();
    const releases: Array<() => void> = [];
    const { r, list, onRoomListed } = roomRosters(
      () =>
        new Promise<RosterAnswer>((resolve) => {
          releases.push(() => resolve({ kind: "answered", listing: usable }));
        }),
    );
    const release = () => releases.shift()?.();
    const first = r.forRun(WORKSPACE);
    release();
    await first;
    // A pull just ended, well inside the paced minute.
    r.pullStarting(WORKSPACE)();
    expect(r.observation(WORKSPACE).pulled).toBe(true);
    r.checkRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRoomListed).toHaveBeenCalledOnce();
    expect(r.observation(WORKSPACE).pulled).toBeUndefined();
    // A listing nobody waits on wakes no one.
    const later = r.relist(WORKSPACE);
    release();
    await later;
    expect(onRoomListed).toHaveBeenCalledOnce();
    // Asked again at once by an agent that waits, the next check waits out the gap.
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    const done = r.waitRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0] - 1);
    expect(list).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(4);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRoomListed).toHaveBeenCalledTimes(2);
    done();
  });

  it("checks a Room only once its gap has passed for an agent that asks without waiting", async () => {
    seed();
    const { r, list } = roomRosters(async () => {
      r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(1);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["answers with nothing usable", () => ({ kind: "answered", listing: UNUSABLE_LISTING })],
    [
      "fails",
      () => {
        throw new Error("offline");
      },
    ],
    ["can't be saved", () => ({ kind: "answered", listing: usable })],
  ] as const)(
    "leaves a Room to the paced listing when its listing %s, and wakes no one",
    async (name, answer) => {
      seed();
      const unsaved = name === "can't be saved";
      const refuse = () => {
        throw new Error("disk full");
      };
      const { r, list, onRoomListed } = roomRosters(
        async () => answer() as RosterAnswer,
        unsaved ? refuse : store.setShareRoster,
        unsaved ? refuse : store.markShareRosterPulled,
      );
      try {
        r.pullStarting(WORKSPACE)();
      } catch {
        // The mark couldn't be saved, so the roster is unknown.
      }
      // A held watch and a held forwarded request each ask every 100 ms.
      const waits = [r.waitRoom(WORKSPACE), r.waitRoom(WORKSPACE)];
      for (let elapsed = 0; elapsed < SHARE_ROSTER_FRESH_MS; elapsed += 100) {
        r.checkRoom(WORKSPACE);
        r.checkRoom(WORKSPACE);
        await vi.advanceTimersByTimeAsync(100);
      }
      // One check, then the paced listing a minute after it.
      expect(list).toHaveBeenCalledTimes(2);
      expect(onRoomListed).not.toHaveBeenCalled();
      for (const done of waits) done();
    },
  );

  it.each([
    ["answers with nothing usable", () => ({ kind: "answered", listing: UNUSABLE_LISTING })],
    ["is followed by a pull each time", () => ({ kind: "answered", listing: usable })],
    ["finds a Room that stays held", () => ({ kind: "answered", listing: usable })],
  ] as const)(
    "doesn't spin when a listing that answers at once %s and each wake asks again",
    async (name, answer) => {
      seed();
      // The pulls stop after many listings, so a spin ends and is counted.
      let listings = 0;
      const { r, list, onRoomListed } = roomRosters(async () => {
        if (name === "is followed by a pull each time" && ++listings < 1_000)
          r.pullStarting(WORKSPACE)();
        return answer() as RosterAnswer;
      });
      onRoomListed.mockImplementation(() => setTimeout(() => r.checkRoom(WORKSPACE), 0));
      r.pullStarting(WORKSPACE)();
      r.checkRoom(WORKSPACE);
      await vi.advanceTimersByTimeAsync(10_000);
      // At most two listings and one wake per check, each check 2 s apart.
      const checks = 10_000 / ROOM_CHECK_GAPS_MS[0] + 1;
      expect(list.mock.calls.length).toBeLessThanOrEqual(2 * checks);
      expect(onRoomListed.mock.calls.length).toBeLessThanOrEqual(checks);
    },
  );

  it("wakes a waiting agent once pulls that overlapped two listings in a row stop, with one listing a check", async () => {
    seed();
    let overlaps = 2;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (overlaps-- > 0) r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    expect(r.observation(WORKSPACE).pulled).toBe(true);
    // The agent asks nothing more as it waits: the checks go on, each after its gap.
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0] - 1);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[1] - 1);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(3);
    expect(onRoomListed).toHaveBeenCalledOnce();
    done();
  });

  it("checks a Room a minute after its listing answers with nothing usable while an agent waits, and wakes it once the server answers", async () => {
    seed();
    let listing: RosterListing = UNUSABLE_LISTING;
    const { r, list, onRoomListed } = roomRosters(async () => ({ kind: "answered", listing }));
    r.pullStarting(WORKSPACE)();
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS - 1);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).not.toHaveBeenCalled();
    listing = usable;
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(3);
    expect(onRoomListed).toHaveBeenCalledOnce();
    done();
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("stops checking a Room once no agent waits on it", async () => {
    seed();
    // A pull overlaps every listing, so no listing lets the Room in.
    const { r, list, onRoomListed } = roomRosters(async () => {
      r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    const watch = r.waitRoom(WORKSPACE);
    const thread = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0]);
    expect(list).toHaveBeenCalledTimes(2);
    watch();
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[1]);
    expect(list).toHaveBeenCalledTimes(3);
    // The last one ends while the next check is due.
    thread();
    thread();
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(3);
    // An agent that only asks gets one check.
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(4);
    expect(onRoomListed).not.toHaveBeenCalled();
  });

  it.each([
    ["as the last check lists", "during"],
    ["once the last check ended", "after"],
  ])("checks a Room after its gap and wakes an agent whose wait starts %s", async (_, when) => {
    seed();
    let pulls = true;
    let done: (() => void) | undefined;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (pulls) r.pullStarting(WORKSPACE)();
      if (when === "during") done ??= r.waitRoom(WORKSPACE);
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    // A pass meets a held request and asks, and takes its wait as or after the check lists.
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    done ??= r.waitRoom(WORKSPACE);
    pulls = false;
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0] - 1);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).toHaveBeenCalledOnce();
    done();
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("lists once for a Room's write when a pull overlaps a listing that answers with nothing usable", async () => {
    seed();
    const { r, list } = roomRosters(async () => {
      r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: UNUSABLE_LISTING };
    });
    await r.forRoom(WORKSPACE);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("makes no paced listing for a Room after nothing usable once no agent waits on it", async () => {
    seed();
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing: UNUSABLE_LISTING }));
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("joins the listing under way for a Room check, and checks again after the gap when a pull came during it", async () => {
    seed();
    let release!: () => void;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (list.mock.calls.length === 1) await new Promise<void>((resolve) => (release = resolve));
      return { kind: "answered", listing: usable };
    });
    const first = r.requestRefresh(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    // A pull starts and ends while it lists.
    r.pullStarting(WORKSPACE)();
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    release();
    await first;
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0] - 1);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).toHaveBeenCalledOnce();
    done();
  });

  it.each([
    ["gets no answer", (): RosterAnswer => failing],
    [
      "answers with nothing usable",
      (): RosterAnswer => ({ kind: "answered", listing: UNUSABLE_LISTING }),
    ],
  ])("lists once for a Room check that joins a refresh under way that %s", async (_, answer) => {
    seed();
    let release!: () => void;
    const { r, list, onRoomListed } = roomRosters(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return answer();
    });
    r.pullStarting(WORKSPACE)();
    const refreshed = r.requestRefresh(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    release();
    await refreshed;
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS - 1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(onRoomListed).not.toHaveBeenCalled();
    done();
  });

  it("starts no check it had due once a listing answers with nothing usable, and leaves the Room to the paced listing", async () => {
    seed();
    let answer = (): RosterListing => {
      r.pullStarting(WORKSPACE)();
      return usable;
    };
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing: answer() }));
    r.pullStarting(WORKSPACE)();
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    // Before the next check is due, another listing answers with nothing usable.
    answer = () => UNUSABLE_LISTING;
    await r.relist(WORKSPACE);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS - 1);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(3);
    done();
  });

  it("lists a waiting agent's Room less often as pulls go on overlapping its listings, and starts over once one lets it in", async () => {
    seed();
    let pulls = true;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (pulls) r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    const perMinute: number[] = [];
    for (let minute = 1; minute <= 10; minute++) {
      const before = list.mock.calls.length;
      await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
      perMinute.push(list.mock.calls.length - before);
    }
    // At 0, 2, 7 and 22 s, then each minute.
    expect(perMinute).toEqual([4, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(onRoomListed).not.toHaveBeenCalled();
    pulls = false;
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
    expect(onRoomListed).toHaveBeenCalledOnce();
    // The next wait starts over at the shortest gap.
    pulls = true;
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    const listed = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0] + ROOM_CHECK_GAPS_MS[1]);
    expect(list.mock.calls.length - listed).toBe(3);
    done();
  });

  it("makes no listing for a Room after nothing usable once an agent asked again and the only one waiting left", async () => {
    seed();
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing: UNUSABLE_LISTING }));
    await r.requestRefresh(WORKSPACE);
    expect(list).toHaveBeenCalledTimes(1);
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    done();
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("makes no listing for a Room after nothing usable when agents only asked as its check listed", async () => {
    seed();
    let release!: () => void;
    const { r, list } = roomRosters(async () => {
      if (list.mock.calls.length === 1) await new Promise<void>((resolve) => (release = resolve));
      return { kind: "answered", listing: UNUSABLE_LISTING };
    });
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    r.checkRoom(WORKSPACE);
    release();
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("makes no listing for a Room after nothing usable when an agent only asks", async () => {
    seed();
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing: UNUSABLE_LISTING }));
    await r.requestRefresh(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("keeps a home's paced listing after no answer once the agent waiting on its Rooms leaves", async () => {
    seed();
    const { r, list } = roomRosters(async () => failing);
    await r.requestRefresh(WORKSPACE);
    const done = r.waitRoom(WORKSPACE);
    done();
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("keeps a paced listing the home asked for after the agent waiting on its Rooms leaves", async () => {
    seed();
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing: UNUSABLE_LISTING }));
    await r.requestRefresh(WORKSPACE);
    const done = r.waitRoom(WORKSPACE);
    await expect(r.requestRefresh(WORKSPACE)).resolves.toBe("paced");
    done();
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("wakes no agent on a later listing once the only one asking had its check overlapped", async () => {
    seed();
    let overlap = true;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (overlap) r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    overlap = false;
    r.sharesChanged(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).not.toHaveBeenCalled();
  });

  it("makes no Room check after a wake until an agent asks again, though one still waits", async () => {
    seed();
    let overlap = false;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (overlap) r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(onRoomListed).toHaveBeenCalledTimes(1);
    overlap = true;
    r.sharesChanged(WORKSPACE);
    await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS - 1);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("leaves no timer behind for an agent that only asks within its gap, or once a home closes", async () => {
    seed();
    const { r } = roomRosters(async () => {
      r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    r.checkRoom(WORKSPACE);
    expect(vi.getTimerCount()).toBe(0);
    r.waitRoom(WORKSPACE);
    expect(vi.getTimerCount()).toBe(1);
    r.close(WORKSPACE);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Each of a waiting agent's checks overlaps a pull, until a pull that
  // brought changes lists the Room in, `at` ms after it asked.
  async function wokenWhileChecksWait(at: number) {
    let overlap = true;
    const { r, list, onRoomListed } = roomRosters(async () => {
      if (overlap) r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    const done = r.waitRoom(WORKSPACE);
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(at);
    const listed = list.mock.calls.length;
    overlap = false;
    await r.pulled(WORKSPACE, false, true);
    expect(list).toHaveBeenCalledTimes(listed + 1);
    expect(onRoomListed).toHaveBeenCalledOnce();
    return { r, list, onRoomListed, done, listed: listed + 1 };
  }

  it("checks a Room on its first gap after a listing lets it in, not when the check before was due", async () => {
    seed();
    // Checks at 0, 2, 7 and 22 s; the next was due at 82 s.
    const { r, list, done, listed } = await wokenWhileChecksWait(25_000);
    await vi.advanceTimersByTimeAsync(1_000);
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(listed + 1);
    done();
  });

  it("makes no check it had due once a listing lets a Room in and no agent asks again", async () => {
    seed();
    const { r, list, done, listed } = await wokenWhileChecksWait(500);
    r.pullStarting(WORKSPACE)();
    await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
    expect(list).toHaveBeenCalledTimes(listed);
    done();
  });

  it("goes on checking a Room for the agent still waiting when another's wait ends twice", async () => {
    seed();
    const { r, list } = roomRosters(async () => {
      r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    const watch = r.waitRoom(WORKSPACE);
    const thread = r.waitRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    watch();
    watch();
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0]);
    expect(list).toHaveBeenCalledTimes(2);
    thread();
  });

  it("lists again for a Room's write after a pull once a listing answers after one with nothing usable", async () => {
    seed();
    let listing: RosterListing = UNUSABLE_LISTING;
    const { r, list } = roomRosters(async () => ({ kind: "answered", listing }));
    await r.relist(WORKSPACE);
    listing = usable;
    await r.relist(WORKSPACE);
    expect(list).toHaveBeenCalledTimes(2);
    r.pullStarting(WORKSPACE)();
    expect(await r.forRoom(WORKSPACE)).toMatchObject({ kind: "owner" });
    expect(list).toHaveBeenCalledTimes(3);
  });

  describe("homes on one account", () => {
    const LIST_MS = 300;
    // Homes on the relay account `remote`, and one on another account.
    function homesOn(count: number) {
      const homes = Array.from({ length: count }, (_, index) => `ws-home-${index}`);
      for (const workspaceId of homes)
        store.register({
          workspaceId,
          rootPath: `/${workspaceId}`,
          kind: "personal",
          mode: "local-first",
          remote,
        });
      store.register({
        workspaceId: "ws-elsewhere",
        rootPath: "/elsewhere",
        kind: "personal",
        mode: "local-first",
        remote: { ...remote, ownerUserId: "u-other" },
      });
      const woken = new Map<string, Array<() => void>>();
      const listed: Array<{ workspaceId: string; atMs: number }> = [];
      const r = createShareRosters({
        findWorkspace: store.find,
        saveRoster: store.setShareRoster,
        markRosterPulled: store.markShareRosterPulled,
        listRoster: async (workspace) => {
          listed.push({ workspaceId: workspace.workspaceId, atMs: Date.now() });
          await new Promise((resolve) => setTimeout(resolve, LIST_MS));
          return { kind: "answered", listing: usable };
        },
        localUserId: async () => null,
        localPersonId: async () => null,
        syncHistory: async () => "never-synced",
        logError: vi.fn(),
        onRoomListed: (workspaceId) => {
          wakes.push({ workspaceId, atMs: Date.now() - start });
          for (const wake of woken.get(workspaceId)?.splice(0) ?? []) wake();
        },
        nowMs: () => Date.now(),
      });
      const wakes: Array<{ workspaceId: string; atMs: number }> = [];
      // When each home listed, in ms from the start.
      const listedAt = (workspaceId: string) =>
        listed.filter((row) => row.workspaceId === workspaceId).map(({ atMs }) => atMs - start);
      // An agent asks for a Room's check after a pull, and waits until it is woken.
      const asks = (workspaceId: string): Promise<number> => {
        const askedAt = Date.now();
        r.pullStarting(workspaceId)();
        r.checkRoom(workspaceId);
        const done = r.waitRoom(workspaceId);
        return new Promise((resolve) => {
          woken.set(workspaceId, [
            ...(woken.get(workspaceId) ?? []),
            () => {
              done();
              resolve(Date.now() - askedAt);
            },
          ]);
        });
      };
      const perMinute = (minutes: number) =>
        Array.from(
          { length: minutes },
          (_, minute) =>
            listed.filter(
              ({ workspaceId, atMs }) =>
                workspaceId !== "ws-elsewhere" &&
                atMs >= start + minute * SHARE_ROSTER_FRESH_MS &&
                atMs < start + (minute + 1) * SHARE_ROSTER_FRESH_MS,
            ).length,
        );
      const start = Date.now();
      return { homes, r, listed, listedAt, wakes, asks, perMinute };
    }

    // A burst of 10, then one every 4 s: by the end of each minute, at most
    // 10 and 15 for each minute so far.
    function withinAllowance(minutes: number[]) {
      let listings = 0;
      minutes.forEach((inMinute, minute) => {
        listings += inMinute;
        expect(listings).toBeLessThanOrEqual(10 + 15 * (minute + 1));
      });
    }

    it("checks five homes' Rooms within one allowance as each gets a request every 4 s, serving each in turn", async () => {
      const { homes, asks, perMinute } = homesOn(5);
      const waits: Array<Promise<number>> = [];
      // Each request comes up to 0.9 s after its 4 s.
      for (let at = 0; at < 5 * SHARE_ROSTER_FRESH_MS; at += 4_000)
        homes.forEach((workspaceId, home) =>
          setTimeout(
            () => waits.push(asks(workspaceId)),
            at + (((home * 7 + at / 4_000) * 13) % 10) * 100,
          ),
        );
      await vi.advanceTimersByTimeAsync(6 * SHARE_ROSTER_FRESH_MS);
      const minutes = perMinute(5);
      withinAllowance(minutes);
      // Each home's turn comes once every five, 4 s apart, and once more when
      // a pull overlaps its listing.
      const waited = await Promise.all(waits);
      const longest = Math.max(...waited);
      const median = waited.sort((a, b) => a - b)[Math.floor(waited.length / 2)]!;
      expect(median).toBeLessThanOrEqual(5 * 4_000);
      expect(longest).toBeLessThanOrEqual(2 * 5 * 4_000 + LIST_MS);
    });

    it("keeps a caller that asks every second while pulls go on within the allowance", async () => {
      const { homes, r, perMinute } = homesOn(1);
      const [home] = homes as [string];
      const pull = setInterval(() => {
        const end = r.pullStarting(home);
        setTimeout(end, 100);
      }, 1_500);
      const poll = setInterval(() => r.checkRoom(home), 1_000);
      await vi.advanceTimersByTimeAsync(5 * SHARE_ROSTER_FRESH_MS);
      clearInterval(pull);
      clearInterval(poll);
      const minutes = perMinute(5);
      withinAllowance(minutes);
    });

    it("checks a Room at once for a home on another account while this one's allowance is spent", async () => {
      const { homes, listed, asks } = homesOn(10);
      for (const workspaceId of homes) void asks(workspaceId);
      await vi.advanceTimersByTimeAsync(0);
      expect(listed).toHaveLength(10);
      void asks(homes[0]!);
      void asks("ws-elsewhere");
      await vi.advanceTimersByTimeAsync(LIST_MS + ROOM_CHECK_GAPS_MS[0]);
      expect(listed.map(({ workspaceId }) => workspaceId).slice(10)).toEqual(["ws-elsewhere"]);
    });

    it("lists a Room check whose turn comes during a pull once the pull ends", async () => {
      const { homes, r, listedAt, asks } = homesOn(11);
      const last = homes[10]!;
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      const waited = asks(last);
      await vi.advanceTimersByTimeAsync(3_900);
      const pullEnds = r.pullStarting(last);
      await vi.advanceTimersByTimeAsync(600);
      pullEnds();
      await vi.advanceTimersByTimeAsync(LIST_MS);
      expect(listedAt(last)).toEqual([4_500]);
      await expect(waited).resolves.toBe(4_500 + LIST_MS);
    });

    it("gives the next home a turn a home no longer needs once a pull's listing woke it", async () => {
      const { homes, r, listedAt, asks } = homesOn(12);
      const [, , , , , , , , , , home, next] = homes as [...string[], string, string];
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      void asks(home);
      void asks(next);
      await vi.advanceTimersByTimeAsync(2_000);
      r.pullStarting(home)();
      void r.pulled(home, false, true);
      await vi.advanceTimersByTimeAsync(LIST_MS);
      expect(listedAt(home)).toEqual([2_000]);
      await vi.advanceTimersByTimeAsync(2_000 - LIST_MS);
      expect(listedAt(next)).toEqual([4_000]);
      expect(listedAt(home)).toEqual([2_000]);
    });

    it("gives the next home the turn of a home whose listing is under way, which its check joins", async () => {
      const { homes, r, listedAt, asks } = homesOn(12);
      const [, , , , , , , , , , home, next] = homes as [...string[], string, string];
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      const waited = asks(home);
      void asks(next);
      await vi.advanceTimersByTimeAsync(3_900);
      r.sharesChanged(home);
      await vi.advanceTimersByTimeAsync(100);
      expect(listedAt(next)).toEqual([4_000]);
      await vi.advanceTimersByTimeAsync(LIST_MS);
      await expect(waited).resolves.toBe(3_900 + LIST_MS);
      expect(listedAt(home)).toEqual([3_900]);
    });

    it("joins a listing that starts while its check waits for a pull after its turn", async () => {
      const { homes, r, listedAt, asks } = homesOn(11);
      const home = homes[10]!;
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      void asks(home);
      await vi.advanceTimersByTimeAsync(3_900);
      const pullEnds = r.pullStarting(home);
      await vi.advanceTimersByTimeAsync(400);
      r.sharesChanged(home);
      await vi.advanceTimersByTimeAsync(200);
      pullEnds();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(listedAt(home)).toEqual([4_300]);
    });

    it("lists on its turn for an agent that asked while another waited, once that one left", async () => {
      const { homes, r, listedAt, asks } = homesOn(11);
      const home = homes[10]!;
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      r.pullStarting(home)();
      const done = r.waitRoom(home);
      r.checkRoom(home);
      done();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(listedAt(home)).toEqual([4_000]);
    });

    it("gives the next home a turn a home no longer needs once its only waiting agent left", async () => {
      const { homes, r, listedAt, asks } = homesOn(12);
      const [, , , , , , , , , , home, next] = homes as [...string[], string, string];
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      r.pullStarting(home)();
      const done = r.waitRoom(home);
      void asks(next);
      await vi.advanceTimersByTimeAsync(2_000);
      done();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(listedAt(next)).toEqual([4_000]);
      await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
      expect(listedAt(home)).toEqual([]);
    });

    it("wakes an agent at once for a home that needs no check while its account's allowance is spent", async () => {
      const { homes, r, wakes, asks } = homesOn(12);
      const [, , , , , , , , , , home, next] = homes as [...string[], string, string];
      void r.forRoom(home);
      await vi.advanceTimersByTimeAsync(LIST_MS);
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      void asks(next);
      await vi.advanceTimersByTimeAsync(LIST_MS);
      wakes.length = 0;
      r.waitRoom(home);
      r.checkRoom(home);
      await vi.advanceTimersByTimeAsync(0);
      expect(wakes.map(({ workspaceId }) => workspaceId)).toEqual([home]);
    });

    it("keeps a separate allowance for the same owner on another server", async () => {
      const { homes, listedAt, asks } = homesOn(10);
      store.register({
        workspaceId: "ws-other-server",
        rootPath: "/other-server",
        kind: "personal",
        mode: "local-first",
        remote: { ...remote, serverUrl: "https://other.dohc.test" },
      });
      for (const workspaceId of homes) void asks(workspaceId);
      void asks("ws-other-server");
      await vi.advanceTimersByTimeAsync(0);
      expect(listedAt("ws-other-server")).toEqual([0]);
    });

    it("counts a paused home's Room checks against its account's allowance", async () => {
      const { homes, listed, asks } = homesOn(10);
      store.register({
        workspaceId: "ws-paused",
        rootPath: "/paused",
        kind: "personal",
        mode: "local-first",
        pausedRemote: remote,
      });
      for (const workspaceId of homes) void asks(workspaceId);
      void asks("ws-paused");
      await vi.advanceTimersByTimeAsync(0);
      expect(listed.map(({ workspaceId }) => workspaceId)).not.toContain("ws-paused");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(listed.at(-1)).toEqual({ workspaceId: "ws-paused", atMs: Date.now() });
    });

    it("lets no more than 10 Room checks list at once after a quiet spell", async () => {
      const { homes, listed, asks } = homesOn(12);
      void asks(homes[0]!);
      await vi.advanceTimersByTimeAsync(10 * SHARE_ROSTER_FRESH_MS);
      expect(listed).toHaveLength(1);
      for (const workspaceId of homes.slice(1)) void asks(workspaceId);
      await vi.advanceTimersByTimeAsync(0);
      expect(listed).toHaveLength(11);
    });

    it("gives a closing home's turn to the next home on its account", async () => {
      const { homes, r, listed, asks } = homesOn(12);
      for (const workspaceId of homes) void asks(workspaceId);
      await vi.advanceTimersByTimeAsync(0);
      expect(listed).toHaveLength(10);
      r.close("ws-home-10");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(listed.slice(10).map(({ workspaceId }) => workspaceId)).toEqual(["ws-home-11"]);
      await vi.advanceTimersByTimeAsync(SHARE_ROSTER_FRESH_MS);
      expect(listed.map(({ workspaceId }) => workspaceId)).not.toContain("ws-home-10");
    });

    it("takes the outcome of a listing that starts while a Room check waits its turn", async () => {
      const { homes, r, listed, asks } = homesOn(11);
      const last = homes[10]!;
      for (const workspaceId of homes.slice(0, 10)) void asks(workspaceId);
      const woken = asks(last);
      await vi.advanceTimersByTimeAsync(0);
      expect(listed.map(({ workspaceId }) => workspaceId)).not.toContain(last);
      await vi.advanceTimersByTimeAsync(3_900);
      r.sharesChanged(last);
      await vi.advanceTimersByTimeAsync(LIST_MS + 4_000);
      await woken;
      expect(listed.filter(({ workspaceId }) => workspaceId === last)).toHaveLength(1);
    });
  });

  it("wakes an agent that asks as the check's last listing ends", async () => {
    seed();
    let release = () => {};
    const { r, list, onRoomListed } = roomRosters(
      () =>
        new Promise<RosterAnswer>((resolve) => {
          release = () => resolve({ kind: "answered", listing: usable });
        }),
    );
    r.pullStarting(WORKSPACE)();
    // This agent read the Room before the listing ended, and asks once it has.
    onRoomListed.mockImplementationOnce(() => r.checkRoom(WORKSPACE));
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRoomListed).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledOnce();
  });

  it("lists again for a share's check, even when fresh, and knows no one when that listing gets no answer or a pull overlaps it", async () => {
    seed();
    const listing = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };
    let answer = async (): Promise<RosterAnswer> => ({ kind: "answered", listing });
    const { rosters: r, list } = rosters(() => answer());
    expect(await r.forRun(WORKSPACE)).toMatchObject({ kind: "owner" });
    expect(await r.forShare(WORKSPACE)).toMatchObject({ kind: "owner" });
    expect(list).toHaveBeenCalledTimes(2);
    // The saved roster doesn't stand in.
    answer = async () => failing;
    expect(await r.forShare(WORKSPACE)).toEqual(unchecked(failing.next));
    // A pull starts during each listing.
    answer = async () => {
      r.pullStarting(WORKSPACE)();
      return { kind: "answered", listing };
    };
    expect(await r.forShare(WORKSPACE)).toMatchObject({ kind: "unknown" });
    expect(list).toHaveBeenCalledTimes(5);
    // A pull running before it lists ends first, so it doesn't overlap.
    answer = async () => ({ kind: "answered", listing });
    const endPull = r.pullStarting(WORKSPACE);
    const checked = r.forShare(WORKSPACE);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(5);
    endPull();
    expect(await checked).toMatchObject({ kind: "owner" });
    expect(list).toHaveBeenCalledTimes(6);
  });

  it("waits for a pull that starts during a share's listing before listing again", async () => {
    seed();
    const listing = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };
    let endPull: (() => void) | null = null;
    const { rosters: r, list } = rosters(async () => {
      endPull ??= r.pullStarting(WORKSPACE);
      return { kind: "answered", listing };
    });
    const checked = r.forShare(WORKSPACE);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(1);
    endPull!();
    expect(await checked).toMatchObject({ kind: "owner" });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("waits ten seconds at most for a running pull before a share's listing", async () => {
    seed();
    const listing = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };
    const { rosters: r, list } = rosters(async () => ({ kind: "answered", listing }));
    r.pullStarting(WORKSPACE);
    const checked = r.forShare(WORKSPACE);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(1);
    // The pull overlapped that listing, so it waits again and lists once more.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await checked).toMatchObject({ kind: "unknown" });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("lets a share's check stop waiting for a pull when the workspace closes", async () => {
    seed();
    const { rosters: r, list } = rosters(async () => failing);
    r.pullStarting(WORKSPACE);
    const checked = r.forShare(WORKSPACE);
    r.close(WORKSPACE);
    expect(await checked).toMatchObject({ kind: "unknown" });
    expect(list).not.toHaveBeenCalled();
  });

  it("refuses the pull when the mark cannot be saved, and names the write", async () => {
    seed();
    let fail = true;
    const { rosters: r } = rosters(
      async () => failing,
      store.setShareRoster,
      (id) => {
        if (fail) throw new Error("disk full");
        store.markShareRosterPulled(id);
      },
    );
    expect(() => r.pullStarting(WORKSPACE)).toThrow(
      "dohc did not pull because it could not save the share roster's pull mark to the workspace registry: disk full",
    );
    const diskFull = unchecked("Check that your disk has free space, then try again.");
    expect(await r.forRun(WORKSPACE)).toEqual(diskFull);
    expect(await r.forRun(WORKSPACE), "the write failure resolved itself").toEqual(diskFull);
    fail = false;
    r.pullStarting(WORKSPACE)();
    expect(await r.forRun(WORKSPACE)).toEqual(unchecked(failing.next));
  });
});

describe("a shared workspace forgotten and attached again", () => {
  const trip = { path: "Trip", name: "Trip" };
  // Steps Ana could have written into Trip/automations.yaml: one that acts
  // as the owner, and one that changes a Collection only the owner can edit.
  const steps: ReachStep[] = [
    { kind: "personal", person: { userId: "u-owner", name: "you" } },
    { kind: "change-records", collection: { path: "Budget", name: "Budget" } },
    { kind: "change-records", collection: trip },
  ];

  it("stops a collaborator's steps until the workspace syncs again, then checks them against its grants", async () => {
    const root = await createTestScratch("dohc-reattach-");
    const store = createRegistryStore(
      join(await createTestScratch("dohc-reattach-registry-"), "workspaces.json"),
    );
    const listing = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };
    let now = 0;
    const rosters = createShareRosters({
      findWorkspace: store.find,
      saveRoster: store.setShareRoster,
      markRosterPulled: store.markShareRosterPulled,
      listRoster: async () => ({ kind: "answered", listing }),
      localUserId: async () => "u-owner",
      localPersonId: async () => null,
      syncHistory: (workspace) => readSyncHistory(workspace.rootPath),
      logError: vi.fn(),
      nowMs: () => now,
    });
    const check = async () =>
      checkAutomationReach(await rosters.forRun(WORKSPACE), {
        id: "a",
        collection: trip,
        codeFiles: [],
        steps,
      });

    await mkdir(join(root, ".dohc"));
    await recordNeverSynced(root, { installId: "install-here", label: "This Mac" });
    store.register({
      workspaceId: WORKSPACE,
      rootPath: root,
      kind: "personal",
      mode: "local-first",
    });
    await recordSynced(root);
    store.setRemote(WORKSPACE, remote);
    const shared = await check();
    expect(shared.map((reach) => reach.allowed)).toEqual([false, false, true]);

    store.remove(WORKSPACE);
    store.register({
      workspaceId: WORKSPACE,
      rootPath: root,
      kind: "personal",
      mode: "local-first",
    });
    const reason =
      "dohc could not check who can edit Trip. Sync this workspace in Settings › Sync and sharing, then try again.";
    expect(await check()).toEqual(steps.map(() => ({ allowed: false, reason })));

    const record = join(root, ".dohc", "sync-history.json");
    const synced = await readFile(record, "utf8");
    await writeFile(record, synced.slice(0, 10));
    expect(await check()).toEqual(steps.map(() => ({ allowed: false, reason })));
    await rm(record);
    await mkdir(record);
    expect(await check()).toEqual(steps.map(() => ({ allowed: false, reason })));
    await rm(record, { recursive: true });
    await writeFile(record, synced);

    store.setRemote(WORKSPACE, remote);
    expect(await check()).toEqual(steps.map(() => expect.objectContaining({ allowed: false })));
    now += SHARE_ROSTER_FRESH_MS;
    expect(await check()).toEqual(shared);
  });
});
