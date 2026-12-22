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
    // Asked again at once, the next check waits out the gap.
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0] - 1);
    expect(list).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(4);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRoomListed).toHaveBeenCalledTimes(2);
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
      for (let elapsed = 0; elapsed < SHARE_ROSTER_FRESH_MS; elapsed += 100) {
        r.checkRoom(WORKSPACE);
        r.checkRoom(WORKSPACE);
        await vi.advanceTimersByTimeAsync(100);
      }
      // One check, then the paced listing a minute after it.
      expect(list).toHaveBeenCalledTimes(2);
      expect(onRoomListed).not.toHaveBeenCalled();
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

  it("checks a Room again after its gap for an agent that asked while the last check listed", async () => {
    seed();
    let asks = 1;
    const { r, list } = roomRosters(async () => {
      r.pullStarting(WORKSPACE)();
      if (asks-- > 0) r.checkRoom(WORKSPACE);
      return { kind: "answered", listing: usable };
    });
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ROOM_CHECK_GAPS_MS[0]);
    expect(list).toHaveBeenCalledTimes(2);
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

  it("starts a Room check after the listing under way, and lists at once when a pull came during it", async () => {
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
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    expect(onRoomListed).toHaveBeenCalledOnce();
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
