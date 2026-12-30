import { expect, it, onTestFinished, vi } from "vitest";
import { signOutBody } from "../account/signOutBody";
import { createDraftStore } from "../conversation/drafts";
import { createUnsentCaptures } from "../home/unsentCapture";
import { createAccount } from "../server/account";
import { createOutbox } from "../server/outbox";
import { pendingSignOuts, readGeneration, saveRegistration } from "../server/pushRegistration";
import { keptDisk } from "../server/testKeptDisk";
import { stubAccount, testServer } from "../server/testServer";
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
      disk
        .sql(
          "SELECT json_extract(question, '$[1]') AS chat_id, json_extract(draft, '$.otherText') AS text FROM answer_drafts",
        )
        .map((row) => [row.chat_id, row.text]),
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
  const signedIn = f.account.state();
  const account = stubAccount(signedIn);
  const tapped = createTappedReplies({
    outbox: f.outbox,
    drafts: f.drafts,
    generation: async () => 4,
    againMs: 10,
  });
  onTestFinished(tapped.follow(account));
  f.disk.failCommits = { match: /answer_drafts/, lands: false };
  tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(tapped.state().unsaved?.text).toBe("Tuesday"));
  // As AccountProvider's Sign out does.
  f.drafts.clear();
  account.move({
    status: "signed-out",
    origin: OWNER.origin,
    ended: false,
    forgetFailed: false,
    pendingSignOut: null,
  });
  f.disk.failCommits = null;
  account.move(signedIn);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(f.kept()).toEqual({});
  expect(tapped.words("r1", f.signedIn()!)).toBeUndefined();
});

it("forgets them at Sign out, and keeps no other account's", async () => {
  const f = await launch();
  const signIn = f.signedIn()!;
  f.tapped.hold(alert("r1", "t1", "Theirs", { owner: ownerOf({ ...OWNER, userId: "u-2" }) }));
  await vi.waitFor(() => expect(f.tapped.words("r1", signIn)).toBeNull());
  f.disk.failCommits = { match: /answer_drafts/, lands: false };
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
  const account = stubAccount(f.account.state());
  onTestFinished(tapped.follow(account));
  tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(tapped.state()).toEqual({ unread: ["r1"], unsaved: null }));
  const release = f.disk.holdCommits();
  whose(4);
  await vi.waitFor(() =>
    expect(tapped.state()).toEqual({ unread: [], unsaved: { id: "r1", text: "Tuesday" } }),
  );
  // A slow save can still belong to the last account while the next one opens.
  account.move({ status: "signed-in", signIn: { ...f.signedIn()!, userId: "u-2" } });
  expect(tapped.state().unsaved).toBeNull();
  account.move(f.account.state());
  release();
  await vi.waitFor(() => expect(f.kept()).toEqual({ t1: "Tuesday" }));
  expect(tapped.state()).toEqual({ unread: [], unsaved: null });
});

it("says a reply isn't in a draft yet until the drafts count it", async () => {
  // The alert of a reply typed before dohc ran names its registration, which the phone then has to read.
  const f = await launch();
  const signIn = f.signedIn()!;
  const counted = async () => [f.tapped.unplaced(), (await f.drafts.signOutCounts(signIn)).unsent];
  expect(await counted()).toEqual([false, 0]);

  f.disk.failReads = /push_registrations/;
  f.tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(f.tapped.state().unread).toEqual(["r1"]));
  f.tapped.dismiss(["r1"]);
  expect(await counted()).toEqual([true, 0]);

  // Its draft holds the words before they are on disk.
  f.disk.failCommits = { match: /answer_drafts/, lands: false };
  f.disk.failReads = null;
  await vi.waitFor(async () => expect(await counted()).toEqual([false, 1]));
  expect(f.kept()).toEqual({});

  f.disk.failCommits = null;
  await vi.waitFor(() => expect(f.kept()).toEqual({ t1: "Tuesday" }));
  expect(await counted()).toEqual([false, 1]);
});

it("warns about a staged answer, a recovered reply and a share together at Sign out", async () => {
  const f = await launch();
  const signIn = f.signedIn()!;
  const answerDrafts = f.drafts.answersFor(signIn);
  await answerDrafts.load();
  answerDrafts.set(JSON.stringify(["w1", "t2", "q2"]), { selection: null, otherText: "Friday" });
  f.tapped.hold(alert("r1", "t1", "Tuesday"));
  await vi.waitFor(() => expect(f.tapped.words("r1", signIn)).toBe("Tuesday"));
  const empty = { count: async () => 0 };
  const stores = {
    sketchDrafts: empty,
    pageDrafts: empty,
    keptChanges: empty,
    keptShares: { count: async () => 1 },
    drafts: f.drafts,
    tappedReplies: f.tapped,
    outbox: f.outbox,
    captureQueue: { signOutCount: () => 0 },
    unsentCaptures: createUnsentCaptures(),
  };
  const warning = await signOutBody(signIn, stores);
  expect(warning).toContain("2 messages haven't been sent");
  expect(warning).toContain("1 item you shared to dohc hasn't been added");
  f.disk.failReads = /answer_drafts/;
  const unread = createDraftStore({ store: f.store, held: f.outbox.holding });
  expect(await signOutBody(signIn, { ...stores, drafts: unread })).toContain(
    "could not check this phone",
  );
});

it.each(["draft only", "withheld", "separate draft", "failed discard", "conflicting answer"])(
  "counts a reply once when tapped while Sign out counts shared files (%s)",
  async (scenario) => {
    const f = await launch();
    const signIn = f.signedIn()!;
    await f.drafts.load(signIn);
    await vi.waitFor(() => expect(f.outbox.state().status).toBe("ready"));
    if (scenario !== "draft only") {
      f.disk.failCommits = { match: /RETURNING/, lands: true };
      await expect(
        f.outbox.enqueue({
          operationId: "r1",
          workspaceId: "w1",
          write: {
            operation: "reply",
            args: { threadId: "t1", body: "Tuesday", resolves: { messageId: "q1" } },
          },
        }),
      ).rejects.toMatchObject({ kind: "indeterminate" });
      f.disk.failCommits = null;
      expect(f.outbox.signOutCounts()).toEqual({ unsent: 1, maySend: 0 });
    }
    if (scenario === "separate draft") {
      f.tapped.hold(alert("r2", "t2", "Tuesday"));
      await vi.waitFor(() => expect(f.tapped.words("r2", signIn)).toBe("Tuesday"));
    }
    const conflict = scenario === "conflicting answer";
    if (conflict) {
      const answers = f.drafts.answersFor(signIn);
      await answers.load();
      answers.set(JSON.stringify(["w1", "t1", "q1"]), { selection: null, otherText: "Wednesday" });
      await answers.save();
    }
    let finish!: (count: number) => void;
    const files = new Promise<number>((resolve) => (finish = resolve));
    const empty = { count: async () => 0 };
    const stores = {
      sketchDrafts: empty,
      pageDrafts: empty,
      keptChanges: empty,
      keptShares: { count: () => files },
      drafts: f.drafts,
      tappedReplies: f.tapped,
      outbox: f.outbox,
      captureQueue: { signOutCount: () => 0 },
      unsentCaptures: createUnsentCaptures(),
    };
    const warning = signOutBody(signIn, stores);
    const separate = scenario === "separate draft" || conflict;
    const expected = separate ? "2 messages haven't been sent" : "1 message hasn't been sent";
    expect((await f.drafts.signOutCounts(signIn)).unsent).toBe(separate ? 1 : 0);
    const release = f.disk.holdCommits();
    try {
      f.tapped.hold(alert("r1", "t1", "Tuesday"));
      await vi.waitFor(() => expect(f.disk.waiting()).toBe(1));
      expect(f.tapped.unplaced()).toBe(false);
      expect((await f.drafts.signOutCounts(signIn)).unsent).toBe(separate ? 2 : 1);
      if (scenario === "draft only") {
        release();
        await vi.waitFor(() => expect(f.tapped.words("r1", signIn)).toBe("Tuesday"));
      }
      finish(0);
      expect(await warning).toContain(expected);
      if (scenario === "failed discard")
        f.disk.failCommits = { match: /DELETE FROM outbox/, lands: false };
    } finally {
      release();
    }
    await vi.waitFor(() =>
      expect(f.tapped.words("r1", signIn)).toEqual(conflict ? { copy: "Tuesday" } : "Tuesday"),
    );
    f.tapped.release("r1");
    expect(f.tapped.hold(alert("r1", "t1", "Tuesday"))).toBe(false);
    expect(f.outbox.state().records).toHaveLength(scenario === "failed discard" ? 1 : 0);
    expect(await signOutBody(signIn, stores)).toContain(expected);
  },
);
