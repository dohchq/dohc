import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccount, type StoredSignIn } from "./account";
import { createCacheRows, type SavedView } from "./cacheRows";
import { createServerClient } from "./client";
import { keptDisk } from "./testKeptDisk";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";
import {
  cacheScope,
  createReadCache,
  createWorkspaceData,
  FEED_FAILURES_SHOWN,
  FEED_RETRY_MS,
  PREFETCH_MAX,
  views,
  type ReadCache,
} from "./workspaceData";
import { checkCollections, COLLECTIONS_RECHECK_MS } from "../home/homeModel";
import { PREFETCH_AT_ONCE } from "./readLane";
import { FEED_HOLD_MS } from "./workspaceReads";

type Server = ReturnType<typeof testServer>;

it("restores only the stream whose Group id was checked for this view", () => {
  const { codec } = views.stream("channel-2");
  const stream = {
    kind: "stream",
    name: "Planning",
    groupKind: "group",
    items: [],
    readPosition: null,
  };
  expect(codec.safeParse(stream).success).toBe(false);
  expect(codec.safeParse({ ...stream, groupId: "channel-1" }).success).toBe(false);
  expect(codec.safeParse({ ...stream, groupId: "channel-2" }).success).toBe(true);
});

const ops = (result: unknown, cursor: string): Answer => ({
  status: 200,
  body: { ok: true, result, cursor },
});
const files = (...paths: [string, string][]) => ({
  ok: true,
  files: paths.map(([path, objectId]) => ({ path, objectId, contentKind: "text", byteLength: 1 })),
  folders: [],
});
const groups = (...entries: [string, string[]][]) => ({
  ok: true,
  groups: entries.map(([id, threads]) => ({
    id,
    name: id,
    slug: id,
    kind: "group",
    threadCount: threads.length,
    threads: threads.map((thread) => ({
      id: thread,
      title: "",
      messageCount: 1,
      unreadCount: 0,
      updatedAtMs: 1,
    })),
  })),
});
const message = (id: string, threadId: string, body: string) => ({
  id,
  threadId,
  authorKind: "human",
  authorDisplayName: "Maya Chen",
  body,
  createdAtMs: 1,
  attachments: [],
  needsDecision: false,
});
const thread = (id: string, body: string) => ({
  ok: true,
  thread: { id, title: "Plans", createdAtMs: 1, updatedAtMs: 1 },
  dispatch: { paused: null, lastRun: null },
  messages: [message("message-1", id, body)],
  projection: { path: "p", readOnly: true, text: "" },
});
const feedPath = (workspaceId: string, since: string) =>
  `/sync/${workspaceId}/ops/changes?since=${since}&hold=${FEED_HOLD_MS}`;
const feed = (answer: object): Answer => ({ status: 200, body: { ok: true, ...answer } });
const NOT_FOUND: Answer = {
  status: 404,
  body: { ok: false, error: "not found", code: "not_found" },
};
const held = () => new Promise<Answer>(() => {});

/** Lets every answer already given reach the store: no timer, only the macrotask after the answers' callbacks. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const count = (server: Server, path: string) =>
  server.calls.filter((call) => call.path === path).length;

function signInTo(server: Server) {
  return {
    client: createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: new AbortController().signal,
    }),
    isCurrent: () => true,
    origin: server.origin,
    userId: "u-1",
  };
}

function open(
  server: Server,
  workspaceId = "ws-a",
  cache: ReadCache = createReadCache(),
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
) {
  const data = createWorkspaceData({
    signIn: signInTo(server),
    workspaceId,
    cache,
    ...(sleep ? { sleep } : {}),
  });
  data.resume();
  return { data, cache };
}

describe("a workspace's reads", () => {
  it("never let a slow read for one workspace land after a switch to another", async () => {
    const server = testServer();
    const cache = createReadCache();
    const slow = deferred<Answer>();
    server.on("POST", "/sync/ws-a/ops/listFiles", () => slow.promise);
    server.on("POST", "/sync/ws-b/ops/listFiles", ops(files(["b.md", "object-b"]), "0.1.1"));
    server.on("GET", feedPath("ws-b", "0.1.1"), held);
    const { data: a } = open(server, "ws-a", cache);
    const paintedA = vi.fn();
    a.subscribe(views.files, paintedA);
    await vi.waitFor(() => expect(count(server, "/sync/ws-a/ops/listFiles")).toBe(1));

    a.stop();
    const { data: b } = open(server, "ws-b", cache);
    b.subscribe(views.files, () => {});
    await vi.waitFor(() =>
      expect(b.state(views.files).value).toEqual([
        { path: "b.md", objectId: "object-b", page: true },
      ]),
    );
    paintedA.mockClear();
    slow.resolve(ops(files(["a.md", "object-a"]), "0.9.9"));
    await settled();

    expect(
      server.calls.find((call) => call.path === "/sync/ws-a/ops/listFiles")?.signal.aborted,
    ).toBe(true);
    expect(paintedA).not.toHaveBeenCalled();
    expect(a.state(views.files).value).toBeNull();
    expect(cache.get(cacheScope(signInTo(server), "ws-a"), "files")).toBeUndefined();
    expect(server.paths().some((path) => path.startsWith("GET /sync/ws-a/"))).toBe(false);
  });
});

describe("what a read answers", () => {
  it("keeps a gone page's last text in its own workspace's store, never another's", async () => {
    const server = testServer();
    const cache = createReadCache();
    const gone = ops(
      { ok: false, reason: "dohc: No document at a.md.", refusal: "missing" },
      "0.1.1",
    );
    server.on(
      "POST",
      "/sync/ws-a/ops/documentRead",
      ops({ ok: true, path: "a.md", markdown: "Text from A" }, "0.1.1"),
      gone,
    );
    server.on("POST", "/sync/ws-b/ops/documentRead", gone);
    for (const workspaceId of ["ws-a", "ws-b"])
      server.on("GET", feedPath(workspaceId, "0.1.1"), held);
    const a = open(server, "ws-a", cache).data;
    a.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(a.state(views.page("a.md")).value).toMatchObject({ kind: "page" }),
    );
    a.retry(views.page("a.md"));
    await vi.waitFor(() =>
      expect(a.state(views.page("a.md")).value).toEqual({ kind: "missing", last: "Text from A" }),
    );

    a.stop();
    const b = open(server, "ws-b", cache).data;
    b.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() => expect(b.state(views.page("a.md")).value).toEqual({ kind: "missing" }));
    expect(JSON.stringify(cache.entries(cacheScope(signInTo(server), "ws-b")))).not.toContain(
      "Text from A",
    );
  });

  it("ignores a superseded read's 404: a newer read has landed, and the store stays as it is", async () => {
    const server = testServer();
    const old = deferred<Answer>();
    server.on(
      "POST",
      "/sync/ws-a/ops/listFiles",
      ops(files(), "0.5.2"),
      () => old.promise,
      ops(files(["a.md", "object-a"]), "0.7.2"),
    );
    const second = deferred<Answer>();
    server.on(
      "GET",
      feedPath("ws-a", "0.5.2"),
      feed({ cursor: "0.6.2", changed: { files: ["object-a"] } }),
    );
    server.on("GET", feedPath("ws-a", "0.6.2"), () => second.promise);
    server.on("GET", feedPath("ws-a", "0.7.2"), held);
    const onGone = vi.fn();
    const cache = createReadCache();
    const data = createWorkspaceData({
      signIn: signInTo(server),
      workspaceId: "ws-a",
      cache,
      onGone,
    });
    data.resume();
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, "/sync/ws-a/ops/listFiles")).toBe(2));
    second.resolve(feed({ cursor: "0.7.2", changed: { files: ["object-a"] } }));
    void data.refresh(views.files);
    await vi.waitFor(() => expect(data.state(views.files).value).toHaveLength(1));
    old.resolve(NOT_FOUND);
    await settled();
    expect(onGone).not.toHaveBeenCalled();
    expect(data.state(views.files)).toMatchObject({ problem: null, value: [{ path: "a.md" }] });
    expect(cache.entries(cacheScope(signInTo(server), "ws-a"))).toHaveLength(1);
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.7.2"))).toBe(1));
  });

  it("drops everything of a workspace the server answers 404 for, and stops", async () => {
    const server = testServer();
    const cache = createReadCache();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(["a.md", "object-a"]), "0.5.2"));
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    server.on("POST", "/sync/ws-a/ops/documentRead", NOT_FOUND);
    const onGone = vi.fn();
    const data = createWorkspaceData({
      signIn: signInTo(server),
      workspaceId: "ws-a",
      cache,
      onGone,
    });
    data.resume();
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledTimes(1));
    expect(data.state(views.files)).toMatchObject({ value: null, problem: "refused" });
    expect(cache.entries(cacheScope(signInTo(server), "ws-a"))).toEqual([]);
    expect(
      server.calls.find((call) => call.path === feedPath("ws-a", "0.5.2"))?.signal.aborted,
    ).toBe(true);
    data.retry(views.files);
    expect(count(server, "/sync/ws-a/ops/listFiles")).toBe(1);
    data.subscribe(views.chats, () => {});
    expect(data.state(views.chats)).toMatchObject({
      value: null,
      loading: false,
      problem: "refused",
    });
    expect(count(server, "/sync/ws-a/ops/groupsFull")).toBe(0);
  });
});

describe("the change feed", () => {
  it("starts from a read's cursor, and reads again only the views a change can touch", async () => {
    const server = testServer();
    // Each read answers the cursor the server has reached, as the server's own reads do.
    let now = "0.5.2";
    server.on("POST", "/sync/ws-a/ops/listFiles", () =>
      ops(files(["notes/a.md", "object-a"], ["b.md", "object-b"]), now),
    );
    server.on("POST", "/sync/ws-a/ops/groupsFull", () =>
      ops(groups(["channel-1", ["thread-1"]], ["channel-2", ["thread-2"]]), now),
    );
    server.on("POST", "/sync/ws-a/ops/chat", ({ body }) => {
      const args = body as { threadId?: string; group?: string };
      return args.threadId
        ? ops(thread(args.threadId, "hello"), now)
        : ops(
            {
              ok: true,
              stream: {
                group: { id: args.group, name: "planning", kind: "group" },
                items: [],
                nextBefore: null,
                readPosition: null,
              },
            },
            now,
          );
    });
    server.on("POST", "/sync/ws-a/ops/documentRead", () =>
      ops({ ok: true, path: "notes/a.md", markdown: "# A" }, now),
    );
    const first = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.5.2"), () => first.promise);
    const { data } = open(server);
    for (const view of [
      views.files,
      views.chats,
      views.thread("thread-1"),
      views.stream("channel-2"),
      views.page("notes/a.md"),
    ])
      data.subscribe(view, () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("notes/a.md")).value).toEqual({ kind: "page", markdown: "# A" }),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    const reads = () =>
      server.calls
        .filter((call) => call.method === "POST")
        .map((call) => JSON.stringify([call.path.split("/").pop(), call.body]));
    const before = reads().length;

    const second = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.6.2"), () => second.promise);
    now = "0.6.2";
    first.resolve(feed({ cursor: "0.6.2", changed: { chats: ["thread-1"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.6.2"))).toBe(1));
    await vi.waitFor(() =>
      expect(reads().slice(before).sort()).toEqual([
        JSON.stringify(["chat", { threadId: "thread-1" }]),
        JSON.stringify(["groupsFull", {}]),
      ]),
    );

    const after = reads().length;
    server.on("GET", feedPath("ws-a", "0.7.3"), held);
    now = "0.7.3";
    second.resolve(
      feed({ cursor: "0.7.3", changed: { files: ["object-a"], pages: ["object-a"] } }),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.7.3"))).toBe(1));
    await vi.waitFor(() =>
      expect(reads().slice(after).sort()).toEqual([
        JSON.stringify(["documentRead", { path: "notes/a.md" }]),
        JSON.stringify(["listFiles", {}]),
      ]),
    );
  });

  it("marks an unsubscribed view stale on state until a fresh read replaces it", async () => {
    const server = testServer();
    const fresh = deferred<Answer>();
    let reads = 0;
    server.on("POST", "/sync/ws-a/ops/chat", () =>
      ++reads === 1 ? ops(thread("thread-1", "first"), "0.5.2") : fresh.promise,
    );
    const change = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.5.2"), () => change.promise);
    server.on("GET", feedPath("ws-a", "0.6.2"), held);
    const { data } = open(server);
    const view = views.thread("thread-1");
    const body = () => {
      const value = data.state(view).value;
      return value && "messages" in value ? value.messages[0]?.body : undefined;
    };
    const stop = data.subscribe(view, () => {});
    await vi.waitFor(() => expect(body()).toBe("first"));
    expect(data.state(view).stale).toBeUndefined();
    stop();

    change.resolve(feed({ cursor: "0.6.2", changed: { chats: ["thread-1"] } }));
    await vi.waitFor(() => expect(data.state(view).stale).toBe(true));
    expect(data.state(view).loading).toBe(false);

    data.subscribe(view, () => {});
    expect(data.state(view).stale).toBe(true);
    expect(data.state(view).loading).toBe(true);
    fresh.resolve(ops(thread("thread-1", "second"), "0.6.2"));
    await vi.waitFor(() => expect(data.state(view).stale).toBeUndefined());
    expect(body()).toBe("second");
  });

  it("goes back to an older read's cursor, so it misses nothing made after that read", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(), "0.5.2"));
    const chats = deferred<Answer>();
    server.on("POST", "/sync/ws-a/ops/groupsFull", () => chats.promise);
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    server.on("GET", feedPath("ws-a", "0.4.2"), held);
    const { data } = open(server);
    data.subscribe(views.files, () => {});
    data.subscribe(views.chats, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    chats.resolve(ops(groups(), "0.4.2"));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.4.2"))).toBe(1));
    expect(
      server.calls.find((call) => call.path === feedPath("ws-a", "0.5.2"))?.signal.aborted,
    ).toBe(true);
  });

  it("reads every open view again on replace, and drops the rest", async () => {
    const server = testServer();
    const cache = createReadCache();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(["a.md", "object-a"]), "0.5.2"));
    server.on("POST", "/sync/ws-a/ops/chat", ops(thread("thread-1", "hello"), "0.5.2"));
    const answer = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.5.2"), () => answer.promise);
    server.on("GET", feedPath("ws-a", "1.0.0"), held);
    const { data } = open(server, "ws-a", cache);
    data.subscribe(views.files, () => {});
    const close = data.subscribe(views.thread("thread-1"), () => {});
    await vi.waitFor(() => expect(data.state(views.thread("thread-1")).value).not.toBeNull());
    close();
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));

    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(["a.md", "object-a"]), "1.0.0"));
    answer.resolve(feed({ cursor: "1.0.0", replace: true }));
    await vi.waitFor(() => expect(count(server, "/sync/ws-a/ops/listFiles")).toBe(2));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "1.0.0"))).toBe(1));
    const scope = cacheScope(signInTo(server), "ws-a");
    expect(cache.get(scope, "thread:thread-1")).toBeUndefined();
    expect(data.state(views.thread("thread-1")).value).toBeNull();
    expect(count(server, "/sync/ws-a/ops/chat")).toBe(1);
  });

  it("backs off after a failure, doubling the wait, then carries on", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(), "0.5.2"));
    server.on(
      "GET",
      feedPath("ws-a", "0.5.2"),
      { status: 503 },
      "offline",
      feed({ cursor: "0.6.2", changed: {} }),
    );
    server.on("GET", feedPath("ws-a", "0.6.2"), held);
    const waits: number[] = [];
    const { data } = open(server, "ws-a", createReadCache(), async (ms) => {
      waits.push(ms);
    });
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.6.2"))).toBe(1));
    expect(waits).toEqual([FEED_RETRY_MS, 2 * FEED_RETRY_MS]);
  });
});

describe("the Collections list", () => {
  const D = "00000000-0000-4000-8000-000000000001";
  const listed = (...collections: [string, string][]) => ({
    collections: collections.map(([datasetId, name]) => ({ datasetId, name })),
  });

  it("pages through the list, reads it again on a file change, and its readers all show the new names", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/listFiles", () =>
      ops(files(["shop/dataset.json", "object-a"]), "0.5.2"),
    );
    server.on("POST", "/sync/ws-a/ops/groupsFull", () => ops(groups(), "0.5.2"));
    let renamed = false;
    server.on("POST", "/sync/ws-a/ops/collections", ({ body }) => {
      const after = (body as { cursor?: string }).cursor;
      if (renamed) return ops({ ...listed([D, "Sign-ups"]), nextCursor: null }, "0.6.2");
      return after === D
        ? ops({ ...listed(["d-2", "Stock"]), nextCursor: null }, "0.5.2")
        : ops({ ...listed([D, "Registrations"]), nextCursor: D }, "0.5.2");
    });
    const first = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.5.2"), () => first.promise);
    const { data } = open(server);
    const shown: (string | undefined)[] = [];
    data.subscribe(views.files, () => {});
    data.subscribe(views.chats, () => {});
    // Home, and a chip in a chat that links to the Collection.
    for (let reader = 0; reader < 2; reader += 1)
      data.subscribe(views.collections, () =>
        shown.push(data.state(views.collections).value?.[0]?.name),
      );
    await vi.waitFor(() =>
      expect(data.state(views.collections).value).toEqual([
        { datasetId: D, name: "Registrations" },
        { datasetId: "d-2", name: "Stock" },
      ]),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    const lists = () => count(server, "/sync/ws-a/ops/collections");
    expect(lists()).toBe(2);

    const second = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.6.2"), () => second.promise);
    first.resolve(feed({ cursor: "0.6.2", changed: { chats: ["thread-1"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.6.2"))).toBe(1));
    expect(lists()).toBe(2);

    renamed = true;
    server.on("GET", feedPath("ws-a", "0.7.3"), held);
    second.resolve(feed({ cursor: "0.7.3", changed: { files: ["object-a"] } }));
    await vi.waitFor(() =>
      expect(data.state(views.collections).value).toEqual([{ datasetId: D, name: "Sign-ups" }]),
    );
    expect(lists()).toBe(3);
    expect(shown.filter((name) => name === "Sign-ups").length).toBeGreaterThanOrEqual(2);
  });
});

describe("a failing feed", () => {
  const busy: Answer = { status: 503 };

  /** A feed whose answers are scripted, and whose backoff waits each last until the test lets them end. */
  async function failing(...answers: (Answer | (() => Promise<Answer>))[]) {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(), "0.5.2"));
    server.on("GET", feedPath("ws-a", "0.5.2"), ...answers);
    const waits: number[] = [];
    const ends: (() => void)[] = [];
    const sleep = (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        waits.push(ms);
        ends.push(resolve);
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const { data } = open(server, "ws-a", createReadCache(), sleep);
    data.subscribe(views.files, () => {});
    const pass = async (waited: number) => {
      await vi.waitFor(() => expect(waits).toHaveLength(waited));
      ends[waited - 1]!();
    };
    return { server, data, waits, pass, requests: () => count(server, feedPath("ws-a", "0.5.2")) };
  }

  it("shows its failure after three in a row, and only once", async () => {
    const { data, waits, pass, requests } = await failing(busy, busy, busy, busy, held);
    await pass(1);
    await pass(2);
    await vi.waitFor(() => expect(requests()).toBe(3));
    expect(data.feed().problem).toBeNull();
    await vi.waitFor(() => expect(waits).toHaveLength(FEED_FAILURES_SHOWN));
    expect(data.feed()).toMatchObject({ problem: "server-busy", failures: 1 });
    await pass(3);
    await pass(4);
    await vi.waitFor(() => expect(requests()).toBe(5));
    expect(data.feed()).toMatchObject({ problem: "server-busy", failures: 1 });
    expect(waits).toEqual([1, 2, 4, 8].map((times) => times * FEED_RETRY_MS));
  });
});

describe("the read cache and the sign-in", () => {
  const SAVED: StoredSignIn = {
    origin: "https://dohc.example.com",
    token: "tok-1",
    userId: "u-1",
    email: "ice@example.com",
  };

  async function signedIn() {
    const server = testServer();
    serveSessionEnd(server);
    const account = createAccount({
      store: memoryStore(SAVED).store,
      fetch: server.fetch,
      sleep: async () => {},
    });
    await account.restore();
    const state = account.state();
    if (state.status !== "signed-in") throw new Error("expected signed-in");
    const cache = createReadCache();
    cache.follow(account);
    const data = createWorkspaceData({ signIn: state.signIn, workspaceId: "ws-a", cache });
    data.resume();
    return { server, account, cache, data, scope: cacheScope(state.signIn, "ws-a") };
  }

  it("stops the feed and empties the cache on a 401", async () => {
    const { server, account, cache, data, scope } = await signedIn();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(["a.md", "object-a"]), "0.5.2"));
    const answer = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.5.2"), () => answer.promise);
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(cache.entries(scope)).toHaveLength(1));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));

    answer.resolve({ status: 401 });
    await vi.waitFor(() =>
      expect(account.state()).toMatchObject({ status: "signed-out", ended: true }),
    );
    await settled();
    expect(cache.entries(scope)).toHaveLength(0);
    expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1);
    expect(server.paths().filter((path) => path.includes("/ops/"))).toHaveLength(2);
  });

  it("aborts a held read and a held feed at sign-out, and lands neither", async () => {
    const { server, account, cache, data, scope } = await signedIn();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(["a.md", "object-a"]), "0.5.2"));
    const page = deferred<Answer>();
    server.on("POST", "/sync/ws-a/ops/documentRead", () => page.promise);
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    data.subscribe(views.files, () => {});
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    await vi.waitFor(() => expect(count(server, "/sync/ws-a/ops/documentRead")).toBe(1));

    await account.signOut();
    for (const path of [feedPath("ws-a", "0.5.2"), "/sync/ws-a/ops/documentRead"]) {
      expect(server.calls.find((call) => call.path === path)?.signal.aborted, path).toBe(true);
    }
    page.resolve(ops({ ok: true, path: "a.md", markdown: "# A" }, "0.6.0"));
    await settled();
    expect(data.state(views.page("a.md")).value).toBeNull();
    expect(cache.entries(scope)).toHaveLength(0);
    expect(server.paths().filter((path) => path.includes("/ops/"))).toHaveLength(3);
  });
});

describe("what a relaunch restores from cache.db", () => {
  const CHATS = "/sync/ws-a/ops/groupsFull";
  const CHAT = "/sync/ws-a/ops/chat";

  /** cache.db as an earlier build left it, holding these views in its shapes, then the read cache of the next launch. */
  async function savedEarlier(server: Server, saved: SavedView[]) {
    const disk = keptDisk();
    const before = createCacheRows(disk.cache.launch());
    before.write(cacheScope(signInTo(server), "ws-a"), () => ({ views: saved }));
    await before.flush();
    return createReadCache(createCacheRows(disk.cache.launch()));
  }

  it("shows no chats saved before each thread's unread count was kept, and a read mark that clears goes", async () => {
    const server = testServer();
    server.on("POST", CHATS, held);
    server.on("POST", "/sync/ws-a/ops/markRead", ops({ ok: true }, "0.5.2"));
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    const older = {
      id: "channel-1",
      name: "Trip",
      kind: "group",
      threadIds: ["thread-1"],
      unreadCount: 2,
      unreadThreadIds: ["thread-1"],
    };
    const cache = await savedEarlier(server, [
      { id: "chats", value: [older], cursor: "0.5.2", stale: false },
    ]);
    const { data } = open(server, "ws-a", cache);
    data.subscribe(views.chats, () => {});
    await cache.restore(cacheScope(signInTo(server), "ws-a"));

    await data.markRead("thread-1", "message-1", true);
    expect(data.state(views.chats).value).toBeNull();
    expect(count(server, "/sync/ws-a/ops/markRead")).toBe(1);
    expect(count(server, CHATS)).toBe(1);
  });

  describe("Home's check of the Collections list", () => {
    const D = "00000000-0000-4000-8000-000000000001";
    const LIST = "/sync/ws-a/ops/collections";
    const saved = (stale: boolean): SavedView => ({
      id: "collections",
      value: [{ datasetId: D, name: "Registrations" }],
      cursor: "0.5.2",
      stale,
    });

    // Home and a chip in a chat that links to the Collection. Home checks as it shows and again as each read ends.
    async function launch(cached: SavedView[], answers = [ok("Sign-ups")]) {
      const server = testServer();
      server.on("POST", LIST, ...answers);
      server.on("GET", feedPath("ws-a", "0.5.2"), held);
      const cache = await savedEarlier(server, cached);
      const { data } = open(server, "ws-a", cache);
      data.subscribe(views.collections, () => checkCollections(data));
      data.subscribe(views.collections, () => {});
      checkCollections(data);
      await cache.restore(cacheScope(signInTo(server), "ws-a"));
      await vi.waitFor(() => expect(data.state(views.collections).loading).toBe(false));
      await vi.waitFor(() => expect(data.state(views.collections).fromCache).toBeFalsy());
      return { data, reads: () => count(server, LIST) };
    }
    const ok = (name: string) => () =>
      ops({ collections: [{ datasetId: D, name }], nextCursor: null }, "0.5.2");

    it.each([
      ["none", []],
      ["a stale list", [saved(true)]],
      ["a fresh list", [saved(false)]],
    ] as const)("reads once at launch when the cache keeps %s", async (_kept, cached) => {
      const { data, reads } = await launch([...cached]);
      expect(data.state(views.collections).value).toEqual([{ datasetId: D, name: "Sign-ups" }]);
      expect(reads()).toBe(1);
    });

    // Only the clock moves; timers stay real.
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    afterEach(() => vi.useRealTimers());

    it("reads again only once the server's answer is older than its spacing", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { data, reads } = await launch([saved(false)], [ok("Sign-ups"), ok("Members")]);
      later(1_000);
      checkCollections(data);
      expect(reads()).toBe(1);
      later(COLLECTIONS_RECHECK_MS);
      checkCollections(data);
      await vi.waitFor(() =>
        expect(data.state(views.collections).value).toEqual([{ datasetId: D, name: "Members" }]),
      );
      expect(reads()).toBe(2);
    });

    it("reads a list Chats fetched ahead a minute before Home first shows", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const server = testServer();
      server.on("POST", LIST, ok("Registrations"), ok("Sign-ups"));
      server.on("GET", feedPath("ws-a", "0.5.2"), held);
      const { data } = open(server);
      data.prefetchAhead([views.collections]);
      await vi.waitFor(() => expect(data.state(views.collections).value).not.toBeNull());
      later(60_000);
      data.subscribe(views.collections, () => checkCollections(data));
      checkCollections(data);
      await vi.waitFor(() =>
        expect(data.state(views.collections).value).toEqual([{ datasetId: D, name: "Sign-ups" }]),
      );
      expect(count(server, LIST)).toBe(2);
    });

    it("reads once for a pull to refresh, however long since Home last checked", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { data, reads } = await launch([saved(false)], [ok("Sign-ups"), ok("Members")]);
      later(COLLECTIONS_RECHECK_MS + 10_000);
      await data.refresh(views.collections);
      checkCollections(data);
      expect(reads()).toBe(2);
      expect(data.state(views.collections).value).toEqual([{ datasetId: D, name: "Members" }]);
    });
  });

  it("reads a thread saved before messages kept their reactions afresh, so its next read lands", async () => {
    const server = testServer();
    server.on("POST", CHAT, ops(thread("thread-1", "hello"), "0.5.2"));
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    const { reactions: _reactions, ...older } = {
      ...message("message-1", "thread-1", "hello"),
      authorName: "Maya Chen",
      parentMessageId: null,
      decisionState: null,
      options: [],
      optionDetails: [],
      chosenOption: null,
      resolvedByMessageId: null,
      reactions: [],
    };
    const view = views.thread("thread-1");
    const cache = await savedEarlier(server, [
      {
        id: view.id,
        value: { kind: "thread", id: "thread-1", title: "Plans", messages: [older] },
        cursor: "0.5.2",
        stale: false,
      },
    ]);
    const { data } = open(server, "ws-a", cache);
    data.subscribe(view, () => {});
    await vi.waitFor(() => expect(data.state(view).value).not.toBeNull());

    await data.refresh(view);
    expect(data.state(view)).toMatchObject({
      value: { kind: "thread", messages: [{ body: "hello", reactions: [] }] },
      problem: null,
    });
    expect(data.state(view).fromCache).toBeFalsy();
  });
});

describe("a thread's deleted message", () => {
  it("reads as deleted once a later read says so", async () => {
    const server = testServer();
    const shown = thread("thread-1", "hello");
    // Only the deletion changes, so a read that compared messages without it would keep the shown one.
    const deleted = { ...shown, messages: [{ ...shown.messages[0]!, deletedAtMs: 2 }] };
    server.on("POST", "/sync/ws-a/ops/chat", ops(shown, "0.5.2"), ops(deleted, "0.5.3"));
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    const { data } = open(server, "ws-a");
    const view = views.thread("thread-1");
    data.subscribe(view, () => {});
    await vi.waitFor(() => expect(data.state(view).value).not.toBeNull());
    expect(data.state(view).value).toMatchObject({ messages: [{ body: "hello" }] });

    await data.refresh(view);
    expect(data.state(view).value).toMatchObject({ messages: [{ deletedAtMs: 2 }] });
  });
});

describe("a workspace's read marks", () => {
  it("sends none in a workspace the account joined", async () => {
    const server = testServer();
    const data = createWorkspaceData({
      signIn: signInTo(server),
      workspaceId: "ws-a",
      role: "member",
      cache: createReadCache(),
    });
    await data.markRead("thread-1", "message-1", false);
    expect(count(server, "/sync/ws-a/ops/markRead")).toBe(0);
    data.stop();
  });

  it("sends a thread's mark at a message once, again after it fails, and none once the store stops", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/markRead";
    server.on(
      "POST",
      path,
      ops({ ok: true }, "0.1.1"),
      { status: 503, body: { ok: false, code: "server_busy" } },
      ops({ ok: true }, "0.1.1"),
    );
    const { data } = open(server);
    data.markRead("thread-1", "message-1", false);
    data.markRead("thread-1", "message-1", false);
    await vi.waitFor(() => expect(count(server, path)).toBe(1));
    data.markRead("thread-1", "message-2", false);
    await vi.waitFor(() => expect(count(server, path)).toBe(2));
    // The failed mark is sent again once a screen shows the message again, after the failure lands.
    await vi.waitFor(() => {
      data.markRead("thread-1", "message-2", false);
      expect(count(server, path)).toBe(3);
    });
    expect(server.calls.filter((call) => call.path === path).map((call) => call.body)).toEqual([
      { threadId: "thread-1", messageId: "message-1" },
      { threadId: "thread-1", messageId: "message-2" },
      { threadId: "thread-1", messageId: "message-2" },
    ]);
    data.stop();
    data.markRead("thread-2", "message-3", false);
    await settled();
    expect(count(server, path)).toBe(3);
  });
});

describe("a read mark that clears its chat", () => {
  const CHATS = "/sync/ws-a/ops/groupsFull";
  const MARK = "/sync/ws-a/ops/markRead";
  const TOOK = ops({ ok: true }, "0.5.2");
  const unread = (...threads: [string, number][]) =>
    ops(
      {
        ok: true,
        groups: [
          {
            id: "channel-1",
            name: "Trip",
            slug: "trip",
            kind: "group",
            threadCount: threads.length,
            threads: threads.map(([id, unreadCount]) => ({
              id,
              title: "",
              messageCount: 2,
              unreadCount,
              updatedAtMs: 1,
            })),
          },
        ],
      },
      "0.5.2",
    );
  const shown = (data: ReturnType<typeof open>["data"]) =>
    data.state(views.chats).value?.map((group) => group.unreadCount);

  async function chats(server: Server, ...threads: [string, number][]) {
    server.on("POST", CHATS, unread(...threads));
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    const { data, cache } = open(server);
    data.subscribe(views.chats, () => {});
    await vi.waitFor(() => expect(data.state(views.chats).value).not.toBeNull());
    return { data, cache };
  }

  it("takes the chat lane's count off its group at once, keeps it through an earlier read, and shows the server's after", async () => {
    const server = testServer();
    const { data, cache } = await chats(server, ["thread-chat", 2], ["thread-post", 1]);
    expect(shown(data)).toEqual([3]);
    const mark = deferred<Answer>();
    server.on("POST", MARK, () => mark.promise);
    void data.markRead("thread-chat", "message-2", true);
    expect(shown(data)).toEqual([1]);
    expect(cache.get(cacheScope(signInTo(server), "ws-a"), "chats")?.value).toMatchObject([
      { unreadCount: 3 },
    ]);
    await data.refresh(views.chats);
    expect(shown(data)).toEqual([1]);

    server.on("POST", CHATS, unread(["thread-chat", 1], ["thread-post", 1]));
    mark.resolve(TOOK);
    await vi.waitFor(() => expect(shown(data)).toEqual([2]));
    expect(count(server, CHATS)).toBe(3);
    expect(count(server, MARK)).toBe(1);
  });
});

describe("prefetching pages", () => {
  const page = (markdown: string) => ops({ ok: true, path: "p.md", markdown }, "0.1.1");
  const reads = (server: Server) =>
    server.calls.filter((call) => call.path.endsWith("/ops/documentRead")).length;
  function serve(workspaceId: string, ...answers: Parameters<Server["on"]>[2][]) {
    const server = testServer();
    server.on("POST", `/sync/${workspaceId}/ops/documentRead`, ...answers);
    server.on("GET", feedPath(workspaceId, "0.1.1"), held);
    return server;
  }
  const paths = (count: number) => Array.from({ length: count }, (_, index) => `p${index}.md`);

  it("reads only views with no value, two at a time, and ten per workspace in a run", async () => {
    const waiting: ReturnType<typeof deferred<Answer>>[] = [];
    const server = serve("ws-prefetch-cap", () => {
      const answer = deferred<Answer>();
      waiting.push(answer);
      return answer.promise;
    });
    const cache = createReadCache();
    const { data } = open(server, "ws-prefetch-cap", cache);
    const close = data.subscribe(views.page("p0.md"), () => {});
    await vi.waitFor(() => expect(reads(server)).toBe(1));
    waiting.shift()!.resolve(page("Shown"));
    await vi.waitFor(() => expect(data.state(views.page("p0.md")).value).not.toBeNull());
    close();

    data.prefetchPages(paths(14));
    await settled();
    expect(reads(server)).toBe(1 + PREFETCH_AT_ONCE);
    while (waiting.length > 0) {
      waiting.shift()!.resolve(page("Read ahead"));
      await settled();
      expect(waiting.length).toBeLessThanOrEqual(PREFETCH_AT_ONCE);
    }
    expect(reads(server)).toBe(1 + PREFETCH_MAX);
    expect(data.state(views.page("p1.md")).value).toEqual({ kind: "page", markdown: "Read ahead" });
    expect(data.state(views.page("p0.md")).value).toEqual({ kind: "page", markdown: "Shown" });

    data.prefetchPages(["other.md"]);
    await settled();
    expect(reads(server)).toBe(1 + PREFETCH_MAX);
    data.stop();
    const again = open(server, "ws-prefetch-cap", cache).data;
    again.prefetchPages(["other.md"]);
    await vi.waitFor(() => expect(reads(server)).toBe(2 + PREFETCH_MAX));
  });

  it("aborts read-ahead on its way when a screen reads, and reads it again after", async () => {
    const shown = deferred<Answer>();
    const server = testServer();
    server.on(
      "POST",
      "/sync/ws-a/ops/documentRead",
      () => new Promise<Answer>(() => {}),
      () => shown.promise,
      page("Read ahead"),
    );
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const { data } = open(server);
    data.prefetchPages(["a.md"]);
    await vi.waitFor(() => expect(reads(server)).toBe(1));
    data.subscribe(views.page("open.md"), () => {});
    await vi.waitFor(() => expect(reads(server)).toBe(2));
    expect(
      server.calls.find((call) => call.path.endsWith("/ops/documentRead"))?.signal.aborted,
    ).toBe(true);
    shown.resolve(page("Shown"));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toEqual({
        kind: "page",
        markdown: "Read ahead",
      }),
    );
  });

  it("leaves a view empty, with no problem, when its prefetch fails, and the open reads it", async () => {
    const busy: Answer = { status: 503, body: { ok: false, error: "busy", code: "server_busy" } };
    const server = serve("ws-prefetch-fail", busy, page("Read on open"));
    const { data } = open(server, "ws-prefetch-fail");
    data.prefetchPages(["a.md"]);
    await vi.waitFor(() => expect(reads(server)).toBe(1));
    await settled();
    expect(data.state(views.page("a.md"))).toEqual({
      value: null,
      loading: false,
      problem: null,
      failures: 0,
    });
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toEqual({
        kind: "page",
        markdown: "Read on open",
      }),
    );
  });

  it("promotes an in-flight read-ahead when a person opens that same view instead of aborting and restarting it", async () => {
    const a = deferred<Answer>();
    const b = deferred<Answer>();
    const server = testServer();
    server.on(
      "POST",
      "/sync/ws-promote/ops/documentRead",
      () => a.promise,
      () => b.promise,
    );
    server.on("GET", feedPath("ws-promote", "0.1.1"), held);
    const { data } = open(server, "ws-promote");
    data.prefetchPages(["a.md", "b.md"]);
    await vi.waitFor(() => expect(reads(server)).toBe(2));
    const [callA, callB] = server.calls.filter((call) => call.path.endsWith("/ops/documentRead"));

    data.subscribe(views.page("a.md"), () => {});
    expect(reads(server)).toBe(2);
    expect(callA?.signal.aborted).toBe(false);
    expect(callB?.signal.aborted).toBe(true);
    expect(data.state(views.page("a.md")).loading).toBe(true);

    a.resolve(page("Promoted"));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md"))).toMatchObject({
        value: { kind: "page", markdown: "Promoted" },
        loading: false,
      }),
    );
    expect(reads(server)).toBe(3);
  });
});

describe("whether the server answers", () => {
  const busy: Answer = { status: 503 };
  const until = async (done: () => boolean) => {
    for (let tries = 0; tries < 100 && !done(); tries += 1) await settled();
  };

  function probing(server: Server) {
    const data = createWorkspaceData({
      signIn: signInTo(server),
      workspaceId: "ws-a",
      cache: createReadCache(),
      probes: true,
      sleep: () => new Promise<void>(() => {}),
    });
    data.resume();
    return data;
  }

  /** A store whose feed runs from 0.5.2, with the chats read answering `chats`. */

  it("is offline from a read's first offline failure when no feed runs, until a response", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/listFiles", "offline");
    const data = probing(server);
    data.subscribe(views.files, () => {});
    await until(() => data.feed().reach === "offline");
    expect(data.feed().reach).toBe("offline");

    server.on("POST", "/sync/ws-a/ops/listFiles", busy);
    data.retry(views.files);
    await until(() => data.state(views.files).failures === 2);
    expect(data.feed().reach).toBe("answering");

    server.on("POST", "/sync/ws-a/ops/listFiles", "offline");
    data.retry(views.files);
    await until(() => data.feed().reach === "offline");
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(files(), "0.5.2"));
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    data.retry(views.files);
    await until(() => data.feed().reach === "answering");
    expect(data.feed().reach).toBe("answering");
  });
});

describe("a read that changed little", () => {
  const file = (path: string, objectId: string, page = true) => ({ path, objectId, page });
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  it("shows the same file list when nothing changed, and a new one when a path, object or kind does", () => {
    const { carry } = views.files;
    const before = [file("a.md", "object-a"), file("b.png", "object-b", false)];
    expect(carry(null, before)).toBe(before);
    expect(carry(before, copy(before))).toBe(before);
    for (const next of [
      [file("c.md", "object-a"), file("b.png", "object-b", false)],
      [file("a.md", "object-c"), file("b.png", "object-b", false)],
      [file("a.md", "object-a", false), file("b.png", "object-b", false)],
      [file("a.md", "object-a")],
      [file("b.png", "object-b", false), file("a.md", "object-a")],
    ]) {
      const kept = carry(before, next);
      expect(kept).not.toBe(before);
      expect(kept).toEqual(next);
    }
    // A file that didn't change stays the same object, wherever it moved in the list.
    const added = carry(before, [file("0.md", "object-0"), ...copy(before)]);
    expect(added[1]).toBe(before[0]);
    expect(added[2]).toBe(before[1]);
  });
});
