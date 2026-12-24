import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { SetAsideDraftChange } from "../ipc/bridgeContract";
import { setAsideDraftFiles } from "./setAsideDraftFiles";
import { createTestScratch } from "./testTemp";

const key = "00000000-0000-4000-8000-000000000001";
const draft = (text: string, path = "a.md", workspaceId = "ws") =>
  JSON.stringify({ version: 1, workspaceId, path, text });
const rename = (fromPath: string, toPath: string) => [
  { id: "rename", kind: "file" as const, fromPath, toPath },
];

async function store() {
  const directory = join(await createTestScratch("dohc-set-aside-drafts-"), "set-aside-drafts");
  const changes: SetAsideDraftChange[] = [];
  return { directory, changes, files: setAsideDraftFiles(directory, (c) => changes.push(c)) };
}

it("answers a write once its file holds the draft, and tells every window", async () => {
  const { directory, changes, files } = await store();
  expect(await files.write(key, draft("kept"), null)).toBe(true);
  expect(await readFile(join(directory, `${key}.json`), "utf8")).toBe(draft("kept"));
  expect(changes).toEqual([{ key, raw: draft("kept") }]);
  expect(await files.list()).toEqual([{ key, raw: draft("kept") }]);
});

it("only flags the home with a saved or pending draft", async () => {
  const { files } = await store();
  expect(await files.hasDrafts("ws")).toBe(false);
  const pending = files.write(key, draft("kept"), null);
  expect(await files.hasDrafts("ws")).toBe(true);
  await pending;
  expect(await files.hasDrafts("other")).toBe(false);
  expect(await files.hasDrafts("ws")).toBe(true);
});

it("writes and removes only while the file holds what the caller last saw", async () => {
  const { changes, files } = await store();
  await files.write(key, draft("first"), null);
  expect(await files.write(key, draft("stale"), null)).toBe(false);
  expect(await files.write(key, draft("second"), draft("other"))).toBe(false);
  expect(await files.remove(key, draft("other"))).toBe(false);
  expect(await files.write(key, draft("second"), draft("first"))).toBe(true);
  expect(await files.remove(key, draft("second"))).toBe(true);
  expect(await files.list()).toEqual([]);
  expect(changes.map((change) => change.raw)).toEqual([draft("first"), draft("second"), null]);
});

it("refuses a draft for a path that never enters plaintext storage", async () => {
  const { directory, files } = await store();
  expect(() => files.write(key, draft("API_KEY=shh", ".env"), null)).toThrow(
    "This path cannot enter set-aside drafts.",
  );
  expect(() => files.write(key, "not json", null)).toThrow();
  expect(await readdir(directory).catch(() => [])).toEqual([]);
});

it("moves a draft with a rename after the writes sent before it, and before those sent after", async () => {
  const { files } = await store();
  const answers = await Promise.all([
    files.write(key, draft("first"), null),
    files.move("ws", rename("a.md", "b.md")),
    files.write(key, draft("second", "b.md"), draft("first", "b.md")),
  ]);
  expect(answers).toEqual([true, null, true]);
  expect(await files.list()).toEqual([{ key, raw: draft("second", "b.md") }]);
});

it("lists the other drafts when one file cannot be read, and keeps that file", async () => {
  const { directory, files } = await store();
  await files.write(key, draft("kept"), null);
  // Reading a folder fails on every platform.
  const unread = "00000000-0000-4000-8000-000000000000.json";
  await mkdir(join(directory, unread));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  expect(await files.list()).toEqual([{ key, raw: draft("kept") }]);
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
  expect(await readdir(directory)).toContain(unread);
});
