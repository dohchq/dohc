import { randomBytes } from "node:crypto";
import {
  APP_BACKEND_OPERATION_FILES,
  APP_BACKEND_UPLOAD_BYTES,
  AppBackendLimitError,
  appBackendLimit,
  parseAppBackendFile,
  type AppBackendBinaryUploadMeta,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";
import type { DatasetAuthority } from "@dohc/app-backend-runtime/dataset-host";
import type { DatasetBlobStore } from "@dohc/app-backend-runtime/dataset-blobs";
import type { StorageContext } from "./context";
import { assertWorkspaceQuota } from "./workspaces";
import { badRequest, notFound, relayError } from "../errors";

interface Scope {
  workspaceId: string;
  datasetId: string;
}
interface FileRow {
  metadata: string;
  principal_key: string;
  app_id: string;
  attached_revision: number | null;
  expires_at_ms: number;
}
const fileIdPattern = /^[A-Za-z0-9_-]{16,128}$/;
/** The most bytes one participant's unsubmitted uploads hold in a Collection. */
export const PENDING_UPLOAD_BYTES = 256 * 1024 * 1024;
type UploadMeta = Omit<AppBackendBinaryUploadMeta, "authorityRevision" | "dataset">;

/** Rows, journal commits and quota accounting share the relay's transaction. Bytes live in `blobs`, named by `metadata.sha256`. */
export function createDatasetFiles(
  storage: StorageContext,
  account: (workspaceId: string, datasetId: string, bytes: number) => void,
  nowMs: () => number,
  blobs: DatasetBlobStore,
) {
  storage.tx(() =>
    storage.db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_dataset_files(
    workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,file_id TEXT NOT NULL,
    principal_key TEXT NOT NULL,app_id TEXT NOT NULL,retry_key TEXT NOT NULL,
    metadata TEXT NOT NULL,expires_at_ms INTEGER NOT NULL,
    attached_revision INTEGER,storage_bytes INTEGER NOT NULL CHECK(storage_bytes>0),
    PRIMARY KEY(workspace_id,dataset_id,file_id),
    UNIQUE(workspace_id,dataset_id,principal_key,app_id,retry_key),
    FOREIGN KEY(workspace_id,dataset_id) REFERENCES sync_relay_dataset_usage(workspace_id,dataset_id) ON DELETE CASCADE) STRICT;
    CREATE INDEX IF NOT EXISTS sync_relay_dataset_files_staged ON sync_relay_dataset_files(workspace_id,dataset_id,expires_at_ms) WHERE attached_revision IS NULL;`),
  );
  function read(scope: Scope, fileId: string): FileRow | undefined {
    if (!fileIdPattern.test(fileId)) throw badRequest("Invalid dataset file.");
    return storage.db
      .prepare(
        "SELECT metadata,principal_key,app_id,attached_revision,expires_at_ms FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=?",
      )
      .get(scope.workspaceId, scope.datasetId, fileId) as FileRow | undefined;
  }
  const usable = (row: FileRow, authority: DatasetAuthority) =>
    (row.attached_revision !== null || row.expires_at_ms > nowMs()) &&
    (authority.caller.kind === "owner" ||
      (row.principal_key === authority.principalKey && row.app_id === (authority.appId ?? "")));
  function bytes(scope: Scope, row: FileRow) {
    const file = parseAppBackendFile(JSON.parse(row.metadata));
    let content: Uint8Array;
    try {
      content = blobs.readSync(scope.workspaceId, file);
    } catch {
      throw relayError("conflict", "File integrity check failed.");
    }
    return { file, bytesBase64: Buffer.from(content).toString("base64") };
  }
  function attached(scope: Scope, fileId: string, result: unknown) {
    if (
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      Object.keys(result).length !== 1 ||
      (result as { fileId?: unknown }).fileId !== fileId
    )
      throw notFound();
    const row = read(scope, fileId);
    if (!row || row.attached_revision === null) throw notFound();
    return row;
  }
  /** Deletes up to 128 expired unsubmitted uploads, adding their hashes to `removed`. */
  function reclaim(scope: Scope, now: number, removed: string[]) {
    const stale = storage.db
      .prepare(
        "SELECT file_id,metadata,storage_bytes FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND attached_revision IS NULL AND expires_at_ms<=? LIMIT 128",
      )
      .all(scope.workspaceId, scope.datasetId, now);
    for (const row of stale) {
      storage.db
        .prepare(
          "DELETE FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=?",
        )
        .run(scope.workspaceId, scope.datasetId, String(row.file_id));
      account(scope.workspaceId, scope.datasetId, -Number(row.storage_bytes));
      removed.push(parseAppBackendFile(JSON.parse(String(row.metadata))).sha256);
    }
  }
  /**
   * Refuses an upload of `byteLength` past the workspace quota or the
   * participant's pending files, unless `retryKey` already names one.
   */
  function checkUpload(
    scope: Scope,
    authority: DatasetAuthority,
    byteLength: number,
    retryKey?: string,
  ) {
    const owner = [
      scope.workspaceId,
      scope.datasetId,
      authority.principalKey,
      authority.appId ?? "",
    ];
    if (
      retryKey !== undefined &&
      storage.db
        .prepare(
          "SELECT 1 FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND principal_key=? AND app_id=? AND retry_key=?",
        )
        .get(...owner, retryKey)
    )
      return;
    assertWorkspaceQuota(storage, scope.workspaceId, byteLength);
    const pending = storage.db
      .prepare(
        "SELECT count(*) AS count,coalesce(sum(json_extract(metadata,'$.byteLength')),0) AS bytes FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND principal_key=? AND app_id=? AND attached_revision IS NULL AND expires_at_ms>?",
      )
      .get(...owner, nowMs())!;
    if (Number(pending.count) >= APP_BACKEND_OPERATION_FILES)
      throw relayError("conflict", "Submit pending uploads before uploading more files.");
    const used = Number(pending.bytes) + byteLength;
    if (used > PENDING_UPLOAD_BYTES)
      throw new AppBackendLimitError(
        appBackendLimit("Unsubmitted uploads", PENDING_UPLOAD_BYTES, used, "bytes"),
      );
  }
  return {
    /** Frees expired uploads' space, then checks the upload as `checkUpload` does. */
    admitUpload(scope: Scope, authority: DatasetAuthority, byteLength: number, retryKey: string) {
      const removed: string[] = [];
      storage.tx(() => reclaim(scope, nowMs(), removed));
      blobs.unlinkUnreferenced(scope.workspaceId, removed);
      checkUpload(scope, authority, byteLength, retryKey);
    },
    async upload(
      scope: Scope,
      authority: DatasetAuthority,
      input: UploadMeta,
      source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
      authorize: () => void,
    ) {
      let blob;
      try {
        blob = await blobs.write(scope.workspaceId, source, {
          maxBytes: Math.min(input.byteLength, APP_BACKEND_UPLOAD_BYTES),
          contentType: input.contentType,
        });
      } catch (error) {
        // The store's own refusals are plain errors; disk failures carry a code.
        if (error instanceof Error && error.constructor === Error && !("code" in error))
          throw badRequest(error.message);
        throw error;
      }
      const { sha256, byteLength } = blob,
        removed: string[] = [];
      try {
        return storage.tx(() => {
          authorize();
          const now = nowMs(),
            appId = authority.appId ?? "";
          reclaim(scope, now, removed);
          const existing = storage.db
            .prepare(
              "SELECT metadata FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND principal_key=? AND app_id=? AND retry_key=?",
            )
            .get(
              scope.workspaceId,
              scope.datasetId,
              authority.principalKey,
              appId,
              input.idempotencyKey,
            );
          if (existing) {
            const file = parseAppBackendFile(JSON.parse(String(existing.metadata)));
            if (
              file.sha256 !== sha256 ||
              file.name !== input.name ||
              file.contentType !== input.contentType
            )
              throw relayError("conflict", "This retry key was already used for another upload.");
            authorize();
            return { file, replayed: true };
          }
          checkUpload(scope, authority, byteLength);
          const file: AppBackendFile = {
            fileId: randomBytes(24).toString("base64url"),
            name: input.name,
            contentType: input.contentType,
            byteLength,
            sha256,
          };
          const metadata = JSON.stringify(file),
            storageBytes =
              byteLength +
              Buffer.byteLength(metadata) +
              Buffer.byteLength(authority.principalKey + appId + input.idempotencyKey) +
              384;
          storage.db
            .prepare("INSERT INTO sync_relay_dataset_files VALUES(?,?,?,?,?,?,?,?,NULL,?)")
            .run(
              scope.workspaceId,
              scope.datasetId,
              file.fileId,
              authority.principalKey,
              appId,
              input.idempotencyKey,
              metadata,
              now + 86_400_000,
              storageBytes,
            );
          account(scope.workspaceId, scope.datasetId, storageBytes);
          authorize();
          return { file, replayed: false };
        });
      } finally {
        // Unlinks happen only after the transaction ends, and only for bytes no committed row names.
        blob.release();
        blobs.unlinkUnreferenced(scope.workspaceId, removed);
      }
    },
    resources(scope: Scope, authority: DatasetAuthority, input: unknown) {
      const ids = new Set<string>();
      function collect(value: unknown): void {
        if (typeof value === "string" && fileIdPattern.test(value)) ids.add(value);
        else if (Array.isArray(value)) value.forEach(collect);
        else if (value && typeof value === "object") Object.values(value).forEach(collect);
      }
      collect(input);
      const files: AppBackendFile[] = [];
      for (const id of ids) {
        const row = read(scope, id);
        if (row && usable(row, authority))
          files.push(parseAppBackendFile(JSON.parse(row.metadata)));
      }
      if (files.length > APP_BACKEND_OPERATION_FILES)
        throw badRequest(`An action can attach at most ${APP_BACKEND_OPERATION_FILES} files.`);
      const captured = new Set(files.map((file) => file.fileId));
      return {
        files,
        accountAndAttach(allocation: {
          revision: number;
          bytes: number;
          attachedFileIds: readonly string[];
        }) {
          for (const fileId of allocation.attachedFileIds) {
            const row = read(scope, fileId);
            if (!captured.has(fileId) || !row || !usable(row, authority)) throw notFound();
            storage.db
              .prepare(
                "UPDATE sync_relay_dataset_files SET attached_revision=coalesce(attached_revision,?) WHERE workspace_id=? AND dataset_id=? AND file_id=?",
              )
              .run(allocation.revision, scope.workspaceId, scope.datasetId, fileId);
          }
          account(scope.workspaceId, scope.datasetId, allocation.bytes);
        },
      };
    },
    /** Call only from the host's authorized read-operation disclosure transaction. */
    readAttached(scope: Scope, fileId: string, result: unknown) {
      return bytes(scope, attached(scope, fileId, result));
    },
    /**
     * Like `readAttached`, but opens the bytes there, so they stay readable
     * after the transaction. The caller streams or returns them.
     */
    openAttached(scope: Scope, fileId: string, result: unknown) {
      const file = parseAppBackendFile(JSON.parse(attached(scope, fileId, result).metadata));
      try {
        return { file, bytes: blobs.open(scope.workspaceId, file) };
      } catch {
        throw relayError("conflict", "This Collection file is unavailable.");
      }
    },
    /** The authenticated workspace owner can inspect pending as well as attached files. */
    readOwner(scope: Scope, fileId: string) {
      const row = read(scope, fileId);
      if (!row || (row.attached_revision === null && row.expires_at_ms <= nowMs()))
        throw notFound();
      return bytes(scope, row);
    },
  };
}
