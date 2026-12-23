import { marker, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { describe, expect, it, vi } from "vitest";
import { createAccount, type StoredSignIn } from "./account";
import { createServerClient } from "./client";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";
import {
  cacheScope,
  createReadCache,
  createWorkspaceData,
  BUSY_RETRIES,
  BUSY_RETRY_MS,
  PREFETCH_MAX,
  views,
  type ReadCache,
} from "./workspaceData";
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
  const BUSY: Answer = { status: 503, body: { ok: false, code: "server_busy" } };

  it("read a busy server's open view again by themselves, and show no failure if it then answers", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, BUSY, BUSY, ops(files(["a.md", "object-a"]), "0.1.1"));
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const waits: number[] = [];
    const { data } = open(server, "ws-a", createReadCache(), async (ms) => void waits.push(ms));
    const problems: unknown[] = [];
    data.subscribe(views.files, () => problems.push(data.state(views.files).problem));
    await vi.waitFor(() =>
      expect(data.state(views.files).value).toEqual([
        { path: "a.md", objectId: "object-a", page: true },
      ]),
    );
    expect(count(server, path)).toBe(3);
    expect(waits).toEqual([BUSY_RETRY_MS, BUSY_RETRY_MS * 3]);
    expect(problems.every((problem) => problem === null)).toBe(true);
    expect(data.state(views.files)).toMatchObject({ problem: null, failures: 0, loading: false });
  });

  it("show a busy server's failure once its few reads again fail too, and wait for Try again", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, BUSY);
    const { data } = open(server, "ws-a", createReadCache(), async () => {});
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).problem).toBe("server-busy"));
    expect(data.state(views.files)).toMatchObject({ loading: false, failures: 1 });
    await settled();
    expect(count(server, path)).toBe(1 + BUSY_RETRIES);
    data.retry(views.files);
    await vi.waitFor(() => expect(count(server, path)).toBe(2 + 2 * BUSY_RETRIES));
    await vi.waitFor(() => expect(data.state(views.files).failures).toBe(2));
  });

  it("read a busy view again only while a screen shows it, and not after the store stops", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, BUSY);
    const pause = deferred<void>();
    const { data } = open(server, "ws-a", createReadCache(), () => pause.promise);
    const close = data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, path)).toBe(1));
    await settled();
    close();
    pause.resolve();
    await settled();
    expect(count(server, path)).toBe(1);
    expect(data.state(views.files)).toMatchObject({ loading: false, problem: "server-busy" });

    const later = testServer();
    later.on("POST", path, BUSY);
    const stopped = deferred<void>();
    const { data: other } = open(later, "ws-a", createReadCache(), () => stopped.promise);
    other.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(later, path)).toBe(1));
    await settled();
    other.stop();
    stopped.resolve();
    await settled();
    expect(count(later, path)).toBe(1);
  });

  it("end a refresh of a busy server's view only with the read that answers", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on(
      "POST",
      path,
      ops(files(["a.md", "object-a"]), "0.1.1"),
      BUSY,
      BUSY,
      ops(files(["b.md", "object-b"]), "0.1.2"),
    );
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    server.on("GET", feedPath("ws-a", "0.1.2"), held);
    const { data } = open(server, "ws-a", createReadCache(), async () => {});
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    await data.refresh(views.files);
    expect(count(server, path)).toBe(4);
    expect(data.state(views.files)).toMatchObject({
      value: [{ path: "b.md", objectId: "object-b", page: true }],
      problem: null,
      loading: false,
    });
  });

  it("drop a busy read's wait once a newer read starts, and read only once more", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, BUSY, ops(files(["a.md", "object-a"]), "0.1.1"), BUSY);
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const pause = deferred<void>();
    const { data } = open(server, "ws-a", createReadCache(), () => pause.promise);
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, path)).toBe(1));
    await data.refresh(views.files);
    pause.resolve();
    await settled();
    expect(count(server, path)).toBe(2);
    expect(data.state(views.files)).toMatchObject({ problem: null, failures: 0 });
  });

  it("show a server's 429 at once, as it names its own wait", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, { status: 429, body: { ok: false, code: "rate_limited" } });
    const waits: number[] = [];
    const { data } = open(server, "ws-a", createReadCache(), async (ms) => void waits.push(ms));
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).problem).toBe("server-busy"));
    await settled();
    expect(count(server, path)).toBe(1);
    expect(waits).toEqual([]);
  });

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
    expect(cache.get(cacheScope(signInTo(server), "ws-a"), "fileList")).toBeUndefined();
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
});

describe("what the feed says changed", () => {
  it("reaches a screen whose reads are not a view once the store has applied it, after a return to the front too, and is null when every view reads again", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/listFiles", () =>
      ops(files(["tasks/a.md", "object-a"]), "0.5.2"),
    );
    const first = deferred<Answer>();
    const second = deferred<Answer>();
    const third = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.5.2"), () => first.promise);
    server.on("GET", feedPath("ws-a", "0.6.2"), held);
    server.on("GET", feedPath("ws-a", "0.7.2"), () => third.promise);
    server.on("GET", feedPath("ws-a", "1.0.0"), held);
    const { data } = open(server);
    data.subscribe(views.files, () => {});
    const heard: unknown[] = [];
    const filesThen: unknown[] = [];
    const stop = data.subscribeChanges((changed) => {
      heard.push(changed);
      filesThen.push(data.state(views.files).value?.map((file) => file.path));
    });
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    // A field edit: the file keeps its path and its object, so the listing reads the same.
    first.resolve(feed({ cursor: "0.6.2", changed: { files: ["object-a"] } }));
    await vi.waitFor(() => expect(heard).toEqual([{ files: ["object-a"] }]));
    expect(filesThen).toEqual([["tasks/a.md"]]);
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.6.2"))).toBe(1));
    // The app goes to the background and an edit lands meanwhile: back at the front, the feed goes on from where it
    // stopped and names it.
    data.pause();
    await vi.waitFor(() =>
      expect(
        server.calls.find((call) => call.path === feedPath("ws-a", "0.6.2"))?.signal.aborted,
      ).toBe(true),
    );
    server.on("GET", feedPath("ws-a", "0.6.2"), () => second.promise);
    data.resume();
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.6.2"))).toBe(2));
    second.resolve(feed({ cursor: "0.7.2", changed: { files: ["object-a"] } }));
    await vi.waitFor(() =>
      expect(heard).toEqual([{ files: ["object-a"] }, { files: ["object-a"] }]),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.7.2"))).toBe(1));
    third.resolve(feed({ cursor: "1.0.0", replace: true }));
    await vi.waitFor(() =>
      expect(heard).toEqual([{ files: ["object-a"] }, { files: ["object-a"] }, null]),
    );
    stop();
    data.stop();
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

  it("shows a rename elsewhere once a screen starts showing the list, or the app comes back to the front, 30 s on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const server = testServer();
      let name = "Sign-ups";
      server.on("POST", "/sync/ws-a/ops/collections", () =>
        ops({ ...listed([D, name]), nextCursor: null }, "0.5.2"),
      );
      server.on("GET", feedPath("ws-a", "0.5.2"), held);
      const { data } = open(server);
      const lists = () => count(server, "/sync/ws-a/ops/collections");
      const shownName = () => data.state(views.collections).value?.[0]?.name;
      // All work shows the list, then closes.
      const home = data.subscribe(views.collections, () => {});
      await vi.waitFor(() => expect(shownName()).toBe("Sign-ups"));
      home();

      // The Library opens on a canvas within 30 s of that read: the list stands.
      name = "Registrations";
      vi.advanceTimersByTime(29_000);
      const early = data.subscribe(views.collections, () => {});
      await settled();
      expect(lists()).toBe(1);
      early();

      // It opens again later and reads the list again.
      vi.advanceTimersByTime(1_000);
      const library = data.subscribe(views.collections, () => {});
      await vi.waitFor(() => expect(shownName()).toBe("Registrations"));
      expect(lists()).toBe(2);

      // The app goes to the background with the Library open, and comes back too soon, then later.
      name = "Members";
      data.pause();
      vi.advanceTimersByTime(10_000);
      data.resume();
      await settled();
      expect(lists()).toBe(2);
      data.pause();
      vi.advanceTimersByTime(20_000);
      data.resume();
      await vi.waitFor(() => expect(shownName()).toBe("Members"));
      expect(lists()).toBe(3);

      // With nothing showing the list, a return to the front reads nothing.
      library();
      data.pause();
      vi.advanceTimersByTime(60_000);
      data.resume();
      await settled();
      expect(lists()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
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

describe("narrow file invalidation, reconciliation, and read coalescing", () => {
  it("keeps unrelated pages fresh across a multi-batch file burst, and invalidates on matching object, wildcard, or silent path takeover", async () => {
    const server = testServer();
    let now = "0.10.0";
    let currentFiles: [string, string][] = [
      ["a.md", "object-a"],
      ["b.md", "object-b"],
      ["c.md", "object-c"],
    ];
    let pageBody = "# A1";
    const filesReload = deferred<Answer>();
    let listCalls = 0;
    server.on("POST", "/sync/ws-narrow/ops/listFiles", () => {
      listCalls += 1;
      if (listCalls === 1) return ops(files(...currentFiles), now);
      if (listCalls === 2) return filesReload.promise;
      return ops(files(...currentFiles), now);
    });
    server.on("POST", "/sync/ws-narrow/ops/documentRead", ({ body }) => {
      const path = (body as { path: string }).path;
      if (path === "missing.md")
        return ops({ ok: false, reason: "missing", refusal: "missing" }, now);
      return ops({ ok: true, path, markdown: pageBody, objectId: "object-a" }, now);
    });
    const b1 = deferred<Answer>();
    const b2 = deferred<Answer>();
    const b3 = deferred<Answer>();
    const b4 = deferred<Answer>();
    server.on("GET", feedPath("ws-narrow", "0.10.0"), () => b1.promise);
    server.on("GET", feedPath("ws-narrow", "0.11.0"), () => b2.promise);
    server.on("GET", feedPath("ws-narrow", "0.12.0"), () => b3.promise);
    server.on("GET", feedPath("ws-narrow", "0.13.0"), () => b4.promise);
    server.on("GET", feedPath("ws-narrow", "0.14.0"), held);

    const { data } = open(server, "ws-narrow");
    data.subscribe(views.files, () => {});
    data.subscribe(views.page("a.md"), () => {});
    data.subscribe(views.page("missing.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# A1" }),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-narrow", "0.10.0"))).toBe(1));

    const docReadsFor = (path: string) =>
      server.calls.filter(
        (c) =>
          c.path === "/sync/ws-narrow/ops/documentRead" &&
          (c.body as { path: string }).path === path,
      ).length;
    expect(docReadsFor("a.md")).toBe(1);
    expect(docReadsFor("missing.md")).toBe(1);

    // Multi-batch burst of unrelated file changes while views.files reload is still in flight:
    // a.md stays fresh (0 refetches), while missing.md conservatively refreshes!
    now = "0.11.0";
    b1.resolve(feed({ cursor: "0.11.0", changed: { files: ["object-b"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-narrow", "0.11.0"))).toBe(1));
    now = "0.12.0";
    b2.resolve(feed({ cursor: "0.12.0", changed: { files: ["object-c"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-narrow", "0.12.0"))).toBe(1));
    await settled();
    expect(docReadsFor("a.md")).toBe(1);
    expect(docReadsFor("missing.md")).toBeGreaterThanOrEqual(2);

    // Silent path takeover: views.files reload finishes mapping a.md -> object-x (even though object-a was not named).
    pageBody = "# Replaced A";
    currentFiles = [
      ["a.md", "object-x"],
      ["b.md", "object-b"],
      ["c.md", "object-c"],
    ];
    filesReload.resolve(ops(files(...currentFiles), "0.12.0"));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# Replaced A" }),
    );
    expect(docReadsFor("a.md")).toBe(2);

    // Unnamed wildcard pages: [] or files: [] conservatively invalidates a.md.
    now = "0.13.0";
    pageBody = "# Wildcard";
    b3.resolve(feed({ cursor: "0.13.0", changed: { pages: [] } }));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# Wildcard" }),
    );
    expect(docReadsFor("a.md")).toBe(3);

    now = "0.14.0";
    pageBody = "# Wildcard Files";
    b4.resolve(feed({ cursor: "0.14.0", changed: { files: [] } }));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# Wildcard Files" }),
    );
    expect(docReadsFor("a.md")).toBe(4);
    data.stop();
  });

  it("coalesces feed changes onto an in-flight read and skips follow-up only when answer.cursor covers the affecting batch", async () => {
    const server = testServer();
    const slowGroups = deferred<Answer>();
    const slowPage = deferred<Answer>();
    let groupsCalls = 0;
    server.on("POST", "/sync/ws-coal/ops/groupsFull", () => {
      groupsCalls += 1;
      if (groupsCalls === 1) return ops(groups(["g-1", ["t-1"]]), "0.10.0");
      if (groupsCalls === 2) return slowGroups.promise;
      return ops(groups(["g-1", ["t-1", "t-2"]]), "0.20.0");
    });
    server.on("POST", "/sync/ws-coal/ops/documentRead", () => slowPage.promise);
    const f1 = deferred<Answer>();
    server.on("GET", feedPath("ws-coal", "0.10.0"), () => f1.promise);
    server.on("GET", feedPath("ws-coal", "0.20.0"), held);
    server.on("GET", feedPath("ws-coal", "0.5.0"), held);

    const { data } = open(server, "ws-coal");
    // Start slowPage while cursor is still null so its 0.5.0 answer can later rewind store cursor.
    data.subscribe(views.page("old.md"), () => {});
    data.subscribe(views.chats, () => {});
    await vi.waitFor(() => expect(groupsCalls).toBe(1));
    await vi.waitFor(() => expect(count(server, feedPath("ws-coal", "0.10.0"))).toBe(1));

    // Start an explicit refresh of chats, then receive a chat change at 0.20.0 while it is in flight.
    const refreshing = data.refresh(views.chats);
    await vi.waitFor(() => expect(groupsCalls).toBe(2));
    f1.resolve(feed({ cursor: "0.20.0", changed: { chats: ["t-1"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-coal", "0.20.0"))).toBe(1));
    // Must not start a concurrent 3rd groupsFull while #2 is still in flight.
    expect(groupsCalls).toBe(2);

    // An unrelated older read rewinds store cursor to 0.5.0; groupsFull #2 answers 0.12.0 (< 0.20.0!).
    // Even though 0.12.0 >= 0.5.0, it does NOT cover feedAgainCursor 0.20.0, so #3 MUST run!
    slowPage.resolve(ops({ ok: true, path: "old.md", markdown: "# Old" }, "0.5.0"));
    await vi.waitFor(() => expect(count(server, feedPath("ws-coal", "0.5.0"))).toBe(1));

    slowGroups.resolve(ops(groups(["g-1", ["t-1"]]), "0.12.0"));
    await refreshing;
    await vi.waitFor(() => expect(groupsCalls).toBe(3));
    data.stop();
  });

  it("deduplicates groupsFull on markRead echo in both orderings and keeps raw chatsRead for carry", async () => {
    // Ordering 1: markRead POST resolves -> refresh starts -> feed echo arrives while in flight.
    const server1 = testServer();
    const unreadGroups = {
      ok: true,
      groups: [
        {
          id: "g-1",
          name: "General",
          slug: "general",
          kind: "group",
          threadCount: 1,
          threads: [{ id: "t-1", title: "", messageCount: 2, unreadCount: 1, updatedAtMs: 1 }],
        },
        {
          id: "g-2",
          name: "Other",
          slug: "other",
          kind: "group",
          threadCount: 1,
          threads: [{ id: "t-2", title: "", messageCount: 1, unreadCount: 0, updatedAtMs: 1 }],
        },
      ],
    };
    const clearedGroups = {
      ...unreadGroups,
      groups: [
        {
          ...unreadGroups.groups[0]!,
          threads: [{ id: "t-1", title: "", messageCount: 2, unreadCount: 0, updatedAtMs: 1 }],
        },
        unreadGroups.groups[1]!,
      ],
    };
    const g1Second = deferred<Answer>();
    let calls1 = 0;
    server1.on("POST", "/sync/ws-m1/ops/groupsFull", () => {
      calls1 += 1;
      if (calls1 === 1) return ops(unreadGroups, "0.10.0");
      return g1Second.promise;
    });
    server1.on("POST", "/sync/ws-m1/ops/markRead", ops({ ok: true }, "0.10.0"));
    const feed1 = deferred<Answer>();
    server1.on("GET", feedPath("ws-m1", "0.10.0"), () => feed1.promise);
    server1.on("GET", feedPath("ws-m1", "0.11.0"), held);

    const { data: d1 } = open(server1, "ws-m1");
    d1.subscribe(views.chats, () => {});
    await vi.waitFor(() => expect(d1.state(views.chats).value).not.toBeNull());
    const originalOtherGroup = d1.state(views.chats).value![1]!;

    await d1.markRead("t-1", "m-2", true);
    await vi.waitFor(() => expect(calls1).toBe(2));
    // Optimistically cleared to 0 while refresh is in flight.
    expect(d1.state(views.chats).value![0]!.unreadCount).toBe(0);

    // Feed echoes the markRead at 0.11.0 while groupsFull #2 is in flight.
    feed1.resolve(feed({ cursor: "0.11.0", changed: { chats: ["t-1"] } }));
    await vi.waitFor(() => expect(count(server1, feedPath("ws-m1", "0.11.0"))).toBe(1));
    g1Second.resolve(ops(clearedGroups, "0.11.0"));
    await settled();
    expect(calls1).toBe(2);
    // Unchanged group keeps referential identity via views.chats.carry.
    expect(d1.state(views.chats).value![1]).toBe(originalOtherGroup);
    d1.stop();

    // Ordering 2: feed echo arrives first -> reread starts -> markRead POST resolves while reread is in flight.
    const server2 = testServer();
    const g2Second = deferred<Answer>();
    const markPost = deferred<Answer>();
    let calls2 = 0;
    server2.on("POST", "/sync/ws-m2/ops/groupsFull", () => {
      calls2 += 1;
      if (calls2 === 1) return ops(unreadGroups, "0.10.0");
      return g2Second.promise;
    });
    server2.on("POST", "/sync/ws-m2/ops/markRead", () => markPost.promise);
    const feed2 = deferred<Answer>();
    server2.on("GET", feedPath("ws-m2", "0.10.0"), () => feed2.promise);
    server2.on("GET", feedPath("ws-m2", "0.11.0"), held);

    const { data: d2 } = open(server2, "ws-m2");
    d2.subscribe(views.chats, () => {});
    await vi.waitFor(() => expect(d2.state(views.chats).value).not.toBeNull());

    const marking = d2.markRead("t-1", "m-2", true);
    feed2.resolve(feed({ cursor: "0.11.0", changed: { chats: ["t-1"] } }));
    await vi.waitFor(() => expect(calls2).toBe(2));
    markPost.resolve(ops({ ok: true }, "0.10.0"));
    await marking;
    // Resolving the in-flight feed reread with unreadCount: 0 retires clearing without firing a 3rd groupsFull.
    g2Second.resolve(ops(clearedGroups, "0.11.0"));
    await settled();
    expect(calls2).toBe(2);
    expect(d2.state(views.chats).value![0]!.unreadCount).toBe(0);
    d2.stop();

    // Ordering 3: feed echo's reread ALREADY finished before markRead POST resolves.
    const server3 = testServer();
    const markPost3 = deferred<Answer>();
    let calls3 = 0;
    server3.on("POST", "/sync/ws-m3/ops/groupsFull", () => {
      calls3 += 1;
      return ops(calls3 === 1 ? unreadGroups : clearedGroups, calls3 === 1 ? "0.10.0" : "0.11.0");
    });
    server3.on("POST", "/sync/ws-m3/ops/markRead", () => markPost3.promise);
    const feed3 = deferred<Answer>();
    server3.on("GET", feedPath("ws-m3", "0.10.0"), () => feed3.promise);
    server3.on("GET", feedPath("ws-m3", "0.11.0"), held);

    const { data: d3 } = open(server3, "ws-m3");
    d3.subscribe(views.chats, () => {});
    await vi.waitFor(() => expect(d3.state(views.chats).value).not.toBeNull());

    const marking3 = d3.markRead("t-1", "m-2", true);
    feed3.resolve(feed({ cursor: "0.11.0", changed: { chats: ["t-1"] } }));
    await vi.waitFor(() => expect(calls3).toBe(2));
    await settled();
    markPost3.resolve(ops({ ok: true }, "0.10.0"));
    await marking3;
    await settled();
    expect(calls3).toBe(2);
    expect(d3.state(views.chats).value![0]!.unreadCount).toBe(0);
    d3.stop();
  });

  it("refreshes an open page on journal-only live edit for its replaced objectId even while views.files is stale", async () => {
    const server = testServer();
    let now = "0.10.0";
    let pageCalls = 0;
    server.on("POST", "/sync/ws-live/ops/listFiles", ops(files(["a.md", "obj-1"]), "0.10.0"));
    server.on("POST", "/sync/ws-live/ops/documentRead", () => {
      pageCalls += 1;
      if (pageCalls === 1)
        return ops({ ok: true, path: "a.md", markdown: "# V1", objectId: "obj-1" }, now);
      if (pageCalls === 2)
        return ops({ ok: true, path: "a.md", markdown: "# V2", objectId: "obj-2" }, now);
      return ops({ ok: true, path: "a.md", markdown: "# V2 Live", objectId: "obj-2" }, now);
    });
    const f1 = deferred<Answer>();
    const f2 = deferred<Answer>();
    server.on("GET", feedPath("ws-live", "0.10.0"), () => f1.promise);
    server.on("GET", feedPath("ws-live", "0.11.0"), () => f2.promise);
    server.on("GET", feedPath("ws-live", "0.12.1"), held);

    const { data } = open(server, "ws-live");
    const closeFiles = data.subscribe(views.files, () => {});
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# V1" }),
    );
    // Unsubscribe files so views.files stays stale with obj-1 while page:a.md refreshes to obj-2.
    closeFiles();

    now = "0.11.0";
    f1.resolve(feed({ cursor: "0.11.0", changed: { files: ["obj-1", "obj-2"] } }));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({
        markdown: "# V2",
        objectId: "obj-2",
      }),
    );

    // Journal-only live edit on obj-2 must refresh page:a.md even though stale views.files still lists obj-1.
    now = "0.12.1";
    f2.resolve(feed({ cursor: "0.12.1", changed: { pages: ["obj-2"] } }));
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# V2 Live" }),
    );
    expect(pageCalls).toBe(3);
    data.stop();
  });

  it("conservatively invalidates file-dependent views on path takeover when views.files has no subscriber", async () => {
    const server = testServer();
    let pageCalls = 0;
    server.on(
      "POST",
      "/sync/ws-takeover/ops/listFiles",
      ops(files(["a.md", "obj-a"], ["a.excalidraw", "obj-s"]), "0.10.0"),
    );
    server.on("POST", "/sync/ws-takeover/ops/documentRead", () => {
      pageCalls += 1;
      return ops(
        {
          ok: true,
          path: "a.md",
          markdown: pageCalls === 1 ? "# Old A" : "# New B",
          objectId: pageCalls === 1 ? "obj-a" : "obj-b",
        },
        pageCalls === 1 ? "0.10.0" : "0.11.0",
      );
    });
    server.on(
      "POST",
      "/sync/ws-takeover/ops/readSketch",
      ops(
        {
          ok: true,
          path: "a.excalidraw",
          objectId: "obj-s",
          elements: [],
          appState: {},
          files: {},
          missingAssets: 0,
          readOnly: true,
        },
        "0.10.0",
      ),
    );
    server.on(
      "POST",
      "/sync/ws-takeover/ops/fileChats",
      ops({ ok: true, fileObjectId: "obj-a", threads: [] }, "0.10.0"),
    );

    const takeover = deferred<Answer>();
    server.on("GET", feedPath("ws-takeover", "0.10.0"), () => takeover.promise);
    server.on("GET", feedPath("ws-takeover", "0.11.0"), held);

    const { data } = open(server, "ws-takeover");
    const closeFiles = data.subscribe(views.files, () => {});
    const closePage = data.subscribe(views.page("a.md"), () => {});
    const closeSketch = data.subscribe(views.sketch("a.excalidraw"), () => {});
    const closeFileChats = data.subscribe(views.fileChats("a.md"), () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    await vi.waitFor(() => expect(data.state(views.page("a.md")).value).not.toBeNull());
    await vi.waitFor(() => expect(data.state(views.sketch("a.excalidraw")).value).not.toBeNull());
    await vi.waitFor(() => expect(data.state(views.fileChats("a.md")).value).not.toBeNull());
    closeFiles();
    closePage();
    closeSketch();
    closeFileChats();

    // Another object obj-b takes over path a.md without naming obj-a while views.files has no subscriber.
    takeover.resolve(feed({ cursor: "0.11.0", changed: { files: ["obj-b"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-takeover", "0.11.0"))).toBe(1));

    // Dependent views must be marked stale conservatively so reopening page:a.md fetches obj-b.
    expect(data.state(views.page("a.md")).stale).toBe(true);
    expect(data.state(views.sketch("a.excalidraw")).stale).toBe(true);
    expect(data.state(views.fileChats("a.md")).stale).toBe(true);

    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md"))).toMatchObject({
        value: { kind: "page", markdown: "# New B", objectId: "obj-b" },
        loading: false,
      }),
    );
    expect(pageCalls).toBe(2);
    data.stop();
  });
});

describe("the file list when only file content changes", () => {
  const kept = (...ids: string[]) => ({ files: ids, fileListUnchanged: true });
  /** A workspace whose feed answers each change `say` gives, and whose list answers `lists`, the last one again. */
  function workspace(id: string, lists: (() => Answer | Promise<Answer>)[]) {
    const server = testServer();
    let at = 10;
    let waiting = deferred<Answer>();
    const on = (cursor: number, answer: () => Promise<Answer>) =>
      server.on("GET", feedPath(id, `0.${cursor}.0`), answer);
    on(at, () => waiting.promise);
    let listed = 0;
    server.on("POST", `/sync/${id}/ops/listFiles`, () => {
      const next = lists[Math.min(listed, lists.length - 1)]!;
      listed += 1;
      return next();
    });
    server.on("POST", `/sync/${id}/ops/documentRead`, ({ body }) => {
      const path = (body as { path: string }).path;
      return ops(
        { ok: true, path, markdown: `# ${at}`, objectId: `object-${path[0]}` },
        `0.${at}.0`,
      );
    });
    server.on("POST", `/sync/${id}/ops/fileChats`, () =>
      ops({ ok: true, fileObjectId: "object-a", threads: [] }, `0.${at}.0`),
    );
    for (const name of ["collections", "documentCollections"])
      server.on("POST", `/sync/${id}/ops/${name}`, () =>
        name === "collections"
          ? { status: 200, body: { ok: true, result: { collections: [], nextCursor: null } } }
          : ops({ ok: true, collections: [], nextPath: null }, `0.${at}.0`),
      );
    const { data } = open(server, id);
    return {
      server,
      data,
      reads: (name: string, path?: string) =>
        server.calls.filter(
          (call) =>
            call.path === `/sync/${id}/ops/${name}` &&
            (path === undefined || (call.body as { path: string }).path === path),
        ).length,
      async say(changed: object | "replace") {
        const answered = waiting;
        waiting = deferred<Answer>();
        at += 1;
        on(at, () => waiting.promise);
        answered.resolve(
          feed({
            cursor: `0.${at}.0`,
            ...(changed === "replace" ? { replace: true } : { changed }),
          }),
        );
        await vi.waitFor(() => expect(count(server, feedPath(id, `0.${at}.0`))).toBe(1));
        await settled();
        await settled();
      },
      ready: () => vi.waitFor(() => expect(count(server, feedPath(id, "0.10.0"))).toBe(1)),
    };
  }
  const list = (cursor: string, ...paths: [string, string][]) =>
    ops({ ...files(...paths), settled: true }, cursor);
  const AB: [string, string][] = [
    ["a.md", "object-a"],
    ["b.md", "object-b"],
  ];

  it("keeps the list, reads the changed page, its comments and the Collection lists, and no other page", async () => {
    const { data, reads, say, ready } = workspace("ws-kept", [() => list("0.10.0", ...AB)]);
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    data.subscribe(views.page("a.md"), () => {});
    data.subscribe(views.page("b.md"), () => {});
    data.subscribe(views.fileChats("a.md"), () => {});
    data.subscribe(views.documentCollections, () => {});
    await ready();
    await vi.waitFor(() => expect(data.state(views.documentCollections).value).not.toBeNull());
    await vi.waitFor(() => expect(data.state(views.fileChats("a.md")).value).not.toBeNull());
    const shown = data.state(views.files).value;

    await say(kept("object-a"));
    expect([reads("documentRead", "a.md"), reads("documentRead", "b.md")]).toEqual([2, 1]);
    expect([reads("fileChats"), reads("documentCollections")]).toEqual([2, 2]);
    // A page edited once isn't read for every later edit of another.
    await say(kept("object-b"));
    await say(kept("object-b"));
    expect([reads("documentRead", "a.md"), reads("documentRead", "b.md")]).toEqual([2, 3]);
    expect(reads("fileChats")).toBe(2);
    expect(reads("listFiles")).toBe(1);
    expect(data.state(views.files).value).toBe(shown);

    await say({ files: ["object-c"] });
    expect(reads("listFiles")).toBe(2);
    data.stop();
  });

  it("reads a canvas's changed layout again, open or only saved, while the list stays", async () => {
    const { server, data, reads, say, ready } = workspace("ws-layout", [
      () => list("0.10.0", ...AB),
    ]);
    const plan = newCanvas("Trip");
    let title = "Trip";
    server.on("POST", "/sync/ws-layout/ops/readText", () =>
      ops({ ok: true, path: marker(plan.id), text: print({ ...plan, title }) }, "0.10.0"),
    );
    const layout = views.canvas(plan.id, "object-layout");
    data.subscribe(views.files, () => {});
    const close = data.subscribe(layout, () => {});
    await ready();
    await vi.waitFor(() => expect(data.state(layout).value).toMatchObject({ layout: { title } }));
    title = "Lisbon";
    await say(kept("object-layout"));
    await vi.waitFor(() =>
      expect(data.state(layout)).toMatchObject({ value: { layout: { title } } }),
    );
    expect(data.state(layout).stale).toBeUndefined();

    close();
    title = "Porto";
    await say(kept("object-layout"));
    data.subscribe(layout, () => {});
    await vi.waitFor(() =>
      expect(data.state(layout)).toMatchObject({ value: { layout: { title } } }),
    );
    expect(reads("listFiles")).toBe(1);
    data.stop();
  });

  it("keeps the list and its other pages for a workspace with the list closed", async () => {
    const { data, reads, say, ready } = workspace("ws-closed", [() => list("0.10.0", ...AB)]);
    const close = data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    data.subscribe(views.page("b.md"), () => {});
    await ready();
    close();
    await say(kept("object-a"));
    expect(reads("documentRead", "b.md")).toBe(1);
    data.subscribe(views.files, () => {});
    await settled();
    expect(reads("listFiles")).toBe(1);
    data.stop();
  });

  it("reads an unsettled list again for each change until the server settles it", async () => {
    const { data, reads, say, ready } = workspace("ws-unsettled", [
      () => ops(files(["old.md", "object-a"]), "0.10.0"),
      () => ops(files(["old.md", "object-a"]), "0.11.0"),
      () => list("0.12.0", ["new.md", "object-a"]),
    ]);
    data.subscribe(views.files, () => {});
    await ready();
    expect(data.state(views.files)).toMatchObject({ value: [{ path: "old.md" }], loading: false });
    expect(data.state(views.files).stale).toBeUndefined();
    await say(kept("object-b"));
    expect(reads("listFiles")).toBe(2);
    await say(kept("object-b"));
    expect(reads("listFiles")).toBe(3);
    expect(data.state(views.files).value).toMatchObject([{ path: "new.md" }]);
    await say(kept("object-b"));
    expect(reads("listFiles")).toBe(3);
    data.stop();
  });

  it("reads a list again whose last read failed, the first one or a later one", async () => {
    const refused: Answer = { status: 400, body: { ok: false, error: "no", code: "bad_request" } };
    const { data, reads, say } = workspace("ws-failed", [
      () => refused,
      () => list("0.11.0", ...AB),
      () => refused,
      () => list("0.13.0", ...AB, ["c.md", "object-c"]),
    ]);
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() => expect(data.state(views.page("a.md")).value).not.toBeNull());
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).problem).not.toBeNull());
    await say(kept("object-b"));
    expect(data.state(views.files)).toMatchObject({ problem: null, value: [{}, {}] });
    await say({ files: ["object-c"] });
    expect(data.state(views.files).problem).not.toBeNull();
    await say(kept("object-b"));
    expect(reads("listFiles")).toBe(4);
    expect(data.state(views.files).value).toHaveLength(3);
    data.stop();
  });

  it("reads a list again whose read failed after the feed replaced everything", async () => {
    const refused: Answer = { status: 400, body: { ok: false, error: "no", code: "bad_request" } };
    const { data, reads, say, ready } = workspace("ws-replaced", [
      () => list("0.10.0", ...AB),
      () => refused,
      () => list("0.12.0", ...AB),
    ]);
    data.subscribe(views.files, () => {});
    await ready();
    await say("replace");
    expect(data.state(views.files)).toMatchObject({ value: null, problem: "refused" });
    await say(kept("object-b"));
    expect(reads("listFiles")).toBe(3);
    expect(data.state(views.files)).toMatchObject({ problem: null, value: [{}, {}] });
    data.stop();
  });

  it.each([
    ["settles", true, 2],
    ["leaves unsettled", false, 3],
  ])("a read on its way when content changes, which it %s", async (_name, settles, expected) => {
    const reading = deferred<Answer>();
    const { data, reads, say, ready } = workspace(`ws-way-${expected}`, [
      () => list("0.10.0", ...AB),
      () => reading.promise,
      () => list("0.12.0", ...AB),
    ]);
    data.subscribe(views.files, () => {});
    await ready();
    await say({ files: ["object-c"] });
    await say(kept("object-b"));
    reading.resolve(settles ? list("0.11.0", ...AB) : ops(files(...AB), "0.11.0"));
    await vi.waitFor(() => expect(data.state(views.files).loading).toBe(false));
    await settled();
    await settled();
    expect(reads("listFiles")).toBe(expected);
    data.stop();
  });

  it("refuses an answer whose mark isn't true", async () => {
    const { data, reads, say, ready } = workspace("ws-mark", [() => list("0.10.0", ...AB)]);
    data.subscribe(views.files, () => {});
    await ready();
    await expect(
      Promise.race([
        say({ files: ["object-a"], fileListUnchanged: "yes" }).then(() => "read"),
        new Promise((resolve) => setTimeout(resolve, 200, "refused")),
      ]),
    ).resolves.toBe("refused");
    expect(reads("listFiles")).toBe(1);
    data.stop();
  });
});
