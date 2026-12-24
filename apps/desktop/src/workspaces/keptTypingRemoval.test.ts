import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { SetAsideDraftChange } from "../ipc/bridgeContract";
import { createKeptTypingRemoval } from "./keptTypingRemoval";
import { hasWorkspaceLiveDrafts, preserveLiveDraft } from "./liveDraftRecovery";
import { setAsideDraftFiles } from "./setAsideDraftFiles";
import { createTestScratch } from "./testTemp";

const keyOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const [ONE, TWO, THREE, FOUR] = [1, 2, 3, 4].map(keyOf) as [string, string, string, string];
const draft = (workspaceId: string, text: string, version = 1) =>
  JSON.stringify({ version, workspaceId, path: "a.md", text });

async function harness(answer = true) {
  const scratch = await createTestScratch("dohc-kept-typing-removal-");
  const live = join(scratch, "live");
  const aside = join(scratch, "aside");
  const changes: SetAsideDraftChange[] = [];
  const files = setAsideDraftFiles(aside, (change) => changes.push(change));
  const ask = vi.fn(async (_kept: { typing: boolean; secrets: boolean }) => answer);
  const removal = createKeptTypingRemoval({
    liveDraftDirectory: () => live,
    setAsideDrafts: () => files,
    flushTyping: async () => undefined,
    hasSecrets: async () => false,
    ask,
  });
  const kept = async () => (await files.list()).map(({ key }) => key).sort();
  return { live, aside, changes, files, ask, removal, kept };
}

it("asks before a removed home's set-aside edits go, and deletes only that home's", async () => {
  const h = await harness();
  await h.files.write(ONE, draft("home", "mine"), null);
  await h.files.write(TWO, draft("other", "theirs"), null);
  expect(await h.removal.confirmRemoval("home")).toBe(true);
  expect(h.ask).toHaveBeenCalledExactlyOnceWith({ typing: true, secrets: false });
  expect(await h.kept()).toEqual([ONE, TWO]);
  await h.removal.removeDrafts("home");
  expect(await h.kept()).toEqual([TWO]);
  expect(h.changes.at(-1)).toEqual({ key: ONE, raw: null, workspaceRemoved: true });
});

it("keeps every edit when the person goes back", async () => {
  const h = await harness(false);
  await h.files.write(ONE, draft("home", "mine"), null);
  expect(await h.removal.confirmRemoval("home")).toBe(false);
  await h.removal.removeDrafts("home");
  expect(await h.kept()).toEqual([ONE]);
});

it("keeps an edit that was set aside or changed after the person answered", async () => {
  const h = await harness();
  await h.files.write(ONE, draft("home", "seen"), null);
  await h.files.write(TWO, draft("home", "before"), null);
  await h.removal.confirmRemoval("home");
  await h.files.write(TWO, draft("home", "after"), draft("home", "before"));
  await h.files.write(THREE, draft("home", "late"), null);
  await h.removal.removeDrafts("home");
  expect(await h.kept()).toEqual([TWO, THREE]);
});

it("does not ask about, or delete, a file it cannot tell is this home's", async () => {
  const h = await harness();
  await mkdir(h.aside, { recursive: true });
  await writeFile(join(h.aside, `${ONE}.json`), "\0\0\0");
  await writeFile(join(h.aside, `${FOUR}.json`), draft("home", "newer dohc", 2));
  expect(await h.removal.confirmRemoval("home")).toBe(true);
  expect(h.ask).not.toHaveBeenCalled();
  await h.removal.removeDrafts("home");
  expect((await readdir(h.aside)).sort()).toEqual([`${ONE}.json`, `${FOUR}.json`]);
});

it("deletes what it can when one edit cannot be deleted, and reports it", async () => {
  const h = await harness();
  const update = new Uint8Array([0, 0]);
  await preserveLiveDraft(h.live, "home", {
    path: "a.md",
    objectId: "a",
    contentKind: "plaintext",
    text: "live",
    update,
  });
  await h.files.write(ONE, draft("home", "stuck"), null);
  await h.files.write(TWO, draft("home", "mine"), null);
  await h.removal.confirmRemoval("home");
  const remove = h.files.remove;
  h.files.remove = async (key, ...rest) => {
    if (key === ONE) throw new Error("busy");
    return remove(key, ...rest);
  };
  await expect(h.removal.removeDrafts("home")).rejects.toThrow("busy");
  expect(await h.kept()).toEqual([ONE]);
  expect(await hasWorkspaceLiveDrafts(h.live, "home")).toBe(false);
});
