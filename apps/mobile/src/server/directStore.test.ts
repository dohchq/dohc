import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCacheRows } from "./cacheRows";
import { createServerClient, type Fetch } from "./client";
import { createDirectStore, directShownThrough, mergeDirectPage } from "./directStore";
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
    const store = createDirectStore({ signIn });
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
      { workspaceId: "ws-1", memberId: "m-sam", name: "Sam", paletteSlot: 2, role: "member" },
    ]);
    store.stop();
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
});
