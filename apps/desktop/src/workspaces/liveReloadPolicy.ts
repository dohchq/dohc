import type { OwnerAppPublicationResult } from "@dohc/cli/app-publication";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import type { RosterObservation } from "../automations/shareRoster";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";

type ListedApp = Extract<
  OwnerAppPublicationResult,
  { kind: "localListed" }
>["publications"][number];

export function canAutoUpdateApp(app: ListedApp | AppPublicationCandidate): boolean {
  return (
    app.versionId === "main" &&
    !app.agent &&
    !app.signIn &&
    !app.workSummary &&
    !app.external &&
    !("collectionCapability" in app) &&
    (!("capabilities" in app) || app.capabilities.every((cap) => cap.kind === "dataset"))
  );
}

type OwnerRosterGrant = Extract<ReachRoster, { kind: "owner" }>["grants"][number];

/** True when a share grant lets someone other than the owner edit workspace files. */
export function grantCanEditFiles(grant: OwnerRosterGrant): boolean {
  if (!grant.files) return false;
  if (grant.files.access === "edit") return true;
  const reach = grant.files.memberReach;
  if (!reach) return false;
  return (
    reach.role === "admin" ||
    reach.level === "edit" ||
    reach.rules.some(([, level]) => level === "edit")
  );
}

/**
 * Live Reload and Visitor Preview are allowed only in the signed-in owner's own
 * personal workspace when nobody else can edit or has edited its files, so
 * another person's synced change never builds and runs unreviewed under the
 * owner's authority.
 */
export function isSoloPersonalLiveReloadAllowed(input: {
  entry: RegistryEntry | undefined;
  joinedThroughServer: boolean;
  credentials: { userId: string; serverUrl: string } | null;
  normalizeServerUrl: (url: string) => string;
  roster: ReachRoster;
  rosterListing?: RosterListing | null;
  rosterFreshness?: RosterObservation["freshness"];
}): boolean {
  const {
    entry,
    joinedThroughServer,
    credentials,
    normalizeServerUrl,
    roster,
    rosterListing,
    rosterFreshness,
  } = input;
  if (!entry || entry.kind !== "personal") return false;
  if (shareViewIsPresent(entry.shareView) || entry.joinBootstrapPending) return false;
  if (joinedThroughServer) return false;
  const remote = entry.remote ?? entry.pausedRemote;
  if (remote) {
    if (
      !credentials ||
      credentials.userId !== remote.ownerUserId ||
      normalizeServerUrl(credentials.serverUrl) !== normalizeServerUrl(remote.serverUrl)
    ) {
      return false;
    }
    if (!rosterListing || rosterListing.grants === null) return false;
    if (
      rosterListing.endedGrants.length > 0 ||
      rosterListing.formerGrants.length > 0 ||
      rosterListing.links.some((link) => link.ended)
    ) {
      return false;
    }
  }
  if (entry.remote && rosterFreshness !== "fresh") return false;
  if (roster.kind !== "owner") return false;
  if (roster.grants.some(grantCanEditFiles)) return false;
  if ((roster.formerEditors ?? []).length > 0) return false;
  return true;
}

/**
 * Verifies local-edit provenance for a Live Reload build using the engine's
 * durable `remoteChangesApplied` counter.
 *
 * Even if a former editor was downgraded to View or used an Edit link that was
 * later revoked (and omitted from the share listing), any synced change they
 * made increments `remoteChangesApplied`. Refusing unreviewed diffs when remote
 * changes exist, and latching `needs-review` whenever `remoteChangesApplied`
 * moves during a Live Reload session or capture, guarantees another person's
 * synced change never builds and runs unreviewed.
 */
export function checkLiveReloadSourceProvenance(input: {
  syncedOrPaused: boolean;
  matchesApproved: boolean;
  baselineRemoteChanges: number | undefined;
  beforeCaptureRemoteChanges: number | null;
  afterCaptureRemoteChanges: number | null;
}): "allow" | "needs-review-latched" {
  const {
    syncedOrPaused,
    matchesApproved,
    baselineRemoteChanges,
    beforeCaptureRemoteChanges,
    afterCaptureRemoteChanges,
  } = input;
  const initial = baselineRemoteChanges === undefined;
  if (
    beforeCaptureRemoteChanges === null ||
    afterCaptureRemoteChanges === null ||
    !Number.isSafeInteger(beforeCaptureRemoteChanges) ||
    !Number.isSafeInteger(afterCaptureRemoteChanges) ||
    beforeCaptureRemoteChanges < 0 ||
    afterCaptureRemoteChanges !== beforeCaptureRemoteChanges
  ) {
    return "needs-review-latched";
  }
  if (!initial && beforeCaptureRemoteChanges !== baselineRemoteChanges) {
    return "needs-review-latched";
  }
  if (initial && !matchesApproved && (syncedOrPaused || beforeCaptureRemoteChanges > 0)) {
    return "needs-review-latched";
  }
  return "allow";
}
