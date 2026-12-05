import { diagnosticOf, isAppBackendRuntimeError } from "./protocol.js";
import { AppBackendLimitError } from "@dohc/security-contract/app-backend";
import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-error";
import type { OperationMetrics } from "./persistent-protocol.js";
import type { DatasetScope } from "./journal.js";

export const DATASET_TRACE_CAPACITY = 200;
const MAX_TRACED_COLLECTIONS_PER_WORKSPACE = 256;
const MAX_TRACED_COLLECTIONS_PER_HOST = 1_024;

export interface DatasetTraceEntry {
  atMs: number;
  operation: string;
  durationMs: number;
  statementCount: number;
  rowsRead: number;
  changesetBytes: number;
  callerKind: string;
  revision: number | null;
  status: "ok" | "refused" | "error";
  refusalCode: string | null;
  /** What a failed operation's code threw, such as `TypeError: x is undefined`. Only the owner reads a trace. */
  diagnostic?: string;
}

export function traceSuccess(
  operation: string,
  callerKind: string,
  startedMs: number,
  revision: number,
  metrics?: OperationMetrics,
  changesetBytes = 0,
): DatasetTraceEntry {
  return {
    atMs: Date.now(),
    operation,
    durationMs: Math.max(0, Math.round(performance.now() - startedMs)),
    statementCount: metrics?.statementCount ?? 0,
    rowsRead: metrics?.rowsRead ?? 0,
    changesetBytes,
    callerKind,
    revision,
    status: "ok",
    refusalCode: null,
  };
}

export function traceFailure(
  operation: string,
  callerKind: string,
  startedMs: number,
  error: unknown,
): DatasetTraceEntry {
  const refusalCode = isAppBackendRuntimeError(error)
    ? error.refusal.code
    : error instanceof AppBackendLimitError
      ? "resource_limit"
      : error instanceof DatasetHostError
        ? error.code
        : null;
  const diagnostic = diagnosticOf(error);
  return {
    atMs: Date.now(),
    operation,
    durationMs: Math.max(0, Math.round(performance.now() - startedMs)),
    statementCount: 0,
    rowsRead: 0,
    changesetBytes: 0,
    callerKind,
    revision: null,
    status: refusalCode ? "refused" : "error",
    refusalCode,
    ...(diagnostic === undefined ? {} : { diagnostic }),
  };
}

/** Keeps up to 200 entries per Collection, 256 Collections per workspace, and 1,024 per host. At capacity a workspace can replace only its own Collections. */
export function createDatasetTraceBuffer() {
  const workspaces = new Map<string, Map<string, DatasetTraceEntry[]>>();
  const pending = new Map<string, { count: number }>();
  const scopeId = ({ workspaceId, datasetId }: DatasetScope) =>
    JSON.stringify([workspaceId, datasetId]);
  let total = 0;

  function record({ workspaceId, datasetId }: DatasetScope, entry: DatasetTraceEntry): void {
    let entries = workspaces.get(workspaceId);
    if (!entries) {
      if (total >= MAX_TRACED_COLLECTIONS_PER_HOST) return;
      entries = new Map();
      workspaces.set(workspaceId, entries);
    }
    let list = entries.get(datasetId);
    if (list) entries.delete(datasetId);
    else {
      if (
        entries.size >= MAX_TRACED_COLLECTIONS_PER_WORKSPACE ||
        total >= MAX_TRACED_COLLECTIONS_PER_HOST
      )
        entries.delete(entries.keys().next().value!);
      else total++;
      list = [];
    }
    list.push(entry);
    if (list.length > DATASET_TRACE_CAPACITY) list.shift();
    entries.set(datasetId, list);
  }

  return {
    record,
    start(scope: DatasetScope): (entry: DatasetTraceEntry) => void {
      const id = scopeId(scope);
      const active = pending.get(id) ?? { count: 0 };
      pending.set(id, active);
      active.count++;
      return (entry) => {
        if (pending.get(id) !== active) return;
        if (--active.count === 0) pending.delete(id);
        record(scope, entry);
      };
    },
    list({ workspaceId, datasetId }: DatasetScope, limit = 50): DatasetTraceEntry[] {
      const list = workspaces.get(workspaceId)?.get(datasetId);
      if (!list?.length) return [];
      return list
        .slice(-Math.max(1, Math.min(DATASET_TRACE_CAPACITY, Math.trunc(limit))))
        .reverse();
    },
    clear(scope: DatasetScope): void {
      pending.delete(scopeId(scope));
      const entries = workspaces.get(scope.workspaceId);
      if (!entries?.delete(scope.datasetId)) return;
      total--;
      if (entries.size === 0) workspaces.delete(scope.workspaceId);
    },
  };
}
