import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";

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
 * personal workspace when nobody else can edit its files, so another person's
 * synced change never builds and runs unreviewed under the owner's authority.
 */
export function isSoloPersonalLiveReloadAllowed(input: {
  entry: RegistryEntry | undefined;
  joinedThroughServer: boolean;
  credentials: { userId: string; serverUrl: string } | null;
  normalizeServerUrl: (url: string) => string;
  roster: ReachRoster;
}): boolean {
  const { entry, joinedThroughServer, credentials, normalizeServerUrl, roster } = input;
  if (!entry || entry.kind !== "personal") return false;
  if (shareViewIsPresent(entry.shareView) || entry.joinBootstrapPending) return false;
  if (joinedThroughServer) return false;
  const remote = entry.remote ?? entry.pausedRemote;
  if (entry.remote) {
    if (
      !credentials ||
      credentials.userId !== entry.remote.ownerUserId ||
      normalizeServerUrl(credentials.serverUrl) !== normalizeServerUrl(entry.remote.serverUrl)
    ) {
      return false;
    }
  } else if (remote && credentials && credentials.userId !== remote.ownerUserId) {
    return false;
  }
  return roster.kind === "owner" && !roster.grants.some(grantCanEditFiles);
}
