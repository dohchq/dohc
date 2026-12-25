import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RelayUnreachableError } from "@dohc/workspace-contracts/relay";
import { EngineWorkspaceShuttingDownError } from "@dohc/workspace-engine-client/daemon";
import { noticeOperations } from "../ipc/bridgeContract";
import { collectionStorageFullError, WORKSPACE_NOT_SYNCED } from "../ipc/errorWords";
import { registerOperations } from "../ipc/operationTable";
import { createNoticeStore } from "../notices/noticeStore";
import { fakeLocalStateOpens, openedLocalState } from "../testing/preparedLocalState";
import { RelayBusyError } from "./engineRelayClient";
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
  const first = createWorkspaceShareMoves(async (_id, work) => work({ workspace }), follow, report);
  for (const name of ["a", "b", "c"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "index.js"), name);
    await first.record(workspace, name, `${name}-new`);
    await rename(join(root, name), join(root, `${name}-new`));
  }
  await expect(first.resume(workspace)).rejects.toThrow(fail);
  expect(report).toHaveBeenCalledExactlyOnceWith(workspace, { error: fail });
  expect(follow.mock.calls.map(([, move]) => move.from)).toEqual(["a"]);

  await writeFile(join(root, "b-new", "index.js"), "changed");
  const restarted = createWorkspaceShareMoves(
    async (_id, work) => work({ workspace }),
    follow,
    report,
  );
  await restarted.resume(workspace);
  expect(follow.mock.calls.map(([, move]) => [move.sequence, move.from])).toEqual([
    [1, "a"],
    [1, "a"],
    [3, "c"],
  ]);
  expect(report).toHaveBeenLastCalledWith(workspace, null);
  await restarted.resume(workspace);
  expect(follow).toHaveBeenCalledTimes(3);
});

it("refuses a move it can't follow before the folder moves", async () => {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const workspace = { rootPath, workspaceId: "workspace" };
  await openedLocalState(workspace);
  await mkdir(join(rootPath, "big"));
  for (let index = 0; index <= 1000; index += 1)
    await writeFile(join(rootPath, "big", `${index}.txt`), String(index));
  const follower = createWorkspaceShareMoves(vi.fn(), vi.fn(), vi.fn());
  await expect(follower.record(workspace, "big", "bigger")).rejects.toThrow("more than 1000 files");
});

/** A home whose folder `app` moved to `new` before dohc restarted, unless nothing `moved`, and what its Notices say. */
async function restarted(moved = true) {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const root = rootPath;
  const registered = { rootPath: root, workspaceId: "workspace" };
  // Each open of the home has its own attachment, which the registry doesn't know.
  const home = { workspace: { ...registered, attachmentId: Symbol("first") } };
  const opens = fakeLocalStateOpens();
  await opens.open(registered);
  const store = createNoticeStore({
    directory: join(root, "notices"),
    session: async () => null,
    installId: () => "laptop",
    onChanged: vi.fn(),
  });
  const follow = vi.fn(async (_operation: typeof home, _move: ShareMove) => {});
  const moves = createWorkspaceShareMoves(
    async (_workspaceId, work) => work(home),
    follow,
    ({ workspaceId }, failure) => store.setShareMoveFailure(workspaceId, failure !== null),
  );
  if (moved) {
    await mkdir(join(root, "app"));
    await writeFile(join(root, "app", "index.js"), "app");
    await moves.record(registered, "app", "new");
    await rename(join(root, "app"), join(root, "new"));
  }
  opens.close(registered);
  return {
    home,
    follow,
    moves,
    store,
    open: () => opens.open(registered),
    waits: () => moves.waits(registered),
    resume: () => moves.resume(registered).catch(() => undefined),
    notices: async () => (await store.list()).notices.map(({ title }) => title),
    queue: async () =>
      JSON.parse(await readFile(join(root, ".dohc", "local", "share-moves.json"), "utf8")),
  };
}
const NOTICE = "Shared app link update is incomplete";
// There, only an open home may read its record of moves.
const systems = platform === "win32" ? (["win32"] as const) : (["win32", platform] as const);

it.each(systems)(
  "says nothing when dohc starts on %s and no folder moved, and takes away an old notice",
  async (system) => {
    const h = await restarted(false);
    runOn(system);
    await h.resume();
    expect(await h.notices()).toEqual([]);
    // An earlier dohc left this one, though nothing had moved.
    await h.store.setShareMoveFailure("workspace", true);
    await h.resume();
    expect(h.waits()).toBe(system === "win32");
    expect(await h.notices()).toEqual(system === "win32" ? [NOTICE] : []);
    await h.open();
    await h.resume();
    expect(await h.notices()).toEqual([]);
    expect(h.waits()).toBe(false);
  },
);

it.each(systems)(
  "keeps a move without a notice while the home still opens on %s, and finishes it once it is open",
  async (system) => {
    const h = await restarted();
    runOn(system);
    await h.resume();
    expect(h.follow).toHaveBeenCalledTimes(system === "win32" ? 0 : 1);
    expect(await h.notices()).toEqual([]);
    expect(h.waits()).toBe(true);
    await h.open();
    await h.resume();
    expect(h.follow).toHaveBeenCalled();
    expect(await h.queue()).toEqual([]);
    expect(h.waits()).toBe(false);
  },
);

it.each([
  ["the server can't be reached", new TypeError("fetch failed")],
  ["the connection goes while dohc sends the files", new RelayUnreachableError()],
  ["the server is busy", new RelayBusyError()],
  ["a gateway answers for the server", Object.assign(new Error("Bad gateway"), { status: 502 })],
  ["the home closes", new DOMException("Closed", "AbortError")],
  ["dohc quits", new EngineWorkspaceShuttingDownError()],
  ["the home's sync is paused", Object.assign(new Error(), { code: WORKSPACE_NOT_SYNCED })],
])("keeps a move without a notice while %s, and follows it later", async (_when, error) => {
  const h = await restarted();
  await h.open();
  h.follow.mockRejectedValueOnce(error);
  await h.resume();
  expect(await h.notices()).toEqual([]);
  expect(h.waits()).toBe(true);
  expect(await h.queue()).toHaveLength(1);
  await h.resume();
  expect(h.follow).toHaveBeenCalledTimes(2);
  expect(await h.queue()).toEqual([]);
  expect(h.waits()).toBe(false);
});

it.each([
  ["refused", Object.assign(new Error("This link changed."), { status: 409 })],
  // The server answers this as it answers when it is busy, but it doesn't pass by itself.
  ["had no room for", Object.assign(collectionStorageFullError("Full."), { status: 503 })],
])("shows a move the server %s until it is followed", async (_what, error) => {
  const h = await restarted();
  await h.open();
  h.follow.mockRejectedValueOnce(error).mockRejectedValueOnce(new TypeError("fetch failed"));
  await h.resume();
  expect(await h.notices()).toEqual([NOTICE]);
  expect(h.waits()).toBe(false);
  // Without the server, it is still not fixed.
  await h.resume();
  expect(await h.notices()).toEqual([NOTICE]);
  await h.resume();
  expect(await h.notices()).toEqual([]);
  expect(await h.queue()).toEqual([]);
});

it("follows a move from Try again, which knows only the workspace, and tells it what failed", async () => {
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
    { retryShareMove: (input) => h.moves.resume(input) },
  );
  const refused = Object.assign(new Error("This link changed."), { status: 409 });
  h.follow.mockRejectedValueOnce(refused);
  await expect(press(null, { workspaceId: "workspace" })).rejects.toBe(refused);
  expect(await h.notices()).toEqual([NOTICE]);
  await press(null, { workspaceId: "workspace" });
  expect(h.follow).toHaveBeenLastCalledWith(h.home, expect.objectContaining({ to: "new" }));
  expect(await h.notices()).toEqual([]);
});

it("leaves a move to the home's next open when it closed and opened again meanwhile", async () => {
  const h = await restarted();
  await h.open();
  const { home } = h;
  const reopened = { ...home.workspace, attachmentId: Symbol("second") };
  let asked = 0;
  const current = (): typeof home => (asked++ ? { workspace: reopened } : home);
  const moves = createWorkspaceShareMoves<typeof home>(
    async (_workspaceId, work) => work(current()),
    h.follow,
    () => h.store.setShareMoveFailure("workspace", true),
  );
  await moves.resume(home.workspace).catch(() => undefined);
  expect(h.follow).not.toHaveBeenCalled();
  expect(await h.notices()).toEqual([]);
  expect(await h.queue()).toHaveLength(1);
});

it("shows a damaged record of moves, which dohc can't follow", async () => {
  const h = await restarted();
  await h.open();
  await writeFile(join(rootPath!, ".dohc", "local", "share-moves.json"), "{");
  await h.resume();
  expect(await h.notices()).toEqual([NOTICE]);
});
