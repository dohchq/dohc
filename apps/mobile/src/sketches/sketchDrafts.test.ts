import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { deleteAccountRows } from "../server/keptStore";
import { keptDisk } from "../server/testKeptDisk";
import type { SketchDraft } from "./sketchDelta";
import { createSketchDrafts, type SketchDrafts } from "./sketchDrafts";

const account = (userId: string, current = () => true) =>
  ({ origin: "https://example.test", userId, isCurrent: current }) as unknown as SignIn;
const draft = (id: string): SketchDraft => ({
  elements: [{ id, type: "freedraw", version: 1, versionNonce: 1, isDeleted: false }],
  base: { [id]: null },
});

const home = (drafts: SketchDrafts, signIn: SignIn) => drafts.read(signIn, "home", "sketch");
const write = (drafts: SketchDrafts, signIn: SignIn, value: SketchDraft | null) =>
  drafts.write(signIn, "home", "sketch", value);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("keeps each sketch's changes across a launch, for its own account and workspace", async () => {
  const disk = keptDisk();
  const first = createSketchDrafts({ store: disk.launch(), held: () => false });
  const me = account("a");
  write(first, me, draft("one"));
  write(first, me, draft("two"));
  expect(await first.count(me)).toBe(1);
  disk.crash();
  const again = createSketchDrafts({ store: disk.launch(), held: () => false });
  expect(await home(again, me)).toEqual(draft("two"));
  expect(await again.read(me, "studio", "sketch")).toBeNull();
  expect(await home(again, account("b"))).toBeNull();
  write(again, me, { elements: [], base: {} });
  expect(await again.count(me)).toBe(0);
});

it("tries a failed write again, and reads what it still has to write", async () => {
  const disk = keptDisk();
  const drafts = createSketchDrafts({ store: disk.launch(), held: () => false });
  const me = account("a");
  write(drafts, me, draft("one"));
  await drafts.count(me);
  disk.failWrites = /sketch_drafts/;
  write(drafts, me, draft("two"));
  write(drafts, me, null);
  drafts.write(me, "home", "other", draft("three"));
  drafts.write(me, "home", "third", draft("four"));
  expect(await home(drafts, me)).toBeNull();
  expect(await drafts.count(me)).toBe(2);
  const onDisk = () => disk.sql("SELECT object_id FROM sketch_drafts ORDER BY object_id");
  expect(onDisk()).toEqual([{ object_id: "sketch" }]);
  disk.failWrites = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(onDisk()).toEqual([{ object_id: "other" }, { object_id: "third" }]);
});

it("Sign out deletes them, and nothing is added after it", async () => {
  const disk = keptDisk();
  const store = disk.launch();
  let held = false;
  let current = true;
  const me = account("a", () => current);
  const drafts = createSketchDrafts({ store, held: () => held });
  write(drafts, me, draft("one"));
  write(drafts, account("b"), draft("theirs"));
  await drafts.count(me);
  held = true;
  await store.transaction((sql) => deleteAccountRows(sql, me));
  write(drafts, me, draft("late"));
  await drafts.count(me);
  held = false;
  current = false;
  await vi.advanceTimersByTimeAsync(5_000);
  const back = account("a");
  expect(await home(drafts, back)).toBeNull();
  expect(await drafts.count(back)).toBe(0);
  expect(await drafts.count(account("b"))).toBe(1);
});

it("rejects a row it can't read rather than calling it none", async () => {
  const disk = keptDisk();
  const drafts = createSketchDrafts({ store: disk.launch(), held: () => false });
  write(drafts, account("a"), draft("one"));
  await drafts.count(account("a"));
  disk.sql(`UPDATE sketch_drafts SET draft = '{"elements":[{}],"base":{}}'`);
  await expect(home(drafts, account("a"))).rejects.toThrow();
});
