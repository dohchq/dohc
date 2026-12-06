import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { directNoticeRows } from "../notices/directNotices";
import { deferred } from "../testing/deferred";
import {
  createDirectCacheStore,
  DIRECT_CACHE_MAX_CONVERSATIONS,
  DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION,
} from "./directCacheStore";
import { createDirectMessages, directScope } from "./directMessages";

interface Account {
  relayUrl?: string;
  userId: string;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-direct-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const msg = (seq: number, body = `m${seq}`, authorId = "bob"): DirectMessage => ({
  seq,
  messageId: `msg-${seq}`,
  authorId,
  authorName: "Bob",
  body,
  createdAtMs: seq * 1000,
});

const conv = (id: string, last: DirectMessage, unread = 1): DirectConversation => ({
  conversationId: id,
  person: { personId: `person-${id}`, name: `Person ${id}`, blocked: false },
  last,
  unread,
});

const ANN: Account = { relayUrl: "https://relay.test", userId: "ann" };
const BEA: Account = { relayUrl: "https://relay.test", userId: "bea" };

describe("desktop direct message offline cache", () => {
  it("persists bounded conversations (200) and latest message page (50) and serves them offline without emitting Notices", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    let account: Account | null = ANN;
    let generation = 1;
    let offline = false;
    let revision = 1;

    const manyConversations = Array.from({ length: DIRECT_CACHE_MAX_CONVERSATIONS + 25 }, (_, i) =>
      conv(`c${i}`, msg(i + 1), 2),
    );
    const manyMessages = Array.from(
      { length: DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION + 15 },
      (_, i) => msg(i + 1, `body-${i + 1}`),
    );

    let listedChanges = 0;
    const service = createDirectMessages<Account>({
      credentials: async () => account,
      sessionGeneration: () => generation,
      cache,
      relayResponse: async (_creds, path) => {
        if (offline) throw new TypeError("fetch failed");
        const clean = path.split("?")[0];
        if (clean === "/sync/direct/activity") return Response.json({ revision });
        if (clean === "/sync/direct/conversations")
          return Response.json({ revision, conversations: manyConversations });
        if (clean === "/sync/direct/conversations/c0/messages")
          return Response.json({ conversationId: "c0", messages: manyMessages, more: false });
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => {
        listedChanges += 1;
      },
      retryMs: 5,
    });

    const stop = service.listen();
    try {
      const liveList = await service.list();
      expect(liveList.offline).toBeUndefined();
      expect(liveList.conversations).toHaveLength(DIRECT_CACHE_MAX_CONVERSATIONS + 25);

      const livePage = await service.history(
        { viewerId: ANN.userId, scope: directScope(ANN) },
        "c0",
      );
      expect(livePage.offline).toBeUndefined();
      expect(livePage.messages).toHaveLength(DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION + 15);

      // Wait for queued disk writes to settle by reading through the same store queue.
      const stored = await cache.read(directScope(ANN));
      expect(stored?.conversations).toHaveLength(DIRECT_CACHE_MAX_CONVERSATIONS);
      expect(stored?.pages.c0?.messages).toHaveLength(DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION);
      expect(stored?.pages.c0?.messages[0]?.seq).toBe(16);
      expect(stored?.pages.c0?.more).toBe(true);

      // Go offline and wait for the follow loop to observe the outage: Notices drop immediately.
      const beforeOfflineChanges = listedChanges;
      offline = true;
      await expect.poll(() => service.listed(ANN), { timeout: 2000 }).toBeNull();
      expect(listedChanges).toBeGreaterThanOrEqual(beforeOfflineChanges);

      const offlineList = await service.list();
      expect(offlineList.offline).toBe(true);
      expect(offlineList.conversations).toHaveLength(DIRECT_CACHE_MAX_CONVERSATIONS);
      expect(service.listed(ANN)).toBeNull();
      expect(
        directNoticeRows(offlineList.viewerId, offlineList.conversations, {
          offline: offlineList.offline,
        }),
      ).toEqual([]);

      const offlinePage = await service.history(
        { viewerId: ANN.userId, scope: directScope(ANN) },
        "c0",
      );
      expect(offlinePage.offline).toBe(true);
      expect(offlinePage.messages).toHaveLength(DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION);
      expect(offlinePage.more).toBe(true);

      // Paging older messages offline still fails as unreachable.
      await expect(
        service.history({ viewerId: ANN.userId, scope: directScope(ANN) }, "c0", 16),
      ).rejects.toMatchObject({ failure: "unreachable" });

      // Transient unsettled startup null does not wipe cache, and a cold service reads disk cache offline.
      await service.sessionChanged(null, false);
      expect(await cache.read(directScope(ANN))).not.toBeNull();
      const coldService = createDirectMessages<Account>({
        credentials: async () => ANN,
        sessionGeneration: () => 1,
        cache,
        relayResponse: async () => {
          throw new TypeError("fetch failed");
        },
        changed: () => undefined,
        listedChanged: () => undefined,
      });
      const coldList = await coldService.list();
      expect(coldList.offline).toBe(true);
      expect(coldList.conversations).toHaveLength(DIRECT_CACHE_MAX_CONVERSATIONS);
      expect(coldService.listed(ANN)).toBeNull();
    } finally {
      stop();
    }
  });

  it("wipes cache on explicit sign-out and account switch", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    let account: Account | null = ANN;
    let generation = 1;

    const service = createDirectMessages<Account>({
      credentials: async () => account,
      sessionGeneration: () => generation,
      cache,
      relayResponse: async (_creds, path) => {
        if (path.startsWith("/sync/direct/conversations"))
          return Response.json({ revision: 1, conversations: [conv("c1", msg(1))] });
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    await service.sessionChanged(ANN, true);
    await service.list();
    expect(await cache.read(directScope(ANN))).not.toBeNull();
    expect(await readdir(dir)).toEqual([`${directScope(ANN)}.json`]);

    // Explicit sign-out wipes the cache directory.
    account = null;
    generation += 1;
    await service.sessionChanged(null, true);
    expect(await cache.read(directScope(ANN))).toBeNull();

    // Sign in as Ann, cache again, then switch directly to Bea -> wipes Ann's cache.
    account = ANN;
    generation += 1;
    await service.sessionChanged(ANN, true);
    await service.list();
    expect(await cache.read(directScope(ANN))).not.toBeNull();

    account = BEA;
    generation += 1;
    await service.sessionChanged(BEA, true);
    expect(await cache.read(directScope(ANN))).toBeNull();
  });

  it("fences in-flight reads and cache commits by session generation across same-account sign-out and re-sign-in", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    let account: Account | null = ANN;
    let generation = 1;
    const staleListResponse = deferred<Response>();

    const service = createDirectMessages<Account>({
      credentials: async () => account,
      sessionGeneration: () => generation,
      cache,
      relayResponse: async (_creds, path) => {
        if (path === "/sync/direct/conversations") return staleListResponse.promise;
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    await service.sessionChanged(ANN, true);
    // Start a read in generation 1.
    const inFlight = service.list();

    // Sign out (gen 2, wipes cache) and immediately sign back into the SAME account (gen 3).
    account = null;
    generation = 2;
    await service.sessionChanged(null, true);

    account = ANN;
    generation = 3;
    await service.sessionChanged(ANN, true);

    // The pre-sign-out read finally resolves: it must NOT repopulate disk cache or in-memory state!
    staleListResponse.resolve(
      Response.json({ revision: 1, conversations: [conv("stale", msg(1, "pre-signout"))] }),
    );
    await inFlight;

    expect(await cache.read(directScope(ANN))).toBeNull();
    expect(service.listed(ANN)).toBeNull();
  });
});
