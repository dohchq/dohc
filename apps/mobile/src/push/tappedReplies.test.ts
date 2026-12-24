import { expect, it, onTestFinished, vi } from "vitest";
import { createDraftStore } from "../conversation/drafts";
import { unsentMessages } from "../conversation/unsentMessages";
import { createAccount, type AccountState } from "../server/account";
import { createOutbox } from "../server/outbox";
import { pendingSignOuts, readGeneration, saveRegistration } from "../server/pushRegistration";
import { keptDisk } from "../server/testKeptDisk";
import { testServer } from "../server/testServer";
import { ownerOf } from "./alertReply";
import { createTappedReplies } from "./tappedReplies";

const OWNER = { origin: "https://dohc.example.com", userId: "u-1" };
const alert = (replyId: string, threadId: string, reply: string, extra: object = {}) => ({
  trigger: null,
  content: {
    data: { generation: 4, workspaceId: "w1", threadId, messageId: "q1", reply, replyId, ...extra },
  },
});

/** The phone's real account, outbox and drafts, from launch, with whatever can't be read yet. */
async function launch(options: { keychain?: () => boolean; unread?: RegExp } = {}) {
  const disk = keptDisk();
  const store = disk.launch();
  await saveRegistration(store, OWNER, true, 4);
  disk.failReads = options.unread ?? null;
  const account = createAccount({
    store: {
      load: async () => {
        if (options.keychain?.()) throw new Error("locked");
        return { ...OWNER, token: "tok", email: "sam@example.com" };
      },
      save: async () => undefined,
      clear: async () => undefined,
    },
    fetch: testServer().fetch,
    pendingSignOuts: pendingSignOuts(store),
  });
  const outbox = createOutbox({ store, sleep: () => new Promise(() => {}) });
  const drafts = createDraftStore({ store, held: outbox.holding });
  const tapped = createTappedReplies({
    outbox,
    drafts,
    generation: (signIn) => readGeneration(store, signIn),
    againMs: 200,
  });
  onTestFinished(outbox.follow(account));
  onTestFinished(tapped.follow(account));
  await account.restore();
  const signedIn = () => {
    const state = account.state();
    return state.status === "signed-in" ? state.signIn : null;
  };
  const kept = () =>
    Object.fromEntries(
      disk.sql("SELECT chat_id, text FROM message_drafts").map((row) => [row.chat_id, row.text]),
    );
  return { disk, store, account, outbox, drafts, tapped, signedIn, kept };
}

it.each(["sign-in", "sign-out"] as const)(
  "keeps both of two replies tapped while the phone can't read its %s",
  async (what) => {
    let locked = what === "sign-in";
    const f = await launch({
      keychain: () => locked,
      ...(what === "sign-out" ? { unread: /push_registrations/ } : {}),
    });
    expect(f.account.state()).toMatchObject({ status: "unreadable", what });
    f.tapped.hold(alert("r1", "t1", "Tuesday"));
    f.tapped.hold(alert("r2", "t2", "Friday", { owner: ownerOf(OWNER) }));
    f.tapped.hold(alert("r1", "t1", "Tuesday"));
    // The screen says what can't be read. Nothing here shows a word before the sign-in is.
    expect(f.tapped.state()).toEqual({ unread: [], unsaved: null });

    locked = false;
    f.disk.failReads = null;
    await f.account.restore();
    await vi.waitFor(() => expect(f.kept()).toEqual({ t1: "Tuesday", t2: "Friday" }));
    const signIn = f.signedIn()!;
    // Only the last one's chat opens, so only its words are still held.
    await vi.waitFor(() => expect(f.tapped.words("r2", signIn)).toBe("Friday"));
    expect(f.tapped.words("r1", signIn)).toBeNull();
  },
);

it("gives nothing back to a sign-in after a Sign out, even to the same account", async () => {
  const f = await launch();
  let state: AccountState = f.account.state();
  const listeners = new Set<() => void>();
  const move = (next: AccountState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const tapped = createTappedReplies({
    outbox: f.outbox,
    drafts: f.drafts,
    generation: async () => 4,
    againMs: 10,
  });
  const stop = tapped.follow({
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  onTestFinished(stop);
  const signedIn = state;
  f.disk.failCommits = { match: /message_drafts/, lands: false };
  tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(tapped.state().unsaved?.text).toBe("Tuesday"));
  // As AccountProvider's Sign out does.
  f.drafts.clear();
  move({
    status: "signed-out",
    origin: OWNER.origin,
    ended: false,
    forgetFailed: false,
    pendingSignOut: null,
  });
  f.disk.failCommits = null;
  move(signedIn);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(f.kept()).toEqual({});
  expect(tapped.words("r1", f.signedIn()!)).toBeUndefined();
});

it("forgets them at Sign out, and keeps no other account's", async () => {
  const f = await launch();
  const signIn = f.signedIn()!;
  f.tapped.hold(alert("r1", "t1", "Theirs", { owner: ownerOf({ ...OWNER, userId: "u-2" }) }));
  await vi.waitFor(() => expect(f.tapped.words("r1", signIn)).toBeNull());
  f.disk.failCommits = { match: /message_drafts/, lands: false };
  f.tapped.hold(alert("r2", "t2", "Friday", { owner: ownerOf(OWNER) }));
  await vi.waitFor(() => expect(f.tapped.state().unsaved?.text).toBe("Friday"));
  f.tapped.dismiss(["r2"]);
  expect(f.tapped.state().unsaved).toBeNull();

  f.disk.failCommits = null;
  await f.account.signOut().catch(() => undefined);
  expect(f.account.state().status).toBe("signed-out");
  f.tapped.hold(alert("r3", "t3", "Late", { owner: ownerOf(OWNER) }));
  expect(f.tapped.words("r2", signIn)).toBeUndefined();
  f.tapped.retry(["r2"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(f.kept()).toEqual({});
  expect(f.tapped.state()).toEqual({ unread: [], unsaved: null });
});

it("reads the outbox again by itself when it couldn't, and saves the words", async () => {
  const f = await launch({ unread: /outbox/ });
  expect(f.outbox.state().status).toBe("failed");
  f.tapped.hold(alert("r1", "t1", "Tuesday"));
  expect(f.tapped.state().unread).toEqual(["r1"]);
  f.disk.failReads = null;
  await vi.waitFor(() => expect(f.kept()).toEqual({ t1: "Tuesday" }));
  expect(f.tapped.state()).toEqual({ unread: [], unsaved: null });
});

it("shows no words while it can't tell whose they are, however long that takes", async () => {
  const f = await launch();
  const signIn = f.signedIn()!;
  const said: unknown[] = [];
  f.tapped.subscribe(() => said.push(f.tapped.state().unsaved));
  // Reads wait behind this commit.
  const release = f.disk.holdCommits();
  const waits = saveRegistration(f.store, OWNER, true, 4);
  f.tapped.hold(alert("r1", "t1", "Another registration's", { generation: 3 }));
  await vi.waitFor(() => expect(f.tapped.state().unread).toEqual(["r1"]));
  release();
  await waits;
  await vi.waitFor(() => expect(f.tapped.words("r1", signIn)).toBeNull());
  expect(said.filter(Boolean)).toEqual([]);
  expect(f.kept()).toEqual({});
});

it("shows the words when saving them stalls after a slow look at whose they are", async () => {
  const f = await launch();
  let whose!: (generation: number) => void;
  const read = new Promise<number>((resolve) => (whose = resolve));
  const tapped = createTappedReplies({
    outbox: f.outbox,
    drafts: f.drafts,
    generation: () => read,
    againMs: 30,
  });
  onTestFinished(tapped.follow(f.account));
  tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(tapped.state()).toEqual({ unread: ["r1"], unsaved: null }));
  const release = f.disk.holdCommits();
  whose(4);
  await vi.waitFor(() =>
    expect(tapped.state()).toEqual({ unread: [], unsaved: { id: "r1", text: "Tuesday" } }),
  );
  release();
  await vi.waitFor(() => expect(f.kept()).toEqual({ t1: "Tuesday" }));
  expect(tapped.state()).toEqual({ unread: [], unsaved: null });
});

it("counts a held reply for Sign out once its draft has it, and says it can't tell until then", async () => {
  // The alert of a reply typed before dohc ran names its registration, which the phone then has to read.
  const f = await launch();
  const signIn = f.signedIn()!;
  const messages = () => unsentMessages({ ...f, tappedReplies: f.tapped }, signIn);
  expect(await messages()).toEqual({ unsent: 0, maySend: 0 });

  f.disk.failReads = /push_registrations/;
  f.tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(f.tapped.state().unread).toEqual(["r1"]));
  expect(await messages()).toBeNull();

  // Its draft holds the words before they are on disk.
  f.disk.failCommits = { match: /message_drafts/, lands: false };
  f.disk.failReads = null;
  await vi.waitFor(() => expect(f.tapped.state().unsaved?.text).toBe("Tuesday"));
  expect(await messages()).toEqual({ unsent: 1, maySend: 0 });

  f.disk.failCommits = null;
  await vi.waitFor(() => expect(f.tapped.words("r1", signIn)).toBe("Tuesday"));
  expect(await messages()).toEqual({ unsent: 1, maySend: 0 });
});
