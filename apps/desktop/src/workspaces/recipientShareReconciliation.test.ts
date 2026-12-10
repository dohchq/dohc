import { join } from "node:path";
import { createRegistryStore } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { describe, expect, it, vi } from "vitest";
import type { CloudCredentials } from "./cloudCredentialStore";
import {
  exactReceivedShareIsActive,
  reconcileRecipientSharesAfterLookup,
  recipientShareNeedsRecheck,
  readReceivedShareListing,
  reconcileRecipientShares,
  type ReceivedShareListing,
} from "./recipientShareReconciliation";
import type { JoinedSharedChannel, RegistryEntry, ShareMountRecord } from "./registryStore";
import type { ShareViewSelector } from "./shareViewInfo";
import { workspaceSummaryFor } from "./workspaceSummaryProjection";

const credentials: CloudCredentials = {
  serverUrl: "https://account.test",
  relayUrl: "https://relay.test",
  token: "token",
  userId: "member",
  email: "member@test.example",
};
const selector = { paths: ["docs"], versionId: null, access: "view" as const };

function mount(shareId: string, overrides: Partial<ShareMountRecord> = {}): ShareMountRecord {
  return {
    shareId,
    label: shareId,
    granterEmail: "owner@test.example",
    relayUrl: credentials.relayUrl!,
    recipientEmail: credentials.email,
    grantedSelector: selector,
    ...overrides,
  };
}

function channel(
  shareId: string,
  overrides: Partial<JoinedSharedChannel> = {},
): JoinedSharedChannel {
  return {
    shareId,
    channelWireId: `wire-${shareId}`,
    access: "read-write",
    granterEmail: "owner@test.example",
    relayUrl: credentials.relayUrl!,
    recipientUserId: credentials.userId,
    ...overrides,
  };
}

function entry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    workspaceId: "ws",
    rootPath: "/ws",
    kind: "personal",
    mode: "local-first",
    ...overrides,
  };
}

function listing(
  received: string[],
  removed: Array<[string, number]> = [],
  stated: Record<string, ShareViewSelector> = {},
): ReceivedShareListing {
  return {
    received: new Set(received),
    removed: removed.map(([shareId, removedAtMs]) => ({ shareId, removedAtMs })),
    statedFileSelectors: new Map(Object.entries(stated)),
  };
}

describe("readReceivedShareListing", () => {
  it("reads the active ids and the removed rows, and refuses a lane that is not an array", () => {
    expect(
      readReceivedShareListing({
        received: [{ shareId: "a" }, { shareId: 7 }, null],
        removed: [
          { shareId: "b", removedAtMs: 5, message: "The owner removed your access." },
          { shareId: "c" },
        ],
      }),
    ).toEqual({
      received: new Set(["a"]),
      removed: [{ shareId: "b", removedAtMs: 5 }],
      statedFileSelectors: new Map(),
    });
    expect(readReceivedShareListing({})).toBeNull();
    expect(readReceivedShareListing({ received: "a" })).toBeNull();
    expect(readReceivedShareListing({ removed: {} })).toBeNull();
    expect(readReceivedShareListing(null)).toBeNull();
  });
});

describe("a mount's pinned level", () => {
  const edit = { paths: ["docs"], versionId: null, access: "edit" as const };

  it.each([
    ["view", "edit"],
    ["edit", "view"],
  ] as const)(
    "follows the listed level from %s to %s, and the Sharing row's level with it",
    (from, to) => {
      const before = entry({
        shareMounts: [
          mount("mount", { grantedSelector: { ...selector, access: from } }),
          mount("unchanged"),
        ],
      });
      const after = reconcileRecipientShares(
        before,
        listing(["mount", "unchanged"], [], {
          mount: { ...selector, access: to },
          unchanged: selector,
        }),
        credentials,
        new Set(),
      );
      expect(after?.shareMounts).toEqual([
        mount("mount", { grantedSelector: { paths: ["docs"], versionId: null, access: to } }),
        mount("unchanged"),
      ]);
      expect(after?.shareMounts?.[1]).toBe(before.shareMounts![1]);
      expect(workspaceSummaryFor(after!).shareMounts?.map((row) => row.access)).toEqual([
        to,
        "view",
      ]);
    },
  );

  it("keeps the pin of a mount another account or another relay holds", () => {
    const before = entry({
      shareMounts: [
        mount("other-account", { recipientEmail: "someone@test.example" }),
        mount("other-relay", { relayUrl: "https://elsewhere.test" }),
      ],
    });
    expect(
      reconcileRecipientShares(
        before,
        listing(["other-account", "other-relay"], [], {
          "other-account": edit,
          "other-relay": edit,
        }),
        credentials,
        new Set(),
      ),
    ).toBeNull();
  });

  it.each([
    ["the signed-in account's id", { recipientUserId: "member" }, true],
    [
      "another account's id and the signed-in account's email",
      { recipientUserId: "someone" },
      false,
    ],
    ["an id that is not text", { recipientUserId: 7 as unknown as string }, false],
  ])("follows only for a mount that records %s", (_name, recipient, follows) => {
    const after = reconcileRecipientShares(
      entry({ shareMounts: [mount("mount", recipient)] }),
      listing(["mount"], [], { mount: edit }),
      credentials,
      new Set(),
    );
    expect(after?.shareMounts?.[0]?.grantedSelector ?? selector).toEqual(follows ? edit : selector);
  });
});

describe("reconcileRecipientShares", () => {
  it.each(["mount", "channel"])("does not resume an ended %s from an inventory alone", (kind) => {
    const before = entry({
      ...(kind === "mount" ? { shareMounts: [mount("share", { ended: true })] } : {}),
      ...(kind === "view"
        ? {
            shareView: {
              shareId: "share",
              granterEmail: null,
              genericChatWritable: false,
              grantedSelector: selector,
              relayUrl: credentials.relayUrl!,
              ended: true,
            },
          }
        : {}),
      ...(kind === "channel" ? { sharedChannels: [channel("share", { ended: true })] } : {}),
      confirmedRemovedShares: [{ shareId: "share", removedAtMs: 10 }],
    });
    expect(reconcileRecipientShares(before, listing(["share"]), credentials, new Set())).toBeNull();
  });

  it("resumes an ended mount, view and channel whose share is active again, keeping their pins", () => {
    const before = entry({
      shareView: {
        shareId: "view",
        granterEmail: null,
        genericChatWritable: false,
        grantedSelector: selector,
        ended: true,
        relayUrl: credentials.relayUrl!,
      },
      shareMounts: [mount("mount", { ended: true })],
      sharedChannels: [channel("chat", { ended: true })],
      confirmedRemovedShares: [{ shareId: "mount", removedAtMs: 1 }],
    });
    const after = reconcileRecipientShares(
      before,
      listing(["view", "mount", "chat"]),
      credentials,
      new Set(["view", "mount", "chat"]),
    );
    expect(after).toEqual(
      entry({
        shareView: {
          shareId: "view",
          granterEmail: null,
          genericChatWritable: false,
          grantedSelector: selector,
          relayUrl: credentials.relayUrl!,
        },
        shareMounts: [mount("mount")],
        sharedChannels: [channel("chat")],
      }),
    );
    expect(after?.shareMounts?.[0]?.grantedSelector).toBe(selector);
  });

  it("does not speak for records pinned to another relay or account", () => {
    const before = entry({
      shareMounts: [
        mount("other-relay", { ended: true, relayUrl: "https://elsewhere.test" }),
        mount("other-account", { ended: true, recipientEmail: "someone@test.example" }),
      ],
      sharedChannels: [channel("other-user", { ended: true, recipientUserId: "someone" })],
      confirmedRemovedShares: [{ shareId: "other-relay", removedAtMs: 1 }],
    });
    expect(
      reconcileRecipientShares(
        before,
        listing(["other-relay", "other-account", "other-user"], [["other-user", 2]]),
        credentials,
        new Set(["other-relay", "other-account", "other-user"]),
      ),
    ).toBeNull();
  });

  it("records the owner's confirmed removals for shares this entry holds, and drops them once active again", () => {
    const before = entry({
      shareMounts: [mount("mount", { ended: true })],
      sharedChannels: [channel("chat", { ended: true }), channel("live")],
    });
    const removed = reconcileRecipientShares(
      before,
      listing(
        ["live"],
        [
          ["mount", 10],
          ["chat", 11],
          ["not-held", 12],
        ],
      ),
      credentials,
      new Set(),
    );
    expect(removed?.confirmedRemovedShares).toEqual([
      { shareId: "mount", removedAtMs: 10 },
      { shareId: "chat", removedAtMs: 11 },
    ]);
    expect(removed?.shareMounts?.[0]?.ended).toBe(true);
    expect(
      reconcileRecipientShares(
        removed!,
        listing(
          ["live"],
          [
            ["mount", 10],
            ["chat", 11],
          ],
        ),
        credentials,
        new Set(),
      ),
    ).toBeNull();

    const restored = reconcileRecipientShares(
      removed!,
      listing(["live", "mount", "chat"]),
      credentials,
      new Set(["live", "mount", "chat"]),
    );
    expect(restored?.confirmedRemovedShares).toBeUndefined();
    expect(restored?.shareMounts?.[0]?.ended).toBeUndefined();
    expect(restored?.sharedChannels?.map((row) => row.ended)).toEqual([undefined, undefined]);
  });
});

describe("recipientShareNeedsRecheck", () => {
  it("rechecks ended copies even without removal evidence or after an offline Undo", () => {
    expect(
      recipientShareNeedsRecheck(entry({ shareMounts: [mount("mount", { ended: true })] })),
    ).toBe(true);
    expect(
      recipientShareNeedsRecheck(
        entry({
          sharedChannels: [channel("chat", { ended: true })],
          confirmedRemovedShares: [{ shareId: "chat", removedAtMs: 1 }],
        }),
      ),
    ).toBe(true);
  });
});

function exactShare(shareId: string) {
  return { ok: true, shareId, selector: { paths: ["docs"], versionId: null }, access: "view" };
}

async function lookupHarness(before: RegistryEntry) {
  const scratch = await createTestScratch("dohc-share-reconcile-");
  const store = createRegistryStore(join(scratch, "registry.json"));
  store.register(before);
  const session = { current: true };
  const lookupShare = vi.fn(async (shareId: string): Promise<unknown> => exactShare(shareId));
  const run = (received: ReceivedShareListing) =>
    reconcileRecipientSharesAfterLookup({
      listing: received,
      credentials,
      currentEntry: () => store.find(before.workspaceId),
      updateEntry: (reconcile) => store.reconcileRecipientShares(before.workspaceId, reconcile),
      isCurrent: () => session.current,
      lookupShare,
    });
  return { store, session, lookupShare, run, current: () => store.find(before.workspaceId)! };
}

function endedEntry(kind: string): RegistryEntry {
  return entry({
    ...(kind === "mount" ? { shareMounts: [mount("share", { ended: true })] } : {}),
    ...(kind === "view"
      ? {
          shareView: {
            shareId: "share",
            granterEmail: null,
            genericChatWritable: false,
            grantedSelector: selector,
            relayUrl: credentials.relayUrl!,
            ended: true,
          },
        }
      : {}),
    ...(kind === "channel" ? { sharedChannels: [channel("share", { ended: true })] } : {}),
    confirmedRemovedShares: [{ shareId: "share", removedAtMs: 10 }],
  });
}

function observeEnded(store: ReturnType<typeof createRegistryStore>, kind: string) {
  const current = store.find("ws")!;
  if (kind === "view")
    store.reconcileRecipientShares("ws", (entry) => ({
      ...entry,
      shareView: { ...entry.shareView!, ended: true },
    }));
  if (kind === "mount")
    store.setShareMounts(
      "ws",
      current.shareMounts!.map((row) => ({ ...row, ended: true })),
    );
  if (kind === "channel")
    store.setSharedChannels(
      "ws",
      current.sharedChannels!.map((row) => ({ ...row, ended: true })),
    );
}

function hasEnded(current: RegistryEntry, kind: string) {
  return kind === "view"
    ? current.shareView?.ended
    : kind === "mount"
      ? current.shareMounts?.[0]?.ended
      : current.sharedChannels?.[0]?.ended;
}

describe("reconcileRecipientSharesAfterLookup", () => {
  it.each(["mount", "channel"])(
    "confirms an ended %s after the last removal and keeps its pinned scope",
    async (kind) => {
      const before = endedEntry(kind);
      const h = await lookupHarness(before);
      observeEnded(h.store, kind);
      const snapshot = h.current();
      h.lookupShare.mockImplementation(async (shareId) => {
        expect(h.current()).toBe(snapshot);
        expect(hasEnded(h.current(), kind)).toBe(true);
        return exactShare(shareId);
      });
      expect(await h.run(listing(["share"]))).toBe(true);
      expect(h.lookupShare).toHaveBeenCalledExactlyOnceWith("share");
      expect(hasEnded(h.current(), kind)).toBeUndefined();
      expect(h.current().confirmedRemovedShares).toBeUndefined();
      if (kind === "mount") expect(h.current().shareMounts?.[0]?.grantedSelector).toBe(selector);
      if (kind === "view") expect(h.current().shareView?.grantedSelector).toBe(selector);
    },
  );

  it.each([
    null,
    { ...exactShare("share"), selector: null, damaged: true },
    { ...exactShare("share"), access: "unknown" },
  ])("keeps ended records and removal evidence after an unusable lookup %j", async (body) => {
    const h = await lookupHarness(endedEntry("mount"));
    h.lookupShare.mockResolvedValue(body);
    expect(await h.run(listing(["share"]))).toBe(false);
    expect(h.current()).toEqual(endedEntry("mount"));
  });

  it("isolates denied, offline and timed-out lookups from a usable restored share", async () => {
    const h = await lookupHarness(
      entry({
        shareMounts: [
          mount("denied", { ended: true }),
          mount("offline", { ended: true }),
          mount("timeout", { ended: true }),
          mount("restored", { ended: true }),
        ],
      }),
    );
    h.lookupShare.mockImplementation(async (shareId) => {
      if (shareId !== "restored") throw new Error(shareId);
      return exactShare(shareId);
    });
    expect(await h.run(listing(["denied", "offline", "timeout", "restored"]))).toBe(true);
    expect(h.current().shareMounts?.map((row) => row.ended)).toEqual([true, true, true, undefined]);
  });
});

describe("exactReceivedShareIsActive", () => {
  it("accepts file, chat and Group confirmations and refuses missing or damaged authority", () => {
    expect(exactReceivedShareIsActive(exactShare("share"), "share")).toBe(true);
    for (const kind of ["chat", "group"]) {
      expect(
        exactReceivedShareIsActive(
          {
            ok: true,
            shareId: "share",
            access: "read-only",
            selector: { kind, channelWireId: "wire" },
          },
          "share",
        ),
      ).toBe(true);
      expect(
        exactReceivedShareIsActive(
          { ok: true, shareId: "share", access: "edit", selector: { kind, channelWireId: "wire" } },
          "share",
        ),
      ).toBe(false);
    }
    expect(
      exactReceivedShareIsActive(
        { ...exactShare("share"), selector: { paths: [], versionId: null } },
        "share",
      ),
    ).toBe(false);
  });
});
