import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { DatasetHistoryPage } from "@dohc/cli/dataset";
import type {
  TableChangeMark,
  TableChangeMarks,
  TableRowChangeMark,
} from "@dohc/collection-views/table";
import { bridge } from "../bridge";
import type { ChangeActorKind } from "../editor/changeMarksModel";
import { relativeTime } from "../relativeTime";
import { display, type TransactionalDatasetDescription } from "../transactionalCollectionModel";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

const dismissedTransactional = new Map<string, number>();

export interface TableChangeMarksStore extends TableChangeMarks {
  replace(
    cells: ReadonlyMap<string, TableChangeMark>,
    rows: ReadonlyMap<string, TableRowChangeMark>,
  ): void;
}

export function createTableChangeMarksStore(): TableChangeMarksStore {
  let cells: ReadonlyMap<string, TableChangeMark> = new Map();
  let rows: ReadonlyMap<string, TableRowChangeMark> = new Map();
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getCell: (recordId, field) => cells.get(`${recordId}\0${field}`),
    getRow: (recordId) => rows.get(recordId),
    replace(nextCells, nextRows) {
      if (!cells.size && !nextCells.size && !rows.size && !nextRows.size) return;
      cells = nextCells;
      rows = nextRows;
      for (const listener of listeners) listener();
    },
  };
}

function classifyDatasetEntry(
  entry: DatasetHistoryPage["entries"][number],
): { author: string; actorKind: ChangeActorKind } | null {
  if (entry.automation) {
    const id = entry.automation.automationId;
    return {
      author: entry.automation.name ?? (id.slice(id.lastIndexOf("#") + 1) || "Automation"),
      actorKind: "automation",
    };
  }
  if (!entry.by) return null;
  if (entry.by.kind === "agent") return { author: entry.by.name, actorKind: "agent" };
  if (entry.by.kind === "webhook") return { author: entry.by.name, actorKind: "automation" };
  if (entry.by.kind === "link" || (entry.by.kind === "person" && entry.by.name !== "You"))
    return { author: entry.by.name, actorKind: "collaborator" };
  return null;
}

export function buildTransactionalChangeMarks(input: {
  entries: readonly DatasetHistoryPage["entries"][number][];
  tableId: string;
  operations: TransactionalDatasetDescription["operations"];
  currentValuesByRecord: ReadonlyMap<string, Readonly<Record<string, AppBackendJson>>>;
  dismissedRevision?: number | null;
  seenUpToMs?: number | null;
  onInspect?: () => void;
  onDismiss?: () => void;
}) {
  const opTable = new Map(
    input.operations.filter((o) => o.tableId).map((o) => [o.operationId, o.tableId!]),
  );
  const settled = new Set<string>();
  const pending = new Map<
    string,
    {
      recordKey: string;
      fieldId: string;
      author: string;
      actorKind: ChangeActorKind;
      recordedAtMs: number | null;
      oldestBefore: AppBackendJson;
    }
  >();
  let latestRevision: number | null = null;

  for (const entry of input.entries) {
    latestRevision ??= entry.revision;
    if (input.dismissedRevision != null && entry.revision <= input.dismissedRevision) break;
    if (
      input.seenUpToMs != null &&
      entry.recordedAtMs !== null &&
      entry.recordedAtMs <= input.seenUpToMs
    )
      break;
    const undo = entry.undo;
    if (!undo) continue;
    const tableForOp = opTable.get(undo.operationId);
    if (opTable.size > 0 && tableForOp !== input.tableId) continue;

    const recordKey = JSON.stringify(undo.recordId);
    const classified = classifyDatasetEntry(entry);
    if (!classified) {
      for (const field of undo.fields) settled.add(`${recordKey}\0${field.fieldId}`);
      continue;
    }
    for (const field of undo.fields) {
      const key = `${recordKey}\0${field.fieldId}`;
      if (settled.has(key)) continue;
      const existing = pending.get(key);
      if (existing) existing.oldestBefore = field.value;
      else
        pending.set(key, {
          recordKey,
          fieldId: field.fieldId,
          ...classified,
          recordedAtMs: entry.recordedAtMs,
          oldestBefore: field.value,
        });
    }
  }

  const cells = new Map<string, TableChangeMark>();
  const rows = new Map<string, TableRowChangeMark>();
  for (const [key, item] of pending) {
    const currentRow = input.currentValuesByRecord.get(item.recordKey);
    const currentValue = currentRow?.[item.fieldId];
    if (
      currentRow !== undefined &&
      JSON.stringify(item.oldestBefore) === JSON.stringify(currentValue ?? null)
    )
      continue;
    const timeLabel = item.recordedAtMs !== null ? relativeTime(item.recordedAtMs) : undefined;
    cells.set(key, {
      author: item.author,
      actorKind: item.actorKind,
      timeLabel,
      beforeText: display(item.oldestBefore) || "empty",
      afterText: currentRow !== undefined ? display(currentValue ?? null) || "empty" : undefined,
      actionLabel: "View history",
      onInspect: input.onInspect,
      onDismiss: input.onDismiss,
    });
    if (!rows.has(item.recordKey))
      rows.set(item.recordKey, {
        author: item.author,
        actorKind: item.actorKind,
        timeLabel,
        summary: "Updated record",
        actionLabel: "View history",
        onInspect: input.onInspect,
        onDismiss: input.onDismiss,
      });
  }
  return { cells, rows, latestRevision };
}

export function useTransactionalChangeMarks(options: {
  workspaceId: string;
  datasetPath: string;
  datasetId: string;
  tableId: string;
  operations: TransactionalDatasetDescription["operations"];
  enabled: boolean;
  refreshKey: number;
  currentValuesByRecord: ReadonlyMap<string, Readonly<Record<string, AppBackendJson>>>;
  onOpenHistory?: () => void;
  onError?: (
    fallback: string,
    error: unknown,
    retry: (() => void) | null,
    identity?: string,
  ) => void;
  onSettled?: (identity: string) => void;
  seenUpToMs?: number | null;
}): TableChangeMarks | undefined {
  const {
    workspaceId,
    datasetPath,
    datasetId,
    tableId,
    operations,
    enabled,
    refreshKey,
    currentValuesByRecord,
    onOpenHistory,
    onError,
    onSettled,
    seenUpToMs,
  } = options;
  const session = useWorkspaceSession();
  const store = useMemo(() => createTableChangeMarksStore(), [workspaceId, datasetId, tableId]);
  const [dismissEpoch, setDismissEpoch] = useState(0);
  const scopeKey = `${workspaceId}\0${datasetId}\0${tableId}`;
  const latestRevRef = useRef<number | null>(null);
  const openHistoryRef = useRef(onOpenHistory);
  openHistoryRef.current = onOpenHistory;

  const query = useWorkspaceQuery<DatasetHistoryPage | null>(session, {
    key: JSON.stringify(["transactional-change-marks", workspaceId, datasetId, tableId]),
    manual: true,
    load: async (signal) => {
      if (!enabled) return null;
      const result = await bridge().dataset({
        workspaceId,
        datasetPath,
        expectedDatasetId: datasetId,
        action: "history",
        limit: 50,
      });
      if (signal.aborted || result.kind !== "history") return null;
      const { kind: _, place: _place, ...page } = result;
      return DatasetHistoryPage.parse(page);
    },
  });

  const retry = query.retry;
  const errorId = `collection-change-marks:${datasetId}:${tableId}`;
  useEffect(() => {
    if (enabled) void retry();
  }, [enabled, refreshKey, retry]);
  useEffect(() => {
    if (!enabled || !onError) return;
    if (query.error)
      onError(
        "dohc could not check recent changes in this Collection.",
        query.error,
        () => void retry(),
        errorId,
      );
    else onSettled?.(errorId);
    return () => onSettled?.(errorId);
  }, [enabled, errorId, onError, onSettled, query.error, retry]);

  const dismiss = useCallback(() => {
    if (latestRevRef.current !== null) dismissedTransactional.set(scopeKey, latestRevRef.current);
    setDismissEpoch((n) => n + 1);
  }, [scopeKey]);

  useEffect(() => {
    if (!enabled || !query.value) return store.replace(new Map(), new Map());
    const built = buildTransactionalChangeMarks({
      entries: query.value.entries,
      tableId,
      operations,
      currentValuesByRecord,
      dismissedRevision: dismissedTransactional.get(scopeKey) ?? null,
      seenUpToMs,
      onInspect: openHistoryRef.current ? () => openHistoryRef.current?.() : undefined,
      onDismiss: dismiss,
    });
    latestRevRef.current = built.latestRevision;
    store.replace(built.cells, built.rows);
  }, [
    currentValuesByRecord,
    dismiss,
    dismissEpoch,
    enabled,
    operations,
    query.value,
    scopeKey,
    seenUpToMs,
    store,
    tableId,
  ]);

  return enabled ? store : undefined;
}

/**
 * Headless reader that mounts `useTransactionalChangeMarks` only when a
 * WorkspaceSessionProvider is present and history marks are enabled.
 */
export function TransactionalChangeMarksReader(
  props: Omit<Parameters<typeof useTransactionalChangeMarks>[0], "enabled"> & {
    onStore: (store: TableChangeMarks | undefined) => void;
  },
): null {
  const { onStore, ...options } = props;
  const store = useTransactionalChangeMarks({ ...options, enabled: true });
  useEffect(() => {
    onStore(store);
  }, [store, onStore]);
  return null;
}
