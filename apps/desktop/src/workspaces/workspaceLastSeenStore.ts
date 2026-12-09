import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  LAST_SEEN_FORMAT_VERSION,
  cursorsEqual,
  parseWorkspaceLastSeenCursor,
  type WorkspaceLastSeenCursor,
} from "@dohc/workspace-contracts/last-seen";
import { atomicReplaceFile, isWindowsBusy, retryWhileWindowsBusy } from "../atomicReplaceFile";
import {
  existingLocalStateDir,
  localStateDir,
  LocalStateUnavailableError,
  readOwnedLocalState,
  type LocalStateWorkspace,
} from "./workspaceLocalState";

const LAST_SEEN_FILE = "last-seen.json";
export const MAX_LAST_SEEN_FILE_BYTES = 128 * 1024;

interface StoredLastSeenFile {
  version: typeof LAST_SEEN_FORMAT_VERSION;
  byActor: Record<string, WorkspaceLastSeenCursor>;
}

const fileQueues = new Map<string, Promise<unknown>>();

export function lastSeenActorKey(
  identity: { serverUrl: string; userId: string } | null | undefined,
): string {
  if (!identity) return "local";
  return `${identity.serverUrl.replace(/\/+$/u, "")}\0${identity.userId}`;
}

function emptyFile(): StoredLastSeenFile {
  return { version: LAST_SEEN_FORMAT_VERSION, byActor: Object.create(null) };
}

function parseStoredFile(raw: unknown): StoredLastSeenFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyFile();
  const record = raw as Record<string, unknown>;
  if (record.version !== LAST_SEEN_FORMAT_VERSION) return emptyFile();
  const rawActors = record.byActor;
  if (!rawActors || typeof rawActors !== "object" || Array.isArray(rawActors)) return emptyFile();
  const byActor: Record<string, WorkspaceLastSeenCursor> = Object.create(null);
  for (const [actor, value] of Object.entries(rawActors as Record<string, unknown>)) {
    if (actor.length === 0 || actor.length > 512) continue;
    const parsed = parseWorkspaceLastSeenCursor(value);
    if (parsed.ok) byActor[actor] = parsed.cursor;
  }
  return { version: LAST_SEEN_FORMAT_VERSION, byActor };
}

async function readRawFileIn(dir: string | null): Promise<StoredLastSeenFile> {
  if (dir === null) return emptyFile();
  const path = join(dir, LAST_SEEN_FILE);
  const fileStats = await lstat(path);
  if (fileStats.isSymbolicLink() || !fileStats.isFile()) return emptyFile();
  if (fileStats.size > MAX_LAST_SEEN_FILE_BYTES) return emptyFile();
  return parseStoredFile(JSON.parse(await readFile(path, "utf8")));
}

async function readStoredFile(rootPath: string): Promise<StoredLastSeenFile> {
  try {
    return await (process.platform === "win32"
      ? readOwnedLocalState(rootPath, (dir) => retryWhileWindowsBusy(() => readRawFileIn(dir)))
      : readRawFileIn(await existingLocalStateDir(rootPath)));
  } catch (error) {
    if (error instanceof LocalStateUnavailableError || isWindowsBusy(error)) throw error;
    return emptyFile();
  }
}

function serializeForWorkspace<T>(rootPath: string, work: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(rootPath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(work);
  fileQueues.set(rootPath, current);
  return current.finally(() => {
    if (fileQueues.get(rootPath) === current) fileQueues.delete(rootPath);
  });
}

export async function readWorkspaceLastSeen(
  rootPath: string,
  actorKey: string,
): Promise<WorkspaceLastSeenCursor | null> {
  const stored = await readStoredFile(rootPath);
  return Object.hasOwn(stored.byActor, actorKey) ? stored.byActor[actorKey]! : null;
}

export function updateWorkspaceLastSeen(
  workspace: LocalStateWorkspace,
  actorKey: string,
  update: (existing: WorkspaceLastSeenCursor | null) => WorkspaceLastSeenCursor | null,
): Promise<{
  previous: WorkspaceLastSeenCursor | null;
  cursor: WorkspaceLastSeenCursor | null;
  changed: boolean;
}> {
  return serializeForWorkspace(workspace.rootPath, async () => {
    const stored = await readStoredFile(workspace.rootPath);
    const previous = Object.hasOwn(stored.byActor, actorKey) ? stored.byActor[actorKey]! : null;
    const next = update(previous);
    if (next === null || cursorsEqual(previous, next)) {
      return { previous, cursor: previous, changed: false };
    }
    const nextActors: Record<string, WorkspaceLastSeenCursor> = Object.assign(
      Object.create(null),
      stored.byActor,
    );
    nextActors[actorKey] = next;
    const serialize = () =>
      `${JSON.stringify({ version: LAST_SEEN_FORMAT_VERSION, byActor: { ...nextActors } })}\n`;
    let payload = serialize();
    while (Buffer.byteLength(payload, "utf8") > MAX_LAST_SEEN_FILE_BYTES) {
      let oldestKey: string | null = null;
      let oldestAtMs = Number.POSITIVE_INFINITY;
      for (const [key, cursor] of Object.entries(nextActors)) {
        if (key === actorKey) continue;
        if (
          cursor.workspaceSeenAtMs < oldestAtMs ||
          (cursor.workspaceSeenAtMs === oldestAtMs && (oldestKey === null || key < oldestKey))
        ) {
          oldestKey = key;
          oldestAtMs = cursor.workspaceSeenAtMs;
        }
      }
      if (oldestKey === null) break;
      delete nextActors[oldestKey];
      payload = serialize();
    }
    const path = join(await localStateDir(workspace), LAST_SEEN_FILE);
    await atomicReplaceFile(path, (tmp) => writeFile(tmp, payload));
    return { previous, cursor: next, changed: true };
  });
}
