import { asRecord } from "@dohc/workspace-core";
import { readableString } from "./currentFiles";
import {
  type BlobReference,
  type ConflictResolveEnvelopeContext,
  conflictResolveBlobs,
} from "../conflictResolve";

export function versionIdFromVersionCreatePayload(payloadJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  return record ? readableString(record.versionId) : null;
}

// Every blob sha an op requires the relay to already hold before the op may be
// durably logged. The engine's collect_blob_refs names the same set. Both are
// held to crates/dohc-engine-sync/tests/blob-references/vectors.json, here by
// blobReferences.vectors.test.ts and there by
// shared_blob_reference_vectors_match_every_owned_op.
// The push client uploads precisely this set (text, binary and Y.Doc) before
// POST /log, so validating the same set neither rejects an honest push nor
// lets a referencing op slip through unvalidated. Enumerated by op kind:
//   - moment.append:      payloadBefore/After/before blob shas (both content
//                         kinds ship as uploaded blobs), and a settlement's
//                         accepted state blob.
//   - conflict.open: base/current/incoming state shas, but only for
//                         binary states -- text conflict states carry their
//                         bytes INLINE in the payload and are never uploaded,
//                         so requiring them would wrongly reject a valid op.
//   - version.create:     every forkSnapshot blob sha (both content kinds).
//   - ydoc.update:        the update blob.
//   - live.audit.application: the update blob and every manifest chunk.
//   - live.audit.settlement:  the Markdown projection and the accepted state.
//   - live.audit.base:    the checkpoint's state.
//   - secret.file.put:    the ciphertext blob sha.
//   - secret.version.fork: every row's ciphertext blob sha.
// conflict.resolve formatVersion 1 is the narrow exception to opaque payload
// handling: its compact state transition is parsed strictly so every required
// side and successor blob is pinned before the atomic append. A malformed
// compound payload throws a classified 400 instead of yielding no roots.
// All other kinds (workspace.init, secret.file.delete, chat.*, reserved
// version.rename/chat.thread.update, and any unknown/opaque kind) reference no
// uploaded blobs. Fully defensive: a malformed payload shape yields no refs
// for that branch rather than throwing (the store's apply-time validation is
// the fail-closed backstop for shape).
//
// `file` marks a file's own binary content, the only kind a server may hold in
// parts instead of whole. Text, Y.Doc, secret and audit bytes never are: their
// readers need them in one piece. `objectId` is the file it belongs to, empty if
// the op names none.
export function referencedBlobs(
  opKind: string,
  payloadJson: string,
  context: ConflictResolveEnvelopeContext,
): BlobReference[] {
  if (opKind === "conflict.resolve") {
    return conflictResolveBlobs(payloadJson, context);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return [];
  }
  const record = asRecord(parsed);
  if (!record) return [];
  const blobs: BlobReference[] = [];
  const push = (value: unknown, contentKind?: unknown, object?: unknown): void => {
    if (typeof value === "string" && value.length > 0)
      blobs.push({
        sha256: value,
        file: contentKind === "binary",
        objectId: readableString(object) ?? "",
      });
  };
  if (opKind === "moment.append") {
    push(record.payloadBeforeBlobSha256, record.payloadBeforeContentKind, record.objectId);
    push(record.payloadAfterBlobSha256, record.payloadAfterContentKind, record.objectId);
    push(record.beforeBlobSha256, record.beforeContentKind, record.objectId);
    const reference = asRecord(record.settlementReference);
    const settlement = reference ? asRecord(reference.record) : null;
    if (settlement) push(settlement.acceptedStateBlobSha256);
  } else if (opKind === "conflict.open") {
    for (const key of ["base", "current", "incoming"] as const) {
      const state = asRecord(record[key]);
      if (state && state.exists === true && state.contentKind === "binary") {
        push(state.sha256, state.contentKind, state.objectId);
      }
    }
  } else if (opKind === "version.create") {
    const snapshots = Array.isArray(record.forkSnapshots) ? record.forkSnapshots : [];
    for (const raw of snapshots) {
      const snapshot = asRecord(raw);
      if (snapshot) push(snapshot.blobSha256, snapshot.contentKind, snapshot.objectId);
    }
  } else if (opKind === "ydoc.update") {
    // A ydoc.update's Yjs bytes are content-addressed like any binary blob. The
    // relay stays content-agnostic (dumb log) but must count this reference so
    // (a) append-time validation requires the blob uploaded first, and (b) the
    // blob GC treats a blob a live ydoc.update op references as a ROOT — a live
    // rich-doc update blob is never collected out from under the log.
    push(record.updateBlobSha256);
  } else if (opKind === "live.audit.application") {
    push(record.updateBlobSha256);
    const manifest = asRecord(record.manifest);
    const chunks = Array.isArray(manifest?.chunks) ? manifest.chunks : [];
    for (const value of chunks) {
      const chunk = asRecord(value);
      if (chunk) push(chunk.sha256);
    }
  } else if (opKind === "live.audit.settlement") {
    const audit = asRecord(record.record);
    if (audit) {
      push(audit.markdownDigest);
      push(audit.acceptedStateBlobSha256);
    }
  } else if (opKind === "live.audit.base") {
    const audit = asRecord(record.record);
    const checkpoint = audit ? asRecord(audit.checkpoint) : null;
    if (checkpoint) push(checkpoint.stateDigest);
  } else if (opKind === "secret.file.put") {
    push(record.ciphertextSha256);
  } else if (opKind === "secret.version.fork") {
    const rows = Array.isArray(record.rows) ? record.rows : [];
    for (const raw of rows) {
      const row = asRecord(raw);
      if (row) push(row.ciphertextSha256);
    }
  }
  return blobs;
}

export function referencedBlobShas(...input: Parameters<typeof referencedBlobs>): string[] {
  return referencedBlobs(...input).map((blob) => blob.sha256);
}
