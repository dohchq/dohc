import { SECRET_PREFIXES } from "@dohc/security-contract/secret-prefix";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { SaveStateSchema } from "@dohc/workspace-contracts/save-state-schema";
import type { ArtifactAssetDescriptor } from "@dohc/workspace-engine-client";
import { z } from "zod";
import { ENGINE_YDOC_SESSION_ID_MAX_CHARS, ENGINE_YDOC_UPDATE_MAX_BYTES } from "../channels";
import type { OperationTable } from "../operationTable";
import { SharedDocumentOpenState } from "../sharedDocumentOpenState";
import { PATH_STRING, SAFE_RELATIVE_PATH, Sha256Hex, WORKSPACE_ID } from "./fields";

// Engine Y.Doc binding IPC. The renderer mints a bounded sessionId
// per open; main constructs the node-only live session (through the workspace's
// engine capture, reusing its store) and streams remote CRDT deltas back over
// the desktop:engine-ydoc-remote-update event channel. Updates cross IPC as raw
// Uint8Array (structured clone).
const ENGINE_YDOC_SESSION_ID = z.string().min(1).max(ENGINE_YDOC_SESSION_ID_MAX_CHARS);
// z.custom (not z.instanceof) so the inferred type is a plain `Uint8Array`
// (ArrayBufferLike) — matching yjs's update type and the transport — rather than
// the ArrayBuffer-narrowed shape z.instanceof yields.
const ENGINE_YDOC_UPDATE = z
  .custom<Uint8Array>((value) => value instanceof Uint8Array, "Y.Doc update must be a Uint8Array.")
  .superRefine((value, context) => {
    if (value.byteLength === 0) {
      context.addIssue({
        code: "custom",
        message: "Y.Doc update must not be empty.",
      });
    }
    if (value.byteLength > ENGINE_YDOC_UPDATE_MAX_BYTES) {
      context.addIssue({
        code: "custom",
        message:
          `ENGINE_YDOC_UPDATE_MAX_BYTES is ${ENGINE_YDOC_UPDATE_MAX_BYTES} bytes; ` +
          `the update is ${value.byteLength} bytes.`,
      });
    }
  });
// The file head an update's state was read with. `committed` marks the head
// of this session's own save. A head with no `sha256` installs state whose
// head is unknown. An update without a head came with none.
const ENGINE_YDOC_HEAD = z.union([
  z.object({ sha256: z.string().min(1).nullable().optional() }).strict(),
  // A save's receipt names the head it wrote.
  z.object({ sha256: z.string().min(1), committed: z.literal(true) }).strict(),
]);
const ENGINE_YDOC_DELIVERY = z.object({
  update: ENGINE_YDOC_UPDATE,
  head: ENGINE_YDOC_HEAD.optional(),
});
const ENGINE_YDOC_INITIAL_UPDATE = z.custom<Uint8Array>(
  (value) => value instanceof Uint8Array && value.byteLength <= ENGINE_YDOC_UPDATE_MAX_BYTES,
  "Y.Doc initial update is not a Uint8Array within the IPC byte bound.",
);

const ARTIFACT_ASSET_DESCRIPTOR: z.ZodType<ArtifactAssetDescriptor> = z.object({
  id: z.string().min(1),
  mimeType: z.string().min(1),
  created: z.number().int().nonnegative(),
  ref: SAFE_RELATIVE_PATH,
  sha256: Sha256Hex,
  lastRetrieved: z.number().int().nonnegative().optional(),
  version: z.number().int().nonnegative().optional(),
});

export const OpenEngineYDocSessionPayload = z.object({
  allowLossySourceSha256: Sha256Hex.optional(),
  workspaceId: WORKSPACE_ID,
  sessionId: ENGINE_YDOC_SESSION_ID,
  path: PATH_STRING,
});
export type OpenEngineYDocSessionPayload = z.infer<typeof OpenEngineYDocSessionPayload>;

export const engineYDocAdmissionOperations = {
  waitForEngineYDocAdmission: {
    capabilityId: "document.shared.admission.wait",
    scope: "workspace",
    handlerCheck: {
      check: "engineYDocSessionIpc.waitForAdmission",
      reason:
        "Owns the shared admission wait and checks the renderer generation and workspace attachment before and after readiness.",
    },
    channel: "desktop:engine-ydoc-wait-admission",
    payload: OpenEngineYDocSessionPayload,
    result: z.boolean(),
    guard: "trusted-sender",
  },
} satisfies OperationTable;

export const RetryEngineYDocSavePayload = z.object({
  allowLossySourceSha256: Sha256Hex.optional(),
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
  // Save it again, on a document whose file was deleted outside dohc: main
  // first puts the file back. Only that action sends it.
  recreateFile: z.literal(true).optional(),
});
export type RetryEngineYDocSavePayload = z.infer<typeof RetryEngineYDocSavePayload>;

// Try again on a document that couldn't save. Main settles the session open
// for that document when asked. "settled" means the settle ran; its outcome
// arrives as the session's next save state. "closed" means no session is
// open, so nothing settled. A settle that could not
// start or that failed rejects. With `recreateFile`, the session can be one
// whose tab has closed: its close was refused, so it still holds the text.
export const RetryEngineYDocSaveResult = z.enum(["settled", "closed"]);
export type RetryEngineYDocSaveResult = z.infer<typeof RetryEngineYDocSaveResult>;
export const engineYDocSaveOperations = {
  retryEngineYDocSave: {
    capabilityId: "document.save.retry",
    scope: "workspace",
    handlerCheck: {
      check: "engineYDocSessionIpc.retrySave",
      reason: "Settles only a document open in the workspace this window shows.",
    },
    channel: "desktop:engine-ydoc-retry-save",
    payload: RetryEngineYDocSavePayload,
    result: RetryEngineYDocSaveResult,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

export const OpenEngineYDocSessionResult = z.object({
  headSha256: z.string().nullable().optional(),
  available: z.boolean(),
  captureHeld: z.boolean().optional(),
  // A close released the file, but capture has not recorded the version
  // changed outside dohc yet. Opening again waits for it.
  outsideWriteWaiting: z.boolean().optional(),
  initialUpdate: ENGINE_YDOC_INITIAL_UPDATE.optional(),
  objectId: z.string().min(1).optional(),
  versionId: z.string().min(1).optional(),
  artifactAssets: z.array(ARTIFACT_ASSET_DESCRIPTOR).optional(),
  lineageGeneration: z.number().int().positive().optional(),
  keptEditsPath: z.string().min(1).optional(),
  // The path is not in the version the workspace is on — a version switch
  // removed it while this open was queued behind that switch.
  // This reason must not downgrade to the writable plain editor, because that
  // editor would autosave the path back into the version as a phantom file.
  notInVersion: z.boolean().optional(),
  // Main could no longer resolve the live file at the path the renderer read.
  // The caller must not recreate it through the writable plain editor.
  documentUnavailable: z.boolean().optional(),
  liveHostUnavailable: z.boolean().optional(),
  sharedWaiting: SharedDocumentOpenState.optional(),
  // The open did not land, and a session for this document may still be the
  // engine's. It is raised by an open that hit its retry deadline while the
  // engine was unreachable, an open whose refusal could not release its
  // own session, and a session main holds whose close failed. Like
  // notInVersion, it must not downgrade to the writable plain editor: a plain
  // autosave beside a session the engine still binds is a second writer to
  // the file. The caller stays read-only, states the reason, and offers a retry —
  // which is also what discharges what the failure left behind.
  engineMayHoldDocument: z.boolean().optional(),
  engineRefusedOpen: z
    .object({
      detail: z.string().min(1).max(500),
      message: z.string().min(1).max(500).optional(),
    })
    .optional(),
  // The engine committed the drawing, but its image records conflict with
  // authoritative storage. The drawing stays read-only. Retrying cannot
  // repair this terminal state.
  artifactAssetsInvalid: z.boolean().optional(),
  // A delete or move owns this path for an interval. The renderer must stay
  // read-only and offer a retry, without claiming that the operation finished.
  removalInProgress: z
    .object({
      operation: z.enum(["delete", "move"]),
      message: z.string().min(1),
    })
    .optional(),
});
export type OpenEngineYDocSessionResult = z.infer<typeof OpenEngineYDocSessionResult>;

export const ReadEngineYDocArtifactAssetPayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  // The full descriptor, not just the id: after a lineage replacement one id
  // can name both the winner's asset and a retired lineage's. The descriptor
  // selects among the descriptors main has pinned for this session — main
  // hydrates from its own pinned copy, never from these fields.
  descriptor: ARTIFACT_ASSET_DESCRIPTOR,
});
export type ReadEngineYDocArtifactAssetPayload = z.infer<typeof ReadEngineYDocArtifactAssetPayload>;

export const ReadEngineYDocArtifactAssetResult = z.object({
  descriptor: ARTIFACT_ASSET_DESCRIPTOR,
  bytes: z.custom<Uint8Array>(
    (value) => value instanceof Uint8Array && value.byteLength <= MAX_VERSIONED_BINARY_FILE_BYTES,
    `Artifact asset bytes must fit the engine's MAX_VERSIONED_BINARY_FILE_BYTES limit of ${MAX_VERSIONED_BINARY_FILE_BYTES} bytes.`,
  ),
});
export type ReadEngineYDocArtifactAssetResult = z.infer<typeof ReadEngineYDocArtifactAssetResult>;

export const AddEngineYDocImagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  sessionId: ENGINE_YDOC_SESSION_ID,
  id: z.string().min(1).max(256),
  mimeType: z.string().min(1).max(100),
  created: z.number().int().nonnegative(),
  bytes: z.custom<Uint8Array>(
    (value) =>
      value instanceof Uint8Array &&
      value.byteLength > 0 &&
      value.byteLength <= MAX_VERSIONED_BINARY_FILE_BYTES,
    `An image must hold 1 to ${MAX_VERSIONED_BINARY_FILE_BYTES} bytes.`,
  ),
  // The saved size of images stored earlier that the Sketch does not show yet.
  reservedBytes: z.number().int().nonnegative(),
});
export type AddEngineYDocImagePayload = z.infer<typeof AddEngineYDocImagePayload>;

// "stored" carries the record the editor writes into the Sketch beside the
// image. "too-large" gives the size the saved Sketch would reach.
export const AddEngineYDocImageResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("stored"), asset: ARTIFACT_ASSET_DESCRIPTOR }),
  z.object({
    status: z.literal("too-large"),
    actualBytes: z.number().int().positive(),
    limitBytes: z.number().int().positive(),
  }),
  // The session closed, or its Sketch no longer takes edits.
  z.object({ status: z.literal("unavailable") }),
]);
export type AddEngineYDocImageResult = z.infer<typeof AddEngineYDocImageResult>;

export const engineYDocImageOperations = {
  addEngineYDocImage: {
    capabilityId: "document.image.add",
    scope: "workspace",
    handlerCheck: {
      check: "engineYDocSessionIpc.addImage",
      reason: "Stores only into the document session this window opened.",
    },
    channel: "desktop:engine-ydoc-add-image",
    payload: AddEngineYDocImagePayload,
    result: AddEngineYDocImageResult,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

export const ApplyEngineYDocUpdatePayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  requestId: z.string().uuid(),
  update: ENGINE_YDOC_UPDATE,
  lineageGeneration: z.number().int().positive(),
  // Monotonic per-session local-edit counter. Main echoes the seq a settle
  // started at back on the save-state channel so the renderer never shows
  // "Saved" for a settle that predates the user's latest keystroke.
  //
  // Defaulted, never required: this handler is a hardened boundary whose
  // contract is an inert no-op for an unknown/foreign/read-only session — it
  // must never throw. A required field would reject at the schema, before the
  // session lookup, converting that silent refusal into an exception.
  seq: z.number().int().nonnegative().default(0),
});
export type ApplyEngineYDocUpdatePayload = z.infer<typeof ApplyEngineYDocUpdatePayload>;

export const ApplyEngineYDocUpdateResult = z.discriminatedUnion("accepted", [
  z.object({
    accepted: z.literal(true),
    // How long the editor may gather later typing into its next update.
    batchDelayMs: z.number().int().nonnegative().max(10_000).optional(),
  }),
  z.object({
    accepted: z.literal(false),
    reason: z.enum([
      "session-unavailable",
      "lineage-transition",
      "deleted",
      "object-changed",
      "read-only",
    ]),
  }),
]);
export type ApplyEngineYDocUpdateResult = z.infer<typeof ApplyEngineYDocUpdateResult>;

export const AcknowledgeEngineYDocLineageReplacementPayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  lineageGeneration: z.number().int().positive(),
});
export type AcknowledgeEngineYDocLineageReplacementPayload = z.infer<
  typeof AcknowledgeEngineYDocLineageReplacementPayload
>;
export const AcknowledgeEngineYDocLineageReplacementResult = z.discriminatedUnion("accepted", [
  z.object({
    accepted: z.literal(true),
    updates: z.array(ENGINE_YDOC_DELIVERY),
  }),
  z.object({
    accepted: z.literal(false),
    reason: z.enum(["session-unavailable", "lineage-transition"]),
  }),
]);
export type AcknowledgeEngineYDocLineageReplacementResult = z.infer<
  typeof AcknowledgeEngineYDocLineageReplacementResult
>;

export const CloseEngineYDocSessionPayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
});
export const EngineYDocOwnerHandoff = z
  .object({
    sessionId: ENGINE_YDOC_SESSION_ID,
    lineageGeneration: z.number().int().positive(),
  })
  .strict();
export type EngineYDocOwnerHandoff = z.infer<typeof EngineYDocOwnerHandoff>;
export type CloseEngineYDocSessionPayload = z.infer<typeof CloseEngineYDocSessionPayload>;

export const EngineYDocRemoteUpdateEvent = ENGINE_YDOC_DELIVERY.extend({
  sessionId: ENGINE_YDOC_SESSION_ID,
  lineageGeneration: z.number().int().positive(),
});
export type EngineYDocRemoteUpdateEvent = z.infer<typeof EngineYDocRemoteUpdateEvent>;

export const EngineYDocLineageReplacementEvent = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  update: ENGINE_YDOC_UPDATE,
  recoveredPaths: z.array(SAFE_RELATIVE_PATH),
  artifactAssets: z.array(ARTIFACT_ASSET_DESCRIPTOR),
  head: ENGINE_YDOC_HEAD.optional(),
  lineageGeneration: z.number().int().positive(),
});
export type EngineYDocLineageReplacementEvent = z.infer<typeof EngineYDocLineageReplacementEvent>;

// seq is the highest applyLocalUpdate seq main had journaled when this settle
// STARTED. The renderer clears to "saved" only once this covers its latest
// local edit — otherwise an in-flight settle's success would claim edits it
// never carried.
export const ReadOnlyTransitionCause = z.enum([
  "access-ended",
  "reconnecting",
  "live-stopped",
  "lineage-failure",
]);
export type ReadOnlyTransitionCause = z.infer<typeof ReadOnlyTransitionCause>;

export const SaveFailureReason = z
  .enum(["deleted", "read-only", "privacy-denied", "volume-shares-new-files", "document-too-dense"])
  .nullable();
export type SaveFailureReason = z.infer<typeof SaveFailureReason>;

export const EngineYDocSaveStateEvent = z.object({
  typingUnresolved: z.boolean().optional(),
  readOnlyCause: ReadOnlyTransitionCause.optional(),
  authorCapacity: z.boolean().optional(),
  editRefusal: z
    .object({
      workspaceId: WORKSPACE_ID,
      path: z.string(),
      requestId: z.string(),
      message: z.string(),
    })
    .optional(),
  sessionId: ENGINE_YDOC_SESSION_ID,
  // The document this session edits, so a listener outside its editor can
  // tell documents apart.
  workspaceId: WORKSPACE_ID,
  path: z.string(),
  state: SaveStateSchema,
  // The likely secret token kind the settled file holds, null for none.
  // Absent when this event did not write the file.
  secret: z.enum(SECRET_PREFIXES).nullable().optional(),
  access: z.enum(["read-only", "deleted", "object-changed"]).optional(),
  // The file changed outside dohc while this session held it. `unsaved` is
  // whether the document had edits no save carried.
  changedOutside: z.object({ unsaved: z.boolean() }).strict().optional(),
  // Text this device typed that someone else's change removed without having
  // seen it. It says nothing about the save state, which the event repeats.
  textRemoved: z
    .object({ text: z.string().min(1) })
    .strict()
    .optional(),
  // A settle failed to write the file, and why when a check can tell. Absent
  // for an edit refusal, an author-capacity refusal, and an error no settle
  // reported.
  // `unanswered` when nothing refused it: the engine stopped or ran out of time.
  saveFailure: z
    .object({ reason: SaveFailureReason, unanswered: z.literal(true).optional() })
    .optional(),
  // Sent while the session closes, after its editor has gone.
  closing: z.literal(true).optional(),
  seq: z.number().int().nonnegative(),
});
export type EngineYDocSaveStateEvent = z.infer<typeof EngineYDocSaveStateEvent>;
