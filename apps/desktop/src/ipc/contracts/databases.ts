import { HistoryOperationId } from "@dohc/workspace-contracts/history-operation";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { PATH_STRING, WORKSPACE_ID } from "./fields";
import { DeleteWorkspacePathResult } from "./files";

// Visible SQLite: the studio reads a snapshot (tables/columns/bounded rows),
// edits rows in place, and imports a source file into a new database. The
// on-disk .sqlite is canonical; raw bytes never CRDT-sync (edits flow as an
// op log). Identifiers are bounded — IPC payloads are untrusted.
const SQL_IDENT = z.string().min(1).max(256);

const DatabaseColumnView = z.object({
  name: z.string(),
  type: z.string(),
  primaryKey: z.boolean().optional(),
  nullable: z.boolean().optional(),
});

const DatabaseTableView = z.object({
  name: z.string(),
  rowIdColumn: z.string().optional(),
  columns: z.array(DatabaseColumnView),
  rows: z.array(z.record(z.string(), z.unknown())),
  nextOffset: z.number().int().nonnegative().nullable(),
});

export const DatabaseSnapshotResult = z.object({
  path: z.string(),
  tables: z.array(DatabaseTableView),
});
export type DatabaseSnapshotResult = z.infer<typeof DatabaseSnapshotResult>;

export const ReadWorkspaceDatabasePayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
});
export type ReadWorkspaceDatabasePayload = z.infer<typeof ReadWorkspaceDatabasePayload>;

export const ReadWorkspaceDatabasePagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  table: SQL_IDENT,
  offset: z.number().int().nonnegative(),
});
export type ReadWorkspaceDatabasePagePayload = z.infer<typeof ReadWorkspaceDatabasePagePayload>;

export const DatabasePageResult = z.object({
  path: z.string(),
  table: z.string(),
  offset: z.number().int().nonnegative(),
  rows: z.array(z.record(z.string(), z.unknown())),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type DatabasePageResult = z.infer<typeof DatabasePageResult>;

export const ApplyDatabaseEditPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  edit: z.object({
    table: SQL_IDENT,
    op: z.literal("update"),
    pkColumn: SQL_IDENT,
    rowId: z.union([z.string().max(4096), z.number()]),
    payload: z.record(z.string(), z.union([z.string(), z.number()])),
  }),
});
export type ApplyDatabaseEditPayload = z.infer<typeof ApplyDatabaseEditPayload>;

export const DatabaseEditResult = z.object({
  path: z.string(),
  table: z.string(),
  page: z.object({
    offset: z.number().int().nonnegative(),
    rows: z.array(z.record(z.string(), z.unknown())),
    nextOffset: z.number().int().nonnegative().nullable(),
  }),
  version: z.number().int().nonnegative(),
});
export type DatabaseEditResult = z.infer<typeof DatabaseEditResult>;

export const ImportToDatabasePayload = z.object({
  workspaceId: WORKSPACE_ID,
  sourceRelativePath: PATH_STRING,
  databaseRelativePath: PATH_STRING,
  tableName: SQL_IDENT,
});
export type ImportToDatabasePayload = z.infer<typeof ImportToDatabasePayload>;

export const ImportToDatabaseResult = z.object({
  operationId: HistoryOperationId,
  path: z.string(),
  tableName: z.string(),
  rowCount: z.number().int().nonnegative(),
});
export type ImportToDatabaseResult = z.infer<typeof ImportToDatabaseResult>;
export const UndoDatabaseImportPayload = z.object({
  workspaceId: WORKSPACE_ID,
  operationId: z.string().min(1),
});
export type UndoDatabaseImportPayload = z.infer<typeof UndoDatabaseImportPayload>;
export const databaseImportOperations = {
  importToDatabase: {
    capabilityId: "data.import",
    channel: "desktop:import-to-database",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check: "withRendererWorkspaceOperation + assertWritableWorkspace",
      reason: "Import retains renderer and workspace admission.",
    },
    payload: ImportToDatabasePayload,
    result: ImportToDatabaseResult,
  },
  undoDatabaseImport: {
    capabilityId: "data.import.undo",
    channel: "desktop:undo-database-import",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check: "withRendererWorkspaceOperation + withExclusiveWorkspaceOperation",
      reason: "Main checks workspace ownership and unchanged bytes before recoverable deletion.",
    },
    payload: UndoDatabaseImportPayload,
    result: DeleteWorkspacePathResult,
  },
} as const satisfies OperationTable;
