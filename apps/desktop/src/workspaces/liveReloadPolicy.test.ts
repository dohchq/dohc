import { describe, expect, it, vi } from "vitest";
import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import type {
  EndedGrant,
  ListedGrant,
  RosterListing,
} from "@dohc/automation-executor/roster-listing";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { RegistryEntry } from "./registryStore";
import {
  canAutoUpdateApp,
  checkLiveReloadSourceProvenance,
  decideLiveBuild,
  grantCanEditFiles,
  isSoloPersonalLiveReloadAllowed,
} from "./liveReloadPolicy";

type OwnerGrant = Extract<ReachRoster, { kind: "owner" }>["grants"][number];
const emptyListing: RosterListing = {
  grants: [],
  links: [],
  formerGrants: [],
  endedGrants: [],
};

const normalizeServerUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

function baseEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    workspaceId: "ws-1",
    rootPath: "/tmp/home",
    kind: "personal",
    mode: "local-first",
    ...overrides,
  };
}

function ownerGrant(
  files: Partial<NonNullable<OwnerGrant["files"]>> = {},
  overrides: Partial<Omit<OwnerGrant, "files">> = {},
): OwnerGrant {
  return {
    grantId: "g-1",
    recipientUserId: null,
    ...overrides,
    files: { access: "view", paths: [], versionId: null, ...files },
  } as OwnerGrant;
}

type PolicyInput = Parameters<typeof isSoloPersonalLiveReloadAllowed>[0];
const soloRoster: ReachRoster = { kind: "owner", ownerUserId: "u-owner", grants: [] };
const ownerCreds = { userId: "u-owner", serverUrl: "https://sync.example/" };
const remote = { serverUrl: "https://sync.example", ownerUserId: "u-owner" };
const allowed = (input: Partial<PolicyInput> = {}) =>
  isSoloPersonalLiveReloadAllowed({
    entry: baseEntry({ remote }),
    joinedThroughServer: false,
    credentials: ownerCreds,
    normalizeServerUrl,
    roster: soloRoster,
    rosterListing: emptyListing,
    rosterFreshness: "fresh",
    paths: ["apps/shop"],
    ...input,
  });

describe("canAutoUpdateApp", () => {
  const app = { versionId: "main", capabilities: [{ kind: "dataset" }] } as AppPublicationCandidate;

  it("follows saved changes only for a Main app with Collection capabilities and no other grant", () => {
    expect(canAutoUpdateApp(app)).toBe(true);
    expect(canAutoUpdateApp({ ...app, versionId: "feature" })).toBe(false);
    expect(
      canAutoUpdateApp({
        ...app,
        capabilities: [{ kind: "collection-create" }],
      } as AppPublicationCandidate),
    ).toBe(false);
    for (const grant of [
      { external: [{ name: "count" }] },
      { workSummary: true },
      { agent: true },
      { signIn: true },
    ])
      expect(canAutoUpdateApp({ ...app, ...grant } as AppPublicationCandidate)).toBe(false);
  });
});

describe("isSoloPersonalLiveReloadAllowed", () => {
  it("allows a never-synced home, and a synced or paused one whose signed-in owner shares no edit", () => {
    expect(
      allowed({
        entry: baseEntry(),
        credentials: null,
        roster: { kind: "owner", ownerUserId: null, grants: [] },
      }),
    ).toBe(true);
    const viewOnlyRoster: ReachRoster = {
      kind: "owner",
      ownerUserId: "u-owner",
      grants: [
        ownerGrant({ access: "comment" }),
        ownerGrant(
          {
            access: "view",
            memberReach: { role: "member", level: "view", rules: [["notes", "comment"]] },
          },
          { grantId: "g-3" },
        ),
      ],
    };
    expect(allowed({ roster: viewOnlyRoster })).toBe(true);
    expect(allowed({ entry: baseEntry({ pausedRemote: remote }) })).toBe(true);
  });

  it("blocks a synced home whose roster is stale, unlisted, or lists an ended or former editor", () => {
    expect(allowed({ rosterFreshness: "stale" })).toBe(false);
    expect(allowed({ rosterListing: null })).toBe(false);
    // An ordinary revoked Edit grant lands in listing.endedGrants even when roster.formerEditors is empty.
    expect(
      allowed({
        rosterListing: {
          ...emptyListing,
          endedGrants: [
            {
              shareId: "s-revoked",
              grantId: "g-revoked",
              generation: 1,
              status: "revoked",
              granterUserId: "u-owner",
              granterEmail: "owner@example.com",
              subjectName: null,
              sharerName: null,
              recipientUserId: "u-editor",
              recipientEmail: "editor@example.com",
            },
          ],
        },
      }),
    ).toBe(false);
    expect(
      allowed({
        roster: {
          ...soloRoster,
          formerEditors: [
            {
              grantId: "g-old",
              holder: "person",
              label: "old@example.com",
              files: { paths: [], versionId: null },
              generation: 1,
            },
          ],
        } as unknown as ReachRoster,
      }),
    ).toBe(false);
  });

  it("stops live reload only where an ended named share reached, and never for an ended Room", () => {
    const ended = (selector?: EndedGrant["selector"]): EndedGrant => ({
      shareId: "s-ended",
      grantId: "g-ended",
      generation: 1,
      status: "revoked",
      granterUserId: "u-owner",
      granterEmail: "owner@example.com",
      subjectName: null,
      sharerName: null,
      recipientUserId: "u-editor",
      recipientEmail: "editor@example.com",
      ...(selector ? { selector } : {}),
    });
    const withEnded = (grant: EndedGrant, paths: string[]) =>
      allowed({ rosterListing: { ...emptyListing, endedGrants: [grant] }, paths });
    const canvas = ended({ paths: ["canvas-shop"], versionId: null });
    expect(withEnded(canvas, ["canvas-fair/stock-app"])).toBe(true);
    expect(withEnded(canvas, ["canvas-shop/stock-app"])).toBe(false);
    expect(withEnded(ended({ kind: "chat", channelWireId: "c-room" }), ["canvas-fair/app"])).toBe(
      true,
    );
    // A listing that kept no paths, or a whole-home grant, still covers every app.
    expect(withEnded(ended(), ["canvas-fair/stock-app"])).toBe(false);
    expect(withEnded(ended({ kind: "workspace" }), ["canvas-fair/stock-app"])).toBe(false);
  });

  it("blocks joined homes, received shares, pending joins, and an unknown or shared-view roster", () => {
    expect(allowed({ joinedThroughServer: true })).toBe(false);
    expect(
      allowed({
        entry: baseEntry({
          shareView: { shareGrantId: "g-share" } as unknown as RegistryEntry["shareView"],
        }),
      }),
    ).toBe(false);
    expect(allowed({ entry: baseEntry({ joinBootstrapPending: true }) })).toBe(false);
    expect(
      allowed({ roster: { kind: "unknown", problem: { kind: "unchecked", next: "Try again." } } }),
    ).toBe(false);
    expect(allowed({ roster: { kind: "shared-view" } })).toBe(false);
  });

  it.each(["remote", "pausedRemote"] as const)(
    "blocks a %s home when signed out, as another account, or on another server",
    (field) => {
      const entry = baseEntry({ [field]: remote });
      expect(allowed({ entry, credentials: null })).toBe(false);
      expect(
        allowed({ entry, credentials: { userId: "u-other", serverUrl: "https://sync.example" } }),
      ).toBe(false);
      expect(
        allowed({ entry, credentials: { userId: "u-owner", serverUrl: "https://other.example" } }),
      ).toBe(false);
    },
  );

  it("blocks a home when any grant allows file edits or the admin role", () => {
    for (const grant of [
      ownerGrant({ access: "edit" }),
      ownerGrant({ access: "view", memberReach: { role: "admin", level: "view", rules: [] } }),
      ownerGrant({ access: "view", memberReach: { role: "member", level: "edit", rules: [] } }),
      ownerGrant({
        access: "view",
        memberReach: { role: "member", level: "view", rules: [["apps/shop", "edit"]] },
      }),
    ]) {
      expect(grantCanEditFiles(grant)).toBe(true);
      expect(allowed({ roster: { ...soloRoster, grants: [grant] } })).toBe(false);
    }
  });

  it("keeps live reload for an app outside a canvas shared at Edit, and stops it for files that share reaches", () => {
    const canvasA = ownerGrant({ access: "edit", paths: ["Canvases/Shop"] });
    const roster: ReachRoster = { ...soloRoster, grants: [canvasA] };
    expect(allowed({ roster, paths: ["Canvases/Fair/stock-app"] })).toBe(true);
    // A differently spelled folder that names the same place still counts.
    expect(allowed({ roster, paths: ["canvases/shop/stock-app"] })).toBe(false);
    expect(allowed({ roster, paths: ["Canvases"] })).toBe(false);
    // A build that reads a file from the shared canvas beside its own folder.
    expect(
      allowed({ roster, paths: ["Canvases/Fair/stock-app", "Canvases/Shop/lib/prices.js"] }),
    ).toBe(false);
    // A grant on the whole home, a membership, or a build that names no paths still refuses.
    for (const grant of [
      ownerGrant({ access: "edit", paths: [], versionId: "v-1" }),
      ownerGrant({ access: "view", memberReach: { role: "member", level: "edit", rules: [] } }),
    ]) {
      expect(allowed({ roster: { ...soloRoster, grants: [grant] }, paths: ["Library/app"] })).toBe(
        false,
      );
    }
    expect(allowed({ roster, paths: [] })).toBe(false);
  });

  it("stops live reload for a build that reads the records of a list a canvas share includes at Edit", () => {
    const roster: ReachRoster = {
      kind: "owner",
      ownerUserId: "u-owner",
      grants: [ownerGrant({ access: "edit", paths: ["canvas-1"], collections: ["Tasks"] })],
    };
    expect(allowed({ roster, paths: ["apps/shop", "Tasks/a.md"] })).toBe(false);
    expect(allowed({ roster, paths: ["apps/shop", "Notes/a.md"] })).toBe(true);
    const ended = {
      status: "revoked",
      recipientUserId: "u-ben",
      selector: { paths: ["canvas-1"], versionId: null, collections: ["Tasks"] },
    } as unknown as EndedGrant;
    const rosterListing = { ...emptyListing, endedGrants: [ended] };
    expect(allowed({ rosterListing, paths: ["apps/shop", "Tasks/a.md"] })).toBe(false);
    expect(allowed({ rosterListing })).toBe(true);
  });

  it("keeps live reload stopped for a list that ended while its canvas stays shared at Edit", () => {
    const listing = (access: string) => ({
      ...emptyListing,
      grants: [
        {
          status: "active",
          access,
          selector: { paths: ["canvas-1"], versionId: null, collections: ["Tasks"] },
          endedCollections: ["Tasks"],
        } as unknown as ListedGrant,
      ],
    });
    const paths = ["apps/shop", "Tasks/a.md"];
    expect(allowed({ rosterListing: listing("edit"), paths })).toBe(false);
    expect(allowed({ rosterListing: listing("edit") })).toBe(true);
    expect(allowed({ rosterListing: listing("view"), paths })).toBe(true);
  });

  it("stops live reload only where a former editor or ended link reached", () => {
    const former = (paths: string[]) =>
      ({
        ...soloRoster,
        formerEditors: [
          { grantId: "g-old", holder: "person", files: { paths, versionId: null }, generation: 1 },
        ],
      }) as unknown as ReachRoster;
    expect(allowed({ roster: former(["Canvases/Shop"]), paths: ["Canvases/Fair/app"] })).toBe(true);
    expect(allowed({ roster: former(["Canvases/Shop"]), paths: ["Canvases/Shop/app"] })).toBe(
      false,
    );
    const endedLink = (paths: string[]) =>
      ({
        ...emptyListing,
        links: [
          {
            grant: { selector: { paths, versionId: null }, access: "edit" },
            ended: true,
            automationsGeneration: 1,
          },
        ],
      }) as unknown as RosterListing;
    expect(
      allowed({ rosterListing: endedLink(["Canvases/Shop"]), paths: ["Canvases/Fair/app"] }),
    ).toBe(true);
    expect(
      allowed({ rosterListing: endedLink(["Canvases/Shop"]), paths: ["Canvases/Shop/app"] }),
    ).toBe(false);
  });
});

describe("checkLiveReloadSourceProvenance", () => {
  const check = (input: Partial<Parameters<typeof checkLiveReloadSourceProvenance>[0]>) =>
    checkLiveReloadSourceProvenance({
      syncedOrPaused: true,
      matchesApproved: false,
      baselineRemoteChanges: undefined,
      beforeCaptureRemoteChanges: 0,
      afterCaptureRemoteChanges: 0,
      unrelatedSince: input.afterCaptureRemoteChanges ?? 0,
      ...input,
    });

  it("allows local diffs on a never-synced home, approved source, and the first edit after a baseline", () => {
    expect(check({ syncedOrPaused: false })).toBe("allow");
    expect(
      check({
        matchesApproved: true,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 5,
        unrelatedSince: 5,
      }),
    ).toBe("allow");
    expect(
      check({
        baselineRemoteChanges: 5,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 5,
        unrelatedSince: 5,
      }),
    ).toBe("allow");
  });

  it("refuses to start between counting a remote update and writing its recovery copy", () => {
    expect(
      check({
        matchesApproved: true,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 5,
        unrelatedSince: undefined,
      }),
    ).toBe("needs-review-latched");
  });

  it("latches unreviewed diffs on a synced home, and remote changes mid-session, during capture, or unread", () => {
    expect(check({})).toBe("needs-review-latched");
    expect(
      check({
        baselineRemoteChanges: 5,
        beforeCaptureRemoteChanges: 6,
        afterCaptureRemoteChanges: 6,
      }),
    ).toBe("needs-review-latched");
    expect(
      check({
        baselineRemoteChanges: 5,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 6,
      }),
    ).toBe("needs-review-latched");
    expect(check({ matchesApproved: true, beforeCaptureRemoteChanges: null })).toBe(
      "needs-review-latched",
    );
  });

  it("allows remote changes only with complete evidence back to the start of the session", () => {
    const capture = {
      baselineRemoteChanges: 4,
      beforeCaptureRemoteChanges: 5,
      afterCaptureRemoteChanges: 6,
    };
    expect(check({ ...capture, unrelatedSince: 4 })).toBe("allow");
    expect(check({ ...capture, unrelatedSince: 5 })).toBe("needs-review-latched");
    expect(check({ ...capture, unrelatedSince: 4, afterCaptureRemoteChanges: 4 })).toBe(
      "needs-review-latched",
    );
    expect(check({ ...capture, unrelatedSince: 4, beforeCaptureRemoteChanges: null })).toBe(
      "needs-review-latched",
    );
  });

  it("still requires approved source when unrelated changes arrive during initial capture", () => {
    const capture = {
      beforeCaptureRemoteChanges: 4,
      afterCaptureRemoteChanges: 5,
      unrelatedSince: 4,
    };
    expect(check(capture)).toBe("needs-review-latched");
    expect(check({ ...capture, matchesApproved: true })).toBe("allow");
  });
});

describe("decideLiveBuild", () => {
  const approved = {
    appRoot: "app",
    versionId: "main",
    sourceRevision: "a".repeat(64),
    inputs: [{ path: "app/main.ts" }],
    capabilities: [],
  } as unknown as AppPublicationCandidate;
  const edited = { ...approved, sourceRevision: "b".repeat(64) };
  const decide = (
    input: Partial<Parameters<typeof decideLiveBuild>[0]> & {
      candidate?: Partial<AppPublicationCandidate>;
      likelySecrets?: unknown[];
    } = {},
  ) => {
    const soloAllowed = vi.fn(async () => true);
    const onMain = vi.fn(async () => true);
    const { candidate, likelySecrets = [], ...rest } = input;
    const decision = decideLiveBuild({
      approved,
      prepared: { candidate: { ...edited, ...candidate }, likelySecrets },
      appRoot: "app",
      automatic: true,
      after: undefined,
      syncedOrPaused: false,
      baselineRemoteChanges: undefined,
      beforeCaptureRemoteChanges: 0,
      afterCaptureRemoteChanges: 0,
      unrelatedSince: rest.afterCaptureRemoteChanges ?? 0,
      history: () => [],
      soloAllowed,
      onMain,
      ...rest,
    });
    return { decision, soloAllowed, onMain };
  };
  const review = { kind: "needs-review" };
  const latched = { kind: "needs-review", latch: true };

  it("builds a local edit that passes every gate", async () => {
    const { decision, soloAllowed, onMain } = decide();
    await expect(decision).resolves.toEqual({ kind: "build" });
    expect(soloAllowed).toHaveBeenCalledOnce();
    expect(onMain).toHaveBeenCalledOnce();
  });

  it("asks for review when the build needs different capabilities or grants, before anything else", async () => {
    for (const candidate of [
      { agent: true as const },
      { signIn: true as const },
      { capabilities: [{ kind: "collection-create" }] as AppPublicationCandidate["capabilities"] },
    ]) {
      // An unreviewed diff on a synced home would latch, but the capability change is reported first.
      const { decision, soloAllowed } = decide({ candidate, syncedOrPaused: true });
      await expect(decision).resolves.toEqual(review);
      expect(soloAllowed).not.toHaveBeenCalled();
    }
  });

  it("latches when the home closed or another person's change may be in the source", async () => {
    for (const input of [
      { syncedOrPaused: null },
      { syncedOrPaused: true },
      { beforeCaptureRemoteChanges: 1, afterCaptureRemoteChanges: 1 },
      { beforeCaptureRemoteChanges: 0, afterCaptureRemoteChanges: 1 },
      { afterCaptureRemoteChanges: null },
      { baselineRemoteChanges: 2, beforeCaptureRemoteChanges: 3, afterCaptureRemoteChanges: 3 },
      // Even an unchanged build latches once a remote change may have arrived.
      { after: edited.sourceRevision, afterCaptureRemoteChanges: 1 },
      { candidate: { sourceRevision: approved.sourceRevision }, syncedOrPaused: null },
    ]) {
      const { decision, soloAllowed } = decide(input);
      await expect(decision).resolves.toEqual(latched);
      expect(soloAllowed).not.toHaveBeenCalled();
    }
  });

  it("reports an unchanged build without checking the workspace gate", async () => {
    for (const input of [
      { candidate: { sourceRevision: approved.sourceRevision } },
      { after: edited.sourceRevision },
      { candidate: { sourceRevision: approved.sourceRevision }, syncedOrPaused: true },
    ]) {
      const { decision, soloAllowed } = decide(input);
      await expect(decision).resolves.toEqual({ kind: "unchanged" });
      expect(soloAllowed).not.toHaveBeenCalled();
    }
  });

  it("asks for review when someone else can or could edit a file the build read", async () => {
    const { decision, onMain } = decide({ soloAllowed: vi.fn(async () => false) });
    await expect(decision).resolves.toEqual(review);
    expect(onMain).not.toHaveBeenCalled();
  });

  it("holds an automatic update for each gate a person would otherwise review", async () => {
    const refusals: Parameters<typeof decide>[0][] = [
      { approved: { ...approved, agent: true }, candidate: { agent: true } },
      { approved: { ...approved, versionId: "feature" } },
      { likelySecrets: [{ path: "app/main.ts" }] },
      {
        candidate: { inputs: [{ path: "shared/rates.json" }] as AppPublicationCandidate["inputs"] },
      },
      { candidate: { inputs: [{ path: "app-other/x.ts" }] as AppPublicationCandidate["inputs"] } },
      { history: () => [{ sourceRevision: edited.sourceRevision }] },
      { onMain: vi.fn(async () => false) },
    ];
    const history = vi.fn(() => []);
    const onMain = vi.fn(async () => true);
    await expect(
      decide({ likelySecrets: [{ path: "app/main.ts" }], history, onMain }).decision,
    ).resolves.toEqual(review);
    expect(history).not.toHaveBeenCalled();
    expect(onMain).not.toHaveBeenCalled();
    for (const input of refusals) {
      await expect(decide(input).decision).resolves.toEqual(review);
      // Live reload a person turned on in the view skips these gates.
      await expect(decide({ ...input, automatic: false }).decision).resolves.toEqual({
        kind: "build",
      });
    }
  });
});
