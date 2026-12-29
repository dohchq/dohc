import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { questionId } from "../notices/decisionStack";
import type { SignIn } from "../server/account";
import { deleteAccountRows, type KeptStore } from "../server/keptStore";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import type { SubmitOutcome } from "./conversationWrites";
import { createDraftLanes, createDraftStore, draftPlace, type DraftStore } from "./drafts";

// The composers' drafts over a real kept.db. A crash ends the app without its screens leaving.

const account = (userId: string) =>
  ({ origin: "https://example.test", userId, isCurrent: () => true }) as unknown as SignIn;
const me = account("a");
const kept: SubmitOutcome = { kind: "kept" };

let disk: KeptDisk;
let store: KeptStore;
let held: boolean;
const run = () => createDraftStore({ store: (store = disk.launch()), held: () => held });
/** The app closes, and opens again with the account's drafts read. */
async function relaunch(signIn = me) {
  disk.crash();
  const drafts = run();
  await drafts.load(signIn);
  return drafts;
}
const chat = (drafts: DraftStore, signIn = me, workspaceId = "home", id = "chat") =>
  createDraftLanes(drafts, (lane) => draftPlace(signIn, workspaceId, id, lane));
type Lanes = ReturnType<typeof chat>;
const composer = (
  lanes: Lanes,
  submit: SubmitOutcome | Promise<SubmitOutcome> = kept,
  lane = "chat",
) => lanes.composer(lane, async () => submit);
const shown = (
  drafts: DraftStore,
  ...at: Parameters<typeof chat> extends [unknown, ...infer R] ? R : never
) => composer(chat(drafts, ...at)).initialText;
/** Longer than a save waits, with the disk's answers. */
const saved = () => vi.advanceTimersByTimeAsync(600);
const rows = () => disk.sql("SELECT account_id, text FROM message_drafts ORDER BY text");

beforeEach(() => {
  vi.useFakeTimers();
  disk = keptDisk();
  held = false;
});
afterEach(() => void vi.useRealTimers());

describe("a draft", () => {
  it("outlives the app, for its own account, workspace, chat and lane only", async () => {
    const drafts = run();
    await drafts.load(me);
    composer(chat(drafts)).onText?.("On my");
    composer(chat(drafts, me, "home", "other")).onText?.("Elsewhere");
    await saved();
    const again = await relaunch();
    await again.load(account("b"));
    expect(shown(again, account("b"))).toBe("");
    expect(shown(again, me, "studio")).toBe("");
    expect(composer(chat(again), kept, "posts").initialText).toBe("");
    expect(shown(again)).toBe("On my");
    expect((await again.signOutCounts(me)).unsent).toBe(2);
    expect((await again.signOutCounts(account("b"))).unsent).toBe(0);
  });

  it("counts a recovered answer once and won't replace a later draft for that question", async () => {
    const drafts = run();
    const answers = drafts.answersFor(me);
    await answers.load();
    const key = questionId({ workspaceId: "home", threadId: "chat", messageId: "q1" });
    expect(answers.recover(key, "Tuesday", "r1")).toBe(key);
    answers.set(key, { selection: null, otherText: "Tuesday" });
    expect(await drafts.signOutCounts(me)).toEqual({ unsent: 1, replies: new Set(["r1"]) });
    expect(await drafts.signOutCounts(account("b"))).toEqual({ unsent: 0, replies: new Set() });
    answers.set(key, { selection: null, otherText: "Wednesday" });
    expect(await drafts.signOutCounts(me)).toEqual({ unsent: 1, replies: new Set() });
    const copy = answers.recover(key, "Friday", "r2");
    expect(answers.get(copy!)?.otherText).toBe("Friday");
    expect(answers.get(key)?.otherText).toBe("Wednesday");
    expect(await drafts.signOutCounts(me)).toEqual({ unsent: 2, replies: new Set(["r2"]) });
    await saved();
    expect(await (await relaunch()).signOutCounts(me)).toEqual({
      unsent: 2,
      replies: new Set(["r2"]),
    });
  });

  it("is saved while someone goes on typing, and at once when the app leaves the front", async () => {
    const drafts = run();
    await drafts.load(me);
    const field = composer(chat(drafts));
    for (let i = 1; i <= 8; i += 1) {
      field.onText?.("x".repeat(i));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(rows()).toHaveLength(1);
    field.onText?.("All of it");
    await drafts.save();
    expect(shown(await relaunch())).toBe("All of it");
  });

  it("reaches a field already on screen when the phone reads it late, and never replaces what was typed", async () => {
    const before = run();
    await before.load(me);
    composer(chat(before)).onText?.("From before");
    composer(chat(before, me, "home", "other")).onText?.("Other");
    await saved();
    disk.crash();
    const drafts = run();
    const early = chat(drafts);
    const typed = chat(drafts, me, "home", "other");
    expect(composer(early).initialText).toBe("");
    composer(typed).onText?.("New");
    await saved();
    expect(rows()).toHaveLength(2);
    await drafts.load(me);
    expect(composer(early).initialText).toBe("From before");
    expect(composer(typed).initialText).toBe("New");
    // A letter typed as the draft arrived keeps the draft out of the field, not out of the phone.
    composer(early).onText?.("N");
    early.leave();
    typed.leave();
    await saved();
    const again = await relaunch();
    expect(shown(again)).toBe("From before\n\nN");
    expect(shown(again, me, "home", "other")).toBe("Other\n\nNew");
  });

  it("stays when a screen that drew it never came up", async () => {
    const drafts = run();
    await drafts.load(me);
    composer(chat(drafts)).onText?.("Hello");
    await saved();
    const again = await relaunch();
    expect(shown(again)).toBe("Hello");
    // The composer draws, and its field reports the draft it shows, as the native one does.
    const field = chat(again);
    expect(composer(field).initialText).toBe("Hello");
    composer(field).onText?.("Hello");
    composer(field).onText?.("Hello again");
    await saved();
    expect(rows()).toEqual([{ account_id: "a", text: "Hello again" }]);
  });

  it("is written once the phone can, and counted as unknown until it can be read", async () => {
    disk.failReads = /message_drafts/;
    const drafts = run();
    await expect(drafts.load(me)).rejects.toThrow();
    await expect(drafts.signOutCounts(me)).rejects.toThrow();
    composer(chat(drafts)).onText?.("Keep me");
    await saved();
    disk.failReads = null;
    disk.failWrites = /message_drafts/;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rows()).toEqual([]);
    disk.failWrites = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rows()).toEqual([{ account_id: "a", text: "Keep me" }]);
  });
});

describe("a sent draft", () => {
  it("stays until the outbox keeps it, then goes, but not what was typed meanwhile", async () => {
    const drafts = run();
    await drafts.load(me);
    let answer!: (outcome: SubmitOutcome) => void;
    const lanes = chat(drafts);
    const field = composer(lanes, new Promise((resolve) => (answer = resolve)), "reply");
    field.onText?.("One");
    await saved();
    const sending = field.onSubmit("reply", "One", "");
    const returning = lanes.pending("reply");
    expect(returning).not.toBeNull();
    expect(lanes.pending("chat")).toBeNull();
    await saved();
    expect(rows()).toHaveLength(1);
    answer(kept);
    await returning;
    // Visiting Answer and cancelling can replace the reply field before its native clear.
    expect(composer(lanes, kept, "reply").initialText).toBe("");
    expect(lanes.pending("reply")).toBeNull();
    await sending;
    // At once, so the app closing now doesn't show it as unsent.
    await vi.advanceTimersByTimeAsync(0);
    expect(rows()).toEqual([]);

    const next = composer(lanes, kept, "reply");
    next.onText?.("Two");
    const second = next.onSubmit("reply", "Two", "");
    next.onText?.("Two and three");
    await second;
    expect(composer(lanes, kept, "reply").initialText).toBe("Two and three");
    const retry = composer(lanes, { kind: "not-kept" }, "reply");
    const failed = retry.onSubmit("reply", "Two and three", "");
    await lanes.pending("reply");
    expect(composer(lanes, kept, "reply").initialText).toBe("Two and three");
    await failed;
    await saved();
    expect(composer(chat(await relaunch()), kept, "reply").initialText).toBe("Two and three");
  });

  it("isn't shown again after leaving mid-send, unless the outbox kept nothing", async () => {
    const drafts = run();
    await drafts.load(me);
    for (const [outcome, text] of [
      [{ kind: "stale" }, ""],
      [{ kind: "stale", unsent: true }, "Hello"],
    ] as const) {
      let answer!: (outcome: SubmitOutcome) => void;
      const lanes = chat(drafts, me, "home", outcome.unsent ? "failed" : "sent");
      const field = composer(lanes, new Promise((resolve) => (answer = resolve)));
      field.onText?.("Hello");
      const sending = field.onSubmit("send", "Hello", "");
      lanes.leave();
      const at = [me, "home", outcome.unsent ? "failed" : "sent"] as const;
      expect(shown(drafts, ...at)).toBe("");
      answer(outcome);
      await sending;
      await saved();
      expect(shown(drafts, ...at)).toBe(text);
    }
    expect(rows()).toEqual([{ account_id: "a", text: "Hello" }]);
  });
});

it("Sign out deletes the account's, and nothing typed before it is kept after", async () => {
  const drafts = run();
  await drafts.load(me);
  await drafts.load(account("b"));
  const lanes = chat(drafts);
  const field = composer(lanes);
  field.onText?.("Mine");
  composer(chat(drafts, account("b"))).onText?.("Theirs");
  await saved();
  held = true;
  field.onText?.("Mine, late");
  await store.transaction((sql) => deleteAccountRows(sql, me));
  await saved();
  drafts.clear();
  held = false;
  field.onText?.("Later still");
  composer(lanes, kept, "posts").onText?.("Another lane");
  lanes.leave();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(rows()).toEqual([{ account_id: "b", text: "Theirs" }]);
  await drafts.load(me);
  await drafts.load(account("b"));
  expect(shown(drafts)).toBe("");
  expect(shown(drafts, account("b"))).toBe("Theirs");
});
