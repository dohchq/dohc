import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { DatasetHistoryPage } from "@dohc/cli/dataset";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import { shownAgentName } from "@dohc/workspace-contracts/actor-presentation";
import { recordLabel } from "@dohc/collection-views/record-label";
import type {
  TableChangeMark,
  TableChangeMarks,
  TableRowChangeMark,
} from "@dohc/collection-views/table";
import type { EngineMomentRecord, RecordHistoryEntry } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { classifyMomentActor, type ChangeActorKind } from "../editor/changeMarksModel";
import { relativeTime } from "../relativeTime";
import { display, type TransactionalDatasetDescription } from "../transactionalCollectionModel";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { RecordHistoryTarget } from "./useRecordHistory";

const MAX_RECORD_HISTORY_LOOKUPS = 10;
const RECORD_HISTORY_CONCURRENCY = 4;
const MAX_UPDATING_RETRIES = 5;
const UPDATING_RETRY_MS = 1_000;

const dismissedTransactional = new Map<string, number>();
const dismissedDocument = new Map<string, { momentId: string; recordedAtMs: number }>();

export function resetCollectionChangeMarksForTests(): void {
  dismissedTransactional.clear();
  dismissedDocument.clear();
}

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

function formatHistoryValue(side: RecordHistoryEntry["previous"]): string {
  const value = side.value;
  if (!side.present || value === null || value === "") return "empty";
  if (Array.isArray(value))
    return value.length === 0
      ? "empty"
      : value.map((item) => formatHistoryValue({ present: true, value: item })).join(", ");
  return typeof value === "object" ? JSON.stringify(value) : String(value);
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

function classifyRecordAuthor(
  author: RecordHistoryEntry["author"],
): { author: string; actorKind: ChangeActorKind } | null {
  if (!author) return null;
  if (author.kind === "agent") return { author: author.name, actorKind: "agent" };
  if (author.kind === "automation") return { author: author.name, actorKind: "automation" };
  if (author.kind === "link") {
    const agent = shownAgentName(author.agentName);
    return agent !== undefined
      ? { author: agent, actorKind: "agent" }
      : { author: "Link holder", actorKind: "collaborator" };
  }
  return { author: author.name, actorKind: "collaborator" };
}

export function buildDocumentCollectionChangeMarks(input: {
  collectionPath: string;
  records: readonly CollectionRecord[];
  moments: readonly EngineMomentRecord[];
  recordHistories: ReadonlyMap<string, readonly RecordHistoryEntry[]>;
  receivedShare?: boolean;
  dismissedMomentId?: string | null;
  dismissedAtMs?: number | null;
  seenUpToMs?: number | null;
  onOpenRecordHistory?: (target: RecordHistoryTarget) => void;
  onOpenMomentDiff?: (momentId: string, path: string) => void;
  onDismiss?: () => void;
}) {
  const byPath = new Map(input.records.map((r) => [r.path, r]));
  const prefix = `${input.collectionPath}/`;
  const decided = new Set<string>();
  const matched = new Map<
    string,
    {
      record: CollectionRecord;
      moment: EngineMomentRecord;
      author: string;
      actorKind: ChangeActorKind;
    }
  >();
  let latestMoment: { momentId: string; recordedAtMs: number } | null = null;
  const cutoffMs = Math.max(input.seenUpToMs ?? -Infinity, input.dismissedAtMs ?? -Infinity);

  for (const moment of input.moments) {
    if (!moment.path.startsWith(prefix)) continue;
    const record = byPath.get(moment.path);
    if (!record) continue;
    latestMoment ??= { momentId: moment.id, recordedAtMs: moment.recordedAtMs };
    if (input.dismissedMomentId && moment.id === input.dismissedMomentId) break;
    if (moment.recordedAtMs <= cutoffMs) break;
    if (decided.has(record.id) || moment.operation === "rename") continue;
    decided.add(record.id);
    const actor = classifyMomentActor(moment, { receivedShare: input.receivedShare });
    if (actor)
      matched.set(record.id, {
        record,
        moment,
        author: actor.authorName,
        actorKind: actor.actorKind,
      });
  }

  const cells = new Map<string, TableChangeMark>();
  const rows = new Map<string, TableRowChangeMark>();
  for (const [recordId, item] of matched) {
    const { record, moment } = item;
    const inspectHistory = input.onOpenRecordHistory
      ? () =>
          input.onOpenRecordHistory?.({
            collectionPath: input.collectionPath,
            recordId: record.id,
            recordName: recordLabel(record),
          })
      : undefined;
    const inspectDiff = input.onOpenMomentDiff
      ? () => input.onOpenMomentDiff?.(moment.id, moment.path)
      : inspectHistory;

    const settled = new Set<string>();
    const fieldDiffs = new Map<
      string,
      {
        author: string;
        actorKind: ChangeActorKind;
        recordedAtMs: number;
        prev: RecordHistoryEntry["previous"];
        next: RecordHistoryEntry["next"];
      }
    >();
    for (const entry of input.recordHistories.get(recordId) ?? []) {
      if (entry.recordedAtMs <= cutoffMs) break;
      if (settled.has(entry.field)) continue;
      const classified = classifyRecordAuthor(entry.author);
      if (!classified) {
        settled.add(entry.field);
        continue;
      }
      const existing = fieldDiffs.get(entry.field);
      if (existing) existing.prev = entry.previous;
      else
        fieldDiffs.set(entry.field, {
          ...classified,
          recordedAtMs: entry.recordedAtMs,
          prev: entry.previous,
          next: entry.next,
        });
    }

    let hasCell = false;
    for (const [field, diff] of fieldDiffs) {
      if (
        diff.prev.present === diff.next.present &&
        JSON.stringify(diff.prev.value) === JSON.stringify(diff.next.value)
      )
        continue;
      hasCell = true;
      cells.set(`${recordId}\0${field}`, {
        author: diff.author,
        actorKind: diff.actorKind,
        timeLabel: relativeTime(diff.recordedAtMs),
        beforeText: formatHistoryValue(diff.prev),
        afterText: formatHistoryValue(diff.next),
        actionLabel: "View history",
        onInspect: inspectHistory,
        onDismiss: input.onDismiss,
      });
    }
    rows.set(recordId, {
      author: item.author,
      actorKind: item.actorKind,
      timeLabel: relativeTime(moment.recordedAtMs),
      summary: hasCell ? "Updated fields" : "Updated page",
      actionLabel: hasCell ? "View history" : input.onOpenMomentDiff ? "View diff" : "View history",
      onInspect: hasCell ? inspectHistory : inspectDiff,
      onDismiss: input.onDismiss,
    });
  }
  return { cells, rows, latestMoment };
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

export function useDocumentCollectionChangeMarks(options: {
  workspaceId: string;
  collectionPath: string;
  records: readonly CollectionRecord[];
  enabled: boolean;
  refreshKey: number;
  receivedShare?: boolean;
  onOpenRecordHistory?: (target: RecordHistoryTarget) => void;
  onOpenMomentDiff?: (momentId: string, path: string) => void;
  onError?: (fallback: string, error: unknown, retry?: (() => void) | null) => void;
  seenUpToMs?: number | null;
}): TableChangeMarks | undefined {
  const {
    workspaceId,
    collectionPath,
    records,
    enabled,
    refreshKey,
    receivedShare,
    onOpenRecordHistory,
    onOpenMomentDiff,
    onError,
    seenUpToMs,
  } = options;
  const session = useWorkspaceSession();
  const store = useMemo(() => createTableChangeMarksStore(), [workspaceId, collectionPath]);
  const [dismissEpoch, setDismissEpoch] = useState(0);
  const [retries, setRetries] = useState(0);
  const scopeKey = `${workspaceId}\0${collectionPath}`;
  const latestMomentRef = useRef<{ momentId: string; recordedAtMs: number } | null>(null);
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const openHistoryRef = useRef(onOpenRecordHistory);
  openHistoryRef.current = onOpenRecordHistory;
  const openDiffRef = useRef(onOpenMomentDiff);
  openDiffRef.current = onOpenMomentDiff;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const reportedErrorRef = useRef<unknown>(null);

  const query = useWorkspaceQuery<
    | { status: "updating" }
    | {
        status: "ready";
        moments: readonly EngineMomentRecord[];
        histories: ReadonlyMap<string, readonly RecordHistoryEntry[]>;
      }
  >(session, {
    key: JSON.stringify([
      "document-collection-change-marks",
      workspaceId,
      collectionPath,
      receivedShare === true,
    ]),
    manual: true,
    load: async (signal) => {
      if (!enabled) return { status: "ready", moments: [], histories: new Map() };
      const listed = await bridge().listEngineMoments({ workspaceId, limit: 50 });
      if (signal.aborted) return { status: "ready", moments: [], histories: new Map() };
      if ("status" in listed)
        return listed.status === "updating"
          ? { status: "updating" }
          : { status: "ready", moments: [], histories: new Map() };

      const prefix = `${collectionPath}/`;
      const byPath = new Map(recordsRef.current.map((r) => [r.path, r]));
      const candidates: CollectionRecord[] = [];
      const seen = new Set<string>();
      for (const moment of listed.moments) {
        if (!moment.path.startsWith(prefix)) continue;
        const record = byPath.get(moment.path);
        if (!record || seen.has(record.id) || moment.operation === "rename") continue;
        seen.add(record.id);
        if (classifyMomentActor(moment, { receivedShare })) {
          candidates.push(record);
          if (candidates.length >= MAX_RECORD_HISTORY_LOOKUPS) break;
        }
      }
      const histories = new Map<string, readonly RecordHistoryEntry[]>();
      for (let i = 0; i < candidates.length; i += RECORD_HISTORY_CONCURRENCY) {
        if (signal.aborted) break;
        await Promise.all(
          candidates.slice(i, i + RECORD_HISTORY_CONCURRENCY).map(async (record) => {
            try {
              const res = await bridge().getCollectionRecordHistory({
                workspaceId,
                collectionPath,
                recordId: record.id,
              });
              if (!signal.aborted) histories.set(record.id, res.entries);
            } catch {
              // Individual record history failure degrades to row-level mark.
            }
          }),
        );
      }
      return { status: "ready", moments: listed.moments, histories };
    },
  });

  const retry = query.retry;
  useEffect(() => setRetries(0), [workspaceId, collectionPath, enabled]);
  useEffect(() => {
    if (enabled && records.length > 0) void retry();
  }, [enabled, records.length, refreshKey, retry]);
  const updating = enabled && query.value?.status === "updating";
  useEffect(() => {
    if (!updating || retries >= MAX_UPDATING_RETRIES) return;
    const timer = setTimeout(() => {
      setRetries((n) => n + 1);
      void retry();
    }, UPDATING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [updating, retries, retry]);

  useEffect(() => {
    if (!enabled || !query.error) {
      reportedErrorRef.current = null;
      return;
    }
    if (reportedErrorRef.current === query.error) return;
    reportedErrorRef.current = query.error;
    onErrorRef.current?.(
      "dohc could not check recent changes in this Collection.",
      query.error,
      () => void retry(),
    );
  }, [enabled, query.error, retry]);

  const dismiss = useCallback(() => {
    if (latestMomentRef.current !== null) dismissedDocument.set(scopeKey, latestMomentRef.current);
    setDismissEpoch((n) => n + 1);
  }, [scopeKey]);

  useEffect(() => {
    if (!enabled || query.value?.status !== "ready") return store.replace(new Map(), new Map());
    const dismissed = dismissedDocument.get(scopeKey);
    const built = buildDocumentCollectionChangeMarks({
      collectionPath,
      records,
      moments: query.value.moments,
      recordHistories: query.value.histories,
      receivedShare,
      dismissedMomentId: dismissed?.momentId ?? null,
      dismissedAtMs: dismissed?.recordedAtMs ?? null,
      seenUpToMs,
      onOpenRecordHistory: openHistoryRef.current ? (t) => openHistoryRef.current?.(t) : undefined,
      onOpenMomentDiff: openDiffRef.current ? (id, p) => openDiffRef.current?.(id, p) : undefined,
      onDismiss: dismiss,
    });
    latestMomentRef.current = built.latestMoment;
    store.replace(built.cells, built.rows);
  }, [
    collectionPath,
    dismiss,
    dismissEpoch,
    enabled,
    query.value,
    receivedShare,
    records,
    scopeKey,
    seenUpToMs,
    store,
  ]);

  return enabled ? store : undefined;
}
