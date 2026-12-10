import { existsSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccount, type StoredSignIn } from "./account";
import { createCacheRows, SCOPE_MAX_BYTES, type CacheRows, type SavedView } from "./cacheRows";
import { createServerClient } from "./client";
import { CACHE_FORMAT, openNow } from "./keptStore";
import { createOpenWorkspace } from "./openWorkspace";
import { pendingSignOuts } from "./pushRegistration";
import { keptDisk, type KeptDisk } from "./testKeptDisk";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";
import {
  cacheScope,
  createReadCache,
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
function launch(
  disk: KeptDisk,
  options: { scopeMaxBytes?: number; totalMaxBytes?: number; now?: () => number } = {},
) {
  const files = createCacheRows(disk.cache.launch(), { now: () => ++clock, ...options });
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
const saved = (id: string, value: unknown, cursor = "0.5.2", stale = false): SavedView => ({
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
      saved("files", [{ path: "a.md", objectId: "object-a", page: true }]),
      saved("page:a.md", { kind: "page", markdown: "# A" }, "0.6.1", true),
    ];
    files.write(SCOPE_A, () => ({ views }));
    await files.flush();
    expect(stored(disk)).toEqual([SCOPE_A]);
    await expect(readAll(launch(disk).files, SCOPE_A)).resolves.toEqual(views);
  });

  it.each(["of another format", "damaged"])(
    "starts cache.db empty when it is %s, and leaves kept.db as it was",
    async (how) => {
      const disk = keptDisk();
      disk.sql("INSERT INTO notice_lists (origin, account_id, rows) VALUES ('o', 'u', '[]')");
      const first = launch(disk).files;
      first.write(SCOPE_A, () => ({ views: [saved("files", [])] }));
      await first.flush();
      disk.cache.crash();
      if (how === "damaged") {
        for (const suffix of ["-wal", "-shm"]) rmSync(disk.cache.path + suffix, { force: true });
        writeFileSync(disk.cache.path, "not a database ".repeat(1000));
      } else disk.cache.sql(`PRAGMA user_version = ${CACHE_FORMAT + 1}`);

      const { files } = launch(disk);
      await expect(readAll(files, SCOPE_A)).resolves.toEqual([]);
      files.write(SCOPE_B, () => ({ views: [saved("chats", [])] }));
      await files.flush();
      await expect(readAll(launch(disk).files, SCOPE_B)).resolves.toEqual([saved("chats", [])]);
      expect(disk.sql("SELECT rows FROM notice_lists")).toEqual([{ rows: "[]" }]);
    },
  );
});

describe("cache.db failing after it opened", () => {
  it("deletes cache.db when a write finds it damaged, and the next call starts it empty", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    files.write(SCOPE_A, () => ({ views: [saved("files", [])] }));
    await files.flush();
    disk.cache.damaged = true;
    files.write(SCOPE_B, () => ({ views: [saved("files", [])] }));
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
  it("writes an unchanged view's JSON once, and again when its value, cursor or flags change", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    let walks = 0;
    const page = Object.defineProperty({}, "text", {
      enumerable: true,
      get: () => (walks++, "Packing list"),
    });
    const rowsOf = () =>
      disk.cache
        .sql(
          "SELECT view_id, value, cursor, stale, prefetched FROM view_rows ORDER BY listing DESC, updated_at DESC",
        )
        .map((row) => ({
          id: String(row.view_id),
          value: JSON.parse(String(row.value)),
          cursor: row.cursor === null ? null : String(row.cursor),
          stale: row.stale === 1,
          ...(row.prefetched === 1 ? { prefetched: true } : {}),
        }));
    const saveAs = async (...views: SavedView[]) => {
      files.write(SCOPE_A, () => ({ views }));
      await files.flush();
      return rowsOf();
    };
    const list = { rows: ["a"] };
    const first = await saveAs(saved("files", list), saved("page:p-1", page));
    const once = walks;
    expect(once).toBeGreaterThan(0);

    expect(await saveAs(saved("files", { rows: ["a", "b"] }), saved("page:p-1", page))).toEqual([
      saved("files", { rows: ["a", "b"] }),
      saved("page:p-1", { text: "Packing list" }),
    ]);
    expect(walks).toBe(once);
    expect(await saveAs(saved("files", list), saved("page:p-1", page))).toEqual(first);
    expect(walks).toBe(once);

    await saveAs(saved("files", list), saved("page:p-1", page, "0.5.3"));
    await saveAs(saved("files", list), saved("page:p-1", page, "0.5.3", true));
    await saveAs(saved("files", list), {
      ...saved("page:p-1", page, "0.5.3", true),
      prefetched: true,
    });
    expect(walks).toBe(once * 4);
    expect(rowsOf()[1]).toEqual({
      ...saved("page:p-1", { text: "Packing list" }, "0.5.3", true),
      prefetched: true,
    });
  });

  it("keeps a 2 MiB page, and leaves out the views past a scope's cap, keeping the listings", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    const page = (n: number) =>
      saved(`page:${n}.md`, { kind: "page", markdown: `${n}`.repeat(2 * 1024 * 1024) });
    const listings = [
      saved("files", [{ path: "0.md", objectId: "object-0", page: true }]),
      saved("chats", []),
    ];
    files.write(SCOPE_A, () => ({ views: [...listings, page(1)] }));
    await files.flush();
    expect(new Set((await readAll(files, SCOPE_A)).map((view) => view.id))).toEqual(
      new Set(["files", "chats", "page:1.md"]),
    );

    files.write(SCOPE_A, () => ({ views: [...listings, ...[1, 2, 3, 4, 5, 6].map(page)] }));
    await files.flush();
    const kept = await readAll(files, SCOPE_A);
    expect(sizeOf(disk, SCOPE_A)).toBeLessThanOrEqual(SCOPE_MAX_BYTES);
    expect(kept.map((view) => view.id)).toEqual([
      "chats",
      "files",
      "page:6.md",
      "page:5.md",
      "page:4.md",
      "page:3.md",
    ]);
  });

  it("keeps every scope's views under the total cap by deleting the scopes used least recently, across a relaunch", async () => {
    const disk = keptDisk();
    const scope = (n: number) => JSON.stringify(["https://dohc.example.com", "u-1", `ws-${n}`]);
    const views = [saved("page:a.md", { kind: "page", markdown: "x".repeat(1000) })];
    const totalMaxBytes = 3 * Buffer.byteLength(JSON.stringify(views));
    const first = launch(disk, { totalMaxBytes }).files;
    for (const n of [1, 2, 3]) {
      first.write(scope(n), () => ({ views }));
      await first.flush();
    }
    await first.readListings(scope(1));
    first.write(scope(4), () => ({ views }));
    await first.flush();
    expect(stored(disk)).toEqual([1, 3, 4].map(scope).sort());

    // A relaunch keeps when each was last used, a read included: 3 goes first.
    const second = launch(disk, { totalMaxBytes }).files;
    second.write(scope(5), () => ({ views }));
    await second.flush();
    expect(stored(disk)).toEqual([1, 4, 5].map(scope).sort());
  });
});

describe("deleting views", () => {
  it("wins over a write in flight, and over one waiting on its timer", async () => {
    const disk = keptDisk();
    const { files } = launch(disk);
    files.write(SCOPE_B, () => ({ views: [saved("files", [])] }));
    await files.flush();
    const release = disk.cache.holdCommits();
    files.write(SCOPE_A, () => ({ views: [saved("files", [])] }));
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
) {
  const data = createWorkspaceData({ signIn, workspaceId, cache });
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

  it("paints the loading state before the row is read, and asks the server nothing until it is", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    await readBeforeRelaunch(server, disk);
    const calls = server.calls.length;
    const release = disk.cache.holdCommits();

    const { cache } = launch(disk);
    const data = open(server, cache);
    const painted = vi.fn();
    data.subscribe(views.files, painted);
    expect(data.state(views.files)).toMatchObject({ value: null, loading: true, problem: null });
    data.retry(views.files);
    expect(server.calls).toHaveLength(calls);
    release();
    await vi.waitFor(() => expect(data.state(views.files).value).toEqual(A_FILES));
    expect(painted).toHaveBeenCalled();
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

describe("a restore that a delete overtakes", () => {
  function heldFiles() {
    let answer!: (views: readonly SavedView[]) => void;
    const read = new Promise<readonly SavedView[]>((done) => {
      answer = done;
    });
    const files: CacheRows = {
      readListings: () => read.then((views) => ({ views, lazy: [] })),
      readView: async () => null,
      write: () => {},
      flush: async () => {},
      remove: async () => {},
      removeAll: async () => {},
      keep: async () => {},
      readList: async () => null,
      writeList: async () => {},
    };
    return { files, answer };
  }
  const SAVED_FILES = saved("files", A_FILES);

  it("adds nothing when the scope is dropped after the row is read", async () => {
    const { files, answer } = heldFiles();
    const cache = createReadCache(files);
    const restoring = cache.restore(SCOPE_A);
    answer([SAVED_FILES]);
    cache.drop(SCOPE_A);
    await restoring;
    expect(cache.entries(SCOPE_A)).toEqual([]);
  });
});

describe("the saved workspace list", () => {
  const SIGN_IN_SCOPE = JSON.stringify(["https://dohc.example.com", "u-1"]);
  const entry = (workspaceId: string, showOnPhone = true) => ({
    workspaceId,
    name: workspaceId,
    canOpen: true,
    showOnPhone,
    role: "owner",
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

  it("opens the last workspace from the cache after a relaunch, while the server's list is still on its way", async () => {
    const server = serverWithA();
    const disk = keptDisk();
    await readBoth(server, disk);
    server.on("GET", "/sync/account/workspaces", held);
    const listReads = count(server, "/sync/account/workspaces");
    const reads = count(server, "/sync/ws-a/ops/listFiles");

    const { list, workspace } = launchAccount(server, disk);
    await vi.waitFor(() => expect(workspace.state().currentWorkspaceId).toBe("ws-a"));
    const data = workspace.state().data!;
    data.subscribe(views.files, () => {});
    await vi.waitFor(() => expect(data.state(views.files).value).toEqual(A_FILES));
    expect(list.state()).toMatchObject({ status: "ready", problem: null });
    expect(count(server, "/sync/account/workspaces")).toBe(listReads + 1);
    expect(count(server, "/sync/ws-a/ops/listFiles")).toBe(reads);
    workspace.stop();
  });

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
    await expect(launch(disk).files.readList(SIGN_IN_SCOPE)).resolves.toEqual([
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

describe("a launch", () => {
  const SAVED: StoredSignIn = {
    origin: "https://dohc.example.com",
    token: "tok-1",
    userId: "u-1",
    email: "ice@example.com",
  };
  const entry = (workspaceId: string) => ({
    workspaceId,
    name: workspaceId,
    canOpen: true,
    showOnPhone: true,
    role: "owner",
  });

  async function relaunch(signingOut: boolean) {
    const disk = keptDisk();
    const seeded = launch(disk).files;
    await seeded.writeList(JSON.stringify([SAVED.origin, SAVED.userId]), [
      entry("ws-a"),
      entry("ws-b"),
    ]);
    await seeded.writeList(JSON.stringify([SAVED.origin, SAVED.userId, "chosen"]), "ws-b");
    disk.cache.crash();

    const kept = disk.launch();
    const cacheFile = disk.cache.launch();
    const files = createCacheRows(cacheFile);
    made.push(files);
    const reads: string[] = [];
    const cache = createReadCache({
      ...files,
      readList: (scope) => (reads.push(scope), files.readList(scope)),
    });
    const keychain = memoryStore(SAVED);
    const answerKeychain = keychain.holdLoads();
    const check = deferred<boolean>();
    const account = createAccount({
      store: keychain.store,
      fetch: testServer().fetch,
      pendingSignOuts: { ...pendingSignOuts(kept), isPending: () => check.promise },
      onSaved: (saved) => cache.preload(saved),
    });
    cache.follow(account);
    const opened = openNow([kept, cacheFile]);
    void account.restore();
    expect(await opened).toBe(true);
    expect(existsSync(disk.path)).toBe(true);
    expect(account.state().status).toBe("loading");

    answerKeychain();
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(account.state().status).toBe("loading");
    check.resolve(signingOut);
    await vi.waitFor(() => expect(account.state().status).not.toBe("loading"));
    return { disk, files, cache, account, reads };
  }

  it("stays signed out, and deletes the cache.db it read early, when a Sign out waits to finish", async () => {
    const { disk, files, account } = await relaunch(true);
    expect(account.state().status).toBe("signed-out");
    await files.flush();
    expect(existsSync(disk.cache.path)).toBe(false);
  });

  it("deletes cache.db when Try again finds a Sign out waiting, after the first check couldn't read kept.db", async () => {
    const disk = keptDisk();
    await launch(disk).files.writeList(JSON.stringify([SAVED.origin, SAVED.userId]), [
      entry("ws-a"),
    ]);
    disk.cache.crash();
    const { files, cache } = launch(disk);
    let checks = 0;
    const account = createAccount({
      store: memoryStore(SAVED).store,
      fetch: testServer().fetch,
      pendingSignOuts: {
        ...pendingSignOuts(disk.launch()),
        isPending: async () => {
          checks += 1;
          if (checks === 1) throw new Error("kept.db couldn't be read");
          return true;
        },
      },
      onSaved: (saved) => cache.preload(saved),
    });
    cache.follow(account);
    await account.restore();
    expect(account.state().status).toBe("unreadable");
    await account.restore();
    expect(account.state().status).toBe("signed-out");
    await files.flush();
    expect(existsSync(disk.cache.path)).toBe(false);
  });
});
