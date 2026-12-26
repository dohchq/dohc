import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccount, type StoredSignIn } from "./account";
import { createCacheRows, SCOPE_MAX_BYTES, type CacheRows, type SavedView } from "./cacheRows";
import { createServerClient } from "./client";
import { createOpenWorkspace } from "./openWorkspace";
import { keptDisk, type KeptDisk } from "./testKeptDisk";
import { memoryStore, serveSessionEnd, testServer, deferred, type Answer } from "./testServer";
import {
  cacheScope,
  createReadCache,
  BUSY_RETRIES,
  createWorkspaceData,
  views,
  type ReadCache,
} from "./workspaceData";
import { createWorkspaceList } from "./workspaceList";
import { FEED_HOLD_MS } from "./workspaceReads";

// The read cache on cache.db, through Node's SQLite (testKeptDisk.ts). Each launch is one run of the app over the same
// files; a held commit holds the cache's queue, as a slow save would.

let clock = 0;
const made: CacheRows[] = [];
function launch(disk: KeptDisk) {
  const files = createCacheRows(disk.cache.launch(), { now: () => ++clock });
  made.push(files);
  return { files, cache: createReadCache(files) };
}
async function readAll(files: CacheRows, scope: string): Promise<SavedView[]> {
  const { views: eager, lazy } = await files.readListings(scope);
  const rest = (await Promise.all(lazy.map((meta) => files.readView(scope, meta.id)))).filter(
    (view): view is SavedView => view !== null,
  );
  return [...eager, ...rest];
}
// A test's last write waits on a timer: it lands before the test's files are deleted.
afterEach(async () => {
  for (const files of made.splice(0)) await files.flush();
});

/** The scopes cache.db holds views for, in order. */
const stored = (disk: KeptDisk) =>
  disk.cache.sql("SELECT scope FROM scopes ORDER BY scope").map((row) => String(row.scope));
const sizeOf = (disk: KeptDisk, scope: string) =>
  Number(disk.cache.sql("SELECT bytes FROM scopes WHERE scope = ?", scope)[0]?.bytes);

const SCOPE_A = JSON.stringify(["https://dohc.example.com", "u-1", "ws-a"]);
const SCOPE_B = JSON.stringify(["https://dohc.example.com", "u-1", "ws-b"]);
const saved = (
  id: string,
  value: unknown,
  cursor: string | null = "0.5.2",
  stale = false,
): SavedView => ({
  id,
  value,
  cursor,
  stale,
});

describe("a scope's row", () => {
  it("keeps each view's value, cursor and staleness across a relaunch", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    const views = [
      saved("fileList", [{ path: "a.md", objectId: "object-a", page: true }]),
      saved("page:a.md", { kind: "page", markdown: "# A" }, "0.6.1", true),
    ];
    files.write(SCOPE_A, () => ({ views }));
    await files.flush();
    expect(stored(disk)).toEqual([SCOPE_A]);
    await expect(readAll(launch(disk).files, SCOPE_A)).resolves.toEqual(views);
  });
});

describe("cache.db failing after it opened", () => {
  it("deletes cache.db when a write finds it damaged, and the next call starts it empty", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    files.write(SCOPE_A, () => ({ views: [saved("fileList", [])] }));
    await files.flush();
    disk.cache.damaged = true;
    files.write(SCOPE_B, () => ({ views: [saved("fileList", [])] }));
    await expect(files.flush()).resolves.toBeUndefined();
    expect(existsSync(disk.cache.path)).toBe(false);
    disk.cache.damaged = false;
    await expect(readAll(files, SCOPE_A)).resolves.toEqual([]);
    files.write(SCOPE_B, () => ({ views: [saved("chats", [])] }));
    await expect(files.flush()).resolves.toBeUndefined();
    await expect(readAll(files, SCOPE_B)).resolves.toEqual([saved("chats", [])]);
  });
});

describe("saving views", () => {
  it("keeps a 2 MiB page, and leaves out the views past a scope's cap, keeping the listings", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    const page = (n: number) =>
      saved(`page:${n}.md`, { kind: "page", markdown: `${n}`.repeat(2 * 1024 * 1024) });
    const listings = [
      saved("fileList", [{ path: "0.md", objectId: "object-0", page: true }]),
      saved("chats", []),
    ];
    files.write(SCOPE_A, () => ({ views: [...listings, page(1)] }));
    await files.flush();
    expect(new Set((await readAll(files, SCOPE_A)).map((view) => view.id))).toEqual(
      new Set(["fileList", "chats", "page:1.md"]),
    );

    files.write(SCOPE_A, () => ({ views: [...listings, ...[1, 2, 3, 4, 5, 6].map(page)] }));
    await files.flush();
    const kept = await readAll(files, SCOPE_A);
    expect(sizeOf(disk, SCOPE_A)).toBeLessThanOrEqual(SCOPE_MAX_BYTES);
    expect(kept.map((view) => view.id)).toEqual([
      "chats",
      "fileList",
      "page:6.md",
      "page:5.md",
      "page:4.md",
      "page:3.md",
    ]);
  });
});

describe("deleting views", () => {
  it("wins over a write in flight, and over one waiting on its timer", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    files.write(SCOPE_B, () => ({ views: [saved("fileList", [])] }));
    await files.flush();
    const release = disk.cache.holdCommits();
    files.write(SCOPE_A, () => ({ views: [saved("fileList", [])] }));
    const writing = files.flush();
    await vi.waitFor(() => expect(disk.cache.waiting()).toBe(1));
    files.write(SCOPE_B, () => ({ views: [saved("chats", [])] }));
    const removing = files.removeAll();
    release();
    await writing;
    await removing;
    await files.flush();
    expect(existsSync(disk.cache.path)).toBe(false);
  });
});

const ops = (result: unknown, cursor: string): Answer => ({
  status: 200,
  body: { ok: true, result, cursor },
});
const listing = (...paths: [string, string][]) => ({
  ok: true,
  files: paths.map(([path, objectId]) => ({ path, objectId, contentKind: "text", byteLength: 1 })),
  folders: [],
  settled: true,
});
const feedPath = (workspaceId: string, since: string) =>
  `/sync/${workspaceId}/ops/changes?since=${since}&hold=${FEED_HOLD_MS}`;
const NOT_FOUND: Answer = {
  status: 404,
  body: { ok: false, error: "not found", code: "not_found" },
};
const held = () => new Promise<Answer>(() => {});
const count = (server: ReturnType<typeof testServer>, path: string) =>
  server.calls.filter((call) => call.path === path).length;
const A_FILES = [{ path: "a.md", objectId: "object-a", page: true }];

function serverWithA() {
  const server = testServer();
  server.on("POST", "/sync/ws-a/ops/listFiles", ops(listing(["a.md", "object-a"]), "0.5.2"));
  server.on(
    "POST",
    "/sync/ws-a/ops/documentRead",
    ops({ ok: true, path: "a.md", markdown: "# A" }, "0.6.2"),
  );
  server.on("POST", "/sync/ws-b/ops/listFiles", ops(listing(["b.md", "object-b"]), "0.5.2"));
  server.on("GET", feedPath("ws-a", "0.5.2"), held);
  server.on("GET", feedPath("ws-b", "0.5.2"), held);
  return server;
}

function signInTo(server: ReturnType<typeof testServer>) {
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
  server: ReturnType<typeof testServer>,
  cache: ReadCache,
  workspaceId = "ws-a",
  signIn = signInTo(server),
  sleep?: () => Promise<void>,
) {
  const data = createWorkspaceData({ signIn, workspaceId, cache, ...(sleep ? { sleep } : {}) });
  data.resume();
  return data;
}

async function readBeforeRelaunch(server: ReturnType<typeof testServer>, disk: KeptDisk) {
  const { files, cache } = launch(disk);
  const data = open(server, cache);
  data.subscribe(views.files, () => {});
  data.subscribe(views.page("a.md"), () => {});
  await vi.waitFor(() =>
    expect(data.state(views.page("a.md")).value).toEqual({ kind: "page", markdown: "# A" }),
  );
  await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
  await files.flush();
  data.stop();
}

describe("a relaunch", () => {
  it("shows what was read before, without reading it again, and resumes the feed from its cursor", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    await readBeforeRelaunch(server, disk);
    const reads = server.calls.filter((call) => call.method === "POST").length;

    const { cache } = launch(disk);
    const data = open(server, cache);
    data.subscribe(views.files, () => {});
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.files)).toMatchObject({ value: A_FILES, loading: false }),
    );
    expect(data.state(views.page("a.md")).value).toEqual({ kind: "page", markdown: "# A" });
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(2));
    expect(server.calls.filter((call) => call.method === "POST")).toHaveLength(reads);
  });

  it("reads the file list again when an earlier build saved it, which never said it was settled", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    const old = launch(disk).files;
    old.write(scope, () => ({
      views: [saved("files", [{ path: "old.md", objectId: "object-a", page: true }], "0.5.2")],
    }));
    await old.flush();
    const data = open(server, launch(disk).cache);
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).toEqual(A_FILES));
    data.stop();
  });
});

describe("emptying the cache", () => {
  const SAVED: StoredSignIn = {
    origin: "https://dohc.example.com",
    token: "tok-1",
    userId: "u-1",
    email: "ice@example.com",
  };

  async function signedIn(server: ReturnType<typeof testServer>, disk: KeptDisk) {
    serveSessionEnd(server);
    const { files, cache } = launch(disk);
    const account = createAccount({
      store: memoryStore(SAVED).store,
      fetch: server.fetch,
      sleep: async () => {},
    });
    // The cache follows the account from launch, before the saved sign-in is read, as the app's does.
    cache.follow(account);
    await account.restore();
    const state = account.state();
    if (state.status !== "signed-in") throw new Error("expected signed-in");
    return { files, cache, account, signIn: state.signIn };
  }

  it("deletes cache.db at sign-out, even with a write in flight", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    const { files, cache, account, signIn } = await signedIn(server, disk);
    const b = open(server, cache, "ws-b", signIn);
    b.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(b.state(views.files).value).toHaveLength(1));
    await files.flush();
    b.stop();
    const a = open(server, cache, "ws-a", signIn);
    a.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(a.state(views.files).value).toHaveLength(1));
    const release = disk.cache.holdCommits();
    const writing = files.flush();
    await vi.waitFor(() => expect(disk.cache.waiting()).toBe(1));

    await account.signOut();
    release();
    await writing;
    await files.flush();
    expect(existsSync(disk.cache.path)).toBe(false);
  });

  it("deletes cache.db at a 401", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    const { files, cache, account, signIn } = await signedIn(server, disk);
    let answer!: (value: Answer) => void;
    server.on(
      "GET",
      feedPath("ws-a", "0.5.2"),
      () =>
        new Promise<Answer>((done) => {
          answer = done;
        }),
    );
    const a = open(server, cache, "ws-a", signIn);
    a.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    await files.flush();
    expect(stored(disk)).toHaveLength(1);

    answer({ status: 401 });
    await vi.waitFor(() =>
      expect(account.state()).toMatchObject({ status: "signed-out", ended: true }),
    );
    await files.flush();
    expect(existsSync(disk.cache.path)).toBe(false);
  });

  it("deletes a gone workspace's views, and keeps the others", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    const { files, cache } = launch(disk);
    const b = open(server, cache, "ws-b");
    b.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(b.state(views.files).value).toHaveLength(1));
    b.stop();
    let answer!: (value: Answer) => void;
    server.on(
      "GET",
      feedPath("ws-a", "0.5.2"),
      () =>
        new Promise<Answer>((done) => {
          answer = done;
        }),
    );
    const onGone = vi.fn();
    const a = createWorkspaceData({ signIn: signInTo(server), workspaceId: "ws-a", cache, onGone });
    a.resume();
    a.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.2"))).toBe(1));
    await files.flush();
    expect(stored(disk)).toHaveLength(2);

    answer(NOT_FOUND);
    await vi.waitFor(() => expect(onGone).toHaveBeenCalled());
    await files.flush();
    expect(stored(disk)).toEqual([cacheScope(signInTo(server), "ws-b")]);
  });
});

describe("the saved workspace list", () => {
  const SIGN_IN_SCOPE = JSON.stringify(["https://dohc.example.com", "u-1"]);
  const entry = (workspaceId: string, showOnPhone = true) => ({
    workspaceId,
    name: workspaceId,
    canOpen: true,
    showOnPhone,
  });
  const listAnswer = (...workspaces: ReturnType<typeof entry>[]): Answer => ({
    status: 200,
    body: { ok: true, workspaces },
  });

  function launchAccount(
    server: ReturnType<typeof testServer>,
    disk: KeptDisk,
    signIn = signInTo(server),
  ) {
    const { files, cache } = launch(disk);
    const list = createWorkspaceList(signIn, cache.savedList(signIn));
    const workspace = createOpenWorkspace({ signIn, list, cache });
    workspace.subscribe(() => {});
    workspace.resume();
    list.reload();
    return { files, cache, list, workspace, signIn };
  }

  async function readBoth(server: ReturnType<typeof testServer>, disk: KeptDisk) {
    server.on("GET", "/sync/account/workspaces", listAnswer(entry("ws-a"), entry("ws-b")));
    const first = launchAccount(server, disk);
    await vi.waitFor(() => expect(first.workspace.state().currentWorkspaceId).toBe("ws-a"));
    first.workspace.state().data!.subscribe(views.files, () => {});
    await vi.waitFor(() =>
      expect(first.cache.entries(cacheScope(first.signIn, "ws-a"))).toHaveLength(1),
    );
    first.workspace.choose("ws-b");
    first.workspace.state().data!.subscribe(views.files, () => {});
    await vi.waitFor(() =>
      expect(first.cache.entries(cacheScope(first.signIn, "ws-b"))).toHaveLength(1),
    );
    first.workspace.choose("ws-a");
    await first.files.flush();
    first.workspace.stop();
    expect(stored(disk)).toEqual(
      [cacheScope(first.signIn, "ws-a"), cacheScope(first.signIn, "ws-b")].sort(),
    );
    await expect(first.files.readList(SIGN_IN_SCOPE)).resolves.toHaveLength(2);
  }

  it("lets the server's list decide: a workspace it drops goes, with its views, and one hidden elsewhere loses its views", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    await readBoth(server, disk);
    let answer!: (value: Answer) => void;
    server.on(
      "GET",
      "/sync/account/workspaces",
      () =>
        new Promise<Answer>((done) => {
          answer = done;
        }),
    );
    const { files, cache, list, workspace, signIn } = launchAccount(server, disk);
    await vi.waitFor(() => expect(workspace.state().currentWorkspaceId).toBe("ws-a"));
    workspace.state().data!.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(cache.entries(cacheScope(signIn, "ws-a"))).toHaveLength(1));

    answer(listAnswer(entry("ws-b", false), entry("ws-c")));
    await vi.waitFor(() =>
      expect(list.state()).toMatchObject({
        status: "ready",
        workspaces: [{ workspaceId: "ws-b" }, { workspaceId: "ws-c" }],
      }),
    );
    expect(workspace.state().currentWorkspaceId).toBe("ws-c");
    expect(cache.entries(cacheScope(signIn, "ws-a"))).toEqual([]);
    await files.flush();
    expect(stored(disk)).toEqual([]);
    await expect(launch(disk).files.readList(SIGN_IN_SCOPE)).resolves.toMatchObject([
      entry("ws-b", false),
      entry("ws-c"),
    ]);
    workspace.stop();
  });

  async function chooseB(server: ReturnType<typeof testServer>, disk: KeptDisk) {
    await readBoth(server, disk);
    const { files, workspace } = launchAccount(server, disk);
    await vi.waitFor(() => expect(workspace.state().currentWorkspaceId).toBe("ws-a"));
    workspace.choose("ws-b");
    await files.flush();
    workspace.stop();
  }

  function relaunch(
    server: ReturnType<typeof testServer>,
    disk: KeptDisk,
    signIn = signInTo(server),
  ) {
    const launched = launchAccount(server, disk, signIn);
    const opened: string[] = [];
    launched.workspace.subscribe(() => {
      const current = launched.workspace.state().currentWorkspaceId;
      if (current !== null && opened.at(-1) !== current) opened.push(current);
    });
    return { ...launched, opened };
  }

  /** A relaunch whose read of the choice saved last waits for `choice`, after the list has landed. */

  it("keeps the choice to its own account, and loses it when cache.db is deleted", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    await chooseB(server, disk);
    server.on("GET", "/sync/account/workspaces", held);
    const otherAccount = { ...signInTo(server), userId: "u-2" };
    await launch(disk).files.writeList(JSON.stringify([server.origin, "u-2"]), [
      entry("ws-a"),
      entry("ws-b"),
    ]);

    const other = relaunch(server, disk, otherAccount);
    await vi.waitFor(() => expect(other.workspace.state().currentWorkspaceId).toBe("ws-a"));
    expect(other.opened).toEqual(["ws-a"]);
    other.workspace.stop();
    const same = relaunch(server, disk);
    await vi.waitFor(() => expect(same.workspace.state().currentWorkspaceId).toBe("ws-b"));
    same.workspace.stop();

    disk.cache.crash();
    await launch(disk).files.removeAll();
    server.on("GET", "/sync/account/workspaces", listAnswer(entry("ws-a"), entry("ws-b")));
    const emptied = relaunch(server, disk);
    await vi.waitFor(() => expect(emptied.workspace.state().currentWorkspaceId).toBe("ws-a"));
    expect(emptied.opened).toEqual(["ws-a"]);
    emptied.workspace.stop();
  });
});

describe("persistent feed watermark and batched stale writes", () => {
  const feed = (answer: object): Answer => ({ status: 200, body: { ok: true, ...answer } });

  it("resumes from persisted watermark after relaunch without replaying already-processed changes", async () => {
    const server = testServer();
    const disk = keptDisk();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(listing(["old.md", "object-old"]), "0.10.0"));
    server.on(
      "POST",
      "/sync/ws-a/ops/documentRead",
      ops({ ok: true, path: "old.md", markdown: "# Old", objectId: "object-old" }, "0.10.0"),
    );
    const step1 = deferred<Answer>();
    const step2 = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.10.0"), () => step1.promise);
    server.on("GET", feedPath("ws-a", "0.25010.0"), () => step2.promise);
    server.on("GET", feedPath("ws-a", "0.50010.0"), held);

    const { files, cache } = launch(disk);
    const data = open(server, cache);
    data.subscribe(views.files, () => {});
    const closePage = data.subscribe(views.page("old.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("old.md")).value).toMatchObject({ markdown: "# Old" }),
    );
    closePage();
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));

    step1.resolve(feed({ cursor: "0.25010.0", changed: {} }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.25010.0"))).toBe(1));
    step2.resolve(feed({ cursor: "0.50010.0", changed: {} }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.50010.0"))).toBe(1));
    await files.flush();
    data.stop();

    // Relaunch starts directly from 0.50010.0 instead of replaying from 0.10.0.
    const next = launch(disk);
    const reopened = open(server, next.cache);
    reopened.subscribe(views.files, () => {});
    reopened.subscribe(views.page("old.md"), () => {});
    await vi.waitFor(() =>
      expect(reopened.state(views.page("old.md")).value).toMatchObject({ markdown: "# Old" }),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.50010.0"))).toBe(2));
    expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1);
    reopened.stop();
  });

  it("marks open views stale atomically with the watermark so crashing mid-reread never serves stale content as fresh", async () => {
    const server = testServer();
    const disk = keptDisk();
    const hangingReread = deferred<Answer>();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(listing(["a.md", "object-a"]), "0.10.0"));
    server.on(
      "POST",
      "/sync/ws-a/ops/documentRead",
      ops({ ok: true, path: "a.md", markdown: "# Old", objectId: "object-a" }, "0.10.0"),
      () => hangingReread.promise,
      ops({ ok: true, path: "a.md", markdown: "# Fresh", objectId: "object-a" }, "0.20.0"),
    );
    const change = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.10.0"), () => change.promise);
    server.on("GET", feedPath("ws-a", "0.20.0"), held);

    const { files, cache } = launch(disk);
    const data = open(server, cache);
    data.subscribe(views.files, () => {});
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# Old" }),
    );
    await files.flush();

    // Live edit arrives while page:a.md is open; its reread hangs and the app flushes then crashes.
    change.resolve(feed({ cursor: "0.20.0", changed: { pages: ["object-a"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.20.0"))).toBe(1));
    await files.flush();
    disk.cache.crash();
    data.stop();

    // Relaunch resumes from 0.20.0 AND immediately refreshes page:a.md because stale=1 was committed atomically.
    const next = launch(disk);
    const reopened = open(server, next.cache);
    reopened.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(reopened.state(views.page("a.md")).value).toMatchObject({ markdown: "# Fresh" }),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.20.0"))).toBe(2));
    reopened.stop();
  });

  it("replays from the prior watermark if the app crashes before a batch commits", async () => {
    const server = testServer();
    const disk = keptDisk();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(listing(["a.md", "object-a"]), "0.10.0"));
    server.on(
      "POST",
      "/sync/ws-a/ops/documentRead",
      ops({ ok: true, path: "a.md", markdown: "# Old", objectId: "object-a" }, "0.10.0"),
    );
    const change = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.10.0"), () => change.promise);
    server.on("GET", feedPath("ws-a", "0.20.0"), held);

    // Use an untracked launch because this test intentionally crashes it with an uncommitted flush in flight.
    const files = createCacheRows(disk.cache.launch(), { now: () => ++clock });
    const cache = createReadCache(files);
    const data = open(server, cache);
    data.subscribe(views.files, () => {});
    const closePage = data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md")).value).toMatchObject({ markdown: "# Old" }),
    );
    closePage();
    await files.flush();

    const release = disk.cache.holdCommits();
    change.resolve(feed({ cursor: "0.20.0", changed: { pages: ["object-a"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.20.0"))).toBe(1));
    void files.flush();
    await vi.waitFor(() => expect(disk.cache.waiting()).toBe(1));
    // Crash before commit lands.
    disk.cache.crash();
    release();
    data.stop();

    const next = launch(disk);
    const reopened = open(server, next.cache);
    reopened.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(2));
    reopened.stop();
  });

  it("pulls persisted watermark back atomically when an in-flight older read lands", async () => {
    const server = testServer();
    const disk = keptDisk();
    const slowPage = deferred<Answer>();
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(listing(["a.md", "object-a"]), "0.20.0"));
    server.on("POST", "/sync/ws-a/ops/documentRead", () => slowPage.promise);
    server.on("GET", feedPath("ws-a", "0.20.0"), held);
    server.on("GET", feedPath("ws-a", "0.5.0"), held);

    const { files, cache } = launch(disk);
    const data = open(server, cache);
    data.subscribe(views.files, () => {});
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.20.0"))).toBe(1));
    await files.flush();

    // The older read started before cursor was set (from = null) and answers 0.5.0.
    slowPage.resolve(
      ops({ ok: true, path: "a.md", markdown: "# Older", objectId: "object-a" }, "0.5.0"),
    );
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.5.0"))).toBe(1));
    await files.flush();
    data.stop();

    const restored = await launch(disk).files.readListings(cacheScope(signInTo(server), "ws-a"));
    expect(restored.watermark).toBe("0.5.0");
  });

  it("refuses to persist a watermark after a transient restore read failure", async () => {
    const server = testServer();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    // Pre-populate disk with an old view at 0.10.0.
    const first = launch(disk);
    first.files.write(scope, () => ({
      views: [saved("page:old.md", { kind: "page", markdown: "# Old" }, "0.10.0")],
    }));
    await first.files.flush();

    // Relaunch while SQLite reads fail transiently.
    disk.cache.failReads = /FROM view_rows/;
    server.on("POST", "/sync/ws-a/ops/listFiles", ops(listing(["a.md", "object-a"]), "0.50.0"));
    const change = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.50.0"), () => change.promise);
    server.on("GET", feedPath("ws-a", "0.60.0"), held);

    const second = launch(disk);
    const data = open(server, second.cache);
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.50.0"))).toBe(1));
    disk.cache.failReads = null;
    change.resolve(feed({ cursor: "0.60.0", changed: {} }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.60.0"))).toBe(1));
    await second.files.flush();
    data.stop();

    // No watermark may have been persisted over the untracked page:old.md row.
    const third = await launch(disk).files.readListings(scope);
    expect(third.watermark).toBeNull();
  });

  it("preserves lazy metadata on transient hydration failure so later invalidations still mark it stale", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    files.write(SCOPE_A, () => ({
      views: [saved("page:a.md", { kind: "page", markdown: "# A" }, "0.10.0")],
    }));
    await files.flush();

    const second = launch(disk);
    await second.cache.restore(SCOPE_A);
    disk.cache.failReads = /WHERE scope = \? AND view_id = \?/;
    await expect(second.cache.hydrate(SCOPE_A, "page:a.md")).resolves.toBeNull();
    disk.cache.failReads = null;

    // Lazy metadata is still tracked, so markStale marks it stale on disk.
    expect(second.cache.lazyEntries(SCOPE_A)).toHaveLength(1);
    second.cache.markStale(SCOPE_A, "page:a.md");
    await second.files.flush();
    const row = await launch(disk).files.readView(SCOPE_A, "page:a.md");
    expect(row?.stale).toBe(true);
  });

  it("retries a failed commit on flush without another change to the workspace", async () => {
    const disk = keptDisk();
    const { files, cache } = launch(disk);
    disk.cache.failCommits = { match: /INSERT INTO view_rows/, lands: false };
    cache.set(SCOPE_A, {
      view: views.page("a.md"),
      value: { kind: "page", markdown: "# A" },
      cursor: "0.10.0",
      stale: false,
    });
    await files.flush();
    expect(await files.readView(SCOPE_A, "page:a.md")).toBeNull();
    disk.cache.failCommits = null;
    await files.flush();
    expect(await launch(disk).files.readView(SCOPE_A, "page:a.md")).toEqual(
      saved("page:a.md", { kind: "page", markdown: "# A" }, "0.10.0"),
    );
  });

  it("restores drained dirty views and stale marks on commit failure even when markStale interleaves mid-flight", async () => {
    const disk = keptDisk();
    const { files, cache } = launch(disk);
    const written = vi.fn();
    files.onViewWritten("page:a.md", written);

    const release = disk.cache.holdCommits();
    disk.cache.failCommits = { match: /INSERT INTO view_rows/, lands: false };
    cache.set(SCOPE_A, {
      view: views.page("a.md"),
      value: { kind: "page", markdown: "# A" },
      cursor: "0.10.0",
      stale: false,
    });
    const flushing = files.flush();
    await vi.waitFor(() => expect(disk.cache.waiting()).toBe(1));

    // Interleave markStale while Transaction #1 is awaiting commit and about to fail.
    cache.markStale(SCOPE_A, "page:a.md");
    release();
    await flushing;

    // Failed commit must NOT notify write listeners.
    expect(written).not.toHaveBeenCalled();

    // Next flush succeeds and writes the full body with stale = 1 (not a no-op UPDATE on missing row).
    disk.cache.failCommits = null;
    await files.flush();
    const persisted = await launch(disk).files.readView(SCOPE_A, "page:a.md");
    expect(persisted).toEqual(
      saved("page:a.md", { kind: "page", markdown: "# A" }, "0.10.0", true),
    );
    expect(written).toHaveBeenCalledTimes(1);
  });

  it("seeds directly from validated watermark even when fresh cursorless views coexist with newer views, and ignores watermark when all views are cursorless", async () => {
    const server = testServer();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    const first = launch(disk);
    // Fresh cursorless collections view + newer page at 0.150.0, with watermark at 0.100.0.
    first.files.write(scope, () => ({
      views: [
        saved("collections", [{ datasetId: "d-1", name: "Tasks" }], null, false),
        saved("page:a.md", { kind: "page", markdown: "# A" }, "0.150.0", false),
      ],
      watermark: "0.100.0",
    }));
    await first.files.flush();

    server.on("GET", feedPath("ws-a", "0.100.0"), held);
    const second = launch(disk);
    const data = open(server, second.cache);
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.100.0"))).toBe(1));
    data.stop();

    // Scope with ONLY cursorless views must ignore any watermark and not start the feed.
    const scopeB = cacheScope(signInTo(server), "ws-b");
    const third = launch(disk);
    third.files.write(scopeB, () => ({
      views: [saved("apps", [], null, false)],
      watermark: "0.100.0",
    }));
    await third.files.flush();
    const fourth = launch(disk);
    const dataB = open(server, fourth.cache, "ws-b");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(server.paths().some((p) => p.includes("/sync/ws-b/ops/changes"))).toBe(false);
    dataB.stop();
  });

  it("discards a watermark whose floor disagrees with cached views, and cleans watermarks on keep and trimTotal", async () => {
    const server = testServer();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    const first = launch(disk);
    first.files.write(scope, () => ({
      views: [saved("fileList", A_FILES, "0.10.0")],
      watermark: "1.50.0",
    }));
    await first.files.flush();
    server.on("GET", feedPath("ws-a", "0.10.0"), held);
    const second = launch(disk);
    const data = open(server, second.cache);
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));
    data.stop();

    // keep() deletes dropped scopes' watermarks while preserving account lists.
    const listKey = JSON.stringify([server.origin, "u-1"]);
    await second.files.writeList(listKey, [{ workspaceId: "ws-b" }]);
    await second.files.keep([SCOPE_B]);
    expect(
      disk.cache.sql("SELECT scope FROM lists ORDER BY scope").map((row) => String(row.scope)),
    ).toEqual([listKey]);
  });

  it("batches lazy and in-memory stale updates while preserving pending fresh bodies", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    const initial: SavedView[] = Array.from({ length: 40 }, (_, i) =>
      saved(`page:p${i}.md`, { kind: "page", markdown: `# ${i}` }, "0.10.0", false),
    );
    files.write(SCOPE_A, () => ({ views: initial }));
    await files.flush();

    const second = launch(disk);
    await second.cache.restore(SCOPE_A);
    // Hydrate half into memory, leave half lazy, and queue one fresh body before marking all stale.
    for (let i = 0; i < 20; i += 1) await second.cache.hydrate(SCOPE_A, `page:p${i}.md`);
    second.cache.set(SCOPE_A, {
      view: views.page("p0.md"),
      value: { kind: "page", markdown: "# Fresh Body" },
      cursor: "0.11.0",
      stale: false,
    });
    for (let i = 0; i < 40; i += 1) second.cache.markStale(SCOPE_A, `page:p${i}.md`);
    await second.files.flush();

    const all = await readAll(launch(disk).files, SCOPE_A);
    expect(all).toHaveLength(40);
    expect(all.every((v) => v.stale)).toBe(true);
    expect(all.find((v) => v.id === "page:p0.md")?.value).toEqual({
      kind: "page",
      markdown: "# Fresh Body",
    });
  });

  it("preserves explicit invalidate() and drop calls made while cold restore is still in flight", async () => {
    const server = testServer();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    const first = launch(disk);
    first.files.write(scope, () => ({
      views: [
        saved("fileList", A_FILES, "0.10.0", false),
        saved(
          "page:a.md",
          { kind: "page", markdown: "# Cached A", objectId: "object-a" },
          "0.10.0",
        ),
      ],
      watermark: "0.10.0",
    }));
    await first.files.flush();

    server.on(
      "POST",
      "/sync/ws-a/ops/listFiles",
      ops(listing(["a.md", "object-a"], ["b.md", "object-b"]), "0.20.0"),
    );
    server.on("GET", feedPath("ws-a", "0.10.0"), held);
    server.on("GET", feedPath("ws-a", "0.20.0"), held);

    const second = launch(disk);
    const data = open(server, second.cache);
    // Subscribe to files and invalidate both subscribed files and unsubscribed page:a.md while restore is in flight.
    data.subscribe(views.files, () => {});
    data.invalidate(views.files);
    data.invalidate(views.page("a.md"), true);

    await vi.waitFor(() =>
      expect(data.state(views.files)).toMatchObject({
        value: [
          { path: "a.md", objectId: "object-a", page: true },
          { path: "b.md", objectId: "object-b", page: true },
        ],
        loading: false,
      }),
    );
    expect(data.state(views.files).stale).toBeUndefined();
    expect(data.state(views.page("a.md")).value).toBeNull();
    await second.files.flush();
    expect((await launch(disk).files.readView(scope, "page:a.md"))?.stale).toBe(true);
    data.stop();
  });

  it("keeps an unloaded thread's onDisk guard active after transient hydration and network failures", async () => {
    const server = testServer();
    const disk = keptDisk();
    const signIn = signInTo(server);
    const scope = cacheScope(signIn, "ws-a");
    const first = launch(disk);
    first.files.write(scope, () => ({
      views: [
        saved(
          "thread:t-1",
          { kind: "thread", id: "t-1", title: "Comment", messages: [] },
          "0.10.0",
          false,
        ),
      ],
      watermark: "0.10.0",
    }));
    await first.files.flush();

    server.on("POST", "/sync/ws-a/ops/chat", {
      status: 503,
      body: { ok: false, code: "server_busy" },
    });
    const change = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.10.0"), () => change.promise);
    server.on("GET", feedPath("ws-a", "0.20.0"), held);

    const second = launch(disk);
    const data = createWorkspaceData({
      signIn,
      workspaceId: "ws-a",
      cache: second.cache,
      // A busy read tries again at once (BUSY_RETRIES), so the failure lands here without real waits.
      sleep: async () => {},
    });
    data.resume();
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));

    // Hydrate fails transiently AND network fallback fails with 503.
    disk.cache.failReads = /WHERE scope = \? AND view_id = \?/;
    const close = data.subscribe(views.thread("t-1"), () => {});
    await vi.waitFor(() => expect(data.state(views.thread("t-1")).failures).toBe(1));
    close();
    disk.cache.failReads = null;

    // A change to the thread must still mark it stale on disk, unloaded, before advancing the watermark.
    change.resolve(feed({ cursor: "0.20.0", changed: { chats: ["t-1"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.20.0"))).toBe(1));
    await second.files.flush();
    data.stop();

    const restored = await launch(disk).files.readView(scope, "thread:t-1");
    expect(restored?.stale).toBe(true);
  });

  it("recomputes scope bytes and cleans empty scope + watermark on corrupt single-row delete", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    files.write(SCOPE_A, () => ({
      views: [
        saved("fileList", A_FILES, "0.10.0", false),
        saved("page:a.md", { kind: "page", markdown: "# A" }, "0.10.0", false),
      ],
      watermark: "0.10.0",
    }));
    await files.flush();

    // Corrupt page:a.md while keeping files intact -> scopes.bytes updates to remaining row's bytes.
    disk.cache.sql(
      "UPDATE view_rows SET value = ? WHERE scope = ? AND view_id = ?",
      "{bad json",
      SCOPE_A,
      "page:a.md",
    );
    const reader = launch(disk).files;
    expect(await reader.readViewChecked(SCOPE_A, "page:a.md")).toEqual({ status: "corrupt" });
    const [remaining] = disk.cache.sql("SELECT bytes FROM view_rows WHERE scope = ?", SCOPE_A);
    const [scopeRow] = disk.cache.sql("SELECT bytes FROM scopes WHERE scope = ?", SCOPE_A);
    expect(Number(scopeRow?.bytes)).toBe(Number(remaining?.bytes));
    expect(
      disk.cache.sql("SELECT scope FROM lists WHERE scope = ?", `watermark:${SCOPE_A}`),
    ).toHaveLength(1);

    // Corrupt the last remaining row -> scopes row and watermark are both deleted.
    disk.cache.sql(
      "UPDATE view_rows SET value = ? WHERE scope = ? AND view_id = ?",
      "{bad json",
      SCOPE_A,
      "fileList",
    );
    expect(await reader.readViewChecked(SCOPE_A, "fileList")).toEqual({ status: "corrupt" });
    expect(disk.cache.sql("SELECT scope FROM scopes WHERE scope = ?", SCOPE_A)).toHaveLength(0);
    expect(
      disk.cache.sql("SELECT scope FROM lists WHERE scope = ?", `watermark:${SCOPE_A}`),
    ).toHaveLength(0);
  });

  it("conservatively invalidates unloaded pages on journal-only edits when listing ownership is uncertain after restart", async () => {
    const server = testServer();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    const first = launch(disk);
    // Stale files listing still says a.md -> obj-1, while fresh unloaded page:a.md on disk holds obj-2.
    const cachedFiles = [{ path: "a.md", objectId: "obj-1", page: true }];
    first.files.write(scope, () => ({
      views: [
        saved("fileList", cachedFiles, "0.10.0", true),
        saved(
          "page:a.md",
          { kind: "page", markdown: "# Cached Obj-2", objectId: "obj-2" },
          "0.11.0",
          false,
        ),
      ],
      watermark: "0.11.0",
    }));
    await first.files.flush();

    const journalEdit = deferred<Answer>();
    server.on("GET", feedPath("ws-a", "0.11.0"), () => journalEdit.promise);
    server.on("GET", feedPath("ws-a", "0.12.1"), held);
    server.on(
      "POST",
      "/sync/ws-a/ops/documentRead",
      ops({ ok: true, path: "a.md", markdown: "# Fresh Obj-2", objectId: "obj-2" }, "0.12.1"),
    );

    const second = launch(disk);
    const data = open(server, second.cache);
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.11.0"))).toBe(1));
    expect(data.state(views.files).value).toEqual(cachedFiles);

    // Journal-only edit to obj-2 arrives while page:a.md is still unloaded on disk.
    journalEdit.resolve(feed({ cursor: "0.12.1", changed: { pages: ["obj-2"] } }));
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.12.1"))).toBe(1));
    await second.files.flush();
    expect((await launch(disk).files.readView(scope, "page:a.md"))?.stale).toBe(true);

    // Opening page:a.md fetches fresh content instead of serving outdated cached content as fresh.
    data.subscribe(views.page("a.md"), () => {});
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md"))).toMatchObject({
        value: { kind: "page", markdown: "# Fresh Obj-2", objectId: "obj-2" },
        loading: false,
      }),
    );
    data.stop();
  });

  it("ignores a pending disk hydration that resolves after a newer network read has started", async () => {
    const server = testServer();
    const disk = keptDisk();
    const scope = cacheScope(signInTo(server), "ws-a");
    const first = launch(disk);
    const cachedFiles = [{ path: "a.md", objectId: "obj-1", page: true }];
    first.files.write(scope, () => ({
      views: [
        saved("fileList", cachedFiles, "0.10.0", false),
        saved(
          "page:a.md",
          { kind: "page", markdown: "# Cached Stale", objectId: "obj-1" },
          "0.10.0",
          false,
        ),
      ],
      watermark: "0.10.0",
    }));
    await first.files.flush();

    const feedChange = deferred<Answer>();
    const networkRead = deferred<Answer>();
    let docCalls = 0;
    server.on("GET", feedPath("ws-a", "0.10.0"), () => feedChange.promise);
    server.on("GET", feedPath("ws-a", "0.11.0"), held);
    server.on("POST", "/sync/ws-a/ops/documentRead", () => {
      docCalls += 1;
      return networkRead.promise;
    });

    const second = launch(disk);
    const gate = deferred<void>();
    const hydrationDone = deferred<void>();
    const originalHydrate = second.cache.hydrate!.bind(second.cache);
    const wrappedCache: typeof second.cache = {
      ...second.cache,
      hydrate: (s, viewId) => {
        const inner = originalHydrate(s, viewId);
        if (!inner) return null;
        return gate.promise
          .then(() => inner)
          .finally(() => {
            hydrationDone.resolve();
          });
      },
    };

    const data = open(server, wrappedCache);
    await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));
    expect(data.state(views.files).value).toEqual(cachedFiles);

    // Subscribe to page:a.md -> disk hydration starts and pauses on gate.
    data.subscribe(views.page("a.md"), () => {});
    expect(data.state(views.page("a.md")).loading).toBe(true);

    // Feed reports a change to obj-1 while hydration is still pending -> starts network read #1.
    feedChange.resolve(feed({ cursor: "0.11.0", changed: { files: ["obj-1"] } }));
    await vi.waitFor(() => expect(docCalls).toBe(1));

    // Deferred disk hydration now resolves while network read #1 is still in flight.
    gate.resolve();
    await hydrationDone.promise;
    await Promise.resolve();
    await Promise.resolve();

    // Hydration must NOT publish cached content, flip loading to false, or start a 2nd network read.
    expect(docCalls).toBe(1);
    expect(data.state(views.page("a.md")).value).toBeNull();
    expect(data.state(views.page("a.md")).loading).toBe(true);

    // Network read #1 resolves and is published cleanly without being superseded.
    networkRead.resolve(
      ops({ ok: true, path: "a.md", markdown: "# Network Fresh", objectId: "obj-1" }, "0.11.0"),
    );
    await vi.waitFor(() =>
      expect(data.state(views.page("a.md"))).toMatchObject({
        value: { kind: "page", markdown: "# Network Fresh", objectId: "obj-1" },
        loading: false,
      }),
    );
    expect(docCalls).toBe(1);
    data.stop();
  });

  it("preserves cached fallback when a network read superseding hydration fails (both orderings and offline reopen)", async () => {
    const cachedFiles = [{ path: "a.md", objectId: "obj-1", page: true }];
    const cachedPage = { kind: "page", markdown: "# Offline Fallback", objectId: "obj-1" };

    // Ordering A: hydration resolves while network read is in flight, then network read fails.
    {
      const server = testServer();
      const disk = keptDisk();
      const scope = cacheScope(signInTo(server), "ws-a");
      const first = launch(disk);
      first.files.write(scope, () => ({
        views: [
          saved("fileList", cachedFiles, "0.10.0", false),
          saved("page:a.md", cachedPage, "0.10.0", false),
        ],
        watermark: "0.10.0",
      }));
      await first.files.flush();

      const feedChange = deferred<Answer>();
      const networkRead = deferred<Answer>();
      let docCalls = 0;
      server.on("GET", feedPath("ws-a", "0.10.0"), () => feedChange.promise);
      server.on("GET", feedPath("ws-a", "0.11.0"), held);
      server.on("POST", "/sync/ws-a/ops/documentRead", () => {
        docCalls += 1;
        if (docCalls === 1) return networkRead.promise;
        return { status: 503, body: { ok: false, code: "server_busy" } };
      });

      const second = launch(disk);
      const gate = deferred<void>();
      const hydrationDone = deferred<void>();
      const originalHydrate = second.cache.hydrate!.bind(second.cache);
      const wrappedCache: typeof second.cache = {
        ...second.cache,
        hydrate: (s, viewId) => {
          const inner = originalHydrate(s, viewId);
          if (!inner) return null;
          return gate.promise
            .then(() => inner)
            .finally(() => {
              hydrationDone.resolve();
            });
        },
      };

      const data = open(server, wrappedCache, "ws-a", signInTo(server), async () => {});
      await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));
      const close = data.subscribe(views.page("a.md"), () => {});
      feedChange.resolve(feed({ cursor: "0.11.0", changed: { files: ["obj-1"] } }));
      await vi.waitFor(() => expect(docCalls).toBe(1));

      // Hydration finishes while network read is still in flight; then network read fails.
      gate.resolve();
      await hydrationDone.promise;
      await Promise.resolve();
      networkRead.resolve({ status: 503, body: { ok: false, code: "server_busy" } });

      await vi.waitFor(() =>
        expect(data.state(views.page("a.md"))).toMatchObject({
          value: cachedPage,
          fromCache: true,
          stale: true,
          problem: "server-busy",
          loading: false,
          failures: 1,
        }),
      );

      // Reopening while the server is still failing keeps the cached body visible.
      close();
      data.subscribe(views.page("a.md"), () => {});
      await vi.waitFor(() => expect(data.state(views.page("a.md")).failures).toBe(2));
      expect(data.state(views.page("a.md"))).toMatchObject({
        value: cachedPage,
        fromCache: true,
        stale: true,
        problem: "server-busy",
        loading: false,
      });
      data.stop();
    }

    // Ordering B: superseding network read fails BEFORE hydration resolves.
    {
      const server = testServer();
      const disk = keptDisk();
      const scope = cacheScope(signInTo(server), "ws-a");
      const first = launch(disk);
      first.files.write(scope, () => ({
        views: [
          saved("fileList", cachedFiles, "0.10.0", false),
          saved("page:a.md", cachedPage, "0.10.0", false),
        ],
        watermark: "0.10.0",
      }));
      await first.files.flush();

      const feedChange = deferred<Answer>();
      let docCalls = 0;
      server.on("GET", feedPath("ws-a", "0.10.0"), () => feedChange.promise);
      server.on("GET", feedPath("ws-a", "0.11.0"), held);
      server.on("POST", "/sync/ws-a/ops/documentRead", () => {
        docCalls += 1;
        return { status: 503, body: { ok: false, code: "server_busy" } };
      });

      const second = launch(disk);
      const gate = deferred<void>();
      const originalHydrate = second.cache.hydrate!.bind(second.cache);
      const wrappedCache: typeof second.cache = {
        ...second.cache,
        hydrate: (s, viewId) => {
          if (!second.cache.hasLazy(s, viewId)) return null;
          return gate.promise.then(() => originalHydrate(s, viewId));
        },
      };

      const data = open(server, wrappedCache, "ws-a", signInTo(server), async () => {});
      await vi.waitFor(() => expect(count(server, feedPath("ws-a", "0.10.0"))).toBe(1));
      data.subscribe(views.page("a.md"), () => {});
      feedChange.resolve(feed({ cursor: "0.11.0", changed: { files: ["obj-1"] } }));
      await vi.waitFor(() => expect(data.state(views.page("a.md")).failures).toBe(1));
      expect(docCalls).toBe(1 + BUSY_RETRIES);
      expect(data.state(views.page("a.md")).value).toBeNull();
      expect(second.cache.get(scope, "page:a.md")).toBeUndefined();

      // Hydration now finishes after the network read already failed -> publishes cached fallback with error intact.
      gate.resolve();
      await vi.waitFor(() =>
        expect(data.state(views.page("a.md"))).toMatchObject({
          value: cachedPage,
          fromCache: true,
          stale: true,
          problem: "server-busy",
          loading: false,
          failures: 1,
        }),
      );
      expect(docCalls).toBe(1 + BUSY_RETRIES);
      data.stop();
    }
  });
});
