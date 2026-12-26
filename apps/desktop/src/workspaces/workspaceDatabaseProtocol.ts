import type {
  DatabaseEdit,
  DatabaseEditResult,
  DatabaseOperationInput,
  DatabasePageView,
  DatabaseSnapshotView,
} from "./workspaceDatabaseTypes.ts";
import type { ImportDataInput } from "@dohc/sqlite-worker";
import type { FsEntryIdentity } from "@dohc/workspace-core/fs-entry-identity";

/**
 * The code of an edit the worker refused because a line in the operations
 * log has a numeric version that is not a safe integer, so no next number
 * can come after it.
 */
export const UNCOUNTABLE_LOG_VERSION = "uncountable-log-version";

export interface DatabaseImportResult {
  bytes: Uint8Array;
  rowCount: number;
  tableName: string;
}

export type WorkspaceDatabaseWorkerInput =
  | { kind: "import-data"; input: ImportDataInput }
  | {
      kind: "read-path";
      absolutePath: string;
      resultPath: string;
    }
  | {
      kind: "read-bytes";
      bytes: Uint8Array;
      resultPath: string;
    }
  | {
      kind: "read-page-path";
      absolutePath: string;
      resultPath: string;
      table: string;
      offset: number;
    }
  | {
      kind: "read-page-bytes";
      bytes: Uint8Array;
      resultPath: string;
      table: string;
      offset: number;
    }
  | {
      kind: "edit-path";
      absolutePath: string;
      resultPath: string;
      logPath: string;
      statePath: string;
      storageIdentity: FsEntryIdentity;
      edit: DatabaseEdit;
      operation: DatabaseOperationInput;
    };

export type WorkspaceDatabaseWorkerRequest = WorkspaceDatabaseWorkerInput & { id: number };

export type WorkspaceDatabaseWorkerResult =
  | DatabaseImportResult
  | DatabaseSnapshotView
  | DatabasePageView
  | DatabaseEditResult;

export type WorkspaceDatabaseWorkerResponse =
  | { id: number; kind: "result"; result: WorkspaceDatabaseWorkerResult }
  | {
      id: number;
      kind: "error";
      error: { name: string; message: string; stack?: string; code?: string };
    };
