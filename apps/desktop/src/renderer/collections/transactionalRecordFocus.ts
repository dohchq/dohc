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
  isActive(): boolean;
}

const FOCUS_TTL_MS = 5_000;
const pending = new Map<
  string,
  {
    request: TransactionalRecordFocusRequest;
    expiresAt: number;
    timer?: ReturnType<typeof setTimeout>;
  }
>();
const subscribers = new Map<string, Set<Subscriber>>();
const keyOf = (s: Pick<TransactionalRecordFocusScope, "workspaceId" | "datasetPath" | "tableId">) =>
  `${s.workspaceId}\0${s.datasetPath}\0${s.tableId}`;

function cancelPending(key: string): void {
  const entry = pending.get(key);
  if (entry?.timer !== undefined) clearTimeout(entry.timer);
  pending.delete(key);
}

export function requestTransactionalRecordFocus(request: TransactionalRecordFocusRequest): void {
  const key = keyOf(request);
  cancelPending(key);
  const existing = [...(subscribers.get(key) ?? [])];
  const initiallyVisible = new Set(existing.filter((s) => s.isVisible()));
  const entry: {
    request: TransactionalRecordFocusRequest;
    expiresAt: number;
    timer?: ReturnType<typeof setTimeout>;
  } = { request, expiresAt: Date.now() + FOCUS_TTL_MS };
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    if (pending.get(key) !== entry) return;
    const list = [...(subscribers.get(key) ?? [])];
    const newlyVisible = list.filter((s) => s.isVisible() && !initiallyVisible.has(s));
    const active = list.filter((s) => s.isActive() && !newlyVisible.includes(s));
    const visible = list.filter(
      (s) => s.isVisible() && !newlyVisible.includes(s) && !active.includes(s),
    );
    const rest = list.filter(
      (s) => !newlyVisible.includes(s) && !active.includes(s) && !visible.includes(s),
    );
    for (const subscriber of [...newlyVisible, ...active, ...visible, ...rest]) {
      if (subscriber.tryConsume()) return;
    }
  }, 0);
  pending.set(key, entry);
}

export function consumeTransactionalRecordFocus(
  scope: TransactionalRecordFocusScope,
): TransactionalRecordFocusRequest | null {
  const key = keyOf(scope);
  const entry = pending.get(key);
  if (!entry) return null;
  cancelPending(key);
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
  const prefix = workspaceId === undefined ? null : `${workspaceId}\0`;
  for (const key of [...pending.keys()]) {
    if (prefix === null || key.startsWith(prefix)) cancelPending(key);
  }
}
