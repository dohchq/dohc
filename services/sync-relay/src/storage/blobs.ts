import { type StorageContext } from "./context";
import { assertContentQuota } from "./accountPlans";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { SETTLEMENT_BINDINGS, SETTLEMENT_CUTS } from "./hostedSettlementSchema";
import { reclaimableOwnerPublications, retirePublication } from "./publications";
import { LIVE_JOURNAL_TABLE } from "./schema";
import { type PutBlobResult, type CollectUnreferencedBlobsResult } from "./types";
import { assertWorkspaceQuota } from "./workspaces";
import {
  BLOB_LOG_TEXT_CHUNK,
  REFERENCES_BLOBS,
  blobLogPayloadChunks,
  currentBlobLogSequence,
  isCanonicalBlobSha,
  removeBlobLogReferences,
} from "./blobLogRoots";

const DIRECT_SQL_INVENTORY_LIMIT = 16;

async function excludeLogReferencedBlobs(
  storage: StorageContext,
  workspaceId: string,
  remaining: Set<string>,
): Promise<string[]> {
  if (remaining.size === 0) return [];
  if (remaining.size <= DIRECT_SQL_INVENTORY_LIMIT) {
    // A few LIKE probes avoid copying a large raw payload into JavaScript.
    const reference = storage.db.prepare(`SELECT 1 FROM sync_relay_log
      WHERE workspace_id = ? AND ${REFERENCES_BLOBS} AND payload_json LIKE '%' || ? || '%' LIMIT 1`);
    for (const sha of remaining) {
      if (reference.get(workspaceId, sha) !== undefined) remaining.delete(sha);
    }
    return Array.from(remaining);
  }
  let canonicalRemaining = 0;
  for (const sha of remaining) {
    if (isCanonicalBlobSha(sha)) canonicalRemaining++;
  }
  if (canonicalRemaining === 0) return Array.from(remaining);
  // Bound this read-only pass; later roots remain covered by locked deletion.
  const throughSeq = currentBlobLogSequence(storage.db, workspaceId);
  let pieces = 0;
  let characters = 0;
  for (const payload of blobLogPayloadChunks(storage.db, workspaceId, throughSeq)) {
    canonicalRemaining -= removeBlobLogReferences(remaining, payload);
    if (canonicalRemaining === 0) break;
    characters += payload.length;
    if (++pieces >= 32 || characters >= BLOB_LOG_TEXT_CHUNK) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      pieces = 0;
      characters = 0;
    }
  }
  // Noncanonical storage identifiers retain the original SQL LIKE behavior,
  // including wildcard characters, through the unchanged locked delete check.
  return Array.from(remaining);
}

export type PutBlobInput = {
  workspaceId: string;
  sha256: string;
  content: Uint8Array;
  createdAtMs: number;
};

export function putBlob(storage: StorageContext, input: PutBlobInput): PutBlobResult {
  return storage.tx(() => putBlobInTransaction(storage, input));
}

function isUnsettledSettlementBlob(
  storage: StorageContext,
  workspaceId: string,
  sha256: string,
  byteLength: number,
): boolean {
  const matches = `
    SELECT journal_cursor FROM ${SETTLEMENT_CUTS} WHERE state_sha256 = ? AND state_byte_length = ?
    UNION ALL
    SELECT journal_cursor FROM ${SETTLEMENT_CUTS} WHERE markdown_sha256 = ? AND markdown_byte_length = ?`;
  const unbound = `NOT EXISTS (
    SELECT 1 FROM ${SETTLEMENT_BINDINGS} b
     WHERE b.workspace_id = j.workspace_id
       AND b.main_version_id = j.main_version_id
       AND b.object_id = j.object_id
       AND b.lineage_claim_id = j.lineage_claim_id
       AND b.terminal_cursor >= j.journal_cursor
  )`;
  const digest = [sha256, byteLength, sha256, byteLength] as const;
  // Common Markdown (e.g. empty notes) can match many other workspaces.
  // Bound global index work before choosing which side of the join to walk.
  if (storage.db.prepare(`${matches} LIMIT 1 OFFSET 64`).get(...digest)) {
    return (
      storage.db
        .prepare(`SELECT 1 FROM ${LIVE_JOURNAL_TABLE} j
      CROSS JOIN ${SETTLEMENT_CUTS} c ON c.journal_cursor = j.journal_cursor
      WHERE j.workspace_id = ? AND (
        (c.state_sha256 = ? AND c.state_byte_length = ?) OR
        (c.markdown_sha256 = ? AND c.markdown_byte_length = ?)
      ) AND ${unbound} LIMIT 1`)
        .get(workspaceId, ...digest) !== undefined
    );
  }
  // CROSS JOIN keeps the digest probes first even without SQLite statistics.
  return (
    storage.db
      .prepare(`SELECT 1 FROM (${matches}) c
    CROSS JOIN ${LIVE_JOURNAL_TABLE} j ON j.journal_cursor = c.journal_cursor
    WHERE j.workspace_id = ? AND ${unbound} LIMIT 1`)
      .get(...digest, workspaceId) !== undefined
  );
}

export function putBlobInTransaction(storage: StorageContext, input: PutBlobInput): PutBlobResult {
  const byteLength = input.content.byteLength;
  const createdAtMs = Math.trunc(input.createdAtMs);
  // A repeated upload restarts the grace window, so collection cannot take
  // bytes the uploader was just told are stored before its reference lands.
  const refreshed = storage.db
    .prepare(
      `UPDATE sync_relay_blobs SET created_at_ms = max(created_at_ms, ?)
         WHERE workspace_id = ? AND sha256 = ?`,
    )
    .run(createdAtMs, input.workspaceId, input.sha256);
  if (refreshed.changes > 0) {
    // Stored bytes that no longer match their digest are replaced, never confirmed.
    const damaged = storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_blobs
         WHERE workspace_id = ? AND sha256 = ? AND (byte_length <> ? OR content IS NOT ?)`,
      )
      .get(input.workspaceId, input.sha256, byteLength, input.content);
    if (!damaged || sha256Hex(input.content) !== input.sha256)
      return { byteLength, alreadyHad: true };
    storage.db
      .prepare(
        `UPDATE sync_relay_blobs SET content = ?, byte_length = ?
           WHERE workspace_id = ? AND sha256 = ?`,
      )
      .run(input.content, byteLength, input.workspaceId, input.sha256);
    return { byteLength, alreadyHad: false };
  }
  // Already-accepted live edits must be able to upload their relay-verified settlement
  // state and Markdown blobs even if the account later hits its storage cap or downgrades.
  if (isUnsettledSettlementBlob(storage, input.workspaceId, input.sha256, byteLength)) {
    assertWorkspaceQuota(storage, input.workspaceId, byteLength);
  } else {
    assertContentQuota(storage, input.workspaceId, byteLength);
  }
  storage.db
    .prepare(
      `INSERT INTO sync_relay_blobs (workspace_id, sha256, byte_length, content, created_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
    )
    .run(input.workspaceId, input.sha256, byteLength, Buffer.from(input.content), createdAtMs);
  return { byteLength, alreadyHad: false };
}

export async function collectUnreferencedBlobs(
  storage: StorageContext,
  workspaceId: string,
  options: { nowMs: number },
): Promise<CollectUnreferencedBlobsResult> {
  const reclaimable = reclaimableOwnerPublications(storage, workspaceId, options.nowMs);
  if (reclaimable.length)
    storage.tx(() => {
      for (const id of reclaimable) retirePublication(storage, id);
    });
  // Release expired layouts first. The public inventory counts only raw blobs.
  // A server that turned large files off again still keeps the ones it has.
  const withLayouts = storage.largeFiles.present;
  if (withLayouts) await sweep(storage, workspaceId, options, "sync_relay_file_layouts", false);
  return sweep(storage, workspaceId, options, "sync_relay_blobs", withLayouts);
}

async function sweep(
  storage: StorageContext,
  workspaceId: string,
  options: { nowMs: number },
  table: "sync_relay_blobs" | "sync_relay_file_layouts",
  checkPins: boolean,
): Promise<CollectUnreferencedBlobsResult> {
  const unpinned = (alias: string) =>
    checkPins
      ? `AND NOT EXISTS (
    SELECT 1 FROM sync_relay_file_layout_parts pin
    WHERE pin.workspace_id=${alias}.workspace_id AND pin.part_sha256=${alias}.sha256
  )`
      : "";
  // Grace window (item 4): never reclaim a blob younger than blobGraceMs, so
  // a blob uploaded just before its referencing log op is appended survives
  // the gap between the two phases. cutoff is the newest created_at_ms still
  // eligible for collection.
  //
  // An open proposal's content is referenced too, and the log
  // cannot say so — a proposed change is not in the log, which is the whole
  // point of holding it. Without this second clause a proposal left open
  // past the grace window would lose its content to the sweep and could
  // never be accepted, so the granter's only honest answer would be
  // "decline". Removal receipts retain declined proposals during Undo.
  // Immutable publications retain their manifest and bundle pins after withdrawal.
  const cutoff = options.nowMs - storage.options.blobGraceMs;
  const retainedProposal = `(p.state = 'open' OR EXISTS (
      SELECT 1 FROM sync_relay_share_removals r, json_each(r.proposals_json) proposal
      WHERE r.share_id = p.share_id AND r.undone = 0 AND r.voided = 0
        AND r.expires_at_ms > ? AND proposal.value = p.proposal_id
    ))`;
  // Read aged candidates without a write lock, then scan log roots once.
  const agedCandidates = new Set<string>();
  const agedRows = storage.db
    .prepare(
      `SELECT b.sha256
         FROM ${table} b
         WHERE b.workspace_id = ?
           AND b.created_at_ms <= ?
           ${unpinned("b")}
           AND NOT EXISTS (
             SELECT 1
             FROM sync_relay_share_proposal_ops o
             JOIN sync_relay_share_proposals p ON p.proposal_id = o.proposal_id
             WHERE p.workspace_id = b.workspace_id
               AND ${retainedProposal}
               AND o.after_blob_sha256 = b.sha256
           )
           AND NOT EXISTS (
             SELECT 1 FROM sync_relay_app_publication_blobs p
             WHERE p.workspace_id = b.workspace_id AND p.sha256 = b.sha256
           )
         ORDER BY b.sha256`,
    )
    .iterate(workspaceId, cutoff, options.nowMs);
  for (const row of agedRows) agedCandidates.add(String(row.sha256));
  const smallInventory = agedCandidates.size <= DIRECT_SQL_INVENTORY_LIMIT;
  const candidates = await excludeLogReferencedBlobs(storage, workspaceId, agedCandidates);
  if (candidates.length === 0) return { removed: 0, removedSha256s: [] };
  // Discovery never grants deletion authority. Each transaction reads current
  // log roots before deletion and keeps proposal, publication, and age checks.
  const removedSha256s: string[] = [];
  const deleteStmt = storage.db.prepare(
    `DELETE FROM ${table}
       WHERE workspace_id = ? AND sha256 = ? AND created_at_ms <= ?
         ${unpinned(table)}
         AND NOT EXISTS (
           SELECT 1
           FROM sync_relay_log l
           WHERE l.workspace_id = ? AND l.${REFERENCES_BLOBS}
             AND l.payload_json LIKE '%' || ? || '%'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM sync_relay_share_proposal_ops o
           JOIN sync_relay_share_proposals p ON p.proposal_id = o.proposal_id
           WHERE p.workspace_id = ? AND ${retainedProposal} AND o.after_blob_sha256 = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM sync_relay_app_publication_blobs p
           WHERE p.workspace_id = ${table}.workspace_id AND p.sha256 = ${table}.sha256
         )`,
  );
  const deleteScannedStmt =
    !smallInventory && candidates.length > 1
      ? storage.db.prepare(
          `DELETE FROM ${table}
       WHERE workspace_id = ? AND sha256 = ? AND created_at_ms <= ?
         ${unpinned(table)}
         AND NOT EXISTS (
           SELECT 1 FROM sync_relay_share_proposal_ops o
           JOIN sync_relay_share_proposals p ON p.proposal_id = o.proposal_id
           WHERE p.workspace_id = ? AND ${retainedProposal} AND o.after_blob_sha256 = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM sync_relay_app_publication_blobs p
           WHERE p.workspace_id = ${table}.workspace_id AND p.sha256 = ${table}.sha256
         )`,
        )
      : null;
  const CHUNK = 200;
  for (let start = 0; start < candidates.length; start += CHUNK) {
    const chunk = candidates.slice(start, start + CHUNK);
    storage.tx(() => {
      const unreferenced = new Set(chunk.filter(isCanonicalBlobSha));
      // One canonical candidate already needs only one SQL scan.
      const bulk = deleteScannedStmt !== null && unreferenced.size > 1;
      if (bulk) {
        const throughSeq = currentBlobLogSequence(storage.db, workspaceId);
        for (const payload of blobLogPayloadChunks(storage.db, workspaceId, throughSeq)) {
          removeBlobLogReferences(unreferenced, payload);
          if (unreferenced.size === 0) break;
        }
      }
      for (const sha256 of chunk) {
        const scanned = bulk && isCanonicalBlobSha(sha256);
        if (scanned && !unreferenced.has(sha256)) continue;
        const result = scanned
          ? deleteScannedStmt!.run(workspaceId, sha256, cutoff, workspaceId, options.nowMs, sha256)
          : deleteStmt.run(
              workspaceId,
              sha256,
              cutoff,
              workspaceId,
              sha256,
              workspaceId,
              options.nowMs,
              sha256,
            );
        if (result.changes > 0) removedSha256s.push(sha256);
      }
    });
    if (start + CHUNK < candidates.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return { removed: removedSha256s.length, removedSha256s };
}

export function getBlob(
  storage: StorageContext,
  workspaceId: string,
  sha256: string,
): Uint8Array | null {
  const row = storage.db
    .prepare("SELECT content FROM sync_relay_blobs WHERE workspace_id = ? AND sha256 = ?")
    .get(workspaceId, sha256);
  const content = row?.content;
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content);
  return null;
}

/** A blob's size, and its bytes only when it's within the limit, so a larger one is never read. */
export function getBlobWithin(
  storage: StorageContext,
  input: { workspaceId: string; sha256: string; maxBytes: number },
): { byteLength: number; bytes: Uint8Array | null } | null {
  const row = storage.db
    .prepare(
      `SELECT length(content) AS byte_length, CASE WHEN length(content) <= ? THEN content END AS content
         FROM sync_relay_blobs WHERE workspace_id = ? AND sha256 = ?`,
    )
    .get(input.maxBytes, input.workspaceId, input.sha256);
  if (!row || row.byte_length === null) return null;
  const { content } = row;
  return {
    byteLength: Number(row.byte_length),
    bytes: content instanceof Uint8Array ? content : null,
  };
}

export function missingBlobs(
  storage: StorageContext,
  workspaceId: string,
  sha256s: string[],
): string[] {
  if (sha256s.length === 0) return [];
  // Batch the presence check into chunked `IN (...)` queries instead of one
  // point SELECT per hash (was up to ~2,000 sequential round trips). Dedupe
  // the probe set but preserve the caller's order/duplicates in the result.
  const unique = [...new Set(sha256s)];
  const found = new Set<string>();
  // Keep well under SQLite's default 999 bound-variable limit (one slot is
  // taken by workspace_id).
  const CHUNK = 500;
  for (let start = 0; start < unique.length; start += CHUNK) {
    const chunk = unique.slice(start, start + CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = storage.db
      .prepare(
        `SELECT sha256 FROM sync_relay_blobs WHERE workspace_id = ? AND sha256 IN (${placeholders})`,
      )
      .all(workspaceId, ...chunk);
    for (const row of rows) {
      if (typeof row.sha256 === "string") found.add(row.sha256);
    }
  }
  return sha256s.filter((sha256) => !found.has(sha256));
}
