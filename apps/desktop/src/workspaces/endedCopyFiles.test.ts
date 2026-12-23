import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findUnsentFiles } from "./endedCopyFiles";

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "dohc-ended-copy-"));
  root = join(base, "copy");
  await mkdir(join(root, ".dohc"), { recursive: true });
  await mkdir(join(root, "notes"));
});
afterEach(() => rm(base, { recursive: true, force: true }));

const stored = (path: string, text: string) => ({
  path,
  sha256: createHash("sha256").update(text).digest("hex"),
  byteLength: Buffer.byteLength(text),
});

it("lists files the share never sent, files edited since, and reported ones, and changes none", async () => {
  await writeFile(join(root, ".dohc", "store.db"), "records");
  await writeFile(join(root, "same.md"), "same");
  await writeFile(join(root, "notes", "edited.md"), "abcX");
  await writeFile(join(root, "notes", "longer.md"), "abcd plus");
  await writeFile(join(root, "added.txt"), "mine");
  await writeFile(join(root, "typed.md"), "same");
  const found = await findUnsentFiles({
    rootPath: root,
    stored: [
      stored("same.md", "same"),
      stored("notes/edited.md", "abcd"),
      stored("notes/longer.md", "abcd"),
      stored("typed.md", "same"),
      { path: "deleted.md", sha256: "0", byteLength: 1 },
    ],
    reported: ["typed.md"],
  });
  expect(found).toEqual({
    paths: ["added.txt", "notes/edited.md", "notes/longer.md", "typed.md"],
    recovery: [],
    complete: true,
  });
  expect(await readFile(join(root, "notes", "edited.md"), "utf8")).toBe("abcX");
});

it("never looks behind a link", async () => {
  const elsewhere = join(base, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "private.md"), "private");
  await symlink(elsewhere, join(root, "linked"), "junction");
  // A link in a file's place counts as a change, whatever it leads to.
  await symlink(elsewhere, join(root, "replaced.md"), "junction");
  const { size } = await lstat(join(root, "replaced.md"));
  expect(
    await findUnsentFiles({
      rootPath: root,
      stored: [{ ...stored("replaced.md", "same"), byteLength: size }],
      reported: [],
    }),
  ).toEqual({ paths: ["linked", "replaced.md"], recovery: [], complete: true });
  await mkdir(join(root, ".dohc", "local"));
  await symlink(elsewhere, join(root, ".dohc", "local", "recovery"), "junction");
  expect(await findUnsentFiles({ rootPath: root, stored: [], reported: [] })).toMatchObject({
    recovery: [],
    complete: false,
  });
});

it("finds the copies dohc set aside, even when the store can't be read", async () => {
  const recovery = ".dohc/local/recovery/2026-12-01 10-00 UTC";
  const kept = [
    `${recovery}/0001 notes.md`,
    ".dohc/local/rebuild/saved/a.md",
    ".dohc/local/protected-copies/b.json",
    ".dohc/engine/displaced/c.0",
  ];
  for (const path of [...kept, `${recovery}/contents.md`, ".dohc/engine/store.db", "same.md"]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "same");
  }
  expect(
    await findUnsentFiles({ rootPath: root, stored: [stored("same.md", "same")], reported: [] }),
  ).toEqual({ paths: [], recovery: [...kept].sort(), complete: true });
  expect(await findUnsentFiles({ rootPath: root, stored: null, reported: ["x.md"] })).toEqual({
    paths: ["x.md"],
    recovery: [...kept].sort(),
    complete: false,
  });
});

it("says it isn't complete when time runs out or a folder can't be read", async () => {
  await writeFile(join(root, "same.md"), "same");
  let clock = 0;
  const late = await findUnsentFiles({
    rootPath: root,
    stored: [stored("same.md", "same")],
    reported: [],
    deadlineMs: 1,
    now: () => (clock += 1),
  });
  expect(late.complete).toBe(false);
  const gone = await findUnsentFiles({ rootPath: join(base, "gone"), stored: [], reported: [] });
  expect(gone).toEqual({ paths: [], recovery: [], complete: false });
});
