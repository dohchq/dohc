import { expect, it, vi } from "vitest";
import { createAnswerDrafts } from "./answerDrafts";
import { deleteAccountRows } from "../server/keptStore";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred } from "../server/testServer";
import { questionId } from "./decisionStack";

const me = { origin: "https://dohc.example", userId: "me", isCurrent: () => true };
const id = (messageId: string) =>
  questionId({ workspaceId: "home", threadId: "thread", messageId });
const text = { selection: null, otherText: "  Two lines\nso far " };
const poll = {
  selection: { kind: "option", option: "Tuesday" },
  otherText: "Maybe later",
} as const;
const custom = { selection: { kind: "other" }, otherText: "Next week" } as const;

async function launch(disk: KeptDisk, signIn = me, held = () => false) {
  const drafts = createAnswerDrafts({ store: disk.launch(), signIn, held });
  await drafts.load();
  return drafts;
}

it("restores a half-written answer, a poll pick and a custom answer after restart without sending", async () => {
  const disk = keptDisk();
  const first = await launch(disk);
  first.set(id("one"), text);
  first.set(id("two"), poll);
  first.set(id("three"), custom);
  await first.save();
  disk.crash();
  const next = await launch(disk);
  expect(next.get(id("one"))).toEqual(text);
  expect(next.get(id("two"))).toEqual(poll);
  expect(next.get(id("three"))).toEqual(custom);
  expect(disk.rows()).toEqual([]);
  expect(await next.count()).toBe(3);
  next.clear(id("one"));
  next.set(id("two"), { selection: null, otherText: "" });
  await next.save();
  disk.crash();
  const last = await launch(disk);
  expect(await last.count()).toBe(1);
  expect(last.get(id("three"))).toEqual(custom);
});

it("isolates every target and deletes only the signing-out account, even with old callbacks", async () => {
  const disk = keptDisk();
  const other = { ...me, userId: "other" };
  const elsewhere = { ...me, origin: "https://elsewhere.example" };
  const key = id("one");
  const store = disk.launch();
  let current = true;
  let held = false;
  const drafts = createAnswerDrafts({
    store,
    signIn: { ...me, isCurrent: () => current },
    held: () => held,
  });
  await drafts.load();
  drafts.set(key, poll);
  await drafts.save();
  expect(
    drafts.get(questionId({ workspaceId: "other", threadId: "thread", messageId: "one" })),
  ).toBeUndefined();
  expect(
    drafts.get(questionId({ workspaceId: "home", threadId: "other", messageId: "one" })),
  ).toBeUndefined();
  expect(drafts.get(id("two"))).toBeUndefined();
  for (const user of [other, elsewhere]) {
    const separate = await launch(disk, user);
    expect(separate.get(key)).toBeUndefined();
    separate.set(key, text);
    await separate.save();
  }
  held = true;
  await store.transaction((sql) => deleteAccountRows(sql, me));
  drafts.set(key, custom);
  await drafts.save();
  current = false;
  held = false;
  drafts.set(key, text);
  await drafts.save();
  expect(drafts.get(key)).toBeUndefined();
  disk.crash();
  expect(await (await launch(disk)).count()).toBe(0);
  for (const user of [other, elsewhere]) expect((await launch(disk, user)).get(key)).toEqual(text);
});

it("never overwrites unread work, and retries a failed read without sending", async () => {
  const disk = keptDisk();
  const first = await launch(disk);
  first.set(id("one"), custom);
  await first.save();
  disk.crash();
  disk.failReads = /answer_drafts/;
  const next = await launch(disk);
  expect(next.state()).toBe("read-failed");
  expect(await next.count()).toBeNull();
  next.set(id("one"), text);
  await next.save();
  disk.failReads = null;
  await next.load();
  expect(next.get(id("one"))).toEqual(custom);
  expect(disk.rows()).toEqual([]);
});

it("does not discard a damaged draft or replace it with new text", async () => {
  const disk = keptDisk();
  disk.sql("INSERT INTO answer_drafts VALUES (?, ?, ?, ?)", me.origin, me.userId, id("one"), "{");
  const drafts = await launch(disk);
  expect(drafts.state()).toBe("read-failed");
  drafts.set(id("one"), poll);
  await drafts.save();
  expect(disk.sql("SELECT draft FROM answer_drafts")).toEqual([{ draft: "{" }]);
});

it("ignores a read and a queued write after their sign-in ends", async () => {
  const disk = keptDisk();
  const first = await launch(disk);
  first.set(id("one"), text);
  await first.save();
  disk.crash();
  const store = disk.launch();
  let current = true;
  const signIn = { ...me, isCurrent: () => current };
  const editing = createAnswerDrafts({ store, signIn, held: () => false });
  await editing.load();
  const late = createAnswerDrafts({ store, signIn, held: () => false });
  const read = late.load();
  editing.set(id("one"), poll);
  const write = editing.save();
  current = false;
  await Promise.all([read, write]);
  expect(late.state()).toBe("loading");
  expect(late.get(id("one"))).toBeUndefined();
  disk.crash();
  expect((await launch(disk)).get(id("one"))).toEqual(text);
});

it("retries a failed clear without needing another edit", async () => {
  vi.useFakeTimers();
  try {
    const disk = keptDisk();
    const drafts = await launch(disk);
    drafts.set(id("one"), custom);
    await drafts.save();
    disk.failWrites = /DELETE FROM answer_drafts/;
    drafts.clear(id("one"));
    await drafts.save();
    expect(drafts.state()).toBe("save-failed");
    disk.failWrites = null;
    await vi.advanceTimersByTimeAsync(5_001);
    expect(drafts.state()).toBe("ready");
    disk.crash();
    expect((await launch(disk)).get(id("one"))).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])(
  "keeps the latest work through an uncertain commit (lands %s)",
  async (lands) => {
    const disk = keptDisk();
    const drafts = await launch(disk);
    disk.failCommits = { match: /answer_drafts/, lands };
    drafts.set(id("one"), text);
    await drafts.save();
    expect(drafts.state()).toBe("save-failed");
    expect(drafts.get(id("one"))).toEqual(text);
    disk.failCommits = null;
    drafts.set(id("one"), custom);
    await drafts.save();
    expect(drafts.state()).toBe("ready");
    disk.crash();
    expect((await launch(disk)).get(id("one"))).toEqual(custom);
  },
);

it("commits edits and clears made while a previous save is flushing", async () => {
  const disk = keptDisk();
  const drafts = await launch(disk);
  const release = disk.holdCommits();
  drafts.set(id("one"), text);
  drafts.set(id("two"), poll);
  await vi.waitFor(() => expect(disk.waiting()).toBe(1));
  drafts.set(id("one"), custom);
  drafts.clear(id("two"));
  release();
  await drafts.save();
  disk.crash();
  const next = await launch(disk);
  expect(next.get(id("one"))).toEqual(custom);
  expect(next.get(id("two"))).toBeUndefined();
});

it("won't send a replaced pick or submit twice while reopening, and keeps a later edit", async () => {
  const disk = keptDisk();
  const drafts = await launch(disk);
  const key = id("poll");
  const gate = deferred<void>();
  const send = vi.fn(async () => {
    await gate.promise;
    return { kind: "kept" } as const;
  });
  drafts.set(key, poll);
  expect(await drafts.submit(key, send, "Friday", "Friday")).toEqual({ kind: "blocked" });
  expect(send).not.toHaveBeenCalled();
  const pending = drafts.submit(key, send, "Tuesday", "Tuesday");
  expect(await drafts.submit(key, send, "Tuesday", "Tuesday")).toEqual({ kind: "blocked" });
  drafts.set(key, custom);
  gate.resolve();
  await pending;
  expect(send).toHaveBeenCalledTimes(1);
  await drafts.save();
  disk.crash();
  expect((await launch(disk)).get(key)).toEqual(custom);
});

it("keeps a failed submission for the next launch and drops it once the outbox takes it", async () => {
  const disk = keptDisk();
  const first = await launch(disk);
  const key = id("one");
  first.set(key, text);
  await first.submit(key, async () => ({ kind: "not-kept" }), text.otherText);
  await first.save();
  disk.crash();
  const next = await launch(disk);
  expect(next.get(key)).toEqual(text);
  await next.submit(key, async () => ({ kind: "kept" }), text.otherText);
  await next.save();
  disk.crash();
  expect((await launch(disk)).get(key)).toBeUndefined();
});
