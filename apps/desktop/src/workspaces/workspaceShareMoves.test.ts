import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WORKSPACE_NOT_SYNCED } from "../ipc/errorWords";
import { createNoticeStore } from "../notices/noticeStore";
import { fakeLocalStateOpens, openedLocalState } from "../testing/preparedLocalState";
import { createWorkspaceShareMoves, type ShareMove } from "./workspaceShareMoves";

let rootPath: string | undefined;
afterEach(async () => {
  if (rootPath) await rm(rootPath, { recursive: true, force: true });
});

it("resumes moves in order, keeps the first failure pending, and skips a changed destination", async () => {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const root = rootPath;
  const workspace = { rootPath: root, workspaceId: "workspace" };
  await openedLocalState(workspace);
  const fail = new Error("Offline");
  const follow = vi.fn(async (_workspace: typeof workspace, _move: ShareMove) => {});
  follow.mockRejectedValueOnce(fail);
  const report = vi.fn();
  const first = createWorkspaceShareMoves(follow, report);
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
  const restarted = createWorkspaceShareMoves(follow, report);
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
  const follower = createWorkspaceShareMoves(vi.fn(), vi.fn());
  await expect(follower.record(workspace, "big", "bigger")).rejects.toThrow("more than 1000 files");
});

/** A home whose folder `app` moved to `new` before dohc restarted, unless nothing `moved`, and what its Notices say. */
async function restarted(moved = true) {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const root = rootPath;
  const workspace = { rootPath: root, workspaceId: "workspace" };
  const opens = fakeLocalStateOpens();
  await opens.open(workspace);
  const store = createNoticeStore({
    directory: join(root, "notices"),
    session: async () => null,
    installId: () => "laptop",
    onChanged: vi.fn(),
  });
  const follow = vi.fn(async (_workspace: typeof workspace, _move: ShareMove) => {});
  const moves = createWorkspaceShareMoves(follow, ({ workspaceId }, failure) =>
    store.setShareMoveFailure(workspaceId, failure !== null),
  );
  if (moved) {
    await mkdir(join(root, "app"));
    await writeFile(join(root, "app", "index.js"), "app");
    await moves.record(workspace, "app", "new");
    await rename(join(root, "app"), join(root, "new"));
  }
  opens.close(workspace);
  return {
    opens,
    workspace,
    follow,
    moves,
    store,
    resume: () => moves.resume(workspace).catch(() => undefined),
    notices: async () => (await store.list()).notices.map(({ title }) => title),
    queue: async () =>
      JSON.parse(await readFile(join(root, ".dohc", "local", "share-moves.json"), "utf8")),
  };
}
const NOTICE = "Shared app link update is incomplete";

it("says nothing when dohc starts and no folder moved, and takes away an old notice", async () => {
  const h = await restarted(false);
  await h.resume();
  expect(await h.notices()).toEqual([]);
  // An earlier dohc left this one, though nothing had moved.
  await h.store.setShareMoveFailure("workspace", true);
  await h.resume();
  expect(await h.notices()).toEqual([]);
  expect(h.moves.waits(h.workspace)).toBe(false);
});

it("follows a move while the home is still opening, and finishes once it is open", async () => {
  const h = await restarted();
  await h.resume();
  expect(h.follow).toHaveBeenCalledOnce();
  expect(await h.notices()).toEqual([]);
  expect(h.moves.waits(h.workspace)).toBe(true);
  await h.opens.open(h.workspace);
  await h.resume();
  expect(await h.queue()).toEqual([]);
  expect(h.moves.waits(h.workspace)).toBe(false);
});

it.each([
  ["the server can't be reached", new TypeError("fetch failed")],
  ["a gateway answers for the server", Object.assign(new Error("Bad gateway"), { status: 502 })],
  ["the home closes", new DOMException("Closed", "AbortError")],
  ["the home's sync is paused", Object.assign(new Error(), { code: WORKSPACE_NOT_SYNCED })],
])("keeps a move without a notice while %s, and follows it later", async (_when, error) => {
  const h = await restarted();
  await h.opens.open(h.workspace);
  h.follow.mockRejectedValueOnce(error);
  await h.resume();
  expect(await h.notices()).toEqual([]);
  expect(h.moves.waits(h.workspace)).toBe(true);
  expect(await h.queue()).toHaveLength(1);
  await h.resume();
  expect(h.follow).toHaveBeenCalledTimes(2);
  expect(await h.queue()).toEqual([]);
  expect(h.moves.waits(h.workspace)).toBe(false);
});

it("shows a move the server refused until it is followed", async () => {
  const h = await restarted();
  await h.opens.open(h.workspace);
  const refused = Object.assign(new Error("This link changed."), { status: 409 });
  h.follow.mockRejectedValueOnce(refused).mockRejectedValueOnce(new TypeError("fetch failed"));
  await h.resume();
  expect(await h.notices()).toEqual([NOTICE]);
  expect(h.moves.waits(h.workspace)).toBe(false);
  // Without the server, it is still not fixed.
  await h.resume();
  expect(await h.notices()).toEqual([NOTICE]);
  await h.resume();
  expect(await h.notices()).toEqual([]);
  expect(await h.queue()).toEqual([]);
});

it("shows a damaged record of moves, which dohc can't follow", async () => {
  const h = await restarted();
  await writeFile(join(h.workspace.rootPath, ".dohc", "local", "share-moves.json"), "{");
  await h.resume();
  expect(await h.notices()).toEqual([NOTICE]);
});
