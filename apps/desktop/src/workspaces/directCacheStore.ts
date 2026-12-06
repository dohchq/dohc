import {
  parseDirectConversation,
  parseDirectMessagePage,
  type DirectConversation,
  type DirectMessagePage,
} from "@dohc/security-contract/direct-messages";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWriteFile } from "../atomicReplaceFile";

export const DIRECT_CACHE_MAX_CONVERSATIONS = 200;
export const DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION = 50;

const SCOPE_RE = /^[0-9a-f]{64}$/u;

export interface DirectCacheSnapshot {
  conversations: DirectConversation[];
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
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.conversations)) return null;
  const conversations: DirectConversation[] = [];
  for (const entry of record.conversations.slice(0, DIRECT_CACHE_MAX_CONVERSATIONS)) {
    const conversation = parseDirectConversation(entry);
    if (!conversation) return null;
    conversations.push(conversation);
  }
  const pages: Record<string, DirectMessagePage> = {};
  if (record.pages && typeof record.pages === "object" && !Array.isArray(record.pages)) {
    for (const [id, value] of Object.entries(record.pages as Record<string, unknown>)) {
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

  const readUnsafe = async (scope: string): Promise<DirectCacheSnapshot | null> => {
    try {
      return parseSnapshot(await readFile(fileFor(scope), "utf8"));
    } catch {
      return null;
    }
  };

  const removeOtherScopes = async (dir: string, keepFile: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name !== keepFile && entry.name.endsWith(".json")) {
        await rm(join(dir, entry.name), { force: true }).catch(() => undefined);
      }
    }
  };

  const writeUnsafe = async (
    scope: string,
    snapshot: DirectCacheSnapshot,
    isCurrent: () => boolean,
  ): Promise<void> => {
    if (!isCurrent()) return;
    const dir = resolve(options.directory());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await removeOtherScopes(dir, `${scope}.json`);
    if (!isCurrent()) return;
    await atomicWriteFile(fileFor(scope), JSON.stringify({ version: 1, ...snapshot }));
  };

  return {
    read: (scope) => enqueue(() => readUnsafe(scope)),
    writeConversations: (scope, conversations, isCurrent) =>
      enqueue(async () => {
        if (!isCurrent()) return;
        const bounded = conversations.slice(0, DIRECT_CACHE_MAX_CONVERSATIONS);
        const keptIds = new Set(bounded.map((entry) => entry.conversationId));
        const existing = await readUnsafe(scope);
        const pages: Record<string, DirectMessagePage> = {};
        if (existing) {
          for (const [id, page] of Object.entries(existing.pages)) {
            if (keptIds.has(id)) pages[id] = page;
          }
        }
        await writeUnsafe(scope, { conversations: bounded, pages }, isCurrent);
      }),
    writePage: (scope, page, isCurrent) =>
      enqueue(async () => {
        if (!isCurrent()) return;
        const existing = (await readUnsafe(scope)) ?? { conversations: [], pages: {} };
        const pages: Record<string, DirectMessagePage> = {
          ...existing.pages,
          [page.conversationId]: boundPage(page),
        };
        const ids = Object.keys(pages);
        if (ids.length > DIRECT_CACHE_MAX_CONVERSATIONS) {
          const allowed = new Set(existing.conversations.map((entry) => entry.conversationId));
          allowed.add(page.conversationId);
          for (const id of ids) {
            if (Object.keys(pages).length <= DIRECT_CACHE_MAX_CONVERSATIONS) break;
            if (!allowed.has(id)) delete pages[id];
          }
        }
        await writeUnsafe(scope, { conversations: existing.conversations, pages }, isCurrent);
      }),
    wipeAll: () =>
      enqueue(async () => {
        await rm(resolve(options.directory()), { recursive: true, force: true });
      }),
  };
}
