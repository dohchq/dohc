import { afterEach, expect, it } from "vitest";
import { OpenQuestions, PHONE_OPEN_QUESTIONS_MAX } from "@dohc/workspace-contracts/phone-reads";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  denialBytes,
  json,
  resolveTestAccountSession,
  sequenced,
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
  const at = { channelWireId: "wire-room", askedAtMs: 3 };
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
    ...asks("q-env", "on-env"),
    ...asks("q-plan", "on-plan"),
    ...asks("q-lost", "never-created"),
    ...asks("q-deleted", "trip-room"),
  ]);
  expect((await phone()).questions).toMatchObject([
    { messageId: "q-deleted" },
    { messageId: "q-plan", channelWireId: null },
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
  append("trip", asks("q-after", "trip-room"), "origin-b");
  expect(await listed()).toEqual(["q-after"]);
});

it("stands a question where the engine's order puts it, whatever order its decisions arrive in", async () => {
  const { append, listed } = await relay();
  type Cell = { atMs: number; state: "open" | "resolved"; originId: string; seq: number };
  // (at, resolved over open, origin, sequence), as apply_decision compares them.
  const wins = (a: Cell, b: Cell) =>
    a.atMs - b.atMs ||
    Number(a.state === "resolved") - Number(b.state === "resolved") ||
    (a.originId < b.originId ? -1 : a.originId > b.originId ? 1 : 0) ||
    a.seq - b.seq;
  let seed = 7;
  const pick = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const expected: string[] = [];
  let seq = 0;
  for (let question = 0; question < 60; question += 1) {
    const messageId = `q-${question}`;
    append("trip", [
      chatMessageAppend(messageId, "trip-room", "?", { authorUserId: "ana", authorKind: "agent" }),
    ]);
    const cells = Array.from({ length: 1 + pick(5) }, (): Cell => ({
      atMs: 10 + pick(3),
      state: pick(2) === 0 ? "open" : "resolved",
      originId: `origin-${"xyz"[pick(3)]!}`,
      seq: (seq += 1),
    }));
    for (const cell of cells)
      append("trip", [decision("trip-room", messageId, cell.state, cell.atMs)], cell.originId);
    if (cells.toSorted(wins).at(-1)!.state === "open") expected.push(messageId);
  }
  expect(expected.length).toBeGreaterThan(10);
  expect((await listed()).toSorted()).toEqual(expected.toSorted());
});

it("cuts a long list at its limit, keeping the newest, and says so", async () => {
  const { append, phone } = await relay();
  const ask = (index: number) => asks(`q-${index}`, "trip-room");
  append("trip", Array.from({ length: PHONE_OPEN_QUESTIONS_MAX }, (_, index) => ask(index)).flat());
  const full = await phone();
  expect(full.questions).toHaveLength(PHONE_OPEN_QUESTIONS_MAX);
  expect(full.truncated).toBe(false);
  append("trip", ask(PHONE_OPEN_QUESTIONS_MAX));
  const cut = await phone();
  expect(cut.questions).toHaveLength(PHONE_OPEN_QUESTIONS_MAX);
  expect(cut.truncated).toBe(true);
  expect(cut.questions[0]!.messageId).toBe(`q-${PHONE_OPEN_QUESTIONS_MAX}`);
  expect(cut.questions.map((question) => question.messageId)).not.toContain("q-0");
});
