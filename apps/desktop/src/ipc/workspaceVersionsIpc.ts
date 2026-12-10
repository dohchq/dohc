import {
  EngineMomentAuthor,
  type WorkspaceVersionRecord,
  type workspaceVersionOperations,
} from "./bridgeContract";
import type { protectedCopyOperations } from "./writeOperations";
import {
  heldChangeAuthorsForIpc,
  versionConflictForIpc,
  type EngineMomentAuthorNames,
} from "./engineHistoryIpc";
import type { WriteAuthor } from "@dohc/workspace-engine-client";
import type { OperationHandlers } from "./operationTable";
import type { VersionOperation, WorkspaceVersionActions } from "./workspaceVersionActions";
import type {
  WorkspaceEngineCapture,
  WorkspaceVersionMergeResult,
} from "../workspaces/workspaceEngineCapture";

// Each engine page can carry up to about 8 MiB, so the Versions page's count
// stops here and shows "N+" past it.
const CONFLICT_COUNT_PAGES_MAX = 5;

type VersionOperations = Pick<
  WorkspaceEngineCapture,
  | "listVersions"
  | "createVersion"
  | "switchVersion"
  | "compareVersions"
  | "compareVersionsChangedCount"
  | "mergeVersionIntoMain"
  | "updateVersionFromMain"
  | "setVersionArchived"
  | "listOpenConflictsPage"
  | "countOpenMergeConflicts"
  | "resolveConflict"
  | "listKeptCopies"
  | "saveKeptCopy"
  | "restoreProtectedCopy"
  | "discardProtectedCopy"
  | "heldNoteChange"
  | "listRetainedCopies"
  | "deleteRetainedCopies"
  | "notVersioned"
>;

// A version as the versions menu and the CLI show it.
export function workspaceVersionForIpc(version: {
  id: string;
  name: string;
  kind: "main" | "named";
  createdAtMs: number;
  archivedAtMs?: number;
  forkPoint?: { versionId: string };
}): WorkspaceVersionRecord {
  return {
    id: version.id,
    name: version.name,
    kind: version.kind,
    createdAtMs: version.createdAtMs,
    canMergeIntoMain: version.kind === "named" && version.forkPoint?.versionId === "main",
    ...(version.forkPoint ? { madeFromVersionId: version.forkPoint.versionId } : {}),
    ...(version.archivedAtMs !== undefined ? { archivedAtMs: version.archivedAtMs } : {}),
  };
}

function writtenBy(personId: string, value: unknown): boolean {
  const author = EngineMomentAuthor.safeParse(value).data;
  if (author?.kind === "agent" || author?.kind === "automation")
    return author.onBehalfOf === personId;
  return (
    author?.kind === "human" &&
    !("humanName" in author) &&
    !author.relayConfirmed &&
    author.humanId === personId &&
    (author.onBehalfOf ?? personId) === personId
  );
}

export function workspaceVersionHandlers<Event = unknown>(dependencies: {
  localPerson(): Promise<Extract<WriteAuthor, { kind: "human" }>>;
  neverShared(workspaceId: string): Promise<boolean>;
  authorNames(workspaceId: string, event: Event): EngineMomentAuthorNames;
  onRefusalsChanged?(): void;
  requireEngineCapture(
    workspaceId: string,
    feature: "Versions",
  ): Promise<{ capture: VersionOperations }>;
  // Every file on the workspace's disk, by workspace-relative path.
  listDiskFiles(workspaceId: string): Promise<string[]>;
  notifyRenderer(target: { workspaceId: string }): void;
  activity: { queueCloudSync(workspaceId: string): void };
  /** The version changes, shared with agents. */
  versions: WorkspaceVersionActions;
}): OperationHandlers<typeof workspaceVersionOperations, Event, VersionOperation> {
  const { requireEngineCapture, notifyRenderer, activity, versions } = dependencies;

  async function requireVersionOperations(workspaceId: string) {
    const { capture } = await requireEngineCapture(workspaceId, "Versions");
    return capture;
  }

  async function mergeResultForIpc(
    workspaceId: string,
    pair: { sourceVersionId: string; targetVersionId: string },
    result: WorkspaceVersionMergeResult,
  ) {
    // The merge reports a count; the rows are open conflicts in the engine,
    // read back one page at a time like every other conflict reader.
    const page =
      result.conflictCount > 0
        ? await (await requireVersionOperations(workspaceId)).listOpenConflictsPage(undefined, pair)
        : { conflicts: [], nextAfterConflictId: null };
    return {
      mergedFileCount: result.mergedFileCount,
      unchangedFileCount: result.unchangedFileCount,
      conflictCount: result.conflictCount,
      replacedProtectedPaths: result.replacedProtectedPaths,
      skippedProtectedPaths: result.skippedProtectedPaths,
      conflicts: page.conflicts.map(versionConflictForIpc),
      nextAfterConflictId: page.nextAfterConflictId,
    };
  }

  return {
    async heldNoteChange(input, { event }) {
      const { workspaceId, ...params } = input;
      const person = await dependencies.localPerson();
      const request = params.action === "review" ? params : { ...params, author: person };
      const capture = await requireVersionOperations(workspaceId);
      const result = await capture.heldNoteChange(request);
      if (input.action !== "review") {
        notifyRenderer({ workspaceId: input.workspaceId });
        dependencies.onRefusalsChanged?.();
        activity.queueCloudSync(input.workspaceId);
      }
      const local =
        input.action === "review" &&
        result.held &&
        result.authors.length > 0 &&
        result.authors.every((author) => writtenBy(person.humanId, author)) &&
        (await dependencies.neverShared(workspaceId).catch(() => false));
      return {
        ...result,
        authors: heldChangeAuthorsForIpc(
          result.authors,
          dependencies.authorNames(workspaceId, event),
        ),
        ...(input.action === "review" ? { local } : {}),
      };
    },
    async listWorkspaceVersions(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      const snapshot = await capture.listVersions({ includeArchived: true });
      return {
        versions: snapshot.versions.map(workspaceVersionForIpc),
        activeVersionId: snapshot.activeVersionId,
      };
    },

    async listNotVersionedFiles(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return {
        paths: await capture.notVersioned(() => dependencies.listDiskFiles(input.workspaceId)),
      };
    },

    async createWorkspaceVersion(input, { operation }) {
      const snapshot = await versions.create(operation, input, "window");
      return {
        versions: snapshot.versions.map(workspaceVersionForIpc),
        activeVersionId: snapshot.activeVersionId,
      };
    },

    switchWorkspaceVersion: (input, { operation }) => versions.switch(operation, input, "window"),

    async compareWorkspaceVersions(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return await capture.compareVersions(input.versionId, {
        ...(input.afterPath !== undefined ? { afterPath: input.afterPath } : {}),
      });
    },

    async countWorkspaceVersionChanges(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return { count: await capture.compareVersionsChangedCount(input.versionId) };
    },

    async mergeWorkspaceVersion(input, { operation }) {
      return await mergeResultForIpc(
        input.workspaceId,
        { sourceVersionId: input.versionId, targetVersionId: "main" },
        await versions.merge(operation, input, "window"),
      );
    },

    async updateWorkspaceVersion(input, { operation }) {
      return await mergeResultForIpc(
        input.workspaceId,
        { sourceVersionId: "main", targetVersionId: input.versionId },
        await versions.update(operation, input, "window"),
      );
    },

    archiveWorkspaceVersion: (input, { operation }) => versions.archive(operation, input, "window"),

    async listKeptCopies(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return await capture.listKeptCopies();
    },

    async saveKeptCopy(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      const saved = await capture.saveKeptCopy(input.id);
      if (saved.status === "saved") notifyRenderer({ workspaceId: input.workspaceId });
      return saved;
    },

    async discardProtectedCopy(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return await capture.discardProtectedCopy(input.id);
    },

    async listRetainedCopies(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return await capture.listRetainedCopies();
    },

    async deleteRetainedCopies(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return await capture.deleteRetainedCopies(input.copies);
    },

    async listWorkspaceVersionConflicts(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      const page = await capture.listOpenConflictsPage(input.afterConflictId, input.pair);
      return {
        conflicts: page.conflicts.map(versionConflictForIpc),
        nextAfterConflictId: page.nextAfterConflictId,
      };
    },

    async countWorkspaceVersionConflicts(input) {
      const capture = await requireVersionOperations(input.workspaceId);
      return await capture.countOpenMergeConflicts(CONFLICT_COUNT_PAGES_MAX);
    },

    async resolveWorkspaceVersionConflict(input, { operation }) {
      const resolution =
        input.resolution.kind === "keep-current"
          ? ({ kind: "keep-current" } as const)
          : input.resolution.kind === "keep-incoming"
            ? ({ kind: "apply-incoming" } as const)
            : ({ kind: "apply-merged", text: input.resolution.text } as const);
      const outcome = await versions.resolve(
        operation,
        { conflictId: input.conflictId, resolution, pair: input.pair },
        "window",
      );
      return {
        conflicts: outcome.remaining.conflicts.map(versionConflictForIpc),
        nextAfterConflictId: outcome.remaining.nextAfterConflictId,
      };
    },
  };
}

// The window's handler for the protected-copy writes.
export function protectedCopyHandlers<Event>(dependencies: {
  requireEngineCapture(
    workspaceId: string,
    feature: "Versions",
  ): Promise<{ capture: Pick<VersionOperations, "restoreProtectedCopy"> }>;
  notifyRenderer(target: { workspaceId: string }): void;
  activity: { queueCloudSync(workspaceId: string): void };
}): OperationHandlers<typeof protectedCopyOperations, Event> {
  return {
    async restoreProtectedCopy(input) {
      const { capture } = await dependencies.requireEngineCapture(input.workspaceId, "Versions");
      const restored = await capture.restoreProtectedCopy(input.id);
      dependencies.activity.queueCloudSync(input.workspaceId);
      dependencies.notifyRenderer({ workspaceId: input.workspaceId });
      return restored;
    },
  };
}
