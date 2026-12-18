import { createHash } from "node:crypto";
import { APP_PUBLICATION_MAX_BUNDLE_BYTES } from "@dohc/security-contract/app-publication";
import type { StorageContext } from "./context";
import { initializeMarkedTable } from "./publicationSchema";
import type { SqliteDb } from "./types";

export type PublicationEventType = "published" | "withdrawn" | "reactivated" | "taken_down";
export interface PublicationFeedFile {
  path: string;
  sha256: string;
  byteLength: number;
}
export interface PublicationFeedItem {
  seq: number;
  eventType: PublicationEventType;
  occurredAtMs: number;
  publicationId: string;
  /** Null only when the stored manifest no longer reads. */
  versionId: string | null;
  entryPath: string | null;
  active: boolean;
  takenDown: boolean;
  files: PublicationFeedFile[];
}

const EVENTS = "sync_relay_publication_events";
const EVENTS_SQL = `CREATE TABLE sync_relay_publication_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  publication_id TEXT NOT NULL CHECK (length(publication_id) BETWEEN 1 AND 128),
  event_type TEXT NOT NULL CHECK (event_type IN ('published', 'withdrawn', 'reactivated', 'taken_down')),
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT`;
// Only an app anyone with its link opens: never an Owner, Workspace, named-reader, member, or unactivated/cancelled pending app.
const PUBLIC = `p.audience='link'
  AND EXISTS (SELECT 1 FROM sync_relay_share_grants g WHERE g.grant_id=p.grant_id AND g.share_id=p.share_id AND g.principal_kind='link')
  AND NOT EXISTS (SELECT 1 FROM sync_relay_member_apps m WHERE m.publication_id=p.publication_id)
  AND NOT EXISTS (SELECT 1 FROM sync_relay_pending_shared_publications ps WHERE ps.publication_id=p.publication_id AND ps.event_type IN ('published', 'cancelled'))`;
const TAKEN_DOWN = `EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id)`;
// A relay that published apps before the feed existed lists each live public app once.
const BACKFILL = `INSERT INTO ${EVENTS}(publication_id,event_type,occurred_at_ms)
  SELECT p.publication_id,'published',p.created_at_ms FROM sync_relay_app_publications p
  WHERE p.active=1 AND ${PUBLIC} AND NOT ${TAKEN_DOWN} ORDER BY p.created_at_ms,p.rowid`;

/** Runs after every table the feed reads exists. */
export function initializePublicationFeed(db: SqliteDb): void {
  initializeMarkedTable(
    db,
    "publication-feed-v1",
    EVENTS,
    EVENTS_SQL,
    "Publication feed",
    BACKFILL,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_sync_relay_publication_events_publication ON ${EVENTS}(publication_id)`,
  );
}

/** Call inside the write transaction that changed the publication. Records nothing for a private app. */
export function recordPublicationEvent(
  storage: StorageContext,
  publicationId: string,
  type: PublicationEventType,
  nowMs: number,
): void {
  storage.db
    .prepare(
      `INSERT INTO ${EVENTS}(publication_id,event_type,occurred_at_ms)
      SELECT p.publication_id,?,? FROM sync_relay_app_publications p WHERE p.publication_id=? AND ${PUBLIC}`,
    )
    .run(type, nowMs, publicationId);
}

export function deletePublicationEvents(
  storage: StorageContext,
  publicationIds: readonly string[],
) {
  const remove = storage.db.prepare(`DELETE FROM ${EVENTS} WHERE publication_id=?`);
  for (const publicationId of publicationIds) remove.run(publicationId);
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function manifestOf(storage: StorageContext, workspaceId: string, manifestSha256: string) {
  const bytes = storage.getBlob(workspaceId, manifestSha256);
  if (!bytes || sha(bytes) !== manifestSha256) return null;
  try {
    const manifest: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    const { versionId, entryPath, files } = manifest as Record<string, unknown>;
    if (typeof versionId !== "string" || typeof entryPath !== "string" || !Array.isArray(files))
      return null;
    const listed = files.map((file: Record<string, unknown>) => ({
      path: file.path,
      sha256: file.sha256,
      byteLength: file.byteLength,
    }));
    if (
      !listed.every(
        (file) =>
          typeof file.path === "string" &&
          typeof file.sha256 === "string" &&
          Number.isSafeInteger(file.byteLength),
      )
    )
      return null;
    return { versionId, entryPath, files: listed as PublicationFeedFile[] };
  } catch {
    return null;
  }
}

/** Public app changes after `after`, oldest first. Each sequence number commits in order, so none is ever skipped. */
export function readPublicationFeed(
  storage: StorageContext,
  after: number,
  limit: number,
): { items: PublicationFeedItem[]; nextAfter: number } {
  return storage.readTx(() => {
    const items = storage.db
      .prepare(
        `SELECT e.seq,e.event_type,e.occurred_at_ms,p.publication_id,p.workspace_id,p.manifest_sha256,p.active,${TAKEN_DOWN} AS taken_down
        FROM ${EVENTS} e JOIN sync_relay_app_publications p ON p.publication_id=e.publication_id
        WHERE e.seq>? AND ${PUBLIC} ORDER BY e.seq LIMIT ?`,
      )
      .all(after, limit)
      .map((row): PublicationFeedItem => {
        const manifest = manifestOf(storage, String(row.workspace_id), String(row.manifest_sha256));
        return {
          seq: Number(row.seq),
          eventType: String(row.event_type) as PublicationEventType,
          occurredAtMs: Number(row.occurred_at_ms),
          publicationId: String(row.publication_id),
          versionId: manifest?.versionId ?? null,
          entryPath: manifest?.entryPath ?? null,
          active: row.active === 1,
          takenDown: row.taken_down === 1,
          files: manifest?.files ?? [],
        };
      });
    return { items, nextAfter: items.at(-1)?.seq ?? after };
  });
}

/** A file a public app's manifest lists, verified against its hash. Null for anything else. */
export function readPublicationFeedFile(
  storage: StorageContext,
  publicationId: string,
  sha256: string,
): Uint8Array | null {
  return storage.readTx(() => {
    const row = storage.db
      .prepare(
        `SELECT p.workspace_id,p.manifest_sha256 FROM sync_relay_app_publications p
        WHERE p.publication_id=? AND ${PUBLIC}
          AND EXISTS (
            SELECT 1 FROM ${EVENTS} e
            WHERE e.publication_id=p.publication_id AND e.event_type IN ('published', 'reactivated')
          )`,
      )
      .get(publicationId);
    if (!row) return null;
    const workspaceId = String(row.workspace_id);
    const file = manifestOf(storage, workspaceId, String(row.manifest_sha256))?.files.find(
      (file) => file.sha256 === sha256,
    );
    if (!file || file.byteLength > APP_PUBLICATION_MAX_BUNDLE_BYTES) return null;
    const bytes = storage.getBlob(workspaceId, sha256);
    return bytes && bytes.byteLength === file.byteLength && sha(bytes) === sha256 ? bytes : null;
  });
}
