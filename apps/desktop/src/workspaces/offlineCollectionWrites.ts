import { readOwnedFile } from "@dohc/workspace-core/owned-file";
import { open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicReplaceFile, renameWithRetry } from "../atomicReplaceFile";
import {
  KeptOfflineWriteSchema,
  MAX_OFFLINE_WRITES_BYTES,
  MAX_OFFLINE_WRITES_FILE_BYTES,
  MAX_OFFLINE_WRITES_PER_TABLE,
  PersistedOfflineWriteV1Schema,
  type KeptOfflineWrite,
  type OfflineCollectionWritesChange,
  type OfflineCollectionWritesSaved,
} from "../ipc/offlineCollectionWritesContract";

const FILE = "list-changes.json";
/** The file before each change had its own epoch and number. An older dohc reads only this one, so the newer format has its own name. */
const OLD_FILE = "offline-writes.json";
const SET_ASIDE = "list-changes.unreadable-";

const TableId = z.string().min(1).max(200);
const StoredFileSchema = z
  .object({
    version: z.literal(2),
    binding: z.string().min(1),
    tables: z.record(TableId, z.array(KeptOfflineWriteSchema)),
  })
  .strict();
const OldFileSchema = z
  .object({
    version: z.literal(1),
    binding: z.string().min(1),
    tables: z.record(
      TableId,
      z
        .object({
          hostEpoch: z.string().nullable(),
          writes: z.array(PersistedOfflineWriteV1Schema).max(MAX_OFFLINE_WRITES_PER_TABLE),
        })
        .strict(),
    ),
  })
  .strict();

type Tables = Record<string, KeptOfflineWrite[]>;
type Stored = { binding: string; tables: Tables };

/** What one name in a copy's folder holds. A file that can't be opened now throws, so nothing takes it for an empty one. */
async function readFile(
  path: string,
  parse: (value: unknown) => Stored,
): Promise<Stored | "missing" | "unreadable"> {
  const read = await readOwnedFile(path, MAX_OFFLINE_WRITES_FILE_BYTES);
  if (read.status === "missing") return "missing";
  if (read.status !== "read") return "unreadable";
  try {
    return parse(JSON.parse(read.content));
  } catch {
    return "unreadable";
  }
}
const readNew = (directory: string) =>
  readFile(join(directory, FILE), (value) => StoredFileSchema.parse(value));
/** The older file's changes keep the epoch their table was saved with and the order they had. */
const readOld = (directory: string) =>
  readFile(join(directory, OLD_FILE), (value) => {
    const { binding, tables } = OldFileSchema.parse(value);
    return {
      binding,
      tables: Object.fromEntries(
        Object.entries(tables).map(([tableId, { hostEpoch, writes }]) => [
          tableId,
          writes.map((write, index) => ({ ...write, id: index + 1, hostEpoch })),
        ]),
      ),
    };
  });

export interface OfflineWritesInFolder {
  writes: Array<{ key: string; tableId: string; uncertain: boolean }>;
  /** A file here can't be read, so it may hold changes these don't count. */
  unreadable: boolean;
}

/** The saved list changes inside one copy's folder, in either file, without changing anything there. */
export async function offlineWritesInFolder(
  directory: string,
  binding?: string,
): Promise<OfflineWritesInFolder> {
  const writes = new Map<string, OfflineWritesInFolder["writes"][number]>();
  let unreadable = (await readdir(directory).catch(() => [])).some((name) =>
    name.startsWith(SET_ASIDE),
  );
  for (const read of [readNew, readOld]) {
    const stored = await read(directory).catch(() => "unreadable" as const);
    if (stored === "unreadable") unreadable = true;
    if (typeof stored === "string" || (binding && stored.binding !== binding)) continue;
    for (const [tableId, kept] of Object.entries(stored.tables))
      for (const { key, uncertain } of kept)
        if (!writes.has(key)) writes.set(key, { key, tableId, uncertain: uncertain === true });
  }
  return { writes: [...writes.values()], unreadable };
}

/** The keys of the saved list changes inside one copy's folder. */
export async function pendingOfflineWriteKeysInFolder(
  directory: string,
  binding?: string,
): Promise<string[]> {
  return (await offlineWritesInFolder(directory, binding)).writes.map((write) => write.key);
}

/**
 * The list changes a window asked main to keep and main hasn't put on disk,
 * so switching to another account warns before the session broadcast clears
 * the windows' memory. Each stays until it is saved or removed.
 */
export function createUnpersistedOfflineWritesTracker() {
  type Noted = { scope: string; ownerKey: string };
  const bySender = new Map<number, Map<string, Noted>>();
  const drop = (test: (noted: Noted) => boolean) => {
    for (const [senderId, noted] of bySender) {
      for (const [key, entry] of noted) if (test(entry)) noted.delete(key);
      if (noted.size === 0) bySender.delete(senderId);
    }
  };
  return {
    note(senderId: number, scope: string, ownerKey: string, keys: readonly string[]): void {
      if (keys.length === 0) return;
      const noted = bySender.get(senderId) ?? new Map<string, Noted>();
      bySender.set(senderId, noted);
      for (const key of keys) noted.set(key, { scope, ownerKey });
    },
    settled(senderId: number, keys: readonly string[]): void {
      const noted = bySender.get(senderId);
      if (!noted) return;
      for (const key of keys) noted.delete(key);
      if (noted.size === 0) bySender.delete(senderId);
    },
    clearSender(senderId: number): void {
      bySender.delete(senderId);
    },
    clearOtherOwners(nextOwnerKey: string): void {
      drop((noted) => noted.ownerKey !== nextOwnerKey);
    },
    /** A removed home's changes: \`scope\` starts with its workspace ID. */
    clearWorkspace(workspaceId: string): void {
      drop((noted) => noted.scope.startsWith(`${workspaceId}\0`));
    },
    pendingKeysForOtherAccount(nextOwnerKey: string): Set<string> {
      const keys = new Set<string>();
      for (const noted of bySender.values())
        for (const [key, { ownerKey }] of noted) if (ownerKey !== nextOwnerKey) keys.add(key);
      return keys;
    },
  };
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * Owner-bound durable store for the list changes a server has not confirmed,
 * inside the owner's dataset copy folder, so a different account's sign-in and
 * copy revocation remove it alongside replica.sqlite and archived.json.
 * Main owns the file. A window says which changes to keep and which to forget,
 * and never sends the whole list, so it can't erase a change it has not read.
 */
export function createOfflineCollectionWriteStore(options: {
  directory: string;
  binding: string;
  /** The server's epoch as the copy last knew it. */
  hostEpoch(): string | null;
  /** Throws when the copy may not be read or written now. */
  authorize(signal?: AbortSignal): void;
  /** A file that can't be read was renamed to `path`. */
  onSetAside?(path: string): void;
}) {
  const filePath = join(options.directory, FILE),
    oldPath = join(options.directory, OLD_FILE);
  /** The epoch of each change when main first heard of it, before any disk work. The file's own wins, as it came first. */
  const epochs = new Map<string, string | null>();
  type Waiting = {
    tableId: string;
    change: OfflineCollectionWritesChange;
    signal: AbortSignal;
    removeOnly: boolean;
    resolve(saved: OfflineCollectionWritesSaved): void;
    reject(error: unknown): void;
  };
  let waiting: Waiting[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  /** Moves a file dohc can't read out of the way, so nothing overwrites what it holds. */
  async function setAside(path: string): Promise<void> {
    const target = join(options.directory, `${SET_ASIDE}${Date.now()}.json`);
    await renameWithRetry(path, target);
    options.onSetAside?.(target);
  }

  async function write(tables: Tables): Promise<void> {
    if (Object.keys(tables).length === 0) {
      options.authorize();
      await rm(filePath, { force: true });
      return;
    }
    const serialized = JSON.stringify({ version: 2, binding: options.binding, tables });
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
          options.authorize();
          await rename(source, target);
        },
      },
    );
  }

  /** The changes on disk. Moves the older file's in first, and removes that file only once the newer one holds them all. */
  async function load(): Promise<Tables> {
    const own = async (path: string, stored: Awaited<ReturnType<typeof readNew>>) => {
      if (stored === "missing") return null;
      if (stored !== "unreadable" && stored.binding === options.binding) return stored.tables;
      options.authorize();
      await setAside(path);
      return null;
    };
    const tables: Tables = { ...(await own(filePath, await readNew(options.directory))) };
    const old = await own(oldPath, await readOld(options.directory));
    if (old) {
      const known = new Set(Object.values(tables).flatMap((kept) => kept.map(({ key }) => key)));
      for (const [tableId, kept] of Object.entries(old)) {
        const added = kept.filter(({ key }) => !known.has(key));
        if (added.length > 0)
          tables[tableId] = [...(tables[tableId] ?? []), ...added].sort((a, b) => a.id - b.id);
      }
      await write(tables);
      await rm(oldPath, { force: true });
    }
    for (const kept of Object.values(tables))
      for (const { key, hostEpoch } of kept) epochs.set(key, hostEpoch);
    return tables;
  }

  function apply(
    tables: Tables,
    { tableId, change, removeOnly }: Waiting,
  ): OfflineCollectionWritesSaved {
    const kept = new Map((tables[tableId] ?? []).map((entry) => [entry.key, entry]));
    const saved: OfflineCollectionWritesSaved = { notKept: [], gone: [] };
    for (const key of change.remove) {
      kept.delete(key);
      epochs.delete(key);
    }
    let bytes = bytesOf({ version: 2, binding: options.binding, tables }) + bytesOf(tableId) + 8;
    for (const { write: next, kept: expected } of change.put) {
      const before = kept.get(next.key);
      if (!before && expected) {
        saved.gone.push(next.key);
        continue;
      }
      const entry = { ...next, hostEpoch: before ? before.hostEpoch : (epochs.get(next.key) ?? null) };
      const size = bytesOf(entry) + 1,
        limit = before ? MAX_OFFLINE_WRITES_FILE_BYTES : MAX_OFFLINE_WRITES_BYTES;
      const total = bytes + size - (before ? bytesOf(before) + 1 : 0);
      const reason =
        removeOnly && JSON.stringify(before) !== JSON.stringify(entry)
          ? "Sign in to your server before adding Collection changes."
          : !before && kept.size >= MAX_OFFLINE_WRITES_PER_TABLE
            ? `dohc keeps at most ${MAX_OFFLINE_WRITES_PER_TABLE} unsaved changes per table on this computer, and it already has ${kept.size}.`
            : total > limit
              ? `dohc keeps at most ${limit} bytes of unsaved changes per Collection on this computer, and this would make ${total} bytes.`
              : null;
      if (reason !== null) {
        saved.notKept.push({ key: next.key, reason });
        continue;
      }
      kept.set(next.key, entry);
      bytes = total;
    }
    if (kept.size === 0) delete tables[tableId];
    else tables[tableId] = [...kept.values()].sort((a, b) => a.id - b.id);
    return saved;
  }

  /** Writes every change waiting by now in one go. */
  async function flush(): Promise<void> {
    const batch = waiting;
    waiting = [];
    const live = batch.filter((request) => {
      try {
        options.authorize(request.signal);
        return true;
      } catch (error) {
        request.reject(error);
        return false;
      }
    });
    if (live.length === 0) return;
    try {
      const tables = await load(),
        before = JSON.stringify(tables);
      const answers = live.map((request) => apply(tables, request));
      if (JSON.stringify(tables) !== before) await write(tables);
      live.forEach((request, index) => request.resolve(answers[index]!));
    } catch (error) {
      for (const request of live) request.reject(error);
    }
  }

  return {
    read(tableId: string, signal: AbortSignal): Promise<KeptOfflineWrite[]> {
      return enqueue(async () => {
        options.authorize(signal);
        const tables = await load();
        options.authorize(signal);
        return tables[tableId] ?? [];
      });
    },

    save(
      tableId: string,
      change: OfflineCollectionWritesChange,
      signal: AbortSignal,
      { removeOnly = false }: { removeOnly?: boolean } = {},
    ): Promise<OfflineCollectionWritesSaved> {
      const epoch = options.hostEpoch();
      for (const { write: next } of change.put)
        if (!epochs.has(next.key)) epochs.set(next.key, epoch);
      return new Promise((resolve, reject) => {
        waiting.push({ tableId, change, signal, removeOnly, resolve, reject });
        if (waiting.length === 1) void enqueue(flush);
      });
    },

    /** The changes that main first heard of under another epoch than \`epoch\`, or under none it knew. Reads no file. */
    underOtherEpoch(keys: readonly string[], epoch: string): string[] {
      return keys.filter((key) => epochs.get(key) !== epoch);
    },

    clear(): Promise<void> {
      return enqueue(async () => {
        epochs.clear();
        const names = await readdir(options.directory).catch(() => []);
        for (const name of names)
          if ([FILE, OLD_FILE].some((own) => name.startsWith(own)) || name.startsWith(SET_ASIDE))
            await rm(join(options.directory, name), { force: true });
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
