import type { ChangeAuthor } from "@dohc/workspace-contracts/engine";
import type {
  ApplyDatabaseEditPayload,
  DatabaseSnapshotResult,
  DatabasePageResult,
  DatabaseEditResult,
} from "../ipc/bridgeContract";

export type { DatabaseEditResult };
export type DatabaseSnapshotView = DatabaseSnapshotResult;
export type DatabaseColumnView = DatabaseSnapshotView["tables"][number]["columns"][number];
export type DatabasePageView = DatabasePageResult;
export type DatabaseEdit = ApplyDatabaseEditPayload["edit"];

export interface DatabaseOperationInput {
  operationId: string;
  databasePath: string;
  table: string;
  op: DatabaseEdit["op"];
  rowId: string;
  payload: Record<string, unknown>;
  appliedAt: number;
  author: ChangeAuthor;
}
