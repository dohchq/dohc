import type {
  WorkspaceEngineCapture,
  WorkspaceVersionConflictResolution,
} from "../workspaces/workspaceEngineCapture";
import { MergeStoppedError, type ApprovedFiles } from "../workspaces/privateCopyFiles";
import type { createVersionRounds, VersionChange } from "../versionRounds";
import { VersionFilesError } from "@dohc/workspace-engine-client";

type VersionCapture = Pick<
  WorkspaceEngineCapture,
  | "createVersion"
  | "switchVersion"
  | "finishVersionSwitch"
  | "mergeVersionIntoMain"
  | "updateVersionFromMain"
  | "setVersionArchived"
  | "resolveConflict"
  | "writeApprovedFiles"
>;

export type VersionOperation = { workspace: { workspaceId: string }; assertCurrent(): void };

// Versions record no author. A window that asks names itself, since it saved its own edits already.
export type VersionDoor = { window: number } | "agent";

type Announce<Result> = { done(result: Result): VersionChange; failed?: VersionChange };

export interface WorkspaceVersionActionDependencies {
  requireEngineCapture(
    workspaceId: string,
    feature: "Versions",
  ): Promise<{ capture: VersionCapture }>;
  /** Runs a change after the other windows showing the workspace save their open edits (versionRounds.ts). */
  versionRound: ReturnType<typeof createVersionRounds<unknown>>["run"];
  notifyRenderer(target: { workspaceId: string }): void;
  refreshPendingShare(workspaceId: string): void;
  queueCloudSync(workspaceId: string): void;
  noticesChanged(): void;
}

export type WorkspaceVersionActions = ReturnType<typeof createWorkspaceVersionActions>;

const UNCHANGED: Announce<unknown> = { done: () => ({}), failed: {} };

// The version changes for the window and agents alike: the engine call and
// what follows it. Each door shapes the result for its caller.
export function createWorkspaceVersionActions(deps: WorkspaceVersionActionDependencies) {
  async function change<Result>(
    operation: VersionOperation,
    door: VersionDoor,
    write: (capture: VersionCapture) => Promise<Result>,
    announce: Announce<NoInfer<Result>> | null,
  ): Promise<Result> {
    const { workspaceId } = operation.workspace;
    const { capture } = await deps.requireEngineCapture(workspaceId, "Versions");
    // A stale request must not ask the next workspace's windows to save.
    operation.assertCurrent();
    const run = async () => {
      // The round can wait for the windows, so check again.
      operation.assertCurrent();
      try {
        const result = await write(capture);
        // Null is a change that did not apply.
        if (result !== null) deps.notifyRenderer({ workspaceId });
        return result;
      } catch (error) {
        // Files can stop a change after it made or switched the version, and a
        // private copy's merge after some of its files.
        if (
          (error instanceof VersionFilesError &&
            (error.versionMade || error.outcome.kind === "unwritten")) ||
          (error instanceof MergeStoppedError && error.done.length > 0)
        )
          deps.notifyRenderer({ workspaceId });
        throw error;
      }
    };
    try {
      // The change waits for the windows to save their edits, and a failed
      // change still has them reopen on whichever version is active.
      return announce
        ? await deps.versionRound(
            workspaceId,
            run,
            announce,
            door === "agent" ? undefined : door.window,
          )
        : await run();
    } finally {
      // The active version decides which notes wait for the server.
      deps.refreshPendingShare(workspaceId);
    }
  }

  return {
    create: (operation: VersionOperation, input: { name: string }, door: VersionDoor) =>
      change(operation, door, (capture) => capture.createVersion(input.name), {
        done: (snapshot) => ({ activeVersionId: snapshot.activeVersionId }),
        failed: {},
      }),
    async switch(operation: VersionOperation, input: { versionId: string }, door: VersionDoor) {
      // The active version can only have files left to write, so no window has
      // to save and reopen its editors.
      const finished = await change(
        operation,
        door,
        (capture) => capture.finishVersionSwitch(input.versionId),
        null,
      );
      if (finished) return finished;
      return change(operation, door, (capture) => capture.switchVersion(input.versionId), {
        done: (switched) => ({ activeVersionId: switched.activeVersionId }),
        failed: {},
      });
    },
    merge: (operation: VersionOperation, input: { versionId: string }, door: VersionDoor) =>
      change(
        operation,
        door,
        (capture) => capture.mergeVersionIntoMain(input.versionId),
        UNCHANGED,
      ),
    update: (operation: VersionOperation, input: { versionId: string }, door: VersionDoor) =>
      change(
        operation,
        door,
        (capture) => capture.updateVersionFromMain(input.versionId),
        UNCHANGED,
      ),
    // Files a person approved from a private copy. It asks the windows to save
    // first, as a merge does, whoever asked for it.
    mergeCopy: async (operation: VersionOperation, approved: ApprovedFiles): Promise<void> => {
      try {
        await change(
          operation,
          "agent",
          (capture) => capture.writeApprovedFiles(approved),
          UNCHANGED,
        );
      } finally {
        deps.queueCloudSync(operation.workspace.workspaceId);
      }
    },
    archive: (
      operation: VersionOperation,
      input: { versionId: string; archived: boolean },
      door: VersionDoor,
    ) =>
      change(
        operation,
        door,
        (capture) => capture.setVersionArchived(input.versionId, input.archived),
        null,
      ),
    async resolve(
      operation: VersionOperation,
      input: {
        conflictId: string;
        resolution: WorkspaceVersionConflictResolution;
        pair?: { sourceVersionId: string; targetVersionId: string } | undefined;
      },
      door: VersionDoor,
    ) {
      const outcome = await change(
        operation,
        door,
        async (capture) => {
          const outcome = await capture.resolveConflict(
            input.conflictId,
            input.resolution,
            input.pair,
          );
          // Push the resolution promptly: "keep mine" changes nothing on disk, so
          // without this nudge the other machine's mirrored conflict would stay
          // open until an unrelated edit happened to trigger a sync.
          deps.queueCloudSync(operation.workspace.workspaceId);
          return outcome;
        },
        UNCHANGED,
      );
      // Notices drops a resolved sync conflict.
      deps.noticesChanged();
      return outcome;
    },
  };
}
