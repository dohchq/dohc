export type TransactionalRecordLookup =
  | { kind: "key"; recordKey: string }
  | { kind: "field"; fieldId: string; value: string | number };

export interface TransactionalRecordFocusRequest {
  workspaceId: string;
  datasetPath: string;
  expectedDatasetId?: string;
  tableId: string;
  lookup: TransactionalRecordLookup | { kind: "history" };
  targetGroupId?: string | null;
  owner?: symbol;
  /** An app asked to edit the record: its first field that edits takes focus, and a record not here shows nothing. */
  edit?: boolean;
}

export interface TransactionalRecordFocusScope {
  workspaceId: string;
  datasetPath: string;
  tableId: string;
  datasetId?: string;
  groupId?: string | null;
}

interface Subscriber {
  tryConsume(): boolean;
  groupId(): string | null;
}

// A mounted widget for the same table must not steal a file dialog's request.
export const FILE_TABLE_GROUP = "file-table";
const FOCUS_TTL_MS = 10_000;
const pending = new Map<
  string,
  { request: TransactionalRecordFocusRequest; targetGroupId: string | null; expiresAt: number }
>();
const subscribers = new Map<string, Set<Subscriber>>();
const keyOf = (s: Pick<TransactionalRecordFocusScope, "workspaceId" | "datasetPath" | "tableId">) =>
  `${s.workspaceId}\0${s.datasetPath}\0${s.tableId}`;

function activeEditorGroupId(): string | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector<HTMLElement>("[data-editor-group-id][data-active]")?.dataset
      .editorGroupId ?? null
  );
}

export function requestTransactionalRecordFocus(request: TransactionalRecordFocusRequest): void {
  const key = keyOf(request);
  const targetGroupId =
    request.targetGroupId !== undefined ? request.targetGroupId : activeEditorGroupId();
  pending.set(key, { request, targetGroupId, expiresAt: Date.now() + FOCUS_TTL_MS });
  const list = [...(subscribers.get(key) ?? [])];
  for (const subscriber of list) {
    if (targetGroupId !== null && subscriber.groupId() !== targetGroupId) continue;
    if (subscriber.tryConsume()) return;
  }
}

export function consumeTransactionalRecordFocus(
  scope: TransactionalRecordFocusScope,
): TransactionalRecordFocusRequest | null {
  const key = keyOf(scope);
  const entry = pending.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    pending.delete(key);
    return null;
  }
  if (entry.targetGroupId !== null && scope.groupId !== entry.targetGroupId) return null;
  pending.delete(key);
  if (
    entry.request.expectedDatasetId !== undefined &&
    scope.datasetId !== undefined &&
    entry.request.expectedDatasetId !== scope.datasetId
  )
    return null;
  return entry.request;
}

export function subscribeTransactionalRecordFocus(
  scope: Pick<TransactionalRecordFocusScope, "workspaceId" | "datasetPath" | "tableId">,
  subscriber: Subscriber,
): () => void {
  const key = keyOf(scope);
  const set = subscribers.get(key) ?? new Set<Subscriber>();
  set.add(subscriber);
  subscribers.set(key, set);
  return () => {
    set.delete(subscriber);
    if (set.size === 0) subscribers.delete(key);
  };
}

export function clearTransactionalRecordFocus(workspaceId?: string, owner?: symbol): void {
  const prefix = workspaceId === undefined ? null : `${workspaceId}\0`;
  for (const [key, entry] of [...pending.entries()]) {
    if (prefix !== null && !key.startsWith(prefix)) continue;
    if (owner !== undefined && entry.request.owner !== owner) continue;
    pending.delete(key);
  }
}
