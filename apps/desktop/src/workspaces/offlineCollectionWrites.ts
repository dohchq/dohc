import { readOwnedFile } from "@dohc/workspace-core/owned-file";
import { randomUUID } from "node:crypto";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { atomicReplaceFile, renameWithRetry } from "../atomicReplaceFile";
import { tooManyLetGo } from "../ipc/changeAccount";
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
const VERSION = 2;
/** Past the most dohc writes, so it never takes its own file for a damaged one. */
const READ_LIMIT = MAX_OFFLINE_WRITES_FILE_BYTES + 1024 * 1024;

const TableId = z.string().min(1).max(200);
const StoredFileSchema = z
  .object({
    version: z.literal(VERSION),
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
const inOrder = (a: KeptOfflineWrite, b: KeptOfflineWrite) => a.order - b.order;

/** What one name in a copy's folder holds. A file that can't be opened now, or that a newer dohc wrote, throws, so nothing takes it for an empty one or moves it. */
async function readFile(
  path: string,
  parse: (value: unknown) => Stored,
): Promise<Stored | "missing" | "unreadable"> {
  const read = await readOwnedFile(path, READ_LIMIT);
  if (read.status === "missing") return "missing";
  if (read.status !== "read") return "unreadable";
  let value: unknown;
  try {
    value = JSON.parse(read.content);
    return parse(value);
  } catch {
    const { version } = z.object({ version: z.number() }).catch({ version: 0 }).parse(value);
    if (version > VERSION)
      throw new Error("A newer dohc saved this list's changes. Update dohc to use them.");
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
          writes.map((write, index) => ({ ...write, order: index + 1, hostEpoch })),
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
  /** The owner of each change, by window and then by key. */
  const bySender = new Map<number, Map<string, string>>();
  return {
    note(senderId: number, ownerKey: string, keys: readonly string[]): void {
      if (keys.length === 0) return;
      const noted = bySender.get(senderId) ?? new Map<string, string>();
      bySender.set(senderId, noted);
      for (const key of keys) noted.set(key, ownerKey);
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
      for (const [senderId, noted] of bySender) {
        for (const [key, ownerKey] of noted) if (ownerKey !== nextOwnerKey) noted.delete(key);
        if (noted.size === 0) bySender.delete(senderId);
      }
    },
    pendingKeysForOtherAccount(nextOwnerKey: string): Set<string> {
      const keys = new Set<string>();
      for (const noted of bySender.values())
        for (const [key, ownerKey] of noted) if (ownerKey !== nextOwnerKey) keys.add(key);
      return keys;
    },
  };
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

// What main has heard of each change since dohc started, whichever window said it and however often its copy
// opened. It holds with a disk that hangs, and before the copy opens.
/** The most settled or discarded changes main remembers, at about 100 bytes each. A change a second takes 11 days to get there. */
export const MAX_LET_GO = 1_000_000;
/** The changes a window settled or discarded. */
const removed = new Set<string>();
/** Throws once main remembers too many to say, so it never sends one it had to forget. */
export function wasLetGo(key: string): boolean {
  if (removed.has(key)) return true;
  if (removed.size < MAX_LET_GO) return false;
  throw new AppBackendRuntimeError(tooManyLetGo(removed.size, MAX_LET_GO));
}
/** Nothing sends or saves these again from this computer, whichever window has them. */
export function letGoOf(keys: readonly string[]): void {
  for (const key of keys) if (!wasLetGo(key)) removed.add(key);
}
/** The epoch of each change when main first heard of it. The file's own wins, as it came first. */
const epochs = new Map<string, string | null>();
let arrivals = 0;
/** The file work under way in each folder. A copy that reopens waits for what the closed one left. */
const working = new Map<string, Promise<unknown>>();

/** Call as a window's request arrives, before anything waits: a later save wins over an earlier one, however long each takes to reach the disk. */
export const listChangeArrived = (): number => ++arrivals;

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
  type Waiting = {
    tableId: string;
    change: OfflineCollectionWritesChange;
    arrival: number;
    removeOnly: boolean;
    resolve(saved: OfflineCollectionWritesSaved): void;
    reject(error: unknown): void;
  };
  let waiting: Waiting[] = [];
  /** What the file holds, once read. Only this store writes it, so a file damaged meanwhile is written again whole. */
  let held: Tables | null = null;
  const savedAt = new Map<string, number>();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = (working.get(options.directory) ?? Promise.resolve()).then(work, work),
      ended = next.then(
        () => undefined,
        () => undefined,
      );
    working.set(options.directory, ended);
    void ended.then(() => {
      if (working.get(options.directory) === ended) working.delete(options.directory);
    });
    return next;
  };

  /** Moves a file dohc can't read out of the way, so nothing overwrites what it holds. */
  async function setAside(path: string): Promise<void> {
    const target = join(options.directory, `${SET_ASIDE}${Date.now()}-${randomUUID()}.json`);
    await renameWithRetry(path, target);
    options.onSetAside?.(target);
  }

  async function write(tables: Tables): Promise<void> {
    if (Object.keys(tables).length === 0) {
      options.authorize();
      await rm(filePath, { force: true });
    } else {
      const serialized = JSON.stringify({ version: VERSION, binding: options.binding, tables });
      await atomicReplaceFile(
        filePath,
        (path) => writeFile(path, serialized, { flag: "wx", mode: 0o600 }),
        {
          syncDirectory: true,
          rename: async (source, target) => {
            options.authorize();
            await rename(source, target);
          },
        },
      );
    }
    held = tables;
  }

  /** The changes on disk. Moves the older file's in first, and removes that file only once the newer one holds them all. */
  async function load(): Promise<Tables> {
    if (held) return held;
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
          tables[tableId] = [...(tables[tableId] ?? []), ...added].sort(inOrder);
      }
      await write(tables);
      held = null;
      await rm(oldPath, { force: true });
    }
    for (const kept of Object.values(tables))
      for (const { key, hostEpoch } of kept) epochs.set(key, hostEpoch);
    return (held = tables);
  }

  function apply(
    tables: Tables,
    { tableId, change, arrival, removeOnly }: Waiting,
  ): OfflineCollectionWritesSaved {
    const kept = new Map((tables[tableId] ?? []).map((entry) => [entry.key, entry]));
    const saved: OfflineCollectionWritesSaved = { notKept: [], gone: [] };
    for (const key of change.remove) kept.delete(key);
    let bytes = bytesOf({
      version: VERSION,
      binding: options.binding,
      tables: { ...tables, [tableId]: [...kept.values()] },
    });
    for (const next of change.put) {
      if (removed.has(next.key)) {
        saved.gone.push(next.key);
        continue;
      }
      if ((savedAt.get(next.key) ?? 0) > arrival) continue;
      const before = kept.get(next.key);
      const entry = {
        ...next,
        hostEpoch: before ? before.hostEpoch : (epochs.get(next.key) ?? null),
      };
      const size = bytesOf(entry) + 1,
        limit = before ? MAX_OFFLINE_WRITES_FILE_BYTES : MAX_OFFLINE_WRITES_BYTES;
      const total = bytes + size - (before ? bytesOf(before) + 1 : 0);
      const reason =
        removed.size >= MAX_LET_GO
          ? tooManyLetGo(removed.size, MAX_LET_GO).message
          : removeOnly && JSON.stringify(before) !== JSON.stringify(entry)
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
      savedAt.set(next.key, arrival);
      bytes = total;
    }
    if (kept.size === 0) delete tables[tableId];
    else tables[tableId] = [...kept.values()].sort(inOrder);
    return saved;
  }

  /** Writes every change waiting by now in one go. */
  async function flush(): Promise<void> {
    const batch = waiting;
    waiting = [];
    const earlier = new Map(
      batch.flatMap(({ change }) => change.put.map(({ key }) => [key, savedAt.get(key)] as const)),
    );
    try {
      options.authorize();
      const before = await load(),
        tables = { ...before };
      const answers = batch.map((request) => apply(tables, request));
      if (JSON.stringify(tables) !== JSON.stringify(before)) await write(tables);
      batch.forEach((request, index) => request.resolve(answers[index]!));
    } catch (error) {
      for (const [key, arrival] of earlier)
        if (arrival === undefined) savedAt.delete(key);
        else savedAt.set(key, arrival);
      for (const request of batch) request.reject(error);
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
      {
        removeOnly = false,
        arrival = listChangeArrived(),
      }: { removeOnly?: boolean; arrival?: number } = {},
    ): Promise<OfflineCollectionWritesSaved> {
      const epoch = options.hostEpoch();
      for (const { key } of change.put) if (!epochs.has(key)) epochs.set(key, epoch);
      return new Promise((resolve, reject) => {
        waiting.push({ tableId, change, arrival, removeOnly, resolve, reject });
        if (waiting.length === 1) void enqueue(flush);
      });
    },

    /** Which of the changes main first heard of under another epoch than `epoch`, or under none it knew, and which are settled already. Reads no file. */
    check(keys: readonly string[], epoch: string): { otherEpoch: string[]; gone: string[] } {
      const gone = keys.filter((key) => removed.has(key));
      return {
        gone,
        otherEpoch: keys.filter((key) => !removed.has(key) && epochs.get(key) !== epoch),
      };
    },

    clear(): Promise<void> {
      return enqueue(async () => {
        held = null;
        const names = await readdir(options.directory).catch(() => []);
        for (const name of names)
          if ([FILE, OLD_FILE].some((own) => name.startsWith(own)) || name.startsWith(SET_ASIDE))
            await rm(join(options.directory, name), { force: true });
      });
    },

    async drain(): Promise<void> {
      await working.get(options.directory);
    },
  };
}
