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
  createHistoryLabels,
  reachRosterFor,
  SHARE_ROSTER_FRESH_MS,
} from "./shareRoster";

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

  it("checks a Room again without pacing, one check at a time, and says when a listing answers", async () => {
    seed();
    const listing = { grants: [ana], links: [], formerGrants: [], endedGrants: [] };
    let release = () => {};
    const list = vi.fn(
      () =>
        new Promise<RosterAnswer>((resolve) => {
          release = () => resolve({ kind: "answered", listing });
        }),
    );
    const onRoomListed = vi.fn();
    const r = createShareRosters({
      findWorkspace: store.find,
      saveRoster: store.setShareRoster,
      markRosterPulled: store.markShareRosterPulled,
      listRoster: list,
      localUserId: async () => null,
      localPersonId: async () => null,
      syncHistory: async () => "never-synced",
      logError: vi.fn(),
      onRoomListed,
      nowMs: () => now,
    });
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
    // A pull overlaps a check's listing: the check waits for it and lists
    // once more, however many reads asked.
    r.pullStarting(WORKSPACE)();
    r.checkRoom(WORKSPACE);
    await vi.advanceTimersByTimeAsync(0);
    const endPull = r.pullStarting(WORKSPACE);
    r.checkRoom(WORKSPACE);
    release();
    await vi.advanceTimersByTimeAsync(0);
    r.checkRoom(WORKSPACE);
    endPull();
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(5);
    expect(r.observation(WORKSPACE).pulled).toBeUndefined();
    expect(onRoomListed).toHaveBeenCalledTimes(3);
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
