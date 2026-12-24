import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { AppDatasetRevisionLookup, DatasetRevision } from "@dohc/security-contract/dataset";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { createDiagnosticScrubber } from "./appFrontendVerifier";
import { decideLiveBuild, decideLiveSource, liveBuildIntervalIsClean } from "./liveReloadPolicy";
import type { LocalAppPrepared } from "./localAppStore";
import {
  prepareLocalAppPublication,
  type AppPublicationPreparationDependencies,
} from "./ownerAppPublication";

type LiveBuildCapture =
  | { kind: "needs-review"; latch?: boolean }
  | { kind: "unchanged"; remoteChanges: number }
  | {
      kind: "built";
      files: LocalAppPrepared["files"];
      sourceRevision: string;
      remoteChanges: number;
    };

export interface LiveBuildCaptureDeps {
  workspaceId: string;
  workspaceRoot: string | null | undefined;
  signal: AbortSignal;
  assertCurrent(): void;
  approvedApp(): Promise<{
    candidate: AppPublicationCandidate;
    history(): readonly { sourceRevision: string }[];
  }>;
  /** Scans the disk, so an edit made while dohc was closed is in the source. */
  flushCapture(): Promise<{ deferredWrites: readonly string[] }>;
  withAdapter<T>(work: (adapter: VersionedLiveAdapter) => Promise<T>): Promise<T | null>;
  compile: AppPublicationPreparationDependencies["compile"];
  datasetRevision(binding: AppDatasetRevisionLookup): Promise<DatasetRevision>;
  /** Whether the home syncs or its sync is paused, or null once it is no longer open. */
  syncedOrPaused(): boolean | null;
  soloAllowed(paths: readonly string[]): Promise<boolean>;
  onMain(): Promise<boolean>;
}

/**
 * Captures an app's current source and builds it when it may run without review. Source that matches
 * what the view runs is reported before it compiles, by the same checks a build passes.
 */
export async function captureLiveBuild(
  input: {
    appRoot: string;
    automatic?: boolean;
    after: string | undefined;
    baselineRemoteChanges: number | undefined;
    previousInputs?: readonly string[] | undefined;
    onSelected(paths: readonly string[]): void;
  },
  deps: LiveBuildCaptureDeps,
): Promise<LiveBuildCapture> {
  const { appRoot, after, baselineRemoteChanges, onSelected } = input;
  const { workspaceId, signal } = deps;
  const current = () => deps.assertCurrent();
  const readPaths = [appRoot];
  // Null when the engine cannot answer, which never counts as clean.
  const readRemoteChanges = (
    since: number | undefined,
    paths: readonly string[],
    held?: VersionedLiveAdapter,
  ) => {
    const read = (adapter: VersionedLiveAdapter) => adapter.remoteChangesForPaths(since, paths);
    return (held ? read(held) : deps.withAdapter(read)).catch(() => null);
  };
  const before = await readRemoteChanges(baselineRemoteChanges, [
    appRoot,
    ...(input.previousInputs ?? []),
  ]);
  current();
  if (
    !before ||
    !liveBuildIntervalIsClean({
      baselineRemoteChanges,
      beforeCaptureRemoteChanges: before.applied,
      afterCaptureRemoteChanges: before.applied,
      unrelatedSince: before.unrelatedSince,
    })
  ) {
    return { kind: "needs-review", latch: true };
  }
  const start = baselineRemoteChanges ?? before.applied;
  const readInterval = async (held?: VersionedLiveAdapter) => {
    const final = await readRemoteChanges(start, readPaths, held);
    current();
    return {
      baselineRemoteChanges,
      beforeCaptureRemoteChanges: before.applied,
      afterCaptureRemoteChanges: final?.applied ?? null,
      unrelatedSince: final?.unrelatedSince,
    };
  };
  const { candidate: approved, history } = await deps.approvedApp();
  const scrub = createDiagnosticScrubber(deps.workspaceRoot ?? []);
  let unchanged = false;
  const capture = await (async () => {
    const { deferredWrites } = await deps.flushCapture();
    current();
    return deps.withAdapter((adapter) =>
      prepareLocalAppPublication(
        { workspaceId, appRoot, versionId: "main" },
        {
          adapter,
          datasetAdapter: adapter,
          signal,
          assertCurrent: current,
          compile: deps.compile,
          deferredWrites,
          onSelected: (paths) => {
            readPaths.push(...paths);
            onSelected(paths);
          },
          resolveDatasetRevision: deps.datasetRevision,
          // Only an unchanged app stops here. Every other answer still comes from the full decision below.
          beforeCompile: async (source) => {
            // Through the adapter this run holds: a second run could wait for a close that waits for this one.
            const interval = await readInterval(adapter);
            const syncedOrPaused = deps.syncedOrPaused();
            const decision = decideLiveSource({
              approved,
              source,
              after,
              syncedOrPaused,
              ...interval,
            });
            unchanged = decision.kind === "unchanged";
            if (unchanged) throw new Error("The app has not changed.");
          },
        },
      ),
    );
  })().then(
    (prepared) => ({ prepared }),
    (error: unknown) => ({ error }),
  );
  current();
  if (unchanged) return { kind: "unchanged", remoteChanges: start };
  const interval = await readInterval();
  // A remote edit can make an input invalid or remove it while we compile.
  if (!liveBuildIntervalIsClean(interval)) return { kind: "needs-review", latch: true };
  if ("error" in capture) {
    const { error } = capture;
    throw new Error(scrub(error instanceof Error ? error.message : String(error)));
  }
  const { prepared } = capture;
  if (!prepared) throw new Error("dohc could not capture this app. Restart dohc and try again.");
  const decision = await decideLiveBuild({
    approved,
    prepared,
    appRoot,
    automatic: input.automatic === true,
    after,
    syncedOrPaused: deps.syncedOrPaused(),
    ...interval,
    history,
    // Inputs may sit beside the app's folder, so every file the build read is checked.
    soloAllowed: () => deps.soloAllowed(readPaths),
    onMain: () => deps.onMain(),
  });
  if (decision.kind === "needs-review") return decision;
  if (decision.kind === "unchanged") return { kind: "unchanged", remoteChanges: start };
  current();
  return {
    kind: "built",
    files: prepared.files,
    sourceRevision: prepared.candidate.sourceRevision,
    remoteChanges: start,
  };
}
