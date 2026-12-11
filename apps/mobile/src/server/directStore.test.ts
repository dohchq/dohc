import {
  directShownThrough,
  type DirectConversation,
  type DirectMessage,
} from "@dohc/security-contract/direct-messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stageMobileDirectAttachment } from "../direct/directAttachmentActions";
import { createCacheRows } from "./cacheRows";
import { createServerClient, shownProblem, type Fetch } from "./client";
import {
  createDirectStore,
  directDisplayBody,
  readRefreshedDirectWindow,
  sanitizeDirectAttachmentFilename,
  shouldReloadDirectHistory,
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
      { workspaceId: "ws-1", memberId: "m-sam", name: "Sam", paletteSlot: 2 },
    ]);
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

  it("keeps cached history live when a history read fails with HTTP 500, and reloads nothing on its own until a read recovers", async () => {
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

    // The list moves on to seq 2 while the history read fails.
    failHistory = true;
    await store.refresh();
    let caught: unknown;
    try {
      await store.readMessages("c-1");
    } catch (error) {
      caught = error;
    }
    const historyProblem = shownProblem(caught);
    expect(historyProblem).not.toBeNull();
    expect(store.state().live).toBe(true);
    expect(store.state().problem).toBeNull();
    expect((await store.cachedMessages("c-1"))?.messages).toEqual([msg1]);

    // The list is ahead of what is shown, so only the problem holds the reload back.
    const behind = {
      activeId: "c-1",
      directLive: store.state().live,
      needsReload: false,
      lastSeq: 2,
      shownThrough: 1,
      endSeq: 1,
    };
    expect(shouldReloadDirectHistory({ ...behind, historyProblem })).toBe(false);
    expect(shouldReloadDirectHistory({ ...behind, historyProblem: null })).toBe(true);

    // Try again reads once, and what it shows is caught up.
    const callsAfterFailure = historyCalls;
    failHistory = false;
    const recovered = await store.readMessages("c-1");
    expect(historyCalls).toBe(callsAfterFailure + 1);
    expect(recovered.messages).toEqual([msg1, msg2]);
    expect(
      shouldReloadDirectHistory({
        ...behind,
        historyProblem: null,
        shownThrough: directShownThrough(recovered.messages),
        endSeq: recovered.messages.at(-1)?.seq ?? 0,
      }),
    ).toBe(false);
    await cacheRows.flush();
    expect((await store.cachedMessages("c-1"))?.messages).toEqual([msg1, msg2]);
    store.stop();
  });

  it("refreshes already-loaded older pages on a revision bump, so an attachment deleted on an earlier page goes", async () => {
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
});
