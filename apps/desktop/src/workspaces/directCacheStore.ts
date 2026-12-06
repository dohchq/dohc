import {
  parseDirectConversation,
  parseDirectMessagePage,
  type DirectConversation,
  type DirectMessagePage,
} from "@dohc/security-contract/direct-messages";
import { lstat, mkdir, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWriteFile } from "../atomicReplaceFile";

export const DIRECT_CACHE_MAX_CONVERSATIONS = 200;
export const DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION = 50;

const SCOPE_RE = /^[0-9a-f]{64}$/u;
const CACHE_FILE_RE = /^[0-9a-f]{64}\.json$/u;
const CACHE_TEMP_RE = /^[0-9a-f]{64}\.json\.tmp-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export interface DirectCacheSnapshot {
  // `null` means no conversation list has been saved yet (distinct from an empty list `[]`).
  conversations: DirectConversation[] | null;
  pages: Record<string, DirectMessagePage>;
}

export interface DirectCacheStore {
  read(scope: string): Promise<DirectCacheSnapshot | null>;
  writeConversations(
    scope: string,
    conversations: readonly DirectConversation[],
    isCurrent: () => boolean,
  ): Promise<void>;
  writePage(scope: string, page: DirectMessagePage, isCurrent: () => boolean): Promise<void>;
  reconcileScope(keepScope: string | null): Promise<void>;
  wipeAll(): Promise<void>;
}

function boundPage(page: DirectMessagePage): DirectMessagePage {
  const trimmed = page.messages.length > DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION;
  return {
    conversationId: page.conversationId,
    messages: trimmed
      ? page.messages.slice(-DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION)
      : [...page.messages],
    more: page.more || trimmed,
  };
}

function parseSnapshot(raw: string): DirectCacheSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { version, conversations: rawConvs, pages: rawPages } = parsed as Record<string, unknown>;
  if (version !== 1 || (rawConvs !== null && !Array.isArray(rawConvs))) return null;
  let conversations: DirectConversation[] | null = null;
  if (Array.isArray(rawConvs)) {
    conversations = [];
    for (const entry of rawConvs.slice(0, DIRECT_CACHE_MAX_CONVERSATIONS)) {
      const conv = parseDirectConversation(entry);
      if (!conv) return null;
      conversations.push(conv);
    }
  }
  const pages: Record<string, DirectMessagePage> = {};
  if (rawPages && typeof rawPages === "object" && !Array.isArray(rawPages)) {
    for (const [id, value] of Object.entries(rawPages as Record<string, unknown>)) {
      if (Object.keys(pages).length >= DIRECT_CACHE_MAX_CONVERSATIONS) break;
      const page = parseDirectMessagePage(value);
      if (page && page.conversationId === id) pages[id] = boundPage(page);
    }
  }
  return { conversations, pages };
}

export function createDirectCacheStore(options: { directory(): string }): DirectCacheStore {
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };
  const fileFor = (scope: string): string => {
    if (!SCOPE_RE.test(scope)) throw new Error("invalid direct cache scope");
    return join(resolve(options.directory()), `${scope}.json`);
  };
  const assertRealDirectory = async (dir: string): Promise<boolean> => {
    let stats;
    try {
      stats = await lstat(dir);
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "ENOENT") return false;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("direct cache directory is not a real directory");
    }
    return true;
  };
  const purgeCacheFiles = async (dir: string, keepFile: string | null): Promise<void> => {
    if (!(await assertRealDirectory(dir))) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.name === keepFile ||
        (!CACHE_FILE_RE.test(entry.name) && !CACHE_TEMP_RE.test(entry.name)) ||
        !entry.isFile() ||
        entry.isSymbolicLink()
      ) {
        continue;
      }
      const filePath = join(dir, entry.name);
      let entryStats;
      try {
        entryStats = await lstat(filePath);
      } catch (error) {
        if ((error as { code?: string } | null)?.code === "ENOENT") continue;
        throw error;
      }
      if (!entryStats.isFile() || entryStats.isSymbolicLink()) continue;
      try {
        await unlink(filePath);
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== "ENOENT") throw error;
      }
    }
    if (keepFile === null) {
      await rmdir(dir).catch(() => undefined);
    }
  };
  const readUnsafe = async (scope: string): Promise<DirectCacheSnapshot | null> => {
    try {
      const dir = resolve(options.directory());
      if (!(await assertRealDirectory(dir))) return null;
      return parseSnapshot(await readFile(fileFor(scope), "utf8"));
    } catch {
      return null;
    }
  };
  const writeUnsafe = async (
    scope: string,
    snapshot: DirectCacheSnapshot,
    isCurrent: () => boolean,
  ): Promise<void> => {
    if (!isCurrent()) return;
    const dir = resolve(options.directory());
    if (!(await assertRealDirectory(dir))) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await assertRealDirectory(dir);
    }
    await purgeCacheFiles(dir, `${scope}.json`);
    if (!isCurrent()) return;
    await atomicWriteFile(fileFor(scope), JSON.stringify({ version: 1, ...snapshot }));
  };

  return {
    read: (scope) => enqueue(() => readUnsafe(scope)),
    writeConversations: (scope, conversations, isCurrent) =>
      enqueue(async () => {
        if (!isCurrent()) return;
        const bounded = conversations.slice(0, DIRECT_CACHE_MAX_CONVERSATIONS);
        const kept = new Set(bounded.map((entry) => entry.conversationId));
        const existing = await readUnsafe(scope);
        const pages = Object.fromEntries(
          Object.entries(existing?.pages ?? {}).filter(([id]) => kept.has(id)),
        );
        await writeUnsafe(scope, { conversations: bounded, pages }, isCurrent);
      }),
    writePage: (scope, page, isCurrent) =>
      enqueue(async () => {
        if (!isCurrent()) return;
        const existing = (await readUnsafe(scope)) ?? { conversations: null, pages: {} };
        const allowed =
          existing.conversations !== null
            ? new Set(existing.conversations.map((entry) => entry.conversationId))
            : null;
        const entries = Object.entries(existing.pages).filter(
          ([id]) => id !== page.conversationId && (allowed === null || allowed.has(id)),
        );
        // Enforce the 200-page ceiling before inserting the new page so nothing exceeds the cap.
        const retained = entries.slice(-(DIRECT_CACHE_MAX_CONVERSATIONS - 1));
        const pages: Record<string, DirectMessagePage> = {
          ...Object.fromEntries(retained),
          [page.conversationId]: boundPage(page),
        };
        await writeUnsafe(scope, { conversations: existing.conversations, pages }, isCurrent);
      }),
    reconcileScope: (keepScope) =>
      enqueue(async () => {
        if (keepScope !== null && !SCOPE_RE.test(keepScope)) {
          throw new Error("invalid direct cache scope");
        }
        await purgeCacheFiles(
          resolve(options.directory()),
          keepScope === null ? null : `${keepScope}.json`,
        );
      }),
    wipeAll: () =>
      enqueue(async () => {
        await purgeCacheFiles(resolve(options.directory()), null);
      }),
  };
}
