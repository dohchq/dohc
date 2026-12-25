import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { noticeOperations } from "../ipc/bridgeContract";
import { registerOperations } from "../ipc/operationTable";
import { createNoticeStore } from "../notices/noticeStore";
import { fakeLocalStateOpens, openedLocalState } from "../testing/preparedLocalState";
import { createWorkspaceShareMoves, type ShareMove } from "./workspaceShareMoves";

const platform = process.platform;
const runOn = (value: NodeJS.Platform) => Object.defineProperty(process, "platform", { value });
let rootPath: string | undefined;
afterEach(async () => {
  runOn(platform);
  if (rootPath) await rm(rootPath, { recursive: true, force: true });
});

it("resumes moves in order, keeps the first failure pending, and skips a changed destination", async () => {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const root = rootPath;
  const workspace = { rootPath: root, workspaceId: "workspace" };
  await openedLocalState(workspace);
  const fail = new Error("Offline");
  const follow = vi.fn(async (_operation: { workspace: typeof workspace }, _move: ShareMove) => {});
  follow.mockRejectedValueOnce(fail);
  const report = vi.fn();
  const first = createWorkspaceShareMoves(
    async (_id, work) => work({ workspace }),
    follow,
    report,
    vi.fn(),
  );
  for (const name of ["a", "b", "c"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "index.js"), name);
    await first.record(workspace, name, `${name}-new`);
    await rename(join(root, name), join(root, `${name}-new`));
  }
  await expect(first.retry(workspace)).rejects.toThrow(fail);
  expect(report).toHaveBeenCalledExactlyOnceWith(workspace, { error: fail });
  expect(follow.mock.calls.map(([, move]) => move.from)).toEqual(["a"]);

  await writeFile(join(root, "b-new", "index.js"), "changed");
  const restarted = createWorkspaceShareMoves(
    async (_id, work) => work({ workspace }),
    follow,
    report,
    vi.fn(),
  );
  await restarted.resume("workspace");
  expect(follow.mock.calls.map(([, move]) => [move.sequence, move.from])).toEqual([
    [1, "a"],
    [1, "a"],
    [3, "c"],
  ]);
  expect(report).toHaveBeenLastCalledWith(workspace, null);
  await restarted.resume("workspace");
  expect(follow).toHaveBeenCalledTimes(3);
});

it("refuses a move it can't follow before the folder moves", async () => {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const workspace = { rootPath, workspaceId: "workspace" };
  await openedLocalState(workspace);
  await mkdir(join(rootPath, "big"));
  for (let index = 0; index <= 1000; index += 1)
    await writeFile(join(rootPath, "big", `${index}.txt`), String(index));
  const follower = createWorkspaceShareMoves(vi.fn(), vi.fn(), vi.fn(), vi.fn());
  await expect(follower.record(workspace, "big", "bigger")).rejects.toThrow("more than 1000 files");
});

/** A home whose folder `app` moved to `new` before dohc restarted, unless nothing `moved`, and what its Notices say. */
async function restarted(moved = true) {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const root = rootPath;
  const registered = { rootPath: root, workspaceId: "workspace" };
  // Each open of the home has its own attachment, which the registry doesn't know.
  const opened = () => ({ workspace: { ...registered, attachmentId: Symbol("open") } });
  const opens = fakeLocalStateOpens();
  await opens.open(registered);
  const store = createNoticeStore({
    directory: join(root, "notices"),
    session: async () => null,
    installId: () => "laptop",
    onChanged: vi.fn(),
  });
  let home: ReturnType<typeof opened> | null = opened();
  /** What happens to the home once this many asks for it were answered. */
  let after: { asks: number; change(): void } | null = null;
  const follow = vi.fn(async (_operation: ReturnType<typeof opened>, _move: ShareMove) => {});
  const pull = vi.fn();
  const moves = createWorkspaceShareMoves(
    async (_workspaceId, work) => {
      if (after && after.asks-- === 0) after.change();
      if (!home) throw new Error("This workspace was closed. Open it again.");
      return work(home);
    },
    follow,
    ({ workspaceId }, failure) => store.setShareMoveFailure(workspaceId, failure !== null),
    pull,
  );
  const move = async (from: string, to: string) => {
    await mkdir(join(root, from));
    await writeFile(join(root, from, "index.js"), from);
    await moves.record(registered, from, to);
    await rename(join(root, from), join(root, to));
  };
  if (moved) await move("app", "new");
  opens.close(registered);
  return {
    follow,
    pull,
    store,
    retry: moves.retry,
    move,
    /** The engine opens the home, which a closed one needs too. Without `ready`, dohc may write no state there. */
    open: (ready = true) => {
      home ??= opened();
      return opens.open(registered, ready);
    },
    close: () => (home = null),
    reopen: () => (home = opened()),
    afterAsks: (asks: number, change: () => void) => (after = { asks, change }),
    start: () => moves.resume("workspace"),
    synced: (recovered = false) => moves.synced("workspace", recovered),
    notices: async () => (await store.list()).notices.map(({ title }) => title),
    queue: async () =>
      JSON.parse(await readFile(join(root, ".dohc", "local", "share-moves.json"), "utf8")),
  };
}
const NOTICE = "Shared app link update is incomplete";
const refused = Object.assign(new Error("This link changed."), { status: 409 });
// There, only an open home may read its record of moves.
const systems = platform === "win32" ? (["win32"] as const) : (["win32", platform] as const);

it.each(systems)(
  "says nothing when dohc starts on %s and no folder moved, and takes away an old notice",
  async (system) => {
    const h = await restarted(false);
    runOn(system);
    await h.start();
    expect(await h.notices()).toEqual([]);
    // An earlier dohc left this one, though nothing had moved.
    await h.store.setShareMoveFailure("workspace", true);
    await h.start();
    expect(await h.notices()).toEqual(system === "win32" ? [NOTICE] : []);
    await h.open();
    await h.synced();
    expect(await h.notices()).toEqual([]);
    expect(h.follow).not.toHaveBeenCalled();
  },
);

it.each(systems)(
  "keeps a move without a notice while the home still opens on %s, and finishes it after a sync",
  async (system) => {
    const h = await restarted();
    runOn(system);
    await h.start();
    expect(await h.notices()).toEqual([]);
    expect(await h.queue()).toHaveLength(1);
    await h.open();
    await h.synced();
    expect(h.follow).toHaveBeenCalled();
    expect(await h.queue()).toEqual([]);
    expect(await h.notices()).toEqual([]);
  },
);

it.each([
  ["the server can't be reached", new TypeError("fetch failed")],
  ["an approval takes too long", new TypeError("The server did not answer in time.")],
  [
    "a busy server's answer is wrapped",
    new Error("The app is published.", { cause: Object.assign(new Error(), { status: 503 }) }),
  ],
  ["the server refuses", refused],
])(
  "keeps a move without a notice when %s, and follows it after the next sync",
  async (_, error) => {
    const h = await restarted();
    await h.open();
    h.follow.mockRejectedValueOnce(error);
    await h.start();
    expect(await h.notices()).toEqual([]);
    expect(await h.queue()).toHaveLength(1);
    expect(h.pull).toHaveBeenCalledExactlyOnceWith("workspace");
    await h.synced();
    expect(h.follow).toHaveBeenCalledTimes(2);
    expect(await h.queue()).toEqual([]);
    expect(await h.notices()).toEqual([]);
    // Nothing waits now, so the next sync has nothing to look at.
    const told = vi.spyOn(h.store, "setShareMoveFailure");
    await h.synced();
    expect(told).not.toHaveBeenCalled();
  },
);

it("never shows a move while the home's server gives no good sync", async () => {
  const h = await restarted();
  await h.open();
  h.follow.mockRejectedValue(new TypeError("fetch failed"));
  for (let starts = 0; starts < 3; starts++) await h.start();
  expect(h.follow).toHaveBeenCalledTimes(3);
  expect(await h.notices()).toEqual([]);
});

it("shows a refusal once it repeats after a good sync, and doesn't ask on every sync", async () => {
  const h = await restarted();
  await h.open();
  h.follow.mockRejectedValue(refused);
  await h.start();
  await h.synced();
  expect(await h.notices()).toEqual([NOTICE]);
  const [shown] = (await h.store.list()).notices;
  await h.synced();
  await h.synced();
  expect(h.follow).toHaveBeenCalledTimes(2);
  // Asking for a sync again would start this over.
  expect(h.pull).toHaveBeenCalledOnce();
  await h.synced(true);
  expect(h.follow).toHaveBeenCalledTimes(3);
  expect((await h.store.list()).notices).toEqual([shown]);
  h.follow.mockResolvedValue(undefined);
  await h.start();
  expect(await h.notices()).toEqual([]);
  expect(await h.queue()).toEqual([]);
});

it.each([
  ["closes while dohc reads the moved files", 1, "close"],
  ["closes while dohc follows the move", 2, "close"],
  ["closes and opens again meanwhile", 1, "reopen"],
] as const)("counts no try in a home that %s", async (_when, asks, change) => {
  const h = await restarted();
  await h.open();
  h.follow.mockRejectedValueOnce(refused);
  await h.start();
  if (asks === 2) h.follow.mockRejectedValueOnce(new Error("Closed"));
  h.afterAsks(asks, h[change]);
  await h.synced();
  expect(h.follow).toHaveBeenCalledTimes(asks);
  expect(await h.notices()).toEqual([]);
  expect(await h.queue()).toHaveLength(1);
  await h.open();
  await h.synced();
  expect(await h.queue()).toEqual([]);
  expect(await h.notices()).toEqual([]);
});

it("shows only a move that failed twice, not the first failure of the one after it", async () => {
  const h = await restarted();
  await h.open();
  await h.move("other", "other-new");
  h.follow.mockRejectedValueOnce(refused).mockResolvedValueOnce(undefined);
  h.follow.mockRejectedValue(refused);
  await h.start();
  await h.synced();
  expect(h.follow.mock.calls.map(([, move]) => move.from)).toEqual(["app", "app", "other"]);
  expect(await h.queue()).toHaveLength(1);
  expect(await h.notices()).toEqual([]);
  await h.synced();
  expect(await h.notices()).toEqual([NOTICE]);
});

it("doesn't count a try in a home that closed as a move's first failure", async () => {
  const h = await restarted();
  await h.open();
  h.follow.mockRejectedValue(refused);
  h.afterAsks(1, h.close);
  await h.start();
  await h.open();
  await h.synced();
  expect(h.follow).toHaveBeenCalledOnce();
  expect(await h.notices()).toEqual([]);
  await h.synced();
  expect(await h.notices()).toEqual([NOTICE]);
});

it("shows a refusal in a home where dohc may write no state", async () => {
  const h = await restarted();
  await h.open(false);
  h.follow.mockRejectedValue(refused);
  await h.start();
  expect(await h.notices()).toEqual([]);
  await h.synced();
  expect(await h.notices()).toEqual([NOTICE]);
});

it("sends a followed move once, though its record can't be shortened until dohc may write", async () => {
  const h = await restarted();
  await h.open(false);
  await h.start();
  for (let syncs = 0; syncs < 3; syncs++) await h.synced();
  expect(h.follow).toHaveBeenCalledOnce();
  expect(await h.queue()).toHaveLength(1);
  expect(await h.notices()).toEqual([]);
  await h.open();
  await h.synced();
  expect(await h.queue()).toEqual([]);
  // A later move starts its record over.
  await h.move("other", "other-new");
  await h.start();
  expect(h.follow.mock.calls.map(([, move]) => move.from)).toEqual(["app", "other"]);
  expect(await h.queue()).toEqual([]);
});

it("tells Try again, which knows only the workspace, each result", async () => {
  const h = await restarted();
  await h.open();
  let press!: (event: null, payload: unknown) => Promise<unknown>;
  const { retryShareMove } = noticeOperations;
  registerOperations(
    {
      handle: (_channel, listener) => (press = listener),
      assertTrustedSender: () => undefined,
      withActiveWorkspace: async () => {
        throw new Error("Not scoped to the window.");
      },
    },
    { retryShareMove },
    { retryShareMove: h.retry },
  );
  const gone = new TypeError("fetch failed");
  h.follow.mockRejectedValueOnce(refused).mockRejectedValueOnce(gone);
  await expect(press(null, { workspaceId: "workspace" })).rejects.toBe(refused);
  expect(await h.notices()).toEqual([NOTICE]);
  await expect(press(null, { workspaceId: "workspace" })).rejects.toBe(gone);
  expect(await h.notices()).toEqual([NOTICE]);
  await press(null, { workspaceId: "workspace" });
  expect(await h.notices()).toEqual([]);
  h.close();
  await expect(press(null, { workspaceId: "workspace" })).rejects.toThrow("Open it again.");
  expect(await h.notices()).toEqual([]);
});

it("shows a damaged record of moves after a sync, until it can be read", async () => {
  const h = await restarted();
  await h.open();
  const record = join(rootPath!, ".dohc", "local", "share-moves.json");
  await writeFile(record, "{");
  await h.start();
  expect(await h.notices()).toEqual([]);
  await h.synced();
  expect(await h.notices()).toEqual([NOTICE]);
  await rm(record);
  await h.start();
  expect(await h.notices()).toEqual([]);
});
