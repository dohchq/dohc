import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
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

it("reports a journal write failure before a move can run", async () => {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const workspace = { rootPath, workspaceId: "workspace" };
  await openedLocalState(workspace);
  await writeFile(join(rootPath, "app.js"), "app");
  await mkdir(join(rootPath, ".dohc", "local", "share-moves.json"));
  const follower = createWorkspaceShareMoves(vi.fn(), vi.fn());
  await expect(follower.record(workspace, "app.js", "new.js")).rejects.toThrow(
    "dohc could not read pending link moves",
  );
});

it("replays a chain from the original path with the final move's files", async () => {
  rootPath = await mkdtemp(join(tmpdir(), "share-move-"));
  const root = rootPath;
  const workspace = { rootPath: root, workspaceId: "workspace" };
  await openedLocalState(workspace);
  await mkdir(join(root, "a"));
  await writeFile(join(root, "a", "index.js"), "app");
  const follow = vi.fn(async (_workspace: typeof workspace, _move: ShareMove) => {});
  const moves = createWorkspaceShareMoves(follow, vi.fn());
  await moves.record(workspace, "a", "b");
  await rename(join(root, "a"), join(root, "b"));
  await writeFile(join(root, "b", "later.js"), "added between renames");
  await moves.record(workspace, "b", "c");
  await rename(join(root, "b"), join(root, "c"));
  await moves.resume(workspace);
  expect(follow).toHaveBeenCalledExactlyOnceWith(
    workspace,
    expect.objectContaining({
      from: "a",
      to: "c",
      via: ["b"],
      files: [
        { path: "c/index.js", sha256: expect.any(String) },
        { path: "c/later.js", sha256: expect.any(String) },
      ],
    }),
  );
  expect(await moves.pending(workspace)).toBe(false);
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
