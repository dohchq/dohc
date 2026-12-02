export type TransactionalRecordLookup =
  | { kind: "key"; recordKey: string }
  | { kind: "field"; fieldId: string; value: string | number };

export interface TransactionalRecordFocusRequest {
  workspaceId: string;
  datasetPath: string;
  expectedDatasetId?: string;
  tableId: string;
  lookup: TransactionalRecordLookup;
}

export interface TransactionalRecordFocusScope {
  workspaceId: string;
  datasetPath: string;
  tableId: string;
  datasetId?: string;
}

interface Subscriber {
  tryConsume(): boolean;
  isVisible(): boolean;
}

const FOCUS_TTL_MS = 5_000;
const pending = new Map<string, { request: TransactionalRecordFocusRequest; expiresAt: number }>();
const subscribers = new Map<string, Set<Subscriber>>();
const keyOf = (s: Pick<TransactionalRecordFocusScope, "workspaceId" | "datasetPath" | "tableId">) =>
  `${s.workspaceId}\0${s.datasetPath}\0${s.tableId}`;

export function requestTransactionalRecordFocus(request: TransactionalRecordFocusRequest): void {
  const key = keyOf(request);
  pending.set(key, { request, expiresAt: Date.now() + FOCUS_TTL_MS });
  const list = [...(subscribers.get(key) ?? [])];
  for (const subscriber of [
    ...list.filter((s) => s.isVisible()),
    ...list.filter((s) => !s.isVisible()),
  ]) {
    if (subscriber.tryConsume()) return;
  }
}

export function consumeTransactionalRecordFocus(
  scope: TransactionalRecordFocusScope,
): TransactionalRecordFocusRequest | null {
  const key = keyOf(scope);
  const entry = pending.get(key);
  if (!entry) return null;
  pending.delete(key);
  if (Date.now() > entry.expiresAt) return null;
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

export function clearTransactionalRecordFocus(workspaceId?: string): void {
  if (workspaceId === undefined) return pending.clear();
  const prefix = `${workspaceId}\0`;
  for (const key of pending.keys()) {
    if (key.startsWith(prefix)) pending.delete(key);
  }
}
