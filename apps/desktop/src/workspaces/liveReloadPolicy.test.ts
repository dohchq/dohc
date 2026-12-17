import { describe, expect, it } from "vitest";
import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import type { RegistryEntry } from "./registryStore";
import {
  checkLiveReloadSourceProvenance,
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

describe("isSoloPersonalLiveReloadAllowed", () => {
  const soloRoster: ReachRoster = { kind: "owner", ownerUserId: "u-owner", grants: [] };
  const ownerCreds = { userId: "u-owner", serverUrl: "https://sync.example/" };

  it("allows a local never-synced personal workspace", () => {
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: baseEntry(),
        joinedThroughServer: false,
        credentials: null,
        normalizeServerUrl,
        roster: { kind: "owner", ownerUserId: null, grants: [] },
      }),
    ).toBe(true);
  });

  it("allows a solo synced personal workspace when owner credentials match and no grant can edit", () => {
    const viewOnlyRoster: ReachRoster = {
      kind: "owner",
      ownerUserId: "u-owner",
      grants: [
        ownerGrant({ access: "view" }),
        ownerGrant({ access: "comment" }, { grantId: "g-2" }),
        ownerGrant(
          {
            access: "view",
            memberReach: { role: "member", level: "view", rules: [["notes", "comment"]] },
          },
          { grantId: "g-3" },
        ),
      ],
    };
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: baseEntry({
          remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
        }),
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: viewOnlyRoster,
        rosterListing: emptyListing,
        rosterFreshness: "fresh",
      }),
    ).toBe(true);
  });

  it("allows a paused-sync personal workspace when signed in as its owner on the same server", () => {
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: baseEntry({
          pausedRemote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
        }),
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
        rosterListing: emptyListing,
      }),
    ).toBe(true);
  });

  it("blocks synced workspaces when roster freshness is stale/unknown, or when former/ended grants exist", () => {
    const synced = baseEntry({
      remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
    });
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
        rosterListing: emptyListing,
        rosterFreshness: "stale",
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
        rosterListing: emptyListing,
        rosterFreshness: "unknown",
      }),
    ).toBe(false);
    // An ordinary revoked Edit grant lands in listing.endedGrants even when roster.formerEditors is empty.
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
        rosterListing: {
          grants: [],
          links: [],
          formerGrants: [],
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
        rosterFreshness: "fresh",
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
        rosterListing: null,
        rosterFreshness: "fresh",
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: {
          kind: "owner",
          ownerUserId: "u-owner",
          grants: [],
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
        rosterListing: emptyListing,
        rosterFreshness: "fresh",
      }),
    ).toBe(false);
  });

  it("blocks joined workspaces even when registry kind is personal", () => {
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: baseEntry({
          remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
        }),
        joinedThroughServer: true,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
  });

  it("blocks received share views and join bootstrap pending workspaces", () => {
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: baseEntry({
          shareView: {
            shareGrantId: "g-share",
            workspaceId: "ws-remote",
            serverUrl: "https://sync.example",
            access: "edit",
            granterUserId: "u-other",
            granterEmail: "other@example.com",
            sharerName: "Other",
            label: "Shared",
            selector: { kind: "workspace" },
            openedAt: 1,
          } as unknown as RegistryEntry["shareView"],
        }),
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);

    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: baseEntry({ joinBootstrapPending: true }),
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
  });

  it("blocks synced workspaces when signed out, signed into another account, or another server", () => {
    const synced = baseEntry({
      remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
    });
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: null,
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: { userId: "u-someone-else", serverUrl: "https://sync.example" },
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: { userId: "u-owner", serverUrl: "https://other.example" },
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
  });

  it("blocks paused-sync workspaces when signed out, on a different account, or on a different server", () => {
    const paused = baseEntry({
      pausedRemote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
    });
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: paused,
        joinedThroughServer: false,
        credentials: null,
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: paused,
        joinedThroughServer: false,
        credentials: { userId: "u-other", serverUrl: "https://sync.example" },
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: paused,
        joinedThroughServer: false,
        credentials: { userId: "u-owner", serverUrl: "https://other.example" },
        normalizeServerUrl,
        roster: soloRoster,
      }),
    ).toBe(false);
  });

  it("blocks synced and paused workspaces when any grant allows file edits or admin role", () => {
    const editGrants: OwnerGrant[] = [
      ownerGrant({ access: "edit" }),
      ownerGrant(
        {
          access: "view",
          memberReach: { role: "admin", level: "view", rules: [] },
        },
        { grantId: "g-member" },
      ),
      ownerGrant(
        {
          access: "view",
          memberReach: { role: "member", level: "edit", rules: [] },
        },
        { grantId: "g-member" },
      ),
      ownerGrant(
        {
          access: "view",
          memberReach: { role: "member", level: "view", rules: [["apps/shop", "edit"]] },
        },
        { grantId: "g-member" },
      ),
    ];
    for (const grant of editGrants) {
      expect(grantCanEditFiles(grant)).toBe(true);
      expect(
        isSoloPersonalLiveReloadAllowed({
          entry: baseEntry({
            remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
          }),
          joinedThroughServer: false,
          credentials: ownerCreds,
          normalizeServerUrl,
          roster: { kind: "owner", ownerUserId: "u-owner", grants: [grant] },
        }),
      ).toBe(false);
    }
  });

  it("fails closed when the share roster is unknown or shared-view", () => {
    const synced = baseEntry({
      remote: { serverUrl: "https://sync.example", ownerUserId: "u-owner" },
    });
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: { kind: "unknown", problem: { kind: "unchecked", next: "Try again." } },
      }),
    ).toBe(false);
    expect(
      isSoloPersonalLiveReloadAllowed({
        entry: synced,
        joinedThroughServer: false,
        credentials: ownerCreds,
        normalizeServerUrl,
        roster: { kind: "shared-view" },
      }),
    ).toBe(false);
  });
});

describe("checkLiveReloadSourceProvenance", () => {
  it("allows pre-existing local diffs only on never-synced local homes with zero remote changes", () => {
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: false,
        matchesApproved: false,
        baselineRemoteChanges: undefined,
        beforeCaptureRemoteChanges: 0,
        afterCaptureRemoteChanges: 0,
      }),
    ).toBe("allow");
  });

  it("refuses and latches pre-existing unreviewed diffs on synced or paused homes even when remoteChangesApplied is 0 (covering upgraded pre-migration stores, downgraded Edit->View grants, and revoked Edit links)", () => {
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: false,
        baselineRemoteChanges: undefined,
        beforeCaptureRemoteChanges: 0,
        afterCaptureRemoteChanges: 0,
      }),
    ).toBe("needs-review-latched");
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: false,
        baselineRemoteChanges: undefined,
        beforeCaptureRemoteChanges: 3,
        afterCaptureRemoteChanges: 3,
      }),
    ).toBe("needs-review-latched");
  });

  it("allows starting from approved source on synced/paused homes and rebuilding the very first local edit once baseline is captured", () => {
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: true,
        baselineRemoteChanges: undefined,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 5,
      }),
    ).toBe("allow");
    // First local save arrives with baselineRemoteChanges = 5 (even while live.revision is still undefined).
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: false,
        baselineRemoteChanges: 5,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 5,
      }),
    ).toBe("allow");
  });

  it("refuses and latches if remote changes arrive mid-session, during capture, or cannot be read", () => {
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: false,
        baselineRemoteChanges: 5,
        beforeCaptureRemoteChanges: 6,
        afterCaptureRemoteChanges: 6,
      }),
    ).toBe("needs-review-latched");
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: false,
        baselineRemoteChanges: 5,
        beforeCaptureRemoteChanges: 5,
        afterCaptureRemoteChanges: 6,
      }),
    ).toBe("needs-review-latched");
    expect(
      checkLiveReloadSourceProvenance({
        syncedOrPaused: true,
        matchesApproved: true,
        baselineRemoteChanges: undefined,
        beforeCaptureRemoteChanges: null,
        afterCaptureRemoteChanges: 0,
      }),
    ).toBe("needs-review-latched");
  });
});
