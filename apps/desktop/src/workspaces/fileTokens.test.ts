import { mkdir, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestScratch } from "./testTemp";
import { createFileTokens } from "./fileTokens";

it("tells new content from the same content saved again", async () => {
  const root = await createTestScratch("file-tokens-");
  const note = join(root, "note.md");
  const read = createFileTokens();
  const token = async () => (await read(root, ["note.md"]))[0];
  await writeFile(note, "one");
  const first = await token();
  expect(first).toMatch(/^[a-f0-9]{32}$/);
  await utimes(note, new Date(), new Date(Date.now() + 5_000));
  expect(await token()).toBe(first);
  // Same length and a time put back: the change time still differs.
  await writeFile(note, "two");
  expect(await token()).not.toBe(first);
  await writeFile(note, "one");
  expect(await token()).toBe(first);
});

it("keeps a missing file apart from one it could not read", async () => {
  const root = await createTestScratch("file-tokens-");
  await mkdir(join(root, "folder"));
  await mkdir(join(root, ".dohc"));
  await writeFile(join(root, ".dohc", "secret.key"), "key");
  const read = createFileTokens();
  expect(
    await read(root, ["nope.md", "folder", ".dohc/secret.key", "../outside.md", "note.md/x.md"]),
  ).toEqual(["gone", null, null, null, "gone"]);
});

it("never hashes a protected or very large file", async () => {
  const root = await createTestScratch("file-tokens-");
  await writeFile(join(root, ".env"), "KEY=1");
  await writeFile(join(root, "film.mp4"), "");
  await truncate(join(root, "film.mp4"), 65 * 1024 * 1024);
  const read = createFileTokens();
  const tokens = await read(root, [".env", "film.mp4"]);
  for (const token of tokens) expect(token).toMatch(/^at-\d+-\d+-\d+$/);
  await writeFile(join(root, ".env"), "KEY=22");
  expect((await read(root, [".env"]))[0]).not.toBe(tokens[0]);
});

it("reads a received share's files where they are kept", async () => {
  const root = await createTestScratch("file-tokens-");
  const read = createFileTokens();
  const shared = (path: string) =>
    path === "ended.md"
      ? Promise.reject(new Error("Share revoked"))
      : path === "deleted.md"
        ? Promise.reject(Object.assign(new Error("Shared file not found"), { code: "ENOENT" }))
        : path.startsWith("local")
          ? null
          : Promise.resolve(new TextEncoder().encode(path));
  const paths = ["a.md", "ended.md", "local.md", "deleted.md"];
  const [a, ended, local, deleted] = await read(root, paths, shared);
  expect(a).toMatch(/^[a-f0-9]{32}$/);
  expect(ended).toBeNull();
  expect(local).toBe("gone");
  expect(deleted).toBe("gone");
});
