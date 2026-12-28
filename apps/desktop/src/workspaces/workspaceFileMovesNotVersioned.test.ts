import { lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { existsSync, promises as fs, type PathLike, type StatOptions } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  deleteWorkspacePathByHand,
  moveWorkspacePathByHand,
  prepareDeleteWorkspacePathAs,
  prepareMoveWorkspacePathAs,
} from "./workspaceFileMoves";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

const person = { kind: "human" as const, humanId: "local:installation" };
const agent = { kind: "agent" as const, agentId: "test-agent", onBehalfOf: "local:installation" };

async function workspace(untracked: string[]) {
  const rootPath = await createTestScratch("not-versioned");
  for (const file of ["Notes/Page.md", "Media/clip.mp4", "Media/cover.png"]) {
    await mkdir(dirname(join(rootPath, file)), { recursive: true });
    await writeFile(join(rootPath, file), "body\n");
  }
  // The capture stops each change as it starts: these tests check only
  // whether the change got that far.
  const stopped = () => new Error("stopped at capture");
  const capture = {
    changePathsAs: vi.fn(async () => {
      throw stopped();
    }),
    beginFileRename: vi.fn(async () => {
      throw stopped();
    }),
    notVersioned: vi.fn(async (files: () => Promise<readonly string[]>) => {
      const listed = await files();
      return listed.filter((file) => untracked.includes(file));
    }),
  };
  const operation = {
    workspace: { workspaceId: "workspace", rootPath, attachmentId: Symbol("attachment") },
    state: undefined,
    signal: new AbortController().signal,
    assertCurrent() {},
  };
  const options = {
    capture,
    requestId: "request",
    trashItem: async () => undefined,
    markDeleted: () => undefined,
  };
  const reachedCapture = () =>
    capture.changePathsAs.mock.calls.length + capture.beginFileRename.mock.calls.length > 0;
  return { rootPath, operation, options, reachedCapture };
}

it("stops a move on an incomplete scan and warns about the surviving file on retry", async ({
  onTestFinished,
}) => {
  const f = await workspace(["Media/clip.mp4"]);
  const disappearing = join(f.rootPath, "Media/cover.png");
  vi.mocked(lstat).mockImplementation((async (path: PathLike, options?: StatOptions) => {
    if (path === disappearing) await unlink(disappearing);
    return fs.lstat(path, options);
  }) as typeof lstat);
  onTestFinished(() => {
    vi.mocked(lstat).mockReset();
  });

  const move = () =>
    moveWorkspacePathByHand(
      f.operation,
      { fromPath: "Media", toPath: "Photos" },
      person,
      f.options,
    );
  await expect(move()).rejects.toThrow(/try again/i);
  expect(existsSync(disappearing)).toBe(false);
  expect(f.reachedCapture()).toBe(false);
  await expect(move()).rejects.toMatchObject({
    name: "NotVersionedError",
    paths: ["Media/clip.mp4"],
  });
  expect(existsSync(join(f.rootPath, "Media/clip.mp4"))).toBe(true);
  expect(f.reachedCapture()).toBe(false);
});

it("allows an agent to move with overwrite when the destination is absent", async () => {
  const f = await workspace([]);
  const finish = await prepareMoveWorkspacePathAs(
    f.operation,
    { fromPath: "Media/clip.mp4", toPath: "Media/new.mp4", overwrite: true },
    agent,
    f.options,
  );
  expect(await finish()).toMatchObject({ ok: false, reason: "stopped at capture" });
  expect(f.reachedCapture()).toBe(true);
});

it("refuses the app's delete until it is confirmed", async () => {
  const f = await workspace(["Media/clip.mp4"]);
  await expect(
    deleteWorkspacePathByHand(f.operation, "Media/clip.mp4", person, f.options),
  ).rejects.toMatchObject({ name: "NotVersionedError", paths: ["Media/clip.mp4"] });
  expect(f.reachedCapture()).toBe(false);
  expect(existsSync(join(f.rootPath, "Media/clip.mp4"))).toBe(true);
  await expect(
    deleteWorkspacePathByHand(f.operation, "Media/clip.mp4", person, {
      ...f.options,
      confirmNotVersioned: true,
    }),
  ).rejects.toThrow("stopped at capture");
  expect(f.reachedCapture()).toBe(true);
});

it("answers an agent's move and delete with the refusal and how to confirm", async () => {
  const f = await workspace(["Media/clip.mp4"]);
  const moved = await (
    await prepareMoveWorkspacePathAs(
      f.operation,
      { fromPath: "Media/clip.mp4", toPath: "Media/renamed.mp4" },
      agent,
      f.options,
    )
  )();
  expect(moved).toEqual({
    ok: false,
    path: "Media/clip.mp4",
    reason: expect.stringContaining("confirmNotVersioned set to true"),
  });
  const deleted = await (
    await prepareDeleteWorkspacePathAs(f.operation, "Media", agent, f.options)
  )();
  expect(deleted).toEqual({
    ok: false,
    deleted: [],
    path: "Media",
    reason: expect.stringContaining("Media/clip.mp4 isn't versioned"),
  });
  expect(f.reachedCapture()).toBe(false);
  expect(existsSync(join(f.rootPath, "Media/clip.mp4"))).toBe(true);
});
