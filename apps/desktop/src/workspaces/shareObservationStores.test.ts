import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { createRegistryStore, type RegistryEntry } from "./registryStore";
import { createShareRosterStore } from "./shareRosterStore";
import {
  createReceivedShareAcquisition,
  createReceivedShareStore,
  type ReceivedScope,
} from "./receivedShareStore";
import {
  readReceivedShareListing,
  reconcileRecipientSharesAfterLookup,
} from "./recipientShareReconciliation";
import { deferred } from "../testing/deferred";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    openSync: vi.fn(actual.openSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const workspace: RegistryEntry = {
  workspaceId: "w",
  rootPath: "/work",
  kind: "personal",
  mode: "local-first",
  remote: { serverUrl: "https://relay.test", ownerUserId: "owner" },
};
const grant = {
  shareId: "share",
  generation: 1,
  status: "active" as const,
  granterUserId: "owner",
  granterEmail: null,
  subjectName: null,
  sharerName: null,
  grantId: "g",
  recipientUserId: "friend",
  recipientEmail: "friend@test.dev",
  selector: { paths: ["Notes"], versionId: null },
  access: "view" as const,
};
const listing = { grants: [grant], links: [], formerGrants: [], endedGrants: [] };
const row = (shareId = "s") => ({
  shareId,
  grantId: "g",
  granterUserId: "owner",
  granterEmail: "owner@test.dev",
  generation: 1,
  createdAtMs: 1,
  genericChatWritable: false,
  selector: { paths: ["Notes"], versionId: null },
  access: "view",
});
const inventory = () => ({ received: [row()], removed: [] });
let directory: string;

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  directory = await createTestScratch("dohc-share-observations-");
});

describe("per-workspace roster storage", () => {
  it("strips unknown fields on save and rejects old file shapes, including empty rosters", () => {
    const files = createShareRosterStore(join(directory, "rosters"));
    const unsafe = {
      ...listing,
      token: "secret",
      grants: [
        { ...grant, credentials: "secret", browserInvitationUrl: "secret", shareCode: "secret" },
      ],
    };
    const saved = files.save(workspace, unsafe, false, 100);
    files.markPulled({ ...workspace, shareRoster: { ...saved, ...unsafe } });
    expect(readFileSync(files.file(workspace), "utf8")).not.toContain("secret");
    expect(createShareRosterStore(join(directory, "rosters")).read(workspace)?.grants).toEqual([
      grant,
    ]);
    for (const old of [listing, { ...listing, grants: [] }]) {
      writeFileSync(files.file(workspace), JSON.stringify({ ...old, version: 1, listedAtMs: 100 }));
      expect(createShareRosterStore(join(directory, "rosters")).read(workspace)).toBeUndefined();
    }
  });

  it("partitions by owner and relay, survives re-rooting, and deletes the roster on removal", () => {
    const registry = createRegistryStore(join(directory, "workspaces.json"));
    registry.register(workspace);
    registry.setShareRoster("w", listing, false, 123);
    const files = createShareRosterStore(join(directory, "share-rosters"));
    expect(files.file({ ...workspace, rootPath: "/copy" })).toBe(files.file(workspace));
    expect(files.read({ ...workspace, rootPath: "/copy" })?.listedAtMs).toBe(123);
    expect(
      files.read({ ...workspace, remote: { ...workspace.remote!, ownerUserId: "another" } }),
    ).toBeUndefined();
    expect(
      files.read({
        ...workspace,
        remote: { ...workspace.remote!, serverUrl: "https://elsewhere.test" },
      }),
    ).toBeUndefined();
    registry.remove("w");
    expect(readdirSync(join(directory, "share-rosters"))).toEqual([]);
    registry.register(workspace);
    expect(registry.find("w")?.shareRoster).toBeUndefined();
  });
});

describe("account received observations", () => {
  function harness() {
    const store = createReceivedShareStore(join(directory, "received"));
    let scope: ReceivedScope | null = {
      userId: "friend",
      relayUrl: "https://relay.test",
      generation: 1,
    };
    let mono = 0;
    let wall = 100;
    const list = vi.fn(async (_scope: ReceivedScope): Promise<unknown> => inventory());
    const onLive = vi.fn(async () => undefined);
    const logError = vi.fn();
    const acquisition = () =>
      createReceivedShareAcquisition({
        store,
        scope: () => scope,
        list,
        onLive,
        logError,
        nowMs: () => mono,
        wallNowMs: () => wall,
      });
    return {
      store,
      list,
      onLive,
      logError,
      acquisition,
      scope: () => scope!,
      switch: (next: ReceivedScope | null) => {
        scope = next;
      },
      advance: (ms: number) => {
        mono += ms;
        wall += ms;
      },
      setWall: (ms: number) => {
        wall = ms;
      },
    };
  }

  it.each([
    null,
    { userId: "other", relayUrl: "https://relay.test", generation: 2 },
    { userId: "friend", relayUrl: "https://other.test", generation: 2 },
  ])(
    "deletes the previous account file on sign-out or account/relay switch to %j",
    async (next) => {
      const h = harness();
      const a = h.acquisition();
      await a.refresh();
      const previous = h.scope();
      const response = deferred<unknown>();
      h.advance(60_000);
      h.list.mockImplementationOnce(() => response.promise);
      const pending = a.refresh();
      h.switch(next);
      a.credentialsChanged(next);
      expect(createReceivedShareStore(join(directory, "received")).read(previous)).toBeNull();
      response.resolve(inventory());
      await pending;
      expect(createReceivedShareStore(join(directory, "received")).read(previous)).toBeNull();
      expect(h.onLive).toHaveBeenCalledOnce();
      expect(a.observation().freshness).toBe("unknown");
    },
  );

  it("rejects an old credential generation, account or relay before saving or reconciling", async () => {
    for (const next of [
      { userId: "friend", relayUrl: "https://relay.test", generation: 2 },
      { userId: "other", relayUrl: "https://relay.test", generation: 1 },
      { userId: "friend", relayUrl: "https://other.test", generation: 1 },
    ]) {
      const h = harness();
      const a = h.acquisition();
      const answer = deferred<unknown>();
      h.list.mockImplementationOnce(() => answer.promise);
      const oldScope = h.scope();
      const pending = a.refresh();
      h.switch(next);
      answer.resolve(inventory());
      await pending;
      expect(h.store.read(oldScope)).toBeNull();
      expect(h.onLive).not.toHaveBeenCalled();
      expect(a.observation().freshness).toBe("unknown");
    }
  });
});

it("keeps every ended copy ended when a local removal supersedes live acquisition or exact confirmation", async () => {
  const credentials = {
    userId: "friend",
    email: "friend@test.dev",
    relayUrl: "https://relay.test",
    serverUrl: "https://account.test",
    token: "secret",
  };
  for (const phase of ["inventory", "exact"] as const) {
    const registry = createRegistryStore(join(directory, phase, "workspaces.json"));
    const selector = { paths: ["Notes"], versionId: null, access: "view" as const };
    registry.register({
      ...workspace,
      shareView: {
        shareId: "s",
        granterEmail: null,
        genericChatWritable: false,
        relayUrl: credentials.relayUrl,
        grantedSelector: selector,
        ended: true,
      },
      shareMounts: [
        {
          shareId: "s",
          label: "Notes",
          granterEmail: null,
          recipientEmail: credentials.email,
          relayUrl: credentials.relayUrl,
          grantedSelector: selector,
          ended: true,
        },
      ],
      sharedChannels: [
        {
          shareId: "s",
          channelWireId: "wire",
          access: "read-only",
          granterEmail: null,
          relayUrl: credentials.relayUrl,
          recipientUserId: "friend",
          ended: true,
        },
      ],
    });
    const listingReady = deferred<unknown>();
    const exactReady = deferred<unknown>();
    const lookupStarted = deferred<void>();
    const acquisition = createReceivedShareAcquisition({
      store: createReceivedShareStore(join(directory, phase, "received")),
      scope: () => ({ ...credentials, generation: 1 }),
      list: () => listingReady.promise,
      logError: vi.fn(),
      onLive: async (inventory, _scope, isCurrent) => {
        const parsed = readReceivedShareListing(inventory)!;
        await reconcileRecipientSharesAfterLookup({
          listing: parsed,
          credentials,
          currentEntry: () => registry.find("w"),
          updateEntry: (reconcile) => registry.reconcileRecipientShares("w", reconcile),
          isCurrent,
          lookupShare: () => {
            lookupStarted.resolve();
            return exactReady.promise;
          },
        });
      },
    });
    const pending = acquisition.refresh();
    if (phase === "inventory") acquisition.invalidate();
    listingReady.resolve(inventory());
    if (phase === "exact") {
      await lookupStarted.promise;
      acquisition.invalidate();
      registry.reconcileRecipientShares("w", (entry) => ({
        ...entry,
        shareView: { ...entry.shareView!, ended: true },
      }));
    }
    exactReady.resolve({ ok: true, ...row() });
    await pending;
    expect(registry.find("w")?.shareView?.ended).toBe(true);
    expect(registry.find("w")?.shareMounts?.[0]?.ended).toBe(true);
    expect(registry.find("w")?.sharedChannels?.[0]?.ended).toBe(true);
  }
});

describe("a mount's level after the received list is read", () => {
  const credentials = {
    userId: "friend",
    email: "friend@test.dev",
    relayUrl: "https://relay.test",
    serverUrl: "https://account.test",
    token: "secret",
  };
  const edit = { ...row(), access: "edit" };
  function mounted(name: string, recipientEmail = credentials.email) {
    const registry = createRegistryStore(join(directory, name, "workspaces.json"));
    registry.register({
      ...workspace,
      shareMounts: [
        {
          shareId: "s",
          label: "Notes",
          granterEmail: null,
          recipientEmail,
          relayUrl: credentials.relayUrl,
          grantedSelector: { paths: ["Notes"], versionId: null, access: "view" },
        },
      ],
    });
    const list = vi.fn(async (): Promise<unknown> => ({ received: [edit], removed: [] }));
    let mono = 0;
    const acquisition = createReceivedShareAcquisition({
      store: createReceivedShareStore(join(directory, name, "received")),
      scope: () => ({ ...credentials, generation: 1 }),
      list,
      logError: vi.fn(),
      nowMs: () => mono,
      onLive: async (inventory, _scope, isCurrent) => {
        await reconcileRecipientSharesAfterLookup({
          listing: readReceivedShareListing(inventory)!,
          credentials,
          currentEntry: () => registry.find("w"),
          updateEntry: (reconcile) => registry.reconcileRecipientShares("w", reconcile),
          isCurrent,
          lookupShare: async () => ({ ok: true, ...edit }),
        });
      },
    });
    return {
      list,
      acquisition,
      pinned: () => registry.find("w")?.shareMounts?.[0]?.grantedSelector,
      advance: (ms: number) => {
        mono += ms;
      },
    };
  }

  it("follows the level the list states, to Edit and back to View", async () => {
    const h = mounted("follows");
    await h.acquisition.refresh();
    expect(h.pinned()).toEqual({ paths: ["Notes"], versionId: null, access: "edit" });
    h.advance(60_000);
    h.list.mockResolvedValue(inventory());
    await h.acquisition.refresh();
    expect(h.pinned()).toEqual({ paths: ["Notes"], versionId: null, access: "view" });
    expect(h.list).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the read fails", () => Promise.reject(new Error("offline"))],
    [
      "the share ended",
      async () => ({
        received: [],
        removed: [{ shareId: "s", grantId: "g", removedAtMs: 5, message: "Removed." }],
      }),
    ],
  ])("keeps the pinned level when %s", async (name, answer) => {
    const h = mounted(name);
    h.list.mockImplementation(answer);
    await h.acquisition.refresh();
    expect(h.pinned()).toEqual({ paths: ["Notes"], versionId: null, access: "view" });
  });
});
