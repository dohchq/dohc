import { chatWords } from "@dohc/interface-words/notices";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AccountState, SignIn } from "../server/account";
import { createServerClient } from "../server/client";
import { createDraftStore, draftPlace } from "../conversation/drafts";
import { createAnswerDrafts } from "../notices/answerDrafts";
import { questionId } from "../notices/decisionStack";
import { createOutbox } from "../server/outbox";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import type { ReplyAlert } from "../../modules/alert-reply";
import { ownerOf, recoverReply, replyOf, sendAlertReply } from "./alertReply";
import { createTappedReplies } from "./tappedReplies";

const DATA = { generation: 4, workspaceId: "w1", threadId: "t1", messageId: "q1" };
const REPLY = { id: "reply-1", text: "Tuesday", data: DATA };
const { replyNotSent, replyMaybeSent, replyWaiting } = chatWords;

const answered = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, cursor: "0.1.1", result },
});
const message = (id: string, extra: object = {}) => ({
  id,
  threadId: "t1",
  authorKind: "agent",
  authorDisplayName: "Nova",
  authorUserId: "u-1",
  body: "Tuesday or Friday?",
  createdAtMs: 5,
  attachments: [],
  needsDecision: true,
  decisionState: "open",
  ...extra,
});
const thread = (...messages: unknown[]) =>
  answered({
    ok: true,
    thread: { id: "t1", title: "Trip", createdAtMs: 1, updatedAtMs: 1 },
    messages,
  });
const chats = answered({
  ok: true,
  groups: [{ id: "c1", name: "Trip", slug: "trip", kind: "group", threadCount: 0, threads: [] }],
});
const workspaces = (showOnPhone = true): Answer => ({
  status: 200,
  body: { ok: true, workspaces: [{ workspaceId: "w1", name: "Trip", canOpen: true, showOnPhone }] },
});
const saved = answered({ ok: true, state: "saved", threadId: "t1", messageId: "m1" });
const READ = "/sync/w1/ops/chat";
const WRITE = "/sync/w1/ops/reply";

function serve() {
  const server = testServer();
  server.on("GET", "/sync/account/workspaces", workspaces());
  server.on("POST", READ, thread(message("q1")));
  server.on("POST", "/sync/w1/ops/groupsFull", chats);
  server.on("POST", WRITE, saved);
  return server;
}
type Server = ReturnType<typeof serve>;

/** One run of the app over `disk`, and the reply's alert as iOS holds it: its words, or null once withdrawn. */
async function phone(server: Server = serve(), disk: KeptDisk = keptDisk(), leftMs = 27_000) {
  const session = new AbortController();
  const signIn = {
    origin: server.origin,
    userId: "u-1",
    client: createServerClient({
      origin: server.origin,
      token: "tok",
      fetch: server.fetch,
      signal: session.signal,
    }),
    isCurrent: () => !session.signal.aborted,
  } as SignIn;
  const store = disk.launch();
  const outbox = createOutbox({ store, sleep: () => new Promise(() => {}) });
  const state: AccountState = { status: "signed-in", signIn };
  outbox.follow({ state: () => state, subscribe: () => () => undefined });
  await vi.waitFor(() => expect(outbox.state().status).toBe("ready"));
  const until = Date.now() + leftMs;
  const shown: ReplyAlert[] = [];
  const finished = new Set<string>();
  const alert = {
    says: replyNotSent as string | null,
    ended: false,
    refuses: false,
    rewording: null as Promise<void> | null,
  };
  return {
    server,
    disk,
    signIn,
    state,
    store,
    outbox,
    alert,
    shown,
    signOut: () => session.abort(),
    writes: () => server.calls.filter((call) => call.path === WRITE).map((call) => call.body),
    send: (reply: typeof REPLY = REPLY, generation = 4) =>
      sendAlertReply({
        signIn,
        outbox,
        native: {
          remaining: (id) => (finished.has(id) ? 0 : Math.max(0, until - Date.now())),
          reword: async (_, instead) => {
            const { title } = instead;
            shown.push(instead);
            if (alert.refuses) return false;
            alert.says = title;
            await alert.rewording;
            return true;
          },
          finish: async (id, instead) => {
            finished.add(id);
            if (instead) shown.push(instead);
            alert.says = instead?.title ?? null;
            alert.ended = true;
          },
        },
        generation: async () => generation,
        reply,
      }),
  };
}

describe("a reply typed in a question's alert", () => {
  it("goes as the exact question's answer, under its own ID", async () => {
    const f = await phone();
    const first = message("first", { needsDecision: false, decisionState: undefined });
    f.server.on("POST", READ, thread(first, message("q1", { parentMessageId: "first" })));
    await f.send();
    expect(f.alert.says).toBeNull();
    expect(f.writes()).toEqual([
      {
        operationId: "reply-1",
        threadId: "t1",
        parentMessageId: "first",
        body: "Tuesday",
        resolves: { messageId: "q1" },
      },
    ]);
  });

  const asks = (extra: object, id = "q1") => ({ [READ]: thread(message(id, extra)) });
  it.each<[string, Readonly<Record<string, Answer>>, object?, number?]>([
    ["answered", asks({ decisionState: "resolved" })],
    ["a poll", asks({ options: ["Tuesday", "Friday"] })],
    ["a person's", asks({ authorKind: "human" })],
    ["another person's agent's", asks({ authorUserId: "u-2" })],
    ["deleted", asks({ deletedAtMs: 9 })],
    ["gone", asks({}, "q2")],
    ["in a workspace this phone doesn't show", { "/sync/account/workspaces": workspaces(false) }],
    ["from an earlier sign-in's alerts", {}, DATA, 5],
    ["not named by the alert", {}, { ...DATA, messageId: null }],
    ["unreadable", { [READ]: "offline" }],
  ])("isn't sent when the question is %s", async (_, answers, data = DATA, generation = 4) => {
    const f = await phone();
    for (const [path, answer] of Object.entries(answers))
      f.server.on(path === READ ? "POST" : "GET", path, answer);
    await f.send({ ...REPLY, data: data as typeof DATA }, generation);
    expect(f.writes()).toEqual([]);
    expect(f.outbox.state().records).toEqual([]);
    expect(f.alert.says).toBe(replyNotSent);
  });

  it("isn't sent twice, nor when this phone has answered the question already", async () => {
    const f = await phone();
    await f.send();
    await f.send({ ...REPLY, id: "reply-2", text: "Friday" });
    expect(f.writes()).toHaveLength(1);
  });

  it("keeps the reply in its alert if an answer enters the outbox while iOS updates the alert", async () => {
    const f = await phone();
    const updating = deferred<void>();
    f.alert.rewording = updating.promise;
    const sending = f.send();
    await vi.waitFor(() => expect(f.alert.says).toBe(replyMaybeSent));
    await f.outbox.enqueue({
      workspaceId: "w1",
      operationId: "in-app",
      write: {
        operation: "reply",
        args: { threadId: "t1", body: "Friday", resolves: { messageId: "q1" } },
      },
    });
    updating.resolve();
    await sending;
    expect(f.outbox.state().records.map((record) => record.operationId)).toEqual(["in-app"]);
    expect(f.alert.says).toBe(replyNotSent);
    expect(f.shown.at(-1)).not.toHaveProperty("kept");
  });

  it("is never kept for sending once its alert has shown, or its sign-in has ended", async () => {
    const late = deferred<Answer>();
    const slow = await phone(serve(), keptDisk(), 3_100);
    slow.server.on("POST", READ, () => late.promise);
    await slow.send();
    expect(slow.alert.says).toBe(replyNotSent);

    const left = await phone();
    left.server.on("POST", READ, () => {
      left.signOut();
      return thread(message("q1"));
    });
    await left.send();

    // The end of the sign-in ends the alert, so the reply leaves it alone.
    expect(left.alert.ended).toBe(false);

    const refused = await phone();
    refused.alert.refuses = true;
    await refused.send();
    expect(refused.alert.says).toBe(replyNotSent);

    const suspended = await phone(serve(), keptDisk(), 2_000);
    await suspended.send();
    expect(suspended.server.calls).toEqual([]);

    late.resolve(thread(message("q1")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const each of [slow, left, refused, suspended])
      expect(each.outbox.state().records).toEqual([]);
  });

  // The app can end at any moment, and iOS then shows the alert as it was last worded.
  it.each<[string, (f: Awaited<ReturnType<typeof phone>>) => void, string, number]>([
    [
      "while it reads",
      (f) => f.server.on("POST", READ, () => new Promise<Answer>(() => {})),
      replyNotSent,
      0,
    ],
    ["while it keeps the reply", (f) => void f.disk.holdCommits(), replyMaybeSent, 0],
    [
      "when keeping it failed but stood",
      (f) => (f.disk.failCommits = { match: /ON CONFLICT/, lands: true }),
      replyMaybeSent,
      1,
    ],
    [
      "when keeping it failed",
      (f) => (f.disk.failCommits = { match: /RETURNING/, lands: false }),
      replyMaybeSent,
      0,
    ],
    [
      "while the server has it",
      (f) => f.server.on("POST", WRITE, () => new Promise<Answer>(() => {})),
      replyWaiting,
      1,
    ],
  ])("has an alert that is true if the app ends %s", async (_, stop, says, sentLater) => {
    const f = await phone();
    stop(f);
    void f.send();
    await vi.waitFor(() => expect(f.alert.says).toBe(says));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.alert.says).toBe(says);
    f.disk.crash();
    f.disk.failCommits = null;

    const server = serve();
    const next = await phone(server, f.disk);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(next.writes()).toHaveLength(sentLater);
  });

  it("says it is still sending when the server doesn't answer in time, and not sent when it refuses", async () => {
    const slow = await phone(serve(), keptDisk(), 3_300);
    slow.server.on("POST", WRITE, "offline");
    await slow.send();
    expect(slow.alert.says).toBe(replyWaiting);
    expect(slow.shown.at(-1)).toMatchObject({ kept: true, waiting: true });

    const refused = await phone();
    refused.server.on("POST", WRITE, { status: 400 });
    await refused.send();
    expect(refused.alert.says).toBe(replyNotSent);
    // Opening dohc takes down only an alert that waits for it.
    expect(refused.shown.at(-1)).not.toHaveProperty("waiting");
  });

  it("goes once when two replies to one question arrive together", async () => {
    const f = await phone();
    await Promise.all([f.send(), f.send({ ...REPLY, id: "reply-2", text: "Friday" })]);
    expect(f.writes()).toMatchObject([{ operationId: "reply-1" }]);
    expect(f.shown).toContainEqual(expect.objectContaining({ title: replyNotSent }));
  });

  it("restores a tapped answer to its question after restart, apart from an ordinary reply", async () => {
    const f = await phone();
    const signIn = { origin: f.server.origin, userId: "u-1", isCurrent: () => true } as SignIn;
    const drafts = createDraftStore({ store: f.store, held: () => false });
    await drafts.load(signIn);
    const kept = () => f.disk.sql("SELECT workspace_id, chat_id, lane, text FROM message_drafts");
    const recover = (data: object, id = "reply-9") =>
      recoverReply({
        signIn,
        outbox: f.outbox,
        drafts,
        data: { ...DATA, ...data },
        reply: { id, text: "Tuesday" },
        generation: async () => 4,
      });
    await f.send();
    await expect(recover({ owner: ownerOf(signIn) }, "reply-1")).resolves.toBeNull();
    await expect(recover({ owner: ownerOf({ ...signIn, userId: "u-2" }) })).resolves.toBeNull();
    await expect(recover({ generation: 3 })).resolves.toBeNull();
    expect(kept()).toEqual([]);

    // A reply to the thread isn't part of the answer, even while it's being typed.
    const place = draftPlace(signIn, "w1", "t1", "reply");
    drafts.edit({ place, epoch: drafts.epoch() }, "About lunch");
    await drafts.save();
    const before = f.disk.rows();
    const recovered = await recover({ owner: ownerOf(signIn), generation: 3 });
    expect(recovered?.text).toBe("Tuesday");
    await expect(recovered?.save()).resolves.toBe(true);
    f.disk.crash();
    const next = f.disk.launch();
    const answers = createAnswerDrafts({ store: next, signIn, held: () => false });
    await answers.load();
    expect(answers.get(questionId(DATA))).toEqual({ selection: null, otherText: "Tuesday" });
    expect(answers.get(questionId({ ...DATA, messageId: "q2" }))).toBeUndefined();
    expect(kept()).toEqual([
      { workspace_id: "w1", chat_id: "t1", lane: "reply", text: "About lunch" },
    ]);
    expect(f.disk.rows()).toEqual(before);
  });

  it("isn't shown by any of its alerts, which name the account a tap gives it back to", async () => {
    const f = await phone(serve(), keptDisk(), 3_300);
    f.server.on("POST", WRITE, "offline");
    await f.send();
    const other = await phone();
    other.server.on("POST", READ, "offline");
    await other.send();
    const owner = ownerOf({ origin: f.server.origin, userId: "u-1" });
    expect(f.shown.length + other.shown.length).toBeGreaterThan(3);
    for (const each of [...f.shown, ...other.shown]) {
      expect(each.owner).toBe(owner);
      expect(JSON.stringify(each)).not.toContain(REPLY.text);
    }
  });

  it("says so when a Sign out that then fails had closed the outbox", async () => {
    const f = await phone();
    const left = f.outbox.signOut(() => new Promise(() => {}));
    await f.send();
    expect(f.alert.says).toBe(replyNotSent);
    void left;
  });

  it("isn't taken for sent when a Sign out that then fails had emptied the outbox", async () => {
    const f = await phone(serve(), keptDisk(), 3_500);
    f.server.on("POST", WRITE, () => new Promise<Answer>(() => {}));
    const sending = f.send();
    await vi.waitFor(() => expect(f.alert.says).toBe(replyWaiting));
    f.disk.failCommits = { match: /DELETE/, lands: false };
    await expect(f.outbox.signOut(async () => undefined)).rejects.toThrow();
    f.disk.failCommits = null;
    await sending;
    expect(f.alert.says).toBe(replyWaiting);
    expect(f.outbox.state().records).toHaveLength(1);
  });

  it.each<[string, (disk: KeptDisk) => void]>([
    ["its delete failed but stood", (d) => (d.failCommits = { match: /DELETE/, lands: true })],
    ["what it deleted couldn't be emptied from the disk", (d) => (d.failCheckpoints = 1)],
  ])("gives its words back when a Sign out failed and %s", async (_, fail) => {
    const f = await phone();
    f.server.on("POST", WRITE, () => new Promise<Answer>(() => {}));
    const sending = f.send();
    await vi.waitFor(() => expect(f.alert.says).toBe(replyWaiting));
    fail(f.disk);
    await expect(f.outbox.signOut(async () => undefined)).rejects.toThrow();
    f.disk.failCommits = null;
    await sending;
    expect(f.outbox.state()).toMatchObject({ deletion: "failed", records: [] });
    expect(f.alert.says).toBe(replyMaybeSent);
    // An alert whose reply the outbox keeps doesn't hold the words.
    expect(f.shown.at(-1)).not.toHaveProperty("kept");
  });

  // Whatever fails once, the words outlive dohc closing after the tap: sent, or in the outbox, or in the chat's draft.
  const commits = (match: RegExp): [string, Partial<KeptDisk>][] => [
    [`a commit of ${match.source} fails`, { failCommits: { match, lands: false } }],
    [`a commit of ${match.source} fails but stands`, { failCommits: { match, lands: true } }],
  ];
  it.each<[string, Partial<KeptDisk>, "online" | "offline"]>([
    ...[/RETURNING/, /ON CONFLICT/, /outbox/]
      .flatMap(commits)
      .map(([name, fault]) => [name, fault, "online"] as [string, Partial<KeptDisk>, "online"]),
    ...commits(/answer_drafts/).map(
      ([name, fault]) => [name, fault, "offline"] as [string, Partial<KeptDisk>, "offline"],
    ),
    ["the drafts can't be read", { failReads: /answer_drafts/ }, "offline"],
  ])("keeps its words once when %s", async (_, fault, server) => {
    const f = await phone();
    if (server === "offline") f.server.on("POST", READ, "offline");
    Object.assign(f.disk, fault);
    await f.send();
    const alert = f.shown.at(-1);
    if (alert && !alert.kept && f.alert.says !== null) {
      const tapped = tapOn(f, alert.owner);
      await new Promise((resolve) => setTimeout(resolve, 30));
      // It can be retried, and says so, for as long as the fault lasts.
      if (tapped.words(REPLY.id, f.signIn) === undefined)
        expect(tapped.state().unsaved || tapped.state().unread.length).toBeTruthy();
      f.disk.failCommits = f.disk.failReads = null;
      tapped.retry([REPLY.id]);
      await vi.waitFor(() => expect(tapped.words(REPLY.id, f.signIn)).toBe(REPLY.text));
      expect(tapped.state()).toEqual({ unread: [], unsaved: null });
    }
    f.disk.failCommits = f.disk.failReads = null;
    f.disk.crash();
    const kept = f.disk.sql("SELECT draft FROM answer_drafts").length;
    const rows = f.disk.sql("SELECT record FROM outbox").length;
    const sent = f.writes().length;
    expect({ kept, rows, sent }).toEqual(
      sent > 0 ? { kept: 0, rows: expect.any(Number), sent: 1 } : { kept: 1, rows: 0, sent: 0 },
    );
  });

  /** The store of tapped replies over one run of the app, and a tap on this reply's alert. */
  function tapOn(f: Awaited<ReturnType<typeof phone>>, owner = ownerOf(f.signIn)) {
    const drafts = createDraftStore({ store: f.store, held: () => false });
    const generation = async () => DATA.generation;
    const tapped = createTappedReplies({ outbox: f.outbox, drafts, generation });
    onTestFinished(tapped.follow({ state: () => f.state, subscribe: () => () => undefined }));
    const data = { ...DATA, owner, reply: REPLY.text, replyId: REPLY.id };
    tapped.hold({ content: { data }, trigger: null });
    return tapped;
  }

  it("isn't drafted as well when its alert is tapped while the outbox is still keeping it", async () => {
    const f = await phone();
    f.server.on("POST", WRITE, "offline");
    const release = f.disk.holdCommits();
    void f.send();
    await vi.waitFor(() => expect(f.alert.says).toBe(replyMaybeSent));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const tapped = tapOn(f);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tapped.words(REPLY.id, f.signIn)).toBeUndefined();
    release();
    await vi.waitFor(() => expect(tapped.words(REPLY.id, f.signIn)).toBeNull());
    expect(f.disk.sql("SELECT draft FROM answer_drafts")).toEqual([]);
    expect(f.outbox.state().records).toHaveLength(1);
  });

  it("still goes when the person sends it from its chat as a tap moves it to the draft", async () => {
    const f = await phone();
    f.disk.failCommits = { match: /RETURNING/, lands: false };
    await f.send();
    f.disk.failCommits = null;
    expect(f.outbox.state().records).toMatchObject([{ withheld: true }]);
    const release = f.disk.holdCommits();
    const tapped = tapOn(f);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sent = f.outbox.retryEnqueue(REPLY.id);
    release();
    await sent;
    await vi.waitFor(() => expect(tapped.words(REPLY.id, f.signIn)).toBe(REPLY.text));
    await vi.waitFor(() => expect(f.writes()).toHaveLength(1));
  });

  it("comes back only from an alert this phone made, not from one a server sent", () => {
    const content = { data: { ...DATA, reply: "Tuesday", replyId: "reply-1" } };
    expect(replyOf({ content, trigger: null })).toEqual({ id: "reply-1", text: "Tuesday" });
    expect(replyOf({ content, trigger: { type: "push" } })).toBeNull();
    expect(replyOf({ content: { data: DATA }, trigger: null })).toBeNull();
  });
});
