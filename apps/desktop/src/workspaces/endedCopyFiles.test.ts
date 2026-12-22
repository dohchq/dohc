import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    complete: true,
  });
  expect(await readFile(join(root, "notes", "edited.md"), "utf8")).toBe("abcX");
});

it("never looks behind a link", async () => {
  const elsewhere = join(base, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "private.md"), "private");
  await symlink(elsewhere, join(root, "linked"), "junction");
  expect(await findUnsentFiles({ rootPath: root, stored: [], reported: [] })).toEqual({
    paths: ["linked"],
    complete: true,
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
  expect(gone).toEqual({ paths: [], complete: false });
});
