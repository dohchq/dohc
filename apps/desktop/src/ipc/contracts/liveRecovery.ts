import { LiveNoteRecord } from "@dohc/workspace-contracts/live-note";
import { z } from "zod";
import { RESTORE_FENCED_RECOVERY_LIMIT } from "../../workspaces/ownerLiveRecoveryLimits";
import { SAFE_RELATIVE_PATH, WorkspaceIdPayload } from "./fields";

// One document whose owner edits the server refused for good. The edits wait
// in a queue on this computer, or on the server when the server hosts the
// document, until the owner tries again or stops live editing. `incident`
// changes with each refusal, so a repeated refusal is news.
export const OwnerLiveQuarantine = z
  .object({
    objectId: z.string().min(1).max(512),
    path: SAFE_RELATIVE_PATH,
    reason: z.string().min(1).max(128),
    storedOn: z.enum(["this-computer", "server"]),
    incident: z.string().min(1).max(1024),
    // paused: waiting for the owner. retrying: the owner's Try again waits for
    // delivery. stopping: a Stop waits for the server to stop live editing.
    // not-written: a Stop took the edits into the document but could not write
    // them to the file.
    // copied: the server keeps them, and a recovery copy is on this computer.
    // cannot-write: as not-written, but dohc can only save a recovery copy.
    // unreadable: the engine on this computer refused to read the queue, for
    // `reason`; only Try again, which reads it again, can act on it.
    recovery: z.enum([
      "paused",
      "retrying",
      "stopping",
      "not-written",
      "cannot-write",
      "copied",
      "unreadable",
    ]),
    // The server keeps them in an earlier copy of the workspace, copied or not, so Try again cannot reach them.
    earlier: z.literal(true).optional(),
    // A restore set these edits aside; only a recovery copy can return them.
    saveOnly: z.literal(true).optional(),
  })
  .strict();
export type OwnerLiveQuarantine = z.infer<typeof OwnerLiveQuarantine>;
export const RetryOwnerLiveQuarantinePayload = WorkspaceIdPayload.extend({
  objectId: OwnerLiveQuarantine.shape.objectId,
  incident: OwnerLiveQuarantine.shape.incident,
}).strict();
// With `incident`, Save writes exactly that row's kept edits; with a path
// alone, the earliest a Stop still owes the file comes first.
export const SaveOwnerLiveRecoveryCopyPayload = WorkspaceIdPayload.extend({
  path: SAFE_RELATIVE_PATH,
  incident: OwnerLiveQuarantine.shape.incident.optional(),
}).strict();
// The readable copy is null when the kept edits could not be read as a document;
// the package, kept on this computer in .dohc/local, always holds their
// original bytes. `notInNote` counts kept edits the copy lists at its end
// because the note has no place for them. `storedOn` is where the kept edits
// came from. kept: they stay there. copied: the server heard of the copy and
// may now release them. ended: a Stop's stored edits, which dohc no longer keeps.
export const SaveOwnerLiveRecoveryCopyResult = z
  .object({
    copyPath: SAFE_RELATIVE_PATH.nullable(),
    packagePath: SAFE_RELATIVE_PATH,
    notInNote: z.number().int().nonnegative(),
    storedOn: OwnerLiveQuarantine.shape.storedOn,
    keptEdits: z.enum(["kept", "copied", "ended"]),
  })
  .strict();
export type SaveOwnerLiveRecoveryCopyResult = z.infer<typeof SaveOwnerLiveRecoveryCopyResult>;
// Packages Save recovery copy kept on this computer with no readable copy in
// the workspace. `path` is the note, or null when the package can't be read.
export const ListOwnerLiveRecoveryPackagesResult = z
  .object({
    packages: z.array(
      z.object({ path: SAFE_RELATIVE_PATH.nullable(), packagePath: SAFE_RELATIVE_PATH }).strict(),
    ),
  })
  .strict();
export type ListOwnerLiveRecoveryPackagesResult = z.infer<
  typeof ListOwnerLiveRecoveryPackagesResult
>;

export const OwnerLiveDocument = z
  .object({
    path: SAFE_RELATIVE_PATH,
    status: z.enum(["ready", "preparing", "paused", "unavailable", "retired"]),
    reason: z
      .enum([
        "document-unavailable",
        "workspace-changed",
        "session-host-refused",
        "session-host-diverged",
        "live-document-without-lineage",
        "live-seed-fidelity-refused",
        "live-document-too-large",
        "live-edit-unadmitted",
        "conflict-parent-withheld",
        "live-history-over-budget",
        "live-start-failing",
        "note-format-old",
      ])
      .optional(),
    // The server's word for why the row isn't live, and since when; a live-start-failing row has it. The server takes the word from a known list.
    failure: z
      .object({ word: z.string().regex(/^[a-z0-9-]{1,64}$/), since: z.iso.datetime() })
      .strict()
      .optional(),
    canResume: z.boolean(),
    historyHeld: z
      .object({
        since: z.iso.datetime(),
        limitBytes: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    record: LiveNoteRecord.optional(),
    movedTo: SAFE_RELATIVE_PATH.optional(),
    // A retired row's: its owner's Pause or Stop retired it. One the server released without either goes live again when its owner opens it.
    stopped: z.boolean().optional(),
    // The server answered this computer's Stop, which finishes once this computer has the server's last save.
    stopping: z.literal(true).optional(),
    // The server refused this document's edits for good, and dohc keeps them where `storedOn` says.
    quarantine: OwnerLiveQuarantine.shape.recovery.optional(),
    earlier: OwnerLiveQuarantine.shape.earlier,
    saveOnly: OwnerLiveQuarantine.shape.saveOnly,
    // Save-only edits whose live editing session ended with their page's live lineage.
    sessionEnded: z.literal(true).optional(),
    storedOn: OwnerLiveQuarantine.shape.storedOn.optional(),
    // Those kept edits' incident, which Save recovery copy names to save them.
    incident: OwnerLiveQuarantine.shape.incident.optional(),
    // The server's document at this path, whose kept edits the row shows and which its Stop and Try again name.
    objectId: OwnerLiveQuarantine.shape.objectId,
  })
  .strict();
export type OwnerLiveDocument = z.infer<typeof OwnerLiveDocument>;
// Edits a restore set aside get a row each, apart from the server's document.
// Sync status carries the same queues, so Live documents can list these rows
// when it cannot read the server's list.
export function saveOnlyLiveDocuments(
  quarantines: readonly OwnerLiveQuarantine[],
): OwnerLiveDocument[] {
  return quarantines
    .filter((row) => row.saveOnly)
    .map((row) => ({
      path: row.path,
      objectId: row.objectId,
      status: "paused",
      canResume: false,
      quarantine: row.recovery,
      storedOn: row.storedOn,
      incident: row.incident,
      saveOnly: true,
      ...(row.reason === "retired" ? { sessionEnded: true } : {}),
    }));
}
// What a Stop did with edits the server refused: wrote them into the file,
// or kept them on this computer because it could not. `already` when the
// server says live editing was already stopped, so this Stop changed nothing.
export const StopOwnerLiveDocumentResult = z
  .object({
    keptEdits: z.enum(["none", "recovered", "kept"]),
    already: z.literal(true).optional(),
  })
  .strict();
export type StopOwnerLiveDocumentResult = z.infer<typeof StopOwnerLiveDocumentResult>;
export const ListOwnerLiveDocumentsPayload = WorkspaceIdPayload.extend({
  retiredAfter: SAFE_RELATIVE_PATH.optional(),
}).strict();
export const OwnerLiveDocumentsResult = z
  .object({
    documents: z.array(OwnerLiveDocument).max(128 + RESTORE_FENCED_RECOVERY_LIMIT),
    nextCursor: SAFE_RELATIVE_PATH.nullable(),
  })
  .strict();
export type OwnerLiveDocumentsResult = z.infer<typeof OwnerLiveDocumentsResult>;
export const OwnerLiveDocumentActionPayload = WorkspaceIdPayload.extend({
  path: SAFE_RELATIVE_PATH,
}).strict();
// Stop again from a kept-edits row names that row's document, so it acts on no other.
// `objectId` is the server's document a list row names: the Stop acts on it
// alone, and on the server only when this computer no longer has it.
export const StopOwnerLiveDocumentPayload = OwnerLiveDocumentActionPayload.extend({
  objectId: OwnerLiveQuarantine.shape.objectId.optional(),
  again: z
    .object({
      objectId: OwnerLiveQuarantine.shape.objectId,
      recovery: z.enum(["not-written", "stopping"]),
    })
    .strict()
    .optional(),
}).strict();

const OWNER_LIVE_SHARE_ID = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const OwnerLiveRefusal = z
  .object({
    shareId: OWNER_LIVE_SHARE_ID,
    paths: z.array(SAFE_RELATIVE_PATH).max(100),
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1024),
  })
  .strict();
export const ListOwnerLiveRefusalsPayload = WorkspaceIdPayload.extend({
  after: OWNER_LIVE_SHARE_ID.optional(),
}).strict();
export const OwnerLiveRefusalsResult = z
  .object({
    refusals: z.array(OwnerLiveRefusal).max(64),
    nextCursor: OWNER_LIVE_SHARE_ID.nullable(),
  })
  .strict();
export const RetryOwnerLiveSharePayload = WorkspaceIdPayload.extend({
  shareId: OWNER_LIVE_SHARE_ID,
}).strict();
