import { afterEach, expect, it } from "vitest";
import { OpenQuestions, PHONE_OPEN_QUESTIONS_MAX } from "@dohc/workspace-contracts/phone-reads";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import {
  OPEN_QUESTION_DECISIONS,
  OPEN_QUESTION_LOOKUPS,
  alertsOwnQuestion,
} from "./storage/openQuestions";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  denialBytes,
  json,
  reopenTestStorage,
  resolveTestAccountSession,
  sequenced,
  storagePath,
  testHandler,
  testStorage,
  type ChatOp,
} from "./testing";

afterEach(closeTestStorages);

const epoch = { replicationEpoch: "epoch", streamIdentity: "stream" };

async function relay() {
  const storage = (await testStorage()) as StorageContext;
  const seqs = new Map<string, number>();
  /** Appends `ops` to the workspace's log from `originId`. */
  const append = (workspaceId: string, ops: ChatOp[], originId = "origin-a") => {
    const key = JSON.stringify([workspaceId, originId]);
    const first = seqs.get(key) ?? 0;
    seqs.set(key, first + ops.length);
    storage.appendLogBatch({
      workspaceId,
      originId,
      ops: sequenced(ops, first).map(({ payload, ...op }) => ({
        ...op,
        payloadJson: JSON.stringify(payload),
      })),
    });
  };
  const claim = (workspaceId: string, ownerUserId: string) => {
    storage.workspaces.claim({ workspaceId, ownerUserId, createdAtMs: 1 });
    storage.claimWorkspaceIdentity({ workspaceId, ...epoch });
    append(workspaceId, [
      chatChannelCreate("wire-room"),
      chatThreadCreate(`${workspaceId}-room`, "wire-room"),
    ]);
  };
  claim("trip", "ana");
  claim("notes", "ana");
  claim("bens", "ben");
  const h = testHandler(storage, {
    resolveAccountSession: resolveTestAccountSession,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
  });
  const ask = (headers: Record<string, string>, method = "GET") =>
    h(new Request("http://relay.test/sync/account/open-questions", { method, headers }));
  const phone = async (userId = "ana") => {
    const response = await ask({ authorization: `Bearer phone:${userId}` });
    expect(response.status).toBe(200);
    const { ok, ...body } = await json(response);
    expect(ok).toBe(true);
    return OpenQuestions.parse(body);
  };
  const listed = async (userId = "ana") =>
    (await phone(userId)).questions.map((question) => question.messageId);
  return { storage, append, ask, phone, listed };
}

const decision = (
  threadId: string,
  messageId: string,
  state: "open" | "resolved",
  atMs: number,
): ChatOp => ({ opKind: "chat.decision.set", payload: { threadId, messageId, state, atMs } });
const asks = (messageId: string, threadId: string, authorUserId = "ana", authorKind = "agent") => [
  chatMessageAppend(messageId, threadId, "Which one?", { authorUserId, authorKind }),
  decision(threadId, messageId, "open", 3),
];

it("lists the account's own agents' open questions across its workspaces, newest first, without their words", async () => {
  const { append, phone, listed } = await relay();
  append("trip", asks("q-first", "trip-room"));
  append("notes", asks("q-second", "notes-room"));
  append("trip", asks("q-third", "trip-room"));
  append("bens", asks("q-bens", "bens-room", "ben"));
  const at = { askedAtMs: 3 };
  expect(await phone()).toEqual({
    truncated: false,
    questions: [
      { ...at, workspaceId: "trip", threadId: "trip-room", messageId: "q-third" },
      { ...at, workspaceId: "notes", threadId: "notes-room", messageId: "q-second" },
      { ...at, workspaceId: "trip", threadId: "trip-room", messageId: "q-first" },
    ],
  });
  append("trip", [decision("trip-room", "q-first", "resolved", 9)]);
  expect(await listed()).toEqual(["q-third", "q-second"]);
  expect(await listed("ben")).toEqual(["q-bens"]);
});

it("counts no question from a person, an automation, a link, or another account's agent", async () => {
  const { append, listed } = await relay();
  append("trip", [
    ...asks("q-person", "trip-room", "ana", "human"),
    ...asks("q-automation", "trip-room", "ana", "automation"),
    ...asks("q-bens-agent", "trip-room", "ben", "agent"),
    ...asks("q-link", "trip-room", undefined, "link"),
    // A decision naming a message in another thread, and one naming none.
    ...asks("q-mine", "trip-room"),
    decision("elsewhere", "q-mine", "open", 50),
    decision("trip-room", "q-none", "open", 3),
  ]);
  expect(await listed()).toEqual([]);
  append("trip", [decision("trip-room", "q-mine", "open", 51)]);
  expect(await listed()).toEqual(["q-mine"]);
});

it("answers only a phone's Bearer session, and only for workspaces that are the account's, open and shown", async () => {
  const { storage, append, ask, listed } = await relay();
  append("trip", asks("q-trip", "trip-room"));
  append("notes", asks("q-notes", "notes-room"));
  const desktop = await ask({ authorization: "Bearer user:ana" });
  expect(desktop.status).toBe(404);
  const cookie = await ask({ authorization: "Bearer phone:ana", cookie: "session=1" });
  expect(cookie.status).toBe(404);
  expect(await denialBytes(cookie)).toBe(await denialBytes(desktop));
  expect((await ask({ authorization: "Bearer phone:ana" }, "POST")).status).toBe(405);
  const answer = await ask({ authorization: "Bearer phone:ana" });
  expect(answer.headers.get("cache-control")).toBe("private, no-store");

  storage.setShowOnPhone({ userId: "ana", workspaceId: "trip", showOnPhone: false });
  expect(await listed()).toEqual(["q-notes"]);
  storage.setShowOnPhone({ userId: "ana", workspaceId: "trip", showOnPhone: true });
  expect(await listed()).toEqual(["q-notes", "q-trip"]);

  storage.workspaces.claim({ workspaceId: "unopened", ownerUserId: "ana", createdAtMs: 1 });
  append("unopened", [
    chatChannelCreate("wire-room"),
    chatThreadCreate("unopened-room", "wire-room"),
    ...asks("q-unopened", "unopened-room"),
  ]);
  expect(await listed()).toEqual(["q-notes", "q-trip"]);

  initializeAccountDeletion(storage, "test-key");
  fenceAccount(storage, "test-key", "ana", "ana@dohc.test");
  expect((await ask({ authorization: "Bearer phone:ana" })).status).toBe(404);
});

it("leaves out a question on a hidden file, in a thread the log doesn't hold, deleted, or before a restore", async () => {
  const { storage, append, phone, listed } = await relay();
  const onFile = (threadId: string, linkedPath: string): ChatOp => ({
    opKind: "chat.thread.create",
    payload: { threadId, title: "", createdAtMs: 2, linkedPath },
  });
  append("trip", [
    onFile("on-env", ".env"),
    onFile("on-plan", "plan.md"),
    onFile("on-more", "more.md"),
    ...asks("q-env", "on-env"),
    ...asks("q-plan", "on-plan"),
    ...asks("q-lost", "never-created"),
    ...asks("q-deleted", "trip-room"),
  ]);
  expect((await phone()).questions).toMatchObject([
    { messageId: "q-deleted" },
    { messageId: "q-plan" },
  ]);
  expect(
    storage.deleteWorkspaceMessage({
      workspaceId: "trip",
      threadId: "trip-room",
      messageId: "q-deleted",
      actor: { kind: "account", userId: "ana" },
      nowMs: 5,
    }).ok,
  ).toBe(true);
  expect(await listed()).toEqual(["q-plan"]);

  expect(
    (storage as SyncRelayStorage).rotateWorkspaceIdentity({
      workspaceId: "trip",
      ownerUserId: "ana",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 6,
    }),
  ).toBe("rotated");
  expect(await listed()).toEqual([]);
  // No copy pulls the thread's create from before the restore, so its question waits for one after it.
  append("trip", asks("q-after", "trip-room"), "origin-b");
  expect(await listed()).toEqual([]);
  append("trip", [chatThreadCreate("trip-room", "wire-room")], "origin-b");
  expect(await listed()).toEqual(["q-after"]);
  // Opened again after the restore, a question from before it has no message in any copy.
  append("trip", [decision("trip-room", "q-deleted", "open", 90)], "origin-b");
  append("trip", [decision("on-plan", "q-plan", "open", 90)], "origin-b");
  append("trip", [chatThreadCreate("on-plan", "wire-room")], "origin-b");
  expect(await listed()).toEqual(["q-after"]);
  append("trip", [onFile("on-more", ".env"), ...asks("q-moved", "on-more")], "origin-b");
  expect(await listed()).toEqual(["q-after"]);
});

it("stands a question where the engine's order puts it, whatever order its decisions arrive in", async () => {
  const { append, listed } = await relay();
  append("trip", [chatThreadCreate("trip-other", "wire-room")]);
  const open = (atMs: number, threadId = "trip-room") =>
    ({ atMs, threadId, state: "open" }) as const;
  const resolved = (atMs: number) => ({ atMs, threadId: "trip-room", state: "resolved" }) as const;
  // Each pair's first stands over its second. Two open ones differ only in whose thread holds the question.
  const pairs = {
    later: [open(9), resolved(8)],
    "later-resolved": [resolved(9), open(8)],
    "resolved-over-open": [resolved(9), open(9)],
    origin: [open(9), open(9, "trip-other")],
  } as const;
  for (const [name, [winner, loser]] of Object.entries(pairs))
    for (const first of ["winner", "loser"]) {
      const messageId = `${name}-${first}`;
      append("trip", [
        chatMessageAppend(messageId, "trip-room", "?", {
          authorUserId: "ana",
          authorKind: "agent",
        }),
      ]);
      const put = (cell: typeof winner | typeof loser, originId: string) =>
        append("trip", [decision(cell.threadId, messageId, cell.state, cell.atMs)], originId);
      const both = [() => put(winner, "origin-z"), () => put(loser, "origin-y")];
      for (const write of first === "winner" ? both : both.toReversed()) write();
    }
  // One origin's later decision stands over its own earlier one.
  append("trip", [
    ...asks("sequence", "trip-room"),
    decision("trip-other", "sequence", "open", 9),
    decision("trip-room", "sequence", "open", 9),
  ]);
  expect((await listed()).toSorted()).toEqual([
    "later-loser",
    "later-winner",
    "origin-loser",
    "origin-winner",
    "sequence",
  ]);
});

it("keeps its list whole past a decision or message every copy refuses", async () => {
  const { append, listed } = await relay();
  const refused: Record<string, unknown>[] = [
    { state: "resolved", atMs: 2 ** 53 },
    { state: "resolved", atMs: 1.5 },
    { state: "resolved", atMs: 50, resolvedByMessageId: "" },
    { state: "resolved", atMs: 50, resolvedByMessageId: null },
    { state: "resolved", atMs: 50, chosenOption: "none of them" },
    { state: "resolved", atMs: 50, resolvedByMessageId: "\ud800" },
    { state: "resolved", atMs: 50, extra: { deep: ["\ud800"] } },
    { state: "done", atMs: 50 },
  ];
  for (const [index, fields] of refused.entries())
    append("trip", [
      ...asks(`q-${index}`, "trip-room"),
      {
        opKind: "chat.decision.set",
        payload: { threadId: "trip-room", messageId: `q-${index}`, ...fields },
      },
    ]);
  append("trip", [
    ...asks("q-answered", "trip-room"),
    decision("trip-room", "q-answered", "resolved", 9),
    {
      opKind: "chat.decision.set",
      payload: {
        threadId: "trip-room",
        messageId: "q-answered",
        state: "open",
        atMs: 50,
        resolvedByMessageId: "m",
      },
    },
    { opKind: "chat.decision.set", payload: { ...decision("trip-room", "", "open", 9).payload } },
    {
      opKind: "chat.decision.set",
      payload: { threadId: "trip-room", messageId: 1e16, state: "open", atMs: 9 },
    },
  ]);
  for (const createdAtMs of [2 ** 53, 1.5, "3"]) {
    const messageId = `q-at-${createdAtMs}`;
    append("trip", [
      chatMessageAppend(messageId, "trip-room", "?", {
        authorUserId: "ana",
        authorKind: "agent",
        createdAtMs,
      }),
      decision("trip-room", messageId, "open", 3),
    ]);
  }
  for (const [index, authorKind] of [["agent"], null].entries())
    append("trip", [
      chatMessageAppend(`q-by-${index}`, "trip-room", "?", { authorUserId: "ana", authorKind }),
      decision("trip-room", `q-by-${index}`, "open", 3),
    ]);
  expect((await listed()).toSorted()).toEqual(refused.map((_, index) => `q-${index}`));
});

it("cuts a long list at its limit across workspaces, keeping the last asked, and says so", async () => {
  const { append, phone } = await relay();
  const half = PHONE_OPEN_QUESTIONS_MAX / 2;
  const some = (workspaceId: string, from: number) =>
    append(
      workspaceId,
      Array.from({ length: half }, (_, index) =>
        asks(`q-${from + index}`, `${workspaceId}-room`),
      ).flat(),
    );
  some("trip", 0);
  some("notes", half);
  const full = await phone();
  expect(full.questions).toHaveLength(PHONE_OPEN_QUESTIONS_MAX);
  expect(full.truncated).toBe(false);
  append("trip", asks("q-last", "trip-room"));
  // Asked again with other choices, an old question keeps its place, the first to go.
  append("trip", [decision("trip-room", "q-0", "open", 60)]);
  const cut = await phone();
  const ids = cut.questions.map((question) => question.messageId);
  expect(cut.truncated).toBe(true);
  expect(ids).toHaveLength(PHONE_OPEN_QUESTIONS_MAX);
  expect(ids.slice(0, 2)).toEqual(["q-last", `q-${PHONE_OPEN_QUESTIONS_MAX - 1}`]);
  expect(ids).not.toContain("q-0");
});

it("says its list is cut short when it can't reach the oldest decisions, and still lists another workspace's", async () => {
  const { append, phone } = await relay();
  append("notes", asks("q-notes", "notes-room"));
  append("trip", asks("q-old", "trip-room"));
  const noise = Array.from({ length: OPEN_QUESTION_DECISIONS }, (_, index) =>
    decision("trip-room", `gone-${index}`, "resolved", 3),
  );
  append("trip", noise.slice(0, OPEN_QUESTION_DECISIONS - 2));
  expect(await phone()).toMatchObject({
    truncated: false,
    questions: [{ messageId: "q-old" }, { messageId: "q-notes" }],
  });
  append("trip", noise.slice(OPEN_QUESTION_DECISIONS - 2));
  append("trip", asks("q-new", "trip-room"));
  expect(await phone()).toMatchObject({
    truncated: true,
    questions: [{ messageId: "q-new" }, { messageId: "q-notes" }],
  });
});

it("says so when it leaves out a question the phone couldn't take", async () => {
  const { append, phone } = await relay();
  append("trip", [...asks("q".repeat(257), "trip-room"), ...asks("q-short", "trip-room")]);
  expect(await phone()).toMatchObject({ truncated: true, questions: [{ messageId: "q-short" }] });
});

it("counts a long decision for more, so few of them end a read", async () => {
  const { append, phone } = await relay();
  const longDecisions = (length: number) =>
    Array.from({ length }, (_, index) => ({
      opKind: "chat.decision.set",
      payload: {
        ...decision("trip-room", `long-${length}-${index}`, "resolved", 3).payload,
        long: "x".repeat(250_000),
      },
    }));
  append("trip", longDecisions(40));
  append("notes", asks("q-notes", "notes-room"));
  expect(await phone()).toMatchObject({ truncated: false, questions: [{ messageId: "q-notes" }] });
  append("trip", longDecisions(45));
  expect(await phone()).toMatchObject({ truncated: true, questions: [{ messageId: "q-notes" }] });
});

it("counts a long message for more", async () => {
  const { append, phone } = await relay();
  append("notes", asks("q-notes", "notes-room"));
  append(
    "trip",
    Array.from({ length: 80 }, (_, index) => [
      chatMessageAppend(`q-long-${index}`, "trip-room", "x".repeat(250_000), {
        authorUserId: "ben",
      }),
      decision("trip-room", `q-long-${index}`, "open", 3),
    ]).flat(),
  );
  expect(await phone()).toMatchObject({ truncated: true, questions: [{ messageId: "q-notes" }] });
});

it("charges a workspace's long rows to every workspace after it", async () => {
  const { storage, append, phone } = await relay();
  const long = "x".repeat(250_000);
  const ids = Array.from({ length: 130 }, (_, index) => `many-${index}`);
  for (const workspaceId of ids) {
    storage.workspaces.claim({ workspaceId, ownerUserId: "ana", createdAtMs: 1 });
    storage.claimWorkspaceIdentity({ workspaceId, ...epoch });
    append(workspaceId, [
      chatChannelCreate("wire-room"),
      chatThreadCreate("room", "wire-room"),
      chatMessageAppend(`q-${workspaceId}`, "room", long, {
        authorUserId: "ana",
        authorKind: "agent",
      }),
      decision("room", `q-${workspaceId}`, "open", 3),
    ]);
  }
  const { questions, truncated } = await phone();
  expect(truncated).toBe(true);
  // 16 rows' worth each: the read's 1,000 cover 62 of them and one more, never all 130.
  expect(questions.length).toBeGreaterThan(20);
  expect(questions.length).toBeLessThanOrEqual(63);
});

it("lists a question by the first of its messages a copy takes", async () => {
  const { append, listed } = await relay();
  const said = (createdAtMs: unknown) =>
    chatMessageAppend("q-twice", "trip-room", "?", {
      authorUserId: "ana",
      authorKind: "agent",
      createdAtMs,
    });
  append("trip", [said(2 ** 53), said(4), decision("trip-room", "q-twice", "open", 3)]);
  expect(await listed()).toEqual(["q-twice"]);
  // One with no words is refused too, so nothing here is a question.
  const wordless = chatMessageAppend("q-wordless", "trip-room", " ", {
    authorUserId: "ana",
    authorKind: "agent",
    createdAtMs: 4,
  });
  const late = chatMessageAppend("q-wordless", "trip-room", "?", {
    authorUserId: "ana",
    authorKind: "agent",
    createdAtMs: 2 ** 53,
  });
  append("trip", [late, wordless, decision("trip-room", "q-wordless", "open", 3)]);
  expect(await listed()).toEqual(["q-twice"]);
});

it("says its list is cut short when it runs out among messages no copy takes", async () => {
  const { append, phone } = await relay();
  const by = (authorKind: string, createdAtMs: number) =>
    chatMessageAppend("q-buried", "trip-room", "?", {
      authorUserId: "ana",
      authorKind,
      createdAtMs,
    });
  append("trip", [
    ...Array.from({ length: OPEN_QUESTION_LOOKUPS }, () => by("human", 2 ** 53)),
    by("agent", 4),
    decision("trip-room", "q-buried", "open", 3),
  ]);
  expect(await phone()).toEqual({ questions: [], truncated: true });
});

it("isn't kept from another workspace's questions by a Room full of other people's", async () => {
  const { append, phone } = await relay();
  // More decisions than the full Room, almost all answered, so it isn't simply read first.
  append("notes", asks("q-notes", "notes-room"));
  append(
    "notes",
    Array.from({ length: OPEN_QUESTION_LOOKUPS + 10 }, (_, index) =>
      decision("notes-room", `answered-${index}`, "resolved", 3),
    ),
  );
  append(
    "trip",
    Array.from({ length: OPEN_QUESTION_LOOKUPS }, (_, index) =>
      decision("trip-room", `theirs-${index}`, "open", 3),
    ),
  );
  expect(await phone()).toMatchObject({ truncated: true, questions: [{ messageId: "q-notes" }] });
});

it("reads a store made before its index", async () => {
  const { storage, append } = await relay();
  append("trip", asks("q-trip", "trip-room"));
  storage.db.exec("DROP INDEX idx_sync_relay_log_decisions");
  expect(reopenTestStorage(storagePath(storage)).listOpenQuestions("ana").questions).toMatchObject([
    { messageId: "q-trip" },
  ]);
});

it("finds one question's decisions by its message, however many the workspace holds", async () => {
  const { storage } = await relay();
  const plan = storage.db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT 1 FROM sync_relay_push_deliveries d WHERE ${alertsOwnQuestion("d")}`,
    )
    .all()
    .map((row) => String(row.detail));
  // Without the message, each phone alert queued would read every decision in its workspace.
  expect(plan.join("\n")).toContain("(workspace_id=? AND <expr>=? AND <expr>=? AND relay_seq>?)");
});
