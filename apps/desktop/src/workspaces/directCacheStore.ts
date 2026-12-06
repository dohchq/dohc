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
  const readUnsafe = async (scope: string): Promise<DirectCacheSnapshot | null> => {
    try {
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
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const keepFile = `${scope}.json`;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name !== keepFile && entry.name.endsWith(".json"))
        await rm(join(dir, entry.name), { force: true }).catch(() => undefined);
    }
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
        const dir = resolve(options.directory());
        if (keepScope === null) {
          await rm(dir, { recursive: true, force: true });
          return;
        }
        if (!SCOPE_RE.test(keepScope)) throw new Error("invalid direct cache scope");
        const keepFile = `${keepScope}.json`;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if ((error as { code?: string } | null)?.code === "ENOENT") return;
          throw error;
        }
        for (const entry of entries) {
          if (entry.name !== keepFile) {
            await rm(join(dir, entry.name), { recursive: true, force: true });
          }
        }
      }),
    wipeAll: () =>
      enqueue(async () => {
        await rm(resolve(options.directory()), { recursive: true, force: true });
      }),
  };
}
