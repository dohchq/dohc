import type { OwnerAppPublicationResult } from "@dohc/cli/app-publication";
import { carriesAppGrant } from "@dohc/security-contract/app-grants";
import {
  diffAppCapabilities,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import {
  looseKey,
  type FileScope,
  type ReachRoster,
} from "@dohc/automation-executor/automation-reach";
import type { ListedGrant, RosterListing } from "@dohc/automation-executor/roster-listing";
import type { createShareRosters, RosterObservation } from "../automations/shareRoster";
import type { AppSourceAccess } from "./ownerAppPublication";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";

type ListedApp = Extract<
  OwnerAppPublicationResult,
  { kind: "localListed" }
>["publications"][number];

export function canAutoUpdateApp(app: ListedApp | AppPublicationCandidate): boolean {
  return (
    app.versionId === "main" &&
    !carriesAppGrant(app) &&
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

// The paths a grant is limited to, or null for the whole home: a membership, a
// whole saved version, or a scope that names no paths.
type Scope = readonly string[] | null;
const filesScope = (files: FileScope): Scope =>
  files.memberReach || files.paths.length === 0
    ? null
    : [...files.paths, ...(files.collections ?? [])];
// A chat grant serves no files, so it reaches no app. A missing selector reaches every app.
const selectorScope = (selector: ListedGrant["selector"] | undefined): Scope => {
  if (selector && "kind" in selector && selector.kind === "chat") return [];
  if (!selector || !("paths" in selector) || selector.paths.length === 0) return null;
  // An ended list's records could once be changed too.
  return "collections" in selector && selector.collections
    ? [...selector.paths, ...selector.collections]
    : selector.paths;
};

/**
 * Whether a scope covers a path the build reads, or anything inside one. Paths
 * compare loosely, so a grant spelled in another case still counts.
 */
function reachesAny(scope: Scope, paths: readonly string[]): boolean {
  if (scope === null || paths.length === 0) return true;
  const read = paths.map(looseKey);
  return scope.some((granted) => {
    const key = looseKey(granted);
    return read.some(
      (path) =>
        key === "" ||
        path === "" ||
        path === key ||
        path.startsWith(`${key}/`) ||
        key.startsWith(`${path}/`),
    );
  });
}

// A pull can overlap both listings forRun tries. The share dialog already
// knows how to wait for it and check again. Never carry the result across
// an account switch or a new attachment of the same home.
export async function syncedLiveReloadRoster(
  id: string,
  rosters: Pick<ReturnType<typeof createShareRosters>, "forRun" | "forShare" | "observation">,
  context: (id: string) => unknown,
): Promise<ReachRoster | null> {
  const started = context(id);
  let roster = await rosters.forRun(id);
  if (context(id) !== started) return null;
  if (roster.kind === "unknown" || rosters.observation(id).freshness !== "fresh") {
    roster = await rosters.forShare(id);
  }
  return context(id) === started ? roster : null;
}

/**
 * Live Reload and Visitor Preview are allowed only in the signed-in owner's own
 * personal workspace when nobody else can edit or has edited the files a build
 * reads, so another person's synced change never builds and runs unreviewed
 * under the owner's authority.
 */
export function isSoloPersonalLiveReloadAllowed(input: {
  entry: RegistryEntry | undefined;
  joinedThroughServer: boolean;
  credentials: { userId: string; serverUrl: string } | null;
  normalizeServerUrl: (url: string) => string;
  roster: ReachRoster;
  rosterListing?: RosterListing | null;
  rosterFreshness?: RosterObservation["freshness"];
  /** The app's folder, then every file its build captured. */
  paths: readonly string[];
}): boolean {
  const {
    entry,
    joinedThroughServer,
    credentials,
    normalizeServerUrl,
    roster,
    rosterListing,
    rosterFreshness,
    paths,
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
      rosterListing.endedGrants.some((grant) => reachesAny(selectorScope(grant.selector), paths)) ||
      // A list can end while the canvas it came with stays shared.
      rosterListing.grants.some(
        (grant) =>
          grant.access === "edit" &&
          "endedCollections" in grant &&
          reachesAny(grant.endedCollections ?? [], paths),
      ) ||
      rosterListing.formerGrants.some(({ grant }) =>
        reachesAny(selectorScope(grant.selector), paths),
      ) ||
      rosterListing.links.some(
        (link) => link.ended && reachesAny(selectorScope(link.grant.selector), paths),
      )
    ) {
      return false;
    }
  }
  if (entry.remote && rosterFreshness !== "fresh") return false;
  if (roster.kind !== "owner") return false;
  if (
    roster.grants.some(
      (grant) =>
        grant.files && grantCanEditFiles(grant) && reachesAny(filesScope(grant.files), paths),
    )
  )
    return false;
  if ((roster.formerEditors ?? []).some((former) => reachesAny(filesScope(former.files), paths)))
    return false;
  return true;
}

type LiveBuildInterval = {
  baselineRemoteChanges: number | undefined;
  beforeCaptureRemoteChanges: number | null;
  afterCaptureRemoteChanges: number | null;
  unrelatedSince?: number | undefined;
};

/** Even an unchanged count needs a safe start. A queued change may already
 * count but still have a recovery file to write. Check every new input
 * back to the first capture. */
export function liveBuildIntervalIsClean(input: LiveBuildInterval): boolean {
  const before = input.beforeCaptureRemoteChanges;
  const after = input.afterCaptureRemoteChanges;
  const start = input.baselineRemoteChanges ?? before;
  return (
    start !== null &&
    before !== null &&
    after !== null &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(before) &&
    Number.isSafeInteger(after) &&
    start >= 0 &&
    before >= start &&
    after >= before &&
    input.unrelatedSince === start
  );
}

export function checkLiveReloadSourceProvenance(
  input: LiveBuildInterval & {
    syncedOrPaused: boolean;
    matchesApproved: boolean;
  },
): "allow" | "needs-review-latched" {
  if (!liveBuildIntervalIsClean(input)) return "needs-review-latched";
  if (
    input.baselineRemoteChanges === undefined &&
    !input.matchesApproved &&
    (input.syncedOrPaused || input.beforeCaptureRemoteChanges !== 0)
  ) {
    return "needs-review-latched";
  }
  return "allow";
}

export type LiveBuildDecision =
  | { kind: "needs-review"; latch?: true }
  | { kind: "unchanged" }
  | { kind: "build" };

/**
 * The checks of decideLiveBuild that need only the captured source, in its order, so an unchanged app is known
 * before it compiles. `changed`: the rest of the decision needs a build.
 */
export function decideLiveSource(
  input: LiveBuildInterval & {
    approved: AppPublicationCandidate;
    source: AppSourceAccess;
    /** The revision this view built last, or undefined for the approved one. */
    after: string | undefined;
    /** Whether the home syncs or its sync is paused, or null once it is no longer open. */
    syncedOrPaused: boolean | null;
  },
): { kind: "needs-review"; latch?: true } | { kind: "unchanged" } | { kind: "changed" } {
  const { approved, source } = input;
  if (!diffAppCapabilities(approved, source).unchanged) return { kind: "needs-review" };
  if (
    input.syncedOrPaused === null ||
    checkLiveReloadSourceProvenance({
      ...input,
      syncedOrPaused: input.syncedOrPaused,
      matchesApproved: source.sourceRevision === approved.sourceRevision,
    }) !== "allow"
  )
    return { kind: "needs-review", latch: true };
  return source.sourceRevision === (input.after ?? approved.sourceRevision)
    ? { kind: "unchanged" }
    : { kind: "changed" };
}

/**
 * Whether a captured live build may run without review. Checks go in this order, and the first refusal wins:
 * different capabilities or grants; source provenance, which latches; unchanged since the last build; the solo
 * personal workspace gate over every file the build read; and, for an automatic update, the gates a person
 * would otherwise review: grants, likely secrets, inputs outside the app folder, a revision in the app's
 * history so a restore holds, and the home being on Main. `soloAllowed` and `onMain` run only when reached.
 */
export async function decideLiveBuild(
  input: LiveBuildInterval & {
    approved: AppPublicationCandidate;
    prepared: { candidate: AppPublicationCandidate; likelySecrets: readonly unknown[] };
    appRoot: string;
    automatic: boolean;
    /** The revision this view built last, or undefined for the approved one. */
    after: string | undefined;
    /** Whether the home syncs or its sync is paused, or null once it is no longer open. */
    syncedOrPaused: boolean | null;
    history(): readonly { sourceRevision: string }[];
    soloAllowed(): Promise<boolean>;
    onMain(): Promise<boolean>;
  },
): Promise<LiveBuildDecision> {
  const { approved, prepared, appRoot } = input;
  const candidate = prepared.candidate;
  const source = decideLiveSource({ ...input, source: candidate });
  if (source.kind !== "changed") return source;
  if (!(await input.soloAllowed())) return { kind: "needs-review" };
  if (
    input.automatic &&
    (!canAutoUpdateApp(approved) ||
      prepared.likelySecrets.length ||
      candidate.inputs.some((file) => !file.path.startsWith(appRoot + "/")) ||
      input.history().some((old) => old.sourceRevision === candidate.sourceRevision) ||
      !(await input.onMain()))
  )
    return { kind: "needs-review" };
  return { kind: "build" };
}
