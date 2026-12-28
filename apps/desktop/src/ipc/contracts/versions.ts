import { z } from "zod";
import type { OperationTable } from "../operationTable";
import {
  engineStoredText,
  OPAQUE_ID,
  PATH_STRING,
  RetainedCopiesSummary,
  Sha256Hex,
  WORKSPACE_ID,
  WorkspaceIdPayload,
} from "./fields";

// Named versions. Product vocabulary only:
// a Version is a live parallel line of work; Main is the default one. All of
// these handlers are gated in main on the workspace's engine capture being
// attached.
// Conflict and compare sides are the hydrated stored bodies the timeline
// carries, passed through verbatim, so the bound is the engine's storage
// contract, not a transport ceiling. A side at that size does arrive:
// `compareVersionFilesPage` hydrates each differing path by `readTextBlob`,
// and `listTextConflicts` hydrates through `versionedText.readBlob` each side
// the engine withheld from a row past 8 MiB minus envelope headroom
// (`conflicts_list`, crates/dohc-workspace-engine/src/rpc/conflicts.rs).
//
// For a combined resolution the engine client also checks the whole encoded
// request against the negotiated frame size. JSON escaping can double the
// size of a newline-heavy body on the wire.
const VERSION_TEXT = engineStoredText("version text");

export const WorkspaceVersionRecord = z.object({
  id: OPAQUE_ID,
  name: z.string().min(1).max(200),
  kind: z.enum(["main", "named"]),
  createdAtMs: z.number(),
  // False for versions created from another named version — the alpha merge
  // surface only combines a version with the Main it was created from.
  canMergeIntoMain: z.boolean(),
  // The version this one was made from. Main has none.
  madeFromVersionId: OPAQUE_ID.optional(),
  // When this computer archived the version. Archived versions stay out of
  // the version menu until restored.
  archivedAtMs: z.number().optional(),
});
export type WorkspaceVersionRecord = z.infer<typeof WorkspaceVersionRecord>;

export const ListWorkspaceVersionsResult = z.object({
  versions: z.array(WorkspaceVersionRecord),
  activeVersionId: OPAQUE_ID,
});

export const SwitchWorkspaceVersionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  versionId: OPAQUE_ID,
});

export const SwitchWorkspaceVersionResult = z.object({
  activeVersionId: OPAQUE_ID,
  changedFileCount: z.number().int().min(0),
});

const ConflictBinarySide = z
  .object({ byteLength: z.number().int().nonnegative(), sha256: z.string().min(1).max(128) })
  .nullish();

export const WorkspaceVersionConflict = z.object({
  conflictId: OPAQUE_ID,
  path: PATH_STRING,
  sourceVersionId: OPAQUE_ID,
  targetVersionId: OPAQUE_ID,
  // Where the conflict came from — a version merge, or two
  // machines editing the same file while apart ("sync"). The review UI
  // labels the sides accordingly ("On this machine" / "On another machine").
  origin: z.enum(["merge", "sync"]).default("merge"),
  contentKind: z.enum(["text", "binary"]).default("text"),
  // null means "no file on that side" (added on one side, deleted on the
  // other). Raw texts only — the UI renders sides, never conflict markers.
  currentText: VERSION_TEXT.nullable(),
  incomingText: VERSION_TEXT.nullable(),
  baseText: VERSION_TEXT.nullable(),
  currentBinary: ConflictBinarySide,
  incomingBinary: ConflictBinarySide,
  baseBinary: ConflictBinarySide,
  // A newer version another computer saved, held until this conflict is
  // resolved. Identifiers are bounded as the engine bounds them. Absent
  // reads as none.
  waitingVersion: z
    .object({
      code: z.literal("resolve-existing-conflict"),
      objectId: z.string().min(1).max(512),
      originId: z.string().min(1).max(512),
      originSeq: z.number().int().nonnegative(),
    })
    .strict()
    .nullable()
    .default(null),
  // Where the incoming side has the file, when that is not `path`. Null when
  // either side has no file.
  incomingPath: PATH_STRING.nullable().default(null),
  // Names what a sync conflict shows, for the answer to it.
  review: z.object({ id: OPAQUE_ID }).nullable().default(null),
});
export type WorkspaceVersionConflict = z.infer<typeof WorkspaceVersionConflict>;

const VersionConflictPair = z.object({
  sourceVersionId: OPAQUE_ID,
  targetVersionId: OPAQUE_ID,
});

export const ListWorkspaceVersionConflictsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  afterConflictId: OPAQUE_ID.optional(),
  pair: VersionConflictPair.optional(),
});

export const ListWorkspaceVersionConflictsResult = z.object({
  conflicts: z.array(WorkspaceVersionConflict),
  nextAfterConflictId: OPAQUE_ID.nullable(),
});

export const ResolveWorkspaceVersionConflictPayload = z.object({
  workspaceId: WORKSPACE_ID,
  conflictId: OPAQUE_ID,
  resolution: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("keep-current") }),
    z.object({ kind: z.literal("keep-incoming") }),
    z.object({ kind: z.literal("keep-combined"), text: VERSION_TEXT }),
  ]),
  reviewId: OPAQUE_ID.optional(),
  pair: VersionConflictPair.optional(),
});

// The first page of the conflicts still open after the resolution.
export const ResolveWorkspaceVersionConflictResult = z.object({
  conflicts: z.array(WorkspaceVersionConflict),
  nextAfterConflictId: OPAQUE_ID.nullable(),
});
export type ResolveWorkspaceVersionConflictResult = z.infer<
  typeof ResolveWorkspaceVersionConflictResult
>;

// Files dohc moved aside while it saved, because another program changed
// them meanwhile. Each waits in the engine's staging directory until
// saveKeptCopy moves it to a visible copy. That answer is `saved` with the
// copy's path, `gone` when nothing is kept under the id any more, or
// `no-valid-name` when no name beside the file fits, so the copy stays kept.
export const KeptCopy = z.object({
  id: z.number().int(),
  path: z.string().min(1),
  keptAtMs: z.number().int().nonnegative(),
});
export type KeptCopy = z.infer<typeof KeptCopy>;
export const ListKeptCopiesResult = z.object({
  keptCopies: z.array(KeptCopy),
  more: z.boolean(),
});
export const SaveKeptCopyPayload = z.object({
  workspaceId: WORKSPACE_ID,
  id: z.number().int(),
});
export const SaveKeptCopyResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), path: z.string().min(1) }),
  z.object({ status: z.literal("gone") }),
  z.object({ status: z.literal("no-valid-name") }),
]);
export type SaveKeptCopyResult = z.infer<typeof SaveKeptCopyResult>;

// A protected file's change a sync replaced, kept on this computer under a
// UUID until Restore writes it back or Discard removes it for good. Answers
// name the path only; the text never crosses IPC.
export const ProtectedCopyPayload = z.object({
  workspaceId: WORKSPACE_ID,
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
});
export const DiscardProtectedCopyResult = z.object({
  status: z.literal("discarded"),
  path: z.string().min(1),
});

// Completed saves a pull replaced or removed, which dohc keeps privately on
// this computer for the account that made them. Main lists only what it has
// proved belongs to the signed-in owner of the asking window, and nothing
// otherwise. `id` is opaque and short-lived: main issues it to one window, so
// a window lists again before each action. Main shows the save dialog and the
// discard warning. Answers carry no destination.
// - saved: the copy was written; the kept version stays.
// - discarded: the kept version is gone for good.
// - cancelled: the person closed the dialog; nothing changed.
// - changed: the kept version is not the one listed; nothing changed.
// - unavailable: main could not act, or may not for this window; nothing changed.
// - uncertain: main cannot tell whether the last step finished. Never retried.
export const PrivateDraft = z.object({
  id: OPAQUE_ID,
  version: OPAQUE_ID,
  path: PATH_STRING,
  keptAtMs: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type PrivateDraft = z.infer<typeof PrivateDraft>;
export const ListPrivateDraftsResult = z.object({ drafts: z.array(PrivateDraft) });
export type ListPrivateDraftsResult = z.infer<typeof ListPrivateDraftsResult>;
export const PrivateDraftAction = z.enum(["saveAs", "discard"]);
export type PrivateDraftAction = z.infer<typeof PrivateDraftAction>;
export const ActOnPrivateDraftPayload = z
  .object({ workspaceId: WORKSPACE_ID, id: OPAQUE_ID, action: PrivateDraftAction })
  .strict();
export const ActOnPrivateDraftResult = z.object({
  status: z.enum(["saved", "discarded", "cancelled", "changed", "unavailable", "uncertain"]),
});
export type ActOnPrivateDraftResult = z.infer<typeof ActOnPrivateDraftResult>;

// Old versions of files the engine keeps on a drive that cannot tell it
// whether a program still has one open. dohc never deletes them itself. A
// list names those a delete may remove now, each with the revision the
// delete must match; a delete takes at most 100 and accepts that a program
// still using one may lose what it writes next.
export const RetainedCopy = z.object({
  id: z.number().int(),
  revision: z.number().int(),
});
export type RetainedCopy = z.infer<typeof RetainedCopy>;
export const ListRetainedCopiesResult = z.object({
  copies: z.array(RetainedCopy),
  more: z.boolean(),
  total: RetainedCopiesSummary,
});
export type ListRetainedCopiesResult = z.infer<typeof ListRetainedCopiesResult>;
export const MAX_RETAINED_COPIES_PER_DELETE = 100;
export const DeleteRetainedCopiesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  copies: z.array(RetainedCopy).max(MAX_RETAINED_COPIES_PER_DELETE),
  acceptLateWriteRisk: z.literal(true),
});
export const DeleteRetainedCopiesResult = z.object({
  deleted: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  remaining: RetainedCopiesSummary,
});
export type DeleteRetainedCopiesResult = z.infer<typeof DeleteRetainedCopiesResult>;

// A window works only on the versions of the workspace open in it.
const versionGuard = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "Versions stopped because this window changed workspaces. Open the workspace and try again.",
} as const;

// A window sees and acts on private drafts only in the workspace open in it.
const privateDraftsGuard = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "dohc stopped working on your kept versions because this window changed workspaces. Open the workspace and try again.",
} as const;

// A window deletes old file copies only in the workspace open in it.
const retainedCopiesGuard = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "dohc stopped deleting old file copies because this window changed workspaces. Open the workspace and try again.",
} as const;

export const HeldNoteChangePayload = z.discriminatedUnion("action", [
  z.object({ workspaceId: WORKSPACE_ID, path: PATH_STRING, action: z.literal("review") }).strict(),
  z
    .object({
      workspaceId: WORKSPACE_ID,
      path: PATH_STRING,
      action: z.enum(["drop", "undo"]),
      token: Sha256Hex,
    })
    .strict(),
]);
export const HeldNoteChangeResult = z
  .object({
    path: PATH_STRING,
    token: z.string(),
    authors: z.array(z.object({ name: z.string().nullable() }).strict()),
    held: z.boolean(),
    historyMomentId: z.string().nullable(),
    local: z.boolean().optional(),
  })
  .strict();
export type HeldNoteChangeResult = z.infer<typeof HeldNoteChangeResult>;

export const workspaceVersionOperations = {
  heldNoteChange: {
    capabilityId: "document.held.change",
    channel: "desktop:held-note-change",
    payload: HeldNoteChangePayload,
    result: HeldNoteChangeResult,
    ...versionGuard,
  },
  listWorkspaceVersions: {
    capabilityId: "version.list",
    channel: "desktop:list-workspace-versions",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListWorkspaceVersionsResult,
    ...versionGuard,
  },
  switchWorkspaceVersion: {
    capabilityId: "version.switch",
    channel: "desktop:switch-workspace-version",
    payload: SwitchWorkspaceVersionPayload,
    result: SwitchWorkspaceVersionResult,
    ...versionGuard,
  },
  listWorkspaceVersionConflicts: {
    capabilityId: "version.conflicts.list",
    channel: "desktop:list-workspace-version-conflicts",
    reads: true,
    payload: ListWorkspaceVersionConflictsPayload,
    result: ListWorkspaceVersionConflictsResult,
    ...versionGuard,
  },
  resolveWorkspaceVersionConflict: {
    capabilityId: "version.conflict.resolve",
    channel: "desktop:resolve-workspace-version-conflict",
    payload: ResolveWorkspaceVersionConflictPayload,
    result: ResolveWorkspaceVersionConflictResult,
    ...versionGuard,
  },
  listKeptCopies: {
    capabilityId: "file.kept.list",
    channel: "desktop:list-kept-copies",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListKeptCopiesResult,
    ...versionGuard,
  },
  saveKeptCopy: {
    capabilityId: "file.kept.save",
    channel: "desktop:save-kept-copy",
    payload: SaveKeptCopyPayload,
    result: SaveKeptCopyResult,
    ...versionGuard,
  },
  discardProtectedCopy: {
    capabilityId: "file.protected.discard",
    channel: "desktop:discard-protected-copy",
    payload: ProtectedCopyPayload,
    result: DiscardProtectedCopyResult,
    ...versionGuard,
  },
  listPrivateDrafts: {
    capabilityId: "file.private.list",
    channel: "desktop:list-private-drafts",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListPrivateDraftsResult,
    ...privateDraftsGuard,
  },
  actOnPrivateDraft: {
    capabilityIdsByAction: { saveAs: "file.private.save", discard: "file.private.discard" },
    channel: "desktop:act-on-private-draft",
    payload: ActOnPrivateDraftPayload,
    result: ActOnPrivateDraftResult,
    ...privateDraftsGuard,
  },
  listRetainedCopies: {
    capabilityId: "file.retained.list",
    channel: "desktop:list-retained-copies",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListRetainedCopiesResult,
    ...retainedCopiesGuard,
  },
  deleteRetainedCopies: {
    capabilityId: "file.retained.delete",
    channel: "desktop:delete-retained-copies",
    payload: DeleteRetainedCopiesPayload,
    result: DeleteRetainedCopiesResult,
    ...retainedCopiesGuard,
  },
} satisfies OperationTable;
