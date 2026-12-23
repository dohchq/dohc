import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Pictures in a real folder, through the parts of expo-file-system the store uses. A new store over the same folder is
// the next launch.

const disk = vi.hoisted(() => ({
  root: "",
  beforeWrite: null as null | (() => void | Promise<void>),
  /** Writes only this many bytes, and says nothing, as Android can. */
  writes: Infinity,
  keepsFiles: false,
}));
vi.mock("expo-file-system", () => {
  class Item {
    readonly uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = join(...parts.map((part) => (typeof part === "string" ? part : part.uri)));
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf("/") + 1);
    }
    get exists() {
      return existsSync(this.uri);
    }
    delete() {
      if (disk.keepsFiles) throw new Error("busy");
      rmSync(this.uri, { recursive: true });
    }
  }
  class MockFile extends Item {
    get size() {
      return this.exists ? statSync(this.uri).size : 0;
    }
    async write(bytes: Uint8Array) {
      await disk.beforeWrite?.();
      writeFileSync(this.uri, bytes.subarray(0, disk.writes));
    }
    writeSync(text: string) {
      writeFileSync(this.uri, text);
    }
    textSync() {
      return readFileSync(this.uri, "utf8");
    }
  }
  class MockDirectory extends Item {
    create() {
      mkdirSync(this.uri, { recursive: true });
    }
    list() {
      return readdirSync(this.uri, { withFileTypes: true }).map((entry) =>
        entry.isDirectory()
          ? new MockDirectory(this.uri, entry.name)
          : new MockFile(this.uri, entry.name),
      );
    }
  }
  return {
    Directory: MockDirectory,
    File: MockFile,
    FileMode: {},
    Paths: {
      get cache() {
        return { uri: disk.root };
      },
    },
  };
});
vi.mock("expo-document-picker", () => ({}));
vi.mock("expo-image-picker", () => ({}));

import { createAccount, type SignIn } from "./account";
import type { AccountWorkspace, WorkspaceRole } from "./api";
import { createCacheRows } from "./cacheRows";
import { createServerClient } from "./client";
import { createOpenWorkspace } from "./openWorkspace";
import { createPictureCache, createPictureFiles, PICTURE_CACHE_DIR } from "./pictureFiles";
import { keptDisk } from "./testKeptDisk";
import { deferred, memoryStore, serveSessionEnd, testServer, type Answer } from "./testServer";
import { createReadCache, createWorkspaceData, views } from "./workspaceData";
import { createWorkspaceList } from "./workspaceList";
import { FEED_HOLD_MS } from "./workspaceReads";

beforeEach(() => {
  disk.root = mkdtempSync(join(tmpdir(), "dohc-pictures-"));
  disk.beforeWrite = null;
  disk.writes = Infinity;
  disk.keepsFiles = false;
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(disk.root, { recursive: true, force: true });
});

const PHOTO = "Trip/photo.jpg";
const bytes = (fill: number, size = 100) => new Uint8Array(size).fill(fill);
const picture = (fill: number, size = 100): Answer => ({
  status: 200,
  bytes: bytes(fill, size),
  headers: { etag: `"${fill}-${size}"` },
});
const route = (path: string, workspaceId = "ws-a") =>
  `/sync/${workspaceId}/ops/fileBytes?path=${encodeURIComponent(path)}`;
const folder = () => join(disk.root, PICTURE_CACHE_DIR);
/** The picture files on disk, by their first byte. */
const onDisk = () =>
  existsSync(folder())
    ? readdirSync(folder(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) =>
          readdirSync(join(folder(), entry.name)).map(
            (name) => readFileSync(join(folder(), entry.name, name))[0],
          ),
        )
        .sort()
    : [];

const workspace = (workspaceId = "ws-a", role: WorkspaceRole = "owner") => ({
  workspaceId,
  role,
  isOpen: () => true,
});

function setup(options: Parameters<typeof createPictureFiles>[0] = {}) {
  const server = testServer();
  /** Serves `path` as the relay does: 304 when the request names what it has now. */
  const serve = (path: string, current: () => Answer, workspaceId?: string) =>
    server.on("GET", route(path, workspaceId), (call) => {
      const answer = current();
      return answer !== "offline" &&
        answer.headers?.etag !== undefined &&
        call.headers["if-none-match"] === answer.headers.etag
        ? { status: 304, headers: { etag: answer.headers.etag } }
        : answer;
    });
  const signInAs = (userId: string) => ({
    client: createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: new AbortController().signal,
    }),
    isCurrent: () => true,
    origin: server.origin,
    userId,
  });
  const signIn = signInAs("u-1");
  const launch = () => createPictureFiles(options);
  return { server, serve, signInAs, signIn, launch, files: launch() };
}
type Files = ReturnType<typeof createPictureFiles>;
type Who = Parameters<Files["open"]>[0];

/** Opens the picture as a screen does, reads what it would show, and closes. */
async function show(files: Files, signIn: Who, path = PHOTO, where = workspace()) {
  const opened = await files.open(signIn, where, path, { maxBytes: 1000 });
  const shown = readFileSync(opened.uri)[0];
  opened.release();
  return shown;
}
const sent = (server: ReturnType<typeof testServer>) =>
  server.calls.map((call) => call.headers["if-none-match"] ?? null);

describe("a picture opened again", () => {
  it("shows from disk after the server's 304, in the same launch and the next", async () => {
    const { server, serve, signIn, files, launch } = setup();
    serve(PHOTO, () => picture(1));
    expect(await show(files, signIn)).toBe(1);
    expect(await show(files, signIn)).toBe(1);
    files.flush();
    expect(await show(launch(), signIn)).toBe(1);
    expect(sent(server)).toEqual([null, '"1-100"', '"1-100"']);
    expect(onDisk()).toEqual([1]);
  });

  it("shows a changed file's new bytes, and keeps the old file only while a screen shows it", async () => {
    const { serve, signIn, files } = setup();
    let now = picture(1);
    serve(PHOTO, () => now);
    const first = await files.open(signIn, workspace(), PHOTO, { maxBytes: 1000 });
    now = picture(2);
    expect(await show(files, signIn)).toBe(2);
    expect(readFileSync(first.uri)[0]).toBe(1);
    first.release();
    expect(onDisk()).toEqual([2]);
  });

  it("keeps the newer version when an older download finishes after it", async () => {
    const { serve, signIn, files, launch } = setup();
    let now: Answer = picture(1);
    serve(PHOTO, () => now);
    const writing = deferred<void>();
    const reached = deferred<void>();
    disk.beforeWrite = () => {
      disk.beforeWrite = null;
      reached.resolve();
      return writing.promise;
    };
    const older = show(files, signIn);
    await reached.promise;
    now = picture(2);
    expect(await show(files, signIn)).toBe(2);
    writing.resolve();
    expect(await older).toBe(1);
    files.flush();
    expect(onDisk()).toEqual([2]);
    now = "offline";
    expect(await show(launch(), signIn)).toBe(2);
  });

  it("keeps one file when iOS answers the 304 from its own cache, as a 200 with the same ETag", async () => {
    const { server, signIn, files } = setup();
    server.on("GET", route(PHOTO), picture(1));
    const first = await files.open(signIn, workspace(), PHOTO, { maxBytes: 1000 });
    const second = await files.open(signIn, workspace(), PHOTO, { maxBytes: 1000 });
    expect(second.uri).toBe(first.uri);
    expect(onDisk()).toEqual([1]);
  });

  it("downloads again a file the system deleted, before or during the check", async () => {
    const { server, serve, signIn, files } = setup();
    serve(PHOTO, () => picture(1));
    await show(files, signIn);
    rmSync(folder(), { recursive: true });
    expect(await show(files, signIn)).toBe(1);
    server.on(
      "GET",
      route(PHOTO),
      () => {
        rmSync(folder(), { recursive: true });
        return { status: 304 };
      },
      picture(1),
    );
    expect(await show(files, signIn)).toBe(1);
    expect(sent(server)).toEqual([null, null, '"1-100"', null]);
  });

  it("keeps what a second download found, when another open answered during the check", async () => {
    const { server, signIn, files, launch } = setup();
    server.on("GET", route(PHOTO), picture(1));
    await show(files, signIn);
    const check = deferred<Answer>();
    server.on("GET", route(PHOTO), () => check.promise, picture(1), picture(2), "offline");
    const older = show(files, signIn);
    await vi.waitFor(() => expect(server.calls).toHaveLength(2));
    // The system deletes the file, and another screen downloads it before it changes.
    rmSync(folder(), { recursive: true });
    expect(await show(files, signIn)).toBe(1);
    check.resolve({ status: 304 });
    expect(await older).toBe(2);
    files.flush();
    expect(onDisk()).toEqual([2]);
    expect(await show(launch(), signIn)).toBe(2);
  });
});

describe("what the server says of a kept picture", () => {
  it("deletes it, and shows nothing, at a 404 or a refusal", async () => {
    for (const status of [404, 403]) {
      const { serve, signIn, files } = setup();
      let now: Answer = picture(1);
      serve(PHOTO, () => now);
      await show(files, signIn);
      now = { status, body: {} };
      await expect(show(files, signIn)).rejects.toMatchObject({ status });
      expect(onDisk()).toEqual([]);
      now = "offline";
      await expect(show(files, signIn)).rejects.toMatchObject({ problem: "offline" });
    }
  });

  it("shows it offline or while the server is busy, as a kept page does", async () => {
    const { serve, signIn, files } = setup();
    let now: Answer = picture(1);
    serve(PHOTO, () => now);
    await show(files, signIn);
    for (const answer of ["offline", { status: 503, body: {} }] as const) {
      now = answer;
      expect(await show(files, signIn)).toBe(1);
    }
  });
});

describe("a kept picture that may no longer be the right one", () => {
  it("does not show the old bytes once the server has begun to send new ones, or is too busy to", async () => {
    const { server, serve, signIn, files } = setup();
    serve(PHOTO, () => picture(1));
    await show(files, signIn);
    server.on("GET", route(PHOTO), { status: 429, body: {} });
    await expect(show(files, signIn)).rejects.toMatchObject({ problem: "server-busy" });
    const breaking = createServerClient({
      origin: server.origin,
      token: "tok",
      signal: new AbortController().signal,
      fetch: async () => {
        let sent = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) controller.error(new Error("connection lost"));
              else controller.enqueue(bytes(2, 10));
              sent = true;
            },
          }),
          { status: 200, headers: { etag: '"2-100"' } },
        );
      },
    });
    await expect(show(files, { ...signIn, client: breaking })).rejects.toMatchObject({
      problem: "offline",
      status: 200,
    });
  });

  it("shows offline to a screen that asked for one object only if the server confirmed that object", async () => {
    const { server, signIn, files } = setup();
    const open = (expectedObjectId: string) =>
      files.open(signIn, workspace(), PHOTO, { maxBytes: 1000, expectedObjectId });
    server.on("GET", `${route(PHOTO)}&expectedObjectId=a`, picture(1), "offline");
    server.on("GET", `${route(PHOTO)}&expectedObjectId=b`, "offline");
    (await open("a")).release();
    await expect(open("b")).rejects.toMatchObject({ problem: "offline" });
    (await open("a")).release();
  });

  it("keeps another screen's file until it closes when a screen asks for an object no longer there", async () => {
    const { server, serve, signIn, files } = setup();
    serve(PHOTO, () => picture(1));
    server.on("GET", `${route(PHOTO)}&expectedObjectId=old`, { status: 404, body: {} });
    const chat = createPictureCache(signIn, workspace(), files);
    await chat.picture(PHOTO);
    await expect(
      files.open(signIn, workspace(), PHOTO, { maxBytes: 1000, expectedObjectId: "old" }),
    ).rejects.toMatchObject({ problem: "not-found" });
    expect(onDisk()).toEqual([1]);
    chat.close();
    expect(onDisk()).toEqual([]);
  });

  it("holds each screen to its own size limit, and leaves a larger one's file", async () => {
    const { serve, signIn, files } = setup();
    let size = 900;
    serve(PHOTO, () => ({ ...(picture(1, size) as object), status: 200 }));
    await show(files, signIn);
    const small = () => files.open(signIn, workspace(), PHOTO, { maxBytes: 500 });
    await expect(small()).rejects.toMatchObject({ status: 413 });
    expect(await show(files, signIn)).toBe(1);
    size = 100;
    expect((await small()).size).toBe(100);
  });
});

describe("a refusal", () => {
  const refusal: Answer = { status: 404, body: {} };

  it("keeps nothing of a download it overtakes", async () => {
    const { server, serve, signIn, files, launch } = setup();
    serve(PHOTO, () => picture(1));
    const writing = deferred<void>();
    const reached = deferred<void>();
    disk.beforeWrite = () => {
      reached.resolve();
      return writing.promise;
    };
    const download = show(files, signIn);
    await reached.promise;
    server.on("GET", route(PHOTO), refusal, "offline");
    await expect(show(files, signIn)).rejects.toMatchObject({ problem: "not-found" });
    writing.resolve();
    await download;
    files.flush();
    expect(onDisk()).toEqual([]);
    await expect(show(launch(), signIn)).rejects.toMatchObject({ problem: "offline" });
  });

  it("counts after the person has switched to another workspace", async () => {
    const { server, serve, signIn, files, launch } = setup();
    serve(PHOTO, () => picture(1));
    await show(files, signIn);
    const answer = deferred<Answer>();
    server.on("GET", route(PHOTO), () => answer.promise, "offline");
    let open = true;
    const checking = files.open(signIn, { ...workspace(), isOpen: () => open }, PHOTO, {
      maxBytes: 1000,
    });
    open = false;
    answer.resolve(refusal);
    await expect(checking).rejects.toMatchObject({ problem: "cancelled" });
    files.flush();
    await expect(show(launch(), signIn)).rejects.toMatchObject({ problem: "offline" });
    expect(onDisk()).toEqual([]);
  });

  it("counts at the second read, when the system deleted the file during the first", async () => {
    const { server, serve, signIn, files, launch } = setup();
    serve(PHOTO, () => picture(1));
    await show(files, signIn);
    const writing = deferred<void>();
    let download: Promise<unknown> = Promise.resolve();
    server.on(
      "GET",
      route(PHOTO),
      async () => {
        rmSync(folder(), { recursive: true });
        const reached = deferred<void>();
        disk.beforeWrite = () => {
          reached.resolve();
          return writing.promise;
        };
        download = show(files, signIn);
        await reached.promise;
        return { status: 304 };
      },
      picture(2),
      refusal,
      "offline",
    );
    await expect(show(files, signIn)).rejects.toMatchObject({ problem: "not-found" });
    writing.resolve();
    await download;
    files.flush();
    await expect(show(launch(), signIn)).rejects.toMatchObject({ problem: "offline" });
  });

  it.each([
    [404, "not-found"],
    [413, "refused"],
  ])(
    "counts as a %i before its body arrives, and once the screen has closed",
    async (status, problem) => {
      const { serve, signIn, server, files } = setup();
      serve(PHOTO, () => picture(1));
      await show(files, signIn);
      const closing = new AbortController();
      const client = createServerClient({
        origin: server.origin,
        token: "tok",
        signal: new AbortController().signal,
        fetch: async () => {
          closing.abort();
          return { status, json: () => new Promise(() => {}) };
        },
      });
      await expect(
        files.open({ ...signIn, client }, workspace(), PHOTO, {
          maxBytes: 1000,
          signal: closing.signal,
        }),
      ).rejects.toMatchObject({ problem, status });
      expect(onDisk()).toEqual([]);
    },
  );

  it("holds after the app ends, even when deleting the file failed", async () => {
    const { serve, signIn, files, launch } = setup();
    let now: Answer = picture(1);
    serve(PHOTO, () => now);
    await show(files, signIn);
    files.flush();
    disk.keepsFiles = true;
    now = refusal;
    await expect(show(files, signIn)).rejects.toMatchObject({ problem: "not-found" });
    expect(onDisk()).toEqual([1]);
    disk.keepsFiles = false;
    now = "offline";
    await expect(show(launch(), signIn)).rejects.toMatchObject({ problem: "offline" });
    expect(onDisk()).toEqual([]);
  });
});

describe("whose picture it is", () => {
  it("never shows one account's, workspace's or role's file as another's at the same path", async () => {
    const { server, serve, signIn, signInAs, files } = setup();
    serve(PHOTO, () => picture(1));
    serve(PHOTO, () => picture(2), "ws-b");
    expect(await show(files, signIn)).toBe(1);
    expect(await show(files, signIn, PHOTO, workspace("ws-b"))).toBe(2);
    await show(files, signIn, PHOTO, workspace("ws-a", "member"));
    await show(files, signInAs("u-2"));
    expect(sent(server)).toEqual([null, null, null, null]);

    serve(PHOTO, () => "offline", "ws-b");
    serve(PHOTO, () => "offline");
    await expect(show(files, signInAs("u-3"))).rejects.toMatchObject({ problem: "offline" });
    expect(await show(files, signIn, PHOTO, workspace("ws-b"))).toBe(2);
  });
});

describe("deleting pictures", () => {
  const listedAs = (...workspaces: AccountWorkspace[]): Answer => ({
    status: 200,
    body: { ok: true, workspaces },
  });
  const entry = (workspaceId: string, showOnPhone = true): AccountWorkspace => ({
    workspaceId,
    name: workspaceId,
    canOpen: true,
    showOnPhone,
    role: "owner",
  });

  /** One run of the app's account, read cache and pictures over the same disk, following the saved sign-in. */
  function run(context: ReturnType<typeof setup>, token: ReturnType<typeof memoryStore>) {
    const files = context.launch();
    const rows = createCacheRows(keptDisk().cache.launch());
    const cache = createReadCache(rows, files);
    const account = createAccount({ store: token.store, fetch: context.server.fetch });
    cache.follow(account);
    const signedIn = (): SignIn => {
      const state = account.state();
      if (state.status !== "signed-in") throw new Error(state.status);
      return state.signIn;
    };
    return { files, cache, account, signedIn };
  }
  const savedAs = (origin: string, userId = "u-1") =>
    memoryStore({ origin, token: "tok", userId, email: "a@example.com" });

  it("keeps them when the saved sign-in is read at launch, and deletes them at Sign out", async () => {
    const context = setup();
    context.serve(PHOTO, () => picture(1));
    serveSessionEnd(context.server);
    const token = savedAs(context.server.origin);
    const first = run(context, token);
    await first.account.restore();
    await show(first.files, first.signedIn());
    first.cache.flush();

    const second = run(context, token);
    await second.account.restore();
    expect(onDisk()).toEqual([1]);
    await show(second.files, second.signedIn());
    expect(context.server.calls.at(-1)!.headers["if-none-match"]).toBe('"1-100"');

    await second.account.signOut();
    expect(existsSync(folder())).toBe(false);
  });

  it("deletes them at a 401, also when a picture's own check gets it", async () => {
    const context = setup();
    let now: Answer = picture(1);
    context.serve(PHOTO, () => now);
    const { files, account, signedIn } = run(context, savedAs(context.server.origin));
    await account.restore();
    const signIn = signedIn();
    await show(files, signIn);
    now = { status: 401, body: {} };
    await expect(show(files, signIn)).rejects.toMatchObject({ problem: "cancelled" });
    expect(account.state().status).toBe("signed-out");
    expect(existsSync(folder())).toBe(false);
  });

  it("deletes them at a launch that finds no sign-in", async () => {
    const context = setup();
    context.serve(PHOTO, () => picture(1));
    await show(context.files, context.signIn);
    context.files.flush();
    const { account } = run(context, memoryStore(null));
    await account.restore();
    expect(existsSync(folder())).toBe(false);
  });

  it("deletes another account's, and a workspace's that no longer shows, once the list is read", async () => {
    const context = setup();
    for (const id of ["ws-a", "ws-b"])
      context.serve(PHOTO, () => picture(id === "ws-a" ? 1 : 2), id);
    await show(context.files, context.signIn);
    await show(context.files, context.signIn, PHOTO, workspace("ws-b"));
    await show(context.files, context.signInAs("u-2"));
    context.files.flush();
    expect(onDisk()).toEqual([1, 1, 2]);

    const { cache, account, signedIn } = run(context, savedAs(context.server.origin));
    await account.restore();
    context.server.on(
      "GET",
      "/sync/account/workspaces",
      listedAs(entry("ws-a"), entry("ws-b", false)),
    );
    createWorkspaceList(signedIn(), cache.savedList(signedIn())).reload();
    await vi.waitFor(() => expect(onDisk()).toEqual([1]));
  });

  it("deletes a workspace's when Show on phone goes off here, or the server answers 404 for it", async () => {
    for (const how of ["hidden", "gone"] as const) {
      const context = setup();
      context.serve(PHOTO, () => picture(1));
      context.serve(PHOTO, () => picture(2), "ws-b");
      const { server } = context;
      const { files, cache, account, signedIn } = run(context, savedAs(server.origin));
      await account.restore();
      const signIn = signedIn();
      const removed = deferred<Answer>();
      server.on("GET", "/sync/account/workspaces", listedAs(entry("ws-a"), entry("ws-b")));
      for (const id of ["ws-a", "ws-b"])
        server.on("POST", `/sync/${id}/ops/listFiles`, {
          status: 200,
          body: { ok: true, result: { ok: true, files: [], folders: [] }, cursor: "0.5.2" },
        });
      server.on(
        "GET",
        `/sync/ws-a/ops/changes?since=0.5.2&hold=${FEED_HOLD_MS}`,
        () => removed.promise,
      );
      const list = createWorkspaceList(signIn);
      const open = createOpenWorkspace({ signIn, list, cache });
      open.subscribe(() => {});
      open.resume();
      list.reload();
      await vi.waitFor(() => expect(open.state().data?.workspaceId).toBe("ws-a"));
      await show(files, signIn);
      await show(files, signIn, PHOTO, workspace("ws-b"));
      expect(onDisk()).toEqual([1, 2]);
      if (how === "hidden") open.setShowOnPhone("ws-a", false);
      else {
        open.state().data!.subscribe(views.files, () => {});
        removed.resolve({ status: 404, body: {} });
      }
      await vi.waitFor(() => expect(onDisk()).toEqual([2]));
      open.stop();
      files.clear();
    }
  });

  it("takes a version a screen still shows too, so ending the app then brings none back", async () => {
    for (const how of ["clear", "drop", "keep"] as const) {
      const { signIn, serve, files, launch } = setup();
      let now = picture(1);
      serve(PHOTO, () => now);
      await files.open(signIn, workspace(), PHOTO, { maxBytes: 1000 });
      files.flush();
      now = picture(2);
      await show(files, signIn);
      if (how === "clear") files.clear();
      else if (how === "drop") files.drop(JSON.stringify([signIn.origin, "u-1", "ws-a"]));
      else files.keep(new Set());
      expect(onDisk()).toEqual([]);
      serve(PHOTO, () => "offline");
      await expect(show(launch(), signIn)).rejects.toMatchObject({ problem: "offline" });
    }
  });

  it("deletes a member's when the feed says that what they reach has changed", async () => {
    const context = setup();
    const { server } = context;
    context.serve(PHOTO, () => picture(1));
    const { files, cache, account, signedIn } = run(context, savedAs(server.origin));
    await account.restore();
    await show(files, signedIn(), PHOTO, workspace("ws-a", "member"));
    const since = "0.5.2.00000000000000aa";
    server.on("POST", "/sync/ws-a/ops/listFiles", {
      status: 200,
      body: { ok: true, result: { ok: true, files: [], folders: [] }, cursor: since },
    });
    server.on("GET", `/sync/ws-a/ops/changes?since=${since}&hold=${FEED_HOLD_MS}`, {
      status: 200,
      body: { ok: true, cursor: "0.5.2.00000000000000bb", replace: true },
    });
    const data = createWorkspaceData({
      signIn: signedIn(),
      workspaceId: "ws-a",
      role: "member",
      cache,
    });
    data.subscribe(views.files, () => {});
    data.resume();
    await vi.waitFor(() => expect(onDisk()).toEqual([]));
    data.stop();
  });

  it("wins over a download on its way, whichever way it deletes", async () => {
    for (const how of ["clear", "drop", "keep"] as const) {
      const { signIn, serve, files } = setup();
      serve(PHOTO, () => picture(1));
      disk.beforeWrite = () => {
        disk.beforeWrite = null;
        if (how === "clear") files.clear();
        else if (how === "drop") files.drop(JSON.stringify([signIn.origin, "u-1", "ws-a"]));
        else files.keep(new Set());
      };
      await expect(show(files, signIn)).rejects.toMatchObject({ problem: "cancelled" });
      expect(onDisk()).toEqual([]);
    }
  });
});

describe("a disk that fills, or a run that ends early", () => {
  it("never shows a half-written file, and deletes it at the next launch", async () => {
    const { serve, server, signIn, files, launch } = setup();
    serve(PHOTO, () => picture(1));
    await show(files, signIn);
    files.flush();
    const [id] = readdirSync(folder()).filter((name) => name !== "index.json");
    // One the index names, cut short, and one a download left before the index named it.
    writeFileSync(join(folder(), id!, "photo.jpg"), bytes(1, 40));
    mkdirSync(join(folder(), "unfinished"));
    writeFileSync(join(folder(), "unfinished", "photo.jpg"), bytes(9, 10));
    const next = launch();
    const opened = await next.open(signIn, workspace(), PHOTO, { maxBytes: 1000 });
    expect(opened.size).toBe(100);
    expect(sent(server)).toEqual([null, null]);
    expect(onDisk()).toEqual([1]);

    next.flush();
    writeFileSync(join(folder(), "index.json"), "[{");
    expect(await show(launch(), signIn)).toBe(1);
    expect(onDisk()).toEqual([1]);
  });

  it("never shows a file the disk took only part of", async () => {
    const { serve, signIn, files } = setup();
    serve(PHOTO, () => picture(1));
    disk.writes = 40;
    await expect(show(files, signIn)).rejects.toThrow("partly written");
    expect(onDisk()).toEqual([]);
  });

  it("makes room by deleting kept pictures, and fails as before when that is not enough", async () => {
    const { serve, signIn, files } = setup();
    serve("a.jpg", () => picture(1));
    serve("b.jpg", () => picture(2));
    serve("c.jpg", () => picture(3));
    const shown = await files.open(signIn, workspace(), "a.jpg", { maxBytes: 1000 });
    await show(files, signIn, "b.jpg");
    disk.beforeWrite = () => {
      if (onDisk().includes(2)) throw new Error("ENOSPC");
    };
    expect(await show(files, signIn, "c.jpg")).toBe(3);
    expect(onDisk()).toEqual([1, 3]);
    disk.beforeWrite = () => {
      throw new Error("ENOSPC");
    };
    await expect(show(files, signIn, "b.jpg")).rejects.toThrow("ENOSPC");
    expect(readFileSync(shown.uri)[0]).toBe(1);
    expect(onDisk()).toEqual([1]);
  });

  it("makes room by deleting the version that a changed picture replaces, and never shows it again", async () => {
    const { serve, signIn, files, launch } = setup();
    let now: Answer = picture(1);
    serve(PHOTO, () => now);
    await show(files, signIn);
    now = picture(2);
    disk.beforeWrite = () => {
      if (onDisk().includes(1)) throw new Error("ENOSPC");
    };
    expect(await show(files, signIn)).toBe(2);
    expect(onDisk()).toEqual([2]);

    // Another screen shows the version that goes, so deleting it can't make room.
    const shown = await files.open(signIn, workspace(), PHOTO, { maxBytes: 1000 });
    now = picture(3, 50);
    disk.beforeWrite = () => {
      throw new Error("ENOSPC");
    };
    // This screen's own limit is too low for the version that goes.
    await expect(files.open(signIn, workspace(), PHOTO, { maxBytes: 60 })).rejects.toThrow(
      "ENOSPC",
    );
    expect(readFileSync(shown.uri)[0]).toBe(2);
    shown.release();
    expect(onDisk()).toEqual([]);
    now = "offline";
    await expect(show(launch(), signIn)).rejects.toThrow("offline");
  });

  it("deletes the picture used least recently past the cap, but none a screen shows", async () => {
    let clock = 0;
    const { serve, signIn, files } = setup({ maxBytes: 250, now: () => ++clock });
    for (const [index, path] of ["a.jpg", "b.jpg", "c.jpg", "d.jpg"].entries())
      serve(path, () => picture(index + 1));
    await show(files, signIn, "a.jpg");
    await show(files, signIn, "b.jpg");
    await show(files, signIn, "a.jpg");
    await show(files, signIn, "c.jpg");
    expect(onDisk()).toEqual([1, 3]);

    const held = await files.open(signIn, workspace(), "a.jpg", { maxBytes: 1000 });
    await show(files, signIn, "c.jpg");
    await show(files, signIn, "d.jpg");
    expect(onDisk()).toEqual([1, 4]);
    held.release();
  });
});

describe("one screen's pictures", () => {
  it("asks once for each while it is open, and keeps the files when it closes", async () => {
    const { server, serve, signIn, files } = setup();
    serve(PHOTO, () => picture(1));
    const screen = createPictureCache(signIn, workspace(), files);
    const uri = await screen.picture(PHOTO);
    expect(await screen.picture(PHOTO)).toBe(uri);
    expect(server.calls).toHaveLength(1);
    screen.close();
    expect(onDisk()).toEqual([1]);
    const again = createPictureCache(signIn, workspace(), files);
    expect(await again.picture(PHOTO)).toBe(uri);
    expect(sent(server)).toEqual([null, '"1-100"']);
    again.close();
  });

  it("downloads nothing that was still waiting its turn when the workspace ended", async () => {
    const { server, signIn, files } = setup();
    const answer = deferred<Answer>();
    const paths = ["a.jpg", "b.jpg", "c.jpg", "d.jpg"];
    for (const path of paths) server.on("GET", route(path), () => answer.promise);
    let open = true;
    const screen = createPictureCache(signIn, { ...workspace(), isOpen: () => open }, files);
    const loading = Promise.allSettled(paths.map((path) => screen.picture(path)));
    await vi.waitFor(() => expect(server.calls).toHaveLength(3));
    files.drop(JSON.stringify([signIn.origin, "u-1", "ws-a"]));
    open = false;
    answer.resolve(picture(1));
    expect((await loading).map((each) => each.status)).toEqual(Array(4).fill("rejected"));
    expect(server.calls).toHaveLength(3);
    expect(onDisk()).toEqual([]);
  });

  it("asks for a linked object, and shows no other one offline", async () => {
    const { server, signIn, files } = setup();
    server.on("GET", `${route(PHOTO)}&expectedObjectId=a`, picture(1));
    server.on("GET", `${route(PHOTO)}&expectedObjectId=b`, "offline");
    const screen = createPictureCache(signIn, workspace(), files);
    await screen.picture(PHOTO, "a");
    await expect(screen.picture(PHOTO, "b")).rejects.toMatchObject({ problem: "offline" });
    screen.close();
  });

  it("keeps a picture without an ETag only until it closes", async () => {
    const { server, signIn, files } = setup();
    server.on("GET", route(PHOTO), { status: 200, bytes: bytes(1) });
    const screen = createPictureCache(signIn, workspace(), files);
    await screen.picture(PHOTO);
    expect(onDisk()).toEqual([1]);
    screen.close();
    expect(onDisk()).toEqual([]);
  });
});
