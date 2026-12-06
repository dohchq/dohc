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
  const follow = vi.fn(async (_workspace: typeof workspace, _move: ShareMove): Promise<void> => {
    throw fail;
  });
  const failed = vi.fn();
  const first = createWorkspaceShareMoves(follow, failed);
  for (const name of ["a", "b", "c"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "index.js"), name);
    const moved = await first.record(workspace, name, `${name}-new`);
    await rename(join(root, name), join(root, `${name}-new`));
    await moved?.();
  }
  expect(follow.mock.calls.map(([, move]) => move.from)).toEqual(["a", "a", "a"]);
  expect(failed).toHaveBeenCalledWith(fail);
  follow.mockReset();
  follow.mockImplementation(async () => {});

  await writeFile(join(root, "b-new", "index.js"), "changed");
  const restarted = createWorkspaceShareMoves(follow, vi.fn());
  await restarted.resume(workspace);
  expect(follow.mock.calls.map(([, move]) => [move.sequence, move.from])).toEqual([
    [1, "a"],
    [3, "c"],
  ]);
  await restarted.resume(workspace);
  expect(follow).toHaveBeenCalledTimes(2);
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
