import type { BrowserWindow } from "electron";
import { EngineMomentAuthor } from "./contracts/history";
import type {
  ActOnPrivateDraftResult,
  ListPrivateDraftsResult,
  PrivateDraftAction,
  WorkspaceVersionRecord,
  workspaceVersionOperations,
} from "./contracts/versions";
import type { protectedCopyOperations } from "./writeOperations";
import {
  heldChangeAuthorsForIpc,
  versionConflictForIpc,
  type EngineMomentAuthorNames,
} from "./engineHistoryIpc";
import type { WriteAuthor } from "@dohc/workspace-engine-client";
import type { OperationHandlers } from "./operationTable";
import type { VersionOperation, WorkspaceVersionActions } from "./workspaceVersionActions";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";

type VersionOperations = Pick<
  WorkspaceEngineCapture,
  | "listVersions"
  | "listOpenConflictsPage"
  | "listKeptCopies"
  | "saveKeptCopy"
  | "restoreProtectedCopy"
  | "discardProtectedCopy"
  | "heldNoteChange"
  | "listRetainedCopies"
  | "deleteRetainedCopies"
>;

/**
 * Main's private drafts for one window. Both methods derive the owner, the
 * account and the workspace's authority themselves: the workspace id and the
 * draft id come from the renderer. `list` answers with no drafts, rather than
 * failing, when the window may not see any. A `list` made during an `act` must
 * not end that act.
 */
export interface PrivateDrafts<Window = BrowserWindow> {
  list(window: Window, workspaceId: string): Promise<ListPrivateDraftsResult>;
  act(
    window: Window,
    workspaceId: string,
    id: string,
    action: PrivateDraftAction,
  ): Promise<ActOnPrivateDraftResult>;
}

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

export function workspaceVersionHandlers<Event = unknown, Window = BrowserWindow>(dependencies: {
  localPerson(): Promise<Extract<WriteAuthor, { kind: "human" }>>;
  neverShared(workspaceId: string): Promise<boolean>;
  authorNames(workspaceId: string, event: Event): EngineMomentAuthorNames;
  onRefusalsChanged?(): void;
  requireEngineCapture(
    workspaceId: string,
    feature: "Versions",
  ): Promise<{ capture: VersionOperations }>;
  notifyRenderer(target: { workspaceId: string }): void;
  activity: { queueCloudSync(workspaceId: string): void };
  /** The id of the window an event came from. */
  windowOf(event: Event): number;
  /** The version changes, shared with agents. */
  versions: WorkspaceVersionActions;
  /** The live window an event came from, which owns the private draft dialogs. */
  draftWindowOf?: ((event: Event) => Window | null) | undefined;
  /** Without it no private draft is listed and every action is unavailable. */
  privateDrafts?: PrivateDrafts<Window> | undefined;
}): OperationHandlers<typeof workspaceVersionOperations, Event, VersionOperation> {
  const { requireEngineCapture, notifyRenderer, activity, versions } = dependencies;

  async function requireVersionOperations(workspaceId: string) {
    const { capture } = await requireEngineCapture(workspaceId, "Versions");
    return capture;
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

    switchWorkspaceVersion: (input, { event, operation }) =>
      versions.switch(operation, input, { window: dependencies.windowOf(event) }),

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

    async listPrivateDrafts(input, { event }) {
      const window = dependencies.draftWindowOf?.(event);
      if (!window || !dependencies.privateDrafts) return { drafts: [] };
      return await dependencies.privateDrafts.list(window, input.workspaceId);
    },

    async actOnPrivateDraft(input, { event }) {
      const window = dependencies.draftWindowOf?.(event);
      if (!window || !dependencies.privateDrafts) return { status: "unavailable" };
      return await dependencies.privateDrafts.act(
        window,
        input.workspaceId,
        input.id,
        input.action,
      );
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

    async resolveWorkspaceVersionConflict(input, { event, operation }) {
      const resolution =
        input.resolution.kind === "keep-current"
          ? ({ kind: "keep-current" } as const)
          : input.resolution.kind === "keep-incoming"
            ? ({ kind: "apply-incoming" } as const)
            : ({ kind: "apply-merged", text: input.resolution.text } as const);
      const outcome = await versions.resolve(
        operation,
        { conflictId: input.conflictId, resolution, pair: input.pair, reviewId: input.reviewId },
        { window: dependencies.windowOf(event) },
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
