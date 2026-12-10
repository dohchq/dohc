import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMobileDirectStagingController,
  handoffDirectAttachment,
  stageMobileDirectAttachment,
} from "../direct/directAttachmentActions";
import { presentDirectNotices } from "../notices/directNotices";
import { createCacheRows } from "./cacheRows";
import { createServerClient, ServerError, shownProblem, type Fetch } from "./client";
import {
  createDirectStore,
  directDisplayBody,
  directShownThrough,
  mergeDirectPage,
  readRefreshedDirectWindow,
  sanitizeDirectAttachmentFilename,
  shouldReloadDirectHistory,
  visibleDirectReadSeq,
} from "./directStore";
import { keptDisk } from "./testKeptDisk";
import { createReadCache, directCacheScope } from "./workspaceData";

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "https://relay.example";
const USER = "user-1";

function conversation(
  id: string,
  seq: number,
  body: string,
  unread = 1,
  blocked = false,
): DirectConversation {
  return {
    conversationId: id,
    person: { personId: "user-2", name: "Sam", blocked },
    last: {
      seq,
      messageId: `m-${seq}`,
      authorId: "user-2",
      authorName: "Sam",
      body,
      createdAtMs: 1_700_000_000_000 + seq * 1000,
    },
    unread,
  };
}

function makeSignIn(fetch: Fetch, currentRef = { current: true }) {
  const controller = new AbortController();
  return {
    origin: ORIGIN,
    userId: USER,
    isCurrent: () => currentRef.current,
    client: createServerClient({
      origin: ORIGIN,
      token: "phone-token",
      fetch,
      signal: controller.signal,
    }),
    end() {
      currentRef.current = false;
      controller.abort();
    },
  };
}

function okJson(body: unknown) {
  return Promise.resolve({ status: 200, json: async () => body });
}

describe("DirectStore", () => {
  it("restores offline cache as non-live, refreshes from server, survives workspace keep(), and wipes on sign-out", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const readCache = createReadCache(cacheRows);

    const calls: string[] = [];
    const c1 = conversation("c-1", 2, "See you soon", 1);
    const msg1: DirectMessage = {
      seq: 1,
      messageId: "m-1",
      authorId: USER,
      authorName: "Me",
      body: "Hey",
      createdAtMs: 1_700_000_001_000,
    };
    const msg2: DirectMessage = c1.last;

    let online = true;
    const fetch: Fetch = (url) => {
      calls.push(url);
      if (!online) return Promise.reject(new Error("offline"));
      if (url.endsWith("/sync/direct/conversations")) {
        return okJson({ revision: 3, conversations: [c1] });
      }
      if (url.includes("/sync/direct/conversations/c-1/messages")) {
        return okJson({ conversationId: "c-1", messages: [msg1, msg2], more: false });
      }
      return okJson({ revision: 3 });
    };

    const signIn = makeSignIn(fetch);
    const store = createDirectStore({ signIn, cache: cacheRows });
    await store.refresh();
    expect(store.state().live).toBe(true);
    expect(store.state().fromCache).toBe(false);
    expect(store.state().conversations).toEqual([c1]);

    const page = await store.readMessages("c-1");
    expect(page.messages).toHaveLength(2);
    await cacheRows.flush();
    store.stop();

    // Workspace list updates must keep the direct cache scope intact.
    readCache.savedList(signIn)?.listed([]);
    await cacheRows.flush();

    // Offline relaunch restores cached conversations (live: false, fromCache: true) and cached messages.
    online = false;
    const offlineSignIn = makeSignIn(fetch);
    const offlineStore = createDirectStore({
      signIn: offlineSignIn,
      cache: cacheRows,
      sleep: () => new Promise(() => undefined),
    });
    offlineStore.resume();
    await vi.waitFor(() => {
      expect(offlineStore.state().fromCache).toBe(true);
      expect(offlineStore.state().live).toBe(false);
      expect(offlineStore.state().conversations).toEqual([c1]);
    });
    expect(await offlineStore.cachedMessages("c-1")).toEqual({
      conversationId: "c-1",
      messages: [msg1, msg2],
      more: false,
    });
    offlineStore.stop();

    // Sign-out wipes cache.db completely, including the direct scope.
    readCache.clear();
    await cacheRows.flush();
    const afterSignOut = await cacheRows.readListings(directCacheScope(signIn));
    expect(afterSignOut.views).toEqual([]);
  });

  it("fences async reads and cache commits with SignIn.isCurrent()", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const currentRef = { current: true };
    let resolveList!: (value: { status: number; json(): Promise<unknown> }) => void;
    const fetch: Fetch = () =>
      new Promise((resolve) => {
        resolveList = resolve;
      });
    const signIn = makeSignIn(fetch, currentRef);
    const store = createDirectStore({ signIn, cache: cacheRows });
    const pending = store.refresh();

    // Sign out before the in-flight response lands.
    currentRef.current = false;
    resolveList({
      status: 200,
      json: async () => ({ revision: 1, conversations: [conversation("c-1", 1, "stale")] }),
    });
    await pending;
    await cacheRows.flush();

    expect(store.state().conversations).toEqual([]);
    expect(store.state().live).toBe(false);
    expect((await cacheRows.readListings(directCacheScope(signIn))).views).toEqual([]);
    store.stop();
  });

  it("follows /sync/direct/activity in foreground, pauses in background, and refreshes on revision bump", async () => {
    let revision = 1;
    let activityCalls = 0;
    let releaseActivity!: () => void;
    const fetch: Fetch = (url, init) => {
      if (url.endsWith("/sync/direct/conversations")) {
        return okJson({
          revision,
          conversations: [conversation("c-1", revision, `msg-${revision}`)],
        });
      }
      if (url.includes("/sync/direct/activity")) {
        activityCalls += 1;
        if (activityCalls === 1) {
          revision = 2;
          return okJson({ revision: 2 });
        }
        return new Promise((_resolve, reject) => {
          releaseActivity = () => reject(new Error("aborted"));
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return okJson({ ok: true });
    };
    const signIn = makeSignIn(fetch);
    const store = createDirectStore({
      signIn,
      activityWaitMs: 5000,
      sleep: () => Promise.resolve(),
    });
    store.resume();
    await vi.waitFor(() => {
      expect(store.state().conversations[0]?.last.body).toBe("msg-2");
    });
    expect(activityCalls).toBeGreaterThanOrEqual(2);
    store.pause();
    releaseActivity?.();
    store.stop();
  });

  it("reuses idempotent messageId on retry, marks read, blocks, and lists workspace members", async () => {
    const sentPayloads: Array<{ url: string; body: unknown }> = [];
    const fetch: Fetch = (url, init) => {
      const parsed = init.body ? JSON.parse(init.body) : undefined;
      sentPayloads.push({ url, body: parsed });
      if (url.endsWith("/sync/direct/conversations")) {
        return okJson({ revision: 1, conversations: [conversation("c-1", 1, "hi", 1)] });
      }
      if (url.endsWith("/sync/direct/send")) {
        return okJson({ conversationId: "c-new", seq: 1 });
      }
      if (url.endsWith("/sync/ws-1/members")) {
        return okJson({
          workspaceId: "ws-1",
          workspaceName: "Team",
          viewer: { memberId: "owner", role: "owner" },
          memberLevel: "comment",
          inviteLink: null,
          folderRules: null,
          groupRules: null,
          people: [
            {
              memberId: "owner",
              role: "owner",
              state: "active",
              name: "Me",
              paletteSlot: 0,
              email: null,
              invitedAtMs: null,
              joinedAtMs: 1,
              removedAtMs: null,
            },
            {
              memberId: "m-sam",
              role: "member",
              state: "active",
              name: "Sam",
              paletteSlot: 2,
              email: null,
              invitedAtMs: 1,
              joinedAtMs: 2,
              removedAtMs: null,
            },
            {
              memberId: "m-invited",
              role: "member",
              state: "invited",
              name: null,
              paletteSlot: 3,
              email: "a@b.test",
              invitedAtMs: 1,
              joinedAtMs: null,
              removedAtMs: null,
            },
          ],
        });
      }
      return okJson({ ok: true });
    };
    const signIn = makeSignIn(fetch);
    const store = createDirectStore({ signIn, writes: true });
    await store.refresh();

    // Idempotent messageId stays stable until sent() clears it.
    const id1 = store.messageIdFor("pick:ws-1:m-sam", "hello");
    expect(store.messageIdFor("pick:ws-1:m-sam", "hello")).toBe(id1);
    expect(store.messageIdFor("pick:ws-1:m-sam", "edited")).not.toBe(id1);
    const id2 = store.messageIdFor("pick:ws-1:m-sam", "edited");
    await store.sendMessage({
      person: { workspaceId: "ws-1", memberId: "m-sam" },
      messageId: id2,
      body: "edited",
    });
    store.sent("pick:ws-1:m-sam", id2);
    expect(store.messageIdFor("pick:ws-1:m-sam", "edited")).not.toBe(id2);

    // markRead clears unread optimistically and posts /read once per seq.
    store.markRead("c-1", 1);
    store.markRead("c-1", 1);
    expect(store.state().conversations[0]?.unread).toBe(0);
    expect(
      sentPayloads.filter((p) => p.url.endsWith("/sync/direct/conversations/c-1/read")),
    ).toHaveLength(1);

    // setBlocked updates person.blocked.
    await store.setBlocked("c-1", true);
    expect(store.state().conversations[0]?.person.blocked).toBe(true);

    // listWorkspaceMembers excludes self and non-active entries.
    const members = await store.listWorkspaceMembers("ws-1");
    expect(members).toEqual([
      { workspaceId: "ws-1", memberId: "m-sam", name: "Sam", paletteSlot: 2 },
    ]);
    store.stop();
  });

  it("marks DM state offline on failed list refresh and activity poll, clears live Notices while keeping cache readable, and refreshes on reconnect", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const c1 = conversation("c-1", 2, "Cached hello", 1);
    let online = true;
    let listCalls = 0;
    const sleepers: Array<() => void> = [];
    const activityPending: Array<() => void> = [];
    const fetch: Fetch = (url, init) => {
      if (!online) return Promise.reject(new Error("offline"));
      if (url.endsWith("/sync/direct/conversations")) {
        listCalls += 1;
        return okJson({ revision: 3, conversations: [c1] });
      }
      if (url.includes("/conversations/c-1/messages")) {
        return okJson({ conversationId: "c-1", messages: [c1.last], more: false });
      }
      return new Promise((_resolve, reject) => {
        activityPending.push(() => reject(new Error("offline")));
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };
    const signIn = makeSignIn(fetch);
    const store = createDirectStore({
      signIn,
      cache: cacheRows,
      sleep: (_ms, signal) =>
        new Promise((resolve, reject) => {
          sleepers.push(resolve);
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });

    await store.refresh();
    await store.readMessages("c-1");
    await cacheRows.flush();
    expect(store.state().live).toBe(true);
    expect(
      presentDirectNotices(USER, store.state().conversations, store.state().live, vi.fn()),
    ).toHaveLength(1);

    // Failed list refresh flips live -> false while keeping cached conversations and messages readable.
    online = false;
    await store.refresh();
    expect(store.state().live).toBe(false);
    expect(store.state().problem).toBe("offline");
    expect(store.state().conversations).toEqual([c1]);
    expect(
      presentDirectNotices(USER, store.state().conversations, store.state().live, vi.fn()),
    ).toEqual([]);
    expect((await store.cachedMessages("c-1"))?.messages).toEqual([c1.last]);

    // Reconnect restores live state even when revision is unchanged (3).
    online = true;
    await store.refresh();
    expect(store.state().live).toBe(true);
    expect(store.state().problem).toBeNull();

    // Failed activity poll also flips live -> false and triggers a full list refresh on reconnect.
    store.resume();
    await vi.waitFor(() => {
      expect(activityPending.length).toBeGreaterThan(0);
    });
    const callsBeforeDisconnect = listCalls;
    online = false;
    activityPending.pop()?.();
    await vi.waitFor(() => {
      expect(store.state().live).toBe(false);
      expect(store.state().problem).toBe("offline");
      expect(sleepers.length).toBeGreaterThan(0);
    });
    online = true;
    sleepers.pop()?.();
    await vi.waitFor(() => {
      expect(store.state().live).toBe(true);
      expect(store.state().problem).toBeNull();
      expect(listCalls).toBeGreaterThan(callsBeforeDisconnect);
    });
    store.stop();
  });

  it("prevents a slower older newest-page read from overwriting newer history in cache.db", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const resolvers: Array<(page: unknown) => void> = [];
    const fetch: Fetch = () =>
      new Promise((resolve) => {
        resolvers.push((body) => resolve({ status: 200, json: async () => body }));
      });
    const signIn = makeSignIn(fetch);
    const store = createDirectStore({ signIn, cache: cacheRows });

    const olderReq = store.readMessages("c-1");
    const newerReq = store.readMessages("c-1");
    expect(resolvers).toHaveLength(2);

    const newerPage = {
      conversationId: "c-1",
      messages: [conversation("c-1", 2, "newer").last],
      more: false,
    };
    const olderPage = {
      conversationId: "c-1",
      messages: [conversation("c-1", 1, "older").last],
      more: false,
    };
    // Resolve newer first, then older slower response second.
    resolvers[1]!(newerPage);
    await newerReq;
    resolvers[0]!(olderPage);
    await olderReq;
    await cacheRows.flush();

    expect(await store.cachedMessages("c-1")).toEqual(newerPage);
    store.stop();
  });

  it("refuses sendMessage and setBlocked without network calls when phone writes are disabled", async () => {
    const calls: string[] = [];
    const fetch: Fetch = (url) => {
      calls.push(url);
      return okJson({ ok: true });
    };
    const signIn = makeSignIn(fetch);
    const store = createDirectStore({ signIn, writes: false });

    await expect(
      store.sendMessage({ conversationId: "c-1", messageId: "m-1", body: "hi" }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ServerError && e.problem === "refused");
    await expect(store.setBlocked("c-1", true)).rejects.toSatisfy(
      (e: unknown) => e instanceof ServerError && e.problem === "refused",
    );
    expect(calls).toEqual([]);
    store.stop();
  });

  it("gates read marks on screen visibility and viewable messages", () => {
    const m = (seq: number): DirectMessage => ({
      seq,
      messageId: `m-${seq}`,
      authorId: "u-2",
      authorName: "Sam",
      body: `msg-${seq}`,
      createdAtMs: seq * 1000,
    });
    const msgs = [m(1), m(2), m(3)];
    // Never marks read when unfocused/backgrounded or before any item is viewable.
    expect(visibleDirectReadSeq(msgs, new Set(["m-3"]), false)).toBe(0);
    expect(visibleDirectReadSeq(msgs, new Set(), true)).toBe(0);
    // Marks only through the highest viewable message, leaving offscreen newer messages unread.
    expect(visibleDirectReadSeq(msgs, new Set(["m-1", "m-2"]), true)).toBe(2);
    expect(visibleDirectReadSeq(msgs, new Set(["m-3"]), true)).toBe(3);
    // Respects contiguous shown-through watermark across gaps.
    expect(visibleDirectReadSeq([m(1), m(2), m(4)], new Set(["m-4"]), true)).toBe(0);
    expect(visibleDirectReadSeq([m(1), m(2), m(4)], new Set(["m-2", "m-4"]), true)).toBe(2);
  });

  it("preserves earlier history and authoritative more flag when a send ack lands before initial history resolves", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    let resolveInitial!: (page: unknown) => void;
    const fetch: Fetch = () =>
      new Promise((resolve) => {
        resolveInitial = (body) => resolve({ status: 200, json: async () => body });
      });
    const signIn = makeSignIn(fetch);
    const store = createDirectStore({ signIn, cache: cacheRows, writes: true });

    // Start initial history load; before it resolves, record an acknowledged send at seq 3.
    const initialReq = store.readMessages("c-1");
    const msg = (seq: number, body: string): DirectMessage => ({
      seq,
      messageId: `m-${seq}`,
      authorId: seq === 3 ? USER : "user-2",
      authorName: seq === 3 ? null : "Sam",
      body,
      createdAtMs: 1_700_000_000_000 + seq * 1000,
    });
    store.recordSentMessage("c-1", msg(3, "sent during load"));
    await cacheRows.flush();

    // Delayed authoritative initial history [1, 2] with more: true arrives after the send ack.
    resolveInitial({
      conversationId: "c-1",
      messages: [msg(1, "first"), msg(2, "second")],
      more: true,
    });
    await initialReq;
    await cacheRows.flush();
    store.stop();

    // Offline reopen must see [1, 2, 3] with the authoritative more: true flag intact.
    const offlineStore = createDirectStore({ signIn: makeSignIn(fetch), cache: cacheRows });
    expect(await offlineStore.cachedMessages("c-1")).toEqual({
      conversationId: "c-1",
      messages: [msg(1, "first"), msg(2, "second"), msg(3, "sent during load")],
      more: true,
    });
    offlineStore.stop();
  });

  it("persists an acknowledged first send in cache.db even when a follow-up history read starts before cold cache lookup finishes and fails", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    let releaseReadView!: () => void;
    const delayedCache = {
      ...cacheRows,
      readView: (...args: Parameters<typeof cacheRows.readView>) =>
        new Promise<Awaited<ReturnType<typeof cacheRows.readView>>>((resolve) => {
          releaseReadView = () => void cacheRows.readView(...args).then(resolve);
        }),
    };
    const fetch: Fetch = () => Promise.resolve({ status: 500, json: async () => ({}) });
    const store = createDirectStore({
      signIn: makeSignIn(fetch),
      cache: delayedCache,
      writes: true,
    });
    const first: DirectMessage = {
      seq: 1,
      messageId: "m-first",
      authorId: USER,
      authorName: null,
      body: "hello new chat",
      createdAtMs: 1_700_000_001_000,
    };

    // Cold cache lookup starts on send ack; follow-up readMessages starts before it resolves and fails.
    store.recordSentMessage("c-new", first);
    await expect(store.readMessages("c-new")).rejects.toThrow();
    releaseReadView();
    await vi.waitFor(async () => {
      await cacheRows.flush();
      expect(
        (await cacheRows.readView(directCacheScope(makeSignIn(fetch)), "directMessages:c-new"))
          ?.value,
      ).toEqual({
        conversationId: "c-new",
        messages: [first],
        more: false,
      });
    });
    store.stop();
  });

  it("surfaces a retryable history problem over cached history on HTTP 500 without auto-retrying until Try again", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const msg1: DirectMessage = {
      seq: 1,
      messageId: "m-1",
      authorId: "user-2",
      authorName: "Sam",
      body: "cached message",
      createdAtMs: 1_700_000_001_000,
    };
    const msg2: DirectMessage = {
      seq: 2,
      messageId: "m-2",
      authorId: "user-2",
      authorName: "Sam",
      body: "newer message",
      createdAtMs: 1_700_000_002_000,
    };
    let failHistory = false;
    let historyCalls = 0;
    const fetch: Fetch = (url) => {
      if (url.endsWith("/sync/direct/conversations")) {
        return okJson({
          revision: 2,
          conversations: [conversation("c-1", failHistory ? 2 : 1, "newer message", 0)],
        });
      }
      historyCalls += 1;
      if (failHistory) return Promise.resolve({ status: 500, json: async () => ({}) });
      return okJson({
        conversationId: "c-1",
        messages: historyCalls === 1 ? [msg1] : [msg1, msg2],
        more: false,
      });
    };
    const store = createDirectStore({ signIn: makeSignIn(fetch), cache: cacheRows });
    await store.refresh();
    await store.readMessages("c-1");
    await cacheRows.flush();

    // Cached history [msg1] is visible, list preview advances to seq 2, and history read fails with 500.
    failHistory = true;
    await store.refresh();
    expect(store.state().live).toBe(true);
    expect(store.state().problem).toBeNull();
    expect((await store.cachedMessages("c-1"))?.messages).toEqual([msg1]);

    let caught: unknown;
    try {
      await store.readMessages("c-1");
    } catch (error) {
      caught = error;
    }
    const historyProblem = shownProblem(caught);
    expect(historyProblem).not.toBeNull();
    // directState stays live with null problem, so activeProblem falls back to historyProblem (<ProblemLine> + Try again).
    expect(store.state().live).toBe(true);
    expect(store.state().problem ?? historyProblem).toBe(historyProblem);
    // Automatic reload stays paused while historyProblem is set (even though lastSeq 2 > shownThrough 1).
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: store.state().live,
        needsReload: false,
        historyProblem,
        lastSeq: 2,
        shownThrough: 1,
        endSeq: 1,
      }),
    ).toBe(false);
    const callsAfterFailure = historyCalls;

    // Explicit Try again stays guarded by historyProblem while in flight (no overlapping second load),
    // and once it succeeds both historyProblem clears and shownThrough advances together.
    failHistory = false;
    const retryPromise = store.readMessages("c-1");
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: store.state().live,
        needsReload: false,
        historyProblem,
        lastSeq: 2,
        shownThrough: 1,
        endSeq: 1,
      }),
    ).toBe(false);
    const recovered = await retryPromise;
    expect(historyCalls).toBe(callsAfterFailure + 1);
    expect(recovered.messages).toEqual([msg1, msg2]);
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: store.state().live,
        needsReload: false,
        historyProblem: null,
        lastSeq: 2,
        shownThrough: directShownThrough(recovered.messages),
        endSeq: recovered.messages.at(-1)?.seq ?? 0,
      }),
    ).toBe(false);
    await cacheRows.flush();
    expect((await store.cachedMessages("c-1"))?.messages).toEqual([msg1, msg2]);
    store.stop();
  });

  it("reloads cached conversation history on reconnect even when the sequence is unchanged", () => {
    // Offline: never reload while disconnected.
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: false,
        needsReload: true,
        lastSeq: 5,
        shownThrough: 4,
        endSeq: 4,
      }),
    ).toBe(false);
    // Reconnected with unchanged sequence (lastSeq === shownThrough === 4), needsReload triggers reload.
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: true,
        needsReload: true,
        lastSeq: 4,
        shownThrough: 4,
        endSeq: 4,
      }),
    ).toBe(true);
    // Already live and caught up: no redundant reload.
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: true,
        needsReload: false,
        lastSeq: 4,
        shownThrough: 4,
        endSeq: 4,
      }),
    ).toBe(false);
    // Live list preview ahead of shown history: triggers reload.
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: true,
        needsReload: false,
        lastSeq: 5,
        shownThrough: 4,
        endSeq: 4,
      }),
    ).toBe(true);
  });

  it("merges pages cleanly and computes unbroken shown-through watermark", () => {
    const m = (seq: number): DirectMessage => ({
      seq,
      messageId: `m-${seq}`,
      authorId: "u",
      authorName: "U",
      body: `b-${seq}`,
      createdAtMs: seq * 1000,
    });
    expect(directShownThrough([m(1), m(2), m(4)])).toBe(2);
    expect(
      mergeDirectPage([m(1), m(2)], { messages: [m(2), m(3)] }, true).map((x) => x.seq),
    ).toEqual([1, 2, 3]);
    // Gap wider than contiguous run replaces on newest page.
    expect(
      mergeDirectPage([m(1), m(2)], { messages: [m(5), m(6)] }, true).map((x) => x.seq),
    ).toEqual([5, 6]);
  });

  it("backs off failed read marks instead of looping when /read fails and /conversations succeeds", async () => {
    let clock = 10_000;
    let readPosts = 0;
    let listGets = 0;
    let failRead = true;
    const fetch: Fetch = (url, init) => {
      if (url.endsWith("/sync/direct/conversations")) {
        listGets += 1;
        return okJson({
          revision: 1,
          conversations: [conversation("c-1", 5, "unread", 1)],
        });
      }
      if (url.endsWith("/read") && init?.method === "POST") {
        readPosts += 1;
        return failRead
          ? Promise.resolve({ status: 500, json: async () => ({}) })
          : okJson({ ok: true });
      }
      return Promise.resolve({ status: 404, json: async () => ({}) });
    };
    const store = createDirectStore({
      signIn: makeSignIn(fetch),
      now: () => clock,
    });
    await store.refresh();
    expect(store.state().conversations[0]?.unread).toBe(1);

    // Simulate screen effect re-invoking markRead whenever conversation refreshes with unread > 0.
    const unsubscribe = store.subscribe(() => {
      const conv = store.state().conversations[0];
      if (conv && conv.unread > 0) store.markRead("c-1", 5);
    });
    store.markRead("c-1", 5);
    await vi.waitFor(() => expect(listGets).toBe(2));
    // Backoff stops an immediate second POST /read even though unread was restored to 1.
    expect(readPosts).toBe(1);
    store.markRead("c-1", 5);
    expect(readPosts).toBe(1);

    // Once backoff expires and /read recovers, the next markRead succeeds cleanly.
    clock += 1_500;
    failRead = false;
    store.markRead("c-1", 5);
    await vi.waitFor(() => expect(readPosts).toBe(2));
    expect(store.state().conversations[0]?.unread).toBe(0);
    unsubscribe();
    store.stop();
  });

  it("restores the in-memory sent message tail before a delayed disk cache flush completes", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const msg1: DirectMessage = {
      seq: 1,
      messageId: "m-1",
      authorId: "user-2",
      authorName: "Sam",
      body: "older",
      createdAtMs: 1_700_000_001_000,
    };
    const msg2: DirectMessage = {
      seq: 2,
      messageId: "m-2",
      authorId: USER,
      authorName: null,
      body: "just sent",
      createdAtMs: 1_700_000_002_000,
    };
    const fetch: Fetch = () => okJson({ conversationId: "c-1", messages: [msg1], more: false });
    const store = createDirectStore({
      signIn: makeSignIn(fetch),
      cache: cacheRows,
      writes: true,
    });
    await store.readMessages("c-1");
    await cacheRows.flush();

    // Send updates cachedTail immediately, before cacheRows flushes to disk.
    store.recordSentMessage("c-1", msg2);
    expect(await store.cachedMessages("c-1")).toEqual({
      conversationId: "c-1",
      messages: [msg1, msg2],
      more: false,
    });
    store.stop();
  });

  it("tracks list failure counts monotonically for failure notices across retries and recovery", async () => {
    let fail = true;
    const fetch: Fetch = () =>
      fail
        ? Promise.resolve({ status: 500, json: async () => ({}) })
        : okJson({ revision: 1, conversations: [] });
    const store = createDirectStore({ signIn: makeSignIn(fetch) });

    await store.refresh();
    expect(store.state().problem).toBe("server-busy");
    expect(store.state().failures).toBe(1);

    // Explicit refresh increments failures again if still failing.
    await store.refresh();
    expect(store.state().failures).toBe(2);

    // Recovery clears problem while keeping failures monotonic.
    fail = false;
    await store.refresh();
    expect(store.state().problem).toBeNull();
    expect(store.state().failures).toBe(2);

    // A later failure advances failures past the previous count.
    fail = true;
    await store.refresh();
    expect(store.state().problem).toBe("server-busy");
    expect(store.state().failures).toBe(3);
    store.stop();
  });

  it("uploads, deletes staged, sends via send-attached with attachment-keyed messageIdFor, downloads, deletes, and caches attachments", async () => {
    const disk = keptDisk();
    const cacheRows = createCacheRows(disk.cache.launch());
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const attachment = {
      attachmentId: "att_1",
      filename: "photo.png",
      mimeType: "image/png",
      byteLength: pngBytes.byteLength,
      sha256: "a".repeat(64),
      previewable: true,
    };
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetch: Fetch = (url, init) => {
      seen.push({
        method: init.method,
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      if (url.endsWith("/sync/direct/attachments") && init.method === "POST")
        return okJson(attachment);
      if (url.endsWith("/sync/direct/attachments/att_1") && init.method === "DELETE")
        return okJson({ ok: true });
      if (url.endsWith("/sync/direct/send-attached") && init.method === "POST")
        return okJson({ conversationId: "c-1", seq: 2 });
      if (url.endsWith("/sync/direct/conversations/c-1/attachments/att_1") && init.method === "GET")
        return Promise.resolve({
          status: 200,
          json: async () => ({}),
          arrayBuffer: async () => pngBytes.buffer,
        });
      if (
        url.endsWith("/sync/direct/conversations/c-1/attachments/att_1") &&
        init.method === "DELETE"
      )
        return okJson({ ok: true });
      if (url.endsWith("/sync/direct/conversations"))
        return okJson({ revision: 2, conversations: [] });
      if (url.includes("/sync/direct/conversations/c-1/messages"))
        return okJson({
          conversationId: "c-1",
          messages: [
            {
              seq: 2,
              messageId: "m-2",
              authorId: USER,
              authorName: null,
              body: "Photo: photo.png",
              createdAtMs: 2000,
              attachments: [attachment],
            },
          ],
          more: false,
        });
      return okJson({ ok: true });
    };

    const store = createDirectStore({
      signIn: makeSignIn(fetch),
      cache: cacheRows,
      writes: true,
    });

    // DM-safe filename sanitizer allows .md/.pdf/.txt/images and strips paths/control chars.
    expect(sanitizeDirectAttachmentFilename("folder/notes.md")).toBe("notes.md");
    expect(sanitizeDirectAttachmentFilename("report.pdf")).toBe("report.pdf");
    expect(sanitizeDirectAttachmentFilename("a\u202eb.txt")).toBe("ab.txt");
    expect(sanitizeDirectAttachmentFilename("..")).toBeNull();
    expect(sanitizeDirectAttachmentFilename("   ")).toBeNull();

    // Suppress duplicate fallback summary body.
    expect(directDisplayBody({ body: "Photo: photo.png", attachments: [attachment] })).toBe("");
    expect(directDisplayBody({ body: "Caption", attachments: [attachment] })).toBe("Caption");

    // messageIdFor keys on ordered attachmentIds alongside body.
    const idA = store.messageIdFor("c-1", "", ["att_1", "att_2"]);
    expect(store.messageIdFor("c-1", "", ["att_1", "att_2"])).toBe(idA);
    expect(store.messageIdFor("c-1", "", ["att_2", "att_1"])).not.toBe(idA);

    // Upload + staged delete + send-attached + download + cache + delete.
    const uploaded = await store.uploadAttachment({
      filename: "photo.png",
      mimeType: "image/png",
      bytes: pngBytes,
    });
    expect(uploaded).toEqual(attachment);
    await store.deleteStagedAttachment("att_1");
    const sent = await store.sendMessage({
      conversationId: "c-1",
      messageId: idA,
      body: "",
      attachmentIds: ["att_1"],
    });
    expect(sent).toEqual({ conversationId: "c-1", seq: 2 });
    expect(seen.find((r) => r.url.endsWith("/sync/direct/send-attached"))?.body).toEqual({
      conversationId: "c-1",
      messageId: idA,
      body: "",
      attachmentIds: ["att_1"],
    });

    const bytes = await store.downloadAttachment("c-1", "att_1");
    expect(bytes).toEqual(pngBytes);

    await store.readMessages("c-1");
    await cacheRows.flush();
    expect((await store.cachedMessages("c-1"))?.messages[0]?.attachments).toEqual([attachment]);

    await store.deleteAttachment("c-1", "att_1");
    expect((await store.cachedMessages("c-1"))?.messages[0]?.attachments).toBeUndefined();
    expect((await store.cachedMessages("c-1"))?.messages[0]?.body).toBe("Attachment removed");

    // Revision bump triggers reload even when seq did not advance.
    expect(
      shouldReloadDirectHistory({
        activeId: "c-1",
        directLive: true,
        needsReload: false,
        lastSeq: 2,
        shownThrough: 2,
        endSeq: 2,
        listRevision: 3,
        loadedRevision: 2,
      }),
    ).toBe(true);
    store.stop();
  });

  it("refreshes already-loaded older pages on revision bump so deleted attachments in earlier pages update", async () => {
    const pagesRead: Array<number | undefined> = [];
    const refreshed = await readRefreshedDirectWindow(
      async (before) => {
        pagesRead.push(before);
        if (before === undefined) {
          return {
            conversationId: "c-1",
            messages: [
              {
                seq: 2,
                messageId: "m-2",
                authorId: USER,
                authorName: null,
                body: "Newest",
                createdAtMs: 2000,
              },
            ],
            more: true,
          };
        }
        return {
          conversationId: "c-1",
          messages: [
            {
              seq: 1,
              messageId: "m-1",
              authorId: "user-2",
              authorName: "Sam",
              body: "Attachment removed",
              createdAtMs: 1000,
            },
          ],
          more: false,
        };
      },
      1,
      () => true,
    );
    expect(pagesRead).toEqual([undefined, 2]);
    expect(refreshed?.messages.map((m) => [m.seq, m.body])).toEqual([
      [1, "Attachment removed"],
      [2, "Newest"],
    ]);
  });

  it("isolates in-flight mobile uploads across conversation switches and deletes orphaned staged uploads", async () => {
    let activeConversation = "alice";
    let releaseUpload!: () => void;
    const stagedInActive: string[] = [];
    const deleted: string[] = [];
    const errors: unknown[] = [];

    const pending = stageMobileDirectAttachment({
      upload: () =>
        new Promise((resolve) => {
          releaseUpload = () =>
            resolve({
              attachmentId: "att_alice",
              filename: "secret.pdf",
              mimeType: "application/pdf",
              byteLength: 10,
              sha256: "a".repeat(64),
              previewable: false,
            });
        }),
      deleteStaged: async (id) => {
        deleted.push(id);
      },
      isCurrent: () => activeConversation === "alice",
      onStaged: (att) => stagedInActive.push(att.attachmentId),
      onError: (err) => errors.push(err),
    });

    // Switch to Bob before Alice's upload resolves.
    activeConversation = "bob";
    releaseUpload();
    expect(await pending).toBe(false);
    expect(stagedInActive).toEqual([]);
    expect(deleted).toEqual(["att_alice"]);
    expect(errors).toEqual([]);

    // Stale upload error after switching is also ignored.
    const failedStale = await stageMobileDirectAttachment({
      upload: async () => {
        activeConversation = "charlie";
        throw new Error("network dropped");
      },
      deleteStaged: async () => undefined,
      isCurrent: () => activeConversation === "bob",
      onStaged: () => stagedInActive.push("never"),
      onError: (err) => errors.push(err),
    });
    expect(failedStale).toBe(false);
    expect(errors).toEqual([]);
  });

  it("cleans up cached attachment immediately on iOS and on throw, while retaining Android cleanup until unmount", async () => {
    const bytes = new Uint8Array([1, 2, 3]);

    // iOS: deletes immediately after Share.share resolves.
    const iosRemoved = vi.fn();
    const iosShare = vi.fn(async () => ({ action: "sharedAction" }));
    await handoffDirectAttachment({
      platform: "ios",
      filename: "doc.pdf",
      bytes,
      writeCached: async () => ({
        uri: "file:///tmp/doc.pdf",
        file: { preview: vi.fn() },
        remove: iosRemoved,
      }),
      shareIos: iosShare,
      retainAndroidCleanup: vi.fn(),
    });
    expect(iosShare).toHaveBeenCalledWith({ url: "file:///tmp/doc.pdf", title: "doc.pdf" });
    expect(iosRemoved).toHaveBeenCalledTimes(1);

    // Android: keeps cached file alive after preview() returns, and hands cleanup to unmount list.
    const androidRemoved = vi.fn();
    const androidPreview = vi.fn(async () => undefined);
    const retained: Array<() => void> = [];
    await handoffDirectAttachment({
      platform: "android",
      filename: "doc.pdf",
      bytes,
      writeCached: async () => ({
        uri: "file:///tmp/doc.pdf",
        file: { preview: androidPreview },
        remove: androidRemoved,
      }),
      shareIos: vi.fn(),
      retainAndroidCleanup: (remove) => retained.push(remove),
    });
    expect(androidPreview).toHaveBeenCalledTimes(1);
    expect(androidRemoved).not.toHaveBeenCalled();
    expect(retained).toHaveLength(1);
    retained[0]!();
    expect(androidRemoved).toHaveBeenCalledTimes(1);

    // Android throw: deletes immediately before rethrowing and does not retain cleanup.
    const failRemoved = vi.fn();
    const retainOnFail = vi.fn();
    await expect(
      handoffDirectAttachment({
        platform: "android",
        filename: "doc.pdf",
        bytes,
        writeCached: async () => ({
          uri: "file:///tmp/doc.pdf",
          file: {
            preview: vi.fn(async () => {
              throw new Error("no viewer");
            }),
          },
          remove: failRemoved,
        }),
        shareIos: vi.fn(),
        retainAndroidCleanup: retainOnFail,
      }),
    ).rejects.toThrow("no viewer");
    expect(failRemoved).toHaveBeenCalledTimes(1);
    expect(retainOnFail).not.toHaveBeenCalled();
  });

  it("uses directMessagePreview in mobile direct notices when last message body is empty with attachments", () => {
    const conv = conversation("c-att", 3, "", 1);
    conv.last.attachments = [
      {
        attachmentId: "att_p",
        filename: "sunset.png",
        mimeType: "image/png",
        byteLength: 42,
        sha256: "a".repeat(64),
        previewable: true,
      },
    ];
    const rows = presentDirectNotices(USER, [conv], true, () => undefined);
    expect(rows[0]?.body).toBe("Photo: sunset.png");
  });

  it("releases abandoned completed staged uploads on switch/unmount without deleting IDs owned by an in-flight send", async () => {
    const deleted: string[] = [];
    const deleteStaged = async (id: string) => {
      deleted.push(id);
    };
    const makeAtt = (id: string) => ({
      attachmentId: id,
      filename: `${id}.txt`,
      mimeType: "text/plain",
      byteLength: 4,
      sha256: "c".repeat(64),
      previewable: false,
    });

    // (a) Switching away or unmounting with completed unsent uploads deletes them on the relay.
    const staging = createMobileDirectStagingController();
    staging.add(makeAtt("att_unsent_1"));
    staging.add(makeAtt("att_unsent_2"));
    expect(staging.list()).toHaveLength(2);
    const genBefore = staging.generation();
    expect(staging.discardAbandoned(deleteStaged)).toEqual([]);
    expect(staging.generation()).toBeGreaterThan(genBefore);
    expect(deleted).toEqual(["att_unsent_1", "att_unsent_2"]);

    // (b) Switching/unmounting while a send is in flight protects in-flight IDs; commit never deletes them.
    deleted.length = 0;
    staging.add(makeAtt("att_sending"));
    const finishCommit = staging.beginSend(["att_sending"]);
    expect(staging.discardAbandoned(deleteStaged)).toEqual([]);
    expect(deleted).toEqual([]);
    finishCommit({ committed: true, deleteStaged });
    expect(deleted).toEqual([]);

    // (c) Definitive failure AFTER switching/unmounting cleans up the abandoned send's IDs.
    staging.add(makeAtt("att_failed_after_leave"));
    const finishDefinitive = staging.beginSend(["att_failed_after_leave"]);
    staging.discardAbandoned(deleteStaged);
    expect(deleted).toEqual([]);
    finishDefinitive({ committed: false, definitiveFailure: true, deleteStaged });
    expect(deleted).toEqual(["att_failed_after_leave"]);

    // (d) Failure while still on the same composer keeps the staged attachment for retry.
    deleted.length = 0;
    staging.add(makeAtt("att_retry"));
    const finishRetry = staging.beginSend(["att_retry"]);
    expect(
      finishRetry({ committed: false, definitiveFailure: false, deleteStaged }).map(
        (a) => a.attachmentId,
      ),
    ).toEqual(["att_retry"]);
    expect(deleted).toEqual([]);
    // Leaving afterwards without retrying cleans it up.
    staging.discardAbandoned(deleteStaged);
    expect(deleted).toEqual(["att_retry"]);
  });

  it("sends If-None-Match on /sync/direct/conversations, keeps state on 304, updates on 200, and clears ETag on error or local patch", async () => {
    const seenIfNoneMatch: Array<string | undefined> = [];
    const c1 = conversation("c-1", 1, "first", 1);
    const c2 = conversation("c-1", 2, "second", 1);
    let step = 0;
    const fetch: Fetch = (url, init) => {
      if (url.endsWith("/sync/direct/conversations")) {
        seenIfNoneMatch.push(init.headers["if-none-match"]);
        step += 1;
        if (step === 1) {
          return Promise.resolve({
            status: 200,
            headers: new Headers({ etag: '"d1"' }),
            json: async () => ({ revision: 1, conversations: [c1] }),
          });
        }
        if (step === 2) {
          return Promise.resolve({
            status: 304,
            headers: new Headers({ etag: '"d1"' }),
            json: async () => undefined,
          });
        }
        if (step === 3) {
          return Promise.resolve({
            status: 200,
            headers: new Headers({ etag: '"d2"' }),
            json: async () => ({ revision: 2, conversations: [c2] }),
          });
        }
        if (step === 4) {
          return Promise.reject(new TypeError("offline"));
        }
        return Promise.resolve({
          status: 200,
          headers: new Headers({ etag: '"d3"' }),
          json: async () => ({ revision: 2, conversations: [c2] }),
        });
      }
      if (url.endsWith("/sync/direct/conversations/c-1/read")) {
        return Promise.reject(new TypeError("offline"));
      }
      return okJson({ ok: true });
    };
    const store = createDirectStore({ signIn: makeSignIn(fetch) });
    await store.refresh();
    expect(store.state().conversations).toEqual([c1]);
    expect(seenIfNoneMatch).toEqual([undefined]);

    // Second refresh sends If-None-Match and keeps existing conversations on 304.
    await store.refresh();
    expect(seenIfNoneMatch).toEqual([undefined, '"d1"']);
    expect(store.state().conversations).toEqual([c1]);
    expect(store.state().live).toBe(true);

    // Server change returns 200 with new ETag and updates state.
    await store.refresh();
    expect(seenIfNoneMatch).toEqual([undefined, '"d1"', '"d1"']);
    expect(store.state().conversations).toEqual([c2]);

    // Network error clears cached ETag so the next refresh does not send If-None-Match.
    await store.refresh();
    expect(store.state().live).toBe(false);
    await store.refresh();
    expect(seenIfNoneMatch).toEqual([undefined, '"d1"', '"d1"', '"d2"', undefined]);

    // Failed optimistic markRead clears ETag before rollback fetch so 304 cannot lock in unread=0.
    store.markRead("c-1", 2);
    await vi.waitFor(() => expect(seenIfNoneMatch).toHaveLength(6));
    expect(seenIfNoneMatch.at(-1)).toBeUndefined();
    expect(store.state().conversations[0]?.unread).toBe(1);
    store.stop();
  });

  it("does not restore a stale ETag when markRead patches mid-flight before a 304 and POST /read then fails", async () => {
    const c1 = conversation("c-1", 3, "unread", 3);
    const seenIfNoneMatch: Array<string | undefined> = [];
    let resolveInFlightGet!: (value: Awaited<ReturnType<Fetch>>) => void;
    let rejectRead!: (error: unknown) => void;
    let getCount = 0;

    const fetch: Fetch = (url, init) => {
      if (url.endsWith("/sync/direct/conversations")) {
        seenIfNoneMatch.push(init.headers["if-none-match"]);
        getCount += 1;
        if (getCount === 1) {
          return Promise.resolve({
            status: 200,
            headers: new Headers({ etag: '"e1"' }),
            json: async () => ({ revision: 1, conversations: [c1] }),
          });
        }
        if (getCount === 2) {
          return new Promise((resolve) => {
            resolveInFlightGet = resolve;
          });
        }
        if (init.headers["if-none-match"] === '"e1"') {
          return Promise.resolve({
            status: 304,
            headers: new Headers({ etag: '"e1"' }),
            json: async () => undefined,
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Headers({ etag: '"e1"' }),
          json: async () => ({ revision: 1, conversations: [c1] }),
        });
      }
      if (url.endsWith("/sync/direct/conversations/c-1/read")) {
        return new Promise((_resolve, reject) => {
          rejectRead = reject;
        });
      }
      return okJson({ ok: true });
    };

    const store = createDirectStore({ signIn: makeSignIn(fetch) });
    await store.refresh();
    expect(store.state().conversations[0]?.unread).toBe(3);

    const inFlight = store.refresh();
    await vi.waitFor(() => expect(getCount).toBe(2));
    expect(seenIfNoneMatch[1]).toBe('"e1"');

    // markRead runs mid-flight: patches unread to 0, clears listEtag, and starts POST /read.
    store.markRead("c-1", 3);
    expect(store.state().conversations[0]?.unread).toBe(0);

    // Earlier conditional GET returns 304 before POST /read rejects.
    resolveInFlightGet({
      status: 304,
      headers: new Headers({ etag: '"e1"' }),
      json: async () => undefined,
    });
    await inFlight;

    // POST /read fails: rollback fetchList must NOT send If-None-Match: "e1" and must restore unread: 3.
    const countBeforeRollback = getCount;
    rejectRead(new TypeError("offline"));
    await vi.waitFor(() => expect(getCount).toBeGreaterThan(countBeforeRollback));
    expect(seenIfNoneMatch.at(-1)).toBeUndefined();
    await vi.waitFor(() => expect(store.state().conversations[0]?.unread).toBe(3));
    store.stop();
  });
});
