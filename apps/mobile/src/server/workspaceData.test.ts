import { marker, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount, type StoredSignIn } from "./account";
import { createCacheRows } from "./cacheRows";
import { signedIn as testSignIn } from "./testApps";
import { keptDisk } from "./testKeptDisk";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";
import {
  cacheScope,
  createReadCache,
  createWorkspaceData,
  BUSY_RETRIES,
  BUSY_WAITS_MS,
  LIVE_READ_MS,
  MARK_WAITS_MS,
  PREFETCH_MAX,
  views,
  type ReadCache,
  type View,
  type WorkspaceData,
} from "./workspaceData";
import { COPY_READ_HOLDS_MS, COPY_READS_AT_ONCE } from "./readLane";
import { FEED_HOLD_MS } from "./workspaceReads";

type Server = ReturnType<typeof testServer>;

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
      lane: "chat",
      messageCount: 1,
      unreadCount: 0,
      updatedAtMs: 1,
    })),
  })),
});
/** `result` as a server answers it for a request's arguments: with only the threads it asks for, when it names any. */
const asked = (result: { ok: boolean; groups: { threads: { id: string }[] }[] }, body: unknown) => {
  const { threads } = body as { threads?: string[] };
  return {
    ...result,
    groups: result.groups.map((group) => ({
      ...group,
      threads: group.threads.filter(({ id }) => !threads || threads.includes(id)),
    })),
  };
};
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
const cutOff: Answer = {
  status: 200,
  bytes: new TextEncoder().encode('{"ok":true,"cursor":"0.5.'),
};

/** Lets every answer already given reach the store: no timer, only the macrotask after the answers' callbacks. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const count = (server: Server, path: string) =>
  server.calls.filter((call) => call.path === path).length;

function open(
  server: Server,
  workspaceId = "ws-a",
  cache: ReadCache = createReadCache(),
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
) {
  const data = createWorkspaceData({
    signIn: testSignIn(server),
    workspaceId,
    cache,
    ...(sleep ? { sleep } : {}),
  });
  data.resume();
  return { data, cache };
}

describe("a workspace's reads", () => {
  const BUSY: Answer = { status: 503, body: { ok: false, code: "server_busy" } };

  it("drops a picture binding when the next read omits its ID at the same path and object", async () => {
    const server = testServer();
    const view = views.thread("room");
    const response = thread("room", "Which design?");
    const attachment = { pathHint: "Plan.png", objectId: "plan" };
    server.on(
      "POST",
      "/sync/ws-a/ops/chat",
      ops(
        {
          ...response,
          messages: [{ ...response.messages[0], attachments: [attachment] }],
        },
        "0.1.1",
      ),
    );
    const { value } = await view.read(
      testSignIn(server).client,
      "ws-a",
      new AbortController().signal,
    );
    if (value.kind !== "thread") throw new Error("Missing thread");
    const withId = { ...attachment, attachmentId: "file-1" };
    const restored = view.codec.safeParse({
      ...value,
      messages: [{ ...value.messages[0], attachments: [withId] }],
    });
    if (!restored.success || restored.data.kind !== "thread")
      throw new Error("Missing saved thread");
    expect(restored.data.messages[0]?.attachments).toEqual([withId]);
    expect(view.carry?.(restored.data, value)).toEqual(value);
    expect(view.carry?.(value, restored.data)).toEqual(restored.data);
  });

  it("show a busy server's failure once its reads again fail too, and wait for Try again", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, BUSY);
    const waits: number[] = [];
    const { data } = open(server, "ws-a", createReadCache(), async (ms) => void waits.push(ms));
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).problem).toBe("server-busy"));
    expect(waits).toEqual([1000, 3000, 6000, 6000]);
    expect(data.state(views.files)).toMatchObject({ loading: false, failures: 1 });
    await settled();
    const sends = 1 + BUSY_WAITS_MS.length;
    expect(count(server, path)).toBe(sends);
    data.retry(views.files);
    await vi.waitFor(() => expect(count(server, path)).toBe(2 * sends));
    await vi.waitFor(() => expect(data.state(views.files).failures).toBe(2));
  });

  it("load without a failure when the relay is busy for 10 s, as while it opens its copy", async () => {
    const server = testServer();
    let waited = 0;
    server.on("POST", "/sync/ws-a/ops/listFiles", () =>
      waited < 10_000 ? BUSY : ops(files(["a.md", "object-a"]), "0.1.1"),
    );
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const { data } = open(server, "ws-a", createReadCache(), async (ms) => {
      waited += ms;
    });
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).loading).toBe(false));
    expect(data.state(views.files)).toMatchObject({
      value: [{ path: "a.md" }],
      problem: null,
      failures: 0,
    });
    data.stop();
  });

  it.each<[string, Answer[], number]>([
    ["a 502", [{ status: 502 }], 1 + BUSY_RETRIES],
    ["a 503 without the relay's code", [{ status: 503, body: { ok: false } }], 1 + BUSY_RETRIES],
    ["a 502 after two refusals", [BUSY, BUSY, { status: 502 }], 1 + BUSY_RETRIES],
    ["a 429 with the relay's code", [{ ...BUSY, status: 429 }], 1],
    ["no answer", ["offline"], 1],
  ])("show the failure of %s without the relay's longer waits", async (_, answers, sends) => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    server.on("POST", path, ...answers);
    const { data } = open(server, "ws-a", createReadCache(), async () => {});
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).failures).toBe(1));
    await settled();
    expect(count(server, path)).toBe(sends);
    data.stop();
  });

  it.each(["the screen closes", "the workspace is switched"])(
    "are not sent again once %s during a longer wait",
    async (end) => {
      const server = testServer();
      const path = "/sync/ws-a/ops/listFiles";
      server.on("POST", path, BUSY);
      let over = () => {};
      let ended = false;
      const { data } = open(server, "ws-a", createReadCache(), async (ms, signal) => {
        if (ms <= 3000) return;
        await new Promise<void>((resolve, reject) => {
          over = resolve;
          signal.addEventListener("abort", () => {
            ended = true;
            reject(new Error("aborted"));
          });
        });
      });
      const close = data.subscribe(views.files, () => {});
      await vi.waitFor(() => expect(count(server, path)).toBe(3));
      await settled();
      expect(data.state(views.files)).toMatchObject({ loading: true, problem: null });
      if (end === "the screen closes") close();
      else {
        data.stop();
        expect(ended).toBe(true);
      }
      over();
      await settled();
      expect(count(server, path)).toBe(3);
      data.stop();
    },
  );

  /** The store's waits, each running until something ends it. */
  function waiting() {
    const waits: number[] = [];
    const sleep = (ms: number, signal: AbortSignal) => {
      waits.push(ms);
      return new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    return { waits, sleep };
  }

  it.each<[string, (data: WorkspaceData, screen: { close(): void; open(): void }) => void]>([
    ["a tap on Try again", (data) => data.retry(views.files)],
    ["Try again for all that failed", (data) => data.retryFailed()],
    [
      "a return to the screen",
      (_, screen) => {
        screen.close();
        screen.open();
      },
    ],
    [
      "an unlock",
      (data) => {
        data.pause();
        data.resume();
      },
    ],
  ])("go at once, and only once, at %s during a wait", async (_, act) => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    const second = deferred<Answer>();
    const loaded = ops(files(["a.md", "object-a"]), "0.1.1");
    server.on("POST", path, BUSY, () => second.promise, loaded);
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const { waits, sleep } = waiting();
    const { data } = open(server, "ws-a", createReadCache(), sleep);
    let close = () => {};
    const screen = {
      open: () => void (close = data.subscribe(views.files, () => {})),
      close: () => close(),
    };
    screen.open();
    await vi.waitFor(() => expect(waits).toEqual([1000]));
    act(data, screen);
    act(data, screen);
    await settled();
    expect(count(server, path)).toBe(2);
    // Now the read is on its way.
    act(data, screen);
    await settled();
    expect(count(server, path)).toBe(2);
    expect(server.calls.at(-1)!.signal.aborted).toBe(false);
    second.resolve(BUSY);
    await vi.waitFor(() => expect(waits).toEqual([1000, 1000]));
    act(data, screen);
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    expect(count(server, path)).toBe(3);
    expect(data.state(views.files)).toMatchObject({ problem: null, failures: 0 });
    data.stop();
  });

  it("end a refresh that waits with the read that replaces its own", async () => {
    const server = testServer();
    const answer = deferred<Answer>();
    server.on("POST", "/sync/ws-a/ops/listFiles", BUSY, () => answer.promise);
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const { waits, sleep } = waiting();
    const { data } = open(server, "ws-a", createReadCache(), sleep);
    data.subscribe(views.files, () => {});
    const pulled = vi.fn();
    void data.refresh(views.files).then(pulled);
    await vi.waitFor(() => expect(waits).toEqual([1000]));
    void data.refresh(views.files);
    await settled();
    expect(pulled).not.toHaveBeenCalled();
    answer.resolve(ops(files(["a.md", "object-a"]), "0.1.1"));
    await vi.waitFor(() => expect(pulled).toHaveBeenCalled());
    expect(data.state(views.files).value).not.toBeNull();
    data.stop();
  });

  it("end the wait, and the refresh behind it, of a view that is let go", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-a/ops/readText", BUSY);
    server.on("POST", "/sync/ws-a/ops/documentRead", BUSY);
    const { waits, sleep } = waiting();
    const { data } = open(server, "ws-a", createReadCache(), sleep);
    // The canvas must be confirmed, so closing it lets it go. The page goes when it is dropped, as after a delete.
    const [canvas, page] = [views.canvas("canvas-1", "object-1"), views.page("a.md")];
    const closes = [canvas, page].map((view) => data.subscribe(view as View<unknown>, () => {}));
    const [canvasRead, pageRead] = [vi.fn(), vi.fn()];
    void data.refresh(canvas).then(canvasRead);
    void data.refresh(page).then(pageRead);
    await vi.waitFor(() => expect(waits).toEqual([1000, 1000]));
    const sent = server.calls.length;
    for (const close of closes) close();
    await settled();
    expect(canvasRead).toHaveBeenCalled();
    expect(pageRead).not.toHaveBeenCalled();
    data.invalidate(page, true);
    await settled();
    expect(pageRead).toHaveBeenCalled();
    expect(server.calls).toHaveLength(sent);
    data.stop();
  });

  it("ask the relay for no more at once than it serves, the screen on top first", async () => {
    const server = testServer();
    let reading = 0;
    let refused = 0;
    let order: string[] = [];
    const serve = (path: string, answer: () => object) =>
      server.on("POST", `/sync/ws-a/ops/${path}`, async ({ body }) => {
        order.push(path === "chat" && "threadId" in (body as object) ? "thread" : path);
        if (reading >= 4) {
          refused += 1;
          return BUSY;
        }
        reading += 1;
        await settled();
        reading -= 1;
        return ops(answer(), "0.1.1");
      });
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    serve("listFiles", () => ({ ...files(["a.md", "object-a"]), settled: true }));
    serve("groupsFull", () => groups(["group", ["room"]]));
    serve("documentRead", () => ({ ok: true, path: "a.md", markdown: "a", objectId: "object-a" }));
    serve("fileChats", () => ({ ok: true, fileObjectId: "object-a", threads: [] }));
    serve("chat", () => thread("room", "Hello"));
    const { data } = open(server, "ws-a", createReadCache(), async () => {});
    const top = views.thread("room");
    // The thread was open before too, so the store has known it for longer than the screens under it.
    data.subscribe(top, () => {})();
    const all = [views.files, views.chats, views.page("a.md"), views.fileChats("a.md"), top];
    for (const view of all) data.subscribe(view as View<unknown>, () => {});
    const loaded = () =>
      vi.waitFor(() => {
        for (const view of all)
          expect(data.state(view as View<unknown>)).toMatchObject({
            loading: false,
            problem: null,
          });
      });
    await loaded();
    order = [];
    for (const view of all) void data.refresh(view as View<unknown>);
    await loaded();
    expect(order).toHaveLength(5);
    expect(order[0]).toBe("thread");
    expect(refused).toBe(0);
    data.stop();
  });

  /** Four pages whose reads hold every place, and what was sent after them. */
  async function full() {
    const server = testServer();
    const { data } = open(server);
    server.on("POST", "/sync/ws-a/ops/documentRead", held);
    for (let n = 0; n < 4; n += 1) data.subscribe(views.page(`held-${n}.md`), () => {});
    await vi.waitFor(() => expect(server.calls).toHaveLength(4));
    const page = (path: string) =>
      ops({ ok: true, path, markdown: path, objectId: `object-${path}` }, "0.1.1");
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    server.on("POST", "/sync/ws-a/ops/documentRead", ({ body }) =>
      page((body as { path: string }).path),
    );
    const sent = () =>
      server.calls.slice(4).flatMap(({ body }) => (body as { path: string })?.path ?? []);
    return { data, sent };
  }

  it("go in the order they were last asked for, by opening a screen or by Try again", async () => {
    const { data, sent } = await full();
    const [asked, newer] = [views.page("asked.md"), views.page("newer.md")];
    data.subscribe(asked, () => {});
    data.subscribe(newer, () => {});
    void data.refresh(asked);
    await vi.waitFor(() => expect(data.state(newer).value).not.toBeNull());
    expect(sent()).toEqual(["asked.md", "newer.md"]);
    data.stop();
  });

  it("are not sent once the last screen closes, and are when it opens again", async () => {
    const { data, sent } = await full();
    const [closed, shared] = [views.page("closed.md"), views.page("shared.md")];
    const [tapped, retried] = [views.page("tapped.md"), views.page("retried.md")];
    const close = data.subscribe(closed, () => {});
    const closeOne = data.subscribe(shared, () => {});
    data.subscribe(shared, () => {});
    closeOne();
    close();
    // Wanted again before their turn, as by a press on a row, whether or not its screen then opens.
    data.subscribe(retried, () => {})();
    data.retry(retried);
    data.subscribe(tapped, () => {})();
    data.prefetch(tapped);
    await vi.waitFor(() => expect(data.state(shared).value).not.toBeNull());
    expect(sent()).toEqual(["tapped.md", "retried.md", "shared.md"]);
    data.subscribe(tapped, () => {});
    expect(data.state(tapped)).toMatchObject({ value: { kind: "page" }, loading: false });
    expect(data.state(closed).loading).toBe(false);
    data.subscribe(closed, () => {});
    await vi.waitFor(() => expect(data.state(closed).value).toMatchObject({ kind: "page" }));
    data.stop();
  });

  it("still owe a sketch its change from during a Save when both canvases close before the read is sent", async () => {
    const server = testServer();
    const view = views.sketch("plan.excalidraw");
    let edit = 1;
    server.on("POST", "/sync/ws-a/ops/readSketch", () => {
      const scene = { path: "plan.excalidraw", objectId: "plan", elements: [], files: {} };
      return ops({ ok: true, ...scene, appState: { edit }, missingAssets: 0 }, `0.${edit}.1`);
    });
    const change = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.1.1"), () => change.promise);
    server.on("GET", feedPath("ws-a", "0.2.1"), held);
    server.on("POST", "/sync/ws-a/ops/documentRead", held);
    const reads = () => count(server, "/sync/ws-a/ops/readSketch");
    const { data, cache } = open(server);
    const canvases = [data.subscribe(view, () => {}), data.subscribe(view, () => {})];
    await vi.waitFor(() => expect(data.state(view).value).toMatchObject({ appState: { edit: 1 } }));
    for (let n = 0; n < 4; n += 1) data.subscribe(views.page(`held-${n}.md`), () => {});
    await vi.waitFor(() => expect(count(server, "/sync/ws-a/ops/documentRead")).toBe(4));

    const saved = data.holdFeedReads(view);
    edit = 2;
    change.resolve(feed({ cursor: "0.2.1", changed: { files: ["plan"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.2.1"))).toBe(1));
    expect(data.state(view).loading).toBe(false);
    saved();
    expect(data.state(view).loading).toBe(true);
    for (const close of canvases) close();
    await vi.waitFor(() => expect(data.state(view).loading).toBe(false));
    expect(reads()).toBe(1);
    expect(cache.get(cacheScope(testSignIn(server), "ws-a"), view.id)?.stale).toBe(true);
    // A canvas that opens again must not let a person draw on the old ink.
    expect(data.state(view).stale).toBe(true);

    data.subscribe(view, () => {});
    await vi.waitFor(() => expect(data.state(view).value).toMatchObject({ appState: { edit: 2 } }));
    expect(reads()).toBe(2);
    data.stop();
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
    expect(cache.get(cacheScope(testSignIn(server), "ws-a"), "fileList")).toBeUndefined();
    expect(server.paths().some((path) => path.startsWith("GET /sync/ws-a/"))).toBe(false);
  });
});

describe("workspace read-ahead during a lost connection", () => {
  const cursor = "0.1.1";
  const changes = feedPath("ws-a", cursor);
  const probe = `/sync/ws-a/ops/changes?since=${cursor}&hold=0`;
  const document = "/sync/ws-a/ops/documentRead";
  const page = ({ body }: { body: unknown }) => {
    const { path } = body as { path: string };
    return ops({ ok: true, path, markdown: path }, cursor);
  };
  function cached(server: Server, probes = true, since: string | null = cursor) {
    const signIn = testSignIn(server);
    const cache = createReadCache();
    const scope = cacheScope(signIn, "ws-a");
    cache.set(scope, { view: views.files, value: [], cursor: since, stale: false });
    const backoff = deferred<void>();
    const data = createWorkspaceData({
      signIn,
      workspaceId: "ws-a",
      cache,
      probes,
      sleep: () => backoff.promise,
    });
    data.resume();
    return { data, backoff };
  }

  it("keeps the queued pages through an outage and fills the bucket on the feed's own retry", async () => {
    const server = testServer();
    server.on("GET", changes, held);
    server.on("GET", probe, "offline", feed({ cursor, changed: {} }));
    server.on("POST", document, "offline", "offline", page);
    const { data, backoff } = cached(server);
    data.prefetchPages(Array.from({ length: 120 }, (_, i) => `${i}.md`));
    await settled();
    expect(data.feed().reach).toBe("offline");
    expect(count(server, document)).toBe(2);
    expect(count(server, probe)).toBe(1);

    backoff.resolve();
    await settled();
    expect(count(server, probe)).toBe(2);
    expect(count(server, document)).toBe(2 + PREFETCH_MAX);
    expect(data.state(views.page("2.md")).value).toMatchObject({ markdown: "2.md" });
    data.stop();
  });

  it.each(["retry", "resume"])(
    "waits for a real answer after %s interrupts a probe",
    async (action) => {
      const server = testServer();
      const answer = deferred<Answer>();
      server.on("GET", changes, held, action === "resume" ? () => answer.promise : held, held);
      server.on("GET", probe, held, () => answer.promise);
      server.on("POST", document, page);
      const { data } = cached(server);
      data.suspect();
      data.prefetchAhead([views.page("a.md")]);
      if (action === "retry") data.retryFeed();
      else {
        data.pause();
        data.resume();
      }
      data.prefetchPages(["b.md"]);
      await settled();
      expect(count(server, document)).toBe(0);

      answer.resolve(feed({ cursor, changed: {} }));
      await settled();
      expect(count(server, document)).toBe(2);
      expect(count(server, probe)).toBe(action === "retry" ? 2 : 1);
      data.stop();
    },
  );

  it("lets a screen read while offline and restarts read-ahead even when the server declines it", async () => {
    const server = testServer();
    server.on("GET", changes, "offline");
    server.on("POST", document, { status: 403 }, page);
    const { data } = cached(server);
    await settled();
    data.prefetchPages(["later.md"]);
    expect(count(server, document)).toBe(0);
    data.subscribe(views.page("open.md"), () => {});
    await settled();
    expect(data.state(views.page("open.md")).problem).toBe("refused");
    expect(data.state(views.page("later.md")).value).toMatchObject({ markdown: "later.md" });
    data.stop();
  });

  it.each([
    { probes: false, since: cursor },
    { probes: true, since: null },
  ])("doesn't wait for an unavailable probe with %o", async ({ probes, since }) => {
    const server = testServer();
    server.on("GET", changes, held);
    server.on("POST", document, "offline", "offline", page);
    const { data } = cached(server, probes, since);
    data.prefetchPages(["a.md", "b.md", "c.md"]);
    await settled();
    expect(data.state(views.page("c.md")).value).toMatchObject({ markdown: "c.md" });
    expect(count(server, probe)).toBe(0);
    data.stop();
  });
});

describe("what a read answers", () => {
  it("keeps the old page as stale after a failed post-write refresh and reads it on return", async () => {
    const server = testServer();
    const page = views.page("a.md");
    const read = (markdown: string) => ops({ ok: true, path: "a.md", markdown }, "0.1.1");
    server.on("POST", "/sync/ws-a/ops/documentRead", read("Before"), "offline", read("After"));
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const { data, cache } = open(server);
    const scope = cacheScope(testSignIn(server), "ws-a");
    const leave = data.subscribe(page, () => {});
    await vi.waitFor(() => expect(data.state(page).value).toMatchObject({ markdown: "Before" }));
    await data.refresh(page, { invalidate: true });
    expect(data.state(page)).toMatchObject({
      value: { markdown: "Before" },
      stale: true,
      problem: "offline",
    });
    expect(cache.get(scope, page.id)?.stale).toBe(true);
    leave();
    data.subscribe(page, () => {});
    await vi.waitFor(() => expect(data.state(page).value).toMatchObject({ markdown: "After" }));
    expect(data.state(page).stale).toBeFalsy();
    expect(cache.get(scope, page.id)?.stale).toBe(false);
    data.stop();
  });

  it("does not clear the stale mark when another read supersedes the post-write refresh", async () => {
    const server = testServer();
    const page = views.page("a.md");
    const read = (markdown: string) => ops({ ok: true, path: "a.md", markdown }, "0.1.1");
    const first = deferred<Answer>();
    const second = deferred<Answer>();
    const path = "/sync/ws-a/ops/documentRead";
    server.on(
      "POST",
      path,
      read("Before"),
      () => first.promise,
      () => second.promise,
    );
    server.on("GET", feedPath("ws-a", "0.1.1"), held);
    const { data } = open(server);
    await data.refresh(page);
    const pending = data.refresh(page, { invalidate: true });
    await vi.waitFor(() => expect(count(server, path)).toBe(2));
    const newer = data.refresh(page);
    first.resolve(read("Superseded"));
    await pending;
    expect(data.state(page)).toMatchObject({ value: { markdown: "Before" }, stale: true });
    second.resolve(read("After"));
    await newer;
    expect(data.state(page).value).toMatchObject({ markdown: "After" });
    expect(data.state(page).stale).toBeFalsy();
    data.stop();
  });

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
    expect(JSON.stringify(cache.entries(cacheScope(testSignIn(server), "ws-b")))).not.toContain(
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
      signIn: testSignIn(server),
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
    expect(cache.entries(cacheScope(testSignIn(server), "ws-a"))).toEqual([]);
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
    server.on("POST", "/sync/ws-a/ops/groupsFull", ({ body }) =>
      ops(asked(groups(["channel-1", ["thread-1"]], ["channel-2", ["thread-2"]]), body), now),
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
        JSON.stringify(["groupsFull", { threads: ["thread-1"] }]),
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

  it("puts a file's open comments in doubt at once when a chat or the file changes, until a newer answer", async () => {
    const server = testServer();
    const mine = { id: "mine", title: "", updatedAtMs: 1, ownerOnly: true };
    const chats = (cursor: string, ...threads: object[]) =>
      ops({ ok: true, fileObjectId: "object-a", threads }, cursor);
    const asks: ReturnType<typeof deferred<Answer>>[] = [];
    server.on("POST", "/sync/ws-a/ops/fileChats", () => {
      asks.push(deferred<Answer>());
      return asks.at(-1)!.promise;
    });
    const feeds = [2, 3, 4].map(() => deferred<Answer>());
    feeds.forEach((each, n) =>
      server.on("GET", feedPath("ws-a", `0.${n + 2}.0`), () => each.promise),
    );
    server.on("GET", feedPath("ws-a", "0.5.0"), held);
    const { data } = open(server, "ws-a");
    const view = views.fileChats("a.md");
    // What a screen says of it each time it hears of a change.
    const said: string[] = [];
    const say = () => {
      const { value, stale, problem } = data.state(view);
      const now = value && !stale && !problem && value.threads[0]?.ownerOnly ? "only" : "none";
      if (now !== said.at(-1)) said.push(now);
    };
    data.subscribe(view, say);
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    asks[0]!.resolve(chats("0.2.0", mine));
    await vi.waitFor(() => expect(said).toEqual(["none", "only"]));

    // The file moved. Nothing says it's still so until the read that follows answers.
    feeds[0]!.resolve(feed({ cursor: "0.3.0", changed: { files: ["object-a"] } }));
    await vi.waitFor(() => expect(asks).toHaveLength(2));
    expect(said.at(-1)).toBe("none");
    asks[1]!.resolve(chats("0.3.0", mine));
    await vi.waitFor(() => expect(said.at(-1)).toBe("only"));

    // A change while a regular read is on its way: that read's older answer doesn't count.
    data.retry(view);
    await vi.waitFor(() => expect(asks).toHaveLength(3));
    expect(said.at(-1)).toBe("only");
    feeds[1]!.resolve(feed({ cursor: "0.4.0", changed: { chats: ["other"] } }));
    await vi.waitFor(() => expect(said.at(-1)).toBe("none"));
    const before = said.length;
    asks[2]!.resolve(chats("0.3.0", mine));
    await vi.waitFor(() => expect(asks).toHaveLength(4));
    asks[3]!.resolve(chats("0.4.0"));
    await vi.waitFor(() => expect(data.state(view).value?.threads).toEqual([]));
    expect(said).toHaveLength(before);
  });

  it("puts a file's open comments in doubt at once when a new file list shows a move before the feed does", async () => {
    const server = testServer();
    server.on(
      "POST",
      "/sync/ws-a/ops/listFiles",
      ops(files(["a.md", "object-a"]), "0.2.0"),
      ops(files(["Team/a.md", "object-a"]), "0.3.0"),
    );
    const later = deferred<Answer>();
    const mine = { id: "mine", title: "", updatedAtMs: 1, ownerOnly: true };
    let asked = 0;
    server.on("POST", "/sync/ws-a/ops/fileChats", () =>
      (asked += 1) === 1
        ? ops({ ok: true, fileObjectId: "object-a", threads: [mine] }, "0.2.0")
        : later.promise,
    );
    server.on("GET", feedPath("ws-a", "0.2.0"), held);
    const { data } = open(server, "ws-a");
    const view = views.fileChats("a.md");
    data.subscribe(views.files, () => {});
    data.subscribe(view, () => {});
    await vi.waitFor(() => expect(data.state(view).value).not.toBeNull());
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());

    expect(data.state(view).stale).toBeFalsy();

    data.retry(views.files);
    await vi.waitFor(() => expect(asked).toBe(2));
    expect(data.state(view).stale).toBe(true);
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
    const scope = cacheScope(testSignIn(server), "ws-a");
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

describe("the chat list as the feed names threads", () => {
  const path = "/sync/ws-a/ops/groupsFull";
  type Row = {
    id: string;
    title: string;
    lane?: string;
    messageCount: number;
    unreadCount: number;
  };
  const row = (id: string, unreadCount = 0, lane = "chat"): Row => ({
    id,
    title: `Title ${id}`,
    lane,
    messageCount: 3 + unreadCount,
    unreadCount,
  });

  /** A server that answers what its list holds as each request arrives, and wakes the feed on each `change`. */
  function chatServer(old = false) {
    const server = testServer();
    const names = new Map([
      ["g1", "Plans"],
      ["g2", "Trips"],
    ]);
    const lists = new Map<string, Row[]>([
      ["g1", [row("a", 2), row("b", 0, "posts"), row("c")]],
      ["g2", [row("d", 1, "posts"), row("e")]],
    ]);
    let seq = 1;
    let waiting = deferred<Answer>();
    const cursor = () => `0.${seq}.0`;
    const now = (body: unknown) => {
      if (old && Object.hasOwn(body as object, "threads"))
        return { status: 400, body: { ok: false, code: "bad_request" } };
      const all = [...lists].map(([id, threads]) => ({
        ...groups([id, []]).groups[0]!,
        name: names.get(id)!,
        threadCount: threads.length,
        threads: threads.map((each) => ({ ...each, updatedAtMs: 1 })),
      }));
      return ops(asked({ ok: true, groups: all }, body), cursor());
    };
    server.on("POST", path, ({ body }) => now(body));
    server.on("GET", feedPath("ws-a", cursor()), () => waiting.promise);
    return {
      server,
      names,
      lists,
      now,
      change(...chats: string[]) {
        seq += 1;
        const last = waiting;
        waiting = deferred();
        const next = waiting;
        server.on("GET", feedPath("ws-a", cursor()), () => next.promise);
        last.resolve(feed({ cursor: cursor(), changed: { chats } }));
      },
      asks: () =>
        server.calls
          .filter((call) => call.path === path)
          .map((call) => (call.body as { threads?: string[] }).threads?.slice().sort() ?? "all"),
    };
  }
  /** Each chat without the order of its threads, which nothing shows. */
  const shown = (value: readonly { threadIds: readonly string[] }[] | null | undefined) =>
    value?.map((group) =>
      Object.fromEntries(
        Object.entries(group).map(([key, each]) => [
          key,
          Array.isArray(each) ? [...each].sort() : each,
        ]),
      ),
    );
  /** Waits for the store to show what a whole read answers now. */
  async function showsAll({ server }: ReturnType<typeof chatServer>, data: WorkspaceData) {
    await vi.waitFor(async () => {
      expect(data.state(views.chats)).toMatchObject({ loading: false, problem: null });
      // Asked of the route itself, so it isn't one of the phone's reads.
      const whole = await views.chats.read(
        testSignIn({ ...server, fetch: wholeFetch(server) }).client,
        "ws-a",
        new AbortController().signal,
      );
      expect(shown(data.state(views.chats).value)).toEqual(shown(whole.value));
    });
  }
  const wholeFetch =
    (server: Server): Server["fetch"] =>
    async (url, init) => {
      const before = server.calls.length;
      const answer = server.fetch(url, init);
      server.calls.splice(before, 1);
      return answer;
    };

  it("asks only for those threads, and shows what a whole read would", async () => {
    const chat = chatServer();
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);

    // A message, a thread read elsewhere, and a new thread.
    const [plans, trips] = [chat.lists.get("g1")!, chat.lists.get("g2")!];
    plans[2] = row("c", 1);
    chat.change("c");
    await showsAll(chat, data);
    plans[0] = row("a");
    chat.change("a");
    await showsAll(chat, data);
    trips.unshift(row("f", 1, "posts"));
    chat.change("f");
    await showsAll(chat, data);
    // A move, a delete, and a rename that the feed left unnamed beside a named thread.
    trips.push(plans.splice(1, 1)[0]!);
    chat.change("b");
    await showsAll(chat, data);
    trips.splice(1, 1);
    chat.names.set("g1", "Launch");
    chat.change("d");
    await showsAll(chat, data);
    // A deleted chat, with a comment on a file, which is in no chat.
    chat.lists.delete("g1");
    chat.change("a", "c", "file-comment");
    await showsAll(chat, data);
    expect(chat.asks()).toEqual([
      "all",
      ["c"],
      ["a"],
      ["f"],
      ["b"],
      ["d"],
      ["a", "c", "file-comment"],
    ]);
    data.stop();
  });

  it("reads the whole list when the feed names no thread, a chat is new, or the count is off", async () => {
    const chat = chatServer();
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    chat.names.set("g2", "Journeys");
    chat.change();
    await showsAll(chat, data);
    chat.names.set("g3", "Food");
    chat.lists.set("g3", [row("x", 1), row("y", 1)]);
    chat.change("x");
    await showsAll(chat, data);
    chat.lists.get("g3")!.pop();
    chat.change("a");
    await showsAll(chat, data);
    expect(chat.asks()).toEqual(["all", "all", ["x"], "all", ["a"], "all"]);
    data.stop();
  });

  it("keeps every thread named while a read is on its way, and after one fails", async () => {
    const chat = chatServer();
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    const plans = chat.lists.get("g1")!;

    // The first answer holds only `a`, though its cursor says the server had reached `c` and `e` too.
    const slow = deferred<Answer>();
    chat.server.on("POST", path, () => slow.promise);
    plans[0] = row("a", 5);
    chat.change("a");
    await vi.waitFor(() => expect(chat.asks()).toHaveLength(2));
    plans[2] = row("c", 1);
    chat.change("c");
    chat.lists.get("g2")![1] = row("e", 4);
    chat.change("e");
    await settled();
    chat.server.on("POST", path, ({ body }) => chat.now(body));
    slow.resolve(chat.now({ threads: ["a"] }));
    await vi.waitFor(() => expect(chat.asks()).toHaveLength(3));
    await showsAll(chat, data);
    expect(chat.asks()).toEqual(["all", ["a"], ["c", "e"]]);

    chat.server.on("POST", path, "offline");
    plans[0] = row("a", 6);
    chat.change("a");
    await vi.waitFor(() => expect(data.state(views.chats).problem).toBe("offline"));
    chat.server.on("POST", path, ({ body }) => chat.now(body));
    plans[2] = row("c", 2);
    chat.change("c");
    await showsAll(chat, data);
    expect(chat.asks().slice(3)).toEqual([["a"], "all"]);
    data.stop();
  });

  it("loses no thread when its read waits behind others, is replaced, or is given up", async () => {
    const chat = chatServer();
    const { data } = open(chat.server);
    let close = data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    const [plans, trips] = [chat.lists.get("g1")!, chat.lists.get("g2")!];
    const pages = "/sync/ws-a/ops/documentRead";
    chat.server.on("POST", pages, held);
    /** Takes every place, then has the feed name each thread while the list's read waits. */
    async function changeWhileFull(...threads: string[]) {
      const before = count(chat.server, pages);
      for (let n = 0; n < 4; n += 1) data.subscribe(views.page(`${before + n}.md`), () => {});
      await vi.waitFor(() => expect(count(chat.server, pages)).toBe(before + 4));
      const asks = chat.asks().length;
      for (const id of threads) {
        chat.change(id);
        await vi.waitFor(() => expect(data.state(views.chats).loading).toBe(true));
        await settled();
      }
      expect(chat.asks()).toHaveLength(asks);
    }

    plans[2] = row("c", 1);
    trips[1] = row("e", 4);
    await changeWhileFull("c", "e");
    await showsAll(chat, data);
    expect(chat.asks()).toEqual(["all", ["c"], ["e"]]);

    // Pull to refresh replaces the waiting read, and the next change goes into the list that it brought.
    plans[0] = row("a", 5);
    await changeWhileFull("a");
    chat.names.set("g2", "Journeys");
    await data.refresh(views.chats);
    trips[0] = row("d", 3, "posts");
    chat.change("d");
    await showsAll(chat, data);
    expect(chat.asks().slice(3)).toEqual(["all", ["d"]]);

    plans[1] = row("b", 2, "posts");
    await changeWhileFull("b");
    close();
    await vi.waitFor(() => expect(data.state(views.chats).loading).toBe(false));
    expect(data.state(views.chats).stale).toBe(true);
    close = data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    expect(chat.asks().slice(5)).toEqual(["all"]);

    // The whole read after a refusal waits its turn too, and goes with the screen.
    const refusal = deferred<Answer>();
    chat.server.on("POST", path, () => refusal.promise);
    chat.change("a");
    await vi.waitFor(() => expect(chat.asks()).toHaveLength(7));
    const before = count(chat.server, pages);
    for (let n = 0; n < 4; n += 1) data.subscribe(views.page(`${before + n}.md`), () => {});
    await vi.waitFor(() => expect(count(chat.server, pages)).toBe(before + 3));
    refusal.resolve({ status: 400, body: { ok: false, code: "bad_request" } });
    await vi.waitFor(() => expect(count(chat.server, pages)).toBe(before + 4));
    close();
    await vi.waitFor(() => expect(data.state(views.chats).loading).toBe(false));
    expect(chat.asks().slice(6)).toEqual([["a"]]);
    data.stop();
  });

  it.each([false, true])(
    "refreshes missing post lanes before merging thread changes (reopen %s)",
    async (reopen) => {
      const chat = chatServer();
      const cache = createReadCache();
      const plans = chat.lists.get("g1")!;
      const post = plans[1]!;
      // Without a lane the older server's post looks like a chat in the saved list.
      plans[1] = { ...post };
      delete plans[1]!.lane;
      let { data } = open(chat.server, "ws-a", cache);
      data.subscribe(views.chats, () => {});
      await showsAll(chat, data);
      if (reopen) {
        data.stop();
        data = open(chat.server, "ws-a", cache).data;
        data.subscribe(views.chats, () => {});
        expect(data.state(views.chats).fromCache).toBe(true);
      }

      plans[1] = post;
      plans[0] = row("a", 3);
      chat.change("a");
      await showsAll(chat, data);
      plans[2] = row("c", 1);
      chat.change("c");
      await showsAll(chat, data);
      expect(chat.asks()).toEqual(["all", "all", ["c"]]);
      data.stop();
    },
  );

  it("asks a server without the argument once, then reads the whole list each time", async () => {
    const chat = chatServer(true);
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    for (const unread of [1, 2]) {
      chat.lists.get("g1")![2] = row("c", unread);
      chat.change("c");
      await showsAll(chat, data);
    }
    expect(chat.asks()).toEqual(["all", ["c"], "all", "all"]);
    data.stop();
  });

  it("shows a thread's count again when its mark fails, until a mark at its next showing lands", async () => {
    const chat = chatServer();
    chat.server.on("POST", "/sync/ws-a/ops/markRead", { status: 503, body: { ok: false } }, () => {
      chat.lists.get("g1")![0] = row("a");
      return ops({ ok: true }, "0.1.0");
    });
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    const unread = () => data.state(views.chats).value?.[0]?.unreadCount;
    const failed = data.markRead("a", "message-1", true);
    expect(unread()).toBe(0);
    await failed;
    expect(unread()).toBe(2);
    await data.markRead("a", "message-1", true);
    expect(unread()).toBe(0);
    await showsAll(chat, data);
    data.stop();
  });

  it("shows a thread's count again when its mark waited too long to send, until its next showing", async () => {
    const chat = chatServer();
    const slow = deferred<Answer>();
    chat.server.on("POST", "/sync/ws-a/ops/markRead", ({ body }) =>
      (body as { threadId: string }).threadId === "e" ? slow.promise : ops({ ok: true }, "0.1.0"),
    );
    const sent = () =>
      chat.server.calls
        .filter((call) => call.path.endsWith("/markRead"))
        .map(({ body }) => (body as { threadId: string }).threadId);
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    const unread = () => data.state(views.chats).value?.[0]?.unreadCount;
    void data.markRead("e", "message-1", false);
    const waited = data.markRead("a", "message-1", true);
    expect(unread()).toBe(0);
    await vi.waitFor(() => expect(sent()).toEqual(["e"]));
    // The phone was locked meanwhile, and `a` may hold messages that came since.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + MARK_WAITS_MS);
    slow.resolve(ops({ ok: true }, "0.1.0"));
    await waited;
    expect(sent()).toEqual(["e"]);
    expect(unread()).toBe(2);
    const shown = data.markRead("a", "message-1", true);
    expect(unread()).toBe(0);
    await shown;
    expect(sent()).toEqual(["e", "a"]);
    clock.mockRestore();
    data.stop();
  });

  it("keeps a thread's count gone when an older mark at the same message fails, not when its own does", async () => {
    const chat = chatServer();
    const answers = [deferred<Answer>(), deferred<Answer>()];
    chat.server.on("POST", "/sync/ws-a/ops/markRead", ...answers.map((each) => () => each.promise));
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    const unread = () => data.state(views.chats).value?.[0]?.unreadCount;
    // The Room marks the post, then the post opens.
    const room = data.markRead("a", "message-1", false);
    const post = data.markRead("a", "message-1", true, ["message-1"]);
    expect(unread()).toBe(0);
    answers[0]!.resolve({ status: 503, body: { ok: false } });
    await room;
    expect(unread()).toBe(0);
    answers[1]!.resolve({ status: 503, body: { ok: false } });
    await post;
    expect(unread()).toBe(2);
    data.stop();
  });

  it("asks for a thread whose read mark the server took, so its count stays gone", async () => {
    const chat = chatServer();
    chat.server.on("POST", "/sync/ws-a/ops/markRead", () => {
      chat.lists.get("g1")![0] = row("a");
      return ops({ ok: true }, "0.1.0");
    });
    const { data } = open(chat.server);
    data.subscribe(views.chats, () => {});
    await showsAll(chat, data);
    // A read is on its way as the mark lands, and the feed names another thread before the mark's own row.
    const slow = deferred<Answer>();
    chat.server.on("POST", path, () => slow.promise);
    chat.change("e");
    await vi.waitFor(() => expect(chat.asks()).toHaveLength(2));
    const before = chat.now({ threads: ["e"] });
    const seen: (number | undefined)[] = [];
    data.subscribe(views.chats, () => seen.push(data.state(views.chats).value?.[0]?.unreadCount));
    await data.markRead("a", "message-1", true);
    chat.change("d");
    await settled();
    chat.server.on("POST", path, ({ body }) => chat.now(body));
    slow.resolve(before);
    await vi.waitFor(() => expect(chat.asks().length).toBeGreaterThan(2));
    await showsAll(chat, data);
    expect(seen.every((unread) => unread === 0)).toBe(true);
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

describe("the file list this phone holds", () => {
  it("asks for only the blocks that changed, keeps the rest as they were, and reads whole when in doubt", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/listFiles";
    const tag = (n: number) => String(n).padStart(22, "t");
    const named = (...names: string[]) =>
      names.map((name) => ({ path: `${name}.md`, objectId: `object-${name}` }));
    const whole = (list: object[], blocks?: object) => ({
      ok: true,
      files: list,
      folders: [],
      settled: true,
      ...(blocks ? { blocks } : {}),
    });
    const tagged = whole(named("a", "b", "c"), {
      size: 16,
      tags: [tag(1), tag(2)],
      counts: [2, 1],
    });
    const changed = (total: number, blocks: unknown[], settled = true) => ({
      ok: true,
      size: 16,
      total,
      changed: blocks,
      ...(settled ? { settled } : {}),
    });
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    const cache = createReadCache();
    const { data } = open(server, "ws-a", cache);
    data.subscribe(views.files, () => {});
    const next = async (...answers: Answer[]) => {
      server.on("POST", path, ...answers);
      const before = server.calls.length;
      await data.refresh(views.files);
      const asked = server.calls.slice(before).filter((call) => call.path === path);
      const known = asked.map((call) => (call.body as { known?: { tags: string[] } }).known?.tags);
      return { value: data.state(views.files).value!, known };
    };
    const names = (value: readonly { path: string }[]) =>
      value.map((file) => file.path.slice(0, -3)).join("");

    const first = await next(ops(tagged, "0.5.2"));
    expect(names(first.value)).toBe("abc");

    // The list the store shows, not only the one an answer made, still has its tags.
    const added = { tag: tag(3), files: named("c", "d") };
    const second = await next(ops(changed(4, [0, added]), "0.5.2"));
    expect(second.known).toEqual([[tag(1), tag(2)]]);
    expect(names(second.value)).toBe("abcd");
    expect(second.value.slice(0, 3).every((file, n) => file === first.value[n])).toBe(true);
    const same = await next(ops(changed(4, [0, 1]), "0.5.2"));
    expect(same.known).toEqual([[tag(1), tag(3)]]);
    expect(same.value).toBe(second.value);

    // Blocks can go, move and shrink. A copy that may still change the list leaves it unsettled.
    const moved = await next(
      ops(changed(3, [1, { tag: tag(4), files: named("z") }], false), "0.5.2"),
    );
    expect(names(moved.value)).toBe("cdz");
    expect(cache.get(JSON.stringify([server.origin, "u-1", "ws-a"]), "fileList")?.stale).toBe(true);

    // A block it doesn't hold, another count than the server's, or one block twice makes no list.
    for (const wrong of [changed(3, [0, 7]), changed(9, [0, 1]), changed(4, [0, 0])]) {
      const read = await next(ops(wrong, "0.5.2"), ops(tagged, "0.5.2"));
      expect(read.known).toEqual([expect.any(Array), undefined]);
      expect(names(read.value)).toBe("abc");
    }

    // Tags whose counts don't come to the list are dropped, as are a server's that went back to an older build.
    const miscounted = { size: 16, tags: [tag(1)], counts: [2] };
    await next(ops(whole(named("a", "b", "c"), miscounted), "0.5.2"));
    expect((await next(ops(tagged, "0.5.2"))).known).toEqual([undefined]);
    const refusal: Answer = { status: 400, body: { ok: false, code: "bad_request" } };
    const old = await next(refusal, ops(whole(named("a", "b")), "0.5.2"));
    expect(old.known).toEqual([[tag(1), tag(2)], undefined]);
    expect(names(old.value)).toBe("ab");
    expect((await next(ops(tagged, "0.5.2"))).known).toEqual([undefined]);

    // An answer cut off partway isn't followed by a longer one. The tags stay, and the next read uses them.
    expect((await next(cutOff)).known).toEqual([[tag(1), tag(2)]]);
    const after = await next(ops(changed(3, [0, 1]), "0.5.2"));
    expect(after.known).toEqual([[tag(1), tag(2)]]);
    expect(names(after.value)).toBe("abc");
    data.stop();
  });
});

describe("a thread this phone holds", () => {
  it("asks for only what changed, keeps the rest as it was, and reads whole when the server can't say or it doesn't fit", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/chat";
    const tag = (n: number) => String(n).padStart(22, "t");
    const said = (n: number, body = `m${n}`) => message(`message-${n}`, "thread-1", body);
    const whole = (messages: object[], blocks?: object) => ({
      ...thread("thread-1", ""),
      messages,
      ...(blocks ? { blocks } : {}),
    });
    const changed = (total: number, ...blocks: unknown[]) => ({
      ok: true,
      thread: { id: "thread-1", title: "Plans" },
      size: 2,
      total,
      changed: blocks,
    });
    const tagged = whole([said(1), said(2), said(3)], { size: 2, tags: [tag(1), tag(2)] });
    server.on("GET", feedPath("ws-a", "0.5.2"), held);
    const { data } = open(server);
    const view = views.thread("thread-1");
    const next = async (...answers: Answer[]) => {
      server.on("POST", path, ...answers);
      const before = server.calls.length;
      await data.refresh(view);
      const value = data.state(view).value;
      if (value?.kind !== "thread") throw new Error("No thread");
      const asked = server.calls.slice(before).filter((call) => call.path === path);
      return { value, known: asked.map((call) => (call.body as { known?: string[] }).known) };
    };
    const bodies = (value: { messages: readonly { body: string }[] }) =>
      value.messages.map((each) => each.body);
    data.subscribe(view, () => {});

    const first = await next(ops(tagged, "0.5.2"));
    expect(first.known.at(-1)).toBeUndefined();

    const added = { tag: tag(3), messages: [said(3, "edited"), said(4)] };
    const second = await next(ops(changed(4, 0, added), "0.5.2"));
    expect(second.known).toEqual([[tag(1), tag(2)]]);
    expect(bodies(second.value)).toEqual(["m1", "m2", "edited", "m4"]);
    expect(second.value.messages[0]).toBe(first.value.messages[0]);

    const same = await next(ops(changed(4, 0, 1), "0.5.2"));
    expect(same.known).toEqual([[tag(1), tag(3)]]);
    expect(same.value).toBe(second.value);

    // A block it doesn't hold, a short one before the last, and another count than the server's make no thread.
    for (const wrong of [
      changed(4, 0, 7),
      changed(3, { tag: tag(4), messages: [said(1)] }, 1),
      changed(4, 0, 1),
      changed(4, 0, 0),
    ]) {
      const read = await next(ops(wrong, "0.5.2"), ops(tagged, "0.5.2"));
      expect(read.known).toEqual([expect.any(Array), undefined]);
      expect(bodies(read.value)).toEqual(["m1", "m2", "m3"]);
    }

    // An answer cut off partway isn't followed by a longer one, and the thread stays as it was.
    const cut = await next(cutOff);
    expect(cut.known).toEqual([[tag(1), tag(2)]]);
    expect(bodies(cut.value)).toEqual(["m1", "m2", "m3"]);

    // A server put back to an older build refuses the tags once, then never sees them.
    const refusal: Answer = { status: 400, body: { ok: false, code: "bad_request" } };
    const old = await next(refusal, ops(whole([said(1), said(2)]), "0.5.2"));
    expect(old.known).toEqual([[tag(1), tag(2)], undefined]);
    expect(bodies(old.value)).toEqual(["m1", "m2"]);
    expect((await next(ops(whole([said(1)]), "0.5.2"))).known).toEqual([undefined]);
    data.stop();

    // A saved thread whose tags don't fit its messages isn't restored.
    const { value } = first;
    const saved = (size: number, tags: string[], messages = value.messages) =>
      view.codec.safeParse({ ...value, messages, blocks: { ...value.blocks!, size, tags } });
    expect(saved(2, [tag(1), tag(2)]).success).toBe(true);
    expect(saved(1, [tag(1), tag(2)]).success).toBe(false);
    expect(saved(2, [tag(1)]).success).toBe(false);
    expect(saved(2, [tag(1), tag(2)], value.messages.slice(1)).success).toBe(false);
    // One tag fits three messages at any larger size, but the server's thread behind it has four.
    const short = saved(4, [tag(9)]);
    if (!short.success) throw new Error("Refused");
    const four = [said(1), said(2), said(3), said(4)];
    server.on(
      "POST",
      path,
      ops({ ...changed(4, 0), size: 4 }, "0.5.2"),
      ops(whole(four, { size: 4, tags: [tag(9)] }), "0.5.2"),
    );
    const { signal } = new AbortController();
    const read = await view.read(testSignIn(server).client, "ws-a", signal, undefined, short.data);
    expect(read.value).toMatchObject({ messages: four.map(({ id }) => ({ id })) });
  });
});

describe("a workspace's read marks", () => {
  it("sends a mark at the same message again when the screen shows another before it, as when one arrives late", async () => {
    const server = testServer();
    const path = "/sync/ws-a/ops/markRead";
    server.on("POST", path, ops({ ok: true }, "0.1.1"), ops({ ok: true }, "0.1.1"));
    const { data } = open(server);
    await data.markRead("thread-1", "message-2", false, ["message-1", "message-2"]);
    await data.markRead("thread-1", "message-2", false, ["message-2"]);
    expect(count(server, path)).toBe(1);
    // The screen holds only so many messages, so a late one can push another out.
    await data.markRead("thread-1", "message-2", false, ["late", "message-2"]);
    await data.markRead("thread-1", "message-2", false, ["late", "message-2"]);
    expect(count(server, path)).toBe(2);
    data.stop();
  });
});

describe("the read marks of a Room full of unread posts", () => {
  const path = "/sync/ws-a/ops/markRead";
  const DONE = ops({ ok: true }, "0.1.1");
  const BUSY: Answer = { status: 503, body: { ok: false, code: "server_busy" } };

  /** A server whose marks each wait for `answer`, and the threads they named in the order they came. */
  function marking() {
    const server = testServer();
    const answers: ReturnType<typeof deferred<Answer>>[] = [];
    const wait = () => {
      answers.push(deferred<Answer>());
      return answers.at(-1)!.promise;
    };
    for (const id of ["ws-a", "ws-b"]) server.on("POST", `/sync/${id}/ops/markRead`, wait);
    const signIn = testSignIn(server);
    return {
      server,
      store: (workspaceId: string) =>
        // Nothing here may wait for a timer.
        createWorkspaceData({
          signIn,
          workspaceId,
          cache: createReadCache(),
          sleep: () => new Promise(() => {}),
        }),
      sent: () =>
        server.calls
          .filter((call) => call.path.endsWith("/markRead"))
          .map(({ body }) => (body as { threadId: string }).threadId),
      async answer(answer: Answer) {
        answers.at(-1)!.resolve(answer);
        await settled();
      },
    };
  }

  it("go one at a time, the next at once when one fails, and a failed one only when it is shown again", async () => {
    const { store, sent, answer } = marking();
    const data = store("ws-a");
    const show = (...posts: string[]) => {
      for (const id of posts) void data.markRead(id, `${id}-message`, false);
    };
    show("busy", "lost", "third");
    await settled();
    // Shown again while they wait, as each time one lands.
    show("busy", "lost", "third");
    await settled();
    expect(sent()).toEqual(["busy"]);
    await answer(BUSY);
    expect(sent()).toEqual(["busy", "lost"]);
    // The server may have taken this one: only its reply was lost.
    await answer("offline");
    expect(sent()).toEqual(["busy", "lost", "third"]);
    await answer(DONE);
    expect(sent()).toHaveLength(3);
    show("busy", "lost", "third");
    await settled();
    await answer(DONE);
    await answer(DONE);
    expect(sent().slice(3)).toEqual(["busy", "lost"]);
    data.stop();
  });

  it("end with their workspace at a switch, and the next one's go at once", async () => {
    const { server, store, sent, answer } = marking();
    const last = store("ws-a");
    for (const id of ["a-1", "a-2", "a-3"]) void last.markRead(id, "message", false);
    await settled();
    last.stop();
    void store("ws-b").markRead("b-1", "message", false);
    await settled();
    expect(server.calls[0]!.signal.aborted).toBe(true);
    expect(sent()).toEqual(["a-1", "b-1"]);
    await answer(DONE);
    expect(sent()).toHaveLength(2);
  });

  it("end at the first 404 of their workspace", async () => {
    const { store, sent, answer } = marking();
    const data = store("ws-a");
    for (const id of ["a-1", "a-2", "a-3"]) void data.markRead(id, "message", false);
    await settled();
    await answer(NOT_FOUND);
    // The next one leaves as the 404's headers arrive, before its body says anything.
    expect(sent()).toEqual(["a-1", "a-2"]);
    await answer(DONE);
    expect(sent()).toHaveLength(2);
  });

  it("go once each when shown again after long, whether still waiting or already on their way", async () => {
    const { store, sent, answer } = marking();
    const data = store("ws-a");
    const show = (id: string) => data.markRead(id, "message", false);
    const settledMarks = [show("sent"), show("waiting")];
    await settled();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + MARK_WAITS_MS);
    void show("sent");
    void show("waiting");
    await answer(DONE);
    expect(sent()).toEqual(["sent", "waiting"]);
    await answer(DONE);
    await Promise.all(settledMarks);
    expect(sent()).toHaveLength(2);
    clock.mockRestore();
    data.stop();
  });

  it("end when a read finds their workspace gone", async () => {
    const { server, store, sent, answer } = marking();
    server.on("POST", "/sync/ws-a/ops/listFiles", NOT_FOUND);
    const data = store("ws-a");
    for (const id of ["a-1", "a-2"]) void data.markRead(id, "message", false);
    await settled();
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.isOpen()).toBe(false));
    await answer(DONE);
    expect(sent()).toEqual(["a-1"]);
  });

  it("wait behind reads, and leave the relay a place it still holds for a mark", async () => {
    const server = testServer();
    server.on("POST", path, held);
    server.on("POST", "/sync/ws-a/ops/documentRead", held);
    const { data } = open(server);
    const pages = () => count(server, "/sync/ws-a/ops/documentRead");
    void data.markRead("post", "message", false);
    await vi.waitFor(() => expect(count(server, path)).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, COPY_READ_HOLDS_MS + 50));
    for (let n = 0; n < 6; n += 1) data.subscribe(views.page(`${n}.md`), () => {});
    await settled();
    expect(pages()).toBe(COPY_READS_AT_ONCE - 1);
    data.stop();

    const busy = testServer();
    busy.on("POST", path, held);
    busy.on("POST", "/sync/ws-a/ops/documentRead", held);
    const { data: next } = open(busy);
    for (let n = 0; n < 6; n += 1) next.subscribe(views.page(`${n}.md`), () => {});
    void next.markRead("post", "message", false);
    await vi.waitFor(() => expect(busy.calls).toHaveLength(7));
    expect(busy.calls.at(-1)!.path).toBe(path);
    next.stop();
  });
});

describe("narrow file invalidation", () => {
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
});

describe("a page that is live", () => {
  let now = 0;
  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => void vi.restoreAllMocks());

  const PAGE = views.page("a.md");
  const typed = { pages: ["object-a"] };

  /** An open page whose text names the edit the server is at. `say` adds one and answers the feed with it. */
  async function livePage(cache: ReadCache = createReadCache()) {
    const server = testServer();
    const waits: { ms: number; done: () => void }[] = [];
    let at = 10;
    let objectId = "object-a";
    let waiting = deferred<Answer>();
    let slow: ReturnType<typeof deferred<void>> | null = null;
    const on = (cursor: number, answer: () => Promise<Answer>) =>
      server.on("GET", feedPath("ws-a", `0.${cursor}.0`), answer);
    on(at, () => waiting.promise);
    server.on("POST", "/sync/ws-a/ops/listFiles", () =>
      ops({ ...files(["a.md", objectId]), settled: true }, `0.${at}.0`),
    );
    server.on("POST", "/sync/ws-a/ops/documentRead", async () => {
      const answer = ops({ ok: true, path: "a.md", markdown: `edit ${at}`, objectId }, `0.${at}.0`);
      await slow?.promise;
      return answer;
    });
    const { data } = open(
      server,
      "ws-a",
      cache,
      (ms) => new Promise((done) => waits.push({ ms, done })),
    );
    data.subscribe(views.files, () => {});
    const leave = data.subscribe(PAGE, () => {});
    await vi.waitFor(() => expect(data.state(PAGE).value).not.toBeNull());
    await vi.waitFor(() => expect(data.state(views.files).value).not.toBeNull());
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));
    return {
      server,
      cache,
      data,
      leave,
      waits,
      end: data.holdLive(PAGE),
      reads: () => count(server, "/sync/ws-a/ops/documentRead"),
      text: () => (data.state(PAGE).value as { markdown?: string } | null)?.markdown,
      /** Another file takes the page's path. */
      replaceFile: () => void (objectId = "object-b"),
      /** Holds the answers of the reads that start from now, until the returned call. */
      hold() {
        const own = (slow = deferred<void>());
        return async () => {
          slow = null;
          own.resolve();
          await settled();
          await settled();
        };
      },
      async say(changed: object | "replace") {
        const answered = waiting;
        waiting = deferred<Answer>();
        at += 1;
        const next = waiting;
        on(at, () => next.promise);
        answered.resolve(
          feed({
            cursor: `0.${at}.0`,
            ...(changed === "replace" ? { replace: true } : { changed }),
          }),
        );
        await vi.waitFor(() => expect(count(server, feedPath("ws-a", `0.${at}.0`))).toBe(1));
        await settled();
        await settled();
      },
    };
  }

  it("is read once for a burst of edits, a while after its last read, with the last edit", async () => {
    const page = await livePage();
    now += 1000;
    for (let edit = 0; edit < 10; edit += 1) await page.say(typed);
    // A saved file whose list stays as it is only wrote content too.
    await page.say({ files: ["object-a"], fileListUnchanged: true });
    expect(page.reads()).toBe(1);
    expect(page.waits.map(({ ms }) => ms)).toEqual([LIVE_READ_MS - 1000]);

    now += LIVE_READ_MS - 1000;
    page.waits[0]!.done();
    await vi.waitFor(() => expect(page.text()).toBe("edit 21"));
    expect(page.reads()).toBe(2);

    // An edit after a quiet while doesn't wait.
    now += LIVE_READ_MS;
    await page.say(typed);
    expect(page.reads()).toBe(3);
    expect(page.waits).toHaveLength(1);
    page.data.stop();
  });

  it("waits as long after a read that edits overtook", async () => {
    const page = await livePage();
    now += LIVE_READ_MS;
    const answer = page.hold();
    await page.say(typed);
    await page.say(typed);
    await answer();
    expect(page.reads()).toBe(2);
    expect(page.waits.map(({ ms }) => ms)).toEqual([LIVE_READ_MS]);
    page.waits[0]!.done();
    await vi.waitFor(() => expect(page.text()).toBe("edit 12"));
    page.data.stop();
  });

  type Live = Awaited<ReturnType<typeof livePage>>;
  const atOnce: [string, (page: Live) => unknown][] = [
    ["a move, rename or delete", (page) => page.say({ files: ["object-a"] })],
    ["a replaced feed", (page) => page.say("replace")],
    ["Try again", (page) => page.data.retry(PAGE)],
    ["a refresh", (page) => page.data.refresh(PAGE)],
    ["an invalidate", (page) => page.data.invalidate(PAGE)],
    ["an invalidate that drops the text", (page) => page.data.invalidate(PAGE, true)],
    [
      "a file list that names another file",
      (page) => {
        page.replaceFile();
        return page.say({ files: ["object-b"] });
      },
    ],
  ];
  it.each(atOnce)("is read at once for %s, in place of the read that waited", async (_, act) => {
    const page = await livePage();
    await page.say(typed);
    expect([page.reads(), page.waits.length]).toEqual([1, 1]);
    await act(page);
    await vi.waitFor(() => expect(page.reads()).toBe(2));
    await settled();
    await settled();
    page.waits[0]!.done();
    await settled();
    expect(page.reads()).toBe(2);
    expect(page.data.state(PAGE)).toMatchObject({ loading: false, problem: null });
    page.data.stop();
  });

  it("is read right after a slow read that a move or another file's list overtook", async () => {
    const moved = { files: ["object-a"] };
    const replaced = { files: ["object-b"] };
    for (const changes of [
      [typed, moved],
      [typed, replaced],
      [replaced, { pages: ["object-b"] }],
    ]) {
      const page = await livePage();
      now += LIVE_READ_MS;
      const answer = page.hold();
      await page.say(typed);
      for (const change of changes) {
        if (change === replaced) page.replaceFile();
        await page.say(change);
      }
      expect(page.reads()).toBe(2);
      await answer();
      expect([page.reads(), page.text()]).toEqual([3, "edit 13"]);
      page.data.stop();
    }
  });

  it("doesn't keep reading a page whose reads fail while the list names another file", async () => {
    const page = await livePage();
    page.server.on("POST", "/sync/ws-a/ops/documentRead", { status: 400, body: { ok: false } });
    page.replaceFile();
    let reads = page.reads();
    for (let change = 0; change < 3; change += 1) {
      await page.say({ files: ["object-b"] });
      for (let turn = 0; turn < 10; turn += 1) await settled();
      // At most one for the change and one for the list's answer.
      expect(page.reads() - reads).toBeGreaterThanOrEqual(1);
      expect(page.reads() - reads).toBeLessThanOrEqual(2);
      reads = page.reads();
    }
    for (let turn = 0; turn < 20; turn += 1) await settled();
    expect(page.reads()).toBe(reads);
    expect(page.data.state(PAGE)).toMatchObject({ loading: false, value: { markdown: "edit 10" } });
    page.data.stop();
  });

  it("saves its latest text as the app goes to the background, for an offline launch", async () => {
    for (const [overtaken, ends] of [
      [false, null],
      [true, null],
      [false, "before"],
      [false, "after"],
    ] as const) {
      const disk = keptDisk();
      const files = createCacheRows(disk.cache.launch());
      const page = await livePage(createReadCache(files));
      if (overtaken) now += LIVE_READ_MS;
      const answer = page.hold();
      await page.say(typed);
      await page.say(typed);
      expect(page.reads()).toBe(overtaken ? 2 : 1);
      if (ends === "before") page.end();
      // As the app does in the background, before any read can answer.
      page.data.pause();
      page.cache.flush();
      if (ends === "after") page.end();
      await answer();
      await vi.waitFor(() => expect(page.text()).toBe("edit 12"));
      expect(page.reads()).toBe(overtaken ? 3 : 2);
      await vi.waitFor(() =>
        expect(
          disk.cache.sql("SELECT value FROM view_rows WHERE view_id = ?", PAGE.id)[0]?.value,
        ).toContain("edit 12"),
      );
      page.data.stop();
      await files.flush();
    }
  });

  it("is read once when it stops being live, and then for every change", async () => {
    const page = await livePage();
    for (let edit = 0; edit < 3; edit += 1) await page.say(typed);
    page.end();
    page.end();
    await vi.waitFor(() => expect(page.text()).toBe("edit 13"));
    page.waits[0]!.done();
    await settled();
    expect(page.reads()).toBe(2);
    for (let edit = 0; edit < 3; edit += 1) await page.say(typed);
    expect([page.reads(), page.waits.length]).toEqual([5, 1]);
    page.data.stop();
  });

  it("is not read when it stops being live with nothing new", async () => {
    const page = await livePage();
    page.leave();
    page.end();
    await settled();
    expect(page.reads()).toBe(1);
    page.data.stop();
  });

  it("keeps its latest text for the next opening, offline too, whatever changes while it closes", async () => {
    const page = await livePage();
    for (let edit = 0; edit < 3; edit += 1) await page.say(typed);
    const answer = page.hold();
    page.leave();
    page.end();
    await settled();
    await page.say(typed);
    await answer();
    expect(page.reads()).toBe(2);
    expect(page.data.state(PAGE)).toMatchObject({ value: { markdown: "edit 13" }, stale: true });
    page.data.stop();

    page.server.on("POST", "/sync/ws-a/ops/documentRead", "offline");
    const { data } = open(page.server, "ws-a", page.cache);
    data.subscribe(PAGE, () => {});
    await vi.waitFor(() => expect(data.state(PAGE).problem).toBe("offline"));
    expect(data.state(PAGE).value).toMatchObject({ markdown: "edit 13" });
    data.stop();
  });
});
