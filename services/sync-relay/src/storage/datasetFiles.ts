import {
  APP_BACKEND_OPERATION_FILES,
  APP_BACKEND_UPLOAD_BYTES,
  parseAppBackendFile,
  type AppBackendBinaryUploadMeta,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";
import type { DatasetAuthority } from "@dohc/app-backend-runtime/dataset-host";
import {
  STAGED_FILE_SWEEP,
  admitStagedFile,
  attachesOthersFiles,
  stageDatasetFile,
  type DatasetBlobStore,
  type StagedDatasetFiles,
  type StagingLimits,
} from "@dohc/app-backend-runtime/dataset-blobs";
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
    (attachesOthersFiles(authority) ||
      (row.principal_key === authority.principalKey && row.app_id === (authority.appId ?? "")));
  /** Opens a row's bytes now, so they stay readable after the transaction. The caller streams them. */
  function opened(scope: Scope, row: FileRow) {
    const file = parseAppBackendFile(JSON.parse(row.metadata));
    try {
      return { file, bytes: blobs.open(scope.workspaceId, file) };
    } catch {
      throw relayError("conflict", "This Collection file is unavailable.");
    }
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
  /** The participant's unsubmitted uploads to the Collection. */
  function staged(scope: Scope, authority: DatasetAuthority): StagedDatasetFiles {
    const { workspaceId, datasetId } = scope,
      { principalKey } = authority,
      appId = authority.appId ?? "",
      participant = "workspace_id=? AND dataset_id=? AND principal_key=? AND app_id=?";
    return {
      removeExpired(now, limit) {
        const stale = storage.db
          .prepare(
            "SELECT file_id,metadata,storage_bytes FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND attached_revision IS NULL AND expires_at_ms<=? ORDER BY (principal_key=? AND app_id=?) DESC LIMIT ?",
          )
          .all(workspaceId, datasetId, now, principalKey, appId, limit);
        return stale.map((row) => {
          storage.db
            .prepare(
              "DELETE FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=?",
            )
            .run(workspaceId, datasetId, String(row.file_id));
          account(workspaceId, datasetId, -Number(row.storage_bytes));
          return parseAppBackendFile(JSON.parse(String(row.metadata))).sha256;
        });
      },
      find(retryKey) {
        const row = storage.db
          .prepare(
            `SELECT metadata FROM sync_relay_dataset_files WHERE ${participant} AND retry_key=?`,
          )
          .get(workspaceId, datasetId, principalKey, appId, retryKey);
        return row && parseAppBackendFile(JSON.parse(String(row.metadata)));
      },
      pending(now) {
        const row = storage.db
          .prepare(
            `SELECT count(*) AS count,coalesce(sum(json_extract(metadata,'$.byteLength')),0) AS bytes FROM sync_relay_dataset_files WHERE ${participant} AND attached_revision IS NULL AND expires_at_ms>?`,
          )
          .get(workspaceId, datasetId, principalKey, appId, now)!;
        return { count: Number(row.count), bytes: Number(row.bytes) };
      },
      insert(file, retryKey, _now, expiresAtMs) {
        const metadata = JSON.stringify(file),
          storageBytes =
            file.byteLength +
            Buffer.byteLength(metadata) +
            Buffer.byteLength(principalKey + appId + retryKey) +
            384;
        storage.db
          .prepare("INSERT INTO sync_relay_dataset_files VALUES(?,?,?,?,?,?,?,?,NULL,?)")
          .run(
            workspaceId,
            datasetId,
            file.fileId,
            principalKey,
            appId,
            retryKey,
            metadata,
            expiresAtMs,
            storageBytes,
          );
        account(workspaceId, datasetId, storageBytes);
      },
    };
  }
  const limits = (scope: Scope): StagingLimits => ({
    quota: (byteLength) => assertWorkspaceQuota(storage, scope.workspaceId, byteLength),
    pendingBytes: PENDING_UPLOAD_BYTES,
    refuse: (reason) =>
      relayError(
        "conflict",
        reason === "retryKeyReused"
          ? "This retry key was already used for another upload."
          : "Submit pending uploads before uploading more files.",
      ),
  });
  return {
    /** Frees expired uploads' space, then refuses an upload past the quota or the participant's caps. */
    admitUpload(scope: Scope, authority: DatasetAuthority, byteLength: number, retryKey: string) {
      const files = staged(scope, authority),
        now = nowMs();
      const removed = storage.tx(() => files.removeExpired(now, STAGED_FILE_SWEEP));
      blobs.unlinkUnreferenced(scope.workspaceId, removed);
      admitStagedFile(files, retryKey, byteLength, now, limits(scope));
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
      const { sha256, byteLength } = blob;
      let removed: string[] = [];
      try {
        return storage.tx(() => {
          authorize();
          const { name, contentType, idempotencyKey: retryKey } = input;
          const result = stageDatasetFile(
            staged(scope, authority),
            { retryKey, name, contentType, byteLength, sha256 },
            nowMs(),
            limits(scope),
          );
          removed = result.removed;
          authorize();
          return { file: result.file, replayed: result.replayed };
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
    openAttached(scope: Scope, fileId: string, result: unknown) {
      return opened(scope, attached(scope, fileId, result));
    },
    /** The authenticated workspace owner can inspect pending as well as attached files. */
    openOwner(scope: Scope, fileId: string) {
      const row = read(scope, fileId);
      if (!row || (row.attached_revision === null && row.expires_at_ms <= nowMs()))
        throw notFound();
      return opened(scope, row);
    },
  };
}
