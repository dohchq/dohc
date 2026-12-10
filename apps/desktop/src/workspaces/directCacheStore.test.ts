import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { deferred } from "../testing/deferred";
import {
  adoptCompletedCloudLoginSession,
  runCloudLogoutTransition,
  settleStartupAccountCaches,
} from "./cloudLogin";
import {
  createDirectCacheStore,
  DIRECT_CACHE_MAX_CONVERSATIONS,
  DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION,
  type DirectCacheStore,
} from "./directCacheStore";
import { createDirectMessages, directScope } from "./directMessages";

interface Account {
  relayUrl?: string;
  userId: string;
  token?: string;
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

const ANN: Account = { relayUrl: "https://relay.test", userId: "ann", token: "t1" };
const BEA: Account = { relayUrl: "https://relay.test", userId: "bea", token: "t2" };

describe("desktop direct message offline cache", () => {
  it("persists bounded conversations (200) and latest message page (50) and serves them offline without emitting Notices", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    let account: Account | null = ANN;
    let generation = 1;
    let offline = false;
    const revision = 1;

    const manyConversations = Array.from({ length: DIRECT_CACHE_MAX_CONVERSATIONS + 25 }, (_, i) =>
      conv(`c${i}`, msg(i + 1), 2),
    );
    const manyMessages = Array.from(
      { length: DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION + 15 },
      (_, i) => msg(i + 1, `body-${i + 1}`),
    );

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
      listedChanged: () => undefined,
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

      const stored = await cache.read(directScope(ANN));
      expect(stored?.conversations).toHaveLength(DIRECT_CACHE_MAX_CONVERSATIONS);
      expect(stored?.pages.c0?.messages).toHaveLength(DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION);
      expect(stored?.pages.c0?.messages[0]?.seq).toBe(16);
      expect(stored?.pages.c0?.more).toBe(true);

      offline = true;
      await expect.poll(() => service.listed(ANN), { timeout: 2000 }).toBeNull();

      const offlineList = await service.list();
      expect(offlineList.offline).toBe(true);
      expect(offlineList.conversations).toHaveLength(DIRECT_CACHE_MAX_CONVERSATIONS);
      expect(service.listed(ANN)).toBeNull();

      const offlinePage = await service.history(
        { viewerId: ANN.userId, scope: directScope(ANN) },
        "c0",
      );
      expect(offlinePage.offline).toBe(true);
      expect(offlinePage.messages).toHaveLength(DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION);
      expect(offlinePage.more).toBe(true);

      await expect(
        service.history({ viewerId: ANN.userId, scope: directScope(ANN) }, "c0", 16),
      ).rejects.toMatchObject({ failure: "unreachable" });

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

  it("preserves cache during same-account token rotation, awaits wipe on logout/switch, and fails closed if wipe fails (B4)", async () => {
    const dir = await makeTempDir();
    const realCache = createDirectCacheStore({ directory: () => dir });
    let failWipe = false;
    const cache: DirectCacheStore = {
      read: (scope) => realCache.read(scope),
      writeConversations: (scope, convs, isCurrent) =>
        realCache.writeConversations(scope, convs, isCurrent),
      writePage: (scope, page, isCurrent) => realCache.writePage(scope, page, isCurrent),
      reconcileScope: (keepScope) => realCache.reconcileScope(keepScope),
      wipeAll: async () => {
        if (failWipe) throw new Error("disk busy");
        await realCache.wipeAll();
      },
    };
    let account: Account | null = ANN;
    let generation = 1;
    let offline = false;

    const service = createDirectMessages<Account>({
      credentials: async () => account,
      sessionGeneration: () => generation,
      cache,
      relayResponse: async (_creds, path) => {
        if (offline) throw new TypeError("fetch failed");
        if (path.startsWith("/sync/direct/conversations"))
          return Response.json({ revision: 1, conversations: [conv("c1", msg(1))] });
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    await service.accountSettled(ANN);
    await service.list();
    expect(await realCache.read(directScope(ANN))).not.toBeNull();
    expect(await readdir(dir)).toEqual([`${directScope(ANN)}.json`]);

    // Same-account token rotation temporarily clears credentials then reloads the same account: cache stays!
    await adoptCompletedCloudLoginSession({
      clearCachedCredentials: () => {
        account = null;
        generation += 1;
        service.dropInMemory();
      },
      stopEngines: async () => undefined,
      closeRelayTransportWorkspaces: async () => undefined,
      refreshCredentialCache: async () => {
        account = { ...ANN, token: "t-rotated" };
        generation += 1;
        await service.accountSettled(account);
      },
      reconcileCloud: () => undefined,
      notifySessionChanging: () => undefined,
      notifyCloudSessionChanged: () => undefined,
    });
    expect(await realCache.read(directScope(ANN))).not.toBeNull();

    // Explicit logout awaits cache wipe before returning.
    await runCloudLogoutTransition({
      clearCachedCredentials: () => {
        account = null;
        generation += 1;
        service.dropInMemory();
      },
      logout: async () => undefined,
      clearAccountCaches: () => service.wipeCache(),
      stopEngines: async () => undefined,
      closeRelayTransportWorkspaces: async () => undefined,
      notifyWorkspaceActivity: () => undefined,
      notifyCloudSessionChanged: () => undefined,
    });
    expect(await realCache.read(directScope(ANN))).toBeNull();

    // Sign back in as Ann, cache again, then fail wipe on logout: cache reads must fail closed!
    account = ANN;
    generation += 1;
    await service.accountSettled(ANN);
    await service.list();
    expect(await realCache.read(directScope(ANN))).not.toBeNull();

    failWipe = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // Logout completes cleanly even if disk cleanup fails, while cache reads stay disabled fail-closed.
      await expect(
        runCloudLogoutTransition({
          clearCachedCredentials: () => {
            account = null;
            generation += 1;
            service.dropInMemory();
          },
          logout: async () => undefined,
          clearAccountCaches: () => service.wipeCache(),
          stopEngines: async () => undefined,
          closeRelayTransportWorkspaces: async () => undefined,
          notifyWorkspaceActivity: () => undefined,
          notifyCloudSessionChanged: () => undefined,
        }),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
    // Even though disk file remains, offline reads are disabled fail-closed.
    account = ANN;
    generation += 1;
    offline = true;
    await expect(service.list()).rejects.toMatchObject({ failure: "unreachable" });

    // Switching to another account wipes once disk recovers.
    failWipe = false;
    offline = false;
    account = BEA;
    generation += 1;
    await service.accountSettled(BEA);
    expect(await realCache.read(directScope(ANN))).toBeNull();
  });

  it("rejects in-flight list and history responses after account switch or same-account sign-out/re-sign-in (B3)", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    let account: Account | null = ANN;
    let generation = 1;
    const staleListResponse = deferred<Response>();
    const staleHistoryResponse = deferred<Response>();

    let hits = 0;
    const service = createDirectMessages<Account>({
      credentials: async () => account,
      sessionGeneration: () => generation,
      cache,
      relayResponse: async (_creds, path) => {
        hits += 1;
        if (path === "/sync/direct/conversations") return staleListResponse.promise;
        if (path === "/sync/direct/conversations/c1/messages") return staleHistoryResponse.promise;
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    await service.accountSettled(ANN);
    const inFlightList = service.list();
    const inFlightHistory = service.history(
      { viewerId: ANN.userId, scope: directScope(ANN) },
      "c1",
    );

    // Wait until both network requests are actually in flight, then sign out and re-sign-in as Ann.
    await vi.waitFor(() => expect(hits).toBe(2));
    account = null;
    generation = 2;
    await service.accountSettled(null);

    account = ANN;
    generation = 3;
    await service.accountSettled(ANN);

    staleListResponse.resolve(
      Response.json({ revision: 1, conversations: [conv("stale", msg(1, "pre-signout"))] }),
    );
    staleHistoryResponse.resolve(
      Response.json({
        conversationId: "c1",
        messages: [msg(1, "secret-from-old-session")],
        more: false,
      }),
    );

    await expect(inFlightList).rejects.toMatchObject({ failure: "refused" });
    await expect(inFlightHistory).rejects.toMatchObject({ failure: "refused" });
    expect(await cache.read(directScope(ANN))).toBeNull();
    expect(service.listed(ANN)).toBeNull();
  });

  it("never lets a delayed older overlapping history read overwrite a newer cached page (B2)", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    const olderResponse = deferred<Response>();
    const newerResponse = deferred<Response>();
    let historyCalls = 0;
    let offline = false;

    const service = createDirectMessages<Account>({
      credentials: async () => ANN,
      sessionGeneration: () => 1,
      cache,
      relayResponse: async (_creds, path) => {
        if (offline) throw new TypeError("fetch failed");
        if (path === "/sync/direct/conversations/c1/messages") {
          historyCalls += 1;
          return historyCalls === 1 ? olderResponse.promise : newerResponse.promise;
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    const viewer = { viewerId: ANN.userId, scope: directScope(ANN) };
    const first = service.history(viewer, "c1");
    await vi.waitFor(() => expect(historyCalls).toBe(1));
    const second = service.history(viewer, "c1");
    await vi.waitFor(() => expect(historyCalls).toBe(2));

    // Newer response (#2) resolves first, then delayed older response (#1) resolves second.
    newerResponse.resolve(
      Response.json({
        conversationId: "c1",
        messages: [msg(1, "m1"), msg(2, "m2"), msg(3, "newer-3")],
        more: false,
      }),
    );
    await second;

    olderResponse.resolve(
      Response.json({
        conversationId: "c1",
        messages: [msg(1, "m1"), msg(2, "stale-2")],
        more: false,
      }),
    );
    await first;

    offline = true;
    const cachedPage = await service.history(viewer, "c1");
    expect(cachedPage.offline).toBe(true);
    expect(cachedPage.messages.map((m) => m.body)).toEqual(["m1", "m2", "newer-3"]);
  });

  it("falls back to offline cache on gateway 502/503/504 while keeping 401/403 refusals strict (B4)", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    let statusOverride: number | null = null;

    const service = createDirectMessages<Account>({
      credentials: async () => ANN,
      sessionGeneration: () => 1,
      cache,
      relayResponse: async (_creds, path) => {
        if (statusOverride !== null) {
          return Response.json({ error: `HTTP ${statusOverride}` }, { status: statusOverride });
        }
        if (path === "/sync/direct/conversations")
          return Response.json({ revision: 1, conversations: [conv("c1", msg(1, "cached"))] });
        if (path === "/sync/direct/conversations/c1/messages")
          return Response.json({
            conversationId: "c1",
            messages: [msg(1, "cached-msg")],
            more: false,
          });
        return Response.json({ error: "not found" }, { status: 404 });
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    const viewer = { viewerId: ANN.userId, scope: directScope(ANN) };
    await service.list();
    await service.history(viewer, "c1");
    await cache.read(viewer.scope);

    for (const status of [502, 503, 504]) {
      statusOverride = status;
      const offlineList = await service.list();
      expect(offlineList.offline).toBe(true);
      expect(offlineList.conversations[0]?.last.body).toBe("cached");
      const offlinePage = await service.history(viewer, "c1");
      expect(offlinePage.offline).toBe(true);
      expect(offlinePage.messages[0]?.body).toBe("cached-msg");
    }

    for (const status of [401, 403]) {
      statusOverride = status;
      await expect(service.list()).rejects.toMatchObject({ failure: "refused", status });
      await expect(service.history(viewer, "c1")).rejects.toMatchObject({
        failure: "refused",
        status,
      });
    }
  });

  it("still wipes direct cache on signed-out startup when sibling cleanup throws (Sol B3)", async () => {
    const dir = await makeTempDir();
    const cache = createDirectCacheStore({ directory: () => dir });
    const annScope = directScope(ANN);
    await cache.writeConversations(annScope, [conv("c1", msg(1, "ann-secret"))], () => true);
    expect(await cache.read(annScope)).not.toBeNull();

    const signedOutService = createDirectMessages<Account>({
      credentials: async () => null,
      sessionGeneration: () => 1,
      cache,
      relayResponse: async () => {
        throw new TypeError("fetch failed");
      },
      changed: () => undefined,
      listedChanged: () => undefined,
    });

    const siblingError = Object.assign(new Error("EEXIST: collection cache locked"), {
      code: "EEXIST",
    });
    await expect(
      settleStartupAccountCaches({
        cleanupSiblingCaches: async () => {
          throw siblingError;
        },
        reconcileDirectCache: () => signedOutService.reconcileStartup(null),
      }),
    ).rejects.toThrow("EEXIST");

    expect(await cache.read(annScope)).toBeNull();
  });

  it("never follows junctions or deletes unknown files during reconcileScope and rejects symlinked cache roots (Sol B6)", async () => {
    const dir = await makeTempDir();
    const externalDir = await makeTempDir();
    const preciousFile = join(externalDir, "precious.txt");
    await writeFile(preciousFile, "keep-me", "utf8");

    const cache = createDirectCacheStore({ directory: () => dir });
    const annScope = directScope(ANN);
    const beaScope = directScope(BEA);
    const annTemp = `${annScope}.json.tmp-4242-11111111-2222-4333-8444-555555555555`;
    const beaTemp = `${beaScope}.json.tmp-4242-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
    await cache.writeConversations(annScope, [conv("c1", msg(1, "stale-ann"))], () => true);
    await writeFile(join(dir, annTemp), '{"version":1,"conversations":[]}', "utf8");
    await writeFile(join(dir, beaTemp), '{"version":1,"conversations":[]}', "utf8");
    await writeFile(join(dir, "notes.txt"), "unknown-file", "utf8");
    const junctionPath = join(dir, "ext-link");
    await symlink(externalDir, junctionPath, process.platform === "win32" ? "junction" : "dir");

    await cache.reconcileScope(beaScope);

    // Stale recognized scope and interrupted atomic-write temp files are removed; unknown files and junctions stay untouched.
    expect(await cache.read(annScope)).toBeNull();
    expect(await readFile(preciousFile, "utf8")).toBe("keep-me");
    expect(await readFile(join(dir, "notes.txt"), "utf8")).toBe("unknown-file");
    expect((await readdir(dir)).sort()).toEqual(["ext-link", "notes.txt"]);

    // Full wipe also removes interrupted temp files without following junctions or deleting unknown files.
    await cache.writeConversations(beaScope, [conv("c2", msg(2, "stale-bea"))], () => true);
    await writeFile(join(dir, beaTemp), '{"version":1,"conversations":[]}', "utf8");
    await cache.wipeAll();
    expect(await cache.read(beaScope)).toBeNull();
    expect((await readdir(dir)).sort()).toEqual(["ext-link", "notes.txt"]);
    expect(await readFile(preciousFile, "utf8")).toBe("keep-me");

    // If the cache directory itself is a junction/symlink, refuse reconciliation and fail closed.
    const parent = await makeTempDir();
    const symlinkedRoot = join(parent, "direct-cache");
    await mkdir(externalDir, { recursive: true });
    await symlink(externalDir, symlinkedRoot, process.platform === "win32" ? "junction" : "dir");
    const badCache = createDirectCacheStore({ directory: () => symlinkedRoot });
    await expect(badCache.reconcileScope(null)).rejects.toThrow("not a real directory");
    expect(await readFile(preciousFile, "utf8")).toBe("keep-me");
  });
});
