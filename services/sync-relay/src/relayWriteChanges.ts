import type { LiveDocumentKey } from "@dohc/live-session-contract/live-update-admission";
import type { NamedFrameChangeScope } from "./liveHostChanges";
export interface LiveHostChanges {
  readonly maxListeners: number;
  subscribe(changed: () => void, scope: NamedFrameChangeScope): () => void;
  notify(document: LiveDocumentKey): void;
  notifyWrite(documents?: readonly LiveDocumentKey[]): void;
  notifyHost(workspaceIds: readonly string[]): void;
}

/** The documents a write was limited to, none when it changed no live authority, or undefined when it may have changed anything. */
export type RelayWriteObserver = (documents?: readonly LiveDocumentKey[]) => void;
/** A write that changed no table a live connection's authority is read from, such as a chat post. */
export const NO_LIVE_AUTHORITY = "no-live-authority";
/** What a write may have changed: one document's live state, no live authority, or, when absent, anything. */
export type RelayWriteScope = LiveDocumentKey | typeof NO_LIVE_AUTHORITY;
const observers = new WeakMap<object, Set<RelayWriteObserver>>();
const pending = new WeakMap<object, Map<string, LiveDocumentKey> | "any">();
export function hasRelayWriteObservers(storage: object): boolean {
  return observers.has(storage);
}

/** Each shared host owns one observer, released with its connection. */
export function observeRelayWrites(storage: object, changed: RelayWriteObserver): () => void {
  let listeners = observers.get(storage);
  if (!listeners) {
    listeners = new Set();
    observers.set(storage, listeners);
  }
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (listeners.size === 0) observers.delete(storage);
  };
}

const acceptedObservers = new WeakMap<object, Set<(workspaceId: string) => void>>();

/** Hears each live edit the journal accepts, by its workspace. */
export function observeAcceptedLiveUpdates(
  storage: object,
  accepted: (workspaceId: string) => void,
): () => void {
  let listeners = acceptedObservers.get(storage);
  if (!listeners) {
    listeners = new Set();
    acceptedObservers.set(storage, listeners);
  }
  listeners.add(accepted);
  return () => {
    listeners.delete(accepted);
    if (listeners.size === 0) acceptedObservers.delete(storage);
  };
}

/** Called where the journal accepts an edit. Listeners hear it after the write leaves SQLite; one rolled back wakes them for nothing. */
export function notifyAcceptedLiveUpdate(storage: object, workspaceId: string): void {
  if (!acceptedObservers.has(storage)) return;
  queueMicrotask(() => {
    for (const listener of [...(acceptedObservers.get(storage) ?? [])]) {
      try {
        listener(workspaceId);
      } catch {
        /* One listener cannot suppress another's wake. */
      }
    }
  });
}

const logObservers = new WeakMap<object, Set<(workspaceId: string) => void>>();

/** Hears each Workspace whose log a committed write appended to. */
export function observeLogAppends(
  storage: object,
  appended: (workspaceId: string) => void,
): () => void {
  let listeners = logObservers.get(storage);
  if (!listeners) {
    listeners = new Set();
    logObservers.set(storage, listeners);
  }
  listeners.add(appended);
  return () => {
    listeners.delete(appended);
    if (listeners.size === 0) logObservers.delete(storage);
  };
}

/** Called by storage once a write that appended to these Workspaces' logs has committed. */
export function notifyLogAppends(storage: object, workspaceIds: readonly string[]): void {
  if (workspaceIds.length === 0) return;
  for (const listener of [...(logObservers.get(storage) ?? [])]) {
    for (const workspaceId of workspaceIds) {
      try {
        listener(workspaceId);
      } catch {
        /* One listener cannot suppress another's wake. */
      }
    }
  }
}

const chatWakeObservers = new WeakMap<object, Set<(accountId: string) => void>>();

/** Hears each change to an account's chat wakes, by the account. */
export function observeChatWakeChanges(
  storage: object,
  changed: (accountId: string) => void,
): () => void {
  let listeners = chatWakeObservers.get(storage);
  if (!listeners) {
    listeners = new Set();
    chatWakeObservers.set(storage, listeners);
  }
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (listeners.size === 0) chatWakeObservers.delete(storage);
  };
}

/** Called where a chat wake changes. Listeners hear it after the write leaves SQLite; one rolled back wakes them for nothing. */
export function notifyChatWakeChange(storage: object, accountId: string): void {
  if (!chatWakeObservers.has(storage)) return;
  queueMicrotask(() => {
    for (const listener of [...(chatWakeObservers.get(storage) ?? [])]) {
      try {
        listener(accountId);
      } catch {
        /* One listener cannot suppress another's wake. */
      }
    }
  });
}

const noticeObservers = new WeakMap<object, Set<(recipientUserId: string) => void>>();
const pendingNoticeChanges = new WeakMap<object, Set<string>>();

/** Hears each change to a person's Notice list, by its recipient. */
export function observeNoticeChanges(
  storage: object,
  changed: (recipientUserId: string) => void,
): () => void {
  let listeners = noticeObservers.get(storage);
  if (!listeners) {
    listeners = new Set();
    noticeObservers.set(storage, listeners);
  }
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (listeners.size === 0) noticeObservers.delete(storage);
  };
}

/**
 * Called where a Notice list's change sequence or floor moves. Listeners hear each recipient once, after the write
 * leaves SQLite; one rolled back wakes them for nothing.
 */
export function notifyNoticeChange(storage: object, recipientUserId: string): void {
  if (!noticeObservers.has(storage)) return;
  const pending = pendingNoticeChanges.get(storage);
  if (pending) {
    pending.add(recipientUserId);
    return;
  }
  const recipients = new Set([recipientUserId]);
  pendingNoticeChanges.set(storage, recipients);
  queueMicrotask(() => {
    pendingNoticeChanges.delete(storage);
    for (const recipient of recipients) {
      for (const listener of [...(noticeObservers.get(storage) ?? [])]) {
        try {
          listener(recipient);
        } catch {
          /* One listener cannot suppress another's wake. */
        }
      }
    }
  });
}

/**
 * Notify after leaving SQLite. Ambiguous failures also require a fresh
 * authority check. A write names `document` only when it changed nothing a
 * connection on another document is authorized by.
 */
export function notifyRelayWrite(storage: object, document?: RelayWriteScope): void {
  if (!observers.has(storage)) return;
  const written = pending.get(storage);
  if (written === undefined) {
    pending.set(storage, new Map());
    queueMicrotask(() => {
      const documents = pending.get(storage);
      pending.delete(storage);
      const scope =
        documents === "any" || documents === undefined ? undefined : [...documents.values()];
      for (const listener of [...(observers.get(storage) ?? [])]) {
        try {
          listener(scope);
        } catch {
          /* One host cannot suppress another host's wake. */
        }
      }
    });
  }
  const documents = pending.get(storage)!;
  if (documents === "any" || document === NO_LIVE_AUTHORITY) return;
  if (!document) {
    pending.set(storage, "any");
    return;
  }
  const { workspaceId, mainVersionId, objectId, lineageClaimId } = document;
  documents.set(
    JSON.stringify([workspaceId, mainVersionId, objectId, lineageClaimId]),
    Object.freeze({ workspaceId, mainVersionId, objectId, lineageClaimId }),
  );
}
