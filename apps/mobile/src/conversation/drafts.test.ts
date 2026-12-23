import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  picked = false,
) =>
  lanes.composer(
    lane,
    picked,
    async () => submit,
    () => {},
  );
/** The composer draws, and its field reports the draft it shows, as the native one does. */
const open = (lanes: Lanes) => {
  const field = composer(lanes);
  if (field.initialText) field.onText?.(field.initialText);
  return field.initialText;
};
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
    expect(await again.count(me)).toBe(2);
    expect(await again.count(account("b"))).toBe(0);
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

  it("shows again on the chat's next opening, once", async () => {
    const drafts = run();
    await drafts.load(me);
    const first = chat(drafts);
    composer(first).onText?.("Later");
    first.leave();
    const next = chat(drafts);
    expect(open(next)).toBe("Later");
    expect(shown(drafts)).toBe("");
    next.leave();
    expect(shown(drafts)).toBe("Later");
  });

  it("goes when its text is deleted", async () => {
    const drafts = run();
    await drafts.load(me);
    const field = composer(chat(drafts));
    field.onText?.("Never mind");
    await saved();
    field.onText?.("");
    await saved();
    expect(rows()).toEqual([]);
    expect(await drafts.count(me)).toBe(0);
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
    const field = chat(again);
    expect(open(field)).toBe("Hello");
    composer(field).onText?.("Hello again");
    await saved();
    expect(rows()).toEqual([{ account_id: "a", text: "Hello again" }]);
  });

  it("is written once the phone can, and counted as unknown until it can be read", async () => {
    disk.failReads = /message_drafts/;
    const drafts = run();
    await expect(drafts.load(me)).rejects.toThrow();
    await expect(drafts.count(me)).rejects.toThrow();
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
    const field = composer(chat(drafts), new Promise((resolve) => (answer = resolve)));
    field.onText?.("One");
    await saved();
    const sending = field.onSubmit("send", "One", "");
    await saved();
    expect(rows()).toHaveLength(1);
    answer(kept);
    await sending;
    // At once, so the app closing now doesn't show it as unsent.
    await vi.advanceTimersByTimeAsync(0);
    expect(rows()).toEqual([]);

    const next = composer(chat(drafts));
    next.onText?.("Two");
    const second = next.onSubmit("send", "Two", "");
    next.onText?.("Two and three");
    await second;
    await saved();
    expect(shown(await relaunch())).toBe("Two and three");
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

it("doesn't keep text written as a reply, which has nowhere of its own to go", async () => {
  const drafts = run();
  await drafts.load(me);
  const lanes = chat(drafts);
  const field = composer(lanes);
  field.onText?.("To the chat");
  await saved();
  lanes.choose("chat");
  field.onText?.("To one message");
  await saved();
  expect(rows()).toEqual([]);
  lanes.choose(null);
  field.onCancelReply();
  await saved();
  expect(rows()).toEqual([{ account_id: "a", text: "To one message" }]);
});

it("keeps what's typed after a reply in a chat that opened on one", async () => {
  const drafts = run();
  await drafts.load(me);
  const lanes = chat(drafts);
  const field = composer(lanes, kept, "chat", true);
  field.onText?.("The reply");
  await field.onSubmit("reply", "The reply", "");
  lanes.choose(null);
  field.onText?.("");
  field.onText?.("One more thing");
  await saved();
  expect(shown(await relaunch())).toBe("One more thing");
});

it("doesn't show a sent reply again when its context was cancelled mid-send", async () => {
  const drafts = run();
  await drafts.load(me);
  let answer!: (outcome: SubmitOutcome) => void;
  const lanes = chat(drafts);
  const field = composer(lanes, new Promise((resolve) => (answer = resolve)), "chat", true);
  field.onText?.("The reply");
  const sending = field.onSubmit("reply", "The reply", "");
  lanes.choose(null);
  field.onCancelReply();
  lanes.leave();
  answer(kept);
  await sending;
  await saved();
  expect(shown(await relaunch())).toBe("");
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
