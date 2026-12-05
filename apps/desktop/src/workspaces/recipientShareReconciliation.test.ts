import { join } from "node:path";
import { createRegistryStore } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { deferred } from "../testing/deferred";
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

  it("reads what the relay states for each share of files, and nothing for a row it cannot read", () => {
    const files = { paths: ["docs"], versionId: null };
    expect(
      readReceivedShareListing({
        received: [
          { shareId: "files", selector: files, access: "edit" },
          { shareId: "version", selector: { paths: [], versionId: "saved" }, access: "comment" },
          { shareId: "chat", selector: { kind: "chat", channelWireId: "w" }, access: "read-write" },
          {
            shareId: "group",
            selector: { kind: "group", channelWireId: "w", paths: ["docs"], versionId: null },
            access: "read-write",
          },
          { shareId: "no-level", selector: files },
          { shareId: "unknown-level", selector: files, access: "owner" },
          { shareId: "no-selector", access: "edit" },
          { shareId: "damaged", selector: files, access: "edit", damaged: true },
        ],
        removed: [],
      })?.statedFileSelectors,
    ).toEqual(
      new Map([
        ["files", { paths: ["docs"], versionId: null, access: "edit" }],
        ["version", { paths: [], versionId: "saved", access: "comment" }],
      ]),
    );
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

  it("changes nothing when the listed level is the pinned one", () => {
    expect(
      reconcileRecipientShares(
        entry({ shareMounts: [mount("mount")] }),
        listing(["mount"], [], { mount: selector }),
        credentials,
        new Set(),
      ),
    ).toBeNull();
  });

  it.each([
    ["other paths", { paths: ["everything"], versionId: null, access: "edit" as const }],
    ["more paths", { paths: ["docs", "plans"], versionId: null, access: "edit" as const }],
    ["a version", { paths: ["docs"], versionId: "saved-version", access: "edit" as const }],
  ])("keeps the pin when the listing states %s for the share", (_name, stated) => {
    expect(
      reconcileRecipientShares(
        entry({ shareMounts: [mount("mount")] }),
        listing(["mount"], [], { mount: stated }),
        credentials,
        new Set(),
      ),
    ).toBeNull();
  });

  it("keeps the pin of a share the listing does not state, lists as removed, or shows ended", () => {
    for (const [received, removed, ended] of [
      [[], [], false],
      [["mount"], [["mount", 10]], false],
      [["mount"], [], true],
    ] as Array<[string[], Array<[string, number]>, boolean]>) {
      const before = entry({ shareMounts: [mount("mount", ended ? { ended: true } : {})] });
      const after = reconcileRecipientShares(
        before,
        listing(received, removed, { mount: edit }),
        credentials,
        new Set(),
      );
      expect((after ?? before).shareMounts?.[0]?.grantedSelector).toBe(selector);
    }
  });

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
      "the signed-in account's id and no email",
      { recipientUserId: "member", recipientEmail: null },
      true,
    ],
    ["the signed-in account's email and no id", {}, true],
    [
      "another account's id and the signed-in account's email",
      { recipientUserId: "someone" },
      false,
    ],
    ["no id and no email", { recipientEmail: null }, false],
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

  it("does not follow by email when the signed-in account states none", () => {
    expect(
      reconcileRecipientShares(
        entry({ shareMounts: [mount("mount")] }),
        listing(["mount"], [], { mount: edit }),
        { ...credentials, email: undefined as unknown as string },
        new Set(),
      ),
    ).toBeNull();
  });

  it("still resumes an ended mount that records no account, at the level it pinned", () => {
    const after = reconcileRecipientShares(
      entry({ shareMounts: [mount("mount", { ended: true, recipientEmail: null })] }),
      listing(["mount"], [], { mount: edit }),
      credentials,
      new Set(["mount"]),
    );
    expect(after?.shareMounts).toEqual([mount("mount", { recipientEmail: null })]);
  });

  it("keeps a pin dohc cannot read", () => {
    const damaged = { paths: ["docs"], versionId: null } as unknown as ShareViewSelector;
    expect(
      reconcileRecipientShares(
        entry({ shareMounts: [mount("mount", { grantedSelector: damaged })] }),
        listing(["mount"], [], { mount: edit }),
        credentials,
        new Set(),
      ),
    ).toBeNull();
  });

  it("gives a mount that resumes the listed level in the same pass", () => {
    const after = reconcileRecipientShares(
      entry({ shareMounts: [mount("mount", { ended: true })] }),
      listing(["mount"], [], { mount: edit }),
      credentials,
      new Set(["mount"]),
    );
    expect(after?.shareMounts).toEqual([mount("mount", { grantedSelector: edit })]);
  });

  it("leaves a share opened in its own window to that window's refresh", () => {
    const view = {
      shareId: "view",
      granterEmail: null,
      genericChatWritable: false,
      grantedSelector: selector,
      relayUrl: credentials.relayUrl!,
      recipientUserId: credentials.userId,
    };
    expect(
      reconcileRecipientShares(
        entry({ shareView: view }),
        listing(["view"], [], { view: edit }),
        credentials,
        new Set(["view"]),
      ),
    ).toBeNull();
  });
});

describe("reconcileRecipientShares", () => {
  it.each(["mount", "view", "channel"])(
    "does not resume an ended %s from an inventory alone",
    (kind) => {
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
      expect(
        reconcileRecipientShares(before, listing(["share"]), credentials, new Set()),
      ).toBeNull();
    },
  );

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

  it("leaves a channel the person left alone even though its grant is active", () => {
    const before = entry({ sharedChannels: [channel("chat", { ended: true, left: true })] });
    expect(
      reconcileRecipientShares(before, listing(["chat"]), credentials, new Set(["chat"])),
    ).toBeNull();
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

  it("keeps confirmed removal evidence when it falls outside the capped history listing", () => {
    const before = entry({
      shareMounts: [mount("old", { ended: true })],
      confirmedRemovedShares: [{ shareId: "old", removedAtMs: 1 }],
    });
    expect(reconcileRecipientShares(before, listing([]), credentials, new Set())).toBeNull();
  });

  it("does not resume a record the listing lists as removed, only one it lists as active", () => {
    const before = entry({ shareMounts: [mount("mount", { ended: true })] });
    const after = reconcileRecipientShares(
      before,
      listing([], [["mount", 10]]),
      credentials,
      new Set(),
    );
    expect(after?.shareMounts?.[0]?.ended).toBe(true);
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
  it("does not recheck active copies or groups the recipient chose to leave", () => {
    expect(
      recipientShareNeedsRecheck(
        entry({ sharedChannels: [channel("chat", { ended: true, left: true })] }),
      ),
    ).toBe(false);
    expect(recipientShareNeedsRecheck(entry({ shareMounts: [mount("mount")] }))).toBe(false);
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
  it.each(["mount", "view", "channel"])(
    "does not abort an exact %s resume when only the roster changes",
    async (kind) => {
      const h = await lookupHarness({
        ...endedEntry(kind),
        remote: { ownerUserId: "owner", serverUrl: credentials.relayUrl! },
      });
      const started = deferred();
      const reply = deferred<unknown>();
      h.lookupShare.mockImplementation(() => {
        started.resolve();
        return reply.promise;
      });
      const pending = h.run(listing(["share"]));
      await started.promise;
      h.store.setShareRoster(
        "ws",
        { grants: [], links: [], formerGrants: [], endedGrants: [] },
        false,
        100,
      );
      h.store.markShareRosterPulled("ws");
      reply.resolve(exactShare("share"));
      expect(await pending).toBe(true);
      expect(hasEnded(h.current(), kind)).toBeUndefined();
    },
  );

  it.each(["mount", "view", "channel"])(
    "skips a damaged received listing for an ended %s until repaired",
    async (kind) => {
      const before = endedEntry(kind);
      const h = await lookupHarness(before);
      h.lookupShare.mockRejectedValue(new Error("Share request failed (404)"));
      for (let attempt = 0; attempt < 2; attempt++) {
        const damaged = readReceivedShareListing({
          received: [{ shareId: "share", damaged: true, selector: null, access: "unknown" }],
          removed: [],
        })!;
        expect(await h.run(damaged)).toBe(false);
        expect(h.current()).toEqual(before);
      }
      expect(h.lookupShare).not.toHaveBeenCalled();

      h.lookupShare.mockResolvedValue(exactShare("share"));
      const repaired = readReceivedShareListing({ received: [exactShare("share")], removed: [] })!;
      expect(await h.run(repaired)).toBe(true);
      expect(h.lookupShare).toHaveBeenCalledExactlyOnceWith("share");
      expect(hasEnded(h.current(), kind)).toBeUndefined();
    },
  );

  it.each(["mount", "view", "channel"])(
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

  it.each(["mount", "view", "channel"])(
    "rejects an exact reply superseded by another %s end observation",
    async (kind) => {
      const h = await lookupHarness(endedEntry(kind));
      const started = deferred();
      const reply = deferred<unknown>();
      h.lookupShare.mockImplementation(() => {
        started.resolve();
        return reply.promise;
      });
      const pending = h.run(listing(["share"]));
      await started.promise;
      // Repeat the same marker. Comparing serialized contents would miss this observation.
      observeEnded(h.store, kind);
      reply.resolve(exactShare("share"));
      expect(await pending).toBe(false);
      expect(hasEnded(h.current(), kind)).toBe(true);
      expect(h.current().confirmedRemovedShares).toEqual([{ shareId: "share", removedAtMs: 10 }]);
      h.lookupShare.mockResolvedValue(exactShare("share"));
      expect(await h.run(listing(["share"]))).toBe(true);
    },
  );

  it("keeps newer removal evidence when another acquisition finishes during the exact read", async () => {
    const h = await lookupHarness(endedEntry("mount"));
    const started = deferred();
    const reply = deferred<unknown>();
    h.lookupShare.mockImplementation(() => {
      started.resolve();
      return reply.promise;
    });
    const pending = h.run(listing(["share"]));
    await started.promise;
    expect(await h.run(listing([], [["share", 20]]))).toBe(true);
    reply.resolve(exactShare("share"));
    expect(await pending).toBe(false);
    expect(h.current().shareMounts?.[0]?.ended).toBe(true);
    expect(h.current().confirmedRemovedShares).toEqual([{ shareId: "share", removedAtMs: 20 }]);
  });

  it.each(["credentials", "workspace"])("rejects a reply after the %s changes", async (kind) => {
    const h = await lookupHarness(endedEntry("mount"));
    const started = deferred();
    const reply = deferred<unknown>();
    h.lookupShare.mockImplementation(() => {
      started.resolve();
      return reply.promise;
    });
    const pending = h.run(listing(["share"]));
    await started.promise;
    if (kind === "credentials") h.session.current = false;
    else h.store.remove("ws");
    reply.resolve(exactShare("share"));
    expect(await pending).toBe(false);
    if (kind === "credentials") expect(h.current().shareMounts?.[0]?.ended).toBe(true);
    else expect(h.store.find("ws")).toBeNull();
  });

  it.each([
    null,
    {},
    { ok: true, shareId: "other", selector: {}, access: "view" },
    { ...exactShare("share"), selector: null, damaged: true },
    { ...exactShare("share"), ok: false },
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

  it("deduplicates a Group's folder and channel into one exact lookup", async () => {
    const h = await lookupHarness(
      entry({
        shareMounts: [mount("group", { ended: true })],
        sharedChannels: [channel("group", { ended: true })],
      }),
    );
    h.lookupShare.mockResolvedValue({
      ok: true,
      shareId: "group",
      access: "read-write",
      selector: { kind: "group", channelWireId: "wire-group", paths: ["docs"], versionId: null },
    });
    expect(await h.run(listing(["group"]))).toBe(true);
    expect(h.lookupShare).toHaveBeenCalledExactlyOnceWith("group");
    expect(h.current().shareMounts?.[0]?.ended).toBeUndefined();
    expect(h.current().sharedChannels?.[0]?.ended).toBeUndefined();
  });

  it("does not look up active, removed, left, or other-account and other-relay records", async () => {
    const before = entry({
      shareView: { ...endedEntry("view").shareView!, relayUrl: "https://other.test" },
      shareMounts: [
        mount("live"),
        mount("removed", { ended: true }),
        mount("other", { ended: true, recipientEmail: "other@test.example" }),
      ],
      sharedChannels: [
        channel("left", { ended: true, left: true }),
        channel("other-user", { ended: true, recipientUserId: "other" }),
      ],
    });
    const h = await lookupHarness(before);
    expect(await h.run(listing(["share", "live", "left", "other", "other-user"]))).toBe(false);
    expect(h.lookupShare).not.toHaveBeenCalled();
    expect(h.current()).toEqual(before);
  });

  it("requires confirmation before clearing removal evidence even without an end marker", async () => {
    const before = entry({
      shareMounts: [mount("share")],
      confirmedRemovedShares: [{ shareId: "share", removedAtMs: 10 }],
    });
    const h = await lookupHarness(before);
    h.lookupShare.mockResolvedValue(null);
    expect(await h.run(listing(["share"]))).toBe(false);
    expect(h.current()).toEqual(before);
    h.lookupShare.mockResolvedValue(exactShare("share"));
    expect(await h.run(listing(["share"]))).toBe(true);
    expect(h.current().confirmedRemovedShares).toBeUndefined();
  });

  it("keeps a removal when a contradictory inventory also reports the share active", async () => {
    const h = await lookupHarness(endedEntry("mount"));
    expect(await h.run(listing(["share"], [["share", 20]]))).toBe(true);
    expect(h.lookupShare).not.toHaveBeenCalled();
    expect(h.current().shareMounts?.[0]?.ended).toBe(true);
    expect(h.current().confirmedRemovedShares).toEqual([{ shareId: "share", removedAtMs: 20 }]);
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

it("rejects unfinished, failed and incomplete live account listings before reconciliation", () => {
  for (const body of [
    { received: [{ shareId: "active" }], removed: [], nextCursor: "next" },
    { received: [{ shareId: "active" }], removed: [], ok: false },
    { received: [{ shareId: "active" }] },
    { removed: [{ shareId: "removed", removedAtMs: 100 }] },
  ])
    expect(readReceivedShareListing(body)).toBeNull();
});
