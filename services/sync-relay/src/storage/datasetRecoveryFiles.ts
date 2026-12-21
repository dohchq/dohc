import { parseAppBackendFile } from "@dohc/security-contract/app-backend";
import type { DatasetBlobStore } from "@dohc/app-backend-runtime/dataset-blobs";
import type { DatasetScope, DatasetCursor } from "@dohc/app-backend-runtime/journal";
import type { RecoveryAttachment } from "@dohc/app-backend-runtime/recovery-export";
import type { StorageContext } from "./context";

interface ImportFile extends DatasetScope {
  importId: string;
  file: RecoveryAttachment;
  stream: AsyncIterable<Uint8Array>;
}

/** Imports keep file rows private until their journal and catalog become visible together. */
export function createDatasetRecoveryFiles(
  storage: StorageContext,
  account: (scope: DatasetScope, bytes: number) => void,
  authorize: (scope: DatasetScope) => void,
  blobs: DatasetBlobStore,
) {
  storage.tx(() =>
    storage.db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_dataset_import_files(
    import_id TEXT NOT NULL,workspace_id TEXT NOT NULL,dataset_id TEXT NOT NULL,file_id TEXT NOT NULL,
    metadata TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
    storage_bytes INTEGER NOT NULL CHECK(storage_bytes>0),PRIMARY KEY(import_id,file_id)) STRICT;
    CREATE INDEX IF NOT EXISTS sync_relay_dataset_import_files_scope ON sync_relay_dataset_import_files(workspace_id,dataset_id,import_id);
    CREATE INDEX IF NOT EXISTS sync_relay_dataset_import_files_sha256 ON sync_relay_dataset_import_files(workspace_id,json_extract(metadata,'$.sha256'));`),
  );
  return {
    capture(scope: DatasetScope, cursor: DatasetCursor): RecoveryAttachment[] {
      authorize(scope);
      const rows = storage.db
        .prepare(
          "SELECT metadata,attached_revision FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND attached_revision IS NOT NULL AND attached_revision<=? ORDER BY file_id LIMIT 4097",
        )
        .all(scope.workspaceId, scope.datasetId, cursor.revision);
      if (rows.length > 4096) throw new Error("Dataset recovery contains too many attachments.");
      return rows.map((row) => ({
        ...parseAppBackendFile(JSON.parse(String(row.metadata))),
        revision: Number(row.attached_revision),
      }));
    },
    async *open(scope: DatasetScope, file: RecoveryAttachment) {
      authorize(scope);
      const row = storage.db
        .prepare(
          "SELECT metadata FROM sync_relay_dataset_files WHERE workspace_id=? AND dataset_id=? AND file_id=? AND attached_revision=?",
        )
        .get(scope.workspaceId, scope.datasetId, file.fileId, file.revision);
      if (!row) throw new Error("Dataset attachment is unavailable.");
      for await (const chunk of blobs.open(
        scope.workspaceId,
        parseAppBackendFile(JSON.parse(String(row.metadata))),
      )) {
        authorize(scope);
        yield chunk;
      }
    },
    async install(input: ImportFile) {
      authorize(input);
      const { revision, ...raw } = input.file,
        file = parseAppBackendFile(raw);
      if (!Number.isSafeInteger(revision) || revision < 1)
        throw new Error("Dataset attachment has an invalid revision.");
      const metadata = JSON.stringify(file);
      async function* checked() {
        for await (const chunk of input.stream) {
          authorize(input);
          if (!(chunk instanceof Uint8Array) || chunk.byteLength > 1024 * 1024)
            throw new Error("Dataset attachment stream exceeds its declared length.");
          yield chunk;
        }
      }
      const blob = await blobs.write(input.workspaceId, checked(), {
        maxBytes: file.byteLength,
        contentType: file.contentType,
        expected: file,
      });
      try {
        storage.tx(() => {
          authorize(input);
          const storageBytes =
            file.byteLength + Buffer.byteLength(metadata) + Buffer.byteLength(input.importId) + 640;
          account(input, storageBytes);
          storage.db
            .prepare("INSERT INTO sync_relay_dataset_import_files VALUES(?,?,?,?,?,?,?)")
            .run(
              input.importId,
              input.workspaceId,
              input.datasetId,
              file.fileId,
              metadata,
              revision,
              storageBytes,
            );
          authorize(input);
        });
      } finally {
        blob.release();
      }
    },
    /** Runs inside the installer's journal/catalog commit transaction. Bytes stay charged. */
    commit(input: DatasetScope & { importId: string }) {
      authorize(input);
      storage.db
        .prepare(`INSERT INTO sync_relay_dataset_files(workspace_id,dataset_id,file_id,principal_key,app_id,retry_key,metadata,expires_at_ms,attached_revision,storage_bytes)
        SELECT workspace_id,dataset_id,file_id,'recovery','',file_id,metadata,0,revision,storage_bytes FROM sync_relay_dataset_import_files WHERE import_id=? AND workspace_id=? AND dataset_id=?`)
        .run(input.importId, input.workspaceId, input.datasetId);
      storage.db
        .prepare(
          "DELETE FROM sync_relay_dataset_import_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
        )
        .run(input.importId, input.workspaceId, input.datasetId);
    },
    async discard(input: DatasetScope & { importId: string }) {
      const removed = storage.db
        .prepare(
          "SELECT metadata FROM sync_relay_dataset_import_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
        )
        .all(input.importId, input.workspaceId, input.datasetId)
        .map((row) => parseAppBackendFile(JSON.parse(String(row.metadata))).sha256);
      storage.tx(() => {
        authorize(input);
        const bytes = Number(
          storage.db
            .prepare(
              "SELECT coalesce(sum(storage_bytes),0) AS bytes FROM sync_relay_dataset_import_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
            )
            .get(input.importId, input.workspaceId, input.datasetId)!.bytes,
        );
        if (bytes) account(input, -bytes);
        storage.db
          .prepare(
            "DELETE FROM sync_relay_dataset_import_files WHERE import_id=? AND workspace_id=? AND dataset_id=?",
          )
          .run(input.importId, input.workspaceId, input.datasetId);
      });
      blobs.unlinkUnreferenced(input.workspaceId, removed);
    },
  };
}
