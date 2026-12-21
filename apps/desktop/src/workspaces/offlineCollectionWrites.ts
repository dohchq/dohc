import { readOwnedFile } from "@dohc/workspace-core/owned-file";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicReplaceFile } from "../atomicReplaceFile";
import {
  MAX_OFFLINE_WRITES_BYTES,
  MAX_OFFLINE_WRITES_PER_TABLE,
  PersistedOfflineWriteSchema,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";

const OFFLINE_WRITES_FILE = "offline-writes.json";

const StoredTableSchema = z
  .object({
    hostEpoch: z.string().nullable(),
    writes: z.array(PersistedOfflineWriteSchema).max(MAX_OFFLINE_WRITES_PER_TABLE),
  })
  .strict();

const StoredFileSchema = z
  .object({
    version: z.literal(1),
    binding: z.string().min(1),
    tables: z.record(z.string().min(1).max(200), StoredTableSchema),
  })
  .strict();

type StoredFile = z.infer<typeof StoredFileSchema>;

async function parseOfflineWritesFile(filePath: string): Promise<StoredFile | null> {
  const read = await readOwnedFile(filePath, MAX_OFFLINE_WRITES_BYTES);
  if (read.status !== "read") return null;
  try {
    return StoredFileSchema.parse(JSON.parse(read.content));
  } catch {
    return null;
  }
}

/** Collects valid queued offline Collection write keys stored inside one copy directory. */
export async function pendingOfflineWriteKeysInFolder(
  directory: string,
  binding?: string,
): Promise<string[]> {
  const stored = await parseOfflineWritesFile(join(directory, OFFLINE_WRITES_FILE));
  if (!stored || (binding && stored.binding !== binding)) return [];
  const keys: string[] = [];
  for (const table of Object.values(stored.tables)) {
    for (const write of table.writes) keys.push(write.key);
  }
  return keys;
}

/** Counts valid queued offline Collection writes stored inside one copy directory. */
export async function countPendingOfflineWritesInFolder(directory: string): Promise<number> {
  return (await pendingOfflineWriteKeysInFolder(directory)).length;
}

export interface UnpersistedOfflineWritesTracker {
  beginSave(senderId: number, scope: string, ownerKey: string, keys: readonly string[]): number;
  saveSucceeded(senderId: number, scope: string, token: number): void;
  saveFailed(senderId: number, scope: string, token: number): void;
  clearSender(senderId: number): void;
  clearOtherOwners(nextOwnerKey: string): void;
  pendingKeysForOtherAccount(nextOwnerKey: string): Set<string>;
}

/**
 * Tracks offline Collection writes that a renderer tried to persist in this
 * process while the save is in flight or after saving failed, so switching to
 * another account warns before the session broadcast clears renderer memory.
 */
export function createUnpersistedOfflineWritesTracker(): UnpersistedOfflineWritesTracker {
  type Entry = {
    token: number;
    ownerKey: string;
    keys: Set<string>;
  };
  let nextToken = 0;
  const bySender = new Map<number, Map<string, Entry>>();

  return {
    beginSave(senderId, scope, ownerKey, keys) {
      const token = ++nextToken;
      let scopes = bySender.get(senderId);
      if (!scopes) {
        scopes = new Map();
        bySender.set(senderId, scopes);
      }
      scopes.set(scope, { token, ownerKey, keys: new Set(keys) });
      return token;
    },
    saveSucceeded(senderId, scope, token) {
      const scopes = bySender.get(senderId);
      const current = scopes?.get(scope);
      if (!current || current.token !== token) return;
      scopes!.delete(scope);
      if (scopes!.size === 0) bySender.delete(senderId);
    },
    saveFailed(senderId, scope, token) {
      const scopes = bySender.get(senderId);
      const current = scopes?.get(scope);
      if (!current || current.token !== token) return;
      if (current.keys.size === 0) {
        scopes!.delete(scope);
        if (scopes!.size === 0) bySender.delete(senderId);
      }
    },
    clearSender(senderId) {
      bySender.delete(senderId);
    },
    clearOtherOwners(nextOwnerKey) {
      for (const [senderId, scopes] of bySender) {
        for (const [scope, entry] of scopes) {
          if (entry.ownerKey !== nextOwnerKey) scopes.delete(scope);
        }
        if (scopes.size === 0) bySender.delete(senderId);
      }
    },
    pendingKeysForOtherAccount(nextOwnerKey) {
      const keys = new Set<string>();
      for (const scopes of bySender.values()) {
        for (const entry of scopes.values()) {
          if (entry.ownerKey === nextOwnerKey) continue;
          for (const key of entry.keys) keys.add(key);
        }
      }
      return keys;
    },
  };
}

/**
 * Owner-bound durable store for unsent offline Collection writes, stored inside
 * the owner's dataset copy folder so different-account sign-in and copy
 * revocation remove it alongside replica.sqlite and archived.json.
 */
export function createOfflineCollectionWriteStore(options: {
  directory: string;
  binding: string;
  hostEpoch(): string | null;
  authorize(signal: AbortSignal): void;
}) {
  const filePath = join(options.directory, OFFLINE_WRITES_FILE);
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  async function readStored(): Promise<StoredFile | null> {
    const parsed = await parseOfflineWritesFile(filePath);
    return parsed?.binding === options.binding ? parsed : null;
  }

  return {
    read(
      tableId: string,
      signal: AbortSignal,
    ): Promise<{ writes: PersistedOfflineWrite[]; hostEpochMismatch: boolean }> {
      return enqueue(async () => {
        options.authorize(signal);
        const stored = await readStored();
        options.authorize(signal);
        if (!stored) return { writes: [], hostEpochMismatch: false };
        const entry = stored.tables[tableId];
        if (!entry) return { writes: [], hostEpochMismatch: false };
        const currentEpoch = options.hostEpoch();
        const hostEpochMismatch =
          entry.writes.length > 0 &&
          entry.hostEpoch !== null &&
          currentEpoch !== null &&
          entry.hostEpoch !== currentEpoch;
        return { writes: entry.writes, hostEpochMismatch };
      });
    },

    save(
      tableId: string,
      writes: readonly PersistedOfflineWrite[],
      signal: AbortSignal,
      saveOptions?: { allowSubsetOnly?: boolean },
    ): Promise<void> {
      return enqueue(async () => {
        options.authorize(signal);
        if (writes.length > MAX_OFFLINE_WRITES_PER_TABLE) {
          throw new Error(
            `Offline queue limit exceeded: maximum ${MAX_OFFLINE_WRITES_PER_TABLE} queued changes per table (got ${writes.length}).`,
          );
        }
        const existing = await readStored();
        options.authorize(signal);
        if (saveOptions?.allowSubsetOnly) {
          const prior = new Map(
            (existing?.tables[tableId]?.writes ?? []).map((entry) => [
              entry.key,
              JSON.stringify(entry),
            ]),
          );
          if (writes.some((entry) => prior.get(entry.key) !== JSON.stringify(entry))) {
            throw new Error("Sign in to your server before adding offline Collection changes.");
          }
        }
        const tables: Record<string, z.infer<typeof StoredTableSchema>> = {
          ...existing?.tables,
        };
        if (writes.length === 0) delete tables[tableId];
        else
          tables[tableId] = {
            hostEpoch: existing?.tables[tableId]?.hostEpoch ?? options.hostEpoch(),
            writes: [...writes],
          };
        if (Object.keys(tables).length === 0) {
          options.authorize(signal);
          await rm(filePath, { force: true });
          return;
        }
        const payload: StoredFile = {
          version: 1,
          binding: options.binding,
          tables,
        };
        const serialized = JSON.stringify(payload);
        const bytes = Buffer.byteLength(serialized, "utf8");
        if (bytes > MAX_OFFLINE_WRITES_BYTES) {
          throw new Error(
            `Offline queue storage limit exceeded: maximum ${MAX_OFFLINE_WRITES_BYTES} bytes (got ${bytes} bytes).`,
          );
        }
        await atomicReplaceFile(
          filePath,
          async (path) => {
            const file = await open(path, "wx", 0o600);
            try {
              await file.writeFile(serialized, "utf8");
              await file.sync();
            } finally {
              await file.close();
            }
          },
          {
            syncDirectory: true,
            rename: async (source, target) => {
              options.authorize(signal);
              await rename(source, target);
            },
          },
        );
      });
    },

    clear(): Promise<void> {
      return enqueue(async () => {
        await rm(filePath, { force: true });
      });
    },

    drain(): Promise<void> {
      return queue.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}
